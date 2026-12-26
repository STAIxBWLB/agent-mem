/**
 * #450: one `amem sync` under an active placement covers the whole activated realm inventory, not only the cwd binding.
 *
 * The persisted publication plan still holds at most two targets (0.28.x readers validate exactly that), so the inventory
 * runs as sequential publications of at most two realms each. Atomicity, journal, reservation and crash recovery are those
 * of one publication, unchanged; nothing is atomic across the whole inventory. The canonical order is deterministic: the
 * user realm, then project realms by key hash, cut into whole pairs. A plain run follows it. A scheduled (`--if-due`) run may
 * start at a stored pair and wrap once (#878); nothing downstream depends on the user pair being first (the transport uses
 * the first store only for home, epoch and generation, and the journal compares realm sets). A publication that does not
 * succeed stops the run before the next one. A retained publication reservation is resumed first, through its own realms
 * in their recorded order, before any new publication.
 *
 * ponytail: ceil(N/2) publications. One N-target plan behind an explicitly raised `sync` floor is the upgrade path.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { readActivePlacementBinding } from "./sync-placement-active.ts";
import { readPlacementRuntimeMarkers } from "./sync-placement-guard.ts";
import { readPlacementJournal, releasePlacementStorageCaches } from "./sync-placement-journal-storage.ts";
import { PLACEMENT_CHECKPOINT_PENDING_MESSAGE, placementCheckpointPending } from "./sync-placement-checkpoint-storage.ts";
import { readPlacementPublication } from "./sync-placement-publication-storage.ts";
import { readEffectiveRealmInventory } from "./sync-placement-realm-effective.ts";
import { isLocalKey, localKeyOptInMessage, readShardDescriptor, shardDir, userShardDir } from "./shard.ts";
import { projectState } from "./lifecycle.ts";
import { SyncPlacementJournalError, type PlacementRealm } from "./sync-placement-journal-format.ts";
import type { SyncOptions, SyncResult } from "./sync.ts";
import { bindPlacementAdvertisement, releasePlacementRun } from "./sync-placement-advertisement.ts";
import { PLACEMENT_RETAINED_STOP_MESSAGE, placementStoppedMessage } from "./sync-placement-refusal.ts";
import { SyncProgress, syncProgressSidecar } from "./sync-progress.ts";
import { NEXT_PAIR, placementDueStart, placementStoppedBusy, type StopCause } from "./sync-cadence.ts";
export { placementDueStart };
import type { MemoryStore } from "./store.ts";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const PUBLICATION_TARGETS = 2;

/** One activated realm with its local key (the project key is resolved from the local descriptor; user has none). */
export type InventoryRealm = { scope: "user" } | { scope: "project"; key: string; keyHash: string };
export type PlacementRealmOutcome = "committed" | "not-needed" | "unknown" | "failed" | "not-run" | "not-local" | "inactive" | "held";
/** Per-realm receipt: identifiers only (the user realm or the full key hash), never a project name, row or path. */
export interface PlacementRealmResult { realm: "user" | string; outcome: PlacementRealmOutcome; publication?: number }

const label = (realm: PlacementRealm | InventoryRealm): string => realm.scope === "user" ? "user" : realm.keyHash;

/** The effective activated inventory in publication order; realms without a local curated shard are reported, never opened or initialized.
 * The inventory is the effective one (#448): a realm admitted after activation by an appended extension joins it exactly like an activated realm.
 */
export function placementInventory(home: string): { local: InventoryRealm[]; missing: string[]; inactive: string[] } {
  const markers = readPlacementRuntimeMarkers(home), active = readActivePlacementBinding(home, markers.profile, markers.shards);
  if (!active) throw new Error("sync placement activation metadata unavailable or changed; inspect the retained activation before continuing");
  const { realms } = readEffectiveRealmInventory(home, active);
  const local: InventoryRealm[] = [], missing: string[] = [], inactive: string[] = [];
  for (const realm of realms) {
    if (realm.scope === "user") { if (existsSync(join(userShardDir(home), "generation.json"))) local.unshift({ scope: "user" }); else missing.push("user"); continue; }
    const descriptor = readShardDescriptor(home, realm.keyHash.slice(0, 16));
    if (!descriptor || digest(descriptor.key) !== realm.keyHash || !lstatSync(join(shardDir(home, descriptor.key), "generation.json"), { throwIfNoEntry: false })) { missing.push(realm.keyHash); continue; }
    // An archived or forgotten project is never opened for publication; its realm is reported and left as it is.
    if (projectState(home, descriptor.key) !== "active") { inactive.push(realm.keyHash); continue; }
    local.push({ scope: "project", key: descriptor.key, keyHash: realm.keyHash });
  }
  const user = local.filter(realm => realm.scope === "user"), projects = local.filter((realm): realm is Extract<InventoryRealm, { scope: "project" }> => realm.scope === "project")
    .sort((a, b) => a.keyHash < b.keyHash ? -1 : a.keyHash > b.keyHash ? 1 : 0);
  return { local: [...user, ...projects], missing: missing.sort(), inactive: inactive.sort() };
}

/** Deterministic canonical publication batches of at most two realms, in inventory order (the user realm, when local, is in the
 * first). A scheduled run may rotate these whole batches (#878, `duePlacementOrder`); it never re-cuts them. */
export function placementInventoryBatches(realms: readonly InventoryRealm[]): InventoryRealm[][] {
  const batches: InventoryRealm[][] = [];
  for (let at = 0; at < realms.length; at += PUBLICATION_TARGETS) batches.push(realms.slice(at, at + PUBLICATION_TARGETS));
  return batches;
}

/** #878: the hint naming a pair by its first realm: `user` or the first 16 hex characters of the key hash. */
export const pairHint = (realm: InventoryRealm): string => realm.scope === "user" ? "user" : realm.keyHash.slice(0, 16);

/**
 * #878: the canonical whole pairs, rotated once to start at the pair whose first realm the hint names, with the realms of a
 * retained publication removed (it runs first, on its own). An absent, malformed, stale or ambiguous hint, or one naming a
 * realm that is now second in its pair, gives the canonical start. A hint naming the pair a retained publication recovers
 * starts at the next canonical pair. The hint is matched only against the already eligible inventory, so it adds no realm.
 */
export function duePlacementOrder(local: readonly InventoryRealm[], hint: string | undefined, retained: readonly string[] = []): { batches: InventoryRealm[][]; start: number } {
  const canonical = placementInventoryBatches(local);
  const from = (start: number) => ({ start, batches: [...canonical.slice(start), ...canonical.slice(0, start)]
    .map(batch => batch.filter(realm => !retained.includes(label(realm)))).filter(batch => batch.length) });
  if (hint === undefined || !NEXT_PAIR.test(hint) || canonical.length < 2) return from(0);
  const named = local.filter(realm => pairHint(realm) === hint);
  if (named.length !== 1) return from(0);
  const at = canonical.findIndex(batch => batch[0] === named[0]);
  if (at < 0) return from(0);
  return from(retained.includes(label(named[0]!)) ? (at + 1) % canonical.length : at);
}

/** #878: what a run tells `syncMemory` to decide the next hint; content-free (hints only). */
export interface PlacementResumeInfo {
  /** Hints of the canonical pairs of this run's eligible inventory. */
  canonical: string[][];
  ok: boolean;
  /** Publications that completed in this run, a recovered retained one included. */
  completed: number;
  skipped: boolean;
  /** The publication that stopped the run: its first realm's hint, its outcome and its failure cause. */
  stop?: { first: string; outcome: PlacementRealmOutcome; cause?: string };
}
export const placementResumeInfo = Symbol("placement resume info");

/**
 * #878: the next `nextPair`. A full success clears it (null). Only a deadline that stopped a publication before it had an
 * outcome (failure cause `stopped`, not a busy skip, not `unknown`) sets it: the first incomplete canonical pair, or the next
 * whole pair (wrapping) when nothing completed and the attempted pair did not run. Everything else keeps the prior hint
 * (undefined), and a single-pair inventory never stores one.
 */
export function placementResumeHint(info: PlacementResumeInfo, cause: StopCause | undefined): string | null | undefined {
  if (info.ok) return null;
  const stop = info.stop;
  if (cause !== "deadline" || info.skipped || !stop || stop.cause !== "stopped" || stop.outcome === "unknown" || info.canonical.length < 2) return undefined;
  const at = info.canonical.findIndex(batch => batch.includes(stop.first));
  if (at < 0) return undefined;
  return info.canonical[info.completed === 0 && stop.outcome === "not-run" ? (at + 1) % info.canonical.length : at]![0]!;
}

export interface PlacementInventoryPorts {
  /** Opens exactly one realm's curated shard (no user overlay, no alias stores). */
  open(realm: InventoryRealm): MemoryStore;
  /** Releases a store from `open`; a store the caller already held is left open. */
  close(store: MemoryStore): void;
  /** Runs one unchanged two-target placement publication over the given opened stores. */
  publish(primary: MemoryStore, targets: readonly MemoryStore[], opts: SyncOptions): Promise<SyncResult>;
  /** #578 Q2: present only for an opted-in, eligible caller; runs one checkpoint after a journal-objects refusal. */
  checkpointOnBound?(): Promise<import("./sync-placement-checkpoint-person.ts").CheckpointOnBoundResult>;
}

function sum(results: readonly SyncResult[]): Pick<SyncResult, "entries" | "pushed"> & { exported: number; withheld: number } {
  return { entries: results.reduce((n, r) => n + r.entries, 0), pushed: results.some(r => r.pushed),
    exported: results.reduce((n, r) => n + (r.placementPublication?.exported ?? 0), 0), withheld: results.reduce((n, r) => n + (r.placementPublication?.withheld ?? 0), 0) };
}

/** Retained publication realms (by label), when a reservation exists; resumed before any new publication. */
function retainedRealms(home: string): string[] | undefined {
  const markers = readPlacementRuntimeMarkers(home), active = readActivePlacementBinding(home, markers.profile, markers.shards);
  if (!active) return undefined;
  const reservation = readPlacementJournal(home, active.profile.placementHead).publicationReservation;
  if (!reservation) return undefined;
  return readPlacementPublication(home, active.profile.placementHead, reservation.attemptHash).bundle.root.targets.map(target => label(target.realm));
}

/** #492: one retained-journal refusal reads as the run's own failure. `unavailable` is the closed vocabulary's term for
 * a refusal before an attempt (activation, inventory or I/O); a checkpoint's own cause keeps it, as it already does above.
 */
function journalRefusal(error: unknown): (SyncResult & { placementRealms: PlacementRealmResult[] }) | undefined {
  if (!error || typeof error !== "object" || !(error instanceof SyncPlacementJournalError)) return undefined;
  const code = Object.getOwnPropertyDescriptor(error, "code")?.value;
  return { ok: false, pushed: false, entries: 0, error: error.message,
    failure: { cause: code === "checkpoint-pending" ? "checkpoint-pending" : "unavailable" }, placementRealms: [] };
}

export async function syncPlacementInventory(home: string, callerOpts: SyncOptions, ports: PlacementInventoryPorts): Promise<SyncResult & { placementRealms: PlacementRealmResult[] }> {
  // #626: one remote advertisement per run, shared by its publications (never one a caller passed in).
  // #656: the same scope keeps the visibility answer and the placement storage memos across batches; both end here, on every path.
  const opts: SyncOptions = bindPlacementAdvertisement({ ...callerOpts });
  try { return await runPlacementInventory(home, opts, ports); }
  finally {
    // #868: a reporter this run created (the caller passed none) always ends, on return or throw; a no-op once terminal.
    if (!callerOpts.progress && opts.progress) {
      const aborted = opts.signal?.aborted === true;
      opts.progress.deferFinish(false); opts.progress.finish(aborted ? "cancelled" : "failed", aborted ? "cancelled" : "unavailable");
    }
    releasePlacementRun(opts); releasePlacementStorageCaches();
  }
}
async function runPlacementInventory(home: string, opts: SyncOptions, ports: PlacementInventoryPorts): Promise<SyncResult & { placementRealms: PlacementRealmResult[] }> {
  let local: InventoryRealm[], missing: string[], inactive: string[], retained: string[] | undefined;
  try {
    // #288 step 3: a started checkpoint pauses every placement effect before any journal read, with its own cause and next step.
    const markers = readPlacementRuntimeMarkers(home), binding = readActivePlacementBinding(home, markers.profile, markers.shards);
    if (binding && placementCheckpointPending(home, binding.profile.placementHead))
      return { ok: false, pushed: false, entries: 0, error: PLACEMENT_CHECKPOINT_PENDING_MESSAGE, failure: { cause: "checkpoint-pending" }, placementRealms: [] };
    ({ local, missing, inactive } = placementInventory(home));
    retained = retainedRealms(home);
  } catch (error) {
    // #492: the inventory is the retained epoch's first reader, so its refusal there (an unknown epoch member, a torn
    // chunk) is answered as this run's own failure before any effect, never thrown past the caller's result shape.
    const refused = journalRefusal(error); if (refused) return refused; throw error;
  }
  const held = opts.remote === undefined ? local.filter((realm): realm is Extract<InventoryRealm, { scope: "project" }> => realm.scope === "project" && isLocalKey(realm.key)) : [];
  const resumed = retained;
  const retainedHeld = held.find(realm => resumed?.includes(label(realm)));
  if (retainedHeld) return { ok: false, pushed: false, entries: 0, error: `Retained publication cannot resume. ${localKeyOptInMessage(retainedHeld.key)}`, failure: { cause: "unavailable" }, placementRealms: [{ realm: label(retainedHeld), outcome: "held" }] };
  local = local.filter(realm => !held.includes(realm as Extract<InventoryRealm, { scope: "project" }>));
  // #878: a scheduled run passes the stored hint; a plain run never does and keeps the canonical order.
  const dueHint = opts[placementDueStart];
  let order = local;
  if (resumed) {
    // The retained plan names its own realms; it runs first, exactly as recorded, then the rest in the usual order.
    const first = resumed.map(name => local.find(realm => label(realm) === name));
    if (first.some(realm => !realm)) throw new Error("a retained placement publication names a realm without a local curated shard; inspect it before continuing");
    order = [...first as InventoryRealm[], ...local.filter(realm => !resumed.includes(label(realm)))];
  }
  const batches = dueHint !== undefined
    ? [...(resumed ? [order.slice(0, resumed.length)] : []), ...duePlacementOrder(local, dueHint, resumed ?? []).batches]
    : resumed ? [order.slice(0, resumed.length), ...placementInventoryBatches(order.slice(resumed.length))] : placementInventoryBatches(order);
  if (dueHint !== undefined) order = batches.flat();
  let stopInfo: PlacementResumeInfo["stop"];
  const realms: PlacementRealmResult[] = [...missing.map(realm => ({ realm, outcome: "not-local" as const })), ...inactive.map(realm => ({ realm, outcome: "inactive" as const })), ...held.map(realm => ({ realm: label(realm), outcome: "held" as const }))];
  // #868: a host caller without a progress callback gets one content-free status record, created only after every
  // pre-work refusal above has passed, so `amem sync --status` shows the running holder. The transport has passive
  // refusals of its own during writer verification (a symlinked cache root), so the sink stays silent until the run
  // leaves writer verification, waits on a lock or ends as a busy skip. Once it writes, it stays armed. A passive refusal
  // therefore leaves the home unchanged. Elapsed time counts from this reporter's creation, after the activation,
  // inventory and reservation reads above, and includes lock contention and every publication.
  if (!opts.progress) {
    try {
      const sidecar = syncProgressSidecar(home); let armed = false;
      opts.progress = new SyncProgress({ sink: snapshot => {
        if (!armed && snapshot.phase === "writer-verification" && !snapshot.lockWait && snapshot.skipped !== "busy" && snapshot.state !== "succeeded") return;
        armed = true; sidecar(snapshot);
      } });
    } catch { /* telemetry never fails the sync */ }
  }
  const progress = opts.progress, total = batches.filter(batch => batch.length).length;
  // One reporter for the whole run: each publication reports its phases, but only this driver reports the terminal state.
  const report = (completed: number) => progress?.inventory({ publications: total, completed, realms: order.length,
    outcomes: realms.map(item => ({ realm: item.realm === "user" ? "user" : item.realm.slice(0, 16), outcome: item.outcome })) });
  progress?.deferFinish(true); report(0);
  let completed = 0;
  const results: SyncResult[] = [];
  let stopped: SyncResult | undefined, checkpoint: SyncResult["checkpoint"], checkpointTried = false;
  const attempt = async (batch: InventoryRealm[]): Promise<SyncResult> => {
    const stores: MemoryStore[] = [];
    try {
      for (const realm of batch) stores.push(ports.open(realm));
      return await ports.publish(stores[0]!, stores, opts);
    } catch (error) {
      return { ok: false, pushed: false, entries: 0, error: (error as Error).message, failure: { cause: "unavailable" } };
    } finally { for (const store of stores.reverse()) try { ports.close(store); } catch { /* preserve the publication result */ } }
  };
  for (const [index, batch] of batches.entries()) {
    if (!batch.length) continue;
    if (stopped) { for (const realm of batch) realms.push({ realm: label(realm), outcome: "not-run" }); continue; }
    if (opts.signal?.aborted) {
      // #657: the first batch of a resumed run is a retained attempt that may already have published, so it stays unknown.
      const retainedFirst = index === 0 && resumed !== undefined;
      stopped = retainedFirst
        ? { ok: false, pushed: false, entries: 0, error: PLACEMENT_RETAINED_STOP_MESSAGE, failure: { cause: "stopped" }, placementPublication: { outcome: "unknown", withheld: 0, exported: 0, policyCeiling: "last-positive-check-before-in-flight-push" } }
        : { ok: false, pushed: false, entries: 0, error: placementStoppedMessage(results.length ? "between publications" : "start of the run"), failure: { cause: "stopped" } };
      for (const realm of batch) realms.push({ realm: label(realm), outcome: retainedFirst ? "unknown" : "not-run", ...(retainedFirst ? { publication: index + 1 } : {}) });
      stopInfo = { first: pairHint(batch[0]!), outcome: retainedFirst ? "unknown" : "not-run", cause: "stopped" };
      continue;
    }
    let result = await attempt(batch);
    // #578 Q2: by here the publication has returned, so its transport released every mutation and sync lock it took
    // (sync-placement-transport.ts finally) and `attempt` closed the stores it opened. The checkpoint fence takes those
    // same locks again in this process; running it any earlier would wait on our own locks until busy_timeout.
    if (!result.ok && !checkpointTried && ports.checkpointOnBound && result.placementPublication?.bound?.kind === "journal-objects") {
      checkpointTried = true;
      const ran = await ports.checkpointOnBound();
      if (ran.ok) {
        // The checkpoint makes a successful retry a new attempt; discard only the superseded failure, while keeping
        // terminal deferral so the retry can report its own failure after inventory outcomes are complete.
        progress?.deferFinish(true);
        checkpoint = { window: ran.window, objectsBefore: ran.objectsBefore, objectsAfter: ran.objectsAfter }; result = await attempt(batch);
      }
      else result = { ...result, error: [result.error, ran.message].filter(Boolean).join(" "), failure: { cause: "checkpoint-refused" } };
    }
    results.push(result);
    // #657: a batch stopped before any attempt existed did not run; "not-run" keeps the sidecar readable by N-1 status readers.
    const outcome: PlacementRealmOutcome = result.skipped ? "not-run" : result.ok ? result.placementPublication?.outcome ?? "not-needed" : result.placementPublication?.outcome === "unknown" ? "unknown"
      : result.failure?.cause === "stopped" ? "not-run" : "failed";
    for (const realm of batch) realms.push({ realm: label(realm), outcome, publication: index + 1 });
    if (!result.ok || result.skipped) {
      stopped = result;
      // #878: a busy lock met while stopping reads as stopped to every caller, but is a busy skip for the resume hint.
      const busy = (result as unknown as Record<symbol, unknown>)[placementStoppedBusy] === true;
      stopInfo = { first: pairHint(batch[0]!), outcome, ...(busy ? { cause: "busy" } : result.failure?.cause ? { cause: result.failure.cause } : {}) };
    }
    else completed++;
    report(completed);
  }
  if (stopped) report(completed);
  progress?.deferFinish(false);
  if (stopped?.skipped) progress?.skipBusy();
  else if (stopped) progress?.finish(opts.signal?.aborted ? "cancelled" : "failed", opts.signal?.aborted ? "cancelled" : "unavailable");
  else progress?.finish("succeeded");
  const totals = sum(results), last = stopped ?? results.at(-1);
  const base: SyncResult = last ? { ...last } : { ok: true, pushed: false, entries: 0 };
  const resumeInfo: PlacementResumeInfo = { canonical: placementInventoryBatches(local).map(batch => batch.map(pairHint)), ok: !stopped, completed,
    skipped: stopped?.skipped !== undefined, ...(stopInfo ? { stop: stopInfo } : {}) };
  const out = { ...base, ok: stopped?.ok ?? true, pushed: totals.pushed, entries: totals.entries, ...(checkpoint ? { checkpoint } : {}),
    ...(base.placementPublication ? { placementPublication: { ...base.placementPublication, exported: totals.exported, withheld: totals.withheld } } : {}),
    ...(stopped?.error !== undefined ? { error: stopped.error } : {}), ...(held.length ? { warning: [base.warning, ...held.map(realm => localKeyOptInMessage(realm.key))].filter(Boolean).join(" ") } : {}), placementRealms: realms };
  // Not enumerable and symbol-keyed: never part of a JSON result.
  Object.defineProperty(out, placementResumeInfo, { value: resumeInfo, enumerable: false });
  return out;
}
