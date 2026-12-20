/**
 * #1097: internal entry points of CaptureStore for amem's own prune and import paths. They are symbol-keyed and live in a module
 * src/index.ts does not export, so the host API (v1 fixture and export list) does not change.
 */
export const APPEND_CLAUDE_MEM_IMPORT: unique symbol = Symbol("amem capture claude-mem import");
export const PRUNE_CAPTURE_BATCH: unique symbol = Symbol("amem capture prune batch");
export interface CaptureDeletionRow { id: number; at: string; agent: string; event: string; bytes: number }
