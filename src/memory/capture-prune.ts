import { constants, Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { assertFormatFloor } from "./formats.ts";
import { CAPTURE_EVICT_BATCH_ROWS, CAPTURE_EVICT_MAX_BATCHES, CAPTURE_EVICT_MAX_MS, CaptureStore } from "./capture.ts";
import { TOOL_EVENT, TOOL_INDEX_SQL, toolIndexReady, CAPTURE_OFFLOAD_WATERMARK, PRUNE_CAPTURE_BATCH, captureMetaCount, type CaptureDeletionRow } from "./capture-internal.ts";
import { readShardDescriptor, resolveAlias, shardKeyHash } from "./shard.ts";
import { withNoLiveReaderAdmission } from "./reader-lease.ts";
import { realPath } from "./platform.ts";
import { machineSettings } from "./settings-file.ts";

export const CAPTURE_PRUNE_CLASSES = ["claude-mem-import", "pre-tool-covered", "exact-duplicate"] as const;
export type CapturePruneClass = typeof CAPTURE_PRUNE_CLASSES[number];
export type CaptureMaintenanceRequest = { project?: string } & (
  { action: "prune"; classes: readonly CapturePruneClass[]; before?: string } | { action: "compact" });
export class CaptureMaintenanceRefusal extends Error {
  constructor(readonly reason: "busy" | "changed" | "space" | "unavailable" | "tool_index_mismatch", readonly project?: string) { super(reason); }
}
type Compaction = { buildToolIndex: boolean; fileBytes: number; freelistPages: number; reclaimableBytes: number; freeBytes: number; tempBytes: number; marginBytes: number };
type ShardPreview = { project: string; rows: number; excerptBytes: number; oldest: string | null; newest: string | null; aboveOffloadWatermark?: number } |
  ({ project: string } & Compaction);
export interface CaptureMaintenancePreview { preview: true; fingerprint: string; shards: ShardPreview[] }
type PlanShard = { project: string; file: string; version: string; facts: ShardPreview; ids: CaptureDeletionRow[] };
type LeaseFailure = "unknown reader liveness" | "invalid reader lease filename" |
  "unreadable or invalid reader lease" | "unreadable or invalid reader lease directory";
type ShardResult = { project: string; cause?: LeaseFailure; removedRows?: number; removedBytes?: number; remainingRows?: number; fileBytes?: number; reason?: CaptureMaintenanceRefusal["reason"] };
export interface CaptureMaintenanceResult { preview: false; fingerprint: string; shards: ShardResult[] }

const BATCH_LIMIT = CAPTURE_EVICT_BATCH_ROWS * CAPTURE_EVICT_MAX_BATCHES;
const SQLITE_READ = constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI | constants.SQLITE_OPEN_NOFOLLOW;
const SQLITE_WRITE = constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_NOFOLLOW;
const unavailable = () => new CaptureMaintenanceRefusal("unavailable");
const busy = () => new CaptureMaintenanceRefusal("busy");
const changed = () => new CaptureMaintenanceRefusal("changed");

function regular(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1n)) throw unavailable();
  return stat;
}

export function captureMaintenanceSource(file: string) {
  if (realPath(dirname(file)) !== dirname(file)) throw unavailable();
  const db = regular(file);
  const wal = regular(file + "-wal");
  regular(file + "-shm");
  if (regular(file + "-journal")) throw busy();
  if (!db || !db.size) throw unavailable();
  const identity = [db.dev, db.ino].join(":");
  return { identity, version: [identity, db.size, db.mtimeNs, db.ctimeNs].join(":"), pendingWal: !!wal && wal.size > 0n };
}

export function captureMaintenanceVersion(file: string): string {
  const source = captureMaintenanceSource(file);
  if (source.pendingWal) throw busy();
  return source.version;
}

export function localCaptureMaintenanceShards(base: string, project: string | undefined): { project: string; file: string }[] {
  const machineFile = join(base, "machine.json");
  const machineStat = regular(machineFile);
  if (!machineStat) return [];
  if (machineStat.size > 4096n) throw unavailable();
  const identity = JSON.parse(readFileSync(machineFile, "utf8")) as { id?: unknown } | null;
  if (typeof identity?.id !== "string" || !/^[a-f0-9]{16}$/.test(identity.id)) throw unavailable();
  const root = join(base, "projects");
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw unavailable();
  const key = project === undefined ? undefined : resolveAlias(base, project);
  const machine = identity.id;
  const hashes = key === undefined ? readdirSync(root).filter(name => /^[0-9a-f]{16}$/.test(name)).sort() : [shardKeyHash(key)];
  return hashes.flatMap(hash => {
    const dir = join(root, hash);
    for (const path of [dir, join(dir, "machine"), join(dir, "machine", machine)]) {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (!entry) return [];
      if (!entry.isDirectory() || entry.isSymbolicLink()) throw unavailable();
    }
    const file = join(dir, "machine", machine, "capture.db");
    if (!regular(file)) return [];
    const descriptor = regular(join(dir, "project.json"));
    if (!descriptor || descriptor.size > 4096n) throw unavailable();
    const shard = readShardDescriptor(base, hash);
    if (!shard || shardKeyHash(shard.key) !== hash || (key !== undefined && shard.key !== key)) throw unavailable();
    return [{ project: shard.key, file }];
  });
}

function compactFacts(db: Database, file: string, project: string): Compaction {
  const { page_size: pageSize } = db.query("PRAGMA page_size").get() as { page_size: number };
  const { freelist_count: freelistPages } = db.query("PRAGMA freelist_count").get() as { freelist_count: number };
  const fileBytes = Number(regular(file)?.size ?? 0n);
  const freeOn = (dir: string): number => { const fs = statfsSync(dir); return fs.bavail * fs.bsize; };
  const freeBytes = Math.min(freeOn(dirname(file)), freeOn(tmpdir()));
  // SQLite may need a temporary copy and a journal. Keep additional space for concurrent filesystem activity.
  const buildToolIndex = !toolIndexReady(db);
  if (buildToolIndex) {
    const existing = db.query<{ type: string }, []>("SELECT type FROM sqlite_schema WHERE name='rows_tool_at' COLLATE NOCASE").get();
    if (existing?.type === "index") throw new CaptureMaintenanceRefusal("tool_index_mismatch", project);
    if (existing) throw unavailable();
  }
  // Allow a file-sized index, its sort and WAL, then VACUUM of the larger file.
  const tempBytes = fileBytes * (buildToolIndex ? 7 : 2);
  const marginBytes = Math.max(16 * 1024 * 1024, Math.ceil(fileBytes / 10));
  return { buildToolIndex, fileBytes, freelistPages, reclaimableBytes: freelistPages * pageSize, freeBytes, tempBytes, marginBytes };
}

function pruneRows(db: Database, request: Extract<CaptureMaintenanceRequest, { action: "prune" }>) {
  const columns = db.query("PRAGMA table_info(rows)").all() as { name: string }[];
  const hasSession = columns.some(column => column.name === "session");
  const session = hasSession ? ", session" : "";
  const selections: Record<CapturePruneClass, string> = {
    "claude-mem-import": "SELECT id FROM rows WHERE agent = 'claude-mem'",
    "pre-tool-covered": hasSession ? `SELECT pre.id FROM rows pre JOIN (
      SELECT session, tool, max(id) AS last_post FROM rows
      WHERE event IN ('PostToolUse', 'PostToolUseFailure') AND session IS NOT NULL AND tool IS NOT NULL
      GROUP BY session, tool
    ) post ON post.session = pre.session AND post.tool = pre.tool AND post.last_post > pre.id WHERE pre.event = 'PreToolUse'`
      : "SELECT id FROM rows WHERE 0",
    "exact-duplicate": `SELECT id FROM (
      SELECT id, row_number() OVER (PARTITION BY project, agent, event, tool${session}, excerpt ORDER BY id) AS occurrence
      FROM rows WHERE event NOT IN ('Record', 'Recap', 'Compact')
    ) WHERE occurrence > 1`,
  };
  const selected = request.classes.map(kind => selections[kind]).join(" UNION ");
  const sql = `WITH selected AS (${selected}) SELECT r.id, r.at, r.agent, r.event, r.bytes,
    length(CAST(r.excerpt AS BLOB)) AS excerptBytes FROM selected JOIN rows r ON r.id = selected.id
    ${request.before === undefined ? "" : "WHERE r.at < ?"} ORDER BY r.id`;
  return db.query(sql).iterate(...(request.before === undefined ? [] : [request.before])) as Iterable<CaptureDeletionRow & { excerptBytes: number }>;
}

function plan(base: string, request: CaptureMaintenanceRequest): { base: string; preview: CaptureMaintenancePreview; shards: PlanShard[] } {
  if (request.action === "prune" && (!request.classes.length || request.classes.some(kind => !CAPTURE_PRUNE_CLASSES.includes(kind)))) throw unavailable();
  if (!lstatSync(base, { throwIfNoEntry: false })) {
    const fingerprint = createHash("sha256").update(JSON.stringify([base, request, []])).digest("hex");
    return { base, preview: { preview: true, fingerprint, shards: [] }, shards: [] };
  }
  base = realPath(base);
  assertFormatFloor(base, "capture");
  const digest = createHash("sha256").update(JSON.stringify([base, request]));
  const shards = localCaptureMaintenanceShards(base, request.project).map(({ project, file }) => {
    const before = captureMaintenanceVersion(file);
    // A normal SQLite WAL reader can create sidecars. Preview only a stable, checkpointed file and verify its stamp again after the immutable read.
    const db = new Database(pathToFileURL(file).href + "?immutable=1", SQLITE_READ);
    const ids: CaptureDeletionRow[] = [];
    let facts: ShardPreview;
    try {
      digest.update(JSON.stringify([project, file, before]));
      if (request.action === "compact") {
        facts = { project, ...compactFacts(db, file, project) };
        digest.update(JSON.stringify([TOOL_INDEX_SQL, facts.buildToolIndex]));
      }
      else {
        const watermark = captureMetaCount(db, CAPTURE_OFFLOAD_WATERMARK);
        let rows = 0, excerptBytes = 0, aboveOffloadWatermark = 0, oldest: string | null = null, newest: string | null = null;
        for (const row of pruneRows(db, request)) {
          rows++;
          excerptBytes += row.excerptBytes;
          if (oldest === null || row.at < oldest) oldest = row.at;
          if (newest === null || row.at > newest) newest = row.at;
          if (ids.length < BATCH_LIMIT) ids.push(row);
          if (watermark !== undefined && row.id > watermark) aboveOffloadWatermark++;
          digest.update(JSON.stringify([row.id, row.at, row.bytes]));
        }
        facts = { project, rows, excerptBytes, oldest, newest, ...(watermark === undefined ? {} : { aboveOffloadWatermark }) };
      }
    } finally { db.close(); }
    if (captureMaintenanceVersion(file) !== before) throw changed();
    return { project, file, version: before, facts, ids };
  });
  return { base, preview: { preview: true, fingerprint: digest.digest("hex"), shards: shards.map(shard => shard.facts) }, shards };
}

export function previewCaptureMaintenance(base: string, request: CaptureMaintenanceRequest): CaptureMaintenancePreview {
  return plan(base, request).preview;
}

function isBusy(error: unknown): boolean {
  return /^(SQLITE_BUSY|SQLITE_LOCKED)(_|$)/.test(String((error as { code?: unknown } | null)?.code ?? ""));
}

// Both admission checks use reader-lease errors. Never include a PID or path in the receipt.
function leaseFailure(error: NodeJS.ErrnoException, base: string): LeaseFailure | undefined {
  if (error.message.startsWith("legacy reader liveness is unknown (pid ")) return "unknown reader liveness";
  if (error.message === "unverifiable reader lease filename") return "invalid reader lease filename";
  if (error.message === "reader lease is unreadable or unverifiable") return "unreadable or invalid reader lease";
  if (error.message === "reader lease directory is unreadable" || error.message === "reader lease directory is not a regular directory" ||
      error.path === join(base, "readers") || error.path === join(base, "shard-readers"))
    return "unreadable or invalid reader lease directory";
}

function applyShard(base: string, shard: PlanShard, evictMaxMs: number): ShardResult {
  const { file, project, facts, ids } = shard;
  let db: Database | undefined;
  try {
    if (captureMaintenanceVersion(file) !== shard.version) throw changed();
    // A registered reader refuses compaction before the capture database is opened, so closing it cannot touch its sidecars.
    if (!("rows" in facts)) withNoLiveReaderAdmission(base, () => undefined, { includeShards: true, preserveFilesOnBusy: true, leasesOnly: true });
    db = new Database(file, SQLITE_WRITE);
    db.run("PRAGMA busy_timeout = 0");
    if ("rows" in facts) {
      let removedRows = 0, removedBytes = 0;
      const writer = db;
      const remainingRows = writer.transaction(() => {
        assertFormatFloor(base, "capture");
        if (captureMaintenanceVersion(file) !== shard.version) throw changed();
        const deadline = performance.now() + evictMaxMs;
        while (removedRows < ids.length && performance.now() < deadline) {
          const batch = ids.slice(removedRows, removedRows + CAPTURE_EVICT_BATCH_ROWS);
          removedBytes += CaptureStore[PRUNE_CAPTURE_BATCH](writer, dirname(file), project, batch);
          removedRows += batch.length;
        }
        return facts.rows - removedRows;
      }).immediate();
      return { project, removedRows, removedBytes, remainingRows };
    }
    const mode = db.query("PRAGMA locking_mode = EXCLUSIVE").get() as { locking_mode?: string } | null;
    if (mode?.locking_mode?.toLowerCase() !== "exclusive") throw unavailable();
    db.run("BEGIN EXCLUSIVE");
    if (captureMaintenanceVersion(file) !== shard.version) throw changed();
    const current = compactFacts(db, file, project);
    if (current.freeBytes < current.tempBytes + current.marginBytes) throw new CaptureMaintenanceRefusal("space");
    // EXCLUSIVE locking mode retains the lock after rollback; VACUUM requires an autocommit connection.
    db.run("ROLLBACK");
    const writer = db;
    withNoLiveReaderAdmission(base, () => {
      assertFormatFloor(base, "capture");
      if (current.buildToolIndex) writer.transaction(() => {
        assertFormatFloor(base, "capture");
        writer.run(TOOL_INDEX_SQL);
        const plan = writer.prepare<{ detail: string }, [string]>(
          `EXPLAIN QUERY PLAN SELECT id FROM rows INDEXED BY rows_tool_at WHERE ${TOOL_EVENT} AND at < ? ORDER BY at,id LIMIT 256`);
        try {
          if (!toolIndexReady(writer) || !plan.all("").some(row => /SEARCH rows USING (COVERING )?INDEX rows_tool_at/.test(row.detail))) throw unavailable();
        } finally { plan.finalize(); }
      }).immediate();
      writer.run("VACUUM");
    }, { includeShards: true, preserveFilesOnBusy: true });
    db.close();
    db = undefined;
    return { project, fileBytes: Number(regular(file)?.size ?? 0n) };
  } catch (error) {
    if (error instanceof CaptureMaintenanceRefusal) return { project, reason: error.reason };
    if (isBusy(error)) return { project, reason: "busy" };
    if (!("rows" in facts) && error instanceof Error) {
      if (error.message.startsWith("legacy reader is live (pid ")) return { project, reason: "busy" };
      const cause = leaseFailure(error, base);
      if (cause) return { project, reason: "unavailable", cause };
    }
    throw error;
  } finally { db?.close(); }
}

export function confirmCaptureMaintenance(base: string, request: CaptureMaintenanceRequest, fingerprint: string): CaptureMaintenanceResult {
  const next = plan(base, request);
  if (next.preview.fingerprint !== fingerprint) throw changed();
  const setting = machineSettings(next.base), evictMaxMs = setting("capture.evict_max_ms", CAPTURE_EVICT_MAX_MS); // an invalid file refuses before the first removal
  return { preview: false, fingerprint, shards: next.shards.map(shard => applyShard(next.base, shard, evictMaxMs)) };
}
