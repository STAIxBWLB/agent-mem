import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advisorSettings } from "../src/memory/capacity-settings.ts";
import { applySplit, previewSplit } from "../src/memory/capacity-split.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { authoredCeilingDays } from "../src/memory/idle-windows.ts";
import { readSettingValues } from "../src/memory/settings-file.ts";
import { previewSettingUpdate, settingsReport } from "../src/memory/settings.ts";

// #1129 T11 review: what the settings commands show and what a split writes are the values the advisor applies.
const DAY = 24 * 3600_000, homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
function world() {
  const home = mkdtempSync(join(tmpdir(), "amem-capacity-effective-")), base = join(home, "memory");
  homes.push(home); mkdirSync(base, { mode: 0o700 });
  return { home, base, set: (values: object) => writeFileSync(join(base, "settings.json"), JSON.stringify(values)) };
}
const short = { "candidates.age_days": 6, "candidates.due_days": 3, "candidates.shown_grace_days": 3 }, long = { "candidates.age_days": 60, "capture.retention_days": 67 };

test("a split under a low ceiling: preview and confirm agree for a shard captured now, an idle one and one with no known capture", () => {
  const now = Date.now(), w = world();
  for (const [project, days] of [["github.com/o/now", 0], ["github.com/o/idle", 5], ["github.com/o/none", null]] as const) {
    const store = new CaptureStore({ home: w.home, project, now: () => now });
    if (days !== null) store.append({ project, agent: "kimi", event: "PostToolUse", excerpt: "row", at: new Date(now - days * DAY).toISOString() });
    store.close();
  }
  w.set({ ...short, "capacity.retention_ceiling_days": 10 });
  const windows = Object.fromEntries(previewSplit(w.base, { now: () => now }).split.map(row => [row.key, [row.target.retentionDays, row.target.toolRetentionDays]]));
  expect(windows).toEqual({ "github.com/o/now": [10, 10], "github.com/o/idle": [15, 15], "github.com/o/none": [9, 9] });
  const written = applySplit(w.base, { now: () => now }).written.map(row => [row.key, [row.retention_days, row.tool_retention_days]]);
  expect(Object.fromEntries(written)).toEqual(windows);
});

test("config show and the advisor agree on every capacity setting", () => {
  const w = world(), applied = (values: ReturnType<typeof advisorSettings>) => ({
    "capacity.disk_share": values.diskShare, "capacity.growth_days": values.growthDays, "capacity.hook_rss_mb": values.hookRssMb, "capacity.hook_p95_ms": values.hookP95Ms,
    "capacity.retention_ceiling_days": authoredCeilingDays(values.floorDays, values.ceilingDays), "capacity.split_retention_floor_days": values.splitFloorDays,
    "capacity.activity_half_life_days": values.activityHalfLifeDays, "capacity.activity_floor": values.activityFloor, "capacity.split_horizon_days": values.horizonDays,
  });
  for (const body of [{}, short, long, { "capacity.retention_ceiling_days": 5, "capacity.split_retention_floor_days": 10 },
    { ...long, "capacity.retention_ceiling_days": 50, "capacity.split_retention_floor_days": 60 },
    { "capacity.retention_ceiling_days": 90, "capacity.split_retention_floor_days": 80, "capacity.disk_share": 0.1, "capacity.growth_days": 3, "capacity.hook_rss_mb": 9,
      "capacity.hook_p95_ms": 8, "capacity.activity_half_life_days": 7, "capacity.activity_floor": 0, "capacity.split_horizon_days": 6 }]) {
    w.set(body);
    const shown = settingsReport({ base: w.base }).settings.filter(row => row.key.startsWith("capacity.")).map(row => [row.key, row.value]);
    expect(Object.fromEntries(shown), JSON.stringify(body)).toEqual(applied(advisorSettings(readSettingValues(w.base))));
  }
});

test("a ceiling or split floor below the candidate floor shows that floor and its source, in config show and the config set preview", () => {
  const w = world();
  for (const key of ["capacity.retention_ceiling_days", "capacity.split_retention_floor_days"]) {
    w.set({});
    expect(previewSettingUpdate({ base: w.base }, key, "10")).toMatchObject({ value: 10, proposed: { value: 37, source: "built-in" } });
    w.set({ ...long, [key]: 10 });
    expect(settingsReport({ base: w.base }).settings.find(row => row.key === key)).toMatchObject({ value: 67, source: "home" });
  }
});
