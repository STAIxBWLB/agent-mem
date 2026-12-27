import { randomBytes } from "node:crypto";
import { lstatSync, statSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { CaptureConfig } from "./capture.ts";
import { captureOffloadHold, readCaptureConfigObject } from "./capture-internal.ts";
import { loadAmemConfig } from "./config.ts";
import { realPath } from "./platform.ts";
import { authoredFloorDays, captureSetting, readCaptureSettings, readCaptureSettingsSnapshot, strictAuthoredFloorDays, type CaptureSettings } from "./settings-file.ts";

/**
 * #1104: capture is short-term memory with two age windows. Tool and other hook events age out on the tool window; authored
 * rows (Record, Recap, Compact) keep the longer authored window, which stays `retention_days` so an older writer that reads only
 * that key never evicts more than this one. The tool window lives in its own key, `tool_retention_days`, and is never longer
 * than the authored window. This module is not exported by src/index.ts, so the host API is unchanged.
 */
export { CAPTURE_DEFAULT_TOOL_RETENTION_DAYS, CAPTURE_SHORT_TERM_AUTHORED_DAYS } from "./settings-file.ts";
export const CAPTURE_AUTHORED_FLOOR_DAYS = authoredFloorDays({});
export const CAPTURE_AUTHORED_EVENTS = ["Record", "Recap", "Compact"] as const;
export { authoredEventSql } from "./capture-internal.ts";
export const isAuthoredEvent = (event: string): boolean => (CAPTURE_AUTHORED_EVENTS as readonly string[]).includes(event);

const DAY_MS = 24 * 3600_000;
const positive = (value: unknown): number | undefined => {
  // Primitives coerce as released readers coerce them (CaptureStore's configValues); never Number() of an object, whose
  // non-callable toString would throw.
  const n = value !== null && typeof value === "object" ? NaN : Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};
/** The coercion every capture reader applies to retention_days and cap_mb; the settings resolver reuses it for parity. */
export const captureConfigNumber = positive;
/** #1104: the new `tool_retention_days` key counts only as a JSON number, finite and positive; anything else (true, "7", an
 * object) is unset, so a valid retention_days still applies and no coercion can throw. No released file carries the key. */
const toolDays = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;

/** The tool window one config file sets, if any. A missing, unreadable or invalid key is simply not set. */
export function readToolRetentionFile(path: string): number | undefined {
  try {
    const stat = statSync(path, { throwIfNoEntry: false }); // follows a symlink, as readCaptureConfigFile does
    if (!stat || !stat.isFile()) return undefined;
    return toolDays((JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown> | null)?.tool_retention_days);
  } catch { return undefined; }
}

function replaceAtomically(requested: string, value: Record<string, unknown>): void {
  mkdirSync(join(requested, ".."), { recursive: true, mode: 0o700 });
  // A symlinked config file is written through to its target, so the rename never replaces the link itself (#1104).
  const path = lstatSync(requested, { throwIfNoEntry: false })?.isSymbolicLink() ? realPath(requested) : requested;
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

function rawConfig(path: string): Record<string, unknown> {
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })) return {};
    if (statSync(path).isFile()) {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    }
  } catch { /* A failed read must never authorize replacing an existing file. */ }
  // refusal-by-design: world-action restore the file or its symlink target before writing.
  throw new Error("Cannot update capture config. Restore a readable JSON object at the configured file or its link target, then retry amem capacity apply.");
}

/**
 * The single writer for capture config files (#1104): merges the given keys into the file in one atomic rename, so no append
 * reads an intermediate state. AC4: `tool_retention_days` stays exactly as found unless the caller names it: a write never
 * drops the key and never adds it to a file without it, so a `retention_days`-only file keeps its single window. A file with
 * neither window key gains none from a cap-only write, so the built-in windows keep applying to it.
 * #1114: a write that names a window never publishes a two-window file with `retention_days` below the authored floor, because an
 * older amem reads only that key and would evict quoted rows. `floorDays` is the caller's effective floor; without it the floor
 * comes from the memory home the file belongs to, and a window change to a file outside a known home is refused.
 */
export function writeCaptureWindowsFile(path: string, config: { capMb?: number; retentionDays?: number; toolRetentionDays?: number },
  defaults: { capMb: number; floorDays?: number; inheritedRetentionDays?: number }): { capMb?: number; retentionDays?: number; toolRetentionDays?: number } {
  const bad = (value: number | undefined) => value !== undefined && (!Number.isFinite(value) || value <= 0);
  if (bad(config.capMb)) throw new Error("capture.cap_mb must be a positive number; amem capacity apply proposes valid windows");
  if (bad(config.retentionDays)) throw new Error("capture.retention_days must be a positive number; amem capacity apply proposes valid windows");
  if (bad(config.toolRetentionDays)) throw new Error("capture.tool_retention_days must be a positive number; amem capacity apply proposes valid windows");
  const raw = rawConfig(path), next: Record<string, unknown> = { ...raw, cap_mb: config.capMb ?? positive(raw.cap_mb) ?? defaults.capMb };
  if (config.retentionDays !== undefined) next.retention_days = config.retentionDays;
  if (config.toolRetentionDays !== undefined) next.tool_retention_days = config.toolRetentionDays;
  if (config.retentionDays !== undefined || config.toolRetentionDays !== undefined)
    assertAuthoredFloor(path, next, defaults.inheritedRetentionDays, defaults.floorDays);
  replaceAtomically(path, next);
  const capMb = positive(next.cap_mb), retentionDays = positive(next.retention_days), toolRetentionDays = toolDays(next.tool_retention_days);
  return { ...(capMb === undefined ? {} : { capMb }), ...(retentionDays === undefined ? {} : { retentionDays }), ...(toolRetentionDays === undefined ? {} : { toolRetentionDays }) };
}

/** The memory home a capture config file belongs to: `<home>/capture-config.json` or `<home>/projects/<key>/machine/<id>/config.json`. */
function configHome(path: string): string | undefined {
  if (basename(path) === "capture-config.json") return dirname(path);
  const machine = dirname(dirname(path)), projects = dirname(dirname(machine));
  return basename(path) === "config.json" && basename(machine) === "machine" && basename(projects) === "projects" ? dirname(projects) : undefined;
}

/**
 * The write-time authored floor (#1114). A single-window file passes. A file left with only `tool_retention_days` inherits its
 * authored window, which an older amem may read differently: a known inherited window at or above the floor is written out as
 * `retention_days`; a shorter or unknown one is refused.
 */
function assertAuthoredFloor(path: string, next: Record<string, unknown>, inherited: number | undefined, callerFloor: number | undefined): void {
  if (toolDays(next.tool_retention_days) === undefined) return;
  const home = callerFloor === undefined ? configHome(path) : undefined;
  const floorDays = callerFloor ?? (home === undefined ? undefined : strictAuthoredFloorDays(home));
  if (floorDays === undefined) throw new Error(`the authored floor for ${path} is unknown because it is not a memory home's capture config; run amem capacity apply to preview valid windows`);
  const own = positive(next.retention_days), authored = own ?? inherited;
  if (authored === undefined || !(authored >= floorDays))
    throw new Error(`capture.retention_days (${authored ?? "not set"}) in ${path} would be below the ${floorDays}-day authored floor (candidate age plus shown grace); run amem capacity apply to preview valid windows`);
  if (own === undefined) next.retention_days = authored;
}

/**
 * Both effective windows for a shard directory without opening a store (shard file, home default, machine config, built-in),
 * through the same resolver CaptureStore uses, so the SessionStart cache and the store agree on the floored authored window.
 */
export function shardWindowDays(dir: string, base: string): { tool: number; authored: number } {
  // The SessionStart hook path: each file read once and bounded like the live store's 64 KiB check, so an oversized file
  // or symlink target cannot spend the hook budget; a present oversized file makes the cache unavailable.
  const shard = boundedConfig(join(dir, "config.json")), home = boundedConfig(join(base, "capture-config.json"));
  // The machine file matters only when neither capture file sets retention_days; the hook path skips loading it otherwise.
  const set = positive(shard.retention_days) ?? positive(home.retention_days);
  const machine = set !== undefined ? undefined : loadAmemConfig(base).config.capture.retentionDays;
  // #1129 T5: the settings file is the layer below amem.config.json capture.* and above the built-in.
  const settings = readCaptureSettings(base);
  const authored = positive(shard.retention_days) ?? positive(home.retention_days) ?? machine ?? captureSetting(settings, "retentionDays");
  return captureWindowDays(dir, base, authored, false, { shard, home, settings, ...(machine === undefined ? {} : { machineRetentionDays: machine }) });
}

/** A config object read only when the regular file (a symlink target included) is at most 64 KiB. */
function boundedConfig(path: string): Record<string, unknown> {
  let stat;
  try { stat = statSync(path, { throwIfNoEntry: false }); } catch { return {}; }
  if (!stat?.isFile()) return {};
  if (stat.size > 64 * 1024) {
    // refusal-by-design: world-action only the operator can shrink an oversized capture file.
    throw new Error("Capture config exceeds 64 KiB. Reduce the file to 64 KiB or less and retry.");
  }
  return readCaptureConfigObject(path);
}

/** Whether one config file sets `retention_days` (a valid value), the key every release reads. */
function setsRetention(path: string): boolean {
  try {
    const stat = statSync(path, { throwIfNoEntry: false }); // follows a symlink, as readCaptureConfigFile does
    if (!stat || !stat.isFile()) return false;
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
  return captureWindowDays(dir, base, authoredDays, explicitAuthored).tool;
}

/**
 * Both effective windows for a shard directory. A single window (a legacy `retention_days`-only file, a machine
 * `capture.retentionDays`, or an explicit host option) applies to every row unchanged. In a two-window configuration (a
 * `tool_retention_days` key or the built-in defaults) the resolver clamps the authored window to at least
 * the candidate age plus shown grace, so Record-derived candidates keep their quoted rows (#1104, #368); writers never rewrite it.
 */
export function captureWindowDays(dir: string, base: string | undefined, authoredDays: number, explicitAuthored = false,
  sources?: CaptureConfigSources): { tool: number; authored: number } {
  const settings = sources?.settings ?? (base === undefined ? {} : readCaptureSettings(base));
  const tool = twoWindowTool(dir, base, explicitAuthored, settings, sources);
  const safe = (days: number) => Math.min(days, CAPTURE_MAX_WINDOW_DAYS);
  if (tool === undefined) return { tool: safe(authoredDays), authored: safe(authoredDays) };
  const authored = safe(Math.max(authoredDays, authoredFloorDays(settings)));
  return { tool: Math.min(safe(tool), authored), authored };
}

/**
 * The config objects one decision reads, each file read once (#1104): CaptureStore takes its cap, both windows and the floor
 * decision from the same read, so a file changing between reads can never mix versions.
 */
export interface CaptureConfigSources { shard: Record<string, unknown>; home: Record<string, unknown>; machineRetentionDays?: number; settings?: CaptureSettings }
/** A window this large still yields a valid Date (about 27,000 years), so one huge value never disables the other cutoff. */
export const CAPTURE_MAX_WINDOW_DAYS = 10_000_000;

/** The configured or built-in tool window when the configuration has two windows; undefined for a single window. */
function twoWindowTool(dir: string, base: string | undefined, explicitAuthored: boolean, settings: CaptureSettings, sources?: CaptureConfigSources): number | undefined {
  if (sources) {
    const objects = [sources.shard, sources.home];
    if (explicitAuthored) { for (const o of objects) { const tool = toolDays(o.tool_retention_days); if (tool !== undefined) return tool; } return undefined; }
    for (const o of objects) {
      const tool = toolDays(o.tool_retention_days);
      if (tool !== undefined) return tool;
      if (positive(o.retention_days) !== undefined) return undefined;
    }
    // The settings file is new, so it always means two windows: its tool window, or the built-in one.
    return sources.machineRetentionDays !== undefined ? undefined : captureSetting(settings, "toolRetentionDays");
  }
  const files = [join(dir, "config.json"), ...(base === undefined ? [] : [join(base, "capture-config.json")])];
  // A host or library caller that names retentionDays explicitly asks for one window, as every earlier release gave it (AC2),
  // unless a capture config file sets the tool window.
  if (explicitAuthored) {
    for (const file of files) { const tool = readToolRetentionFile(file); if (tool !== undefined) return tool; }
    return undefined;
  }
  for (const file of files) {
    const tool = readToolRetentionFile(file);
    if (tool !== undefined) return tool;
    if (setsRetention(file)) return undefined;
  }
  // A machine configuration that sets capture.retentionDays is an explicit single window too: that file cannot carry the tool key.
  if (base !== undefined && loadAmemConfig(base).config.capture.retentionDays !== undefined) return undefined;
  return captureSetting(settings, "toolRetentionDays");
}

export interface CaptureCutoffs { tool: string; authored: string }
/** ISO cutoffs for both windows; an out-of-range window gives no cutoff (undefined) rather than an invalid date. */
export function captureCutoffs(now: number, toolDays: number, authoredDays: number): CaptureCutoffs | undefined {
  const tool = new Date(now - toolDays * DAY_MS), authored = new Date(now - authoredDays * DAY_MS);
  return Number.isFinite(tool.getTime()) && Number.isFinite(authored.getTime()) ? { tool: tool.toISOString(), authored: authored.toISOString() } : undefined;
}

/** The cap and window one capture config file sets, coerced as every release does. */
export const configValues = (parsed: Record<string, unknown>): Partial<CaptureConfig> => {
  const capMb = positive(parsed.cap_mb), retentionDays = positive(parsed.retention_days);
  return {
    ...(capMb !== undefined ? { capMb } : {}),
    ...(retentionDays !== undefined ? { retentionDays } : {}),
  };
};

/** A shard's cap and both windows from one read of its config files, and from `settings` when the caller already read them. */
export function readCaptureWindows(dir: string, base: string, settings?: CaptureSettings): CaptureConfig & { tool: number; authored: number } {
  const { config, sources } = effectiveCaptureConfig(dir, base, false, undefined, settings);
  return { ...config, ...captureWindowDays(dir, base, config.retentionDays, false, sources) };
}

/** The layered capture configuration of a shard, with the raw files it came from. */
export function effectiveCaptureConfig(dir: string | undefined, base?: string, includeHold = false, repoRoot?: string, snapshot?: CaptureSettings) {
  const home = base === undefined ? {} : readCaptureConfigObject(join(base, "capture-config.json"));
  const homeDefault = configValues(home);
  const shardRaw = dir === undefined ? {} : readCaptureConfigObject(join(dir, "config.json")), shard = configValues(shardRaw);
  const machine = base === undefined ? {} : loadAmemConfig(base).config.capture;
  // #1129 T5: the settings file sits below amem.config.json capture.* and above the built-ins.
  // GC and doctor supply snapshots only after strict validation.
  const { settings, homeRefused } = snapshot !== undefined || base === undefined
    ? { settings: snapshot ?? {}, homeRefused: false } : readCaptureSettingsSnapshot(base, repoRoot);
  return {
    settings, homeRefused,
    sources: { shard: shardRaw, home, settings, ...(machine.retentionDays === undefined ? {} : { machineRetentionDays: machine.retentionDays }) } as CaptureConfigSources,
    config: {
      capMb: shard.capMb ?? homeDefault.capMb ?? machine.capMb ?? captureSetting(settings, "capMb"),
      retentionDays: shard.retentionDays ?? homeDefault.retentionDays ?? machine.retentionDays ?? captureSetting(settings, "retentionDays"),
    },
    offloadHold: includeHold && dir !== undefined && base !== undefined && captureOffloadHold(dir, base, home),
  };
}
