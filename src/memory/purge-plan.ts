import { platform } from "node:os";
import { assertPurgeSidecarsClosed, decodePurgeHandleProof, type PurgeHandleOptions, type PurgeHandleProof } from "./purge-handles.ts";
import { remotePurgeRefusal } from "./purge-remote-refusal.ts";
export { assertPurgeMatcherPlatform } from "./purge-matcher.ts";
import { preparePurgeReplay, purgeSurvivorSegments } from "./purge-replay.ts";
import type { PlacementActivationOwner } from "./sync-placement-activation-proof.ts";
import { validatePlacementBaseV2 } from "./sync-placement-format.ts";
import { canonicalJSON, hashJSON } from "./generation.ts";
import { openPurgeMatcher, previewPurgeMatches, revalidatePurgeSidecars, type PurgeSidecarMatch, type PurgeSidecarSource } from "./purge-matcher.ts";
import { previewOwnedPurgeSources, previewPurgeSources, type PlacementReplaySegment,
  type PlacementSourceRow, type PlacementSpecialSourceRow } from "./sync-placement-capture.ts";
import { placementCheckpointPending } from "./sync-placement-checkpoint-storage.ts";
import { readEffectiveSyncPlacementWriters } from "./sync-placement-effective-writers.ts";
import { readPlacementJournal, placementWriterJournalToken } from "./sync-placement-journal-storage.ts";

const ID = /^[a-f0-9]{32}$/, HASH = /^[a-f0-9]{64}$/;
export const PURGE_PLAN_MAX_BYTES = 256 * 1024;
const schema = "agent-mem.purge-plan/v1";
const unavailable = (): never => { throw new Error("Purge preview cannot verify the active split placement sources; check amem doctor and resolve pending sync or migration work."); };
const ambiguous = (): never => { throw new Error(/* refusal-by-design: operator-knowledge a person must reconcile the authored provenance or preserved proof. */ "Purge removal would lose an unrelated prune proof or has ambiguous row provenance; review docs/purge-design.md."); };

export type PurgeRow = { id: string; rowHash: string };
export interface PurgePreview {
  schema: typeof schema;
  entryId: string;
  source: { epoch: string; generation: string; binding: string; writerRevision: string; journal: string };
  remove: PurgeRow[];
  sidecars: { matches: PurgeSidecarMatch[]; sources: PurgeSidecarSource[] } | null;
  handleProof?: PurgeHandleProof;
  unreached: readonly string[];
  next: string;
  seal: string;
}

type Evidence = PurgeRow & { target: boolean; refs: string[]; pruneTargets?: string[] };

/** Project one validated realm at a time. Keep the two insertion orders until journal and writer checks have passed. */
export function purgeEvidence() {
  const ordinary: Evidence[] = [], special: Evidence[] = [];
  function add(row: PlacementSourceRow["row"] | PlacementSpecialSourceRow["row"], rowHash: string) {
    const id = row.id;
    if (row.op === "prune") {
      special.push({ id, rowHash, target: false, refs: row.targets.flatMap(item => [item.id, item.basis.id]),
        pruneTargets: row.targets.map(item => item.id) });
    } else if (row.op === "vault_link") {
      special.push({ id, rowHash, target: false, refs: [row.target] });
    } else {
      // A separately authored successor survives when only its optional supersedes pointer names the target.
      const refs = row.op === "note" ? [row.promotedFrom] : row.op === "goal" ? row.dependsOn
        : [row.target, row.op === "supersede" ? row.by : row.op === "suggest" ? row.by?.split(":").at(-1) : undefined];
      ordinary.push({ id, rowHash, target: row.op === "note" || row.op === "goal",
        refs: refs.filter((ref): ref is string => !!ref && ID.test(ref)) });
    }
  }
  return { add, closure: (entryId: string, announced?: readonly PurgeRow[]) => closure(ordinary, special, entryId, announced) };
}

function closure(ordinary: Evidence[], special: Evidence[], entryId: string, announced?: readonly PurgeRow[]): PurgeRow[] {
  const rows = new Map<string, Evidence>();
  const edges = new Map<string, Set<string>>();
  for (const group of [ordinary, special]) for (const row of group) {
    const prior = rows.get(row.id);
    if (prior && (prior.rowHash !== row.rowHash || prior.target !== row.target)) return ambiguous();
    rows.set(row.id, row);
    for (const ref of row.refs) {
      let dependents = edges.get(ref);
      if (!dependents) edges.set(ref, dependents = new Set());
      dependents.add(row.id);
    }
  }
  if (!announced && !rows.get(entryId)?.target) throw new Error("The full purge ID was not found in the admitted authored sources; check the entry with amem show.");
  const selected = announced && new Set(announced.map(row => row.id));
  if (announced) for (const row of announced) {
    const local = rows.get(row.id);
    if (local && local.rowHash !== row.rowHash)
      throw remotePurgeRefusal("peer local hash differs");
  }
  // Even a missing announced parent can have a surviving dependent on this machine.
  const queue = announced ? announced.map(row => row.id) : [entryId], removed = new Set(queue);
  for (const id of queue) for (const dependent of edges.get(id) ?? []) if (!removed.has(dependent)) {
    if (selected && !selected.has(dependent))
      throw remotePurgeRefusal("peer unannounced dependent", dependent);
    removed.add(dependent);
    queue.push(dependent);
  }
  // Without a replacement proof, dropping a multi-target witness could reveal an unrelated entry.
  if (special.some(row => removed.has(row.id) && row.pruneTargets?.some(target => !removed.has(target)))) return ambiguous();
  return [...removed].filter(id => rows.has(id)).sort().map(id => ({ id, rowHash: rows.get(id)!.rowHash }));
}

function unreachedLocations(hasSidecars: boolean): string[] {
  return ["old remote and retained history", "other machines", "legacy and historical copies", "work lists", "spools", "exports and backups",
    hasSidecars ? "capture and candidates outside the selected matches" : "capture and candidates"];
}

function collectPurgeSources(source: ReturnType<typeof previewPurgeSources>, evidence: ReturnType<typeof purgeEvidence>, entryId: string,
  matchFile?: string, announced?: readonly PurgeRow[], proofOptions?: PurgeHandleOptions) {
  if (!ID.test(entryId)) throw new Error("Purge preview requires a full 32-character entry ID; check the identifier with amem show.");
  const epoch = source.activeHead;
  if (!epoch || placementCheckpointPending(source.home, epoch)) return unavailable();
  const journalToken = placementWriterJournalToken(source.home, epoch);
  const journal = readPlacementJournal(source.home, epoch);
  if (journal.pending || journal.publicationReservation) return unavailable();
  const writers = readEffectiveSyncPlacementWriters(source.home);
  const remove = evidence.closure(entryId, announced);
  const sidecars = matchFile === undefined ? null : previewPurgeMatches(source.home, validatePlacementBaseV2(source.base.profile, source.base.shards).shards.machine.id, openPurgeMatcher(matchFile));
  const handleProof = sidecars && proofOptions && platform() === "linux"
    ? assertPurgeSidecarsClosed(revalidatePurgeSidecars(source.home, validatePlacementBaseV2(source.base.profile, source.base.shards).shards.machine.id,
      sidecars).map(item => item.file), proofOptions, "preview") : undefined;
  source.assertSourcesUnchanged();
  writers.assertCurrent();
  if (placementWriterJournalToken(source.home, epoch) !== journalToken) return unavailable();
  const body: Omit<PurgePreview, "seal"> = {
    schema, entryId: announced ? remove[0]?.id ?? entryId : entryId,
    source: { epoch, generation: journal.epoch.generation, binding: hashJSON([source.markerHash, source.base.sourceHash, source.base.aliasesHash, source.base.homeHash, source.base.policyHash]),
      writerRevision: writers.revisionHash, journal: journal.headHash },
    remove, sidecars, ...(handleProof ? { handleProof } : {}),
    unreached: unreachedLocations(sidecars !== null),
    next: "Rotate or revoke the leaked credential.",
  };
  const sealed = { ...body, seal: hashJSON(body) };
  if (Buffer.byteLength(JSON.stringify(sealed, null, 2)) + 1 > PURGE_PLAN_MAX_BYTES || !HASH.test(sealed.source.writerRevision)) return unavailable();
  return { plan: sealed, source, journal, journalToken, writers };
}

export function planPurge(home: string, input: { entryId: string; matchFile?: string; savedHandleProof?: PurgeHandleOptions }): PurgePreview {
  if (!ID.test(input.entryId)) throw new Error("Purge preview requires a full 32-character entry ID; check the identifier with amem show.");
  const evidence = purgeEvidence();
  return collectPurgeSources(previewPurgeSources(home, evidence.add), evidence, input.entryId, input.matchFile, undefined, input.savedHandleProof).plan;
}

/** The complete local admitted source proves absent announced IDs; effects stay limited to present matches. */
export function planPeerLocalPurge(home: string, announced: readonly PurgeRow[], owner?: PlacementActivationOwner): PurgePreview {
  if (!announced.length || announced.length > 1000 || announced.some(row => !ID.test(row.id) || !HASH.test(row.rowHash))) return unavailable();
  const evidence = purgeEvidence();
  const source = owner ? previewOwnedPurgeSources(home, owner, evidence.add) : previewPurgeSources(home, evidence.add);
  return collectPurgeSources(source, evidence, announced[0]!.id, undefined, announced).plan;
}

type LockedPlan = ReturnType<typeof collectPurgeSources>;

/** Re-read the approved curated closure while holding the placement activation owner capability. */
export function revalidatePurgePlan(home: string, approved: PurgePreview, owner: PlacementActivationOwner,
  announced?: readonly PurgeRow[]): LockedPlan & { survivors: PlacementReplaySegment[] };
export function revalidatePurgePlan(home: string, approved: PurgePreview, owner: PlacementActivationOwner,
  announced: readonly PurgeRow[] | undefined, successorGeneration: string): LockedPlan & { replay: ReturnType<typeof preparePurgeReplay>; projectBytes: Map<string, number> };
export function revalidatePurgePlan(home: string, approved: PurgePreview, owner: PlacementActivationOwner, announced?: readonly PurgeRow[], successorGeneration?: string) {
  const segments: PlacementReplaySegment[] = [];
  const evidence = purgeEvidence(), witnessRealms = new Set<string>();
  const source = previewOwnedPurgeSources(home, owner, (row, hash, key) => {
    evidence.add(row, hash);
    if (row.op === "prune" || row.op === "vault_link") witnessRealms.add(canonicalJSON(key.realm));
  }, segment => segments.push(segment));
  const current = collectPurgeSources(source, evidence, approved.entryId, undefined, announced);
  if (canonicalJSON(current.plan.source) !== canonicalJSON(approved.source) || canonicalJSON(current.plan.remove) !== canonicalJSON(approved.remove)) {
    throw new Error("Purge sources or placement evidence changed after preview; run amem purge <full-entry-id> to review the current plan.");
  }
  if (successorGeneration === undefined) return { ...current, survivors: purgeSurvivorSegments(segments, current.plan.remove) };
  return { ...current, projectBytes: source.projectBytes, replay: preparePurgeReplay(segments, current.plan, successorGeneration, witnessRealms) };
}

/** Decode only the closed, content-free preview envelope. A valid seal is integrity, not authorization. */
export function decodePurgePlan(text: string, allowEmptyPeerCut = false): PurgePreview {
  const invalid = (): never => { throw new Error("The saved purge plan is invalid or changed; run amem purge <full-entry-id> to preview again."); };
  const record = (value: unknown, keys: readonly string[]): Record<string, unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
    const object = value as Record<string, unknown>, actual = Object.keys(object);
    return actual.length === keys.length && keys.every(key => Object.hasOwn(object, key)) ? object : invalid();
  };
  const hex = (value: unknown, pattern: RegExp): string => typeof value === "string" && pattern.test(value) ? value : invalid();
  const list = (value: unknown): unknown[] => Array.isArray(value) ? value : invalid();
  if (Buffer.byteLength(text) > PURGE_PLAN_MAX_BYTES) return invalid();
  let value: unknown;
  try { value = JSON.parse(text); } catch { return invalid(); }
  const withProof = !!value && typeof value === "object" && Object.hasOwn(value, "handleProof");
  const input = record(value, ["schema", "entryId", "source", "remove", "sidecars", "unreached", "next", "seal", ...(withProof ? ["handleProof"] : [])]);
  if (withProof && (input.sidecars === null || !(input.sidecars as { matches?: unknown[] } | undefined)?.matches?.length
    || decodePurgeHandleProof(input.handleProof)?.phase !== "preview")) return invalid();
  if (input.schema !== schema || input.next !== "Rotate or revoke the leaked credential.") return invalid();
  const entryId = hex(input.entryId, ID);
  const source = record(input.source, ["epoch", "generation", "binding", "writerRevision", "journal"]);
  hex(source.generation, ID);
  for (const key of ["epoch", "binding", "writerRevision", "journal"]) hex(source[key], HASH);
  let previous = "", hasTarget = false;
  for (const row of list(input.remove)) {
    const item = record(row, ["id", "rowHash"]), id = hex(item.id, ID);
    if (id <= previous) return invalid();
    hex(item.rowHash, HASH);
    previous = id;
    hasTarget ||= id === entryId;
  }
  if (!hasTarget && !(allowEmptyPeerCut && Array.isArray(input.remove) && input.remove.length === 0)) return invalid();
  const location = (item: Record<string, unknown>): string => {
    if (item.store === "capture") return "capture:" + hex(item.location, /^[a-f0-9]{16}$/);
    if (item.store === "candidate" && item.location === "home") return "candidate:home";
    return invalid();
  };
  if (input.sidecars !== null) {
    const sidecars = record(input.sidecars, ["matches", "sources"]), sources = new Set<string>(), matches = new Set<string>();
    for (const row of list(sidecars.sources)) {
      const item = record(row, ["store", "location", "hash"]), key = location(item);
      if (sources.has(key)) return invalid();
      hex(item.hash, HASH);
      sources.add(key);
    }
    for (const row of list(sidecars.matches)) {
      const item = record(row, ["store", "location", "id", "rowHash"]), key = location(item);
      const id = item.store === "capture" ? hex(item.id, /^[1-9][0-9]{0,15}$/) : hex(item.id, HASH);
      if (item.store === "capture" && !Number.isSafeInteger(Number(id))) return invalid();
      hex(item.rowHash, HASH);
      const identity = key + ":" + id;
      if (!sources.has(key) || matches.has(identity)) return invalid();
      matches.add(identity);
    }
  }
  if (hashJSON(input.unreached) !== hashJSON(unreachedLocations(input.sidecars !== null))) return invalid();
  const { seal, ...body } = input;
  if (hex(seal, HASH) !== hashJSON(body)) return invalid();
  return input as unknown as PurgePreview;
}
