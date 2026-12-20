import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPTURE_DEFAULT_RETENTION_DAYS, CaptureStore, writeCaptureConfigFile, readCaptureConfigFile } from "../src/memory/capture.ts";
import { CAPTURE_AUTHORED_FLOOR_DAYS, CAPTURE_DEFAULT_TOOL_RETENTION_DAYS, readToolRetentionFile, writeToolRetentionFile } from "../src/memory/capture-windows.ts";
import { captureAgeOut } from "../src/memory/capture-age-out.ts";
import { planGc, type GcResult } from "../src/memory/gc.ts";
import { gcText } from "../src/memory/gc-text.ts";
import { capacityReport, capacitySplit } from "../src/memory/capacity.ts";
import { applySplit, previewSplit } from "../src/memory/capacity-split.ts";
import type { MetricSample } from "../src/memory/metrics.ts";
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
  writeCaptureConfigFile(file, { capMb: 64, retentionDays: 30 });
  expect(readToolRetentionFile(file)).toBe(30);   // the writer keeps the tool key, clamped to the authored window it writes
  expect(readCaptureConfigFile(file)).toEqual({ capMb: 64, retentionDays: 30 });
  seedAt(dir, [{ event: "PostToolUse", daysAgo: 40 }]);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  expect(store.evict().expired).toBe(1);   // the 30-day authored window bounds the 60-day tool setting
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
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ cap_mb: 64, retention_days: 30, tool_retention_days: 30 });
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

const advisorReadings = (over: { freeBytes?: number; metrics?: MetricSample[] } = {}) => ({
  inject: { disk: { freeBytes: over.freeBytes ?? 500 * 1024 * 1024 * 1024, totalBytes: 1024 * 1024 * 1024 * 1024 }, memoryPressure: null, metrics: over.metrics ?? [] },
  now: () => NOW,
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

test("AC4: a 365-day home is named and offered both windows; preview writes nothing and --confirm writes both to the home default only", async () => {
  const dir = home(), base = join(dir, "memory"), file = join(base, "capture-config.json");
  seed(dir, [{ event: "PostToolUse", daysAgo: 1 }]);
  writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 365 }) + "\n", { mode: 0o600 });
  const report = capacityReport({ home: dir, ...advisorReadings() });
  expect(report.proposal).toMatchObject({ retentionDays: 45, toolRetentionDays: 14 });
  expect(report.currentToolRetentionDays).toBe(365);
  expect(report.proposal.reasons.disk).toContain("retention-above-short-term-window");
  expect(report.proposal.reason).toContain("retention above short-term window");
  process.env.AMEM_HOME = base; cleanup.push(() => { delete process.env.AMEM_HOME; });
  const context = { cwd: dir, env: {}, stdinTTY: true };
  const before = readFileSync(file, "utf8");
  const preview = JSON.parse(await runCli(["capacity", "apply", "--cap-mb", "64", "--json"], context)) as { preview: { target: Record<string, number> } };
  expect(preview.preview.target).toMatchObject({ capMb: 64, retentionDays: 45, toolRetentionDays: 14 });
  expect(readFileSync(file, "utf8")).toBe(before);
  await runCli(["capacity", "apply", "--cap-mb", "64", "--confirm", "--json"], context);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ cap_mb: 64, retention_days: 45, tool_retention_days: 14 });
});

test("the advisor never proposes an authored window below the candidate floor, under R3 or a tight disk", () => {
  const dir = home();
  seed(dir, Array.from({ length: 40 }, (_, i) => ({ event: "PostToolUse", daysAgo: i % 10 })));
  const r3 = capacityReport({ home: dir, ...advisorReadings({ metrics: [{ at: new Date(NOW).toISOString(), kind: "search", rssMB: 400 }] }) });
  expect(r3.proposal.retentionDays).toBeGreaterThanOrEqual(37);
  expect(r3.proposal.toolRetentionDays).toBe(7);
  const tight = capacityReport({ home: dir, ...advisorReadings({ freeBytes: 1024 }) });
  expect(tight.proposal.retentionDays).toBe(37);
  expect(tight.proposal.toolRetentionDays).toBeLessThan(14);
});

test("split's idle floor covers tool rows: a quiet shard written by apply --split keeps its recent tool history through eviction", () => {
  const [row] = capacitySplit({ budgetBytes: 1024 * 1024 * 1024, now: NOW, shards: [{ key: "quiet", useBytes: 1024, growthBytesPerDay: 0, lastAt: at(20) }] });
  expect(row!.toolRetentionDays).toBeGreaterThanOrEqual(20 + 14);
  expect(row!.toolRetentionDays).toBeLessThanOrEqual(row!.retentionDays);
  const dir = home();
  seed(dir, [{ event: "PostToolUse", daysAgo: 20 }, { event: "PostToolUse", daysAgo: 25 }]);
  const writer = new CaptureStore({ home: dir, project: "proj", now: () => NOW }), shardFile = join(writer.dir, "config.json");
  writer.close();
  writeCaptureConfigFile(shardFile, { capMb: row!.capMb, retentionDays: row!.retentionDays });
  writeToolRetentionFile(shardFile, row!.toolRetentionDays);   // what applySplit writes
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  expect(store.evict().expired).toBe(0);
  expect(store.rows()).toHaveLength(2);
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
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ cap_mb: 64, retention_days: 30, tool_retention_days: 30 });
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

test("a split preview without tool windows (older release) is refused before any shard file changes", () => {
  const dir = home(), base = join(dir, "memory");
  seed(dir, [{ event: "PostToolUse", daysAgo: 1 }]);
  const preview = previewSplit(base, { now: () => NOW });
  const shard = preview.split[0]!, shardFile = join(shard.dir, "config.json"), before = existsSync(shardFile) ? readFileSync(shardFile, "utf8") : null;
  const file = join(base, "capacity-split.preview.json"), saved = JSON.parse(readFileSync(file, "utf8")) as { split: { target: Record<string, unknown> }[] };
  for (const row of saved.split) delete row.target.toolRetentionDays;
  writeFileSync(file, JSON.stringify(saved) + "\n", { mode: 0o600 });
  expect(() => applySplit(base, { now: () => NOW + 1000 })).toThrow("older release");
  expect(existsSync(shardFile) ? readFileSync(shardFile, "utf8") : null).toBe(before);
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
  store.evict();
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
