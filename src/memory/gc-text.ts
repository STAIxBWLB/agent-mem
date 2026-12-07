import { retiredIndexNotice } from "./retired-index-text.ts";
import { Report } from "@staix/cli-output";
import { PLAIN, singleLine, type Style } from "./style.ts";
import type { GcResult } from "./gc.ts";

/** #592: the human gc output, kept out of gc.ts so the write path never imports the output package. */
/** The non-JSON rendering of `amem gc`. */
export function gcText(result: GcResult, render?: { columns?: number; style?: Style; next?: string }): string {
  const retired = result.retiredIndexes;
  const indexes = retired && [
    `Retired index files ${result.dryRun ? "eligible" : "removed"}: ${retired.files} (${retired.bytes} bytes).`,
    ...retired.paths, ...retired.notices.map(retiredIndexNotice),
  ];
  if (render) {
    const s = render.style ?? PLAIN, out = new Report(render.columns ?? 80, s.ascii, { sanitize: singleLine, keepTokensWhole: true });
    out.header("amem", retired ? "Memory cleanup" : "Capture cleanup"); out.section(result.dryRun ? "Preview" : "Results");
    out.bullet(result.dryRun ? "pending" : "ok", result.dryRun ? "Review the cleanup before confirming." : "Cleanup completed.");
    if (result.shards.length) out.table(["PROJECT", "EXPIRED", "TRIMMED", "STATE"], result.shards.map(row => [row.key, String(row.expired), String(row.trimmed), row.remainingOverCap ? "over cap" : "within cap"]), 0);
    else out.note("No project shards.");
    for (const row of result.skipped) out.bullet("absent", `${row.key}: skipped (${row.reason})`);
    if (indexes) for (const line of indexes) out.note(line);
    const captureRemaining = result.shards.some(row => row.remainingOverCap || result.dryRun && row.expired > 0);
    if (render.next && (captureRemaining || result.dryRun && retired?.files)) out.next(render.next);
    out.line(""); out.line(`Summary: ${result.shards.length} shards, ${result.skipped.length} skipped`);
    return out.render(s.color).join("\n");
  }
  const lines = result.shards.map(s => `${s.key}: ${result.dryRun ? `${s.expired} expired row(s) would go` : `${s.expired} expired, ${s.trimmed} trimmed`}${s.remainingOverCap ? "; still over its cap, run gc again" : ""}`);
  for (const s of result.skipped) lines.push(`${s.key}: skipped (${s.reason})`);
  return [...(lines.length ? lines : ["no project shards"]), ...(indexes ?? [])].join("\n");
}
