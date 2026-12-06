import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { activationOwnRoot, placementActivationFixture } from "./fakes/sync-placement-activation.ts";
import { activateSyncPlacement } from "../src/memory/sync-placement-activation.ts";
import { openShardStore } from "../src/memory/store.ts";
import { syncMemory } from "../src/memory/sync.ts";
import { activePlacementWriterContext } from "../src/sync-placement-writer-context.ts";
import { readPlacementJournal, releasePlacementStorageCaches } from "../src/memory/sync-placement-journal-storage.ts";
import { PLACEMENT_CHECKPOINT_PENDING_MESSAGE } from "../src/memory/sync-placement-checkpoint-storage.ts";
import { readEffectiveSyncPlacementWriters } from "../src/memory/sync-placement-effective-writers.ts";
import { confirmPlacementCheckpoint, previewPlacementCheckpoint } from "../src/memory/sync-placement-checkpoint-person.ts";
import { PLACEMENT_CHECKPOINT_BUSY_MESSAGE, PlacementInventoryFenceError, placementFenceWaitForTest, withPlacementActivationFences, withPlacementMutationFences } from "../src/memory/sync-placement-activation-locks.ts";
import { generationSyncLock } from "../src/memory/generation-sync.ts";
import { createInspectionRemote } from "./fakes/sync-placement-inspection.ts";
import { runCli } from "../src/cli.ts";
import { applyRealmAdmission } from "../src/memory/sync-placement-realm-admission.ts";
import { readEffectiveRealmInventory } from "../src/memory/sync-placement-realm-effective.ts";
import { readActivePlacementBinding } from "../src/memory/sync-placement-active.ts";
import { readPlacementRuntimeMarkers } from "../src/memory/sync-placement-guard.ts";
import { registerReaderLease } from "../src/memory/reader-lease.ts";
import { acquireMutation } from "../src/memory/mutation.ts";
import { createPlacementRecord } from "../src/memory/sync-placement-journal-format.ts";
import { canonicalJSON, withProfileLock } from "../src/memory/generation.ts";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

// #578 Q1+Q3: the checkpoint fences placement writers only; live curated readers no longer block it.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); releasePlacementStorageCaches(); placementFenceWaitForTest.reset(); });
async function fixture() {
  const f = await placementActivationFixture(); cleanup.push(f.close);
  await activateSyncPlacement(f.options("apply"));
  writeFileSync(join(f.base, "formats.json"), JSON.stringify([{ surface: "home", minReader: "0.30.0", since: "2026-11-19" }]) + "\n", { mode: 0o600 });
  const remote = createInspectionRemote(f.root), attest = () => activePlacementWriterContext(f.base, activationOwnRoot).attest();
  const sync = async () => {
    const store = openShardStore({ memoryDir: f.base, project: f.project, deferPromotions: true });
    try { return await syncMemory(store, { remote, visibility: async () => "private", placementAttestation: attest }); } finally { store.close(); }
  };
  const opts = { writerRoots: [activationOwnRoot], ownRoot: activationOwnRoot };
  return { ...f, sync, opts, epochHash: readEffectiveSyncPlacementWriters(f.base).epochHash };
}
const inventory = (home: string) => {
  const markers = readPlacementRuntimeMarkers(home);
  return readEffectiveRealmInventory(home, readActivePlacementBinding(home, markers.profile, markers.shards)!);
};

test("#578: a live curated reader lease no longer blocks the checkpoint confirm", async () => {
  const f = await fixture(); expect((await f.sync()).ok).toBe(true);
  const reader = openShardStore({ memoryDir: f.base, project: f.project, deferPromotions: true });
  try {
    const preview = await previewPlacementCheckpoint(f.base, f.opts);
    expect(await confirmPlacementCheckpoint(f.base, preview, f.opts)).toMatchObject({ window: 1, renewed: true });
    // The reader opened before the commit keeps working on its curated shard.
    expect(reader.list({ project: f.project }).length).toBeGreaterThanOrEqual(0);
  } finally { reader.close(); }
}, 240_000);

test("#578: an extension-log reader fails closed: checkpoint-pending during the interval, changed after the commit", async () => {
  const f = await fixture(); expect((await f.sync()).ok).toBe(true);
  await expect(applyRealmAdmission(f.base, "example.test/checkpoint/extension", { mode: "apply" })).resolves.toMatchObject({ state: "admitted" });
  releasePlacementStorageCaches();
  const before = inventory(f.base);
  expect(before.realms.length).toBeGreaterThan(1);
  const preview = await previewPlacementCheckpoint(f.base, f.opts);
  let pending: unknown = "not reached";
  await confirmPlacementCheckpoint(f.base, preview, { ...f.opts, phase: phase => {
    if (phase !== "intent-fsync") return;
    releasePlacementStorageCaches();
    try { inventory(f.base); pending = "opened"; } catch (error) { pending = error; }
  } });
  // During the pending interval a fresh extension-log reader refuses rather than reading a half-written window.
  expect(pending).toBeInstanceOf(Error);
  expect(String((pending as Error).message ?? pending)).not.toBe("opened");
  releasePlacementStorageCaches();
  // The reader opened before the commit holds a token naming window 0 and fails `changed` on its next recheck.
  expect(() => before.assertCurrent()).toThrow();
  // A reader opened after the commit sees the renewed window and the same realms.
  expect(inventory(f.base).realms).toEqual(before.realms);
}, 240_000);

test("#578: a reader that starts while the checkpoint holds the profile lock is refused admission", async () => {
  const f = await fixture(); expect((await f.sync()).ok).toBe(true);
  const preview = await previewPlacementCheckpoint(f.base, f.opts);
  let admission: unknown = "not reached";
  await confirmPlacementCheckpoint(f.base, preview, { ...f.opts, phase: phase => {
    if (phase !== "intent-fsync") return;
    try { const release = registerReaderLease(f.base, { busyTimeoutMs: 0 }); release(); admission = "admitted"; } catch (error) { admission = error; }
  } });
  expect(admission).toBeInstanceOf(Error);
  expect((admission as Error).message).toMatch(/profile lock|profile\.lock/);
}, 240_000);

test("#578: the checkpoint busy refusal names its own next step, and a marked CLI prints it instead of the masked line", async () => {
  const f = await fixture(); expect((await f.sync()).ok).toBe(true);
  const preview = await previewPlacementCheckpoint(f.base, f.opts);
  placementFenceWaitForTest.set({ waitMs: 300, minMs: 50, maxMs: 100 });
  const held = acquireMutation(f.base, f.base); expect(held).toBeTruthy();
  try {
    const error = await confirmPlacementCheckpoint(f.base, preview, f.opts).catch(caught => caught);
    expect(error).toBeInstanceOf(PlacementInventoryFenceError);
    expect((error as PlacementInventoryFenceError).causeClass).toBe("busy");
    expect((error as Error).message).toBe(PLACEMENT_CHECKPOINT_BUSY_MESSAGE);
    const plan = join(f.root, "checkpoint-plan.json"); writeFileSync(plan, JSON.stringify(preview), { mode: 0o600 });
    const prior = process.env.AMEM_HOME; process.env.AMEM_HOME = f.base;
    try {
      const marked = await runCli(["migrate", "--sync-placement", "--checkpoint", "--confirm", "--plan", plan, "--writer-root", activationOwnRoot],
        { cwd: f.root, env: { CODEX_THREAD_ID: "t" }, stdinTTY: false }).catch(caught => caught as Error);
      expect(marked).toBeInstanceOf(Error);
      expect((marked as Error).message).toBe(PLACEMENT_CHECKPOINT_BUSY_MESSAGE);
      expect((marked as Error).message).not.toContain("Memory operation unavailable or refused");
    } finally { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; }
  } finally { held!(); }
  // Activation keeps its own text: the checkpoint wording never leaks to the other callers.
  expect(new PlacementInventoryFenceError("busy").message).toContain("--dry-run before retrying");
  expect(PLACEMENT_CHECKPOINT_PENDING_MESSAGE).not.toBe(PLACEMENT_CHECKPOINT_BUSY_MESSAGE);
}, 240_000);

test("#578: the confirm on a 254-object live window, with a live reader, reports how long the fence is held", async () => {
  const f = await fixture(); expect((await f.sync()).ok).toBe(true);
  const epochDir = join(f.base, "sync-placement", "epochs", f.epochHash), initial = readPlacementJournal(f.base, f.epochHash);
  const hold = initial.records.find(record => record.kind === "hold");
  if (!hold || hold.kind !== "hold") throw Error("isolated fixture needs a real hold");
  const { schema: _schema, epochHash: _epoch, sequence: _sequence, previousHash: _previous, seal: _seal, ...event } = hold;
  const chunks = readdirSync(epochDir).filter(name => /^records-\d{5}\.jsonl$/.test(name)).length;
  let head = initial.headHash, sequence = initial.sequence;
  // One valid, chained hold per closed chunk brings the live window to 254 objects (the live home's count, #462).
  for (let index = 0; index < 254 - initial.objects; index++) {
    const record = createPlacementRecord(f.epochHash, ++sequence, head, { ...event, requestId: sha(`fence request ${index}`), effectHash: sha(`fence effect ${index}`) });
    writeFileSync(join(epochDir, `records-${String(chunks + index).padStart(5, "0")}.jsonl`), canonicalJSON(record) + "\n", { mode: 0o600 });
    head = record.seal;
  }
  releasePlacementStorageCaches();
  expect(readPlacementJournal(f.base, f.epochHash).objects).toBe(254);
  const reader = openShardStore({ memoryDir: f.base, project: f.project, deferPromotions: true });
  try {
    const preview = await previewPlacementCheckpoint(f.base, f.opts);
    const begun = performance.now();
    expect(await confirmPlacementCheckpoint(f.base, preview, f.opts)).toMatchObject({ window: 1, renewed: true });
    console.log(JSON.stringify({ diagnostic: "checkpoint-fence-hold/v1", liveObjects: 254, confirmMs: Math.round(performance.now() - begun) }));
  } finally { reader.close(); }
}, 240_000);

const files = (dir: string) => readdirSync(dir, { recursive: true }).map(String).sort();
test("#805: a checkpoint waits for a sync lock released before the deadline and commits without a second command", async () => {
  const f = await fixture(); expect((await f.sync()).ok).toBe(true);
  placementFenceWaitForTest.set({ waitMs: 10_000, minMs: 100, maxMs: 300 });
  const preview = await previewPlacementCheckpoint(f.base, f.opts);
  const held = generationSyncLock(f.base); expect(held).toBeTruthy();
  const probes: string[] = [];
  const timer = setTimeout(() => {
    // Between attempts the waiting checkpoint holds nothing: a reader admits, another mutation and sync lock are free.
    try { registerReaderLease(f.base, { busyTimeoutMs: 0 })(); probes.push("reader"); } catch (error) { probes.push(`reader: ${error}`); }
    const mutation = acquireMutation(f.base, f.base); probes.push(mutation ? "mutation" : "mutation busy"); mutation?.();
    for (const name of ["shard-sync", "shard-sync-placement"]) {
      const dir = join(f.base, name); if (!existsSync(dir)) continue;
      const sync = generationSyncLock(dir); probes.push(sync ? "sync" : `sync busy ${name}`); sync?.();
    }
    held!();
  }, 1_200);
  try {
    expect(await confirmPlacementCheckpoint(f.base, preview, f.opts)).toMatchObject({ window: 1, renewed: true });
  } finally { clearTimeout(timer); }
  expect(probes.slice(0, 2)).toEqual(["reader", "mutation"]);
  expect(probes.slice(2).every(probe => probe === "sync")).toBe(true);
}, 240_000);

test("#805: a lock held past the deadline gives the unchanged busy refusal and writes nothing", async () => {
  const f = await fixture(); expect((await f.sync()).ok).toBe(true);
  placementFenceWaitForTest.set({ waitMs: 800, minMs: 100, maxMs: 200 });
  const preview = await previewPlacementCheckpoint(f.base, f.opts);
  const before = files(join(f.base, "sync-placement"));
  const held = generationSyncLock(f.base); expect(held).toBeTruthy();
  const begun = performance.now();
  try {
    const error = await confirmPlacementCheckpoint(f.base, preview, f.opts).catch(caught => caught);
    expect((error as Error).message).toBe(PLACEMENT_CHECKPOINT_BUSY_MESSAGE);
  } finally { held!(); }
  expect(performance.now() - begun).toBeGreaterThanOrEqual(500);
  releasePlacementStorageCaches();
  expect(files(join(f.base, "sync-placement"))).toEqual(before);
}, 240_000);

test("#805: an abort ends the wait, a busy thrown by work is not retried, and activation still refuses on the first miss", async () => {
  const f = await fixture(); expect((await f.sync()).ok).toBe(true);
  placementFenceWaitForTest.set({ waitMs: 60_000, minMs: 100, maxMs: 200 });
  const held = generationSyncLock(f.base); expect(held).toBeTruthy();
  try {
    const stop = new AbortController(); setTimeout(() => stop.abort(), 300);
    const begun = performance.now();
    const aborted = await withPlacementMutationFences(f.base, [], async () => "ran", { surface: "checkpoint", signal: stop.signal }).catch(caught => caught);
    expect((aborted as PlacementInventoryFenceError).causeClass).toBe("busy");
    expect(performance.now() - begun).toBeLessThan(5_000);
    const activation = performance.now();
    const refused = await withPlacementActivationFences(f.base, [], async () => "ran").catch(caught => caught);
    expect(refused).toBeInstanceOf(PlacementInventoryFenceError);
    expect(performance.now() - activation).toBeLessThan(5_000);
  } finally { held!(); }
  let calls = 0;
  const thrown = await withPlacementMutationFences(f.base, [], async () => { calls++; throw new PlacementInventoryFenceError("busy", "admit"); }, { surface: "admit" }).catch(caught => caught);
  expect(thrown).toBeInstanceOf(PlacementInventoryFenceError); expect(calls).toBe(1);
}, 240_000);

/** Holds the home profile lock from this process until `release` is called. */
async function holdProfile(home: string) {
  let release!: () => void, held!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), taken = new Promise<void>(resolve => { held = resolve; });
  const done = withProfileLock(home, async () => { held(); await gate; });
  await taken;
  return async () => { release(); await done; };
}

test("#805: profile-lock contention is a retried busy: a released profile lock lets the checkpoint fence run, a held one gives the surface refusal", async () => {
  const f = await fixture(); expect((await f.sync()).ok).toBe(true);
  placementFenceWaitForTest.set({ waitMs: 10_000, minMs: 100, maxMs: 300 });
  // The fence alone: the confirm's pre-fence headroom read takes the profile lock on its own terms.
  const release = await holdProfile(f.base);
  setTimeout(() => { void release(); }, 4_000); // longer than one 3 s profile-lock wait
  expect(await withPlacementMutationFences(f.base, [], async () => "ran", { surface: "checkpoint" })).toBe("ran");
  expect(placementFenceWaitForTest.misses()).toBeGreaterThan(0);
  placementFenceWaitForTest.set({ waitMs: 500, minMs: 50, maxMs: 100 });
  const again = await holdProfile(f.base);
  try {
    let entered = false;
    const begun = performance.now();
    const error = await withPlacementMutationFences(f.base, [], async () => { entered = true; }, { surface: "checkpoint" }).catch(caught => caught);
    expect((error as Error).message).toBe(PLACEMENT_CHECKPOINT_BUSY_MESSAGE);
    expect(entered).toBe(false);
    // The 3 s profile-lock wait is cut to the remaining deadline.
    expect(performance.now() - begun).toBeLessThan(2_000);
  } finally { await again(); }
}, 240_000);

test("#805: the deadline and an abort bound a mutation or profile acquisition already in progress", async () => {
  const f = await fixture(); expect((await f.sync()).ok).toBe(true);
  placementFenceWaitForTest.set({ waitMs: 500, minMs: 50, maxMs: 100 });
  const held = acquireMutation(f.base, f.base); expect(held).toBeTruthy();
  try {
    const begun = performance.now();
    const error = await withPlacementMutationFences(f.base, [], async () => "ran", { surface: "renewal" }).catch(caught => caught);
    expect((error as PlacementInventoryFenceError).causeClass).toBe("busy");
    expect((error as Error).message).toContain("Sync placement writer renewal is busy");
    // A single mutation acquisition would otherwise wait MUTATION_BUSY_TIMEOUT_MS (3 s).
    expect(performance.now() - begun).toBeLessThan(2_000);
  } finally { held!(); }
  placementFenceWaitForTest.set({ waitMs: 60_000, minMs: 50, maxMs: 100 });
  const release = await holdProfile(f.base);
  try {
    const stop = new AbortController(); setTimeout(() => stop.abort(), 200);
    let entered = false;
    const begun = performance.now();
    const error = await withPlacementMutationFences(f.base, [], async () => { entered = true; }, { surface: "admit", signal: stop.signal }).catch(caught => caught);
    expect((error as PlacementInventoryFenceError).causeClass).toBe("busy");
    expect(entered).toBe(false);
    expect(performance.now() - begun).toBeLessThan(2_000);
  } finally { await release(); }
}, 240_000);

test("#805: a timer abort fires while another process holds mutation-lock.db, and work never runs", async () => {
  const f = await fixture(); expect((await f.sync()).ok).toBe(true);
  placementFenceWaitForTest.set({ waitMs: 60_000, minMs: 50, maxMs: 100 });
  const script = `const { Database } = require("bun:sqlite"); const db = new Database(${JSON.stringify(join(f.base, "mutation-lock.db"))});
db.run("BEGIN IMMEDIATE"); console.log("held"); Bun.sleepSync(800); db.run("ROLLBACK"); db.close();`;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe" });
  const reader = child.stdout.getReader(); await reader.read(); reader.releaseLock();
  let entered = false;
  const begun = performance.now();
  const error = await withPlacementMutationFences(f.base, [], async () => { entered = true; }, { surface: "checkpoint", signal: AbortSignal.timeout(100) }).catch(caught => caught);
  const elapsed = performance.now() - begun;
  await child.exited;
  expect(entered).toBe(false);
  expect((error as Error).message).toBe(PLACEMENT_CHECKPOINT_BUSY_MESSAGE);
  expect(elapsed).toBeLessThan(600);
}, 240_000);

test("#805: a later mutation miss unwinds the attempt: the profile and earlier locks are free during the outer wait", async () => {
  const f = await fixture(); expect((await f.sync()).ok).toBe(true);
  placementFenceWaitForTest.set({ waitMs: 10_000, minMs: 300, maxMs: 400 });
  // Fence directories are taken in sorted order, so this one comes after the home.
  const later = join(f.base, "zz-later"); mkdirSync(later, { mode: 0o700 });
  const held = acquireMutation(later, f.base); expect(held).toBeTruthy();
  const probes: string[] = [];
  const timer = setTimeout(async () => {
    probes.push(`misses ${placementFenceWaitForTest.misses() > 0}`);
    const mutation = acquireMutation(f.base, f.base, undefined, 0); probes.push(mutation ? "home mutation" : "home mutation busy"); mutation?.();
    try { await withProfileLock(f.base, () => undefined, { deadline: Date.now() }); probes.push("profile"); } catch { probes.push("profile busy"); }
    held!();
  }, 1_500);
  const begun = performance.now();
  try {
    expect(await withPlacementMutationFences(f.base, [later], async () => "ran", { surface: "checkpoint" })).toBe("ran");
  } finally { clearTimeout(timer); }
  expect(probes).toEqual(["misses true", "home mutation", "profile"]);
  expect(performance.now() - begun).toBeGreaterThanOrEqual(1_500);
}, 240_000);
