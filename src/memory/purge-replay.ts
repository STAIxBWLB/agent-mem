import { createHash } from "node:crypto";
import { checkedEntry, completeLines } from "./bridge.ts";
import { coalesceGenerationSource } from "./generation-index.ts";
import { canonicalJSON, hashJSON, validateVaultLinkRow, vaultLinkId } from "./generation.ts";
import type { PurgePreview } from "./purge-plan.ts";
import { pruneId, reducePruneRows, validatePruneRow, type PruneSourceRow } from "./prune.ts";
import type { PlacementReplaySegment, PlacementSpecialSourceRow } from "./sync-placement-capture.ts";
import { placementKeyId, type PlacementKey } from "./sync-placement-journal-format.ts";

function changed(): never {
  throw new Error("Purge replay could not verify the selected rows; run amem purge <full-entry-id> to preview again.");
}

/** Re-mint only verified native witnesses whose exact dependencies survive in the same realm. */
export function remintPurgeWitnesses(rows: ReadonlyMap<string, PruneSourceRow>, special: Iterable<PlacementSpecialSourceRow>,
  removed: ReadonlyMap<string, string>, generation: string, successor: string) {
  const replacements = new Map<string, PlacementKey>();
  const successorKeys = new Set<string>();
  for (const witness of special) {
    const { key, row, sourcePlacement } = witness;
    if (removed.has(row.id)) continue;
    if (successor === generation || hashJSON(row) !== key.rowHash || row.id !== key.id) changed();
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
    replacements.set(placementKeyId(key), nextKey);
  }
  return replacements;
}

/** Reconstruct only this witness realm from the already verified prefixes, including both legacy halves. */
function replayPurgeRealm(segments: readonly PlacementReplaySegment[], removed: ReadonlyMap<string, string>,
  generation: string, successor: string) {
  const rows = new Map<string, PruneSourceRow>(), special = new Map<string, PlacementSpecialSourceRow>();
  for (const segment of segments) {
    const local = segment.path.startsWith("local/"), sourcePlacement = local ? "local" : "synced";
    for (const line of completeLines(segment.bytes)) {
      if (!line.length) continue;
      const parsed = JSON.parse(line.toString("utf8"));
      if (segment.source === "generation" && (parsed.op === "prune" || parsed.op === "vault_link")) {
        const row = parsed.op === "prune" ? validatePruneRow(parsed, generation, sourcePlacement)
          : validateVaultLinkRow(parsed, generation, sourcePlacement);
        const key = { realm: segment.realm, id: row.id, rowHash: hashJSON(row) };
        special.set(row.id, { key, row, sourcePlacement, intrinsicLocal: row.op === "vault_link" });
      } else {
        const row = checkedEntry(parsed);
        rows.set(row.id, coalesceGenerationSource(rows.get(row.id), row, { source: segment.source, local }));
      }
    }
  }
  return remintPurgeWitnesses(rows, special.values(), removed, generation, successor);
}

interface ReplaySelection {
  hashes: ReadonlyMap<string, string>;
  successor?: string;
  witnesses: ReadonlyMap<string, PlacementKey>;
}

/** Replay every verified physical occurrence, including duplicated rows in legacy bridge segments. */
function visitSurvivors(segments: readonly PlacementReplaySegment[], selection: ReplaySelection,
  visit: (segment: PlacementReplaySegment, index: number, rows: number) => void) {
  const { hashes, witnesses, successor } = selection;
  const seen = new Set<string>(), minted = new Set<string>();
  for (const [index, segment] of segments.entries()) {
    const retained: Buffer[] = [];
    let start = 0, retainedStart = 0, rows = 0;
    for (const line of completeLines(segment.bytes)) {
      const end = start + line.length + 1;
      if (line.length) {
        const row = JSON.parse(line.toString("utf8")) as { id: string; op: string; machine: string; placement: string };
        const hash = hashes.get(row.id);
        if (hash === undefined) rows++;
        if (hash !== undefined) {
          if (hashJSON(row) !== hash) changed();
          seen.add(row.id);
          retained.push(segment.bytes.subarray(retainedStart, start));
          retainedStart = end;
        } else if (successor !== undefined && segment.source === "generation" && (row.op === "prune" || row.op === "vault_link")) {
          const identity = placementKeyId({ realm: segment.realm, id: row.id, rowHash: hashJSON(row) });
          const replacement = witnesses.get(identity);
          if (!replacement || segment.path !== `${row.placement === "local" ? "local" : "log"}/${row.machine}.jsonl`) changed();
          const next = { ...row, generation: successor, id: replacement.id };
          if (hashJSON(next) !== replacement.rowHash) changed();
          minted.add(identity);
          retained.push(segment.bytes.subarray(retainedStart, start), Buffer.from(canonicalJSON(next) + "\n"));
          retainedStart = end;
        }
      }
      start = end;
    }
    if (!retained.length) visit(segment, index, rows);
    else {
      retained.push(segment.bytes.subarray(retainedStart));
      visit({ ...segment, bytes: Buffer.concat(retained) }, index, rows);
    }
  }
  if (seen.size !== hashes.size || minted.size !== witnesses.size) changed();
}

export function purgeSurvivorSegments(segments: readonly PlacementReplaySegment[], remove: PurgePreview["remove"]) {
  const survivors: PlacementReplaySegment[] = [];
  visitSurvivors(segments, { hashes: new Map(remove.map(row => [row.id, row.rowHash])), witnesses: new Map() },
    segment => survivors.push(segment));
  return survivors;
}

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Keep the bounded input once. Only keys and digests survive the dry replay. */
export function preparePurgeReplay(segments: readonly PlacementReplaySegment[], plan: PurgePreview,
  successor: string, witnessRealms: ReadonlySet<string>) {
  const hashes = new Map(plan.remove.map(row => [row.id, row.rowHash])), witnesses = new Map<string, PlacementKey>();
  for (let start = 0; start < segments.length;) {
    const realm = canonicalJSON(segments[start]!.realm);
    let end = start + 1;
    while (end < segments.length && canonicalJSON(segments[end]!.realm) === realm) end++;
    if (witnessRealms.has(realm)) {
      const replacements = replayPurgeRealm(segments.slice(start, end), hashes, plan.source.generation, successor);
      for (const [old, key] of replacements) witnesses.set(old, key);
    }
    start = end;
  }
  const selection = { hashes, witnesses, successor };
  const files: { bytes: number; hash: string; rows: number }[] = [];
  visitSurvivors(segments, selection, ({ bytes }, _index, rows) => files.push({ bytes: bytes.length, hash: digest(bytes), rows }));
  return { segments, selection, files };
}

export function writePurgeSurvivors(replay: ReturnType<typeof preparePurgeReplay>, write: (index: number, bytes: Buffer) => void) {
  visitSurvivors(replay.segments, replay.selection, ({ bytes }, index) => {
    const expected = replay.files[index];
    if (!expected || bytes.length !== expected.bytes || digest(bytes) !== expected.hash) changed();
    write(index, bytes);
  });
}
