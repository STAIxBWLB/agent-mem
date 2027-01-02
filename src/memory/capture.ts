import { assertNoPendingPurge } from "./purge-intent.ts";
import { CAPTURE_WINDOWS, HAS_TOOL_INDEX, AUTHORED_SWEEP, sweepHint, type SweepHint, TOOL_EVENT, TOOL_INDEX_SQL, TOOL_SWEEP, toolIndexReady, ADVANCE_CAPTURE_OFFLOAD, APPEND_CLAUDE_MEM_IMPORT, DRAIN_CAPTURE_TOOL_ROWS, COUNT_EXPIRED_CAPTURE_ROWS, CAPTURE_PHYSICAL_SHARD, CAPTURE_HOLDS, CAPTURE_HOLD_COUNTS, CAPTURE_SETTINGS, EVICT_CAPTURE_KEEPING_COUNT, CAPTURE_HELD_TRIM_LOSS, CAPTURE_OFFLOAD_CAP_LOSS, CAPTURE_OFFLOAD_WATERMARK, PRUNE_CAPTURE_BATCH, captureMetaCount, captureOffloadHold, readCaptureConfigObject, type CaptureDeletionRow } from "./capture-internal.ts";
import { heldClause, holdScope, matchHeldRows, pendingRecordHolds, type HoldSnapshot, type HoldTiming, type HoldRow } from "./candidate-pending.ts";
import { invalidateBriefCache, pendingBriefEvictions } from "../brief-cache.ts";
import { assertFormatFloor } from "./formats.ts";
import { Database } from "bun:sqlite";
import { HOOK_EVENTS } from "../hook-contract.ts";
import { boundWal } from "./sqlite-wal.ts";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { looksSecret } from "./screen.ts";
import { outsideCountPlanIsBounded } from "./capture-plan.ts";
import { captureAttribution, legacySummaryReceipt, normalizeCaptureFields, RecordNormalizationRefusal, SESSION_KEY, TRANSCRIPT_CAPTURE_EVENTS, type CaptureFields } from "./capture-input.ts";
export { CAPTURE_MAX_EXCERPT, CAPTURE_MAX_PATHS } from "./capture-input.ts";
import { memoryBase } from "./home.ts";
import { aliasWatch, captureShardDir, ensureShardDescriptor, readShardDescriptor, resolveAlias, shardKeyHash, shardMachineDir } from "./shard.ts";
import { assertProjectActive } from "./lifecycle.ts";
import { machineId } from "./machine.ts";
import { loadAmemConfig, repoConfigRoot } from "./config.ts";
// The writers below (writeCaptureConfigFile, writeCaptureConfig) are #808 (T4) scope and still name the built-ins.
import { CAPTURE_DEFAULT_CAP_MB, CAPTURE_DEFAULT_RETENTION_DAYS, captureLimit, captureSetting, candidateLifecycle, readSettingValues, readCaptureSettings, DOCTOR_SETTINGS, type CaptureSettings, type DoctorInput } from "./settings-file.ts";
import { isAuthoredEvent, authoredEventSql, captureCutoffs, captureWindowDays, configValues, effectiveCaptureConfig, writeCaptureWindowsFile } from "./capture-windows.ts";
import { fold } from "./policy.ts";
import { readWindowSql, readRef, type ReadWindow, type ReadRef, ftsTerms, fts5Available } from "./search-fts.ts";

/**
 * #13 design A, tier 2, born sharded (#15 T1): machine-local capture, one shard per project key. A shard lives at
 * `projects/<key-hash>/machine/<machine-id>/` under the memory home (D1's shard root, the scope table's machine
 * level), has its own locks, so sessions in two projects never contend, and is never synced and never read as
 * curated evidence. Deterministic extraction only (R4: no model call, no network): an event, a tool, paths, an
 * exit status and a bounded, secret-screened excerpt per row. No code path here touches the curated logs, so
 * curated notes, goals and work lists are never evicted or rewritten by capture maintenance (AC5).
 *
 * R6 bounds: a soft size cap and a retention window (defaults 512 MB per shard, 90 days), resolved at every
 * invocation from `CaptureOptions`, then the shard's `config.json`, then the home default `capture-config.json`
 * the capacity advisor (R7) writes. The 2026-10-17 owner decision keeps the P1 cap per shard; the machine-wide
 * total is #15 T5. Eviction removes the oldest capture rows first, in bounded batches per invocation, so shrinking
 * a cap finishes over later invocations instead of breaking the hook budget (R2).
 * ponytail: the cap counts row payload bytes, not the sqlite file's page slack or WAL; a VACUUM blocks writers and
 * stays out of the hook path, so file size can exceed the cap until pages are reused.
 *
 * R2 contention: a writer that cannot take its shard's lock within `busyTimeoutMs` closes a private segment
 * before publishing it atomically in `spool/`. The next uncontended writer (or explicit `drain()`) replays it
 * under a unique claim name. Segments are immutable; a claim's byte offset advances only after the rows commit.
 * Replay is idempotent per spooled line, so a crash between insert and acknowledgement never doubles a row.
 *
 * Migration: the pre-T1 machine-wide `capture/` (this branch never shipped) is drained per project on open —
 * each project key's rows move into its shard with their original timestamps, and the legacy store is removed
 * once empty.
 */

export { CAPTURE_DEFAULT_CAP_MB } from "./settings-file.ts";
/** #1104 option A: capture is short-term memory. This is the authored-row window (Record, Recap, Compact); tool events use `tool_retention_days` (14). */
export { CAPTURE_DEFAULT_RETENTION_DAYS } from "./settings-file.ts";
/** Well under the 150 ms R2 wall budget even with process startup: contention spools instead of waiting. */
export const CAPTURE_BUSY_TIMEOUT_MS = 25;
/** Eviction and drain work per invocation, so a shrunk cap or a long outage is worked off over many hooks. */
export const CAPTURE_EVICT_BATCH_ROWS = 256;
export const CAPTURE_EVICT_MAX_BATCHES = 4;
/** Wall-time bound for one invocation's eviction: with the batch bound, an append stays inside R2 after a cap shrink. */
export const CAPTURE_EVICT_MAX_MS = 25;

function invalidateCaptureBriefCaches(directory: string, project: string): void {
  const binding = { directory, project, section: "capture" as const };
  invalidateBriefCache(binding);
  invalidateBriefCache(binding, 2);
}
const CLAUDE_MEM_PRUNED_THROUGH = "claude-mem-pruned-through";

function prunedThrough(db: Database): string {
  const mark = db.query("SELECT value FROM meta WHERE key = ?").get(CLAUDE_MEM_PRUNED_THROUGH) as { value: string } | null;
  return mark?.value ?? "";
}

function addCaptureBytes(db: Database, delta: number): void {
  db.query("INSERT INTO meta (key, value) VALUES ('bytes', ?) ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + ?")
    .run(String(Math.max(0, delta)), delta);
}

type EvictionRow = HoldRow & { bytes: number };
type EvictionBudget = { batches: number };

/** Shared deletion path. The caller holds the capture database's writer transaction. */
/** Rows the last deleteCaptureRows call actually deleted; read right after it, inside the same synchronous step. */
let lastDeletedCount = 0;
function deleteCaptureRows(db: Database, dir: string, key: string, rows: readonly Pick<CaptureDeletionRow, "id" | "bytes" | "event">[]): { bytes: number; briefThrough: number } {
  // #1104: a row selected before this transaction may already be gone (another hook or GC); only rows this call deleted
  // count toward meta.bytes and the brief signal.
  const gone = rows.filter(({ id }) => db.query("DELETE FROM rows WHERE id = ?").run(id).changes > 0);
  const bytes = gone.reduce((sum, row) => sum + row.bytes, 0);
  lastDeletedCount = gone.length;
  const briefThrough = gone.reduce((id, row) => row.event === "Record" || row.event === "Recap" || row.event === "Compact"
    ? Math.max(id, row.id) : id, 0);
  if (briefThrough) invalidateCaptureBriefCaches(dir, key);
  if (bytes) addCaptureBytes(db, -bytes);
  return { bytes, briefThrough };
}

function pruneCaptureBatch(db: Database, dir: string, key: string, rows: readonly CaptureDeletionRow[]): number {
  const bytes = deleteCaptureRows(db, dir, key, rows).bytes;
  const latest = rows.reduce((at, row) => row.agent === "claude-mem" && row.at > at ? row.at : at, "");
  if (latest) db.query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = max(value, excluded.value)")
    .run(CLAUDE_MEM_PRUNED_THROUGH, latest);
  return bytes;
}

export const CAPTURE_DRAIN_MAX_LINES = 1000;
const BRIEF_SUMMARY_CANDIDATES = 32;
const SPOOL = "spool.jsonl";
const DRAINING = "spool.jsonl.draining";
const SPOOL_DIR = "spool";
const SPOOL_MAX_FILES = 32;
const SPOOL_MAX_BYTES = 256 * 1024;
const segmentName = /^spool-[0-9a-f-]+\.jsonl(?:\.offset-(\d+)(-skip)?)?(?:\.draining-[0-9a-f]+)?$/;
const summarySegment = /^spool-[0-9a-f]{13}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{24}-01-([0-9a-f]{64})\.jsonl$/;
const isDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
let spoolSequence = 0;
const spoolToken = () => `${Date.now().toString(16).padStart(13, "0")}-${process.pid.toString(16).padStart(8, "0")}-${(spoolSequence++).toString(16).padStart(8, "0")}-${randomBytes(12).toString("hex")}`;

export interface CaptureInput extends CaptureFields { project: string }
export interface CaptureRow {
  id: number; at: string; project: string; agent: string; event: string;
  tool: string | null; paths: string[]; status: string | null; excerpt: string;
  /** #173 attribution, absent on older rows: a 16-hex session hash and the subagent marker. */
  session?: string; subagent?: true;
}
export interface CaptureConfig { capMb: number; retentionDays: number }
export interface CaptureOptions {
  memoryDir?: string;
  home?: string;
  /** The project key this shard belongs to; aliases resolve to the canonical key (#15 D2). */
  project: string;
  /** Defaults to this machine's `machine.json` identity, shared with the curated store. */
  machine?: string;
  now?: () => number;
  /** Host-supplied R6 values win over the shard and home config files. */
  capMb?: number; retentionDays?: number;
  busyTimeoutMs?: number;
  /** Host-only brief view: open existing capture only, without schema/index/replay writes. */
  readOnly?: boolean;
  /** Host-only row ceiling for the read-only snapshot; overflow is unavailable, never empty. */
  maxReadRows?: number;
  /** Host-only optional brief: retain the newest maxReadRows ids, with explicit partial coverage. */
  recentReadRows?: boolean;
  /** Excerpt screen; defaults to the built-in secret screen. A host passes its stricter policy. */
  screen?: (text: string) => boolean;
  /** Caps a caller may lower (F4); the built-in caps and the person's configured caps are the ceiling, so a larger value is ignored (a host can tighten, never loosen). */
  excerptBytes?: number; capturePaths?: number;
  /** The working directory the capture belongs to: its repository's `.amem/config` narrows the policy (deny paths, caps) for this store. Absent: the machine configuration only. */
  cwd?: string;
  /**
   * #15 T5: a writable open of an archived or forgotten project is refused (the person took it out of recall; `amem project unarchive` brings an archived one back).
   * `ignore` is for the maintenance that must still reach the shard (gc, export): it never appends.
   */
  lifecycle?: "enforce" | "ignore";
}
/** A bounded, index-only answer to an event count outside the retained recent window (#331). */
export interface CaptureOutsideCount {
  /** Matching rows outside the window, at most the store's window bound. */
  rows: number;
  /** True when the true count is at least one more than `rows` reports. */
  capped: boolean;
  /** False when nothing could answer this event safely: no derived index, or a plan that is not the bounded seek. */
  available: boolean;
}
export interface CaptureAppendOptions {
  /** Opaque stable source receipt for deterministic transcript replay. Requires an explicit source timestamp. */
  receipt?: string;
}
export type CaptureAppend = { id: number; already?: true } | { spooled: true };

/** One row after validation, deny-filtering, bounding and screening: what both the insert and the spool carry. */
interface NormalizedCapture {
  at: string; project: string; agent: string; event: string;
  tool: string | null; paths: string[]; status: string | null; excerpt: string; bytes: number;
  session?: string; subagent?: true;
  /** Entropy per spooled line, so two byte-identical hook events are two rows; a replayed line still dedupes. */
  nonce?: string;
}

/** The R6 settings one config file holds; absent or invalid keys are simply not set. */
export function readCaptureConfigFile(path: string): Partial<CaptureConfig> {
  return configValues(readCaptureConfigObject(path));
}

/** Merge `config` into one config file; only given keys change. The person (or R7's apply) writes these, never an agent. */
export function writeCaptureConfigFile(path: string, config: Partial<CaptureConfig>): Partial<CaptureConfig> {
  // #1104: one atomic write of both windows; an existing single legacy window is kept (capture-windows.ts).
  const { toolRetentionDays: _tool, ...next } = writeCaptureWindowsFile(path, { ...(config.capMb === undefined ? {} : { capMb: config.capMb }), ...(config.retentionDays === undefined ? {} : { retentionDays: config.retentionDays }) },
    { capMb: CAPTURE_DEFAULT_CAP_MB });
  return next;
}

/**
 * The effective R6 settings for a shard directory: the shard's config over the home default (`capture-config.json`, which the capacity advisor writes)
 * over the person's machine configuration (`amem.config.json` `capture`, F4) over the built-in defaults. A malformed machine configuration throws.
 */
export function readCaptureConfig(dir: string, base?: string): CaptureConfig {
  return effectiveCaptureConfig(dir, base).config;
}

/** Adjust a shard's own R6 bounds (an override of the home default); merged over that shard's current file. */
export function writeCaptureConfig(dir: string, config: Partial<CaptureConfig>): CaptureConfig {
  const next = writeCaptureConfigFile(join(dir, "config.json"), config);
  return { capMb: next.capMb ?? CAPTURE_DEFAULT_CAP_MB, retentionDays: next.retentionDays ?? CAPTURE_DEFAULT_RETENTION_DAYS };
}

const lockError = (error: unknown): boolean => /lock|busy/i.test((error as Error)?.message ?? "");

/**
 * #173 migration, safe under concurrent first opens after an upgrade. Another writer can add a column between our
 * table_info read and our ALTER; SQLite then reports "duplicate column name", which means the column exists. Lock
 * and busy errors still propagate, so the constructor's contended path spools as before.
 */
export function addAttributionColumns(db: Database, beforeAlter?: (column: string) => void): void {
  const has = () => new Set((db.query("PRAGMA table_info(rows)").all() as { name: string }[]).map(c => c.name));
  for (const [column, type] of [["session", "TEXT"], ["subagent", "INTEGER"]] as const) {
    if (has().has(column)) continue;
    beforeAlter?.(column);
    try { db.run(`ALTER TABLE rows ADD COLUMN ${column} ${type}`); }
    catch (error) { if (!/duplicate column name/i.test((error as Error)?.message ?? "") || !has().has(column)) throw error; }
  }
}

interface RawRow { id: number; at: string; project: string; agent: string; event: string; tool: string | null; paths: string; status: string | null; excerpt: string; bytes: number; session?: string | null; subagent?: number | null }
const toRow = (r: RawRow): CaptureRow => ({ id: r.id, at: r.at, project: r.project, agent: r.agent, event: r.event, tool: r.tool, paths: JSON.parse(r.paths) as string[], status: r.status, excerpt: r.excerpt, ...captureAttribution(r) });

/** Owned by a single exhaustive search. Never retain IDs on a store or session. */
export interface CaptureSearchWindow {
  pending?: { store: CaptureStore; match: string; after: number; version: number; changes: number; ids: number[] };
}

export class CaptureStore {
  /** #1097: the prune batch deleter, reachable only through the internal symbol so it stays off the host API. */
  static [PRUNE_CAPTURE_BATCH] = pruneCaptureBatch;
  static [ADVANCE_CAPTURE_OFFLOAD](db: Database, expected: number, through: number): void {
    if (!db.inTransaction || !Number.isSafeInteger(through) || through <= expected || (captureMetaCount(db, CAPTURE_OFFLOAD_WATERMARK) ?? 0) !== expected)
      throw new Error("Capture offload could not advance its watermark. Preview amem capture offload again.");
    db.query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(CAPTURE_OFFLOAD_WATERMARK, String(through));
  }
  readonly dir: string;
  /** Highest Record or summary id inserted, replayed or evicted by a committed write on this instance. */
  briefCommitId = 0;
  /** The canonical project key of this shard (aliases resolved). */
  readonly key: string;
  /** Rows the pre-T1 machine-wide capture store handed this shard on open. */
  readonly migrated: number;
  private readonly base: string;
  private readonly requestedKey: string;
  private readonly db: Database;
  private readonly now: () => number;
  private readonly screen: (text: string) => boolean;
  /** The settings this open read once; every limit below comes from it. */
  private readonly settings: CaptureSettings;
  private readonly homeRefused: boolean;
  private readonly caps: import("./capture-input.ts").CaptureCaps;
  private readonly capMb: number;
  private readonly retentionDays: number;
  private readonly offloadHold: boolean;
  /** #1104: tool-event window, never longer than `retentionDays` (the authored window). */
  private readonly toolRetentionDays: number;
  /** #1104: effective authored window, at least CAPTURE_AUTHORED_FLOOR_DAYS in a two-window configuration. */
  private readonly authoredDays: number;
  /** Set when the schema setup itself met the lock: appends spool without touching the database again. */
  private contended = false;
  private readonly readOnly: boolean;
  private recentReadIds?: number[];
  /** The oldest retained (at,id) pair: every row below it is outside the recent window. */
  private recentBoundary?: { at: string; id: number };
  /** The host's own window bound, reused as the outside count's cost bound. */
  private maxRecentReadRows = 0;
  /** True when the optional recent snapshot excludes older capture rows. */
  readonly recentReadTruncated: boolean = false;
  private readonly gcTiming?: HoldTiming;
  private timing?: HoldTiming;
  private snapshot?: HoldSnapshot | null;
  private heldIds: Set<number> | null = null;
  private throughId = 0;

  constructor(opts: CaptureOptions) {
    if (typeof opts.project !== "string" || !opts.project.trim()) throw new Error("capture shards need a project key");
    if (opts.memoryDir !== undefined && opts.home !== undefined) throw new Error("choose a home or an exact memory directory");
    this.readOnly = opts.readOnly === true;
    if (opts.readOnly !== undefined && typeof opts.readOnly !== "boolean") throw new Error("invalid capture read-only option");
    if (opts.recentReadRows !== undefined && (typeof opts.recentReadRows !== "boolean" || !this.readOnly)) throw new Error("recent capture rows require a read-only store");
    const maxReadRows = opts.maxReadRows ?? 128;
    if (this.readOnly && (!Number.isSafeInteger(maxReadRows) || maxReadRows < 1 || maxReadRows >= Number.MAX_SAFE_INTEGER)) throw new Error("invalid capture read row bound");
    this.base = opts.memoryDir ?? memoryBase(opts.home);
    assertFormatFloor(this.base, "capture");
    const machine = opts.machine ?? (this.readOnly ? this.existingMachine() : machineId(this.base).id);
    if (this.readOnly && !/^[a-f0-9]{16}$/.test(machine)) throw new Error("capture machine identity unavailable");
    this.requestedKey = opts.project;
    const physical = (opts as { [CAPTURE_PHYSICAL_SHARD]?: true })[CAPTURE_PHYSICAL_SHARD] === true && !this.readOnly;
    this.key = physical ? opts.project : resolveAlias(this.base, opts.project);
    if (!this.readOnly && opts.lifecycle !== "ignore") assertProjectActive(this.base, this.key);
    if (this.readOnly) {
      const descriptor = lstatSync(join(this.base, "projects", shardKeyHash(this.key), "project.json"));
      if (!descriptor.isFile() || descriptor.isSymbolicLink() || descriptor.size > 4096
        || readShardDescriptor(this.base, shardKeyHash(this.key))?.key !== this.key) throw new Error("capture shard identity unavailable");
    } else ensureShardDescriptor(this.base, this.key);
    this.dir = physical ? shardMachineDir(this.base, this.key, machine) : captureShardDir(this.base, opts.project, machine);
    if (!this.readOnly) {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      chmodSync(this.dir, 0o700); // mkdir's mode applies only when it creates the directory
    }
    if (this.readOnly) for (const file of [join(this.dir, "config.json"), join(this.base, "capture-config.json")]) {
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024)) throw new Error("capture configuration unavailable");
    }
    const snapshot = (opts as { [CAPTURE_SETTINGS]?: CaptureSettings })[CAPTURE_SETTINGS] ?? (this.readOnly ? (opts as DoctorInput)[DOCTOR_SETTINGS]?.capture : undefined);
    const repoRoot = opts.cwd === undefined ? undefined : repoConfigRoot(opts.cwd);
    const { config, offloadHold, sources, settings, homeRefused } = effectiveCaptureConfig(this.dir, this.base, !this.readOnly, repoRoot, snapshot);
    this.settings = settings;
    this.homeRefused = homeRefused;
    this.gcTiming = (opts as { [CAPTURE_HOLDS]?: HoldTiming })[CAPTURE_HOLDS];
    this.capMb = opts.capMb ?? config.capMb;
    this.retentionDays = opts.retentionDays ?? config.retentionDays;
    this.offloadHold = offloadHold;
    // One read of each config file decides the cap, both windows and the floor (#1104).
    const windows = captureWindowDays(this.dir, this.base, this.retentionDays, opts.retentionDays !== undefined, sources);
    this.toolRetentionDays = windows.tool; this.authoredDays = windows.authored;
    this.now = opts.now ?? Date.now;
    const configured = loadAmemConfig(this.base, repoRoot).config;
    // F4: the person's PII patterns screen every excerpt and their deny paths filter every path, whoever appends (hook, ingest or library). A host's own `screen` replaces only the secret part.
    const patterns = configured.piiPatterns.map(fold).filter(Boolean);
    const base = opts.screen ?? looksSecret;
    this.screen = patterns.length ? (text: string) => base(text) || patterns.some(pattern => fold(text).includes(pattern)) : base;
    const lowest = (a: number | undefined, b: number | undefined) => a === undefined ? b : b === undefined ? a : Math.min(a, b);
    this.caps = { excerptBytes: lowest(lowest(opts.excerptBytes, configured.excerptBytes), settings.maxExcerpt), paths: lowest(lowest(opts.capturePaths, configured.capturePaths), settings.maxPaths),
      ...(configured.denyPaths.length ? { denyPaths: configured.denyPaths } : {}) };
    const file = join(this.dir, "capture.db");
    if (this.readOnly) {
      // Refuse absent/cold state without authoring machine, shard, schema, FTS or spool metadata.
      for (const directory of [this.base, join(this.base, "projects"), join(this.base, "projects", shardKeyHash(this.key)),
        join(this.base, "projects", shardKeyHash(this.key), "machine"), this.dir]) {
        const stat = lstatSync(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("capture read path unavailable");
      }
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("capture database unavailable");
      const timeout = opts.busyTimeoutMs ?? 0;
      if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > 3000) throw new Error("invalid capture busy timeout");
      const db = this.db = new Database(file, { readonly: true });
      try {
        assertNoPendingPurge(this.base);
        db.run(`PRAGMA busy_timeout = ${timeout}`); db.run("PRAGMA cache_size = -2048"); db.run("PRAGMA mmap_size = 0");
        db.run("BEGIN");
        if (opts.recentReadRows) {
          // The existing rows_at index supplies the reverse time/id walk; retain ids and the oldest retained pair only.
          // One sentinel records excluded history without counting or loading its bodies.
          const sql = "SELECT id, at FROM rows INDEXED BY rows_at ORDER BY at DESC, id DESC LIMIT ?";
          const plan = db.query(`EXPLAIN QUERY PLAN ${sql}`).all(maxReadRows + 1) as { detail: string }[];
          if (plan.some(row => row.detail.includes("TEMP B-TREE"))) throw new Error("capture recent index unavailable");
          const recent = db.query(sql).all(maxReadRows + 1) as { id: number; at: string }[];
          const retained = recent.slice(0, maxReadRows);
          this.recentReadIds = retained.map(row => row.id);
          const boundary = retained.at(-1);
          if (boundary) this.recentBoundary = { at: boundary.at, id: boundary.id };
          this.maxRecentReadRows = maxReadRows;
          this.recentReadTruncated = recent.length > maxReadRows;
        } else {
          const count = (db.query("SELECT COUNT(*) AS n FROM (SELECT 1 FROM rows LIMIT ?)").get(maxReadRows + 1) as { n: number }).n;
          if (count > maxReadRows) throw new Error("capture brief row bound exceeded");
        }
        if (resolveAlias(this.base, this.requestedKey) !== this.key) throw new Error("capture alias binding changed");
      } catch (error) { db.close(); throw error; }
      this.migrated = 0;
      return;
    }
    const db = new Database(file, { create: true });
    this.db = db;
    try { assertNoPendingPurge(this.base); } catch (error) { db.close(); throw error; }
    try { if ((lstatSync(file).mode & 0o7777) !== 0o600) chmodSync(file, 0o600); } catch { /* best effort */ }
    try {
      db.run(`PRAGMA busy_timeout = ${opts.busyTimeoutMs === undefined ? captureLimit(settings, "busyTimeoutMs") : lowest(opts.busyTimeoutMs, settings.busyTimeoutMs)}`);
      db.run("PRAGMA journal_mode = WAL");
      // #687: bounded on every open, hooks included (a memory-only pragma). Capture never runs an explicit checkpoint: hooks must not wait.
      boundWal(db);
      const initialize = () => {
        db.run(`CREATE TABLE IF NOT EXISTS rows (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, project TEXT NOT NULL, agent TEXT NOT NULL, event TEXT NOT NULL,
        tool TEXT, paths TEXT NOT NULL, status TEXT, excerpt TEXT NOT NULL, bytes INTEGER NOT NULL, spool_id TEXT)`);
        db.run("CREATE UNIQUE INDEX IF NOT EXISTS rows_spool ON rows (spool_id) WHERE spool_id IS NOT NULL");
        db.run("CREATE INDEX IF NOT EXISTS rows_at ON rows (at)");
        db.run("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
        // #173: additive nullable columns. Older readers use explicit or `SELECT *` column names and ignore extras.
        addAttributionColumns(db);
        this.ensureBriefSummaryIndex(true);
        this.ensureBriefRecordIndex(true);
        this.ensureFts();
      };
      // #1076: publish a new schema in one commit. Existing shards can open
      // without a writer lock and keep the usual incremental migrations.
      const exists = () => db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rows'").get();
      if (exists()) initialize();
      else db.transaction(() => {
        const fresh = !exists(); // A concurrent older writer may have populated the table while we waited.
        initialize();
        if (fresh) db.run(TOOL_INDEX_SQL);
      }).immediate();
    } catch (error) {
      if (!lockError(error)) { db.close(); throw error; }
      this.contended = true; // R2: the hook spools and exits instead of waiting out another writer
    }
    this.migrated = this.contended ? 0 : this.migrateLegacy();
  }

  private existingMachine(): string {
    const file = join(this.base, "machine.json"), stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error("capture machine identity unavailable");
    const value = JSON.parse(readFileSync(file, "utf8")) as { id?: unknown };
    if (typeof value?.id !== "string" || !/^[a-f0-9]{16}$/.test(value.id)) throw new Error("capture machine identity unavailable");
    return value.id;
  }
  private writable(): void {
    assertNoPendingPurge(this.base);
    if (this.readOnly) throw new Error("capture store is read-only");
  }
  private checkReadBinding(): void {
    assertNoPendingPurge(this.base);
    if (this.readOnly && resolveAlias(this.base, this.requestedKey) !== this.key) throw new Error("capture alias binding changed");
  }

  /** The pre-T1 machine-wide store hands this project key's rows AND spool lines to the shard, once; an emptied legacy store goes away. */
  private migrateLegacy(): number {
    const legacyDir = join(this.base, "capture"); // the pre-T1 machine-wide location (this branch never shipped)
    const file = join(legacyDir, "capture.db");
    if (!existsSync(file)) return 0;
    const homeDefault = join(this.base, "capture-config.json");
    if (existsSync(join(legacyDir, "config.json")) && !existsSync(homeDefault)) renameSync(join(legacyDir, "config.json"), homeDefault);
    let legacy: Database | undefined;
    let moved = 0;
    try {
      legacy = new Database(file);
      legacy.run(`PRAGMA busy_timeout = ${captureLimit(this.settings, "busyTimeoutMs")}`); // never stall a hook on another project's migration
      const rows = legacy.query("SELECT * FROM rows WHERE project = ? OR project = ? ORDER BY id").all(this.key, this.requestedKey) as RawRow[];
      // `legacy:<id>` spool ids make the move idempotent: a crash between the two writes replays nothing.
      this.db.transaction(() => {
        for (const r of rows) {
          const row: NormalizedCapture = { at: r.at, project: this.key, agent: r.agent, event: r.event, tool: r.tool, status: r.status,
            paths: JSON.parse(r.paths) as string[], excerpt: r.excerpt, bytes: r.bytes };
          if (!this.insertRow(row, `legacy:${r.id}`).already) moved++;
        }
      }).immediate();
      legacy.transaction(() => { for (const r of rows) legacy!.query("DELETE FROM rows WHERE id = ?").run(r.id); }).immediate();
      // Legacy spool lines for this key move to the shard spool (they drain on the next append); other keys' lines stay.
      let spoolLeft = 0;
      for (const name of ["spool.jsonl", "spool.jsonl.draining"]) {
        const legacySpool = join(legacyDir, name);
        if (!existsSync(legacySpool)) continue;
        const lines = readFileSync(legacySpool, "utf8").split("\n").filter(Boolean);
        const keep: string[] = [];
        for (const line of lines) {
          let project = "";
          try { project = String((JSON.parse(line) as { project?: unknown }).project ?? ""); } catch { /* unparseable: keep */ }
          if (project === this.key || project === this.requestedKey) this.spoolRaw(line);
          else keep.push(line);
        }
        if (keep.length) { writeFileSync(legacySpool, keep.join("\n") + "\n", { mode: 0o600 }); spoolLeft += keep.length; }
        else rmSync(legacySpool, { force: true });
      }
      if ((legacy.query("SELECT COUNT(*) AS n FROM rows").get() as { n: number }).n === 0 && spoolLeft === 0) {
        legacy.close();
        legacy = undefined;
        for (const name of ["capture.db", "capture.db-wal", "capture.db-shm"]) rmSync(join(legacyDir, name), { force: true });
        try { rmSync(legacyDir, { recursive: true }); } catch { /* a leftover file keeps the directory */ }
      }
    } catch { return moved; } // locked or unreadable: the next open of this project retries
    finally { legacy?.close(); }
    return moved;
  }

  /** Keep line bytes and their primary hash readable by old drainers, including across a claim rename. */
  private spoolRaw(line: string, legacyKey?: string): void {
    const directory = join(this.dir, SPOOL_DIR), writing = join(directory, ".writing");
    mkdirSync(writing, { recursive: true, mode: 0o700 });
    const suffix = legacyKey === undefined ? "" : `-01-${legacyKey}`;
    const name = `spool-${spoolToken()}${suffix}.jsonl`, temporary = join(writing, name);
    try {
      writeFileSync(temporary, line + "\n", { mode: 0o600, flag: "wx" }); // closes before readers can see it
      renameSync(temporary, join(directory, name));
    } finally { rmSync(temporary, { force: true }); }
  }

  /** External-content FTS5 over the excerpts, kept in sync by triggers, so capture search needs no catch-up pass. */
  private ensureFts(): void {
    if (!fts5Available()) return; // the R5 fallback: capture rows are stored, search skips this tier
    const had = !!this.db.query("SELECT 1 FROM sqlite_master WHERE name = 'fts' AND type = 'table'").get();
    this.db.run("CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(body, content='rows', content_rowid='id')");
    this.db.run("CREATE TRIGGER IF NOT EXISTS rows_ai AFTER INSERT ON rows BEGIN INSERT INTO fts (rowid, body) VALUES (new.id, new.excerpt); END");
    this.db.run("CREATE TRIGGER IF NOT EXISTS rows_ad AFTER DELETE ON rows BEGIN INSERT INTO fts (fts, rowid, body) VALUES ('delete', old.id, old.excerpt); END");
    this.db.run("CREATE TRIGGER IF NOT EXISTS rows_au AFTER UPDATE ON rows BEGIN INSERT INTO fts (fts, rowid, body) VALUES ('delete', old.id, old.excerpt); INSERT INTO fts (rowid, body) VALUES (new.id, new.excerpt); END");
    // Rows written before FTS existed (or before a platform gained it) are indexed once; triggers keep it level.
    if (!had && (this.db.query("SELECT COUNT(*) AS n FROM rows").get() as { n: number }).n > 0) this.db.run("INSERT INTO fts (rowid, body) SELECT id, excerpt FROM rows");
  }

  private mcpReady = false;
  private briefReady = false;
  private prepareBriefSummaryIndex(): void {
    if (this.readOnly || this.briefReady) return;
    try { this.ensureBriefSummaryIndex(false); this.ensureBriefRecordIndex(false); this.briefReady = true; }
    catch { /* Optional summary coverage remains partial; query engines remain independent. */ }
  }
  /** One-time MCP read cost only: hooks neither create this derived index nor scan history to fill it. */
  private ensureMcpFts(): boolean {
    if (this.readOnly) return !!this.db.query("SELECT 1 FROM sqlite_master WHERE name = 'mcp_fts' AND type = 'table'").get();
    if (!fts5Available()) return false;
    if (this.mcpReady) return true;
    try {
      this.db.transaction(() => {
        const hadMcp = !!this.db.query("SELECT 1 FROM sqlite_master WHERE name = 'mcp_fts' AND type = 'table'").get();
        const body = (row: string) => `${row}.excerpt || char(10) || COALESCE((SELECT group_concat(value, ' ') FROM json_each(${row}.paths)), '') || char(10) || ${row}.event`;
        this.db.run("CREATE VIRTUAL TABLE IF NOT EXISTS mcp_fts USING fts5(body)");
        this.db.run(`CREATE TRIGGER IF NOT EXISTS rows_mcp_ai AFTER INSERT ON rows BEGIN INSERT INTO mcp_fts(rowid, body) VALUES (new.id, ${body("new")}); END`);
        this.db.run("CREATE TRIGGER IF NOT EXISTS rows_mcp_ad AFTER DELETE ON rows BEGIN DELETE FROM mcp_fts WHERE rowid = old.id; END");
        this.db.run(`CREATE TRIGGER IF NOT EXISTS rows_mcp_au AFTER UPDATE ON rows BEGIN DELETE FROM mcp_fts WHERE rowid = old.id; INSERT INTO mcp_fts(rowid, body) VALUES (new.id, ${body("new")}); END`);
        if (!hadMcp) this.db.run(`INSERT INTO mcp_fts(rowid, body) SELECT rows.id, ${body("rows")} FROM rows`);
      }).immediate();
      this.mcpReady = true;
      return true;
    } catch {
      // Missing/unavailable derived search is not a capture read failure. Retry on the next independent read.
      return false;
    }
  }

  private bytes(): number {
    return Number((this.db.query("SELECT value FROM meta WHERE key = 'bytes'").get() as { value: string } | null)?.value ?? "0");
  }
  private addBytes(delta: number): void {
    addCaptureBytes(this.db, delta);
  }

  /**
   * One capture row. Validation, deny-filtering, bounding and screening happen once, BEFORE anything is written:
   * the spool holds only the screened row (never raw input, so no secret or PII excerpt ever reaches spool.jsonl),
   * and a later drainer — under any screen — inserts exactly that row. On lock contention the row goes to the spool
   * and the caller exits fast (R2); the next uncontended writer replays it with its original timestamp.
   */
  append(input: CaptureInput, options: CaptureAppendOptions = {}): CaptureAppend {
    this.writable();
    const str = (v: unknown, max: number) => typeof v === "string" && v.length > 0 && v.length <= max;
    if (!str(input.project, 400) || !str(input.agent, 64) || !str(input.event, 64)) throw new Error("capture rows need a project, an agent and an event");
    if (input.at !== undefined && (typeof input.at !== "string" || !Number.isFinite(Date.parse(input.at)))) throw new Error("capture row time must be a parseable time string");
    const receipt = options.receipt;
    const legacy = legacySummaryReceipt in options ? options[legacySummaryReceipt] : undefined;
    if (legacy !== undefined && receipt === undefined) {
      // refusal-by-design: operator-knowledge only the library caller can supply the paired receipts.
      throw new Error("legacy summary receipt requires a primary receipt. Supply both receipts or omit the legacy receipt.");
    }
    if (legacy !== undefined && !TRANSCRIPT_CAPTURE_EVENTS.includes(input.event)) {
      // refusal-by-design: operator-knowledge the caller chooses the event and receipt pair.
      throw new Error("legacy receipts are only for transcript summaries. Omit the legacy receipt for this event.");
    }
    if (receipt !== undefined && (!isDigest(receipt) || input.at === undefined) || legacy !== undefined && !isDigest(legacy)) {
      throw new Error("capture receipt needs a stable time and a 64-hex digest");
    }
    const row = this.normalize(input);
    // Pending hook Records must stay whole when caps or screening change before replay.
    // Check before receipt derivation or any spool/DB write; drainers retire this policy refusal whole.
    if (input.event === "Record" && (row.excerpt !== input.excerpt || JSON.stringify(row.paths) !== JSON.stringify(input.paths ?? []))) {
      throw new RecordNormalizationRefusal();
    }
    // Reuse the immutable spool format and its existing unique index: a crash between capture and cursor
    // advance replays exactly the same screened line, whether first written directly or under contention.
    const spoolKey = (nonce: string) => createHash("sha256").update(this.spoolLine(row, nonce)).digest("hex");
    // #1027: never persist the hook digest on a retry. Only its screened row key can travel with the segment.
    const legacySpoolId = legacy === undefined ? undefined : spoolKey(legacy);
    if (this.contended) {
      this.spool(row, receipt, legacySpoolId);
      return { spooled: true };
    }
    const spoolId = receipt === undefined ? null : spoolKey(receipt);
    let steady: (() => void) | undefined, committed: CaptureAppend;
    try {
      this.drain(); // replay earlier spooled rows first, so row ids stay in hook order
      // The row and its running byte count commit or roll back together: a lock after the INSERT cannot spool a duplicate.
      const result = this.db.transaction((): CaptureAppend => {
        return this.insertRow(row, spoolId, legacySpoolId, receipt, legacy);
      }).immediate();
      // A row with a receipt comes from an intake that can read it again, so that caller must not pass it by (#1314).
      if (receipt !== undefined) steady = aliasWatch(this.base);
      if ("id" in result && (row.event === "Record" || row.event === "Recap" || row.event === "Compact")) this.briefCommitId = Math.max(this.briefCommitId, result.id);
      try { this.evict(); } catch (error) {
        if (!lockError(error)) throw error; // the row is already committed; a locked eviction simply resumes on a later append
      }
      committed = result;
    } catch (error) {
      if (!lockError(error)) throw error;
      this.spool(row, receipt, legacySpoolId);
      return { spooled: true };
    }
    steady?.(); // Outside the lock handling above: an EBUSY on the alias log is no lock on this store.
    return committed;
  }

  /** Imported rows need a watermark check under the same writer lock as the insert. A busy import retries from its cursor. */
  [APPEND_CLAUDE_MEM_IMPORT](input: CaptureInput, receipt: string): "added" | "skipped" {
    this.writable();
    // refusal-by-design: operator-knowledge the library caller owns the project identity and stable source receipt.
    if (input.project !== this.key || input.agent !== "claude-mem" || !input.at || !isDigest(receipt))
      throw new Error("amem import claude-mem --capture-days requires a capture row bound to the project and a stable source receipt");
    const row = this.normalize(input);
    const spoolId = createHash("sha256").update(this.spoolLine(row, receipt)).digest("hex");
    const added = this.db.transaction(() => {
      return row.at > prunedThrough(this.db) && !this.insertRow(row, spoolId).already;
    }).immediate();
    if (added) {
      const steady = aliasWatch(this.base);
      try { this.evict(); } catch (error) { if (!lockError(error)) throw error; }
      steady();
    }
    return added ? "added" : "skipped";
  }

  /** The one place input becomes a row: caps fields, deny-filters paths, screens the excerpt, counts its bytes. */
  private normalize(input: CaptureInput): NormalizedCapture {
    const { at, agent, event, tool, paths, status, excerpt, bytes, session, subagent } = normalizeCaptureFields(input, () => this.now(), text => this.screen(text), this.caps);
    return { at, project: input.project, agent, event, tool, paths, status, excerpt, bytes, ...(session ? { session } : {}), ...(subagent ? { subagent } : {}) };
  }

  private spoolLine(row: NormalizedCapture, nonce = randomBytes(12).toString("hex")): string {
    return JSON.stringify({ ...row, nonce });
  }

  private spool(row: NormalizedCapture, nonce?: string, legacyKey?: string): void {
    this.spoolRaw(this.spoolLine(row, nonce), legacyKey);
  }

  /**
   * Immutable segments with unique claims: a stale drainer can remove only its own old name. Recovery may
   * steal a live claim; both readers can replay it safely because row ids dedupe and neither mutates its inode.
   * Offset acknowledgement is another rename, after commit, so a crash always leaves replayable evidence.
   * ponytail: unpublished files left in .writing by a killed writer are not replayed (they may be partial).
   * Quiescent maintenance may remove them; durable recovery of an interrupted append needs a journal/fsync.
   * Legacy fixed names are accepted for upgrade, but old-version writers must stop before upgrading: their
   * already-open shared inode cannot be made immutable by a newer reader.
   */
  drain(): { drained: number; skipped: number } {
    this.writable();
    let budget = CAPTURE_DRAIN_MAX_LINES, byteBudget = SPOOL_MAX_BYTES, drained = 0, skipped = 0;
    if (this.contended) return { drained, skipped };
    const started = performance.now();
    const directory = join(this.dir, SPOOL_DIR);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const candidates: { file: string; name: string; offset: number; skip: boolean }[] = [];
    // Fixed-name imports are only compatibility inputs; all acknowledgements use unique names thereafter.
    for (const name of [DRAINING, SPOOL]) {
      if (existsSync(join(this.dir, name))) candidates.push({ file: join(this.dir, name), name: `spool-${spoolToken()}.jsonl`, offset: 0, skip: false });
    }
    const entries = opendirSync(directory);
    try {
      for (let scanned = 0; scanned < 256 && candidates.length < SPOOL_MAX_FILES; scanned++) {
        const entry = entries.readSync();
        if (!entry) break;
        const match = segmentName.exec(entry.name);
        if (entry.isFile() && match) candidates.push({ file: join(directory, entry.name), name: entry.name.split(".offset-")[0]!.split(".draining-")[0]!,
          offset: Number(match[1] ?? 0), skip: !!match[2] });
      }
    } finally { entries.closeSync(); }
    const validRow = (row: Partial<NormalizedCapture>): row is NormalizedCapture =>
      typeof row.at === "string" && row.at.length > 0 && typeof row.project === "string" && row.project.length > 0
      && typeof row.agent === "string" && row.agent.length > 0 && typeof row.event === "string" && row.event.length > 0
      && (row.tool === null || typeof row.tool === "string") && Array.isArray(row.paths) && row.paths.every((p) => typeof p === "string")
      && (row.status === null || typeof row.status === "string") && typeof row.excerpt === "string"
      && typeof row.bytes === "number" && Number.isFinite(row.bytes) && row.bytes >= 0
      && (row.session === undefined || typeof row.session === "string" && SESSION_KEY.test(row.session)) && (row.subagent === undefined || row.subagent === true);
    candidates.sort((a, b) => a.name.localeCompare(b.name));
    for (const source of candidates) {
      if (budget <= 0 || byteBudget <= 0 || performance.now() - started >= captureLimit(this.settings, "spoolDrainMs")) break;
      const file = join(directory, `${source.name}.offset-${source.offset}${source.skip ? "-skip" : ""}.draining-${randomBytes(12).toString("hex")}`);
      try { renameSync(source.file, file); } catch { continue; } // another drainer claimed this exact name
      let bytes: Buffer, size: number;
      try {
        const fd = openSync(file, "r");
        try {
          size = statSync(file).size;
          bytes = Buffer.alloc(Math.min(byteBudget, Math.max(0, size - source.offset)));
          bytes = bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, source.offset));
        } finally { closeSync(fd); }
      } catch { continue; } // a recovery reader may already have moved our unique claim
      byteBudget -= bytes.length;
      let consumed = 0, skipping = source.skip;
      const batch: string[] = [];
      while (consumed < bytes.length && batch.length < budget) {
        const newline = bytes.indexOf(10, consumed);
        if (newline < 0) {
          if (source.offset + bytes.length < size) {
            // A short window may only be the allowance left after another file, not an oversized row.
            if (consumed === 0 && bytes.length === SPOOL_MAX_BYTES) { consumed = bytes.length; skipping = true; }
            break;
          }
          if (!skipping) batch.push(bytes.subarray(consumed).toString("utf8"));
          else skipped++;
          consumed = bytes.length; skipping = false; break;
        }
        const line = bytes.subarray(consumed, newline).toString("utf8");
        consumed = newline + 1;
        if (skipping) { skipped++; skipping = false; }
        else if (line) batch.push(line);
      }
      // The suffix describes one complete, LF-terminated line, never a batch or a resumed tail.
      const hint = summarySegment.exec(source.name)?.[1];
      const legacyKey = hint && source.offset === 0 && !source.skip && bytes.length === size && bytes.indexOf(10) === size - 1
        ? hint : undefined;
      try {
        let summaryThrough = 0;
        this.db.transaction(() => {
          let through: string | undefined;
          for (const line of batch) {
            let raw: Partial<NormalizedCapture> & { bytes?: number };
            try { raw = JSON.parse(line) as typeof raw; } catch { skipped++; continue; }
            let candidate: NormalizedCapture;
            try {
              // Spool lines written since the screened-spool rule are already bounded and screened; older lines
              // (this branch's pre-release format) pass through normalize once.
              candidate = typeof raw.bytes === "number" && typeof raw.excerpt === "string" ? raw as NormalizedCapture : this.normalize(raw as CaptureInput);
            } catch { skipped++; continue; }
            if (!validRow(candidate)) { skipped++; continue; }
            if (candidate.agent === "claude-mem" && candidate.at <= (through ??= prunedThrough(this.db))) { skipped++; continue; }
            const fallback = legacyKey && isDigest(candidate.nonce) && TRANSCRIPT_CAPTURE_EVENTS.includes(candidate.event)
              ? legacyKey : undefined;
            const { id, already } = this.insertRow(candidate, createHash("sha256").update(line).digest("hex"), fallback, candidate.nonce);
            if (!already) {
              drained++;
              if (candidate.event === "Record" || candidate.event === "Recap" || candidate.event === "Compact") summaryThrough = Math.max(summaryThrough, id);
            }
          }
        }).immediate();
        this.briefCommitId = Math.max(this.briefCommitId, summaryThrough);
      } catch (error) {
        if (!lockError(error)) throw error;
        break; // still contended: the spool stays for the next invocation
      }
      budget -= batch.length;
      const next = source.offset + consumed;
      if (next >= size) rmSync(file, { force: true });
      else {
        // Never rewrite a shared inode. Only the owner of this exact claim can acknowledge its prefix.
        try { renameSync(file, join(directory, `${source.name}.offset-${next}${skipping ? "-skip" : ""}`)); } catch { /* recovered elsewhere */ }
      }
    }
    return { drained, skipped };
  }

  private findSpoolRow(row: NormalizedCapture, primary: string, legacy?: string, nonce?: string, legacyNonce?: string): number | undefined {
    const lookup = this.db.query<{ id: number }, [string]>("SELECT id FROM rows WHERE spool_id = ?");
    const id = lookup.get(primary)?.id;
    if (id !== undefined) return id;
    if (legacy !== undefined) {
      // A filename is only a hint. Check the entire stored payload before retiring the queued line.
      const match = this.db.query(`SELECT id FROM rows WHERE spool_id = ? AND at = ? AND project = ? AND agent = ?
        AND event = ? AND tool IS ? AND paths = ? AND status IS ? AND excerpt = ? AND bytes = ? AND session IS ? AND subagent IS ?`)
        .get(legacy, row.at, row.project, row.agent, row.event, row.tool, JSON.stringify(row.paths), row.status,
          row.excerpt, row.bytes, row.session ?? null, row.subagent ? 1 : null) as { id: number } | null;
      if (match) return match.id;
    }

    // Native hook receipts bind the staged bytes. Summary receipts bind the publication nonce.
    // Ingest receipts can instead name a mutable source, so exclude them and unreceipted events.
    if (!isDigest(nonce) || row.event === "Record" ||
        (legacy === undefined && !(HOOK_EVENTS as readonly string[]).includes(row.event))) return;
    // ponytail: bound the indexed miss to 32 same-time rows before filtering. A miss beyond
    // that window inserts rather than losing an event. Wider coverage needs a receipt index.
    const candidates = this.db.query<RawRow & { spool_id: string | null }, [string]>(
      "SELECT * FROM rows INDEXED BY rows_at WHERE at = ? ORDER BY id DESC LIMIT 32");
    for (const stored of candidates.iterate(row.at)) {
      if (!stored.spool_id || stored.project !== row.project || stored.agent !== row.agent || stored.event !== row.event ||
          stored.tool !== row.tool || stored.status !== row.status || stored.session !== (row.session ?? null) ||
          stored.subagent !== (row.subagent ? 1 : null)) continue;
      // Rebuild the original wire order with the first commit's settings-dependent fields.
      const { at, project, agent, event, tool, status, excerpt, bytes } = stored;
      const original = { at, project, agent, event, tool, paths: JSON.parse(stored.paths) as string[], status, excerpt, bytes, ...captureAttribution(stored) };
      const matches = (key: string) => createHash("sha256").update(this.spoolLine(original, key)).digest("hex") === stored.spool_id;
      if (matches(nonce) || (legacyNonce !== undefined && matches(legacyNonce))) return stored.id;
    }
  }

  /** The row insert shared by append, drain and the legacy migration; with a spool id the insert is idempotent. */
  private insertRow(row: NormalizedCapture, spoolId: string | null, legacySpoolId?: string, nonce?: string, legacyNonce?: string): { id: number; already?: true } {
    // bun:sqlite's run().changes is not reliable for an ignored insert inside a transaction (FTS triggers confuse
    // it), so the replay check is a plain indexed lookup, never the statement's change count.
    const prior = spoolId === null ? undefined : this.findSpoolRow(row, spoolId, legacySpoolId, nonce, legacyNonce);
    if (prior !== undefined) return { id: prior, already: true };
    try {
      const id = Number(this.db.query("INSERT INTO rows (at, project, agent, event, tool, paths, status, excerpt, bytes, spool_id, session, subagent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(row.at, row.project, row.agent, row.event, row.tool, JSON.stringify(row.paths), row.status, row.excerpt, row.bytes, spoolId, row.session ?? null, row.subagent ? 1 : null).lastInsertRowid);
      this.addBytes(row.bytes);
      if (row.event === "Record" || row.event === "Recap" || row.event === "Compact") invalidateCaptureBriefCaches(this.dir, this.key);
      return { id };
    } catch (error) {
      if (spoolId !== null && String((error as Error)?.message ?? "").includes("UNIQUE")) {
        const winner = this.findSpoolRow(row, spoolId);
        if (winner !== undefined) return { id: winner, already: true };
      }
      throw error;
    }
  }

  /** Reserve the read before opening candidates.db so overlapping hook processes share one attempt. */
  private heldRecords(now: number, deadline: number, timing: HoldTiming, budget: EvictionBudget): HoldSnapshot | null {
    const scope = holdScope(this.base, this.key, timing);
    if (!scope) return null;
    if (scope.absent) return { stamp: scope.stamp, bindings: [] };
    const limit = 1024 * 1024, reservation = JSON.stringify({ attempt: now });
    if (performance.now() >= deadline) return null;
    budget.batches--; // The #302 receipt counts the hold reservation transaction too.
    const cached = this.db.transaction((): HoldSnapshot | null | undefined => {
      const row = this.db.query<{ value: string }, [number]>(
        "SELECT value FROM meta WHERE key = 'record-holds-v1' AND length(CAST(value AS BLOB)) <= ?").get(limit);
      if (row) {
        try {
          const { attempt, stamp, bindings } = JSON.parse(row.value);
          if (Number.isSafeInteger(attempt) && attempt <= now) {
            if (stamp === scope.stamp && Array.isArray(bindings) && bindings.every(item =>
              Array.isArray(item) && item.length === 4 && item.slice(0, 3).every(v => typeof v === "string")
              && (item[3] === null || Number.isSafeInteger(item[3])))) return { stamp, bindings };
            // ponytail: counters share the candidate WAL. Limit rescans to one per shard per ten minutes
            // until writers expose a candidate-only revision. GC can reclaim deferred Records immediately.
            if (now - attempt < 600_000) return null;
          }
        } catch { /* Replace malformed or obsolete metadata. */ }
      }
      this.db.run("INSERT OR REPLACE INTO meta(key,value) VALUES ('record-holds-v1',?)", [reservation]);
      return undefined;
    }).immediate();
    if (cached !== undefined) return cached;
    const snapshot = pendingRecordHolds(this.base, this.key, timing, deadline, scope);
    if (!snapshot) return null;
    const value = JSON.stringify({ attempt: now, ...snapshot });
    if (Buffer.byteLength(value) > limit || performance.now() >= deadline) return null;
    this.db.run("UPDATE meta SET value = ? WHERE key = 'record-holds-v1' AND value = ?", [value, reservation]);
    return snapshot;
  }

  private latestId(): number {
    return this.db.query<{ id: number }, []>("SELECT max(id) AS id FROM rows").get()?.id ?? 0;
  }

  private readGcSnapshot(): HoldSnapshot | null {
    const timing = this.timing = this.gcTiming ?? candidateLifecycle(readSettingValues(this.base));
    for (let attempt = 0; attempt < 5; attempt++) {
      const snapshot = pendingRecordHolds(this.base, this.key, timing);
      if (snapshot) return snapshot;
    }
    return null;
  }

  private resolveGc(snapshot = this.readGcSnapshot()): void {
    this.snapshot = snapshot;
    this.throughId = this.latestId();
    this.heldIds = matchHeldRows(this.db, snapshot, this.now());
  }

  private resolveHook(now: number, start: number, before: string | undefined, excess: number, budget: EvictionBudget, ageDue: boolean): void {
    this.snapshot = null;
    this.heldIds = null;
    try {
      const max = captureLimit(this.settings, "evictMaxMs");
      const bound = budget.batches * CAPTURE_EVICT_BATCH_ROWS;
      // A forward age turn can reach Records beyond a blocked head. Under cap
      // pressure trimming starts at the head and needs the full batch allowance.
      if (!(this.offloadHold && ageDue && excess <= 0)) {
        const prefix = this.db.query<{ event: string; at: string; bytes: number }, [number]>(
          "SELECT event, at, bytes FROM rows ORDER BY at, id LIMIT ?");
        let needed = false, left = excess;
        for (const row of prefix.iterate(bound)) {
          if (left <= 0 && (!before || row.at >= before)) break;
          if (row.event === "Record") { needed = true; break; }
          left -= row.bytes;
        }
        if (!needed) return;
      }
      if (performance.now() >= start + max / 2) return;
      this.timing = candidateLifecycle(readSettingValues(this.base));
      this.snapshot = this.heldRecords(now, start + max / 2, this.timing, budget);
      this.throughId = this.latestId();
      this.heldIds = matchHeldRows(this.db, this.snapshot, now, {
        deadline: start + max, before: excess > 0 ? undefined : before, remaining: bound,
      });
    } catch { this.heldIds = null; } // The append has committed. Only non-Records may go.
  }

  /** #1115: durable count of held rows removed by a last-resort cap trim, mirroring offloadCapLoss. */
  private recordHeldTrimLoss(count: number): void {
    if (count > 0) this.db.run(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + excluded.value`, [CAPTURE_HELD_TRIM_LOSS, count]);
  }

  /** R6: bounded age and cap passes. Only capture rows go, with their bytes deducted from meta. */
  evict(): { expired: number; trimmed: number } { const { expired, trimmed } = this.evictCounting(false); return { expired, trimmed }; }

  /** gc only (#1104 AC5): evict(), but a failure after a committed batch returns the committed counts with failed. */
  [EVICT_CAPTURE_KEEPING_COUNT](): { expired: number; trimmed: number; failed?: true; heldTrimmed?: number } { return this.evictCounting(true); }

  private evictCounting(keepCount: boolean): { expired: number; trimmed: number; failed?: true; heldTrimmed?: number } {
    this.writable();
    // A fallback window or cap can be smaller than the one the operator set. Wait for a valid reopen (#1249).
    if (this.contended || this.homeRefused) return { expired: 0, trimmed: 0 };
    const keep = { budget: { batches: CAPTURE_EVICT_MAX_BATCHES }, ...(keepCount ? { keepCountOnLock: true as const } : {}) };
    const start = performance.now();
    const now = this.now(), cut = captureCutoffs(now, this.toolRetentionDays, this.authoredDays);
    const capBytes = this.capMb * 1024 * 1024, excess = this.bytes() - capBytes;
    // GC already drained both windows and verified the remainder. Only the
    // locked cap barrier can authorize a trim after that read.
    const age = !keepCount && cut && (!this.offloadHold || this.offloadWatermark());
    const indexed = age && toolIndexReady(this.db);
    const tools = indexed && this.db.query(
      `SELECT 1 FROM rows INDEXED BY rows_tool_at WHERE ${TOOL_EVENT} AND at < ? LIMIT 1`).get(cut.tool);
    const aged = age && this.db.query("SELECT 1 FROM rows WHERE at < ? LIMIT 1").get(cut.authored);
    if (!tools && !aged && excess <= 0) return { expired: 0, trimmed: 0 };
    let expired = 0;
    // Under pressure a held shard must consider even the tools above the watermark.
    // The cap pass below starts from the true head, never from the rotating hint.
    const deferTools = this.offloadHold && excess > 0;
    if (tools && cut && !deferTools) {
      const result = this.evictWhere(TOOL_EVENT + " AND at < ?", [cut.tool], start, { ...keep, tools: true });
      expired += result.rows;
      if (result.failed) return { expired, trimmed: 0, failed: true };
    }
    if (!keep.budget.batches || (!aged && excess <= 0)) return { expired, trimmed: 0 };
    if (!this.gcTiming && performance.now() - start < captureLimit(this.settings, "evictMaxMs"))
      this.resolveHook(now, start, cut?.authored, excess, keep.budget, !!aged);
    // A legacy shard can safely age rows past the longer window even when
    // the bounded tool probe cannot authorize trimming in-window rows.
    if (aged && cut && (excess <= 0 || !indexed)) {
      const result = this.evictWhere("at < ?", [cut.authored], start, { ...keep, age: true });
      expired += result.rows;
      if (result.failed) return { expired, trimmed: 0, failed: true };
    }
    let trimmed = 0, heldTrimmed = 0;
    const trim = { ...keep, offloadCapLoss: this.offloadHold, capBytes };
    try {
      if (this.bytes() > capBytes && keep.budget.batches > 0) {
        if (!this.gcTiming && excess <= 0) this.heldIds = null; // Age-only lookup omitted in-window bindings.
        const first = this.evictWhere("1 = 1", [], start, trim);
        trimmed = first.rows;
        if (first.failed) return { expired, trimmed, failed: true };
        if (this.heldIds?.size && first.exhausted && keep.budget.batches > 0 && this.bytes() > capBytes) {
          const last = this.evictWhere("1 = 1", [], start, { ...trim, heldTrim: true });
          heldTrimmed = last.rows;
          trimmed += heldTrimmed;
          if (last.failed) return { expired, trimmed, heldTrimmed, failed: true };
        }
      }
    } catch (error) {
      if (keepCount && expired + trimmed > 0) return { expired, trimmed, failed: true };
      throw error;
    }
    // Hitting the cap can take only one row. Spend the rest of this append's
    // allowance on the age passes deferred for cap ordering, with the same holds.
    if (indexed && cut && excess > 0 && keep.budget.batches > 0 && this.bytes() <= capBytes) {
      if (tools && deferTools) {
        const result = this.evictWhere(TOOL_EVENT + " AND at < ?", [cut.tool], start, { ...keep, tools: true });
        expired += result.rows;
        if (result.failed) return { expired, trimmed, failed: true };
      }
      if (aged && keep.budget.batches > 0) {
        const result = this.evictWhere("at < ?", [cut.authored], start, { ...keep, age: true });
        expired += result.rows;
        if (result.failed) return { expired, trimmed, failed: true };
      }
    }
    return { expired, trimmed, ...(heldTrimmed ? { heldTrimmed } : {}) };
  }

  [CAPTURE_WINDOWS](): { tool: number; authored: number } { return { tool: this.toolRetentionDays, authored: this.authoredDays }; }
  [HAS_TOOL_INDEX](): boolean { return toolIndexReady(this.db); }

  /** GC drains both windows under the offload watermark before trimming to the cap. */
  [DRAIN_CAPTURE_TOOL_ROWS](): { rows: number; more: boolean; unknown?: true } {
    this.writable();
    if (this.contended) return { rows: 0, more: false };
    if (!this.gcTiming || this.snapshot === undefined) this.resolveGc();
    const age = this.expiredPredicate(false);
    if (!age) return { rows: 0, more: false };
    const drained = this.evictWhere(age.where, age.bindings, performance.now(), { keepCountOnLock: true }), rows = drained.rows;
    if (drained.failed) return { rows, more: true, unknown: true };
    // A bounded batch can stop with expired rows left; runGc then skips the cap trim so it never removes in-window rows.
    // The deletions above are committed; a failed probe keeps their count and reports the remainder as unknown (#1104 AC5).
    try { const age = this.expiredPredicate()!; return { rows, more: this.db.query<unknown, (string | number)[]>(`SELECT 1 FROM rows WHERE ${age.where} LIMIT 1`).get(...age.bindings) !== null }; }
    catch { return { rows, more: true, unknown: true }; }
  }

  [CAPTURE_HOLD_COUNTS](): { held: number; loss: number; unknown?: true } {
    const loss = captureMetaCount(this.db, CAPTURE_HELD_TRIM_LOSS) ?? 0;
    const cut = captureCutoffs(this.now(), this.toolRetentionDays, this.authoredDays);
    if (!this.heldIds) return { held: 0, loss, unknown: true };
    const clause = heldClause(this.heldIds);
    if (!clause || !cut) return { held: 0, loss };
    const held = this.db.query<{ n: number }, (string | number)[]>(
      `SELECT COUNT(*) AS n FROM rows WHERE at < ? AND NOT (${clause.where})`).get(cut.authored, ...clause.bindings)!.n;
    return { held, loss };
  }

  /** #1104 AC5: rows past their class window (under the hold watermark) left, counted with the windows and hold captured at open. */
  [COUNT_EXPIRED_CAPTURE_ROWS](): number {
    const age = this.expiredPredicate();
    return age ? this.db.query<{ n: number }, (string | number)[]>(`SELECT COUNT(*) AS n FROM rows WHERE ${age.where}`).get(...age.bindings)!.n : 0;
  }

  /** The gc age predicate: each class past its own window, and at or below the offload watermark when a hold is on. */
  private expiredPredicate(filter = true): { where: string; bindings: (string | number)[] } | undefined {
    const cut = captureCutoffs(this.now(), this.toolRetentionDays, this.authoredDays);
    if (!cut) return undefined;
    let where = `at < ? AND (NOT ${authoredEventSql()} OR at < ?)`;
    const bindings: (string | number)[] = [cut.tool, cut.authored];
    if (this.offloadHold) {
      const watermark = this.offloadWatermark();
      if (!watermark) return undefined;
      where += " AND id <= ?"; bindings.push(watermark);
    }
    // #1115: held Records stay out of the gc age drain and remainder count, exactly as in evictCounting.
    const clause = filter && heldClause(this.heldIds);
    if (clause) { where = `(${where}) AND (${clause.where})`; bindings.push(...clause.bindings); }
    return { where, bindings };
  }

  private offloadWatermark(): number | undefined {
    try { return captureMetaCount(this.db, CAPTURE_OFFLOAD_WATERMARK) ?? 0; }
    catch (error) { if (lockError(error)) throw error; return undefined; }
  }

  /** ISO time before which authored rows are past their window; undefined for an unrepresentable window. */
  private authoredCutoff(): string | undefined {
    const at = new Date(this.now() - this.authoredDays * 24 * 3600_000);
    return Number.isFinite(at.getTime()) ? at.toISOString() : undefined;
  }

  /** Offload ids and timestamps have independent orders. Read a bounded page first.
   * A blocked head alternates with a forward turn, even across one-page calls. The
   * high key stays fixed until wrap. Neither the cutoff nor the watermark is cached. */
  private offloadPage(tools: boolean, cutoff: string) {
    const db = this.db, key = tools ? TOOL_SWEEP : AUTHORED_SWEEP;
    const source = tools ? `rows INDEXED BY rows_tool_at WHERE ${TOOL_EVENT} AND` : "rows INDEXED BY rows_at WHERE";
    const saved = db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key=? AND length(CAST(value AS BLOB)) <= 512").get(key);
    const hint = saved && sweepHint(saved.value);
    const forward = hint?.forward;
    // Seek directly within a tie as well. A tuple inequality alone can scan
    // all earlier rowids at a common timestamp before SQLite applies LIMIT.
    const select = `SELECT id,bytes,event,at,session,CASE WHEN event='Record' THEN excerpt END AS excerpt FROM ${source}`;
    const page = forward ? db.query<EvictionRow, (string | number)[]>(`${select}
      at = ? AND id > ? AND at < ? AND (at,id) <= (?,?) ORDER BY at,id LIMIT ?`)
      .all(...hint.after, cutoff, ...hint.end, CAPTURE_EVICT_BATCH_ROWS) : [];
    if (page.length < CAPTURE_EVICT_BATCH_ROWS) {
      const range = forward ? "at > ? AND (at,id) <= (?,?) AND" : "";
      page.push(...db.query<EvictionRow, (string | number)[]>(`${select} ${range} at < ? ORDER BY at,id LIMIT ?`)
        .all(...(forward ? [hint.after[0], ...hint.end] : []), cutoff, CAPTURE_EVICT_BATCH_ROWS - page.length));
    }
    const mark = this.offloadWatermark() ?? 0;
    const rows = page.filter(r => r.id <= mark && (r.event !== "Record" || this.heldIds?.has(r.id) === false));
    const last = page.at(-1);
    let next: SweepHint | undefined;
    if (last && page.length === CAPTURE_EVICT_BATCH_ROWS && (forward || rows.length < page.length)) {
      if (!forward && hint) next = { ...hint, forward: true };
      else {
        const end = hint?.end ?? db.query(`SELECT at,id FROM ${source} at < ? ORDER BY at DESC,id DESC LIMIT 1`)
          .values(cutoff)[0] as [string, number] | undefined;
        if (end && (last.at !== end[0] || last.id !== end[1])) next = { after: [last.at, last.id], end, forward: !forward };
      }
    }
    if (next) db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", [key, JSON.stringify(next)]);
    else if (saved) db.run("DELETE FROM meta WHERE key=?", [key]);
    return { rows, resume: !!next || !!forward };
  }

  /** Called only while holding the deletion lock. An incomplete legacy scan may
   * defer an append, but GC must finish the check even behind a long prefix. */
  private capTools(budget: EvictionBudget, gc: boolean): EvictionRow[] | undefined {
    const cut = captureCutoffs(this.now(), this.toolRetentionDays, this.authoredDays);
    if (!cut) return [];
    const indexed = toolIndexReady(this.db);
    if (indexed || gc) {
      const source = indexed ? "rows_tool_at" : "rows_at";
      if (indexed && !this.db.query(`SELECT 1 FROM rows INDEXED BY rows_tool_at WHERE ${TOOL_EVENT} AND at < ? LIMIT 1`).get(cut.tool)) return [];
      return this.db.query<EvictionRow, [string, number]>(`SELECT id,bytes,event,at FROM rows INDEXED BY ${source}
        WHERE ${TOOL_EVENT} AND at < ? ORDER BY at,id LIMIT ?`).all(cut.tool, CAPTURE_EVICT_BATCH_ROWS);
    }
    // Keep one ordered cursor inside this transaction only. Every additional
    // examined page and any subsequent retained-row page spends a batch.
    const tools: EvictionRow[] = [];
    const scan = this.db.query<EvictionRow, [string, number]>(`SELECT id,bytes,event,at FROM rows INDEXED BY rows_at
      WHERE at < ? ORDER BY at,id LIMIT ?`);
    let seen = 0;
    for (const row of scan.iterate(cut.tool, (1 + budget.batches) * CAPTURE_EVICT_BATCH_ROWS)) {
      if (!isAuthoredEvent(row.event)) tools.push(row);
      if (++seen % CAPTURE_EVICT_BATCH_ROWS) continue;
      if (tools.length) return tools;
      if (!budget.batches) return undefined;
      budget.batches--;
    }
    if (tools.length) return tools;
    if (!budget.batches) return undefined;
    budget.batches--;
    return [];
  }

  /** Batches select and delete inside one BEGIN IMMEDIATE, so no batch acts on rows another writer already removed (#1104). */
  private evictWhere(baseWhere: string, args: (string | number)[], start: number,
    opts: { tools?: true; age?: true; budget?: EvictionBudget; offloadCapLoss?: boolean; keepCountOnLock?: true; capBytes?: number; heldTrim?: boolean } = {}): { rows: number; bytes: number; exhausted: boolean; failed?: true } {
    const retry = Symbol("holds changed");
    const budget = opts.budget ?? { batches: CAPTURE_EVICT_MAX_BATCHES };
    let rows = 0, bytes = 0, turned = false;
    while (budget.batches > 0 && performance.now() - start < captureLimit(this.settings, "evictMaxMs")) {
      if (opts.capBytes !== undefined && this.bytes() <= opts.capBytes) break;
      budget.batches--;
      const clause = opts.tools ? null : heldClause(this.heldIds);
      if (opts.heldTrim && !this.heldIds?.size) break;
      const where = clause ? `(${baseWhere}) AND ${opts.heldTrim ? "NOT " : ""}(${clause.where})` : baseWhere;
      const bind = [...args, ...(clause?.bindings ?? [])];
      const committed = rows > 0;
      let phase: "probe" | "batch" = "probe", step: { done: boolean };
      try {
        // A cheap probe keeps an empty range from opening a writer transaction; the batch itself is selected under the lock.
        if (opts.capBytes === undefined && !(this.offloadHold && (opts.tools || opts.age)) &&
            !this.db.query(`SELECT 1 FROM rows WHERE ${where} LIMIT 1`).get(...bind)) return { rows, bytes, exhausted: true };
        if (opts.budget && performance.now() - start >= captureLimit(this.settings, "evictMaxMs")) break;
        phase = "batch";
        let capToolPage = false, resume = false;
        const { bytes: removedBytes, briefThrough: removedThrough, deleted, selected } = this.db.transaction(() => {
          // Another writer may have appended after the non-held pass. Check again under the deletion lock.
          if (opts.heldTrim && clause && this.db.query(`SELECT 1 FROM rows WHERE ${clause.where} LIMIT 1`).get(...clause.bindings))
            return { bytes: 0, briefThrough: 0, deleted: 0, selected: 0 };
          let old: EvictionRow[] | undefined;
          if (opts.capBytes !== undefined) {
            old = this.capTools(budget, !!this.gcTiming);
            if (!old || (old.length && opts.heldTrim)) return { bytes: 0, briefThrough: 0, deleted: 0, selected: 0 };
            if (!old.length) old = undefined;
            else capToolPage = true;
          }
          if (opts.tools || opts.age) {
            // Recheck under the write lock. A clock change cannot extend the
            // range beyond the hold snapshot resolved at eviction entry.
            const cut = captureCutoffs(this.now(), this.toolRetentionDays, this.authoredDays);
            if (!cut || (opts.tools && !toolIndexReady(this.db))) return { bytes: 0, briefThrough: 0, deleted: 0, selected: 0 };
            const cutoff = opts.tools ? cut.tool : cut.authored;
            if (cutoff < (bind[0] as string)) bind[0] = cutoff;
          }
          if (this.offloadHold && (opts.tools || opts.age)) {
            const page = this.offloadPage(!!opts.tools, bind[0] as string);
            old = page.rows;
            resume = page.resume && !turned;
            turned = true;
          }
          const source = opts.tools ? "rows INDEXED BY rows_tool_at" : "rows";
          old ??= this.db.query<EvictionRow, (string | number)[]>(`SELECT id, bytes, event, at, session, CASE WHEN event = 'Record' THEN excerpt END AS excerpt
            FROM ${source} WHERE ${where} ORDER BY at, id LIMIT ?`).all(...bind, CAPTURE_EVICT_BATCH_ROWS);
          if (opts.capBytes !== undefined) {
            let excess = this.bytes() - opts.capBytes, count = 0;
            while (count < old.length && excess > 0) excess -= old[count++]!.bytes;
            old.length = count;
          }
          if (!old.length) return { bytes: 0, briefThrough: 0, deleted: 0, selected: 0 };
          if (opts.offloadCapLoss) {
            const through = this.offloadWatermark();
            const loss = through === undefined ? 0 : old.filter(row => row.id > through).length;
            if (loss) this.db.run(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key)
              DO UPDATE SET value = CAST(value AS INTEGER) + excluded.value`, [CAPTURE_OFFLOAD_CAP_LOSS, loss]);
          }
          const records = old.some(row => row.event === "Record");
          if (records && this.latestId() > this.throughId) throw retry;
          const result = deleteCaptureRows(this.db, this.dir, this.key, old);
          // ponytail: separate WALs leave a gap from this final check to COMMIT. Closing it
          // requires a shared writer lock across candidate publication and capture deletion.
          if (records && (!this.snapshot || !this.timing || holdScope(this.base, this.key, this.timing)?.stamp !== this.snapshot.stamp)) {
            if (!this.gcTiming) throw retry;
            this.snapshot = this.readGcSnapshot();
            const fresh = matchHeldRows(this.db, this.snapshot, this.now(), undefined, old);
            if (!fresh || old.some(row => fresh.has(row.id) !== !!opts.heldTrim)) throw retry;
            if (opts.heldTrim) {
              const unheld = heldClause(fresh)!;
              if (this.db.query(`SELECT 1 FROM rows WHERE ${unheld.where} LIMIT 1`).get(...unheld.bindings)) throw retry;
            }
            this.heldIds = fresh;
          }
          if (opts.heldTrim) this.recordHeldTrimLoss(lastDeletedCount);
          return { ...result, deleted: lastDeletedCount, selected: old.length };
        }).immediate();
        if (!selected && resume) continue;
        if (!selected) return { rows, bytes, exhausted: true };
        // Even the last summary leaving the shard needs an empty snapshot. Publish the signal only after commit.
        if (removedThrough) pendingBriefEvictions.add(this);
        this.briefCommitId = Math.max(this.briefCommitId, removedThrough);
        rows += deleted;   // rows this call actually deleted, not rows it selected (#1104)
        bytes += removedBytes;
        step = { done: !resume && !capToolPage && selected < CAPTURE_EVICT_BATCH_ROWS };
      } catch (error) {
        if (error === retry) {
          if (this.gcTiming) this.resolveGc(this.snapshot);
          else this.heldIds = null;
          continue;
        }
        // #1104 AC5: once a batch has committed, the gc drain (keepCountOnLock) keeps that count for ANY later error in this
        // iteration (probe, BEGIN IMMEDIATE, delete, commit) and the caller reports the remainder as unknown. Append and evict
        // keep their paths: only a non-lock probe error returns the count; lock and batch errors reach their lock handling.
        if (committed && (opts.keepCountOnLock || (phase === "probe" && !lockError(error)))) return { rows, bytes, exhausted: false, failed: true };
        throw error;
      }
      if (step.done) { return { rows, bytes, exhausted: true }; }
    }
    return { rows, bytes, exhausted: false };
  }

  rows(f: { project?: string; sinceId?: number; limit?: number } = {}): CaptureRow[] {
    this.checkReadBinding();
    const where: string[] = [], bind: (string | number)[] = [];
    if (this.recentReadIds) { where.push("id IN (SELECT value FROM json_each(?))"); bind.push(JSON.stringify(this.recentReadIds)); }
    if (f.project) { where.push("project = ?"); bind.push(f.project); }
    if (f.sinceId !== undefined) { where.push("id > ?"); bind.push(f.sinceId); }
    const rows = this.db.query(`SELECT * FROM rows${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY id LIMIT ?`).all(...bind, f.limit ?? 1000) as RawRow[];
    return rows.map(toRow);
  }

  /** Read a subset of the same bounded ID-ordered window as rows(), without loading excluded bodies. */
  rowsFiltered(f: { project?: string; sinceId?: number; limit?: number; kinds?: readonly string[]; toolNames?: readonly string[]; since?: string } = {}): CaptureRow[] {
    this.checkReadBinding();
    const window: string[] = [], filters: string[] = [], bind: (string | number)[] = [];
    const add = (clauses: string[], expression: string, value: string | number) => { clauses.push(expression); bind.push(value); };
    if (this.recentReadIds) add(window, "id IN (SELECT value FROM json_each(?))", JSON.stringify(this.recentReadIds));
    if (f.project) add(window, "project = ?", f.project);
    if (f.sinceId !== undefined) add(window, "id > ?", f.sinceId);
    bind.push(f.limit ?? 1000);
    if (f.kinds !== undefined) add(filters, "event IN (SELECT value FROM json_each(?))", JSON.stringify(f.kinds));
    if (f.toolNames !== undefined) add(filters, "tool IN (SELECT value FROM json_each(?))", JSON.stringify(f.toolNames));
    if (f.since !== undefined) add(filters, "at >= ?", f.since);
    const where = (clauses: readonly string[]) => clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
    // The two materialized sets contain metadata only. LIMIT comes before filters, and only matched IDs load rows.*.
    const sql = `WITH raw_window AS MATERIALIZED (SELECT id, event, tool, at FROM rows${where(window)} ORDER BY id LIMIT ?),
      matched AS MATERIALIZED (SELECT id FROM raw_window${where(filters)})
      SELECT rows.* FROM matched CROSS JOIN rows ON rows.id = matched.id ORDER BY matched.id`;
    return (this.db.query(sql).all(...bind) as RawRow[]).map(toRow);
  }

  /** Generic SQLite index maintenance also covers older writers sharing this file. */
  private ensureBriefSummaryIndex(bounded: boolean): void {
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE name='rows_brief_summaries_v1' AND type='index'").get()) return;
    const build = () => {
      if (bounded) {
        const count = (this.db.query("SELECT COUNT(*) AS n FROM (SELECT 1 FROM rows LIMIT 129)").get() as { n: number }).n;
        if (count > 128) return;
      }
      this.db.run("CREATE INDEX IF NOT EXISTS rows_brief_summaries_v1 ON rows(project,at,id) WHERE event IN ('Recap','Compact') AND (subagent IS NULL OR subagent != 1)");
    };
    // Keep the small-store decision and build atomic against a concurrent older writer.
    if (bounded) this.db.transaction(build).immediate(); else build();
  }

  /** Share the summary index's atomic small-store and off-hook preparation rules. */
  private ensureBriefRecordIndex(bounded: boolean): void {
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE name='rows_brief_records_v1' AND type='index'").get()) return;
    const build = () => {
      if (bounded) {
        const count = (this.db.query("SELECT COUNT(*) AS n FROM (SELECT 1 FROM rows LIMIT 129)").get() as { n: number }).n;
        if (count > 128) return;
      }
      this.db.run("CREATE INDEX IF NOT EXISTS rows_brief_records_v1 ON rows(project,at,id) WHERE event='Record' AND (subagent IS NULL OR subagent != 1)");
    };
    if (bounded) this.db.transaction(build).immediate(); else build();
  }

  /** A separate derived index leaves the released summary predicate unchanged. */
  readBriefRecords(limit = BRIEF_SUMMARY_CANDIDATES): { rows: CaptureRow[]; partial: boolean } {
    this.checkReadBinding();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > BRIEF_SUMMARY_CANDIDATES) throw new Error("invalid brief Record limit; use an integer from 1 to 32");
    const indexed = !!this.db.query("SELECT 1 FROM sqlite_master WHERE name='rows_brief_records_v1' AND type='index'").get();
    let rows: RawRow[], partial = false;
    if (indexed) {
      rows = this.db.query("SELECT * FROM rows INDEXED BY rows_brief_records_v1 WHERE project=? AND event='Record' AND (subagent IS NULL OR subagent != 1) ORDER BY at DESC,id DESC LIMIT ?")
        .all(this.key, limit + 1) as RawRow[];
    } else {
      // ponytail: inspect only 128 recent legacy rows until off-hook search prepares
      // the index; an explicit bounded index-preparation command is the upgrade.
      const hasSubagent = (this.db.query("PRAGMA table_info(rows)").all() as { name: string }[]).some(column => column.name === "subagent");
      const subagent = hasSubagent ? " AND (subagent IS NULL OR subagent != 1)" : "";
      rows = this.db.query(`SELECT * FROM (SELECT * FROM rows INDEXED BY rows_at ORDER BY at DESC,id DESC LIMIT 128) WHERE project=? AND event='Record'${subagent} ORDER BY at DESC,id DESC LIMIT ?`)
        .all(this.key, limit + 1) as RawRow[];
      partial = this.db.query("SELECT id FROM rows INDEXED BY rows_at ORDER BY at DESC,id DESC LIMIT 129").all().length > 128;
    }
    // #1104: the brief observes the authored cutoff before eviction runs. Rows are newest first, so the expired ones are the tail.
    const cutoff = this.authoredCutoff();
    if (cutoff !== undefined) rows = rows.filter(row => row.at >= cutoff);
    return { rows: rows.slice(0, limit).map(toRow), partial: partial || rows.length > limit };
  }

  /**
   * #368: the stored Record rows of exactly these turns. A candidate cites its rows by session hash and time, and the brief
   * window holds only the newest 32, so proving a candidate with that window would read every older row as pruned. These are
   * point lookups on the `at` index with an explicit per-turn cap: no scan, no window, and no index or spool work.
   */
  /**
   * #323 item 4: check at most 128 newest rows plus a sentinel, with no unbounded session scan. Any withheld row makes an absent
   * session inconclusive, so the result cannot distinguish a hidden session from an absent one. Only a complete screened window
   * can establish absence. This port requires a read-only store and never creates or migrates capture storage.
   */
  sessionState(session: string, visible: (row: CaptureRow) => boolean): "present" | "absent" | "unavailable" | "unsupported" {
    this.checkReadBinding();
    if (!this.readOnly) throw new Error("session recheck requires a read-only capture store; open CaptureStore with readOnly: true");
    if (typeof session !== "string" || !SESSION_KEY.test(session)) throw new Error("invalid session key; use a 16-character lowercase hex capture session key");
    const columns = new Set((this.db.query("PRAGMA table_info(rows)").all() as { name: string }[]).map(column => column.name));
    if (!columns.has("session")) return "unsupported";
    // INTEGER PRIMARY KEY order stops after the fixed sentinel; never filter by session before the bound.
    const rows = this.db.query("SELECT * FROM rows ORDER BY id DESC LIMIT 129").all() as RawRow[];
    let withheld = false, present = false;
    try {
      for (const raw of rows.slice(0, 128)) {
        const row = toRow(raw), permitted = visible(row) === true;
        if (!permitted) withheld = true;
        else if (row.project === this.key && row.session === session) present = true;
      }
    } catch { return "unavailable"; }
    if (present) return "present";
    return withheld || rows.length > 128 || this.recentReadTruncated ? "unavailable" : "absent";
  }

  readRecordTurns(turns: readonly { session: string; at: string }[]): CaptureRow[] {
    this.checkReadBinding();
    if (!Array.isArray(turns) || turns.length < 1 || turns.length > 8 || turns.some(turn => !turn
      || typeof turn.session !== "string" || !SESSION_KEY.test(turn.session) || typeof turn.at !== "string" || !Number.isFinite(Date.parse(turn.at)))) {
      throw new Error("invalid record turn lookup; use 1 to 8 session hashes with a parseable time");
    }
    const columns = new Set((this.db.query("PRAGMA table_info(rows)").all() as { name: string }[]).map(column => column.name));
    if (!columns.has("session")) return []; // a shard older than attribution cannot hold a row any candidate cites
    const subagent = columns.has("subagent") ? " AND (subagent IS NULL OR subagent != 1)" : "";
    const sql = `SELECT * FROM rows WHERE at = ? AND project = ? AND event = 'Record' AND session = ?${subagent} ORDER BY id LIMIT ?`;
    const rows: RawRow[] = [];
    for (const turn of turns) rows.push(...this.db.query(sql).all(new Date(Date.parse(turn.at)).toISOString(), this.key, turn.session, 9) as RawRow[]);
    return rows.map(toRow);
  }

  /** Serialize a derived cache snapshot/publication with summary invalidation and commits in every writer. */
  withBriefCaptureSnapshot<T>(write: (summaries: { rows: CaptureRow[]; partial: boolean }, builtThrough: number) => T): T {
    this.writable();
    return this.db.transaction(() => {
      const latest = this.db.query("SELECT id FROM rows ORDER BY id DESC LIMIT 1").get() as { id: number } | null;
      return write(this.readBriefSummaries(), latest?.id ?? 0);
    }).immediate();
  }

  /**
   * #331: how many `Record` rows sit outside the retained recent window, within the same `since` lower bound a host applies.
   * Index-only and bounded by the window: it reads no row content, returns no ids and never scans `rows`.
   * The cohort is the one `rows_brief_records_v1` covers, main-session Records; `available: false` means no derived index
   * answers this event yet (a large legacy store) or the plan is not the bounded seek, never a quiet fallback to a scan
   * and never a throw, so a host upgrade that changes planner rendering degrades the answer instead of the caller.
   */
  countOutsideRecent(f: { event: string; since?: string }): CaptureOutsideCount {
    this.checkReadBinding();
    if (!this.readOnly || this.recentReadIds === undefined) throw new Error("outside-window counts require a read-only recent window; open CaptureStore with readOnly and recentReadRows");
    if (typeof f?.event !== "string" || !f.event.trim() || f.event.length > 64) throw new Error("invalid capture event filter");
    if (f.since !== undefined && (typeof f.since !== "string" || !f.since || f.since.length > 64)) throw new Error("invalid capture since bound");
    // ponytail: Record is the only event with a derived index; counting another event needs its own partial index first.
    if (f.event !== "Record" || !this.db.query("SELECT 1 FROM sqlite_master WHERE name='rows_brief_records_v1' AND type='index'").get()) {
      return { rows: 0, capped: false, available: false };
    }
    const cap = this.maxRecentReadRows, boundary = this.recentBoundary;
    if (!boundary) return { rows: 0, capped: false, available: true }; // an empty shard holds nothing outside the window
    const sinceSql = f.since === undefined ? "" : " AND at >= ?";
    const sql = `SELECT COUNT(*) AS n FROM (SELECT 1 FROM rows INDEXED BY rows_brief_records_v1
      WHERE project=? AND event='Record' AND (subagent IS NULL OR subagent != 1) AND (at,id) < (?,?)${sinceSql} LIMIT ?)`;
    const bind = [this.key, boundary.at, boundary.id, ...(f.since === undefined ? [] : [f.since]), cap + 1];
    const plan = this.db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...bind) as { detail: string }[];
    // The guarantee is a seek bounded by the window boundary, not merely an index: an unbounded walk of the project's
    // Record history would report the same numbers at a cost that grows with history, so the count is not answered.
    if (!outsideCountPlanIsBounded(plan)) return { rows: 0, capped: false, available: false };
    const n = (this.db.query(sql).get(...bind) as { n: number }).n;
    return { rows: Math.min(n, cap), capped: n > cap, available: true };
  }

  /** Index reads return at most33 bodies. Legacy fallback reads at most128 recent rows. */
  readBriefSummaries(limit = BRIEF_SUMMARY_CANDIDATES): { rows: CaptureRow[]; partial: boolean } {
    this.checkReadBinding();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > BRIEF_SUMMARY_CANDIDATES) throw new Error("invalid brief summary limit");
    const indexed = !!this.db.query("SELECT 1 FROM sqlite_master WHERE name='rows_brief_summaries_v1' AND type='index'").get();
    let rows: RawRow[], partial = false;
    if (indexed) {
      rows = this.db.query("SELECT * FROM rows INDEXED BY rows_brief_summaries_v1 WHERE project=? AND event IN ('Recap','Compact') AND (subagent IS NULL OR subagent != 1) ORDER BY at DESC,id DESC LIMIT ?")
        .all(this.key, limit + 1) as RawRow[];
    } else {
      // ponytail: a large legacy store stays partial within128 rows until an off-hook
      // query builds the partial index; never scan or build the history on a hook.
      const hasSubagent = (this.db.query("PRAGMA table_info(rows)").all() as { name: string }[]).some(column => column.name === "subagent");
      const subagent = hasSubagent ? " AND (subagent IS NULL OR subagent != 1)" : "";
      rows = this.db.query(`SELECT * FROM (SELECT * FROM rows INDEXED BY rows_at ORDER BY at DESC,id DESC LIMIT 128) WHERE project=? AND event IN ('Recap','Compact')${subagent} ORDER BY at DESC,id DESC LIMIT ?`)
        .all(this.key, limit + 1) as RawRow[];
      partial = this.db.query("SELECT id FROM rows INDEXED BY rows_at ORDER BY at DESC,id DESC LIMIT 129").all().length > 128;
    }
    // #1104: the brief observes the authored cutoff before eviction runs. Rows are newest first, so the expired ones are the tail.
    const cutoff = this.authoredCutoff();
    if (cutoff !== undefined) rows = rows.filter(row => row.at >= cutoff);
    return { rows: rows.slice(0, limit).map(toRow), partial: partial || rows.length > limit };
  }

  /** Exact-project, bounded body pages; MCP screens before filling its public candidate window. */
  readPage(window: ReadWindow & { query?: string; match?: "substring" }, search?: CaptureSearchWindow): { rows: CaptureRow[]; next?: ReadRef; engine?: "fts5" | "substring" } {
    this.checkReadBinding();
    const { columns, where, bind } = readWindowSql(window, "id", "integer");
    // #1104: MCP search, show and timeline observe both class cutoffs before eviction, like the CLI and brief readers.
    const cut = captureCutoffs(this.now(), this.toolRetentionDays, this.authoredDays);
    if (cut) { where.push(`(rows.at >= ? OR (rows.at >= ? AND ${authoredEventSql("rows.event")}))`); bind.push(cut.tool, cut.authored); }
    if (this.recentReadIds) {
      if (window.query !== undefined) throw new Error("recent capture brief does not support query indexes");
      where.push("id IN (SELECT value FROM json_each(?))"); bind.push(JSON.stringify(this.recentReadIds));
    }
    if (window.query !== undefined) this.prepareBriefSummaryIndex();
    const engine = window.query === undefined ? undefined : window.match !== "substring" && this.ensureMcpFts() ? "fts5" : "substring";
    if (search && engine === "fts5" && window.order === "id" && window.query !== undefined) {
      const match = ftsTerms(window.query);
      if (!match) return { rows: [], engine };
      const after = Number(window.after?.id ?? 0);
      // Pin main before checking external and same-connection writes. End the snapshot
      // before the caller awaits policy, even when more IDs remain in the window.
      const page = this.db.transaction(() => {
        const { changes } = this.db.query("SELECT total_changes() AS changes, (SELECT id FROM main.rows LIMIT 1) AS pin").get() as { changes: number };
        const { data_version: version } = this.db.query("PRAGMA main.data_version").get() as { data_version: number };
        let pending = search.pending;
        if (!pending?.ids.length || pending.store !== this || pending.match !== match || pending.after !== after
          || pending.version !== version || pending.changes !== changes) {
          let floor = after;
          if (window.since && !window.after) {
            // Capture writes canonical UTC. Include the preceding calendar day for legacy offsets and use the
            // same inclusive instant test as readWindowSql. Backdated appends mean only the minimum id is safe.
            // An overfull index range falls back to the original exhaustive scan, never a truncated candidate set.
            const range = this.db.query(`SELECT min(CASE WHEN julianday(at) >= julianday(?) THEN id END) AS first, count(*) AS n
              FROM (SELECT id, at FROM rows INDEXED BY rows_at WHERE at >= date(?, '-1 day') LIMIT 8193)`)
              .get(window.since, window.since) as { first: number | null; n: number };
            if (range.n <= 8192) {
              if (range.first === null) return { rows: [] };
              floor = range.first - 1;
            }
          }
          const ids = this.db.query("SELECT rowid AS id FROM mcp_fts WHERE mcp_fts MATCH ? AND rowid > ? ORDER BY rowid LIMIT 8192")
            .all(match, floor) as { id: number }[];
          pending = search.pending = { store: this, match, after, version, changes, ids: ids.map(row => row.id) };
          if (!ids.length) return { rows: [] };
        }
        const ids = pending.ids.splice(0, window.limit);
        const rows = this.db.query(`SELECT rows.* FROM rows WHERE ${where.join(" AND ")} AND id IN (SELECT value FROM json_each(?)) ORDER BY id`)
          .all(...bind, JSON.stringify(ids)) as RawRow[];
        // Project and time filters can empty a slice. Only an empty MATCH ends the scan.
        const last = pending.after = ids[ids.length - 1]!;
        return { rows: rows.map(toRow), next: { position: last, id: String(last), at: rows.at(-1)?.at ?? "" } };
      }).deferred();
      return { ...page, engine };
    }
    const plan = captureReadPlan(window, engine, where, bind);
    if (!plan) return { rows: [], engine };
    const rows = this.db.query(`SELECT rows.*, ${columns} FROM ${plan.from} WHERE ${where.join(" AND ")} ORDER BY ${plan.order} LIMIT ?`)
      .all(...bind, window.limit) as (RawRow & { candidate_id: string; candidate_position: number })[];
    return { rows: rows.map(toRow), ...(engine ? { engine } : {}), ...(rows.length ? { next: readRef(rows[rows.length - 1]!) } : {}) };
  }

  stats(): { rows: number; bytes: number; capMb: number; retentionDays: number; fileBytes: number } {
    this.checkReadBinding();
    let fileBytes = 0;
    try { fileBytes = statSync(join(this.dir, "capture.db")).size; } catch { /* not created yet */ }
    return { rows: (this.db.query("SELECT COUNT(*) AS n FROM rows").get() as { n: number }).n, bytes: this.bytes(), capMb: this.capMb, retentionDays: this.retentionDays, fileBytes };
  }

  close(): void { this.db.close(); }
}

/** Keep chronological readers intact while exhaustive search consumes FTS's rowid range directly. */
function captureReadPlan(window: ReadWindow & { query?: string; match?: "substring" }, engine: "fts5" | "substring" | undefined,
  where: string[], bind: (string | number)[]): { from: string; order: string } | undefined {
  let from = "rows", order = "candidate_position, candidate_id";
  if (window.query !== undefined && engine === "fts5") {
    const match = ftsTerms(window.query); if (!match) return;
    if (window.order === "id") {
      from = "mcp_fts JOIN rows ON rows.id = mcp_fts.rowid"; order = "mcp_fts.rowid";
      where.push("mcp_fts MATCH ?"); bind.push(match);
      if (window.after) {
        const cursor = where.indexOf("id > ?");
        if (cursor < 0) throw Error("missing capture identity cursor");
        // Qualify the existing predicate so FTS receives the rowid range, without a second condition/bind.
        where[cursor] = "mcp_fts.rowid > ?";
      }
    } else { where.push("id IN (SELECT rowid FROM mcp_fts WHERE mcp_fts MATCH ?)"); bind.push(match); }
  }
  return { from, order };
}

/** One shard's capture totals for the catalog and the capacity advisor, without opening a writer. */
export function captureShardStats(dir: string, waitMs = 3000): { rows: number; bytes: number; lastAt: string | null } {
  if (!existsSync(join(dir, "capture.db"))) return { rows: 0, bytes: 0, lastAt: null };
  let db: Database | undefined;
  try {
    db = new Database(join(dir, "capture.db"), { readonly: true });
    db.run(`PRAGMA busy_timeout = ${waitMs}`);
    const row = db.query("SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b, MAX(at) AS last FROM rows").get() as { n: number; b: number; last: string | null };
    return { rows: row.n, bytes: row.b, lastAt: row.last };
  } catch { return { rows: 0, bytes: 0, lastAt: null }; }
  finally { db?.close(); }
}

/** One shard's capture added since an ISO time: the growth input of the R7 capacity advisor. */
export function captureShardGrowth(dir: string, since: string, waitMs = 3000): { rows: number; bytes: number; authoredBytes: number } {
  if (!existsSync(join(dir, "capture.db"))) return { rows: 0, bytes: 0, authoredBytes: 0 };
  let db: Database | undefined;
  try {
    db = new Database(join(dir, "capture.db"), { readonly: true });
    db.run(`PRAGMA busy_timeout = ${waitMs}`);
    const row = db.query(`SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b, COALESCE(SUM(CASE WHEN ${authoredEventSql()} THEN bytes ELSE 0 END), 0) AS a FROM rows WHERE at >= ?`).get(since) as { n: number; b: number; a: number };
    return { rows: row.n, bytes: row.b, authoredBytes: row.a };
  } catch { return { rows: 0, bytes: 0, authoredBytes: 0 }; }
  finally { db?.close(); }
}
