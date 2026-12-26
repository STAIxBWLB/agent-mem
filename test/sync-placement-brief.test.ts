import { afterEach, expect, test } from "bun:test";
import { lstatSync, readFileSync } from "node:fs";
import { briefCacheFile, readBriefCache } from "../src/brief-cache.ts";
import { curatedCacheFresh, validCachedCurated } from "../src/brief-curated.ts";
import { curatedProfileBinding } from "../src/memory/curated-cache-state.ts";
import { importFenceHeld } from "../src/memory/mutation.ts";
import { captureShardDir } from "../src/memory/shard.ts";
import { openShardStore, type MemoryStore } from "../src/memory/store.ts";
import { syncPlacementMemory, type PlacementSyncPhase } from "../src/memory/sync-placement-transport.ts";
import { bareRemote, closeInventoryFixtures, inventoryFixture, note } from "./fakes/sync-placement-inventory.ts";

const project = "example.test/placement/brief";
const opened: MemoryStore[] = [];
afterEach(() => {
  try { for (const store of opened.splice(0).reverse()) store.close(); }
  finally { closeInventoryFixtures(); }
});

async function fixture() {
  const f = await inventoryFixture(1, [project]);
  const store = openShardStore({ memoryDir: f.home, project, deferPromotions: true });
  opened.push(store);
  const binding = { directory: captureShardDir(f.home, project, store.machine.id), project, section: "curated" as const };
  const file = briefCacheFile(binding);
  // Check the actual published file. A delete followed by a rebuild of the same rows is still an interruption.
  const stamp = () => {
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    return stat && { inode: stat.ino, modified: stat.mtimeNs, bytes: readFileSync(file, "utf8") };
  };
  const visible = () => {
    const cache = readBriefCache(binding), now = Date.now();
    if (!cache || !curatedCacheFresh(cache, curatedProfileBinding(f.home, project), now)) throw Error("missing or stale curated fixture cache");
    expect(cache.rows.length).toBeGreaterThan(0);
    expect(cache.rows.every(row => validCachedCurated(row, project, now))).toBe(true);
    return cache.rows.map(row => row.data);
  };
  const warm = () => {
    store.prepareCuratedBriefs([project]);
    visible();
    return stamp()!;
  };
  return { ...f, store, stamp, visible, warm };
}

test("#1229 both full and repeated no-op sync leave the warm curated brief untouched", async () => {
  const remote = bareRemote(), f = await fixture();
  expect(await syncPlacementMemory(f.store, f.opts(remote))).toMatchObject({ ok: true, pushed: true });
  const before = f.warm();
  for (let pass = 0; pass < 2; pass++) {
    const result = await syncPlacementMemory(f.store, f.opts(remote));
    expect(result).toMatchObject({ ok: true, pushed: false, placementPublication: { outcome: "not-needed" } });
    expect(f.stamp()).toEqual(before);
    f.visible();
  }
}, 120_000);

test("#1229 a fault after acquiring writer locks but before publication preserves the existing brief", async () => {
  const remote = bareRemote(), f = await fixture(), before = f.warm();
  const seen: PlacementSyncPhase[] = [];
  const result = await syncPlacementMemory(f.store, f.opts(remote), phase => {
    seen.push(phase);
    if (phase === "before-plan-fsync") throw Error("synthetic failure before publication");
  });
  expect(seen).toEqual(["before-plan-fsync"]);
  expect(result).toMatchObject({ ok: false, pushed: false });
  expect(f.stamp()).toEqual(before);
  f.visible();
}, 60_000);

test("#1229 publication keeps the warm brief until import, then republishes the received project row", async () => {
  const remote = bareRemote(), receiver = await fixture(), source = await fixture();
  const text = "independent release decision for the next session";
  const id = source.store.note(note(text, project));
  expect(await syncPlacementMemory(source.store, source.opts(remote))).toMatchObject({ ok: true, pushed: true });
  const before = receiver.warm();
  expect(before.bytes).not.toContain(id);
  const user = receiver.entry();
  const seen = new Map<PlacementSyncPhase, ReturnType<typeof receiver.stamp>>();
  let fenced = false;
  const result = await syncPlacementMemory(user, receiver.opts(remote), phase => {
    seen.set(phase, receiver.stamp());
    if (phase === "imported") fenced = importFenceHeld(receiver.home);
  }, undefined, undefined, [user, receiver.store]);
  expect(result.ok).toBe(true);
  for (const phase of ["before-plan-fsync", "plan-fsynced", "artifact-built", "before-cas", "cas-returned", "before-ack", "acknowledged"] as const)
    expect(seen.get(phase), phase).toEqual(before);
  expect(fenced).toBe(true);
  expect(seen.get("imported")).toBeUndefined();
  expect(receiver.visible()).toContainEqual(expect.objectContaining({ id, text }));
}, 120_000);
