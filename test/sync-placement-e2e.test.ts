import { generationSyncLock } from "../src/memory/generation-sync.ts";
import { acquireMutation } from "../src/memory/mutation.ts";
import { readSyncStatus } from "../src/memory/sync-progress.ts";
import { readSyncState, SYNC_STATE_FILE } from "../src/memory/sync-cadence.ts";
import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyPrune, inspectSyncPlacement, planPrune, openShardStore, syncMemory, type SyncPlacementInspection } from "../src/index.ts";
import { canonicalJSON } from "../src/memory/generation.ts";
import { inspectionDecisions, inspectionGit, inspectionNote, createPlacementInspectionFixture,
  type PlacementInspectionFixture } from "./fakes/sync-placement-inspection.ts";

const homes: PlacementInspectionFixture[] = [];
afterEach(() => { for (const home of homes.splice(0).reverse()) home.close(); });
type Complete = Extract<SyncPlacementInspection, { complete: true }>;
async function inspect(f: PlacementInspectionFixture): Promise<Complete> {
  const result = await inspectSyncPlacement(f.store, f.opts());
  expect(result.complete, JSON.stringify(result)).toBe(true);
  if (!result.complete) throw Error("isolated stage-5 inspection incomplete; inspect the safe refusal above");
  const keys = (rows: { realm: unknown; id: string; rowHash: string }[]) => rows.map(row => canonicalJSON([row.realm, row.id, row.rowHash])).sort();
  expect(keys([...result.rows, ...result.intrinsicLocal])).toEqual(keys([...f.capture().rows.values(), ...f.capture().specialRows.values()].map(row => row.key)));
  return result;
}
function matchPlan(result: Complete, publication: ReturnType<PlacementInspectionFixture["publications"]>[number]) {
  const key = (row: { realm: unknown; id: string; rowHash: string }) => canonicalJSON([row.realm, row.id, row.rowHash]);
  const expected = inspectionDecisions(publication.bundle).map(row => ({ key: key(row.key), eligible: row.eligible, reason: row.reason })).sort((a,b) => a.key.localeCompare(b.key));
  const actual = result.rows.map(row => ({ key: key(row), eligible: row.disposition === "eligible", reason: row.reason })).sort((a,b) => a.key.localeCompare(b.key));
  expect(actual).toEqual(expected);
}
async function publish(f: PlacementInspectionFixture) {
  const before = await inspect(f), prior = new Set(f.publications().map(row => row.bundle.root.seal));
  const result = await syncMemory(f.store, f.opts()); expect(result.ok, JSON.stringify(result)).toBe(true);
  const added = f.publications().filter(row => !prior.has(row.bundle.root.seal)); expect(added).toHaveLength(1);
  matchPlan(before, added[0]!);
  return before;
}

test("#420 AC4: placement sync uses a listed local bare remote and refuses it when unlisted", async () => {
  const prior = process.env.AMEM_HOME;
  const f = await createPlacementInspectionFixture(); homes.push(f);
  try {
    process.env.AMEM_HOME = f.home;
    const { visibility: _injectedVisibility, ...options } = f.opts();
    const before = inspectionGit(f.remote, "rev-list", "--all");
    const refused = await syncMemory(f.store, options);
    expect(refused.ok).toBe(false);
    expect(refused.placementPublication?.refusal?.category).toBe("remote");
    expect(inspectionGit(f.remote, "rev-list", "--all")).toEqual(before);
    writeFileSync(join(f.home, "amem.config.json"), JSON.stringify({ piiPatterns: ["NEVER_PUBLIC_"], privateRemotes: [f.remote] }), { mode: 0o600 });
    const result = await syncMemory(f.store, options);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(f.reachableIds()).toContain(f.ids.project!);
    expect(f.reachableIds()).not.toContain(f.ids.declined!);
  } finally {
    if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior;
  }
}, 120_000);

// Several real local-Git publication/import/rebuild cycles run serially: hosted macOS takes 50-52 s and has exceeded 60 s
// on the release runner (#295), so this test-local allowance keeps 2x headroom; the global --timeout is unchanged.
test("stage 5: prepared v2 to fixture v3, filtered publication, inspection, second-machine import and later forget/prune", async () => {
  let preparedHomes = 0;
  const prepared = (home: string, result: { activated: false; epochHash: string }) => {
    expect(result.activated).toBe(false);
    expect(JSON.parse(readFileSync(join(home, "profile.json"), "utf8")).schema).toBe("agent-mem.profile/v2");
    expect(JSON.parse(readFileSync(join(home, "shards.json"), "utf8")).schema).toBe("agent-mem.shards/v2");
    expect(existsSync(join(home, "sync-placement", "active.json"))).toBe(false);
    expect(existsSync(join(home, "sync-placement", "epochs", result.epochHash))).toBe(true);
    expect(existsSync(join(home, "formats.json"))).toBe(false);
    preparedHomes++;
  };
  const source = await createPlacementInspectionFixture({ prepared, seed(store, project) {
    const target = store.note(inspectionNote("stage-5 allowed prune target", project));
    const forgotten = store.note(inspectionNote("stage-5 allowed later forgotten target", project));
    const user = store.note(inspectionNote("stage-5 allowed user overlay", project, "shared"));
    const declined = store.note(inspectionNote("NEVER_PUBLIC_STAGE5_BODY", project));
    const goal = store.goal({ project, scope: "project", title: "NEVER_PUBLIC_STAGE5_GOAL", milestones: [], dependsOn: [], actor: "person" });
    const dependent = store.goal({ project, scope: "project", title: "stage-5 permitted dependent", milestones: [], dependsOn: [goal], actor: "person" });
    return { target, forgotten, user, declined, goal, dependent };
  } }); homes.push(source);
  const first = await publish(source);
  expect(first.rows.find(row => row.id === source.ids.declined)?.disposition).toBe("policy-local");
  expect(first.rows.find(row => row.id === source.ids.dependent)).toMatchObject({ disposition: "held", reason: "related-local" });
  const eligible = first.rows.filter(row => row.disposition === "eligible").map(row => row.id).sort();
  expect(source.reachableIds()).toEqual(eligible);
  expect(source.store.get(source.ids.declined!, source.project)?.text).toBe("NEVER_PUBLIC_STAGE5_BODY");
  expect(source.projection().states.find(row => row.key.id === source.ids.declined)?.held).toBe(true);

  const receiver = await createPlacementInspectionFixture({ prepared, generation: source.generation,
    seed: (store, project) => ({ seed: store.note(inspectionNote("stage-5 second-machine original", project)) }) }); homes.push(receiver);
  expect(preparedHomes).toBe(2);
  const receiverResult = await syncMemory(receiver.store, receiver.opts(source.remote)); expect(receiverResult.ok, JSON.stringify(receiverResult)).toBe(true);
  matchPlan(await inspect(receiver), receiver.publications()[0]!);
  for (const id of eligible) expect(receiver.store.get(id, source.project)).toBeDefined();
  for (const id of [source.ids.declined!, source.ids.goal!, source.ids.dependent!]) expect(receiver.store.get(id, source.project)).toBeUndefined();
  for (const publication of receiver.publications()) matchPlan(await inspect(receiver), publication);

  // Import the second machine's independent original before comparing the next own-source plan.
  const firstSeals = new Set(source.publications().map(row => row.bundle.root.seal));
  expect((await syncMemory(source.store, source.opts())).ok).toBe(true);
  const reconciled = source.publications().filter(row => !firstSeals.has(row.bundle.root.seal));
  expect(reconciled).toHaveLength(1); matchPlan(await inspect(source), reconciled[0]!);
  expect(source.store.forget(source.ids.forgotten!, "person", source.project)).toBeDefined();
  await publish(source);
  expect(source.store.demote(source.ids.target!, "person", source.project)).toBeDefined();
  await publish(source);
  source.clock.now += 2000;
  const auth = { project: source.project, actor: "person" as const, authorize: () => true,
    policy: { revision: () => "stage-5-public-prune", classify: () => "public" as const, attest: () => true } };
  const plan = planPrune(source.store.prunePort(), { cutoff: new Date(source.clock.now).toISOString(), targets: [source.ids.target!] }, auth);
  expect(plan.rows).toHaveLength(1); expect(plan.rows[0]!.placement).toBe("synced");
  const prune = plan.rows[0]!.payload;
  expect(applyPrune(source.store.prunePort(), plan, auth).completed).toContain(prune.id);
  const pruning = await publish(source);
  expect(pruning.rows.find(row => row.id === prune.id)?.disposition).toBe("eligible");
  const receiverSeals = new Set(receiver.publications().map(row => row.bundle.root.seal));
  expect((await syncMemory(receiver.store, receiver.opts(source.remote))).ok).toBe(true);
  const finalInspection = await inspect(receiver);
  const finalPublications = receiver.publications().filter(row => !receiverSeals.has(row.bundle.root.seal));
  expect(finalPublications).toHaveLength(1);
  matchPlan(finalInspection, finalPublications[0]!);
  expect(receiver.store.get(source.ids.forgotten!, source.project)).toBeUndefined();
  expect(receiver.store.get(source.ids.target!, source.project)).toBeUndefined();
  expect(receiver.store.prunePort().snapshot().pruned).toContain(source.ids.target!);
  const beforeRebuild = canonicalJSON(receiver.store.prunePort().snapshot()); receiver.store.rebuild();
  expect(canonicalJSON(receiver.store.prunePort().snapshot())).toBe(beforeRebuild);
  const physicalIds = [...receiver.capture().rows.values(), ...receiver.capture().specialRows.values()].map(row => row.key.id);
  for (const id of [source.ids.declined!, source.ids.goal!, source.ids.dependent!]) expect(physicalIds).not.toContain(id);
  // Search every reachable blob, including immutable old packs and witness payloads, not only the current tree.
  for (const line of inspectionGit(source.remote, "rev-list", "--objects", "--all").split("\n")) {
    const oid = line.split(" ")[0]!;
    if (inspectionGit(source.remote, "cat-file", "-t", oid) !== "blob") continue;
    expect(inspectionGit(source.remote, "cat-file", "blob", oid)).not.toContain("NEVER_PUBLIC_STAGE5_");
  }
}, 120_000);

test("#806: library cadence is home-wide and contended placement passes report busy without stamping", async () => {
  const f = await createPlacementInspectionFixture(); homes.push(f);
  const state = join(f.home, SYNC_STATE_FILE);
  const localRefusal = await syncMemory(f.store, { ...f.opts(), visibility: async () => "public" });
  expect(localRefusal.ok).toBe(false);
  expect(existsSync(state)).toBe(false);

  const failure = await syncMemory(f.store, f.opts(join(f.root, "no-such-remote.git")));
  expect(failure.ok).toBe(false);
  expect(readSyncState(f.home)).toMatchObject({ failures: 1, lastOkAt: null });
  const success = await syncMemory(f.store, f.opts());
  expect(success.ok, JSON.stringify(success)).toBe(true);
  const stamp = readFileSync(state);
  expect(readSyncState(f.home)).toMatchObject({ failures: 0, lastOkAt: expect.any(String) });

  const other = openShardStore({ memoryDir: f.home, user: true, deferPromotions: true });
  try {
    const held = acquireMutation(f.home, f.home);
    if (!held) throw Error("fixture could not hold the home mutation lock");
    try {
      let proofCalls = 0;
      const statusNow = Date.now(), statusBefore = readSyncStatus(f.home, statusNow);
      const recent = await syncMemory(other, {
        ...f.opts(), ifRecentOkWithinMs: 60_000, placementAttestation: () => { proofCalls++; return f.opts().placementAttestation!(); },
      });
      expect(recent).toEqual({ ok: true, pushed: false, entries: 0, skipped: "recent-success" });
      expect(proofCalls).toBe(0);
      // #868: earlier attempted host syncs leave terminal records; a recent-success call adds or changes none.
      expect(readSyncStatus(f.home, statusNow)).toEqual(statusBefore);

      const busy = await syncMemory(other, f.opts());
      expect(busy).toMatchObject({ ok: true, pushed: false, entries: 0, skipped: "busy" });
      expect(busy.failure).toBeUndefined();
      expect(readFileSync(state)).toEqual(stamp);
      const statusAfter = readSyncStatus(f.home).operations, known = new Set(statusBefore.operations.map(op => op.operationId));
      expect(statusAfter.filter(op => !known.has(op.operationId))).toEqual([expect.objectContaining({ state: "cancelled", skipped: "busy" })]);
    } finally { held(); }

    const lockDir = join(f.home, "shard-sync-placement"), releaseSync = generationSyncLock(lockDir);
    if (!releaseSync) throw Error("fixture could not hold the placement transport lock");
    try {
      expect(await syncMemory(other, f.opts())).toMatchObject({ ok: true, skipped: "busy" });
      expect(readFileSync(state)).toEqual(stamp);
    } finally { releaseSync(); }
  } finally { other.close(); }
}, 60_000);
