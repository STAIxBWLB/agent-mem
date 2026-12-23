import { captureSettingsFrom, readSettingValues, settingsReader } from "./settings-file.ts";
import { sqliteWaitMs } from "./wait-settings.ts";
import { collectRetiredIndexes, planRetiredIndexes } from "./retired-indexes.ts";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CAPTURE_EVICT_MAX_BATCHES, CaptureStore, captureShardStats, type CaptureOptions } from "./capture.ts";
import { CAPTURE_HELD_TRIM_LOSS, CAPTURE_OFFLOAD_WATERMARK, DRAIN_CAPTURE_TOOL_ROWS, COUNT_EXPIRED_CAPTURE_ROWS, CAPTURE_PHYSICAL_SHARD, CAPTURE_SETTINGS, EVICT_CAPTURE_KEEPING_COUNT, captureMetaCount, captureOffloadHold } from "./capture-internal.ts";
import { pendingRecordHolds } from "./candidate-pending.ts";
import { aliasedKeys } from "./aliases.ts";
import { walkShards } from "./catalog.ts";
import { lifecycleResolver } from "./lifecycle.ts";
import { authoredEventSql, captureCutoffs, type CaptureCutoffs, readCaptureWindows } from "./capture-windows.ts";

/**
 * #15 T5 / D3: `amem gc`. Applies each shard's own R6 bounds (its retention window and size cap, the shard config over the home default) across every
 * shard, in the same bounded batches the capture path uses (R2): one `evict()` call is at most CAPTURE_EVICT_MAX_BATCHES batches of 256 rows and 25 ms, so a
 * cap shrink never takes a shard in one pass. The caller repeats it (the report says `remainingOverCap`) until every shard is under its bound.
 *
 * The capture store is the only database gc opens. Retired derived indexes are inspected by stat.
 * Gc never opens a curated store, a goal or a work list, so none of their authoritative data can be evicted
 * or rewritten (#13 AC5, #15 D7). An archived project is still bounded (cold shards shrink first); a forgotten one is skipped, never opened.
 */

/** `trimRows`: rows kept by age eviction, oldest first, that must go for the shard to fit its cap once the expired ones are gone. `evict()` removes them in whole batches. */
export interface GcShardPlan { key: string; state: "active" | "archived"; rows: number; bytes: number; capMb: number; retentionDays: number; expiredRows: number; overCap: boolean; trimRows: number; /** #1115: expired-but-held rows, kept out of expiredRows and trimRows. */ heldRows: number; /** #1115: held rows the cap trim would still remove as a last resort. */ heldTrimRows?: number }
/** `remainingExpired` (#1104): rows still past their window after this run's bounded batches; the next `gc --confirm` continues. */
export interface GcShardResult { key: string; expired: number; trimmed: number; batches: number; remainingOverCap: boolean; remainingExpired?: number; /** #1104: the remainder count itself failed; never reported as zero. */ remainingUnknown?: true; /** #1115: expired rows held for pending candidates. */ held?: number; /** #1115: held rows this run removed as a last resort. */ heldTrimmed?: number; /** #1115: held rows removed by earlier last-resort trims, from durable shard meta. */ heldLoss?: number }
export interface GcSkip { key: string; reason: string }
export interface GcResult { dryRun: boolean; shards: GcShardResult[]; skipped: GcSkip[]; retiredIndexes?: ReturnType<typeof collectRetiredIndexes> }
export interface GcOptions { now?: () => number; dryRun?: boolean; /** Include the retired-index preview and cleanup in the caller's confirmation scope. */ retiredIndexes?: true; /** Calls to `evict()` per shard in this run (default 1: one R2 batch window). */ maxBatchesPerShard?: number }

/** What gc would do: read-only counts per shard, nothing opened for writing. */
export function planGc(base: string, opts: { now?: () => number } = {}): GcShardPlan[] { return planWith(base, opts.now ?? Date.now, readSettingValues(base)); }

/** `values` is one strict settings read, so the preview and the eviction of one run use the same windows. */
function planWith(base: string, now: () => number, values: ReadonlyMap<string, number>): GcShardPlan[] {
  const waitMs = sqliteWaitMs(settingsReader(values)), settings = captureSettingsFrom(values), stateOf = lifecycleResolver(base), out: GcShardPlan[] = [];
  for (const shard of walkShards(base)) {
    const state = stateOf(shard.key);
    if (state === "forgotten") continue;
    let rows = 0, bytes = 0, expiredRows = 0, capMb = 0, retentionDays = 0, trimRows = 0, heldRows = 0, heldTrimRows = 0;
    for (const dir of shard.machineDirs) {
      const config = readCaptureWindows(dir, base, settings);
      capMb = config.capMb; retentionDays = config.retentionDays;
      const stats = captureShardStats(dir, waitMs), cut = captureCutoffs(now(), config.tool, config.authored);
      rows += stats.rows; bytes += stats.bytes;
      if (!cut) continue;
      const holds = pendingRecordHolds(base, [shard.key, ...aliasedKeys(base, shard.key)], now());
      const eviction = planEviction(dir, cut, config.capMb * 1024 * 1024, captureOffloadHold(dir, base), waitMs, holds.held);
      expiredRows += eviction.expiredRows; trimRows += eviction.trimRows; heldRows += eviction.heldRows; heldTrimRows += eviction.heldTrimRows ?? 0;
    }
    out.push({ key: shard.key, state, rows, bytes, capMb, retentionDays, expiredRows, overCap: capMb > 0 && bytes > capMb * 1024 * 1024, trimRows, heldRows, ...(heldTrimRows ? { heldTrimRows } : {}) });
  }
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

/** #1104: past its window, per class. The tool cutoff is the later one. */
const EXPIRED = `at < ? AND (NOT ${authoredEventSql()} OR at < ?)`;

/** Read-only: rows age eviction would take (per class, behind the offload watermark under a hold) and the cap trim after them. */
function planEviction(dir: string, cut: CaptureCutoffs, capBytes: number, hold: boolean, waitMs: number, held: ReadonlySet<string> | null): { expiredRows: number; trimRows: number; heldRows: number; heldTrimRows?: number; failed?: true } {
  const empty = { expiredRows: 0, trimRows: 0, heldRows: 0 };
  const file = join(dir, "capture.db");
  if (!existsSync(file)) return empty;
  try {
    const db = new Database(file, { readonly: true });
    try {
      db.run(`PRAGMA busy_timeout = ${waitMs}`);
      return db.transaction(() => {
        let watermark = 0;
        if (hold) {
          try { watermark = captureMetaCount(db, CAPTURE_OFFLOAD_WATERMARK) ?? 0; }
          catch (error) {
            if (/lock|busy/i.test((error as Error)?.message ?? "")) throw error;
            // Invalid hold metadata protects every row from age eviction.
          }
        }
        const expired = hold ? `(${EXPIRED}) AND id <= ?` : EXPIRED;
        const bindings: (string | number)[] = hold ? [cut.tool, cut.authored, watermark] : [cut.tool, cut.authored];
        // #1115: held Records are counted separately and kept out of the age pass; an unreadable candidates.db holds every Record.
        const heldClause = held === null ? "NOT event = 'Record'" : held.size ? `NOT (event = 'Record' AND session IS NOT NULL AND session || char(10) || at IN (SELECT value FROM json_each(?)))` : null;
        const heldBindings: (string | number)[] = heldClause && held !== null ? [JSON.stringify([...held])] : [];
        const ageWhere = heldClause ? `(${expired}) AND (${heldClause})` : expired;
        const expiredRows = db.query<{ n: number }, (string | number)[]>(`SELECT COUNT(*) AS n FROM rows WHERE ${ageWhere}`).get(...bindings, ...heldBindings)!.n;
        const heldRows = heldClause && held !== null ? db.query<{ n: number }, (string | number)[]>(`SELECT COUNT(*) AS n FROM rows WHERE ${expired} AND (event = 'Record' AND session IS NOT NULL AND session || char(10) || at IN (SELECT value FROM json_each(?)))`).get(...bindings, ...heldBindings)!.n : heldClause ? db.query<{ n: number }, (string | number)[]>(`SELECT COUNT(*) AS n FROM rows WHERE ${expired} AND event = 'Record'`).get(...bindings)!.n : 0;
        if (capBytes <= 0) return { expiredRows, trimRows: 0, heldRows };
        const kept = db.query<{ bytes: number; held: number }, (string | number)[]>(`SELECT bytes, ${heldClause ? `CASE WHEN ${held !== null && held.size ? `(event = 'Record' AND session IS NOT NULL AND session || char(10) || at IN (SELECT value FROM json_each(?)))` : `event = 'Record'`} THEN 1 ELSE 0 END` : "0"} AS held FROM rows WHERE NOT (${ageWhere}) ORDER BY at, id`).all(...(heldClause && held !== null && held.size ? heldBindings : []), ...bindings, ...heldBindings);
        let left = kept.reduce((sum, row) => sum + row.bytes, 0), trimRows = 0, heldTrimRows = 0;
        for (const row of kept) { if (left <= capBytes) break; left -= row.bytes; trimRows++; if (row.held) heldTrimRows++; }
        return { expiredRows, trimRows, heldRows, ...(heldTrimRows ? { heldTrimRows } : {}) };
      })();
    } finally { db.close(); }
  } catch { return { ...empty, failed: true }; }
}

export function runGc(base: string, opts: GcOptions = {}): GcResult {
  const maxBatches = opts.maxBatchesPerShard ?? 1;
  if (!Number.isSafeInteger(maxBatches) || maxBatches < 1 || maxBatches > 1000) throw new Error("maxBatchesPerShard takes a number from 1 to 1000");
  // An invalid settings file refuses here, before a retired index or a row is removed under the built-in windows.
  const values = readSettingValues(base), settings = captureSettingsFrom(values);
  const now = opts.now ?? Date.now, stateOf = lifecycleResolver(base);
  const result: GcResult = { dryRun: opts.dryRun === true, shards: [], skipped: [],
    ...(opts.retiredIndexes ? { retiredIndexes: collectRetiredIndexes(planRetiredIndexes(base), opts.dryRun !== true) } : {}) };
  if (opts.dryRun === true) {
    for (const plan of planWith(base, now, values)) result.shards.push({ key: plan.key, expired: plan.expiredRows, trimmed: 0, batches: 0, remainingOverCap: plan.overCap, ...(plan.heldRows ? { held: plan.heldRows } : {}), ...(plan.heldTrimRows ? { heldTrimmed: plan.heldTrimRows } : {}) });
    for (const shard of walkShards(base)) if (stateOf(shard.key) === "forgotten") result.skipped.push({ key: shard.key, reason: "forgotten" });
    return result;
  }
  for (const shard of walkShards(base)) {
    if (stateOf(shard.key) === "forgotten") { result.skipped.push({ key: shard.key, reason: "forgotten" }); continue; }
    let expired = 0, trimmed = 0, batches = 0, over = false, remaining = 0, unknown = false, heldTrimmed = 0, heldLoss = 0, held = 0;
    try {
      for (const dir of shard.machineDirs) {
        const machine = dir.slice(dir.lastIndexOf("/") + 1);
        // `ignore`: gc must reach an archived shard, and it never appends.
        // The enumerated physical shard exactly once, as planGc reads it, never an alias destination (#1104).
        const store = new CaptureStore({ memoryDir: base, project: shard.key, machine, now, lifecycle: "ignore", [CAPTURE_PHYSICAL_SHARD]: true, [CAPTURE_SETTINGS]: settings } as CaptureOptions);
        try {
          for (let call = 0; call < maxBatches; call++) {
            // #1104 Design 6: the gc-only age pass (each class past its own window) first, then evict() (authored window, cap trim).
            // While the bounded age pass leaves expired rows, the cap trim waits: they free space before any in-window row goes.
            const drained = store[DRAIN_CAPTURE_TOOL_ROWS]();
            expired += drained.rows; batches++;   // counted before anything else can fail
            if (drained.unknown) { unknown = true; break; }   // the committed count stays in the receipt; no trim on an unknown backlog
            const done: { expired: number; trimmed: number; failed?: true; heldTrimmed?: number } = drained.more ? { expired: 0, trimmed: 0 } : store[EVICT_CAPTURE_KEEPING_COUNT]();
            expired += done.expired; trimmed += done.trimmed; heldTrimmed += done.heldTrimmed ?? 0;
            if (done.failed) { unknown = true; break; }
            if (done.expired + done.trimmed + drained.rows === 0) break;
          }
          const stats = store.stats();
          over ||= stats.bytes > stats.capMb * 1024 * 1024;
          // Counted by the writer itself, with the windows, hold and directory it captured at open (no config re-read).
          if (!unknown) try { remaining += store[COUNT_EXPIRED_CAPTURE_ROWS](); } catch { unknown = true; }
          try { heldLoss += new Database(join(dir, "capture.db"), { readonly: true }).query<{ n: number }, [string]>(`SELECT CAST(COALESCE((SELECT value FROM meta WHERE key = ?), '0') AS INTEGER) AS n`).get(CAPTURE_HELD_TRIM_LOSS)!.n; } catch { /* a shard whose meta cannot be read reports no durable loss */ }
          const cut = captureCutoffs(now(), readCaptureWindows(dir, base, captureSettingsFrom(values)).tool, readCaptureWindows(dir, base, captureSettingsFrom(values)).authored);
          const holds = pendingRecordHolds(base, [shard.key, ...aliasedKeys(base, shard.key)], now()).held;
          if (cut && holds) {
            try {
              const db = new Database(join(dir, "capture.db"), { readonly: true });
              try { held += db.query<{ n: number }, (string | number)[]>(`SELECT COUNT(*) AS n FROM rows WHERE event = 'Record' AND at < ? AND session IS NOT NULL AND session || char(10) || at IN (SELECT value FROM json_each(?))`).get(cut.authored, JSON.stringify([...holds]))!.n; } finally { db.close(); }
            } catch { /* a shard whose rows cannot be read reports no held count */ }
          }
        } finally { store.close(); }
      }
      result.shards.push({ key: shard.key, expired, trimmed, batches, remainingOverCap: over, ...(remaining ? { remainingExpired: remaining } : {}), ...(unknown ? { remainingUnknown: true as const } : {}), ...(heldTrimmed ? { heldTrimmed } : {}), ...(heldLoss ? { heldLoss } : {}), ...(held ? { held } : {}) });
    } catch (error) {
      // #1104 AC5: rows already deleted in this shard (any call, any machine directory) stay in the receipt, with the remainder
      // unknown; only a shard that committed nothing is reported as skipped.
      if (expired + trimmed > 0) { result.shards.push({ key: shard.key, expired, trimmed, batches, remainingOverCap: over, remainingUnknown: true }); continue; }
      const message = String((error as Error)?.message ?? error);
      // A locked, corrupt or unreadable shard is reported and never stops the others; the message carries no row text.
      result.skipped.push({ key: shard.key, reason: /lock|busy/i.test(message) ? "locked" : "unreadable" });
    }
  }
  result.shards.sort((a, b) => a.key.localeCompare(b.key)); result.skipped.sort((a, b) => a.key.localeCompare(b.key));
  return result;
}

export const GC_MAX_BATCHES_PER_CALL = CAPTURE_EVICT_MAX_BATCHES;

