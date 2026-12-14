// #878: a scheduled (`sync --if-due`) placement run resumes from the first incomplete canonical pair; plain sync keeps the
// canonical order. Pure order and hint rules first, then bounded multi-run coverage through the real inventory driver with a
// fake publication port, then the real transport for the retained-publication cases and the sync-state write.
import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openShardStore, type MemoryStore } from "../src/memory/store.ts";
import { syncMemory, type SyncOptions, type SyncResult } from "../src/memory/sync.ts";
import { placementStoppedBusy, readSyncState, usableState, recordSyncAttempt, SYNC_STATE_FILE, syncCliWriterRefused, syncDueResume, syncStopCause } from "../src/memory/sync-cadence.ts";
import {
  duePlacementOrder, pairHint, placementDueStart, placementInventory, placementInventoryBatches, placementResumeHint, placementResumeInfo,
  syncPlacementInventory, type InventoryRealm, type PlacementResumeInfo,
} from "../src/memory/sync-placement-inventory.ts";
import { syncPlacementMemory, type PlacementSyncPhase } from "../src/memory/sync-placement-transport.ts";
import { bareRemote, closeInventoryFixtures, expectedOrder, inventoryFixture } from "./fakes/sync-placement-inventory.ts";

afterEach(closeInventoryFixtures);

const user: InventoryRealm = { scope: "user" };
const project = (n: number): InventoryRealm => { const keyHash = n.toString(16).padStart(2, "0").repeat(32); return { scope: "project", key: `example.test/p${n}`, keyHash }; };
const names = (realms: readonly InventoryRealm[]) => realms.map(realm => realm.scope === "user" ? "user" : realm.key);
const local = (count: number) => [user, ...Array.from({ length: count }, (_, i) => project(i + 1))];

// ---- order ---------------------------------------------------------------------------------------------------------

test("#878 AC2: no hint, a malformed, stale, ambiguous or second-in-pair hint keeps the canonical order", () => {
  const realms = local(5), canonical = names(realms);
  for (const hint of [undefined, "", "USER", "x".repeat(16), "ab".repeat(8) + "0", "ee".repeat(8)]) expect(names(duePlacementOrder(realms, hint).batches.flat())).toEqual(canonical);
  // p1 is second in the canonical pair [user, p1]: a hint naming it is no longer first in its pair.
  expect(duePlacementOrder(realms, pairHint(project(1))).start).toBe(0);
  // Two realms sharing a 16-hex prefix: the hint is ambiguous.
  const twin: InventoryRealm = { scope: "project", key: "example.test/twin", keyHash: pairHint(project(2)) + "f".repeat(48) };
  expect(duePlacementOrder([...realms, twin], pairHint(project(2))).start).toBe(0);
});

test("#878 AC1: a hint rotates whole canonical pairs once, wraps to the prefix, and an odd inventory keeps its single last pair", () => {
  const realms = local(4); // pairs [user,p1] [p2,p3] [p4]
  const rotated = duePlacementOrder(realms, pairHint(project(2)));
  expect(rotated.start).toBe(1);
  // Whole canonical pairs move: the odd last pair stays single and [user, p1] stays together after the wrap.
  expect(rotated.batches.map(names)).toEqual([["example.test/p2", "example.test/p3"], ["example.test/p4"], ["user", "example.test/p1"]]);
  expect(duePlacementOrder(realms, pairHint(project(4))).batches.map(names)).toEqual([["example.test/p4"], ["user", "example.test/p1"], ["example.test/p2", "example.test/p3"]]);
  // Every realm appears exactly once: no pair is split and none is repeated.
  for (const hint of ["user", pairHint(project(2)), pairHint(project(4))]) expect(new Set(names(duePlacementOrder(realms, hint).batches.flat())).size).toBe(realms.length);
});

test("#878 AC1: the rotation follows a changed inventory; a hint whose realm left falls back to canonical", () => {
  const before = local(4), after = [user, project(1), project(3), project(4), project(5)]; // p2 left; p3 now second in [p1... ] -> pairs [user,p1] [p3,p4] [p5]
  expect(duePlacementOrder(before, pairHint(project(2))).start).toBe(1);
  expect(duePlacementOrder(after, pairHint(project(2))).start).toBe(0);
  expect(duePlacementOrder(after, pairHint(project(3))).start).toBe(1);
  // A key that moved into second place of its pair is not a start.
  expect(duePlacementOrder([user, project(1), project(2), project(3), project(4)], pairHint(project(3))).start).toBe(0);
});

test("#878 condition 2: a hint naming the pair a retained publication just recovered begins at the next canonical pair", () => {
  const realms = local(4), retained = [project(2), project(3)].map(r => r.scope === "project" ? r.keyHash : "user");
  const order = duePlacementOrder(realms, pairHint(project(2)), retained);
  expect(order.start).toBe(2);
  // The rest never repeats the recovered realms.
  expect(order.batches.map(names)).toEqual([["example.test/p4"], ["user", "example.test/p1"]]);
});

// ---- hint ----------------------------------------------------------------------------------------------------------

const info = (over: Partial<PlacementResumeInfo>): PlacementResumeInfo => ({
  canonical: placementInventoryBatches(local(4)).map(batch => batch.map(pairHint)), ok: false, completed: 0, skipped: false, ...over });

test("#878: the hint moves only on a deadline that stopped a publication before or between attempts", () => {
  const p2 = pairHint(project(2)), p4 = pairHint(project(4));
  // Deadline, a pair completed before it: remember the first incomplete pair.
  expect(placementResumeHint(info({ completed: 1, stop: { first: p2, outcome: "not-run", cause: "stopped" } }), "deadline")).toBe(p2);
  // Deadline, nothing completed and the attempted pair did not run: advance one whole pair so it cannot hold the rest.
  expect(placementResumeHint(info({ stop: { first: p2, outcome: "not-run", cause: "stopped" } }), "deadline")).toBe(p4);
  // Deadline at the last pair wraps to the first.
  expect(placementResumeHint(info({ stop: { first: p4, outcome: "not-run", cause: "stopped" } }), "deadline")).toBe("user");
  // Deadline with the stopping pair's outcome unknown (after a reservation): keep the prior hint; recovery runs it first next time.
  expect(placementResumeHint(info({ stop: { first: p2, outcome: "unknown", cause: "stopped" } }), "deadline")).toBeUndefined();
  // A busy skip, a proof or other failure during the deadline, a person stop, no stop cause: keep the prior hint.
  expect(placementResumeHint(info({ skipped: true, stop: { first: p2, outcome: "not-run", cause: "stopped" } }), "deadline")).toBeUndefined();
  expect(placementResumeHint(info({ stop: { first: p2, outcome: "failed", cause: "writer-pin" } }), "deadline")).toBeUndefined();
  expect(placementResumeHint(info({ stop: { first: p2, outcome: "unknown", cause: "unknown-outcome" } }), "deadline")).toBeUndefined();
  expect(placementResumeHint(info({ stop: { first: p2, outcome: "not-run", cause: "stopped" } }), "person")).toBeUndefined();
  expect(placementResumeHint(info({ stop: { first: p2, outcome: "failed", cause: "remote" } }), undefined)).toBeUndefined();
  // A full success clears it, for a due and a plain run alike.
  expect(placementResumeHint(info({ ok: true, completed: 3 }), undefined)).toBeNull();
  expect(placementResumeHint(info({ ok: true, completed: 3 }), "deadline")).toBeNull();
});

test("#878 condition 5: a single-pair inventory never stores a hint", () => {
  const one = { ...info({}), canonical: [["user", pairHint(project(1))]] };
  expect(placementResumeHint({ ...one, stop: { first: "user", outcome: "not-run", cause: "stopped" } }, "deadline")).toBeUndefined();
});

test("#878 condition 4: a hint is named by the canonical pair, even when the stopping batch was re-paired after a retained realm", () => {
  // Run order [p1] (retained single) then re-paired [user, p2] [p3, p4]; the deadline stopped [p3, p4] after the retained one completed.
  // p3 is second in the canonical pair [p2, p3], so the hint names p2: a canonical start, never a second-in-pair one.
  expect(placementResumeHint(info({ completed: 1, stop: { first: pairHint(project(3)), outcome: "not-run", cause: "stopped" } }), "deadline")).toBe(pairHint(project(2)));
});

// ---- sync-state ----------------------------------------------------------------------------------------------------

test("#878 AC2: nextPair in sync-state.json: old and malformed state, older writers, keep, set and clear", async () => {
  const f = await inventoryFixture(1), file = join(f.home, SYNC_STATE_FILE);
  writeFileSync(file, JSON.stringify({ lastAttemptAt: null, lastOkAt: null, failures: 0 }) + "\n");
  expect(readSyncState(f.home).nextPair).toBeUndefined();
  for (const bad of ["USER", "abc", "g".repeat(16), 7, null, ["user"]]) {
    writeFileSync(file, JSON.stringify({ lastAttemptAt: null, lastOkAt: null, failures: 0, nextPair: bad }) + "\n");
    expect(readSyncState(f.home).nextPair).toBeUndefined();
  }
  const at = Date.parse("2026-12-14T00:00:00.000Z");
  recordSyncAttempt(f.home, false, at, true, "ab".repeat(8));
  expect(readSyncState(f.home)).toMatchObject({ nextPair: "ab".repeat(8), failures: 1, lastOkAt: null });
  // undefined keeps the prior hint (a writer refusal, a non-deadline failure).
  recordSyncAttempt(f.home, false, at + 1000);
  expect(readSyncState(f.home).nextPair).toBe("ab".repeat(8));
  // An older writer rewrites the file without the field: the hint is simply absent.
  writeFileSync(file, JSON.stringify({ lastAttemptAt: new Date(at).toISOString(), lastOkAt: null, failures: 1 }) + "\n");
  expect(readSyncState(f.home).nextPair).toBeUndefined();
  recordSyncAttempt(f.home, false, at, true, "user");
  expect(readSyncState(f.home).nextPair).toBe("user");
  // A future-dated attempt stamp (a clock set back) resets the times, but the hint is carried: it is not a time.
  expect(usableState({ lastAttemptAt: new Date(at + 1e9).toISOString(), lastOkAt: null, failures: 3, nextPair: "user" }, at)).toEqual({ lastAttemptAt: null, lastOkAt: null, failures: 0, nextPair: "user" });
  recordSyncAttempt(f.home, true, at + 2000);
  expect(readSyncState(f.home).nextPair).toBeUndefined();
  expect(JSON.parse(readFileSync(file, "utf8"))).not.toHaveProperty("nextPair");
}, 120_000);

// ---- multi-run coverage through the real inventory driver ----------------------------------------------------------

type Step = "ok" | "deadline-before" | "deadline-unknown";
/** One bounded pass: each publication takes a step from `script`; a deadline aborts the run's signal. */
async function pass(home: string, hint: string | undefined, script: (publication: number, pair: string) => Step, published: string[][]) {
  const controller = new AbortController(); let publication = 0;
  const open = (realm: InventoryRealm) => ({ realm } as unknown as MemoryStore);
  const result = await syncPlacementInventory(home, { signal: controller.signal, ...(hint === undefined ? {} : { [placementDueStart]: hint }) } as SyncOptions, {
    open, close: () => {},
    publish: async (_primary, targets): Promise<SyncResult> => {
      const realms = targets.map(t => pairHint((t as unknown as { realm: InventoryRealm }).realm)), step = script(++publication, realms.join(","));
      if (step === "ok") { published.push(realms); return { ok: true, pushed: true, entries: 1, placementPublication: { outcome: "committed", withheld: 0, exported: 1, policyCeiling: "last-positive-check-before-in-flight-push" } }; }
      controller.abort();
      if (step === "deadline-unknown") return { ok: false, pushed: false, entries: 0, error: "stopped", failure: { cause: "stopped" }, placementPublication: { outcome: "unknown", withheld: 0, exported: 0, policyCeiling: "last-positive-check-before-in-flight-push" } };
      return { ok: false, pushed: false, entries: 0, error: "stopped", failure: { cause: "stopped" } };
    },
  });
  return { result, info: (result as unknown as Record<symbol, PlacementResumeInfo>)[placementResumeInfo]! };
}

test("#878 AC1: repeated bounded due passes reach every pair, including the last ones, with no duplicate within a pass", async () => {
  const f = await inventoryFixture(12); // 13 realms: 7 pairs, the last one single
  const pairs = placementInventoryBatches(placementInventory(f.home).local).map(batch => batch.map(pairHint));
  expect(pairs).toHaveLength(7);
  // Each pass completes two publications, then the deadline stops the third before it starts.
  let hint: string | undefined; const reached = new Set<string>();
  for (let run = 0; run < 4; run++) {
    const published: string[][] = [];
    const { info } = await pass(f.home, hint, n => n <= 2 ? "ok" : "deadline-before", published);
    const flat = published.flat();
    expect(new Set(flat).size).toBe(flat.length); // no duplicate publication within a pass
    for (const pair of published) reached.add(pair.join(","));
    hint = placementResumeHint(info, "deadline") ?? hint;
  }
  expect([...reached].sort()).toEqual(pairs.map(pair => pair.join(",")).sort());
}, 120_000);

test("#878 AC1: a pair that never fits cannot hold the later pairs, also when stops mix not-run and unknown", async () => {
  const f = await inventoryFixture(12);
  const pairs = placementInventoryBatches(placementInventory(f.home).local).map(batch => batch.map(pairHint).join(","));
  // The pair starting at p(3) never fits: every attempt of it stops at the deadline, alternating not-run and unknown.
  const blocker = pairs[2]!;
  let hint: string | undefined; const reached = new Set<string>(); let unknownTurn = false;
  // Bound: every other pair is reached within 8 runs (3 publications per run, 6 other pairs, at most two runs lost per blocker meeting).
  let runs = 0;
  for (; runs < 8 && reached.size < pairs.length - 1; runs++) {
    const published: string[][] = [];
    const { info } = await pass(f.home, hint, (n, pair) => {
      if (pair === blocker) { unknownTurn = !unknownTurn; return unknownTurn ? "deadline-unknown" : "deadline-before"; }
      return n <= 3 ? "ok" : "deadline-before";
    }, published);
    for (const pair of published) reached.add(pair.join(","));
    hint = placementResumeHint(info, "deadline") ?? hint;
  }
  for (const pair of pairs) if (pair !== blocker) expect(reached.has(pair)).toBe(true);
  expect(runs).toBeLessThanOrEqual(8);
}, 120_000);

// ---- real transport: retained publication, plain sync, cadence write -----------------------------------------------

test("#878 condition 3: a retained publication that completes counts as a completed pair; the run after it starts at the hinted pair", async () => {
  const f = await inventoryFixture(6), remote = bareRemote(), order = expectedOrder(f.projects);
  const open = (realm: InventoryRealm) => openShardStore({ memoryDir: f.home, deferPromotions: true, ...(realm.scope === "user" ? { user: true } : { project: realm.key }) });
  // Crash the second canonical publication after its push: its reservation is retained.
  let publication = 0;
  await syncPlacementInventory(f.home, f.opts(remote), { open, close: store => store.close(), publish: (primary, targets, options) => {
    publication++;
    return syncPlacementMemory(primary, options, (at: PlacementSyncPhase) => { if (publication === 2 && at === "cas-returned") throw Error("synthetic crash"); }, undefined, undefined, targets);
  } });
  // A due run: the retained pair completes, then the deadline stops the next publication before it starts.
  const controller = new AbortController(); publication = 0;
  const due = await syncPlacementInventory(f.home, { ...f.opts(remote), signal: controller.signal, [placementDueStart]: pairHint({ scope: "project", key: "", keyHash: order[2]! }) } as SyncOptions, {
    open, close: store => store.close(), publish: (primary, targets, options) => {
      if (++publication === 1) return syncPlacementMemory(primary, options, undefined, undefined, undefined, targets);
      controller.abort(); return Promise.resolve({ ok: false, pushed: false, entries: 0, error: "stopped", failure: { cause: "stopped" } });
    } });
  const resume = (due as unknown as Record<symbol, PlacementResumeInfo>)[placementResumeInfo]!;
  expect(resume.completed).toBe(1);
  // The hint named the recovered pair, so the run went on at the next canonical pair (order[4], order[5]); it stopped there and is remembered, not passed over.
  expect(due.placementRealms!.find(item => item.publication === 2)?.realm).toBe(order[4]);
  const hint = placementResumeHint(resume, "deadline");
  expect(hint).toBe(order[4]!.slice(0, 16));
  // The next due run starts at that pair and runs it with a full budget.
  const next = await syncPlacementInventory(f.home, { ...f.opts(remote), [placementDueStart]: hint } as SyncOptions, { open, close: store => store.close(), publish: (primary, targets, options) => syncPlacementMemory(primary, options, undefined, undefined, undefined, targets) });
  expect(next.ok).toBe(true);
  expect(next.placementRealms!.filter(item => item.publication === 1).map(item => item.realm)).toEqual([order[4]!, order[5]!]);
}, 300_000);

test("#878 AC2/AC3: plain sync ignores a hint and a full success clears it; a deadline before any attempt writes nothing", async () => {
  const f = await inventoryFixture(4), remote = bareRemote(), order = expectedOrder(f.projects);
  const at = Date.now() - 3_600_000;
  recordSyncAttempt(f.home, false, at, true, order[2]!.slice(0, 16));
  const before = readSyncState(f.home);
  // A due run whose deadline fired before any remote attempt: nothing is recorded, the hint stays.
  const halted = new AbortController(); halted.abort();
  await syncMemory(f.entry(), { ...f.opts(remote), signal: halted.signal, [syncStopCause]: () => "deadline", [syncDueResume]: true });
  expect(readSyncState(f.home)).toEqual(before);
  // A library host without the due port keeps canonical order, and its full success clears the hint and sets lastOkAt.
  const plain = await syncMemory(f.entry(), f.opts(remote));
  expect(plain.ok).toBe(true);
  expect(plain.placementRealms!.map(item => item.realm)).toEqual(order);
  expect(readSyncState(f.home)).toMatchObject({ failures: 0 });
  expect(readSyncState(f.home).nextPair).toBeUndefined();
  expect(readSyncState(f.home).lastOkAt).not.toBeNull();
}, 300_000);

// The fifth writer attestation falls after the first publication's remote attempt began (calibrated on this fixture; earlier ones
// stop it before any attempt, which records nothing). The deadline then stops it without an outcome.
const ABORT_AT = 5;
test("#878 AC3: a due run stopped by its deadline records the hint and holds the backoff without touching lastOkAt", async () => {
  const f = await inventoryFixture(4), remote = bareRemote(), order = expectedOrder(f.projects);
  const prior = Date.parse("2026-12-13T00:00:00.000Z");
  recordSyncAttempt(f.home, true, prior);
  const lastOkAt = readSyncState(f.home).lastOkAt;
  // The deadline stops the first publication after its remote attempt began; nothing completed and it did not run, so the
  // hint advances one whole pair (to the second canonical pair) and the backoff holds at one step.
  const controller = new AbortController(); let attests = 0;
  const opts = f.opts(remote);
  const attest = opts.placementAttestation!;
  const run = await syncMemory(f.entry(), { ...opts, signal: controller.signal, [syncStopCause]: () => "deadline", [syncDueResume]: true,
    placementAttestation: () => { if (++attests === ABORT_AT) controller.abort(); return attest(); } });
  expect(run.placementRealms!.filter(item => item.publication === 1).map(item => item.outcome)).toEqual(["not-run", "not-run"]);
  expect(run.ok).toBe(false);
  const state = readSyncState(f.home);
  expect(state.lastOkAt).toBe(lastOkAt);
  expect(state.failures).toBe(1);
  expect(state.nextPair).toBe(order[2]!.slice(0, 16));
}, 300_000);

test("#878 condition 1: a busy lock met while the deadline stopped the run keeps the prior hint", async () => {
  const f = await inventoryFixture(4), controller = new AbortController();
  const stoppedBusy = Object.defineProperty({ ok: false, pushed: false, entries: 0, error: "stopped", failure: { cause: "stopped" } } as SyncResult, placementStoppedBusy, { value: true, enumerable: false });
  let publication = 0;
  const run = await syncPlacementInventory(f.home, { signal: controller.signal } as SyncOptions, { open: realm => ({ realm } as unknown as MemoryStore), close: () => {},
    publish: async () => { if (++publication === 1) return { ok: true, pushed: true, entries: 1 }; controller.abort(); return stoppedBusy; } });
  const resume = (run as unknown as Record<symbol, PlacementResumeInfo>)[placementResumeInfo]!;
  // Reported as stopped to every caller, unchanged; only the hint treats it as a busy skip.
  expect(run.failure?.cause).toBe("stopped");
  expect(JSON.stringify(run)).not.toContain("busy");
  expect(resume.stop?.cause).toBe("busy");
  expect(placementResumeHint(resume, "deadline")).toBeUndefined();
}, 120_000);

test("#878 AC3: a CLI writer refusal met as the deadline fires keeps the prior hint", async () => {
  const f = await inventoryFixture(4), remote = bareRemote(), order = expectedOrder(f.projects);
  const prior = order[2]!.slice(0, 16);
  recordSyncAttempt(f.home, false, Date.parse("2026-12-13T00:00:00.000Z"), true, prior);
  const controller = new AbortController(); let attests = 0;
  const opts = f.opts(remote);
  const attest = opts.placementAttestation!;
  const run = await syncMemory(f.entry(), { ...opts, signal: controller.signal, [syncStopCause]: () => "deadline", [syncDueResume]: true,
    [syncCliWriterRefused]: () => true, placementAttestation: () => { if (++attests === ABORT_AT) controller.abort(); return attest(); } });
  expect(run.ok).toBe(false);
  expect(readSyncState(f.home).nextPair).toBe(prior);
}, 300_000);
