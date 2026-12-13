import { afterEach, expect, spyOn, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { openShardStore } from "../src/memory/store.ts";
import * as capture from "../src/memory/sync-placement-capture.ts";
import { readPlacementJournal } from "../src/memory/sync-placement-journal-storage.ts";
import { PLACEMENT_PROOF_REUSE_MS, syncPlacementMemory } from "../src/memory/sync-placement-transport.ts";
import { SyncProgress } from "../src/memory/sync-progress.ts";
import { PlacementWriterContextError } from "../src/sync-placement-writer-context.ts";
import { bareRemote, closeInventoryFixtures, inventoryFixture, refsOf } from "./fakes/sync-placement-inventory.ts";

afterEach(closeInventoryFixtures);
const frozen = () => 0;
type Fixture = Awaited<ReturnType<typeof inventoryFixture>>;

function beforeEffects(f: Fixture, remote: string) {
  const head = () => readPlacementJournal(f.home, f.epochHash).headHash;
  const original = head();
  return () => {
    expect(f.plans()).toEqual([]);
    expect(head()).toBe(original);
    expect(refsOf(remote)).toEqual([]);
  };
}

test("#878: one fresh measurement per complete proof on first push, unchanged and cache hit", async () => {
  const f = await inventoryFixture(1), remote = bareRemote(), user = f.entry();
  const project = openShardStore({ memoryDir: f.home, project: f.projects[0]!, deferPromotions: true });
  try {
    const opts = f.opts(remote);
    for (const [complete, calls] of [[14, 17], [6, 9], [4, 7]] as const) {
      let measured = 0, last = 0;
      const deltas: number[] = [];
      const progress = new SyncProgress({ sink: () => {} });
      const proof = progress.proof.bind(progress);
      progress.proof = fresh => {
        proof(fresh);
        // By the end of the first post-capture proof both initialization reads and the capture read have run.
        if (progress.snapshot().proofs.complete > 3) deltas.push(measured - last - Number(fresh));
        last = measured;
      };
      const result = await syncPlacementMemory(user, { ...opts, progress,
        placementAttestation: () => { measured++; return opts.placementAttestation!(); },
      }, undefined, undefined, frozen, [user, project]);
      expect(result.ok).toBe(true);
      expect(progress.snapshot().proofs.complete).toBe(complete);
      expect(measured).toBe(calls);
      expect(new Set(deltas)).toEqual(new Set([0]));
    }
  } finally { project.close(); }
}, 60_000);

test("#878: expiry measures again, while checks within the same window do not", async () => {
  const f = await inventoryFixture(1), remote = bareRemote(), opts = f.opts(remote);
  let now = 0, measured = 0, atScreen = 0;
  const progress = new SyncProgress({ sink: () => {} });
  const result = await syncPlacementMemory(f.entry(), { ...opts, progress,
    placementAttestation: () => { measured++; return opts.placementAttestation!(); },
    screen: () => { if (!atScreen) { atScreen = measured; now += PLACEMENT_PROOF_REUSE_MS; } return true; },
  }, undefined, undefined, () => now);
  expect(result.ok).toBe(true);
  expect(atScreen).toBeGreaterThan(0);
  expect(progress.snapshot().proofs.complete).toBe(15);
  expect(measured).toBe(18);
}, 60_000);

for (const matches of ["inventory", "capture"] as const) test(`#878: matching only the ${matches} refuses before effects`, async () => {
  const f = await inventoryFixture(1), remote = bareRemote(), opts = f.opts(remote), unchanged = beforeEffects(f, remote);
  const original = capture.captureSyncPlacementContextAsync;
  let captured: capture.PlacementCapture | undefined, changed = false;
  // Let the initial binding compare equal. Split the two expected sets only once verify() asks for a new measurement.
  const spy = spyOn(capture, "captureSyncPlacementContextAsync").mockImplementation(async (...args) => {
    const value = await original(...args);
    captured = value;
    return value;
  });
  try {
    const result = await syncPlacementMemory(f.entry(), { ...opts, placementAttestation: () => {
      const live = opts.placementAttestation!();
      if (!captured) return live;
      changed = true;
      captured.context.writers = live.writers.map(writer => ({ ...writer, pin: "3".repeat(64) }));
      return matches === "inventory" ? live : { ...live, writers: captured.context.writers };
    } }, undefined, undefined, frozen);
    expect(changed).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.placementPublication?.refusal?.category).toBe(matches === "inventory" ? "source-selection" : "writer-pin");
    unchanged();
  } finally { spy.mockRestore(); }
}, 60_000);

test("#878: the former second call now runs in the next complete proof, before a plan or journal append", async () => {
  const f = await inventoryFixture(1), remote = bareRemote(), opts = f.opts(remote), unchanged = beforeEffects(f, remote);
  const progress = new SyncProgress({ sink: () => {} });
  let measured = 0, completed = 0;
  const result = await syncPlacementMemory(f.entry(), { ...opts, progress, placementAttestation: () => {
    const live = opts.placementAttestation!();
    if (++measured !== 7) return live;
    completed = progress.snapshot().proofs.complete;
    return { ...live, writers: live.writers.map(writer => ({ ...writer, pin: "3".repeat(64) })) };
  } }, undefined, undefined, frozen);
  expect(completed).toBe(3);
  expect(result.placementPublication?.refusal?.category).toBe("writer-pin");
  unchanged();
}, 60_000);

test("#878: policy drift on the complete capture proof keeps the capture refusal", async () => {
  const f = await inventoryFixture(1), remote = bareRemote(), opts = f.opts(remote), unchanged = beforeEffects(f, remote);
  let calls = 0;
  const result = await syncPlacementMemory(f.entry(), { ...opts,
    placementAttestation: () => { calls++; return opts.placementAttestation!(); },
    policyVersion: () => calls >= 6 ? "changed" : "initial",
  }, undefined, undefined, frozen);
  expect(result.placementPublication?.refusal?.category).toBe("source-selection");
  unchanged();
}, 60_000);

for (const when of ["before", "between"] as const) test(`#878: changed writer file ${when} proofs still refuses`, async () => {
  const f = await inventoryFixture(1, undefined, true), remote = bareRemote(), unchanged = beforeEffects(f, remote);
  const change = () => appendFileSync(join(f.extraWriterRoot!, "src", "index.ts"), "// changed\n");
  let failure: unknown;
  if (when === "before") change();
  const result = await syncPlacementMemory(f.entry(), f.opts(remote), phase => {
    if (when === "between" && phase === "before-plan-fsync") change();
  }, error => { failure = error; }, frozen);
  expect(result.ok).toBe(false);
  expect(failure).toBeInstanceOf(PlacementWriterContextError);
  expect(failure).toMatchObject({ category: "declared writer", causeClass: "changed" });
  unchanged();
}, 60_000);
