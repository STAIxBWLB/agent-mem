import { afterEach, expect, test } from "bun:test";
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

test("worker receipt entry preserves resolver binding refusals", async () => {
  const { resolveHookProjectAsync } = await import("../src/hook-project.ts");
  const { acceptHookProjectReceipt } = await import("../src/hook-project-receipt.ts");
  const f = fixture();
  const options = binding(f);
  let receipt: import("../src/hook-project.ts").HookProjectReceipt | undefined;
  await resolveHookProjectAsync({ ...options, onResolved: value => { receipt = value; } }, { rssKB: 0, rawRssKB: 0 });
  expect(acceptHookProjectReceipt(receipt, options)).toBe(f.project);
  expect(() => acceptHookProjectReceipt({ ...receipt, binary: "different" }, options)).toThrow("project receipt changed");
  expect(() => acceptHookProjectReceipt(receipt, { ...options, scope: "different" })).toThrow("project scope changed");
  expect(() => resolveHookProject({ ...options, scope: "different" })).toThrow("project scope changed");
  expect(() => acceptHookProjectReceipt(receipt, { ...options, timeRemaining: () => 0 })).toThrow("project deadline");
  expect(() => resolveHookProject({ ...options, timeRemaining: () => 0 })).toThrow("project deadline");
});
