import type { PurgeRecovery } from "./purge-generation.ts";
import { PURGE_PUBLICATION_BLOCK_FILE, purgePending } from "./purge-intent.ts";
/** Shared person-migration fences. No serialized value grants ownership. */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { withProfileLock, writeProfileJSON } from "./generation.ts";
import { PROFILE_LOCK_CONTENDED_MESSAGE } from "./profile-lock-diagnostic.ts";
import { MUTATION_BUSY_TIMEOUT_MS, acquireMutation, assertMutationHandle, type MutationHandle } from "./mutation.ts";
import { generationSyncLock } from "./generation-sync.ts";
import { assertNoLiveReaders } from "./reader-lease.ts";
import { createPlacementActivationOwner } from "./sync-placement-activation-proof.ts";
/** #578 Q1: a checkpoint fence never refuses for readers; its `busy` means a placement sync, admission or renewal holds a lock. */
export const PLACEMENT_CHECKPOINT_BUSY_MESSAGE = "Sync placement checkpoint is busy: a placement sync, admission or renewal holds its lock; wait for it to finish (amem sync --status shows recorded operations), then rerun the same checkpoint command.";
type PlacementMutationSurface = "checkpoint" | "admit" | "renewal";
export class PlacementInventoryFenceError extends Error {
  constructor(readonly causeClass: "readers" | "busy", surface?: PlacementMutationSurface) {
    const message = causeClass === "readers"
      ? "Sync placement migration is blocked by live readers; close cooperating readers/writers, then run amem migrate --sync-placement --dry-run before retrying."
      : surface === "checkpoint" ? PLACEMENT_CHECKPOINT_BUSY_MESSAGE
      : surface === "admit" ? "Sync placement realm admission is busy; wait for the operation holding its lock (amem sync --status), then run amem migrate --sync-placement --admit <project> --dry-run."
      : surface === "renewal" ? "Sync placement writer renewal is busy; wait for the operation holding its lock (amem sync --status), then run amem migrate --sync-placement --dry-run before retrying."
      : "Sync placement migration is busy; close cooperating readers/writers, then run amem migrate --sync-placement --dry-run before retrying.";
    super(message);
    this.name = "PlacementInventoryFenceError";
  }
}
type FenceWork<T> = (mutation: MutationHandle, owner: ReturnType<typeof createPlacementActivationOwner>) => Promise<T>;
type FenceBounds = { entered: { work: boolean }; deadline: number; signal?: AbortSignal };
const turn = () => new Promise<void>(resolve => setTimeout(resolve, 1));
/** Each SQLite wait blocks the event loop, so a bounded attempt probes each mutation lock for at most this many ms. */
const MUTATION_PROBE_STEP_MS = 25;
/**
 * #805: one short synchronous probe for a mutation lock. A miss is busy, so the attempt leaves `withFences` and releases the
 * profile lock and every lock taken so far; the caller's jittered sleep yields to timers before the whole set is retried.
 */
async function steppedMutation(dir: string, home: string, recovery: PurgeRecovery | undefined, bounds: FenceBounds): Promise<MutationHandle | undefined> {
  if (bounds.signal?.aborted) return undefined;
  const left = Math.floor(bounds.deadline - Date.now());
  return acquireMutation(dir, home, recovery, Math.max(0, Math.min(MUTATION_PROBE_STEP_MS, MUTATION_BUSY_TIMEOUT_MS, left)));
}
async function withFences<T>(home: string, directories: readonly string[], work: FenceWork<T>, surface?: PlacementMutationSurface, recover?: () => PurgeRecovery, bounds?: FenceBounds): Promise<T> {
  const fail = (cause: "readers" | "busy"): never => { throw new PlacementInventoryFenceError(cause, surface); };
  const run = () => withProfileLock(home,async()=>{
    const releases:(()=>void)[]=[];
    try {
      const recovery = recover?.();
      const transports=["shard-sync","shard-sync-placement"].map(name=>join(home,name)).filter(dir=>lstatSync(dir,{throwIfNoEntry:false})!==undefined);
      const dirs=[...new Set([home,...directories,...transports])].sort();let mutation:MutationHandle|undefined;
      for(const dir of dirs){
        if(surface === undefined){try{assertNoLiveReaders(dir,{includeShards:true});}catch{fail("readers");}}
        const handle=bounds?await steppedMutation(dir, home, recovery, bounds):acquireMutation(dir, home, recovery);if(!handle)fail("busy");releases.push(handle!);if(dir===home)mutation=handle!;
      }
      if(!mutation)fail("busy");
      for(const dir of [home,...transports]){const release=generationSyncLock(dir);if(!release)fail("busy");releases.push(release!);}
      // A timer (deadline or AbortSignal.timeout) cannot fire inside a synchronous SQLite wait; give it one turn before work.
      if(bounds){await turn();if(bounds.signal?.aborted || Date.now() > bounds.deadline)fail("busy");}
      const owner=createPlacementActivationOwner(home,mutation!);if(bounds)bounds.entered.work=true;return await work(mutation!,owner);
    }finally{for(const release of releases.reverse())release();}
  }, bounds ? { deadline: bounds.deadline, ...(bounds.signal ? { signal: bounds.signal } : {}) } : {});
  if (!bounds) return run();
  // #805: profile-lock contention before work is the same busy as a held placement lock, with the surface's next step.
  try { return await run(); }
  catch (error) { if (!bounds.entered.work && error instanceof Error && error.message === PROFILE_LOCK_CONTENDED_MESSAGE) fail("busy"); throw error; }
}
/** Initial activation changes the markers that readers bind to when opening a store. */
export function withPlacementActivationFences<T>(home: string, directories: readonly string[], work: FenceWork<T>): Promise<T> {
  return withFences(home, directories, work);
}

/** The purge module supplies the verified recovery capability after profile lock acquisition. */
export function withPurgePlacementFences<T>(home: string, directories: readonly string[], recover: () => PurgeRecovery, work: FenceWork<T>): Promise<T> {
  return withFences(home, directories, work, undefined, recover);
}

/** Active placement mutations leave store bindings intact. The profile lock still blocks new readers. */
/** #805: how long a checkpoint, admission or renewal waits for busy placement locks, and the jittered spacing between attempts. */
export const PLACEMENT_FENCE_WAIT_MS = 120_000;
export const PLACEMENT_FENCE_RETRY_MIN_MS = 1_000;
export const PLACEMENT_FENCE_RETRY_MAX_MS = 3_000;
let fenceWaitMisses = 0;
let fenceWait = { waitMs: PLACEMENT_FENCE_WAIT_MS, minMs: PLACEMENT_FENCE_RETRY_MIN_MS, maxMs: PLACEMENT_FENCE_RETRY_MAX_MS };
/** Tests shorten the wait; `reset` restores the constants. */
export const placementFenceWaitForTest = {
  set(next: { waitMs: number; minMs: number; maxMs: number }): void { fenceWait = next; },
  /** Busy acquisitions that were retried since the last reset. */
  misses(): number { return fenceWaitMisses; },
  reset(): void { fenceWaitMisses = 0; fenceWait = { waitMs: PLACEMENT_FENCE_WAIT_MS, minMs: PLACEMENT_FENCE_RETRY_MIN_MS, maxMs: PLACEMENT_FENCE_RETRY_MAX_MS }; },
};
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}
/**
 * #805: each attempt is one whole `withFences` call, whose `finally` releases every mutation and sync lock it took and whose
 * profile lock is released before the catch below runs, so nothing is held across the sleep. Only a `busy` raised while taking
 * the locks retries; an error thrown by `work`, a `readers` refusal or an aborted `signal` ends the wait. After the deadline the
 * last busy refusal (the unchanged surface text) is thrown.
 * ponytail: no intent marker makes new placement syncs yield, so back-to-back syncs that keep the locks taken for the whole
 * deadline still end in the busy refusal. Upgrade path: a short-lived intent file under the home naming pid and a random token,
 * ignored once that pid is dead or the file is older than the deadline, that placement syncs check before taking their locks.
 */
export async function withPlacementMutationFences<T>(home: string, directories: readonly string[], work: FenceWork<T>, options: { surface: PlacementMutationSurface; signal?: AbortSignal }): Promise<T> {
  const deadline = Date.now() + fenceWait.waitMs;
  for (;;) {
    const bounds: FenceBounds = { entered: { work: false }, deadline, ...(options.signal ? { signal: options.signal } : {}) };
    try { return await withFences(home, directories, work, options.surface, undefined, bounds); }
    catch (error) {
      if (bounds.entered.work || !(error instanceof PlacementInventoryFenceError) || error.causeClass !== "busy") throw error;
      const pause = fenceWait.minMs + Math.random() * Math.max(0, fenceWait.maxMs - fenceWait.minMs);
      if (options.signal?.aborted || Date.now() + pause >= deadline) throw error;
      fenceWaitMisses++;
      await sleep(pause, options.signal);
      if (options.signal?.aborted) throw error;
    }
  }
}

export function withPlacementCheckpointFences<T>(home: string, directories: readonly string[], work: FenceWork<T>, signal?: AbortSignal): Promise<T> {
  return withPlacementMutationFences(home, directories, work, { surface: "checkpoint", ...(signal ? { signal } : {}) });
}


/** Install before admitting the successor. The home-wide block survives intent cleanup. */
export function writePurgePublicationBlock(home: string, mutation: MutationHandle): void {
  assertMutationHandle(mutation, home);
  if (!purgePending(home)) throw new Error("Purge publication block requires a pending local cut; use amem doctor to check the home before retrying.");
  writeProfileJSON(join(home, PURGE_PUBLICATION_BLOCK_FILE), { schema: "agent-mem.purge-publication-block/v1" });
}
