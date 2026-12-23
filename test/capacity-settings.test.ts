import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capacityReport, capacitySplit, type MetricSample, type SplitInput } from "../src/memory/capacity.ts";
import { applySplit, previewSplit } from "../src/memory/capacity-split.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { splitWindowBounds } from "../src/memory/idle-windows.ts";
import { shardMachineDir } from "../src/memory/shard.ts";
import { machineId } from "../src/memory/store.ts";

const MB = 1048576, DAY = 24 * 3600_000, NOW = Date.parse("2026-10-17T00:00:00.000Z"), A = "github.com/o/a", B = "github.com/o/b";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function world(now = NOW) {
  const dir = mkdtempSync(join(tmpdir(), "amem-capacity-settings-")); dirs.push(dir);
  const seed = (project: string, days: number, rows: number) => {
    const store = new CaptureStore({ home: dir, project, retentionDays: 3650, capMb: 1000, now: () => now });
    for (let i = 0; i < rows; i++) store.append({ project, agent: "kimi", event: "PostToolUse", excerpt: `row ${i} ${"x".repeat(500)}`, at: new Date(now - days * DAY).toISOString() });
    store.close();
  };
  seed(A, 1, 40); seed(B, 20, 10);
  const base = join(dir, "memory");
  return { base, set: (values: object) => writeFileSync(join(base, "settings.json"), JSON.stringify(values)) };
}
const report = (base: string, metrics: MetricSample[] = []) => capacityReport({ memoryDir: base, now: () => NOW,
  inject: { disk: { freeBytes: 500 * 1024 * MB, totalBytes: 1024 * 1024 * MB }, memoryPressure: null, metrics } });
const hook = (wallMs: number, rssMB: number): MetricSample[] => [{ at: new Date(NOW).toISOString(), kind: "hook", wallMs, rssMB }];

test("each capacity setting reaches the report", () => {
  const w = world(), before = report(w.base), cap = (key: string, r = report(w.base)) => r.split.find(row => row.key === key)!;
  w.set({ "capacity.disk_share": 0.01 });
  expect(report(w.base)).toMatchObject({ diskShare: 0.01, proposal: { capMb: Math.floor(before.proposal.capMb / 2) } });
  expect(capacityReport({ memoryDir: w.base, diskShare: 0.04 }).diskShare).toBe(0.04);
  w.set({ "capacity.growth_days": 30 });
  expect(before.capture.rowsPerDay).toBeCloseTo(40 / 7); expect(report(w.base).capture.rowsPerDay).toBeCloseTo(50 / 30);
  w.set({ "capacity.hook_rss_mb": 50 });
  expect(report(w.base, hook(10, 60)).proposal.reasons.performance).toEqual(["r2-hook-cost"]);
  w.set({ "capacity.hook_p95_ms": 50 });
  expect(report(w.base, hook(60, 10)).proposal.reasons.performance).toEqual(["r2-hook-cost"]);
  w.set({}); expect(report(w.base, hook(60, 60)).proposal.reasons.performance).toEqual([]);
  w.set({ "capacity.retention_ceiling_days": 90 });
  expect(report(w.base).proposal.retentionDays).toBe(90); expect(cap(A).retentionDays).toBeGreaterThan(cap(A, before).retentionDays);
  w.set({ "capacity.activity_half_life_days": 100 }); expect(cap(B).capMb).toBeGreaterThan(cap(B, before).capMb);
  w.set({ "capacity.activity_floor": 1 }); expect(cap(B).capMb).toBeGreaterThan(cap(B, before).capMb);
  w.set({ "capacity.split_horizon_days": 90 }); expect(cap(A).reason).toContain("headroom for 90 days");
  w.set({ "capacity.split_retention_floor_days": 45 });
  expect(cap(A).retentionDays).toBe(45); expect(report(w.base).proposal.retentionDays).toBe(before.proposal.retentionDays);
  w.set({ "capacity.split_retention_floor_days": 10 });
  expect(report(w.base).split).toEqual(before.split); expect(report(w.base).proposal.reason).toContain("splits keep the 37-day floor");
});

test("an out-of-range value is refused with its key and range, and project_days is gone", () => {
  const w = world();
  w.set({ "capacity.project_days": 30 });
  expect(() => report(w.base)).not.toThrow();
  for (const [key, value, range] of [["capacity.retention_ceiling_days", 366, "1 to 365"], ["capacity.hook_rss_mb", 151, "1 to 150"], ["capacity.hook_p95_ms", 151, "1 to 150"],
    ["capacity.growth_days", 0, "1 to 365"], ["capacity.activity_floor", 2, "0 to 1"]] as const) {
    w.set({ [key]: value });
    let message = ""; try { report(w.base); } catch (error) { message = (error as Error).message; }
    expect(message).toContain(key); expect(message).toContain(range);
  }
});

test("a low ceiling never takes a window below the candidate floor or idle protection", () => {
  const w = world(); w.set({ "capacity.retention_ceiling_days": 5 });
  const low = report(w.base);
  expect(low.proposal).toMatchObject({ retentionDays: 37, toolRetentionDays: 14 });
  expect(low.split.map(row => [row.retentionDays, row.toolRetentionDays])).toEqual([[38, 15], [57, 34]]);
  // A short candidate floor lets the ceiling go under 14 days: the tool window follows it down.
  w.set({ "capacity.retention_ceiling_days": 10, "candidates.age_days": 6, "candidates.due_days": 3, "candidates.shown_grace_days": 3 });
  expect(report(w.base).proposal).toMatchObject({ retentionDays: 10, toolRetentionDays: 10 });
  // A split follows it too: 1 and 20 idle days are the only excess over the 10-day ceiling, and confirm accepts those windows.
  expect(report(w.base).split.map(row => [row.retentionDays, row.toolRetentionDays])).toEqual([[11, 11], [30, 30]]);
  const at = (days: number | null) => capacitySplit({ budgetBytes: 100 * MB, now: NOW, authoredFloorDays: 9, ceilingDays: 10,
    shards: [{ key: "s", useBytes: MB, growthBytesPerDay: 0, lastAt: days === null ? null : new Date(NOW - days * DAY).toISOString() }] })[0]!;
  expect(at(0)).toMatchObject({ retentionDays: 10, toolRetentionDays: 10 });
  expect(at(5)).toMatchObject({ retentionDays: 15, toolRetentionDays: 15 });
  expect(splitWindowBounds(undefined, 9, 10, 9)).toMatchObject({ maxAuthored: 10, maxTool: 10 });
  expect(at(null)).toMatchObject({ retentionDays: 9, toolRetentionDays: 9 });
  previewSplit(w.base, { now: () => NOW });
  expect(applySplit(w.base, { now: () => NOW }).written.map(row => [row.retention_days, row.tool_retention_days])).toEqual([[11, 11], [30, 30]]);
  // Idle time adds to the candidate floor, not to a raised split floor, so the split floor cannot lift the ceiling.
  expect(splitWindowBounds(5, 37, 45, 45)).toMatchObject({ minAuthored: 45, maxAuthored: 45 });
  expect(splitWindowBounds(20, 37, 45, 45)).toMatchObject({ minAuthored: 57, minTool: 34 });
});

test("capacitySplit refuses non-finite settings, and a zero activity floor still splits long-idle shards", () => {
  const shards: SplitInput["shards"] = [1, 2].map(i => ({ key: `s${i}`, useBytes: MB, growthBytesPerDay: 0, lastAt: new Date(NOW - 3000 * DAY).toISOString() }));
  for (const key of ["authoredFloorDays", "splitFloorDays", "ceilingDays", "activityHalfLifeDays", "activityFloor", "horizonDays"] as const)
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) expect(() => capacitySplit({ budgetBytes: 100 * MB, shards, now: NOW, [key]: bad }), `${key} ${bad}`).toThrow(/must be a finite number/);
  expect(() => capacitySplit({ budgetBytes: 100 * MB, shards, now: NOW, splitFloorDays: 46 })).toThrow(/at most 45 days/);
  for (const budget of [100, 2, 3]) {
    const caps = capacitySplit({ budgetBytes: budget * MB, shards, now: NOW, activityFloor: 0, activityHalfLifeDays: 1 }).map(row => row.capMb);
    expect(caps.every(cap => Number.isInteger(cap) && cap >= 1)).toBe(true); expect(caps[0]! + caps[1]!).toBeLessThanOrEqual(budget);
  }
});

test("a ceiling lowered between split preview and confirm refuses with every config byte unchanged", () => {
  const now = Date.now(), w = world(now), files = [A, B].map(key => join(shardMachineDir(w.base, key, machineId(w.base).id), "config.json"));
  const bytes = () => files.map(file => { try { return readFileSync(file, "utf8"); } catch { return null; } });
  w.set({ "capacity.retention_ceiling_days": 200 });
  expect(previewSplit(w.base, { now: () => now }).split[0]!.target.retentionDays).toBeGreaterThan(100);
  const before = bytes();
  w.set({ "capacity.retention_ceiling_days": 45 });
  expect(() => applySplit(w.base, { now: () => now })).toThrow(/now allows at most 45 authored/);
  expect(bytes()).toEqual(before);
});
