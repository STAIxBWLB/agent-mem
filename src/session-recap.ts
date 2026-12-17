import { stripVTControlCharacters } from "node:util";
import { flattenRecapControls } from "./brief-capture.ts";
import type { BriefResult } from "./brief-result.ts";
import { HOOK_CONTEXT_BYTES, HOOK_OUTPUT_BYTES } from "./hook-contract.ts";
import type { MemoryPolicy } from "./memory/policy.ts";

export interface RecapDisplay {
  rows: { excerpts: string[]; otherSession: boolean };
  source: "startup" | "compact";
  policy: MemoryPolicy;
}

/** Only the native hook reads the retained excerpts. Public briefs keep the v1 shape. */
export type NativeBriefResult = BriefResult & { recap?: RecapDisplay["rows"] };

type SessionOutput = { hookSpecificOutput: { hookEventName: "SessionStart"; additionalContext: string } };

/** The caller has already approved the model context. Display is strictly optional. */
export async function withSessionRecap(
  output: SessionOutput,
  display: RecapDisplay,
  deadline: number,
  publicBefore: (policy: MemoryPolicy, value: unknown, deadline: number) => Promise<boolean>,
): Promise<SessionOutput & { systemMessage?: string }> {
  if (performance.now() >= deadline) return output;
  try {
    const { rows, source, policy } = display;
    if (!rows.excerpts.length || rows.excerpts.length > 3) return output;
    const title = rows.otherSession ? "Other session history" : source === "compact" ? "Current session recap" : "Recent session recaps";
    const lines = [title];
    for (const excerpt of rows.excerpts) {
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
