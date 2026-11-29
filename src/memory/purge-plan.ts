import { validatePlacementBaseV2 } from "./sync-placement-format.ts";
import { hashJSON } from "./generation.ts";
import { openPurgeMatcher, previewPurgeMatches, type PurgeSidecarMatch, type PurgeSidecarSource } from "./purge-matcher.ts";
import { previewSyncPlacementSources, type PlacementSourcePreview } from "./sync-placement-capture.ts";
import { placementCheckpointPending } from "./sync-placement-checkpoint-storage.ts";
import { readEffectiveSyncPlacementWriters } from "./sync-placement-effective-writers.ts";
import { readPlacementJournal, placementWriterJournalToken } from "./sync-placement-journal-storage.ts";

const ID = /^[a-f0-9]{32}$/, HASH = /^[a-f0-9]{64}$/;
export const PURGE_PLAN_MAX_BYTES = 256 * 1024;
const schema = "agent-mem.purge-plan/v1";
const unavailable = (): never => { throw new Error("Purge preview cannot verify the active split placement sources; check amem doctor and resolve pending sync or migration work."); };
const ambiguous = (): never => { throw new Error(/* refusal-by-design: operator-knowledge a person must reconcile the authored provenance or preserved proof. */ "Purge removal would lose an unrelated prune proof or has ambiguous row provenance; review docs/purge-design.md."); };

type PurgeRow = { id: string; rowHash: string };
export interface PurgePreview {
  schema: typeof schema;
  entryId: string;
  source: { epoch: string; generation: string; binding: string; writerRevision: string; journal: string };
  remove: PurgeRow[];
  sidecars: { matches: PurgeSidecarMatch[]; sources: PurgeSidecarSource[] } | null;
  unreached: readonly string[];
  next: string;
  seal: string;
}

function closure(source: PlacementSourcePreview, entryId: string): PurgeRow[] {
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
  if (!rows.get(entryId)?.target) throw new Error("The full purge ID was not found in the admitted authored sources; check the entry with amem show.");
  const queue = [entryId], removed = new Set(queue);
  for (const id of queue) for (const dependent of edges.get(id) ?? []) if (!removed.has(dependent)) {
    removed.add(dependent);
    queue.push(dependent);
  }
  // Without a replacement proof, dropping a multi-target witness could reveal an unrelated entry.
  if (prunes.some(prune => removed.has(prune.id) && prune.targets.some(target => !removed.has(target)))) return ambiguous();
  return [...removed].sort().map(id => ({ id, rowHash: rows.get(id)!.rowHash }));
}

export function planPurge(home: string, input: { entryId: string; matchFile?: string }): PurgePreview {
  if (!ID.test(input.entryId)) throw new Error("Purge preview requires a full 32-character entry ID; check the identifier with amem show.");
  const source = previewSyncPlacementSources(home), epoch = source.activeHead;
  if (!epoch || placementCheckpointPending(source.home, epoch)) return unavailable();
  const journalToken = placementWriterJournalToken(source.home, epoch);
  const journal = readPlacementJournal(source.home, epoch);
  if (journal.pending || journal.publicationReservation) return unavailable();
  const writers = readEffectiveSyncPlacementWriters(source.home);
  const remove = closure(source, input.entryId);
  const sidecars = input.matchFile === undefined ? null : previewPurgeMatches(source.home, validatePlacementBaseV2(source.base.profile, source.base.shards).shards.machine.id, openPurgeMatcher(input.matchFile));
  source.assertSourcesUnchanged();
  writers.assertCurrent();
  if (placementWriterJournalToken(source.home, epoch) !== journalToken) return unavailable();
  const body: Omit<PurgePreview, "seal"> = {
    schema, entryId: input.entryId,
    source: { epoch, generation: journal.epoch.generation, binding: hashJSON([source.markerHash, source.base.sourceHash, source.base.aliasesHash, source.base.homeHash, source.base.policyHash]),
      writerRevision: writers.revisionHash, journal: journal.headHash },
    remove, sidecars,
    unreached: ["old remote and retained history", "other machines", "legacy and historical copies", "work lists", "spools", "exports and backups",
      ...(sidecars ? ["capture and candidates outside the selected matches"] : ["capture and candidates"])],
    next: "Rotate or revoke the leaked credential.",
  };
  const sealed = { ...body, seal: hashJSON(body) };
  if (Buffer.byteLength(JSON.stringify(sealed, null, 2)) + 1 > PURGE_PLAN_MAX_BYTES || !HASH.test(sealed.source.writerRevision)) return unavailable();
  return sealed;
}
