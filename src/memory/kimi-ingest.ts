/** Fixed causes and next steps for bounded Kimi discovery. */
export const KIMI_DISCOVERY_HINTS = {
  index: "Older Kimi sessions are outside the index window. Check the newest 4,096 rows within the last 16 MiB of session_index.jsonl for this project.",
  agents: "Kimi agent discovery reached its limit. Check the first 4,096 agent entries across the indexed sessions, starting with this project.",
  tree: "The Kimi sessions walk reached its entry or depth limit. Check that session_index.jsonl lists this project's session and that the index is readable.",
  rotation: "Kimi cannot resume without a saved position. Check for a file, byte or record limit. If the last line is incomplete, wait for the writer to finish it. If this project has no Kimi sessions, open one here. Otherwise, check this project's workDir in session_index.jsonl and cwd in state.json.",
} as const;

export type KimiDiscoveryLimit = keyof typeof KIMI_DISCOVERY_HINTS;

/** Keep the original cutoff, formatted as an ISO timestamp. */
export function ingestRetry(kind: string, since?: string): string {
  return since && Number.isFinite(Date.parse(since))
    ? `amem ingest ${kind} --since ${new Date(since).toISOString()}` : `amem ingest ${kind}`;
}
export const kimiRetry = (since?: string): string => ingestRetry("kimi", since);
