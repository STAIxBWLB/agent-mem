import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadAmemConfig } from "./config.ts";

/**
 * #1104: capture is short-term memory with two age windows. Tool and other hook events age out on the tool window; authored
 * rows (Record, Recap, Compact) keep the longer authored window, which stays `retention_days` so an older writer that reads only
 * that key never evicts more than this one. The tool window lives in its own key, `tool_retention_days`, and is never longer
 * than the authored window. This module is not exported by src/index.ts, so the host API is unchanged.
 */
export const CAPTURE_DEFAULT_TOOL_RETENTION_DAYS = 14;
/** Built-in authored window (ruled option A, 2026-12-20). Candidates live 30 days plus a 7-day shown grace (#368). */
export const CAPTURE_SHORT_TERM_AUTHORED_DAYS = 45;
export const CAPTURE_AUTHORED_FLOOR_DAYS = 37;
export const CAPTURE_AUTHORED_EVENTS = ["Record", "Recap", "Compact"] as const;
/** SQL membership test for authored rows; the event names are fixed literals, never input. */
export const authoredEventSql = (column = "event"): string => `${column} IN ('Record', 'Recap', 'Compact')`;
export const isAuthoredEvent = (event: string): boolean => (CAPTURE_AUTHORED_EVENTS as readonly string[]).includes(event);

const DAY_MS = 24 * 3600_000;
const positive = (value: unknown): number | undefined => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** The tool window one config file sets, if any. A missing, unreadable or invalid key is simply not set. */
export function readToolRetentionFile(path: string): number | undefined {
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.size > 64 * 1024) return undefined;
    return positive((JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown> | null)?.tool_retention_days);
  } catch { return undefined; }
}

/** Merge the tool window into one config file, keeping every other key. Only a person's confirmed apply writes this. */
export function writeToolRetentionFile(path: string, days: number): void {
  if (!Number.isFinite(days) || days <= 0) throw new Error("capture.tool_retention_days must be a positive number");
  let current: Record<string, unknown> = {};
  try { const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown; if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) current = parsed as Record<string, unknown>; } catch { /* a new or unreadable file starts empty */ }
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ ...current, tool_retention_days: days }) + "\n", { mode: 0o600 });
}

/** Whether one config file sets `retention_days` (a valid value), the key every release reads. */
function setsRetention(path: string): boolean {
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.size > 64 * 1024) return false;
    return positive((JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown> | null)?.retention_days) !== undefined;
  } catch { return false; }
}

/**
 * The tool window for a shard directory, never longer than `authoredDays` (the shard's effective `retention_days`). The key lives
 * only in `capture-config.json` files, the shard's then the home default (#1104 Decision 1 as amended: never in amem.config.json,
 * whose capture section rejects unknown keys in older amem). AC2: the first file that sets either key decides. A file with only
 * `retention_days`, written by an older release, keeps that single window for every row. With neither key the built-in applies.
 */
export function toolRetentionDays(dir: string, base: string | undefined, authoredDays: number): number {
  for (const file of [join(dir, "config.json"), ...(base === undefined ? [] : [join(base, "capture-config.json")])]) {
    const tool = readToolRetentionFile(file);
    if (tool !== undefined) return Math.min(tool, authoredDays);
    if (setsRetention(file)) return authoredDays;
  }
  // A machine configuration that sets capture.retentionDays is an explicit single window too: that file cannot carry the tool key.
  if (base !== undefined && loadAmemConfig(base).config.capture.retentionDays !== undefined) return authoredDays;
  return Math.min(CAPTURE_DEFAULT_TOOL_RETENTION_DAYS, authoredDays);
}

export interface CaptureCutoffs { tool: string; authored: string }
/** ISO cutoffs for both windows; an out-of-range window gives no cutoff (undefined) rather than an invalid date. */
export function captureCutoffs(now: number, toolDays: number, authoredDays: number): CaptureCutoffs | undefined {
  const tool = new Date(now - toolDays * DAY_MS), authored = new Date(now - authoredDays * DAY_MS);
  return Number.isFinite(tool.getTime()) && Number.isFinite(authored.getTime()) ? { tool: tool.toISOString(), authored: authored.toISOString() } : undefined;
}
