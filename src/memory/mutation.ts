import type { PurgeRecovery } from "./purge-generation.ts";
import { assertNoPendingPurge } from "./purge-intent.ts";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { realPath } from "./platform.ts";

export const MUTATION_BUSY_TIMEOUT_MS = 3000;
// ponytail: older hubs (before consuming this agent-mem), raw/legacy log writers and any segment editor
// that bypasses this lock are not serialized. Require every writer to take it, or make segment appends API-only.
/** Placement and synchronous mutation share the same fixed ceiling, independent of store settings. */
export function mutationBusyTimeout(busyTimeoutMs = MUTATION_BUSY_TIMEOUT_MS): number {
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > MUTATION_BUSY_TIMEOUT_MS) throw new Error("invalid mutation busy timeout");
  return busyTimeoutMs;
}
/** An empty, machine-local SQLite file used only for crash-safe writer exclusion, never for memory data. */
export function mutationDatabase(dir: string, busyTimeoutMs = MUTATION_BUSY_TIMEOUT_MS): Database {
  mutationBusyTimeout(busyTimeoutMs);
  const file = join(dir, "mutation-lock.db"), db = new Database(file, { create: true });
  chmodSync(file, 0o600);
  db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
  return db;
}

declare const mutationBrand: unique symbol;
/** Callable for compatibility; authority exists only in the module-private live registry. */
export interface MutationHandle { (): void; readonly [mutationBrand]: true }
const mutations = new WeakMap<MutationHandle, { dir: string; dev: number; ino: number; db: Database; active: boolean }>();
export function assertMutationHandle(handle: MutationHandle, dir: string): void {
  const state = mutations.get(handle), stat = lstatSync(dir);
  if (!state || !state.active || !state.db.inTransaction || stat.isSymbolicLink() || !stat.isDirectory()
    || realPath(dir) !== state.dir || stat.dev !== state.dev || stat.ino !== state.ino) throw new Error("mutation handle unavailable or directory changed");
}
/** Sync holds a separate connection across awaits; an unrelated call cannot bypass it. */
/** `busyTimeoutMs` only shortens the wait for a held lock (0..MUTATION_BUSY_TIMEOUT_MS). */
export function acquireMutation(dir: string, memoryHome: string, recovery?: PurgeRecovery, busyTimeoutMs = MUTATION_BUSY_TIMEOUT_MS, onContention?: () => never): MutationHandle | undefined {
  const admit = () => {
    if (recovery === undefined) assertNoPendingPurge(memoryHome);
    else (require("./purge-generation.ts") as typeof import("./purge-generation.ts")).assertPurgeRecovery(recovery, memoryHome);
  };
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("mutation directory unavailable");
  const canonical = realPath(dir);
  admit();
  const db = mutationDatabase(canonical, busyTimeoutMs);
  try { db.run("BEGIN IMMEDIATE"); }
  catch (error) {
    db.close();
    if (onContention) {
      if ((error as { code?: string }).code === "SQLITE_BUSY") onContention();
      throw error;
    }
    return undefined;
  }
  const release = (() => {
    const state = mutations.get(release)!;
    if (!state.active) return;
    state.active = false;
    try { db.run("ROLLBACK"); } finally { db.close(); }
  }) as MutationHandle;
  mutations.set(release, { dir: canonical, dev: stat.dev, ino: stat.ino, db, active: true });
  try { assertMutationHandle(release, dir); admit(); } catch (error) { release(); throw error; }
  return release;
}

/** Short local admission fence, never held across sync/network or data mutations. */
export function readerAdmissionDatabase(dir: string, busyTimeoutMs = MUTATION_BUSY_TIMEOUT_MS): Database {
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > MUTATION_BUSY_TIMEOUT_MS) throw new Error("invalid reader admission busy timeout");
  const file = join(dir, "reader-admission.db");
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || !stat.isFile())) throw new Error("reader admission fence is not a regular file");
  }
  const db = new Database(file, { create: true });
  try { chmodSync(file, 0o600); db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`); return db; }
  catch (error) { db.close(); throw error; }
}

/**
 * #866 import fence: held by a placement or shard sync only while it writes imported rows into curated stores (pack
 * install, refresh, prune plan and prune append for every target), so a display read never returns one realm without
 * the other or a row without its prune. An SQLite lock in its own small file beside the transport root: a crash
 * releases it, and it stores no data. Only the writer creates the file; a reader that finds it absent treats the fence
 * as free and creates nothing.
 */
export const IMPORT_FENCE_FILE = "import-fence.db";
/** The fence lives in the transport root that imports: placement sync (`shard-sync-placement`) or shard sync (`shard-sync`). */
const IMPORT_FENCE_ROOTS = ["shard-sync-placement", "shard-sync"] as const;
function assertRegularFence(file: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || !stat.isFile())) throw new Error(/* refusal-by-design: operator-knowledge a replaced lock file needs the person to inspect the transport root */ "import fence is not a regular file");
  }
}
/** Writer side: BEGIN EXCLUSIVE, waiting out short reader probes; undefined when it cannot be taken in time. */
export function acquireImportFence(transportRoot: string, busyTimeoutMs = MUTATION_BUSY_TIMEOUT_MS): (() => void) | undefined {
  const file = join(transportRoot, IMPORT_FENCE_FILE);
  if (!existsSync(transportRoot)) throw new Error(/* refusal-by-design: operator-knowledge a caller programming error: the transport root exists before any import */ "import fence transport root unavailable");
  assertRegularFence(file);
  const db = new Database(file, { create: true });
  try {
    chmodSync(file, 0o600); db.run(`PRAGMA busy_timeout = ${Math.min(Math.max(0, busyTimeoutMs), MUTATION_BUSY_TIMEOUT_MS)}`);
    db.run("CREATE TABLE IF NOT EXISTS fence(held INTEGER)");
    try { db.run("BEGIN EXCLUSIVE"); } catch { db.close(); return undefined; }
    let open = true;
    return () => { if (!open) return; open = false; try { db.run("COMMIT"); } finally { db.close(); } };
  } catch (error) { db.close(); throw error; }
}
/** Reader side: one read-only probe, no wait. Absent file: free. SQLITE_BUSY or any other failure: held (fail closed). */
export function importFenceHeld(home: string): boolean {
  return IMPORT_FENCE_ROOTS.some(root => importFileHeld(join(home, root, IMPORT_FENCE_FILE)));
}
function importFileHeld(file: string): boolean {
  if (!existsSync(file)) return false;
  let db: Database | undefined;
  try {
    assertRegularFence(file);
    db = new Database(file, { readonly: true });
    db.run("PRAGMA busy_timeout = 0");
    db.query("SELECT count(*) AS n FROM sqlite_master").get();
    return false;
  } catch { return true; }
  finally { db?.close(); }
}
