import { types } from "node:util";
import { realPath } from "./memory/platform.ts";
import type { BriefOptions } from "./session-brief.ts";

export type SessionStartHost = "claude" | "codex" | "qwen" | "kimi" | "gemini";
export interface NormalizedSessionStartInput { briefOptions: BriefOptions; source?: string; sessionId?: string }

/** Metadata inspection never invokes payload getters or Proxy traps. */
function metricInputString(input: unknown, key: "source" | "session_id" | "transcript_path" | "cwd"): string | undefined {
  if (!input || typeof input !== "object" || types.isProxy(input)) return;
  try {
    const field = Object.getOwnPropertyDescriptor(input, key);
    return field && "value" in field && typeof field.value === "string" ? field.value : undefined;
  } catch { return; }
}

/** Map host metadata to the existing brief options; only Claude supplies the sibling-tail parser input. */
export function normalizeSessionStartInput(host: SessionStartHost, input: unknown, defaults: BriefOptions): NormalizedSessionStartInput | undefined {
  const source = metricInputString(input, "source"), sessionId = metricInputString(input, "session_id");
  if (host === "claude") {
    const path = metricInputString(input, "transcript_path");
    const transcriptSource: "startup" | "compact" | undefined = source === "startup" ? "startup" : source === "compact" ? "compact" : undefined;
    const transcript = transcriptSource && path && path.length <= 4096 && sessionId && sessionId.length <= 256
      ? { path, sessionId, source: transcriptSource } : undefined;
    return { ...(source === undefined ? {} : { source }), ...(sessionId === undefined ? {} : { sessionId }), briefOptions: { ...defaults, ...(transcript ? { transcript } : {}) } };
  }
  const cwd = metricInputString(input, "cwd");
  if (!cwd) return;
  try { if (realPath(cwd) !== realPath(defaults.cwd)) return; }
  catch { return; }
  // Non-Claude transcripts are never passed to the Claude transcript parser. Gemini, like Kimi, needs no transcript_path;
  // Gemini sources are startup/resume/clear, and only the host decides whether additionalContext is applied for each source.
  // Summaries come from capture rows.
  return { ...(source === undefined ? {} : { source }), ...(sessionId === undefined ? {} : { sessionId }), briefOptions: defaults };
}
