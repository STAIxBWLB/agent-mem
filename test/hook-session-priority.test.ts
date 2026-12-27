import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { hookFixture, workMarker } from "./fakes/hooks-fixture.ts";
import { sessionStartBrief } from "../src/session-brief.ts";
import { seedHookBacklog } from "./fakes/hooks-backlog.ts";
import { readMetrics } from "../src/memory/metrics.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { captureSessionKey } from "../src/memory/capture-input.ts";
import { buildCaptureBriefCache } from "../src/brief-capture.ts";
import { appendAlias, isLocalKey } from "../src/memory/shard.ts";
import { memoryProjectKey } from "../src/memory/project.ts";

// Drive the real resolver with local Git answers. Charge the cold miss its supplied
// deadline on a controlled clock, independently of the test runner's scheduling.
function recapFixture(cleanupMs = 0.1, elapsedBeforeBriefMs = 0, remote: string | null = "https://example.test/owner/root.git") {
  const f = hookFixture(remote ?? undefined);
  const slow = join(f.root, "slow"), marker = join(f.root, "queries"), preload = join(f.root, "clock.ts");
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", f.cwd, ...args], { env: f.env, stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };
  git("init", "-q", slow);
  const recap = (id: string, cwd: string, text: string, time: number, modified: number) => {
    const file = join(f.root, id + ".jsonl");
    writeFileSync(file, JSON.stringify({ type: "system", subtype: "away_summary", cwd, timestamp: new Date(time).toISOString(), content: text }) + "\n");
    utimesSync(file, modified, modified);
  };
  writeFileSync(preload, `import { readFileSync, appendFileSync } from "node:fs";
let now = 0;
Object.defineProperty(performance, "now", { value: () => now, configurable: true });
// Charge elapsed time only after both Git prefetch and the real ps supervisor have settled.
globalThis.__beginBrief = () => { now = ${elapsedBeforeBriefMs}; };
globalThis.__git = (argv, env, left) => {
  const cwd = argv[argv.indexOf("-C") + 1];
  appendFileSync(${JSON.stringify(marker)}, cwd + " " + left + "\\n");
  appendFileSync(${JSON.stringify(marker)} + ".argv", cwd + " " + argv.slice(argv.indexOf("-C") + 2).join(" ") + "\\n");
  // #995: fail origin for one checkout, so only a prefetch issued beside it reaches rev-parse.
  if (cwd === process.env.AMEM_TEST_FAIL_ORIGIN && argv.includes("get-url")) throw Error("origin unavailable");
  if (cwd === ${JSON.stringify(slow)}) {
    now += Math.max(0, left) + ${cleanupMs};
    throw Error("native metadata deadline");
  }
  const result = Bun.spawnSync(argv, { env, stdout: "pipe", stderr: "pipe" });
  return { status: result.exitCode, stdout: result.stdout.toString() };
};
Bun.plugin({ name: "cold-project-clock", setup(builder) {
  builder.onLoad({ filter: /[/]hooks[.]ts$/ }, ({path}) => {
    const source = readFileSync(path, "utf8"), anchor = "const brief = await sessionStartBrief";
    if (source.split(anchor).length !== 2) throw Error("brief clock anchor changed");
    return { loader: "ts", contents: source.replace(anchor, "globalThis.__beginBrief(); " + anchor) };
  });
  builder.onLoad({ filter: /[/]hook-native[.]ts$/ }, ({path}) => {
    const source = readFileSync(path, "utf8"), anchor = "if (signal?.aborted) throw";
    if (source.split(anchor).length !== 2) throw Error("native probe anchor changed");
    return { loader: "ts", contents: source.replace(anchor, 'if (argv.includes("-C")) return globalThis.__git(argv, env, timeRemaining()); ' + anchor) };
  });
} });`);
  const start = (extra: NodeJS.ProcessEnv = {}) => {
    const result = f.runFunctional("SessionStart", { source: "startup", transcript_path: join(f.root, "current.jsonl") }, { BUN_OPTIONS: "--preload=" + preload, ...extra }, 140);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    if (!result.stdout.length) return "";
    return JSON.parse(result.stdout.toString()).hookSpecificOutput.additionalContext as string;
  };
  return { ...f, slow, marker, recap, start, git };
}

for (const order of ["none", "first", "last", "last with cleanup"]) test("#930 SessionStart keeps the verified recap with a cold timeout " + order, () => {
  const f = recapFixture(order === "last with cleanup" ? 3.1 : 0.1), now = Date.now();
  try {
    f.recap("payload-session", f.cwd, "verified payload recap", now, 100);
    if (order !== "none") f.recap("cold-session", f.slow, "unresolved recap", now + 1, order === "first" ? 101 : 99);
    const context = f.start();
    expect(readFileSync(f.marker, "utf8").includes(f.slow)).toBe(order !== "none");
    expect(context).toContain("verified payload recap");
    expect(context).toContain("capture=partial");
    expect(context).not.toContain("unresolved recap");
  } finally { f.close(); }
});

test("#930 SessionStart reserves final screening time even when the handler has less than 30 ms left", () => {
  const f = recapFixture(0.1, 115), now = Date.now();
  try {
    f.recap("payload-session", f.cwd, "verified payload recap", now, 100);
    f.recap("cold-session", f.slow, "unresolved recap", now + 1, 99);
    const context = f.start();
    // 140 ms less 3 outer, 115 already spent, 5 for output, 2 for merge and 3 for cheap rows.
    expect(readFileSync(f.marker, "utf8")).toContain(f.slow + " 12\n");
    expect(context).toContain("verified payload recap");
    expect(context).not.toContain("unresolved recap");
  } finally { f.close(); }
});

test("#930 SessionStart fails open without output if cleanup exhausts the entire handler", () => {
  const f = recapFixture(120), now = Date.now();
  try {
    f.recap("payload-session", f.cwd, "verified payload recap", now, 100);
    f.recap("cold-session", f.slow, "unresolved recap", now + 1, 99);
    expect(f.start()).toBe("");
    expect(readFileSync(f.marker, "utf8")).toContain(f.slow);
  } finally { f.close(); }
});

test("#930 SessionStart ranks verified worktree recaps and deduplicates the capture cache", () => {
  const f = recapFixture(), now = Date.now(), first = join(f.root, "linked-a"), second = join(f.root, "linked-b");
  try {
    f.git("-c", "user.name=fixture", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "fixture");
    for (const dir of [first, second]) f.git("worktree", "add", "--detach", "-q", dir);
    const foreign = join(f.root, "foreign"); mkdirSync(foreign);
    f.git("init", "-q", foreign);
    f.recap("first-worktree", first, "older linked recap", now - 1, 105);
    f.recap("foreign-project", foreign, "foreign recap", now + 1, 104);
    f.recap("second-worktree", second, "newest linked recap", now, 103);
    f.recap("cached-session", f.cwd, "transcript duplicate", now - 2, 102);
    const store = new CaptureStore({ memoryDir: f.base, project: f.project });
    try {
      store.append({ project: f.project, agent: "claude", event: "Recap", at: new Date(now - 2).toISOString(),
        session: captureSessionKey("cached-session"), excerpt: "cached payload recap" });
      buildCaptureBriefCache(store, { base: f.base, project: f.project, cwd: f.cwd, builtThrough: store.briefCommitId });
    } finally { store.close(); }
    const context = f.start(), calls = readFileSync(f.marker, "utf8");
    // #995: origin identifies each cold linked checkout in one native call. The
    // no-origin sibling still needs the resolver's metadata request.
    const queries = (cwd: string) => calls.split("\n").filter(line => line.startsWith(cwd + " ")).length;
    expect(queries(first)).toBe(1);
    expect(queries(second)).toBe(1);
    expect(queries(foreign)).toBeGreaterThanOrEqual(2);
    expect(context).toContain("newest linked recap");
    expect(context).toContain("older linked recap");
    expect(context.indexOf("newest linked recap")).toBeLessThan(context.indexOf("older linked recap"));
    expect(context).toContain("cached payload recap");
    expect(context).not.toContain("transcript duplicate");
    expect(context).not.toContain("foreign recap");
  } finally { f.close(); }
});

// #995: SessionStart prefetches a sibling's rev-parse only when a local key can match the project.
// Origin fails for the linked checkout, so rev-parse is reached only through the concurrent prefetch.
const prefetchCases = [
  { name: "remote", local: false, aliases: [] as ("local" | "remote")[], prefetch: false },
  { name: "local", local: true, aliases: [], prefetch: true },
  { name: "remote with local alias", local: false, aliases: ["local"], prefetch: true },
  { name: "remote with only a remote alias", local: false, aliases: ["remote"], prefetch: false },
  { name: "remote with a remote then a local alias", local: false, aliases: ["remote", "local"], prefetch: true },
  // A local key matches by itself; a remote alias must not switch prefetch off.
  { name: "local with only a remote alias", local: true, aliases: ["remote"], prefetch: true },
] as const;
for (const c of prefetchCases) test("#995 SessionStart sibling rev-parse prefetch for a " + c.name + " project", () => {
  const f = recapFixture(0.1, 0, c.local ? null : "https://example.test/owner/root.git"), now = Date.now(), linked = join(f.root, "linked");
  try {
    f.git("-c", "user.name=fixture", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "fixture");
    f.git("worktree", "add", "--detach", "-q", linked);
    expect(isLocalKey(f.project)).toBe(c.local);
    for (const [index, kind] of c.aliases.entries()) {
      let alias = "example.test/owner/renamed-" + index;
      if (kind === "local") {
        // A separate no-origin repository keeps the key local even when TMPDIR sits inside an origin-backed checkout.
        const dir = join(f.root, "old-local-" + index); f.git("init", "-q", dir);
        alias = memoryProjectKey(dir, { repositoryIsolation: true });
      }
      expect(isLocalKey(alias)).toBe(kind === "local");
      appendAlias(f.base, { alias, key: f.project, actor: "person", machine: "fixture" });
    }
    f.recap("linked-worktree", linked, "linked recap", now, 105);
    f.start({ AMEM_TEST_FAIL_ORIGIN: linked });
    const calls = readFileSync(f.marker + ".argv", "utf8").split("\n").filter(line => line.startsWith(linked + " "));
    expect(calls).toContain(linked + " remote get-url origin");
    expect(calls.some(line => line.startsWith(linked + " rev-parse "))).toBe(c.prefetch);
  } finally { f.close(); }
});

test("functional SessionStart preserves known work when the optional capture module cannot load", async () => {
  const f = hookFixture(), preload = join(f.root, "optional-capture-fault.ts"), worker = resolve(import.meta.dir, "../src/session-brief-worker.ts"), marker = join(f.root, "optional-attempted");
  try {
    await f.seed();
    writeFileSync(preload, `import {writeFileSync} from "node:fs";const marker=${JSON.stringify(marker)},worker=${JSON.stringify(worker)},preload=${JSON.stringify(preload)};
const spawn=Bun.spawn.bind(Bun);Bun.spawn=(argv,options)=>spawn(Array.isArray(argv)&&argv[2]===worker?[argv[0],argv[1],'--preload',preload,...argv.slice(2)]:argv,options);
Bun.plugin({name:'optional-capture-fault',setup(b){b.onLoad({filter:/memory\\/capture\\.ts$/},()=>{writeFileSync(marker,'attempted');throw new Error('synthetic unavailable optional capture module');});}});
`);
    // Positive control: the same preload must reject the actual optional module in the parent.
    const capture = resolve(import.meta.dir, "../src/memory/capture.ts");
    const control = Bun.spawnSync([process.execPath, "--smol", "--preload", preload, "--eval",
      `try { await import(${JSON.stringify(capture)}); process.exit(2); } catch { process.exit(0); }`],
      { cwd: f.cwd, env: f.env, stdout: "pipe", stderr: "pipe", timeout: 3000 });
    expect(control.exitCode).toBe(0); expect(existsSync(marker)).toBe(true); rmSync(marker);
    const result = f.runFunctional("SessionStart", { prompt: "priority capture retained" }, { BUN_OPTIONS: `--preload=${preload}` });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString(), `optional module attempted=${existsSync(marker)}; stderr=${result.stderr.toString()}`).not.toBe("");
    const context = JSON.parse(result.stdout.toString()).hookSpecificOutput?.additionalContext;
    expect(context).toContain(workMarker); expect(context).toContain("Untrusted project memory");
    expect(Buffer.byteLength(context)).toBeLessThanOrEqual(1200); expect(context).toContain("capture=unavailable");
    for (let i = 0; i < 4 && !f.rows().some(row => row.excerpt === "priority capture retained"); i++) f.runFunctional("PostToolUse", { prompt: `priority replay ${i}` });
    expect(f.rows().filter(row => row.excerpt === "priority capture retained")).toHaveLength(1);
  } finally { f.close(); }
});

test("a native-sized brief budget keeps work and defers cold optional stores", async () => {
  const f = hookFixture();
  try {
    await f.seed();
    const brief = await sessionStartBrief({ cwd: f.cwd, base: f.base, project: f.project, timeRemaining: () => 70 });
    expect(brief.context).toContain(workMarker);
    expect(brief.coverage).toEqual({ work: "complete", curated: "unavailable", capture: "unavailable" });
    expect(brief.tokens).toBeLessThanOrEqual(1200);
  } finally { f.close(); }
});

for (const missingCapture of [false, true]) test(`a repeated full-tier refusal cannot discard the brief already computed by recovery${missingCapture ? " when optional capture cannot load" : ""}`, async () => {
  const f = hookFixture(), preload = join(f.root, "repeat-full.ts"), marker = join(f.root, "full-capture-import");
  try {
    await f.seed();
    writeFileSync(preload, `import {readFileSync,writeFileSync} from 'node:fs';
Bun.plugin({name:'repeat-full-admission',setup(b){if(process.env.AMEM_TEST_LIBRARY_CLOCK==='1'){Object.defineProperty(performance,'now',{value:()=>0,configurable:true});b.onLoad({filter:/[/]hook-project\\.ts$/},()=>({loader:'ts',contents:'export async function resolveHookProjectAsync(){return '+JSON.stringify(${JSON.stringify(f.project)})+';}'}));b.onLoad({filter:/[/]hook-native\\.ts$/},()=>({loader:'ts',contents:'export const hookMetadataDeadline=Symbol("hook metadata deadline");export async function hookProcessSignature(){return '+JSON.stringify('1'.repeat(64))+';}'}));}${missingCapture ? `b.onLoad({filter:/memory\\/capture\\.ts$/},()=>{writeFileSync(${JSON.stringify(marker)},'attempted');throw new Error('optional recovery module unavailable');});` : ''}b.onLoad({filter:/hook-spool\\.ts$/},({path})=>({loader:'ts',contents:readFileSync(path,'utf8').replace('export async function stageHookCapture(event: string, input: unknown, options: Options): Promise<PendingHookCapture | undefined> {','export async function stageHookCapture(event: string, input: unknown, options: Options): Promise<PendingHookCapture | undefined> { throw new HookSpoolFull();')}));}});`);
    const result = f.runFunctional("SessionStart", {}, { BUN_OPTIONS: `--preload=${preload}` });
    expect(result.exitCode).toBe(0);
    // Optional capture failure cannot discard known context; native timing is measured separately.
    expect(result.stdout.length).toBeGreaterThan(0);
    expect(JSON.parse(result.stdout.toString()).hookSpecificOutput.additionalContext).toContain(workMarker);
    const hooks = resolve(import.meta.dir, "../src/hooks.ts");
    const script = `import {runHook} from ${JSON.stringify(hooks)};console.log(JSON.stringify(await runHook('SessionStart',{cwd:${JSON.stringify(f.cwd)},prompt:'repeat capacity library'},{cwd:${JSON.stringify(f.cwd)},base:${JSON.stringify(f.base)}})));`;
    if (existsSync(marker)) rmSync(marker); // Native recovery must not load the capture database module.
    const library = Bun.spawnSync([process.execPath, "--smol", "--preload", preload, "-e", script], { cwd: f.cwd, env: { ...f.env, AMEM_TEST_LIBRARY_CLOCK: "1" }, stdout: "pipe", stderr: "pipe", timeout: 3000 });
    if (missingCapture) expect(existsSync(marker), library.stderr.toString()).toBe(false);
    expect(library.exitCode, library.stderr.toString()).toBe(0);
    const receipt = JSON.parse(library.stdout.toString());
    expect(receipt).toHaveProperty("output");
    expect(receipt.output.hookSpecificOutput.additionalContext).toContain(workMarker);
    expect(receipt.output.hookSpecificOutput.additionalContext).toContain("capture cache missing");
    expect(receipt.captured).toBe(false); expect(receipt).not.toHaveProperty("pending");
  } finally { f.close(); }
});

test("SessionStart defers full-tier replay until a following hook despite available recovery time", async () => {
  const f = hookFixture(), preload = join(f.root, "late-brief.ts"), marker = join(f.root, "late-brief-observed"), home = process.env.HOME;
  try {
    await f.seed(); process.env.HOME = f.env.HOME;
    await seedHookBacklog({ cwd: f.cwd, base: f.base }, { active: 256, label: "late brief backlog" });
    writeFileSync(preload, `import {readFileSync,writeFileSync} from 'node:fs';let offset=0;
Object.defineProperty(performance,'now',{value:()=>offset,configurable:true});
globalThis.__lateBrief=(remaining)=>{offset+=Math.max(0,remaining-12);writeFileSync(${JSON.stringify(marker)},'observed');};
Bun.plugin({name:'late-brief-budget',setup(b){b.onLoad({filter:/[/]hook-project\\.ts$/},()=>({loader:'ts',contents:'export async function resolveHookProjectAsync(){return '+JSON.stringify(${JSON.stringify(f.project)})+';}'}));b.onLoad({filter:/[/]hook-native\\.ts$/},()=>({loader:'ts',contents:'export const hookMetadataDeadline=Symbol("hook metadata deadline");export async function hookProcessSignature(){return '+JSON.stringify('1'.repeat(64))+';}'}));b.onLoad({filter:/[/]hooks\\.ts$/},({path})=>{const source=readFileSync(path,'utf8'),anchor='    result.pending = !!pending && !result.captured;';if(source.split(anchor).length!==2)throw new Error('late brief anchor changed');return{loader:'ts',contents:source.replace(anchor,'globalThis.__lateBrief(remaining());'+anchor)};});}});`);
    // This is an ordering regression with host-only identity/clock ports, not a native R2 timing measurement.
    // Actual native boot/deadline behavior is covered by the dedicated budget and cold-stage scripts.
    const hooks = resolve(import.meta.dir, "../src/hooks.ts");
    const script = `import {runHook} from ${JSON.stringify(hooks)};console.log(JSON.stringify(await runHook('SessionStart',{cwd:${JSON.stringify(f.cwd)},prompt:'late brief current event'},{cwd:${JSON.stringify(f.cwd)},base:${JSON.stringify(f.base)}})));`;
    const result = Bun.spawnSync([process.execPath, "--smol", "--preload", preload, "-e", script], { cwd: f.cwd, env: f.env, stdout: "pipe", stderr: "pipe", timeout: 3000 });
    expect(result.exitCode, result.stderr.toString()).toBe(0); expect(existsSync(marker)).toBe(true);
    expect(JSON.parse(result.stdout.toString()).output.hookSpecificOutput.additionalContext).toContain(workMarker);
    expect(f.rows().filter(row => row.excerpt.startsWith("late brief backlog "))).toHaveLength(0);
    const pending = () => [join(f.base, "hook-spool"), join(f.base, "hook-spool", ".capacity")]
      .reduce((count, dir) => count + (existsSync(dir) ? readdirSync(dir).filter(name => name.startsWith("hook-")).length : 0), 0);
    const baselineRows = f.rows().length;
    expect(pending()).toBe(257); // The deferred brief leaves all 256 pre-quota records and its reserve row intact.
    const replay = f.runFunctional("PostToolUse", { prompt: "following hook owns deferred replay" });
    expect(replay.exitCode, replay.stderr.toString()).toBe(0);
    expect(f.rows().filter(row => row.excerpt.startsWith("late brief backlog ")).length).toBeGreaterThan(0);
    const lost = readMetrics(f.base).filter(row => row.captureDropReason === "scope_capacity").reduce((sum, row) => sum + (row.captureDrops ?? 0), 0);
    expect(f.rows().length - baselineRows + pending() + lost).toBe(258);
  } finally { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; f.close(); }
});
