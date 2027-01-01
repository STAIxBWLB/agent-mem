import { readConfiguredPendingPurge } from "../src/memory/purge-peer-configured.ts";
import { confirmConfiguredSuccessorRebind, previewConfiguredSuccessorRebind } from "../src/memory/purge-rebind-configured.ts";
import { inspectionGit, inspectionNote } from "./fakes/sync-placement-inspection.ts";
import { entryId, openShardStore, type NoteEntry } from "../src/memory/store.ts";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { expect, spyOn, test } from "bun:test";
import * as locks from "../src/memory/sync-placement-activation-locks.ts";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { githubPurgeTarget, verifyRemotePurgeFence, type RemotePurgeHttp } from "../src/memory/purge-remote-fence.ts";
import { canonicalPurgeBytes, decodePurgeAnnouncement } from "../src/memory/purge-remote-format.ts";
import { deleteExactPurgeHeads, ordinaryPurgeGitEnv, purgeRemoteGit } from "../src/memory/purge-remote-git.ts";
import { confirmRemotePurge, previewRemotePurge, type RemotePurgePort } from "../src/memory/purge-remote.ts";
import { remotePurgeRefusalForMarkedSession } from "../src/memory/purge-remote-refusal.ts";
import { ShardHistoryError } from "../src/memory/shard-sync-history.ts";
import { canonicalJSON, hashJSON } from "../src/memory/generation.ts";
import { memoryGitSync, realPath } from "../src/memory/platform.ts";
import { compilePlacementGitObjects } from "../src/memory/sync-placement-git.ts";
import { encodeShardPacks } from "../src/memory/shard-sync-format.ts";
import { PLACEMENT_DESCRIPTOR_SCHEMA, PLACEMENT_FORMAT } from "../src/memory/sync-placement-format.ts";
import { previewSyncPlacementSources } from "../src/memory/sync-placement-capture.ts";
import { activateSyncPlacement } from "../src/memory/sync-placement-activation.ts";
import { applyPurge, readFinishedRemotePurge } from "../src/memory/purge-generation.ts";
import { planPurge } from "../src/memory/purge-plan.ts";
import { configuredRemotePurgePort, confirmConfiguredRemotePurge } from "../src/memory/purge-remote-configured.ts";
import { shardKeyHash } from "../src/memory/shard.ts";
import { amemReaderVersion } from "../src/memory/formats.ts";
import { activationOwnRoot, placementActivationFixture } from "./fakes/sync-placement-activation.ts";
import { confirmPredecessorDeletion, decodeRemoteDeletionPlan, previewPredecessorDeletion } from "../src/memory/purge-remote-delete.ts";
import { readPurgeDeletionDescriptor, type DeletionAppHttp } from "../src/memory/purge-github-app.ts";


const target = githubPurgeTarget("https://github.com/fixture/disposable.git");
const env = { GH_TOKEN: "fixture-rest-token", GITHUB_TOKEN: "lower-priority-fixture" };
const conditions = { ref_name: { include: ["refs/heads/amem/u", "refs/heads/amem/p/**/*"], exclude: [] } };
function mockHttp(omitBypass = false, generation?: string, retired?: string): RemotePurgeHttp {
  return async (url, headers) => {
    expect(headers.Authorization).toBe("Bearer fixture-rest-token");
    const path = new URL(url).pathname, prefix = "/repos/fixture/disposable";
    if (path === prefix) return { id: 10, full_name: "fixture/disposable", private: true, visibility: "private" };
    const active = { target: "branch", enforcement: "active", source_type: "Repository" };
    if (path === prefix + "/rulesets") return [1, 2, ...(generation ? [11, 12] : []), ...(retired ? [21, 22] : [])].map(id => ({ ...active, id }));
    const id = Number(path.split("/").at(-1));
    const selected = id === 11 || id === 12 ? generation : id === 21 || id === 22 ? retired : undefined;
    if (selected && path.startsWith(prefix + "/rulesets/")) {
      const creation = id === 11 || id === 21;
      return { ...active, id, conditions: { ref_name: {
        include: [`refs/heads/amem-next/${selected}/u`, `refs/heads/amem-next/${selected}/p/**/*`], exclude: [],
      } }, bypass_actors: creation ? [] : [{ actor_type: "Integration", actor_id: 3, bypass_mode: "always" }],
      rules: creation ? [{ type: "creation" }, { type: "update" }] : [{ type: "deletion" }] };
    }
    if (path === prefix + "/rulesets/1") return { ...active, id: 1, conditions,
      ...(omitBypass ? {} : { bypass_actors: [] }), rules: [{ type: "creation" }, { type: "update" }] };
    if (path === prefix + "/rulesets/2") return { ...active, id: 2, conditions,
      bypass_actors: [{ actor_type: "Integration", actor_id: 3, bypass_mode: "always" }], rules: [{ type: "deletion" }] };
    if (path.startsWith(prefix + "/rules/branches/")) {
      const ref = decodeURIComponent(path.slice((prefix + "/rules/branches/").length));
      const id = ref.startsWith("amem/") ? 1 : generation && ref.startsWith(`amem-next/${generation}/`) ? 11 : retired && ref.startsWith(`amem-next/${retired}/`) ? 21 : undefined;
      return id === undefined ? [] : [
        { type: "creation", ruleset_id: id }, { type: "update", ruleset_id: id }, { type: "deletion", ruleset_id: id + 1 },
      ];
    }
    throw Error("unexpected fixture HTTP endpoint");
  };
}

test("remote purge canonical announcement and REST-only token fail closed", async () => {
  const row = { id: "a".repeat(32), rowHash: "b".repeat(64) };
  const value = { schema: "agent-mem.purge-announcement/v1" as const, removed: [row] };
  expect(decodePurgeAnnouncement(canonicalPurgeBytes(value))).toEqual(value);
  for (const invalid of [{ ...value, removed: [row, row] }, { ...value, text: "unsupported" },
    { ...value, removed: [row, { id: "0".repeat(32), rowHash: row.rowHash }] }]) {
    expect(() => decodePurgeAnnouncement(canonicalPurgeBytes(invalid))).toThrow("invalid");
  }
  expect(ordinaryPurgeGitEnv(env).GH_TOKEN).toBeUndefined();
  expect(ordinaryPurgeGitEnv(env).GITHUB_TOKEN).toBeUndefined();
  await expect(verifyRemotePurgeFence(target, {}, mockHttp(), [])).rejects.toThrow("token absent");
  await expect(verifyRemotePurgeFence(target, env, mockHttp(true), [])).rejects.toThrow("bypass evidence unavailable");
  expect(() => githubPurgeTarget("https://example.test/fixture/repo")).toThrow("unreached");
});

for (const competitor of [false, true]) test(competitor
  ? "remote purge rejects a child of the create-once binding"
  : "remote purge publishes standalone snapshots and settles an uncertain push by read-back", async () => {
  const fixture = await placementActivationFixture();
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-purge-remote-test-")));
  try {
    const git = (args: string[]) => {
      const result = memoryGitSync(args, { encoding: "utf8", cwd: root, timeout: 10000 });
      if (result.status !== 0) throw Error("fixture Git command failed");
      return result.stdout.trim();
    };
    const remote = join(root, "origin.git");
    git(["init", "--bare", remote]);
    const transport = purgeRemoteGit(remote, {}, true), realm = { scope: "project", key: fixture.project } as const;
    const preview = previewSyncPlacementSources(fixture.base), rows = [...preview.rows.values()].map(item => item.row);
    const removed = rows.find(row => row.id === fixture.allowed)!, retained = rows.find(row => row.id === fixture.declined)!;
    const files = encodeShardPacks([removed, retained]);
    files.set("shard.json", canonicalPurgeBytes({ schema: PLACEMENT_DESCRIPTOR_SCHEMA, publicationFormat: PLACEMENT_FORMAT, ...realm }));
    const predecessor = compilePlacementGitObjects(files, null, 1);
    const oldRef = "refs/heads/amem/p/" + shardKeyHash(realm.key);
    for (const object of predecessor.objects) {
      const result = memoryGitSync(["--git-dir", remote, "hash-object", "-w", "-t", object.type, "--stdin"], { input: object.bytes, encoding: "utf8", cwd: root });
      expect(result.stdout.trim()).toBe(object.oid);
    }
    git(["--git-dir", remote, "update-ref", oldRef, predecessor.commit]);
    const port: RemotePurgePort = {
      remote: target.cloneUrl, env, http: mockHttp(), ...transport,
      source: () => ({ localReceipt: "1".repeat(64), policy: "2".repeat(64), writerProof: "3".repeat(64),
        predecessor: { generation: "0".repeat(32), epoch: "4".repeat(64) },
        successor: { generation: "5".repeat(32), epoch: "6".repeat(64) },
        realms: [realm], removed: [{ id: removed.id, rowHash: hashJSON(removed) }],
        permits: () => true, assertCurrent() {} }),
      history: async () => ({ rows: new Map([[removed.id, removed], [retained.id, retained]]),
        files, version: "v3", origins: new Map(), manifests: new Map() }),
    };
    const plan = await previewRemotePurge(port);
    if (!competitor) {
      const detail = { kind: "history-rows", limit: 20_000, observed: 20_001 };
      const typed = new ShardHistoryError("bound", detail);
      let touched = false;
      const accessor = Object.defineProperty(new ShardHistoryError("bound"), "bound", {
        get() { touched = true; return detail; },
      });
      const nested = Object.defineProperty({ ...detail }, "kind", { get() { touched = true; return detail.kind; } });
      const inherited = Object.create(new Proxy({}, { getPrototypeOf() { throw Error("unreadable prototype"); } }));
      for (const error of [new Error(historyMessage), { code: "bound", bound: detail }, accessor, new ShardHistoryError("bound", nested),
        inherited, new ShardHistoryError("bound", Object.create(detail)),
        new Proxy(typed, {}), new ShardHistoryError("bound", new Proxy(detail, {})), new ShardHistoryError("bound"),
        ...["object-bytes", "graph-objects", "graph-bytes"].map(kind => new ShardHistoryError("bound", { ...detail, kind }))]) {
        await expect(previewRemotePurge({ ...port, history: async () => { throw error; } })).rejects.toThrow("coverage or policy unverified");
      }
      expect(touched).toBe(false);
    }
    const binding = `refs/heads/amem-purge/${plan.binding.predecessor.epoch}`;
    expect(await transport.readRef(binding)).toBeUndefined();
    expect(await transport.readRef(oldRef)).toBe(predecessor.commit);
    await expect(confirmRemotePurge(canonicalPurgeBytes(plan), { ...port, async publish() { throw Error("fixture pre-write error"); } }))
      .rejects.toThrow("read-back unavailable");
    expect(await transport.readRef(binding)).toBeUndefined();
    const confirmation = confirmRemotePurge(canonicalPurgeBytes(plan), {
      ...port, async publish(ref, artifact) {
        await transport.publish(ref, artifact);
        if (ref === binding && competitor) {
          // Reproduce a competing fast-forward after our successful creation and before our read-back.
          const child = git(["--git-dir", remote, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
            "commit-tree", artifact.tree, "-p", artifact.commit, "-m", "competing advance"]);
          git(["--git-dir", remote, "update-ref", ref, child, artifact.commit]);
        } else throw Error("uncertain successful successor push");
      },
    });
    if (competitor) await expect(confirmation).rejects.toThrow("ref changed");
    else expect(await confirmation).toEqual({ seal: plan.seal, bindingCommit: plan.bindingCommit });
    const successor = plan.binding.realms[0]!.successor;
    const wire = git(["--git-dir", remote, "grep", "-l", retained.id, successor]);
    expect(wire).toContain("rows/");
    expect(await transport.readRef(oldRef)).toBe(predecessor.commit);
    if (competitor) {
      expect(await transport.readRef(binding)).not.toBe(plan.bindingCommit);
      await expect(confirmRemotePurge(canonicalPurgeBytes(plan), port)).rejects.toThrow("ref changed");
    } else {
      expect(await transport.readRef(binding)).toBe(plan.bindingCommit);
      const published = git(["--git-dir", remote, "show", `${plan.bindingCommit}:announcement.json`]);
      expect(JSON.parse(published)).toEqual(plan.announcement);
      const body = git(["--git-dir", remote, "cat-file", "commit", successor]);
      expect(body).not.toMatch(/^parent /m);
      expect(await confirmRemotePurge(canonicalPurgeBytes(plan), port)).toEqual({ seal: plan.seal, bindingCommit: plan.bindingCommit });
    }
  } finally { fixture.close(); rmSync(root, { recursive: true, force: true }); }
}, 60_000);

const historyMessage = "Remote purge refused (published history exceeds the 20,000-row limit). Use the manual remote move in docs/purge.md.";

test("#1277 configured remote counts physical history across realms before any publication", async () => {
  const f = await placementActivationFixture(1, 0);
  try {
    const home = f.base;
    await activateSyncPlacement(f.options("apply"));
    const input = [...previewSyncPlacementSources(home).rows.values()].map(item => item.row);
    writeFileSync(join(home, "formats.json"), JSON.stringify([{ surface: "home", minReader: amemReaderVersion(), since: "2026-12-04" }]), { mode: 0o600 });
    await applyPurge(home, planPurge(home, { entryId: f.allowed }));
    const read = () => readFinishedRemotePurge(home), cut = read();
    const cache = join(home, "shard-sync-placement", "objects.git");
    mkdirSync(cache, { recursive: true, mode: 0o700 });
    inspectionGit(cache, "init", "--bare", "-q");
    inspectionGit(cache, "remote", "add", "origin", target.cloneUrl);
    const heads = new Map<string, string>();
    function tip(project: string, extra: boolean) {
      const note = input.find(row => row.op === "note" && row.project === project && row.id !== f.declined)!;
      const files = new Map<string, Buffer>();
      // Distinct packs avoid counting a repeated object twice. Each realm has one logical row.
      for (const count of [1800, 1700, 1600, 1500, 1400, 1300, 700, ...(extra ? [1] : [])]) {
        for (const [path, bytes] of encodeShardPacks(Array(count).fill(note))) files.set(path, bytes);
      }
      expect([...files.values()].reduce((n, bytes) => n + bytes.toString().split("\n").length - 1, 0)).toBe(extra ? 10_001 : 10_000);
      files.set("shard.json", canonicalPurgeBytes({ schema: PLACEMENT_DESCRIPTOR_SCHEMA, publicationFormat: PLACEMENT_FORMAT, scope: "project", key: project }));
      const root = compilePlacementGitObjects(files, null, 1);
      for (const item of root.objects) {
        const object = memoryGitSync(["--git-dir", cache, "hash-object", "-w", "-t", item.type, "--stdin"], { cwd: home, input: item.bytes, encoding: "utf8" });
        expect(object.stdout.trim()).toBe(item.oid);
      }
      return root.commit;
    }
    const ref = (project: string) => "refs/heads/amem/p/" + shardKeyHash(project);
    heads.set(ref(f.project), tip(f.project, false));
    heads.set(ref("placement-bulk-0"), tip("placement-bulk-0", false));
    const overflow = tip("placement-bulk-0", true);
    for (const name of readdirSync(cache, { recursive: true })) {
      const file = join(cache, String(name));
      chmodSync(file, lstatSync(file).isDirectory() ? 0o700 : 0o600);
    }
    let writes = 0;
    const options = { http: mockHttp(), transport: { ...purgeRemoteGit(cache, {}, true),
      async predecessorHeads() { return new Map(heads); },
      async publish() { writes++; throw Error("unexpected publication"); },
    } };
    const port = () => configuredRemotePurgePort(home, activationOwnRoot, env, read, options);
    const plan = await previewRemotePurge(port());
    expect(plan.binding.realms).toHaveLength(2);
    heads.set(ref("placement-bulk-0"), overflow);
    const before = [...heads];
    const error = await previewRemotePurge(port()).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(historyMessage);
    expect(remotePurgeRefusalForMarkedSession(error)?.message).toBe(historyMessage);
    expect(remotePurgeRefusalForMarkedSession(new Error(historyMessage))).toBeUndefined();
    await expect(confirmConfiguredRemotePurge(home, activationOwnRoot, env, canonicalPurgeBytes(plan), read, options)).rejects.toThrow(historyMessage);
    expect(writes).toBe(0);
    expect([...heads]).toEqual(before);
    expect(read()).toEqual(cut);
    expect(lstatSync(join(home, "purge-publication-block.json")).isFile()).toBe(true);
  } finally { f.close(); }
}, 120_000);

// The cut in the configured fixture leaves one project row. Exercise the same
// operation with 20,000 physical rows across two realms and one additional row.
async function atSourceWindow<T>(home: string, note: NoteEntry, inside: () => Promise<T>, ownedOverflow: () => Promise<void>, outside: () => Promise<void>) {
  const { id: _id, ...body } = note;
  const shared = { ...body, scope: "shared" as const };
  const project = join(home, "projects", shardKeyHash(note.project), "log", "window.jsonl");
  const user = join(home, "user", "log", "window.jsonl"), overflow = join(home, "user", "log", "overflow.jsonl");
  const line = canonicalJSON({ ...shared, id: entryId(shared) }) + "\n";
  const create = { flag: "wx", mode: 0o600 };
  try {
    writeFileSync(project, (canonicalJSON(note) + "\n").repeat(9999), create);
    writeFileSync(user, line.repeat(10_000), create);
    const result = await inside();
    const enter = locks.withPlacementActivationFences;
    const fence = spyOn(locks, "withPlacementActivationFences").mockImplementationOnce((root, dirs, work) => {
      writeFileSync(overflow, line, create);
      return enter(root, dirs, work);
    });
    try {
      await ownedOverflow();
      expect(fence).toHaveBeenCalledTimes(1);
    } finally { fence.mockRestore(); }
    await outside();
    return result;
  } finally {
    for (const file of [overflow, user, project]) rmSync(file, { force: true });
  }
}

const localRows = { bound: { kind: "rows", observed: 20_001, limit: 20_000 } };

test("configured publication and deletion verify the local cut and preserve only successor refs", async () => {
  const f = await placementActivationFixture();
  try {
    await activateSyncPlacement(f.options("apply"));
    const home = f.base, source = previewSyncPlacementSources(home);
    const row = [...source.rows.values()].find(item => item.row.id === f.allowed)!.row;
    const realm = { scope: "project", key: f.project } as const;
    const files = encodeShardPacks([row]);
    files.set("shard.json", canonicalPurgeBytes({ schema: PLACEMENT_DESCRIPTOR_SCHEMA, publicationFormat: PLACEMENT_FORMAT, ...realm }));
    const historical = compilePlacementGitObjects(files, null, 1);
    writeFileSync(join(home, "formats.json"), JSON.stringify(["home", "curated", "sync"].map(surface => ({
      surface, minReader: amemReaderVersion(), since: "2026-12-04",
    }))), { mode: 0o600 });
    await applyPurge(home, planPurge(home, { entryId: f.allowed }));
    const cacheParent = join(home, "shard-sync-placement"), cache = join(cacheParent, "objects.git"), scratchRemote = join(f.root, "remote.git");
    mkdirSync(cacheParent, { mode: 0o700 });
    const git = (args: string[], input?: Buffer) => {
      const result = memoryGitSync(args, { encoding: "utf8", input, cwd: f.root, timeout: 10_000 });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    git(["init", "--bare", cache]);
    git(["init", "--bare", scratchRemote]);
    git(["--git-dir", cache, "remote", "add", "origin", target.cloneUrl]);
    // Emulate the private cache permissions of the normal placement transport.
    const fs = await import("node:fs");
    fs.chmodSync(cache, 0o700);
    const oldRef = `refs/heads/amem/p/${shardKeyHash(f.project)}`;
    for (const repo of [cache, scratchRemote]) {
      for (const item of historical.objects) {
        expect(git(["--git-dir", repo, "hash-object", "-w", "-t", item.type, "--stdin"], item.bytes)).toBe(item.oid);
      }
      git(["--git-dir", repo, "update-ref", oldRef, historical.commit]);
    }
    for (const name of fs.readdirSync(cache, { recursive: true })) {
      const path = join(cache, String(name));
      fs.chmodSync(path, fs.lstatSync(path).isDirectory() ? 0o700 : 0o600);
    }
    const read = () => readFinishedRemotePurge(home);
    const options = { http: mockHttp(), transport: purgeRemoteGit(scratchRemote, {}, true) };
    const plan = await previewRemotePurge(configuredRemotePurgePort(home, activationOwnRoot, env, read, options));
    expect(plan.binding.predecessor.epoch).toBe(source.activeHead!);
    const survivor = [...source.rows.values()].find(item => item.row.id === f.declined)!.row as NoteEntry;
    const publish = () => confirmConfiguredRemotePurge(home, activationOwnRoot, env, canonicalPurgeBytes(plan), read, options);
    await atSourceWindow(home, survivor, async () => {
      expect(canonicalPurgeBytes(await previewRemotePurge(configuredRemotePurgePort(home, activationOwnRoot, env, read, options))))
        .toEqual(canonicalPurgeBytes(plan));
      expect((await publish()).bindingCommit).toBe(plan.bindingCommit);
    }, async () => {
      await expect(publish()).rejects.toThrow("lacks verified local cut");
    }, async () => {
      await expect(previewRemotePurge(configuredRemotePurgePort(home, activationOwnRoot, env, read, options)))
        .rejects.toThrow("lacks verified local cut");
      await expect(publish()).rejects.toMatchObject(localRows);
    });
    expect(await options.transport.readRef(oldRef)).toBe(historical.commit);
    expect(fs.existsSync(join(home, "purge-publication-block.json"))).toBe(true);
    const directory = join(realPath(f.root), "deletion-app");
    mkdirSync(directory, { mode: 0o700 });
    const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    const pem = join(directory, "key.pem"), descriptor = join(directory, "descriptor.json");
    writeFileSync(pem, key.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    writeFileSync(descriptor, JSON.stringify({ appId: 3, installationId: 4, pem }), { mode: 0o600 });
    const fakeToken = "ghs_fixture_token_for_deletion";
    let revoked = 0, minted = 0, writes = 0, badScope = false, expired = false, variation = "fail-before-push";
    const appHttp: DeletionAppHttp = async (url, init) => {
      const path = new URL(url).pathname;
      if (path.startsWith("/app")) {
        const jwt = init.headers.Authorization!.slice("Bearer ".length);
        const [header, payload, signature] = jwt.split(".");
        expect(JSON.parse(Buffer.from(header!, "base64url").toString()).alg).toBe("RS256");
        expect(JSON.parse(Buffer.from(payload!, "base64url").toString()).iss).toBe("3");
        expect(verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), createPublicKey(key), Buffer.from(signature!, "base64url"))).toBe(true);
        if (path === "/app") return { id: 3, public: false };
        if (path === "/app/installations/4") return { id: 4, app_id: 3, suspended_at: null, repository_selection: "selected",
          permissions: { contents: "write", metadata: "read" }, events: [] };
        if (path === "/app/installations/4/access_tokens") {
          minted++;
          expect(init.method).toBe("POST");
          expect(JSON.parse(init.body!)).toEqual({ repository_ids: [10], permissions: { contents: "write" } });
          return { token: fakeToken, expires_at: new Date(Date.now() + (expired ? -1000 : 3600_000)).toISOString(), permissions: { contents: "write" } };
        }
      }
      expect(init.headers.Authorization).toBe(`Bearer ${fakeToken}`);
      if (path === "/installation/repositories") return { total_count: badScope ? 2 : 1,
        repositories: [{ id: 10, private: true, full_name: "fixture/disposable" }] };
      if (path === "/installation/token") { expect(init.method).toBe("DELETE"); revoked++; return; }
      throw new Error("unexpected fixture App endpoint");
    };
    const deleteOptions = { ...options, env, appHttp, async deleteHeads(url: string, token: string, heads: readonly { ref: string; oid: string }[]) {
      writes++;
      expect(url).toBe(target.cloneUrl);
      expect(token).toBe(fakeToken);
      expect(heads).toEqual([{ ref: oldRef, oid: historical.commit }]);
      if (variation === "fail-before-push") throw new Error(fakeToken);
      if (variation === "race") git(["--git-dir", scratchRemote, "update-ref", oldRef, plan.binding.realms[0]!.successor]);
      await deleteExactPurgeHeads(scratchRemote, token, heads, true);
      throw new Error(fakeToken); // Lost acknowledgement. Only read-back verifies the deletion.
    } };
    expect(readPurgeDeletionDescriptor(descriptor, home).installationId).toBe(4);
    const wrongDescriptor = join(directory, "wrong.json");
    writeFileSync(wrongDescriptor, JSON.stringify({ appId: 99, installationId: 4, pem }), { mode: 0o600 });
    await expect(previewPredecessorDeletion(home, wrongDescriptor, deleteOptions)).rejects.toThrow("fence mismatch");
    fs.symlinkSync(descriptor, join(directory, "linked.json"));
    expect(() => readPurgeDeletionDescriptor(join(directory, "linked.json"), home)).toThrow("descriptor or key");
    fs.chmodSync(descriptor, 0o644);
    expect(() => readPurgeDeletionDescriptor(descriptor, home)).toThrow("descriptor or key");
    fs.chmodSync(descriptor, 0o600);
    const machine = join(home, "user", "machine.json");
    let changed = false;
    await expect(previewPredecessorDeletion(home, descriptor, { ...deleteOptions, http: async (...args) => {
      if (!changed) { changed = true; writeFileSync(machine, fs.readFileSync(machine)); }
      return options.http(...args);
    } })).rejects.toThrow("source bindings changed");
    const deletion = await previewPredecessorDeletion(home, descriptor, deleteOptions);
    const bytes = canonicalPurgeBytes(deletion);
    expect(decodeRemoteDeletionPlan(bytes)).toEqual(deletion);
    expect(() => decodeRemoteDeletionPlan(canonicalPurgeBytes({ ...deletion, pem }))).toThrow("saved plan invalid");
    expect(minted).toBe(0);
    expect(writes).toBe(0);
    expect(deletion.bindingCommit).toBe(plan.bindingCommit);
    const confirm = () => confirmPredecessorDeletion(home, bytes, descriptor, deleteOptions);
    const successorRef = `refs/heads/amem-next/${plan.binding.successor.generation}/p/${plan.binding.realms[0]!.realm}`;
    const successor = plan.binding.realms[0]!.successor;
    git(["--git-dir", scratchRemote, "update-ref", successorRef, historical.commit, successor]);
    await expect(confirm()).rejects.toThrow("successor heads could not be verified");
    git(["--git-dir", scratchRemote, "update-ref", successorRef, successor, historical.commit]);
    expect(minted).toBe(0);
    badScope = true;
    await expect(confirm()).rejects.toThrow("token scope could not be verified");
    badScope = false;
    expired = true;
    await expect(confirm()).rejects.toThrow("token scope could not be verified");
    expired = false;
    expect(revoked).toBe(2);
    expect(writes).toBe(0);
    await expect(confirm()).rejects.toThrow("outcome needs read-back");
    expect(revoked).toBe(3);
    expect(await options.transport.readRef(oldRef)).toBe(historical.commit);
    variation = "race";
    await expect(confirm()).rejects.toThrow("predecessor heads changed");
    expect(await options.transport.readRef(oldRef)).toBe(successor);
    expect(revoked).toBe(4);
    git(["--git-dir", scratchRemote, "update-ref", oldRef, historical.commit, successor]);
    variation = "lost-ack";
    const result = await atSourceWindow(home, survivor, async () => {
      expect(canonicalPurgeBytes(await previewPredecessorDeletion(home, descriptor, deleteOptions))).toEqual(bytes);
      return confirm();
    }, async () => {
      await expect(confirm()).rejects.toMatchObject(localRows);
    }, async () => {
      await expect(previewPredecessorDeletion(home, descriptor, deleteOptions)).rejects.toMatchObject(localRows);
      await expect(confirm()).rejects.toMatchObject(localRows);
      await expect(previewPredecessorDeletion(home, join(directory, "linked.json"), deleteOptions)).rejects.toThrow("descriptor or key");
      await expect(confirmPredecessorDeletion(home, new Uint8Array(), join(directory, "linked.json"), deleteOptions)).rejects.toThrow("saved plan");
    });
    expect(result).toMatchObject({ bindingCommit: plan.bindingCommit, predecessorRefsAbsent: 1, next: "Rotate or revoke the leaked credential." });
    expect(JSON.stringify(result)).not.toContain(fakeToken);
    expect(await options.transport.readRef(oldRef)).toBeUndefined();
    expect(await options.transport.readRef(successorRef)).toBe(successor);
    expect(await confirm()).toEqual(result);
    expect(writes).toBe(3);
    expect(revoked).toBe(5);
    const readFirst = () => readConfiguredPendingPurge(home, env, options);
    const firstRebind = await previewConfiguredSuccessorRebind(home, activationOwnRoot, readFirst);
    await confirmConfiguredSuccessorRebind(home, activationOwnRoot, canonicalPurgeBytes(firstRebind), readFirst);
    const store = openShardStore({ memoryDir: home, project: f.project });
    let nextId: string;
    try { nextId = store.note(inspectionNote("second disposable purge target", f.project)); }
    finally { store.close(); }
    const nextRow = [...previewSyncPlacementSources(home).rows.values()].find(item => item.row.id === nextId)!.row;
    const nextFiles = encodeShardPacks([nextRow]);
    nextFiles.set("shard.json", canonicalPurgeBytes({ schema: PLACEMENT_DESCRIPTOR_SCHEMA, publicationFormat: PLACEMENT_FORMAT, ...realm }));
    const advanced = compilePlacementGitObjects(nextFiles, successor, 2);
    for (const repo of [cache, scratchRemote]) {
      for (const item of [...compilePlacementGitObjects(new Map([["shard.json", nextFiles.get("shard.json")!]]), null, 0).objects, ...advanced.objects])
        expect(git(["--git-dir", repo, "hash-object", "-w", "-t", item.type, "--stdin"], item.bytes)).toBe(item.oid);
      git(["--git-dir", repo, "update-ref", successorRef, advanced.commit]);
    }
    for (const name of fs.readdirSync(cache, { recursive: true })) {
      const path = join(cache, String(name));
      fs.chmodSync(path, fs.lstatSync(path).isDirectory() ? 0o700 : 0o600);
    }
    await applyPurge(home, planPurge(home, { entryId: nextId }));
    await expect(previewRemotePurge(configuredRemotePurgePort(home, activationOwnRoot, env, read, options))).rejects.toThrow("fence mismatch");
    const qualified = { ...options, http: mockHttp(false, firstRebind.successorGeneration) };
    const second = await previewRemotePurge(configuredRemotePurgePort(home, activationOwnRoot, env, read, qualified));
    expect(second.binding).toMatchObject({ parent: { bindingCommit: plan.bindingCommit, predecessorEpoch: plan.binding.predecessor.epoch } });
    expect(second.binding.realms[0]?.predecessor).toBe(advanced.commit);
    const over = { ...configuredRemotePurgePort(home, activationOwnRoot, env, read, qualified),
      history: async () => { throw new ShardHistoryError("bound", { kind: "history-rows", limit: 20_000, observed: 20_001 }); } };
    await expect(previewRemotePurge(over)).rejects.toThrow(historyMessage);
    await expect(confirmRemotePurge(canonicalPurgeBytes(second), over)).rejects.toThrow(historyMessage);
    expect(await options.transport.readRef(`refs/heads/amem-purge/${second.binding.predecessor.epoch}`)).toBeUndefined();
    await confirmConfiguredRemotePurge(home, activationOwnRoot, env, canonicalPurgeBytes(second), read, qualified);
    const secondDelete = { ...qualified, env, appHttp, async deleteHeads(_url: string, token: string,
      heads: readonly { ref: string; oid: string }[]) {
      expect(heads).toEqual([{ ref: successorRef, oid: advanced.commit }]);
      await deleteExactPurgeHeads(scratchRemote, token, heads, true, firstRebind.successorGeneration);
    } };
    const secondDeletion = await previewPredecessorDeletion(home, descriptor, secondDelete);
    const parentRef = `refs/heads/amem-purge/${plan.binding.predecessor.epoch}`;
    git(["--git-dir", scratchRemote, "update-ref", "-d", parentRef, plan.bindingCommit]);
    await expect(confirmPredecessorDeletion(home, canonicalPurgeBytes(secondDeletion), descriptor, secondDelete)).rejects.toThrow(/binding|proof/);
    expect(await options.transport.readRef(successorRef)).toBe(advanced.commit);
    git(["--git-dir", scratchRemote, "update-ref", parentRef, plan.bindingCommit]);
    await confirmPredecessorDeletion(home, canonicalPurgeBytes(secondDeletion), descriptor, secondDelete);
    expect(await options.transport.readRef(successorRef)).toBeUndefined();
    expect(await options.transport.readRef(`refs/heads/amem-next/${second.binding.successor.generation}/p/${second.binding.realms[0]!.realm}`))
      .toBe(second.binding.realms[0]!.successor);
    const readSecond = () => readConfiguredPendingPurge(home, env, qualified);
    const secondRebind = await previewConfiguredSuccessorRebind(home, activationOwnRoot, readSecond);
    await confirmConfiguredSuccessorRebind(home, activationOwnRoot, canonicalPurgeBytes(secondRebind), readSecond);
    const thirdStore = openShardStore({ memoryDir: home, project: f.project });
    let thirdId: string;
    try { thirdId = thirdStore.note(inspectionNote("third disposable purge target", f.project)); }
    finally { thirdStore.close(); }
    await applyPurge(home, planPurge(home, { entryId: thirdId }));
    const missingEarlier = { ...qualified, http: mockHttp(false, secondRebind.successorGeneration) };
    await expect(previewRemotePurge(configuredRemotePurgePort(home, activationOwnRoot, env, read, missingEarlier)))
      .rejects.toThrow("earlier retired namespace fence unverified");
    const complete = { ...qualified, http: mockHttp(false, secondRebind.successorGeneration, firstRebind.successorGeneration) };
    expect((await previewRemotePurge(configuredRemotePurgePort(home, activationOwnRoot, env, read, complete))).binding)
      .toMatchObject({ parent: { bindingCommit: second.bindingCommit } });



  } finally { f.close(); }
}, 120_000);

test("atomic leased deletion leaves the whole predecessor set when one lease is stale", async () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-delete-cas-")));
  try {
    const remote = join(root, "remote.git");
    const git = (args: string[], input?: Buffer) => {
      const result = memoryGitSync(args, { cwd: root, encoding: "utf8", input });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    git(["init", "--bare", remote]);
    const refs = ["refs/heads/amem/u", "refs/heads/amem/p/0123456789abcdef"];
    const make = (second: number) => {
      const artifact = compilePlacementGitObjects(new Map([["shard.json", canonicalPurgeBytes({ schema: PLACEMENT_DESCRIPTOR_SCHEMA, publicationFormat: PLACEMENT_FORMAT, scope: "user" })]]), null, second);
      for (const item of artifact.objects) git(["--git-dir", remote, "hash-object", "-w", "-t", item.type, "--stdin"], item.bytes);
      return artifact.commit;
    };
    const original = make(1), replacement = make(2), transport = purgeRemoteGit(remote, {}, true);
    git(["--git-dir", remote, "update-ref", refs[0]!, original]);
    git(["--git-dir", remote, "update-ref", refs[1]!, replacement]);
    const token = "ghs_fixture_token_for_deletion";
    await expect(deleteExactPurgeHeads(remote, token, refs.map(ref => ({ ref, oid: original })), true)).rejects.toThrow("Git transport");
    expect(await transport.predecessorHeads()).toEqual(new Map([[refs[0]!, original], [refs[1]!, replacement]]));
    await deleteExactPurgeHeads(remote, token, [{ ref: refs[0]!, oid: original }, { ref: refs[1]!, oid: replacement }], true);
    expect(await transport.predecessorHeads()).toEqual(new Map());
  } finally { rmSync(root, { recursive: true, force: true }); }
});
