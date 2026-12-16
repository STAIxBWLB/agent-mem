/** Fixed messages shared by the ingest receipt and doctor's capture advice. */
export const KIMI_DISCOVERY_HINTS = {
  index: "Older Kimi sessions are outside the index window. Check the newest 4,096 rows within the last 16 MiB of session_index.jsonl for this project.",
  agents: "Kimi agent discovery reached its limit. Check the first 4,096 agent entries across the indexed sessions, starting with this project.",
  tree: "The Kimi sessions walk reached its entry or depth limit. Check that session_index.jsonl lists this project's session and that the index is readable.",
  rotation: "Kimi cannot resume beyond the file limit without a saved position. Check this project's workDir in session_index.jsonl and cwd in state.json.",
} as const;

export type KimiDiscoveryLimit = keyof typeof KIMI_DISCOVERY_HINTS;

export interface KimiIngestStatus {
  remaining: boolean;
  discoveryLimit?: KimiDiscoveryLimit;
  since?: string;
}

/** Never interpolate native or cursor text into a command. */
export function kimiRetry(since?: string): string {
  return since && Number.isFinite(Date.parse(since))
    ? `amem ingest kimi --since ${new Date(since).toISOString()}` : "amem ingest kimi";
}
