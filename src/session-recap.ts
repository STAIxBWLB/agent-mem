import { stripVTControlCharacters } from "node:util";
import { fitSummaryProjection, flattenRecapControls, recapDisplayExcerpt } from "./brief-capture.ts";
import { HOOK_CONTEXT_BYTES, HOOK_OUTPUT_BYTES } from "./hook-contract.ts";
import type { MemoryPolicy } from "./memory/policy.ts";

/** A retained, screened summary row. Rows other than the reserved one carry their final line bound. */
export interface RecapCandidate { data: { excerpt: string; event: string }; sourceText: string; maxLineBytes?: number }

export interface RecapRows { candidates: RecapCandidate[]; otherSession: boolean }

export interface RecapDisplay {
  /** Collects the retained rows. Runs only here, after the context passed its final screen (#1005). */
  rows: () => RecapRows | undefined;
  source: "startup" | "compact";
  policy: MemoryPolicy;
}

/** Set by the hook with the display on or off. Only after the final screen does it consult the setting. */
export interface PendingRecap extends Omit<RecapDisplay, "rows"> { approved: () => RecapDisplay["rows"] | undefined }

type SessionOutput = { hookSpecificOutput: { hookEventName: "SessionStart"; additionalContext: string } };

/** Grapheme fitting for the display runs here, never before the parent approves the context (#1005). */
function recapExcerpts(candidates: readonly RecapCandidate[], deadline: number): string[] | undefined {
  const excerpts: string[] = [];
  for (const { data, sourceText, maxLineBytes } of candidates) {
    if (performance.now() >= deadline) return undefined;
    // Older displayText projections may end mid-grapheme. Only shorten
    // an existing excerpt, never substitute the unfitted source.
    const fitted = maxLineBytes === undefined ? data : fitSummaryProjection(data, sourceText, maxLineBytes) as typeof data | undefined;
    if (!fitted || !data.excerpt.startsWith(fitted.excerpt) || !fitted.excerpt.trim()) continue;
    const excerpt = recapDisplayExcerpt(sourceText, fitted.excerpt, data.event);
    if (excerpt.trim()) excerpts.push(excerpt);
  }
  return excerpts;
}

/** The caller has already approved the model context. Display is strictly optional. */
export async function withSessionRecap(
  output: SessionOutput,
  display: RecapDisplay,
  deadline: number,
  publicBefore: (policy: MemoryPolicy, value: unknown, deadline: number) => Promise<boolean>,
): Promise<SessionOutput & { systemMessage?: string }> {
  if (performance.now() >= deadline) return output;
  try {
    const { source, policy } = display, rows = display.rows();
    if (!rows || rows.candidates.length > 3 || performance.now() >= deadline) return output;
    const excerpts = recapExcerpts(rows.candidates, deadline);
    if (!excerpts?.length || performance.now() >= deadline) return output;
    const title = rows.otherSession ? "Other session history" : source === "compact" ? "Current session recap" : "Recent session recaps";
    const lines = [title];
    for (const excerpt of excerpts) {
      const text = flattenRecapControls(stripVTControlCharacters(excerpt)).trim();
      if (!text || Buffer.byteLength(text) > 480) return output;
      lines.push("- " + text);
    }
    const systemMessage = lines.join("\n"), visible = { ...output, systemMessage };
    if (Buffer.byteLength(systemMessage) > HOOK_CONTEXT_BYTES || Buffer.byteLength(JSON.stringify(visible)) + 1 > HOOK_OUTPUT_BYTES) return output;
    if (performance.now() < deadline && await publicBefore(policy, { systemMessage }, deadline) && performance.now() < deadline) return visible;
  } catch { /* Keep the original context on renderer or policy failure. */ }
  return output;
}
