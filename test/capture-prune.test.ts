import * as platform from "../src/memory/platform.ts";
import { captureMaintenanceText } from "../src/memory/capture-prune-text.ts";
import { CAPTURE_OFFLOAD_WATERMARK, TOOL_INDEX_SQL } from "../src/memory/capture-internal.ts";
import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureStore } from "../src/memory/capture.ts";
import { confirmCaptureMaintenance, previewCaptureMaintenance, type CaptureMaintenanceRequest, type CapturePruneClass } from "../src/memory/capture-prune.ts";
import { importClaudeMemCapture } from "../src/memory/import.ts";
import { registerReaderLease } from "../src/memory/reader-lease.ts";
import { appendAlias } from "../src/memory/shard.ts";
import { CandidateStore } from "../src/memory/candidates.ts";
import { recordCandidates, recordCaptureLookup, recordSourceCheck } from "../src/memory/record-candidates.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { runCli } from "../src/cli.ts";
import * as projectIdentity from "../src/memory/project.ts";

const temporary: string[] = [];
const now = Date.parse("2026-12-20T00:00:00.000Z");
const day = 86_400_000;
const older = new Date(now - day).toISOString();
const sessions = ["1234567890abcdef", "1234567890abcdee"];

function fixture() {
  const root = fs.mkdtempSync(join(tmpdir(), "capture-prune-"));
  temporary.push(root);
  const cwd = join(root, "checkout");
  fs.mkdirSync(cwd);
  expect(Bun.spawnSync(["git", "init", "-q"], { cwd }).exitCode).toBe(0);
  expect(Bun.spawnSync(["git", "remote", "add", "origin", "https://github.com/amem-fixtures/capture-maintenance.git"], { cwd }).exitCode).toBe(0);
  const base = join(root, "memory"), project = projectIdentity.memoryProjectKey(cwd);
  const open = () => new CaptureStore({ memoryDir: base, project, cwd, now: () => now });
  const store = open(), file = join(store.dir, "capture.db");
  return { root, base, cwd, project, open, store, file };
}

function snapshots(dir: string): Record<string, string> {
  return Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort()
    .map(file => [file, fs.readFileSync(file).toString("base64")]));
}

afterEach(() => {
  for (const root of temporary.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const prune = (...classes: CapturePruneClass[]) => ({ action: "prune", classes } as const);
const compact = { action: "compact" } as const;
function apply(base: string, request: CaptureMaintenanceRequest) {
  return confirmCaptureMaintenance(base, request, previewCaptureMaintenance(base, request).fingerprint);
}

test("preview stays read-only and selects classes, preserving uncovered rows and the lowest duplicate id", () => {
  const f = fixture(), add = (event: string, excerpt: string, session = sessions[0], tool = "Read", agent = "claude") =>
    f.store.append({ project: f.project, agent, event, excerpt, at: older, ...(session ? { session } : {}), tool });
  const first = add("Note", "duplicate text");
  add("PreToolUse", "removepretool");
  add("PostToolUseFailure", "post failure");
  add("PreToolUse", "uncovered later");
  add("PreToolUse", "uncovered different tool", sessions[0], "Write");
  add("PreToolUse", "uncovered different session", sessions[1]);
  add("Note", "duplicate text");
  add("Note", "duplicate text", sessions[1]);
  add("observation", "removeimport", "", "Read", "claude-mem");
  add("observation", "removeimport", "", "Read", "claude-mem");
  expect(f.store.readPage({ project: f.project, query: "removeimport", limit: 10 }).engine).toBe("fts5");
  f.store.close();

  const request = prune("pre-tool-covered", "exact-duplicate", "claude-mem-import");
  const before = snapshots(f.base), preview = previewCaptureMaintenance(f.base, request);
  expect(snapshots(f.base)).toEqual(before);
  expect(preview.shards).toEqual([{ project: f.project, rows: 4, excerptBytes: Buffer.byteLength("removepretoolduplicate textremoveimportremoveimport"), oldest: older, newest: older }]);
  expect(previewCaptureMaintenance(f.base, { ...request, before: older }).shards[0]).toMatchObject({ rows: 0 });
  expect(confirmCaptureMaintenance(f.base, request, preview.fingerprint).shards[0]).toMatchObject({ removedRows: 4, remainingRows: 0 });

  const check = f.open();
  expect(check.rows().map(row => row.excerpt)).toEqual(["duplicate text", "post failure", "uncovered later",
    "uncovered different tool", "uncovered different session", "duplicate text"]);
  expect(check.rows()[0]?.id).toBe("id" in first ? first.id : 0);
  expect(check.readPage({ project: f.project, query: "removepretool", order: "id", limit: 10 }).rows).toEqual([]);
  check.close();
  const db = new Database(f.file);
  try {
    for (const table of ["fts_docsize", "mcp_fts"]) expect(db.query(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 6 });
    expect(db.query("SELECT COUNT(*) AS n FROM fts WHERE fts MATCH 'removeimport'").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM mcp_fts WHERE mcp_fts MATCH 'removeimport'").get()).toEqual({ n: 0 });
    expect(db.query("SELECT CAST((SELECT value FROM meta WHERE key = 'bytes') AS INTEGER) AS total, SUM(bytes) AS actual FROM rows").get()).toMatchObject({
      actual: (db.query("SELECT CAST(value AS INTEGER) AS n FROM meta WHERE key = 'bytes'").get() as { n: number }).n,
    });
  } finally { db.close(); }
});

test("exact duplicates preserve authored rows and a candidate citing the later Record", () => {
  const f = fixture();
  const authored = ["Record", "Recap", "Compact"];
  const later = new Date(Date.parse(older) + 1_000).toISOString();
  for (const event of [...authored, "PostToolUse"]) {
    for (const at of [older, later]) f.store.append({ project: f.project, agent: "claude", event, at,
      ...(sessions[0] ? { session: sessions[0] } : {}), excerpt: "amem: decision | - | Keep authored source evidence" });
  }
  const originals = f.store.rows();
  const ids = originals.filter(row => authored.includes(row.event)).map(row => row.id);
  expect(ids).toHaveLength(6);
  const cited = originals.find(row => row.event === "Record" && row.at === later)!;
  const [proposal] = recordCandidates({ rows: [cited], partial: false }, f.project, { queued: new Set(), reviewed: new Set() }).proposals;
  expect(proposal?.input).toMatchObject({ record: { sources: [{ at: later }] } });
  f.store.close();
  const candidates = new CandidateStore({ memoryDir: f.base });
  try {
    const candidateId = candidates.put(proposal!.input, "public");
    const request = prune("exact-duplicate");
    const preview = previewCaptureMaintenance(f.base, request);
    expect(preview.shards[0]).toMatchObject({ rows: 1 });
    expect(confirmCaptureMaintenance(f.base, request, preview.fingerprint).shards[0]).toMatchObject({ removedRows: 1, remainingRows: 0 });

    const reader = f.open();
    try {
      expect(reader.rows().filter(row => authored.includes(row.event)).map(row => row.id)).toEqual(ids);
      expect(reader.rows().filter(row => row.event === "PostToolUse")).toHaveLength(1);
    } finally { reader.close(); }

    const store = new MemoryStore({ memoryDir: f.base, deferPromotions: true, screen: () => "promote" });
    try {
      const accepted = candidates.accept(candidateId, { project: f.project, actor: "person", verdict: "public", store,
        policy: () => true, recordSource: recordSourceCheck(recordCaptureLookup(f.base, f.cwd)) });
      expect(accepted.alreadyAccepted).toBe(false);
      expect(store.get(accepted.noteId, f.project)?.text).toContain("Keep authored source evidence");
    } finally { store.close(); }
  } finally { candidates.close(); }
});

test("prune bounds each confirm and reports remaining rows", () => {
  const f = fixture();
  f.store.close();
  const db = new Database(f.file);
  db.run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 1100)
    INSERT INTO rows (at, project, agent, event, paths, excerpt, bytes)
    SELECT ?, ?, 'claude-mem', 'observation', '[]', 'batch fixture', 13 FROM n`, [older, f.project]);
  db.run("INSERT INTO meta (key, value) VALUES ('bytes', '14300')");
  db.close();
  const result = apply(f.base, prune("claude-mem-import")).shards[0];
  expect(result?.removedRows).toBeGreaterThan(0);
  expect(result?.removedRows).toBeLessThanOrEqual(1024);
  expect(result?.removedRows ?? 0).toBe(1100 - (result?.remainingRows ?? 0));
  expect(previewCaptureMaintenance(f.base, prune("claude-mem-import")).shards[0]).toMatchObject({ rows: result?.remainingRows });
});

test("confirm refuses a changed capture snapshot without deleting rows", () => {
  const f = fixture();
  f.store.append({ project: f.project, at: older, agent: "claude-mem", event: "summary", excerpt: "old imported row" });
  f.store.close();
  const request = prune("claude-mem-import"), preview = previewCaptureMaintenance(f.base, request);
  const changed = f.open();
  changed.append({ project: f.project, at: older, agent: "claude", event: "Note", excerpt: "new unrelated row" });
  changed.close();
  const before = snapshots(f.base);
  expect(() => confirmCaptureMaintenance(f.base, request, preview.fingerprint)).toThrow("changed");
  expect(snapshots(f.base)).toEqual(before);
});

test("restart and wider import skip the watermark, including older rows seen for the first time", async () => {
  const f = fixture(), source = join(f.root, "claude-mem.db");
  f.store.close();
  appendAlias(f.base, { alias: "source-project", key: f.project, actor: "person", machine: "fixture" });
  const db = new Database(source);
  db.run("CREATE TABLE observations (id INTEGER PRIMARY KEY, project TEXT, title TEXT, text TEXT, narrative TEXT, created_at_epoch INTEGER)");
  const add = (id: number, at: number, text: string) =>
    db.run("INSERT INTO observations (id, project, text, created_at_epoch) VALUES (?, 'source-project', ?, ?)", [id, text, at]);
  add(1, now - day, "original imported excerpt");
  const opts = { base: f.base, project: f.project, cwd: f.cwd, now, db: source, days: 2 };
  expect(await importClaudeMemCapture(opts)).toMatchObject({ added: 1 });
  expect(apply(f.base, prune("claude-mem-import")).shards[0]).toMatchObject({ removedRows: 1 });
  add(2, now - day * 3, "previously unseen older excerpt");
  expect(await importClaudeMemCapture({ ...opts, restart: true, days: 10 })).toMatchObject({ read: 2, added: 0, skipped: 2 });
  add(3, now, "newer permitted excerpt");
  expect(await importClaudeMemCapture({ ...opts, restart: true, days: 10 })).toMatchObject({ read: 3, added: 1, skipped: 2 });
  db.close();
});

function fragmented() {
  const f = fixture();
  for (let i = 0; i < 180; i++) f.store.append({ project: f.project, at: older, agent: "claude-mem", event: "summary", excerpt: `${i} ${"reclaimable content ".repeat(350)}` });
  f.store.close();
  expect(apply(f.base, prune("claude-mem-import")).shards[0]).toMatchObject({ removedRows: 180 });
  return f;
}

test("compaction refuses live SQLite readers and registered leases without changing files", () => {
  const f = fragmented(), preview = previewCaptureMaintenance(f.base, compact);
  const live = new Database(f.file, { readonly: true });
  try {
    live.run("BEGIN");
    live.query("SELECT COUNT(*) FROM rows").get();
    const files = snapshots(f.base);
    expect(confirmCaptureMaintenance(f.base, compact, preview.fingerprint).shards).toEqual([{ project: f.project, reason: "busy" }]);
    expect(snapshots(f.base)).toEqual(files);
  } finally { live.close(); }
  const release = registerReaderLease(f.base, { scope: "shard" });
  try {
    const files = snapshots(f.base);
    expect(confirmCaptureMaintenance(f.base, compact, preview.fingerprint).shards).toEqual([{ project: f.project, reason: "busy" }]);
    expect(snapshots(f.base)).toEqual(files);
  } finally { release(); }
});

test("compaction preserves the repair message for a malformed reader admission fence", () => {
  const f = fragmented(), preview = previewCaptureMaintenance(f.base, compact);
  const fence = join(f.base, "reader-admission.db");
  fs.mkdirSync(fence);
  const files = snapshots(f.base);
  expect(() => confirmCaptureMaintenance(f.base, compact, preview.fingerprint))
    .toThrow("requires a regular reader admission fence; inspect the memory home");
  expect(fs.lstatSync(fence).isDirectory()).toBe(true);
  expect(snapshots(f.base)).toEqual(files);
});

test("compaction rechecks free disk at confirmation and reclaims the previewed pages", () => {
  const f = fragmented(), preview = previewCaptureMaintenance(f.base, compact), shard = preview.shards[0];
  if (!shard || !("freelistPages" in shard)) throw new Error("expected a compaction preview");
  expect(shard.reclaimableBytes).toBeGreaterThan(0);
  const disk = spyOn(fs, "statfsSync");
  const stats = fs.statfsSync(f.base);
  disk.mockReturnValue({ ...stats, bavail: 0 });
  try {
    const files = snapshots(f.base);
    expect(confirmCaptureMaintenance(f.base, compact, preview.fingerprint).shards).toEqual([{ project: f.project, reason: "space" }]);
    expect(snapshots(f.base)).toEqual(files);
  } finally { disk.mockRestore(); }
  expect(confirmCaptureMaintenance(f.base, compact, preview.fingerprint).shards[0]).toHaveProperty("fileBytes");
  const actual = fs.statSync(f.file).size;
  expect(shard.fileBytes - actual).toBeGreaterThanOrEqual(shard.reclaimableBytes);
});

test("a concurrent hook spools under the exclusive compaction lock and drains exactly once", () => {
  const f = fragmented(), preview = previewCaptureMaintenance(f.base, compact);
  const run = Database.prototype.run;
  let invoked = false;
  const connection = spyOn(Database.prototype, "run").mockImplementation(function (this: Database, sql, ...params) {
    if (sql === "VACUUM") {
      invoked = true;
      // Run a real hook in a second process after compaction acquires its writer lock.
      const hooks = join(import.meta.dir, "../src/hooks.ts");
      const child = Bun.spawnSync([process.execPath, "-e", `
        import { runHook } from ${JSON.stringify(hooks)};
        console.log(JSON.stringify(await runHook("PostToolUse",
          { tool_name: "Read", tool_response: "concurrent hook fixture" },
          { base: ${JSON.stringify(f.base)}, cwd: ${JSON.stringify(f.cwd)} }, { deadlineMs: 5000 })));
      `], { cwd: f.cwd });
      expect(child.exitCode).toBe(0);
      const receipt = JSON.parse(child.stdout.toString().trim()) as { pending?: boolean; captured: boolean };
      expect(receipt.pending || receipt.captured).toBe(true);
      const spool = join(f.store.dir, "spool");
      const queued = [spool, join(f.base, "hook-spool")].filter(dir => fs.existsSync(dir));
      expect(queued.some(dir => Object.values(snapshots(dir)).some(value => Buffer.from(value, "base64")
        .includes("concurrent hook fixture")))).toBe(true);
    }
    return run.call(this, sql, ...params);
  });
  try {
    expect(confirmCaptureMaintenance(f.base, compact, preview.fingerprint).shards[0]).toHaveProperty("fileBytes");
    expect(invoked).toBe(true);
  } finally { connection.mockRestore(); }
  const follower = join(import.meta.dir, "../src/hooks.ts");
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { runHook } from ${JSON.stringify(follower)};
    for (let i = 0; i < 2; i++) await runHook("PostToolUse",
      { tool_name: "Read", tool_response: "uncontended hook fixture" },
      { base: ${JSON.stringify(f.base)}, cwd: ${JSON.stringify(f.cwd)} }, { deadlineMs: 5000 });
  `], { cwd: f.cwd });
  expect(child.exitCode).toBe(0);
  const reader = f.open();
  try { expect(reader.rows().filter(row => row.excerpt.includes("concurrent hook fixture"))).toHaveLength(1); }
  finally { reader.close(); }
});

test("capture maintenance refuses invalid arguments before resolving the default project", async () => {
  const f = fixture();
  f.store.close();
  const resolveProject = spyOn(projectIdentity, "memoryProjectKey");
  try {
    const context = { cwd: f.cwd };
    await expect(runCli(["capture", "prune"], context)).rejects.toThrow("--class");
    await expect(runCli(["capture", "prune", "--class", "exact-duplicate", "--before", "yesterday"], context)).rejects.toThrow("--before");
    await expect(runCli(["capture", "compact", "--confirm"], context)).rejects.toThrow("--fingerprint");
    expect(resolveProject).not.toHaveBeenCalled();
  } finally { resolveProject.mockRestore(); }
});

test("CLI accepts repeatable classes and requires the matching preview fingerprint", async () => {
  const f = fixture();
  f.store.append({ project: f.project, at: older, agent: "claude-mem", event: "summary", excerpt: "imported text" });
  f.store.close();
  const previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.base;
  const argv = ["capture", "prune", "--class", "claude-mem-import", "--class", "exact-duplicate", "--all", "--json"];
  try {
    await expect(runCli([...argv, "--confirm"], { cwd: f.cwd })).rejects.toThrow("fingerprint");
    const preview = JSON.parse(await runCli(argv, { cwd: f.cwd }));
    expect(preview.shards[0]).toMatchObject({ rows: 1 });
    expect(JSON.parse(await runCli([...argv, "--confirm", "--fingerprint", preview.fingerprint], { cwd: f.cwd })).shards[0])
      .toMatchObject({ removedRows: 1, remainingRows: 0 });
  } finally {
    if (previous === undefined) delete process.env.AMEM_HOME;
    else process.env.AMEM_HOME = previous;
  }
});

for (const trigger of ["append", "drain"]) test(`#1109 ${trigger} consumes queued imports through the prune watermark`, () => {
  const f = fixture();
  const row = (delta: number, agent = "claude-mem") => ({ project: f.project, agent, event: "summary",
    at: new Date(Date.parse(older) + delta).toISOString(), excerpt: agent + delta });
  f.store.append(row(0));
  const queue = join(f.store.dir, "spool.jsonl");
  f.store.close();
  fs.writeFileSync(queue, [row(-1), row(0), row(1), row(-1, "other")].map(r => JSON.stringify(r) + "\n").join(""));
  expect(apply(f.base, prune("claude-mem-import")).shards[0]?.removedRows).toBe(1);
  const store = f.open();
  try {
    if (trigger === "append") store.append(row(2, "other"));
    else expect(store.drain()).toEqual({ drained: 2, skipped: 2 });
    expect(store.drain()).toEqual({ drained: 0, skipped: 0 });
    expect(store.rows().filter(r => r.agent === "claude-mem").map(r => r.excerpt)).toEqual(["claude-mem1"]);
    expect(store.rows().some(r => r.excerpt === "other-1")).toBeTrue();
  } finally { store.close(); }
});

for (const after of [2, 3]) test(`#1109 zero selected rows recheck after version read ${after}`, () => {
  const f = fixture(), request = prune("claude-mem-import");
  f.store.close();
  const preview = previewCaptureMaintenance(f.base, request);
  const stat = fs.lstatSync, journal = platform.realPath(f.file) + "-journal";
  let reads = 0, afterAppend: Buffer | undefined;
  // Inject after the plan's final snapshot or after the pre-open check, before BEGIN IMMEDIATE.
  const spy = spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof stat>) => {
    const value = stat(...args);
    if (args[0] === journal && ++reads === after) {
      const store = f.open();
      try { store.append({ project: f.project, at: older, agent: "claude-mem", event: "summary", excerpt: "concurrent" }); }
      finally { store.close(); }
      afterAppend = fs.readFileSync(f.file);
    }
    return value;
  }) as typeof stat);
  try {
    expect(confirmCaptureMaintenance(f.base, request, preview.fingerprint).shards).toEqual([{ project: f.project, reason: "changed" }]);
    expect(afterAppend).toBeDefined();
    expect(fs.readFileSync(f.file).equals(afterAppend!)).toBeTrue();
  } finally { spy.mockRestore(); }
});

test("#1109 zero selected rows leave the database unchanged and respect a writer", () => {
  const f = fixture(), request = prune("claude-mem-import");
  f.store.close();
  const before = fs.readFileSync(f.file);
  expect(apply(f.base, request).shards[0]).toMatchObject({ removedRows: 0, removedBytes: 0, remainingRows: 0 });
  expect(fs.readFileSync(f.file)).toEqual(before);
  const writer = new Database(f.file);
  try {
    writer.run("BEGIN IMMEDIATE");
    expect(apply(f.base, request).shards[0]?.reason).toBe("busy");
  } finally { writer.close(); }
});

test("#1109 lease inspection failures have fixed causes in JSON and text", () => {
  const f = fragmented(), dir = join(f.base, "readers");
  const check = (cause: string) => {
    const before = snapshots(f.base), result = apply(f.base, compact);
    expect(JSON.parse(JSON.stringify(result)).shards).toEqual([{ project: f.project, reason: "unavailable", cause }]);
    expect(captureMaintenanceText(result)).toContain(cause);
    expect(snapshots(f.base)).toEqual(before);
  };
  fs.mkdirSync(dir, { recursive: true });
  const bad = join(dir, "bad.json");
  fs.writeFileSync(bad, "{}");
  check("invalid reader lease filename");
  fs.unlinkSync(bad);
  const malformed = join(dir, "1-" + "a".repeat(64) + ".json");
  fs.writeFileSync(malformed, "{");
  check("unreadable or invalid reader lease");
  fs.unlinkSync(malformed);
  const release = registerReaderLease(f.base);
  const live = spyOn(platform, "processLiveness").mockReturnValue("unknown");
  try { check("unknown reader liveness"); } finally { live.mockRestore(); release(); }
  fs.rmdirSync(dir);
  fs.writeFileSync(dir, "");
  check("unreadable or invalid reader lease directory");
});

test("#1109 class preview distinguishes missing, zero and positive offload counts", () => {
  const f = fixture(), request = prune("claude-mem-import");
  for (const excerpt of ["one", "two"]) f.store.append({ project: f.project, agent: "claude-mem", event: "summary", at: older, excerpt });
  const ids = f.store.rows().map(row => row.id).sort((a, b) => a - b);
  f.store.close();
  const absent = previewCaptureMaintenance(f.base, request);
  expect(absent.shards[0]).not.toHaveProperty("aboveOffloadWatermark");
  expect(captureMaintenanceText(absent)).not.toContain("offload watermark");
  for (const [id, count] of [[ids[0]!, 1], [ids[1]!, 0]] as const) {
    const db = new Database(f.file);
    try { db.run("INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)", [CAPTURE_OFFLOAD_WATERMARK, String(id)]); }
    finally { db.close(); }
    const preview = previewCaptureMaintenance(f.base, request);
    expect(preview.shards[0]).toMatchObject({ rows: 2, aboveOffloadWatermark: count });
    expect(captureMaintenanceText(preview)).toContain(count + " above the offload watermark");
  }
});

test("#1109 compaction still reports a malformed lease that appears after the first admission", () => {
  const f = fragmented(), preview = previewCaptureMaintenance(f.base, compact);
  const before = fs.readFileSync(f.file), dir = join(f.base, "shard-readers");
  fs.mkdirSync(dir, { recursive: true });
  const read = fs.readdirSync, target = platform.realPath(dir);
  let checks = 0;
  const spy = spyOn(fs, "readdirSync").mockImplementation(((...args: Parameters<typeof read>) => {
    const names = read(...args);
    if (args[0] === target && ++checks === 1) fs.writeFileSync(join(dir, "bad.json"), "{}");
    return names;
  }) as typeof read);
  try {
    expect(confirmCaptureMaintenance(f.base, compact, preview.fingerprint).shards).toEqual([
      { project: f.project, reason: "unavailable", cause: "invalid reader lease filename" },
    ]);
    expect(checks).toBe(2);
    expect(fs.readFileSync(f.file)).toEqual(before);
  } finally { spy.mockRestore(); }
});

test("#1117 compact alone migrates a historical table, rolls back interruption and resumes", () => {
  const f = fixture();
  f.store.append({ project: f.project, agent: "codex", event: "PostToolUse", excerpt: "survivor" });
  f.store.close();
  const index = () => {
    const db = new Database(f.file, { readonly: true });
    try { return db.query("SELECT sql FROM sqlite_schema WHERE name='rows_tool_at'").get(); }
    finally { db.close(); }
  };
  const expected = index();
  expect(expected).toMatchObject({ sql: expect.stringContaining("WHERE event NOT IN") });
  const legacy = new Database(f.file);
  legacy.run("DROP INDEX rows_tool_at"); legacy.close();
  const writer = f.open();
  writer.append({ project: f.project, agent: "codex", event: "PostToolUse", excerpt: "second" });
  writer.close();
  expect(index()).toBeNull();
  expect(previewCaptureMaintenance(f.base, compact).shards[0]).toMatchObject({ buildToolIndex: true });
  const original = Database.prototype.run;
  const spy = spyOn(Database.prototype, "run").mockImplementation(function (this: Database, sql: string, ...args: unknown[]) {
    const result = Reflect.apply(original, this, [sql, ...args]);
    if (sql.startsWith("CREATE INDEX rows_tool_at")) throw new Error("interrupt build");
    return result;
  } as typeof original);
  try { expect(() => apply(f.base, compact)).toThrow("interrupt build"); }
  finally { spy.mockRestore(); }
  expect(index()).toBeNull();
  expect(apply(f.base, compact).shards[0]).toHaveProperty("fileBytes");
  expect(index()).toEqual(expected);
  expect(previewCaptureMaintenance(f.base, compact).shards[0]).toMatchObject({ buildToolIndex: false });
  expect(apply(f.base, compact).shards[0]).toHaveProperty("fileBytes");
  const reopened = f.open();
  try { expect(reopened.stats().rows).toBe(2); } finally { reopened.close(); }
});

function replaceToolIndex(file: string, sql: string) {
  const db = new Database(file);
  try {
    db.run("DROP INDEX rows_tool_at");
    db.run(sql);
  } finally { db.close(); }
}

test("#1205 compact refuses the whole selection before writing and still previews a healthy project", async () => {
  const f = fixture();
  const other = new CaptureStore({ memoryDir: f.base, project: "other-project", now: () => now });
  for (const [store, project] of [[f.store, f.project], [other, "other-project"]] as const) {
    store.append({ project, agent: "codex", event: "PostToolUse", excerpt: "fixture" });
    store.close();
  }
  // Put the bad shard last so a premature apply would also touch the healthy shard.
  const all = previewCaptureMaintenance(f.base, compact);
  expect(all.shards).toHaveLength(2);
  const healthy = all.shards[0]!.project, project = all.shards[1]!.project;
  const single = previewCaptureMaintenance(f.base, { ...compact, project });
  replaceToolIndex(project === f.project ? f.file : join(other.dir, "capture.db"), "CREATE INDEX rows_tool_at ON rows(at)");
  const before = snapshots(f.base), previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.base;
  try {
    for (const [scope, fingerprint] of [[["--project", project], single.fingerprint], [["--all"], all.fingerprint]] as const) {
      for (const flags of [[], ["--confirm", "--fingerprint", fingerprint]]) {
        const args = ["capture", "compact", ...scope, ...flags];
        let exit = 0;
        const context = { cwd: f.cwd, env: {}, onExitCode: (code: number) => { exit = code; } };
        const text = await runCli(args, context);
        expect(exit).toBe(1);
        expect(snapshots(f.base)).toEqual(before);
        expect(text).toContain(project);
        expect(text).toContain("rows_tool_at");
        expect(text).toMatch(/close.*back up.*remove.*preview/i);
        expect(text).not.toContain("compacted");
        expect(text).not.toContain(f.base);
        exit = 0;
        const json = await runCli([...args, "--json"], { ...context, env: { CLAUDECODE: "fixture" } });
        expect(exit).toBe(1);
        expect(JSON.parse(json)).toEqual({ reason: "tool_index_mismatch", project, message: text });
        expect(snapshots(f.base)).toEqual(before);
      }
    }
    const valid = JSON.parse(await runCli(["capture", "compact", "--project", healthy, "--json"], { cwd: f.cwd }));
    expect(valid.shards).toMatchObject([{ project: healthy, buildToolIndex: false }]);
    expect(snapshots(f.base)).toEqual(before);

    fs.writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: [project] }), { mode: 0o600 });
    const marked = { cwd: f.cwd, env: { CLAUDECODE: "fixture" } };
    await expect(runCli(["capture", "compact", "--all", "--json"], marked)).rejects.toThrow("no partial result");
  } finally {
    if (previous === undefined) delete process.env.AMEM_HOME;
    else process.env.AMEM_HOME = previous;
  }
});

test("#1205 manual removal and a fresh confirmed compact restore the exact index and preserve the rows", () => {
  const f = fixture();
  f.store.append({ project: f.project, agent: "codex", event: "Record", excerpt: "keep this row" });
  f.store.close();
  replaceToolIndex(f.file, "CREATE INDEX rows_tool_at ON rows(id)");
  const db = new Database(f.file);
  const rows = db.query("SELECT * FROM rows ORDER BY id").all();
  try { db.run("DROP INDEX rows_tool_at"); } finally { db.close(); }
  expect(rows).toHaveLength(1);
  const preview = previewCaptureMaintenance(f.base, compact);
  expect(preview.shards[0]).toMatchObject({ buildToolIndex: true });
  expect(confirmCaptureMaintenance(f.base, compact, preview.fingerprint).shards[0]).toHaveProperty("fileBytes");
  const after = new Database(f.file, { readonly: true });
  try {
    expect(after.query("SELECT sql FROM sqlite_schema WHERE name='rows_tool_at'").get()).toEqual({ sql: TOOL_INDEX_SQL });
    expect(after.query("SELECT * FROM rows ORDER BY id").all()).toEqual(rows);
  } finally { after.close(); }
});

test.each(["CREATE TABLE rows_tool_at (n)", "CREATE VIEW rows_tool_at AS SELECT id FROM rows"])(
  "#1205 a non-index collision stays unavailable without index removal advice (%s)", sql => {
    const f = fixture();
    f.store.close();
    replaceToolIndex(f.file, sql);
    const before = snapshots(f.base);
    expect(() => previewCaptureMaintenance(f.base, compact)).toThrow("unavailable");
    expect(snapshots(f.base)).toEqual(before);
  });

test("#1205 a project cannot inject a second line into the refusal", () => {
  const text = captureMaintenanceText({ project: "fixture\nproject", reason: "tool_index_mismatch" });
  expect(text).toContain("fixture project");
  expect(text).not.toContain("\n");
});

test("#1205 the locked recheck reports the project once and never claims compaction", () => {
  const f = fixture();
  f.store.close();
  const preview = previewCaptureMaintenance(f.base, compact), before = fs.readFileSync(f.file);
  const run = Database.prototype.run;
  const spy = spyOn(Database.prototype, "run").mockImplementation(function (this: Database, sql: string, ...args: unknown[]) {
    const result = Reflect.apply(run, this, [sql, ...args]);
    if (sql === "BEGIN EXCLUSIVE") {
      run.call(this, "DROP INDEX rows_tool_at");
      run.call(this, "CREATE INDEX rows_tool_at ON rows(id)");
    }
    return result;
  } as typeof run);
  try {
    const result = confirmCaptureMaintenance(f.base, compact, preview.fingerprint);
    expect(result.shards).toEqual([{ project: f.project, reason: "tool_index_mismatch" }]);
    const text = captureMaintenanceText(result);
    expect(text.split(f.project)).toHaveLength(2);
    expect(text).toContain("rows_tool_at");
    expect(text).not.toContain("compacted");
    expect(fs.readFileSync(f.file)).toEqual(before);
  } finally { spy.mockRestore(); }
});
