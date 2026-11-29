import type { Database } from "bun:sqlite";

/**
 * #687: bounded WAL files for every amem SQLite writer. `journal_mode = WAL` alone lets a WAL keep its high-water size forever: a full rebuild
 * writes the whole index into it, and SQLite never shrinks the file. These helpers change no file format (the pragmas are per connection).
 */

/** The size SQLite truncates a WAL back to after each checkpoint that resets it. */
export const WAL_SIZE_LIMIT_BYTES = 4 * 1024 * 1024;

/** Per connection: after a checkpoint resets the WAL, SQLite truncates the file to at most the limit. A memory-only pragma, no I/O. */
export function boundWal(db: Database): void {
  db.run(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`);
}

/**
 * Best effort, never blocking: checkpoint and truncate the WAL when no reader holds an older snapshot. A busy result or a busy/locked error is
 * ignored, so the write that preceded it never fails. With `restore`, the connection's busy_timeout is put back for a connection that stays open.
 * Returns whether the WAL was fully checkpointed.
 */
export function truncateWal(db: Database, restore = true): boolean {
  let previous: number | undefined;
  try {
    if (restore) previous = (db.query("PRAGMA busy_timeout").get() as { timeout?: number } | null)?.timeout;
    db.run("PRAGMA busy_timeout = 0");
    const result = db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number } | null;
    return result?.busy === 0;
  } catch { return false; }
  finally { if (previous !== undefined) try { db.run(`PRAGMA busy_timeout = ${previous}`); } catch { /* the connection is unusable anyway */ } }
}
