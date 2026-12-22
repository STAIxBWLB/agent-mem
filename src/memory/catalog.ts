import { hookSettings } from "./hook-settings.ts";
import { SETTING_VALUES, sqliteWaitMs, STORE_SETTINGS, type StrictSettings } from "./wait-settings.ts";
import { captureSettingsFrom, settingsReader, type SettingReader } from "./settings-file.ts";
import { effectiveCaptureConfig } from "./capture-windows.ts";
import { Database } from "bun:sqlite";
import { indexFileName } from "./index-file.ts";
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { memoryBase } from "./home.ts";
import { effectiveAliases, PlacementRealmRefusal, readShardDescriptor, shardKeyHash, SHARD_SCHEMA, SHARDED_SCHEMA, SHARDED_V2_SCHEMA } from "./shard.ts";
import { readProfileJSON, validGeneration } from "./generation.ts";
import { captureShardStats } from "./capture.ts";
import { openCuratedForRead } from "./curated-read.ts";
import { lifecycleResolver, type LifecycleState } from "./lifecycle.ts";
import { placementSelectorRefusal } from "./sync-placement-guard.ts";

/**
 * #15 D3 (storage part only): the user-level catalog of project shards. `catalog.db` in the memory home is derived
 * only from the shards (`projects/* /project.json`, their `machine/<id>` capture stores and configs) and the
 * append-only `aliases.jsonl`; it carries no truth of its own, so deleting it and rebuilding from the shards always
 * reproduces the same rows. The D3 management commands (`amem projects/usage/gc/export/archive/forget`) are #15 T5
 * and are deliberately not built here.
 */

export interface CatalogProject {
  hash: string; key: string; local: boolean; aliases: string[];
  captureRows: number; captureBytes: number; captureLastAt: string | null;
  curatedEntries: number | null; curatedLastAt: string | null; curatedAvailable: boolean;
  capMb: number; retentionDays: number;
  /** #15 T5: the person's lifecycle decision (`lifecycle.jsonl`); forgotten projects stay in the scan so the state is visible, and listings leave them out. */
  state: LifecycleState;
  /** Bytes the shard directory holds on disk (its logs, indexes, capture and work lists), counting files and never following a link. */
  diskBytes: number;
  /** #1098: set only by the inspection scan when this shard's curated store is refused because its realm is outside the activated placement inventory. Absent on healthy entries. */
  curatedUnavailable?: CuratedUnavailableReason;
}

/** #1098: bounded reason codes for a curated count the inspection scan could not read. */
export type CuratedUnavailableReason = "placement-local-key" | "placement-curated-unadmitted";
/** #1098: `inspect` reports a per-shard admission refusal for local-key or curated-unadmitted realms instead of failing; every other refusal stays fatal. */
export interface CatalogScanOptions { unadmitted?: "refuse" | "inspect" }

interface CatalogRow { hash: string; key: string; local: number; aliases: string; capture_rows: number; capture_bytes: number; capture_last_at: string | null; curated_entries: number | null; curated_last_at: string | null; cap_mb: number; retention_days: number; state: string; disk_bytes: number }

const fromRow = (r: CatalogRow): CatalogProject => ({ hash: r.hash, key: r.key, local: r.local === 1, aliases: JSON.parse(r.aliases) as string[],
  captureRows: r.capture_rows, captureBytes: r.capture_bytes, captureLastAt: r.capture_last_at, curatedEntries: r.curated_entries, curatedLastAt: r.curated_last_at, curatedAvailable: r.curated_entries !== null, capMb: r.cap_mb, retentionDays: r.retention_days, state: r.state === "archived" || r.state === "forgotten" ? r.state : "active", diskBytes: r.disk_bytes });

/** Interrupted splits expose capture facts, but cannot authorize any curated store open or initialization. */
function capturedSelection(base: string): boolean {
  let value: { schema?: unknown; generation?: unknown; phase?: unknown; selectorRevision?: unknown } | undefined, shardError: unknown;
  try { value = readProfileJSON(join(base, "shards.json")) as typeof value; } catch (error) { shardError = error; }
  let profile: { schema?: unknown } | undefined;
  try { profile = readProfileJSON(join(base, "profile.json")) as typeof profile; } catch { /* Legacy selector diagnostics remain with their original reader. */ }
  if (value?.schema === "agent-mem.shards/v3" || profile?.schema === "agent-mem.profile/v3") {
    const refusal = placementSelectorRefusal(base); if (refusal) throw new Error(refusal);
    return false;
  }
  if (shardError !== undefined) throw shardError;
  if (value === undefined) return false;
  if (!value || (value.schema !== SHARDED_SCHEMA && value.schema !== SHARDED_V2_SCHEMA) || !validGeneration(value.generation) || (value.phase !== "captured" && value.phase !== "active") || typeof value.selectorRevision !== "string") throw new Error("curated shard selection is unavailable or invalid");
  return value.phase === "captured";
}

/** Refresh the disposable curated index from its sealed logs before deriving an own-project receipt. */
function curatedStats(base: string, key: string, captured: boolean, inspect: boolean, setting: SettingReader): { entries: number | null; lastAt: string | null; unavailable?: CuratedUnavailableReason } {
  if (captured) return { entries: null, lastAt: null };
  const dir = join(base, "projects", shardKeyHash(key));
  // Before curated sharding, capture-only project descriptors coexist with the shared curated home.
  // In an active shard inventory, openExistingShardStore performs the stricter damaged-shard check.
  if (!existsSync(join(base, "shards.json")) && !existsSync(join(dir, "generation.json")) && !existsSync(join(dir, "generation-seal.json"))) return { entries: 0, lastAt: null };
  // A capture-only descriptor is not permission to initialize a curated store while listing the catalog.
  let store: ReturnType<typeof openCuratedForRead>;
  try { store = openCuratedForRead(base, key, undefined, { [STORE_SETTINGS]: setting } as object); }
  catch (error) {
    const unavailable = inspect ? admissionGap(error, key) : undefined;
    if (unavailable) return { entries: null, lastAt: null, unavailable };
    throw error;
  }
  if (!store) return { entries: 0, lastAt: null };
  try {
    const db = new Database(join(store.profile.dir, indexFileName(!!store.profile.foreignPruneFormat)), { readonly: true });
    try {
      db.run("PRAGMA busy_timeout = 0");
      const row = db.query("SELECT COUNT(*) AS n, MAX(at) AS last FROM entries WHERE scope = 'project' AND project = ?" + (store.profile.foreignPruneFormat ? " AND id NOT IN (SELECT id FROM generation_targets)" : "")).get(key) as { n: number; last: string | null };
      return { entries: row.n, lastAt: row.last };
    } finally { db.close(); }
  } finally { store.close(); }
}

/** #1098: only this shard's own project-realm admission refusal, classified from its evidence as local-key or curated-unadmitted. Unverified, user-realm and selector refusals return undefined and stay fatal. */
function admissionGap(error: unknown, key: string): CuratedUnavailableReason | undefined {
  if (!(error instanceof PlacementRealmRefusal) || error.scope !== "project" || error.origin !== "local binding" || error.keyHash !== createHash("sha256").update(key).digest("hex")) return undefined;
  return error.gap === "local-key" ? "placement-local-key" : error.gap === "curated-unadmitted" ? "placement-curated-unadmitted" : undefined;
}

/** Bytes of regular files under a shard directory. A link is not followed (counted as nothing), an unreadable entry as nothing: the figure is a lower bound, never a guess. */
export function directoryBytes(dir: string, depth = 0): number {
  if (depth > 12) return 0;
  let total = 0;
  let entries: import("node:fs").Dirent[] = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    try {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) total += directoryBytes(path, depth + 1);
      else if (entry.isFile()) total += lstatSync(path).size;
    } catch { /* vanished or unreadable: not counted */ }
  }
  return total;
}

/** Every readable shard with its machine-scope directories; the walk behind the catalog and the capacity advisor. */
export function walkShards(base: string): { hash: string; key: string; local: boolean; machineDirs: string[] }[] {
  const projectsDir = join(base, "projects");
  let hashes: string[] = [];
  try { hashes = readdirSync(projectsDir, { withFileTypes: true }).filter((e) => e.isDirectory() && /^[0-9a-f]{16}$/.test(e.name)).map((e) => e.name).sort(); } catch { /* no shards yet */ }
  const out: { hash: string; key: string; local: boolean; machineDirs: string[] }[] = [];
  for (const hash of hashes) {
    const descriptor = readShardDescriptor(base, hash);
    if (!descriptor) continue; // a half-created or corrupt shard is skipped, never fatal
    const machineDirs: string[] = [];
    try {
      for (const entry of readdirSync(join(projectsDir, hash, "machine"), { withFileTypes: true })) if (entry.isDirectory()) machineDirs.push(join(projectsDir, hash, "machine", entry.name));
    } catch { /* no machine scope yet */ }
    out.push({ hash, key: descriptor.key, local: descriptor.local, machineDirs: machineDirs.sort() });
  }
  return out;
}

/**
 * #359: the catalog's project keys, in scanCatalog's order, without per-shard stats (no store open, no SQLite read, no directory sizing).
 * It keeps scanCatalog's placement selection guard, so a home scanCatalog refuses is refused here too. For pickers; `amem projects`/usage keep scanCatalog.
 */
export function catalogKeys(base: string): string[] {
  capturedSelection(base);
  // Unlike walkShards, a read failure other than absence throws: a picker cache must never keep an inventory a transient error cut short.
  const projectsDir = join(base, "projects");
  let hashes: string[];
  try { hashes = readdirSync(projectsDir, { withFileTypes: true }).filter((e) => e.isDirectory() && /^[0-9a-f]{16}$/.test(e.name)).map((e) => e.name); }
  catch (e) { if (absent(e)) return []; throw e; }
  const keys: string[] = [];
  for (const hash of hashes) {
    // One read: a transient failure throws instead of reading as a skipped shard. Absent or readable-but-invalid stays skipped, as in walkShards.
    let text: string;
    try { text = readFileSync(join(projectsDir, hash, "project.json"), "utf8"); }
    catch (e) { if (absent(e)) continue; throw e; }
    let d: unknown;
    try { d = JSON.parse(text); } catch { continue; }
    const v = d as { schema?: unknown; key?: unknown; local?: unknown } | null;
    if (v?.schema === SHARD_SCHEMA && typeof v.key === "string" && typeof v.local === "boolean") keys.push(v.key);
  }
  return keys.sort((a, b) => a.localeCompare(b));
}

const absent = (e: unknown): boolean => (e as NodeJS.ErrnoException)?.code === "ENOENT" || (e as NodeJS.ErrnoException)?.code === "ENOTDIR";

/** What the shards and the alias log say, before anything is persisted. */
export function scanCatalog(base: string, opts: CatalogScanOptions = {}): CatalogProject[] {
  const values = (opts as StrictSettings)[SETTING_VALUES], setting = values ? settingsReader(values) : hookSettings(base);
  const captured = capturedSelection(base), waitMs = sqliteWaitMs(setting), captureSettings = values && captureSettingsFrom(values);
  // The latest op per alias (a removal included): an alias lists only under the key it currently points at, never under a past target or after `alias remove`.
  const latest = effectiveAliases(base);
  const stateOf = lifecycleResolver(base);
  const out: CatalogProject[] = [];
  for (const shard of walkShards(base)) {
    let rows = 0, bytes = 0, lastAt: string | null = null;
    for (const dir of shard.machineDirs) {
      const stats = captureShardStats(dir, waitMs);
      rows += stats.rows;
      bytes += stats.bytes;
      if (stats.lastAt && (lastAt === null || stats.lastAt > lastAt)) lastAt = stats.lastAt;
    }
    const { config } = effectiveCaptureConfig(shard.machineDirs[shard.machineDirs.length - 1] ?? join(base, "projects", shard.hash, "machine", "_"), base, false, undefined, captureSettings);
    const curated = curatedStats(base, shard.key, captured, opts.unadmitted === "inspect", setting);
    out.push({ hash: shard.hash, key: shard.key, local: shard.local,
      aliases: [...latest.entries()].filter(([, key]) => key === shard.key).map(([alias]) => alias).sort(),
      captureRows: rows, captureBytes: bytes, captureLastAt: lastAt, curatedEntries: curated.entries, curatedLastAt: curated.lastAt, curatedAvailable: curated.entries !== null, capMb: config.capMb, retentionDays: config.retentionDays,
      state: stateOf(shard.key), diskBytes: directoryBytes(join(base, "projects", shard.hash)), ...(curated.unavailable ? { curatedUnavailable: curated.unavailable } : {}) });
  }
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

/** A fresh scan of the shards for a read-only command (`amem usage`, `amem projects`): it writes nothing, `catalog.db` included. */
export function readCatalogFresh(base: string, opts: CatalogScanOptions = {}): CatalogProject[] {
  return scanCatalog(base, opts);
}

/** Rewrite `catalog.db` from the shards in one transaction: the same shards always reproduce the same rows. */
export function rebuildCatalog(opts: { home?: string } = {}): CatalogProject[] {
  const base = memoryBase(opts.home);
  const projects = scanCatalog(base);
  const file = join(base, "catalog.db");
  const db = new Database(file, { create: true });
  try {
    db.run(`PRAGMA busy_timeout = ${sqliteWaitMs(hookSettings(base))}`);
    try { chmodSync(file, 0o600); } catch { /* best effort */ }
    db.transaction(() => {
      const columns = db.query("PRAGMA table_info(projects)").all() as { name: string; notnull: number }[];
      // This database is disposable. Rebuild older derived schemas instead of coercing unavailable into zero.
      if (columns.length && (!columns.some(column => column.name === "curated_entries" && column.notnull === 0) || !columns.some(column => column.name === "curated_last_at")
        || !columns.some(column => column.name === "state") || !columns.some(column => column.name === "disk_bytes"))) db.run("DROP TABLE projects");
      db.run(`CREATE TABLE IF NOT EXISTS projects (hash TEXT PRIMARY KEY, key TEXT NOT NULL, local INTEGER NOT NULL, aliases TEXT NOT NULL,
        capture_rows INTEGER NOT NULL, capture_bytes INTEGER NOT NULL, capture_last_at TEXT, curated_entries INTEGER, curated_last_at TEXT, cap_mb REAL NOT NULL, retention_days REAL NOT NULL, state TEXT NOT NULL DEFAULT 'active', disk_bytes INTEGER NOT NULL DEFAULT 0)`);
      db.run("DELETE FROM projects");
      for (const p of projects) db.query("INSERT INTO projects (hash, key, local, aliases, capture_rows, capture_bytes, capture_last_at, curated_entries, curated_last_at, cap_mb, retention_days, state, disk_bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(p.hash, p.key, p.local ? 1 : 0, JSON.stringify(p.aliases), p.captureRows, p.captureBytes, p.captureLastAt, p.curatedEntries, p.curatedLastAt, p.capMb, p.retentionDays, p.state, p.diskBytes);
    }).immediate();
  } finally { db.close(); }
  return projects;
}

/** The stored catalog, rebuilt when absent. Listing may lag the shards; `rebuildCatalog` is the fresh read. */
export function readCatalog(opts: { home?: string } = {}): CatalogProject[] {
  const base = memoryBase(opts.home);
  const file = join(base, "catalog.db");
  if (!existsSync(file)) return rebuildCatalog(opts);
  const captured = capturedSelection(base);
  let db: Database | undefined;
  try {
    db = new Database(file, { readonly: true });
    db.run(`PRAGMA busy_timeout = ${sqliteWaitMs(hookSettings(base))}`);
    const columns = new Set((db.query("PRAGMA table_info(projects)").all() as { name: string }[]).map(column => column.name));
    if (!columns.has("curated_entries") || !columns.has("curated_last_at") || !columns.has("state") || !columns.has("disk_bytes")) throw new Error("catalog schema needs rebuild");
    // The state is the person's decision in lifecycle.jsonl, which changes without touching a shard: read it live, never from the cached row.
    const stateOf = lifecycleResolver(base);
    return (db.query("SELECT * FROM projects ORDER BY key").all() as CatalogRow[]).map(fromRow)
      .map(project => ({ ...project, state: stateOf(project.key) }))
      .map(project => captured ? { ...project, curatedEntries: null, curatedLastAt: null, curatedAvailable: false } : project);
  } catch { return rebuildCatalog(opts); }
  finally { db?.close(); }
}
