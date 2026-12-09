import { completeLines } from "./bridge.ts";
import { canonicalJSON, hashJSON, validateVaultLinkRow, vaultLinkId } from "./generation.ts";
import type { PurgePreview } from "./purge-plan.ts";
import { pruneId, reducePruneRows, validatePruneRow, type PruneSourceRow } from "./prune.ts";
import type { PlacementReplaySegment, PlacementSourcePreview, PlacementSpecialSourceRow } from "./sync-placement-capture.ts";
import { placementKeyId } from "./sync-placement-journal-format.ts";

function changed(): never {
  throw new Error("Purge replay could not verify the selected rows; run amem purge <full-entry-id> to preview again.");
}

/** Re-mint only verified native witnesses whose exact dependencies survive in the same realm. */
export function remintPurgeWitnesses(source: PlacementSourcePreview, remove: PurgePreview["remove"], generation: string, successor: string) {
  const removed = new Set(remove.map(row => row.id));
  const replacements = new Map<string, PlacementSpecialSourceRow>();
  const successorKeys = new Set<string>();
  const realmRows = new Map<string, Map<string, PruneSourceRow>>();
  for (const witness of source.specialRows.values()) {
    const { key, row, sourcePlacement } = witness;
    if (removed.has(row.id)) continue;
    if (successor === generation || hashJSON(row) !== key.rowHash || row.id !== key.id) changed();
    const realm = canonicalJSON(key.realm);
    let rows = realmRows.get(realm);
    if (!rows) {
      const captured = source.sourceRowsByRealm.get(realm);
      if (!captured) return changed();
      rows = new Map(captured.map(entry => [entry.row.id, entry]));
      realmRows.set(realm, rows);
    }
    let replacement: typeof row;
    if (row.op === "prune") {
      const { id, ...original } = validatePruneRow(row, generation, sourcePlacement);
      if (row.targets.some(target => removed.has(target.id) || removed.has(target.basis.id))) changed();
      const dependencies = row.targets.flatMap(target => [rows.get(target.id), rows.get(target.basis.id)]);
      if (dependencies.some(entry => entry === undefined)) changed();
      const proof = reducePruneRows([{ row, placement: sourcePlacement }], {
        rows: dependencies.filter(entry => entry !== undefined), expiries: [],
      }, generation);
      if (proof.invalid || proof.pending.length || proof.targets.size !== row.targets.length) changed();
      const body = { ...original, generation: successor };
      replacement = validatePruneRow({ ...body, id: pruneId(body) }, successor, sourcePlacement);
    } else {
      const { id, ...original } = validateVaultLinkRow(row, generation, sourcePlacement);
      const target = rows.get(row.target);
      if (removed.has(row.target) || target?.row.op !== "note" || target.row.project !== row.project
        || hashJSON(target.row) !== row.rowHash) changed();
      const body = { ...original, generation: successor };
      replacement = validateVaultLinkRow({ ...body, id: vaultLinkId(body) }, successor, sourcePlacement);
    }
    const nextKey = { realm: key.realm, id: replacement.id, rowHash: hashJSON(replacement) };
    const identity = canonicalJSON([key.realm, replacement.id]);
    if (successorKeys.has(identity) || rows.has(replacement.id)) changed();
    successorKeys.add(identity);
    replacements.set(placementKeyId(key), { ...witness, row: replacement, key: nextKey });
  }
  return replacements;
}

/** Replay every verified physical occurrence, including duplicated rows in legacy bridge segments. */
export function purgeSurvivorSegments(segments: readonly PlacementReplaySegment[], remove: PurgePreview["remove"],
  witnesses?: ReadonlyMap<string, PlacementSpecialSourceRow>): PlacementReplaySegment[] {
  const hashes = new Map(remove.map(row => [row.id, row.rowHash]));
  const seen = new Set<string>(), minted = new Set<string>();
  const survivors = segments.map(segment => {
    const retained: Buffer[] = [];
    let start = 0, retainedStart = 0;
    for (const line of completeLines(segment.bytes)) {
      const end = start + line.length + 1;
      if (line.length) {
        const row = JSON.parse(line.toString("utf8")) as { id: string; op: string };
        const hash = hashes.get(row.id);
        if (hash !== undefined) {
          if (hashJSON(row) !== hash) changed();
          seen.add(row.id);
          retained.push(segment.bytes.subarray(retainedStart, start));
          retainedStart = end;
        } else if (witnesses && segment.source === "generation" && (row.op === "prune" || row.op === "vault_link")) {
          const identity = placementKeyId({ realm: segment.realm, id: row.id, rowHash: hashJSON(row) });
          const replacement = witnesses.get(identity);
          if (!replacement || segment.path !== `${replacement.sourcePlacement === "local" ? "local" : "log"}/${replacement.row.machine}.jsonl`) return changed();
          minted.add(identity);
          retained.push(segment.bytes.subarray(retainedStart, start), Buffer.from(canonicalJSON(replacement.row) + "\n"));
          retainedStart = end;
        }
      }
      start = end;
    }
    if (!retained.length) return segment;
    retained.push(segment.bytes.subarray(retainedStart));
    return { ...segment, bytes: Buffer.concat(retained) };
  });
  if (seen.size !== hashes.size || (witnesses && minted.size !== witnesses.size)) changed();
  return survivors;
}
