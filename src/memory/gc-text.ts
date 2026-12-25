import { retiredIndexNotice } from "./retired-index-text.ts";
import { Report } from "@staix/cli-output";
import { PLAIN, singleLine, type Style } from "./style.ts";
import type { GcResult, GcShardResult } from "./gc.ts";

const holdRetry = "Check the capture store, candidate store and alias log, then retry amem gc --confirm.";
const heldCount = (row: GcShardResult) => `${row.heldUnknown ? "at least " : ""}${row.held} held for pending candidates`;

/** #592: the human gc output, kept out of gc.ts so the write path never imports the output package. */
/** The non-JSON rendering of `amem gc`. */
export function gcText(result: GcResult, render?: { columns?: number; style?: Style; next?: string }): string {
  const unsafe = result.skipped.find(row => row.reason === "unsafe shard");
  const missing = result.shards.filter(row => row.needsToolIndex).map(row => singleLine(row.key));
  const compact = missing.length
    ? `Missing tool index: ${missing.join(", ")}. Close readers on each affected machine and preview amem capture compact --all there before confirming the upgrade.`
    : undefined;
  const retired = result.retiredIndexes;
  const indexes = retired && [
    `Retired index files ${result.dryRun ? "eligible" : "removed"}: ${retired.files} (${retired.bytes} bytes).`,
    ...retired.paths, ...retired.notices.map(retiredIndexNotice),
  ];
  if (render) {
    const s = render.style ?? PLAIN, out = new Report(render.columns ?? 80, s.ascii, { sanitize: singleLine, keepTokensWhole: true });
    out.header("amem", retired ? "Memory cleanup" : "Capture cleanup"); out.section(result.dryRun ? "Preview" : "Results");
    const countFailed = result.shards.some(row => row.remainingUnknown);
    if (unsafe) {
      out.bullet("warn", "Cleanup skipped unsafe shards.");
      if (unsafe.remedy) out.note(unsafe.remedy);
    } else {
      out.bullet(result.dryRun ? "pending" : countFailed ? "warn" : "ok", result.dryRun ? "Review the cleanup before confirming." : countFailed ? "Cleanup ran, but the remaining backlog could not be verified." : "Cleanup completed.");
    }
    if (result.shards.length) out.table(["PROJECT", "EXPIRED", "TRIMMED", "STATE"], result.shards.map(row => [row.key, String(row.expired), String(row.trimmed), [row.remainingOverCap ? "over cap" : "within cap", ...(row.remainingExpired ? [`${row.remainingExpired} expired left`] : []), ...(row.remainingUnknown && !row.heldUnknown ? ["remainder count failed"] : []), ...(row.heldUnknown ? ["held count unknown"] : []), ...(row.held ? [heldCount(row)] : []), ...(row.heldTrimmed ? [`${row.heldTrimmed} held ${result.dryRun ? "would be removed" : "removed"} as last resort`] : []), ...(row.heldLoss ? [`${row.heldLoss} held removed in total`] : [])].join(", ")]), 0);
    else if (!unsafe) out.note("No project shards.");
    for (const row of result.skipped) out.bullet("absent", `${row.key}: skipped (${row.reason})`);
    if (compact) out.note(compact);
    if (indexes) for (const line of indexes) out.note(line);
    // #1104 AC5: a bounded run can leave expired rows; the next confirmed run continues, then `amem capture compact` returns the space.
    const backlog = result.shards.reduce((sum, row) => sum + (row.remainingExpired ?? 0), 0);
    if (backlog) out.bullet("pending", `${backlog} expired capture row${backlog === 1 ? "" : "s"} left after this bounded run; run gc again, then amem capture compact to return the space.`);
    // A failed remainder count is a failure, never an empty backlog (#1104 AC5).
    if (result.shards.some(row => row.heldUnknown)) out.bullet("warn", holdRetry);
    const unknown = result.shards.filter(row => row.remainingUnknown && !row.heldUnknown).length;
    if (unknown) out.bullet("warn", `Could not count the expired rows left in ${unknown} shard${unknown === 1 ? "" : "s"}; run amem gc --confirm again or amem doctor.`);
    const captureRemaining = result.shards.some(row => row.remainingUnknown || row.remainingOverCap || (row.remainingExpired ?? 0) > 0 || result.dryRun && row.expired > 0);
    if (render.next && (captureRemaining || result.dryRun && retired?.files)) out.next(render.next);
    out.line(""); out.line(`Summary: ${result.shards.length} shards, ${result.skipped.length} skipped`);
    return out.render(s.color).join("\n");
  }
  const lines = result.shards.map(s => `${s.key}: ${result.dryRun ? `${s.expired} expired row(s) would go` : `${s.expired} expired, ${s.trimmed} trimmed`}${s.remainingOverCap ? "; still over its cap, run gc again" : ""}${s.remainingExpired ? `; ${s.remainingExpired} expired left, run gc again` : ""}${s.remainingUnknown && !s.heldUnknown ? "; could not count the expired rows left" : ""}${s.heldUnknown ? `; held count unknown. ${holdRetry}` : ""}${s.held ? `; ${heldCount(s)}` : ""}${s.heldTrimmed ? `; ${s.heldTrimmed} held ${result.dryRun ? "would be removed" : "removed"} as last resort` : ""}${s.heldLoss ? `; ${s.heldLoss} held removed in total` : ""}`);
  for (const s of result.skipped) lines.push(`${s.key}: skipped (${s.reason})`);
  if (compact) lines.push(compact);
  if (unsafe?.remedy) lines.push(unsafe.remedy);
  return [...(lines.length ? lines : ["no project shards"]), ...(indexes ?? [])].join("\n");
}
