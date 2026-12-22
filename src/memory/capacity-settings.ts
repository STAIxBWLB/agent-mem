import { ACTIVITY_FLOOR, ACTIVITY_HALF_LIFE_DAYS, DEFAULT_DISK_SHARE, GROWTH_DAYS, HOOK_PRESSURE_WALL_MS, HOOK_PRESSURE_RSS_MB, RETENTION_CEILING_DAYS, SPLIT_HORIZON_DAYS, SPLIT_RETENTION_FLOOR_DAYS } from "./capacity-bounds.ts";
import { authoredFloorDays, captureSettingsFrom, settingsReader } from "./settings-file.ts";

/** #1129 T11: every capacity advisor value from one read of the settings file. Not exported by src/index.ts. */
export function advisorSettings(values: ReadonlyMap<string, number>) {
  const setting = settingsReader(values), floorDays = authoredFloorDays(captureSettingsFrom(values)), splitKey = "capacity.split_retention_floor_days";
  return {
    diskShare: setting("capacity.disk_share", DEFAULT_DISK_SHARE),
    growthDays: setting("capacity.growth_days", GROWTH_DAYS),
    hookRssMb: setting("capacity.hook_rss_mb", HOOK_PRESSURE_RSS_MB),
    hookP95Ms: setting("capacity.hook_p95_ms", HOOK_PRESSURE_WALL_MS),
    /** The candidate floor: candidate age plus shown grace. */
    floorDays,
    ceilingDays: setting("capacity.retention_ceiling_days", RETENTION_CEILING_DAYS),
    /** D10: splits only, and it can only raise the floor. Unset follows the candidate floor. */
    splitFloorDays: values.has(splitKey) ? Math.max(floorDays, setting("capacity.split_retention_floor_days", SPLIT_RETENTION_FLOOR_DAYS)) : floorDays,
    configuredSplitFloorDays: values.get(splitKey),
    activityHalfLifeDays: setting("capacity.activity_half_life_days", ACTIVITY_HALF_LIFE_DAYS),
    activityFloor: setting("capacity.activity_floor", ACTIVITY_FLOOR),
    horizonDays: setting("capacity.split_horizon_days", SPLIT_HORIZON_DAYS),
  };
}
export const ADVISOR_BUILT_INS = advisorSettings(new Map());
