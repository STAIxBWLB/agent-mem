import { RETENTION_CEILING_DAYS } from "./capacity-bounds.ts";
import { CAPTURE_DEFAULT_TOOL_RETENTION_DAYS, CAPTURE_SETTING_RANGES } from "./settings-file.ts";

/** #1114: the capacity advisor's window rules that the report and `capacity apply --split` share. Not exported by src/index.ts. */
export const ADVISOR_AUTHORED_DAYS = RETENTION_CEILING_DAYS;
export const ADVISOR_TOOL_DAYS = CAPTURE_DEFAULT_TOOL_RETENTION_DAYS;
/** The longest window a capacity command may write. */
export const MAX_WRITABLE_DAYS = CAPTURE_SETTING_RANGES["capture.retention_days"].max;

/** Days since a shard's last capture of any kind; undefined when none is known. */
export const idleDays = (lastAt: string | null, now: number): number | undefined => {
  const last = lastAt === null ? Number.NaN : Date.parse(lastAt);
  return Number.isFinite(last) ? Math.max(0, (now - last) / (24 * 3600_000)) : undefined;
};

/** A high candidate floor lifts the authored ceiling. Only idle protection can lift either ceiling further. */
export const authoredCeilingDays = (floorDays: number) => Math.max(ADVISOR_AUTHORED_DAYS, floorDays);

export function splitWindowBounds(days: number | undefined, floorDays: number) {
  // Without a known capture there is no idle floor. Otherwise protect both classes
  // from the latest capture, even when the authored floor is shorter than 14 days.
  const minTool = days === undefined ? 1 : Math.ceil(days) + ADVISOR_TOOL_DAYS;
  const minAuthored = days === undefined ? floorDays : Math.ceil(days) + Math.max(floorDays, ADVISOR_TOOL_DAYS);
  return { minAuthored, maxAuthored: Math.max(authoredCeilingDays(floorDays), minAuthored),
    minTool, maxTool: Math.max(ADVISOR_TOOL_DAYS, minTool) };
}

/** A quiet shard needs a longer window than any capacity command may write, so no split is proposed. */
export class SplitWindowError extends Error {}
