import { afterEach, expect, test } from "bun:test";
import { appendFileSync, chmodSync, copyFileSync, readdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { syncMemory } from "../src/memory/sync.ts";
import { placementPublicationMemoStats, placementStorageDecodes, readPlacementPublicationMetadata, releasePlacementStorageCaches } from "../src/memory/sync-placement-journal-storage.ts";
import { createPlacementInspectionFixture, inspectionNote, type PlacementInspectionFixture } from "./fakes/sync-placement-inspection.ts";

const homes: PlacementInspectionFixture[] = [];
afterEach(() => { releasePlacementStorageCaches(); for (const home of homes.splice(0).reverse()) home.close(); });

async function synced(options?: Parameters<typeof createPlacementInspectionFixture>[0]): Promise<{ f: PlacementInspectionFixture; epochHash: string; dir: string; attempts: string[] }> {
  const f = await createPlacementInspectionFixture(options); homes.push(f);
  const result = await syncMemory(f.store, f.opts()); expect(result.ok).toBe(true);
  const epochHash = JSON.parse(readFileSync(join(f.home, "profile.json"), "utf8")).placementHead as string;
  const dir = join(f.home, "sync-placement", "epochs", epochHash);
  const attempts = readdirSync(dir).filter(name => /^publication-[a-f0-9]{64}-root\.json$/.test(name)).map(name => name.slice(12, 76)).sort();
  expect(attempts.length).toBeGreaterThan(0);
  return { f, epochHash, dir, attempts };
}
const read = (home: string, epochHash: string, attempts: readonly string[]) => readPlacementPublicationMetadata(home, epochHash, io => attempts.map(hash => io.publication(hash)));
const uncached = (home: string, epochHash: string, attempts: readonly string[]) => { releasePlacementStorageCaches(); return read(home, epochHash, attempts); };
const decodes = () => placementStorageDecodes.publication;

test("#504: an all-live v2 publication rechecks its decision reuse floor on a hit", async () => {
  const { f, epochHash, attempts } = await synced({
    beforeMigrate: async home => writeFileSync(join(home, "formats.json"), JSON.stringify([
      { surface: "home", minReader: "0.36.0", since: "2026-12-01" },
    ]), { mode: 0o600 }),
  });
  const fresh = uncached(f.home, epochHash, attempts), before = decodes();
  expect(fresh.every(item => item.bundle.root.schema.endsWith("/v2"))).toBe(true);
  expect(read(f.home, epochHash, attempts)).toEqual(fresh);
  expect(decodes()).toBe(before);
  writeFileSync(join(f.home, "formats.json"), "[]\n", { mode: 0o600 });
  expect(() => read(f.home, epochHash, attempts)).toThrow();
  expect(decodes()).toBe(before);
  expect(placementPublicationMemoStats().entries).toBe(0);
});

test("#504: a publication memo hit equals an uncached read and decodes nothing", async () => {
  const { f, epochHash, attempts } = await synced();
  const fresh = uncached(f.home, epochHash, attempts), before = decodes();
  const hit = read(f.home, epochHash, attempts);
  expect(decodes()).toBe(before);
  expect(hit).toEqual(fresh);
  expect(placementPublicationMemoStats().entries).toBe(attempts.length);
  // A caller's mutation of a returned read never reaches the memo.
  (hit[0]!.facts as unknown[]).length = 0;
  expect(read(f.home, epochHash, attempts)).toEqual(fresh);
});

test("#504: the memo is cleared by a release and never reused across homes", async () => {
  const a = await synced(), b = await synced();
  read(a.f.home, a.epochHash, a.attempts); const afterA = decodes();
  read(b.f.home, b.epochHash, b.attempts); expect(decodes()).toBe(afterA + b.attempts.length);
  releasePlacementStorageCaches(); expect(placementPublicationMemoStats()).toEqual({ entries: 0, bytes: 0 });
  const before = decodes(); read(b.f.home, b.epochHash, b.attempts); expect(decodes()).toBe(before + b.attempts.length);
});

test("#504: mtime, ctime-only, inode and size changes each miss the memo", async () => {
  const { f, epochHash, dir, attempts } = await synced();
  const fresh = uncached(f.home, epochHash, attempts), root = join(dir, `publication-${attempts[0]}-root.json`);
  const miss = (change: () => void) => { read(f.home, epochHash, attempts); const before = decodes(); change(); const value = read(f.home, epochHash, attempts); expect(decodes()).toBeGreaterThan(before); return value; };
  expect(miss(() => utimesSync(root, new Date(1_800_000_000_000), new Date(1_800_000_000_000)))).toEqual(fresh);
  expect(miss(() => {
    const bytes = readFileSync(root);
    const before = statSync(root, { bigint: true });
    const fixedTime = new Date(1_800_000_000_000);
    Bun.sleepSync(5);
    writeFileSync(root, bytes);
    utimesSync(root, fixedTime, fixedTime);
    const after = statSync(root, { bigint: true });
    expect([after.dev, after.ino, after.size, after.mtimeNs]).toEqual([before.dev, before.ino, before.size, before.mtimeNs]);
    expect(after.ctimeNs).not.toBe(before.ctimeNs);
  })).toEqual(fresh);
  expect(miss(() => { const copy = join(dir, "copy.tmp"); copyFileSync(root, copy); chmodSync(copy, 0o600); renameSync(copy, root); })).toEqual(fresh); // new inode
  // A size change is a refusal, decoded again and never served from the memo; restoring the bytes reads equal again.
  const bytes = readFileSync(root); read(f.home, epochHash, attempts); const before = decodes();
  appendFileSync(root, "x");
  expect(() => read(f.home, epochHash, attempts)).toThrow();
  expect(decodes()).toBeGreaterThan(before);
  expect(placementPublicationMemoStats().entries).toBe(0); // dropped on the refusal
  writeFileSync(root, bytes); chmodSync(root, 0o600);
  expect(read(f.home, epochHash, attempts)).toEqual(fresh);
});

test("#504: after an append and a completed second sync, a memo hit still equals an uncached read", async () => {
  const { f, epochHash, dir } = await synced();
  f.store.note(inspectionNote("#504 second-pass row", f.project));
  const result = await syncMemory(f.store, f.opts()); expect(result.ok).toBe(true);
  const attempts = readdirSync(dir).filter(name => /^publication-[a-f0-9]{64}-root\.json$/.test(name)).map(name => name.slice(12, 76)).sort();
  const fresh = uncached(f.home, epochHash, attempts), before = decodes();
  expect(read(f.home, epochHash, attempts)).toEqual(fresh);
  expect(decodes()).toBe(before);
});

test("#504: a second writer's append invalidates the live inventory memo", async () => {
  const { f, epochHash, attempts } = await synced();
  const readBoth = () => readPlacementPublicationMetadata(f.home, epochHash, io => ({
    journal: io.journal(), publications: attempts.map(attempt => io.publication(attempt)),
  }));
  const initial = readBoth();
  const prior = { ...placementStorageDecodes };
  expect(readBoth()).toEqual(initial);
  expect(placementStorageDecodes).toEqual(prior);

  // The writer has its own module cache and lock. Releasing its lock does not
  // clear this process's memo, as during an inventory run's unlocked window.
  const storage = resolve(import.meta.dir, "../src/memory/sync-placement-journal-storage.ts");
  const mutationModule = resolve(import.meta.dir, "../src/memory/mutation.ts");
  const script = `
    import { appendPlacementEvent } from ${JSON.stringify(storage)};
    import { acquireMutation } from ${JSON.stringify(mutationModule)};
    const [home, epoch, head] = process.argv.slice(1);
    const mutation = acquireMutation(home, home);
    if (!mutation) throw new Error("Fixture writer could not acquire the home mutation lock");
    try {
      appendPlacementEvent(home, epoch, {
        kind: "hold", reason: "person-local", sourcePlacement: "synced",
        requestId: "a".repeat(64), effectHash: "b".repeat(64),
        key: { realm: { scope: "user" }, id: "c".repeat(32), rowHash: "d".repeat(64) },
      }, head, { mutation, assertCurrent() {} });
    } finally { mutation(); }
  `;
  const writer = Bun.spawnSync([process.execPath, "-e", script, f.home, epochHash, initial.journal.headHash], { stderr: "pipe" });
  expect(writer.exitCode, writer.stderr.toString()).toBe(0);
  const changed = readBoth();
  expect(changed.journal.sequence).toBe(initial.journal.sequence + 1);
  expect(placementStorageDecodes).toEqual({ snapshot: prior.snapshot + 1, publication: prior.publication + attempts.length });
  releasePlacementStorageCaches();
  expect(readBoth()).toEqual(changed);
});
