import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPTURE_DEFAULT_RETENTION_DAYS, CaptureStore, writeCaptureConfigFile, readCaptureConfigFile } from "../src/memory/capture.ts";
import { CAPTURE_AUTHORED_FLOOR_DAYS, CAPTURE_DEFAULT_TOOL_RETENTION_DAYS, captureToolSweepPending, readToolRetentionFile, shardWindowDays, writeToolRetentionFile } from "../src/memory/capture-windows.ts";
import { captureAgeOut } from "../src/memory/capture-age-out.ts";
import { planGc, runGc, type GcResult } from "../src/memory/gc.ts";
import { gcText } from "../src/memory/gc-text.ts";
import { runCli } from "../src/cli.ts";
import { captureSessionKey } from "../src/memory/capture-input.ts";
import { CandidateStore } from "../src/memory/candidates.ts";
import { proposeConsolidation } from "../src/memory/consolidate.ts";
import { createStandalonePolicy } from "../src/memory/policy.ts";
import { recordCaptureLookup, recordSourceCheck } from "../src/memory/record-candidates.ts";
import { MemoryStore } from "../src/memory/store.ts";

// #1104 option A: tool events keep 14 days, authored rows (Record, Recap, Compact) 45, and the authored window covers the candidate lifecycle.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const DAY = 24 * 3600_000, NOW = Date.parse("2026-12-20T00:00:00.000Z");
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), "amem-windows-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const at = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();
function seed(dir: string, rows: { event: string; daysAgo: number }[]): void {
  writeToolRetentionFile(join(dir, "memory", "capture-config.json"), 100_000);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW, retentionDays: 100_000 });
  for (const [i, row] of rows.entries()) store.append({ project: "proj", agent: "codex", event: row.event, excerpt: `row ${i}`, at: at(row.daysAgo) });
  store.close();
  writeToolRetentionFile(join(dir, "memory", "capture-config.json"), CAPTURE_DEFAULT_TOOL_RETENTION_DAYS);
}

test("the defaults are the ruled short-term windows and the authored one covers the 30+7-day candidate lifecycle", () => {
  expect(CAPTURE_DEFAULT_TOOL_RETENTION_DAYS).toBe(14);
  expect(CAPTURE_DEFAULT_RETENTION_DAYS).toBe(45);
  expect(CAPTURE_DEFAULT_RETENTION_DAYS).toBeGreaterThanOrEqual(CAPTURE_AUTHORED_FLOOR_DAYS);
  expect(CAPTURE_AUTHORED_FLOOR_DAYS).toBe(37);
});

test("eviction keeps each class for its own window in one pass", () => {
  const dir = home();
  seed(dir, [
    { event: "PostToolUse", daysAgo: 20 }, { event: "PostToolUse", daysAgo: 5 },
    { event: "Record", daysAgo: 20 }, { event: "Recap", daysAgo: 40 }, { event: "Compact", daysAgo: 50 }, { event: "Record", daysAgo: 60 },
  ]);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  expect(store.evict().expired).toBe(3);   // the 20-day tool row, the 50- and 60-day authored rows
  expect(store.rows().map(row => `${row.event}@${Math.round((NOW - Date.parse(row.at)) / DAY)}`).sort()).toEqual(["PostToolUse@5", "Recap@40", "Record@20"]);
});

test("gc plans the same per-class expiry without writing", () => {
  const dir = home();
  seed(dir, [{ event: "PostToolUse", daysAgo: 20 }, { event: "Record", daysAgo: 20 }, { event: "Record", daysAgo: 50 }]);
  const plan = planGc(join(dir, "memory"), { now: () => NOW });
  expect(plan.map(row => [row.key, row.rows, row.expiredRows])).toEqual([["proj", 3, 2]]);
});

test("the tool window never exceeds the authored one, and a capacity rewrite keeps the tool key", () => {
  const dir = home(), file = join(dir, "memory", "capture-config.json");
  writeToolRetentionFile(file, 60);
  expect(() => writeCaptureConfigFile(file, { capMb: 64, retentionDays: 30 })).toThrow("at least 37 days while tool_retention_days is set");
  writeCaptureConfigFile(file, { capMb: 64, retentionDays: 40 });
  expect(readToolRetentionFile(file)).toBe(60);   // AC4: the writer keeps the tool key exactly as found; readers bound it by the authored window
  expect(readCaptureConfigFile(file)).toEqual({ capMb: 64, retentionDays: 40 });
  seedAt(dir, [{ event: "PostToolUse", daysAgo: 45 }]);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  expect(store.evict().expired).toBe(1);   // the 40-day authored window bounds the 60-day tool setting
});
function seedAt(dir: string, rows: { event: string; daysAgo: number }[]): void {
  const file = join(dir, "memory", "capture-config.json"), before = readToolRetentionFile(file), config = readCaptureConfigFile(file);
  writeCaptureConfigFile(file, { retentionDays: 100_000 }); writeToolRetentionFile(file, 100_000);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  for (const [i, row] of rows.entries()) store.append({ project: "proj", agent: "codex", event: row.event, excerpt: `row ${i}`, at: at(row.daysAgo) });
  store.close();
  if (config.retentionDays !== undefined) writeCaptureConfigFile(file, { retentionDays: config.retentionDays });
  if (before !== undefined) writeToolRetentionFile(file, before);
}

test("status age-out counts only authored rows within 7 days of their window", () => {
  const dir = home();
  seed(dir, [{ event: "Record", daysAgo: 40 }, { event: "Recap", daysAgo: 30 }, { event: "PostToolUse", daysAgo: 13 }]);
  expect(captureAgeOut(join(dir, "memory"), ["proj"], NOW)).toEqual({ authoredDueWithin7Days: 1, authoredDays: 45, toolDays: 14 });
  expect(captureAgeOut(join(dir, "memory"), ["other"], NOW)).toBeUndefined();
});

test("AC2: a config with only retention_days, as an older release writes it, evicts every row on that single window", () => {
  const dir = home(), file = join(dir, "memory", "capture-config.json");
  seed(dir, [{ event: "PostToolUse", daysAgo: 20 }, { event: "PostToolUse", daysAgo: 35 }, { event: "Record", daysAgo: 35 }]);
  writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 30 }) + "\n", { mode: 0o600 });   // the older writer's whole file
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  expect(store.evict().expired).toBe(2);   // both 35-day rows, whatever their class; the 20-day tool row stays
  expect(store.rows().map(row => row.event)).toEqual(["PostToolUse"]);
  // This version's writer keeps both keys and the single legacy window, so the previous release still reads retention_days and evicts nothing newer than it.
  writeCaptureConfigFile(file, { capMb: 64 });
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ cap_mb: 64, retention_days: 30 });   // AC4: no tool key added
});

test("AC3: a 36-day-old pending Record-derived candidate keeps its quoted row through eviction and review accept verifies it", async () => {
  const root = home(), project = "proj";
  writeFileSync(join(root, "machine.json"), JSON.stringify({ id: "a".repeat(16), label: "fixture" }), { mode: 0o600 });
  const queuedAt = NOW - 36 * DAY, session = captureSessionKey("session-ac3")!;
  const writer = new CaptureStore({ memoryDir: root, project, now: () => queuedAt });
  const record = writer.append({ project, agent: "claude", event: "Record", excerpt: "amem: decision | src/writer.ts | bounded writer lease avoids contention", paths: ["src/writer.ts"], at: new Date(queuedAt).toISOString(), session });
  writer.append({ project, agent: "claude", event: "PostToolUse", excerpt: "tool output of the same turn", at: new Date(queuedAt).toISOString(), session });
  writer.close();
  expect("id" in record).toBe(true);
  let clock = queuedAt;
  const store = new MemoryStore({ memoryDir: root, deferPromotions: true, screen: () => "promote", now: () => clock++ });
  const candidates = new CandidateStore({ memoryDir: root, now: () => clock });
  cleanup.push(() => store.close(), () => candidates.close());
  const reader = new CaptureStore({ memoryDir: root, project, now: () => queuedAt });
  const report = await proposeConsolidation(store, candidates, { project, actor: "person", policy: () => createStandalonePolicy(), policyVersion: () => "fixed", records: () => reader.readBriefRecords() });
  reader.close();
  const queued = report.candidates.find(row => row.action.startsWith("record:"))!;
  expect(queued).toBeDefined();
  // Thirty-six days later, the next invocation evicts under the default windows: the tool row goes, the quoted Record stays.
  clock = NOW;
  const later = new CaptureStore({ memoryDir: root, project, now: () => NOW });
  expect(later.evict().expired).toBe(1);
  expect(later.rows().map(row => row.event)).toEqual(["Record"]);
  later.close();
  expect(candidates.get(queued.id, project)!.status).toBe("pending");
  const accepted = candidates.accept(queued.id, { project, actor: "person", verdict: "public", store, policy: () => true, recordSource: recordSourceCheck(recordCaptureLookup(root, root)) });
  expect(store.get(accepted.noteId, project)!.text).toContain("bounded writer lease avoids contention");
});


test("AC2: a machine configuration that sets capture.retentionDays is one window for every row", () => {
  const dir = home();
  seed(dir, [{ event: "PostToolUse", daysAgo: 20 }]);
  writeFileSync(join(dir, "memory", "capture-config.json"), "{}\n", { mode: 0o600 });
  writeFileSync(join(dir, "memory", "amem.config.json"), JSON.stringify({ capture: { retentionDays: 30 } }), { mode: 0o600 });
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  expect(store.evict().expired).toBe(0);
});

test("gc text names the expired backlog a bounded run leaves and the next commands", () => {
  const result = { dryRun: false, shards: [{ key: "proj", expired: 1024, trimmed: 0, batches: 4, remainingOverCap: false, remainingExpired: 300 }], skipped: [] } as unknown as GcResult;
  expect(gcText(result)).toContain("300 expired left, run gc again");
  const styled = gcText(result, { columns: 100, next: "amem gc --confirm" });
  expect(styled).toContain("300 expired capture rows left after this bounded run");
  expect(styled).toContain("amem capture compact");
  expect(styled).toContain("amem gc --confirm");
});

test("status age-out leaves out rows already past their window", () => {
  const dir = home();
  seed(dir, [{ event: "Record", daysAgo: 60 }, { event: "Record", daysAgo: 40 }]);
  expect(captureAgeOut(join(dir, "memory"), ["proj"], NOW)?.authoredDueWithin7Days).toBe(1);
});

test("a cap-only update to a legacy single-window file keeps that window for tool rows, in one file write", () => {
  const dir = home(), file = join(dir, "memory", "capture-config.json");
  seed(dir, [{ event: "PostToolUse", daysAgo: 20 }]);
  writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 30 }) + "\n", { mode: 0o600 });
  writeCaptureConfigFile(file, { capMb: 64 });
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ cap_mb: 64, retention_days: 30 });   // AC4: no tool key added
  expect(readdirSync(join(dir, "memory")).filter(name => name.endsWith(".tmp"))).toEqual([]);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  expect(store.evict().expired).toBe(0);
});

test("eviction scans a bounded page of the retained authored band and still removes tool rows inside it", () => {
  const dir = home();
  seed(dir, [...Array.from({ length: 3000 }, () => ({ event: "Record", daysAgo: 20 })), { event: "PostToolUse", daysAgo: 30 }, { event: "PostToolUse", daysAgo: 16 }]);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  const queries: string[] = [], query = (store as unknown as { db: { query: (sql: string) => unknown } }).db;
  const original = query.query.bind(query);
  query.query = (sql: string) => { queries.push(sql); return original(sql); };
  const result = store.evict();
  expect(result.expired).toBe(1);   // the 30-day tool row sorts before the authored band and goes
  // Every band page is LIMITed; no unbounded range walk over the retained authored rows.
  expect(queries.filter(sql => sql.includes("FROM rows WHERE at")).every(sql => sql.includes("LIMIT"))).toBe(true);
});

test("the brief observes the authored cutoff before eviction", () => {
  const dir = home();
  seed(dir, [{ event: "Record", daysAgo: 50 }, { event: "Record", daysAgo: 10 }, { event: "Recap", daysAgo: 50 }, { event: "Recap", daysAgo: 10 }]);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  expect(store.readBriefRecords().rows.map(row => Math.round((NOW - Date.parse(row.at)) / DAY))).toEqual([10]);
  expect(store.readBriefSummaries().rows.map(row => Math.round((NOW - Date.parse(row.at)) / DAY))).toEqual([10]);
});

test("status age-out reads without creating WAL sidecars", () => {
  const dir = home();
  seed(dir, [{ event: "Record", daysAgo: 40 }]);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW }), db = join(store.dir, "capture.db");
  store.close();
  for (const sidecar of ["-wal", "-shm"]) rmSync(db + sidecar, { force: true });
  expect(captureAgeOut(join(dir, "memory"), ["proj"], NOW)?.authoredDueWithin7Days).toBe(1);
  expect(existsSync(db + "-wal") || existsSync(db + "-shm")).toBe(false);
});

test("the tool-band cursor resumes across evictions, so a long retained authored prefix cannot starve expired tool rows", () => {
  const dir = home();
  // 1,100 retained authored rows at 20 days sort before the expired tool row at 16 days: more than one invocation's pages.
  seed(dir, [...Array.from({ length: 1100 }, () => ({ event: "Record", daysAgo: 20 })), { event: "PostToolUse", daysAgo: 16 }]);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  let expired = 0;
  for (let i = 0; i < 4 && !expired; i++) expired += store.evict().expired;
  expect(expired).toBe(1);
  expect(store.rows().filter(row => row.event === "PostToolUse")).toEqual([]);
});

test("both age phases share one batch allowance per eviction", () => {
  const dir = home();
  seed(dir, [...Array.from({ length: 900 }, () => ({ event: "PostToolUse", daysAgo: 60 })), ...Array.from({ length: 900 }, () => ({ event: "PostToolUse", daysAgo: 20 }))]);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  const queries: string[] = [], db = (store as unknown as { db: { query: (sql: string) => unknown } }).db;
  const original = db.query.bind(db);
  db.query = (sql: string) => { queries.push(sql); return original(sql); };
  store.evict();
  // Four 256-row pages in total across the authored range and the tool band.
  expect(queries.filter(sql => /^SELECT id, bytes, event(, at)? FROM rows WHERE (at|1 = 1)/.test(sql) && sql.includes("LIMIT")).length).toBeLessThanOrEqual(4);
});

test("a row deleted by another writer between selection and deletion is not debited from meta.bytes", () => {
  const dir = home();
  seed(dir, [{ event: "PostToolUse", daysAgo: 20 }, { event: "PostToolUse", daysAgo: 1 }]);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  const db = (store as unknown as { db: { query: (sql: string) => { run: (...a: unknown[]) => unknown; all: (...a: unknown[]) => unknown[] } } }).db;
  const original = db.query.bind(db);
  db.query = (sql: string) => {
    const q = original(sql);
    if (!sql.startsWith("SELECT id, bytes, event, at FROM rows")) return q;
    return { ...q, all: (...a: unknown[]) => { const rows = q.all(...a); original("DELETE FROM rows WHERE id IN (SELECT id FROM rows ORDER BY at LIMIT 1)").run(); return rows; } } as never;
  };
  const before = store.stats().bytes;
  expect(store.evict().expired).toBe(0);   // the row was selected but another writer deleted it: not counted
  db.query = original;
  expect(store.stats().bytes).toBe(before);   // the concurrent delete owns its own debit
});

test("MCP readPage observes both class cutoffs before eviction", () => {
  const dir = home();
  seed(dir, [{ event: "PostToolUse", daysAgo: 20 }, { event: "PostToolUse", daysAgo: 2 }, { event: "Record", daysAgo: 30 }, { event: "Record", daysAgo: 50 }]);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  const page = store.readPage({ project: "proj", limit: 10 });
  expect(page.rows.map(row => `${row.event}@${Math.round((NOW - Date.parse(row.at)) / DAY)}`).sort()).toEqual(["PostToolUse@2", "Record@30"]);
});

test("a legacy retention_days-only capture-config.json reached by symlink keeps its single window", () => {
  const dir = home();
  seed(dir, [{ event: "PostToolUse", daysAgo: 20 }]);
  const file = join(dir, "memory", "capture-config.json"), target = join(dir, "legacy.json");
  writeFileSync(target, JSON.stringify({ retention_days: 30 }));
  rmSync(file); symlinkSync(target, file);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  expect(store.evict().expired).toBe(0);
});

test("AC4: capacity apply --confirm keeps tool_retention_days exactly as found, on a file with both keys and on a retention_days-only file", async () => {
  const dir = home(), base = join(dir, "memory"), file = join(base, "capture-config.json");
  seed(dir, [{ event: "PostToolUse", daysAgo: 1 }]);
  process.env.AMEM_HOME = base; cleanup.push(() => { delete process.env.AMEM_HOME; });
  const context = { cwd: dir, env: {}, stdinTTY: true };
  for (const start of [{ cap_mb: 512, retention_days: 60, tool_retention_days: 21 }, { cap_mb: 512, retention_days: 60 }]) {
    writeFileSync(file, JSON.stringify(start) + "\n", { mode: 0o600 });
    await runCli(["capacity", "apply", "--cap-mb", "64", "--retention-days", "50", "--json"], context);
    await runCli(["capacity", "apply", "--cap-mb", "64", "--retention-days", "50", "--confirm", "--json"], context);
    const written = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    expect(written).toMatchObject({ cap_mb: 64, retention_days: 50 });
    expect(written.tool_retention_days).toBe((start as Record<string, unknown>).tool_retention_days);
  }
});

test("AC4: a cap-only write to a file with both keys keeps the tool key, and one without window keys gains none", () => {
  const dir = home(), file = join(dir, "memory", "capture-config.json");
  mkdirSync(join(dir, "memory"), { recursive: true });
  writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 45, tool_retention_days: 14 }) + "\n", { mode: 0o600 });
  writeCaptureConfigFile(file, { capMb: 64 });
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ cap_mb: 64, retention_days: 45, tool_retention_days: 14 });
  const fresh = join(dir, "fresh", "config.json");
  writeCaptureConfigFile(fresh, { capMb: 64 });
  expect(JSON.parse(readFileSync(fresh, "utf8"))).toEqual({ cap_mb: 64 });
});

test("the resumed tool-band page seeks on (at, id) and stops at its LIMIT: no temp B-tree, no multi-index OR", () => {
  const dir = home();
  seed(dir, [{ event: "PostToolUse", daysAgo: 1 }]);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  const db = (store as unknown as { db: { query: (sql: string) => { all: (...a: unknown[]) => { detail: string }[] } } }).db;
  const plan = db.query("EXPLAIN QUERY PLAN SELECT id, bytes, event, at FROM rows WHERE (at, id) > (?, ?) AND at < ? ORDER BY at, id LIMIT ?").all(at(20), 1, at(14), 256);
  expect(plan.map(row => row.detail).join(" ")).toContain("USING INDEX rows_at");
  expect(plan.map(row => row.detail).join(" ")).not.toMatch(/TEMP B-TREE|MULTI-INDEX OR/);
  expect(readFileSync(join(import.meta.dir, "../src/memory/capture.ts"), "utf8")).toContain("WHERE (at, id) > (?, ?) AND at < ? ORDER BY at, id LIMIT ?");
});

test("gc --confirm keeps going while the tool sweep walks retained rows and drains the remainder to zero", () => {
  const dir = home();
  seed(dir, [...Array.from({ length: 1100 }, () => ({ event: "Record", daysAgo: 20 })), { event: "PostToolUse", daysAgo: 16 }]);
  const result = runGc(join(dir, "memory"), { dryRun: false, maxBatchesPerShard: 4, now: () => NOW });
  expect(result.shards[0]).toMatchObject({ expired: 1 });
  expect(result.shards[0]!.remainingExpired ?? 0).toBe(0);
});

test("cap trimming waits for an unfinished tool sweep, so retained authored rows survive when the expired tool rows alone bring the shard under cap", () => {
  const dir = home();
  seed(dir, [...Array.from({ length: 1100 }, () => ({ event: "Record", daysAgo: 20 })), ...Array.from({ length: 50 }, () => ({ event: "PostToolUse", daysAgo: 16 }))]);
  const file = join(dir, "memory", "capture-config.json"), probe = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  const total = probe.stats().bytes, toolBytes = probe.rows().filter(row => row.event === "PostToolUse").reduce((sum, row) => sum + Buffer.byteLength(row.excerpt ?? ""), 0);
  probe.close();
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), cap_mb: (total - Math.max(1, Math.floor(toolBytes / 2))) / (1024 * 1024) }) + "\n");
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  for (let i = 0; i < 4; i++) store.evict();
  expect(store.stats().rows).toBe(1100);   // every Record kept; only the 50 expired tool rows left
  expect(store.rows({ limit: 5000 }).filter(row => row.event === "PostToolUse")).toEqual([]);
});

test("a legacy retention_days-only file larger than 64 KiB still keeps its single window", () => {
  const dir = home();
  seed(dir, [{ event: "PostToolUse", daysAgo: 20 }]);
  writeFileSync(join(dir, "memory", "capture-config.json"), `{${" ".repeat(70_000)}"retention_days": 30}`);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  expect(store.evict().expired).toBe(0);
});

test("cap trimming waits when the authored-cutoff phase spends the whole allowance, before any tool-band cursor exists", () => {
  const dir = home();
  seed(dir, [...Array.from({ length: 1100 }, () => ({ event: "PostToolUse", daysAgo: 60 })), ...Array.from({ length: 10 }, () => ({ event: "Record", daysAgo: 20 }))]);
  const file = join(dir, "memory", "capture-config.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), cap_mb: 1 / (1024 * 1024) }) + "\n");   // over cap until the expired rows go
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  const first = store.evict();
  expect(first).toMatchObject({ expired: 1024, trimmed: 0 });   // four pages of expired rows; age eviction is not complete
  expect(store.rows({ limit: 5000 }).filter(row => row.event === "Record")).toHaveLength(10);
});

test("a backdated tool row inserted behind the sweep cursor is swept, and the sweep is not complete until it is", () => {
  const dir = home();
  seed(dir, Array.from({ length: 1100 }, () => ({ event: "Record", daysAgo: 20 })));
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  store.evict();   // the lap stops mid-band, leaving a cursor among the 20-day Records
  expect(captureToolSweepPending(store)).toBe(true);
  store.append({ project: "proj", agent: "codex", event: "PostToolUse", excerpt: "replayed", at: at(30) });   // behind the cursor, expired
  // append runs evict too, so count by what remains: the lap reopens at the replayed row and removes it.
  for (let i = 0; i < 6 && captureToolSweepPending(store); i++) store.evict();
  expect(store.rows({ limit: 5000 }).filter(row => row.event === "PostToolUse")).toEqual([]);
  expect(captureToolSweepPending(store)).toBe(false);
});

test("a tool-band page's deletions and its cursor commit in one transaction", () => {
  const dir = home();
  seed(dir, [...Array.from({ length: 300 }, () => ({ event: "PostToolUse", daysAgo: 20 }))]);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  const db = (store as unknown as { db: { query: (sql: string) => unknown } }).db, original = db.query.bind(db);
  db.query = (sql: string) => { if (sql.includes("INSERT INTO meta") && !sql.includes("'bytes'")) throw new Error("cursor write failed"); return original(sql); };
  expect(() => store.evict()).toThrow("cursor write failed");
  db.query = original;
  expect(store.stats().rows).toBe(300);   // the page's deletions rolled back with the failed cursor write
});

test("two-window configs read the authored window as at least 37 days; a retention_days-only file keeps its single window", () => {
  const dir = home(), file = join(dir, "memory", "capture-config.json");
  seed(dir, [{ event: "Record", daysAgo: 30 }, { event: "PostToolUse", daysAgo: 10 }]);
  writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 20, tool_retention_days: 7 }) + "\n");
  let store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  expect(store.evict().expired).toBe(1);   // the 10-day tool row; the 30-day Record stays inside the 37-day floor
  expect(store.rows().map(row => row.event)).toEqual(["Record"]);
  store.close();
  expect(JSON.parse(readFileSync(file, "utf8")).retention_days).toBe(20);   // the resolver clamps; the file is not rewritten
  writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 20 }) + "\n");
  store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  expect(store.evict().expired).toBe(1);   // legacy single window: the 30-day Record goes at 20 days
});

test("AC1: per-class eviction leaves fts, mcp_fts and meta.bytes exactly matching the surviving rows", () => {
  const dir = home();
  seed(dir, [
    { event: "PostToolUse", daysAgo: 20 }, { event: "PostToolUse", daysAgo: 5 },
    { event: "Record", daysAgo: 20 }, { event: "Recap", daysAgo: 40 }, { event: "Compact", daysAgo: 50 }, { event: "Record", daysAgo: 60 },
  ]);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  store.readPage({ project: "proj", query: "row", limit: 1 });   // builds mcp_fts before eviction
  expect(store.evict().expired).toBe(3);
  const db = (store as unknown as { db: { query: (sql: string) => { get: () => Record<string, number> } } }).db;
  const rows = db.query("SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS bytes FROM rows").get();
  expect(rows.n).toBe(3);
  expect(db.query("SELECT COUNT(*) AS n FROM fts_docsize").get().n).toBe(rows.n);
  expect(db.query("SELECT COUNT(*) AS n FROM mcp_fts").get().n).toBe(rows.n);
  expect(db.query("SELECT CAST(value AS INTEGER) AS n FROM meta WHERE key = 'bytes'").get().n).toBe(rows.bytes);
});

test("the tool-band cursor is read and the page selected inside the same writer transaction that deletes and publishes it", () => {
  const dir = home();
  seed(dir, [...Array.from({ length: 300 }, () => ({ event: "Record", daysAgo: 20 })), { event: "PostToolUse", daysAgo: 16 }]);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  const db = (store as unknown as { db: { inTransaction: boolean; query: (sql: string) => unknown } }).db, original = db.query.bind(db);
  const outside: string[] = [];
  db.query = (sql: string) => {
    if ((sql.includes("tool-band") || sql.includes("key = ?") || /FROM rows WHERE \(?at/.test(sql)) && sql.startsWith("SELECT") && !db.inTransaction) outside.push(sql);
    return original(sql);
  };
  store.evict(); store.evict();
  db.query = original;
  expect(outside.filter(sql => sql.includes("ORDER BY at, id LIMIT") || sql.includes("SELECT value FROM meta WHERE key = ?"))).toEqual([]);
  expect(store.rows({ limit: 5000 }).filter(row => row.event === "PostToolUse")).toEqual([]);
});

test("the SessionStart cache and CaptureStore resolve the same floored windows through one resolver", () => {
  const dir = home(), base = join(dir, "memory"), file = join(base, "capture-config.json");
  seed(dir, [{ event: "Record", daysAgo: 30 }]);
  const probe = new CaptureStore({ home: dir, project: "proj", now: () => NOW }), shard = probe.dir; probe.close();
  writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 20, tool_retention_days: 7 }) + "\n");
  expect(shardWindowDays(shard, base)).toEqual({ tool: 7, authored: 37 });
  writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 20 }) + "\n");
  expect(shardWindowDays(shard, base)).toEqual({ tool: 20, authored: 20 });
  const brief = readFileSync(join(import.meta.dir, "../src/session-brief.ts"), "utf8");
  expect(brief).toContain("shardWindowDays(binding!.directory, base)");
  expect(brief).not.toContain("CAPTURE_AUTHORED_FLOOR_DAYS");   // no copied clamp
});

test("a confirmed write that would persist a two-window config below the 37-day floor is refused; single-window writes are unchanged", () => {
  const dir = home(), file = join(dir, "memory", "capture-config.json");
  mkdirSync(join(dir, "memory"), { recursive: true });
  writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 45, tool_retention_days: 14 }) + "\n");
  const before = readFileSync(file, "utf8");
  expect(() => writeCaptureConfigFile(file, { retentionDays: 20 })).toThrow("capture.retention_days must be at least 37 days while tool_retention_days is set; amem capacity apply proposes valid windows");
  expect(readFileSync(file, "utf8")).toBe(before);
  writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 45 }) + "\n");
  writeCaptureConfigFile(file, { retentionDays: 20 });
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ cap_mb: 512, retention_days: 20 });
});

test("a symlinked capture config is written through to its target, keeping the link", () => {
  const dir = home(), file = join(dir, "memory", "capture-config.json"), target = join(dir, "shared-capture.json");
  mkdirSync(join(dir, "memory"), { recursive: true });
  writeFileSync(target, JSON.stringify({ cap_mb: 512, retention_days: 45, tool_retention_days: 14 }) + "\n");
  symlinkSync(target, file);
  writeCaptureConfigFile(file, { capMb: 64 });
  expect(lstatSync(file).isSymbolicLink()).toBe(true);
  expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ cap_mb: 64, retention_days: 45, tool_retention_days: 14 });
});
