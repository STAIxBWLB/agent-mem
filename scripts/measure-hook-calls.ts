/**
 * #698 T1 (measurement only): per-call hook cost attribution with the command line `amem setup` installs,
 * `bun --smol <root>/bin/amem.js hook <Event>` (src/setup.ts:268), so bin/amem.js does not re-exec.
 *
 * One harness. Each call runs as a child with a BUN_OPTIONS preload that records numeric marks only:
 * the existing literal anchors from test/fakes/hook-stage-preload.ts plus the few below, each validated to
 * occur exactly once in the source before any run. Per event and project-cache state (miss, hit) it reports
 * every stage's p50, its share of the p50 outer wall and its rank, and names any stage at or above a quarter.
 *
 * --startup-gap explains why one `bun --smol` start measured 4 ms in #694 and about 36-42 ms in #694 T1.
 * --inventory lists every launch command `amem setup` writes per host and whether it carries --smol.
 * No product code changes; nothing here runs on a capture path.
 * ponytail: marks are wall-clock points in one process; overlapping async stages are reported as intervals, not
 * exclusive slices, so shares can sum above 100%. Upgrade: a per-stage exclusive-time sampler if ranking needs it.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { hookFixture } from "../test/fakes/hooks-fixture.ts";
import { instrument, instrumentedFiles } from "./hook-call-marks.ts";

export const callEvents = ["PreToolUse", "PostToolUse", "UserPromptSubmit", "SessionStart"] as const;
type CallEvent = typeof callEvents[number];

/** Fail before measuring when any anchor has drifted from the source. */
export function validateCallAnchors(root: string): void {
  for (const file of instrumentedFiles()) instrument(file, readFileSync(join(root, file), "utf8"));
}

function preloadSource(root: string, trace: string, failure: string): string {
  const worker = join(root, "src/session-brief-worker.ts");
  return `const bootAt=performance.timeOrigin+performance.now();
const {appendFileSync,readFileSync}=await import('node:fs');
const {instrument}=await import(${JSON.stringify(join(import.meta.dir, "hook-call-marks.ts"))});
const child=process.argv[1]===${JSON.stringify(worker)},file=${JSON.stringify(trace)};
const samples=[];const note=(stage)=>{if(samples.length<512)samples.push({child,stage,at:performance.timeOrigin+performance.now()});};
process.on('exit',()=>appendFileSync(file,samples.map(row=>JSON.stringify(row)).join('\\n')+'\\n'));
samples.push({child,stage:'boot',at:bootAt});globalThis.__amemHookStage=note;note('preload');
Bun.plugin({name:'hook-call-marks',setup(b){b.onLoad({filter:/[/]src[/](hooks|hook-spool|hook-project|hook-native|session-brief|session-brief-worker)\\.ts$|[/]bin[/]amem\\.js$/},({path})=>{
 const rel=path.endsWith('/bin/amem.js')?'bin/amem.js':'src/'+path.slice(path.lastIndexOf('/src/')+5);
 try{return {loader:path.endsWith('.js')?'js':'ts',contents:instrument(rel,readFileSync(path,'utf8'))};}
 catch(error){appendFileSync(${JSON.stringify(failure)},String(error)+'\\n');throw error;}});}});
const spawn=Bun.spawn.bind(Bun),sync=Bun.spawnSync.bind(Bun);
Bun.spawn=(argv,options)=>{const w=Array.isArray(argv)&&argv.includes(${JSON.stringify(worker)});note(w?'worker-spawn':'native-spawn-start');const p=spawn(argv,options);p.exited.then(()=>note(w?'worker-reaped':'native-spawn-end'));return p;};
Bun.spawnSync=(argv,options)=>{const git=Array.isArray(argv)&&argv[0]==='git';note(git?'git-start':'sync-start');const r=sync(argv,options);note(git?'git-end':'sync-end');return r;};`;
}

/** Child stderr from the error line (Bun prints the code frame first), else its end; at most 400 characters. */
function stderrExcerpt(diagnostic: string): string {
  const errorAt = diagnostic.search(/^(?:\w*Error|error):/m);
  return (errorAt < 0 ? diagnostic.slice(-400) : diagnostic.slice(errorAt, errorAt + 400)).trim() || "(empty)";
}

export interface CallSample { event: CallEvent; cache: "miss" | "hit"; wallMs: number; exit: number | null; marks: { child: boolean; stage: string; ms: number }[] }

/** Runs one installed-form hook call and returns its marks relative to the parent's spawn. */
function runCall(root: string, f: ReturnType<typeof hookFixture>, event: CallEvent, cache: "miss" | "hit", run: number, preload: string, trace: string, failure: string): CallSample {
  if (cache === "miss") rmSync(join(f.base, "hook-project"), { recursive: true, force: true });
  writeFileSync(trace, "", { mode: 0o600 });
  const payload = { session_id: `calls-${run}`, hook_event_name: event, cwd: f.cwd, prompt: `call ${run}`, tool_name: "Bash", tool_input: { command: `echo ${run}` }, tool_response: { stdout: "ok" } };
  const started = performance.timeOrigin + performance.now();
  const result = Bun.spawnSync([process.execPath, "--smol", join(root, "bin/amem.js"), "hook", event], { cwd: f.cwd, env: { ...f.env, BUN_OPTIONS: `--preload=${preload}` },
    stdin: Buffer.from(JSON.stringify(payload)), stdout: "pipe", stderr: "pipe", timeout: 10000 });
  const wallMs = performance.timeOrigin + performance.now() - started;
  const anchorFailure = readFileSync(failure, "utf8").trim();
  if (anchorFailure) throw new Error(`measure-hook-calls ${event} ${cache} run ${run}: preload anchor failed: ${anchorFailure}; update callAnchors in scripts/hook-call-marks.ts to the current source and rerun`);
  if (result.exitCode !== 0) throw new Error(`measure-hook-calls ${event} ${cache} run ${run}: exit ${result.exitCode} signal ${result.signalCode ?? "none"}, stderr: ${stderrExcerpt(result.stderr.toString())}; check that ${root}/bin/amem.js hook ${event} runs from that root and rerun`);
  const marks = readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { child: boolean; stage: string; at: number })
    .map(row => ({ child: row.child, stage: row.stage, ms: Math.round((row.at - started) * 100) / 100 }));
  return { event, cache, wallMs, exit: result.exitCode, marks };
}

const first = (s: CallSample, stage: string, child = false) => s.marks.find(m => m.child === child && m.stage === stage)?.ms;
const last = (s: CallSample, stage: string, child = false) => [...s.marks].reverse().find(m => m.child === child && m.stage === stage)?.ms;
const pairSum = (s: CallSample, start: string, end: string, from = -Infinity, to = Infinity) => {
  let total = 0, count = 0, open: number | undefined;
  for (const m of s.marks) if (!m.child && m.ms >= from && m.ms <= to) {
    if (m.stage === start) open = m.ms; else if (m.stage === end && open !== undefined) { total += m.ms - open; count++; open = undefined; }
  }
  return { total, count };
};

/** Stage intervals for one call. Missing marks yield undefined (the stage did not run). */
export function callStages(s: CallSample): Record<string, number | undefined> {
  const entry = first(s, "parent-entry"), projStart = first(s, "parent-project-start") ?? first(s, "git-path-start"), projDone = last(s, "parent-project-done") ?? last(s, "project-cache-hit") ?? last(s, "cache-publication-start");
  const spawned = first(s, "worker-spawn"), reaped = last(s, "worker-reaped"), output = last(s, "output-ready");
  const diff = (a?: number, b?: number) => a !== undefined && b !== undefined ? Math.round((b - a) * 100) / 100 : undefined;
  const git = pairSum(s, "git-start", "git-end", projStart, projDone), native = pairSum(s, "native-spawn-start", "native-spawn-end");
  return {
    "runtime start": first(s, "boot"),
    "measurement preload": diff(first(s, "boot"), first(s, "preload")),
    "module load": diff(first(s, "preload"), entry ?? first(s, "intake-start")),
    "stdin intake": diff(first(s, "intake-start"), first(s, "parent-entry") ?? first(s, "stage-start")),
    "project resolution": diff(projStart, projDone),
    "project git spawns (count)": git.count + native.count,
    "project git spawns (ms)": Math.round((git.total + native.total) * 100) / 100,
    "screen": diff(first(s, "screen-start"), first(s, "screen-done")),
    "spool write": diff(first(s, "screen-done"), first(s, "stage-done")),
    "worker spawn to reap": diff(spawned, reaped),
    "output": diff(reaped ?? first(s, "stage-done"), output),
    "exit after output": diff(output, s.wallMs),
  };
}

const p50 = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? Math.round(((s[(s.length - 1) >> 1]! + s[s.length >> 1]!) / 2) * 100) / 100 : undefined; };

export function summarize(samples: CallSample[]) {
  const outer = p50(samples.map(s => s.wallMs))!;
  const per = samples.map(callStages), names = Object.keys(per[0] ?? {});
  const stages = names.map(stage => {
    const values = per.map(row => row[stage]).filter((v): v is number => v !== undefined);
    const value = p50(values), counting = stage.endsWith("(count)");
    return { stage, p50: value, ran: `${values.length}/${samples.length}`, share: value === undefined || counting ? undefined : Math.round(value / outer * 1000) / 10 };
  });
  const ranked = stages.filter(s => s.share !== undefined).sort((a, b) => b.share! - a.share!);
  ranked.forEach((s, i) => Object.assign(s, { rank: i + 1 }));
  return { event: samples[0]!.event, cache: samples[0]!.cache, runs: samples.length, outerWallP50: outer, stages,
    quarterStages: ranked.filter(s => s.share! >= 25 && s.stage !== "project git spawns (ms)").map(s => s.stage) };
}

export function measureCalls(root: string, runs: number, events: readonly CallEvent[] = callEvents) {
  validateCallAnchors(root);
  const f = hookFixture(), dir = mkdtempSync(join(tmpdir(), "amem-hook-calls-"));
  const preload = join(dir, "preload.ts"), trace = join(dir, "trace.jsonl"), failure = join(dir, "failure.txt");
  writeFileSync(preload, preloadSource(root, trace, failure), { mode: 0o600 });
  writeFileSync(failure, "", { mode: 0o600 });
  try {
    const out = [];
    for (const event of events) for (const cache of ["miss", "hit"] as const) {
      const samples: CallSample[] = [];
      runCall(root, f, event, "hit", -1, preload, trace, failure); // warm the OS file cache and the project cache once
      for (let run = 0; run < runs; run++) {
        if (cache === "hit") runCall(root, f, event, "hit", run, preload, trace, failure); // keeps the cache warm right before the measured call
        samples.push(runCall(root, f, event, cache, run, preload, trace, failure));
      }
      out.push({ summary: summarize(samples), sample: samples[0] });
    }
    return out;
  } finally { f.close(); rmSync(dir, { recursive: true, force: true }); }
}

/** #694 measured 4 ms, #694 T1 about 36-42 ms for "one bun --smol start". This separates the candidate causes. */
export function startupGap(runs: number) {
  const f = hookFixture(), scratch = mkdtempSync(join(tmpdir(), "amem-start-")), small = join(scratch, "small"); mkdirSync(small);
  const time = (argv: string[], cwd?: string, env?: NodeJS.ProcessEnv, stdin?: Buffer) => {
    const at = performance.now(), child = Bun.spawnSync(argv, { cwd, env, stdin, stdout: "pipe", stderr: "pipe" }), ms = performance.now() - at;
    if (child.exitCode !== 0) throw new Error(`measure-hook-calls --startup-gap: ${argv.join(" ")} in ${cwd ?? process.cwd()} exited ${child.exitCode} signal ${child.signalCode ?? "none"}, stderr: ${stderrExcerpt(child.stderr.toString())}; check that ${process.execPath} starts from that directory and rerun`);
    return ms;
  };
  const smol = [process.execPath, "--smol", "-e", "0"], empty = [process.execPath, "--smol", "-e", ""];
  const shellLine = `'${process.execPath.replaceAll("'", "'\\''")}' --smol -e 0`;
  const cases: [string, () => number][] = [
    ["bun --smol -e '' (the #694 form)", () => time(empty)],
    ["bun --smol -e 0", () => time(smol)],
    ["bun --smol -e 0, fixture env (private HOME)", () => time(smol, undefined, f.env)],
    ["bun --smol -e 0, piped stdin", () => time(smol, undefined, undefined, Buffer.from("{}"))],
    ["bun --smol -e 0, cwd = fixture project", () => time(smol, f.cwd)],
    [`bun --smol -e 0, cwd = os.tmpdir() (${tmpdir()})`, () => time(smol, tmpdir())],
    ["bun --smol -e 0, cwd = a small new dir under os.tmpdir()", () => time(smol, small)],
    ["bun --smol -e 0, cwd = /tmp", () => time(smol, "/tmp")],
    // Launch-parent control: the same start via /bin/sh -c (how a host runs the installed hook string), with sh alone as its baseline.
    ["shell-launched: /bin/sh -c ':' (shell baseline)", () => time(["/bin/sh", "-c", ":"])],
    ["shell-launched: /bin/sh -c 'bun --smol -e 0'", () => time(["/bin/sh", "-c", shellLine])],
    ["shell-launched: /bin/sh -c 'bun --smol -e 0', cwd = fixture project", () => time(["/bin/sh", "-c", shellLine], f.cwd)],
    ["shell-launched: /bin/sh -c 'bun --smol -e 0', cwd = /tmp", () => time(["/bin/sh", "-c", shellLine], "/tmp")],
  ];
  try {
    return cases.map(([name, fn]) => { fn(); return { case: name, p50: p50(Array.from({ length: runs }, fn)) }; });
  } finally { f.close(); rmSync(scratch, { recursive: true, force: true }); }
}

/** Every launch command `amem setup` writes, by host: planSetup in preview mode with a private HOME, nothing applied. */
export async function launchInventory() {
  const { planSetup, SETUP_TARGETS } = await import("../src/setup.ts");
  const f = hookFixture(), entry = resolve(import.meta.dir, "../bin/amem.js");
  try {
    return SETUP_TARGETS.map(target => {
      try {
        const env = { ...f.env, JCODE_HOME: join(f.root, "jcode") };
        const plan = planSetup(target, "preview", { env, bun: process.execPath, entry, cwd: f.cwd, native: () => {}, geminiVersion: "0.67.0" });
        const action = plan.actions.find(row => row.target === target);
        const launches = [
          ...(action?.registration ? [{ kind: "mcp", command: action.registration.join(" ") }] : []),
          ...(action?.hooks ?? []).map(hook => ({ kind: `hook ${hook.event}`, command: hook.command })),
        ].map(row => ({ ...row, command: row.command.split(process.execPath).join("<bun>").split(entry).join("<entry>"), smol: /(^|[\s'])--smol([\s']|$)/.test(row.command) }));
        return { target, lifecycle: action?.lifecycle, launches };
      } catch (error) { return { target, error: String((error as Error).message ?? error).slice(0, 200) }; }
    });
  } finally { f.close(); }
}

if (import.meta.main) {
  const usage = "use --runs <positive integer>, --root <package root>, --events <comma-separated subset of " + callEvents.join(",") + "> and rerun";
  const arg = (name: string) => {
    const i = process.argv.indexOf(name);
    if (i < 0) return undefined;
    const value = process.argv[i + 1];
    if (value === undefined || value.startsWith("--")) { console.error(`measure-hook-calls: ${name} needs a value; ${usage}`); process.exit(2); }
    return value;
  };
  const runsArg = arg("--runs"), runs = runsArg === undefined ? 10 : Number(runsArg);
  if (!Number.isSafeInteger(runs) || runs < 1) { console.error(`measure-hook-calls: --runs ${runsArg} is not a positive integer; ${usage}`); process.exit(2); }
  const rootArg = arg("--root"), eventsArg = arg("--events");
  const root = resolve(rootArg ?? resolve(import.meta.dir, ".."));
  const events = (eventsArg?.split(",") ?? callEvents) as CallEvent[];
  const unknownEvents = events.filter(event => !callEvents.includes(event));
  if (unknownEvents.length) { console.error(`measure-hook-calls: unknown --events ${unknownEvents.join(",")}; use a comma-separated subset of ${callEvents.join(",")} and rerun`); process.exit(2); }
  if (process.argv.includes("--startup-gap")) { for (const row of startupGap(runs)) console.log(JSON.stringify(row)); process.exit(0); }
  if (process.argv.includes("--inventory")) { console.log(JSON.stringify(await launchInventory(), null, 1)); process.exit(0); }
  // The fixture cwd lives under os.tmpdir(); Bun's start scales with that directory (see --startup-gap), so record it.
  let tmpEntries: number | undefined; try { tmpEntries = (await import("node:fs")).readdirSync(tmpdir()).length; } catch { /* reported as unknown */ }
  console.log(JSON.stringify({ tmpdir: tmpdir(), tmpdirEntries: tmpEntries ?? null, bun: Bun.version, platform: process.platform }));
  for (const row of measureCalls(root, runs, events)) console.log(JSON.stringify(row.summary));
}
