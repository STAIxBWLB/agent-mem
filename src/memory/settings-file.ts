/**
 * #1129 T5: the capture keys of the machine settings file (`<memoryHome()>/settings.json`), readable on the hook path. This
 * module imports nothing from the settings registry, which loads every defining module: the SessionStart and capture hooks
 * reach capture-windows.ts and must not pay for that. The registry imports the built-ins and ranges from here, so nothing is
 * copied, and `loadSettings` stays the one strict reader: it refuses an invalid file for configuration commands.
 *
 * Capture and ingest can continue with fallback values, but a refused home file must never authorize eviction (#1249).
 */
import { join } from "node:path";
import { type AmemConfig, MemoryConfigError, readPlain } from "./config.ts";
import { inSettingsScope, scopedRead } from "./settings-path.ts";

/** Built-in tool window (#1104). */
export const CAPTURE_DEFAULT_TOOL_RETENTION_DAYS = 14;
/** Built-in authored window (ruled option A, 2026-12-20). Candidates live 30 days plus a 7-day shown grace (#368). */
export const CAPTURE_SHORT_TERM_AUTHORED_DAYS = 45;
export const CAPTURE_DEFAULT_RETENTION_DAYS = CAPTURE_SHORT_TERM_AUTHORED_DAYS;
export const CAPTURE_DEFAULT_CAP_MB = 512;
/** `amem status` counts authored rows that age out within this many days. */
export const CAPTURE_AGE_OUT_NOTICE_DAYS = 7;

/** Ranges the registry declares for these keys and this reader enforces. */
export const CAPTURE_SETTING_RANGES = {
  "capture.tool_retention_days": { min: 1, max: 3650 },
  "capture.retention_days": { min: 1, max: 3650 },
  "capture.cap_mb": { min: 1, max: 1_048_576 },
  "capture.age_out_notice_days": { min: 1, max: 365 },
} as const;

export interface CaptureSettings {
  toolRetentionDays?: number;
  retentionDays?: number;
  capMb?: number;
  ageOutNoticeDays?: number;
  /** For the derived authored floor (#810, D3): candidate age and shown grace, when the file sets them. */
  candidateAgeDays?: number;
  shownGraceDays?: number;
  /** #1129 T10: limits a file can only lower; `captureLimit` gives the built-in when absent. */
  maxExcerpt?: number;
  maxPaths?: number;
  busyTimeoutMs?: number;
  evictMaxMs?: number;
  spoolDrainMs?: number;
}

/**
 * Every registry key's bounds, kept here so the strict reader (`loadSettings`) and this hook-path reader validate a file the
 * same way: a file `loadSettings` refuses is never applied by capture either (#1129 T5 review). settings.test.ts checks this
 * table against the registry key by key; a family task that adds a registry key adds its bounds here too.
 */
export const SETTING_BOUNDS: Readonly<Record<string, { min: number; max: number; integer: boolean }>> = {
  "ui.inbox.max_items": { min: 1, max: 50, integer: true },
  "ui.inbox.max_bytes": { min: 4_096, max: 65_536, integer: true },
  "ui.inbox.work_ms": { min: 1_000, max: 30_000, integer: true },
  "ui.inbox.min_start_ms": { min: 30_000, max: 300_000, integer: true },
  "ui.inbox.max_backoff_ms": { min: 30_000, max: 900_000, integer: true },
  "ui.undo_ms": { min: 1_000, max: 60_000, integer: true },
  "ui.plan_ms": { min: 1_000, max: 120_000, integer: true },
  "mcp.max_sessions": { min: 1, max: 64, integer: true },
  "skills.max_files": { min: 1, max: 256, integer: true },
  "skills.max_file_bytes": { min: 1_024, max: 1_048_576, integer: true },
  "mcp.idle_exit_ms": { min: 0, max: 2_147_483_647, integer: true },
  "capacity.disk_share": { min: Number.MIN_VALUE, max: 1, integer: false },
  "gc.batches": { min: 1, max: 1000, integer: true },
  "brief.bytes": { min: 1, max: 8192, integer: true },
  "list.limit": { min: 1, max: 100, integer: true },
  "search.limit": { min: 1, max: 100, integer: true },
  "usage.limit": { min: 1, max: 100, integer: true },
  "vault_candidates.limit": { min: 1, max: 100, integer: true },
  "review.targets_limit": { min: 1, max: 500, integer: true },
  "review.list_limit": { min: 1, max: 500, integer: true },
  "import.claude_mem_limit": { min: 1, max: Number.MAX_SAFE_INTEGER, integer: true },
  "project.export_page_limit": { min: 1, max: 20_000, integer: true },
  "goal.lease_ms": { min: 60000, max: 604800000, integer: true },
  "capture.tool_retention_days": { min: 1, max: 3650, integer: true },
  "capture.retention_days": { min: 1, max: 3650, integer: true },
  "capture.cap_mb": { min: 1, max: 1048576, integer: true },
  "capture.age_out_notice_days": { min: 1, max: 365, integer: true },
  "candidates.age_days": { min: 1, max: 3650, integer: true },
  "candidates.shown_grace_days": { min: 1, max: 3650, integer: true },
  "review.recheck_days": { min: 1, max: 36500, integer: true },
  "review.unused_days": { min: 1, max: 90, integer: true },
  "review.unused_rendered": { min: 1, max: 1000000, integer: true },
  "review_import.decided_days": { min: 1, max: 3650, integer: true },
  "candidates.due_days": { min: 1, max: 3650, integer: true },
  "candidates.retention_count": { min: 1, max: 500, integer: true },
  "candidates.retention_days": { min: 1, max: 3650, integer: true },
  "counters.retention_count": { min: 1, max: 1000000, integer: true },
  "counters.retention_days": { min: 1, max: 3650, integer: true },
  "decay.days": { min: 1, max: 3650, integer: true },
  "metrics.max_bytes": { min: 16384, max: 8388608, integer: true },
  "empty_shards.idle_ms": { min: 60000, max: 31536000000, integer: true },
  "empty_shards.retired_grace_ms": { min: 60000, max: 604800000, integer: true },
  "doctor.old_scratch_age_ms": { min: 3600000, max: 31536000000, integer: true },
  "capacity.activity_half_life_days": { min: 1, max: 3650, integer: true },
  "capacity.activity_floor": { min: 0, max: 1, integer: false },
  "capacity.split_horizon_days": { min: 1, max: 3650, integer: true },
  "capacity.growth_days": { min: 1, max: 365, integer: true },
  "capacity.hook_rss_mb": { min: 1, max: 150, integer: true },
  "capacity.hook_p95_ms": { min: 1, max: 150, integer: true },
  "capacity.retention_ceiling_days": { min: 1, max: 365, integer: true },
  "capacity.split_retention_floor_days": { min: 1, max: 3650, integer: true },
  "sync.interval_ms": { min: 60000, max: 604800000, integer: true },
  "sync.backoff_base_ms": { min: 60000, max: 86400000, integer: true },
  "sync.backoff_cap_ms": { min: 60000, max: 2592000000, integer: true },
  "sync.max_failures": { min: 1, max: 1000, integer: true },
  "sync.if_due_deadline_ms": { min: 1000, max: 600000, integer: true },
  "doctor.capture_stale_ms": { min: 3600000, max: 31536000000, integer: true },
  "doctor.sync_stale_ms": { min: 3600000, max: 31536000000, integer: true },
  "doctor.session_coverage_days": { min: 1, max: 365, integer: true },
  "ranking.conversation_weight": { min: 0.1, max: 10, integer: false },
  "ranking.record_weight": { min: 0.1, max: 10, integer: false },
  "ranking.month_days": { min: 1, max: 365, integer: true },
  "ranking.tier_long_weight": { min: 0.1, max: 10, integer: false },
  "ranking.tier_capture_weight": { min: 0.1, max: 10, integer: false },
  "ranking.tier_default_weight": { min: 0.1, max: 10, integer: false },
  "brief.session_tokens": { min: 256, max: 8192, integer: true },
  "brief.session_pages": { min: 1, max: 32, integer: true },
  "brief.handoff_bytes": { min: 512, max: 16384, integer: true },
  "brief.work_bytes": { min: 4096, max: 65536, integer: true },
  "brief.intent_bytes": { min: 256, max: 8192, integer: true },
  "evidence.default_bytes": { min: 256, max: 8192, integer: true },
  "evidence.default_limit": { min: 1, max: 20, integer: true },
  "recall.default_limit": { min: 1, max: 100, integer: true },
  "recall.max_limit": { min: 1, max: 100, integer: true }, // group B: max is the built-in
  "store.list_limit": { min: 1, max: 5000, integer: true },
  "ingest.max_files": { min: 1, max: 128, integer: true },
  "ingest.max_records": { min: 1, max: 4096, integer: true },
  "ingest.max_depth": { min: 1, max: 8, integer: true },
  "capture_export.max_rows": { min: 1, max: 1000, integer: true },
  "capture_export.max_output_bytes": { min: 1024, max: 4194304, integer: true },
  "import.max_files": { min: 1, max: 100000, integer: true },
  "import.max_depth": { min: 1, max: 64, integer: true },
  "import.max_file_bytes": { min: 1024, max: 67108864, integer: true },
  "import.max_candidates_per_run": { min: 1, max: 10000, integer: true },
  "capture.max_excerpt": { min: 1, max: 2000, integer: true }, // group B: max is the built-in
  "capture.max_paths": { min: 1, max: 32, integer: true }, // group B: max is the built-in
  "hook.context_bytes": { min: 1, max: 1200, integer: true }, // group B: max is the built-in
  "hook.handler_ms": { min: 1, max: 140, integer: true }, // group B: max is the built-in
  "capture.busy_timeout_ms": { min: 1, max: 25, integer: true }, // group B: max is the built-in
  "capture.evict_max_ms": { min: 1, max: 25, integer: true }, // group B: max is the built-in
  "capture.spool_drain_ms": { min: 1, max: 25, integer: true }, // group B: max is the built-in
  "read.budget_ms": { min: 1, max: 500, integer: true }, // group B: max is the built-in
  "sqlite.busy_timeout_ms": { min: 1, max: 3000, integer: true }, // group B: max is the built-in
  "candidates.busy_timeout_ms": { min: 1, max: 3000, integer: true }, // group B: max is the built-in
};
/** Own keys only: `constructor` or `__proto__` in a file must be an unknown key, not an inherited member of the table. */
const boundsOf = (key: string) => Object.hasOwn(SETTING_BOUNDS, key) ? SETTING_BOUNDS[key] : undefined;
/** Group B keys: configurable downward only; their max is the built-in. */
const LOWER_ONLY = new Set(["capture.max_excerpt", "capture.max_paths", "hook.context_bytes", "hook.handler_ms", "capture.busy_timeout_ms",
  "capture.evict_max_ms", "capture.spool_drain_ms", "read.budget_ms", "sqlite.busy_timeout_ms", "candidates.busy_timeout_ms", "recall.max_limit"]);
/** Keys a repository file may lower, as in the registry's scopes (settings-budgets.test.ts compares them). */
export const REPOSITORY_NARROW: ReadonlySet<string> = new Set(["capture.max_excerpt", "capture.max_paths", "hook.context_bytes"]);
export const isLowerOnlySetting = (key: string): boolean => LOWER_ONLY.has(key);

// File readers own repair advice. Proposed values use the same checks with a command-specific retry.
export type ValidationSource = string | ((why: string) => never);
/** #1129: a refused settings file. `clientText` is for MCP clients and agent-marked reads: registry keys and ranges only, never a stored value or an unknown key. */
export class MemorySettingsError extends MemoryConfigError {
  readonly clientText: string;
  constructor(message: string, file: string, readonly clientWhy: string) {
    super(message, file);
    this.clientText = `Cannot use the settings file ${JSON.stringify(file)}: ${clientWhy}. Run amem config show for details, then fix or remove that file.`;
  }
}
const fail = (source: ValidationSource, why: string, clientWhy: string): never => {
  if (typeof source === "function") return source(why);
  // refusal-by-design: operator-knowledge Only the operator can repair a malformed settings file.
  throw new MemorySettingsError(`${source}: ${why}; fix or remove it (see docs/configuration.md for the settings file)`, source, clientWhy);
};
/** Relation texts carry each effective value as ` (N)`; clients get the keys and the rule without them. */
const failRelation = (source: ValidationSource, why: string): never => fail(source, why, why.replace(/ \([\d.]+\)/g, ""));
export function settingRangeText(key: string): string {
  const b = SETTING_BOUNDS[key]!, kind = b.integer ? "a whole number" : "a number";
  return LOWER_ONLY.has(key) ? `${kind} from ${b.min} to ${b.max} (group B: can only be lowered below the built-in ${b.max})` : `${kind} from ${b.min} to ${b.max}`;
}
/** One value checked against its bounds; throws MemoryConfigError naming the file, key and range. */
export function checkedSetting(key: string, value: unknown, file: ValidationSource): number {
  const b = boundsOf(key);
  if (!b) return fail(file, `unknown key ${JSON.stringify(key)}`, "it has an unknown key");
  if (typeof value !== "number" || !Number.isFinite(value) || (b.integer && !Number.isSafeInteger(value)) || value < b.min || value > b.max)
    return fail(file, `${key} is ${JSON.stringify(value)}; allowed: ${settingRangeText(key)}`, `${key} is not an allowed value; allowed: ${settingRangeText(key)}`);
  return value;
}

// Keep future fields with the exact validated snapshot, outside the numeric settings seen by readers.
const ignored = new WeakMap<ReadonlyMap<string, number>, Map<string, unknown>>();
export function unknownSettings(values: ReadonlyMap<string, number>): ReadonlyMap<string, unknown> {
  return ignored.get(values) ?? new Map();
}

export function ignoredSettingsWarning(maps: readonly ReadonlyMap<string, number>[], includeNames = false): string | undefined {
  const groups = maps.map(values => unknownSettings(values));
  const count = groups.reduce((total, group) => total + group.size, 0);
  if (!count) return undefined;
  // Config show and set pass home first, then repository. Other reports read only the home.
  const names = includeNames ? ": " + groups.flatMap((group, index) => {
    if (!group.size) return [];
    const source = index === 0 ? "home settings.json" : "repository .amem/settings.json";
    // Match singleLine without pulling the CLI renderer into the hook reader.
    const keys = [...group.keys()].map(key => JSON.stringify(key).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " "));
    return [maps.length === 1 ? keys.join(", ") : `${source}: ${keys.join(", ")}`];
  }).join(", ") : "";
  return `Ignored ${count} unknown settings.json ${count === 1 ? "key" : "keys"}${names}. Check spelling or upgrade amem.`;
}

export function validateSettingsObject(raw: unknown, file: string, allowed?: (key: string) => string | undefined): Map<string, number> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail(file, "is not a JSON object", "it is not a JSON object");
  const out = new Map<string, number>();
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!boundsOf(key)) {
      let extra = ignored.get(out);
      if (!extra) ignored.set(out, extra = new Map());
      extra.set(key, value);
      continue;
    }
    const refused = allowed?.(key);
    if (refused) return fail(file, refused, refused);
    out.set(key, checkedSetting(key, value, file));
  }
  return out;
}

const DAY = 86400_000;
export const CANDIDATE_AGE_MS = 30 * DAY;
export const CANDIDATE_SHOWN_GRACE_MS = 7 * DAY;
export const CANDIDATE_DUE_MS = 7 * DAY;
export const CANDIDATE_RETENTION = { count: 500, ageMs: 30 * DAY } as const;
export const COUNTER_RETENTION = { count: 10_000, ageMs: 90 * DAY } as const;
export const REVIEW_DEFAULTS = { recheck_days: 30, unused_rendered: 20, unused_days: 30 } as const;
export const REVIEW_IMPORT_DECIDED_DAYS = 30;
export const DECAY_DEFAULT_DAYS = 90;

export function candidateLifecycle(values: ReadonlyMap<string, number>) {
  const days = (key: string, builtInMs: number) => (values.get(key) ?? builtInMs / DAY) * DAY;
  return {
    ageMs: days("candidates.age_days", CANDIDATE_AGE_MS),
    graceMs: days("candidates.shown_grace_days", CANDIDATE_SHOWN_GRACE_MS),
    dueMs: days("candidates.due_days", CANDIDATE_DUE_MS),
    decidedMs: days("candidates.retention_days", CANDIDATE_RETENTION.ageMs),
    count: values.get("candidates.retention_count") ?? CANDIDATE_RETENTION.count,
    counterMs: days("counters.retention_days", COUNTER_RETENTION.ageMs),
    counterCount: values.get("counters.retention_count") ?? COUNTER_RETENTION.count,
  };
}

/** Explicit legacy review fields override machine settings, one field at a time. */
export function reviewSettings(base: string, legacy: AmemConfig["review"]) {
  const values = readSettingValues(base);
  return {
    recheck_days: legacy?.recheck_days ?? values.get("review.recheck_days") ?? REVIEW_DEFAULTS.recheck_days,
    unused_days: legacy?.unused_days ?? values.get("review.unused_days") ?? REVIEW_DEFAULTS.unused_days,
    unused_rendered: legacy?.unused_rendered ?? values.get("review.unused_rendered") ?? REVIEW_DEFAULTS.unused_rendered,
  };
}

export const decidedReviewDays = (base: string) => readSettingValues(base).get("review_import.decided_days") ?? REVIEW_IMPORT_DECIDED_DAYS;
export const decayDays = (base: string) => readSettingValues(base).get("decay.days") ?? DECAY_DEFAULT_DAYS;

export function authoredFloorDays(settings: CaptureSettings): number {
  return (settings.candidateAgeDays ?? CANDIDATE_AGE_MS / DAY) + (settings.shownGraceDays ?? CANDIDATE_SHOWN_GRACE_MS / DAY);
}

/** The authored floor for a caller that acts on it (the capacity advisor and its writers): an invalid settings file throws here (#1129 R3). */
export const strictAuthoredFloorDays = (base: string): number => authoredFloorDays(captureSettingsFrom(readSettingValues(base)));

/**
 * Built-ins the relations need, as literals so this hook-path module stays dependency-free (#809 ruling). settings.test.ts
 * (capture-windows.test.ts) checks each against the registry default, so a changed constant fails a test instead of drifting.
 */
export const RELATION_BUILT_INS: Readonly<Record<string, number>> = {
  "capture.tool_retention_days": 14, "capture.retention_days": 45, "candidates.age_days": CANDIDATE_AGE_MS / DAY, "candidates.shown_grace_days": CANDIDATE_SHOWN_GRACE_MS / DAY,
  "candidates.due_days": CANDIDATE_DUE_MS / DAY,
  "recall.default_limit": 20, "capacity.retention_ceiling_days": 45,
};
/** The R2 hook budget (#13): hook time budgets must fit inside it. */
export const HOOK_BUDGET_MS = 150;
/**
 * Recall and brief sizes. They live here because their reader modules are re-exported whole by the public index. In order: rows of
 * `amem_evidence` (`packEvidence`, a pure host helper, keeps its own default of 8), body bytes of an intent brief, and the rows a
 * read tool returns without `limit` and at most.
 */
export const EVIDENCE_DEFAULT_LIMIT = 10, INTENT_BRIEF_BYTES = 2048, RECALL_DEFAULT_LIMIT = 20, RECALL_MAX_LIMIT = 100;

/**
 * #1129 R3 relations over one file's values (unset keys take their built-ins). Refused, never clamped. Capture-file values keep
 * their shipped read-ups (D3 authored floor, tool window never longer than authored) and are not judged here.
 */
export function checkRelations(values: ReadonlyMap<string, number>, file: ValidationSource): void {
  const v = (key: string) => values.get(key) ?? RELATION_BUILT_INS[key] ?? (LOWER_ONLY.has(key) ? SETTING_BOUNDS[key]!.max : NaN);
  const named = (...keys: string[]) => keys.some(key => values.has(key));
  if (named("capture.tool_retention_days", "capture.retention_days") && v("capture.tool_retention_days") > v("capture.retention_days"))
    failRelation(file, `capture.tool_retention_days (${v("capture.tool_retention_days")}) must be at most capture.retention_days (${v("capture.retention_days")})`);
  if (named("candidates.age_days", "candidates.due_days") && v("candidates.due_days") >= v("candidates.age_days"))
    failRelation(file, `candidates.due_days (${v("candidates.due_days")}) must be shorter than candidates.age_days (${v("candidates.age_days")})`);
  // D3: the authored floor is derived from the candidate lifecycle (age plus shown grace, 37 days built in), so no candidate
  // can outlive the capture rows it quotes before it has been shown (AC4).
  const floor = v("candidates.age_days") + v("candidates.shown_grace_days");
  if (named("capture.retention_days", "candidates.age_days", "candidates.shown_grace_days") && v("capture.retention_days") < floor)
    failRelation(file, `capture.retention_days (${v("capture.retention_days")}) must be at least candidates.age_days + candidates.shown_grace_days (${floor})`);
  // D10: a configured split floor may not pass the ceiling; only the candidate floor lifts that. A lowered ceiling alone is valid.
  const ceiling = Math.max(v("capacity.retention_ceiling_days"), floor);
  if (values.has("capacity.split_retention_floor_days") && v("capacity.split_retention_floor_days") > ceiling) {
    const rule = "the larger of capacity.retention_ceiling_days and candidates.age_days + candidates.shown_grace_days";
    fail(file, `capacity.split_retention_floor_days (${v("capacity.split_retention_floor_days")}) must be at most ${ceiling}, ${rule}`,
      `capacity.split_retention_floor_days must be at most ${rule}`);
  }
  if (named("recall.default_limit", "recall.max_limit") && v("recall.default_limit") > v("recall.max_limit"))
    failRelation(file, `recall.default_limit (${v("recall.default_limit")}) must be at most recall.max_limit (${v("recall.max_limit")})`);
  // Only when the file sets both: a lower recall.max_limit alone lowers evidence's built-in default, as in the MCP tool.
  const evidence = values.get("evidence.default_limit"), most = values.get("recall.max_limit");
  if (evidence !== undefined && most !== undefined && evidence > most) failRelation(file, `evidence.default_limit (${evidence}) must be at most recall.max_limit (${most})`);
  const hook = v("capture.busy_timeout_ms") + v("capture.evict_max_ms") + v("capture.spool_drain_ms");
  if (named("hook.handler_ms", "capture.busy_timeout_ms", "capture.evict_max_ms", "capture.spool_drain_ms") && (hook > v("hook.handler_ms") || v("hook.handler_ms") > HOOK_BUDGET_MS))
    failRelation(file, `capture.busy_timeout_ms + capture.evict_max_ms + capture.spool_drain_ms (${hook}) must fit inside hook.handler_ms (${v("hook.handler_ms")}), itself within the ${HOOK_BUDGET_MS} ms hook budget`);
}

/** Every value the settings file sets, validated as `loadSettings` does; empty without a file. Throws MemoryConfigError. */
export function readSettingValues(base: string): ReadonlyMap<string, number> {
  const path = join(base, "settings.json");
  return scopedRead(path, () => readHomeValues(path));
}

export const CAPTURE_EVICTION_PAUSED = "Automatic capture eviction is paused until the home settings are valid";

/** Validate just the home's settings.json, without opening a store or exposing stored values. */
export function checkCaptureSettings(home: string): { ok: true } | { ok: false; message: string } {
  try {
    readSettingValues(home);
    return { ok: true };
  } catch (error) {
    const why = error instanceof MemorySettingsError ? error.clientWhy : "it cannot be read";
    return { ok: false, message: `Cannot use settings.json: ${why}. Run amem config show for details, then fix or remove that file.` };
  }
}

function readRaw(path: string): unknown {
  try { return readPlain(path, path); }
  catch (error) {
    // An I/O failure after open (stat, read or close) also refuses the file. Keep raw OS errors out of reports.
    const message = error instanceof MemoryConfigError ? error.message : `${path}: cannot read settings file`;
    throw new MemorySettingsError(message, path, "it cannot be read as a plain JSON file");
  }
}
function readHomeValues(path: string): ReadonlyMap<string, number> {
  const raw = readRaw(path);
  if (raw === undefined) return new Map();
  const values = validateSettingsObject(raw, path);
  checkRelations(values, path);
  return values;
}

/**
 * #1129: `setting(key, BUILT_IN)` over one read of the settings file, so one operation never mixes two versions of it.
 * settings-coverage.test.ts checks that each call pairs a key with that key's registry constant.
 */
export type SettingReader = (key: string, builtIn: number) => number;
/** Only doctor carries this snapshot through brief measurement and read-only capture. Keep it off the host API. */
export const DOCTOR_SETTINGS = Symbol("doctor settings");
export type DoctorInput = { [DOCTOR_SETTINGS]?: { setting: SettingReader; timing: ReturnType<typeof candidateLifecycle>; capture: CaptureSettings } };

export const builtInSettings: SettingReader = (_key, builtIn) => builtIn;
/** For commands: an invalid settings file refuses the operation. Hook-path modules use `hookSettings` (hook-settings.ts). */
export function machineSettings(base: string): SettingReader {
  return settingsReader(readSettingValues(base));
}
export function settingsReader(values: ReadonlyMap<string, number>): SettingReader {
  return (key, builtIn) => values.get(key) ?? builtIn;
}

/** Only the home file can set retention. Keep its refusal distinct from a missing file and from repository limits. */
function readHookSnapshot(base: string, repoRoot?: string) {
  let home = new Map<string, number>();
  let homeRefused = false;
  try { home = new Map(readSettingValues(base)); }
  catch (error) { if (inSettingsScope()) throw error; homeRefused = true; }
  if (repoRoot !== undefined) try {
    const path = join(repoRoot, ".amem", "settings.json");
    const narrow = scopedRead(path, () => {
      const raw = readRaw(path);
      return raw === undefined ? new Map() : validateSettingsObject(raw, path, key => REPOSITORY_NARROW.has(key) ? undefined : `${key} is not a repository key`);
    });
    for (const [key, value] of narrow) home.set(key, Math.min(value, home.get(key) ?? SETTING_BOUNDS[key]!.max));
  } catch (error) { if (inSettingsScope()) throw error; /* on the capture path it reads as unset; the machine file still applies */ }
  return { values: home, homeRefused };
}

export function readHookValues(base: string, repoRoot?: string): ReadonlyMap<string, number> {
  return readHookSnapshot(base, repoRoot).values;
}

export function readIngestSettings(base: string) {
  return ingestSettingsFrom(readHookValues(base));
}

/** Ingest ceilings can only be lowered, so each upper bound is also its built-in value. */
export function ingestSettingsFrom(values: ReadonlyMap<string, number>) {
  const limit = (key: string) => values.get(key) ?? SETTING_BOUNDS[key]!.max;
  return { maxFiles: limit("ingest.max_files"), maxRecords: limit("ingest.max_records"), maxDepth: limit("ingest.max_depth") };
}

/** `repoRoot` adds that repository's own `.amem/settings.json`, which may only lower the repository-narrow limits. */
export function readCaptureSettings(base: string, repoRoot?: string): CaptureSettings {
  return readCaptureSettingsSnapshot(base, repoRoot).settings;
}

export function readCaptureSettingsSnapshot(base: string, repoRoot?: string) {
  const { values, homeRefused } = readHookSnapshot(base, repoRoot);
  return { settings: captureSettingsFrom(values), homeRefused };
}

const CAPTURE_LIMITS = { maxExcerpt: "capture.max_excerpt", maxPaths: "capture.max_paths", busyTimeoutMs: "capture.busy_timeout_ms",
  evictMaxMs: "capture.evict_max_ms", spoolDrainMs: "capture.spool_drain_ms" } as const;
/** A lower-only capture limit: its upper bound is the built-in value (settings.test.ts checks that against the registry). */
export function captureLimit(settings: CaptureSettings, field: keyof typeof CAPTURE_LIMITS): number { return settings[field] ?? SETTING_BOUNDS[CAPTURE_LIMITS[field]]!.max; }

export function captureSettingsFrom(values: ReadonlyMap<string, number>): CaptureSettings {
  const out: CaptureSettings = {};
  const fields = [
    ["capture.tool_retention_days", "toolRetentionDays"], ["capture.retention_days", "retentionDays"], ["capture.cap_mb", "capMb"],
    ["capture.age_out_notice_days", "ageOutNoticeDays"], ["candidates.age_days", "candidateAgeDays"], ["candidates.shown_grace_days", "shownGraceDays"],
    ...Object.entries(CAPTURE_LIMITS).map(([field, key]) => [key, field as keyof typeof CAPTURE_LIMITS] as const),
  ] as const;
  for (const [key, field] of fields) { const value = values.get(key); if (value !== undefined) out[field] = value; }
  return out;
}

const BUILT_IN = { toolRetentionDays: CAPTURE_DEFAULT_TOOL_RETENTION_DAYS, retentionDays: CAPTURE_DEFAULT_RETENTION_DAYS, capMb: CAPTURE_DEFAULT_CAP_MB,
  ageOutNoticeDays: CAPTURE_AGE_OUT_NOTICE_DAYS } as const;
/**
 * The lowest two capture layers in one place: the settings file's value, else the built-in. Capture readers put the capture
 * files and amem.config.json above this, so no reader names a built-in constant (settings-coverage.test.ts).
 */
export function captureSetting(settings: CaptureSettings, field: keyof typeof BUILT_IN): number { return settings[field] ?? BUILT_IN[field]; }
