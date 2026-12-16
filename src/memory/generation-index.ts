import { immediate, withReadWait } from "./read-deadline.ts";
import { createPublicPruneReplayCache, type PublicPruneProjection } from "./public-prune-inputs.ts";
import { readPublicPruneView, readPublicPruneViewForActivation } from "./public-prune-view.ts";
import { SHARDED_SCHEMA, SHARDED_V2_SCHEMA } from "./shard.ts";
import { readShardLegacySnapshot } from "./shard-bridge.ts";
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { canonicalJSON, hashJSON, fsyncDirectory, readProfileJSON, selectorRevision, writeProfileJSON, type BoundProfile, generationDescriptor, readSelector, validateVaultLinkRow, type VaultLink, rebindPublicPruneProfile } from "./generation.ts";
import { checkedEntry, completeLines, legacyEntries, legacyHead, inspectLegacySnapshot, type LegacySegmentInspector, readLegacySnapshot, SegmentReader, SegmentReadBudgetError, type LegacyCheckpoint, type LegacySegment } from "./bridge.ts";
import { reducePruneRows, validatePruneRow, type PrunePlan, type PruneRow, type PruneSnapshot, type PruneSourceRow, type PruneStorePort } from "./prune.ts";
import { PROMOTED_KINDS, type Entry } from "./store.ts";
import { InspectionBoundError, type InspectionBound } from "./inspection-bound.ts";
import { InspectionStreamError, readInspectionRow, visitInspectionFile, type InspectionLocation } from "./inspection-stream.ts";

const VAULT_READ_PAGE = 128;
const FOREIGN_TABLES = ["generation_foreign_inputs", "generation_foreign_rows", "generation_foreign_targets"] as const;
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const fail = (): never => { throw new Error("generation input unavailable or changed; person inspection required"); };
class PublicPruneViewChanged extends Error { constructor() { super("public prune view changed repeatedly; retry the read"); } }
export const GENERATION_TABLES = ["generation_vault_links", "generation_rows", "generation_prunes", "generation_targets", "generation_segments", "generation_state"] as const;
export interface GenerationIndexOptions {
  profile: BoundProfile; db: Database; now: () => number;
  apply: (line: string, source: string) => void;
  withMutation: <T>(work: () => T) => T;
  afterIndex?: () => void;
  beforeCuratedWrite?: (targets: readonly string[]) => void;
  limits?: readonly LegacyCheckpoint[]; commit?: string;
}
/** Pure deadline summary shared by migration and prune: no live index or host TTL is a proof. */
export function explicitExpirySnapshot(rows: readonly PruneSourceRow[]): PruneSnapshot["expiries"] {
  const ops = rows.filter(source => source.row.op !== "note" && source.row.op !== "goal").sort((a, b) => a.row.at.localeCompare(b.row.at) || a.row.id.localeCompare(b.row.id));
  const demotes = new Map<string, Entry>(), settles = new Map<string, Entry>();
  const forgotten = new Set(ops.flatMap(({ row }) => row.op === "forget" ? [row.target] : []));
  for (const source of ops) {
    const op = source.row;
    if (op.op === "demote") demotes.set(op.target, op);
    if (op.op === "settle") {
      const realms = [...(source.own === true ? [true] : []), ...((source.legacy ?? source.own !== true) ? [false] : [])];
      for (const own of realms) { const task = `${own}:${op.target}`; if (!settles.has(task)) settles.set(task, op); }
    }
  }
  return rows.flatMap(({ row, own }) => {
    if (row.op !== "note" || forgotten.has(row.id)) return [];
    const demote = demotes.get(row.id);
    if (row.tier !== "short" && !demote) return [];
    const settled = row.task ? settles.get(`${own === true}:${row.task}`) : undefined;
    // A held decision/contract/fail waits for promotion, not expiry, unless explicitly demoted or dated.
    if (row.tier === "short" && !demote && !row.expires && settled && PROMOTED_KINDS.includes(row.kind)) return [];
    const basis = demote ?? (row.expires ? row : settled);
    const expiredAt = basis?.op === "note" ? basis.expires : basis && "by" in basis ? basis.by : undefined;
    if (!basis || !expiredAt || !Number.isFinite(Date.parse(expiredAt)) || new Date(expiredAt).toISOString() !== expiredAt) return [];
    return [{ targetId: row.id, basisId: basis.id, expiredAt }];
  });
}

/** Exact source-presence reducer shared by indexing and migration proof validation. */
type GenerationPresence = Omit<PruneSourceRow, "row">;
/** Full identity is checked by the caller; placement/origin reduction stays single-sourced. */
function coalesceGenerationPresence(prior: GenerationPresence | undefined, row: { op: Entry["op"]; tier?: string }, source: { source: string; local: boolean }): GenerationPresence {
  const local = source.local || row.op === "settle" || row.op === "note" && row.tier === "short";
  const publicWitness = !local && source.source !== "legacy-local";
  const own = source.source === "generation";
  return { placement: local && (!prior || prior.placement === "local") ? "local" : "synced",
    publicWitness: !!prior?.publicWitness || publicWitness,
    own: prior ? row.op === "note" ? prior.own === true && own : prior.own === true || own : own,
    legacy: !!prior?.legacy || !own };
}
export function coalesceGenerationSource(prior: PruneSourceRow | undefined, row: Entry, source: { source: string; local: boolean }): PruneSourceRow {
  if (prior && canonicalJSON(prior.row) !== canonicalJSON(row)) return fail();
  return { row, ...coalesceGenerationPresence(prior, row, source) };
}

function decodeInspectionEntry(bytes: Buffer, context: { source: string; path: string; local: boolean }, generation: string): Entry | undefined {
  if (!bytes.length) return undefined;
  const line = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (!line.trim()) { if (context.source === "generation") fail(); return undefined; }
  const parsed: unknown = JSON.parse(line);
  const op = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as { op?: unknown }).op : undefined;
  if (context.source === "generation" && op === "prune") {
    const row = validatePruneRow(parsed, generation, context.local ? "local" : "synced");
    if (context.path !== `${context.local ? "local" : "log"}/${row.machine}.jsonl`) fail();
    return undefined;
  }
  if (context.source === "generation" && op === "vault_link") {
    const row = validateVaultLinkRow(parsed, generation, context.local ? "local" : "synced");
    if (context.path !== `local/${row.machine}.jsonl`) fail();
    return undefined;
  }
  return checkedEntry(parsed);
}

const INSPECTION_SOURCE_FILES = 20_000;
/** Bound checkpoint metadata before materializing it; ordinary refresh/recovery keeps its existing query. */
function sourceMetadataRows<T>(db: Database, sql: string, inspection: boolean): T[] {
  const rows = db.query(sql + (inspection ? " LIMIT ?" : "")).all(...(inspection ? [INSPECTION_SOURCE_FILES + 1] : [])) as T[];
  if (inspection && rows.length > INSPECTION_SOURCE_FILES) throw new InspectionBoundError({ kind: "source-files", limit: INSPECTION_SOURCE_FILES, observed: rows.length });
  return rows;
}

/** Generation-owned derived state. Legacy files are inputs, never opened as a MemoryStore. */
export class GenerationIndex {
  readonly profile: BoundProfile;
  pruned = new Set<string>();
  private readonly reader = new SegmentReader();
  private fullCapture = false;
  private firstRefresh = true;
  private retainedTail = false;
  private replayProvenance = false;
  private foreignStamp?: string;
  private foreignCache?: { set: string; load: () => PublicPruneProjection };
  constructor(private readonly options: GenerationIndexOptions) {
    this.profile = options.profile;
    const db = options.db;
    const run = (sql: string) => withReadWait(db, () => db.run(sql));
    run("CREATE TABLE IF NOT EXISTS generation_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    if (this.profile.foreignPruneFormat) {
      run("CREATE TABLE IF NOT EXISTS generation_foreign_inputs (id TEXT PRIMARY KEY)");
      run("CREATE TABLE IF NOT EXISTS generation_foreign_rows (id TEXT PRIMARY KEY, hash TEXT NOT NULL)");
      run("CREATE TABLE IF NOT EXISTS generation_foreign_targets (id TEXT PRIMARY KEY)");
      // #466: a stored stamp is the proof that the three tables below came from this view, so a reopen replays nothing.
      // A missing stamp (an index written before it existed) still rebuilds once when the view holds a realm for it.
      this.foreignStamp = this.persistedForeignStamp();
      // #470: with no realm in the active view and empty foreign tables, applyForeign writes nothing (and so never a stamp),
      // so a replay equals the incremental refresh; replaying anyway rebuilt the whole index on every open. An unreadable
      // view still falls back to rebuild().
      this.replayProvenance = this.foreignStamp === undefined && this.foreignReplayNeeded(); // persistent SQLite never supplies foreign membership by itself
    }
    run("CREATE TABLE IF NOT EXISTS generation_rows (id TEXT PRIMARY KEY, line TEXT NOT NULL, local INTEGER NOT NULL, public INTEGER NOT NULL, own INTEGER NOT NULL, legacy INTEGER NOT NULL)");
    if (!(db.query("PRAGMA table_info(generation_rows)").all() as { name: string }[]).some(row => row.name === "legacy")) { run("ALTER TABLE generation_rows ADD COLUMN legacy INTEGER NOT NULL DEFAULT 0"); this.replayProvenance = true; }
    run("CREATE TABLE IF NOT EXISTS generation_vault_links (id TEXT PRIMARY KEY, target TEXT NOT NULL, row_hash TEXT NOT NULL, project TEXT NOT NULL, path TEXT NOT NULL, at TEXT NOT NULL)");
    run("CREATE TABLE IF NOT EXISTS generation_prunes (id TEXT PRIMARY KEY, line TEXT NOT NULL, local INTEGER NOT NULL)");
    run("CREATE TABLE IF NOT EXISTS generation_targets (id TEXT PRIMARY KEY)");
    run("CREATE TABLE IF NOT EXISTS generation_segments (source TEXT NOT NULL, path TEXT NOT NULL, offset INTEGER NOT NULL, hash TEXT NOT NULL, commit_id TEXT, stamp TEXT, PRIMARY KEY(source,path))");
    if (!(db.query("PRAGMA table_info(generation_segments)").all() as { name: string }[]).some(row => row.name === "stamp")) run("ALTER TABLE generation_segments ADD COLUMN stamp TEXT");
  }
  private ownSegments(reader: SegmentReader = this.reader, full = this.fullCapture, inspect?: LegacySegmentInspector): LegacySegment[] {
    const prior = sourceMetadataRows<LegacyCheckpoint & { stamp: string | null }>(this.options.db, "SELECT source,path,offset,hash,commit_id,stamp FROM generation_segments WHERE source='generation'", !!inspect);
    return ["log", "local"].flatMap(folder => {
      const dir = join(this.profile.dir, folder);
      if (lstatSync(dir).isSymbolicLink() || !lstatSync(dir).isDirectory()) return fail();
      return reader.listFiles(dir).filter(name => name.endsWith(".jsonl")).map(name => {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.jsonl$/.test(name)) return fail();
        const path = `${folder}/${name}`, checkpoint = prior.find(row => row.path === path);
        const priorCheckpoint = checkpoint ? { ...checkpoint, stamp: checkpoint.stamp ?? undefined } : undefined;
        const context = { source: "generation", path, local: folder === "local" };
        if (inspect) return inspect(join(dir, name), context, priorCheckpoint);
        const data = reader.read(join(dir, name), priorCheckpoint, full);
        return { ...data, ...context };
      });
    });
  }
  /** Authoring handles cannot read or append a partially resumed split; migration index bootstraps use captured limits. */
  private shardFrontier(readOnly = false): string | undefined {
    if (!this.profile.sharded || this.options.limits !== undefined) return undefined;
    for (let attempt = 0; attempt < (readOnly ? 1 : 6); attempt++) {
      if (!readOnly) rebindPublicPruneProfile(this.profile);
      const value = readProfileJSON(join(this.profile.home, "shards.json")) as { schema?: unknown; phase?: unknown; generation?: unknown; selectorRevision?: unknown } | undefined;
      if (selectorRevision(this.profile.home) !== this.profile.selectorRevision) { if (this.profile.foreignPruneFormat) continue; return fail(); }
      if (!value || value.schema !== (this.profile.publicationFormat ? "agent-mem.shards/v3" : this.profile.foreignPruneFormat ? SHARDED_V2_SCHEMA : SHARDED_SCHEMA) || value.phase !== "active" || value.generation !== this.profile.generation || value.selectorRevision !== this.profile.selectorRevision) return fail();
      return hashJSON(value);
    }
    return fail();
  }
  private capture(reader: SegmentReader = this.reader, readOnly = false, inspect?: LegacySegmentInspector): { segments: LegacySegment[]; commit?: string } {
    const shardBefore = this.shardFrontier(readOnly), full = this.fullCapture || readOnly;
    const db = this.options.db;
    const previous = sourceMetadataRows<LegacyCheckpoint & { commit_id: string | null; stamp: string | null }>(db, "SELECT source,path,offset,hash,commit_id,stamp FROM generation_segments WHERE source != 'generation'", !!inspect);
    const initial = readProfileJSON(join(this.profile.dir, "migration-sources.json")) as { sources?: LegacyCheckpoint[]; legacyCommit?: string } | undefined;
    const bySource = new Map((initial?.sources ?? []).map(row => [`${row.source}:${row.path}`, row]));
    for (const { commit_id, stamp, ...row } of previous) bySource.set(`${row.source}:${row.path}`, { ...row, ...(stamp ? { stamp } : {}), ...(commit_id ? { commit: commit_id } : {}) });
    const checkpoints = [...bySource.values()];
    const persisted = new Set(previous.map(row => `${row.source}:${row.path}`));
    const completeFrontier = checkpoints.every(row => persisted.has(`${row.source}:${row.path}`));
    const indexedCommit = (db.query("SELECT value FROM generation_state WHERE key='legacyCommit'").get() as { value: string } | null)?.value;
    const prior = indexedCommit ?? initial?.legacyCommit;
    const legacyHome = this.profile.legacyHome ?? this.profile.home;
    const generation = this.profile.sharded ? undefined : this.profile.generation;
    const commit = this.options.commit ?? (generation ? legacyHead(legacyHome, generation, readOnly ? reader.sourceByteLimit : undefined, readOnly ? reader.sourceFileLimit : undefined) : undefined);
    // ponytail: read-only inspection accepts the indexed archived frontier only, without an ancestry walk.
    // Reopen after ordinary refresh, or add a bounded read-only ancestry witness to support a newer frontier.
    if (readOnly && (commit !== indexedCommit || checkpoints.some(row => row.source === "legacy-main" && row.commit !== commit))) return fail();
    const legacyOptions = { checkpoints, ...(this.options.limits ? { limits: this.options.limits } : {}),
      reader, incremental: !full && !this.options.limits && completeFrontier };
    const generationOptions = { ...legacyOptions, ...(generation ? { generation } : {}), ...(commit ? { commit } : {}),
      ...(generation && prior ? { previousCommit: prior } : {}) };
    const legacy = this.profile.sharded ? readShardLegacySnapshot(this.profile, legacyOptions, inspect)
      : inspect ? inspectLegacySnapshot(legacyHome, generationOptions, inspect) : readLegacySnapshot(legacyHome, generationOptions);
    const own = this.ownSegments(reader, full, inspect);
    for (const old of sourceMetadataRows<{ path: string; offset: number; hash: string }>(db, "SELECT path,offset,hash FROM generation_segments WHERE source='generation'", !!inspect)) {
      const segment = own.find(s => s.path === old.path);
      if (!segment || segment.offset < old.offset) fail();
    }
    if (this.shardFrontier(readOnly) !== shardBefore) { if (this.profile.foreignPruneFormat) throw new PublicPruneViewChanged(); return fail(); }
    return { segments: [...legacy, ...own], ...(commit ? { commit } : {}) };
  }
  private index(captured: { segments: LegacySegment[]; commit?: string }): void {
    const db = this.options.db, touched = new Set<string>();
    let pruneInserted = false;
    for (const segment of captured.segments) {
      const consumed = (db.query("SELECT offset FROM generation_segments WHERE source=? AND path=?").get(segment.source, segment.path) as { offset: number } | null)?.offset ?? 0;
      if ((segment.start ?? 0) > consumed) return fail();
      for (const line of segment.bytes.subarray(Math.max(0, consumed - (segment.start ?? 0))).toString("utf8").split("\n").filter(Boolean)) {
        let parsed: unknown;
        try { parsed = JSON.parse(line); } catch { if (segment.source === "generation") return fail(); this.recordSkipped(segment); continue; }
        if (segment.source === "generation" && parsed && typeof parsed === "object" && (parsed as { op?: string }).op === "prune") {
          const row = validatePruneRow(parsed, this.profile.generation, segment.local ? "local" : "synced");
          if (segment.path !== `${segment.local ? "local" : "log"}/${row.machine}.jsonl`) fail();
          if (db.query("INSERT OR IGNORE INTO generation_prunes VALUES (?,?,?)").run(row.id, canonicalJSON(row), Number(segment.local)).changes > 0) pruneInserted = true;
          continue;
        }
        if (segment.source === "generation" && parsed && typeof parsed === "object" && (parsed as { op?: string }).op === "vault_link") {
          const row = validateVaultLinkRow(parsed, this.profile.generation, segment.local ? "local" : "synced");
          if (segment.path !== `local/${row.machine}.jsonl`) fail();
          db.query("INSERT OR IGNORE INTO generation_vault_links VALUES (?,?,?,?,?,?)").run(row.id, row.target, row.rowHash, row.project, row.path, row.at);
          continue;
        }
        const bytes = Buffer.from(line + "\n");
        const row = legacyEntries([{ ...segment, bytes, offset: bytes.length, hash: digest(bytes) }], { strict: segment.source === "generation", onMalformed: () => this.recordSkipped(segment) })[0];
        if (!row) continue;
        const canonical = canonicalJSON(row), old = db.query("SELECT line,local,public,own,legacy FROM generation_rows WHERE id=?").get(row.id) as { line: string; local: number; public: number; own: number; legacy: number } | null;
        if (old && old.line !== canonical) fail();
        this.options.apply(line, segment.path);
        const presence = coalesceGenerationSource(old ? { row, placement: old.local ? "local" : "synced", publicWitness: !!old.public, own: !!old.own, legacy: !!old.legacy } : undefined, row, segment);
        db.query("INSERT INTO generation_rows VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET local=MIN(local,excluded.local), public=MAX(public,excluded.public), own=excluded.own, legacy=excluded.legacy")
          .run(row.id, canonical, Number(presence.placement === "local"), Number(presence.publicWitness), Number(presence.own), Number(presence.legacy));
        touched.add(row.id);
      }
      db.query("INSERT INTO generation_segments VALUES (?,?,?,?,?,?) ON CONFLICT(source,path) DO UPDATE SET offset=excluded.offset,hash=excluded.hash,commit_id=excluded.commit_id,stamp=excluded.stamp")
        .run(segment.source, segment.path, segment.offset, segment.hash, segment.commit ?? null, segment.stamp ?? null);
    }
    if (captured.commit) db.query("INSERT INTO generation_state VALUES ('legacyCommit',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(captured.commit);
    // #466: the reduction can only move when a prune row arrived or a row it names as target or basis arrived, and
    // the committed proof only needs re-proving when its stamp moved or an arrived row is one it names. Otherwise
    // both are skipped: nothing they derive from changed, so the tables stay exactly where rebuild() would put them.
    const mentioned = pruneInserted ? undefined : this.pruneMentionedIds();
    const reductionMoved = mentioned === undefined || [...touched].some(id => mentioned.has(id));
    const resolved: { set: string | undefined } = { set: undefined };
    const foreignSatisfied = this.foreignBatchSatisfied([...touched], resolved);
    // The target table holds the reduction and the proof's own targets together, so whatever re-proves the proof
    // also re-materializes the reduction: a moved stamp would otherwise leave the previous proof's targets behind.
    const recompute = reductionMoved || !foreignSatisfied;
    if (recompute) {
      const snapshot = this.snapshot(false);
      const prunes = (db.query("SELECT line,local FROM generation_prunes ORDER BY id").all() as { line: string; local: number }[]).map(row => ({ row: JSON.parse(row.line), placement: row.local ? "local" as const : "synced" as const }));
      const reduced = reducePruneRows(prunes, snapshot, this.profile.generation!);
      db.run("DELETE FROM generation_targets");
      for (const id of [...reduced.targets].sort()) db.query("INSERT INTO generation_targets VALUES (?)").run(id);
    }
    // Called on every batch, not only a recomputing one: the proof's files are the evidence a refusal rests on, so
    // a deleted or altered one must still refuse an append that changes nothing. With an equal stamp this is the
    // cached load() check plus one targets SELECT, the same work an unchanged refresh already pays.
    this.applyForeign(!foreignSatisfied, resolved);
    this.pruned = new Set((db.query("SELECT id FROM generation_targets").all() as {id:string}[]).map(row => row.id));
  }
  /**
   * Ids a stored prune row names as a target or as that target's basis: the only ids an arriving row can move the
   * reduction with, because reducePruneRows reads nothing else about a row. Undefined when the prune table is large
   * enough that parsing it costs more than the recompute it would save.
   */
  private pruneMentionedIds(): Set<string> | undefined {
    const lines = this.options.db.query("SELECT line FROM generation_prunes ORDER BY id LIMIT 1025").all() as { line: string }[];
    if (lines.length > 1024) return undefined;
    const ids = new Set<string>();
    for (const { line } of lines) for (const target of (JSON.parse(line) as PruneRow).targets) { ids.add(target.id); ids.add(target.basis.id); }
    return ids;
  }
  /** True only when the committed proof already covers this batch, so re-proving every row would prove nothing new. */
  private foreignBatchSatisfied(touched: readonly string[], resolved: { set: string | undefined }): boolean {
    if (!this.profile.foreignPruneFormat) return true;
    resolved.set = this.foreignSet();
    if (resolved.set !== this.foreignStamp) return false;
    // A large batch is rare and costs more to mark than to re-prove; the bounded form keeps every call's work flat.
    if (touched.length > 64) return false;
    if (!touched.length) return true;
    const marks = touched.map(() => "?").join(",");
    const hit = this.options.db.query(`SELECT 1 AS n FROM generation_foreign_rows WHERE id IN (${marks}) UNION SELECT 1 FROM generation_foreign_targets WHERE id IN (${marks}) LIMIT 1`).get(...touched, ...touched);
    return !hit;
  }
  /** This shard's realm entry in the active public prune view, or undefined when the view holds none. */
  private foreignSet(): string | undefined {
    const profile = this.profile;
    if (!profile.pruneInputSetHash || !profile.generation || !profile.sharded) return fail();
    const view = (this.options.limits !== undefined ? readPublicPruneViewForActivation : readPublicPruneView)(profile.home, profile.pruneInputSetHash, profile.generation);
    return view.realms[profile.shardUser ? "user" : `project:${profile.shardKey}`];
  }
  /** The stamp a previous index proved, so a reopen needs no replay; absent on an index written before it existed. */
  private persistedForeignStamp(): string | undefined {
    return (this.options.db.query("SELECT value FROM generation_state WHERE key='foreignStamp'").get() as { value: string } | null)?.value;
  }
  /** #470: an unstamped index needs a foreign replay unless the view holds no realm for it and it holds no foreign rows. */
  private foreignReplayNeeded(): boolean {
    try { if (this.foreignSet() !== undefined) return true; } catch { return true; }
    const db = this.options.db;
    return FOREIGN_TABLES.some(table => db.query(`SELECT 1 AS n FROM ${table} LIMIT 1`).get() !== null);
  }
  private applyForeign(validateRows = false, resolved?: { set: string | undefined }): void {
    if (!this.profile.foreignPruneFormat) return;
    const profile = this.profile, db = this.options.db, generation = profile.generation;
    if (!profile.pruneInputSetHash || !generation || !profile.sharded) return fail();
    const applied = resolved ? resolved.set : this.foreignSet();
    if (applied === undefined) {
      if ((db.query("SELECT COUNT(*) AS n FROM generation_foreign_inputs").get() as {n:number}).n) return fail();
      return;
    }
    const set: string = applied;
    if (!this.foreignCache || this.foreignCache.set !== set) this.foreignCache = { set, load: createPublicPruneReplayCache({ dir: profile.dir,
      realm: profile.shardUser ? { scope: "user" } : { scope: "project", key: profile.shardKey! }, receivingGeneration: generation, inputSetHash: set, ...(profile.publicationFormat ? {publicationFormat:profile.publicationFormat} : {}) }) };
    const proof = this.foreignCache.load();
    if (validateRows || this.foreignStamp !== set) for (const item of db.query("SELECT id,line FROM generation_rows").all() as {id:string;line:string}[]) {
      const expected = proof.rowHashes.get(item.id); if (expected && hashJSON(JSON.parse(item.line)) !== expected) return fail();
    }
    if (validateRows || this.foreignStamp !== set) {
    for (const table of FOREIGN_TABLES) db.run(`DELETE FROM ${table}`);
    for (const id of proof.inputs) db.query("INSERT INTO generation_foreign_inputs VALUES (?)").run(id);
    for (const [id, hash] of proof.rowHashes) db.query("INSERT INTO generation_foreign_rows VALUES (?,?)").run(id, hash);
    for (const id of proof.targets) db.query("INSERT INTO generation_foreign_targets VALUES (?)").run(id);
    this.foreignStamp = set;
    // #466: written by rebuild() and by every incremental write alike, so both leave the same generation_state rows.
    db.query("INSERT INTO generation_state VALUES ('foreignStamp',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(set);
    }
    const current = new Set((db.query("SELECT id FROM generation_targets").all() as {id:string}[]).map(row => row.id));
    for (const id of proof.targets) if (!current.has(id)) db.query("INSERT INTO generation_targets VALUES (?)").run(id);
  }
  /** An unchanged frontier still re-proves the committed foreign inputs; only the table rewrite waits for a moved stamp. */
  private refreshForeign(): void {
    immediate(this.options.db, () => this.applyForeign(false, { set: this.foreignSet() }));
  }
  private recordSkipped(segment: LegacySegment): void {
    this.options.db.query("INSERT INTO generation_state VALUES (?,'1') ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT)").run(`skipped:${segment.source}:${segment.path}`);
  }
  /** Read-only diagnostics of opened retained inputs, not unrouteable pre-split global rows or prune proof state. */
  recallDiagnostics(): { malformed: number; incomplete: boolean } { return { malformed: this.skippedRows(), incomplete: this.retainedTail }; }
  skippedRows(): number {
    return (this.options.db.query("SELECT COALESCE(SUM(CAST(value AS INTEGER)),0) AS n FROM generation_state WHERE key LIKE 'skipped:%'").get() as { n: number }).n;
  }
  private frontier(): string {
    const db = this.options.db;
    return db.transaction(() => canonicalJSON({
      segments: db.query("SELECT * FROM generation_segments ORDER BY source,path").all(),
      state: db.query("SELECT * FROM generation_state ORDER BY key").all(),
    })).deferred();
  }
  refresh(attempt = 0, reader: SegmentReader = this.reader): void {
    if (this.replayProvenance) { this.rebuild(0, reader); return; }
    const before = this.frontier(), db = this.options.db;
    let input: ReturnType<GenerationIndex["capture"]>;
    try { input = this.capture(reader); }
    catch (error) { if (attempt < 5 && (error instanceof PublicPruneViewChanged || this.frontier() !== before)) return this.refresh(attempt + 1, reader); throw error; }
    if (this.frontier() !== before) { if (attempt < 5) return this.refresh(attempt + 1, reader); return fail(); }
    const known = db.query("SELECT source,path,offset,hash,commit_id,stamp FROM generation_segments").all() as { source: string; path: string; offset: number; hash: string; commit_id: string | null; stamp: string | null }[];
    const currentCommit = (db.query("SELECT value FROM generation_state WHERE key='legacyCommit'").get() as { value: string } | null)?.value;
    const unchanged = known.length === input.segments.length && currentCommit === input.commit && input.segments.every(segment => known.some(row => row.source === segment.source && row.path === segment.path && row.offset === segment.offset && row.hash === segment.hash && row.commit_id === (segment.commit ?? null) && row.stamp === (segment.stamp ?? null)));
    if (unchanged) {
      if (this.profile.foreignPruneFormat) this.refreshForeign();
      this.retainedTail = input.segments.some(segment => segment.tailBytes > 0);
      this.pruned = new Set((db.query("SELECT id FROM generation_targets").all() as { id: string }[]).map(row => row.id));
      // A first writable open can seed an older index. Avoid probing again on every page.
      if (this.firstRefresh) this.options.afterIndex?.();
      this.firstRefresh = false;
      return;
    }
    // Keep the commit observable at the transaction boundary for traceCatchUp.
    const applied = withReadWait(db, () => {
      const committed = db.transaction(() => { if (this.frontier() !== before) return false; this.index(input); return true; }).immediate();
      return committed;
    });
    if (!applied) { if (attempt < 5) return this.refresh(attempt + 1, reader); return fail(); }
    this.retainedTail = input.segments.some(segment => segment.tailBytes > 0);
    this.firstRefresh = false;
    this.options.afterIndex?.();
  }
  rebuild(attempt = 0, reader: SegmentReader = this.reader): void {
    const before = this.frontier();
    let input: ReturnType<GenerationIndex["capture"]>;
    try { this.fullCapture = true; input = this.capture(reader); }
    catch (error) { this.fullCapture = false; if (attempt < 5 && (error instanceof PublicPruneViewChanged || this.frontier() !== before)) return this.rebuild(attempt + 1, reader); throw error; }
    finally { this.fullCapture = false; }
    const committed = immediate(this.options.db, () => {
      if (this.frontier() !== before) return false;
      for (const table of ["entries", "ops", "edges", "goals", "segments", "heads", "unsettled_tasks", ...GENERATION_TABLES, ...(this.profile.foreignPruneFormat ? FOREIGN_TABLES : [])]) this.options.db.run(`DELETE FROM ${table}`);
      // The stamp described the tables just deleted, so the rebuild below proves them again instead of trusting it.
      this.foreignStamp = undefined;
      this.index(input); return true;
    });
    if (!committed) { if (attempt < 5) return this.rebuild(attempt + 1, reader); return fail(); }
    this.replayProvenance = false;
    this.retainedTail = input.segments.some(segment => segment.tailBytes > 0);
    this.firstRefresh = false;
    this.options.afterIndex?.();
  }
  /** Inspect canonical outbound sources without refreshing/rebinding the derived index.
   * The returned check must run before the caller declares the whole opened-target inspection complete.
   * Physical sources are streamed with no total byte/I/O or physical-row ceiling; canonical outbound rows
   * are capped per target. Named single-row, retained-identity and metadata guards bound memory.
   * A fresh final source capture rechecks every prefix/full hash after policy callbacks.
   */
  inspectOutboundRows(visit: (row: Record<string, unknown>) => void, limits: { maxBytes: number; maxRows: number }): () => void {
    const unavailable = (budget = false, bound?: InspectionBound): never => {
      throw Object.assign(new Error("outbound generation input unavailable"), { code: budget ? "input-bound" : "input-unavailable", ...(bound ? { bound } : {}) });
    };
    // maxBytes bounds metadata only; physical source bodies have no aggregate byte/I/O ceiling.
    if (!Number.isSafeInteger(limits.maxBytes) || limits.maxBytes < 0 || limits.maxBytes > 8 * 1024 * 1024
      || !Number.isSafeInteger(limits.maxRows) || limits.maxRows < 0 || limits.maxRows > 20_000) return unavailable();
    if (this.profile.kind !== "generation" || !this.profile.generation || this.options.limits !== undefined) return unavailable();
    const profile = canonicalJSON(this.profile);
    const stamp = (file: string): string | undefined => {
      const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!stat) return undefined;
      if (!stat.isFile() || stat.isSymbolicLink()) return fail();
      return canonicalJSON([String(stat.dev), String(stat.ino), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)]);
    };
    const epoch = (): string => {
      if (canonicalJSON(this.profile) !== profile) return fail();
      const selected = readSelector(this.profile.home);
      if (selected.revision !== this.profile.selectorRevision || !this.profile.sharded && (selected.selector?.kind !== "generation" || selected.selector.generation !== this.profile.generation)) return fail();
      const shards = this.shardFrontier(true);
      if (!this.profile.sharded && readProfileJSON(join(this.profile.home, "shards.json")) !== undefined) return fail();
      if (canonicalJSON(readProfileJSON(join(this.profile.dir, "generation.json"))) !== canonicalJSON(generationDescriptor(this.profile.generation!))) return fail();
      const paths = [join(this.profile.home, "profile.json"), join(this.profile.home, "shards.json"), join(this.profile.dir, "generation.json"),
        join(this.profile.dir, "migration-sources.json"), join(this.profile.dir, "project.json"), join(this.profile.legacyHome ?? this.profile.home, "machine.json"),
        ...(this.profile.legacyMainHome ? [join(this.profile.legacyMainHome, "machine.json")] : [])];
      return canonicalJSON({ shards, metadata: [...new Set(paths)].map(file => {
        const before = stamp(file), value = readProfileJSON(file);
        if (stamp(file) !== before) return fail();
        return [file, before, hashJSON(value ?? null)];
      }) });
    };
    const protectedRead = <T>(read: () => T): T => {
      try { return read(); } catch (error) {
        if (error instanceof SegmentReadBudgetError || error instanceof InspectionBoundError) return unavailable(true, error.bound);
        if (error instanceof InspectionStreamError) return unavailable(error.code === "input-bound", error.bound);
        return unavailable();
      }
    };
    const before = protectedRead(epoch);
    type Source = { file: string; stamp: string };
    type Identity = { hash: string; presence: GenerationPresence; source: Source; location: InspectionLocation };
    const identities = new Map<string, Identity>(), files = new Map<string, Source>();
    // ponytail: retain bounded identity metadata, not row bodies; larger histories need a bounded proof format.
    const maxIdentities = 65_536, maxSourceFiles = INSPECTION_SOURCE_FILES;
    let selected = 0;
    const outbound = (presence?: GenerationPresence) => presence?.placement === "synced" && (presence.own || presence.legacy) ? 1 : 0;
    const capture = (collect: boolean) => {
      if (epoch() !== before) return fail();
      const reader = new SegmentReader(Infinity, { maxSourceBytes: limits.maxBytes, maxRows: maxSourceFiles });
      const inspect: LegacySegmentInspector = (file, context, prior) => {
        const source = files.get(file) ?? { file, stamp: "" };
        const data = visitInspectionFile(file, prior ? [prior] : [], (bytes, location) => {
          if (!collect) return;
          const row = decodeInspectionEntry(bytes, context, this.profile.generation!); if (!row) return;
          const hash = hashJSON(row), previous = identities.get(row.id);
          if (previous && previous.hash !== hash) return fail();
          if (!previous && identities.size >= maxIdentities) throw new InspectionBoundError({ kind: "retained-identities", limit: maxIdentities, observed: identities.size + 1 });
          const presence = coalesceGenerationPresence(previous?.presence, row, context);
          selected += outbound(presence) - outbound(previous?.presence);
          if (selected > limits.maxRows) throw new InspectionBoundError({ kind: "rows", limit: limits.maxRows, observed: selected });
          identities.set(row.id, { hash, presence, source: previous?.source ?? source, location: previous?.location ?? location });
        });
        if (source.stamp && source.stamp !== data.stamp) return fail();
        source.stamp = data.stamp; files.set(file, source);
        return { ...context, ...data, bytes: Buffer.alloc(0) };
      };
      const input = this.capture(reader, true, inspect);
      if (input.segments.some(segment => segment.tailBytes !== 0) || epoch() !== before) return fail();
      return canonicalJSON({ commit: input.commit, segments: input.segments.map(({ bytes: _bytes, ...segment }) => segment) });
    };
    const captured = protectedRead(() => capture(true));
    for (const [id, source] of [...identities].filter(([, value]) => outbound(value.presence)).sort(([left], [right]) => left.localeCompare(right))) {
      let row: Entry;
      try {
        row = protectedRead(() => checkedEntry(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          readInspectionRow(source.source.file, source.location, source.source.stamp)))));
      } catch (error) {
        // A visitor may append through another writer. Preserve the final-check API without retaining stale row bodies.
        identities.clear(); files.clear();
        return () => { throw error; };
      }
      if (row.id !== id || hashJSON(row) !== source.hash) {
        identities.clear(); files.clear();
        return () => unavailable();
      }
      visit(row as unknown as Record<string, unknown>);
    }
    identities.clear(); // Final revalidation needs source proofs only, not canonical row identities across overlays.
    return () => { protectedRead(() => { if (capture(false) !== captured) return fail(); }); };
  }

  vaultWitnesses(ids: readonly string[]): Map<string, string> {
    const witnesses = new Map<string, string>();
    const read = this.options.db.query("SELECT id,line FROM generation_rows WHERE id IN (SELECT value FROM json_each(?))");
    for (let start = 0; start < ids.length; start += VAULT_READ_PAGE) {
      const rows = read.all(JSON.stringify(ids.slice(start, start + VAULT_READ_PAGE))) as { id: string; line: string }[];
      for (const row of rows) witnesses.set(row.id, hashJSON(JSON.parse(row.line)));
    }
    return witnesses;
  }

  vaultLinks(project: string): VaultLink[] {
    return this.options.db.transaction(() => {
      const result: VaultLink[] = [];
      let afterId = "";
      const read = this.options.db.query(`SELECT l.id,l.target,l.row_hash AS rowHash,l.project,l.path,l.at,r.line
        FROM generation_vault_links l JOIN generation_rows r ON r.id=l.target
        WHERE l.project=? AND l.id>? ORDER BY l.id LIMIT ?`);
      for (;;) {
        const rows = read.all(project, afterId, VAULT_READ_PAGE) as (VaultLink & { line: string })[];
        for (const { line, ...link } of rows) {
          const note = JSON.parse(line) as Entry;
          if (note.op === "note" && note.project === link.project && hashJSON(note) === link.rowHash) result.push(link);
        }
        if (rows.length < VAULT_READ_PAGE) return result.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
        afterId = rows[rows.length - 1]!.id;
      }
    }).deferred();
  }
  authoredNote(id: string): Entry | undefined {
    const found = this.options.db.query("SELECT line FROM generation_rows WHERE id=? AND own=1").get(id) as { line: string } | null;
    return found ? JSON.parse(found.line) as Entry : undefined;
  }
  own(id: string): boolean { return !!(this.options.db.query("SELECT own FROM generation_rows WHERE id=?").get(id) as { own: number } | null)?.own; }
  snapshot(refresh = true): PruneSnapshot {
    if (refresh) this.refresh();
    return this.options.db.transaction(() => {
      const rows = (this.options.db.query("SELECT line,local,public,own,legacy FROM generation_rows ORDER BY id").all() as { line: string; local: number; public: number; own: number; legacy: number }[]).map(r => ({ row: JSON.parse(r.line) as Entry, placement: r.local ? "local" as const : "synced" as const, publicWitness: !!r.public, own: !!r.own, legacy: !!r.legacy }));
      const pruned = (this.options.db.query("SELECT id FROM generation_targets ORDER BY id").all() as { id: string }[]).map(row => row.id);
      return { rows, expiries: explicitExpirySnapshot(rows), pruned, durablePruneIds: (this.options.db.query("SELECT id FROM generation_prunes ORDER BY id").all() as { id: string }[]).map(r => r.id) };
    }).deferred();
  }
  port(machine: string): PruneStorePort {
    return { generation: this.profile.generation!, machine, now: this.options.now,
      selectorRevision: () => selectorRevision(this.profile.home), snapshot: () => this.snapshot(),
      withMutation: work => this.options.withMutation(work), refresh: () => this.refresh(),
      persistPrunePlan: plan => this.persistPlan(plan), appendPrune: (row, line, seal) => this.append(row, line, seal) };
  }
  private pendingPath(local: boolean, machine: string): string { return join(this.profile.dir, "prune-plans", `pending-${local ? "local" : "log"}-${machine}.json`); }
  /** Every ordinary writer must refuse to append unrelated JSON after a prune crash tail. */
  assertAppendable(local: boolean, machine: string): void {
    this.shardFrontier();
    if (readProfileJSON(this.pendingPath(local, machine)) !== undefined) fail();
    const file = join(this.profile.dir, local ? "local" : "log", `${machine}.jsonl`);
    if (!existsSync(file)) return;
    if (lstatSync(file).isSymbolicLink() || !lstatSync(file).isFile()) fail();
    const bytes = readFileSync(file);
    if (bytes.length && bytes.at(-1) !== 10) fail();
  }
  private persistPlan(plan: PrunePlan): void {
    const dir = join(this.profile.dir, "prune-plans");
    if (existsSync(dir) && (lstatSync(dir).isSymbolicLink() || !lstatSync(dir).isDirectory())) fail();
    mkdirSync(dir, { mode: 0o700, recursive: true });
    fsyncDirectory(this.profile.dir);
    const file = join(dir, `${plan.seal}.json`), existing = readProfileJSON(file);
    if (existing && canonicalJSON(existing) !== canonicalJSON(plan)) fail();
    if (!existing) writeProfileJSON(file, plan);
  }
  private append(row: PruneRow, line: string, seal: string): "written" | "already-durable" {
    const plan = readProfileJSON(join(this.profile.dir, "prune-plans", `${seal}.json`)) as PrunePlan | undefined;
    if (!plan?.rows.some(item => canonicalJSON(item.payload) === canonicalJSON(row)) || line !== canonicalJSON(row) + "\n") return fail();
    this.refresh();
    const already = this.snapshot(false).durablePruneIds?.includes(row.id);
    const path = join(this.profile.dir, row.placement === "local" ? "local" : "log", `${row.machine}.jsonl`);
    const fd = openSync(path, constants.O_RDWR | (already ? 0 : constants.O_CREAT) | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    try {
      const data = readFileSync(fd), tail = data.subarray(data.lastIndexOf(10) + 1), bytes = Buffer.from(line);
      const pending = this.pendingPath(row.placement === "local", row.machine);
      const prior = readProfileJSON(pending) as { schema?: string; seal?: string; rowId?: string; lineHash?: string; offset?: number; prefixHash?: string } | undefined;
      if (prior) {
        if (prior.schema !== "agent-mem.prune-append/v1" || prior.seal !== seal || prior.rowId !== row.id || prior.lineHash !== digest(bytes)
          || !Number.isSafeInteger(prior.offset) || prior.offset! < 0 || prior.offset! > data.length || digest(data.subarray(0, prior.offset)) !== prior.prefixHash) return fail();
        if (already ? !data.subarray(prior.offset, prior.offset! + bytes.length).equals(bytes) : prior.offset !== data.length - tail.length) return fail();
      } else if (!already) {
        if (tail.length) return fail();
        writeProfileJSON(pending, { schema: "agent-mem.prune-append/v1", seal, rowId: row.id, lineHash: digest(bytes), offset: data.length, prefixHash: digest(data) });
      }
      if (already) {
        const complete = data.subarray(0, data.lastIndexOf(10) + 1).toString("utf8").split("\n").filter(Boolean);
        if (!complete.some(value => canonicalJSON(JSON.parse(value)) === canonicalJSON(row))) return fail();
      } else {
        if (!bytes.subarray(0, tail.length).equals(tail)) return fail();
        this.options.beforeCuratedWrite?.(row.targets.map(target => target.id));
        let offset = tail.length;
        while (offset < bytes.length) { const wrote = writeSync(fd, bytes, offset, bytes.length - offset); if (wrote <= 0) fail(); offset += wrote; }
      }
      // A parsed complete line is not proof of fsync. Resume must cross this fence too.
      fsyncSync(fd);
      fsyncDirectory(join(this.profile.dir, row.placement === "local" ? "local" : "log"));
      if (readProfileJSON(pending) !== undefined) { unlinkSync(pending); fsyncDirectory(join(this.profile.dir, "prune-plans")); }
    } finally { closeSync(fd); }
    this.refresh();
    return already ? "already-durable" : "written";
  }
}
