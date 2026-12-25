import type { Database } from "bun:sqlite";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";

/**
 * #1097: internal entry points of CaptureStore for amem's own prune and import paths. They are symbol-keyed and live in a module
 * src/index.ts does not export, so the host API (v1 fixture and export list) does not change.
 */
export const APPEND_CLAUDE_MEM_IMPORT: unique symbol = Symbol("amem capture claude-mem import");
export const PRUNE_CAPTURE_BATCH: unique symbol = Symbol("amem capture prune batch");
/** #1104: gc-only drain of tool rows past the tool window; off the host API like the prune batch. */
export const DRAIN_CAPTURE_TOOL_ROWS: unique symbol = Symbol("amem capture tool drain");
/** gc only: open the enumerated physical shard of this exact key, never its alias destination (#1104). */
export const CAPTURE_PHYSICAL_SHARD: unique symbol = Symbol("amem capture physical shard");
/** gc only: evict() that keeps committed counts when a later batch fails (#1104 AC5). */
export const EVICT_CAPTURE_KEEPING_COUNT: unique symbol = Symbol("amem capture evict keeping count");
/** gc only (#1129): the settings one run read strictly, instead of each open reading the file and taking an invalid one as unset. */
export const CAPTURE_SETTINGS: unique symbol = Symbol("amem capture settings");
/** #1115: per-shard GC snapshot and counts on the writer's own handle. */
export const CAPTURE_HOLDS: unique symbol = Symbol("amem gc hold snapshot");
export const CAPTURE_HOLD_COUNTS: unique symbol = Symbol("amem gc hold counts");
export const COUNT_EXPIRED_CAPTURE_ROWS: unique symbol = Symbol("amem capture expired count");
export const ADVANCE_CAPTURE_OFFLOAD: unique symbol = Symbol("amem capture offload watermark");
export const CAPTURE_OFFLOAD_WATERMARK = "offload-through-id";
export const CAPTURE_OFFLOAD_CAP_LOSS = "offload-cap-loss";
/** #1115: held Record rows the size cap removed as a last resort, counted durably so gc can report them. */
export const CAPTURE_HELD_TRIM_LOSS = "held-trim-loss";
export interface CaptureDeletionRow { id: number; at: string; agent: string; event: string; bytes: number }

export function captureMetaCount(db: Database, key: string): number | undefined {
  const row = db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null;
  if (!row) return undefined;
  const value = Number(row.value);
  if (!Number.isSafeInteger(value) || value < 0 || String(value) !== row.value) throw new Error("Capture offload metadata is invalid. Run amem doctor.");
  return value;
}

export function readCaptureConfigObject(path: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch { return {}; }
}

/** Archive hold uses the same home layer, with an optional shard-local hold file. */
export function captureOffloadHold(dir: string, base: string, home = readCaptureConfigObject(join(base, "capture-config.json"))): boolean {
  try {
    const path = join(dir, "capture-config.json");
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 64 * 1024) return home.offload_hold === true;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) return home.offload_hold === true;
      const buffer = Buffer.alloc(opened.size + 1);
      const size = readSync(fd, buffer, 0, buffer.length, 0);
      if (size !== opened.size) return home.offload_hold === true;
      const local = JSON.parse(buffer.subarray(0, size).toString("utf8"))?.offload_hold;
      if (typeof local === "boolean") return local;
    } finally { closeSync(fd); }
  } catch { /* An invalid shard override does not replace the home setting. */ }
  return home.offload_hold === true;
}

/** SQL membership test for authored rows; the event names are fixed literals, never input. */
export const authoredEventSql = (column = "event", negate = false): string =>
  `${column} ${negate ? "NOT " : ""}IN ('Record', 'Recap', 'Compact')`;

export const TOOL_EVENT = authoredEventSql("event", true);
export const TOOL_INDEX_SQL = `CREATE INDEX rows_tool_at ON rows(at) WHERE ${TOOL_EVENT}`;
/** #1121: both age windows, in days, as the store read them when it opened. */
export const CAPTURE_WINDOWS: unique symbol = Symbol("amem capture windows");
export const HAS_TOOL_INDEX: unique symbol = Symbol("amem capture tool index");
export const TOOL_SWEEP = "tool-sweep-v1";

export function toolIndexReady(db: Database): boolean {
  return db.query<{ sql: string }, []>("SELECT sql FROM sqlite_schema WHERE name='rows_tool_at'").get()?.sql === TOOL_INDEX_SQL;
}

export const AUTHORED_SWEEP = "age-sweep-v1";
export interface SweepHint { after: [string, number]; end: [string, number]; forward: boolean }
export function sweepHint(value: string): SweepHint | undefined {
  const valid = (pair: unknown) => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string"
    && pair[0].length <= 32 && Number.isSafeInteger(pair[1]) && pair[1] > 0;
  try {
    const hint = JSON.parse(value);
    if (valid(hint?.after) && valid(hint.end) && typeof hint.forward === "boolean"
      && (hint.after[0] < hint.end[0] || (hint.after[0] === hint.end[0] && hint.after[1] < hint.end[1]))) return hint;
  } catch { /* Stale progress never certifies absence. */ }
}
