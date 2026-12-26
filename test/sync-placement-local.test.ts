import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { acquireMutation, type MutationHandle } from "../src/memory/mutation.ts";
import { memoryGitSync } from "../src/memory/platform.ts";
import { openShardStore } from "../src/memory/store.ts";
import * as sync from "../src/memory/sync.ts";
import { readPlacementJournal } from "../src/memory/sync-placement-journal-storage.ts";
import { readPlacementPublication } from "../src/memory/sync-placement-publication-storage.ts";
import { SyncProgress } from "../src/memory/sync-progress.ts";
import { bareRemote, closeInventoryFixtures, inventoryFixture, note, refsOf } from "./fakes/sync-placement-inventory.ts";

afterEach(closeInventoryFixtures);

test("#1229 a short append during policy evaluation survives and invalidates the unsealed snapshot", async () => {
  const f = await inventoryFixture(1), remote = bareRemote(), store = f.entry(), project = f.projects[0]!;
  const writer = openShardStore({ memoryDir: f.home, project, deferPromotions: true });
  let wrote: string | undefined, attempted = false;
  try {
    const progress = new SyncProgress({ sink: event => {
      if (event.phase !== "policy-evaluation" || attempted) return;
      attempted = true;
      wrote = writer.note({ ...note("local decision while evaluating", project), tier: "short", task: project + "#1229@2000" });
    } });
    const result = await sync.syncMemory(store, { ...f.opts(remote), progress });
    expect(attempted).toBeTrue();
    expect(wrote).toBeDefined();
    expect(result).toMatchObject({ ok: false, pushed: false });
    expect(f.plans()).toEqual([]);
    expect(refsOf(remote)).toEqual([]);
    expect(writer.list({ project }).map(row => row.id)).toContain(wrote!);
    expect((await sync.syncMemory(store, f.opts(remote))).ok).toBeTrue();
  } finally { writer.close(); }
}, 90_000);

test("#1229 a replaced shard during remote preparation cannot receive a mutation lock or a publication", async () => {
  const f = await inventoryFixture(1), remote = bareRemote(), store = f.entry();
  const original = store.dir, moved = join(f.home, "prior-user");
  const git = sync.generationSyncGitBytes;
  let changed = false;
  const spy = spyOn(sync, "generationSyncGitBytes").mockImplementation(async (...args) => {
    const result = await git(...args);
    if (!changed && args[1].includes("ls-remote")) {
      renameSync(original, moved);
      changed = true;
      mkdirSync(original, { mode: 0o700 });
    }
    return result;
  });
  try {
    const result = await sync.syncMemory(store, f.opts(remote));
    expect(changed).toBeTrue();
    expect(result).toMatchObject({ ok: false, pushed: false });
    expect(existsSync(join(original, "mutation-lock.db"))).toBeFalse();
    expect(f.plans()).toEqual([]);
    expect(refsOf(remote)).toEqual([]);
  } finally {
    spy.mockRestore();
    if (changed) { renameSync(original, join(f.home, "replacement")); renameSync(moved, original); }
  }
}, 60_000);

for (const kind of ["transport", "shard"] as const) {
  test(`#1229 a replaced ${kind} directory during lock-wait cannot receive a retry`, async () => {
    const f = await inventoryFixture(1), remote = bareRemote(), store = f.entry();
    const dir = kind === "transport" ? join(f.home, "shard-sync-placement") : store.dir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const moved = join(f.home, "prior-directory"), held = acquireMutation(dir, f.home, undefined, 0)!;
    let changed = false;
    try {
      const progress = new SyncProgress({ sink: event => {
        if (changed || !event.lockWait) return;
        renameSync(dir, moved);
        changed = true;
        mkdirSync(dir, { mode: 0o700 });
      } });
      const result = await sync.syncMemory(store, { ...f.opts(remote), progress });
      expect(changed).toBeTrue();
      expect(existsSync(join(dir, "mutation-lock.db"))).toBeFalse();
      expect(result).toMatchObject({ ok: false, pushed: false });
      expect(f.plans()).toEqual([]);
      expect(refsOf(remote)).toEqual([]);
    } finally {
      if (changed) { renameSync(dir, join(f.home, "replacement")); renameSync(moved, dir); }
      held();
    }
  }, 60_000);
}

// Hold the transport response after a real local Git subprocess completes. This is still inside its promise.
test("#1229 a fetch and an in-flight push admit short writes but keep the transport exclusive", async () => {
  const peer = await inventoryFixture(1), remote = bareRemote();
  expect((await sync.syncMemory(peer.entry(), peer.opts(remote))).pushed).toBe(true);
  const f = await inventoryFixture(1), project = f.projects[0]!, store = f.entry();
  const writer = openShardStore({ memoryDir: f.home, project, deferPromotions: true });
  const phases: string[] = [], written: string[] = [];
  const git = sync.generationSyncGit;
  const spy = spyOn(sync, "generationSyncGit").mockImplementation(async (...args) => {
    const result = await git(...args);
    const phase = args[1].find(arg => arg === "fetch" || arg === "push");
    if (!phase || result.code !== 0) return result;
    phases.push(phase);
    const root = acquireMutation(join(f.home, "shard-sync-placement"), f.home, undefined, 0);
    root?.();
    expect(root).toBeUndefined();
    const home = acquireMutation(f.home, f.home, undefined, 0);
    home?.();
    expect(home).toBeDefined();
    const id = writer.note({ ...note("local during " + phase, project), tier: "short", task: project + "#1229@1000" });
    expect(writer.list({ project }).some(row => row.id === id)).toBe(true);
    written.push(id);
    return result;
  });
  try {
    const result = await sync.syncMemory(store, f.opts(remote));
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(phases).toEqual(["fetch", "push"]);
    expect(written).toHaveLength(2);
    expect(writer.list({ project }).map(row => row.id)).toEqual(expect.arrayContaining(written));
    spy.mockRestore();
    expect((await sync.syncMemory(store, f.opts(remote))).ok).toBe(true);
    for (const ref of refsOf(remote)) {
      const probe = memoryGitSync(["-C", remote, "grep", "-a", "-F", "local during ", ref], { encoding: "utf8" });
      expect(probe.status).toBe(1);
    }
  } finally { spy.mockRestore(); writer.close(); }
}, 120_000);

test("#1229 a lost local lock after remote acceptance preserves an unknown attempt and never pushes twice", async () => {
  const f = await inventoryFixture(1), remote = bareRemote(), store = f.entry();
  let waited = false;
  const progress = new SyncProgress({ sink: event => { if (event.lockWait) waited = true; } });
  let held: MutationHandle | undefined, pushes = 0;
  const git = sync.generationSyncGit;
  const spy = spyOn(sync, "generationSyncGit").mockImplementation(async (...args) => {
    const result = await git(...args);
    if (args[1].includes("push") && result.code === 0 && ++pushes === 1)
      held = acquireMutation(f.home, f.home, undefined, 0);
    return result;
  });
  try {
    const failed = await sync.syncMemory(store, { ...f.opts(remote), progress });
    expect(waited).toBeFalse();
    expect(held).toBeDefined();
    expect(failed.skipped).toBeUndefined();
    expect(failed).toMatchObject({ ok: false, placementPublication: { outcome: "unknown" } });
    const hash = readPlacementJournal(f.home, f.epochHash).publicationReservation!.attemptHash;
    expect(failed.placementPublication?.attemptHash).toBe(hash);
    expect(readPlacementPublication(f.home, f.epochHash, hash).phase).toBe("publication-intent");
    held!(); held = undefined;
    expect((await sync.syncMemory(store, f.opts(remote))).ok).toBe(true);
    expect(readPlacementPublication(f.home, f.epochHash, hash).phase).toBe("completed");
    expect(readPlacementJournal(f.home, f.epochHash).publicationReservation).toBeUndefined();
    expect(pushes).toBe(1);
  } finally { held?.(); spy.mockRestore(); }
}, 90_000);
