export const DECAY_PREVIEW_LIMIT = 64;
export const DECAY_DAYS_ERROR = "amem decay days are outside the supported range; use a smaller positive whole number and retry";
export const DECAY_IDS_ERROR = "amem decay accepts at most 64 distinct exact entry IDs; provide valid IDs and retry";

/** Keep the CLI, console and decay planner on one supported day/date range. */
export function validDecayWindow(days: number, now: number): boolean {
  const cutoff = now - days * 86_400_000;
  return Number.isSafeInteger(days) && days >= 1 && Number.isFinite(now) && Number.isFinite(cutoff)
    && Math.abs(cutoff) <= 8_640_000_000_000_000;
}

/** Normalize exact decay targets; callers keep their established refusal wording. */
export function normalizeDecayIds(ids: readonly string[]): string[] | undefined {
  const normalized = ids.map(id => id.replace(/^mem:/, ""));
  return normalized.length <= DECAY_PREVIEW_LIMIT && new Set(normalized).size === normalized.length
    && normalized.every(id => /^[a-f0-9]{32}$/.test(id)) ? normalized : undefined;
}
