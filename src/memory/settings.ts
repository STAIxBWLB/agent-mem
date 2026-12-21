/**
 * #1129 R2/R3: the one settings resolver. `resolveSetting` returns the effective value and where it came from; every reader
 * converts to it in the family tasks (settings-coverage.test.ts tracks the remaining direct reads).
 *
 * D1: the machine settings live in `<memoryHome()>/settings.json`, a file no released amem parses, so older readers on a
 * shared home never refuse it. `amem.config.json` gains no keys and no reader floor is raised. A repository may narrow
 * repository-scoped keys through `<repo>/.amem/settings.json` (lower only), for the same reason kept apart from `.amem/config`.
 */
import { join } from "node:path";
import { lstatSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { MemoryConfigError, MAX_CONFIG_BYTES, loadAmemConfig, readPlain, repoConfigRoot } from "./config.ts";
import { hashJSON, withProfileLock, writeProfileJSON } from "./generation.ts";
import { canonicalPath } from "./platform.ts";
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
export interface ResolvedSetting { value: number | null; source: SettingSource }

export function settingsPath(base: string): string { return join(base, SETTINGS_FILE); }

// File readers own repair advice. Proposed values use the same checks with a command-specific retry.
type ValidationSource = string | ((why: string) => never);
const fail = (source: ValidationSource, why: string): never => {
  if (typeof source === "function") return source(why);
  // refusal-by-design: operator-knowledge Only the operator can repair a malformed settings file.
  throw new MemoryConfigError(`${source}: ${why}; fix or remove it (see docs/configuration.md for the settings file)`, source);
};
const range = (def: SettingDef) => def.group === "B"
  ? `${def.integer ? "a whole number" : "a number"} from ${def.min} to ${def.max} (group B: can only be lowered below the built-in ${def.default})`
  : `${def.integer ? "a whole number" : "a number"} from ${def.min} to ${def.max}`;

function checked(def: SettingDef, value: unknown, source: ValidationSource): number {
  if (typeof value !== "number" || !Number.isFinite(value) || (def.integer && !Number.isSafeInteger(value)) || value < def.min || value > def.max)
    return fail(source, `${def.key} is ${JSON.stringify(value)}; allowed: ${range(def)}`);
  return value;
}

/** One settings file: a flat JSON object of registry keys. Unknown keys and out-of-range values refuse the file. */
function readSettingsFile(path: string, allowed?: (def: SettingDef) => boolean): Map<string, number> {
  let raw: unknown;
  try { raw = readPlain(path, path); }
  catch (error) {
    if (!(error instanceof MemoryConfigError)) throw error;
    // refusal-by-design: operator-knowledge Repair the named file before invoking the settings reader again.
    throw new MemoryConfigError(`${error.message}. See docs/configuration.md for the settings file.`, path);
  }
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

const builtin = (key: string): number => settingDef(key)!.default!;

/**
 * #1129 R3 relations over one file's values (unset keys take their built-ins). Refused, never clamped. Capture-file values keep
 * their shipped read-ups (D3 authored floor, tool window never longer than authored) and are not judged here.
 */
export function checkRelations(values: ReadonlyMap<string, number>, source: ValidationSource): void {
  const v = (key: string) => values.get(key) ?? builtin(key);
  const named = (...keys: string[]) => keys.some(key => values.has(key));
  if (named("capture.tool_retention_days", "capture.retention_days") && v("capture.tool_retention_days") > v("capture.retention_days"))
    fail(source, `capture.tool_retention_days (${v("capture.tool_retention_days")}) must be at most capture.retention_days (${v("capture.retention_days")})`);
  // D3: the authored floor is derived from the candidate lifecycle (age plus due window, 37 days built in), so no candidate
  // can outlive the capture rows it quotes before it has been shown (AC4).
  const floor = v("candidates.age_days") + v("candidates.due_days");
  if (named("capture.retention_days", "candidates.age_days", "candidates.due_days") && v("capture.retention_days") < floor)
    fail(source, `capture.retention_days (${v("capture.retention_days")}) must be at least candidates.age_days + candidates.due_days (${floor})`);
  if (named("capacity.retention_ceiling_days", "capacity.split_retention_floor_days") && v("capacity.retention_ceiling_days") < v("capacity.split_retention_floor_days"))
    fail(source, `capacity.retention_ceiling_days (${v("capacity.retention_ceiling_days")}) must be at least capacity.split_retention_floor_days (${v("capacity.split_retention_floor_days")})`);
  const hook = v("capture.busy_timeout_ms") + v("capture.evict_max_ms") + v("capture.spool_drain_ms");
  if (named("hook.handler_ms", "capture.busy_timeout_ms", "capture.evict_max_ms", "capture.spool_drain_ms") && (hook > v("hook.handler_ms") || v("hook.handler_ms") > HOOK_BUDGET_MS))
    fail(source, `capture.busy_timeout_ms + capture.evict_max_ms + capture.spool_drain_ms (${hook}) must fit inside hook.handler_ms (${v("hook.handler_ms")}), itself within the ${HOOK_BUDGET_MS} ms hook budget`);
}

/** A capture config object read leniently, as the capture store does: a missing, oversized or malformed file is unset. */
function captureFile(path: string): Record<string, unknown> {
  try {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > MAX_CONFIG_BYTES) return {};
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}
const positive = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;

/** #1104 precedence for the capture keys: shard config.json > home capture-config.json > amem.config.json capture.* > settings file. */
function captureLayer(key: string, ctx: SettingsContext, snapshot: SettingsSnapshot): ResolvedSetting | undefined {
  const shard = ctx.shardDir === undefined ? {} : captureFile(join(ctx.shardDir, "config.json"));
  const home = captureFile(join(ctx.base, "capture-config.json"));
  if (key === "capture.tool_retention_days") {
    // AC2: the first capture file that sets either window key decides; one with only retention_days keeps a single window.
    for (const [file, source] of [[shard, "shard"], [home, "home"]] as const) {
      const tool = positive(file.tool_retention_days), authored = positive(file.retention_days);
      if (tool !== undefined || authored !== undefined) return { value: tool ?? authored!, source };
    }
    return undefined;
  }
  const field = key === "capture.cap_mb" ? "cap_mb" : key === "capture.retention_days" ? "retention_days" : undefined;
  if (field === undefined) return undefined;
  const fromShard = positive(shard[field]); if (fromShard !== undefined) return { value: fromShard, source: "shard" };
  const fromHome = positive(home[field]); if (fromHome !== undefined) return { value: fromHome, source: "home" };
  const machine = loadAmemConfig(ctx.base).config.capture;
  const fromMachine = field === "cap_mb" ? machine.capMb : machine.retentionDays;
  return fromMachine === undefined ? undefined : { value: fromMachine, source: "home" };
}

function resolveWith(key: string, ctx: SettingsContext, snapshot: SettingsSnapshot): ResolvedSetting {
  const def = settingDef(key);
  if (!def) throw new Error(`unknown setting ${key}; run amem config show to list the setting keys`);
  const flag = ctx.cli?.[key];
  if (flag !== undefined) return { value: checked(def, flag, why => {
    throw new Error(`${why}; retry with a value in the range shown by amem config show`);
  }), source: "cli" };
  let resolved: ResolvedSetting = captureLayer(key, ctx, snapshot)
    ?? (snapshot.home.has(key) ? { value: snapshot.home.get(key)!, source: "home" } : { value: def.default, source: "built-in" });
  if (key === "capture.tool_retention_days") {
    // Shipped behavior (#1104): the tool window is never longer than the authored window.
    const authored = resolveWith("capture.retention_days", { ...ctx, cli: undefined }, snapshot).value;
    if (resolved.value !== null && authored !== null && resolved.value > authored) resolved = { value: authored, source: resolved.source };
  }
  const narrowed = snapshot.repo.get(key);
  if (def.scope === "repository-narrow" && narrowed !== undefined && resolved.value !== null && narrowed < resolved.value) resolved = { value: narrowed, source: "repository" };
  return resolved;
}

/** The effective value of one registry key and its source. Throws MemoryConfigError on an invalid settings file. */
export function resolveSetting<K extends string>(key: K, ctx: SettingsContext):
  "mcp.idle_exit_ms" extends K ? ResolvedSetting : ResolvedSetting & { value: number };
export function resolveSetting(key: string, ctx: SettingsContext): ResolvedSetting {
  return resolveWith(key, ctx, loadSettings(ctx.base, ctx.repoRoot));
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

interface SettingUpdate {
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
  const before = Object.fromEntries(snapshot.home), next = Object.fromEntries(home);
  const current = resolveWith(key, bound, snapshot);
  const proposed = resolveWith(key, bound, { ...snapshot, home });
  const fingerprint = hashJSON({ bound, revision, before, repo: Object.fromEntries(snapshot.repo), key, value, current, proposed });
  const preview: SettingUpdate = { key, current, proposed, value, fingerprint };
  return { preview, path: snapshot.homePath, next };
}

export function previewSettingUpdate(ctx: SettingsContext, key: string, raw: string): SettingUpdate {
  return prepareSettingUpdate(ctx, key, raw).preview;
}

export async function applySettingUpdate(ctx: SettingsContext, key: string, raw: string, fingerprint: string,
  preflight: (preview: SettingUpdate) => void): Promise<SettingUpdate> {
  const base = canonicalPath(ctx.base), bound = { ...ctx, base };
  const verify = () => {
    const update = prepareSettingUpdate(bound, key, raw);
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
    return preview;
  });
}

export interface SettingReportRow {
  key: string; family: string; unit: string; value: number | null; source: SettingSource;
  default: number | null; min: number; max: number; scope: SettingScope; group: "A" | "B";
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
    lines.push(`  ${row.key} = ${row.value ?? "unset"} (${row.source}; ${row.min}..${row.max} ${row.unit}; default ${row.default ?? "unset"}; ${row.scope}${row.group === "B" ? ", lower only" : ""})`);
  }
  lines.push("", "fixed (not configurable):");
  for (const fixed of report.fixed) lines.push(`  ${fixed.name} = ${fixed.value}: ${fixed.reason}`);
  return lines.join("\n");
}
