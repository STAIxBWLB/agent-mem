import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { githubPurgeTarget, verifyRemotePurgeFence, type RemotePurgeHttp } from "../src/memory/purge-remote-fence.ts";
import { canonicalPurgeBytes, decodePurgeAnnouncement } from "../src/memory/purge-remote-format.ts";
import { ordinaryPurgeGitEnv, purgeRemoteGit } from "../src/memory/purge-remote-git.ts";
import { confirmRemotePurge, previewRemotePurge, type RemotePurgePort } from "../src/memory/purge-remote.ts";
import { hashJSON } from "../src/memory/generation.ts";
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

const target = githubPurgeTarget("https://github.com/fixture/disposable.git");
const env = { GH_TOKEN: "fixture-rest-token", GITHUB_TOKEN: "lower-priority-fixture" };
const conditions = { ref_name: { include: ["refs/heads/amem/u", "refs/heads/amem/p/**/*"], exclude: [] } };
function mockHttp(omitBypass = false): RemotePurgeHttp {
  return async (url, headers) => {
    expect(headers.Authorization).toBe("Bearer fixture-rest-token");
    const path = new URL(url).pathname, prefix = "/repos/fixture/disposable";
    if (path === prefix) return { id: 10, full_name: "fixture/disposable", private: true, visibility: "private" };
    const active = { target: "branch", enforcement: "active", source_type: "Repository" };
    if (path === prefix + "/rulesets") return [{ ...active, id: 1 }, { ...active, id: 2 }];
    if (path === prefix + "/rulesets/1") return { ...active, id: 1, conditions,
      ...(omitBypass ? {} : { bypass_actors: [] }), rules: [{ type: "creation" }, { type: "update" }] };
    if (path === prefix + "/rulesets/2") return { ...active, id: 2, conditions,
      bypass_actors: [{ actor_type: "Integration", actor_id: 3, bypass_mode: "always" }], rules: [{ type: "deletion" }] };
    if (path.startsWith(prefix + "/rules/branches/")) return [
      { type: "creation", ruleset_id: 1 }, { type: "update", ruleset_id: 1 }, { type: "deletion", ruleset_id: 2 },
    ];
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
}, 30_000);

test("configured S1 verifies a completed local cut and leaves ordinary publication blocked", async () => {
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
    expect((await confirmConfiguredRemotePurge(home, activationOwnRoot, env, canonicalPurgeBytes(plan), read, options)).bindingCommit)
      .toBe(plan.bindingCommit);
    expect(await options.transport.readRef(oldRef)).toBe(historical.commit);
    expect(fs.existsSync(join(home, "purge-publication-block.json"))).toBe(true);
  } finally { f.close(); }
}, 30_000);
