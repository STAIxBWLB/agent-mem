import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPTURE_DEFAULT_RETENTION_DAYS, CaptureStore, writeCaptureConfigFile, readCaptureConfigFile } from "../src/memory/capture.ts";
import { CAPTURE_AUTHORED_FLOOR_DAYS, CAPTURE_DEFAULT_TOOL_RETENTION_DAYS, readToolRetentionFile, writeToolRetentionFile } from "../src/memory/capture-windows.ts";
import { captureAgeOut } from "../src/memory/capture-age-out.ts";
import { planGc } from "../src/memory/gc.ts";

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
  expect(readToolRetentionFile(file)).toBe(60);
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
