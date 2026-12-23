/**
 * #1129 R1: the one table of operator settings. Every built-in default is imported from the constant that the reader uses
 * today, never copied, so a registry default cannot drift from behavior. Family tasks wire readers to the resolver
 * (`settings.ts`); they add keys here only when their plan says why.
 */
import { STORE_LIST_LIMIT, MAX_TEXT, MAX_TITLE, MAX_TARGETS } from "./store.ts";
import { NOTE_EXPIRY } from "./note-expiry.ts";
import { DEFAULT_LEASE_MS, GOAL_LEASE } from "./goal-lease-settings.ts";
import { CAPTURE_MAX_WINDOW_DAYS } from "./capture-windows.ts";
import { CAPTURE_AGE_OUT_NOTICE_DAYS, CAPTURE_DEFAULT_CAP_MB, CAPTURE_DEFAULT_RETENTION_DAYS, CAPTURE_DEFAULT_TOOL_RETENTION_DAYS, CAPTURE_SETTING_RANGES as CR } from "./settings-file.ts";
import { CAPTURE_BUSY_TIMEOUT_MS, CAPTURE_EVICT_MAX_MS } from "./capture.ts";
import { READ_ONLY_PROJECT_EXPORT_MAX_ROWS } from "./project-export.ts";
import { CANDIDATE_DB_BUSY_TIMEOUT_MS } from "./candidates.ts";
import { CANDIDATE_AGE_MS, CANDIDATE_DUE_MS, CANDIDATE_SHOWN_GRACE_MS, CANDIDATE_RETENTION, COUNTER_RETENTION,
  REVIEW_DEFAULTS, REVIEW_IMPORT_DECIDED_DAYS, DECAY_DEFAULT_DAYS } from "./settings-file.ts";
import { RECORD_VARIANTS_MAX_BYTES, RECORD_VARIANTS_DAYS } from "./record-variant-log.ts";
import { METRICS_MAX_BYTES } from "./metrics.ts";
import { MAX_LOG_BYTES } from "./lifecycle-log.ts";
import { EMPTY_SHARD_IDLE_MS, RETIRED_GRACE_MS } from "./empty-shards.ts";
import { OLD_SCRATCH_AGE_MS, CAPTURE_STALE_MS, SYNC_STALE_MS, SESSION_COVERAGE_DAYS } from "./doctor.ts";
import { ACTIVITY_HALF_LIFE_DAYS, ACTIVITY_FLOOR, SPLIT_HORIZON_DAYS, GROWTH_DAYS, DEFAULT_DISK_SHARE, HOOK_PRESSURE_RSS_MB, HOOK_PRESSURE_WALL_MS, RETENTION_CEILING_DAYS, SPLIT_RETENTION_FLOOR_DAYS, LIVE_MCP_SEARCH_RSS_MB } from "./capacity-bounds.ts";
import { SYNC_INTERVAL_MS, SYNC_BACKOFF_BASE_MS, SYNC_BACKOFF_CAP_MS, MAX_FAILURES, SYNC_IF_DUE_DEADLINE_MS } from "./sync-cadence.ts";
import { CAPTURE_CONVERSATION_WEIGHT, CAPTURE_RECORD_WEIGHT, MONTH_DAYS, TIER_CAPTURE_WEIGHT, TIER_DEFAULT_WEIGHT, TIER_LONG_WEIGHT } from "./search-score.ts";
import { EVIDENCE_DEFAULT_BYTES } from "./evidence.ts";
import { SESSION_BRIEF_PAGES, SESSION_BRIEF_TOKENS } from "../brief-result.ts";
import { WORK_BRIEF_BYTES } from "../brief-work.ts";
import { HANDOFF_BRIEF_BYTES } from "../handoff-brief.ts";
import { CAPTURE_EXPORT_LIMITS, EXTERNAL_IMPORT_LIMITS, IMPORT_FIXED, INGEST_FIXED, INGEST_LIMITS, MAX_CAPTURE_DATABASE_BYTES } from "./settings-io-defaults.ts";
import { CAPTURE_MAX_EXCERPT, CAPTURE_MAX_PATHS, SPOOL_MAX_MS } from "./capture-input.ts";
import { READ_BUDGET_MS } from "./read-deadline.ts";
import { MUTATION_BUSY_TIMEOUT_MS } from "./mutation.ts";
import { MAX_CONFIG_BYTES } from "./config.ts";
import { HOOK_CONTEXT_BYTES, HOOK_INPUT_BYTES, HOOK_OUTPUT_BYTES } from "../hook-contract.ts";
import { HANDLER_MS } from "../hooks.ts";
import { UI_INBOX_MAX_ITEMS, UI_INBOX_MAX_BYTES, UI_INBOX_WORK_MS, UI_INBOX_MIN_START_MS, UI_INBOX_MAX_BACKOFF_MS, UI_UNDO_MS, UI_PLAN_MS, MCP_MAX_SESSIONS, SKILLS_MAX_FILES, SKILLS_MAX_FILE_BYTES } from "./settings-ui-defaults.ts";

export type SettingScope = "machine" | "repository-narrow" | "store-wide";
export type SettingGroup = "A" | "B";
export type SettingUnit = "days" | "ms" | "mb" | "bytes" | "characters" | "count" | "ratio" | "weight";

export interface SettingDef {
  readonly key: string;
  readonly family: string;
  readonly unit: SettingUnit;
  /** Whole numbers only. */
  readonly integer: boolean;
  readonly min: number;
  readonly max: number;
  readonly default: number | null;
  readonly scope: SettingScope;
  /** A: configurable within [min, max]. B: configurable downward only; max is the built-in. */
  readonly group: SettingGroup;
  /** The constants this key replaces, as `module:SYMBOL`; settings-coverage.test.ts fails on reads outside the resolver. */
  readonly constants: readonly string[];
}

const DAY = 86_400_000, HOUR = 3_600_000, MINUTE = 60_000, MIB = 1_048_576;
const YEARS_10 = 3650;

const a = (key: string, family: string, unit: SettingUnit, def: number | null, min: number, max: number, constants: readonly string[], extra: Partial<SettingDef> = {}): SettingDef =>
  ({ key, family, unit, integer: unit !== "ratio" && unit !== "weight", min, max, default: def, scope: "machine", group: "A", constants, ...extra });
/** Group B: the built-in is the ceiling (#1129 B). */
const b = (key: string, family: string, unit: SettingUnit, def: number, constants: readonly string[], scope: SettingScope = "machine"): SettingDef =>
  ({ key, family, unit, integer: true, min: 1, max: def, default: def, scope, group: "B", constants });

export const CLI_DEFAULTS = {
  "mcp.idle_exit_ms": null,
  "capacity.disk_share": DEFAULT_DISK_SHARE,
  "gc.batches": 1,
  "brief.bytes": 2048,
  "list.limit": 50,
  "search.limit": 50,
  "usage.limit": 5,
  "vault_candidates.limit": 50,
  "review.targets_limit": 50,
  "review.list_limit": 500,
  "import.claude_mem_limit": 10_000,
  "project.export_page_limit": 500,
} as const;

export const SETTINGS: readonly SettingDef[] = [
  a("ui.inbox.max_items", "ui", "count", UI_INBOX_MAX_ITEMS, 1, 50, ["settings-ui-defaults.ts:UI_INBOX_MAX_ITEMS"]),
  a("ui.inbox.max_bytes", "ui", "bytes", UI_INBOX_MAX_BYTES, 4_096, 65_536, ["settings-ui-defaults.ts:UI_INBOX_MAX_BYTES"]),
  a("ui.inbox.work_ms", "ui", "ms", UI_INBOX_WORK_MS, 1_000, 30_000, ["settings-ui-defaults.ts:UI_INBOX_WORK_MS"]),
  a("ui.inbox.min_start_ms", "ui", "ms", UI_INBOX_MIN_START_MS, 30_000, 300_000, ["settings-ui-defaults.ts:UI_INBOX_MIN_START_MS"]),
  a("ui.inbox.max_backoff_ms", "ui", "ms", UI_INBOX_MAX_BACKOFF_MS, 30_000, 900_000, ["settings-ui-defaults.ts:UI_INBOX_MAX_BACKOFF_MS"]),
  a("ui.undo_ms", "ui", "ms", UI_UNDO_MS, 1_000, 60_000, ["settings-ui-defaults.ts:UI_UNDO_MS"]),
  a("ui.plan_ms", "ui", "ms", UI_PLAN_MS, 1_000, 120_000, ["settings-ui-defaults.ts:UI_PLAN_MS"]),
  a("mcp.max_sessions", "mcp", "count", MCP_MAX_SESSIONS, 1, 64, ["settings-ui-defaults.ts:MCP_MAX_SESSIONS"]),
  a("skills.max_files", "skills", "count", SKILLS_MAX_FILES, 1, 256, ["settings-ui-defaults.ts:SKILLS_MAX_FILES"]),
  a("skills.max_file_bytes", "skills", "bytes", SKILLS_MAX_FILE_BYTES, 1_024, 1_048_576, ["settings-ui-defaults.ts:SKILLS_MAX_FILE_BYTES"]),
  // Per-run defaults. A missing socket timer is distinct from a zero millisecond timer.
  a("mcp.idle_exit_ms", "cli", "ms", CLI_DEFAULTS["mcp.idle_exit_ms"], 0, 2_147_483_647, ["settings-registry.ts:CLI_DEFAULTS"]),
  a("capacity.disk_share", "cli", "ratio", DEFAULT_DISK_SHARE, Number.MIN_VALUE, 1, ["capacity-bounds.ts:DEFAULT_DISK_SHARE"]),
  a("gc.batches", "cli", "count", CLI_DEFAULTS["gc.batches"], 1, 1000, ["settings-registry.ts:CLI_DEFAULTS"]),
  a("brief.bytes", "cli", "bytes", CLI_DEFAULTS["brief.bytes"], 1, 8192, ["settings-registry.ts:CLI_DEFAULTS"]),
  a("list.limit", "cli", "count", CLI_DEFAULTS["list.limit"], 1, 100, ["settings-registry.ts:CLI_DEFAULTS"]),
  a("search.limit", "cli", "count", CLI_DEFAULTS["search.limit"], 1, 100, ["settings-registry.ts:CLI_DEFAULTS"]),
  a("usage.limit", "cli", "count", CLI_DEFAULTS["usage.limit"], 1, 100, ["settings-registry.ts:CLI_DEFAULTS"]),
  a("vault_candidates.limit", "cli", "count", CLI_DEFAULTS["vault_candidates.limit"], 1, 100, ["settings-registry.ts:CLI_DEFAULTS"]),
  a("review.targets_limit", "cli", "count", CLI_DEFAULTS["review.targets_limit"], 1, 500, ["settings-registry.ts:CLI_DEFAULTS"]),
  a("review.list_limit", "cli", "count", CLI_DEFAULTS["review.list_limit"], 1, 500, ["settings-registry.ts:CLI_DEFAULTS"]),
  a("import.claude_mem_limit", "cli", "count", CLI_DEFAULTS["import.claude_mem_limit"], 1, Number.MAX_SAFE_INTEGER, ["settings-registry.ts:CLI_DEFAULTS"]),
  a("project.export_page_limit", "cli", "count", CLI_DEFAULTS["project.export_page_limit"], 1, READ_ONLY_PROJECT_EXPORT_MAX_ROWS, ["settings-registry.ts:CLI_DEFAULTS"]),
  // Note lifecycle. TTL and UNSETTLED stay fixed (D2 fallback, #806): see GROUP_C.
  a(GOAL_LEASE.key, "note-lifecycle", "ms", DEFAULT_LEASE_MS, GOAL_LEASE.min, GOAL_LEASE.max, ["goal-lease-settings.ts:DEFAULT_LEASE_MS"]),
  // Capture windows (#1104). Precedence: shard config.json > home capture-config.json > amem.config.json capture.* > settings file.
  a("capture.tool_retention_days", "capture-windows", "days", CAPTURE_DEFAULT_TOOL_RETENTION_DAYS, CR["capture.tool_retention_days"].min, CR["capture.tool_retention_days"].max,
    ["settings-file.ts:CAPTURE_DEFAULT_TOOL_RETENTION_DAYS"]),
  a("capture.retention_days", "capture-windows", "days", CAPTURE_DEFAULT_RETENTION_DAYS, CR["capture.retention_days"].min, CR["capture.retention_days"].max,
    ["settings-file.ts:CAPTURE_DEFAULT_RETENTION_DAYS", "settings-file.ts:CAPTURE_SHORT_TERM_AUTHORED_DAYS"]),
  a("capture.cap_mb", "capture-windows", "mb", CAPTURE_DEFAULT_CAP_MB, CR["capture.cap_mb"].min, CR["capture.cap_mb"].max, ["settings-file.ts:CAPTURE_DEFAULT_CAP_MB"]),
  a("capture.age_out_notice_days", "capture-windows", "days", CAPTURE_AGE_OUT_NOTICE_DAYS, CR["capture.age_out_notice_days"].min, CR["capture.age_out_notice_days"].max,
    ["settings-file.ts:CAPTURE_AGE_OUT_NOTICE_DAYS"]),
  // Candidates and review (D3, D4).
  a("candidates.age_days", "candidates", "days", CANDIDATE_AGE_MS / DAY, 1, YEARS_10, ["settings-file.ts:CANDIDATE_AGE_MS"]),
  a("candidates.shown_grace_days", "candidates", "days", CANDIDATE_SHOWN_GRACE_MS / DAY, 1, YEARS_10, ["settings-file.ts:CANDIDATE_SHOWN_GRACE_MS"]),
  a("review.recheck_days", "candidates", "days", REVIEW_DEFAULTS.recheck_days, 1, 36_500, ["settings-file.ts:REVIEW_DEFAULTS"]),
  a("review.unused_days", "candidates", "days", REVIEW_DEFAULTS.unused_days, 1, 90, ["settings-file.ts:REVIEW_DEFAULTS"]),
  a("review.unused_rendered", "candidates", "count", REVIEW_DEFAULTS.unused_rendered, 1, 1_000_000, ["settings-file.ts:REVIEW_DEFAULTS"]),
  a("review_import.decided_days", "candidates", "days", REVIEW_IMPORT_DECIDED_DAYS, 1, YEARS_10, ["settings-file.ts:REVIEW_IMPORT_DECIDED_DAYS"]),
  a("candidates.due_days", "candidates", "days", CANDIDATE_DUE_MS / DAY, 1, YEARS_10, ["settings-file.ts:CANDIDATE_DUE_MS"]),
  // ponytail: N-1 writers prune above 500 even when unshown. Raise this ceiling once the N-1 line honors the setting.
  a("candidates.retention_count", "candidates", "count", CANDIDATE_RETENTION.count, 1, 500, ["settings-file.ts:CANDIDATE_RETENTION"]),
  a("candidates.retention_days", "candidates", "days", CANDIDATE_RETENTION.ageMs / DAY, 1, YEARS_10, ["settings-file.ts:CANDIDATE_RETENTION"]),
  a("counters.retention_count", "candidates", "count", COUNTER_RETENTION.count, 1, 1_000_000, ["settings-file.ts:COUNTER_RETENTION"]),
  a("counters.retention_days", "candidates", "days", COUNTER_RETENTION.ageMs / DAY, 1, YEARS_10, ["settings-file.ts:COUNTER_RETENTION"]),
  a("decay.days", "candidates", "days", DECAY_DEFAULT_DAYS, 1, YEARS_10, ["settings-file.ts:DECAY_DEFAULT_DAYS"]),
  // Logs and journals.
  // A hook reads these files whole when it trims or resolves them, so their maximums keep that work inside the R2 hook budget (150 ms, 150 MB).
  a("metrics.max_bytes", "logs", "bytes", METRICS_MAX_BYTES, 16 * 1024, 8 * MIB, ["metrics.ts:METRICS_MAX_BYTES"]),
  // Housekeeping.
  a("empty_shards.idle_ms", "housekeeping", "ms", EMPTY_SHARD_IDLE_MS, MINUTE, 365 * DAY, ["empty-shards.ts:EMPTY_SHARD_IDLE_MS"]),
  a("empty_shards.retired_grace_ms", "housekeeping", "ms", RETIRED_GRACE_MS, MINUTE, 7 * DAY, ["empty-shards.ts:RETIRED_GRACE_MS"]),
  a("doctor.old_scratch_age_ms", "housekeeping", "ms", OLD_SCRATCH_AGE_MS, HOUR, 365 * DAY, ["doctor.ts:OLD_SCRATCH_AGE_MS"]),
  // Capacity advisor (#1129 T11, D10). The hook thresholds stay within the #13 budget.
  a("capacity.activity_half_life_days", "capacity", "days", ACTIVITY_HALF_LIFE_DAYS, 1, YEARS_10, ["capacity-bounds.ts:ACTIVITY_HALF_LIFE_DAYS"]),
  a("capacity.activity_floor", "capacity", "ratio", ACTIVITY_FLOOR, 0, 1, ["capacity-bounds.ts:ACTIVITY_FLOOR"]),
  a("capacity.split_horizon_days", "capacity", "days", SPLIT_HORIZON_DAYS, 1, YEARS_10, ["capacity-bounds.ts:SPLIT_HORIZON_DAYS"]),
  a("capacity.growth_days", "capacity", "days", GROWTH_DAYS, 1, 365, ["capacity-bounds.ts:GROWTH_DAYS"]),
  a("capacity.hook_rss_mb", "capacity", "mb", HOOK_PRESSURE_RSS_MB, 1, 150, ["capacity-bounds.ts:HOOK_PRESSURE_RSS_MB"]),
  a("capacity.hook_p95_ms", "capacity", "ms", HOOK_PRESSURE_WALL_MS, 1, 150, ["capacity-bounds.ts:HOOK_PRESSURE_WALL_MS"]),
  a("capacity.retention_ceiling_days", "capacity", "days", RETENTION_CEILING_DAYS, 1, 365, ["capacity-bounds.ts:RETENTION_CEILING_DAYS"]),
  a("capacity.split_retention_floor_days", "capacity", "days", SPLIT_RETENTION_FLOOR_DAYS, 1, YEARS_10, ["capacity-bounds.ts:SPLIT_RETENTION_FLOOR_DAYS"]),
  // Sync cadence.
  a("sync.interval_ms", "sync", "ms", SYNC_INTERVAL_MS, MINUTE, 7 * DAY, ["sync-cadence.ts:SYNC_INTERVAL_MS"]),
  a("sync.backoff_base_ms", "sync", "ms", SYNC_BACKOFF_BASE_MS, MINUTE, DAY, ["sync-cadence.ts:SYNC_BACKOFF_BASE_MS"]),
  a("sync.backoff_cap_ms", "sync", "ms", SYNC_BACKOFF_CAP_MS, MINUTE, 30 * DAY, ["sync-cadence.ts:SYNC_BACKOFF_CAP_MS"]),
  a("sync.max_failures", "sync", "count", MAX_FAILURES, 1, 1000, ["sync-cadence.ts:MAX_FAILURES"]),
  a("sync.if_due_deadline_ms", "sync", "ms", SYNC_IF_DUE_DEADLINE_MS, 1000, 10 * MINUTE, ["sync-cadence.ts:SYNC_IF_DUE_DEADLINE_MS"]),
  // Doctor thresholds.
  a("doctor.capture_stale_ms", "doctor", "ms", CAPTURE_STALE_MS, HOUR, 365 * DAY, ["doctor.ts:CAPTURE_STALE_MS"]),
  a("doctor.sync_stale_ms", "doctor", "ms", SYNC_STALE_MS, HOUR, 365 * DAY, ["doctor.ts:SYNC_STALE_MS"]),
  a("doctor.session_coverage_days", "doctor", "days", SESSION_COVERAGE_DAYS, 1, 365, ["doctor.ts:SESSION_COVERAGE_DAYS"]),
  // Search ranking (D5): validated bounds, built-in weights unchanged.
  a("ranking.conversation_weight", "ranking", "weight", CAPTURE_CONVERSATION_WEIGHT, 0.1, 10, ["search-score.ts:CAPTURE_CONVERSATION_WEIGHT"]),
  a("ranking.record_weight", "ranking", "weight", CAPTURE_RECORD_WEIGHT, 0.1, 10, ["search-score.ts:CAPTURE_RECORD_WEIGHT"]),
  a("ranking.month_days", "ranking", "days", MONTH_DAYS, 1, 365, ["search-score.ts:MONTH_DAYS"]),
  a("ranking.tier_long_weight", "ranking", "weight", TIER_LONG_WEIGHT, 0.1, 10, ["search-score.ts:TIER_LONG_WEIGHT"]),
  a("ranking.tier_capture_weight", "ranking", "weight", TIER_CAPTURE_WEIGHT, 0.1, 10, ["search-score.ts:TIER_CAPTURE_WEIGHT"]),
  a("ranking.tier_default_weight", "ranking", "weight", TIER_DEFAULT_WEIGHT, 0.1, 10, ["search-score.ts:TIER_DEFAULT_WEIGHT"]),
  // Brief and recall sizes. CLI flag defaults have their own keys (#1129 T4); these cover hooks, MCP and the library.
  a("brief.session_tokens", "brief-recall", "count", SESSION_BRIEF_TOKENS, 256, 8192, ["brief-result.ts:SESSION_BRIEF_TOKENS"]),
  a("brief.session_pages", "brief-recall", "count", SESSION_BRIEF_PAGES, 1, 32, ["brief-result.ts:SESSION_BRIEF_PAGES"]),
  a("brief.handoff_bytes", "brief-recall", "bytes", HANDOFF_BRIEF_BYTES, 512, 16384, ["handoff-brief.ts:HANDOFF_BRIEF_BYTES"]),
  a("brief.work_bytes", "brief-recall", "bytes", WORK_BRIEF_BYTES, 4096, 65536, ["brief-work.ts:WORK_BRIEF_BYTES"]),
  a("brief.intent_bytes", "brief-recall", "bytes", INTENT_BRIEF_BYTES, 256, 8192, ["settings-file.ts:INTENT_BRIEF_BYTES"]),
  a("evidence.default_bytes", "brief-recall", "bytes", EVIDENCE_DEFAULT_BYTES, 256, 8192, ["evidence.ts:EVIDENCE_DEFAULT_BYTES"]),
  a("evidence.default_limit", "brief-recall", "count", EVIDENCE_DEFAULT_LIMIT, 1, 20, ["settings-file.ts:EVIDENCE_DEFAULT_LIMIT"]),
  a("recall.default_limit", "brief-recall", "count", RECALL_DEFAULT_LIMIT, 1, 100, ["settings-file.ts:RECALL_DEFAULT_LIMIT"]),
  b("recall.max_limit", "brief-recall", "count", RECALL_MAX_LIMIT, ["settings-file.ts:RECALL_MAX_LIMIT"]),
  a("store.list_limit", "brief-recall", "count", STORE_LIST_LIMIT, 1, 5000, ["store.ts:STORE_LIST_LIMIT"]),
  // Import and ingest.
  a("ingest.max_files", "import", "count", INGEST_LIMITS.maxFiles, 1, INGEST_LIMITS.maxFiles, ["settings-io-defaults.ts:INGEST_LIMITS"]),
  a("ingest.max_records", "import", "count", INGEST_LIMITS.maxRecords, 1, INGEST_LIMITS.maxRecords, ["settings-io-defaults.ts:INGEST_LIMITS"]),
  a("ingest.max_depth", "import", "count", INGEST_LIMITS.maxDepth, 1, INGEST_LIMITS.maxDepth, ["settings-io-defaults.ts:INGEST_LIMITS"]),
  a("capture_export.max_rows", "import", "count", CAPTURE_EXPORT_LIMITS.maxRows, 1, CAPTURE_EXPORT_LIMITS.maxRows, ["settings-io-defaults.ts:CAPTURE_EXPORT_LIMITS"]),
  a("capture_export.max_output_bytes", "import", "bytes", CAPTURE_EXPORT_LIMITS.maxOutputBytes, 1024, CAPTURE_EXPORT_LIMITS.maxOutputBytes, ["settings-io-defaults.ts:CAPTURE_EXPORT_LIMITS"]),
  a("import.max_files", "import", "count", EXTERNAL_IMPORT_LIMITS.maxFiles, 1, 100_000, ["settings-io-defaults.ts:EXTERNAL_IMPORT_LIMITS"]),
  a("import.max_depth", "import", "count", EXTERNAL_IMPORT_LIMITS.maxDepth, 1, 64, ["settings-io-defaults.ts:EXTERNAL_IMPORT_LIMITS"]),
  a("import.max_file_bytes", "import", "bytes", EXTERNAL_IMPORT_LIMITS.maxFileBytes, 1024, 64 * MIB, ["settings-io-defaults.ts:EXTERNAL_IMPORT_LIMITS"]),
  a("import.max_candidates_per_run", "import", "count", EXTERNAL_IMPORT_LIMITS.maxCandidatesPerRun, 1, 10_000, ["settings-io-defaults.ts:EXTERNAL_IMPORT_LIMITS"]),
  // Group B: downward only.
  b("capture.max_excerpt", "capture-limits", "characters", CAPTURE_MAX_EXCERPT, ["capture-input.ts:CAPTURE_MAX_EXCERPT"], "repository-narrow"),
  b("capture.max_paths", "capture-limits", "count", CAPTURE_MAX_PATHS, ["capture-input.ts:CAPTURE_MAX_PATHS"], "repository-narrow"),
  b("hook.context_bytes", "capture-limits", "bytes", HOOK_CONTEXT_BYTES, ["hook-contract.ts:HOOK_CONTEXT_BYTES"], "repository-narrow"),
  b("hook.handler_ms", "hook-budgets", "ms", HANDLER_MS, ["hooks.ts:HANDLER_MS"]),
  b("capture.busy_timeout_ms", "hook-budgets", "ms", CAPTURE_BUSY_TIMEOUT_MS, ["capture.ts:CAPTURE_BUSY_TIMEOUT_MS"]),
  b("capture.evict_max_ms", "hook-budgets", "ms", CAPTURE_EVICT_MAX_MS, ["capture.ts:CAPTURE_EVICT_MAX_MS"]),
  b("capture.spool_drain_ms", "hook-budgets", "ms", SPOOL_MAX_MS, ["capture-input.ts:SPOOL_MAX_MS"]),
  b("read.budget_ms", "hook-budgets", "ms", READ_BUDGET_MS, ["read-deadline.ts:READ_BUDGET_MS"]),
  b("sqlite.busy_timeout_ms", "sqlite", "ms", MUTATION_BUSY_TIMEOUT_MS, ["mutation.ts:MUTATION_BUSY_TIMEOUT_MS"]),
  b("candidates.busy_timeout_ms", "sqlite", "ms", CANDIDATE_DB_BUSY_TIMEOUT_MS, ["candidates.ts:CANDIDATE_DB_BUSY_TIMEOUT_MS"]),
];

export { HOOK_BUDGET_MS } from "./settings-file.ts";
import { EVIDENCE_DEFAULT_LIMIT, HOOK_BUDGET_MS, INTENT_BRIEF_BYTES, RECALL_DEFAULT_LIMIT, RECALL_MAX_LIMIT } from "./settings-file.ts";

export interface FixedValue { readonly name: string; readonly value: number | string; readonly reason: string }

/** Group C (D6) and the D2 fallback: named, documented, not configurable. */
export const GROUP_C: readonly FixedValue[] = [
  { name: "import.max_directories", value: IMPORT_FIXED.maxDirectories, reason: "bound filesystem traversal" },
  { name: "import.max_entries_per_directory", value: IMPORT_FIXED.maxEntriesPerDirectory, reason: "bound directory enumeration" },
  { name: "import.candidate_text_chars", value: IMPORT_FIXED.candidateTextChars, reason: "keep candidate chunks compatible with the writer" },
  { name: "import.title_chars", value: IMPORT_FIXED.titleChars, reason: "keep candidate titles compatible with the writer" },
  { name: "ingest.max_record_bytes", value: INGEST_FIXED.maxRecord, reason: "bound native record and header parsing" },
  { name: "ingest.max_bytes", value: INGEST_FIXED.maxBytes, reason: "bound source I/O" },
  { name: "ingest.max_cursor_bytes", value: INGEST_FIXED.maxCursorBytes, reason: "bound cursor and sidecar reads" },
  { name: "ingest.max_discovery", value: INGEST_FIXED.maxDiscovery, reason: "bound native discovery work" },
  { name: "ingest.anchor_bytes", value: INGEST_FIXED.anchorBytes, reason: "preserve cursor identity across runs" },
  { name: "ingest.default_files", value: INGEST_FIXED.defaultFiles, reason: "per-run file default, subject to ingest.max_files" },
  { name: "ingest.default_bytes", value: INGEST_FIXED.defaultBytes, reason: "per-run byte default within the source I/O bound" },
  { name: "capture_export.max_database_bytes", value: MAX_CAPTURE_DATABASE_BYTES, reason: "bound the native database scan" },
  { name: "RECORD_VARIANTS_MAX_BYTES", value: RECORD_VARIANTS_MAX_BYTES, reason: "keep the journal within the report reader's fixed input bound" },
  { name: "RECORD_VARIANTS_DAYS", value: RECORD_VARIANTS_DAYS, reason: "preserve the eight-day comparison window" },
  { name: "MAX_LOG_BYTES", value: MAX_LOG_BYTES, reason: "a partial lifecycle log could expose forgotten projects" },
  { name: "READ_ONLY_PROJECT_EXPORT_MAX_ROWS", value: READ_ONLY_PROJECT_EXPORT_MAX_ROWS, reason: "whole-export safety bound for read-only project export" },
  { name: "note.ttl_ms", value: NOTE_EXPIRY.ttl, reason: "store-wide expiry; no supported transport carries a shared value and older readers would disagree (D2 fallback, #806)" },
  { name: "note.unsettled_ms", value: NOTE_EXPIRY.unsettledMs, reason: "store-wide expiry, the same for every reader (D2 fallback, #806)" },
  { name: "note.max_text", value: MAX_TEXT, reason: "rows are synced; a larger local limit writes rows other readers refuse" },
  { name: "note.max_title", value: MAX_TITLE, reason: "rows are synced; a larger local limit writes rows other readers refuse" },
  { name: "note.max_targets", value: MAX_TARGETS, reason: "rows are synced; a larger local limit writes rows other readers refuse" },
  { name: "capture.max_window_days", value: CAPTURE_MAX_WINDOW_DAYS, reason: "format bound for capture windows" },
  { name: "config.max_bytes", value: MAX_CONFIG_BYTES, reason: "input-safety cap at a trust boundary" },
  { name: "hook.input_bytes", value: HOOK_INPUT_BYTES, reason: "hook protocol bound" },
  { name: "hook.output_bytes", value: HOOK_OUTPUT_BYTES, reason: "hook protocol bound" },
  { name: "mcp.live_search_rss_mb", value: LIVE_MCP_SEARCH_RSS_MB, reason: "measured acceptance value (#565), not a preference" },
  { name: "hook.budget_ms", value: HOOK_BUDGET_MS, reason: "R2 hook budget (#13); group B budgets must fit inside it" },
];

export type SettingKey = (typeof SETTINGS)[number]["key"];
const byKey = new Map(SETTINGS.map(def => [def.key, def]));
export function settingDef(key: string): SettingDef | undefined { return byKey.get(key); }
