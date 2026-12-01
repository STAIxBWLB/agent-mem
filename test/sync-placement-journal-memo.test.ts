import { afterEach, expect, test } from "bun:test";
import { appendFileSync, chmodSync, copyFileSync, readdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { syncMemory } from "../src/memory/sync.ts";
import { placementPublicationMemoStats, placementStorageDecodes, readPlacementPublicationMetadata, releasePlacementStorageCaches } from "../src/memory/sync-placement-journal-storage.ts";
import { createPlacementInspectionFixture, inspectionNote, type PlacementInspectionFixture } from "./fakes/sync-placement-inspection.ts";

const homes: PlacementInspectionFixture[] = [];
afterEach(() => { releasePlacementStorageCaches(); for (const home of homes.splice(0).reverse()) home.close(); });

async function synced(): Promise<{ f: PlacementInspectionFixture; epochHash: string; dir: string; attempts: string[] }> {
  const f = await createPlacementInspectionFixture(); homes.push(f);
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
