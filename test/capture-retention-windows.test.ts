import { searchAllProjects } from "../src/memory/cross-project.ts";
import { exportProject } from "../src/memory/project-export.ts";
import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
const originalReadFileSync = fs.readFileSync, originalWriteFileSync = fs.writeFileSync;
import { Database } from "bun:sqlite";
import { DRAIN_CAPTURE_TOOL_ROWS } from "../src/memory/capture-internal.ts";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { CAPTURE_DEFAULT_RETENTION_DAYS, CAPTURE_EVICT_MAX_MS, CaptureStore, writeCaptureConfigFile, readCaptureConfigFile } from "../src/memory/capture.ts";
import { CAPTURE_AUTHORED_FLOOR_DAYS, CAPTURE_DEFAULT_TOOL_RETENTION_DAYS, readToolRetentionFile, shardWindowDays, CAPTURE_MAX_WINDOW_DAYS } from "../src/memory/capture-windows.ts";
import { writeToolRetentionFile } from "./tool-window-fixture.ts";
import { captureAgeOut } from "../src/memory/capture-age-out.ts";
import { planGc, runGc, type GcResult } from "../src/memory/gc.ts";
import { gcText } from "../src/memory/gc-text.ts";
import { runCli } from "../src/cli.ts";
import { captureSessionKey } from "../src/memory/capture-input.ts";
import { CandidateStore } from "../src/memory/candidates.ts";
import { proposeConsolidation } from "../src/memory/consolidate.ts";
import { createStandalonePolicy } from "../src/memory/policy.ts";
import { recordCaptureLookup, recordSourceCheck, recordTextHash } from "../src/memory/record-candidates.ts";
import { MemoryStore } from "../src/memory/store.ts";
import * as catalog from "../src/memory/catalog.ts";
import { appendAlias } from "../src/memory/shard.ts";
import { createMemoryMcp } from "../src/mcp-memory.ts";

// #1104 option A: tool events keep 14 days, authored rows (Record, Recap, Compact) 45, and the authored window covers the candidate lifecycle.
const cleanup: (() => void)[] = [];
// NOW controls row age. Eviction uses a separate monotonic budget, so a slow runner
// must not decide whether the batch under test is reached.
let restoreClock: (() => void) | undefined;
function evictionClock(stepMs = 0): void {
  let elapsed = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => elapsed += stepMs);
  restoreClock = () => clock.mockRestore();
}
afterEach(() => {
  restoreClock?.();
  restoreClock = undefined;
  for (const close of cleanup.splice(0).reverse()) close();
});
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

test("append-time eviction applies both windows on indexed shards", () => {
  evictionClock();
  const dir = home();
  seed(dir, [
    { event: "PostToolUse", daysAgo: 20 }, { event: "PostToolUse", daysAgo: 5 },
    { event: "Record", daysAgo: 20 }, { event: "Recap", daysAgo: 40 }, { event: "Compact", daysAgo: 50 }, { event: "Record", daysAgo: 60 },
  ]);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  expect(store.evict().expired).toBe(3);
  expect(store.readPage({ project: "proj", limit: 10 }).rows.some(row => row.event === "PostToolUse" && row.at < at(14))).toBe(false);   // readers hide it
  store.close();
  expect(runGc(join(dir, "memory"), { dryRun: false, now: () => NOW }).shards[0]).toMatchObject({ expired: 0 });
  const after = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => after.close());
  expect(after.rows().map(row => `${row.event}@${Math.round((NOW - Date.parse(row.at)) / DAY)}`).sort()).toEqual(["PostToolUse@5", "Recap@40", "Record@20"]);
});

test("gc plans the same per-class expiry without writing", () => {
  const dir = home();
  seed(dir, [{ event: "PostToolUse", daysAgo: 20 }, { event: "Record", daysAgo: 20 }, { event: "Record", daysAgo: 50 }]);
  const plan = planGc(join(dir, "memory"), { now: () => NOW });
  expect(plan.map(row => [row.key, row.rows, row.expiredRows])).toEqual([["proj", 3, 2]]);
});

test("the tool window never exceeds the authored one, and a capacity rewrite keeps the tool key", () => {
  evictionClock();
  const dir = home(), file = join(dir, "memory", "capture-config.json");
  writeToolRetentionFile(file, 60);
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
  expect(captureAgeOut(join(dir, "memory"), ["proj"], NOW)).toEqual({ authoredDueWithin7Days: 1, withinDays: 7, authoredDays: 45, toolDays: 14 });
  expect(captureAgeOut(join(dir, "memory"), ["other"], NOW)).toBeUndefined();
});

test("AC2: a config with only retention_days, as an older release writes it, evicts every row on that single window", () => {
  evictionClock();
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
  evictionClock();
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
  // The expired tool row leaves on append eviction, while the quoted Record stays.
  clock = NOW;
  const later = new CaptureStore({ memoryDir: root, project, now: () => NOW });
  expect(later.evict().expired).toBe(1);
  expect((later as unknown as Record<symbol, () => { rows: number }>)[DRAIN_CAPTURE_TOOL_ROWS]!().rows).toBe(0);
  expect(later.rows().map(row => row.event)).toEqual(["Record"]);
  later.close();
  expect(candidates.get(queued.id, project)!.status).toBe("pending");
  const accepted = candidates.accept(queued.id, { project, actor: "person", verdict: "public", store, policy: () => true, recordSource: recordSourceCheck(recordCaptureLookup(root, root)) });
  expect(store.get(accepted.noteId, project)!.text).toContain("bounded writer lease avoids contention");
});


test("AC2: a machine configuration that sets capture.retentionDays is one window for every row", () => {
  evictionClock();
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
  evictionClock();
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

test("MCP readPage observes both class cutoffs before eviction", () => {
  const dir = home();
  seed(dir, [{ event: "PostToolUse", daysAgo: 20 }, { event: "PostToolUse", daysAgo: 2 }, { event: "Record", daysAgo: 30 }, { event: "Record", daysAgo: 50 }]);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  const page = store.readPage({ project: "proj", limit: 10 });
  expect(page.rows.map(row => `${row.event}@${Math.round((NOW - Date.parse(row.at)) / DAY)}`).sort()).toEqual(["PostToolUse@2", "Record@30"]);
});

test("a legacy retention_days-only capture-config.json reached by symlink keeps its single window", () => {
  evictionClock();
  const dir = home();
  seed(dir, [{ event: "PostToolUse", daysAgo: 20 }]);
  const file = join(dir, "memory", "capture-config.json"), target = join(dir, "legacy.json");
  writeFileSync(target, JSON.stringify({ retention_days: 30 }));
  rmSync(file); symlinkSync(target, file);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  expect(store.evict().expired).toBe(0);
});

test("#1114: capacity apply --confirm writes both windows together, on a file with both keys and on a retention_days-only file", async () => {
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
    expect(written.tool_retention_days).toBe(14);   // the proposal, not the stored 21 and not the single 60-day window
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

test("a legacy retention_days-only file larger than 64 KiB still keeps its single window", () => {
  evictionClock();
  const dir = home();
  seed(dir, [{ event: "PostToolUse", daysAgo: 20 }]);
  writeFileSync(join(dir, "memory", "capture-config.json"), `{${" ".repeat(70_000)}"retention_days": 30}`);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  expect(store.evict().expired).toBe(0);
});

test("two-window configs read the authored window as at least 37 days; a retention_days-only file keeps its single window", () => {
  evictionClock();
  const dir = home(), file = join(dir, "memory", "capture-config.json");
  seed(dir, [{ event: "Record", daysAgo: 30 }, { event: "PostToolUse", daysAgo: 10 }]);
  writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 20, tool_retention_days: 7 }) + "\n");
  let store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  expect(store.evict().expired).toBe(1);   // the Record stays inside the floor, the tool row expires
  expect(store.readPage({ project: "proj", limit: 10 }).rows.map(row => row.event)).toEqual(["Record"]);   // readers already hide it
  store.close();
  expect(JSON.parse(readFileSync(file, "utf8")).retention_days).toBe(20);   // the resolver clamps; the file is not rewritten
  writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 20 }) + "\n");
  store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  expect(store.evict().expired).toBe(1);   // legacy single window: the 30-day Record goes at 20 days
});

test("AC1: per-class eviction leaves fts, mcp_fts and meta.bytes exactly matching the surviving rows", () => {
  evictionClock();
  const dir = home();
  seed(dir, [
    { event: "PostToolUse", daysAgo: 20 }, { event: "PostToolUse", daysAgo: 5 },
    { event: "Record", daysAgo: 20 }, { event: "Recap", daysAgo: 40 }, { event: "Compact", daysAgo: 50 }, { event: "Record", daysAgo: 60 },
  ]);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  store.readPage({ project: "proj", query: "row", limit: 1 });   // builds mcp_fts before eviction
  expect(store.evict().expired).toBe(3);
  expect((store as unknown as Record<symbol, () => { rows: number }>)[DRAIN_CAPTURE_TOOL_ROWS]!().rows).toBe(0);   // the gc drain
  const db = (store as unknown as { db: { query: (sql: string) => { get: () => Record<string, number> } } }).db;
  const rows = db.query("SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS bytes FROM rows").get();
  expect(rows.n).toBe(3);
  expect(db.query("SELECT COUNT(*) AS n FROM fts_docsize").get().n).toBe(rows.n);
  expect(db.query("SELECT COUNT(*) AS n FROM mcp_fts").get().n).toBe(rows.n);
  expect(db.query("SELECT CAST(value AS INTEGER) AS n FROM meta WHERE key = 'bytes'").get().n).toBe(rows.bytes);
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
  expect(brief).toContain('capture?.[CAPTURE_WINDOWS]() ?? shardWindowDays(captureWindowDir ?? join(base, "projects", "-"), base)');
  expect(brief).not.toContain("CAPTURE_AUTHORED_FLOOR_DAYS");   // no copied clamp
});

test("#1114: writing a sub-37 retention_days into a two-window file is refused; a cap-only write keeps a stored one, and readers clamp it", () => {
  const dir = home(), file = join(dir, "memory", "capture-config.json");
  mkdirSync(join(dir, "memory"), { recursive: true });
  writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 45, tool_retention_days: 14 }) + "\n");
  const before = readFileSync(file, "utf8");
  expect(() => writeCaptureConfigFile(file, { retentionDays: 20 })).toThrow(/37-day authored floor.*amem capacity apply/);
  expect(readFileSync(file, "utf8")).toBe(before);
  writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 20, tool_retention_days: 14 }) + "\n");
  writeCaptureConfigFile(file, { capMb: 64 });   // a cap-only write on a sub-37 two-window file is accepted
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ cap_mb: 64, retention_days: 20, tool_retention_days: 14 });
  expect(shardWindowDays(join(dir, "memory", "x"), join(dir, "memory"))).toEqual({ tool: 14, authored: 37 });
});
test("a symlinked capture config is written through to its target, keeping the link", () => {
  const dir = home(), file = join(dir, "memory", "capture-config.json"), target = join(dir, "shared-capture.json");
  mkdirSync(join(dir, "memory"), { recursive: true });
  writeFileSync(target, JSON.stringify({ cap_mb: 512, retention_days: 45, tool_retention_days: 14, offload_hold: true, unknown: { x: 1 } }) + "\n");
  symlinkSync(target, file);
  writeCaptureConfigFile(file, { capMb: 64 });
  expect(lstatSync(file).isSymbolicLink()).toBe(true);
  expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ cap_mb: 64, retention_days: 45, tool_retention_days: 14, offload_hold: true, unknown: { x: 1 } });
});

test("AC5: a failed remainder count is reported as a failure, never as zero", () => {
  evictionClock();
  const dir = home();
  seed(dir, [{ event: "PostToolUse", daysAgo: 1 }]);
  const probe = new CaptureStore({ home: dir, project: "proj", now: () => NOW }), db = join(probe.dir, "capture.db"); probe.close();
  const result = runGc(join(dir, "memory"), { dryRun: false, now: () => NOW });
  expect(result.shards[0]?.remainingUnknown).toBeUndefined();
  // Make the read-only remainder count fail after the writer pass: the count opens the database read-only and cannot read garbage.
  const original = Database.prototype.query;
  let fail = false;
  Database.prototype.query = function (this: Database, sql: string) { if (fail && sql.startsWith("SELECT COUNT(*) AS n FROM rows WHERE at < ?")) throw new Error("count failed"); return original.call(this, sql); } as typeof original;
  try { fail = true; const failed = runGc(join(dir, "memory"), { dryRun: false, now: () => NOW }); expect(failed.shards[0]).toMatchObject({ remainingUnknown: true }); expect(failed.shards[0]!.remainingExpired).toBeUndefined();
    expect(gcText(failed)).toContain("could not count the expired rows left");
    expect(gcText(failed, { columns: 100 })).toContain("Could not count the expired rows left in 1 shard"); }
  finally { Database.prototype.query = original; }
  expect(db).toContain("capture.db");
});

test("gc --confirm removes expired tool rows before the cap trim, keeping an oldest 35-day Record", () => {
  evictionClock();
  const dir = home();
  seed(dir, [{ event: "Record", daysAgo: 35 }, ...Array.from({ length: 40 }, () => ({ event: "PostToolUse", daysAgo: 20 })), { event: "PostToolUse", daysAgo: 1 }]);
  const file = join(dir, "memory", "capture-config.json"), probe = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  const kept = probe.rows({ limit: 100 }).filter(row => row.event === "Record" || row.at >= at(14)).reduce((sum, row) => sum + Buffer.byteLength(row.excerpt), 0);
  const total = probe.stats().bytes; probe.close();
  // Over cap until the expired tool rows go; the remaining Record and fresh tool row fit.
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), cap_mb: Math.max(kept + 1, Math.floor((kept + total) / 2)) / (1024 * 1024) }) + "\n");
  const result = runGc(join(dir, "memory"), { dryRun: false, now: () => NOW });
  expect(result.shards[0]).toMatchObject({ expired: 40, trimmed: 0 });
  const after = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => after.close());
  expect(after.rows({ limit: 100 }).map(row => row.event).sort()).toEqual(["PostToolUse", "Record"]);
});

test("CaptureStore takes the cap, both windows and the floor from one read of each config file, even if the file changes mid-open", () => {
  evictionClock();
  const dir = home(), file = join(dir, "memory", "capture-config.json");
  seed(dir, [{ event: "PostToolUse", daysAgo: 20 }, { event: "Record", daysAgo: 30 }]);
  writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 45, tool_retention_days: 14 }) + "\n");
  let reads = 0;
  const spy = spyOn(fs, "readFileSync").mockImplementation(((path: fs.PathOrFileDescriptor, options?: unknown) => {
    const value = (originalReadFileSync as (p: fs.PathOrFileDescriptor, o?: unknown) => string | Buffer)(path, options);
    if (path === file) { reads++; originalWriteFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 20 }) + "\n"); }   // a single-window file after the first read
    return value;
  }) as typeof fs.readFileSync);
  let store: CaptureStore;
  try { store = new CaptureStore({ home: dir, project: "proj", now: () => NOW }); } finally { spy.mockRestore(); }
  cleanup.push(() => store.close());
  expect(reads).toBe(1);
  // Windows from the first (two-window) read: the 30-day Record stays, the 20-day tool row is hidden; no mix with the later single window.
  expect(store.readPage({ project: "proj", limit: 10 }).rows.map(row => row.event)).toEqual(["Record"]);
  expect(store.evict().expired).toBe(1);
});

test("a huge retention_days never disables the 14-day tool cutoff", () => {
  evictionClock();
  const dir = home(), file = join(dir, "memory", "capture-config.json");
  seed(dir, [{ event: "PostToolUse", daysAgo: 20 }, { event: "PostToolUse", daysAgo: 1 }]);
  writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 1e12, tool_retention_days: 14 }) + "\n");
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  expect(store.readPage({ project: "proj", limit: 10 }).rows).toHaveLength(1);
  expect((store as unknown as Record<symbol, () => { rows: number }>)[DRAIN_CAPTURE_TOOL_ROWS]!().rows).toBe(1);
  expect(shardWindowDays(store.dir, join(dir, "memory"))).toEqual({ tool: 14, authored: CAPTURE_MAX_WINDOW_DAYS });
});

test("gc defers the cap trim while a bounded age pass leaves expired rows: an oldest 35-day Record survives a 1,025-row backlog", () => {
  evictionClock();
  const dir = home();
  seed(dir, [{ event: "Record", daysAgo: 35 }, ...Array.from({ length: 1025 }, () => ({ event: "PostToolUse", daysAgo: 20 })), { event: "PostToolUse", daysAgo: 1 }]);
  const file = join(dir, "memory", "capture-config.json"), probe = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  const shardDb = join(probe.dir, "capture.db"); probe.close();
  const raw = new Database(shardDb, { readonly: true });
  const kept = raw.query<{ n: number }, [string]>("SELECT SUM(bytes) AS n FROM rows WHERE event = 'Record' OR at >= ?").get(at(14))!.n; raw.close();
  // The cap fits exactly the Record and the fresh tool row, so even one expired row left over the bounded pass puts the shard over it.
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), cap_mb: kept / (1024 * 1024) }) + "\n");
  expect(planGc(join(dir, "memory"), { now: () => NOW })[0]).toMatchObject({ expiredRows: 1025, trimRows: 0 });   // the preview plan trims nothing
  let trimmed = 0, expired = 0;
  for (let run = 0; run < 10; run++) {
    const result = runGc(join(dir, "memory"), { dryRun: false, now: () => NOW });
    trimmed += result.shards[0]!.trimmed; expired += result.shards[0]!.expired;
    if (run === 0) expect(result.shards[0]!.remainingExpired).toBeGreaterThan(0);   // the first run is bounded below 1,025
    if (!result.shards[0]!.remainingExpired) break;
  }
  expect({ expired, trimmed }).toEqual({ expired: 1025, trimmed: 0 });   // the confirmed runs agree with the preview
  const after = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => after.close());
  expect(after.rows({ limit: 2000 }).map(row => row.event).sort()).toEqual(["PostToolUse", "Record"]);
});

test("the gc remainder is counted with the windows captured at open, even if the config is replaced during the run", () => {
  evictionClock();
  const dir = home(), file = join(dir, "memory", "capture-config.json");
  seed(dir, [{ event: "PostToolUse", daysAgo: 20 }, { event: "PostToolUse", daysAgo: 20 }]);
  const proto = CaptureStore.prototype as unknown as Record<symbol, unknown>, drain = proto[DRAIN_CAPTURE_TOOL_ROWS], evict = CaptureStore.prototype.evict;
  // The run deletes nothing, and the config becomes a 100,000-day single window after the writer opened with the 14-day tool window.
  proto[DRAIN_CAPTURE_TOOL_ROWS] = () => ({ rows: 0, more: false });
  CaptureStore.prototype.evict = () => { writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 100_000 }) + "\n"); return { expired: 0, trimmed: 0 }; };
  try { expect(runGc(join(dir, "memory"), { dryRun: false, now: () => NOW }).shards[0]!.remainingExpired).toBe(2); }
  finally { proto[DRAIN_CAPTURE_TOOL_ROWS] = drain; CaptureStore.prototype.evict = evict; }
});

test("a confirmed gc whose remainder count fails exits non-zero without the OK banner", async () => {
  evictionClock();
  const dir = home();
  seed(dir, [{ event: "PostToolUse", daysAgo: 1 }]);
  const original = Database.prototype.query, codes: number[] = [];
  Database.prototype.query = function (this: Database, sql: string) { if (sql.startsWith("SELECT COUNT(*) AS n FROM rows WHERE at < ?")) throw new Error("count failed"); return original.call(this, sql); } as typeof original;
  let out = "";
  process.env.AMEM_HOME = join(dir, "memory"); cleanup.push(() => { delete process.env.AMEM_HOME; });
  try { out = await runCli(["gc", "--confirm"], { cwd: dir, env: {}, stdinTTY: true, onExitCode: (code: number) => codes.push(code) }); }
  finally { Database.prototype.query = original; }
  expect(codes).toContain(1);
  expect(out).not.toContain("Cleanup completed.");
  expect(out).toContain("could not be verified");
});

test("#1121 SessionStart window resolver refuses a capture config over 64 KiB without reading it", () => {
  const dir = home(), base = join(dir, "memory"), file = join(base, "capture-config.json");
  mkdirSync(base, { recursive: true });
  writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 20, tool_retention_days: 7, pad: "x".repeat(70 * 1024) }) + "\n");
  const spy = spyOn(fs, "readFileSync");
  try { expect(() => shardWindowDays(join(base, "x"), base)).toThrow(); expect(spy.mock.calls.some(call => call[0] === file)).toBe(false); }
  finally { spy.mockRestore(); }
});

test("status age-out checks the capture format floor before discovery and withholds the count on refusal", () => {
  const dir = home(), base = join(dir, "memory");
  seed(dir, [{ event: "Record", daysAgo: 40 }]);
  expect(captureAgeOut(base, ["proj"], NOW)?.authoredDueWithin7Days).toBe(1);
  writeFileSync(join(base, "formats.json"), JSON.stringify([{ surface: "capture", minReader: "999.0.0", since: "2026-12-21" }]) + "\n", { mode: 0o600 });
  const walk = spyOn(catalog, "walkShards");
  try { expect(captureAgeOut(base, ["proj"], NOW)).toBeUndefined(); expect(walk).not.toHaveBeenCalled(); }
  finally { walk.mockRestore(); }
});

test("MCP reads with the capture windows in effect at each request, after a confirmed window change", async () => {
  const dir = home(), base = join(dir, "memory"), file = join(base, "capture-config.json"), now = Date.now();
  mkdirSync(base, { recursive: true });
  writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 100_000 }) + "\n");
  const writer = new CaptureStore({ home: dir, project: "proj" });
  writer.append({ project: "proj", agent: "codex", event: "PostToolUse", excerpt: "twenty day tool event", at: new Date(now - 20 * DAY).toISOString() });
  writer.append({ project: "proj", agent: "codex", event: "PostToolUse", excerpt: "fresh tool event", at: new Date(now - DAY).toISOString() });
  writer.close();
  writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 30 }) + "\n");   // a legacy single 30-day window
  const mcp = createMemoryMcp({ cwd: dir, base, project: "proj", allowUnadmittedProject: true });
  try {
    expect(JSON.stringify(await mcp.tools.amem_timeline({ limit: 20 }))).toContain("twenty day tool event");
    writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 7 }) + "\n");   // shortened, before any gc
    const after = JSON.stringify(await mcp.tools.amem_timeline({ limit: 20 }));
    expect(after).not.toContain("twenty day tool event");
    expect(after).toContain("fresh tool event");
  } finally { mcp.close(); }
});

test("gc drains an aliased old shard's own expired tool rows and reports them against that shard only", () => {
  evictionClock();
  const dir = home(), base = join(dir, "memory");
  seed(dir, [{ event: "PostToolUse", daysAgo: 20 }, { event: "PostToolUse", daysAgo: 20 }, { event: "PostToolUse", daysAgo: 1 }]);
  const next = new CaptureStore({ home: dir, project: "next", now: () => NOW - 20 * DAY });
  next.append({ project: "next", agent: "codex", event: "PostToolUse", excerpt: "destination row", at: at(20) }); next.close();
  appendAlias(base, { alias: "proj", key: "next", actor: "person", machine: "m1" });
  const plan = planGc(base, { now: () => NOW });
  expect(plan.find(row => row.key === "proj")?.expiredRows).toBe(2);
  const result = runGc(base, { dryRun: false, now: () => NOW });
  expect(result.shards.find(row => row.key === "proj")).toMatchObject({ expired: 2 });
  expect(result.shards.find(row => row.key === "proj")?.remainingExpired).toBeUndefined();
  expect(result.shards.find(row => row.key === "next")).toMatchObject({ expired: 1 });
  expect(planGc(base, { now: () => NOW }).every(row => row.expiredRows === 0)).toBe(true);   // each physical shard drained once
});

test("MCP never pairs a config replaced during the store's open with the windows that open read", async () => {
  const dir = home(), base = join(dir, "memory"), file = join(base, "capture-config.json"), now = Date.now();
  mkdirSync(base, { recursive: true });
  writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 100_000 }) + "\n");
  const writer = new CaptureStore({ home: dir, project: "proj" });
  writer.append({ project: "proj", agent: "codex", event: "PostToolUse", excerpt: "twenty day tool event", at: new Date(now - 20 * DAY).toISOString() });
  writer.close();
  writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 30 }) + "\n");
  const mcp = createMemoryMcp({ cwd: dir, base, project: "proj", allowUnadmittedProject: true });
  try {
    expect(JSON.stringify(await mcp.tools.amem_timeline({ limit: 20 }))).toContain("twenty day tool event");
    // Swap the file to 7 days right after the next open reads its settings (the old 30-day windows), before the signature is taken.
    let swapped = false;
    const spy = spyOn(fs, "readFileSync").mockImplementation(((path: fs.PathOrFileDescriptor, options?: unknown) => {
      const value = (originalReadFileSync as (p: fs.PathOrFileDescriptor, o?: unknown) => string | Buffer)(path, options);
      if (String(path).endsWith(`${sep}memory${sep}capture-config.json`) && !swapped) {   // realpath-insensitive (/var vs /private/var)
        swapped = true; originalWriteFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 7 }) + "\n"); }
      return value;
    }) as typeof fs.readFileSync);
    originalWriteFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 30, pad: 1 }) + "\n");   // a change forces the reopen
    try { await mcp.tools.amem_timeline({ limit: 20 }); } finally { spy.mockRestore(); }
    expect(swapped).toBe(true);
    // The next request must see the 7-day file, not reuse the store that read 30 days.
    expect(JSON.stringify(await mcp.tools.amem_timeline({ limit: 20 }))).not.toContain("twenty day tool event");
  } finally { mcp.close(); }
});

test("the cached SessionStart brief withholds capture rows when the windows cannot be resolved; the age-out notice names offload's --to", () => {
  const brief = readFileSync(join(import.meta.dir, "../src/session-brief.ts"), "utf8");
  expect(brief).toContain('for (const cached of cutoff ? candidates : [])');
  expect(brief).toContain("capture windows unavailable; use amem_search");
  const text = readFileSync(join(import.meta.dir, "../src/memory/status-text.ts"), "utf8");
  expect(text).toContain('"amem capture offload --to <dir>"');
});

test("a backlog probe that fails after the age deletions commit keeps the deleted count and reports an unknown remainder", () => {
  evictionClock();
  const dir = home();
  seed(dir, [{ event: "PostToolUse", daysAgo: 20 }, { event: "PostToolUse", daysAgo: 20 }, { event: "PostToolUse", daysAgo: 1 }]);
  const original = Database.prototype.query;
  let probes = 0;
  // The first age probe gates the delete; the second runs after the commit, and that one fails.
  Database.prototype.query = function (this: Database, sql: string) {
    if (/^SELECT 1 FROM rows WHERE at < \? AND \(NOT .* LIMIT 1$/s.test(sql) && ++probes === 2) throw new Error("probe failed");
    return original.call(this, sql);
  } as typeof original;
  let result: GcResult;
  try { result = runGc(join(dir, "memory"), { dryRun: false, now: () => NOW }); } finally { Database.prototype.query = original; }
  expect(probes).toBeGreaterThanOrEqual(2);
  expect(result.skipped).toEqual([]);
  expect(result.shards[0]).toMatchObject({ expired: 2, trimmed: 0, remainingUnknown: true });
  expect(gcText(result, { columns: 100 })).not.toContain("Cleanup completed.");
});

test("MCP keeps one cleanup entry for its capture store across config-triggered reopens", async () => {
  const dir = home(), base = join(dir, "memory"), file = join(base, "capture-config.json");
  seed(dir, [{ event: "PostToolUse", daysAgo: 1 }]);
  const mcp = createMemoryMcp({ cwd: dir, base, project: "proj", allowUnadmittedProject: true });
  const close = spyOn(CaptureStore.prototype, "close");
  try {
    for (let i = 0; i < 4; i++) { writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 45 + i }) + "\n"); await mcp.tools.amem_timeline({ limit: 5 }); }
    const beforeShutdown = close.mock.calls.length;
    mcp.close();
    expect(close.mock.calls.length - beforeShutdown).toBe(1);   // only the current store; replaced ones were closed when replaced
  } finally { close.mockRestore(); }
});

test("tool_retention_days counts only as a finite positive JSON number; true, a numeric string and an object fall back to retention_days", () => {
  evictionClock();
  const dir = home(), base = join(dir, "memory"), file = join(base, "capture-config.json");
  seed(dir, [{ event: "PostToolUse", daysAgo: 20 }]);
  for (const bad of [true, "7", { toString: 1 }]) {
    writeFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 60, tool_retention_days: bad }) + "\n");
    expect(shardWindowDays(join(base, "x"), base)).toEqual({ tool: 60, authored: 60 });   // the single legacy window, not a 1- or 7-day tool window
    const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });        // open never throws on the key
    try {
      expect(store.readPage({ project: "proj", limit: 10 }).rows).toHaveLength(1);         // the 20-day tool row stays inside 60 days
      expect((store as unknown as Record<symbol, () => { rows: number }>)[DRAIN_CAPTURE_TOOL_ROWS]!().rows).toBe(0);
    } finally { store.close(); }
  }
});

test("a loop probe that fails after a full committed batch keeps that count; gc reports an unknown remainder, not a skip", () => {
  evictionClock();
  const dir = home();
  seed(dir, [...Array.from({ length: 300 }, () => ({ event: "PostToolUse", daysAgo: 20 })), { event: "PostToolUse", daysAgo: 1 }]);
  const original = Database.prototype.query;
  let probes = 0;
  // Probe 1 gates the first 256-row batch; probe 2, before the next batch, runs after that batch committed and fails.
  Database.prototype.query = function (this: Database, sql: string) {
    if (/^SELECT 1 FROM rows WHERE at < \? AND \(NOT .* LIMIT 1$/s.test(sql) && ++probes === 2) throw new Error("probe failed");
    return original.call(this, sql);
  } as typeof original;
  let result: GcResult;
  try { result = runGc(join(dir, "memory"), { dryRun: false, now: () => NOW }); } finally { Database.prototype.query = original; }
  expect(result.skipped).toEqual([]);
  expect(result.shards[0]).toMatchObject({ expired: 256, trimmed: 0, remainingUnknown: true });
  expect(gcText(result, { columns: 100 })).not.toContain("Cleanup completed.");
});

test("a loop probe that fails with SQLITE_BUSY after a committed batch keeps the count and reports an unknown remainder", () => {
  evictionClock();
  const dir = home();
  seed(dir, [...Array.from({ length: 300 }, () => ({ event: "PostToolUse", daysAgo: 20 })), { event: "PostToolUse", daysAgo: 1 }]);
  const original = Database.prototype.query;
  let probes = 0;
  Database.prototype.query = function (this: Database, sql: string) {
    if (/^SELECT 1 FROM rows WHERE at < \? AND \(NOT .* LIMIT 1$/s.test(sql) && ++probes === 2) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    return original.call(this, sql);
  } as typeof original;
  let result: GcResult;
  try { result = runGc(join(dir, "memory"), { dryRun: false, now: () => NOW }); } finally { Database.prototype.query = original; }
  expect(result.skipped).toEqual([]);
  expect(result.shards[0]).toMatchObject({ expired: 256, trimmed: 0, remainingUnknown: true });
});

test("outside the gc drain, a lock error on the probe after a committed batch still reaches the caller's lock handling", () => {
  evictionClock();
  const dir = home();
  seed(dir, Array.from({ length: 300 }, () => ({ event: "PostToolUse", daysAgo: 100 })));   // past the authored window: evict() takes them
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  const original = Database.prototype.query;
  let probes = 0;
  Database.prototype.query = function (this: Database, sql: string) {
    if (sql.startsWith("SELECT 1 FROM rows WHERE event NOT IN") && ++probes === 2) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    return original.call(this, sql);
  } as typeof original;
  try { expect(() => store.evict()).toThrow(/locked/); } finally { Database.prototype.query = original; store.close(); }
});

test("gc stops at the eviction deadline after one batch and reports the known remainder", () => {
  const dir = home();
  seed(dir, Array.from({ length: 300 }, () => ({ event: "PostToolUse", daysAgo: 20 })));
  // The first loop check is inside the budget, the second exactly at the deadline.
  evictionClock(CAPTURE_EVICT_MAX_MS / 2);
  const result = runGc(join(dir, "memory"), { dryRun: false, now: () => NOW, maxBatchesPerShard: 1 });
  expect(result.skipped).toEqual([]);
  expect(result.shards[0]).toEqual({ key: "proj", batches: 1, expired: 256, trimmed: 0, remainingExpired: 44, remainingOverCap: false });
});

function drainWithFailure(inject: (original: typeof Database.prototype) => () => void): GcResult {
  evictionClock();
  const dir = home();
  seed(dir, [...Array.from({ length: 300 }, () => ({ event: "PostToolUse", daysAgo: 20 })), { event: "PostToolUse", daysAgo: 1 }]);
  const restore = inject(Database.prototype);
  try { return runGc(join(dir, "memory"), { dryRun: false, now: () => NOW }); } finally { restore(); }
}

test("gc keeps a committed batch count when the next batch's BEGIN IMMEDIATE fails with SQLITE_BUSY", () => {
  const result = drainWithFailure(proto => {
    const original = proto.transaction;
    let batches = 0;
    proto.transaction = function (this: Database, fn: (...args: never[]) => unknown) {
      const wrapped = original.call(this, fn as never) as ReturnType<typeof original>;
      if (!String(fn).includes("ORDER BY at, id LIMIT")) return wrapped;   // only the eviction batch
      const immediate = (...args: never[]) => {   // BEGIN IMMEDIATE of the second batch fails
        if (++batches === 2) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
        return (wrapped.immediate as (...a: never[]) => unknown)(...args);
      };
      const w = wrapped as unknown as Record<string, unknown>;
      return Object.assign((...args: never[]) => (wrapped as unknown as (...a: never[]) => unknown)(...args), { deferred: w.deferred, exclusive: w.exclusive, immediate }) as unknown as ReturnType<typeof original>;
    } as typeof original;
    return () => { proto.transaction = original; };
  });
  expect(result.skipped).toEqual([]);
  expect(result.shards[0]).toMatchObject({ expired: 256, trimmed: 0, remainingUnknown: true });
});

test("gc keeps a committed batch count when the next batch's delete throws", () => {
  const result = drainWithFailure(proto => {
    const original = proto.query;
    let deletes = 0;
    const wrapped = new WeakSet<object>();   // db.query caches statements: wrap each one once
    proto.query = function (this: Database, sql: string) {
      const statement = original.call(this, sql);
      if (sql !== "DELETE FROM rows WHERE id = ?" || wrapped.has(statement)) return statement;
      wrapped.add(statement);
      const run = statement.run.bind(statement);
      return Object.assign(statement, { run: (...args: never[]) => { if (++deletes === 257) throw new Error("disk I/O error"); return run(...args); } });
    } as typeof original;
    return () => { proto.query = original; };
  });
  expect(result.skipped).toEqual([]);
  expect(result.shards[0]).toMatchObject({ expired: 256, trimmed: 0, remainingUnknown: true });
});

test("gc keeps a shard's committed counts when a later machine database of the same project fails", () => {
  evictionClock();
  const dir = home();
  seed(dir, [{ event: "PostToolUse", daysAgo: 20 }, { event: "PostToolUse", daysAgo: 20 }, { event: "PostToolUse", daysAgo: 1 }]);
  const probe = new CaptureStore({ home: dir, project: "proj", now: () => NOW }), machineDir = probe.dir; probe.close();
  const later = join(machineDir, "..", "ffffffffffffffff");   // sorts after the real machine directory
  mkdirSync(later, { recursive: true, mode: 0o700 });
  writeFileSync(join(later, "capture.db"), "not a database\n".repeat(64));
  const result = runGc(join(dir, "memory"), { dryRun: false, now: () => NOW });
  expect(result.skipped).toEqual([]);
  expect(result.shards.find(row => row.key === "proj")).toMatchObject({ expired: 2, remainingUnknown: true });
});

// #1115 AC1-AC4: a pending candidate holds its quoted Record past the authored window; the hold ends on
// rejection or effective expiry; gc reports held rows separately; the work bound holds with holds present.
const heldLine = "amem: decision | src/held.ts | held rows survive the authored window";
function heldFixture(dir: string, daysAgo = 35, project = "proj", line = heldLine) {
  writeFileSync(join(dir, "machine.json"), JSON.stringify({ id: "a".repeat(16), label: "fixture" }), { mode: 0o600 });
  const session = captureSessionKey("session-1115")!, queuedAt = NOW - daysAgo * DAY;
  const writer = new CaptureStore({ memoryDir: dir, project, now: () => queuedAt });
  writer.append({ project, agent: "claude", event: "Record", excerpt: line, paths: ["src/held.ts"], at: new Date(queuedAt).toISOString(), session });
  writer.close();
  const candidates = new CandidateStore({ memoryDir: dir, now: () => queuedAt });
  cleanup.push(() => candidates.close());
  const id = candidates.put({ project, kind: "memory", text: "held rows survive", record: { key: "b".repeat(64), anchors: [], sources: [{ session, at: new Date(queuedAt).toISOString(), textHash: recordTextHash(line) }] } }, "public");
  return { session, queuedAt, candidates, id };
}
function setCandidateStatus(dir: string, id: string, status: string, shownAt?: number) {
  const db = new Database(join(dir, "candidates.db"));
  db.run(`UPDATE candidates SET status = ?, shown_at = COALESCE(?, shown_at) WHERE id = ?`, [status, shownAt ?? null, id]);
  db.close();
}

test("#1115 AC1: consolidation at day 35 survives confirmed gc at day 46 and review accept", async () => {
  evictionClock();
  const root = home(), project = "proj", session = captureSessionKey("late")!;
  let clock = NOW - 46 * DAY;
  const writer = new CaptureStore({ memoryDir: root, project, now: () => clock });
  writer.append({ project, agent: "claude", event: "Record", excerpt: "amem: decision | src/held.ts | keep the delayed source", paths: ["src/held.ts"], at: at(46), session });
  clock += 35 * DAY;
  const store = new MemoryStore({ memoryDir: root, deferPromotions: true, screen: () => "promote", now: () => clock++ });
  const candidates = new CandidateStore({ memoryDir: root, now: () => clock });
  cleanup.push(() => store.close(), () => candidates.close(), () => writer.close());
  const report = await proposeConsolidation(store, candidates, { project, actor: "person", policy: () => createStandalonePolicy(), policyVersion: () => "fixed", records: () => writer.readBriefRecords() });
  const queued = report.candidates.find(row => row.action.startsWith("record:"))!;
  expect(queued).toBeDefined();
  clock = NOW;
  expect(writer.evict().expired).toBe(0);
  for (const dryRun of [true, false]) expect(runGc(root, { dryRun, now: () => NOW }).shards[0]).toMatchObject({ expired: 0, held: 1 });
  const accepted = candidates.accept(queued.id, { project, actor: "person", verdict: "public", store, policy: () => true, recordSource: recordSourceCheck(recordCaptureLookup(root, root)) });
  expect(store.get(accepted.noteId, project)!.text).toContain("keep the delayed source");
  expect(writer.evict().expired).toBe(0); // changed sidecar during cooldown
  expect(runGc(root, { now: () => clock }).shards[0]!.expired).toBe(1);
});

test("#1115 AC2: after rejection the next eviction removes the held Record", () => {
  evictionClock();
  const dir = home(); const f = heldFixture(dir, 50);
  setCandidateStatus(dir, f.id, "rejected");
  const store = new CaptureStore({ memoryDir: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  expect(store.evict().expired).toBe(1);
  expect(store.rows()).toEqual([]);
});

test("#1115 AC3: an unshown pending candidate holds its source and gc reports the held count", () => {
  evictionClock();
  const dir = home(); heldFixture(dir, 50);
  const result = runGc(dir, { dryRun: false, now: () => NOW });
  expect(result.shards[0]).toMatchObject({ expired: 0, held: 1 });
  expect(gcText(result)).toContain("1 held for pending candidates");
  expect(planGc(dir, { now: () => NOW })[0]).toMatchObject({ expiredRows: 0, heldRows: 1 });
});

test("#1115 AC2: a shown candidate past its effective expiry no longer holds its source", () => {
  evictionClock();
  const dir = home(); const f = heldFixture(dir, 50);
  setCandidateStatus(dir, f.id, "pending", f.queuedAt + 1); // shown at creation: age expiry (30d) already passed
  const store = new CaptureStore({ memoryDir: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  expect(store.evict().expired).toBe(1);
});

test("#1115 AC4: more than 256 held rows ahead of one expired row still drain the unheld row", () => {
  evictionClock();
  const dir = home(), project = "proj";
  writeFileSync(join(dir, "machine.json"), JSON.stringify({ id: "a".repeat(16), label: "fixture" }), { mode: 0o600 });
  const writer = new CaptureStore({ memoryDir: dir, project, now: () => NOW - 60 * DAY, retentionDays: 100_000 });
  for (let i = 0; i < 300; i++) writer.append({ project, agent: "claude", event: "Record", excerpt: `held ${i}`, at: at(60), session: captureSessionKey(`held-${i}`)! });
  writer.append({ project, agent: "claude", event: "Record", excerpt: "unheld expired", at: at(60) });
  writer.close();
  const candidates = new CandidateStore({ memoryDir: dir, now: () => NOW - 60 * DAY });
  cleanup.push(() => candidates.close());
  const db = new Database(join(dir, "candidates.db"));
  const insert = db.prepare("INSERT INTO candidates (id, project, kind, payload, at, status) VALUES (?, ?, 'memory', ?, ?, 'pending')");
  for (let i = 0; i < 300; i++) insert.run(`held-${i}`, project, JSON.stringify({ project, kind: "memory", text: `held ${i}`, record: { key: "c".repeat(64), anchors: [], sources: [{ session: captureSessionKey(`held-${i}`)!, at: at(60), textHash: recordTextHash(`held ${i}`) }] } }), NOW - 60 * DAY);
  db.close();
  const store = new CaptureStore({ memoryDir: dir, project, now: () => NOW });
  cleanup.push(() => store.close());
  expect(store.evict().expired).toBe(1);
  expect(store.rows({ limit: 400 }).length).toBe(300);

});

test("gc keeps the drained count when the authored/cap evict after a committed drain throws SQLITE_BUSY", () => {
  evictionClock();
  const dir = home();
  seed(dir, [{ event: "PostToolUse", daysAgo: 20 }, { event: "PostToolUse", daysAgo: 20 }, { event: "PostToolUse", daysAgo: 1 }]);
  const busy = () => { throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }); };
  const proto = CaptureStore.prototype as unknown as Record<string | symbol, unknown>;
  const keys = [ "evict", ...Object.getOwnPropertySymbols(CaptureStore.prototype).filter(key => String(key).includes("evict keeping count")) ];
  const saved = keys.map(key => [key, proto[key]] as const);
  for (const key of keys) proto[key] = busy;
  let result: GcResult;
  try { result = runGc(join(dir, "memory"), { dryRun: false, now: () => NOW }); } finally { for (const [key, value] of saved) proto[key] = value; }
  expect(result.skipped).toEqual([]);
  expect(result.shards[0]).toMatchObject({ expired: 2, trimmed: 0, remainingUnknown: true, heldUnknown: true });
  expect(result.shards[0]!.held).toBeUndefined();
});

test("#1115 AC4: unchanged unshown holds survive hook opens without rereading candidate rows, WAL and grace invalidate", () => {
  evictionClock();
  const dir = home(), f = heldFixture(dir, 50);
  const original = Database.prototype.query;
  let scans = 0, examined = 0, opens = 0, matches = 0;
  Database.prototype.query = function (this: Database, sql: string) {
    const statement = original.call(this, sql);
    if (sql === "PRAGMA table_info(candidates)") opens++;
    if (sql.includes("payload FROM candidates") || sql.includes("excerpt, event FROM rows WHERE at =")) {
      const candidates = sql.includes("payload FROM candidates");
      if (candidates) scans++;
      const iterate = statement.iterate.bind(statement);
      Object.assign(statement, { *iterate(...args: never[]) {
        for (const row of iterate(...args)) {
          if (candidates) examined++; else matches++;
          yield row;
        }
      } });
    }
    return statement;
  } as typeof original;
  function hook(day: number) {
    const store = new CaptureStore({ memoryDir: dir, project: "proj", now: () => NOW + day * DAY });
    try {
      expect(store.append({ project: "proj", agent: "claude", event: "PostToolUse", excerpt: "new" })).toHaveProperty("id");
      return store.rows().filter(row => row.event === "Record").length;
    } finally { store.close(); }
  }
  try {
    for (let i = 0; i < 4; i++) expect(hook(i)).toBe(1);
    expect([scans, examined, opens, matches]).toEqual([1, 1, 1, 4]);
    setCandidateStatus(dir, f.id, "pending", NOW + 3 * DAY);
    expect(hook(4)).toBe(1);
    expect([scans, examined]).toEqual([2, 2]);
    expect(hook(9)).toBe(1);
    expect(hook(10)).toBe(0);
  } finally { Database.prototype.query = original; }
});

test("#1115: alias destination candidates hold the old physical shard and settings shorten grace", () => {
  evictionClock();
  const dir = home(), f = heldFixture(dir, 50);
  setCandidateStatus(dir, f.id, "pending", NOW - 5 * DAY);
  appendAlias(dir, { alias: "proj", key: "next", actor: "person", machine: "m1" });
  const db = new Database(join(dir, "candidates.db"));
  try { db.run("UPDATE candidates SET project = 'next'"); } finally { db.close(); }
  for (const dryRun of [true, false]) expect(runGc(dir, { dryRun, now: () => NOW }).shards[0]).toMatchObject({ expired: 0, held: 1 });
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ "candidates.shown_grace_days": 3 }));
  expect(runGc(dir, { now: () => NOW }).shards[0]!.expired).toBe(1);
});

function capFixture(nonHeld: number, excess: number) {
  const dir = home(), f = heldFixture(dir, 50, "proj", "x".repeat(1000));
  const store = new CaptureStore({ memoryDir: dir, project: "proj", now: () => NOW - 50 * DAY });
  const row = { project: "proj", agent: "claude", event: "Record", session: f.session, at: at(50), excerpt: "x".repeat(1000) };
  for (let i = 0; i < 300; i++) store.append(row);
  for (let i = 0; i < nonHeld; i++) store.append({ ...row, event: "PostToolUse", at: at(1) });
  const bytes = store.stats().bytes;
  store.close();
  writeFileSync(join(dir, "capture-config.json"), JSON.stringify({ cap_mb: (bytes - excess) / (1024 * 1024) }));
  return dir;
}

test("#1115: preview trims younger non-held rows first and last resort removes only enough held rows", () => {
  evictionClock();
  const dir = capFixture(50, 5000);
  expect(planGc(dir, { now: () => NOW })[0]!.heldTrimRows).toBeUndefined();
  expect(runGc(dir, { now: () => NOW }).shards[0]).toMatchObject({ held: 301, remainingOverCap: false });
  const only = capFixture(0, 2500);
  const plan = planGc(only, { now: () => NOW })[0]!;
  expect(plan.heldTrimRows).toBe(3);
  expect(runGc(only, { now: () => NOW }).shards[0]).toMatchObject({ trimmed: 3, heldTrimmed: 3, remainingOverCap: false });
});

test("#1115: unreadable candidates protect Records even over cap, but other kinds can go", () => {
  evictionClock();
  const dir = capFixture(1, 5000);
  fs.renameSync(join(dir, "candidates.db"), join(dir, "saved.db"));
  mkdirSync(join(dir, "candidates.db"));
  for (const dryRun of [true, false]) {
    const result = runGc(dir, { dryRun, now: () => NOW });
    expect(result.shards[0]).toMatchObject({ remainingUnknown: true, remainingOverCap: true });
    expect(result.shards[0]!.heldTrimmed).toBeUndefined();
    expect(gcText(result)).toContain("held count unknown");
    if (!dryRun) expect(result.shards[0]!.trimmed).toBe(1);
  }
});

test("#1115 AC4: held Records survive the #1104 one-batch deadline with expired tools remaining", () => {
  const dir = home();
  heldFixture(dir, 50);
  const writer = new CaptureStore({ memoryDir: dir, project: "proj", now: () => NOW - 20 * DAY });
  for (let i = 0; i < 300; i++) writer.append({ project: "proj", agent: "claude", event: "PostToolUse", at: at(20), excerpt: "tool" });
  writer.close();
  evictionClock(CAPTURE_EVICT_MAX_MS / 2);
  const result = runGc(dir, { now: () => NOW, maxBatchesPerShard: 1 });
  expect(result.shards[0]).toMatchObject({ batches: 1, expired: 256, trimmed: 0, remainingExpired: 44, held: 1 });
});

test("#1115 AC4: a partial cap trim cannot reach held rows while one ordinary row remains", () => {
  evictionClock();
  const dir = capFixture(1025, 1_150_000);
  const first = runGc(dir, { now: () => NOW }).shards[0]!;
  expect(first).toMatchObject({ trimmed: 1024, held: 301, remainingOverCap: true });
  expect(first.heldTrimmed).toBeUndefined();
  const plan = planGc(dir, { now: () => NOW })[0]!;
  expect(plan.heldTrimRows).toBeGreaterThan(0);
  expect(plan.trimRows).toBe(plan.heldTrimRows! + 1);
  const writer = new CaptureStore({ memoryDir: dir, project: "proj", now: () => NOW });
  try {
    expect(writer.append({ project: "proj", agent: "claude", event: "PostToolUse", excerpt: "trigger" })).toHaveProperty("id");
    expect(writer.stats().rows).toBe(301 - plan.heldTrimRows!);
  } finally { writer.close(); }
  for (const dryRun of [true, false]) {
    const result = runGc(dir, { dryRun, now: () => NOW });
    expect(result.shards[0]).toMatchObject({ heldLoss: plan.heldTrimRows, remainingOverCap: false });
    expect(result.shards[0]!.heldTrimmed).toBeUndefined();
  }
});

test("#1115: invalid settings cannot throw after commit or release a Record, and grace settings invalidate cached holds", () => {
  evictionClock();
  const dir = home(), f = heldFixture(dir, 50);
  setCandidateStatus(dir, f.id, "pending", NOW - 5 * DAY);
  const settings = join(dir, "settings.json");
  for (const [text, remaining, elapsed] of [["{", 1, 0], ["{}", 1, 0], ['{"candidates.shown_grace_days":3}', 0, 600_000]] as const) {
    writeFileSync(settings, text);
    const writer = new CaptureStore({ memoryDir: dir, project: "proj", now: () => NOW + elapsed });
    try {
      expect(writer.append({ project: "proj", agent: "claude", event: "PostToolUse", excerpt: "new" })).toHaveProperty("id");
      expect(writer.rows().filter(row => row.event === "Record")).toHaveLength(remaining);
    } finally { writer.close(); }
  }
});

test.each(["age", "cap"] as const)("#1115: same-turn sibling goes before the quoted row under %s", mode => {
  evictionClock();
  for (const gc of [false, true]) {
    const dir = home(), days = mode === "age" ? 50 : 1, f = heldFixture(dir, days);
    const writer = new CaptureStore({ memoryDir: dir, project: "proj", now: () => f.queuedAt });
    writer.append({ project: "proj", agent: "claude", event: "Record", session: f.session, at: at(days), excerpt: "other record" });
    const bytes = writer.stats().bytes;
    writer.close();
    if (mode === "cap") writeFileSync(join(dir, "capture-config.json"), JSON.stringify({ cap_mb: (bytes - 1) / 1048576 }));
    const preview = planGc(dir, { now: () => NOW })[0]!;
    expect(preview).toMatchObject(mode === "age" ? { expiredRows: 1, heldRows: 1 } : { trimRows: 1 });
    expect(preview.heldTrimRows).toBeUndefined();
    if (gc) expect(runGc(dir, { now: () => NOW }).shards[0]!.heldTrimmed).toBeUndefined();
    const after = new CaptureStore({ memoryDir: dir, project: "proj", now: () => NOW });
    try {
      if (!gc) after.evict();
      expect(after.rows().map(row => row.excerpt)).toEqual([heldLine]);
    } finally { after.close(); }
  }
});

test("#1115: a dangling alias log leaves holds unknown on hook and gc", () => {
  evictionClock();
  const dir = home(), f = heldFixture(dir, 50);
  setCandidateStatus(dir, f.id, "rejected");
  symlinkSync("missing", join(dir, "aliases.jsonl"));
  const writer = new CaptureStore({ memoryDir: dir, project: "proj", now: () => NOW });
  try { expect(writer.evict().expired).toBe(0); } finally { writer.close(); }
  for (const dryRun of [true, false]) {
    const result = runGc(dir, { dryRun, now: () => NOW });
    expect(result.shards[0]).toMatchObject({ expired: 0, heldUnknown: true });
    expect(gcText(result)).toContain("alias log");
    expect(gcText(result)).not.toContain("could not count the expired");
  }
});

function hookEvict(dir: string, now = NOW) {
  const writer = new CaptureStore({ memoryDir: dir, project: "proj", now: () => now });
  try { return writer.evict(); } finally { writer.close(); }
}

function watchHoldQueries(onScan: () => void, onDelete?: (index: number) => void) {
  const original = Database.prototype.query;
  let deletes = 0, opens = 0;
  const wrapped = new WeakSet<object>();
  Database.prototype.query = function (this: Database, sql: string) {
    if (sql === "PRAGMA table_info(candidates)") opens++;
    if (sql.includes("payload FROM candidates")) onScan();
    const statement = original.call(this, sql);
    if (onDelete && sql === "DELETE FROM rows WHERE id = ?" && !wrapped.has(statement)) {
      wrapped.add(statement);
      const run = statement.run.bind(statement);
      Object.assign(statement, { run: (...args: never[]) => {
        const result = run(...args);
        onDelete(++deletes);
        return result;
      } });
    }
    return statement;
  } as typeof original;
  cleanup.push(() => { Database.prototype.query = original; });
  return () => opens;
}

test.each(["age", "cap"] as const)("#1115: counter writes between hook opens cannot force a scan per append (%s)", mode => {
  evictionClock();
  const dir = home(), days = mode === "age" ? 50 : 1, f = heldFixture(dir, days);
  const seed = new CaptureStore({ memoryDir: dir, project: "proj", now: () => f.queuedAt });
  const bytes = seed.stats().bytes;
  seed.close();
  if (mode === "cap") writeFileSync(join(dir, "capture-config.json"), JSON.stringify({ cap_mb: bytes / 1048576 }));
  let scans = 0;
  const opens = watchHoldQueries(() => scans++);
  for (const elapsed of [0, 1, 2, 3, 600_000]) {
    f.candidates.recordCounter({ entryId: "a".repeat(32), project: "proj", deliveryId: "counter" }, { rendered: elapsed }, "public");
    const store = new CaptureStore({ memoryDir: dir, project: "proj", now: () => NOW + elapsed });
    try {
      const event = elapsed === 2 ? "PostToolUse" : "Record";
      store.append({ project: "proj", agent: "claude", event, at: at(days), excerpt: "other" });
      expect(store.rows().some(row => row.excerpt === heldLine)).toBe(true);
      expect(store.rows().some(row => row.event === "PostToolUse")).toBe(false);
      expect(store.stats().rows).toBe(elapsed === 0 || elapsed === 600_000 ? 1 : elapsed === 3 ? 3 : 2);
      expect(scans).toBe(elapsed === 600_000 ? 2 : 1);
      expect(opens()).toBe(scans);
    } finally { store.close(); }
  }
});

test.each([true, false])("#1115: a candidate inserted during deletion protects its Record (gc %s)", gc => {
  evictionClock();
  const dir = home(), f = heldFixture(dir, 50);
  const db = new Database(join(dir, "candidates.db"));
  cleanup.push(() => db.close());
  db.run("CREATE TEMP TABLE saved AS SELECT rowid AS prior, * FROM candidates");
  db.run("DELETE FROM candidates");
  let scans = 0;
  watchHoldQueries(() => scans++, index => {
    if (index === 1) db.run("INSERT INTO candidates(rowid,id,project,kind,payload,at,status) SELECT prior,id,project,kind,payload,at,status FROM saved");
  });
  if (gc) expect(runGc(dir, { now: () => NOW }).shards[0]).toMatchObject({ expired: 0, held: 1 });
  else expect(hookEvict(dir).expired).toBe(0);
  expect(scans).toBe(gc ? 2 : 1);
  expect(planGc(dir, { now: () => NOW })[0]?.heldRows).toBe(1);
  if (gc) expect(hookEvict(dir).expired).toBe(0); // Only a hook reserves the cooldown.
  setCandidateStatus(dir, f.id, "rejected");
  expect(hookEvict(dir).expired).toBe(0);
  f.candidates.reopen(f.id, { project: "proj", actor: "person" });
  expect(hookEvict(dir, NOW + 600_000).expired).toBe(0);
});

test("#1115: counter writes during every gc batch still allow progress", () => {
  evictionClock();
  const dir = home(), f = heldFixture(dir, 50);
  const writer = new CaptureStore({ memoryDir: dir, project: "proj", now: () => f.queuedAt });
  for (let i = 0; i < 520; i++) writer.append({ project: "proj", agent: "claude", event: "Record", at: at(50), excerpt: "other" });
  writer.close();
  let scans = 0;
  watchHoldQueries(() => scans++, n => {
    if (n % 256 === 1) f.candidates.recordCounter({ entryId: "a".repeat(32), project: "proj", deliveryId: "during" }, { rendered: n }, "public");
  });
  expect(runGc(dir, { now: () => NOW }).shards[0]).toMatchObject({ expired: 520, held: 1 });
  expect(scans).toBe(4);
});

test("#1115: repeated writes during the gc read stop at five attempts and report unfinished", () => {
  evictionClock();
  const dir = home(), f = heldFixture(dir, 50);
  setCandidateStatus(dir, f.id, "rejected");
  let scans = 0;
  watchHoldQueries(() => f.candidates.recordCounter({ entryId: "a".repeat(32), project: "proj", deliveryId: "during" }, { rendered: ++scans }, "public"));
  expect(runGc(dir, { now: () => NOW }).shards[0]).toMatchObject({ expired: 0, heldUnknown: true, remainingUnknown: true });
  expect(scans).toBe(5);
});

test.each(["time", "rows", "bytes"] as const)("#1115: hook %s limit protects Records through cooldown, gc bypasses it", limit => {
  evictionClock();
  const dir = home(), f = heldFixture(dir, 50);
  const db = new Database(join(dir, "candidates.db"));
  db.run("UPDATE candidates SET payload = '{}'");
  if (limit === "rows") db.run("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5000) INSERT INTO candidates(id,project,kind,payload,at,status) SELECT i,'proj','memory','{}',1,'pending' FROM n");
  if (limit === "bytes") {
    const source = { session: f.session, at: at(50), textHash: recordTextHash("different") };
    const payload = JSON.stringify({ record: { sources: Array(8).fill(source) } });
    db.run("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1500) INSERT INTO candidates(id,project,kind,payload,at,status) SELECT i,'proj','memory',?,1,'pending' FROM n", [payload]);
  }
  db.close();
  let scans = 0;
  watchHoldQueries(() => {
    if (++scans === 1 && limit === "time") spyOn(performance, "now").mockReturnValue(CAPTURE_EVICT_MAX_MS / 2);
  });
  expect(hookEvict(dir).expired).toBe(0);
  expect(hookEvict(dir, NOW + 1).expired).toBe(0);
  expect(scans).toBe(1);
  expect(runGc(dir, { now: () => NOW }).shards[0]?.expired).toBe(1);
  expect(scans).toBe(2);
});

test("#1115: future and malformed cache entries cannot suppress a read, unmatched text protects nothing", () => {
  evictionClock();
  const dir = home(), f = heldFixture(dir, 50);
  const writer = new CaptureStore({ memoryDir: dir, project: "proj", now: () => NOW });
  const db = new Database(join(writer.dir, "capture.db"));
  writer.close();
  db.run("INSERT OR REPLACE INTO meta VALUES ('record-holds-v1','{')");
  db.close();
  let scans = 0;
  watchHoldQueries(() => scans++);
  expect(hookEvict(dir, NOW + 1).expired).toBe(0);
  const candidates = new Database(join(dir, "candidates.db"));
  candidates.run("UPDATE candidates SET payload=replace(payload,?,?) WHERE id=?", [recordTextHash(heldLine), recordTextHash("other"), f.id]);
  candidates.close();
  expect(hookEvict(dir).expired).toBe(1);
  expect(scans).toBe(2);
});

test("#1115: a restored last row cannot hide a new candidate at a reused rowid", () => {
  evictionClock();
  const dir = home(), f = heldFixture(dir, 50);
  const db = new Database(join(dir, "candidates.db"));
  cleanup.push(() => db.close());
  db.run("CREATE TEMP TABLE saved AS SELECT rowid AS prior, * FROM candidates");
  db.run("INSERT INTO candidates(id,project,kind,payload,at,status) VALUES ('anchor','proj','memory','{}',1,'pending')");
  expect(hookEvict(dir).expired).toBe(0);
  db.run("DELETE FROM candidates");
  db.run("INSERT INTO candidates(rowid,id,project,kind,payload,at,status) SELECT prior,'new',project,kind,replace(payload,?,?),at,status FROM saved", [recordTextHash(heldLine), recordTextHash("new")]);
  db.run("INSERT INTO candidates(id,project,kind,payload,at,status) VALUES ('anchor','proj','memory','{}',1,'pending')");
  const writer = new CaptureStore({ memoryDir: dir, project: "proj", now: () => NOW + 600_000 });
  try {
    writer.append({ agent: "claude", project: "proj", event: "Record", session: f.session, at: at(50), excerpt: "new" });
    expect(writer.rows().map(row => row.excerpt)).toEqual(["new"]);
  } finally { writer.close(); }
});

test("#1115: a failed reservation cannot throw after append or authorize Record deletion", () => {
  evictionClock();
  const dir = home(), f = heldFixture(dir, 50);
  setCandidateStatus(dir, f.id, "rejected");
  const writer = new CaptureStore({ memoryDir: dir, project: "proj", now: () => NOW });
  const db = new Database(join(writer.dir, "capture.db"));
  db.run("CREATE TRIGGER deny_cache BEFORE INSERT ON meta WHEN new.key='record-holds-v1' BEGIN SELECT RAISE(ABORT,'fixture'); END");
  db.close();
  let scans = 0;
  watchHoldQueries(() => scans++);
  try {
    expect(writer.append({ agent: "claude", project: "proj", event: "PostToolUse", at: at(50), excerpt: "other" })).toHaveProperty("id");
    expect(writer.rows().map(row => row.excerpt)).toEqual([heldLine]);
    expect(scans).toBe(0);
  } finally { writer.close(); }
});

test("#1115: a partial gc receipt keeps the known holds and marks the total unknown", async () => {
  evictionClock();
  const family = home(), base = join(family, "memory");
  mkdirSync(base);
  const f = heldFixture(base, 50);
  const writer = new CaptureStore({ memoryDir: base, project: "proj", now: () => f.queuedAt });
  try { writer.append({ project: "proj", agent: "claude", event: "PostToolUse", excerpt: "expired", at: at(50) }); }
  finally { writer.close(); }
  const later = join(writer.dir, "..", "ffffffffffffffff");
  mkdirSync(later);
  writeFileSync(join(later, "capture.db"), "not a database\n".repeat(64));
  const result = runGc(base, { now: () => NOW });
  expect(JSON.parse(JSON.stringify(result))).toMatchObject({ skipped: [], shards: [
    { key: "proj", expired: 1, held: 1, heldUnknown: true, remainingUnknown: true },
  ] });
  for (const text of [gcText(result), gcText(result, { columns: 160 })]) {
    expect(text.replace(/\s+/g, " ")).toContain("at least 1 held for pending candidates");
    expect(text).toContain("held count unknown");
    expect(text).toContain("amem gc --confirm");
    expect(text).not.toContain("Could not read the candidate store");
  }

  // The next run reaches the same bad database without committing a deletion.
  expect(runGc(base, { now: () => NOW })).toMatchObject({ shards: [], skipped: [{ key: "proj", reason: "unreadable" }] });

  // Replay the same partial receipt through the confirmed console action.
  const gc = await import("../src/memory/gc.ts"), { plugin } = await import("../src/ui/plugin.ts");
  const provider = await plugin.open({ home: family, log: () => {} });
  const run = spyOn(gc, "runGc").mockReturnValue(result);
  try {
    const preview = await provider.action({ action: "gc" }) as { fingerprint: string };
    expect(await provider.action({ action: "gc", confirmed: true, fingerprint: preview.fingerprint }))
      .toMatchObject({ ok: false, error: gcText(result) });
  } finally { run.mockRestore(); await provider.close(); }
});

for (const fault of ["projects", "hash", "machine", "child", "descriptor", "oversized", "directory", "wrong key"]) {
  test(`#1121 unsafe shard: ${fault} does not contribute rows or pass maintenance`, async () => {
    const dir = home(), base = join(dir, "memory");
    seed(dir, [{ event: "Record", daysAgo: 40 }]);
    const [shard] = catalog.walkShards(base);
    const projects = join(base, "projects"), root = join(projects, shard!.hash), file = join(root, "project.json");
    const raw = readFileSync(file, "utf8");
    if (fault === "wrong key") writeFileSync(file, JSON.stringify({ ...JSON.parse(raw), key: "other-private-key" }));
    else if (fault === "oversized") writeFileSync(file, raw.padEnd(4097));
    else if (fault === "directory") { rmSync(file); mkdirSync(file); }
    else {
      const target = ({ projects, hash: root, machine: join(root, "machine"), child: shard!.machineDirs[0]!, descriptor: file })[fault]!;
      fs.renameSync(target, join(dir, "outside"));
      symlinkSync(join(dir, "outside"), target);
    }
    expect(captureAgeOut(base, ["proj", "other-private-key"], NOW)).toBeUndefined();
    const keys = fault === "machine" || fault === "child" ? ["proj"] : [];
    expect(catalog.catalogKeys(base)).toEqual(keys);
    const projectsFound = catalog.scanCatalog(base);
    expect(projectsFound.map(row => row.key)).toEqual(keys);
    expect(projectsFound.some(row => row.captureRows > 0)).toBe(false);
    expect(searchAllProjects(base, "row", { includeCapture: true })).toMatchObject({ projects: keys, hits: [] });
    for (const dryRun of [true, false]) {
      const result = runGc(base, { dryRun, now: () => NOW });
      expect(result.skipped).toEqual([{ key: expect.any(String), reason: "unsafe shard", remedy: expect.stringContaining("amem gc --confirm") }]);
      expect(JSON.stringify(result)).not.toContain("other-private-key");
      expect(JSON.stringify(result)).not.toContain(dir);
    }
    const to = join(dir, "out.json");
    await expect(exportProject(base, "proj", { to, includeCapture: true })).rejects.toThrow();
    expect(existsSync(to)).toBe(false);
  });
}

test("#1121 a linked home works, missing or vanishing descriptors do not fail GC", () => {
  const dir = home(), base = join(dir, "memory"), link = join(dir, "linked");
  seed(dir, [{ event: "Record", daysAgo: 40 }]);
  symlinkSync(base, link);
  expect(captureAgeOut(link, ["proj"], NOW)?.authoredDueWithin7Days).toBe(1);
  const [shard] = catalog.walkShards(link);
  const file = join(base, "projects", shard!.hash, "project.json");
  const spy = spyOn(fs, "readFileSync").mockImplementation(((p: string, ...args: unknown[]) => {
    if (String(p).endsWith("/project.json")) rmSync(file, { force: true });
    return Reflect.apply(originalReadFileSync, fs, [p, ...args]);
  }) as typeof fs.readFileSync);
  try { expect(runGc(link, { now: () => NOW }).skipped).toEqual([]); } finally { spy.mockRestore(); }
  expect(existsSync(file)).toBe(false);
  expect(runGc(link, { now: () => NOW })).toMatchObject({ shards: [], skipped: [] });
});

test("#1121 legacy-only coercion agrees with window resolution", () => {
  const base = home(), file = join(base, "capture-config.json");
  for (const value of ["24", true, [24], { toString: null }]) {
    writeFileSync(file, JSON.stringify({ retention_days: value }));
    const days = typeof value === "object" ? undefined : Number(value);
    expect(readCaptureConfigFile(file).retentionDays).toBe(days);
    expect(shardWindowDays(join(base, "x"), base).authored).toBe(days ?? CAPTURE_DEFAULT_RETENTION_DAYS);
  }
});

function blockedRecordSweep(capMb?: number, now = () => NOW) {
  const dir = home(), base = join(dir, "memory");
  mkdirSync(base);
  heldFixture(base, 55); // id 1, its own timestamp for the bounded candidate lookup
  seed(dir, [
    { event: "Record", daysAgo: 49 }, // id 2, eligible, later than both expired controls
    { event: "Record", daysAgo: 35 }, // id 3, inside the window
    { event: "Record", daysAgo: 52 }, // id 4, above the watermark
    ...Array.from({ length: 1100 }, () => ({ event: "Recap", daysAgo: 60 })),
  ]);
  writeFileSync(join(base, "capture-config.json"), JSON.stringify({ retention_days: 45, tool_retention_days: 14, offload_hold: true }));
  const writer = new CaptureStore({ home: dir, project: "proj", capMb, now });
  const db = new Database(join(writer.dir, "capture.db"));
  cleanup.push(() => writer.close(), () => db.close());
  db.run("INSERT INTO meta(key,value) VALUES('offload-through-id','3')");
  const append = () => writer.append({ project: "proj", agent: "codex", event: "PostToolUse", excerpt: "fresh" });
  const records = () => db.query("SELECT id FROM rows WHERE event='Record' ORDER BY at,id").values().flat();
  return { append, records, db };
}

test("#1206 append ages an unheld Record past a blocked prefix and spares all three controls", () => {
  evictionClock();
  const { append, records, db } = blockedRecordSweep();
  expect(records()).toEqual([1, 4, 2, 3]);
  for (let i = 0; i < 8; i++) append();
  expect(records()).toEqual([1, 4, 3]);
  expect(db.query("SELECT count(*) FROM rows WHERE event='Recap'").values()).toEqual([[1100]]);
});

test("#1206 an unresolved hold protects every Record until the next sweep wraps", () => {
  evictionClock();
  let now = NOW;
  const { append, records, db } = blockedRecordSweep(undefined, () => now);
  // An unfinished reservation keeps heldRecords null for the ten-minute cooldown.
  db.run("INSERT INTO meta(key,value) VALUES('record-holds-v1',?)", [JSON.stringify({ attempt: now })]);
  const hint = () => db.query("SELECT value FROM meta WHERE key='age-sweep-v1'").get();
  append();
  expect(hint()).not.toBeNull();
  for (let i = 0; i < 10 && hint(); i++) append();
  expect(hint()).toBeNull();
  expect(records()).toEqual([1, 4, 2, 3]);
  now += 600_001;
  for (let i = 0; i < 8; i++) append();
  expect(records()).toEqual([1, 4, 3]);
});

test("#1206 over cap a blocked non-Record head keeps all four trim batches", () => {
  evictionClock();
  const { append, records, db } = blockedRecordSweep(0.001);
  append();
  expect(records()).toEqual([1, 4, 2, 3]);
  // IDs 5 through 1028 were the oldest 1024 rows. No hold reservation spent a batch.
  expect(db.query("SELECT min(id),max(id),count(*) FROM rows WHERE event='Recap'").values()).toEqual([[1029, 1104, 76]]);
  expect(db.query("SELECT value FROM meta WHERE key='offload-cap-loss'").get()).toEqual({ value: "1024" });
});

test("#1117 append reaches expired tools behind a retained prefix larger than four pages", () => {
  evictionClock();
  const dir = home();
  seed(dir, [...Array.from({ length: 1100 }, () => ({ event: "Record", daysAgo: 35 })),
    ...Array.from({ length: 1100 }, () => ({ event: "PostToolUse", daysAgo: 20 }))]);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => store.close());
  store.readPage({ project: "proj", query: "row", limit: 1 });
  const append = () => store.append({ project: "proj", agent: "codex", event: "PostToolUse", excerpt: "fresh" });
  append();
  expect(store.stats().rows).toBe(2201 - 1024);
  append();
  expect(store.stats().rows).toBe(1102);
  const db = new Database(join(store.dir, "capture.db"), { readonly: true });
  try {
    for (const table of ["fts", "mcp_fts"]) expect(db.query(`SELECT count(*) n FROM ${table} WHERE ${table} MATCH 'row'`).get()).toEqual({ n: 1100 });
    expect(db.query("SELECT sum(bytes) b FROM rows").get()).toEqual({ b: store.stats().bytes });
    expect(db.query("SELECT count(*) n FROM rows WHERE event='Record'").get()).toEqual({ n: 1100 });
  } finally { db.close(); }
});

test.each([false, true])("#1117 cap protects retained records from expired tools, offload hold %s", hold => {
  evictionClock();
  const dir = home();
  seed(dir, [{ event: "Record", daysAgo: 35 }, { event: "PostToolUse", daysAgo: 20 }]);
  const base = join(dir,"memory"), file = join(base,"capture-config.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), offload_hold: hold }));
  const probe = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  const capMb = (probe.stats().bytes - 1) / 1048576;
  probe.close();
  const store = new CaptureStore({ home: dir, project: "proj", capMb, now: () => NOW });
  cleanup.push(() => store.close());
  store.evict();
  expect(store.rows().map(r => r.event)).toEqual(["Record"]);
  if (hold) {
    const db = new Database(join(store.dir, "capture.db"), { readonly: true });
    try { expect(db.query("SELECT value FROM meta WHERE key='offload-cap-loss'").get()).toEqual({ value: "1" }); }
    finally { db.close(); }
  }
});

test.each([false, true])("#1117 legacy cap defers on append and GC converges across a retained prefix, hold %s", hold => {
  evictionClock();
  const dir = home(), base = join(dir, "memory");
  seed(dir, [...Array.from({ length: 1050 }, () => ({ event: "Record", daysAgo: 35 })), { event: "PostToolUse", daysAgo: 20 }]);
  const probe = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  const file = join(probe.dir, "capture.db");
  probe.close();
  const db = new Database(file);
  cleanup.push(() => db.close());
  db.run("DROP INDEX rows_tool_at");
  writeFileSync(join(base, "capture-config.json"), JSON.stringify({ cap_mb: 0.001, retention_days: 45, tool_retention_days: 14, offload_hold: hold }));
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  try {
    store.append({ project: "proj", agent: "codex", event: "PostToolUse", excerpt: "fresh" });
    expect(store.stats().rows).toBe(1052);
    expect(db.query("SELECT 1 FROM sqlite_schema WHERE name='rows_tool_at'").get()).toBeNull();
  } finally { store.close(); }
  db.run(`CREATE TRIGGER protect_prefix BEFORE DELETE ON rows WHEN OLD.event='Record'
    AND EXISTS(SELECT 1 FROM rows WHERE event='PostToolUse' AND at < '${at(14)}') BEGIN SELECT RAISE(ABORT, 'tool remains'); END`);
  expect(gcText(runGc(base, { dryRun: true, now: () => NOW }))).toContain("amem capture compact");
  const first = runGc(base, { now: () => NOW });
  expect(first.skipped).toEqual([]);
  expect(gcText(first)).toContain("amem capture compact");
  expect(db.query("SELECT 1 FROM rows WHERE event='PostToolUse' AND at < ?").get(at(14))).toBeNull();
  expect(runGc(base, { now: () => NOW, maxBatchesPerShard: 4 }).shards[0]?.remainingOverCap).toBe(false);
});

test("#1117 two writers, continuous watermark advances and backdated inserts cannot starve forward or head turns", () => {
  evictionClock();
  const dir = home(), base = join(dir, "memory");
  seed(dir, [{ event: "PostToolUse", daysAgo: 18 }, ...Array.from({ length: 1100 }, () => ({ event: "PostToolUse", daysAgo: 23 })),
    { event: "Record", daysAgo: 32 }]);
  writeFileSync(join(base, "capture-config.json"), JSON.stringify({ retention_days: 45, tool_retention_days: 14, offload_hold: true }));
  const open = () => new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  const a = open(), b = open(), db = new Database(join(a.dir, "capture.db"));
  cleanup.push(() => a.close(), () => b.close(), () => db.close());
  const mark = (n: number) => db.run("INSERT OR REPLACE INTO meta(key,value) VALUES('offload-through-id',?)", [String(n)]);
  expect(a.evict().expired).toBe(0);
  // Force exactly one page per turn by spending the deadline after selection.
  let elapsed = 0, pages = 0;
  restoreClock?.();
  const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
  restoreClock = () => clock.mockRestore();
  const original = Database.prototype.query;
  Database.prototype.query = function (this: Database, sql: string) {
    if (sql.includes("SELECT value FROM meta WHERE key=? AND length")) {
      pages++;
      elapsed += CAPTURE_EVICT_MAX_MS;
    }
    return original.call(this, sql);
  } as typeof original;
  try {
    for (let turn = 1; turn <= 14; turn++) {
      mark(turn);
      (turn % 2 ? a : b).append({ project: "proj", agent: "codex", event: "PostToolUse", at: at(24), excerpt: "backdated" });
      expect(pages).toBe(turn);
    }
  } finally { Database.prototype.query = original; }
  expect(db.query("SELECT 1 FROM rows WHERE id=1").get()).toBeNull();
  mark(2000);
  for (let i = 0; i < 6; i++) (i % 2 ? a : b).evict();
  expect(a.rows().map(row => row.event)).toEqual(["Record"]);
});

test("#1117 a second writer commits behind the sweep and cannot write during selection", () => {
  evictionClock();
  const dir = home();
  seed(dir, Array.from({ length: 300 }, () => ({ event: "PostToolUse", daysAgo: 20 })));
  const writer = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  const peer = new CaptureStore({ home: dir, project: "proj", retentionDays: 100000, now: () => NOW - 24 * DAY, busyTimeoutMs: 0 });
  cleanup.push(() => writer.close(), () => peer.close());
  const db = (writer as unknown as { db: Database }).db, other = (peer as unknown as { db: Database }).db;
  const query = db.query.bind(db);
  let locked = false, inserted = false;
  db.query = function (sql: string) {
    if (!locked && sql.includes("FROM rows INDEXED BY rows_tool_at") && db.inTransaction) {
      expect(() => other.run("BEGIN IMMEDIATE")).toThrow(/locked|busy/i);
      locked = true;
    } else if (locked && !inserted && !db.inTransaction && sql.startsWith("SELECT 1 FROM rows WHERE event NOT IN")) {
      inserted = true;
      peer.append({ project: "proj", agent: "codex", event: "PostToolUse", excerpt: "late", at: at(24) });
      peer.append({ project: "proj", agent: "codex", event: "Record", excerpt: "retain", at: at(33) });
    }
    return query(sql);
  } as typeof db.query;
  expect(writer.evict().expired).toBe(301);
  expect(inserted).toBe(true);
  expect(writer.rows().map(r => r.excerpt)).toEqual(["retain"]);
});

test("#1117 GC rechecks the tool head after the drain, before trimming an older Record", () => {
  evictionClock();
  const dir = home(), base = join(dir, "memory");
  seed(dir, [{ event: "Record", daysAgo: 35 }]);
  const peer = new CaptureStore({ home: dir, project: "proj", retentionDays: 100000, now: () => NOW - 24 * DAY });
  cleanup.push(() => peer.close());
  writeFileSync(join(base, "capture-config.json"), JSON.stringify({ cap_mb: peer.stats().bytes / 1048576, retention_days: 45, tool_retention_days: 14 }));
  const drain = CaptureStore.prototype[DRAIN_CAPTURE_TOOL_ROWS];
  CaptureStore.prototype[DRAIN_CAPTURE_TOOL_ROWS] = function () {
    const result = drain.call(this);
    peer.append({ project: "proj", agent: "codex", event: "PostToolUse", excerpt: "race", at: at(20) });
    return result;
  };
  try { expect(runGc(base, { now: () => NOW }).shards[0]?.remainingOverCap).toBe(false); }
  finally { CaptureStore.prototype[DRAIN_CAPTURE_TOOL_ROWS] = drain; }
  expect(peer.rows().map(r => r.event)).toEqual(["Record"]);
});

test("#1117 short tool page and cap trim share one four-page allowance", () => {
  evictionClock();
  const dir = home();
  seed(dir, [...Array.from({ length: 900 }, () => ({ event: "Record", daysAgo: 35 })), { event: "PostToolUse", daysAgo: 18 }]);
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW, capMb: 0.00001 });
  cleanup.push(() => store.close());
  expect(store.evict()).toEqual({ expired: 1, trimmed: 3 * 256 });
  expect(store.stats().rows).toBe(900 - 3 * 256);
});

test.each([false, true])("#1117 legacy over-cap append still ages expired Records before deferring retained trim, hold %s", hold => {
  evictionClock();
  const dir = home(), base = join(dir, "memory");
  seed(dir, [...Array.from({ length: 1050 }, () => ({ event: "Record", daysAgo: 50 })),
    ...Array.from({ length: 1050 }, () => ({ event: "Record", daysAgo: 35 }))]);
  const probe = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  const file = join(probe.dir, "capture.db");
  probe.close();
  const db = new Database(file);
  cleanup.push(() => db.close());
  db.run("DROP INDEX rows_tool_at");
  if (hold) db.run("INSERT INTO meta(key,value) VALUES('offload-through-id','1050')");
  writeFileSync(join(base, "capture-config.json"), JSON.stringify({ cap_mb: 0.001, retention_days: 45, tool_retention_days: 14, offload_hold: hold }));
  const writer = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => writer.close());
  const append = () => writer.append({ project: "proj", agent: "codex", event: "PostToolUse", excerpt: "fresh" });
  const count = (days: number) => db.query("SELECT count(*) n FROM rows WHERE at=?").get(at(days));
  append();
  expect(count(50)).toEqual({ n: 26 });
  append();
  expect(count(50)).toEqual({ n: 0 });
  expect(count(35)).toEqual({ n: 1050 });
  expect(db.query("SELECT 1 FROM sqlite_schema WHERE name='rows_tool_at'").get()).toBeNull();
});

test.each([false, true])("#1117 legacy over-cap prefix preserves candidate and retained Records ahead of an expired tool, hold %s", hold => {
  evictionClock();
  const dir = home(), base = join(dir, "memory");
  mkdirSync(base);
  heldFixture(base, 55);
  seed(dir, [
    ...Array.from({ length: 1050 }, () => ({ event: "Record", daysAgo: 50 })),
    ...Array.from({ length: 1050 }, () => ({ event: "Record", daysAgo: 35 })),
    { event: "PostToolUse", daysAgo: 20 },
  ]);
  const probe = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  const file = join(probe.dir, "capture.db");
  probe.close();
  const db = new Database(file);
  cleanup.push(() => db.close());
  db.run("DROP INDEX rows_tool_at");
  if (hold) db.run("INSERT INTO meta(key,value) VALUES('offload-through-id','1051')");
  writeFileSync(join(base, "capture-config.json"), JSON.stringify({ cap_mb: 0.001, retention_days: 45, tool_retention_days: 14, offload_hold: hold }));
  const writer = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  cleanup.push(() => writer.close());
  for (let i = 0; i < 6; i++) {
    writer.append({ project: "proj", agent: "codex", event: "PostToolUse", excerpt: "fresh" });
    expect(db.query("SELECT excerpt FROM rows WHERE id=1").get()).toEqual({ excerpt: heldLine });
    expect(db.query("SELECT count(*) n FROM rows WHERE at=?").get(at(35))).toEqual({ n: 1050 });
    expect(db.query("SELECT event FROM rows WHERE at=?").get(at(20))).toEqual({ event: "PostToolUse" });
  }
  expect(db.query("SELECT count(*) n FROM rows WHERE at=?").get(at(50))).toEqual({ n: 0 });
});

for (const event of ["Record", "PostToolUse"]) {
  test.each([false, true])(`#1117 indexed append at cap drains expired ${event} rows, hold %s`, hold => {
    evictionClock();
    const dir = home(), base = join(dir, "memory");
    mkdirSync(base);
    heldFixture(base, 55);
    const days = event === "Record" ? 50 : 20;
    seed(dir, [...Array.from({ length: 600 }, () => ({ event, daysAgo: days })), { event: "Record", daysAgo: 35 }]);
    const probe = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
    const file = join(probe.dir, "capture.db"), capMb = probe.stats().bytes / 1048576;
    probe.close();
    const db = new Database(file);
    cleanup.push(() => db.close());
    if (hold) db.run("INSERT INTO meta(key,value) VALUES('offload-through-id','601')");
    writeFileSync(join(base, "capture-config.json"), JSON.stringify({ cap_mb: capMb, retention_days: 45, tool_retention_days: 14, offload_hold: hold }));
    const writer = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
    cleanup.push(() => writer.close());
    for (let i = 0; i < 5; i++) {
      writer.append({ project: "proj", agent: "codex", event, excerpt: "row 0" });
      expect(db.query("SELECT excerpt FROM rows WHERE id=1").get()).toEqual({ excerpt: heldLine });
      expect(db.query("SELECT event FROM rows WHERE at=?").get(at(35))).toEqual({ event: "Record" });
    }
    expect(db.query("SELECT count(*) n FROM rows WHERE at=?").get(at(days))).toEqual({ n: 0 });
  });
}

test("#1117 GC compact guidance covers affected projects on their owning machines", () => {
  const shard = { expired: 0, trimmed: 0, batches: 1, remainingOverCap: true };
  const result: GcResult = { dryRun: false, skipped: [], shards: [
    { ...shard, key: "other-project", needsToolIndex: true },
    { ...shard, key: "current-project" },
  ] };
  for (const out of [gcText(result), gcText(result, { columns: 80 })]) {
    const flat = out.replace(/\s+/g, " ");
    expect(flat).toContain("amem capture compact --all");
    expect(flat).toContain("on each affected machine");
    expect(flat).toContain("Missing tool index: other-project.");
  }
});

/** #1121: runs `act`; right after the nth read of the home capture file, `swap` replaces it. */
async function swapDuringRead<T>(nth: number, swap: () => void, act: () => T | Promise<T>): Promise<T> {
  let reads = 0;
  const spy = spyOn(fs, "readFileSync").mockImplementation(((path: fs.PathOrFileDescriptor, options?: unknown) => {
    const value = (originalReadFileSync as (p: fs.PathOrFileDescriptor, o?: unknown) => string | Buffer)(path, options);
    if (String(path).endsWith(`${sep}memory${sep}capture-config.json`) && ++reads === nth) swap();
    return value;
  }) as typeof fs.readFileSync);
  try { return await act(); } finally { spy.mockRestore(); expect(reads).toBeGreaterThanOrEqual(nth); }
}

test("#1121 the status age-out takes both windows from one read of the config", async () => {
  const dir = home(), base = join(dir, "memory"), file = join(base, "capture-config.json");
  seed(dir, [{ event: "Record", daysAgo: 1 }]);
  const before = JSON.stringify({ cap_mb: 512, retention_days: 45, tool_retention_days: 14 });
  writeFileSync(file, before);
  const swapped = await swapDuringRead(1, () => originalWriteFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 100 })),
    () => captureAgeOut(base, ["proj"], NOW));
  expect(swapped).toMatchObject({ authoredDays: 45, toolDays: 14 });   // a mixed pair read 45 and 45
  expect(captureAgeOut(base, ["proj"], NOW)).toMatchObject({ authoredDays: 100, toolDays: 100 });
});

/** 300 matching rows 20 days old behind a 40-day tool window. `screen` sees each capture row; the first 250 are refused, so a read needs two pages. */
function pagedMcp(screen: (nth: number) => void | Promise<void>) {
  const dir = home(), base = join(dir, "memory"), file = join(base, "capture-config.json");
  mkdirSync(base, { recursive: true });
  const windows = (tool: number) => originalWriteFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 45, tool_retention_days: tool }) + "\n");
  windows(40);
  const writer = new CaptureStore({ home: dir, project: "proj" }), then = Date.now() - 20 * DAY;
  for (let i = 0; i < 300; i++) writer.append({ project: "proj", agent: "codex", event: "PostToolUse", excerpt: `needle row ${i}`, at: new Date(then + i).toISOString() });
  writer.close();
  let nth = 0;
  const mcp = createMemoryMcp({ cwd: dir, base, project: "proj", allowUnadmittedProject: true, policy: { host: { screen: async (value: unknown) => {
    const row = value as { event?: unknown; excerpt?: unknown } | null;
    if (row?.event !== "PostToolUse" || typeof row.excerpt !== "string") return true;
    const mine = ++nth; await screen(mine); return mine > 250;
  } } } });
  cleanup.push(() => mcp.close());
  return { mcp, windows, restart: () => { nth = 0; } };
}
const captureCount = (value: unknown): number => (JSON.stringify(value).match(/needle row/g) ?? []).length;

for (const tool of ["amem_timeline", "amem_search"] as const) test(`#1121 ${tool} reads every page with the windows its request started with`, async () => {
  let swap = false;
  const f = pagedMcp(nth => { if (swap && nth === 5) f.windows(7); });
  const read = () => tool === "amem_search" ? f.mcp.tools[tool]({ query: "needle", limit: 50 }) : f.mcp.tools[tool]({ limit: 100, expand: true });
  const unchanged = captureCount(await read());
  expect(unchanged).toBeGreaterThan(0);
  f.restart(); swap = true;
  expect(captureCount(await read())).toBe(unchanged);
  f.restart(); swap = false;
  expect(captureCount(await read())).toBe(0);   // the next request uses the new 7-day window
});

test("#1121 a timeline reads its anchor and its rows with one window", async () => {
  const dir = home(), base = join(dir, "memory"), file = join(base, "capture-config.json");
  mkdirSync(base, { recursive: true });
  const windows = (tool: number) => originalWriteFileSync(file, JSON.stringify({ cap_mb: 512, retention_days: 45, tool_retention_days: tool }) + "\n");
  windows(40);
  const writer = new CaptureStore({ home: dir, project: "proj" });
  const added = writer.append({ project: "proj", agent: "codex", event: "PostToolUse", excerpt: "needle row", at: new Date(Date.now() - 20 * DAY).toISOString() }) as { id: number };
  writer.close();
  let swapped = false;
  const mcp = createMemoryMcp({ cwd: dir, base, project: "proj", allowUnadmittedProject: true, policy: { host: { screen: async (value: unknown) => {
    if (!swapped && (value as { event?: unknown } | null)?.event === "PostToolUse") { swapped = true; windows(7); }
    return true;
  } } } });
  try {
    expect(captureCount(await mcp.tools.amem_timeline({ id: `capture:${added.id}`, limit: 10, expand: true }))).toBe(1);
    expect(swapped).toBe(true);
  } finally { mcp.close(); }
});

test("#1121 a request keeps its store open while another one reopens it; the replaced store closes with its last request", async () => {
  let release!: () => void, reached!: () => void;
  const held = new Promise<void>(done => { release = done; }), waiting = new Promise<void>(done => { reached = done; });
  let hold = false;
  const f = pagedMcp(async nth => { if (hold && nth === 5) { hold = false; reached(); await held; } });
  await f.mcp.tools.amem_timeline({ limit: 1, expand: true });
  const close = spyOn(CaptureStore.prototype, "close");
  try {
    f.restart(); hold = true;
    const first = f.mcp.tools.amem_timeline({ limit: 100, expand: true });
    await waiting;
    f.windows(7);
    expect(captureCount(await f.mcp.tools.amem_timeline({ limit: 100, expand: true }))).toBe(0);   // reopened under the 7-day window
    const during = close.mock.calls.length;
    release();
    expect(captureCount(await first)).toBe(50);
    expect(close.mock.calls.length).toBe(during + 1);
  } finally { release(); close.mockRestore(); }
});

for (const how of ["fails", "is cut off by a server close"] as const) test(`#1121 a request that ${how} releases the store it holds`, async () => {
  let release!: () => void, reached!: () => void;
  const held = new Promise<void>(done => { release = done; }), waiting = new Promise<void>(done => { reached = done; });
  let armed = false, failing = false;
  const f = pagedMcp(async nth => { if (!armed || nth !== 5) return; armed = false; reached(); await held; failing = how === "fails"; });
  await f.mcp.tools.amem_timeline({ limit: 1, expand: true });
  await f.mcp.tools.amem_timeline({ limit: 1, expand: true });   // now the cached store is reusable
  const open = new Set<CaptureStore>(), originalPage = CaptureStore.prototype.readPage, originalClose = CaptureStore.prototype.close;
  const page = spyOn(CaptureStore.prototype, "readPage").mockImplementation(function (this: CaptureStore, ...args) { open.add(this); if (failing) throw new Error("capture page failed"); return originalPage.apply(this, args); });
  const close = spyOn(CaptureStore.prototype, "close").mockImplementation(function (this: CaptureStore) { open.delete(this); originalClose.call(this); });
  try {
    f.restart(); armed = true;
    const first = Promise.resolve(f.mcp.tools.amem_timeline({ limit: 100, expand: true })).then(() => "answered", () => "refused");
    await waiting;
    f.windows(7);
    await f.mcp.tools.amem_timeline({ limit: 1, expand: true });
    expect(open.size).toBe(2);   // the held store and the reopened one
    if (how !== "fails") { f.mcp.close(); expect(open.size).toBe(0); }
    release();
    expect(await first).toBe("refused");
    expect(open.size).toBe(how === "fails" ? 1 : 0);
  } finally { release(); page.mockRestore(); close.mockRestore(); }
});
