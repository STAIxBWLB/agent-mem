import { expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalPurgeBytes, makePurgeAnnouncement, makePurgeRemoteBinding } from "../src/memory/purge-remote-format.ts";
import { readPendingPurge, readPeerPurgeStatus, recordPeerPurgeStatus } from "../src/memory/purge-peer.ts";
import { compilePurgeBindingGitObjects } from "../src/memory/sync-placement-git.ts";
import { hashJSON } from "../src/memory/generation.ts";
import { previewSyncPlacementSources } from "../src/memory/sync-placement-capture.ts";
import { activateSyncPlacement } from "../src/memory/sync-placement-activation.ts";
import { planPeerLocalPurge } from "../src/memory/purge-plan.ts";
import { openShardStore } from "../src/memory/store.ts";
import { activationOwnRoot, placementActivationFixture } from "./fakes/sync-placement-activation.ts";
import { createInspectionRemote, inspectionNote } from "./fakes/sync-placement-inspection.ts";
import { compilePlacementGitObjects } from "../src/memory/sync-placement-git.ts";
import { PLACEMENT_DESCRIPTOR_SCHEMA, PLACEMENT_FORMAT } from "../src/memory/sync-placement-format.ts";
import { syncMemory } from "../src/memory/sync.ts";
import { memoryGitSync } from "../src/memory/platform.ts";
import { activePlacementWriterContext } from "../src/sync-placement-writer-context.ts";
import { purgeRemoteGit } from "../src/memory/purge-remote-git.ts";
import { createHash } from "node:crypto";
import { decodeSuccessorRebind, sealSuccessorRebind, successorRefFor } from "../src/memory/purge-rebind.ts";

test("notice needs exact retained predecessors and a standalone binding, not just an advertised name", async () => {
  const announcement = makePurgeAnnouncement([{ id: "a".repeat(32), rowHash: "b".repeat(64) }]);
  const predecessor = { generation: "c".repeat(32), epoch: "d".repeat(64) }, successor = { generation: "e".repeat(32), epoch: "f".repeat(64) };
  const old = "1".repeat(40), next = "2".repeat(40);
  const binding = makePurgeRemoteBinding({ repository: "3".repeat(64), predecessor, successor, announcement: hashJSON(announcement),
    realms: [{ realm: "user", predecessor: old, successor: next }] });
  const payload = { announcement: canonicalPurgeBytes(announcement), binding: canonicalPurgeBytes(binding) };
  const root = compilePurgeBindingGitObjects(payload.announcement, payload.binding);
  const ref = `refs/heads/amem-purge/${predecessor.epoch}`, nextRef = `refs/heads/amem-next/${successor.generation}/u`;
  const advertisement = new Map([[ref, root.commit], [nextRef, next]]);
  const port = { payload: async () => payload, retainedPredecessor: async () => old, verifySuccessor: async () => true };
  expect((await readPendingPurge(new Map(), port)).status).toEqual({ status: "none" });
  expect((await readPendingPurge(advertisement, { ...port, retainedPredecessor: async () => undefined })).status).toEqual({ status: "unknown" });
  expect((await readPendingPurge(new Map([[ref, "4".repeat(40)], [nextRef, next]]), port)).status).toEqual({ status: "unknown" });
  const verified = await readPendingPurge(advertisement, port);
  expect(verified.pending?.commit).toBe(root.commit);
  const home = mkdtempSync(join(tmpdir(), "amem-peer-notice-"));
  try {
    expect(readPeerPurgeStatus(home)).toEqual({ status: "unknown" });
    recordPeerPurgeStatus(home, { status: "none" });
    expect(readPeerPurgeStatus(home)).toEqual({ status: "none" });
    recordPeerPurgeStatus(home, verified.status);
    expect(readPeerPurgeStatus(home)).toEqual({ status: "pending", announcement: binding.announcement, entries: 1, realms: 1 });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("peer preview proves absent rows and refuses unannounced local dependents", async () => {
  const f = await placementActivationFixture();
  try {
    await activateSyncPlacement(f.options("apply"));
    const source = previewSyncPlacementSources(f.base);
    const row = [...source.rows.values()].find(item => item.row.id === f.allowed)!;
    const announced = [{ id: f.allowed, rowHash: row.key.rowHash }, { id: "f".repeat(32), rowHash: "a".repeat(64) }];
    expect(planPeerLocalPurge(f.base, announced).remove).toEqual([announced[0]!]);
    expect(() => planPeerLocalPurge(f.base, [{ id: f.allowed, rowHash: "0".repeat(64) }])).toThrow("local row hash differs");
    const store = openShardStore({ memoryDir: f.base, project: f.project });
    try { store.note({ ...inspectionNote("peer-only dependent", f.project), promotedFrom: f.allowed }); }
    finally { store.close(); }
    expect(() => planPeerLocalPurge(f.base, announced)).toThrow("unannounced local dependent");
  } finally { f.close(); }
}, 30_000);

test("rebind seals distinct local and remote generations and rejects unknown realm rebinds", () => {
  const plan = sealSuccessorRebind({ localGeneration: "1".repeat(32), localEpoch: "2".repeat(64), localReceipt: "3".repeat(64),
    remote: "4".repeat(64), repository: "5".repeat(64), announcement: "6".repeat(64), bindingCommit: "7".repeat(40),
    successorGeneration: "8".repeat(32), successorEpoch: "9".repeat(64), policy: "a".repeat(64), writers: "b".repeat(64),
    heads: [{ realm: "user", oid: "c".repeat(40) }] });
  expect(decodeSuccessorRebind(canonicalPurgeBytes(plan))).toEqual(plan);
  expect(successorRefFor(plan, "user")).toBe(`refs/heads/amem-next/${plan.successorGeneration}/u`);
  expect(() => successorRefFor(plan, "d".repeat(64))).toThrow("verified binding unavailable");
  expect(() => decodeSuccessorRebind(canonicalPurgeBytes({ ...plan, localEpoch: "e".repeat(64) }))).toThrow("verified binding unavailable");
});

test("the ordinary advertisement stops on a cached validated notice without importing or deleting", async () => {
  const f = await placementActivationFixture();
  try {
    await activateSyncPlacement(f.options("apply"));
    const home = f.base, remote = createInspectionRemote(f.root), transport = purgeRemoteGit(remote, {}, true);
    const sync = async () => {
      const current = openShardStore({ memoryDir: home, project: f.project });
      try { return await syncMemory(current, { remote, visibility: async () => "private",
        placementAttestation: activePlacementWriterContext(home, activationOwnRoot).attest }); }
      finally { current.close(); }
    };
    expect((await sync()).ok).toBe(true);
    const source = previewSyncPlacementSources(home), target = [...source.rows.values()].find(item => item.row.id === f.allowed)!;
    const announcement = makePurgeAnnouncement([{ id: target.row.id, rowHash: target.key.rowHash }]);
    const predecessor = { generation: "c".repeat(32), epoch: "d".repeat(64) }, successor = { generation: "e".repeat(32), epoch: "f".repeat(64) };
    const heads = await transport.predecessorHeads(), cache = join(home, "shard-sync-placement", "objects.git");
    const realms = [];
    const stage = async (ref: string, artifact: ReturnType<typeof compilePlacementGitObjects>) => {
      await transport.publish(ref, artifact);
      for (const item of artifact.objects) {
        const stored = memoryGitSync(["--git-dir", cache, "hash-object", "-w", "-t", item.type, "--stdin"], {
          cwd: home, encoding: "utf8", input: item.bytes,
        });
        expect(stored.status, stored.stderr).toBe(0);
        expect(stored.stdout.trim()).toBe(item.oid);
      }
    };
    for (const [ref, oid] of heads) {
      const user = ref === "refs/heads/amem/u", realm = user ? { scope: "user" } : { scope: "project", key: f.project };
      const key = user ? "user" : createHash("sha256").update(f.project).digest("hex");
      const artifact = compilePlacementGitObjects(new Map([["shard.json", canonicalPurgeBytes({
        schema: PLACEMENT_DESCRIPTOR_SCHEMA, publicationFormat: PLACEMENT_FORMAT, ...realm,
      })]]), null, 0);
      await stage(`refs/heads/amem-next/${successor.generation}/${user ? "u" : `p/${key}`}`, artifact);
      realms.push({ realm: key, predecessor: oid, successor: artifact.commit });
    }
    const binding = makePurgeRemoteBinding({ repository: "3".repeat(64), predecessor, successor, announcement: hashJSON(announcement),
      realms: realms.sort((a, b) => a.realm.localeCompare(b.realm)) });
    await stage(`refs/heads/amem-purge/${predecessor.epoch}`, compilePurgeBindingGitObjects(canonicalPurgeBytes(announcement), canonicalPurgeBytes(binding)));
    for (const name of readdirSync(join(cache, "objects"), { recursive: true })) {
      const path = join(cache, "objects", String(name));
      chmodSync(path, lstatSync(path).isDirectory() ? 0o700 : 0o600);
    }
    const stopped = await sync();
    expect(stopped).toMatchObject({ ok: false, pushed: false, entries: 0, error: expect.stringContaining("pending peer purge") });
    expect(await transport.predecessorHeads()).toEqual(heads);
    expect(readPeerPurgeStatus(home)).toMatchObject({ status: "pending", entries: 1 });
    expect([...previewSyncPlacementSources(home).rows.values()].some(item => item.row.id === f.allowed)).toBe(true);
  } finally { f.close(); }
}, 30_000);
