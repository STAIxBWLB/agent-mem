import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";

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

/**
 * #933: the close-time checkpoint. `wal_checkpoint(TRUNCATE)` raises `PRAGMA data_version` on every other connection even when the WAL is
 * empty and this connection wrote nothing, and recallRevision() reads data_version, so an unconditional checkpoint on close failed another
 * session's running read with read_busy. A plain close leaves data_version unchanged (measured with Bun 1.4.4), so the checkpoint runs only
 * when this connection may have written (`total_changes() > 0`, which also counts rolled-back and no-match statements) or the WAL is over
 * WAL_SIZE_LIMIT_BYTES. Otherwise SQLite's own close handles the WAL, and the last connection's close removes it.
 *
 * MemoryStore writes notes through its separate mutation connection, so total_changes() on its read connection stays 0 for ordinary note
 * writes. That is intended: a real write already raises data_version by itself, and the size clause keeps the #687 bound.
 *
 * The size clause wins over the read (the #933 decision): closing over a WAL larger than the limit still truncates it, which may still fail a
 * read running on another connection with read_busy. In-memory and unnamed databases have no WAL file and need no checkpoint.
 */
export function closeWal(db: Database): void {
  try {
    if ((db.query("SELECT total_changes() AS n").get() as { n: number } | null)?.n) { truncateWal(db, false); return; }
    const file = db.filename;
    if (!file || file === ":memory:") return;
    let size = 0;
    try { size = statSync(`${file}-wal`).size; } catch { /* no WAL file: nothing to bound */ }
    if (size > WAL_SIZE_LIMIT_BYTES) truncateWal(db, false);
  } catch { /* best effort, like truncateWal: a close never fails on its checkpoint */ }
}
