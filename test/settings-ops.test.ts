import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureStore } from "../src/memory/capture.ts";
import { MemoryConfigError } from "../src/memory/config.ts";
import { doctorReport, sweepStaleScratch } from "../src/memory/doctor.ts";
import { retireEmptyShards } from "../src/memory/empty-shards.ts";
import { hookSettings } from "../src/memory/lazy-module.ts";
import { lifecyclePath, listLifecycle } from "../src/memory/lifecycle-log.ts";
import { appendMetrics, metricsPath, readMetrics, type MetricSample } from "../src/memory/metrics.ts";
import { realPath } from "../src/memory/platform.ts";
import { appendRecordVariant, RECORD_VARIANTS_FILE } from "../src/memory/record-variant-log.ts";
import { machineSettings } from "../src/memory/settings-file.ts";
import { resolveSetting } from "../src/memory/settings.ts";
import { shardDir, shardKeyHash } from "../src/memory/shard.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { nextSyncAt, readSyncState, recordSyncAttempt, syncDue, usableState } from "../src/memory/sync-cadence.ts";

// #1129 T7: logs, housekeeping, sync cadence and doctor thresholds read the settings file. Temporary homes only.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, KIB = 1024, NOW = Date.parse("2026-12-20T00:00:00.000Z");
function home(values?: Record<string, unknown>): string {
  const base = realPath(mkdtempSync(join(tmpdir(), "amem-t7-"))); roots.push(base);
  if (values) set(base, values);
  return base;
}
const set = (base: string, values: Record<string, unknown>) => writeFileSync(join(base, "settings.json"), JSON.stringify(values));
/** The refusal names the key and its range, for the resolver and for the reader a command uses. */
function refused(key: string, value: number, range: string) {
  const base = home({ [key]: value });
  for (const read of [() => resolveSetting(key, { base }), () => machineSettings(base)]) {
    expect(read).toThrow(MemoryConfigError);
    expect(read).toThrow(`${key} is ${value}; allowed: a whole number from ${range}`);
  }
}

test("logs: a configured metrics bound trims sooner and the kept text fits inside it", () => {
  const fill = (base: string) => { for (let n = 0; n < 150; n++) appendMetrics(base, [{ at: new Date(NOW + n).toISOString(), kind: "hook", wallMs: n, workReason: "x".repeat(200) } as MetricSample]); };
  const plain = home(), small = home({ "metrics.max_bytes": 16 * KIB });
  fill(plain); fill(small);
  expect(readMetrics(plain)).toHaveLength(150);
  expect(statSync(metricsPath(small)).size).toBeLessThanOrEqual(16 * KIB);
  expect(readMetrics(small).at(-1)!.wallMs).toBe(149); // the newest sample survives
  refused("metrics.max_bytes", 1, "16384 to 67108864");
});

test("logs: the Record variant journal uses the configured bound and age", () => {
  const sample = { at: new Date(NOW).toISOString(), kind: "hook" as const, recordVariant: "b" as const, recordSessions: 1 };
  const rows = (base: string) => readFileSync(join(base, RECORD_VARIANTS_FILE), "utf8").trim().split("\n").length;
  const plain = home(), aged = home({ "record_variants.days": 2 });
  for (const base of [plain, aged]) { appendRecordVariant(base, "Stop", sample, NOW - 4 * DAY); appendRecordVariant(base, "Stop", sample, NOW); }
  expect(rows(plain)).toBe(2); expect(rows(aged)).toBe(1);
  const capped = home({ "record_variants.max_bytes": 64 * KIB }), file = join(capped, RECORD_VARIANTS_FILE);
  const line = JSON.stringify({ at: new Date(NOW).toISOString(), event: "Stop", variant: "a", recordTurns: 1 }) + "\n";
  writeFileSync(file, line.repeat(Math.ceil(64 * KIB / line.length)), { mode: 0o600 });
  appendRecordVariant(capped, "Stop", sample, NOW);
  expect(statSync(file).size).toBeLessThanOrEqual(48 * KIB);
  refused("record_variants.max_bytes", 1, "65536 to 1073741824");
  refused("record_variants.days", 0, "1 to 3650");
});

test("logs: the lifecycle log is refused above the configured bound, never read in part", () => {
  const base = home();
  writeFileSync(lifecyclePath(base), "x".repeat(70 * KIB) + "\n");
  expect(listLifecycle(base)).toEqual([]);
  set(base, { "lifecycle_log.max_bytes": 64 * KIB });
  expect(() => listLifecycle(base)).toThrow("larger than its read bound");
  refused("lifecycle_log.max_bytes", 1, "65536 to 1073741824");
});

test("hook-path readers use the built-in when the settings file is invalid, for every key in it", () => {
  const setting = hookSettings(home({ "metrics.max_bytes": 16 * KIB, "record_variants.days": 0 }));
  expect(setting("metrics.max_bytes", 7)).toBe(7);
  expect(hookSettings(home())("metrics.max_bytes", 7)).toBe(7);
});

test("housekeeping: the empty-shard idle window and tombstone grace are configurable; an invalid file refuses before any effect", () => {
  const base = home(), key = "launch@0000aaaa";
  new CaptureStore({ memoryDir: base, project: key }).close();
  const later = (ms: number) => ({ now: () => Date.now() + ms });
  expect(retireEmptyShards(base, later(2 * HOUR)).candidates).toEqual([]);
  set(base, { "empty_shards.idle_ms": HOUR, "empty_shards.retired_grace_ms": HOUR });
  expect(retireEmptyShards(base, later(2 * HOUR))).toMatchObject({ idleHours: 1, candidates: [{ hash: shardKeyHash(key) }] });
  set(base, { "empty_shards.idle_ms": 1 });
  expect(() => retireEmptyShards(base, { ...later(2 * HOUR), confirm: true })).toThrow("empty_shards.idle_ms is 1; allowed: a whole number from 60000");
  expect(existsSync(shardDir(base, key))).toBe(true);
  set(base, { "empty_shards.idle_ms": HOUR, "empty_shards.retired_grace_ms": HOUR });
  expect(retireEmptyShards(base, { ...later(2 * HOUR), confirm: true }).retired).toHaveLength(1);
  expect(retireEmptyShards(base, { ...later(2 * HOUR + 30 * MIN), confirm: true }).removed).toEqual([]); // past the 10 min built-in
  expect(retireEmptyShards(base, { ...later(3 * HOUR + MIN), confirm: true }).removed).toHaveLength(1);
  refused("empty_shards.retired_grace_ms", 1, "60000 to 604800000");
});

test("housekeeping: an unowned doctor scratch directory goes after the configured age", () => {
  const tmp = home(), dir = join(tmp, "amem-doctor-AbC123"), now = Date.now();
  mkdirSync(dir); utimesSync(dir, new Date(now - 2 * HOUR), new Date(now - 2 * HOUR));
  expect(sweepStaleScratch(tmp, () => true, now)).toBe(0);
  expect(sweepStaleScratch(tmp, () => true, now, undefined, machineSettings(home({ "doctor.old_scratch_age_ms": HOUR })))).toBe(1);
  expect(readdirSync(tmp)).toEqual([]);
  refused("doctor.old_scratch_age_ms", 1, "3600000 to 31536000000");
});

test("sync cadence: interval, backoff and failure cap come from the home the state was read from", () => {
  const base = home({ "sync.interval_ms": 5 * MIN, "sync.backoff_base_ms": 2 * MIN, "sync.backoff_cap_ms": 3 * MIN, "sync.max_failures": 2 });
  recordSyncAttempt(base, true, NOW);
  const ok = usableState(readSyncState(base), NOW + MIN);
  expect(nextSyncAt(ok)).toBe(NOW + 5 * MIN);
  expect([syncDue(ok, NOW + 5 * MIN - 1), syncDue(ok, NOW + 5 * MIN)]).toEqual([false, true]);
  expect(nextSyncAt(recordSyncAttempt(base, false, NOW))).toBe(NOW + 2 * MIN);
  for (let n = 0; n < 3; n++) recordSyncAttempt(base, false, NOW);
  expect(readSyncState(base).failures).toBe(2);
  expect(nextSyncAt(readSyncState(base))).toBe(NOW + 3 * MIN);
  expect(Object.keys(JSON.parse(readFileSync(join(base, "sync-state.json"), "utf8"))).sort()).toEqual(["failures", "lastAttemptAt", "lastOkAt"]);
  const plain = home(); recordSyncAttempt(plain, true, NOW);
  expect(nextSyncAt(readSyncState(plain))).toBe(NOW + HOUR);
});

test("sync cadence: an invalid settings file refuses the schedule, while reading and stamping the state still work", () => {
  const base = home({ "sync.interval_ms": 1 });
  recordSyncAttempt(base, true, NOW);
  const state = readSyncState(base);
  expect(state).toEqual({ lastAttemptAt: new Date(NOW).toISOString(), lastOkAt: new Date(NOW).toISOString(), failures: 0 });
  expect(() => syncDue(state, NOW)).toThrow("sync.interval_ms is 1; allowed: a whole number from 60000 to 604800000");
  refused("sync.backoff_base_ms", 1, "60000 to 86400000"); refused("sync.backoff_cap_ms", 1, "60000 to 2592000000"); refused("sync.max_failures", 0, "1 to 1000");
});

test("doctor: stale thresholds and the session coverage window are configurable; an invalid file refuses the report", async () => {
  const base = home(), memory = join(base, "memory"), cwd = join(base, "repo"), project = "work@0000bbbb", now = Date.now();
  mkdirSync(memory); mkdirSync(cwd); mkdirSync(join(memory, ".git")); writeFileSync(join(memory, ".git", "config"), '[remote "origin"]\n\turl = redacted\n');
  const capture = new CaptureStore({ memoryDir: memory, project, now: () => now - 2 * DAY });
  try { capture.append({ project, agent: "codex", event: "PostToolUse", excerpt: "x", paths: [] }); } finally { capture.close(); }
  recordSyncAttempt(memory, true, now - 2 * DAY);
  const report = async () => {
    const { sections } = await doctorReport({ home: memory, homeSource: "test", cwd, project, aliases: [], now, env: { HOME: base }, openCurated: at => new MemoryStore({ memoryDir: at, deferPromotions: true }) }) as any;
    return { capture: sections.capture.clis.codex.capture, sync: sections.cadence.status, days: sections.sessionCoverage.windowDays };
  };
  expect(await report()).toEqual({ capture: "fresh", sync: "ok", days: 30 });
  set(memory, { "doctor.capture_stale_ms": DAY, "doctor.sync_stale_ms": DAY, "doctor.session_coverage_days": 10 });
  expect(await report()).toEqual({ capture: "stale", sync: "attention", days: 10 });
  // bugs:sync-failure-cap-hides-doctor-attention: a cap below three still reports a sync that keeps failing.
  set(memory, { "sync.max_failures": 2 });
  recordSyncAttempt(memory, true, now - HOUR); recordSyncAttempt(memory, false, now - HOUR);
  expect((await report()).sync).toBe("ok");
  for (let n = 0; n < 3; n++) recordSyncAttempt(memory, false, now - HOUR);
  expect(readSyncState(memory).failures).toBe(2); expect((await report()).sync).toBe("attention");
  set(memory, { "doctor.capture_stale_ms": 1 });
  await expect(report()).rejects.toThrow("doctor.capture_stale_ms is 1; allowed: a whole number from 3600000");
  refused("doctor.sync_stale_ms", 1, "3600000 to 31536000000"); refused("doctor.session_coverage_days", 0, "1 to 365");
}, 60_000);
