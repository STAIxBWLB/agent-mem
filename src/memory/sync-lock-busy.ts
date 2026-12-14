/**
 * #911: lock contention for the legacy sync transports (shared, generation, shard). Leaf module with no imports, so every
 * transport can share it without an import cycle and without loading the placement transport.
 */

/** Thrown at a lock site when a proven live owner holds the lock; the transport's catch turns it into the busy skip. */
export class SyncLockBusy extends Error {}

export function syncLockBusy(): never { throw new SyncLockBusy(); }

/** The busy skip: success with zero counts. A host must read `skipped`, not only `ok`. */
export function syncBusyResult(): { ok: true; pushed: false; entries: 0; skipped: "busy" } {
  return { ok: true, pushed: false, entries: 0, skipped: "busy" };
}

/** A sync.lock whose record could not be read, parsed or proven to belong to a live owner. Not contention. */
export const SYNC_LOCK_BROKEN = "the sync lock could not be read or its owner could not be verified; check that no amem sync is running, then inspect sync.lock in the memory directory or its shard-sync folder";

/** A mutation-lock.db that failed for a reason other than SQLITE_BUSY. Not contention; no SQLite text reaches the result. */
export const MUTATION_DB_BROKEN = "the memory mutation lock could not be opened or checked; check that no amem command is running, then inspect mutation-lock.db in the memory directory or its shard-sync folder";

/** Maps a non-contention error from `acquireMutation(..., syncLockBusy)` that came from SQLite to MUTATION_DB_BROKEN. */
export function mutationLockError(error: unknown): unknown {
  if (error instanceof SyncLockBusy) return error;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("SQLITE_") ? new Error(MUTATION_DB_BROKEN) : error;
}

/** Runs one `acquireMutation(..., syncLockBusy)` call and rethrows a SQLite failure as MUTATION_DB_BROKEN (with a contention callback it never returns undefined; that is treated the same way). */
export function lockedMutation<T>(acquire: () => T | undefined): T {
  let handle: T | undefined;
  try { handle = acquire(); } catch (error) { throw mutationLockError(error); }
  if (handle === undefined) {
    // refusal-by-design: operator-knowledge a damaged local lock database has no amem repair command; the person checks it by hand.
    throw new Error(MUTATION_DB_BROKEN);
  }
  return handle;
}

/** The result for a SyncLockBusy: the busy skip, or `stopped` when the run's signal was already aborted (as before #911). */
export function busyOrStopped(opts: { signal?: AbortSignal }): { ok: true; pushed: false; entries: 0; skipped: "busy" } | { ok: false; pushed: false; entries: 0; error: "stopped" } {
  return opts.signal?.aborted ? { ok: false, pushed: false, entries: 0, error: "stopped" } : syncBusyResult();
}
