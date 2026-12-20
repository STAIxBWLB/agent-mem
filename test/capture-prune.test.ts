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
