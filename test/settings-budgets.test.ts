import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { drainHookCaptures, stageHookCapture, stageTranscriptCapture } from "../src/hook-spool.ts";
import { ingestTranscript } from "../src/ingest.ts";
import { runHook } from "../src/hooks.ts";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { appendAlias } from "../src/memory/aliases.ts";
import { CandidateStore } from "../src/memory/candidates.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { normalizeCaptureFields } from "../src/memory/capture-input.ts";
import { MemoryConfigError } from "../src/memory/config.ts";
import { searchAllProjects, vaultCandidatesAll } from "../src/memory/cross-project.ts";
import { planGc, runGc } from "../src/memory/gc.ts";
import { readDeadline, withReadDeadline } from "../src/memory/read-deadline.ts";
import * as retired from "../src/memory/retired-indexes.ts";
import * as fts from "../src/memory/search-fts.ts";
import * as vault from "../src/memory/vault.ts";
import { retireEmptyShards } from "../src/memory/empty-shards.ts";
import { hookCaptureConfig, hookContextBytes, hookContextSetting } from "../src/hook-limits.ts";
import { importClaudeMem, importClaudeMemCapture, importClaudeMemWorkState } from "../src/memory/import.ts";
import { realPath } from "../src/memory/platform.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { captureLimit, machineSettings, readCaptureSettings, REPOSITORY_NARROW } from "../src/memory/settings-file.ts";
import { SETTINGS, settingDef } from "../src/memory/settings-registry.ts";
import { MemoryStore, readContention, RECALL_BUSY_MESSAGE } from "../src/memory/store.ts";
import { hookSettings, repositoryHookSettings } from "../src/memory/hook-settings.ts";
import * as settingsFile from "../src/memory/settings-file.ts";
import { newReadDeadline } from "../src/memory/wait-settings.ts";
import { WorkListStore } from "../src/memory/work-lists.ts";
import { computeInbox } from "../src/ui/inbox.ts";
import { sessionStartBrief } from "../src/session-brief.ts";
import * as settingsReads from "../src/memory/settings.ts";
import { resolveSetting } from "../src/memory/settings.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";

// #1129 T10: limits a settings file can only lower. Temporary homes only.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function rig() {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-t10-"))), base = join(root, "memory"), project = memoryProjectKey(root); roots.push(root);
  mkdirSync(base); mkdirSync(join(root, ".git")); mkdirSync(join(root, ".amem"));
  const set = (values: Record<string, unknown>) => writeFileSync(join(base, "settings.json"), JSON.stringify(values));
  const setRepo = (values: Record<string, unknown>) => writeFileSync(join(root, ".amem", "settings.json"), JSON.stringify(values));
  const stored = (options = {}) => {
    const store = new CaptureStore({ memoryDir: base, project, cwd: root, ...options });
    try {
      store.append({ project, agent: "codex", event: "Stop", excerpt: "e".repeat(5000), paths: Array.from({ length: 50 }, (_, n) => `p${n}.ts`) });
      const row = store.rows().at(-1)!; return [row.excerpt.length, row.paths.length];
    } finally { store.close(); }
  };
  return { root, base, project, set, setRepo, stored };
}

test("excerpt and path caps: the lowest of built-in, policy file, settings, repository and caller wins", () => {
  const f = rig();
  expect(f.stored()).toEqual([2000, 32]);
  f.set({ "capture.max_excerpt": 900, "capture.max_paths": 9 }); expect(f.stored()).toEqual([900, 9]);
  f.setRepo({ "capture.max_excerpt": 700, "capture.max_paths": 20 }); expect(f.stored()).toEqual([700, 9]);
  const shown = (key: string) => resolveSetting(key, { base: f.base, repoRoot: f.root }).value;
  expect([shown("capture.max_excerpt"), shown("capture.max_paths")]).toEqual([700, 9]);
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ excerptBytes: 500 })); expect(f.stored()).toEqual([500, 9]); expect(shown("capture.max_excerpt")).toBe(500);
  expect(f.stored({ excerptBytes: 300, capturePaths: 2 })).toEqual([300, 2]);
  expect(f.stored({ excerptBytes: 1900, capturePaths: 30 })).toEqual([500, 9]); // a caller cannot raise them
});

test("capture never fails on an invalid file: each invalid file reads as unset on its own", () => {
  const f = rig();
  f.set({ "capture.max_excerpt": 5000 }); f.setRepo({ "capture.max_excerpt": 600 }); expect(f.stored()).toEqual([600, 32]);
  f.set({ "capture.max_excerpt": 800 }); f.setRepo({ "capture.max_excerpt": 600, "hook.handler_ms": 50 }); expect(f.stored()).toEqual([800, 32]);
});

test("#1249: the eviction decision uses the store's one home settings read", () => {
  const f = rig(), file = join(f.base, "settings.json");
  f.set({ "capture.max_paths": -1 });
  const reads = spyOn(fs, "openSync");
  try {
    expect(f.stored()).toEqual([2000, 32]);
    expect(reads.mock.calls.filter(([path]) => path === file)).toHaveLength(1);
  } finally { reads.mockRestore(); }
});

test("#1249: an I/O error after opening settings is a refusal without raw error text", () => {
  const f = rig();
  f.set({});
  const stat = spyOn(fs, "fstatSync").mockImplementationOnce(() => { throw new Error("private-marker"); });
  try {
    const check = settingsFile.checkCaptureSettings(f.base);
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.message).toContain("plain JSON file");
      expect(check.message).not.toContain("private-marker");
    }
  } finally { stat.mockRestore(); }
});

test("a value above the built-in is refused with its key and range", () => {
  for (const key of ["capture.max_excerpt", "capture.max_paths", "capture.busy_timeout_ms", "capture.evict_max_ms", "capture.spool_drain_ms"]) {
    const f = rig(), max = settingDef(key)!.default!; f.set({ [key]: max + 1 });
    expect(() => machineSettings(f.base), key).toThrow(MemoryConfigError);
    expect(() => machineSettings(f.base), key).toThrow(`${key} is ${max + 1}; allowed: a whole number from 1 to ${max}`);
  }
});

test("time limits: the settings reach the store, and their built-ins match the registry", () => {
  const f = rig(), pragmas: string[] = [], run = Database.prototype.run;
  const waits = (options = {}) => {
    pragmas.length = 0;
    const spy = spyOn(Database.prototype, "run").mockImplementation(function (this: Database, ...args: any[]) { pragmas.push(String(args[0])); return (run as any).apply(this, args); });
    try { new CaptureStore({ memoryDir: f.base, project: f.project, ...options }).close(); } finally { spy.mockRestore(); }
    return pragmas.filter(sql => sql.startsWith("PRAGMA busy_timeout")).map(sql => Number(sql.split("=")[1]));
  };
  expect(waits()).toEqual([25]); expect(waits({ busyTimeoutMs: 0 })).toEqual([0]);
  f.set({ "capture.busy_timeout_ms": 7 }); expect(waits()).toEqual([7]); expect(waits({ busyTimeoutMs: 0 })).toEqual([0]); expect(waits({ busyTimeoutMs: 500 })).toEqual([7]);
  f.set({ "capture.evict_max_ms": 3, "capture.spool_drain_ms": 4 });
  const read = readCaptureSettings(f.base);
  expect([captureLimit(read, "evictMaxMs"), captureLimit(read, "spoolDrainMs")]).toEqual([3, 4]);
  for (const [field, key] of [["maxExcerpt", "capture.max_excerpt"], ["maxPaths", "capture.max_paths"], ["busyTimeoutMs", "capture.busy_timeout_ms"], ["evictMaxMs", "capture.evict_max_ms"], ["spoolDrainMs", "capture.spool_drain_ms"]] as const)
    expect(captureLimit({}, field), key).toBe(settingDef(key)!.default!);
  expect([...REPOSITORY_NARROW].sort()).toEqual(SETTINGS.filter(def => def.scope === "repository-narrow").map(def => def.key).sort());
});

test("eviction and spool drain stop at their configured time", () => {
  const f = rig(), old = Date.now() - 400 * 86_400_000;
  const seed = new CaptureStore({ memoryDir: f.base, project: f.project, now: () => old, retentionDays: 3650 });
  for (let n = 0; n < 5; n++) seed.append({ project: f.project, agent: "codex", event: "Stop", excerpt: `old ${n}`, paths: [] }); seed.close();
  // A clock that jumps 5 ms per read: past a 3 ms limit at the first check, inside the built-in 25 ms.
  const evicted = () => {
    const store = new CaptureStore({ memoryDir: f.base, project: f.project }); let at = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => at += 5);
    try { return store.evict().expired; } finally { clock.mockRestore(); store.close(); }
  };
  f.set({ "capture.evict_max_ms": 3 }); expect(evicted()).toBe(0);
  f.set({}); expect(evicted()).toBe(5);
});

/** The wait a connection is left with, read from every PRAGMA the open runs. */
function waitsOf(open: () => { close(): void }): number[] {
  const seen: number[] = [], run = Database.prototype.run;
  const spy = spyOn(Database.prototype, "run").mockImplementation(function (this: Database, ...args: any[]) { const wait = /^PRAGMA busy_timeout = (\d+)$/.exec(String(args[0])); if (wait) seen.push(Number(wait[1])); return (run as any).apply(this, args); });
  try { open().close(); } finally { spy.mockRestore(); }
  return seen;
}

test("SQLite waits: every store waits the configured time, and a shorter caller wait stays", () => {
  const f = rig(), work = (options = {}) => () => new WorkListStore({ base: f.base, project: f.project, policy: () => true, ...options });
  const curated = () => new MemoryStore({ memoryDir: f.base }), candidates = (options = {}) => () => new CandidateStore({ memoryDir: f.base, ...options });
  expect(Math.max(...waitsOf(curated))).toBe(3000); expect(Math.max(...waitsOf(work()))).toBe(3000); expect(Math.max(...waitsOf(candidates()))).toBe(3000);
  f.set({ "sqlite.busy_timeout_ms": 90, "candidates.busy_timeout_ms": 70 });
  expect(Math.max(...waitsOf(curated))).toBe(90); expect(Math.max(...waitsOf(work()))).toBe(90); expect(Math.max(...waitsOf(candidates()))).toBe(70);
  expect(Math.max(...waitsOf(work({ busyTimeoutMs: 0 })))).toBe(0); expect(Math.max(...waitsOf(work({ busyTimeoutMs: 2000 })))).toBe(90);
  expect(Math.max(...waitsOf(candidates({ busyTimeoutMs: 0 })))).toBe(0);
});

test("SQLite waits: the configured wait is back after a temporary limit", () => {
  const f = rig(); f.set({ "sqlite.busy_timeout_ms": 90 });
  const store = new MemoryStore({ memoryDir: f.base });
  try {
    store.prepareCuratedBriefs([f.project], { bestEffort: true });
    const inner = store as unknown as { db: Database; mutationDb: Database };
    for (const db of [inner.db, inner.mutationDb]) expect(db.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 90 });
  } finally { store.close(); }
});

test("a held lock is given up after the configured wait", () => {
  const f = rig(); new CandidateStore({ memoryDir: f.base }).close();
  f.set({ "candidates.busy_timeout_ms": 60 });
  const store = new CandidateStore({ memoryDir: f.base }), held = new Database(join(f.base, "candidates.db")); held.run("BEGIN IMMEDIATE");
  try {
    const started = performance.now();
    expect(() => store.put({ kind: "memory", project: f.project, text: "a held write", noteKind: "decision", evidenceRefs: ["file:a.ts"], origin: "manual" } as unknown as Parameters<CandidateStore["put"]>[0], "public")).toThrow(/lock|busy/i);
    expect(performance.now() - started).toBeLessThan(1500);
  } finally { held.run("ROLLBACK"); held.close(); store.close(); }
});

for (const repository of [false, true]) test(`hook settings see a same-tick rewrite of the ${repository ? "repository" : "home"} file`, () => {
  const f = rig(), file = join(repository ? join(f.root, ".amem") : f.base, "settings.json");
  const write = repository ? f.setRepo : f.set;
  const key = repository ? "capture.max_excerpt" : "read.budget_ms";
  const read = () => (repository ? repositoryHookSettings(f.base, f.root) : hookSettings(f.base))(key, 500);
  write({ [key]: 100 });
  // The bytes change while all five fields of the cache stamp stay identical.
  const stat = fs.lstatSync, stamp = stat(file, { bigint: true });
  const clock = spyOn(Date, "now").mockReturnValue(Number(stamp.ctimeMs));
  const probe = spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof stat>) =>
    args[0] === file && args[1]?.bigint ? stamp : stat(...args)) as typeof stat);
  try {
    expect(read()).toBe(100);
    write({ [key]: repository ? 200 : 501 });
    expect(read()).toBe(repository ? 200 : 500);
    clock.mockReturnValue(Number(stamp.ctimeMs) - 1000);
    write({ [key]: 300 });
    expect(read()).toBe(300);
    // After the margin, the first stable read must see this final edit.
    write({ [key]: 400 });
    clock.mockReturnValue(Number(stamp.ctimeMs) + 1000);
    expect(read()).toBe(400);
  } finally { probe.mockRestore(); clock.mockRestore(); }
});

test("hook settings stat a missing file once and reuse an older unchanged file", () => {
  const f = rig(), file = join(f.base, "settings.json");
  const stat = spyOn(fs, "lstatSync"), reads = spyOn(settingsFile, "readSettingValues");
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 10000);
  try {
    expect(hookSettings(f.base)("read.budget_ms", 500)).toBe(500);
    expect(stat.mock.calls.filter(([path]) => path === file)).toHaveLength(1);
    expect(reads).not.toHaveBeenCalled();
    f.set({ "read.budget_ms": 100 });
    for (let n = 0; n < 2; n++) expect(hookSettings(f.base)("read.budget_ms", 500)).toBe(100);
    expect(reads).toHaveBeenCalledTimes(1);
  } finally { clock.mockRestore(); reads.mockRestore(); stat.mockRestore(); }
});

test("the read budget sets a display read's deadline; an invalid file gives the built-in", () => {
  const f = rig(), left = () => newReadDeadline(f.base) - performance.now();
  expect(left()).toBeGreaterThan(400); f.set({ "read.budget_ms": 100 }); expect(left()).toBeLessThanOrEqual(100); expect(left()).toBeGreaterThan(50);
  f.set({ "read.budget_ms": 501 }); expect(left()).toBeGreaterThan(400);
});

test("D8: status, projects and sync --status work with an invalid file; other commands refuse; briefs and MCP starts do not fail", async () => {
  const f = rig(), saved = process.env.AMEM_HOME; process.env.AMEM_HOME = f.base;
  const cli = (...argv: string[]) => runCli(argv, { cwd: f.root, env: { AMEM_HOME: f.base } });
  try {
    f.stored(); await cli("list"); new CandidateStore({ memoryDir: f.base }).close();
    expect(await cli("status", "--json")).not.toContain("settingsWarning");
    f.set({ "sqlite.busy_timeout_ms": 99999 });
    const status = JSON.parse(await cli("status", "--json"));
    expect(status.settingsWarning).toContain("sqlite.busy_timeout_ms"); expect(status.settingsWarning).not.toContain("99999"); expect(status.candidates.count).toBe(0);
    for (const warning of [status.settingsWarning, await cli("status")]) {
      expect(warning).toContain("sqlite.busy_timeout_ms");
      expect(warning).toContain("Automatic capture eviction is paused");
      expect(warning).toContain("amem config show");
    }
    await expect(cli("doctor")).rejects.toThrow(/Automatic capture eviction is paused.*amem config show/);
    const marked = await runCli(["doctor", "--json"], { cwd: f.root, env: { AMEM_HOME: f.base, CODEX_THREAD_ID: "test" } })
      .then(() => "", (error: Error) => error.message);
    expect(marked).toMatch(/sqlite.busy_timeout_ms.*Automatic capture eviction is paused.*amem config show/);
    expect(marked).not.toContain("99999");
    await cli("projects", "--json"); await cli("sync", "--status");
    for (const argv of [["list"], ["search", "canary"], ["review", "list"]]) await expect(cli(...argv), argv.join(" ")).rejects.toThrow("sqlite.busy_timeout_ms");
    expect(f.stored()).toEqual([2000, 32]);
    expect((await sessionStartBrief({ cwd: f.root, base: f.base, project: f.project })).coverage.curated).not.toBe("unavailable");
    createMemoryMcp({ cwd: f.root, base: f.base, project: f.project }).close();
  } finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; }
});

test("hook context: the lowest of built-in, briefBytes, settings, repository and caller wins; an invalid file reads as unset", () => {
  const f = rig(), bytes = (max?: number) => hookContextBytes(f.base, f.root, max);
  expect([bytes(), bytes(5000), bytes(300), bytes(0)]).toEqual([1200, 1200, 300, 1]);
  f.set({ "hook.context_bytes": 900 }); expect([bytes(), bytes(5000), bytes(300)]).toEqual([900, 900, 300]);
  f.setRepo({ "hook.context_bytes": 700 }); expect([bytes(), hookContextSetting(f.base, f.root)]).toEqual([700, 700]);
  expect(resolveSetting("hook.context_bytes", { base: f.base, repoRoot: f.root }).value).toBe(700);
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ briefBytes: 500 })); expect([bytes(), hookContextSetting(f.base, f.root)]).toEqual([500, 700]);
  f.set({ "hook.context_bytes": 5000 }); f.setRepo({ "hook.context_bytes": 800 }); expect(hookContextSetting(f.base, f.root)).toBe(800);
});

const gitRig = () => { const f = rig(); expect(Bun.spawnSync(["git", "init", "-q", f.root]).exitCode).toBe(0); return f; };
test("a staged hook capture is cut to the configured excerpt and paths", async () => {
  const f = gitRig(); f.set({ "capture.max_excerpt": 900, "capture.max_paths": 9 }); f.setRepo({ "capture.max_excerpt": 400 });
  expect(hookCaptureConfig(f.base, f.root)).toMatchObject({ excerptBytes: 400, capturePaths: 9 });
  const staged = (await stageHookCapture("Stop", { session_id: "s", last_assistant_message: "e".repeat(5000) }, { base: f.base, cwd: f.root }))!;
  const text = readFileSync(join(f.base, "hook-spool", staged.name), "utf8"); expect(text).toContain("e".repeat(400)); expect(text).not.toContain("e".repeat(401));
});

test("capture.max_excerpt counts characters; tool rows and transcript summaries hold that many UTF-8 bytes", async () => {
  expect(settingDef("capture.max_excerpt")?.unit).toBe("characters");
  for (const limit of [2000, 100]) {
    const f = gitRig(), text = "가".repeat(3000), at = new Date(Date.now() - 60_000).toISOString(), options = { base: f.base, cwd: f.root };
    if (limit !== 2000) f.set({ "capture.max_excerpt": limit }); // 2000 runs without a settings file: those rows are what they were
    const project = memoryProjectKey(f.root, { repositoryIsolation: true }), file = join(f.root, "session.jsonl");
    writeFileSync(file, [{ type: "session_meta", timestamp: at, payload: { id: "01234567-89ab-4cde-8f01-23456789abcd", cwd: f.root, source: "cli" } },
      { type: "response_item", timestamp: at, payload: { type: "message", id: "m", role: "user", content: [{ type: "input_text", text }] } }].map(row => JSON.stringify(row) + "\n").join(""));
    await stageHookCapture("UserPromptSubmit", { session_id: "s", prompt: text }, options);
    await stageHookCapture("PostToolUse", { session_id: "s", tool_name: "Read", tool_input: { file_path: "a.ts" }, tool_response: text }, options);
    await stageTranscriptCapture({ agent: "claude", event: "Compact", excerpt: text, at }, options);
    const store = new CaptureStore({ memoryDir: f.base, project, cwd: f.root });
    try {
      for (let n = 0; n < 3; n++) await drainHookCaptures({ ...options, project }, (input, receipt) => store.append(input, { receipt }));
      expect((await ingestTranscript("codex", { ...options, files: [file] })).imported).toBe(1);
      const row = (test: (row: ReturnType<typeof store.rows>[number]) => boolean) => { const found = store.rows().filter(test); expect(found).toHaveLength(1); return found[0]!.excerpt; };
      expect([row(r => r.event === "UserPromptSubmit"), row(r => r.agent === "codex")]).toEqual([text.slice(0, limit), text.slice(0, limit)]);
      for (const event of ["PostToolUse", "Compact"]) {
        const excerpt = row(r => r.event === event), size = Buffer.byteLength(excerpt);
        expect(size).toBeLessThanOrEqual(limit); expect(size).toBeGreaterThan(limit - 3); expect(excerpt).not.toContain("\ufffd");
      }
    } finally { store.close(); }
  }
});

test("an import reads its settings before it opens the source database", async () => {
  const f = rig(), db = join(f.root, "source"); mkdirSync(db); // a directory: opening it would fail with its own error
  const store = new MemoryStore({ memoryDir: f.base });
  try {
    appendAlias(f.base, { alias: "github.com/example/source", key: f.project, actor: "person", machine: "test" }); // without one the two other imports read nothing
    f.set({ "sqlite.busy_timeout_ms": "bad" });
    expect(() => importClaudeMem(store, { project: f.project, chain: ["x"], isPii: () => false, db })).toThrow("settings.json");
    await expect(importClaudeMemCapture({ base: f.base, project: f.project, cwd: f.root, days: 1, db })).rejects.toThrow("settings.json");
    await expect(importClaudeMemWorkState({ base: f.base, project: f.project, cwd: f.root, db } as never)).rejects.toThrow("settings.json");
  } finally { store.close(); }
});

test("#1249: SessionStart and Stop accept captures with refused home settings and replay preserves old rows", async () => {
  const f = hookFixture(), home = process.env.HOME;
  try {
    process.env.HOME = f.env.HOME; // The capture scope binds HOME: the replay below must match the hooks' own.
    mkdirSync(f.base);
    const file = join(f.base, "settings.json"), options = { base: f.base, cwd: f.cwd, project: f.project };
    writeFileSync(file, JSON.stringify({ "capture.tool_retention_days": 30 }));
    const seed = new CaptureStore({ memoryDir: f.base, project: f.project });
    try {
      seed.append({ project: f.project, agent: "claude", event: "PostToolUse", at: new Date(Date.now() - 20 * 86400_000).toISOString(), excerpt: "old tool" });
    } finally { seed.close(); }
    writeFileSync(file, "[]");
    expect(f.run("SessionStart", { prompt: "new start" }).exitCode).toBe(0);
    expect(f.run("Stop", { last_assistant_message: "new stop" }).exitCode).toBe(0);
    // A deadline can leave either capture in the hook spool. Finish through the same append path.
    const store = new CaptureStore({ memoryDir: f.base, project: f.project, cwd: f.cwd });
    try {
      await drainHookCaptures(options, (input, receipt) => store.append(input, { receipt }));
      // One drain stops at its 25 ms budget, so a slow runner may need another call.
      for (let call = 0; call < 20 && store.rows().length < 3; call++) store.drain();
      expect(store.rows().map(r => r.excerpt).sort()).toEqual(["new start", "new stop", "old tool"]);
    } finally { store.close(); }
  } finally { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; f.close(); }
}, 10_000);

test("the SessionStart output stays within hook.context_bytes, and an invalid file keeps the hook working", async () => {
  const f = gitRig(), run = async () => (await runHook("SessionStart", { source: "startup", session_id: "s" }, { cwd: f.root, base: f.base }, { deadlineMs: 5000 })).output?.hookSpecificOutput.additionalContext ?? "";
  const full = Buffer.byteLength(await run()); expect(full).toBeGreaterThan(400);
  f.set({ "hook.context_bytes": 400 }); const cut = Buffer.byteLength(await run()); expect(cut).toBeGreaterThan(0); expect(cut).toBeLessThanOrEqual(400);
  f.set({ "hook.context_bytes": 5000 }); expect(Buffer.byteLength(await run())).toBeGreaterThan(400);
});

test("hook.handler_ms ends the handler sooner; a host deadline keeps its meaning", async () => {
  const f = gitRig(); f.set({ "hook.handler_ms": 1, "capture.busy_timeout_ms": 1, "capture.evict_max_ms": 1, "capture.spool_drain_ms": 1 });
  expect(() => machineSettings(f.base)).toThrow("must fit inside hook.handler_ms"); // the relation refuses a deadline its own parts exceed
  f.set({ "hook.handler_ms": 3, "capture.busy_timeout_ms": 1, "capture.evict_max_ms": 1, "capture.spool_drain_ms": 1 });
  const start = (host?: { deadlineMs: number }) => runHook("SessionStart", { source: "startup", session_id: "s" }, { cwd: f.root, base: f.base }, host);
  expect((await start()).output).toBeUndefined();
  expect((await start({ deadlineMs: 5000 })).output).toBeDefined();
});

test("evidence.default_limit above recall.max_limit is refused only when the file sets both", () => {
  const f = rig();
  f.set({ "evidence.default_limit": 9, "recall.max_limit": 5, "recall.default_limit": 5 });
  expect(() => machineSettings(f.base)).toThrow("evidence.default_limit (9) must be at most recall.max_limit (5)");
  f.set({ "recall.max_limit": 5, "recall.default_limit": 5 }); expect(machineSettings(f.base)("recall.max_limit", 100)).toBe(5);
  expect(resolveSetting("evidence.default_limit", { base: f.base })).toEqual({ value: 5, source: "home" }); // what the MCP tool applies
});

test("empty-shard retirement waits capture.busy_timeout_ms for a claim", () => {
  const f = rig(); new CaptureStore({ memoryDir: f.base, project: f.project }).close();
  f.set({ "capture.busy_timeout_ms": 7 });
  const seen: string[] = [], run = Database.prototype.run;
  const spy = spyOn(Database.prototype, "run").mockImplementation(function (this: Database, ...args: any[]) { seen.push(String(args[0])); return (run as any).apply(this, args); });
  let report; try { report = retireEmptyShards(f.base, { confirm: true, idleMs: 0, now: () => Date.now() + 86400_000 }); } finally { spy.mockRestore(); }
  expect(report.retired.length).toBe(1);
  expect(seen.filter(sql => sql.startsWith("PRAGMA busy_timeout"))).toContain("PRAGMA busy_timeout = 7");
  f.set({ "capture.busy_timeout_ms": 5000 }); expect(() => retireEmptyShards(f.base)).toThrow(MemoryConfigError);
});

const withHome = async (base: string, run: () => Promise<void>) => {
  const saved = process.env.AMEM_HOME; process.env.AMEM_HOME = base;
  try { await run(); } finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; }
};
const curatedNote = (f: ReturnType<typeof rig>) => {
  const store = new MemoryStore({ memoryDir: f.base, deferPromotions: true });
  try { store.note({ op: "note", project: f.project, scope: "project", tier: "long", kind: "decision", peer: "person", source: "person", about: ["path:a.ts"], text: "a durable decision" }); } finally { store.close(); }
};
/** Capture rows written at chosen ages (days). */
const aged = (f: ReturnType<typeof rig>, ages: number[], project = f.project) => {
  for (const age of ages) {
    const store = new CaptureStore({ memoryDir: f.base, project, now: () => Date.now() - age * 86400_000 });
    try { store.append({ project, agent: "codex", event: "PostToolUse", tool: "Bash", excerpt: `windowneedle age${age}` }); } finally { store.close(); }
  }
};
const captureRows = (f: ReturnType<typeof rig>) => { const store = new CaptureStore({ memoryDir: f.base, project: f.project, readOnly: true }); try { return store.rows().length; } finally { store.close(); } };

test("#1249: status omits capture age-out while eviction is paused and honors a valid notice window", async () => {
  const f = rig(), retention = { "capture.retention_days": 60 };
  f.set(retention);
  const store = new CaptureStore({ memoryDir: f.base, project: f.project });
  try {
    store.append({ project: f.project, agent: "codex", event: "Recap", excerpt: "old recap", at: new Date(Date.now() - 40 * 86400_000).toISOString() });
  } finally { store.close(); }
  await withHome(f.base, async () => {
    const reads = spyOn(fs, "openSync");
    const status = async (...args: string[]) => {
      reads.mockClear();
      const result = await runCli(["status", ...args], { cwd: f.root, env: { AMEM_HOME: f.base } });
      expect(reads.mock.calls.filter(([path]) => path === join(f.base, "settings.json"))).toHaveLength(1);
      return result;
    };
    try {
      // Refusing the file would put this Recap inside the fallback 45-day window's last week.
      f.set({ ...retention, "capture.max_paths": -1 });
      const paused = JSON.parse(await status("--json")), text = await status();
      expect(paused.settingsWarning).toContain("eviction is paused");
      expect(paused).not.toHaveProperty("captureAgeOut");
      expect(text).toContain("eviction is paused");
      expect(text).not.toMatch(/capture age-out|authored capture row/);
      // An ignored key also produces a warning, but the settings file is valid.
      f.set({ ...retention, "capture.age_out_notice_days": 21, "future.key": true });
      const active = JSON.parse(await status("--json"));
      expect(active.settingsWarning).toContain("Ignored");
      expect(active.captureAgeOut).toMatchObject({ authoredDueWithin7Days: 1, authoredDays: 60, withinDays: 21 });
      expect(await status()).toContain("capture age-out");
      rmSync(join(f.base, "settings.json"));
      expect(JSON.parse(await status("--json")).captureAgeOut).toMatchObject({ authoredDueWithin7Days: 1, authoredDays: 45, withinDays: 7 });
    } finally { reads.mockRestore(); }
  });
});

test("#1249: native ingest stores its row without aging older tool rows on refused settings", async () => {
  const f = gitRig(), project = memoryProjectKey(f.root, { repositoryIsolation: true });
  f.set({ "capture.tool_retention_days": 30 });
  aged(f, [20], project);
  f.set({ "capture.max_paths": -1 });
  const file = join(f.root, "session.jsonl"), timestamp = new Date(Date.now() - 60_000).toISOString();
  writeFileSync(file, [
    { type: "session_meta", timestamp, payload: { id: "synthetic-session", cwd: f.root } },
    { type: "response_item", timestamp, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "new answer" }] } },
  ].map(row => JSON.stringify(row) + "\n").join(""));
  expect((await ingestTranscript("codex", { base: f.base, cwd: f.root, files: [file] })).imported).toBe(1);
  const store = new CaptureStore({ memoryDir: f.base, project, readOnly: true });
  try { expect(store.rows().map(row => row.excerpt)).toEqual(["windowneedle age20", "new answer"]); }
  finally { store.close(); }
});

test("gc refuses an invalid settings file before it removes anything, with explicit batches too", async () => {
  const f = rig(); f.set({ "capture.tool_retention_days": 40 }); aged(f, [30]);
  writeFileSync(join(f.base, "settings.json"), "{ broken");
  await withHome(f.base, async () => {
    for (const argv of [["gc", "--batches", "1", "--confirm"], ["gc", "--batches", "1"], ["gc", "--confirm"]])
      expect(await runCli(argv, { cwd: f.root, env: {} }).then(() => "ran", error => String(error.message)), argv.join(" ")).toContain("settings.json");
  });
  expect(() => runGc(f.base)).toThrow(MemoryConfigError); expect(() => planGc(f.base)).toThrow(MemoryConfigError);
  expect(captureRows(f)).toBe(1); // 30 days is past the built-in 14-day window, inside the configured 40
  f.set({ "capture.tool_retention_days": 40 }); expect(runGc(f.base).shards[0]!.expired).toBe(0);
  f.set({ "capture.tool_retention_days": 20 }); expect(planGc(f.base)[0]!.expiredRows).toBe(1); expect(runGc(f.base).shards[0]!.expired).toBe(1);
});

test("one gc run evicts under the settings it started with", () => {
  const f = rig(); f.set({ "capture.tool_retention_days": 40 }); aged(f, [30]);
  const plan = retired.planRetiredIndexes, index = spyOn(retired, "planRetiredIndexes").mockImplementation(base => { f.set({ "capture.retention_days": -1 }); return plan(base); });
  try { expect(runGc(f.base, { retiredIndexes: true }).shards[0]!.expired).toBe(0); } finally { index.mockRestore(); }
  expect(captureRows(f)).toBe(1);
});

test("vault-candidates gives each project the configured read budget", async () => {
  const f = rig(); f.set({ "read.budget_ms": 100 });
  curatedNote(f);
  const left: number[] = [], shard = spyOn(vault, "vaultCandidates").mockImplementation(async () => { left.push(readDeadline()! - performance.now()); return []; });
  try { for (const project of [undefined, f.project]) await vaultCandidatesAll(f.base, { policy: { screen: async () => true } as never, ...(project ? { project } : {}) }); } finally { shard.mockRestore(); }
  expect(left.length).toBe(2); for (const ms of left) expect(ms).toBeLessThanOrEqual(100);
});

test("a locked capture database ends a search with read_busy inside the read budget", async () => {
  const f = rig(); f.set({ "read.budget_ms": 50 }); curatedNote(f); aged(f, [1]);
  await withHome(f.base, async () => {
    const cli = (...argv: string[]) => runCli(argv, { cwd: f.root, env: {} });
    expect(await cli("search", "windowneedle", "--all-projects")).toContain("capture:1");
    const dir = (() => { const store = new CaptureStore({ memoryDir: f.base, project: f.project }); try { return store.dir; } finally { store.close(); } })();
    const held = new Database(join(dir, "capture.db")); held.run("PRAGMA locking_mode = EXCLUSIVE"); held.run("BEGIN EXCLUSIVE"); held.run("UPDATE rows SET status = status");
    try {
      expect(fts.captureSearch(dir, "windowneedle", 5)).toEqual([]); // the host function still degrades to no rows
      let started = performance.now();
      expect(await cli("search", "windowneedle", "--all-projects").then(out => out, error => String(error.message))).toBe(RECALL_BUSY_MESSAGE);
      expect(performance.now() - started).toBeLessThan(1500);
      const store = new MemoryStore({ memoryDir: f.base, deferPromotions: true }); started = performance.now();
      try {
        let refused: unknown; try { withReadDeadline(() => store.search("windowneedle", { project: f.project }), newReadDeadline(f.base)); } catch (error) { refused = error; }
        expect(readContention(refused)).toBeDefined(); expect(performance.now() - started).toBeLessThan(1500);
      } finally { store.close(); }
    } finally { held.run("ROLLBACK"); held.close(); }
  });
}, 20_000);

test("a cross-project search keeps the capture windows it started with", () => {
  const f = rig(); f.set({ "capture.tool_retention_days": 20 });
  const other = "github.com/o/other"; aged(f, [10, 30]); aged(f, [10, 30], other);
  const found = () => searchAllProjects(f.base, "windowneedle").hits.map(hit => hit.capture!.excerpt).sort();
  const expected = ["windowneedle age10", "windowneedle age10"]; expect(found()).toEqual(expected);
  for (const edit of [() => f.set({ "capture.tool_retention_days": 40 }), () => f.set({ "capture.tool_retention_days": 5 }), () => writeFileSync(join(f.base, "settings.json"), "{ broken")]) {
    f.set({ "capture.tool_retention_days": 20 });
    const real = fts.captureSearchWindows; let calls = 0;
    const spy = spyOn(fts, "captureSearchWindows").mockImplementation((...args) => { if (calls++ === 0) edit(); return real(...args); });
    try { expect(found()).toEqual(expected); expect(calls).toBe(2); } finally { spy.mockRestore(); }
  }
});

test("a repository whose .amem is a plain file keeps the machine's hook limits", () => {
  const f = rig(); f.set({ "hook.context_bytes": 900, "capture.max_excerpt": 700, "capture.max_paths": 9 });
  rmSync(join(f.root, ".amem"), { recursive: true }); writeFileSync(join(f.root, ".amem"), "not a directory");
  expect(hookContextBytes(f.base, f.root)).toBe(900);
  expect(hookCaptureConfig(f.base, f.root)).toMatchObject({ excerptBytes: 700, capturePaths: 9 });
});

test("capacity refuses an invalid settings file with an explicit share too, as text and JSON", async () => {
  const f = rig(); aged(f, [1]); writeFileSync(join(f.base, "settings.json"), "{ broken");
  await withHome(f.base, async () => {
    for (const argv of [["capacity", "--disk-share", "0.02"], ["capacity", "--disk-share", "0.02", "--json"], ["capacity"]])
      expect(await runCli(argv, { cwd: f.root, env: {} }).then(() => "ran", error => String(error.message)), argv.join(" ")).toContain("settings.json");
  });
});

test("search --all-projects takes its default limit from the search's own settings read", async () => {
  const f = rig(); aged(f, [1, 2, 3]); f.set({ "search.limit": 2 });
  await withHome(f.base, async () => {
    const hits = async (...extra: string[]) => JSON.parse(await runCli(["search", "windowneedle", "--all-projects", "--json", ...extra], { cwd: f.root, env: {} })).hits.length;
    expect(await hits()).toBe(2); expect(await hits("--limit", "3")).toBe(3);
    const reads = spyOn(settingsReads, "resolveSetting"); try { await hits(); expect(reads).not.toHaveBeenCalled(); } finally { reads.mockRestore(); }
  });
  expect(searchAllProjects(f.base, "windowneedle").hits.length).toBe(3); // a host's default stays 50
});

test("the console inbox survives an invalid settings file and names it, until the file is fixed", () => {
  const f = rig(); aged(f, [1]); writeFileSync(join(f.base, "settings.json"), "{ broken");
  const first = computeInbox(f.base), alert = first.items.find(item => item.id === "capacity:settings");
  expect(alert?.detail).toContain("settings.json"); expect(alert?.verbs).toEqual([]);
  f.set({}); expect(computeInbox(f.base, first.capacity).items.some(item => item.id === "capacity:settings")).toBe(false);
});

test("with an existing queue the inbox lists no candidates until an invalid settings file is repaired; other candidate errors surface", () => {
  const f = rig(); aged(f, [1]); const queue = new CandidateStore({ memoryDir: f.base });
  try { queue.put({ kind: "memory", project: f.project, text: "queued finding", noteKind: "finding", evidenceRefs: ["file:a.ts"], origin: "manual" } as unknown as Parameters<CandidateStore["put"]>[0], "public"); } finally { queue.close(); }
  const groups = (previous?: ReturnType<typeof computeInbox>["capacity"]) => { const inbox = computeInbox(f.base, previous); return { inbox, candidates: inbox.items.filter(item => item.group === "candidate").length, alert: inbox.items.find(item => item.id === "capacity:settings") }; };
  const before = groups(); expect([before.candidates, before.alert]).toEqual([1, undefined]);
  writeFileSync(join(f.base, "settings.json"), "{ broken");
  const broken = groups(before.inbox.capacity); expect(broken.candidates).toBe(0); expect(broken.inbox.items.map(item => item.id)).toEqual(["capacity:settings"]);
  expect(broken.alert?.detail).toContain("settings.json"); expect([broken.inbox.more, broken.inbox.expiresAt]).toEqual([0, null]);
  f.set({}); const after = groups(broken.inbox.capacity); expect([after.candidates, after.alert]).toEqual([1, undefined]);
  rmSync(join(f.base, "candidates.db")); mkdirSync(join(f.base, "candidates.db")); expect(() => computeInbox(f.base)).toThrow("pending candidates unavailable");
});

test("a screened excerpt is empty when the redaction marker does not fit", async () => {
  const marker = "[secret-screened]", screen = (text: string) => text.includes("x"), at = "2026-01-01T00:00:00.000Z";
  const excerpt = (text: string, excerptBytes: number) => normalizeCaptureFields({ agent: "codex", event: "Stop", at, excerpt: text }, undefined, screen, { excerptBytes }).excerpt;
  expect([excerpt("x", 1), excerpt("x marks", marker.length - 1), excerpt("x marks", marker.length), excerpt("ok", 1)]).toEqual(["", "", marker, "o"]);
  expect(excerpt(marker, 5)).toBe(""); // staged under a higher limit, stored under a lower one
  const f = gitRig(); f.set({ "capture.max_excerpt": 1 }); writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["q"] }));
  const store = new CaptureStore({ memoryDir: f.base, project: f.project, cwd: f.root });
  try { store.append({ project: f.project, agent: "codex", event: "Stop", excerpt: "q" }); expect(store.rows().map(row => row.excerpt)).toEqual([""]); } finally { store.close(); }
  // A screened tool row or summary is still refused, not staged with an empty excerpt.
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["r", "q"] })); const options = { base: f.base, cwd: f.root };
  expect(await stageHookCapture("PostToolUse", { session_id: "s", tool_name: "Bash", tool_input: { command: "r" }, tool_response: "r" }, options)).toBeUndefined();
  expect(await stageTranscriptCapture({ agent: "claude", event: "Compact", excerpt: "q", at }, options)).toBeUndefined();
});

test("a limit that cuts through a machine PII match keeps none of it, through either key and at every writer", async () => {
  const pii = "Example Name", cap = pii.length - 1;
  for (const key of ["capture.max_excerpt", "excerptBytes"] as const) {
    const f = gitRig(), limit = (value: number) => {
      writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: [pii], ...(key === "excerptBytes" ? { excerptBytes: value } : {}) }));
      if (key === "capture.max_excerpt") { mkdirSync(join(f.root, ".amem"), { recursive: true }); writeFileSync(join(f.root, ".amem", "settings.json"), JSON.stringify({ [key]: value })); }
    };
    const stored = (value: number, excerpt: string) => {
      limit(value); const store = new CaptureStore({ memoryDir: f.base, project: f.project, cwd: f.root });
      try { store.append({ project: f.project, agent: "codex", event: "Stop", excerpt }); return store.rows().at(-1)!.excerpt; } finally { store.close(); }
    };
    expect(stored(cap, pii), key).toBe("");
    expect(stored(20, `a long enough lead ${pii}`), key).toBe("[secret-screened]");
    expect(stored(5, "harmless text"), key).toBe("harml");
    // Both texts pass the screen of the raw input and match only once a line break or a private span is gone.
    limit(cap); const options = { base: f.base, cwd: f.root };
    expect(await stageHookCapture("PostToolUse", { session_id: "s", tool_name: "Bash", tool_input: { command: "Example\nName" }, tool_response: "" }, options), key).toBeUndefined();
    expect(await stageTranscriptCapture({ agent: "claude", event: "Compact", excerpt: "Exam<private>x</private>ple Name", at: "2026-01-01T00:00:00.000Z" }, options), key).toBeUndefined();
  }
});

test("#1129 D11: a running MCP server keeps its lock waits until restart, while a display read takes read.budget_ms per call", async () => {
  const f = rig(), start = () => createMemoryMcp({ cwd: f.root, base: f.base, project: f.project });
  new MemoryStore({ memoryDir: f.base }).close(); f.set({ "sqlite.busy_timeout_ms": 900, "candidates.busy_timeout_ms": 800, "read.budget_ms": 450 });
  const waits: number[] = [], real = Database.prototype.run;
  Database.prototype.run = function (this: Database, ...args: Parameters<typeof real>) { const wait = /busy_timeout = (\d+)/.exec(String(args[0]))?.[1]; if (wait) waits.push(Number(wait)); return real.apply(this, args); } as typeof real;
  const during = async (mcp: ReturnType<typeof start>, tool: "amem_work_state_write" | "amem_search" | "amem_remember", args: Record<string, unknown>) => { waits.length = 0; await mcp.tools[tool](args); return [...waits]; };
  const calls = async (mcp: ReturnType<typeof start>, text: string) => ({ work: await during(mcp, "amem_work_state_write", { list: "w", fields: { status: "doing" } }),
    search: await during(mcp, "amem_search", { query: "anything" }), propose: await during(mcp, "amem_remember", { text }) });
  const budget = (list: number[], max: number) => list.some(wait => wait > max - 100 && wait <= max);
  try {
    const mcp = start();
    try {
      await during(mcp, "amem_remember", { text: "first proposal opens the queue" });
      f.set({ "sqlite.busy_timeout_ms": 30, "candidates.busy_timeout_ms": 20, "read.budget_ms": 10 });
      const { work, search, propose } = await calls(mcp, "second proposal");
      expect(Math.max(...work)).toBe(900); expect(propose).toContain(800); // work lists and the candidate queue
      expect(Math.min(...search)).toBeLessThanOrEqual(10); expect(budget(search, 450)).toBeFalse(); // a display read: the new budget
      expect(budget(propose, 450)).toBeTrue(); // a proposal's note lookup: the store's own budget
    } finally { mcp.close(); }
    const restarted = start();
    try { const { work, search, propose } = await calls(restarted, "third proposal"); expect(Math.max(...work, ...search, ...propose)).toBe(30); expect(propose).toContain(20); } finally { restarted.close(); }
  } finally { Database.prototype.run = real; }
});
