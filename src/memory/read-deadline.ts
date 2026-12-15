import { AsyncLocalStorage } from "node:async_hooks";
import type { Database } from "bun:sqlite";

export const READ_BUDGET_MS = 500;
export const DISPLAY_TOOLS = ["amem_search", "amem_evidence", "amem_show", "amem_timeline", "amem_graph", "amem_brief", "amem_vault_candidates"] as const;

// The deadline follows the call across policy awaits, never a shared store.
// Only waiting is bounded. A spent allowance still permits a no-wait attempt.
let scope: AsyncLocalStorage<number> | undefined;
export const readDeadline = (): number | undefined => scope?.getStore();
export const remainingReadMs = (deadline: number, cap = Infinity): number =>
  Math.max(0, Math.min(cap, Math.floor(deadline - performance.now())));

export function withReadDeadline<T>(run: () => T, deadline?: number): T {
  const current = readDeadline();
  if (current !== undefined && (deadline === undefined || current <= deadline)) return run();
  return (scope ??= new AsyncLocalStorage<number>()).run(deadline ?? performance.now() + READ_BUDGET_MS, run);
}

/** SQLite's timeout belongs to the connection. Restore it synchronously, even
 * on failure. A no-wait operation nested in a display read stays no-wait. */
export function withReadWait<T>(db: Database, work: () => T, deadline = readDeadline()): T {
  if (deadline === undefined || db.inTransaction) return work();
  const { timeout } = db.query("PRAGMA busy_timeout").get() as { timeout: number };
  const wait = remainingReadMs(deadline, timeout);
  if (wait === timeout) return work();
  db.run(`PRAGMA busy_timeout = ${wait}`);
  try { return work(); }
  finally { db.run(`PRAGMA busy_timeout = ${timeout}`); }
}

export function immediate<T>(db: Database, work: () => T, deadline = readDeadline()): T {
  return withReadWait(db, () => db.transaction(work).immediate(), deadline);
}
