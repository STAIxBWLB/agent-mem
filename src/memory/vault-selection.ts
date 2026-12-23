import type { VaultSelection } from "./vault.ts";

export function validateVaultSelection(options: VaultSelection): void {
  if (!options || typeof options.project !== "string" || !options.project.trim() || options.project.length > 400
    || !options.policy || typeof options.policy.screen !== "function" || options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 200)) throw new Error(
    /* refusal-by-design: operator-knowledge the caller supplies its bound project, privacy policy and valid limit. */
    "invalid startup-bound vault selection",
  );
}

/** The shortest prefix length accepted for a candidate, and the length shown when it is unique. */
export const MIN_ID_PREFIX = 6;
const SHOWN_PREFIX = 8;

/** The refusal for a token that cannot be a note ID, whatever the candidates are. */
export const invalidPrefix = (token: string): string | undefined => new RegExp(`^[a-f0-9]{${MIN_ID_PREFIX},32}$`).test(token.replace(/^mem:/, "").toLowerCase()) ? undefined
  : `--select takes note IDs or unique prefixes of at least ${MIN_ID_PREFIX} hex characters, separated by commas, not "${token.slice(0, 80)}". A project key goes in --project. Run amem vault-promote to list the candidates.`;

export type SelectionResult<T> = { selected: T[] } | { refusal: string };
/**
 * Resolve ID prefixes only inside the caller's screened candidate list. An unknown, withheld, linked or ineligible ID gives one
 * identical message, so a prefix never reveals a note the list does not show.
 */
export function resolveSelection<T extends { id: string; title: string | null }>(tokens: readonly string[], candidates: readonly T[]): SelectionResult<T> {
  const selected = new Map<string, T>();
  for (const token of tokens) {
    const wrong = invalidPrefix(token), prefix = token.replace(/^mem:/, "").toLowerCase();
    if (wrong) return { refusal: wrong };
    const matches = candidates.filter(row => row.id.startsWith(prefix));
    if (!matches.length) return { refusal: `No listed candidate matches ${prefix}. Run amem vault-promote to list the candidates.` };
    if (matches.length > 1) return { refusal: `${prefix} matches ${matches.length} candidates: ${matches.slice(0, 10).map(row => `${row.id} (${(row.title ?? "untitled").slice(0, 60)})`).join(", ")}. Use a longer prefix.` };
    selected.set(matches[0]!.id, matches[0]!);
  }
  return { selected: [...selected.values()] };
}

/** The shortest unique prefix of at least eight characters for each listed ID. */
export function shownPrefixes(ids: readonly string[]): Map<string, string> {
  // In sorted order an ID shares its longest prefix with a neighbour, so no other pair needs a comparison.
  const sorted = [...new Set(ids)].sort();
  const shared = (a: string, b: string | undefined) => { let n = 0; while (b !== undefined && n < a.length && a[n] === b[n]) n++; return n; };
  const lengths = new Map(sorted.map((id, i) => [id, Math.max(SHOWN_PREFIX, shared(id, sorted[i - 1]) + 1, shared(id, sorted[i + 1]) + 1)]));
  return new Map(ids.map(id => [id, id.slice(0, lengths.get(id))]));
}
