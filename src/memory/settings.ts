/**
 * #1129 R2/R3: the one settings resolver. `resolveSetting` returns the effective value and where it came from; every reader
 * converts to it in the family tasks (settings-coverage.test.ts tracks the remaining direct reads).
 *
 * D1: the machine settings live in `<memoryHome()>/settings.json`, a file no released amem parses, so older readers on a
 * shared home never refuse it. `amem.config.json` gains no keys and no reader floor is raised. A repository may narrow
 * repository-scoped keys through `<repo>/.amem/settings.json` (lower only), for the same reason kept apart from `.amem/config`.
 */
import { join } from "node:path";
import { readFileSync, statSync } from "node:fs";
import { MemoryConfigError, MAX_CONFIG_BYTES, loadAmemConfig, readPlain, repoConfigRoot } from "./config.ts";
import { captureConfigNumber, captureWindowDays } from "./capture-windows.ts";
import { GROUP_C, HOOK_BUDGET_MS, SETTINGS, settingDef, type FixedValue, type SettingDef, type SettingScope } from "./settings-registry.ts";

export const SETTINGS_FILE = "settings.json";
export const REPO_SETTINGS_FILE = join(".amem", "settings.json");
export type SettingSource = "built-in" | "home" | "shard" | "repository" | "cli";

export interface SettingsContext {
  base: string;
  /** A capture shard directory: its `config.json` outranks the home capture files (#1104 precedence). */
  shardDir?: string;
  /** The repository root whose `.amem/settings.json` may narrow repository-scoped keys. */
  repoRoot?: string;
  /** Per-run flag values; they win for that run and are validated like file values. */
  cli?: Readonly<Record<string, number>>;
}
export interface ResolvedSetting { value: number; source: SettingSource }

export function settingsPath(base: string): string { return join(base, SETTINGS_FILE); }

const fail = (file: string, why: string): never => { throw new MemoryConfigError(`${file}: ${why}; fix or remove it (amem config show lists every key and range)`, file); };
const range = (def: SettingDef) => def.group === "B"
  ? `${def.integer ? "a whole number" : "a number"} from ${def.min} to ${def.max} (group B: can only be lowered below the built-in ${def.default})`
  : `${def.integer ? "a whole number" : "a number"} from ${def.min} to ${def.max}`;

function checked(def: SettingDef, value: unknown, file: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || (def.integer && !Number.isSafeInteger(value)) || value < def.min || value > def.max)
    return fail(file, `${def.key} is ${JSON.stringify(value)}; allowed: ${range(def)}`);
  return value;
}

/** One settings file: a flat JSON object of registry keys. Unknown keys and out-of-range values refuse the file. */
function readSettingsFile(path: string, allowed?: (def: SettingDef) => boolean): Map<string, number> {
  const raw = readPlain(path, path);
  const out = new Map<string, number>();
  if (raw === undefined) return out;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail(path, "is not a JSON object");
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const def = settingDef(key);
    if (!def) return fail(path, `unknown key ${JSON.stringify(key)}`);
    if (allowed && !allowed(def)) return fail(path, `${key} has scope ${def.scope}; a repository may narrow only repository-narrow keys`);
    out.set(key, checked(def, value, path));
  }
  return out;
}

export interface SettingsSnapshot {
  readonly home: ReadonlyMap<string, number>;
  readonly repo: ReadonlyMap<string, number>;
  readonly homePath: string;
  readonly repoPath: string | null;
}

/** Read and validate the machine (and repository) settings files, including the R3 relations. Throws MemoryConfigError. */
export function loadSettings(base: string, repoRoot?: string): SettingsSnapshot {
  const homePath = settingsPath(base), home = readSettingsFile(homePath);
  checkRelations(home, homePath);
  const repoPath = repoRoot === undefined ? null : join(repoRoot, REPO_SETTINGS_FILE);
  const repo = repoPath === null ? new Map<string, number>() : readSettingsFile(repoPath, def => def.scope === "repository-narrow");
  return { home, repo, homePath, repoPath };
}

const builtin = (key: string): number => settingDef(key)!.default;

/**
 * #1129 R3 relations over one file's values (unset keys take their built-ins). Refused, never clamped. Capture-file values keep
 * their shipped read-ups (D3 authored floor, tool window never longer than authored) and are not judged here.
 */
export function checkRelations(values: ReadonlyMap<string, number>, file: string): void {
  const v = (key: string) => values.get(key) ?? builtin(key);
  const named = (...keys: string[]) => keys.some(key => values.has(key));
  if (named("capture.tool_retention_days", "capture.retention_days") && v("capture.tool_retention_days") > v("capture.retention_days"))
    fail(file, `capture.tool_retention_days (${v("capture.tool_retention_days")}) must be at most capture.retention_days (${v("capture.retention_days")})`);
  // D3: the authored floor is derived from the candidate lifecycle (age plus due window, 37 days built in), so no candidate
  // can outlive the capture rows it quotes before it has been shown (AC4).
  const floor = v("candidates.age_days") + v("candidates.due_days");
  if (named("capture.retention_days", "candidates.age_days", "candidates.due_days") && v("capture.retention_days") < floor)
    fail(file, `capture.retention_days (${v("capture.retention_days")}) must be at least candidates.age_days + candidates.due_days (${floor})`);
  if (named("capacity.retention_ceiling_days", "capacity.split_retention_floor_days") && v("capacity.retention_ceiling_days") < v("capacity.split_retention_floor_days"))
    fail(file, `capacity.retention_ceiling_days (${v("capacity.retention_ceiling_days")}) must be at least capacity.split_retention_floor_days (${v("capacity.split_retention_floor_days")})`);
  const hook = v("capture.busy_timeout_ms") + v("capture.evict_max_ms") + v("capture.spool_drain_ms");
  if (named("hook.handler_ms", "capture.busy_timeout_ms", "capture.evict_max_ms", "capture.spool_drain_ms") && (hook > v("hook.handler_ms") || v("hook.handler_ms") > HOOK_BUDGET_MS))
    fail(file, `capture.busy_timeout_ms + capture.evict_max_ms + capture.spool_drain_ms (${hook}) must fit inside hook.handler_ms (${v("hook.handler_ms")}), itself within the ${HOOK_BUDGET_MS} ms hook budget`);
}

/** A capture config object read as the capture store reads it: a missing, oversized or malformed file is unset. */
function captureFile(path: string): Record<string, unknown> {
  try {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > MAX_CONFIG_BYTES) return {};
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}

/**
 * #1104 precedence for the capture keys: shard config.json > home capture-config.json > amem.config.json capture.* > settings
 * file > built-in. The windows come from captureWindowDays itself, so `config show` and every reader report the same effective
 * values: a single legacy window, the authored floor read-up and the tool window read-down (#1129 T5 parity).
 */
function captureLayer(key: string, ctx: SettingsContext, snapshot: SettingsSnapshot): ResolvedSetting | undefined {
  if (key !== "capture.tool_retention_days" && key !== "capture.retention_days" && key !== "capture.cap_mb") return undefined;
  const shard = ctx.shardDir === undefined ? {} : captureFile(join(ctx.shardDir, "config.json"));
  const home = captureFile(join(ctx.base, "capture-config.json"));
  const machine = loadAmemConfig(ctx.base).config.capture;
  const settings = { ...(snapshot.home.has("capture.tool_retention_days") ? { toolRetentionDays: snapshot.home.get("capture.tool_retention_days")! } : {}),
    ...(snapshot.home.has("capture.retention_days") ? { retentionDays: snapshot.home.get("capture.retention_days")! } : {}) };
  const layer = (field: "cap_mb" | "retention_days", fromMachine: number | undefined, fromSettings: number | undefined, builtIn: number): ResolvedSetting => {
    const fromShard = captureConfigNumber(shard[field]); if (fromShard !== undefined) return { value: fromShard, source: "shard" };
    const fromHome = captureConfigNumber(home[field]); if (fromHome !== undefined) return { value: fromHome, source: "home" };
    if (fromMachine !== undefined) return { value: fromMachine, source: "home" };
    return fromSettings !== undefined ? { value: fromSettings, source: "home" } : { value: builtIn, source: "built-in" };
  };
  if (key === "capture.cap_mb") return layer("cap_mb", machine.capMb, snapshot.home.get("capture.cap_mb"), settingDef(key)!.default);
  const authored = layer("retention_days", machine.retentionDays, settings.retentionDays, settingDef("capture.retention_days")!.default);
  const windows = captureWindowDays(ctx.shardDir ?? ctx.base, ctx.base, authored.value, false,
    { shard, home, settings, ...(machine.retentionDays === undefined ? {} : { machineRetentionDays: machine.retentionDays }) });
  if (key === "capture.retention_days") return { value: windows.authored, source: authored.source };
  // The tool window's source: the first capture file that sets a window key, else the single machine window, else settings.
  for (const [file, source] of [[shard, "shard"], [home, "home"]] as const)
    if (typeof file.tool_retention_days === "number" || captureConfigNumber(file.retention_days) !== undefined) return { value: windows.tool, source };
  if (machine.retentionDays !== undefined || settings.toolRetentionDays !== undefined) return { value: windows.tool, source: "home" };
  return { value: windows.tool, source: windows.tool === settingDef(key)!.default ? "built-in" : authored.source };
}

function resolveWith(key: string, ctx: SettingsContext, snapshot: SettingsSnapshot): ResolvedSetting {
  const def = settingDef(key);
  if (!def) throw new Error(`unknown setting ${key}; run amem config show to list the setting keys`);
  const flag = ctx.cli?.[key];
  if (flag !== undefined) return { value: checked(def, flag, `--${key}`), source: "cli" };
  let resolved: ResolvedSetting = captureLayer(key, ctx, snapshot)
    ?? (snapshot.home.has(key) ? { value: snapshot.home.get(key)!, source: "home" } : { value: def.default, source: "built-in" });
  const narrowed = snapshot.repo.get(key);
  if (def.scope === "repository-narrow" && narrowed !== undefined && narrowed < resolved.value) resolved = { value: narrowed, source: "repository" };
  return resolved;
}

/** The effective value of one registry key and its source. Throws MemoryConfigError on an invalid settings file. */
export function resolveSetting(key: string, ctx: SettingsContext): ResolvedSetting {
  return resolveWith(key, ctx, loadSettings(ctx.base, ctx.repoRoot));
}

export interface SettingReportRow {
  key: string; family: string; unit: string; value: number; source: SettingSource;
  default: number; min: number; max: number; scope: SettingScope; group: "A" | "B";
}
export interface SettingsReport { settings: SettingReportRow[]; fixed: FixedValue[]; files: { home: string; repository: string | null } }

/** Every registry key with its effective value, source, range and scope, plus the fixed (group C) values. Backs `amem config show`. */
export function settingsReport(ctx: SettingsContext): SettingsReport {
  const snapshot = loadSettings(ctx.base, ctx.repoRoot);
  return {
    settings: SETTINGS.map(def => {
      const { value, source } = resolveWith(def.key, ctx, snapshot);
      return { key: def.key, family: def.family, unit: def.unit, value, source, default: def.default, min: def.min, max: def.max, scope: def.scope, group: def.group };
    }),
    fixed: [...GROUP_C],
    files: { home: snapshot.homePath, repository: snapshot.repoPath },
  };
}

/** The repository root for `cwd`, if any; `amem config show` narrows with it as the readers will. */
export function settingsRepoRoot(cwd: string): string | undefined { return repoConfigRoot(cwd); }

export function settingsReportText(report: SettingsReport): string {
  const lines = [`settings: ${report.files.home}${report.files.repository ? ` (repository: ${report.files.repository})` : ""}`, ""];
  let family = "";
  for (const row of report.settings) {
    if (row.family !== family) { family = row.family; lines.push(`${family}:`); }
    lines.push(`  ${row.key} = ${row.value} (${row.source}; ${row.min}..${row.max} ${row.unit}; default ${row.default}; ${row.scope}${row.group === "B" ? ", lower only" : ""})`);
  }
  lines.push("", "fixed (not configurable):");
  for (const fixed of report.fixed) lines.push(`  ${fixed.name} = ${fixed.value}: ${fixed.reason}`);
  return lines.join("\n");
}
