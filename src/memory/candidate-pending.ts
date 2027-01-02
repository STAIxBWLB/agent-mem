import { createHash } from "node:crypto";
import { constants, Database } from "bun:sqlite";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { candidateLifecycle, readSettingValues } from "./settings-file.ts";
import { aliasLogFailure, aliasLogPath, foldAliases, parseAliases } from "./aliases.ts";
import { recordTextHash } from "./capture-input.ts";
import { realPath } from "./platform.ts";

/**
 * F7 (agent-mem#40): SessionStart reads the bounded settings file and the sidecar without loading the
 * candidate store, creating a database, pruning or stamping rows. The brief never counts as showing a candidate.
 * Pending and accepting rows without that stamp stay protected at every age and count.
 */
export { CANDIDATE_AGE_MS, CANDIDATE_SHOWN_GRACE_MS, CANDIDATE_DUE_MS } from "./settings-file.ts";
const DAY_MS = 86400_000;

// Carry the window through report spreads without adding a JSON field or rereading the file during rendering.
const dueWindow = Symbol("candidate due days");
const defaults = candidateLifecycle(new Map());
export function candidateDueWindow(summary: object): string {
  const days = dueWindow in summary && typeof summary[dueWindow] === "number" ? summary[dueWindow] : defaults.dueMs / DAY_MS;
  return `${days} day${days === 1 ? "" : "s"}`;
}

export interface PendingSummary {
  [dueWindow]?: number;
  /** Candidates waiting for the person (status pending or an interrupted accepting). */
  count: number;
  /** Whole days until the soonest of them can expire, counting an unshown one as shown now (so at least the grace period). 0 when it may go today. Null with nothing pending. */
  oldestExpiresInDays: number | null;
  /** Legacy field name: how many are within the configured warning window of age expiry (an unshown one is protected beyond it, shown or not it is flagged so the person acts). */
  dueWithin7Days: number;
  /** How many were never shown. */
  unshown: number;
}
export const EMPTY_PENDING: PendingSummary = { count: 0, oldestExpiresInDays: null, dueWithin7Days: 0, unshown: 0 };

type FileMark = { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint } | null | "other";
const mark = (path: string): FileMark => {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  return stat.isFile() ? { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs } : "other";
};
const sameMark = (a: FileMark, b: FileMark) => a === b || typeof a === "object" && typeof b === "object" && a !== null && b !== null
  && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
/** A `-shm`'s contents and times belong to whoever holds or left it: a recovery it runs may change both, and so may the read marks - this read maps the index read-only only where the open creates the shared-memory node, so a store of this process that already mapped the file is shared writable and its read marks move as any WAL reader's do, size and inode unchanged either way. Its device, inode and size are the read's to compare. */
const sameShmMark = (a: FileMark, b: FileMark) => a === b || typeof a === "object" && typeof b === "object" && a !== null && b !== null
  && a.dev === b.dev && a.ino === b.ino && a.size === b.size;
function sidecarEvidence(file: string): { db: FileMark; wal: FileMark; shm: FileMark; journal: FileMark } {
  return { db: mark(file), wal: mark(file + "-wal"), shm: mark(file + "-shm"), journal: mark(file + "-journal") };
}

/**
 * #1026 / #723: read the sidecar without creating, deleting, truncating or resizing any file in the memory home, and without
 * temporary files. Decided from lstat evidence:
 * - a `-journal` (hot rollback journal), a non-regular database or sidecar, or a zero-byte database beside a `-wal`: unavailable
 *   before any open, because a zero-page open deletes that log (measured on both platforms);
 * - no `-wal` frames (checkpointed, or an empty log left behind): an `immutable=1` open, which creates nothing and takes no lock;
 * - a `-wal` with frames: one `mode=ro` open, plus one schema read at once (see below), in one of two hands:
 *   - no `-shm` (or an empty one): no connection can be attached to this home, so the read takes SQLite's lock-free `unix-none`
 *     VFS in exclusive locking mode and builds the WAL index in heap memory, never opening, growing or truncating a `-shm`. It
 *     marks the log persistent (`SQLITE_FCNTL_PERSIST_WAL`, a nonzero result is unavailable), because on Linux closing the only
 *     connection to a log that holds no committed frame deletes that log (measured, #723 #1);
 *   - a non-empty `-shm`: a connection has attached, or one left it behind, and it may be this process's own store. Closing any
 *     descriptor for the database in this process drops that store's POSIX record locks on Linux (measured, #723 #2), so the read
 *     takes the default unix VFS, which defers that close, and reads through the `-shm` with `readonly_shm=1`: SQLite maps that
 *     file read-only where it creates the shared-memory node itself, so a leftover index of any size is read as it stands instead
 *     of being rebuilt in place. Measured on a leftover `-shm` of 1, 16384, 32768 and 65536 bytes beside logs of one and two
 *     region counts, and on a crash copy whose index was larger than the log needs: same bytes, size and inode, correct count
 *     (#723). With no store of this process on that home the bytes come back unchanged too; a store of this process that already
 *     mapped the `-shm` is the case SQLite exempts, `readonly_shm` applying only to a node the open creates, so the reader maps
 *     the index read-only and writes nothing into it unless a connection in the same process already holds the index open, and
 *     then SQLite shares that connection's writable mapping and updates read marks as any WAL reader does, size and inode
 *     unchanged (measured on macOS: `aReadMark[1]` at offset 104 took the values 2, 3, 4 and 5 over three commit-and-read
 *     rounds; not measured on Linux). The read is not lock-free: a read transaction holds SQLite's SHARED lock on one `-shm` byte,
 *     the first WAL read-lock slot, for the length of the query, and a
 *     SHARED lock on the database until the connection closes, and never an exclusive one (measured on macOS with `F_GETLK` from a
 *     second process, #723). It does not wait out a writer either: beside one committing 4,000 frames with passive checkpoints,
 *     300 of these reads took at most 0.4 ms, and the ones a commit met came back unavailable on the post-read evidence; this
 *     function sets no deadline of its own on SQLite's read-lock retry either.
 *     A `-shm` that vanishes between the lstat and the open makes that open fail (`SQLITE_CANTOPEN`: this hand creates no `-shm`),
 *     which is unavailable, never a false zero.
 * The schema read is what keeps a log that a writer removes inside the read from being reopened: without it, the first WAL read
 * after the unlink recreates an empty `-wal` (and, through a `-shm`, a 32768-byte one), as measured on Linux (#723 #3).
 * Both forms take the evidence again after the query: a change to the database, `-wal` or `-journal` in dev, inode, size, mtime or
 * ctime, a change to the `-shm`'s dev, inode or size, or a sidecar that was absent and is now present, makes the read unavailable
 * instead of stale or torn. A `-shm`'s bytes and times may still move: another connection in this home (a reader's read marks, those
 * this read updates in the exempted case above included, or a recovery a writer runs) owns that file.
 * The directory is resolved through `realPath`, so a linked memory home reads like its target, and SQLITE_OPEN_NOFOLLOW guards
 * only the database name itself. Exported for the mid-read writer tests.
 */
export function readCandidates<T>(path: string, read: (db: Database) => T): { ok: true; value: T } | { ok: false } {
  let db: Database | undefined;
  try {
    const file = join(realPath(dirname(path)), basename(path));
    const before = sidecarEvidence(file);
    if (before.db === null || before.db === "other" || before.journal !== null || before.wal === "other" || before.shm === "other") return { ok: false };
    const frames = before.wal !== null && before.wal.size > 0n;
    // A zero-page database beside a log is the one state no open survives: SQLite deletes the -wal while it recovers.
    if (before.db.size === 0n && before.wal !== null) return { ok: false };
    const flags = constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI | constants.SQLITE_OPEN_NOFOLLOW;
    // SQLITE_OPEN_URI is required: without it Linux treats the URI as a path (SQLITE_CANTOPEN), which is how main fell back to the creating open.
    const shared = before.shm !== null && before.shm.size > 0n;
    // readonly_shm: the index is mapped read-only where the open creates the shared-memory node, so no open in this home rebuilds a leftover -shm whatever region count it holds; a node a store of this process already mapped stays shared writable, and its read marks move as any WAL reader's do.
    const hand = shared ? "?mode=ro&readonly_shm=1" : "?mode=ro&vfs=unix-none";
    db = new Database(pathToFileURL(file).href + (frames ? hand : "?immutable=1"), flags);
    if (frames && !shared) {
      db.run("PRAGMA locking_mode = EXCLUSIVE");
      // Closing the only connection to a log with no committed frame deletes that log on Linux (#723 #1, measured): PERSIST_WAL is what keeps it.
      if (db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 1) !== 0) return { ok: false };
    }
    if (frames) db.query("SELECT count(*) AS n FROM sqlite_master").get();
    const value = read(db);
    db.close(); db = undefined;
    const after = sidecarEvidence(file);
    if (!sameMark(before.db, after.db) || !sameMark(before.wal, after.wal) || !sameShmMark(before.shm, after.shm) || !sameMark(before.journal, after.journal)) return { ok: false };
    return { ok: true, value };
  } catch { return { ok: false }; }
  finally { try { db?.close(); } catch { /* nothing to close */ } }
}

/** The same project set covers a canonical writer and GC of an older physical shard. */
function holdProjects(base: string, key: string): string[] | null {
  const file = aliasLogPath(base);
  let text: string;
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return [key];
    if (stat.isSymbolicLink()) return null;
    if (!stat.isFile()) throw Object.assign(new Error("not a regular file"), { code: "EISDIR" });
    text = readFileSync(file, "utf8");
  } catch (error) { throw aliasLogFailure(base, error); }
  const aliases = foldAliases(parseAliases(text)), canonical = aliases.get(key) ?? key;
  return [canonical, ...[...aliases].filter(([, target]) => target === canonical).map(([alias]) => alias).sort()];
}

export type HoldTiming = ReturnType<typeof candidateLifecycle>;
type Binding = [session: string, at: string, textHash: string, until: number | null];
export type HoldSnapshot = { stamp: string; bindings: Binding[] };
export type HoldScope = { file: string; projects: string[]; stamp: string; absent: boolean };

/** Read marks in shared memory may move without a commit. Compare the same evidence as readCandidates. */
export function holdScope(base: string, key: string, timing: HoldTiming): HoldScope | null {
  try {
    const projects = holdProjects(base, key), file = join(base, "candidates.db");
    if (!projects) return null;
    const { db, wal, shm, journal } = sidecarEvidence(file);
    if (db === null && (wal || shm || journal)) return null;
    const shared = shm && shm !== "other" ? [shm.dev, shm.ino, shm.size] : shm;
    const stamp = createHash("sha256").update(JSON.stringify([projects, timing.ageMs, timing.graceMs, db, wal, shared, journal],
      (_, value) => typeof value === "bigint" ? String(value) : value)).digest("hex");
    return { file, projects, stamp, absent: db === null };
  } catch { return null; }
}

export function heldClause(held: ReadonlySet<number> | null) {
  if (held === null) return { where: "event != 'Record'", bindings: [] };
  if (!held.size) return null;
  return { where: "id NOT IN (SELECT value FROM json_each(?))", bindings: [JSON.stringify([...held])] };
}

/** Walk metadata so even a long run of unrelated projects yields to the hook deadline. */
export function pendingRecordHolds(base: string, key: string, timing: HoldTiming, deadline?: number,
  scope = holdScope(base, key, timing)): HoldSnapshot | null {
  if (!scope || (deadline !== undefined && performance.now() >= deadline)) return null;
  const { file, projects, stamp } = scope;
  if (scope.absent) return { stamp, bindings: [] };
  const result = readCandidates(file, db => {
    const shown = hasShownColumn(db);
    const rows = db.query<{ at: number; shown_at: number | null; payload: string | null }, [string]>(
      `SELECT at, ${shown ? "shown_at" : "NULL AS shown_at"},
        CASE WHEN status IN ('pending','accepting') AND project IN (SELECT value FROM json_each(?)) THEN payload END AS payload FROM candidates`);
    const bindings: Binding[] = [];
    let count = 0;
    for (const row of rows.iterate(JSON.stringify(projects))) {
      if (deadline !== undefined && performance.now() >= deadline) return null;
      if (row.payload === null) continue;
      if (deadline !== undefined && ++count > 5000) return null;
      const until = row.shown_at === null ? null : expiresAt(row.at, row.shown_at, 0, timing);
      const sources = JSON.parse(row.payload)?.record?.sources;
      if (sources === undefined) continue;
      if (!Array.isArray(sources)) return null;
      for (const source of sources) {
        if (typeof source?.session !== "string" || typeof source.at !== "string" || typeof source.textHash !== "string") return null;
        bindings.push([source.session, source.at, source.textHash, until]);
      }
    }
    return bindings;
  });
  if (!result.ok || !result.value || holdScope(base, key, timing)?.stamp !== stamp) return null;
  return { stamp, bindings: result.value };
}

/** Map exact source identities to this physical database. Same-turn siblings may have different text. */
export type HoldRow = { id: number; session: string | null; at: string; excerpt: string; event: string };
export function matchHeldRows(db: Database, snapshot: HoldSnapshot | null, now: number,
  hook?: { deadline: number; before?: string; remaining: number }, deleted: readonly HoldRow[] = []): Set<number> | null {
  if (!snapshot) return null;
  const turns = new Map<string, Set<string>>();
  for (const [session, at, hash, until] of snapshot.bindings) {
    if ((until !== null && until <= now) || (hook?.before && at >= hook.before)) continue;
    const sources = turns.get(at) ?? new Set<string>();
    sources.add(session + "\n" + hash);
    turns.set(at, sources);
  }
  const held = new Set<number>();
  if (!turns.size) return held;
  // During a GC recheck the selected rows are already absent inside the transaction.
  for (const row of deleted) {
    if (row.event === "Record" && turns.get(row.at)?.has(row.session + "\n" + recordTextHash(row.excerpt))) held.add(row.id);
  }
  const lookup = db.query<Omit<HoldRow, "at">, [string]>(
    "SELECT id, session, excerpt, event FROM rows WHERE at = ?");
  for (const [at, sources] of turns) {
    if (hook && (hook.remaining <= 0 || performance.now() >= hook.deadline)) return null;
    if (hook) hook.remaining--;
    for (const row of lookup.iterate(at)) {
      if (hook && (--hook.remaining < 0 || performance.now() >= hook.deadline)) return null;
      if (row.event === "Record" && sources.has(row.session + "\n" + recordTextHash(row.excerpt))) held.add(row.id);
    }
  }
  return held;
}

/** The first-shown column, added in place: an old database gets it when a `CandidateStore` opens, a reader treats its absence as "never shown". */
export function hasShownColumn(db: Database): boolean {
  return (db.query("PRAGMA table_info(candidates)").all() as { name: string }[]).some(column => column.name === "shown_at");
}

/** The instant a pending candidate becomes deletable: the later of its age expiry and the end of its grace period (counted from `now` while it is unshown). */
export function expiresAt(createdAt: number, shownAt: number | null, now: number, timing = defaults): number {
  return Math.max(createdAt + timing.ageMs, (shownAt ?? now) + timing.graceMs);
}

/**
 * Read-only summary of the pending candidates of one project (with its aliases), or of every project when `projects` is undefined. Never throws. No file means nothing is
 * pending (`EMPTY_PENDING`); a file that exists but cannot be read gives `null`, so `amem status` can say "unavailable" instead of a false zero.
 */
export function pendingSummary(base: string, projects: readonly string[] | undefined, now: number, strict?: undefined, onExpiry?: undefined, timing?: typeof defaults): PendingSummary;
export function pendingSummary(base: string, projects: readonly string[] | undefined, now: number, strict: true, onExpiry?: undefined, timing?: typeof defaults): PendingSummary | null;
/** Optional cache bound for this scope's displayed ceil-days; does not stamp or prune candidates. */
export function pendingSummary(base: string, projects: readonly string[] | undefined, now: number, strict: true, onExpiry: (at: number) => void): PendingSummary | null;
export function pendingSummary(base: string, projects: readonly string[] | undefined, now: number, strict?: true, onExpiry?: (at: number) => void, snapshot?: typeof defaults): PendingSummary | null {
  const file = join(base, "candidates.db");
  const unreadable = strict ? null : EMPTY_PENDING;
  // lstat, not existsSync: a dangling link is an entry that cannot be read, not an absent store. Only true absence is zero;
  // any other lookup failure (EACCES, EIO) is the unavailable fallback, never a thrown status.
  try { if (!lstatSync(file, { throwIfNoEntry: false })) return EMPTY_PENDING; } catch { return unreadable; }
  type Read = { summary: PendingSummary; bound?: number };
  const result = readCandidates(file, (db): Read => {
    const shown = hasShownColumn(db);
    const where = projects === undefined ? "" : " AND project IN (SELECT value FROM json_each(?))";
    const rows = db.query(`SELECT at, ${shown ? "shown_at" : "NULL AS shown_at"} FROM candidates WHERE status IN ('pending', 'accepting')${where}`)
      .all(...(projects === undefined ? [] : [JSON.stringify(projects)])) as { at: number; shown_at: number | null }[];
    if (!rows.length) return { summary: EMPTY_PENDING };
    const timing = snapshot ?? candidateLifecycle(readSettingValues(base));
    let soonest = Infinity, due = 0, unshown = 0;
    for (const row of rows) {
      const at = expiresAt(row.at, row.shown_at, now, timing);
      soonest = Math.min(soonest, at);
      if (row.at + timing.ageMs - now <= timing.dueMs) due++;   // by age: an unshown row is protected past it, but the person should hear it is old
      if (row.shown_at === null) unshown++;
    }
    const oldestExpiresInDays = Math.max(0, Math.ceil((soonest - now) / DAY_MS));
    return { summary: { count: rows.length, oldestExpiresInDays, dueWithin7Days: due, unshown, ...(timing.dueMs === defaults.dueMs ? {} : { [dueWindow]: timing.dueMs / DAY_MS }) }, ...(oldestExpiresInDays > 0 ? { bound: soonest - (oldestExpiresInDays - 1) * DAY_MS } : {}) };
  });
  // fail open: a locked or unreadable sidecar costs the brief this line, never the brief
  if (!result.ok) return unreadable;
  // Only a read whose file evidence held reaches the expiry cache (#1026).
  if (result.value.bound !== undefined) { try { onExpiry?.(result.value.bound); } catch { return unreadable; } }
  return result.value.summary;
}

/** The one brief line. Numbers only, so it can carry no private text. */
export function pendingLine(summary: PendingSummary): string | undefined {
  if (!summary.count || summary.oldestExpiresInDays === null) return undefined;
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  return `${plural(summary.count, "candidate")} pending, oldest expires in ${plural(summary.oldestExpiresInDays, "day")}`;
}

/**
 * Stamp the first time candidates were shown (`shown_at` stays at its first value). Best effort and zero-wait: on a locked, absent or pre-column database it stamps
 * nothing, which only keeps candidates longer. Returns how many rows it stamped.
 */
export function markShown(base: string, projects: readonly string[], now: number, ids?: readonly string[]): number {
  const file = join(base, "candidates.db");
  if (!existsSync(file) || !projects.length) return 0;
  let db: Database | undefined;
  try {
    db = new Database(file);
    db.run("PRAGMA busy_timeout = 0");
    if (!hasShownColumn(db)) return 0;
    const filter = ids === undefined ? "" : " AND id IN (SELECT value FROM json_each(?))";
    return db.query(`UPDATE candidates SET shown_at = ? WHERE shown_at IS NULL AND status IN ('pending', 'accepting') AND project IN (SELECT value FROM json_each(?))${filter}`)
      .run(now, JSON.stringify(projects), ...(ids === undefined ? [] : [JSON.stringify(ids)])).changes;
  } catch { return 0; }
  finally { try { db?.close(); } catch { /* nothing to close */ } }
}
