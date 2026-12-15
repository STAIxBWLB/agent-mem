import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { generationSyncLock } from "../src/memory/generation-sync.ts";
import * as checkpointStorage from "../src/memory/sync-placement-checkpoint-storage.ts";
import * as inventory from "../src/memory/sync-placement-inventory.ts";
import { syncMemory, type SyncResult } from "../src/memory/sync.ts";
import { shardDir, userShardDir } from "../src/memory/shard.ts";
import { readSyncStatus, SYNC_PROGRESS_DIR } from "../src/memory/sync-progress.ts";
import { bareRemote, closeInventoryFixtures, inventoryFixture } from "./fakes/sync-placement-inventory.ts";

// #868: a host placement sync (no caller progress callback) is visible in `amem sync --status` while it runs, even
// behind more newer busy skips than the status bound.
afterEach(closeInventoryFixtures);

async function status(home: string, json: boolean): Promise<string> {
  const saved = process.env.AMEM_HOME; process.env.AMEM_HOME = home;
  try { return await runCli(["sync", "--status", ...(json ? ["--json"] : [])], { cwd: home, env: {} }); }
  finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; }
}

/** A host winner in its own process that pauses once, while it holds the sync lock, in the named synchronous callout. */
function spawnWinner(f: Awaited<ReturnType<typeof inventoryFixture>>, remote: string, pauseIn: "policy" | "attest") {
  const root = join(f.home, "shard-sync-placement"), gate = join(f.root, `release-${pauseIn}`), held = join(f.root, `holds-${pauseIn}`);
  const src = (name: string) => JSON.stringify(fileURLToPath(new URL(`../src/memory/${name}`, import.meta.url)));
  const winner = Bun.spawn(["bun", "-e", `
    import { existsSync, writeFileSync } from "node:fs";
    import { openShardStore } from ${src("store.ts")}; import { syncMemory } from ${src("sync.ts")}; import { generationSyncLock } from ${src("generation-sync.ts")};
    const pause = new Int32Array(new SharedArrayBuffer(4)); let waited = false;
    const hold = kind => {
      if (kind !== ${JSON.stringify(pauseIn)} || waited) return;
      const probe = generationSyncLock(${JSON.stringify(root)});
      if (probe) { probe(); return; }
      waited = true; writeFileSync(${JSON.stringify(held)}, ""); while (!existsSync(${JSON.stringify(gate)})) Atomics.wait(pause, 0, 0, 20);
    };
    const policyVersion = () => { hold("policy"); return "initial"; };
    const attest = () => { hold("attest"); return { writers: [{ writerId: "1".repeat(64), version: "0.22.0", pin: "2".repeat(64), publicationFormat: "agent-mem.sync-placement/v1", compatible: true }], legacySyncQuiesced: true }; };
    const store = openShardStore({ memoryDir: ${JSON.stringify(f.home)}, user: true, deferPromotions: true });
    const result = await syncMemory(store, { remote: ${JSON.stringify(remote)}, visibility: async () => "private", placementAttestation: attest, policyVersion });
    store.close(); process.stdout.write(JSON.stringify({ ok: result.ok, waited }));
  `], { stdout: "pipe", stderr: "pipe", env: { ...process.env, AMEM_HOME: f.home } });
  return { gate, held, winner };
}

test("#868 a host sync paused after taking its locks, before the remote check, is listed as running", async () => {
  const f = await inventoryFixture(1), remote = bareRemote();
  expect((await syncMemory(f.entry(), f.opts(remote))).ok).toBe(true);
  const { gate, held, winner } = spawnWinner(f, remote, "attest");
  try {
    for (let tries = 0; !existsSync(held); tries++) { if (tries > 6000 || winner.exitCode !== null) throw Error(`winner never held the lock: ${await new Response(winner.stderr).text()}`); await Bun.sleep(10); }
    const running = readSyncStatus(f.home).operations.filter(op => op.state === "running");
    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({ phase: "remote-verification", ownerLiveness: "live" });
    const id = running[0]!.operationId;
    const json = JSON.parse(await status(f.home, true)) as { operations: { operationId: string; state: string }[] };
    expect(json.operations.find(op => op.operationId === id)?.state).toBe("running");
    expect(await status(f.home, false)).toContain(id);
    writeFileSync(gate, "");
    expect(await winner.exited).toBe(0);
    expect(JSON.parse(await new Response(winner.stdout).text())).toEqual({ ok: true, waited: true });
  } finally { writeFileSync(gate, ""); winner.kill(); }
}, 300_000);

test("#868/#916 a delayed winning host sync stays visible in --status ahead of eight newer busy skips, and after it completes", async () => {
  const f = await inventoryFixture(1), remote = bareRemote(), root = join(f.home, "shard-sync-placement");
  expect((await syncMemory(f.entry(), f.opts(remote))).ok).toBe(true);
  const { gate, held, winner } = spawnWinner(f, remote, "policy");
  try {
    for (let tries = 0; !existsSync(held); tries++) { if (tries > 6000 || winner.exitCode !== null) throw Error(`winner never held the lock: ${await new Response(winner.stderr).text()}`); await Bun.sleep(10); }
    for (let index = 0; index < 8; index++) {
      await Bun.sleep(2); // distinct, newer start times than the winner
      expect(await syncMemory(f.entry(), f.opts(remote))).toMatchObject({ skipped: "busy" });
    }
    const during = readSyncStatus(f.home);
    expect(during.operations).toHaveLength(8);
    const running = during.operations.filter(op => op.state === "running");
    expect(running).toHaveLength(1);
    expect(during.operations[0]).toMatchObject({ state: "running", ownerLiveness: "live" });
    expect(during.operations.slice(1).every(op => op.skipped === "busy" && op.startedUnixMs >= running[0]!.startedUnixMs)).toBe(true);
    const id = running[0]!.operationId;
    const json = JSON.parse(await status(f.home, true)) as { operations: { operationId: string; state: string }[] };
    expect(json.operations.find(op => op.operationId === id)?.state).toBe("running");
    const human = await status(f.home, false);
    expect(human).toContain(id); expect(human.indexOf(id)).toBeLessThan(human.indexOf("skipped (busy)"));
    writeFileSync(gate, "");
    expect(await winner.exited).toBe(0);
    expect(JSON.parse(await new Response(winner.stdout).text())).toEqual({ ok: true, waited: true });
    // #916: once terminal it is the most recent completion, so it stays first with seven skips; JSON and human show the same ids in order.
    const after = JSON.parse(readFileSync(join(f.home, SYNC_PROGRESS_DIR, `${id}.json`), "utf8")) as { state: string; elapsedMs: number };
    expect(after.state).toBe("succeeded");
    const done = JSON.parse(await status(f.home, true)) as { operations: { operationId: string; state: string; skipped?: string }[] };
    expect(done.operations).toHaveLength(8);
    expect(done.operations[0]).toMatchObject({ operationId: id, state: "succeeded" });
    expect(done.operations.slice(1).every(op => op.skipped === "busy")).toBe(true);
    const text = await status(f.home, false), at = done.operations.map(op => text.indexOf(op.operationId));
    expect(at.every((position, index) => position >= 0 && (index === 0 || position > at[index - 1]!))).toBe(true);
  } finally { writeFileSync(gate, ""); winner.kill(); }
}, 300_000);

test("#868 a failing telemetry sink changes neither the host sync result nor its locks", async () => {
  const f = await inventoryFixture(1), remote = bareRemote(), root = join(f.home, "shard-sync-placement");
  writeFileSync(join(f.home, SYNC_PROGRESS_DIR), "not a directory\n"); // every sidecar write throws
  const result = await syncMemory(f.entry(), f.opts(remote));
  expect(result).toMatchObject({ ok: true, pushed: true });
  const lock = generationSyncLock(root); expect(lock).toBeTruthy(); lock!();
  expect(readSyncStatus(f.home)).toEqual({ operations: [], malformed: 0 });
  expect((await syncMemory(f.entry(), f.opts(remote))).ok).toBe(true);
}, 300_000);

const sidecars = (home: string) => (existsSync(join(home, SYNC_PROGRESS_DIR)) ? readdirSync(join(home, SYNC_PROGRESS_DIR)) : []).filter(name => /^[a-f0-9]{16}\.json$/.test(name))
  .map(name => JSON.parse(readFileSync(join(home, SYNC_PROGRESS_DIR, name), "utf8")) as { state: string; skipped?: string });

test("#868 one busy host skip leaves exactly one terminal record", async () => {
  const f = await inventoryFixture(1), remote = bareRemote();
  expect((await syncMemory(f.entry(), f.opts(remote))).ok).toBe(true);
  const before = sidecars(f.home).length;
  const release = generationSyncLock(join(f.home, "shard-sync-placement")); if (!release) throw Error("fixture lock unavailable");
  try { expect(await syncMemory(f.entry(), f.opts(remote))).toMatchObject({ skipped: "busy" }); } finally { release(); }
  const after = sidecars(f.home);
  expect(after).toHaveLength(before + 1);
  expect(after.filter(row => row.skipped === "busy")).toHaveLength(1);
  expect(after.some(row => row.state === "running")).toBe(false);
}, 300_000);

test("#868 a host run refused before any work (checkpoint pending) leaves no status record", async () => {
  const f = await inventoryFixture(1), remote = bareRemote();
  const pending = spyOn(checkpointStorage, "placementCheckpointPending").mockReturnValue(true);
  try { expect(await syncMemory(f.entry(), f.opts(remote))).toMatchObject({ ok: false, failure: { cause: "checkpoint-pending" } }); }
  finally { pending.mockRestore(); }
  expect(existsSync(join(f.home, SYNC_PROGRESS_DIR)) ? sidecars(f.home) : []).toEqual([]);
}, 300_000);

test("#868 a throw after the host reporter exists leaves one failed record and none running", async () => {
  const f = await inventoryFixture(1);
  const bound: SyncResult = { ok: false, pushed: false, entries: 0, error: "bounded", failure: { cause: "bound" },
    placementPublication: { outcome: "not-needed", withheld: 0, exported: 0, bound: { kind: "journal-objects" } } as unknown as SyncResult["placementPublication"] };
  const opened: { close(): void }[] = [];
  await expect(inventory.syncPlacementInventory(f.home, {}, {
    open: realm => { const store = f.entry(); opened.push(store); void realm; return store; },
    close: () => {},
    publish: async (_primary, _targets, options) => { options.progress?.phase("publication"); return bound; }, // work began
    checkpointOnBound: async () => { throw Error("fixture checkpoint failure"); },
  })).rejects.toThrow("fixture checkpoint failure");
  const rows = sidecars(f.home);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.state).toBe("failed");
  expect(readSyncStatus(f.home).operations.some(op => op.state === "running")).toBe(false);
}, 300_000);

test("#868 a successful checkpoint clears the first attempt's deferred failure", async () => {
  const f = await inventoryFixture(1);
  const bound: SyncResult = { ok: false, pushed: false, entries: 0, error: "bounded", failure: { cause: "bound" },
    placementPublication: { outcome: "not-needed", withheld: 0, exported: 0, bound: { kind: "journal-objects" } } as unknown as SyncResult["placementPublication"] };
  let attempts = 0;
  const result = await inventory.syncPlacementInventory(f.home, {}, {
    open: () => f.entry(), close: () => {},
    publish: async (_primary, _targets, options) => {
      attempts++;
      options.progress?.phase("journal", "objects", 10);
      if (attempts === 1) { options.progress?.finish("failed", "bound", "size-bound"); return bound; }
      return { ok: true, pushed: true, entries: 0 };
    },
    checkpointOnBound: async () => ({ ok: true, window: 1, objectsBefore: 10, objectsAfter: 2 }),
  });
  expect(result).toMatchObject({ ok: true, checkpoint: { window: 1 } });
  expect(attempts).toBe(2);
  expect(sidecars(f.home)).toHaveLength(1);
  expect(sidecars(f.home)[0]!.state).toBe("succeeded");
}, 300_000);

test("#868 a failed checkpoint retry records the retry failure", async () => {
  const f = await inventoryFixture(1);
  const bound: SyncResult = { ok: false, pushed: false, entries: 0, error: "bounded", failure: { cause: "bound" },
    placementPublication: { outcome: "not-needed", withheld: 0, exported: 0, bound: { kind: "journal-objects" } } as unknown as SyncResult["placementPublication"] };
  const retried: SyncResult = { ok: false, pushed: false, entries: 0, error: "remote failed", failure: { cause: "remote" } };
  let attempts = 0;
  const result = await inventory.syncPlacementInventory(f.home, {}, {
    open: () => f.entry(), close: () => {},
    publish: async (_primary, _targets, options) => {
      attempts++;
      options.progress?.phase("journal", "objects", 10);
      if (attempts === 1) { options.progress?.finish("failed", "bound", "size-bound"); return bound; }
      options.progress?.finish("failed", "unavailable", "remote"); return retried;
    },
    checkpointOnBound: async () => ({ ok: true, window: 1, objectsBefore: 10, objectsAfter: 2 }),
  });
  expect(result).toMatchObject({ ok: false, failure: { cause: "remote" } });
  expect(attempts).toBe(2);
  expect(sidecars(f.home)).toHaveLength(1);
  expect(sidecars(f.home)[0]).toMatchObject({ state: "failed", cause: "unavailable", category: "remote" });
}, 300_000);

test("#868 a refused checkpoint retains the first attempt failure", async () => {
  const f = await inventoryFixture(1);
  const bound: SyncResult = { ok: false, pushed: false, entries: 0, error: "bounded", failure: { cause: "bound" },
    placementPublication: { outcome: "not-needed", withheld: 0, exported: 0, bound: { kind: "journal-objects" } } as unknown as SyncResult["placementPublication"] };
  const result = await inventory.syncPlacementInventory(f.home, {}, {
    open: () => f.entry(), close: () => {},
    publish: async (_primary, _targets, options) => { options.progress?.phase("journal", "objects", 10); options.progress?.finish("failed", "bound", "size-bound"); return bound; },
    checkpointOnBound: async () => ({ ok: false, cause: "fence", message: "refused" }),
  });
  expect(result).toMatchObject({ ok: false, failure: { cause: "checkpoint-refused" } });
  expect(sidecars(f.home)).toHaveLength(1);
  expect(sidecars(f.home)[0]).toMatchObject({ state: "failed", cause: "bound", category: "size-bound" });
}, 300_000);

test("#868 a successful host run with only not-local realms still records success", async () => {
  const f = await inventoryFixture(1);
  rmSync(join(userShardDir(f.home), "generation.json"));
  for (const project of f.projects) rmSync(join(shardDir(f.home, project), "generation.json"));
  expect(existsSync(join(f.home, SYNC_PROGRESS_DIR))).toBe(false);
  const result = await inventory.syncPlacementInventory(f.home, {}, {
    open: () => { throw Error("no local realm should be opened"); }, close: () => {},
    publish: async () => { throw Error("there should be no publication"); },
  });
  expect(result).toMatchObject({ ok: true, pushed: false });
  expect(sidecars(f.home)).toHaveLength(1);
  expect(sidecars(f.home)[0]!.state).toBe("succeeded");
}, 300_000);
