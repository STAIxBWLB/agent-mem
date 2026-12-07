import { platform } from "node:os";
import { assertPurgeSidecarsClosed, decodePurgeHandleProof, type PurgeHandleOptions, type PurgeHandleProof } from "./purge-handles.ts";
import { remotePurgeRefusal } from "./purge-remote-refusal.ts";
export { assertPurgeMatcherPlatform } from "./purge-matcher.ts";
import { purgeSurvivorSegments } from "./purge-replay.ts";
import type { PlacementActivationOwner } from "./sync-placement-activation-proof.ts";
import { validatePlacementBaseV2 } from "./sync-placement-format.ts";
import { canonicalJSON, hashJSON } from "./generation.ts";
import { openPurgeMatcher, previewPurgeMatches, revalidatePurgeSidecars, type PurgeSidecarMatch, type PurgeSidecarSource } from "./purge-matcher.ts";
import { previewOwnedSyncPlacementSources, previewSyncPlacementSources, type PlacementReplaySegment, type PlacementSourcePreview } from "./sync-placement-capture.ts";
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

function closure(source: PlacementSourcePreview, entryId: string, announced?: readonly PurgeRow[]): PurgeRow[] {
  const rows = new Map<string, { rowHash: string; target: boolean }>();
  const edges = new Map<string, Set<string>>();
  const prunes: { id: string; targets: string[] }[] = [];
  const track = (id: string, rowHash: string, target: boolean, refs: readonly (string | undefined)[]) => {
    const prior = rows.get(id);
    if (prior && (prior.rowHash !== rowHash || prior.target !== target)) return ambiguous();
    rows.set(id, { rowHash, target });
    for (const ref of refs) if (ref && ID.test(ref)) {
      let dependents = edges.get(ref);
      if (!dependents) edges.set(ref, dependents = new Set());
      dependents.add(id);
    }
  };
  for (const { row, key } of source.rows.values()) {
    // A separately authored successor survives when only its optional supersedes pointer names the target.
    const refs = row.op === "note" ? [row.promotedFrom] : row.op === "goal" ? row.dependsOn
      : [row.target, row.op === "supersede" ? row.by : row.op === "suggest" ? row.by?.split(":").at(-1) : undefined];
    track(row.id, key.rowHash, row.op === "note" || row.op === "goal", refs);
  }
  for (const { row, key } of source.specialRows.values()) {
    if (row.op === "vault_link") track(row.id, key.rowHash, false, [row.target]);
    else {
      track(row.id, key.rowHash, false, row.targets.flatMap(target => [target.id, target.basis.id]));
      prunes.push({ id: row.id, targets: row.targets.map(target => target.id) });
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
  if (prunes.some(prune => removed.has(prune.id) && prune.targets.some(target => !removed.has(target)))) return ambiguous();
  // ponytail: survivor prune and vault_link IDs bind the predecessor generation. #189 can add a sealed
  // predecessor witness once replay and placement source capture have a reviewed way to verify it.
  for (const { row } of source.specialRows.values()) {
    if (!removed.has(row.id)) throw new Error(
      /* refusal-by-design: operator-knowledge a surviving generation-bound row needs a reviewed predecessor witness. */
      `Purge would retain a generation-bound ${row.op} row; leave its generation in place and see docs/purge-design.md.`,
    );
  }
  return [...removed].filter(id => rows.has(id)).sort().map(id => ({ id, rowHash: rows.get(id)!.rowHash }));
}

function unreachedLocations(hasSidecars: boolean): string[] {
  return ["old remote and retained history", "other machines", "legacy and historical copies", "work lists", "spools", "exports and backups",
    hasSidecars ? "capture and candidates outside the selected matches" : "capture and candidates"];
}

function collectPurgeSources(source: PlacementSourcePreview, entryId: string, matchFile?: string, announced?: readonly PurgeRow[], proofOptions?: PurgeHandleOptions) {
  if (!ID.test(entryId)) throw new Error("Purge preview requires a full 32-character entry ID; check the identifier with amem show.");
  const epoch = source.activeHead;
  if (!epoch || placementCheckpointPending(source.home, epoch)) return unavailable();
  const journalToken = placementWriterJournalToken(source.home, epoch);
  const journal = readPlacementJournal(source.home, epoch);
  if (journal.pending || journal.publicationReservation) return unavailable();
  const writers = readEffectiveSyncPlacementWriters(source.home);
  const remove = closure(source, entryId, announced);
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
  return { plan: sealed, source, journal, writers };
}

export function planPurge(home: string, input: { entryId: string; matchFile?: string; savedHandleProof?: PurgeHandleOptions }): PurgePreview {
  if (!ID.test(input.entryId)) throw new Error("Purge preview requires a full 32-character entry ID; check the identifier with amem show.");
  return collectPurgeSources(previewSyncPlacementSources(home), input.entryId, input.matchFile, undefined, input.savedHandleProof).plan;
}

/** The complete local admitted source proves absent announced IDs; effects stay limited to present matches. */
export function planPeerLocalPurge(home: string, announced: readonly PurgeRow[]): PurgePreview {
  if (!announced.length || announced.length > 1000 || announced.some(row => !ID.test(row.id) || !HASH.test(row.rowHash))) return unavailable();
  return collectPurgeSources(previewSyncPlacementSources(home), announced[0]!.id, undefined, announced).plan;
}

/** Re-read the approved curated closure while holding the placement activation owner capability. */
export function revalidatePurgePlan(home: string, approved: PurgePreview, owner: PlacementActivationOwner, announced?: readonly PurgeRow[]) {
  const segments: PlacementReplaySegment[] = [];
  const current = collectPurgeSources(previewOwnedSyncPlacementSources(home, owner, segment => segments.push(segment)), approved.entryId, undefined, announced);
  if (canonicalJSON(current.plan.source) !== canonicalJSON(approved.source) || canonicalJSON(current.plan.remove) !== canonicalJSON(approved.remove)) {
    throw new Error("Purge sources or placement evidence changed after preview; run amem purge <full-entry-id> to review the current plan.");
  }
  return { ...current, survivors: purgeSurvivorSegments(segments, current.plan.remove) };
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
