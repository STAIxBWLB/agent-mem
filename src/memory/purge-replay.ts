import { completeLines } from "./bridge.ts";
import { hashJSON } from "./generation.ts";
import type { PurgePreview } from "./purge-plan.ts";
import type { PlacementReplaySegment } from "./sync-placement-capture.ts";

function changed(): never {
  throw new Error("Purge replay could not verify the selected rows; run amem purge with the full entry ID to preview again.");
}

/** Replay every verified physical occurrence, including duplicated rows in legacy bridge segments. */
export function purgeSurvivorSegments(segments: readonly PlacementReplaySegment[], remove: PurgePreview["remove"]): PlacementReplaySegment[] {
  const hashes = new Map(remove.map(row => [row.id, row.rowHash]));
  const seen = new Set<string>();
  const survivors = segments.map(segment => {
    const retained: Buffer[] = [];
    let start = 0, retainedStart = 0;
    for (const line of completeLines(segment.bytes)) {
      const end = start + line.length + 1;
      if (line.length) {
        const row = JSON.parse(line.toString("utf8")) as { id: string };
        const hash = hashes.get(row.id);
        if (hash !== undefined) {
          if (hashJSON(row) !== hash) changed();
          seen.add(row.id);
          retained.push(segment.bytes.subarray(retainedStart, start));
          retainedStart = end;
        }
      }
      start = end;
    }
    if (!retained.length) return segment;
    retained.push(segment.bytes.subarray(retainedStart));
    return { ...segment, bytes: Buffer.concat(retained) };
  });
  if (seen.size !== hashes.size) changed();
  return survivors;
}
