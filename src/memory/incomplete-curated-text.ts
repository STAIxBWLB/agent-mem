/** Text helper for `amem usage` (#1098); kept out of the host API in src/index.ts. */
/** #1098: name each shard whose curated count is missing from the totals, and the person's next step. Admission stays the person's decision. */
export function incompleteCuratedLines(incomplete: readonly { key: string; reason: string }[] | undefined): string[] {
  if (!incomplete?.length) return [];
  return [`curated count incomplete: ${incomplete.length} shard(s) outside the activated sync placement inventory`,
    ...incomplete.map(entry => `  ${entry.key}  ${entry.reason}`),
    "  to include one, review amem migrate --sync-placement --admit <project> --dry-run, then --apply; or keep it local, or archive it with amem project archive <project>"];
}
