import { Database, type SQLQueryBindings } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AUTHORED_SWEEP, TOOL_SWEEP, CAPTURE_HELD_TRIM_LOSS, CAPTURE_OFFLOAD_CAP_LOSS, CAPTURE_OFFLOAD_WATERMARK, captureMetaCount } from "./capture-internal.ts";
import { CaptureStore } from "./capture.ts";
import { CandidateStore } from "./candidates.ts";
import { canonicalJSON, fsyncDirectory, hashJSON } from "./generation.ts";
import { assertPurgeSidecarUnchanged, openImmutablePurgeSidecar, purgeMatchRows, type VerifiedPurgeSidecar } from "./purge-matcher.ts";
import { createModelReviewSchema, MODEL_REVIEW_TABLE } from "./model-review-schema.ts";
import { shardDir } from "./shard.ts";

const maximumRows = 4_000_000;
const candidateAuxiliaryTables = ["consolidation_reviews", "counters", "consolidation_budget", "model_review_seen"];

/** The matcher already counts every row of the match tables. Each other copy has its own cap. */
export function purgeSidecarRowsFit(source: VerifiedPurgeSidecar): boolean {
  if (source.store !== "candidate") return true;
  const db = openImmutablePurgeSidecar(source.file);
  try {
    const present = db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
    return candidateAuxiliaryTables.every(name => !present.get(name) ||
      !db.query(`SELECT 1 FROM ${identifier(name)} LIMIT 1 OFFSET ?`).get(maximumRows));
  } finally {
    db.close();
    assertPurgeSidecarUnchanged(source);
  }
}
const unavailable = (): never => {
  throw new Error("Purge sidecar schema, source or rebuilt data could not be verified; close its readers and run amem purge <full-entry-id> for a fresh preview.");
};
class PurgeSidecarSchema extends Error {
  constructor() { super("Purge sidecar refused (unsupported database schema); open the project once with the current amem, then run amem purge to preview again."); }
}
/** Fixed text: an unrecognized key or value could carry content of the removed entry (#1190). */
class PurgeSidecarMetadata extends Error {
  constructor() { super("Purge sidecar refused (capture metadata is not recognized); run amem purge --resume to discard the incomplete stage and reopen the home, then update amem and run amem purge <full-entry-id> for a fresh preview."); }
}
type SqlRow = Record<string, SQLQueryBindings>;
type SchemaRow = { type: string; name: string; tbl_name: string; sql: string | null };

function schema(db: Database): SchemaRow[] {
  return db.query("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all() as SchemaRow[];
}
function identifier(name: string): string {
  if (!/^[a-z_][a-z_0-9]*$/i.test(name)) return unavailable();
  return '"' + name + '"';
}
function assertSchema(source: Database, target: Database, table: string): Set<string> {
  const expected = new Map(schema(target).map(row => [row.name, canonicalJSON(row)]));
  const names = new Set<string>();
  for (const row of schema(source)) {
    if (expected.get(row.name) !== canonicalJSON(row)) throw new PurgeSidecarSchema();
    names.add(row.name);
  }
  if (!names.has(table)) throw new PurgeSidecarSchema();
  return names;
}
function scan(query: Iterable<SqlRow>) {
  const hash = createHash("sha256");
  let n = 0;
  for (const row of query) {
    if (++n > maximumRows) return unavailable();
    hash.update(canonicalJSON(row) + "\n");
  }
  return { n, hash: hash.digest("hex") };
}

function copyRows(source: Database, target: Database, table: string, selected: ReadonlyMap<string, string>): void {
  const name = identifier(table);
  const columns = (source.query(`PRAGMA table_info(${name})`).all() as { name: string }[]).map(row => row.name);
  if (!columns.length) return unavailable();
  // Hidden rowid participates in candidate ordering and ties. Capture's id already aliases it.
  const fields = (table === "rows" ? columns : ["rowid", ...columns]).map(identifier).join(",");
  const read = (db: Database) => db.query(`SELECT ${fields} FROM ${name} ORDER BY rowid`).iterate() as Iterable<SqlRow>;
  const write = target.query(`INSERT INTO ${name} (${fields}) VALUES (${Array(table === "rows" ? columns.length : columns.length + 1).fill("?").join(",")})`);
  const seen = new Set<string>(), hash = createHash("sha256");
  let count = 0, visited = 0;
  for (const row of read(source)) {
    if (++visited > maximumRows || Object.values(row).some(value => typeof value === "number" && !Number.isSafeInteger(value))) return unavailable();
    const id = String(row.id), expected = selected.get(id);
    if (expected !== undefined) {
      const native = Object.fromEntries(columns.map(column => [column, row[column]]));
      if (hashJSON(native) !== expected || seen.has(id)) return unavailable();
      seen.add(id);
      continue;
    }
    write.run(...Object.values(row));
    hash.update(canonicalJSON(row) + "\n");
    count++;
  }
  if (seen.size !== selected.size) return unavailable();
  const found = scan(read(target));
  if (found.n !== count || found.hash !== hash.digest("hex")) return unavailable();
  if (selected.size && [...selected.keys()].some(id => target.query(`SELECT 1 FROM ${name} WHERE id=?`).get(table === "rows" ? Number(id) : id))) return unavailable();
}

function createSeed(root: string, store: VerifiedPurgeSidecar["store"]): string {
  if (store === "candidate") {
    const seed = new CandidateStore({ memoryDir: root });
    seed.close();
    return join(root, "candidates.db");
  }
  const project = "purge-stage", machine = "0".repeat(16);
  const seed = new CaptureStore({ memoryDir: root, project, machine, lifecycle: "ignore" });
  try { seed.readPage({ project, limit: 1, query: "purge-stage" }); }
  finally { seed.close(); }
  return join(shardDir(root, project), "machine", machine, "capture.db");
}

const CARRIED_COUNTS = [CAPTURE_HELD_TRIM_LOSS, CAPTURE_OFFLOAD_WATERMARK, CAPTURE_OFFLOAD_CAP_LOSS];
/** Written by pruneCaptureBatch in capture.ts as the greatest canonical `at` of the pruned claude-mem rows. */
const PRUNED_THROUGH = "claude-mem-pruned-through";
function canonicalTime(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const time = new Date(value);
  return Number.isFinite(time.getTime()) && time.toISOString() === value;
}

/** Copy only recognized, validated values. `bytes` is recomputed; the derived hold bindings may cite a removed candidate. */
function carryCaptureMeta(old: Database, next: Database): void {
  const known = ["bytes", "record-holds-v1", TOOL_SWEEP, AUTHORED_SWEEP, PRUNED_THROUGH, ...CARRIED_COUNTS];
  if (old.query(`SELECT 1 FROM meta WHERE key NOT IN (${known.map(() => "?").join(",")}) LIMIT 1`).get(...known)) throw new PurgeSidecarMetadata();
  const write = next.query("INSERT INTO meta(key,value) VALUES (?,?)");
  for (const key of CARRIED_COUNTS) {
    let count: number | undefined;
    try { count = captureMetaCount(old, key); } catch { throw new PurgeSidecarMetadata(); }
    if (count !== undefined) write.run(key, String(count));
  }
  const mark = old.query("SELECT value FROM meta WHERE key = ?").get(PRUNED_THROUGH) as { value: unknown } | null;
  if (!mark) return;
  if (!canonicalTime(mark.value)) throw new PurgeSidecarMetadata();
  write.run(PRUNED_THROUGH, mark.value);
}

/** Build solely from live survivor rows. The old file has no clone or backup in the stage. */
export function buildPurgeSidecar(stage: string, source: VerifiedPurgeSidecar): string {
  const key = hashJSON([source.store, source.location]), scratch = join(stage, `seed-${key}`), result = join(stage, `${key}.db`);
  try {
    mkdirSync(scratch, { mode: 0o700 });
    const seed = createSeed(scratch, source.store);
    const old = openImmutablePurgeSidecar(source.file);
    try {
      const next = new Database(seed, { create: false });
      try {
        const mode = next.query("PRAGMA journal_mode = DELETE").get() as { journal_mode: string } | null;
        if (mode?.journal_mode !== "delete") return unavailable();
        next.run("PRAGMA temp_store = MEMORY");
        if (source.store === "candidate") {
          next.run("CREATE TABLE IF NOT EXISTS consolidation_budget (day TEXT PRIMARY KEY, calls INTEGER NOT NULL, input_bytes INTEGER NOT NULL)");
          if (old.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(MODEL_REVIEW_TABLE)) createModelReviewSchema(next);
        }
        const table = source.store === "capture" ? "rows" : "candidates", names = assertSchema(old, next, table);
        next.transaction(() => {
          for (const [matchTable, removed] of purgeMatchRows(old, source.store, source.matches)) copyRows(old, next, matchTable, removed);
          if (source.store === "capture") {
            if (!names.has("sqlite_sequence") || !names.has("meta")) return unavailable();
            carryCaptureMeta(old, next);
            const sequence = old.query("SELECT name,seq FROM sqlite_sequence ORDER BY name").all() as SqlRow[];
            if (sequence.some(row => row.name !== "rows" || typeof row.seq !== "number" || !Number.isSafeInteger(row.seq))) return unavailable();
            for (const { name, seq } of sequence) {
              if (name !== "rows" || typeof seq !== "number") return unavailable();
              if (next.query("SELECT 1 FROM sqlite_sequence WHERE name=?").get(name)) next.query("UPDATE sqlite_sequence SET seq=? WHERE name=?").run(seq, name);
              else next.query("INSERT INTO sqlite_sequence(name,seq) VALUES (?,?)").run(name, seq);
            }
            next.run("INSERT OR REPLACE INTO meta(key,value) SELECT 'bytes',CAST(COALESCE(SUM(bytes),0) AS TEXT) FROM rows");
            if (names.has("fts")) next.run("INSERT INTO fts(fts) VALUES('integrity-check')");
            if (names.has("mcp_fts")) next.run("INSERT INTO mcp_fts(mcp_fts) VALUES('integrity-check')");
          } else {
            for (const aux of candidateAuxiliaryTables) {
              if (names.has(aux)) copyRows(old, next, aux, new Map());
            }
          }
        }).immediate();
        const integrity = next.query("PRAGMA integrity_check").values();
        if (canonicalJSON(integrity) !== '[["ok"]]' || next.query("PRAGMA freelist_count").values()[0]?.[0] !== 0) return unavailable();
      } finally { next.close(); }
    } finally { old.close(); }
    assertPurgeSidecarUnchanged(source);
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      const stat = lstatSync(seed + suffix, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || (suffix !== "-shm" && stat.size !== 0))) return unavailable();
    }
    chmodSync(seed, 0o600);
    const fd = openSync(seed, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(seed, result);
    fsyncDirectory(stage);
    return result;
  } catch (error) {
    if (error instanceof PurgeSidecarSchema || error instanceof PurgeSidecarMetadata) throw error;
    return unavailable();
  }
  finally { rmSync(scratch, { recursive: true, force: true }); }
}
