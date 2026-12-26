import { boundWal, closeWal, truncateWal } from "./sqlite-wal.ts";
import { captureEventWeightSql, rankedScoreSql, rankedScoreSqlDetails, DEFAULT_RANKING_WEIGHTS, type RankingWeights, type ScoreFactors } from "./search-score.ts";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { CaptureRow } from "./capture.ts";

/**
 * #13 R5: full-text search over the curated tier with SQLite FTS5 and BM25, replacing substring matching where the
 * platform's sqlite has FTS5 (verified in bun:sqlite on Bun 1.4.2, macOS and Linux). The index lives in its own
 * its versioned search file beside the memory logs: `index.db`'s table set is part of the shared-v1 golden contract and must not
 * gain tables, and the sync .gitignore already keeps every other file machine-local. `search.db` is derived only
 * from curated rows: every add is idempotent by entry id, and a store rebuild, a prune, a lock or any count drift
 * forces a full resync, so the incremental index equals a rebuild.
 *
 * The copy is a DERIVED cache: a locked or failing search file never fails or stalls a curated write — the apply
 * path marks the copy stale and the next search resyncs it. Its busy timeout is zero: derived writes fail fast and
 * degrade, never queue behind another process's lock (R2's 150 ms hook budget includes the write path).
 */

/** Bumped when the docs table's shape changes: an older copy is dropped and rebuilt from the curated rows. */
const SEARCH_SCHEMA = "3";

/** Separate cache files let older and newer releases share a home without rebuilding each other's FTS tables. */
export function searchFileName(generation?: string): string {
  return generation === undefined ? `search-s${SEARCH_SCHEMA}.db` : `search-${generation}-s${SEARCH_SCHEMA}.db`;
}

let probe: boolean | undefined;
/** One runtime probe; the answer is cached for the process. */
export function fts5Available(): boolean {
  if (probe !== undefined) return probe;
  try {
    const db = new Database(":memory:");
    try {
      db.run("CREATE VIRTUAL TABLE probe USING fts5(body)");
      db.run("INSERT INTO probe (body) VALUES ('availability')");
      db.query("SELECT bm25(probe) AS rank FROM probe WHERE probe MATCH 'availability'").get();
      probe = true;
    } finally { db.close(); }
  } catch { probe = false; }
  return probe;
}

/** Tests force the fallback path; `undefined` restores the real probe. Not for host use. */
export function setFts5AvailableForTest(value: boolean | undefined): void {
  probe = value;
}

const KOREAN_PARTICLES = ["에는", "에서", "으로", "에게", "한테", "처럼", "보다", "까지", "부터", "마다", "조차", "마저", "이나", "이랑", "하고", "은", "는", "이", "가", "을", "를", "에", "로", "와", "과", "도", "만", "의", "랑", "나", "라"];

/** Keep at least two characters after removing a common Korean suffix. */
export function stripKoreanParticle(term: string): string {
  const particle = KOREAN_PARTICLES.find(p => term.endsWith(p) && term.length - p.length >= 2);
  return particle ? term.slice(0, -particle.length) : term;
}

/** The original term plus a common-particle-stripped Korean alternative. */
function queryVariants(term: string): string[] {
  const bare = /[가-힣]/u.test(term) ? stripKoreanParticle(term) : term;
  return bare === term ? [term] : [term, bare];
}

/**
 * A free-text query as a safe FTS5 MATCH string: unicode61-ish terms (the index tokenizer's alphabet), each a
 * quoted PREFIX term (`"word" *` — inflections and Korean particles like 메모리/메모리를 match), quoted so query
 * punctuation can never become MATCH syntax, joined with OR so natural multi-word queries rank partial matches
 * instead of requiring every word like the substring filter did (the P0 recall gap).
 */
export function ftsTerms(q: string): string {
  const terms = [...new Set(q.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [])].slice(0, 32);
  const variants = [...new Set(terms.flatMap(queryVariants))].slice(0, 64);
  return variants.map((t) => `"${t.replaceAll('"', '""')}" *`).join(" OR ");
}

const joinHangul = (text: string): string => text.replace(/(?<=[가-힣])[ \t]+(?=[가-힣])/gu, "");
const hangulShadow = (text: string): string => (joinHangul(text).match(/[가-힣]+/gu) ?? []).join(" ");
const BODY_RANK = "bm25(docs, 1.0, 0.0)";
const COMPOUND_RANK = "bm25(docs, 1.0, 4.0)";

/** The ordinary body lexicon stays separate from the joined Hangul spans. */
function curatedMatch(query: string, includeCompounds = true): { match: string; rank: string } {
  const terms = ftsTerms(query);
  const trimmed = query.trim();
  const compound = includeCompounds && /^[가-힣]+(?:[ \t]+[가-힣]+)*$/u.test(trimmed) ? joinHangul(trimmed) : "";
  return {
    match: !terms ? "" : `body : (${terms})${compound.length >= 3 ? ` OR hangul : "${compound}" *` : ""}`,
    rank: compound.length >= 3 ? COMPOUND_RANK : BODY_RANK,
  };
}

export interface CuratedDoc { id: string; at: string; project: string; tier: string; scope: string; body: string }
export interface RankedRef { ref: string; project: string; tier: string; at: string; rank: number }

export class SearchIndex {
  readonly available: boolean;
  private readonly db?: Database;
  /** A write that failed (a locked or failing derived file): the next search resyncs, never the curated writer. */
  private stale = false;

  constructor(file: string) {
    if (!fts5Available()) { this.available = false; return; }
    try {
      const db = new Database(file, { create: true });
      db.run("PRAGMA busy_timeout = 0"); // derived: fail fast and mark stale; a curated write never waits on this file
      db.run("PRAGMA journal_mode = WAL");
      boundWal(db);
      db.run("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      if ((db.query("SELECT value FROM meta WHERE key = 'schema'").get() as { value: string } | null)?.value !== SEARCH_SCHEMA) {
        db.run("DROP TABLE IF EXISTS docs");
        db.run("DROP TABLE IF EXISTS refs");
        db.run("DELETE FROM meta");
        db.query("INSERT INTO meta (key, value) VALUES ('schema', ?)").run(SEARCH_SCHEMA);
      }
      db.run("CREATE VIRTUAL TABLE IF NOT EXISTS docs USING fts5(body, hangul, ref UNINDEXED, project UNINDEXED, tier UNINDEXED, at UNINDEXED, scope UNINDEXED)");
      // FTS5 has no unique constraint: refs remembers what is indexed, so a repeated or rebuilt row is never doubled.
      db.run("CREATE TABLE IF NOT EXISTS refs (ref TEXT PRIMARY KEY)");
      if (file !== ":memory:") try { chmodSync(file, 0o600); } catch { /* best effort */ }
      this.db = db;
      this.available = true;
    } catch { this.available = false; }
  }

  private meta(key: string): string | undefined {
    return (this.db!.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null)?.value;
  }

  /** Called from the curated store's apply path, after the entry row committed. Idempotent by entry id. Never throws. */
  addCurated(doc: CuratedDoc): void {
    const db = this.db;
    if (!db) return;
    try {
      db.transaction(() => {
        // bun:sqlite's run().changes is not reliable for an ignored insert inside a transaction (the FTS triggers
        // confuse it), so idempotency is a plain lookup, never the statement's change count.
        if (db.query("SELECT 1 FROM refs WHERE ref = ?").get(doc.id)) return;
        db.query("INSERT INTO refs (ref) VALUES (?)").run(doc.id);
        db.query("INSERT INTO docs (body, hangul, ref, project, tier, at, scope) VALUES (?, ?, ?, ?, ?, ?, ?)").run(doc.body, hangulShadow(doc.body), doc.id, doc.project, doc.tier, doc.at, doc.scope);
        db.query("INSERT INTO meta (key, value) VALUES ('curated', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1").run();
      }).immediate();
    } catch { this.markDirty(); } // the FTS copy degrades, the curated write stands
  }

  /** A curated prune removed rows the FTS copy cannot subtract incrementally: the next search resyncs instead. */
  markDirty(): void {
    this.stale = true;
    try { this.db?.query("INSERT INTO meta (key, value) VALUES ('dirty', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run(); } catch { /* the in-memory flag is enough for this process */ }
  }

  /** True when the FTS copy no longer mirrors the curated rows (a prune, a crashed apply, a lock or a rebuilt index). */
  needsResync(curatedCount: number): boolean {
    if (!this.db) return false;
    if (this.stale) return true;
    try { return this.meta("dirty") === "1" || Number(this.meta("curated") ?? "0") !== curatedCount; }
    catch { return true; }
  }

  /** Rebuild the FTS copy from the curated rows; the caller scans them. */
  resync(load: () => Iterable<CuratedDoc>): void {
    const db = this.db;
    if (!db) return;
    try {
      db.transaction(() => {
        db.run("DELETE FROM docs");
        db.run("DELETE FROM refs");
        let n = 0;
        for (const doc of load()) {
          db.query("INSERT INTO refs (ref) VALUES (?)").run(doc.id);
          db.query("INSERT INTO docs (body, hangul, ref, project, tier, at, scope) VALUES (?, ?, ?, ?, ?, ?, ?)").run(doc.body, hangulShadow(doc.body), doc.id, doc.project, doc.tier, doc.at, doc.scope);
          n++;
        }
        db.query("INSERT INTO meta (key, value) VALUES ('curated', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(n));
        db.query("DELETE FROM meta WHERE key = 'dirty'").run();
      }).immediate();
      this.stale = false;
      truncateWal(db); // #687: a full resync rewrote every row; the connection stays open, so its busy_timeout is restored
    } catch { this.stale = true; }
  }

  /** The store drops and re-reads every curated row: the FTS copy starts over and the apply path refills it. */
  reset(): void {
    const db = this.db;
    if (!db) return;
    try {
      db.transaction(() => {
        db.run("DELETE FROM docs");
        db.run("DELETE FROM refs");
        db.run("DELETE FROM meta WHERE key != 'schema'");
      }).immediate();
      this.stale = false;
    } catch { this.stale = true; }
  }

  /**
   * Best BM25 first (rank is negative: smaller wins). `project` filters inside the MATCH (its own rows plus shared
   * ones), so a busy sibling project can never starve a project's LIMIT. Visibility stays with the caller.
   */
  query(q: string, limit: number, project?: string | readonly string[], offset = 0): RankedRef[] {
    if (!this.db) return [];
    const { match, rank } = curatedMatch(q);
    if (!match) return [];
    const where = project ? "docs MATCH ? AND (project IN (SELECT value FROM json_each(?)) OR scope = 'shared')" : "docs MATCH ?";
    const bind = project ? [match, JSON.stringify(typeof project === "string" ? [project] : project)] : [match];
    return this.db.query(`SELECT ref, project, tier, at, ${rank} AS rank FROM docs WHERE ${where} ORDER BY rank, ref LIMIT ? OFFSET ?`).all(...bind, limit, offset) as RankedRef[];
  }

  /** Matching identities in chronological keyset pages; raw-corpus BM25 never selects a private-policy window. */
  candidates(q: string, window: ReadWindow): ReadRef[] {
    if (!this.db) return [];
    const { match } = curatedMatch(q); if (!match) return [];
    const { columns, where, bind } = readWindowSql(window, "ref");
    where.push("docs MATCH ?"); bind.push(match);
    return (this.db.query(`SELECT ${columns} FROM docs WHERE ${where.join(" AND ")} ORDER BY candidate_position, candidate_id LIMIT ?`)
      .all(...bind, window.limit) as { candidate_id: string; at: string; candidate_position: number }[]).map(readRef);
  }

  close(): void { if (this.db) closeWal(this.db); this.db?.close(); }
}

/** Only a whole dotted release opts into a second ordering key. Never interpolate query text into SQL or FTS. */
function releasePattern(query: string): RegExp | undefined {
  const version = /^v?((?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2})$/i.exec(query.trim())?.[1];
  if (!version) return;
  return new RegExp(String.raw`(?<![\p{L}\p{N}_]|[0-9]\.)v?${version.replaceAll(".", "[.]")}(?![\p{L}\p{N}_]|\.[0-9]|[-+][a-z0-9])`, "iu");
}
type ScreenedHit<T> = { value: T; score: number; scoreDetails?: ScoreFactors; exact?: boolean };

/** Screened query-local corpus in SQLite-owned TEMP storage, removed even when the process exits. */
export class ScreenedSearchIndex<T> {
  readonly available = fts5Available();
  private readonly db: Database;
  private closed = false;
  private batches = 0;

  private readonly release?: RegExp;
  private readonly literalColumn: string;
  private readonly literalOrder: string;

  constructor(private readonly weights: RankingWeights = DEFAULT_RANKING_WEIGHTS, exactVersion?: string) {
    this.release = exactVersion === undefined ? undefined : releasePattern(exactVersion);
    this.literalColumn = this.release ? ", ref IN (SELECT ref FROM release_hits) AS literal" : "";
    this.literalOrder = this.release ? "literal DESC, " : "";
    let db: Database | undefined;
    try {
      db = new Database(":memory:");
      // SQLite owns the anonymous TEMP files; no named plaintext cache survives a killed MCP child.
      if ((db.query("SELECT sqlite_compileoption_used('TEMP_STORE=3') AS memoryOnly").get() as { memoryOnly: number }).memoryOnly) throw Error("disk-backed search unavailable");
      db.run("PRAGMA temp_store = FILE");
      if (this.release) db.run("CREATE TEMP TABLE release_hits (ref TEXT PRIMARY KEY) WITHOUT ROWID");
      db.run(this.available
        ? "CREATE VIRTUAL TABLE temp.docs USING fts5(body, hangul, ref UNINDEXED, tier UNINDEXED, at UNINDEXED, payload UNINDEXED, expires UNINDEXED, event UNINDEXED, session UNINDEXED)"
        : "CREATE TEMP TABLE docs (body TEXT, hangul TEXT, ref TEXT, tier TEXT, at TEXT, payload TEXT, expires REAL, event TEXT, session TEXT)");
      db.run("PRAGMA temp.cache_size = -2048");
      // A platform spill minimum can exceed cache_size (macOS: 20,000 pages).
      // Spill at the cache target so dirty TEMP pages cannot accumulate behind that minimum.
      db.run("PRAGMA temp.cache_spill = 1");
      this.db = db;
    } catch (error) { db?.close(); throw error; }
  }

  append(rows: readonly { body: string; ref: string; tier: string; at: string; value: T; expiresAt?: string | null; event?: string; session?: string }[]): void {
    const insert = this.db.query("INSERT INTO docs (body, hangul, ref, tier, at, payload, expires, event, session) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const literal = this.release && this.db.query("INSERT OR IGNORE INTO release_hits (ref) VALUES (?)");
    if (!this.batches) this.db.run("BEGIN");
    for (const row of rows) {
      const deadline = row.expiresAt == null ? null : Date.parse(row.expiresAt);
      if (this.release?.test(row.body)) literal!.run(row.ref);
      // Invalid deadlines fail closed; this sentinel predates every representable Date.
      insert.run(row.body, this.available && row.tier !== "capture" ? hangulShadow(row.body) : "", row.ref, row.tier, row.at, JSON.stringify(row.value), deadline !== null && !Number.isFinite(deadline) ? Number.MIN_SAFE_INTEGER : deadline, row.event ?? null, row.session ?? null);
    }
    // ponytail: cap private TEMP transactions at 32 batches of 256. Revisit with
    // paired latency and spill measurements if row sizes or page limits change.
    if (++this.batches === 32) this.finish();
  }

  /** Flush a successful scan before ranking. On failure close() discards pending writes. */
  finish(): void {
    if (!this.batches) return;
    this.db.run("COMMIT");
    this.batches = 0;
  }

  best(query: string, limit: number, now: number, useFts = this.available, explain = false): ScreenedHit<T>[] {
    const { match, rank } = curatedMatch(query);
    if (useFts && !match) return [];
    const score = rankedScoreSql(useFts ? rank : "-1.0", this.weights);
    const instant = new Date(now).toISOString();
    const where = "WHERE (expires IS NULL OR expires > ?)" + (useFts ? " AND docs MATCH ?" : "");
    const factors = explain ? rankedScoreSqlDetails(useFts ? rank : "-1.0", useFts, this.weights) : undefined;
    const columns = factors ? `, ${factors.rawBm25Rank} AS rawBm25Rank, ${factors.tierFactor} AS tierFactor, ${factors.recencyFactor} AS recencyFactor` : "";
    const statement = this.db.query(`SELECT payload, ${score} AS score${columns}${this.literalColumn} FROM docs ${where} ORDER BY ${this.literalOrder}score DESC, ref LIMIT ?`);
    const rows = (explain ? statement.all(instant, instant, now, ...(useFts ? [match] : []), limit)
      : statement.all(instant, now, ...(useFts ? [match] : []), limit)) as { payload: string; score: number; literal?: number; rawBm25Rank?: number | null; tierFactor?: number | null; recencyFactor?: number | null }[];
    return rows.map(row => {
      const hit: ScreenedHit<T> = { value: JSON.parse(row.payload) as T, score: row.score };
      if (row.literal) hit.exact = true;
      if (explain) hit.scoreDetails = { rawBm25Rank: row.rawBm25Rank ?? null, tierFactor: row.tierFactor ?? null, recencyFactor: row.recencyFactor ?? null, finalScore: row.score, matchMode: useFts ? "fts5" : "substring" };
      return hit;
    });
  }

  /** Weighted capture-only fill after the caller fixes the legacy noncapture slots. The caller has already screened every row before append. */
  bestCaptureGroups(query: string, limit: number, now: number, useFts = this.available, explain = false): ScreenedHit<T>[] {
    const { match, rank } = curatedMatch(query, false);
    if (!Number.isSafeInteger(limit) || limit < 1 || useFts && !match) return [];
    const instant = new Date(now).toISOString(), score = rankedScoreSql(useFts ? rank : "-1.0", this.weights);
    const weight = captureEventWeightSql("event", this.weights);
    const factors = explain ? rankedScoreSqlDetails(useFts ? rank : "-1.0", useFts, this.weights) : undefined;
    const columns = factors ? `, ${factors.rawBm25Rank} AS rawBm25Rank, ${factors.tierFactor} AS tierFactor, ${factors.recencyFactor} AS recencyFactor` : "";
    const where = "WHERE tier = 'capture' AND (expires IS NULL OR expires > ?)" + (useFts ? " AND docs MATCH ?" : "");
    const selected: ScreenedHit<T>[] = [], groups = new Set<string>();
    // Sort once in SQLite-owned TEMP storage, then stream past duplicate sessions without growing JS pages or re-sorting OFFSET windows.
    const statement = this.db.query(`SELECT payload, ref, event, session, ${score} AS score${columns}${this.literalColumn} FROM docs ${where} ORDER BY ${this.literalOrder}score * ${weight} DESC, ref`);
    const orderedArgs = [instant, ...(explain ? [instant] : []), now, ...(useFts ? [match] : [])];
    for (const row of statement.iterate(...orderedArgs) as Iterable<{ payload: string; ref: string; event: string | null; session: string | null; score: number; literal?: number; rawBm25Rank?: number | null; tierFactor?: number | null; recencyFactor?: number | null }>) {
      const session = typeof row.session === "string" && /^[a-f0-9]{16}$/.test(row.session) ? row.session : undefined;
      const group = session ? `session:${session}` : `row:${row.ref}`;
      if (groups.has(group)) continue;
      groups.add(group);
      const hit: ScreenedHit<T> = { value: JSON.parse(row.payload) as T, score: row.score };
      if (row.literal) hit.exact = true;
      if (explain) hit.scoreDetails = { rawBm25Rank: row.rawBm25Rank ?? null, tierFactor: row.tierFactor ?? null, recencyFactor: row.recencyFactor ?? null, finalScore: row.score, matchMode: useFts ? "fts5" : "substring" };
      selected.push(hit);
      if (selected.length === limit) break;
    }
    return selected;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

interface RawCaptureRow { id: number; at: string; project: string; agent: string; event: string; tool: string | null; paths: string; status: string | null; excerpt: string; session?: string | null; subagent?: number | null }
export interface CaptureSearchOptions { weightEvents?: boolean; onePerSession?: boolean; now?: number }

/**
 * The capture leg of #13 search: BM25 over the excerpts of one capture shard (`machine/<id>` of a project shard,
 * #15 T1). Empty when FTS5 or the shard is absent; a contended or corrupted shard degrades recall, never the search.
 * Rows older than `notBefore` (an ISO time) are left out; the store passes the shard's retention cutoff, so an expired
 * row is not recalled before a later append evicts it.
 */
export function captureSearch(dir: string, q: string, limit: number, notBefore?: string, options: CaptureSearchOptions = {}): { row: CaptureRow; rank: number }[] {
  return captureSearchWindows(dir, q, limit, notBefore, undefined, options);
}

/**
 * #1104: the same search with a second, later cutoff for tool and other hook events; authored rows (Record, Recap, Compact)
 * keep `notBefore`. `deadline` is a display read's: it caps the lock wait, and contention then throws. Not exported by src/index.ts: the host `captureSearch` signature is unchanged.
 */
export function captureSearchWindows(dir: string, q: string, limit: number, notBefore: string | undefined, toolNotBefore: string | undefined, options: CaptureSearchOptions & { waitMs?: number; deadline?: number; weights?: RankingWeights } = {}): { row: CaptureRow; rank: number }[] {
  const match = ftsTerms(q);
  if (!match || !Number.isSafeInteger(limit) || limit < 1 || !fts5Available() || !existsSync(join(dir, "capture.db"))) return [];
  const weightEvents = options.weightEvents !== false, onePerSession = options.onePerSession ?? weightEvents;
  const eventWeight = captureEventWeightSql("r.event", options.weights);
  const weightedOrder = `bm25(fts) * ${eventWeight}, r.id`;
  const selected: { row: CaptureRow; rank: number }[] = [], groups = new Set<string>();
  let db: Database | undefined;
  try {
    db = new Database(join(dir, "capture.db"), { readonly: true });
    // As remainingReadMs, spelled out because the ablation harness copies this module without read-deadline.ts.
    const waitMs = options.waitMs ?? 3000, left = options.deadline === undefined ? waitMs : Math.max(0, Math.min(waitMs, Math.floor(options.deadline - performance.now())));
    db.run(`PRAGMA busy_timeout = ${left}`);
    if (!db.query("SELECT 1 FROM sqlite_master WHERE name = 'fts' AND type = 'table'").get()) return [];
    // Filter first, then sort once. In the grouped path the first row of each session is
    // its best complete-score match, so stopping at limit cannot hide a better unread row.
    const matchWhere = (notBefore === undefined ? "fts MATCH ?" : "fts MATCH ? AND r.at >= ?")
      + (toolNotBefore === undefined ? "" : " AND (r.event IN ('Record', 'Recap', 'Compact') OR r.at >= ?)");
    const args: (string | number)[] = [match, ...(notBefore === undefined ? [] : [notBefore]), ...(toolNotBefore === undefined ? [] : [toolNotBefore])];
    const order = onePerSession
      ? `${rankedScoreSql("bm25(fts)", options.weights)} * ${weightEvents ? eventWeight : "1.0"} DESC, r.id`
      : weightEvents ? weightedOrder : "rank";
    // The capture tier is an existing score input, projected only for the shared SQL recipe.
    const sql = `SELECT r.*, ${onePerSession ? "'capture' AS tier, " : ""}bm25(fts) AS rank FROM fts JOIN rows r ON r.id = fts.rowid WHERE ${matchWhere} ORDER BY ${order}${onePerSession ? "" : " LIMIT ?"}`;
    args.push(onePerSession ? new Date(options.now ?? Date.now()).toISOString() : limit);
    const statement = db.query(sql);
    const rows = (onePerSession ? statement.iterate(...args) : statement.all(...args)) as Iterable<RawCaptureRow & { rank: number }>;
    for (const r of rows) {
      const session = typeof r.session === "string" && /^[a-f0-9]{16}$/.test(r.session) ? r.session : undefined;
      if (onePerSession && session) {
        if (groups.has(session)) continue;
        groups.add(session);
      }
      const row: CaptureRow = { id: r.id, at: r.at, project: r.project, agent: r.agent, event: r.event, tool: r.tool, paths: JSON.parse(r.paths) as string[], status: r.status, excerpt: r.excerpt,
        // #173 attribution, mirrored from capture-input.ts captureAttribution (this module stays import-light for the ablation harness).
        ...(session ? { session } : {}), ...(r.subagent === 1 ? { subagent: true as const } : {}) };
      selected.push({ row, rank: r.rank });
      if (selected.length === limit) break;
    }
    return selected;
  } catch (error) {
    // A display read names contention (`read_busy`) instead of answering without its capture rows.
    if (options.deadline !== undefined && /^SQLITE_(BUSY|LOCKED)/.test(String((error as { code?: unknown } | null)?.code ?? ""))) throw error;
    return [];
  }
  finally { db?.close(); }
}

/** Internal keyset pages: bounds apply to row bodies, never to the total corpus. */
export interface ReadWindow {
  project: string;
  /** #27: every key the page covers; `project` alone when absent. */
  projects?: readonly string[];
  limit: number;
  since?: string;
  anchor?: string;
  /** Break equal-time ties inside the page, before its LIMIT can exclude the requested row. */
  anchorId?: string;
  prefix?: string;
  id?: string;
  /** One note kind only: the brief's preference slot must not page past newer notes of other kinds to find its rows. */
  kind?: string;
  /** Exhaustive screened scans need stable identity order, not a chronological relevance window. */
  order?: "id";
  after?: { position: number; id: string };
}
export interface ReadRef { id: string; at: string; position: number }
/** Fixed column names supplied by the three derived stores; all caller values remain SQL parameters. */
export function readWindowSql(window: ReadWindow, id: "id" | "ref", identity: "text" | "integer" = "text") {
  if (!Number.isSafeInteger(window.limit) || window.limit < 1 || window.limit > 256) throw new Error("invalid read page limit");
  const bind: (string | number)[] = [];
  let position = "-julianday(at)";
  if (window.order === "id") position = identity === "integer" ? id : "0";
  else if (window.anchor) {
    position = "abs(julianday(at) - julianday(?))";
    if (window.anchorId) {
      position = `CASE WHEN ${id} = ? THEN -1 ELSE ${position} END`;
      bind.push(window.anchorId);
    }
    bind.push(window.anchor);
  }
  const columns = `CAST(${id} AS TEXT) AS candidate_id, at, ${position} AS candidate_position`;
  const where = ["project IN (SELECT value FROM json_each(?))"]; bind.push(JSON.stringify(window.projects ?? [window.project]));
  if (window.since) { where.push("julianday(at) >= julianday(?)"); bind.push(window.since); }
  if (window.id !== undefined) { where.push(`${id} = ?`); bind.push(window.id); }
  if (window.prefix !== undefined) { where.push(`substr(${id}, 1, length(?)) = ?`); bind.push(window.prefix, window.prefix); }
  if (window.kind !== undefined) { where.push("kind = ?"); bind.push(window.kind); }
  if (window.after && window.order === "id") { where.push(`${id} > ?`); bind.push(window.after.id); }
  else if (window.after) {
    where.push("(candidate_position > ? OR (candidate_position = ? AND candidate_id > ?))");
    bind.push(window.after.position, window.after.position, window.after.id);
  }
  return { columns, where, bind };
}
export const readRef = (row: { candidate_id: string; at: string; candidate_position: number }): ReadRef => ({ id: row.candidate_id, at: row.at, position: row.candidate_position });
