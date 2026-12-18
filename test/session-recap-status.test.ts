import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hookFixture } from "./fakes/hooks-fixture.ts";
import { buildCaptureBriefCache } from "../src/brief-capture.ts";
import { briefCacheFile, writeBriefCache } from "../src/brief-cache.ts";
import { machineId } from "../src/memory/machine.ts";
import { captureShardDir } from "../src/memory/shard.ts";
import { runCli } from "../src/cli.ts";
import { validateHookContextInput } from "../src/hook-spool.ts";
import { runHook } from "../src/hooks.ts";
import { resolveStatusProject } from "../src/session-start-input.ts";
import { appendAlias } from "../src/memory/aliases.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { readRootBindings, rootHash } from "../src/memory/roots.ts";
import { WorkListStore } from "../src/memory/work-lists.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { captureSessionKey } from "../src/memory/capture-input.ts";
import { appendMetrics, readMetrics } from "../src/memory/metrics.ts";

// Recap diagnostics expose fixed classes and counts only.
const clean: (() => void)[] = [];
const oldHome = process.env.HOME, oldAmem = process.env.AMEM_HOME, oldPeer = process.env.AGENTHUB_PEER_ID;
afterEach(() => {
  process.env.HOME = oldHome;
  if (oldAmem === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = oldAmem;
  if (oldPeer === undefined) delete process.env.AGENTHUB_PEER_ID; else process.env.AGENTHUB_PEER_ID = oldPeer;
  for (const close of clean.splice(0)) close();
});

function fixture() {
  delete process.env.AGENTHUB_PEER_ID;
  const f = hookFixture(); clean.push(f.close); process.env.HOME = f.env.HOME; process.env.AMEM_HOME = f.base;
  return f;
}
function seed(f: ReturnType<typeof fixture>, excerpts: readonly string[]) {
  const at = Date.now(), store = new CaptureStore({ memoryDir: f.base, project: f.project, cwd: f.cwd });
  try {
    excerpts.forEach((excerpt, index) => store.append({ project: f.project, agent: "claude", event: "Recap", session: captureSessionKey("prior-" + index), excerpt, at: new Date(at + index).toISOString(), paths: [] }));
    buildCaptureBriefCache(store, { base: f.base, project: f.project, cwd: f.cwd, builtThrough: store.briefCommitId });
    return store.dir;
  } finally { store.close(); }
}
const snapshot = (dir: string): Record<string, string> => {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    const stat = lstatSync(join(dir, name), { bigint: true });
    out[name] = [stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
  }
  return out;
};
const status = async (cwd: string) => JSON.parse(await runCli(["status", "--json"], { cwd, env: {}, stdinTTY: false, stdoutTTY: false })) as Record<string, unknown>;
const statusLine = async (cwd: string) => (await runCli(["status"], { cwd, env: {}, stdinTTY: false, stdoutTTY: false })).split("\n").find(line => line.includes("session recap"));
const bulletsOf = (message?: string) => message?.split("\n").filter(line => line.startsWith("- ")).length ?? 0;

// No capture.db in this fixture. Only the bound project's cache has the expected state.
function cacheAt(base: string, project: string, partial = false) {
  const directory = captureShardDir(base, project, machineId(base).id), section = "capture" as const;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const binding = { directory, project, section };
  writeBriefCache(binding, { schema: "agent-mem.brief-cache/v1", project, section, builtThrough: 1, captureSelection: 2, partial,
    rows: [{ source: "private-cache-source", data: "private-cache-value", partial: !partial }] }, 2);
  return briefCacheFile(binding, 2);
}

async function statusBinding(cwd: string, base: string, expectedCache: string) {
  const reports = () => Promise.all([["status"], ["status", "--json"]].map(args =>
    runCli(args, { cwd, env: {}, stdinTTY: false, stdoutTTY: false })));
  const existed = existsSync(base), before = snapshot(base), original = await reports();
  expect(JSON.parse(original[1]!).sessionRecap.captureBriefCache).toBe(expectedCache);
  expect(original[0]).toContain("capture cache " + expectedCache);
  const key = await resolveStatusProject(cwd, base, performance.now() + 2000);
  expect(await reports()).toEqual(original);
  expect(existsSync(base)).toBe(existed);
  expect(snapshot(base)).toEqual(before);
  return key;
}

test("#1023 status and SessionStart isolate Git routing, bind the physical cwd and apply current aliases on hits", async () => {
  const f = fixture(), other = hookFixture("https://example.invalid/other/project.git"); clean.push(other.close);
  const link = join(f.root, "linked-cwd"), cache = join(f.base, "hook-project");
  symlinkSync(f.cwd, link);
  const routing = { GIT_DIR: join(other.cwd, ".git"), GIT_WORK_TREE: other.cwd, GIT_CEILING_DIRECTORIES: f.root };
  const previous = Object.keys(routing).map(key => [key, process.env[key]] as const);
  try {
    Object.assign(process.env, routing);
    const start = (source: string) => runHook("SessionStart", { cwd: link, source }, { cwd: link, base: f.base }, { deadlineMs: 2000 });
    cacheAt(f.base, f.project, true);
    expect(await statusBinding(link, f.base, "partial")).toBe(f.project);
    await start("compact");
    expect(existsSync(cache)).toBe(false);
    expect(readRootBindings(f.base).get(rootHash(link))?.key).toBe(f.project);
    for (const key of ["alias-cold", "alias-warm"]) {
      appendAlias(f.base, { alias: f.project, key, actor: "fixture", machine: "fixture" });
      const canonical = new WorkListStore({ base: f.base, project: key, policy: () => true });
      try { await canonical.write("identity", { task: key, status: "doing" }); } finally { canonical.close(); }
      const file = cacheAt(f.base, key);
      expect(await statusBinding(link, f.base, "present")).toBe(key);
      unlinkSync(file);
      expect(await statusBinding(link, f.base, "missing")).toBe(key);
      const output = (await start("startup")).output;
      expect(output?.hookSpecificOutput.additionalContext).toContain(key);
      expect(readRootBindings(f.base).get(rootHash(link))?.key).toBe(f.project);
      expect(readdirSync(cache)).toHaveLength(1);
    }
  } finally {
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

for (const mode of ["outside", "no Git outside", "no Git inside"] as const) test("#1023 SessionStart and status agree " + mode, async () => {
  const f = fixture(), cwd = mode === "no Git inside" ? f.cwd : f.root, previous = process.env.PATH;
  const local = memoryProjectKey(cwd, { repositoryIsolation: true });
  try {
    if (mode !== "outside") {
      process.env.PATH = f.env.HOME;
      // The old direct lookup still invents a local key outside Git when there is no executable.
      if (mode === "no Git outside") expect(memoryProjectKey(cwd, { repositoryIsolation: true, strictGitErrors: true })).toBe(local);
    }
    const expected = mode === "outside" ? local : undefined;
    cacheAt(f.base, local);
    expect(await statusBinding(cwd, f.base, expected ? "present" : "unbound")).toBe(expected);
    const hook = await runHook("SessionStart", { cwd, source: "startup" }, { cwd, base: f.base }, { deadlineMs: 2000 });
    expect(hook.pending).toBe(true);
    expect(readRootBindings(f.base).get(rootHash(cwd))?.key).toBe(expected);
    if (!expected) expect(hook.output).toBeUndefined();
  } finally { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; }
});

test("#1016 status reports the recap setting and leaves the home unchanged", async () => {
  const f = fixture(), before = snapshot(f.base);
  expect(existsSync(f.base)).toBe(false);
  const off = await status(f.cwd);
  expect(off.sessionRecap).toEqual({ enabled: false, captureBriefCache: "missing" });
  expect(await statusLine(f.cwd)).toMatch(/session recap:\s+off, capture cache missing$/);
  expect(snapshot(f.base)).toEqual(before);
  expect(existsSync(join(f.base, "machine.json"))).toBe(false);
  // An empty directory snapshots like a missing one, so check status did not create the home itself.
  expect(existsSync(f.base)).toBe(false);
  mkdirSync(f.base, { recursive: true, mode: 0o700 });
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ showSessionRecap: true }));
  const configured = snapshot(f.base), on = await status(f.cwd);
  expect(on.sessionRecap).toEqual({ enabled: true, captureBriefCache: "missing" });
  expect(await statusLine(f.cwd)).toMatch(/session recap:\s+on, capture cache missing$/);
  expect(snapshot(f.base)).toEqual(configured);
  // Additive only: the existing keys keep their names and order, and the new key comes last.
  expect(Object.keys(on)).toEqual([...Object.keys(on).filter(key => key !== "sessionRecap"), "sessionRecap"]);
  for (const key of ["home", "config", "candidates", "active", "pending"]) expect(on).toHaveProperty(key);
});

test("#1016 SessionStart metrics count the returned recap bullets, never text, paths or IDs", async () => {
  const f = fixture();
  seed(f, ["SECRET_RECAP_ONE", "SECRET_RECAP_TWO"]);
  const input = { source: "startup", session_id: "current-session-id", cwd: f.cwd, hook_event_name: "SessionStart" };
  const hooks = () => readMetrics(f.base).filter(sample => sample.kind === "hook");
  const last = () => hooks().at(-1)!;
  // Each call must add exactly its own sample, so a skipped one cannot pass on the previous call's value.
  const sampleOf = async (call: () => unknown) => {
    const before = hooks().length; await call();
    expect(hooks().length).toBe(before + 1); return last();
  };
  const functionalRun = (payload: object) => {
    const child = f.runFunctional("SessionStart", payload);
    expect(child.exitCode, child.stderr.toString()).toBe(0); return child;
  };
  // Off by default: nothing is shown, and the sample still says so.
  expect((await runHook("SessionStart", input, { cwd: f.cwd, base: f.base }, { deadlineMs: 2000 })).output?.systemMessage).toBeUndefined();
  expect(last()).toMatchObject({ recapShown: 0, recapSkip: "off" });
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ showSessionRecap: true }));
  const shown = await runHook("SessionStart", input, { cwd: f.cwd, base: f.base }, { deadlineMs: 2000 });
  expect(bulletsOf(shown.output?.systemMessage)).toBe(2);   // distinct sessions: each summary keeps its own bullet
  expect(last().recapShown).toBe(2);
  expect(last()).not.toHaveProperty("recapSkip");
  // The CLI entry point records exactly one sample with the count of what it printed.
  const startupId = "functional-session", resumeId = "functional-resume";
  let functional: { systemMessage?: string } = {};
  const printed = await sampleOf(() => { functional = JSON.parse(functionalRun({ ...input, session_id: startupId }).stdout.toString()); });
  expect(bulletsOf(functional.systemMessage)).toBeGreaterThan(0);
  expect(printed.recapShown).toBe(bulletsOf(functional.systemMessage));
  // Nothing displayed means 0: a host that does not request a display, a resumed session, and a refused context.
  expect((await sampleOf(() => runHook("SessionStart", input, { cwd: f.cwd, base: f.base, sessionStartHost: "codex" }, { deadlineMs: 2000 }))).recapShown).toBe(0);
  expect((await sampleOf(() => runHook("SessionStart", { ...input, source: "resume" }, { cwd: f.cwd, base: f.base }, { deadlineMs: 2000 }))).recapShown).toBe(0);
  expect((await sampleOf(() => functionalRun({ ...input, source: "resume", session_id: resumeId }))).recapShown).toBe(0);
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ showSessionRecap: true, piiPatterns: ["Untrusted"] }));
  expect((await sampleOf(() => runHook("SessionStart", input, { cwd: f.cwd, base: f.base }, { deadlineMs: 2000 }))).recapShown).toBe(0);
  // Other events carry no recap field.
  await runHook("Stop", { session_id: "current-session-id", cwd: f.cwd, hook_event_name: "Stop" }, { cwd: f.cwd, base: f.base }, { deadlineMs: 2000 });
  expect(last()).not.toHaveProperty("recapShown");
  expect(last()).not.toHaveProperty("recapSkip");
  const text = readFileSync(join(f.base, "metrics.jsonl"), "utf8");
  for (const leak of ["SECRET_RECAP", input.session_id, startupId, resumeId, f.cwd, f.root]) expect(text).not.toContain(leak);
  for (const sample of hooks()) if ("recapShown" in sample) {
    expect(Number.isSafeInteger(sample.recapShown) && sample.recapShown! >= 0).toBe(true);
    expect("recapSkip" in sample).toBe(sample.recapShown === 0);
  }
});

test("#1023 off takes precedence over a policy refusal before staging", async () => {
  const { base, cwd } = fixture(), input = { source: "startup", private: true };
  await runHook("SessionStart", input, { base, cwd });
  expect(readMetrics(base).at(-1)).toMatchObject({ recapShown: 0, recapSkip: "off" });
  let count = 0;
  const options = { base, cwd, onPolicyRefusal() { count++; throw Error("signal only"); } };
  expect(await validateHookContextInput("SessionStart", input, options)).toBeUndefined();
  expect(count).toBe(1);
  expect(await validateHookContextInput("SessionStart", { cwd }, options)).toEqual({ cwd });
  expect(count).toBe(1);
});

test("#1023 only a known off decision overrides intake failure before the first byte", () => {
  const f = fixture();
  mkdirSync(f.base, { mode: 0o700 });
  // Expire the intake guard before before() races the first read, without a real pipe or sleep.
  const source = readFileSync(join(import.meta.dir, "../src/hooks.ts"), "utf8");
  const anchor = "const intakeDeadline = performance.now() + 50;";
  expect(source.split(anchor)).toHaveLength(2);
  writeFileSync(join(f.root, "intake.ts"), `Bun.plugin({ name: "intake", setup(b) {
    b.onLoad({ filter: /[/]src[/]hooks[.]ts$/ }, () => ({ loader: "ts", contents: ${JSON.stringify(source.replace(anchor, "const intakeDeadline = 0;"))} }));
  } });`);
  for (const [host, setting] of [
    [undefined, undefined], [undefined, false], [undefined, true], [undefined, "invalid"],
    ["codex", true], ["qwen", true], ["kimi", true],
  ] as const) {
    writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ showSessionRecap: setting }));
    for (const [input, timeout] of [["{", false], [" ".repeat(65537), false], ['{"source":"startup"}', true]] as const) {
      const before = readMetrics(f.base).length;
      const child = f.runFunctional("SessionStart", input, timeout ? { BUN_OPTIONS: "--preload=../intake.ts" } : {}, 2000, host);
      expect(child.exitCode, child.stderr.toString()).toBe(0);
      expect(child.stdout.toString()).toBe("");
      const recapSkip = host || setting === undefined || setting === false ? "off" : timeout ? "deadline" : "unavailable";
      expect(readMetrics(f.base).slice(before)).toMatchObject([{ recapShown: 0, recapSkip }]);
    }
  }
}, 15000);

for (const entry of ["runHook", "hookMain"] as const) test("#1023 " + entry + " binds the source before classifying an unreadable setting", async () => {
  for (const [setting, requested] of [
    [undefined, "off"], [false, "off"], [true, "no-rows"], ["invalid", "unavailable"],
  ] as const) {
    const f = fixture(), { base, cwd } = f;
    mkdirSync(base, { mode: 0o700 });
    writeFileSync(join(base, "amem.config.json"), JSON.stringify({ showSessionRecap: setting }));
    for (const source of ["resume", "startup", "compact"]) {
      const before = readMetrics(base).length;
      if (entry === "runHook") {
        const result = await runHook("SessionStart", { cwd, source }, { cwd, base }, { deadlineMs: 2000 });
        expect(result.output?.systemMessage).toBeUndefined();
      } else {
        const child = f.runFunctional("SessionStart", { source });
        expect(child.exitCode, child.stderr.toString()).toBe(0);
        expect(JSON.parse(child.stdout.toString() || "{}").systemMessage).toBeUndefined();
      }
      expect(readMetrics(base).slice(before), `${setting} / ${source}`).toMatchObject([
        { recapShown: 0, recapSkip: source === "resume" ? "off" : requested },
      ]);
    }
  }
}, 15000);

test("#1023 disabling the display preserves the Claude request used for context", () => {
  const f = fixture();
  mkdirSync(f.base, { mode: 0o700 });
  const hooks = readFileSync(join(import.meta.dir, "../src/hooks.ts"), "utf8");
  const anchor = "const source = decision.requested, requestRecap = source !== undefined;";
  expect(hooks.split(anchor)).toHaveLength(2);
  const observed = hooks.replace(anchor, anchor + ' console.error(JSON.stringify({ source, requestRecap, reason: decision.reason }));');
  writeFileSync(join(f.root, "request.ts"), `Bun.plugin({ name: "request", setup(b) {
    b.onLoad({ filter: /[/]src[/]hooks[.]ts$/ }, () => ({ loader: "ts", contents: ${JSON.stringify(observed)} }));
  } });`);
  for (const [host, source, setting] of [
    [undefined, "startup", undefined], [undefined, "compact", false], ["codex", "startup", true],
  ] as const) {
    writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ showSessionRecap: setting }));
    const child = f.runFunctional("SessionStart", { source }, { BUN_OPTIONS: "--preload=../request.ts" }, 2000, host);
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(JSON.parse(child.stderr.toString())).toEqual(host
      ? { requestRecap: false, reason: "off" } : { source, requestRecap: true, reason: "off" });
    expect(JSON.parse(child.stdout.toString()).systemMessage).toBeUndefined();
  }
});

for (const entry of ["runHook", "hookMain"] as const) test("#1023 " + entry + " records deadline when Git stalls in the native budget", async () => {
  const f = fixture(), { base, cwd } = f, previous = process.env.PATH;
  mkdirSync(base, { mode: 0o700 });
  writeFileSync(join(base, "amem.config.json"), JSON.stringify({ showSessionRecap: true }));
  writeFileSync(join(f.env.HOME!, "git"), '#!/bin/sh\n: > "$HOME/git-started"\nexec /bin/sleep 10\n', { mode: 0o700 });
  try {
    const deadlineMs = 500;
    if (entry === "runHook") {
      process.env.PATH = f.env.HOME;
      const result = await runHook("SessionStart", { cwd, source: "startup" }, { cwd, base }, { deadlineMs });
      expect(result.output).toBeUndefined();
    } else {
      const child = f.runFunctional("SessionStart", { source: "startup" }, { PATH: f.env.HOME }, deadlineMs);
      expect(child.exitCode, child.stderr.toString()).toBe(0);
      expect(child.stdout.toString()).toBe("");
    }
    expect(existsSync(join(f.env.HOME!, "git-started"))).toBe(true);
    expect(readMetrics(base)).toMatchObject([{ recapShown: 0, recapSkip: "deadline" }]);
  } finally { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; }
});

for (const entry of ["runHook", "hookMain"] as const) test("#1023 " + entry + " classifies the first failed SessionStart step", async () => {
  const f = fixture(), { base, cwd } = f;
  mkdirSync(base, { mode: 0o700 });
  const config = (showSessionRecap: boolean, ...piiPatterns: string[]) =>
    writeFileSync(join(base, "amem.config.json"), JSON.stringify({ showSessionRecap, piiPatterns }));
  const check = async (reason: string, extra = {}, host?: "codex" | "kimi" | "qwen") => {
    const before = readMetrics(base).length;
    const deadlineMs = 2000;
    const input = { cwd, session_id: "secret-session-id", source: "startup", ...extra };
    if (entry === "runHook") {
      const result = await runHook("SessionStart", input, { cwd, base, sessionStartHost: host }, { deadlineMs });
      expect(result.output?.systemMessage).toBeUndefined();
    } else {
      const result = f.runFunctional("SessionStart", input, {}, deadlineMs, host);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(JSON.parse(result.stdout.toString() || "{}").systemMessage).toBeUndefined();
    }
    const samples = readMetrics(base).slice(before);
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({ recapShown: 0, recapSkip: reason });
    for (const secret of [cwd, "secret-session-id", "secret-row", f.project]) expect(JSON.stringify(samples)).not.toContain(secret);
  };
  config(false);
  await check("off", { private: true });
  config(true);
  for (const host of ["codex", "qwen", "kimi"] as const) await check("off", { private: true }, host);
  if (entry === "runHook") {
    await runHook("SessionStart", { cwd, source: "startup" }, { cwd, base, agent: "jcode" });
    expect(readMetrics(base).at(-1)?.recapSkip).toBe("off");
  }
  await check("off", { source: "resume" });
  await check("off", { source: "clear" });
  await check("policy", { private: true });
  await check("unavailable", { hook_event_name: "Stop" });
  await check("no-rows");
  // Only the final normalized capture includes the host name.
  config(true, "claude");
  await check("policy");
  config(true);
  seed(f, ["secret-row"]);
  config(true, "Untrusted");
  await check("policy");
  config(true, "Recent session recaps");
  await check("policy");
  config(true);
  const previous = process.env.PATH;
  try {
    process.env.PATH = f.env.HOME;
    const before = readMetrics(base).length;
    if (entry === "runHook") await runHook("SessionStart", { cwd, source: "startup" }, { cwd, base }, { deadlineMs: 2000 });
    else expect(f.runFunctional("SessionStart", { source: "startup" }, { PATH: f.env.HOME }).exitCode).toBe(0);
    expect(readMetrics(base).slice(before)).toMatchObject([{ recapSkip: "unavailable" }]);
  } finally { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; }
  writeFileSync(join(base, "amem.config.json"), "{");
  await check("unavailable");
}, 15000);

test("#1023 the hook trim keeps the newest samples that fit both existing limits", async () => {
  const { base, cwd } = fixture();
  await runHook("SessionStart", { source: "startup", private: true }, { base, cwd });
  // Pin the clock/RSS widths and omit unrelated worker-drain fields from earlier tests.
  const { at, kind, brief, recordInstructionBytes, recordInstructionEstimatedTokens, rssSources, rssScope, recapShown } = readMetrics(base).at(-1)!;
  const sample = { at, kind, brief, recordInstructionBytes, recordInstructionEstimatedTokens, rssSources, rssScope,
    wallMs: 120.125, rssMB: 92.125, rawRssMB: 94.875, recapShown, recapSkip: "too-many-rows" as const };
  const bytes = Buffer.byteLength(JSON.stringify(sample)) + 1;
  const count = Math.min(200, Math.floor(74 * 1024 / bytes));
  expect({ bytes, count }).toEqual({ bytes: 390, count: 194 });
  const rows = Array.from({ length: 500 }, (_, i) => ({ ...sample, at: new Date(i).toISOString() }));
  appendMetrics(base, rows);
  expect(readMetrics(base, 500)).toEqual(rows.slice(-count));
  expect(lstatSync(join(base, "metrics.jsonl")).size).toBe(count * bytes);
});

for (const enabled of [false, true]) test("#1023 both status modes read only this machine's capture v2 cache, enabled=" + enabled, async () => {
  const { base, project, cwd, root } = fixture();
  mkdirSync(base, { mode: 0o700 });
  writeFileSync(join(base, "amem.config.json"), JSON.stringify({ showSessionRecap: enabled }));
  const check = async (captureBriefCache: string) => {
    const before = snapshot(base);
    const json = await status(cwd), human = await runCli(["status"], { cwd, env: {}, stdinTTY: false, stdoutTTY: false });
    expect(snapshot(base)).toEqual(before);
    expect(json.sessionRecap).toEqual({ enabled, captureBriefCache });
    expect(human).toContain((enabled ? "on" : "off") + ", capture cache " + captureBriefCache);
    for (const secret of [project, "private-cache-source", "private-cache-value", "brief-capture-v2.json", "machine.json", "SyntaxError"])
      expect(JSON.stringify(json) + human).not.toContain(secret);
    for (const key of ["home", "config", "candidates", "active", "pending"]) expect(json).toHaveProperty(key);
  };
  await check("missing");
  cacheAt(base, "another-project");
  await check("missing");
  const file = cacheAt(base, project);
  await check("present");
  cacheAt(base, project, true);
  await check("partial");
  chmodSync(file, 0o644);
  await check("invalid");
  chmodSync(file, 0o600);
  const cache = JSON.parse(readFileSync(file, "utf8"));
  for (const value of ["{", JSON.stringify({ ...cache, project: "wrong" }), JSON.stringify({ ...cache, captureSelection: 1 })]) {
    writeFileSync(file, value);
    await check("invalid");
  }
  writeFileSync(file, JSON.stringify(cache));
  const moved = join(root, "moved");
  renameSync(file, moved);
  symlinkSync(moved, file);
  await check("invalid");
  unlinkSync(file);
  await check("missing");
  renameSync(moved, file);
  const machine = join(base, "machine.json");
  renameSync(machine, moved);
  await check("missing");
  symlinkSync(moved, machine);
  await check("invalid");
  unlinkSync(machine);
  writeFileSync(machine, '{"id":"invalid"}', { mode: 0o600 });
  await check("invalid");
  renameSync(moved, machine);
  const floors = join(base, "formats.json");
  writeFileSync(floors, JSON.stringify([{ surface: "capture", minReader: "999.0.0", since: "2026-01-01" }]));
  await check("invalid");
  unlinkSync(floors);
  const previous = process.env.PATH;
  try {
    process.env.PATH = join(root, "home");
    await check("unbound");
    for (const args of [["status"], ["status", "--json"]]) {
      const before = snapshot(base);
      const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../bin/amem.js"), ...args],
        { cwd, env: { AMEM_HOME: base, HOME: process.env.HOME, PATH: process.env.PATH }, stdout: "pipe", stderr: "pipe", timeout: 4000 });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(result.stdout.toString()).toContain("unbound");
      expect(snapshot(base)).toEqual(before);
    }
  } finally { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; }
}, 20000);

test("#1023 linked worktree uses the SessionStart cache through the actual CLI", async () => {
  const f = fixture(), linked = join(f.root, "linked");
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", f.cwd, ...args], { env: f.env, stderr: "pipe", timeout: 5000 });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture");
  git("worktree", "add", "-qb", "linked", linked);
  await runHook("SessionStart", { cwd: linked, source: "startup" }, { cwd: linked, base: f.base }, { deadlineMs: 2000 });
  const project = readRootBindings(f.base).get(rootHash(linked))!.key;
  cacheAt(f.base, project, true);
  expect(await statusBinding(linked, f.base, "partial")).toBe(project);
});

test("#1023 both marked status modes screen the cache state and never include its rows", async () => {
  const { base, cwd, project } = fixture(), file = cacheAt(base, project);
  const cache = JSON.parse(readFileSync(file, "utf8"));
  cache.rows[0].data = "private-cache-value".repeat(1000);
  writeFileSync(file, JSON.stringify(cache));
  const person = { cwd, env: {}, stdinTTY: false, stdoutTTY: false };
  const marked = { ...person, env: { CODEX_THREAD_ID: "fixture" } };
  const configure = (pattern: string) => writeFileSync(join(base, "amem.config.json"),
    JSON.stringify({ showSessionRecap: true, piiPatterns: [pattern] }));
  for (const args of [["status"], ["status", "--json"]]) {
    // A private row larger than the screen's string limit never reaches either report.
    configure("private-cache-value");
    const plain = await runCli(args, person);
    expect(plain).toContain("present");
    expect(plain).not.toContain("private-cache-value");
    expect(await runCli(args, marked)).toBe(plain);
    // The camelCase key is absent from the human rendering. The object pass still sees it.
    configure("captureBriefCache");
    const before = snapshot(base);
    expect(await runCli(args, person)).toBe(plain);
    await expect(runCli(args, marked)).rejects.toThrow("policy_withheld");
    expect(snapshot(base)).toEqual(before);
  }
});
