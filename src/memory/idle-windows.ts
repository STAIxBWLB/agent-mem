import { CAPTURE_DEFAULT_TOOL_RETENTION_DAYS, CAPTURE_SETTING_RANGES } from "./settings-file.ts";

/** #1114: the capacity advisor's window rules that the report and `capacity apply --split` share. Not exported by src/index.ts. */
export const ADVISOR_TOOL_DAYS = CAPTURE_DEFAULT_TOOL_RETENTION_DAYS;
/** The longest window a capacity command may write. */
export const MAX_WRITABLE_DAYS = CAPTURE_SETTING_RANGES["capture.retention_days"].max;

/** Days since a shard's last capture of any kind; undefined when none is known. */
export const idleDays = (lastAt: string | null, now: number): number | undefined => {
  const last = lastAt === null ? Number.NaN : Date.parse(lastAt);
  return Number.isFinite(last) ? Math.max(0, (now - last) / (24 * 3600_000)) : undefined;
};

/** `ceilingDays` is capacity.retention_ceiling_days. A high candidate floor lifts it. Only idle protection can lift either ceiling further. */
export const authoredCeilingDays = (floorDays: number, ceilingDays: number) => Math.max(ceilingDays, floorDays);
/** The tool ceiling before idle time: 14 days, or the authored ceiling when that is shorter (#1129 D10). */
export const toolCeilingDays = (floorDays: number, ceilingDays: number) => Math.min(ADVISOR_TOOL_DAYS, authoredCeilingDays(floorDays, ceilingDays));

/** `floorDays` is the candidate floor. `splitFloorDays` raises the plain floor only: idle time adds to the candidate floor, so it cannot lift the ceiling (#1129 D10). */
export function splitWindowBounds(days: number | undefined, floorDays: number, ceilingDays: number, splitFloorDays: number) {
  // Without a known capture there is no idle floor. Otherwise protect both classes
  // from the latest capture, even when the authored floor is shorter than 14 days.
  const toolDays = toolCeilingDays(floorDays, ceilingDays), minTool = days === undefined ? 1 : Math.ceil(days) + toolDays;
  const minAuthored = days === undefined ? splitFloorDays : Math.max(splitFloorDays, Math.ceil(days) + Math.max(floorDays, toolDays));
  return { minAuthored, maxAuthored: Math.max(authoredCeilingDays(floorDays, ceilingDays), minAuthored),
    minTool, maxTool: Math.max(toolDays, minTool) };
}

/** A quiet shard needs a longer window than any capacity command may write, so no split is proposed. */
export class SplitWindowError extends Error {}
