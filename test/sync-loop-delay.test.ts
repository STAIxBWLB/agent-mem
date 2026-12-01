import { afterEach, expect, test } from "bun:test";
import { GenerationIndex } from "../src/memory/generation-index.ts";
import { syncMemory } from "../src/memory/sync.ts";
import { placementStorageDecodes } from "../src/memory/sync-placement-journal-storage.ts";
import { createPlacementInspectionFixture, inspectionNote, type PlacementInspectionFixture } from "./fakes/sync-placement-inspection.ts";

const homes: PlacementInspectionFixture[] = [];
afterEach(() => { for (const home of homes.splice(0).reverse()) home.close(); });

/**
 * #470 loop-delay probe on the small isolated placement fixture (no foreign realm in its view). It proves the mechanism:
 * both sync passes complete (ok, not a refusal) and neither rebuilds a shard index on open. It records the largest
 * event-loop gap but asserts no wall-time bound, which CI hardware cannot hold; the 250 ms bound on a fixture of several
 * hundred MB is measured separately on dgx02 (Refs #462).
 */
test("#470: two completed placement syncs rebuild no shard index on open", async () => {
  const f = await createPlacementInspectionFixture(); homes.push(f);
  const rebuilds: string[] = [], rebuild = GenerationIndex.prototype.rebuild;
  let pass = "";
  const decodes: Record<string, { snapshot: number; publication: number }> = {};
  GenerationIndex.prototype.rebuild = function (this: GenerationIndex, ...args: Parameters<typeof rebuild>) { rebuilds.push(`${pass}:${this.profile.shardKey ?? "user"}`); return rebuild.apply(this, args); };
  try {
    for (const label of ["pass1", "pass2"]) {
      pass = label;
      let last = performance.now(), maximum = 0;
      const timer = setInterval(() => { const now = performance.now(); maximum = Math.max(maximum, now - last); last = now; }, 10);
      let result: Awaited<ReturnType<typeof syncMemory>>;
      const start = { ...placementStorageDecodes };
      try { result = await syncMemory(f.store, f.opts()); } finally { clearInterval(timer); }
      decodes[label] = { snapshot: placementStorageDecodes.snapshot - start.snapshot, publication: placementStorageDecodes.publication - start.publication };
      expect({ pass: label, ok: result.ok, cause: result.failure?.cause ?? null }).toEqual({ pass: label, ok: true, cause: null });
      expect(maximum).toBeGreaterThanOrEqual(0);
      if (label === "pass1") f.store.note(inspectionNote("#470 second-pass row", f.project));
    }
  } finally { GenerationIndex.prototype.rebuild = rebuild; }
  expect(rebuilds).toEqual([]);
  // #504: deterministic decode counts, not wall time. Without the publication memo this fixture decoded 43 and 74
  // publication reads; with it, 9 and 29 (one per publication and inventory token). Snapshot decodes are unchanged.
  expect(decodes).toEqual({ pass1: { snapshot: 25, publication: 9 }, pass2: { snapshot: 12, publication: 29 } });
});
