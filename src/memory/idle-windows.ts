import { CAPTURE_DEFAULT_TOOL_RETENTION_DAYS, CAPTURE_SETTING_RANGES } from "./settings-file.ts";

/** #1114: the capacity advisor's window rules that the report and `capacity apply --split` share. Not exported by src/index.ts. */
/** The advisor's fixed tool ceiling, not the tool window in effect. */
export const ADVISOR_TOOL_DAYS = CAPTURE_DEFAULT_TOOL_RETENTION_DAYS;
/** The longest window a capacity command may write. */
export const MAX_WRITABLE_DAYS = CAPTURE_SETTING_RANGES["capture.retention_days"].max;

/** Days since a shard's last capture of any kind; undefined when none is known. */
export const idleDays = (lastAt: string | null, now: number): number | undefined => {
  const last = lastAt === null ? Number.NaN : Date.parse(lastAt);
  return Number.isFinite(last) ? Math.max(0, (now - last) / (24 * 3600_000)) : undefined;
};

/** gc counts age from now, so a quiet shard keeps its idle time plus each window's floor; a shard with no known capture has no row to protect. */
export const idleFloors = (days: number | undefined, floorDays: number): { authored: number; tool: number } => days === undefined
  ? { authored: 0, tool: 0 }
  // The tool window is never longer than the authored one, so with a floor under 14 days the authored window covers the tool minimum too.
  : { authored: Math.ceil(days) + Math.max(floorDays, ADVISOR_TOOL_DAYS), tool: Math.ceil(days) + ADVISOR_TOOL_DAYS };

/** A quiet shard needs a longer window than any capacity command may write, so no split is proposed. */
export class SplitWindowError extends Error {}
