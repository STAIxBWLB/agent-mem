import { randomBytes } from "node:crypto";
import { statSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
    const stat = statSync(path, { throwIfNoEntry: false }); // follows a symlink, as readCaptureConfigFile does
    if (!stat || !stat.isFile() || stat.size > 64 * 1024) return undefined;
    return positive((JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown> | null)?.tool_retention_days);
  } catch { return undefined; }
}

/** Merge the tool window into one config file, keeping every other key, in one atomic replacement. */
export function writeToolRetentionFile(path: string, days: number): void {
  if (!Number.isFinite(days) || days <= 0) throw new Error("capture.tool_retention_days must be a positive number; amem capacity apply proposes valid windows");
  replaceAtomically(path, { ...rawConfig(path), tool_retention_days: days });
}

function replaceAtomically(path: string, value: Record<string, unknown>): void {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

function rawConfig(path: string): Record<string, unknown> {
  try {
    const stat = statSync(path, { throwIfNoEntry: false }); // follows a symlink, as readCaptureConfigFile does
    if (!stat || !stat.isFile() || stat.size > 64 * 1024) return {};
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}

/**
 * The single writer for capture config files (#1104): merges the given keys and publishes cap, authored and tool windows in
 * one atomic rename, so no append ever reads an intermediate pair. Without an explicit tool window, an existing one is kept;
 * a file that held only `retention_days` keeps its single window (AC2), so a cap-only update never shortens tool retention;
 * and a new file gets the built-in tool window, never longer than its authored one.
 */
export function writeCaptureWindowsFile(path: string, config: { capMb?: number; retentionDays?: number; toolRetentionDays?: number },
  defaults: { capMb: number; retentionDays: number }): { capMb?: number; retentionDays?: number; toolRetentionDays: number } {
  const bad = (value: number | undefined) => value !== undefined && (!Number.isFinite(value) || value <= 0);
  if (bad(config.capMb)) throw new Error("capture.cap_mb must be a positive number; amem capacity apply proposes valid windows");
  if (bad(config.retentionDays)) throw new Error("capture.retention_days must be a positive number; amem capacity apply proposes valid windows");
  if (bad(config.toolRetentionDays)) throw new Error("capture.tool_retention_days must be a positive number; amem capacity apply proposes valid windows");
  const raw = rawConfig(path), oldCap = positive(raw.cap_mb), oldRetention = positive(raw.retention_days), oldTool = positive(raw.tool_retention_days);
  const capMb = config.capMb ?? oldCap, retentionDays = config.retentionDays ?? oldRetention;
  const retention = retentionDays ?? defaults.retentionDays;
  const tool = Math.min(retention, config.toolRetentionDays ?? oldTool ?? (oldRetention !== undefined ? retention : CAPTURE_DEFAULT_TOOL_RETENTION_DAYS));
  replaceAtomically(path, { cap_mb: capMb ?? defaults.capMb, retention_days: retention, tool_retention_days: tool });
  return { ...(capMb === undefined ? {} : { capMb }), ...(retentionDays === undefined ? {} : { retentionDays }), toolRetentionDays: tool };
}

/** The effective authored window for a shard directory without opening a store (shard file, home default, machine config, built-in). */
export function authoredRetentionDays(dir: string, base: string): number {
  return positive(rawConfig(join(dir, "config.json")).retention_days) ?? positive(rawConfig(join(base, "capture-config.json")).retention_days)
    ?? loadAmemConfig(base).config.capture.retentionDays ?? CAPTURE_SHORT_TERM_AUTHORED_DAYS;
}

/** Whether one config file sets `retention_days` (a valid value), the key every release reads. */
function setsRetention(path: string): boolean {
  try {
    const stat = statSync(path, { throwIfNoEntry: false }); // follows a symlink, as readCaptureConfigFile does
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
export function toolRetentionDays(dir: string, base: string | undefined, authoredDays: number, explicitAuthored = false): number {
  // A host or library caller that names retentionDays explicitly asks for one window, as every earlier release gave it (AC2),
  // unless a capture config file sets the tool window.
  if (explicitAuthored) {
    const tool = readToolRetentionFile(join(dir, "config.json")) ?? (base === undefined ? undefined : readToolRetentionFile(join(base, "capture-config.json")));
    return Math.min(tool ?? authoredDays, authoredDays);
  }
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
