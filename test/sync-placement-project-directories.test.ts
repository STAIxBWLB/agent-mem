import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { closeInventoryFixtures, inventoryFixture, bareRemote } from "./fakes/sync-placement-inventory.ts";
import { ensureShardDescriptor } from "../src/memory/shard.ts";
import { previewSyncPlacementSources } from "../src/memory/sync-placement-capture.ts";
import { syncMemory } from "../src/memory/sync.ts";
import { openShardStore } from "../src/memory/store.ts";
import { activateSyncPlacement } from "../src/memory/sync-placement-activation.ts";
import { readEffectiveSyncPlacementWriters } from "../src/memory/sync-placement-effective-writers.ts";

afterEach(() => closeInventoryFixtures());

function installWriter(root: string, name: string): string {
  const dir = join(root, name);
  for (const path of [dir, join(dir, "src"), join(dir, "bin")]) mkdirSync(path, { mode: 0o755 });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@staix/agent-mem", version: "0.22.0" }), { mode: 0o644 });
  writeFileSync(join(dir, "src", "index.ts"), "// isolated writer\n", { mode: 0o644 });
  writeFileSync(join(dir, "bin", "amem.js"), "// isolated writer\n", { mode: 0o755 });
  return dir;
}

test("#863: capture, sync and renewal accept 22 realms plus 300 project scaffolds", async () => {
  const f = await inventoryFixture(22, undefined, true), remote = bareRemote();
  for (let i = 0; i < 300; i++) ensureShardDescriptor(f.home, `example.test/placement/scaffold-${String(i).padStart(3, "0")}`);

  const source = previewSyncPlacementSources(f.home);
  expect(source.base.realms).toHaveLength(23); // 22 projects and the user realm

  const store = openShardStore({ memoryDir: f.home, user: true, deferPromotions: true });
  try {
    const synced = await syncMemory(store, f.opts(remote));
    expect(synced.ok).toBe(true);
  } finally { store.close(); }

  writeFileSync(join(f.home, "formats.json"), JSON.stringify([{ surface: "home", minReader: "0.22.0", since: "2026-12-13" }]) + "\n", { mode: 0o600 });
  const ownRoot = fileURLToPath(new URL("../", import.meta.url)), next = installWriter(f.root, "next-writer");
  const renewed = await activateSyncPlacement({ memoryDir: f.home, mode: "apply", writerRoots: [ownRoot, f.extraWriterRoot!, next], ownRoot, authorize: () => true });
  expect(renewed).toMatchObject({ active: true, renewed: true });
  expect(readEffectiveSyncPlacementWriters(f.home).roots).toContain(join(next));
}, 120_000);
