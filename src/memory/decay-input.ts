export const DECAY_PREVIEW_LIMIT = 64;

/** Normalize exact decay targets; callers keep their established refusal wording. */
export function normalizeDecayIds(ids: readonly string[]): string[] | undefined {
  const normalized = ids.map(id => id.replace(/^mem:/, ""));
  return normalized.length <= DECAY_PREVIEW_LIMIT && new Set(normalized).size === normalized.length
    && normalized.every(id => /^[a-f0-9]{32}$/.test(id)) ? normalized : undefined;
}
