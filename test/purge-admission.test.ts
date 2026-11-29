import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { amemReaderVersion, assertPurgeFormatFloors } from "../src/memory/formats.ts";
import { acquireMutation } from "../src/memory/mutation.ts";
import { PURGE_INTENT_FILE, PURGE_PENDING, PURGE_PUBLICATION_BLOCKED, purgePublicationRefusal } from "../src/memory/purge-intent.ts";
import { registerReaderLease } from "../src/memory/reader-lease.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { withPlacementActivationFences, writePurgePublicationBlock } from "../src/memory/sync-placement-activation-locks.ts";
import { syncMemory } from "../src/memory/sync.ts";

test("pending purge fails closed before reader, shard writer or store admission", () => {
  const home = mkdtempSync(join(tmpdir(), "amem-purge-admission-")), shard = join(home, "shard");
  try {
    mkdirSync(shard);
    // A dangling link is unsafe evidence, not an absent marker.
    symlinkSync(join(home, "missing"), join(home, PURGE_INTENT_FILE));
    expect(() => registerReaderLease(home, { scope: "shard" })).toThrow(PURGE_PENDING);
    expect(() => acquireMutation(shard)).toThrow(PURGE_PENDING);
    expect(() => new MemoryStore({ memoryDir: home })).toThrow(PURGE_PENDING);
    expect(readdirSync(shard)).toEqual([]);
    expect(readdirSync(home).sort()).toEqual([PURGE_INTENT_FILE, "shard"].sort());
  } finally { rmSync(home, { force: true, recursive: true }); }
});

test("the publication block outlives the pending intent and cannot be bypassed by a changed remote", async () => {
  const home = mkdtempSync(join(tmpdir(), "amem-purge-publication-")), intent = join(home, PURGE_INTENT_FILE);
  try {
    const lease = registerReaderLease(home, { scope: "shard" });
    try {
      await expect(withPlacementActivationFences(home, [], async () => { throw new Error("unexpected admission"); })).rejects.toThrow("live readers");
    } finally { lease(); }
    await withPlacementActivationFences(home, [], async mutation => {
      writeFileSync(intent, "{}", { mode: 0o600 });
      writePurgePublicationBlock(home, mutation);
    });
    expect(purgePublicationRefusal(home)).toBe(PURGE_PENDING);
    rmSync(intent);
    const store = new MemoryStore({ memoryDir: home });
    try {
      const result = await syncMemory(store, { remote: "https://github.com/example/another.git", visibility: async () => { throw new Error("unexpected network"); } });
      expect(result).toMatchObject({ ok: false, pushed: false, error: PURGE_PUBLICATION_BLOCKED });
    } finally { store.close(); }
  } finally { rmSync(home, { force: true, recursive: true }); }
});

test("purge preparation requires an explicit floor for every selected surface", () => {
  const home = mkdtempSync(join(tmpdir(), "amem-purge-floor-")), version = amemReaderVersion()!;
  try {
    expect(() => assertPurgeFormatFloors(home, version)).toThrow("amem formats raise curated");
    expect(readdirSync(home)).toEqual([]);
    const floor = (surface: string) => ({ surface, minReader: version, since: "2026-11-29" });
    // Fixture acts as the person who raised the floors.
    writeFileSync(join(home, "formats.json"), JSON.stringify([floor("curated"), floor("sync")]), { mode: 0o600 });
    expect(() => assertPurgeFormatFloors(home, version)).not.toThrow();
    expect(() => assertPurgeFormatFloors(home, version, ["capture"])).toThrow("amem formats raise capture");
  } finally { rmSync(home, { force: true, recursive: true }); }
});
