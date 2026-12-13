const utc = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
export const PRUNE_CUTOFF_ERROR = "amem prune cutoff must be canonical UTC and no later than now; provide a valid cutoff and retry";

/** Share the sealed prune preview's cutoff validation with no-store CLI preflight. */
export function validPruneCutoff(value: string, now: number): boolean {
  return utc(value) && value <= new Date(now).toISOString();
}
