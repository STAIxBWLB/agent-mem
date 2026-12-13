/**
 * Preview and apply a same-epoch realm admission (#448 AC2-AC4).
 *
 * A curated realm that appeared after activation is admitted by a person command: a dry-run report first, then one
 * explicit apply. The report reads the activation, the extension chain, the writer history, the journal anchors and the
 * target realm's own source facts and writes nothing. Apply re-reads every one of those facts under the live profile and
 * mutation fences, retains a frozen intent, completes the realm's empty curated metadata and appends one extension
 * record carrying the same proofs activation used for the realms it named.
 *
 * The record is the shape activation produced, so a later reader needs no new verification: an admitted realm is
 * indistinguishable from an activated one. Retained activation metadata is never rewritten, nothing is appended twice,
 * and a chain that no longer matches the frozen intent fails closed with the cause and the recovery command.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hashJSON, readProfileJSON } from "./generation.ts";
import { assertMutationHandle, type MutationHandle } from "./mutation.ts";
import { realPath } from "./platform.ts";
import { readShardDescriptor, assertCuratedShardLayout, shardDir } from "./shard.ts";
import { assertPlacementActivationOwner, type PlacementActivationOwner } from "./sync-placement-activation-proof.ts";
import { placementFenceDirectories } from "./sync-placement-writer-renewal.ts";
import { withPlacementMutationFences, PlacementInventoryFenceError } from "./sync-placement-activation-locks.ts";
import { readActivePlacementBinding, type ActivePlacementBinding } from "./sync-placement-active.ts";
import { PlacementPendingSourceError, PlacementSourceBoundError, previewOwnedSyncPlacementSources, previewSyncPlacementSources } from "./sync-placement-capture.ts";
import { projectDirectorySnapshot, ProjectDirectoryBoundError, PLACEMENT_PROJECT_ENTRY_LIMIT, PLACEMENT_REALM_LIMIT } from "./sync-placement-project-directories.ts";
import type { InspectionBound } from "./inspection-bound.ts";
import { readPlacementRuntimeMarkers } from "./sync-placement-guard.ts";
import { readPlacementWriterJournalAnchors } from "./sync-placement-journal-storage.ts";
import { resolvePlacementWindow } from "./sync-placement-checkpoint-storage.ts";
import { SyncPlacementJournalError } from "./sync-placement-journal-format.ts";
import { createRealmExtension, REALM_EXTENSION_SCHEMA, RealmExtensionFormatError, type RealmExtension } from "./sync-placement-realm-extension-format.ts";
import { readRealmExtensionHistory, type RealmExtensionBinding, type RealmExtensionHistory } from "./sync-placement-realm-extension-storage.ts";
/** A zero-byte extension log is the pre-write state of a retained admission for this epoch, never an unknown chain. */
const emptyLogAllowed = (home: string, binding: RealmExtensionBinding): boolean => retainedAdmissionCoversEmptyLog(home, binding.epochHash, binding.activationHash);
import { readEffectiveRealmInventory, retainedAdmissionCoversEmptyLog } from "./sync-placement-realm-effective.ts";
import { createRealmIntent, REALM_INTENT_SCHEMA, type RealmIntent } from "./sync-placement-realm-intent-format.ts";
import { clearRealmIntent, clearRealmIntentStages, inspectRealmIntentStages, readRealmIntent, writeRealmIntent } from "./sync-placement-realm-intent-storage.ts";
import { pendingRealmInventory } from "./sync-placement-realm-pending.ts";
import { clearRealmProof, hasRealmProofStage, inspectRealmProofStage, readRealmProof, writeRealmProof } from "./sync-placement-realm-proof.ts";
import { attributeTornRealmAppend } from "./sync-placement-realm-attribution.ts";
import { appendRealmExtension, discardRealmExtensionTail, ensureCuratedRealmMetadata } from "./sync-placement-realm-admission-storage.ts";
import { readWriterHistory } from "./sync-placement-writer-history.ts";
import { activePlacementWriterContext } from "../sync-placement-writer-context.ts";
import { writerInventoryGenesis } from "./sync-placement-writer-revision-format.ts";
import type { SyncPlacementRealmBinding } from "./sync-placement-plan.ts";

const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const empty = digest("");
const MACHINE_ID = /^[0-9a-f]{16}$/;

/** `not-local` is a state both 0.28.2 and the #450 driver already report: no curated shard yet, so nothing to admit yet. */
export type RealmAdmissionState = "admissible" | "already-admitted" | "not-local" | "unavailable";
/** Everything the intent and record would pin; identifiers and hashes only, never a project key or a row. */
export interface RealmAdmissionNext {
  mode: "new" | "existing";
  sequence: number; previousHash: string; previousLogBytes: number; previousLogHash: string;
  writerHash: string; journal: { sequence: number; headHash: string };
  bindingHash?: string; descriptorHash?: string; sourceHash?: string;
  aliasesHash: string; policyHash: string;
}
export interface RealmAdmissionPreview { realm: string; state: RealmAdmissionState; next?: RealmAdmissionNext }
export interface RealmAbandonPlan { realm: string; state: "abandonable" | "committed" | "none" | "unavailable"; sequence?: number; discards?: number; staged?: number; nextStep?: string }
export type RealmAdmissionMode = "apply" | "resume" | "abandon";
export type RealmAdmissionStage = "after-intent" | "after-metadata" | "after-proof" | "after-append";
export interface RealmAdmissionOptions {
  mode: RealmAdmissionMode; confirm?: boolean;
  /** Internal remote-adoption anchors; callers without a staged remote retain the existing flow. */
  expectedRemoteAnchors?: { writerHash: string; inventoryHead: string; journalSequence: number; journalHead: string };
  /** Internal fault seam between durable steps; the CLI never supplies it. */
  checkpoint?(stage: RealmAdmissionStage): void | Promise<void>;
}
export interface RealmAdmissionResult {
  mode: RealmAdmissionMode; state: "admitted" | "already-admitted" | "abandoned" | "retained";
  realm: string; sequence?: number; headHash?: string; created?: boolean; discarded?: number; staged?: number; nextStep?: string;
}
export class RealmAdmissionError extends Error {
  constructor(readonly causeClass: "readers" | "busy" | "changed" | "pending" | "pending-intent" | "committed" | "metadata" | "bound",
    readonly retainedRealm?: string, readonly bound?: InspectionBound, readonly nextStep?: string) {
    super(causeClass === "bound" && bound
      ? `Sync placement realm admission is refused by the ${bound.kind} source bound (observed ${bound.observed}, limit ${bound.limit}); the existing activated realms keep syncing. ${nextStep ?? action(causeClass)}`
      : causeClass === "pending-intent" && nextStep
        ? `Sync placement realm admission is blocked by a pending source operation; the existing activated realms keep syncing. ${nextStep}`
        : `Sync placement realm admission is ${causeClass === "readers" ? "blocked by live readers" : causeClass}${retainedRealm ? `; retained realm keyHash=${retainedRealm}` : ""}; the existing activated realms keep syncing. ${action(causeClass)}`);
    this.name = "RealmAdmissionError";
  }
}
function action(causeClass: RealmAdmissionError["causeClass"]): string {
  if (causeClass === "pending") return "An admission intent is retained: run amem migrate --sync-placement --admit <project> --resume, or review amem migrate --sync-placement --admit <project> --abandon before confirming it.";
  if (causeClass === "pending-intent") return "Complete or review the operation blocking placement source capture, then rerun amem migrate --sync-placement --admit <project> --dry-run.";
  if (causeClass === "committed") return "The extension chain no longer matches the frozen intent: run amem migrate --sync-placement --admit <project> --resume to complete or clean up the retained attempt, and keep --abandon --confirm for an append that never committed.";
  if (causeClass === "changed") return "Re-read the home with amem migrate --sync-placement --admit <project> --dry-run and apply the reviewed append.";
  if (causeClass === "metadata") return "Inspect the local placement and curated metadata it names, then run amem migrate --sync-placement --admit <project> --dry-run.";
  if (causeClass === "busy") return "Wait for the operation holding the lock (amem sync --status), then run amem migrate --sync-placement --admit <project> --dry-run.";
  if (causeClass === "bound") return "Retain the inputs and request a reviewed bounded placement source capture before retrying amem migrate --sync-placement --admit <project> --dry-run.";
  return "Close cooperating readers and writers, then run amem migrate --sync-placement --admit <project> --dry-run.";
}
function fail(causeClass: RealmAdmissionError["causeClass"]): never { throw new RealmAdmissionError(causeClass); }
function assertNoPendingAdmission(home: string, ownRealm?: string): void {
  const pending = pendingRealmInventory(home);
  if (pending.unknown) fail("pending");
  const other = pending.hashes.find(key => key !== ownRealm);
  if (other) throw new RealmAdmissionError("pending", other);
}
const RETAINED_ADMISSION_BOUND_NEXT = "Preview eligible empty shards with amem gc --empty-shards, then run amem gc --empty-shards --confirm. After the home is within the placement cap, run amem migrate --sync-placement --admit <project> --resume or review and confirm amem migrate --sync-placement --admit <project> --abandon --confirm.";
function rethrow(error: unknown, home?: string, project?: string): never {
  if (error instanceof PlacementPendingSourceError) throw new RealmAdmissionError("pending-intent", undefined, undefined, error.nextStep);
  const sourceError = error instanceof ProjectDirectoryBoundError
    ? new PlacementSourceBoundError({ kind: error.kind, observed: error.observed, limit: error.limit }) : error;
  if (sourceError instanceof RealmAdmissionError || sourceError instanceof RealmExtensionFormatError || sourceError instanceof SyncPlacementJournalError && sourceError.code === "checkpoint-pending") throw sourceError;
  if (sourceError instanceof PlacementSourceBoundError && sourceError.bound) {
    let retained = false;
    if (home && project) try { retained = readRealmIntent(home, digest(project)) !== undefined; } catch { /* Keep the original bound if a retained intent is unreadable. */ }
    const nextStep = retained && sourceError.bound.kind === "source-files"
      && (sourceError.bound.limit === PLACEMENT_PROJECT_ENTRY_LIMIT || sourceError.bound.limit === PLACEMENT_REALM_LIMIT)
      ? RETAINED_ADMISSION_BOUND_NEXT : sourceError.nextStep;
    throw new RealmAdmissionError("bound", undefined, sourceError.bound, nextStep);
  }
  if (sourceError instanceof PlacementInventoryFenceError) fail(sourceError.causeClass);
  if (sourceError instanceof Error && sourceError.message === "profile lock held by a live or unknown owner") fail("busy");
  return fail("metadata");
}

function realmBinding(active: ActivePlacementBinding): RealmExtensionBinding {
  return { epochHash: active.profile.placementHead, activationHash: active.activation.seal, homeHash: active.epoch.homeHash,
    generation: active.epoch.generation,
    initialProjectHashes: active.activation.realms.flatMap(realm => realm.scope === "project" ? [realm.keyHash] : []) };
}
/** The writer history reads exactly four identity fields; an extension binding carries one more. */
function writerBinding(binding: RealmExtensionBinding): { epochHash: string; activationHash: string; homeHash: string; generation: string } {
  return { epochHash: binding.epochHash, activationHash: binding.activationHash, homeHash: binding.homeHash, generation: binding.generation };
}
function activeBinding(home: string): ActivePlacementBinding {
  const markers = readPlacementRuntimeMarkers(home), active = readActivePlacementBinding(home, markers.profile, markers.shards);
  if (!active) throw Error("sync placement is not active in this home; there is no inventory to admit a realm into");
  return active;
}
function assertCheckpointClear(home: string): void {
  const active = activeBinding(home);
  try { if (resolvePlacementWindow(home, active.profile.placementHead).pending) throw new SyncPlacementJournalError("checkpoint-pending"); }
  catch (error) { if (error instanceof SyncPlacementJournalError && error.code === "pending") throw new SyncPlacementJournalError("checkpoint-pending"); throw error; }
}
function machineIdentity(home: string): { id: string; label: string } {
  const machine = readProfileJSON(join(home, "machine.json")) as { id?: unknown; label?: unknown } | undefined;
  const id = machine?.id, label = machine?.label;
  if (typeof id !== "string" || !MACHINE_ID.test(id)) fail("metadata");
  return { id, label: typeof label === "string" ? label : id };
}
function inForce(home: string, realm: string): boolean {
  try { return readEffectiveRealmInventory(home, activeBinding(home)).realms.some(item => item.scope === "project" && item.keyHash === realm); }
  catch { return false; }
}

/** Refuse a realm admission before any write when its prospective directory listing or realm count is over cap. */
function assertAdmissionCapacity(home: string, project: string): void {
  const directoryError = (error: unknown): unknown => error instanceof ProjectDirectoryBoundError
    ? new PlacementSourceBoundError({ kind: error.kind, observed: error.observed, limit: error.limit }) : error;
  let snapshot: ReturnType<typeof projectDirectorySnapshot>;
  try { snapshot = projectDirectorySnapshot(join(home, "projects")); }
  catch (error) { throw directoryError(error); }
  const target = snapshot.entries.find(entry => entry.name === digest(project).slice(0, 16));
  const entries = snapshot.entries.length + (target ? 0 : 1);
  const realms = snapshot.entries.filter(entry => entry.hasGeneration).length + 1 + (target?.hasGeneration ? 0 : 1);
  try { snapshot.assertUnchanged(); } catch (error) { throw directoryError(error); }
  if (entries > PLACEMENT_PROJECT_ENTRY_LIMIT) {
    throw new PlacementSourceBoundError({ kind: "source-files", observed: entries, limit: PLACEMENT_PROJECT_ENTRY_LIMIT });
  }
  if (realms > PLACEMENT_REALM_LIMIT) {
    throw new PlacementSourceBoundError({ kind: "source-files", observed: realms, limit: PLACEMENT_REALM_LIMIT });
  }
}

/** Every realm identity is a hash here, so only identifiers leave this module. */
function inspectRealmAdmission(home: string, project: string, owner?: PlacementActivationOwner): RealmAdmissionPreview {
  const realm = digest(project), active = activeBinding(home), binding = realmBinding(active);
  let effective: readonly SyncPlacementRealmBinding[];
  try { effective = readEffectiveRealmInventory(home, active).realms; } catch { return { realm, state: "unavailable" }; }
  if (effective.some(item => item.scope === "project" && item.keyHash === realm)) return { realm, state: "already-admitted" };
  // A scaffold whose fixed paths are not real directories and private files cannot be completed: completing it would create
  // files through a symlink (a restored `legacy` is the easy case). Refuse before an intent or any metadata write, as the
  // same `unavailable` the other unusable states report.
  try { assertCuratedShardLayout(home, { project }); } catch { return { realm, state: "unavailable" }; }
  const descriptor = readShardDescriptor(home, realm.slice(0, 16));
  if (descriptor && digest(descriptor.key) !== realm) return { realm, state: "unavailable" };
  const curated = descriptor !== undefined && existsSync(join(shardDir(home, descriptor.key), "generation.json"));
  assertAdmissionCapacity(home, project);
  // Strict: an unattributed or torn chain is not something a preview or an intent may append over.
  let history: RealmExtensionHistory;
  try { history = readRealmExtensionHistory(home, binding, { allowEmptyLog: emptyLogAllowed(home, binding) }); } catch { return { realm, state: "unavailable" }; }
  const source = owner ? previewOwnedSyncPlacementSources(home, owner) : previewSyncPlacementSources(home);
  const captured = source.base.realms.find(item => item.scope === "project" && item.keyHash === realm);
  if (curated !== (captured !== undefined)) return { realm, state: "unavailable" };
  const journal = readPlacementWriterJournalAnchors(home, binding.epochHash);
  if (journal.epoch.homeHash !== binding.homeHash || journal.activation.seal !== binding.activationHash) return { realm, state: "unavailable" };
  const writers = readWriterHistory(home, writerBinding(binding));
  const writerHash = writers.commits.at(-1)?.seal ?? writerInventoryGenesis(binding.epochHash, binding.activationHash);
  const headHash = journal.sequence ? journal.records[journal.sequence - 1]!.seal : binding.epochHash;
  // The facts and the anchors must still hold when the report leaves this function.
  source.assertSourcesUnchanged(); history.assertCurrent(); writers.assertCurrent();
  const next: RealmAdmissionNext = { mode: curated ? "existing" : "new",
    sequence: history.records.length + 1, previousHash: history.headHash,
    previousLogBytes: history.logBytes.length, previousLogHash: history.logBytes.length ? digest(history.logBytes) : empty,
    writerHash, journal: { sequence: journal.sequence, headHash },
    aliasesHash: source.base.aliasesHash, policyHash: source.base.policyHash,
    ...(captured ? { bindingHash: captured.bindingHash, descriptorHash: hashJSON(descriptor), sourceHash: source.base.sourceHash } : {}) };
  return { realm, state: curated ? "admissible" : "not-local", next };
}
/** A dry-run report only: no fence, no intent, no curated metadata and no appended byte. */
export function previewRealmAdmission(homeInput: string, project: string): RealmAdmissionPreview {
  const home = realPath(homeInput);
  activeBinding(home); // a home without active placement keeps its own message instead of a metadata class
  try { return inspectRealmAdmission(home, project); } catch (error) { return rethrow(error, home, project); }
}
/** Person abandon preview: what a confirmed abandon would remove, and whether the append already committed. */
export function planRealmAbandon(homeInput: string, project: string): RealmAbandonPlan {
  const realm = digest(project);
  try {
    const home = realPath(homeInput), binding = realmBinding(activeBinding(home)), intent = readRealmIntent(home, realm);
    const stages = inspectRealmIntentStages(home, realm);
    if (stages.length) {
      // A stage is independent of an installed intent or committed record; never discard an unattributed log tail.
      readRealmExtensionHistory(home, binding, { allowEmptyLog: emptyLogAllowed(home, binding), attributeTorn: evidence => attributeTornRealmAppend(home, binding, evidence) });
      return { realm, state: "abandonable", staged: stages.length, discards: stages.reduce((sum, stage) => sum + stage.size, 0) };
    }
    if (!intent) return { realm, state: "none", nextStep: "no admission intent is retained for this realm" };
    readRealmProof(home, intent); // A malformed retained proof is not a clean abandon preview.
    if (hasRealmProofStage(home, intent)) {
      try {
        if (!inspectRealmProofStage(home, intent)) return { realm, state: "unavailable", sequence: intent.sequence };
      } catch { return { realm, state: "unavailable", sequence: intent.sequence }; }
    }
    const history = readRealmExtensionHistory(home, binding, { allowEmptyLog: emptyLogAllowed(home, binding), attributeTorn: () => true });
    if (history.records.length + 1 > intent.sequence) return { realm, state: "committed", sequence: intent.sequence, nextStep: "amem migrate --sync-placement --admit <project> --resume" };
    if (history.records.length + 1 < intent.sequence || history.headHash !== intent.previousHash
      || history.logBytes.length !== intent.previousLogBytes || digest(history.logBytes) !== intent.previousLogHash)
      return { realm, state: "unavailable", sequence: intent.sequence };
    if (history.torn.length && !attributeTornRealmAppend(home, binding, { prefix: history.logBytes, tail: history.torn, sequence: intent.sequence, headHash: history.headHash }))
      return { realm, state: "unavailable", sequence: intent.sequence };
    return { realm, state: "abandonable", sequence: intent.sequence, discards: history.torn.length };
  } catch (error) { return rethrow(error); }
}

/** The intent is the frozen review: position, anchors and proofs, plus the target the person named. */
function intentFor(home: string, project: string, next: RealmAdmissionNext, binding: RealmExtensionBinding): RealmIntent {
  const machine = machineIdentity(home), existing = next.mode === "existing";
  return createRealmIntent({ schema: REALM_INTENT_SCHEMA, home, project, keyHash: digest(project), machine: machine.id,
    epochHash: binding.epochHash, activationHash: binding.activationHash, homeHash: binding.homeHash, generation: binding.generation,
    sequence: next.sequence, previousHash: next.previousHash, previousLogBytes: next.previousLogBytes, previousLogHash: next.previousLogHash,
    mode: next.mode, descriptorHash: existing ? next.descriptorHash! : null, sourceHash: existing ? next.sourceHash! : null,
    aliasesHash: next.aliasesHash, policyHash: next.policyHash, writerHash: next.writerHash, journal: next.journal });
}
/** `realm.bindingHash` is the one field the intent omits, so a record can never be rebuilt from an intent alone. */
function recordFor(intent: RealmIntent, capturedBinding: string, sourceHash: string): RealmExtension {
  return createRealmExtension({ schema: REALM_EXTENSION_SCHEMA, epochHash: intent.epochHash, activationHash: intent.activationHash,
    homeHash: intent.homeHash, generation: intent.generation, sequence: intent.sequence, previousHash: intent.previousHash,
    realm: { scope: "project", keyHash: intent.keyHash, bindingHash: capturedBinding },
    sourceHash: intent.sourceHash ?? sourceHash, aliasesHash: intent.aliasesHash, policyHash: intent.policyHash,
    writerHash: intent.writerHash, journal: intent.journal });
}
/** The seal already occupying the intent's position, or undefined while that position is still free. */
function installedSeal(home: string, binding: RealmExtensionBinding, intent: RealmIntent): string | undefined {
  let history: RealmExtensionHistory;
  try { history = readRealmExtensionHistory(home, binding, { allowEmptyLog: emptyLogAllowed(home, binding) }); } catch { return undefined; }
  const existing = history.records[intent.sequence - 1];
  if (!existing) return undefined;
  if (existing.previousHash !== intent.previousHash || existing.realm.keyHash !== intent.keyHash) fail("committed");
  return existing.seal;
}
/** Anchors frozen by the intent must still be ancestors of the live history, or the record could never be folded. */
function assertAnchors(home: string, binding: RealmExtensionBinding, intent: RealmIntent): void {
  const journal = readPlacementWriterJournalAnchors(home, binding.epochHash);
  if (journal.epoch.homeHash !== binding.homeHash || journal.activation.seal !== binding.activationHash
    || journal.sequence < intent.journal.sequence
    || (intent.journal.sequence ? journal.records[intent.journal.sequence - 1]?.seal : binding.epochHash) !== intent.journal.headHash) fail("committed");
  const heads = [writerInventoryGenesis(binding.epochHash, binding.activationHash), ...readWriterHistory(home, writerBinding(binding)).commits.map(commit => commit.seal)];
  if (!heads.includes(intent.writerHash)) fail("committed");
}

export async function applyRealmAdmission(homeInput: string, project: string, options: RealmAdmissionOptions): Promise<RealmAdmissionResult> {
  let home: string;
  try { home = realPath(homeInput); } catch { throw Error("Sync placement memory home is unavailable; select an existing private home and run amem migrate --sync-placement --admit <project> --dry-run."); }
  const realm = digest(project), projectPrefix = realm.slice(0, 16);
  assertCheckpointClear(home);
  if (options.mode === "abandon") {
    const plan = planRealmAbandon(home, project);
    if (plan.state === "none") return { mode: "abandon", state: "already-admitted", realm, nextStep: plan.nextStep };
    if (plan.state !== "abandonable") fail(plan.state === "committed" ? "committed" : "metadata");
    if (options.confirm !== true) return { mode: "abandon", state: "retained", realm, sequence: plan.sequence, discarded: plan.discards,
      ...(plan.staged ? { staged: plan.staged } : {}), nextStep: "confirm amem migrate --sync-placement --admit <project> --abandon --confirm" };
    const stages = plan.staged ? inspectRealmIntentStages(home, realm) : undefined;
    if (plan.staged && stages?.length !== plan.staged) fail("changed");
    try {
      return await withPlacementMutationFences(home, directories(home, projectPrefix), async (mutation, owner) => {
        assertCheckpointClear(home);
        const binding = realmBinding(activeBinding(home)), intent = readRealmIntent(home, realm);
        const check = () => { assertPlacementActivationOwner(owner, home); assertMutationHandle(mutation, home); assertCheckpointClear(home); }, proof = { mutation, assertCurrent: check };
        if (stages) {
          readRealmExtensionHistory(home, binding, { allowEmptyLog: emptyLogAllowed(home, binding), attributeTorn: evidence => attributeTornRealmAppend(home, binding, evidence) });
          clearRealmIntentStages(home, realm, stages, proof);
          return { mode: "abandon" as const, state: "abandoned" as const, realm, staged: stages.length,
            discarded: stages.reduce((sum, stage) => sum + stage.size, 0), nextStep: intent
              ? "amem migrate --sync-placement --admit <project> --resume" : "amem migrate --sync-placement --admit <project> --dry-run" };
        }
        if (!intent) return fail("changed");
        const { discarded } = discardRealmExtensionTail(home, binding, intent, proof);
        clearRealmProof(home, intent, proof);
        clearRealmIntent(home, intent, proof);
        return { mode: "abandon" as const, state: "abandoned" as const, realm, sequence: intent.sequence, discarded,
          nextStep: "amem migrate --sync-placement --admit <project> --dry-run" };
      }, { surface: "admit" });
    } catch (error) { return rethrow(error, home, project); }
  }
  if (options.mode === "apply") assertNoPendingAdmission(home);
  let planned: RealmAdmissionPreview | undefined;
  try { planned = options.mode === "apply" ? inspectRealmAdmission(home, project) : undefined; }
  catch (error) { return rethrow(error, home, project); }
  if (planned?.state === "already-admitted") return { mode: options.mode, state: "already-admitted", realm };
  if (planned?.state === "unavailable") fail("metadata");
  if (options.mode === "resume" && !readRealmIntent(home, realm)) {
    if (inForce(home, realm)) return { mode: options.mode, state: "already-admitted", realm };
    throw Error("No retained admission intent exists for this realm; run amem migrate --sync-placement --admit <project> --dry-run.");
  }
  try {
    return await withPlacementMutationFences(home, directories(home, projectPrefix), async (mutation, owner) => {
      assertCheckpointClear(home);
      if (options.mode === "apply") assertNoPendingAdmission(home);
      if (options.mode === "resume") assertNoPendingAdmission(home, realm);
      const binding = realmBinding(activeBinding(home));
      const check = () => { assertPlacementActivationOwner(owner, home); assertMutationHandle(mutation, home); assertCheckpointClear(home); }, proof = { mutation, assertCurrent: check };
      let intent = readRealmIntent(home, realm);
      const expected = options.expectedRemoteAnchors;
      if (intent && expected && (intent.writerHash !== expected.writerHash || intent.previousHash !== expected.inventoryHead
        || intent.journal.sequence !== expected.journalSequence || intent.journal.headHash !== expected.journalHead)) fail("changed");
      if (intent && options.mode === "apply") fail("pending");
      if (!intent && options.mode === "resume") {
        if (inForce(home, realm)) return { mode: options.mode, state: "already-admitted" as const, realm };
        throw Error("No retained admission intent exists for this realm; run amem migrate --sync-placement --admit <project> --dry-run.");
      }
      if (intent) {
        assertAnchors(home, binding, intent);
        const committed = installedSeal(home, binding, intent);
        if (committed !== undefined) {
          const evidence = readRealmProof(home, intent);
          if (!evidence || evidence.seal !== committed) fail("committed");
          clearRealmIntent(home, intent, proof);
          return { mode: options.mode, state: "admitted" as const, realm, sequence: intent.sequence, headHash: committed, created: false };
        }
      }
      // Stored writer hashes are history, not current install evidence. Re-measure the existing active writer inventory under the fences.
      const writer = activePlacementWriterContext(home, fileURLToPath(new URL("../..", import.meta.url)));
      const current = () => { check(); writer.attest(); check(); };
      current();
      if (!intent) {
        // Apply re-reads every fact it acts on under this fence; the earlier report only named the state.
        const fixed = inspectRealmAdmission(home, project, owner);
        if (fixed.state === "already-admitted") return { mode: options.mode, state: "already-admitted" as const, realm };
        if (!fixed.next) fail("metadata");
        if (expected && (fixed.next.writerHash !== expected.writerHash || fixed.next.previousHash !== expected.inventoryHead
          || fixed.next.journal.sequence !== expected.journalSequence || fixed.next.journal.headHash !== expected.journalHead)) fail("changed");
        intent = intentFor(home, project, fixed.next, binding);
        writeRealmIntent(home, intent, { mutation, assertCurrent: current });
        await options.checkpoint?.("after-intent");
      }
      const frozen = intent;
      // A new realm's intent has no sourceHash; a partial proof cannot prove the original source snapshot after restart.
      if (options.mode === "resume" && frozen.mode === "new" && hasRealmProofStage(home, frozen)) fail("pending");
      current();
      assertAdmissionCapacity(home, project);
      const created = ensureCuratedRealmMetadata(home, project, binding.generation, machineIdentity(home)).created;
      await options.checkpoint?.("after-metadata");
      const source = previewOwnedSyncPlacementSources(home, owner);
      const captured = source.base.realms.find(item => item.scope === "project" && item.keyHash === realm);
      if (!captured) fail("changed");
      // A frozen curated descriptor or source proof that moved since the review re-reads, never appends.
      const descriptor = readShardDescriptor(home, realm.slice(0, 16));
      if (frozen.descriptorHash !== null && (!descriptor || hashJSON(descriptor) !== frozen.descriptorHash)) fail("changed");
      if (frozen.mode === "existing" && source.base.sourceHash !== frozen.sourceHash) fail("changed");
      if (source.base.aliasesHash !== frozen.aliasesHash || source.base.policyHash !== frozen.policyHash) fail("changed");
      const record = recordFor(frozen, captured.bindingHash, source.base.sourceHash);
      const sourceProof = { mutation, assertCurrent: () => { current(); source.assertSourcesUnchanged(); current(); } };
      writeRealmProof(home, frozen, record, sourceProof);
      await options.checkpoint?.("after-proof");
      const durableProof = { mutation, assertCurrent: () => {
        sourceProof.assertCurrent();
        if (readRealmProof(home, frozen)?.seal !== record.seal) fail("changed");
        sourceProof.assertCurrent();
      } };
      appendRealmExtension(home, binding, frozen, record, durableProof);
      await options.checkpoint?.("after-append");
      clearRealmIntent(home, frozen, proof);
      return { mode: options.mode, state: "admitted" as const, realm, sequence: frozen.sequence, headHash: record.seal, created };
    }, { surface: "admit" });
  } catch (error) { return rethrow(error, home, project); }
}
function directories(home: string, projectPrefix: string): string[] {
  const realmDir = join(home, "projects", projectPrefix);
  const active = placementFenceDirectories(home, activeBinding(home));
  if (existsSync(realmDir)) active.push(realmDir);
  return active;
}
