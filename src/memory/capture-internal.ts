import type { Database } from "bun:sqlite";

/**
 * #1097: internal entry points of CaptureStore for amem's own prune and import paths. They are symbol-keyed and live in a module
 * src/index.ts does not export, so the host API (v1 fixture and export list) does not change.
 */
export const APPEND_CLAUDE_MEM_IMPORT: unique symbol = Symbol("amem capture claude-mem import");
export const PRUNE_CAPTURE_BATCH: unique symbol = Symbol("amem capture prune batch");
export const ADVANCE_CAPTURE_OFFLOAD: unique symbol = Symbol("amem capture offload watermark");
export const CAPTURE_OFFLOAD_WATERMARK = "offload-through-id";
export const CAPTURE_OFFLOAD_CAP_LOSS = "offload-cap-loss";
export interface CaptureDeletionRow { id: number; at: string; agent: string; event: string; bytes: number }

export function captureMetaCount(db: Database, key: string): number | undefined {
  const row = db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null;
  if (!row) return undefined;
  const value = Number(row.value);
  if (!Number.isSafeInteger(value) || value < 0 || String(value) !== row.value) throw new Error("Capture offload metadata is invalid. Run amem doctor.");
  return value;
}
