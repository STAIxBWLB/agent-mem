import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { hookFixture, workMarker } from "./fakes/hooks-fixture.ts";
import { hookCaptureScope } from "../src/hook-spool.ts";
import { resolveHookProject } from "../src/hook-project.ts";

const fixtures: ReturnType<typeof hookFixture>[] = [], originalHome = process.env.HOME;
afterEach(() => { if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome; for (const f of fixtures.splice(0)) f.close(); });
function fixture() { const f = hookFixture(); fixtures.push(f); process.env.HOME = f.env.HOME; return f; }
function binding(f: ReturnType<typeof hookFixture>) { const scope = hookCaptureScope(f.cwd, f.base); expect(scope).toBeDefined(); return { cwd: f.cwd, base: f.base, scope: scope!, timeRemaining: () => 3000 }; }
function cache(f: ReturnType<typeof hookFixture>) { return join(f.base, "hook-project", readdirSync(join(f.base, "hook-project"))[0]!); }
function noGit(f: ReturnType<typeof hookFixture>) {
  const preload = join(f.root, "refuse-git.ts"), worker = resolve(import.meta.dir, "../src/session-brief-worker.ts");
  const marker = join(f.root, "refused-git-attempt");
  writeFileSync(preload, `import {appendFileSync} from 'node:fs';const worker=${JSON.stringify(worker)},preload=${JSON.stringify(preload)},marker=${JSON.stringify(marker)},spawn=Bun.spawn.bind(Bun),sync=Bun.spawnSync.bind(Bun);
const git=(argv)=>Array.isArray(argv)&&(argv.includes('remote')||argv.includes('rev-parse'));
const refuse=(port)=>{appendFileSync(marker,port+'\\n');throw new Error('unexpected native Git query');};
Bun.spawn=(argv,options)=>{if(git(argv)&&argv[0]==='/bin/sh'&&argv[3]==='amem-hook-native')return refuse('parent');return spawn(Array.isArray(argv)&&argv[2]===worker?[argv[0],argv[1],'--preload',preload,...argv.slice(2)]:argv,options);};
Bun.spawnSync=(argv,options)=>{if(git(argv))return refuse('worker');return sync(argv,options);};`);
  return { BUN_OPTIONS: `--preload=${preload}` };
}

test("a native-validated cached identity removes Git from SessionStart while preserving known work", async () => {
  const f = fixture(); await f.seed();
  expect(resolveHookProject(binding(f))).toBe(f.project);
  expect(statSync(cache(f)).mode & 0o777).toBe(0o600); expect(statSync(join(f.base, "hook-project")).mode & 0o777).toBe(0o700);
  const result = f.runFunctional("SessionStart", {}, noGit(f));
  expect(result.exitCode).toBe(0); expect(result.stdout.length).toBeGreaterThan(0);
  expect(JSON.parse(result.stdout.toString()).hookSpecificOutput.additionalContext).toContain(workMarker);
  expect(existsSync(join(f.root, "refused-git-attempt"))).toBe(false);
  // The same fixture without a valid receipt must really reach the refused Git port.
  rmSync(cache(f));
  expect(f.runFunctional("SessionStart", {}, noGit(f)).stdout.length).toBe(0);
  // A cache miss starts the two independently refused parent-side identity queries.
  expect(readFileSync(join(f.root, "refused-git-attempt"), "utf8").trim().split("\n")).toEqual(["parent", "parent"]);
});

test("origin changes and malformed, oversized or linked cache entries cannot reuse a project", async () => {
  const f = fixture(); await f.seed(); const initial = binding(f);
  expect(resolveHookProject(initial)).toBe(f.project);
  const file = cache(f), original = readFileSync(file, "utf8"), target = join(f.root, "foreign-cache");
  for (const text of ["{", "x".repeat(5000)]) {
    writeFileSync(file, text, { mode: 0o600 });
    expect(f.runFunctional("SessionStart", {}, noGit(f)).stdout.length).toBe(0);
  }
  rmSync(file); writeFileSync(target, original, { mode: 0o600 }); symlinkSync(target, file);
  expect(f.runFunctional("SessionStart", {}, noGit(f)).stdout.length).toBe(0);
  rmSync(file); writeFileSync(file, original, { mode: 0o600 });
  const changed = Bun.spawnSync(["git", "-C", f.cwd, "remote", "add", "origin", "https://example.invalid/another/repository.git"], { env: f.env, stdout: "pipe", stderr: "pipe", timeout: 3000 });
  expect(changed.exitCode).toBe(0); expect(hookCaptureScope(f.cwd, f.base)).not.toBe(initial.scope);
  expect(f.runFunctional("SessionStart", {}, noGit(f)).stdout.length).toBe(0);
  expect(() => resolveHookProject(initial)).toThrow("scope changed");
  expect(resolveHookProject(binding(f))).not.toBe(f.project);
});

test("a cache receipt with the wrong executable revision is a miss, not trusted metadata", async () => {
  const f = fixture(); await f.seed(); resolveHookProject(binding(f));
  const file = cache(f), value = JSON.parse(readFileSync(file, "utf8"));
  value.binary = "0".repeat(64); writeFileSync(file, JSON.stringify(value)); chmodSync(file, 0o600);
  expect(f.runFunctional("SessionStart", {}, noGit(f)).stdout.length).toBe(0);
  expect(existsSync(file)).toBe(true);
  // A different actual PATH binary must invalidate even a structurally valid prior receipt.
  resolveHookProject(binding(f));
  const bin = join(f.root, "bin"); mkdirSync(bin); writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 77\n", { mode: 0o700 });
  expect(f.runFunctional("SessionStart", {}, { PATH: `${bin}:${f.env.PATH}` }).stdout.length).toBe(0);
});

test("derived project cache stays bounded and old HOME bindings cannot be reused", async () => {
  const f = fixture(); await f.seed();
  const dir = join(f.base, "hook-project"); mkdirSync(dir, { mode: 0o700 });
  for (let i = 0; i < 128; i++) writeFileSync(join(dir, `occupied-${i}`), "{}", { mode: 0o600 });
  expect(resolveHookProject(binding(f))).toBe(f.project); expect(readdirSync(dir)).toHaveLength(128);
  rmSync(dir, { recursive: true }); resolveHookProject(binding(f));
  const home = join(f.root, "another-home"); mkdirSync(home);
  expect(f.runFunctional("SessionStart", {}, { ...noGit(f), HOME: home }).stdout.length).toBe(0);
});

test("a changed Git-format or HEAD validity cannot hide behind the pending-capture semantic stamp", async () => {
  const f = fixture(); await f.seed(); const initial = binding(f); resolveHookProject(initial);
  const config = join(f.cwd, ".git", "config"), head = join(f.cwd, ".git", "HEAD");
  const configText = readFileSync(config, "utf8"), headText = readFileSync(head, "utf8");
  writeFileSync(config, configText.replace(/repositoryformatversion\s*=\s*0/, "repositoryformatversion = 999"));
  expect(hookCaptureScope(f.cwd, f.base)).toBe(initial.scope);
  expect(f.runFunctional("SessionStart", {}, noGit(f)).stdout.length).toBe(0);
  writeFileSync(config, configText); writeFileSync(head, "invalid HEAD\n");
  expect(hookCaptureScope(f.cwd, f.base)).toBe(initial.scope);
  expect(f.runFunctional("SessionStart", {}, noGit(f)).stdout.length).toBe(0);
  writeFileSync(head, headText);
  expect(JSON.parse(f.runFunctional("SessionStart", {}, noGit(f)).stdout.toString()).hookSpecificOutput.additionalContext).toContain(workMarker);
});

test("the shared alias reader leaf resolves an alias without loading SQLite mutation machinery", () => {
  const f = fixture(), preload = join(f.root, "no-sqlite.ts"), marker = join(f.root, "early-sqlite");
  const aliases = resolve(import.meta.dir, "../src/memory/aliases.ts");
  writeFileSync(preload, `import {writeFileSync} from 'node:fs';Bun.plugin({name:'alias-sqlite-tripwire',setup(b){b.onLoad({filter:/memory\\/mutation\\.ts$/},()=>{writeFileSync(${JSON.stringify(marker)},'early');throw new Error('SQLite on alias-only read');});}});`);
  const script = `import {appendAlias,resolveAlias} from ${JSON.stringify(aliases)};appendAlias(${JSON.stringify(f.base)},{alias:'legacy',key:'canonical',actor:'fixture',machine:'0000000000000000'});console.log(resolveAlias(${JSON.stringify(f.base)},'legacy'));`;
  const result = Bun.spawnSync([process.execPath, "--smol", "--preload", preload, "-e", script], { cwd: f.cwd, env: f.env, stdout: "pipe", stderr: "pipe", timeout: 3000 });
  expect(result.stdout.toString(), `early SQLite attempted=${existsSync(marker)}`).toBe("canonical\n");
  expect(result.exitCode).toBe(0); expect(existsSync(marker)).toBe(false);
});

for (const legacy of ["branches", "remotes"]) test(`legacy ${legacy}/origin changes invalidate pending scope and cached project`, async () => {
  const f = fixture(); await f.seed();
  const dir = join(f.cwd, ".git", legacy); mkdirSync(dir, { recursive: true });
  const file = join(dir, "origin");
  const remote = (name: string) => legacy === "branches" ? `https://example.invalid/${name}.git\n` : `URL: https://example.invalid/${name}.git\n`;
  writeFileSync(file, remote("project-a"));
  const before = binding(f), projectA = resolveHookProject(before);
  writeFileSync(file, remote("project-b"));
  expect(hookCaptureScope(f.cwd, f.base)).not.toBe(before.scope);
  expect(() => resolveHookProject(before)).toThrow("scope changed");
  expect(resolveHookProject(binding(f))).not.toBe(projectA);
});

test("a local key from a symlinked core.worktree is never cached", () => {
  const f = fixture(), target = join(f.root, "other-worktree"), link = join(f.root, "worktree-link");
  mkdirSync(target); symlinkSync(target, link);
  const result = Bun.spawnSync(["git", "-C", f.cwd, "config", "core.worktree", link], { env: f.env, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode).toBe(0);
  resolveHookProject(binding(f));
  expect(existsSync(join(f.base, "hook-project"))).toBe(false);
});

function filled(f: ReturnType<typeof fixture>, count = 128) {
  const dir = join(f.base, "hook-project");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = (cwd: string) => join(dir, createHash("sha256").update(cwd).digest("hex") + ".json");
  const keys = { schema: "agent-mem.hook-project/v1", project: f.project, scope: "a".repeat(64), validity: "b".repeat(64), binary: "c".repeat(64) };
  const rows = Array.from({ length: count }, (_, i) => {
    const cwd = join(f.root, "previous-" + i);
    mkdirSync(cwd);
    writeFileSync(file(cwd), JSON.stringify({ ...keys, cwd }), { mode: 0o600 });
    utimesSync(file(cwd), 100 + i, 100 + i);
    return { file: file(cwd), cwd };
  });
  return { dir, rows, target: file(f.cwd) };
}

test("#930 maintenance admits a new cwd over a newer missing directory, then serves a verified hit", () => {
  const f = fixture(), { dir, rows, target } = filled(f), missing = rows[111]!;
  rmSync(missing.cwd, { recursive: true });
  expect(resolveHookProject(binding(f))).toBe(f.project);
  expect(existsSync(target)).toBe(false); // SessionStart has no maintenance budget.
  expect(resolveHookProject({ ...binding(f), maintainCache: true })).toBe(f.project);
  expect(readdirSync(dir)).toHaveLength(128);
  expect(existsSync(missing.file)).toBe(false);
  expect(existsSync(rows[0]!.file)).toBe(true);
  expect(JSON.parse(readFileSync(target, "utf8")).cwd).toBe(f.cwd);
  expect(resolveHookProject({ ...binding(f), maintainCache: true, gitRead() { throw Error("unexpected Git"); } })).toBe(f.project);
});

test("#930 a full live cache breaks an oldest mtime tie by filename", () => {
  const f = fixture(), { dir, rows, target } = filled(f);
  const pair = [rows[0]!.file, rows[1]!.file].sort();
  for (const file of pair) utimesSync(file, 100, 100);
  expect(resolveHookProject({ ...binding(f), maintainCache: true })).toBe(f.project);
  expect(readdirSync(dir)).toHaveLength(128);
  expect(existsSync(pair[0]!)).toBe(false);
  expect(existsSync(pair[1]!)).toBe(true);
  expect(existsSync(target)).toBe(true);
});

test("#930 full live cache replaces only the oldest valid binding and leaves a fresh publisher alone", () => {
  const f = fixture(), { dir, rows, target } = filled(f, 127);
  const temporary = join(dir, "." + "a".repeat(64) + "-" + "b".repeat(24));
  writeFileSync(temporary, "in progress", { mode: 0o600 });
  expect(resolveHookProject({ ...binding(f), maintainCache: true })).toBe(f.project);
  expect(readdirSync(dir)).toHaveLength(128);
  expect(readFileSync(temporary, "utf8")).toBe("in progress");
  expect(existsSync(rows[0]!.file)).toBe(false);
  expect(existsSync(rows[1]!.file)).toBe(true);
  expect(existsSync(target)).toBe(true);
});

test("#930 no linked, mismatched, unsafe or unknown entry is an eviction candidate", () => {
  const f = fixture(), { dir, rows, target } = filled(f);
  const outside = join(f.root, "private");
  fs.renameSync(rows[0]!.file, outside);
  symlinkSync(outside, rows[0]!.file);
  fs.linkSync(rows[1]!.file, join(f.root, "alias"));
  writeFileSync(rows[2]!.file, readFileSync(rows[3]!.file));
  chmodSync(rows[3]!.file, 0o644);
  for (const { file } of rows.slice(4)) writeFileSync(file, "{}");
  const before = readdirSync(dir).sort();
  expect(resolveHookProject({ ...binding(f), maintainCache: true })).toBe(f.project);
  expect(readdirSync(dir).sort()).toEqual(before);
  expect(existsSync(target)).toBe(false);
});

test("#930 a link in the incoming slot cannot be replaced as a cache refresh", () => {
  const f = fixture(), { dir, rows, target } = filled(f, 127);
  symlinkSync(rows[0]!.file, target);
  expect(resolveHookProject({ ...binding(f), maintainCache: true })).toBe(f.project);
  expect(fs.readlinkSync(target)).toBe(rows[0]!.file);
  expect(readdirSync(dir)).toHaveLength(128);
});

test("#930 a fresh temp claiming the vacancy during publication survives and prevents overfill", () => {
  const f = fixture(), { dir, target } = filled(f);
  const competing = join(dir, "." + "b".repeat(64) + "-" + "d".repeat(24)), actual = fs.openSync;
  let reserved = false;
  const open = spyOn(fs, "openSync").mockImplementation((...args) => {
    if (!reserved && args[1] === "wx" && String(args[0]).startsWith(dir + "/.")) {
      reserved = true;
      writeFileSync(competing, "other publisher", { mode: 0o600 });
    }
    return actual(...args);
  });
  try {
    expect(resolveHookProject({ ...binding(f), maintainCache: true })).toBe(f.project);
    expect(readFileSync(competing, "utf8")).toBe("other publisher");
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(dir)).toHaveLength(128);
  } finally { open.mockRestore(); }
});

test("#930 an expiring budget abandons the victim scan without changing the resolved identity", () => {
  const f = fixture(), { dir, target } = filled(f), actual = fs.openSync;
  let reads = 0;
  const open = spyOn(fs, "openSync").mockImplementation((...args) => {
    if (String(args[0]).startsWith(dir + "/")) reads++;
    return actual(...args);
  });
  let skips = 0;
  try {
    expect(resolveHookProject({ ...binding(f), maintainCache: true, timeRemaining: () => reads >= 8 ? 4 : 3000, onCacheSkip: () => { skips++; } })).toBe(f.project);
    expect(reads).toBe(8);
    expect(skips).toBe(1);
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(dir)).toHaveLength(128);
  } finally { open.mockRestore(); }
});

test("#1232 only the 5 ms publication limit reports a cache skip", () => {
  const f = fixture(), target = filled(f, 0).target;
  let skips = 0;
  const resolveWith = (change: object) => {
    skips = 0;
    expect(resolveHookProject({ ...binding(f), onCacheSkip: () => { skips++; }, ...change })).toBe(f.project);
    return { skips, cached: existsSync(target) };
  };
  expect(resolveWith({ timeRemaining: () => 5 })).toEqual({ skips: 1, cached: false });
  // Time runs out after the temporary file is reserved. The hook removes it and publishes nothing.
  const actual = fs.openSync;
  let reserved = false;
  const open = spyOn(fs, "openSync").mockImplementation((...args) => {
    if (args[1] === "wx") reserved = true;
    return actual(...args);
  });
  try { expect(resolveWith({ timeRemaining: () => reserved ? 5 : 3000 })).toEqual({ skips: 1, cached: false }); }
  finally { open.mockRestore(); }
  expect(reserved).toBe(true);
  expect(readdirSync(join(f.base, "hook-project"))).toEqual([]);
  // Publication is off, so there is nothing to skip.
  expect(resolveWith({ timeRemaining: () => 5, publishCache: false })).toEqual({ skips: 0, cached: false });
  expect(resolveWith({ timeRemaining: () => 5.1 })).toEqual({ skips: 0, cached: true });
  // A valid cache entry needs no publication, however late the call is.
  expect(resolveWith({ timeRemaining: () => 5 })).toEqual({ skips: 0, cached: true });
});

test("#1232 capacity, a linked slot and a file error never count as a cache skip", () => {
  const onCacheSkip = () => { throw Error("unexpected skip"); };
  const refused = (f: ReturnType<typeof fixture>, target: string) => {
    let skips = 0;
    expect(resolveHookProject({ ...binding(f), onCacheSkip: () => { skips++; } })).toBe(f.project);
    expect(skips).toBe(0);
    expect(fs.lstatSync(target, { throwIfNoEntry: false })?.isFile() ?? false).toBe(false);
  };
  const full = fixture(); refused(full, filled(full).target);
  const linked = fixture(), slot = filled(linked, 1); symlinkSync(slot.rows[0]!.file, slot.target); refused(linked, slot.target);
  const broken = fixture(), { target } = filled(broken, 0);
  const rename = spyOn(fs, "renameSync").mockImplementation(() => { throw Object.assign(Error("EIO"), { code: "EIO" }); });
  try { refused(broken, target); } finally { rename.mockRestore(); }
  // A failing observer cannot invalidate a resolved identity either.
  expect(resolveHookProject({ ...binding(broken), timeRemaining: () => 5, onCacheSkip })).toBe(broken.project);
});

test("#930 a publisher replacing the selected victim during inspection wins", () => {
  const f = fixture(), { rows, target } = filled(f), oldest = rows[0]!, actual = fs.lstatSync;
  let changed = false;
  const stat = spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
    if (!changed && args[0] === oldest.cwd) {
      changed = true;
      const next = join(f.root, "replacement");
      writeFileSync(next, readFileSync(oldest.file), { mode: 0o600 });
      fs.renameSync(next, oldest.file);
    }
    return Reflect.apply(actual, fs, args);
  }) as typeof fs.lstatSync);
  try {
    expect(resolveHookProject({ ...binding(f), maintainCache: true })).toBe(f.project);
    expect(changed).toBe(true);
    expect(existsSync(oldest.file)).toBe(true);
    expect(existsSync(target)).toBe(false);
  } finally { stat.mockRestore(); }
});

test("stale owned cache publication temps cannot fill the cwd cache", () => {
  const f = fixture(), dir = join(f.base, "hook-project"); mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 128; i++) {
    const file = join(dir, `.${i.toString(16).padStart(64, "0")}-${"a".repeat(24)}`);
    writeFileSync(file, "{}", { mode: 0o600 }); utimesSync(file, new Date(0), new Date(0));
  }
  resolveHookProject({ ...binding(f), maintainCache: true });
  expect(readdirSync(dir)).toHaveLength(1);
  expect(readdirSync(dir)[0]).toEndWith(".json");
});

test("SessionStart publication defers stale-temp maintenance until a maintenance-enabled publish", async () => {
  const f = fixture(); await f.seed();
  const dir = join(f.base, "hook-project"); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stale = join(dir, `.${"b".repeat(64)}-${"c".repeat(24)}`);
  writeFileSync(stale, "{}", { mode: 0o600 }); utimesSync(stale, new Date(0), new Date(0));
  const first = f.runFunctional("SessionStart");
  expect(first.stdout.length).toBeGreaterThan(0);
  expect(JSON.parse(first.stdout.toString()).hookSpecificOutput.additionalContext).toContain(workMarker);
  expect(existsSync(stale)).toBe(true);
  rmSync(join(dir, readdirSync(dir).find(name => name.endsWith(".json"))!));
  resolveHookProject({ ...binding(f), maintainCache: true });
  expect(existsSync(stale)).toBe(false);
});

test("parent identity receipt is ephemeral and rejects changed bindings without another native query", async () => {
  const { resolveHookProjectAsync, acceptHookProjectReceipt } = await import("../src/hook-project.ts");
  const f = fixture(); await f.seed();
  let receipt: import("../src/hook-project.ts").HookProjectReceipt | undefined;
  const options = binding(f);
  expect(await resolveHookProjectAsync({ ...options, prefetch: true, onResolved: value => { receipt = value; } }, { rssKB: 0, rawRssKB: 0 })).toBe(f.project);
  expect(receipt).toBeDefined();
  rmSync(join(f.base, "hook-project"), { recursive: true, force: true });
  expect(acceptHookProjectReceipt(receipt, options)).toBe(f.project);
  for (const change of [{ cwd: f.root }, { base: f.root }, { scope: "different" }, { binary: "different" }, { project: "" }, { extra: true }]) {
    expect(() => acceptHookProjectReceipt({ ...receipt, ...change }, options)).toThrow("receipt changed");
  }
  writeFileSync(join(f.cwd, ".git", "HEAD"), "invalid HEAD\n");
  expect(() => acceptHookProjectReceipt(receipt, options)).toThrow();
});
