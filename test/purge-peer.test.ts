import { ProfileLockError } from "../src/memory/profile-lock-diagnostic.ts";
import { syncPlacementMemory } from "../src/memory/sync-placement-transport.ts";
import { encodeShardPacks } from "../src/memory/shard-sync-format.ts";
import { applyRealmAdmission } from "../src/memory/sync-placement-realm-admission.ts";
import { doctorReport } from "../src/memory/doctor.ts";
import { expect, spyOn, test } from "bun:test";
import { chmodSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalPurgeBytes, decodePurgeRemoteBinding, makePurgeAnnouncement, makePurgeRemoteBinding, makeQualifiedPurgeRemoteBinding } from "../src/memory/purge-remote-format.ts";
import { advertisedPurgeObjects, purgePredecessorRef, purgeSuccessorRef, readPendingPurge, readPeerPurgeStatus, recordPeerPurgeStatus } from "../src/memory/purge-peer.ts";
import { compilePurgeBindingGitObjects } from "../src/memory/sync-placement-git.ts";
import { shardKeyHash } from "../src/memory/shard.ts";
import { canonicalJSON, hashJSON } from "../src/memory/generation.ts";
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
import { readConfiguredPendingPurge } from "../src/memory/purge-peer-configured.ts";
import { confirmConfiguredPeerPurge, previewPeerPurge, confirmPeerPurge, previewPeerPurgeChain, confirmPeerPurgeChain } from "../src/memory/purge-peer-cut.ts";
import * as generation from "../src/memory/purge-generation.ts";
import * as locks from "../src/memory/sync-placement-activation-locks.ts";
import { applyPurge, readFinishedRemotePurge } from "../src/memory/purge-generation.ts";
import { planPurge } from "../src/memory/purge-plan.ts";
import { amemReaderVersion } from "../src/memory/formats.ts";
import { confirmConfiguredSuccessorRebind, previewConfiguredSuccessorRebind } from "../src/memory/purge-rebind-configured.ts";
import { inspectionFilesystemSnapshot } from "./fakes/sync-placement-inspection.ts";
import { pathToFileURL } from "node:url";
import { decodeSuccessorRebind, sealSuccessorRebind, successorBindingForHome, successorRefFor } from "../src/memory/purge-rebind.ts";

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
  expect((await readPendingPurge(advertisement, { ...port, retainedPredecessor: async () => undefined })).status).toEqual({ status: "advertised" });
  expect((await readPendingPurge(new Map([[ref, "4".repeat(40)], [nextRef, next]]), port)).status).toEqual({ status: "advertised" });
  const lagging = { ...port, retainedPredecessor: async () => "5".repeat(40), verifyPredecessor: async () => false };
  const predecessorRef = "refs/heads/amem/u";
  const live = new Map([...advertisement, [predecessorRef, old]]);
  expect((await readPendingPurge(live, lagging)).status).toEqual({ status: "advertised" });
  expect((await readPendingPurge(advertisement, { ...lagging, verifyPredecessor: async () => true })).status).toEqual({ status: "advertised" });
  expect(advertisedPurgeObjects(advertisement)).toEqual([root.commit, next]);
  expect(advertisedPurgeObjects(new Map([...advertisement, [`refs/heads/amem-next/${"a".repeat(32)}/u`, next]])).length).toBe(0);
  const verified = await readPendingPurge(advertisement, port);
  expect(verified.pending?.commit).toBe(root.commit);
  const home = mkdtempSync(join(tmpdir(), "amem-peer-notice-"));
  try {
    expect(readPeerPurgeStatus(home)).toEqual({ status: "unknown" });
    recordPeerPurgeStatus(home, { status: "none" });
    expect(readPeerPurgeStatus(home)).toEqual({ status: "none" });
    recordPeerPurgeStatus(home, { status: "advertised" });
    expect(readPeerPurgeStatus(home)).toEqual({ status: "advertised" });
    recordPeerPurgeStatus(home, verified.status);
    expect(readPeerPurgeStatus(home)).toEqual({ status: "pending", announcement: binding.announcement, entries: 1, realms: 1 });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("an unadmitted project needs a verified live predecessor and a retained anchor in another realm", async () => {
  const announcement = makePurgeAnnouncement([{ id: "a".repeat(32), rowHash: "b".repeat(64) }]);
  const predecessor = { generation: "c".repeat(32), epoch: "d".repeat(64) };
  const successor = { generation: "e".repeat(32), epoch: "f".repeat(64) };
  const project = "a".repeat(64), legacy = purgePredecessorRef(project), tip = "3".repeat(40);
  const anchor = "b".repeat(64), anchorRef = purgePredecessorRef(anchor), anchorTip = "5".repeat(40);
  const binding = makePurgeRemoteBinding({ repository: "3".repeat(64), predecessor, successor, announcement: hashJSON(announcement),
    realms: [{ realm: project, predecessor: tip, successor: "4".repeat(40) },
      { realm: anchor, predecessor: anchorTip, successor: "6".repeat(40) }] });
  const payload = { announcement: canonicalPurgeBytes(announcement), binding: canonicalPurgeBytes(binding) };
  const root = compilePurgeBindingGitObjects(payload.announcement, payload.binding);
  const live = new Map([[`refs/heads/amem-purge/${predecessor.epoch}`, root.commit], [legacy, tip], [anchorRef, anchorTip],
    ...binding.realms.map(realm => [purgeSuccessorRef(successor.generation, realm.realm), realm.successor] as const)]);
  const port = { payload: async () => payload, retainedPredecessor: async (ref: string) => ref === anchorRef ? anchorTip : null,
    unadmittedProject: (realm: string) => realm === project, verifyPredecessor: async () => true, verifySuccessor: async () => true };
  expect((await readPendingPurge(live, port)).status.status).toBe("pending");
  expect((await readPendingPurge(live, { ...port, unadmittedProject: () => false })).status.status).toBe("advertised");
  expect((await readPendingPurge(live, { ...port, verifyPredecessor: async () => false })).status.status).toBe("advertised");
  expect((await readPendingPurge(live, { ...port, retainedPredecessor: async () => null, unadmittedProject: () => true })).status.status).toBe("advertised");
  live.delete(legacy);
  expect((await readPendingPurge(live, port)).status.status).toBe("advertised");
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
    let dependent: string;
    try { dependent = store.note({ ...inspectionNote("peer-only dependent", f.project), promotedFrom: f.allowed }); }
    finally { store.close(); }
    expect(() => planPeerLocalPurge(f.base, announced)).toThrow(`amem purge ${dependent}`);
  } finally { f.close(); }
}, 30_000);

test("rebind seals distinct local and remote generations and resolves new realms in the successor namespace", () => {
  const plan = sealSuccessorRebind({ localGeneration: "1".repeat(32), localEpoch: "2".repeat(64), localReceipt: "3".repeat(64),
    remote: "4".repeat(64), repository: "5".repeat(64), announcement: "6".repeat(64), bindingCommit: "7".repeat(40),
    successorGeneration: "8".repeat(32), successorEpoch: "9".repeat(64), policy: "a".repeat(64), writers: "b".repeat(64),
    heads: [{ realm: "user", oid: "c".repeat(40) }], removed: [{ id: "d".repeat(32), rowHash: "e".repeat(64) }] });
  expect(decodeSuccessorRebind(canonicalPurgeBytes(plan))).toEqual(plan);
  expect(successorRefFor(plan, "user")).toBe(`refs/heads/amem-next/${plan.successorGeneration}/u`);
  expect(successorRefFor(plan, "d".repeat(64))).toBe(`refs/heads/amem-next/${plan.successorGeneration}/p/${"d".repeat(64)}`);
  expect(() => successorRefFor(plan, "bad/realm")).toThrow("verified binding unavailable");
  expect(() => decodeSuccessorRebind(canonicalPurgeBytes({ ...plan, localEpoch: "e".repeat(64) }))).toThrow("verified binding unavailable");
});

test.each(["exact", "lagging", "lagging with unpublished rows", "cold after deletion"])("ordinary sync and explicit peer verify a pending notice (%s)", async mode => {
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
    const git = (...args: string[]) => {
      const result = memoryGitSync(["--git-dir", cache, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args], { cwd: home, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    let unpublished: string | undefined;
    if (mode === "lagging with unpublished rows") {
      const store = openShardStore({ memoryDir: home, project: f.project });
      try { unpublished = store.note(inspectionNote("peer unpublished survivor", f.project)); }
      finally { store.close(); }
    }
    const coldAfterDeletion = mode === "cold after deletion";
    if (!coldAfterDeletion && mode !== "exact") {
      const [ref, retained] = [...heads].find(([ref]) => ref.includes("/p/"))!;
      const tree = git("rev-parse", `${retained}^{tree}`);
      const tip = git("commit-tree", tree, "-p", retained, "-m", "Final predecessor publication");
      git("push", "origin", `${tip}:${ref}`);
      heads.set(ref, tip);
      expect(git("rev-parse", ref)).toBe(retained);
    }
    const cacheObjects = (artifact: ReturnType<typeof compilePlacementGitObjects>) => {
      for (const item of artifact.objects) {
        const stored = memoryGitSync(["--git-dir", cache, "hash-object", "-w", "-t", item.type, "--stdin"], {
          cwd: home, encoding: "utf8", input: item.bytes,
        });
        expect(stored.status, stored.stderr).toBe(0);
        expect(stored.stdout.trim()).toBe(item.oid);
      }
    };
    const stage = async (ref: string, artifact: ReturnType<typeof compilePlacementGitObjects>) => {
      await transport.publish(ref, artifact);
      if (!coldAfterDeletion) cacheObjects(artifact);
    };
    const remoteProject = "example.test/remote-only/project";
    const remoteRealm = createHash("sha256").update(remoteProject).digest("hex");
    const descriptor = (realm: { scope: string; key?: string }, timestamp = 0) => compilePlacementGitObjects(new Map([["shard.json", canonicalPurgeBytes({
      schema: PLACEMENT_DESCRIPTOR_SCHEMA, publicationFormat: PLACEMENT_FORMAT, ...realm,
    })]]), null, timestamp);
    const remoteArtifact = descriptor({ scope: "project", key: remoteProject }, 1);
    const remoteRef = purgePredecessorRef(remoteRealm);
    if (!coldAfterDeletion) {
      cacheObjects(remoteArtifact);
      git("push", "origin", `${remoteArtifact.commit}:${remoteRef}`);
      heads.set(remoteRef, remoteArtifact.commit);
    } else {
      for (const [ref, oid] of heads) git("push", `--force-with-lease=${ref}:${oid}`, "origin", `:${ref}`);
      const missing = await sync();
      expect(missing.ok).toBe(false);
      expect(missing.error).not.toContain("pending peer purge");
      expect(readPeerPurgeStatus(home)).toEqual({ status: "none" });
    }
    const realms = [];
    for (const [ref, oid] of heads) {
      const user = ref === "refs/heads/amem/u";
      const project = ref === remoteRef ? remoteProject : f.project;
      const key = user ? "user" : createHash("sha256").update(project).digest("hex");
      const artifact = descriptor(user ? { scope: "user" } : { scope: "project", key: project });
      await stage(purgeSuccessorRef(successor.generation, key), artifact);
      realms.push({ realm: key, predecessor: oid, successor: artifact.commit });
    }
    const binding = makePurgeRemoteBinding({ repository: hashJSON(["github", 20, "fixture/private"]), predecessor, successor, announcement: hashJSON(announcement),
      realms: realms.sort((a, b) => a.realm.localeCompare(b.realm)) });
    await stage(`refs/heads/amem-purge/${predecessor.epoch}`, compilePurgeBindingGitObjects(canonicalPurgeBytes(announcement), canonicalPurgeBytes(binding)));
    for (const name of readdirSync(join(cache, "objects"), { recursive: true })) {
      const path = join(cache, "objects", String(name));
      chmodSync(path, lstatSync(path).isDirectory() ? 0o700 : 0o600);
    }
    if (coldAfterDeletion) {
      const before = git("for-each-ref", "--format=%(refname) %(objectname)");
      const missing = memoryGitSync(["--git-dir", cache, "cat-file", "-e", compilePurgeBindingGitObjects(
        canonicalPurgeBytes(announcement), canonicalPurgeBytes(binding)).commit], { cwd: home, encoding: "utf8" });
      expect(missing.status).not.toBe(0);
      const stopped = await sync();
      expect(stopped).toMatchObject({ ok: false, pushed: false, entries: 0, error: expect.stringContaining("pending peer purge") });
      expect(readPeerPurgeStatus(home)).toMatchObject({ status: "pending", entries: 1 });
      const doctor = await doctorReport({ home, homeSource: "fixture", cwd: f.cwd, project: f.project, aliases: [], now: Date.now(),
        openCurated: base => openShardStore({ memoryDir: base, project: f.project }) });
      expect(doctor.peerPurge).toMatchObject({ status: "pending", entries: 1,
        next: [expect.stringContaining("amem purge remote --peer"), expect.stringContaining("amem purge remote --rebind")] });
      expect(git("for-each-ref", "--format=%(refname) %(objectname)")).toBe(before);
      expect([...previewSyncPlacementSources(home).rows.values()].some(item => item.row.id === f.allowed)).toBe(true);
      expect(await transport.predecessorHeads()).toEqual(new Map());
      return;
    }
    const stopped = await sync();
    expect(stopped).toMatchObject({ ok: false, pushed: false, entries: 0, error: expect.stringContaining("pending peer purge") });
    expect(await transport.predecessorHeads()).toEqual(heads);
    expect(readPeerPurgeStatus(home)).toMatchObject({ status: "pending", entries: 1 });
    expect([...previewSyncPlacementSources(home).rows.values()].some(item => item.row.id === f.allowed)).toBe(true);
    const setup = memoryGitSync(["--git-dir", cache, "remote", "set-url", "origin", "https://github.com/fixture/private"], { cwd: home, encoding: "utf8" });
    expect(setup.status).toBe(0);
    const readProof = () => readConfiguredPendingPurge(home, { GH_TOKEN: "fixture-only" }, {
      transport, http: async () => ({ id: 20, private: true, visibility: "private", full_name: "fixture/private" }),
    });
    const read = async () => (await readProof()).pending;
    if (mode === "lagging") {
      const [projectRef] = [...heads].find(([ref]) => ref !== remoteRef && ref.includes("/p/"))!;
      const retained = git("rev-parse", projectRef);
      git("update-ref", projectRef, remoteArtifact.commit, retained);
      await expect(read()).rejects.toThrow("announcement unverified");
      git("update-ref", projectRef, retained, remoteArtifact.commit);
    }
    const peer = await read(), plan = previewPeerPurge(home, peer);
    expect(plan.removed).toEqual(announcement.removed);
    writeFileSync(join(home, "formats.json"), JSON.stringify([{ surface: "home", minReader: amemReaderVersion(), since: "2026-12-04" }]), { mode: 0o600 });
    expect(await confirmPeerPurge(home, canonicalPurgeBytes(plan), read)).toMatchObject({ removed: announcement.removed });
    expect([...previewSyncPlacementSources(home).rows.values()].some(item => item.row.id === f.allowed)).toBe(false);
    if (mode === "exact") await recoverRebind(f, readProof);
    if (unpublished) {
      // The transport is an injected bare remote. Production uses the configured GitHub URL for both roles.
      const fixtureProof = async () => ({ ...await readProof(), remote: createHash("sha256").update(remote).digest("hex") });
      const approved = await previewConfiguredSuccessorRebind(home, activationOwnRoot, fixtureProof);
      await confirmConfiguredSuccessorRebind(home, activationOwnRoot, canonicalPurgeBytes(approved), fixtureProof);
      const published = await sync();
      expect(published, JSON.stringify(published)).toMatchObject({ ok: true, pushed: true, entries: 1 });
      const projectRealm = createHash("sha256").update(f.project).digest("hex");
      expect(await transport.readRef(purgeSuccessorRef(successor.generation, projectRealm)))
        .not.toBe(binding.realms.find(realm => realm.realm === projectRealm)?.successor);
      expect([...previewSyncPlacementSources(home).rows.values()].some(item => item.row.id === unpublished)).toBe(true);
    }
    expect(await transport.predecessorHeads()).toEqual(heads);
  } finally { f.close(); }
}, 90_000);

type PeerFixture = Awaited<ReturnType<typeof placementActivationFixture>>;
type RebindProof = Parameters<typeof previewConfiguredSuccessorRebind>[2];

async function refuseLatePromotion(f: PeerFixture, bytes: Buffer, read: RebindProof) {
  const home = f.base, enter = locks.withPlacementActivationFences;
  // Lock acquisition changes directory timestamps. Compare all paths and file contents.
  const snapshot = () => Object.fromEntries(Object.entries(inspectionFilesystemSnapshot(home))
    .map(([name, entry]) => [name, (entry as { bytes?: string }).bytes]));
  let dependent = "", before: ReturnType<typeof snapshot> | undefined;
  const fence = spyOn(locks, "withPlacementActivationFences").mockImplementationOnce((root, dirs, work) => {
    const writer = openShardStore({ memoryDir: home, project: f.project });
    try { dependent = writer.note({ ...inspectionNote("late promotion", f.project), promotedFrom: f.allowed }); }
    finally { writer.close(); }
    before = snapshot();
    return enter(root, dirs, work);
  });
  let refusal = "";
  try { await confirmConfiguredSuccessorRebind(home, activationOwnRoot, bytes, read); }
  catch (error) {
    if (!(error instanceof Error)) throw error;
    refusal = error.message;
  }
  finally { fence.mockRestore(); }
  expect(dependent).toHaveLength(32);
  expect(refusal).toContain("unannounced local dependent");
  expect(refusal).toContain(`amem purge ${dependent}`);
  expect(before).toEqual(snapshot());
  await expect(previewConfiguredSuccessorRebind(home, activationOwnRoot, read)).rejects.toThrow(refusal);
  return dependent;
}

async function recoverRebind(f: PeerFixture, read: () => ReturnType<typeof readConfiguredPendingPurge>) {
  const home = f.base, preview = () => previewConfiguredSuccessorRebind(home, activationOwnRoot, read);
  const checkBlocked = async () => {
    const store = openShardStore({ memoryDir: home, project: f.project });
    try {
      expect(await syncMemory(store, { remote: join(f.root, "unused.git") }))
        .toMatchObject({ ok: false, pushed: false, error: expect.stringContaining("Publication is blocked") });
    } finally { store.close(); }
  };
  const approved = await preview();
  const dependent = await refuseLatePromotion(f, canonicalPurgeBytes(approved), read);
  expect(readdirSync(home).filter(name => name.startsWith("purge-successor-binding"))).toEqual([]);
  await checkBlocked();
  const local = planPurge(home, { entryId: dependent });
  expect(local.remove.map(row => row.id)).toEqual([dependent]);
  await applyPurge(home, local);
  await expect(preview()).rejects.toThrow("local cut or successor proof differs");
  await checkBlocked();

  // Refresh the cut and any chain receipt even though every announced row is already absent.
  const { pending, chain } = await read();
  const peer = chain && chain.length > 1 ? previewPeerPurgeChain(home, chain) : previewPeerPurge(home, pending);
  for (const step of "steps" in peer ? peer.steps : [peer]) expect(step.removed).toEqual([]);
  await confirmConfiguredPeerPurge(home, canonicalPurgeBytes(peer), read);
  const fresh = await preview();
  expect(fresh).toMatchObject({ localReceipt: readFinishedRemotePurge(home).localReceipt,
    bindingCommit: approved.bindingCommit, removed: approved.removed });
  await checkBlocked();
  const bytes = canonicalPurgeBytes(fresh);
  expect(await confirmConfiguredSuccessorRebind(home, activationOwnRoot, bytes, read)).toEqual(fresh);
  const file = chain && chain.length > 1 ? `purge-successor-binding-${fresh.localEpoch}.json` : "purge-successor-binding.json";
  expect(readFileSync(join(home, file)).equals(bytes)).toBe(true);
}

function pendingCut(removed: { id: string; rowHash: string }[], digit: string) {
  const announcement = makePurgeAnnouncement(removed);
  const binding = makePurgeRemoteBinding({ repository: "2".repeat(64),
    predecessor: { generation: "3".repeat(32), epoch: "4".repeat(64) },
    successor: { generation: digit.repeat(32), epoch: digit.repeat(64) }, announcement: hashJSON(announcement),
    realms: [{ realm: "user", predecessor: "5".repeat(40), successor: "6".repeat(40) }] });
  return { commit: digit.repeat(40), announcement, binding };
}

for (const mode of ["exact", "passive overflow", "owned overflow", "changed cut"] as const)
  test(`#1277 peer chain receipt and rebind at the source window: ${mode}`, async () => {
    const f = await placementActivationFixture(1, 0);
    try {
      const home = f.base;
      await activateSyncPlacement(f.options("apply"));
      writeFileSync(join(home, "formats.json"), JSON.stringify([{ surface: "home", minReader: amemReaderVersion(), since: "2026-12-04" }]), { mode: 0o600 });
      const first = pendingCut(planPurge(home, { entryId: f.allowed }).remove, "a");
      const last = pendingCut([{ id: "e".repeat(32), rowHash: "f".repeat(64) }], "b");
      const survivors = [...previewSyncPlacementSources(home).rows.values()].map(item => item.row)
        .filter(row => row.op === "note").filter(row => row.id !== f.allowed);
      expect(survivors).toHaveLength(2);
      const other = survivors.find(row => row.project !== f.project)!;
      const log = join(home, "projects", shardKeyHash(other.project), "log");
      const line = canonicalJSON(other) + "\n";
      const fill = () => writeFileSync(join(log, "copies.jsonl"), line.repeat(19_999), { mode: 0o600, flag: "wx" });
      const overflow = () => writeFileSync(join(log, "one-more.jsonl"), line, { mode: 0o600, flag: "wx" });
      // The second project stays at 20,000 through both cuts. The first still has a survivor at rebind.
      if (mode === "exact") fill();
      const chain = [first, last], plan = previewPeerPurgeChain(home, chain);
      const steps = chain.map(step => {
        const local = planPeerLocalPurge(home, step.announcement.removed);
        return { commit: step.commit, announcement: step.binding.announcement, removed: local.remove, source: local.source };
      });
      const body = { schema: "agent-mem.peer-purge-chain-plan/v1", steps };
      expect(canonicalPurgeBytes(plan)).toEqual(canonicalPurgeBytes({ ...body, seal: hashJSON(body) }));
      const read = async () => ({ pending: last, chain, remote: "9".repeat(64),
        advertisement: new Map([[purgeSuccessorRef(last.binding.successor.generation, "user"), "6".repeat(40)]]) });
      const bound = { bound: { kind: "rows", limit: 20_000, observed: 20_001 } };
      // In the refusal cases, grow only the final receipt reads, after both real cuts.
      const finished = generation.readFinishedRemotePurge;
      let cuts = 0, reads = 0;
      const capture = spyOn(generation, "readFinishedRemotePurge").mockImplementation(root => {
        const cut = finished(root);
        if (++cuts === 1 && (mode === "passive overflow" || mode === "owned overflow")) {
          fill();
          if (mode === "passive overflow") overflow();
        }
        return cuts === 2 && mode === "changed cut" ? { ...cut, localReceipt: "0".repeat(64) } : cut;
      });
      const receipt = join(home, "purge-peer-chain-receipt.json");
      try {
        const confirm = confirmPeerPurgeChain(home, canonicalPurgeBytes(plan), async () => {
          if (++reads === 4 && mode === "owned overflow") overflow();
          return read();
        });
        if (mode === "exact") await confirm;
        else {
          if (mode === "changed cut") await expect(confirm).rejects.toThrow("local plan or announcement changed");
          else await expect(confirm).rejects.toMatchObject(bound);
          expect(reads).toBe(mode === "passive overflow" ? 3 : 4);
          expect(readdirSync(home)).not.toContain("purge-peer-chain-receipt.json");
          return;
        }
      } finally { capture.mockRestore(); }
      expect(readFileSync(join(log, "copies.jsonl"), "utf8") === line.repeat(19_999)).toBe(true);
      const record = { schema: "agent-mem.peer-purge-chain-receipt/v1", commits: chain.map(step => step.commit), localReceipt: finished(home).localReceipt };
      expect(readFileSync(receipt).equals(canonicalPurgeBytes({ ...record, seal: hashJSON(record) }))).toBe(true);
      const rebind = await previewConfiguredSuccessorRebind(home, activationOwnRoot, read);
      const bytes = canonicalPurgeBytes(rebind);
      expect(await confirmConfiguredSuccessorRebind(home, activationOwnRoot, bytes, read)).toEqual(rebind);
      let proofs = 0;
      await expect(confirmConfiguredSuccessorRebind(home, activationOwnRoot, bytes, async () => {
        if (++proofs === 3) overflow(); // only the owned preview sees the new row
        return read();
      })).rejects.toMatchObject(bound);
      expect(proofs).toBe(3);
      // Source refusal precedes both the missing chain receipt and conflicting removal hashes.
      const conflicting = pendingCut([{ ...first.announcement.removed[0]!, rowHash: "0".repeat(64) }], "c");
      await expect(previewConfiguredSuccessorRebind(home, activationOwnRoot, async () =>
        ({ ...await read(), chain: [first, conflicting] }))).rejects.toMatchObject(bound);
      await expect(confirmConfiguredSuccessorRebind(home, activationOwnRoot, bytes, read)).rejects.toMatchObject(bound);
    } finally { f.close(); }
  }, 120_000);

test("#1277 rebind checks both row kinds, blocks writers and protects an existing binding from late promotions", async () => {
  const f = await placementActivationFixture();
  try {
    const home = f.base;
    await activateSyncPlacement(f.options("apply"));
    writeFileSync(join(home, "formats.json"), JSON.stringify([{ surface: "home", minReader: amemReaderVersion(), since: "2026-12-04" }]), { mode: 0o600 });
    const old = planPurge(home, { entryId: f.allowed });
    await applyPurge(home, old);
    const store = openShardStore({ memoryDir: home, project: f.project });
    try {
      const target = store.vaultEntries(f.project).find(entry => entry.view.id === f.declined)!;
      store.recordVaultLink(f.declined, "notes/synthetic.md", f.project, target.rowHash);
    } finally { store.close(); }
    const source = previewSyncPlacementSources(home), cut = readFinishedRemotePurge(home);
    const pending = pendingCut(old.remove, "a"), remote = "b".repeat(64);
    const ref = purgeSuccessorRef(pending.binding.successor.generation, "user");
    const read = async () => ({ pending, remote, advertisement: new Map([[ref, "6".repeat(40)]]) });
    const preview = () => previewConfiguredSuccessorRebind(home, activationOwnRoot, read);
    const approved = await preview(), bytes = canonicalPurgeBytes(approved);
    const expected = sealSuccessorRebind({ localEpoch: cut.successor.epoch, localGeneration: cut.successor.generation,
      localReceipt: cut.localReceipt, remote, repository: pending.binding.repository, announcement: hashJSON(pending.announcement),
      bindingCommit: pending.commit, successorGeneration: pending.binding.successor.generation, successorEpoch: pending.binding.successor.epoch,
      policy: source.base.policyHash, writers: hashJSON(activePlacementWriterContext(home, activationOwnRoot).measurement.writers),
      heads: [{ realm: "user", oid: "6".repeat(40) }], removed: old.remove });
    expect(bytes).toEqual(canonicalPurgeBytes(expected));
    for (const item of [[...source.rows.values()][0]!, [...source.specialRows.values()][0]!]) {
      const changed = async () => ({ ...await read(), pending: pendingCut([...old.remove, { id: item.key.id, rowHash: item.key.rowHash }], "a") });
      await expect(previewConfiguredSuccessorRebind(home, activationOwnRoot, changed)).rejects.toThrow("local cut or successor proof differs");
      await locks.withPlacementActivationFences(home, source.directories, async (_mutation, owner) => {
        await expect(previewConfiguredSuccessorRebind(home, activationOwnRoot, changed, owner)).rejects.toThrow("local cut or successor proof differs");
      });
    }
    const { seal: _seal, schema: _schema, ...body } = approved;
    for (const field of ["writers", "policy"] as const) {
      const stale = sealSuccessorRebind({ ...body, [field]: "0".repeat(64) });
      await expect(confirmConfiguredSuccessorRebind(home, activationOwnRoot, canonicalPurgeBytes(stale), read))
        .rejects.toThrow("local cut or successor proof differs");
    }
    let calls = 0;
    await expect(confirmConfiguredSuccessorRebind(home, activationOwnRoot, bytes, async () => {
      const proof = await read();
      if (++calls > 1) proof.advertisement.set(ref, "9".repeat(40));
      return proof;
    })).rejects.toThrow("verified binding unavailable or changed");
    const stale = spyOn(generation, "readFinishedRemotePurge").mockReturnValue({ ...cut, successor: { ...cut.successor, epoch: "0".repeat(64) } });
    try { await expect(preview()).rejects.toThrow("local cut or successor proof differs"); }
    finally { stale.mockRestore(); }

    // The ordinary success path still writes the approved bytes. A writer cannot enter
    // during the locked proof, even if it would add a new dependent.
    let blocked = false;
    const result = await confirmConfiguredSuccessorRebind(home, activationOwnRoot, bytes, async () => {
      if (!blocked && lstatSync(join(home, "profile.lock"), { throwIfNoEntry: false })) {
        expect(() => {
          const writer = openShardStore({ memoryDir: home, project: f.project });
          try { writer.note({ ...inspectionNote("under lock", f.project), promotedFrom: f.allowed }); }
          finally { writer.close(); }
        }).toThrow(ProfileLockError);
        blocked = true;
      }
      return read();
    });
    expect(blocked).toBe(true);
    expect(result).toEqual(approved);
    const file = join(home, "purge-successor-binding.json");
    expect(readFileSync(file).equals(bytes)).toBe(true);
    await refuseLatePromotion(f, bytes, read);
    expect(readFileSync(file).equals(bytes)).toBe(true);
  } finally { f.close(); }
}, 30_000);

test("reviewed rebind routes publication only to the successor namespace and leaves the legacy barrier", async () => {
  const f = await placementActivationFixture();
  try {
    await activateSyncPlacement(f.options("apply"));
    const home = f.base, remote = createInspectionRemote(f.root), transport = purgeRemoteGit(remote, {}, true);
    writeFileSync(join(home, "formats.json"), JSON.stringify([{ surface: "home", minReader: amemReaderVersion(), since: "2026-12-04" }]), { mode: 0o600 });
    const old = planPurge(home, { entryId: f.allowed });
    await applyPurge(home, old);
    const announcement = makePurgeAnnouncement(old.remove), successor = { generation: "c".repeat(32), epoch: "d".repeat(64) };
    const heads = new Map<string, string>(), realms = [];
    for (const [key, realm] of [[createHash("sha256").update(f.project).digest("hex"), { scope: "project", key: f.project }],
      ["user", { scope: "user" }]] as const) {
      const artifact = compilePlacementGitObjects(new Map([["shard.json", canonicalPurgeBytes({
        schema: PLACEMENT_DESCRIPTOR_SCHEMA, publicationFormat: PLACEMENT_FORMAT, ...realm,
      })]]), null, 0);
      const ref = `refs/heads/amem-next/${successor.generation}/${key === "user" ? "u" : `p/${key}`}`;
      await transport.publish(ref, artifact);
      heads.set(ref, artifact.commit);
      realms.push({ realm: key, predecessor: "1".repeat(40), successor: artifact.commit });
    }
    const binding = makePurgeRemoteBinding({ repository: "2".repeat(64), predecessor: { generation: old.source.generation, epoch: old.source.epoch },
      successor, announcement: hashJSON(announcement), realms });
    const read = async () => ({ remote: createHash("sha256").update(remote).digest("hex"), advertisement: heads,
      pending: { commit: "3".repeat(40), binding, announcement } });
    const sync = async (project = f.project) => {
      const store = openShardStore({ memoryDir: home, project });
      try { return await syncMemory(store, { remote, visibility: async () => "private",
        placementAttestation: activePlacementWriterContext(home, activationOwnRoot).attest }); }
      finally { store.close(); }
    };
    expect((await sync()).error).toContain("Publication is blocked");
    const approved = await previewConfiguredSuccessorRebind(home, activationOwnRoot, read);
    expect(await confirmConfiguredSuccessorRebind(home, activationOwnRoot, canonicalPurgeBytes(approved), read)).toEqual(approved);
    expect(lstatSync(join(home, "purge-publication-block.json")).isFile()).toBe(true);
    if (process.env.AMEM_REBIND_PRIOR_ROOT) {
      const before = inspectionFilesystemSnapshot(home);
      const url = pathToFileURL(join(process.env.AMEM_REBIND_PRIOR_ROOT, "src/memory/sync.ts")).href;
      const child = Bun.spawnSync([process.execPath, "-e", `const { syncMemory } = await import(${JSON.stringify(url)});
const out = await syncMemory({ profile: { home: ${JSON.stringify(home)}, publicationFormat: "agent-mem.sync-placement/v1" } }, { visibility: () => { throw Error("network tripwire"); } });
console.log(out.error);`], { cwd: f.cwd, env: f.env, timeout: 15_000 });
      expect(child.exitCode, child.stderr.toString()).toBe(0);
      expect(child.stdout.toString()).toContain("Publication is blocked");
      expect(inspectionFilesystemSnapshot(home)).toEqual(before);
    }
    const current = openShardStore({ memoryDir: home, project: f.project });
    try { current.note(inspectionNote("successor publication fixture", f.project)); }
    finally { current.close(); }
    const result = await sync();
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(await transport.predecessorHeads()).toEqual(new Map());
    const qualified = [...heads.keys()].find(ref => ref.includes("/p/"))!;
    expect(await transport.readRef(qualified)).not.toBe(heads.get(qualified));
    const project = "example.test/post-purge/new-project";
    await applyRealmAdmission(home, project, { mode: "apply" });
    const fresh = openShardStore({ memoryDir: home, project });
    try { fresh.note(inspectionNote("new realm after rebind", project)); }
    finally { fresh.close(); }
    const first = await sync(project);
    expect(first.ok, JSON.stringify(first)).toBe(true);
    const newRef = successorRefFor(approved, createHash("sha256").update(project).digest("hex"));
    expect(await transport.readRef(newRef)).toMatch(/^[a-f0-9]{40}$/);
    const again = await sync(project);
    expect(again.ok, JSON.stringify(again)).toBe(true);
    expect(await transport.predecessorHeads()).toEqual(new Map());
  } finally { f.close(); }
}, 30_000);

test("a completely absent announcement still cuts to a fresh local epoch without deleting data", async () => {
  const f = await placementActivationFixture();
  try {
    await activateSyncPlacement(f.options("apply"));
    writeFileSync(join(f.base, "formats.json"), JSON.stringify([{ surface: "home", minReader: amemReaderVersion(), since: "2026-12-04" }]), { mode: 0o600 });
    const before = previewSyncPlacementSources(f.base);
    const announcement = makePurgeAnnouncement([{ id: "a".repeat(32), rowHash: "b".repeat(64) }]);
    const binding = makePurgeRemoteBinding({ repository: "c".repeat(64),
      predecessor: { generation: "d".repeat(32), epoch: "e".repeat(64) }, successor: { generation: "f".repeat(32), epoch: "1".repeat(64) },
      announcement: hashJSON(announcement), realms: [{ realm: "user", predecessor: "2".repeat(40), successor: "3".repeat(40) }] });
    const pending = { commit: "4".repeat(40), binding, announcement };
    const plan = previewPeerPurge(f.base, pending);
    expect(plan.removed).toEqual([]);
    expect(await confirmPeerPurge(f.base, canonicalPurgeBytes(plan), async () => pending)).toMatchObject({ removed: [] });
    const after = previewSyncPlacementSources(f.base);
    expect(after.activeHead).not.toBe(before.activeHead);
    expect([...after.rows.keys()].sort()).toEqual([...before.rows.keys()].sort());
  } finally { f.close(); }
}, 30_000);

test.each([false, true])("a peer two cuts behind applies the reviewed chain and rebinds directly after intermediate refs are deleted (recovery=%s)", async recovery => {
  const f = await placementActivationFixture();
  try {
    await activateSyncPlacement(f.options("apply"));
    const home = f.base, remote = createInspectionRemote(f.root), transport = purgeRemoteGit(remote, {}, true);
    const current = openShardStore({ memoryDir: home, project: f.project });
    let secondId: string;
    try {
      secondId = current.note(inspectionNote("second reviewed purge target", f.project));
      const sync = await syncMemory(current, { remote, visibility: async () => "private",
        placementAttestation: activePlacementWriterContext(home, activationOwnRoot).attest });
      expect(sync.ok).toBe(true);
    } finally { current.close(); }
    const source = previewSyncPlacementSources(home), initialEpoch = source.activeHead!;
    const announces = [f.allowed, secondId].map(id => {
      const row = [...source.rows.values()].find(item => item.row.id === id)!;
      return makePurgeAnnouncement([{ id, rowHash: row.key.rowHash }]);
    });
    const repository = hashJSON(["github", 20, "fixture/private"]);
    const firstSuccessor = { generation: "2".repeat(32), epoch: "3".repeat(64) };
    const lastSuccessor = { generation: "4".repeat(32), epoch: "5".repeat(64) };
    const before = await transport.predecessorHeads();
    const secondRow = [...source.rows.values()].find(item => item.row.id === secondId)!.row;
    const snapshots = async (generation: string, original: ReadonlyMap<string, string>) => {
      const realms = [];
      for (const [ref, predecessor] of original) {
        const user = ref.endsWith("/u"), realm = user ? "user" : createHash("sha256").update(f.project).digest("hex");
        const files = encodeShardPacks(!user && generation === firstSuccessor.generation ? [secondRow] : []);
        files.set("shard.json", canonicalPurgeBytes({ schema: PLACEMENT_DESCRIPTOR_SCHEMA, publicationFormat: PLACEMENT_FORMAT,
          ...(user ? { scope: "user" } : { scope: "project", key: f.project }) }));
        const artifact = compilePlacementGitObjects(files, null, 0);
        await transport.publish(purgeSuccessorRef(generation, realm), artifact);
        realms.push({ realm, predecessor, successor: artifact.commit });
      }
      return realms.sort((a, b) => a.realm.localeCompare(b.realm));
    };
    const first = makePurgeRemoteBinding({ repository, predecessor: { generation: "1".repeat(32), epoch: initialEpoch },
      successor: firstSuccessor, announcement: hashJSON(announces[0]!), realms: await snapshots(firstSuccessor.generation, before) });
    const firstBytes = canonicalPurgeBytes(first);
    expect(canonicalPurgeBytes(decodePurgeRemoteBinding(firstBytes))).toEqual(firstBytes);
    const firstRoot = compilePurgeBindingGitObjects(canonicalPurgeBytes(announces[0]!), firstBytes);
    await transport.publish(`refs/heads/amem-purge/${first.predecessor.epoch}`, firstRoot);
    const intermediate = new Map(first.realms.map(realm => [purgeSuccessorRef(firstSuccessor.generation, realm.realm), realm.successor]));
    const lastRealms = await snapshots(lastSuccessor.generation, intermediate);
    const last = makeQualifiedPurgeRemoteBinding({ repository, predecessor: firstSuccessor, successor: lastSuccessor,
      announcement: hashJSON(announces[1]!), realms: lastRealms,
      parent: { bindingCommit: firstRoot.commit, predecessorEpoch: first.predecessor.epoch } });
    const lastRoot = compilePurgeBindingGitObjects(canonicalPurgeBytes(announces[1]!), canonicalPurgeBytes(last));
    await transport.publish(`refs/heads/amem-purge/${last.predecessor.epoch}`, lastRoot);
    for (const ref of [...before.keys(), ...intermediate.keys()]) {
      const deleted = memoryGitSync(["--git-dir", remote, "update-ref", "-d", ref], { cwd: f.root, encoding: "utf8" });
      expect(deleted.status).toBe(0);
    }
    const cold = openShardStore({ memoryDir: home, project: f.project });
    try {
      const stopped = await syncPlacementMemory(cold, { remote, visibility: async () => "private",
        placementAttestation: activePlacementWriterContext(home, activationOwnRoot).attest });
      expect(stopped).toMatchObject({ ok: false, pushed: false, error: expect.stringContaining("pending peer purge") });
      expect(readPeerPurgeStatus(home)).toMatchObject({ status: "pending", entries: 2 });
    } finally { cold.close(); }
    const cache = join(home, "shard-sync-placement", "objects.git");
    const configured = memoryGitSync(["--git-dir", cache, "remote", "set-url", "origin", "https://github.com/fixture/private"], { cwd: home, encoding: "utf8" });
    expect(configured.status).toBe(0);
    const options = { transport, http: async () => ({ id: 20, private: true, visibility: "private", full_name: "fixture/private" }) };
    const read = () => readConfiguredPendingPurge(home, { GH_TOKEN: "fixture-only" }, options);
    const parentRef = `refs/heads/amem-purge/${first.predecessor.epoch}`;
    for (const replacement of [undefined, firstRoot.commit]) {
      const changed = memoryGitSync(["--git-dir", remote, "update-ref", ...(replacement ? [parentRef, replacement] : ["-d", parentRef])],
        { cwd: f.root, encoding: "utf8" });
      expect(changed.status).toBe(0);
      if (!replacement) await expect(read()).rejects.toThrow("unverified");
    }
    const proof = await read();
    expect(proof.chain?.map(node => node.commit)).toEqual([firstRoot.commit, lastRoot.commit]);
    expect([...intermediate.keys()].every(ref => !proof.advertisement.has(ref))).toBe(true);
    writeFileSync(join(home, "formats.json"), JSON.stringify([{ surface: "home", minReader: amemReaderVersion(), since: "2026-12-04" }]), { mode: 0o600 });
    const plan = previewPeerPurgeChain(home, proof.chain!);
    await confirmPeerPurgeChain(home, canonicalPurgeBytes(plan), read);
    expect(readFinishedRemotePurge(home).predecessor.epoch).not.toBe(initialEpoch);
    const after = previewSyncPlacementSources(home);
    expect([...after.rows.values()].some(item => item.row.id === f.allowed || item.row.id === secondId)).toBe(false);
    if (recovery) return await recoverRebind(f, read);
    const rebind = await previewConfiguredSuccessorRebind(home, activationOwnRoot, read);
    expect(rebind.successorGeneration).toBe(lastSuccessor.generation);
    expect(rebind.removed.map(row => row.id).sort()).toEqual([f.allowed, secondId].sort());
    await confirmConfiguredSuccessorRebind(home, activationOwnRoot, canonicalPurgeBytes(rebind), read);
    expect(lstatSync(join(home, `purge-successor-binding-${rebind.localEpoch}.json`)).isFile()).toBe(true);
    const reopened = openShardStore({ memoryDir: home, project: f.project });
    try {
      expect(successorBindingForHome(home, reopened.profile)?.seal).toBe(rebind.seal);
    } finally { reopened.close(); }
  } finally { f.close(); }
}, 90_000);
