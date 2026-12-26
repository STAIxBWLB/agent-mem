import { setTimeout as delay } from "node:timers/promises";
import { acquireMutation, MUTATION_BUSY_TIMEOUT_MS, type MutationHandle } from "./mutation.ts";

/** #1222: only a confirmed SQLITE_BUSY retries. Never sleep with part of the requested set. */
export async function acquirePlacementLocks(dirs: readonly string[], home: string, waitMs: number,
  signal?: AbortSignal, onWait?: () => void, assertCurrent?: () => void): Promise<MutationHandle[] | undefined> {
  if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > MUTATION_BUSY_TIMEOUT_MS)
    throw new Error(/* refusal-by-design: operator-knowledge the embedding caller must supply a bounded integer wait */ "invalid mutation busy timeout");
  const deadline = performance.now() + waitMs, busy = Symbol("placement lock busy");
  while (!signal?.aborted) {
    // A directory may have been replaced during the pause. Check before opening any new database.
    assertCurrent?.();
    const held: MutationHandle[] = [];
    try {
      for (const dir of dirs) {
        const handle = acquireMutation(dir, home, undefined, 0, () => { throw busy; });
        if (!handle) throw new Error(/* refusal-by-design: world-action inspect the lock directory before another acquisition */ "mutation handle unavailable or directory changed");
        held.push(handle);
      }
      return held;
    } catch (error) {
      let failure = error;
      for (const release of held.reverse()) {
        try { release(); } catch (rollback) { failure = rollback; }
      }
      if (failure !== busy) throw failure;
    }
    onWait?.(); onWait = undefined;
    const remaining = deadline - performance.now();
    if (remaining <= 0 || signal?.aborted) break;
    // Jitter separates competing processes. The timer also gives host callbacks a turn to release a lock.
    try { await delay(Math.min(remaining, 10 + Math.random() * 20), undefined, { signal }); }
    catch (error) { if (!signal?.aborted) throw error; }
    if (performance.now() >= deadline) break;
  }
  return undefined;
}
