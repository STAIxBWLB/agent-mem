/**
 * #1129 R2/R3: the one settings resolver. `resolveSetting` returns the effective value and where it came from; every reader
 * converts to it in the family tasks (settings-coverage.test.ts tracks the remaining direct reads).
 *
 * D1: the machine settings live in `<memoryHome()>/settings.json`, which 0.66.0 refuses for unknown keys.
 * D14 keeps those keys on write and ignores them on read. `amem.config.json` gains no keys and no reader floor is raised. A repository may narrow
 * repository-scoped keys through `<repo>/.amem/settings.json` (lower only), for the same reason kept apart from `.amem/config`.
 */
import { join } from "node:path";
import { lstatSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { MemoryConfigError, MAX_CONFIG_BYTES, loadAmemConfig, readPlain, repoConfigRoot } from "./config.ts";
import { hashJSON, withProfileLock, writeProfileJSON } from "./generation.ts";
import { canonicalPath } from "./platform.ts";
import { captureConfigNumber, captureWindowDays } from "./capture-windows.ts";
import { ignoredSettingsWarning, unknownSettings, authoredFloorDays, captureSettingsFrom, checkRelations, checkedSetting, validateSettingsObject, type ValidationSource, MemorySettingsError } from "./settings-file.ts";
import { GROUP_C, SETTINGS, settingDef, type FixedValue, type SettingDef, type SettingScope } from "./settings-registry.ts";

import { forgetScopedSettings, withoutSettingsScope } from "./settings-scope.ts";
import { scopedRead, SETTINGS_FILE, settingsPath } from "./settings-path.ts";
export { SETTINGS_FILE, settingsPath } from "./settings-path.ts";
export const REPO_SETTINGS_FILE = join(".amem", SETTINGS_FILE);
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
export interface ResolvedSetting { value: number | null; source: SettingSource }

const checked = (def: SettingDef, value: unknown, source: ValidationSource): number => checkedSetting(def.key, value, source);

/** One settings file: a flat JSON object of registry keys, validated by the same code capture's hook-path reader uses. */
function readSettingsFile(path: string, allowed?: (def: SettingDef) => boolean): Map<string, number> {
  let raw: unknown;
  try { raw = readPlain(path, path); }
  catch (error) {
    if (!(error instanceof MemoryConfigError)) throw error;
    // refusal-by-design: operator-knowledge Repair the named file before invoking the settings reader again.
    throw new MemorySettingsError(`${error.message}. See docs/configuration.md for the settings file.`, path, "it cannot be read as a plain JSON file");
  }
  if (raw === undefined) return new Map();
  return validateSettingsObject(raw, path, allowed && (key => {
    const def = settingDef(key)!;
    return allowed(def) ? undefined : `${key} has scope ${def.scope}; a repository may narrow only repository-narrow keys`;
  }));
}

export interface SettingsSnapshot {
  readonly home: ReadonlyMap<string, number>;
  readonly repo: ReadonlyMap<string, number>;
  readonly homePath: string;
  readonly repoPath: string | null;
}

/** Read and validate the machine (and repository) settings files, including the R3 relations. Throws MemoryConfigError. */
export function loadSettings(base: string, repoRoot?: string): SettingsSnapshot {
  const homePath = settingsPath(base), home = scopedRead(homePath, () => {
    const values = readSettingsFile(homePath);
    checkRelations(values, homePath);
    return values;
  });
  const repoPath = repoRoot === undefined ? null : join(repoRoot, REPO_SETTINGS_FILE);
  const repo = repoPath === null ? new Map<string, number>() : scopedRead(repoPath, () => readSettingsFile(repoPath, def => def.scope === "repository-narrow"));
  return { home, repo, homePath, repoPath };
}

export { checkRelations } from "./settings-file.ts";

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
/** The tool key counts only as captureWindowDays counts it: a finite positive JSON number. */
const validToolDays = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value) && value > 0;

function captureLayer(key: string, ctx: SettingsContext, snapshot: SettingsSnapshot): ResolvedSetting | undefined {
  if (key !== "capture.tool_retention_days" && key !== "capture.retention_days" && key !== "capture.cap_mb") return undefined;
  const shard = ctx.shardDir === undefined ? {} : captureFile(join(ctx.shardDir, "config.json"));
  const home = captureFile(join(ctx.base, "capture-config.json"));
  const machine = loadAmemConfig(ctx.base).config.capture;
  const settings = captureSettingsFrom(snapshot.home);
  const layer = (field: "cap_mb" | "retention_days", fromMachine: number | undefined, fromSettings: number | undefined, builtIn: number): ResolvedSetting & { value: number } => {
    const fromShard = captureConfigNumber(shard[field]); if (fromShard !== undefined) return { value: fromShard, source: "shard" };
    const fromHome = captureConfigNumber(home[field]); if (fromHome !== undefined) return { value: fromHome, source: "home" };
    if (fromMachine !== undefined) return { value: fromMachine, source: "home" };
    return fromSettings !== undefined ? { value: fromSettings, source: "home" } : { value: builtIn, source: "built-in" };
  };
  if (key === "capture.cap_mb") return layer("cap_mb", machine.capMb, snapshot.home.get("capture.cap_mb"), settingDef(key)!.default!);
  const authored = layer("retention_days", machine.retentionDays, settings.retentionDays, settingDef("capture.retention_days")!.default!);
  const windows = captureWindowDays(ctx.shardDir ?? ctx.base, ctx.base, authored.value, false,
    { shard, home, settings, ...(machine.retentionDays === undefined ? {} : { machineRetentionDays: machine.retentionDays }) });
  if (key === "capture.retention_days") return { value: windows.authored, source: authored.source };
  // The tool window's source: the first capture file that sets a window key, else the single machine window, else settings.
  for (const [file, source] of [[shard, "shard"], [home, "home"]] as const)
    if (validToolDays(file.tool_retention_days) || captureConfigNumber(file.retention_days) !== undefined) return { value: windows.tool, source };
  if (machine.retentionDays !== undefined || settings.toolRetentionDays !== undefined) return { value: windows.tool, source: "home" };
  return { value: windows.tool, source: windows.tool === settingDef(key)!.default ? "built-in" : authored.source };
}

function resolveWith(key: string, ctx: SettingsContext, snapshot: SettingsSnapshot): ResolvedSetting {
  const def = settingDef(key);
  if (!def) throw new Error(`unknown setting ${key}; run amem config show to list the setting keys`);
  const flag = ctx.cli?.[key];
  if (flag !== undefined) return { value: checked(def, flag, why => {
    throw new Error(`${why}; retry with a value in the range shown by amem config show`);
  }), source: "cli" };
  if (key === "review.recheck_days" || key === "review.unused_days" || key === "review.unused_rendered") {
    const review = loadAmemConfig(ctx.base).config.review;
    const legacy = review?.[key.slice("review.".length) as keyof typeof review];
    if (legacy !== undefined) return { value: legacy, source: "home" };
  }
  let resolved: ResolvedSetting = captureLayer(key, ctx, snapshot)
    ?? (snapshot.home.has(key) ? { value: snapshot.home.get(key)!, source: "home" } : { value: def.default, source: "built-in" });
  // D10: the advisor applies neither key below the candidate floor, and an unset split floor follows that floor.
  const splitFloor = key === "capacity.split_retention_floor_days";
  if (splitFloor || key === "capacity.retention_ceiling_days") {
    const floor = authoredFloorDays(captureSettingsFrom(snapshot.home));
    if (splitFloor && resolved.source === "built-in" || resolved.value! < floor)
      resolved = { value: floor, source: snapshot.home.has("candidates.age_days") || snapshot.home.has("candidates.shown_grace_days") ? "home" : "built-in" };
  }
  const narrowed = snapshot.repo.get(key);
  if (def.scope === "repository-narrow" && narrowed !== undefined && resolved.value !== null && narrowed < resolved.value) resolved = { value: narrowed, source: "repository" };
  // The older amem.config.json limits still lower the capture limits, as CaptureStore and the hooks apply them.
  const legacy = key === "capture.max_excerpt" ? "excerptBytes" : key === "capture.max_paths" ? "capturePaths" : undefined;
  if (legacy) {
    const limit = loadAmemConfig(ctx.base, ctx.repoRoot).config[legacy];
    if (limit !== undefined && limit < resolved.value!) resolved = { value: limit, source: loadAmemConfig(ctx.base).config[legacy] === limit ? "home" : "repository" };
  }
  // A lower recall.max_limit alone lowers the built-in evidence default, as in the MCP tool.
  const most = snapshot.home.get("recall.max_limit");
  if (key === "evidence.default_limit" && resolved.source === "built-in" && most !== undefined && most < resolved.value!) resolved = { value: most, source: "home" };
  return resolved;
}

/** The effective value of one registry key and its source. Throws MemoryConfigError on an invalid settings file. */
export function resolveSetting<K extends string>(key: K, ctx: SettingsContext):
  "mcp.idle_exit_ms" extends K ? ResolvedSetting : ResolvedSetting & { value: number };
export function resolveSetting(key: string, ctx: SettingsContext): ResolvedSetting {
  return resolveWith(key, ctx, loadSettings(ctx.base, ctx.repoRoot));
}

/** One validated snapshot for an operation, including all of its files and records. */
export function resolveSettings(keys: readonly string[], ctx: SettingsContext): ReadonlyMap<string, ResolvedSetting> {
  const snapshot = loadSettings(ctx.base, ctx.repoRoot);
  return new Map(keys.map(key => [key, resolveWith(key, ctx, snapshot)]));
}

/** Validate a capacity write using the same key ranges and relations as settings.json.
 * A legacy single window keeps its existing one-window semantics. */
export function validateCaptureUpdate(snapshot: SettingsSnapshot, splitFile: string | undefined, values: {
  capMb: number;
  retentionDays: number;
  toolRetentionDays?: number;
}): void {
  const cap = "capture.cap_mb", authored = "capture.retention_days", tool = "capture.tool_retention_days";
  const retry = (flags: string) => (why: string): never => {
    if (splitFile !== undefined) throw new Error(`amem capacity apply --split proposed invalid bounds for ${splitFile}: ${why}`);
    throw new Error(`${why}; rerun amem capacity apply with valid values for ${flags}`);
  };
  checked(settingDef(cap)!, values.capMb, retry("--cap-mb"));
  checked(settingDef(authored)!, values.retentionDays, retry("--retention-days"));
  if (values.toolRetentionDays === undefined) return;
  const next = new Map(snapshot.home);
  next.set(authored, values.retentionDays);
  next.set(tool, checked(settingDef(tool)!, values.toolRetentionDays, retry("--tool-retention-days")));
  checkRelations(next, retry("--retention-days and --tool-retention-days"));
}

export const AFTER_066: ReadonlySet<string> = new Set([
  "mcp.max_sessions", "skills.max_files", "skills.max_file_bytes", "ui.inbox.max_items", "ui.inbox.max_bytes",
  "ui.inbox.max_backoff_ms", "ui.inbox.min_start_ms", "ui.inbox.work_ms", "ui.plan_ms", "ui.undo_ms",
]);

interface SettingUpdate {
  settingsWarning?: string;
  compatibilityWarning?: string;
  key: string;
  current: ResolvedSetting;
  proposed: ResolvedSetting;
  value: number;
  fingerprint: string;
}

function prepareSettingUpdate(ctx: SettingsContext, key: string, raw: string) {
  const def = settingDef(key);
  if (!def) throw new Error(`unknown setting ${key}; run amem config show to list the setting keys`);
  const base = canonicalPath(ctx.base);
  const bound = { base, ...(ctx.repoRoot === undefined ? {} : { repoRoot: canonicalPath(ctx.repoRoot) }) };
  // A hand edit can change the file revision without changing its parsed values.
  const stat = lstatSync(settingsPath(base), { throwIfNoEntry: false, bigint: true });
  const revision = stat ? [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].map(String) : null;
  const snapshot = loadSettings(base, bound.repoRoot);
  const numeric = /^-?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:e[+-]?[0-9]+)?$/i.test(raw);
  const retry = (why: string): never => {
    throw new Error(`${why}; rerun amem config set ${key} with a value that satisfies these bounds`);
  };
  const value = checked(def, numeric ? Number(raw) : raw, retry);
  const home = new Map(snapshot.home).set(key, value);
  checkRelations(home, retry);
  const before = Object.fromEntries([...unknownSettings(snapshot.home), ...snapshot.home]);
  const next = { ...before, [key]: value };
  // Key sorting in writeProfileJSON preserves byte length. Its trailing newline counts too.
  const serialized = JSON.stringify(next, (_, item) => {
    // JSON.parse accepts exponents that overflow to Infinity, which would serialize as null.
    if (typeof item === "number" && !Number.isFinite(item))
      throw new Error("A number in settings.json cannot be preserved. Check its exponent and rerun amem config set without --confirm.");
    return item;
  });
  if (Buffer.byteLength(serialized) + 1 > MAX_CONFIG_BYTES)
    throw new Error(`The updated settings.json would exceed ${MAX_CONFIG_BYTES} bytes. Shorten the file and rerun amem config set without --confirm.`);
  const current = resolveWith(key, bound, snapshot);
  const proposed = resolveWith(key, bound, { ...snapshot, home });
  const fingerprint = hashJSON({ bound, revision, before, repo: Object.fromEntries([...unknownSettings(snapshot.repo), ...snapshot.repo]), key, value, current, proposed });
  const preview: SettingUpdate = { key, current, proposed, value, fingerprint };
  return { preview, path: snapshot.homePath, next, snapshot };
}

export function previewSettingUpdate(ctx: SettingsContext, key: string, raw: string, includeNames = false): SettingUpdate {
  const { preview, snapshot } = prepareSettingUpdate(ctx, key, raw);
  const warning = ignoredSettingsWarning([snapshot.home, snapshot.repo], includeNames);
  if (warning) preview.settingsWarning = warning;
  if (AFTER_066.has(key))
    preview.compatibilityWarning = `amem 0.66.0 refuses a settings.json containing ${key}. Upgrade every amem sharing this memory home first.`;
  return preview;
}

export async function applySettingUpdate(ctx: SettingsContext, key: string, raw: string, fingerprint: string,
  preflight: (preview: SettingUpdate) => void): Promise<SettingUpdate> {
  const base = canonicalPath(ctx.base), bound = { ...ctx, base };
  const verify = () => {
    // Outside the command's snapshot: this check must see an edit made since, or the write below would undo it.
    const update = withoutSettingsScope(() => prepareSettingUpdate(bound, key, raw));
    if (update.preview.fingerprint !== fingerprint)
      throw new Error("settings preview changed; run amem config set again without --confirm");
    preflight(update.preview);
    return update;
  };
  verify();
  mkdirSync(base, { mode: 0o700, recursive: true });
  return withProfileLock(base, () => {
    const { preview, path, next } = verify();
    writeProfileJSON(path, next);
    forgetScopedSettings(path);
    return preview;
  });
}

export interface SettingReportRow {
  key: string; family: string; unit: string; value: number | null; source: SettingSource;
  default: number | null; min: number; max: number; scope: SettingScope; group: "A" | "B";
}
export interface SettingsReport { settingsWarning?: string; settings: SettingReportRow[]; fixed: FixedValue[]; files: { home: string; repository: string | null } }

/** Every registry key with its effective value, source, range and scope, plus the fixed (group C) values. Backs `amem config show`. */
export function settingsReport(ctx: SettingsContext, includeNames = false): SettingsReport {
  const snapshot = loadSettings(ctx.base, ctx.repoRoot);
  const settingsWarning = ignoredSettingsWarning([snapshot.home, snapshot.repo], includeNames);
  return {
    ...(settingsWarning && { settingsWarning }),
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
  if (report.settingsWarning) lines.push(report.settingsWarning, "");
  let family = "";
  for (const row of report.settings) {
    if (row.family !== family) { family = row.family; lines.push(`${family}:`); }
    lines.push(`  ${row.key} = ${row.value ?? "unset"} (${row.source}; ${row.min}..${row.max} ${row.unit}; default ${row.default ?? "unset"}; ${row.scope}${row.group === "B" ? ", lower only" : ""})`);
  }
  lines.push("", "fixed (not configurable):");
  for (const fixed of report.fixed) lines.push(`  ${fixed.name} = ${fixed.value}: ${fixed.reason}`);
  return lines.join("\n");
}
