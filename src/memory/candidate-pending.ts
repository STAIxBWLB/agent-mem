import { constants, Database } from "bun:sqlite";
import { constants as fsConstants, copyFileSync, existsSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { realPath } from "./platform.ts";

/**
 * F7 (agent-mem#40): pending-review visibility. This leaf imports only `bun:sqlite`, node built-ins and the built-in-only `platform.ts`, so the SessionStart hook can read it without loading the
 * candidate store (no create, no prune, no schema change on that path).
 *
 * AC4, "no candidate expires without having been shown": a candidate's age expiry (30 days from creation) only deletes it once it was SHOWN, and not before a grace period after
 * it was first shown, or once the person decided it (accepted or rejected). Only `amem review walk` stamps `shown_at`, after it has written the candidate to the terminal. The
 * brief line and `amem review list` print no candidate content, and the SessionStart hook cannot know the context was read, so none of them stamps: the brief line informs, it does
 * not count as showing. An unshown pending candidate stays however old it is. The 500-per-project count cap keeps unshown pending rows first, then shown pending rows (owed their
 * grace), then decided ones, so it only reaches an unshown candidate when 500 of them wait.
 */
export const CANDIDATE_AGE_MS = 30 * 86400_000;
/** After a candidate is first shown it stays at least this long, so the person has a real chance to act on what the brief said. */
export const CANDIDATE_SHOWN_GRACE_MS = 7 * 86400_000;
/** A candidate this close to expiry is flagged in `amem status`. */
export const CANDIDATE_DUE_MS = 7 * 86400_000;
const DAY_MS = 86400_000;

export interface PendingSummary {
  /** Candidates waiting for the person (status pending or an interrupted accepting). */
  count: number;
  /** Whole days until the soonest of them can expire, counting an unshown one as shown now (so at least the grace period). 0 when it may go today. Null with nothing pending. */
  oldestExpiresInDays: number | null;
  /** How many are within CANDIDATE_DUE_MS of their 30-day age expiry (an unshown one is protected beyond it, shown or not it is flagged so the person acts). */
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
function sidecarEvidence(file: string): { db: FileMark; wal: FileMark; shm: FileMark; journal: FileMark } {
  return { db: mark(file), wal: mark(file + "-wal"), shm: mark(file + "-shm"), journal: mark(file + "-journal") };
}

/** A private copy above this many bytes (database plus WAL) is not made: the count is unavailable instead. */
const COPY_LIMIT_BYTES = 64n * 1024n * 1024n;

/**
 * #1026: read the sidecar without creating, deleting, truncating or attaching to any file in the memory home. Decided from lstat evidence:
 * - a `-journal` (hot rollback journal) or a non-regular database or sidecar: unavailable;
 * - no `-wal` frames (checkpointed): an `immutable=1` open, which creates nothing and takes no lock;
 * - a `-wal` with frames, with or without `-shm`, live writer or not: the database and WAL are copied byte for byte into a private
 *   temporary directory and the copy is read. A read-only open in place is never used: SQLite truncates and rebuilds a quiescent
 *   `-shm` on first attachment, and recreates `-wal`/`-shm` when the last writer closes between this probe and the attachment.
 * In both read forms the evidence (dev, inode, size, mtime, ctime of the database, `-wal`, `-shm` and `-journal`) is taken again
 * afterwards, and any change makes the read unavailable instead of possibly stale or torn. The directory is resolved through
 * `realPath`, so a linked memory home reads like its target; SQLITE_OPEN_NOFOLLOW then guards only the database name itself.
 * Exported for the mid-read writer tests.
 */
export function readCandidates<T>(path: string, read: (db: Database) => T): { ok: true; value: T } | { ok: false } {
  let db: Database | undefined, scratch: string | undefined;
  try {
    const file = join(realPath(dirname(path)), basename(path));
    const before = sidecarEvidence(file);
    if (before.db === null || before.db === "other" || before.journal !== null || before.wal === "other" || before.shm === "other") return { ok: false };
    const unchanged = (now: ReturnType<typeof sidecarEvidence>, shm: boolean) => sameMark(before.db, now.db) && sameMark(before.wal, now.wal)
      && sameMark(before.journal, now.journal) && (!shm || sameMark(before.shm, now.shm));
    let value: T;
    if (before.wal !== null && before.wal.size > 0n) {
      if (before.db.size + before.wal.size > COPY_LIMIT_BYTES) return { ok: false };
      scratch = mkdtempSync(join(tmpdir(), "amem-candidates-"));
      const copy = join(scratch, "candidates.db");
      copyFileSync(file, copy, fsConstants.COPYFILE_EXCL); copyFileSync(file + "-wal", copy + "-wal", fsConstants.COPYFILE_EXCL);
      // A live writer's readers may touch -shm at any time; only the copied database and WAL must hold still.
      if (!unchanged(sidecarEvidence(file), false)) return { ok: false };
      db = new Database(copy, { readwrite: true, create: false });
      value = read(db);
    } else {
      // SQLITE_OPEN_URI is required: without it Linux treats the URI as a path (SQLITE_CANTOPEN), which is how main fell back to the creating open.
      db = new Database(pathToFileURL(file).href + "?immutable=1", constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI | constants.SQLITE_OPEN_NOFOLLOW);
      value = read(db);
      db.close(); db = undefined;
      if (!unchanged(sidecarEvidence(file), true)) return { ok: false };
    }
    return { ok: true, value };
  } catch { return { ok: false }; }
  finally {
    try { db?.close(); } catch { /* nothing to close */ }
    if (scratch) try { rmSync(scratch, { recursive: true, force: true }); } catch { /* a private temporary copy only */ }
  }
}

/** The first-shown column, added in place: an old database gets it when a `CandidateStore` opens, a reader treats its absence as "never shown". */
export function hasShownColumn(db: Database): boolean {
  return (db.query("PRAGMA table_info(candidates)").all() as { name: string }[]).some(column => column.name === "shown_at");
}

/** The instant a pending candidate becomes deletable: the later of its age expiry and the end of its grace period (counted from `now` while it is unshown). */
export function expiresAt(createdAt: number, shownAt: number | null, now: number): number {
  return Math.max(createdAt + CANDIDATE_AGE_MS, (shownAt ?? now) + CANDIDATE_SHOWN_GRACE_MS);
}

/**
 * Read-only summary of the pending candidates of one project (with its aliases), or of every project when `projects` is undefined. Never throws. No file means nothing is
 * pending (`EMPTY_PENDING`); a file that exists but cannot be read gives `null`, so `amem status` can say "unavailable" instead of a false zero.
 */
export function pendingSummary(base: string, projects: readonly string[] | undefined, now: number): PendingSummary;
export function pendingSummary(base: string, projects: readonly string[] | undefined, now: number, strict: true): PendingSummary | null;
/** Optional cache bound for this scope's displayed ceil-days; does not stamp or prune candidates. */
export function pendingSummary(base: string, projects: readonly string[] | undefined, now: number, strict: true, onExpiry: (at: number) => void): PendingSummary | null;
export function pendingSummary(base: string, projects: readonly string[] | undefined, now: number, strict?: true, onExpiry?: (at: number) => void): PendingSummary | null {
  const file = join(base, "candidates.db");
  // lstat, not existsSync: a dangling link is an entry that cannot be read, not an absent store.
  if (!lstatSync(file, { throwIfNoEntry: false })) return EMPTY_PENDING;
  const unreadable = strict ? null : EMPTY_PENDING;
  type Read = { summary: PendingSummary; bound?: number };
  const result = readCandidates(file, (db): Read => {
    const shown = hasShownColumn(db);
    const where = projects === undefined ? "" : " AND project IN (SELECT value FROM json_each(?))";
    const rows = db.query(`SELECT at, ${shown ? "shown_at" : "NULL AS shown_at"} FROM candidates WHERE status IN ('pending', 'accepting')${where}`)
      .all(...(projects === undefined ? [] : [JSON.stringify(projects)])) as { at: number; shown_at: number | null }[];
    if (!rows.length) return { summary: EMPTY_PENDING };
    let soonest = Infinity, due = 0, unshown = 0;
    for (const row of rows) {
      const at = expiresAt(row.at, row.shown_at, now);
      soonest = Math.min(soonest, at);
      if (row.at + CANDIDATE_AGE_MS - now <= CANDIDATE_DUE_MS) due++;   // by age: an unshown row is protected past it, but the person should hear it is old
      if (row.shown_at === null) unshown++;
    }
    const oldestExpiresInDays = Math.max(0, Math.ceil((soonest - now) / DAY_MS));
    return { summary: { count: rows.length, oldestExpiresInDays, dueWithin7Days: due, unshown }, ...(oldestExpiresInDays > 0 ? { bound: soonest - (oldestExpiresInDays - 1) * DAY_MS } : {}) };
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
