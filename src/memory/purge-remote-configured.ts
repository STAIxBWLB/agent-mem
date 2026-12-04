import { readSuccessorRebind, type SuccessorRebindPlan } from "./purge-rebind.ts";
import { createHash } from "node:crypto";
import { remotePurgeRefusal } from "./purge-remote-refusal.ts";
import { join } from "node:path";
import { canonicalJSON, hashJSON } from "./generation.ts";
import { realPath, memoryGitEnv, memoryGitSync } from "./platform.ts";
import { githubPurgeTarget, fetchRemotePurgeHttp, readPurgeRepositoryIdentity, type RemotePurgeHttp } from "./purge-remote-fence.ts";
import { ordinaryPurgeGitEnv, purgeRemoteGit } from "./purge-remote-git.ts";
import type { RemotePurgePort, RemotePurgeSource } from "./purge-remote.ts";
import { placementCacheConfigStamp, placementCacheRootStamp, placementCacheTreePrivate, validatePlacementCacheConfig } from "./sync-placement-cache.ts";
import { captureInspectionJournal, PlacementInspectionObjects } from "./sync-placement-inspection-evidence.ts";
import { shardSyncRef, type ShardSyncRealm } from "./shard-sync-format.ts";
import { decodePlacementDescriptor } from "./sync-placement-format.ts";
import { readPlacementRuntimeMarkers } from "./sync-placement-guard.ts";
import { readActivePlacementBinding } from "./sync-placement-active.ts";
import { previewOwnedSyncPlacementSources, previewSyncPlacementSources } from "./sync-placement-capture.ts";
import { outboundPolicyEvaluator } from "./sync-screen.ts";
import { withPlacementActivationFences } from "./sync-placement-activation-locks.ts";
import type { PlacementActivationOwner } from "./sync-placement-activation-proof.ts";
import { confirmRemotePurge, type VerifiedPurgePredecessor } from "./purge-remote.ts";
import { MAX_ANNOUNCEMENTS, readPurgeAnnouncementObject, purgeSuccessorRef } from "./purge-peer.ts";
import { qualifiedPurgeEnabled, type PurgeRemoteBinding } from "./purge-remote-format.ts";
import { parsePublicPruneGitTree } from "./shard-sync-graph.ts";
import { ShardHistoryAuditor } from "./shard-sync-history.ts";
import { activePlacementWriterContext } from "../sync-placement-writer-context.ts";

const unavailable = (): never => {
  throw remotePurgeRefusal("local proof unavailable");
};

function requireCredential(env: NodeJS.ProcessEnv): void {
  if (!env.GH_TOKEN?.trim() && !env.GITHUB_TOKEN?.trim()) {
    throw remotePurgeRefusal("token absent");
  }
}

export type FinishedRemotePurgeLocal = Pick<RemotePurgeSource, "localReceipt" | "predecessor" | "successor" | "removed">;

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

const qualifiedUnavailable = (): never => {
  throw remotePurgeRefusal("qualified predecessor proof");
};

function rawObject(home: string, dir: string, oid: string, type: "commit" | "tree" | "blob", max: number, state: { bytes: number; objects: number }): Buffer {
  if (!/^[a-f0-9]{40}$/.test(oid)) return qualifiedUnavailable();
  const result = memoryGitSync(["--no-replace-objects", "--git-dir", dir, "cat-file", type, oid], {
    cwd: home, env: memoryGitEnv({}, { repositoryIsolation: true, readOnlyDiagnostic: true }),
    encoding: "buffer", timeout: 10000, maxBuffer: max,
  });
  const bytes = result.stdout;
  if (result.status !== 0 || bytes.length > max || ++state.objects > 20_000 || (state.bytes += bytes.length) > 80 * 1024 * 1024
    || createHash("sha1").update(`${type} ${bytes.length}\0`).update(bytes).digest("hex") !== oid) return qualifiedUnavailable();
  return bytes;
}

async function readParentBinding(home: string, dir: string, ref: string, commit: string, state: { bytes: number; objects: number }) {
  const object = (oid: string, type: "commit" | "tree" | "blob", max: number) => rawObject(home, dir, oid, type, max, state);
  const raw = object(commit, "commit", 65536), treeMatch = /^tree ([a-f0-9]{40})$/m.exec(raw.toString("ascii"));
  if (!treeMatch) return qualifiedUnavailable();
  const entries = parsePublicPruneGitTree(object(treeMatch[1]!, "tree", 1024 * 1024));
  const announcement = entries.get("announcement.json"), binding = entries.get("binding.json");
  if (!announcement || !binding || announcement.mode !== "100644" || binding.mode !== "100644" || entries.size !== 2)
    return qualifiedUnavailable();
  const result = await readPurgeAnnouncementObject(ref, commit, { payload: async () => ({
    announcement: object(announcement.oid, "blob", 65536), binding: object(binding.oid, "blob", 65536),
  }) });
  if (!result) return qualifiedUnavailable();
  return result;
}

async function verifyPublishedRealm(home: string, dir: string, generation: string,
  realmId: string, root: string | undefined, pin: string | undefined, tip: string, state: { bytes: number; objects: number }): Promise<void> {
  const object = (oid: string, type: "commit" | "tree" | "blob") => rawObject(home, dir, oid, type, type === "commit" ? 65536 : 16 * 1024 * 1024, state);
  const git = async (args: string[]) => {
    const result = memoryGitSync(["--no-replace-objects", "--git-dir", dir, ...args], {
      cwd: home, env: memoryGitEnv({}, { repositoryIsolation: true, readOnlyDiagnostic: true }),
      encoding: "utf8", timeout: 10000, maxBuffer: 8 * 1024 * 1024,
    });
    if (result.status !== 0) return qualifiedUnavailable();
    return result.stdout.trim();
  };
  const commit = object(tip, "commit"), treeMatch = /^tree ([a-f0-9]{40})$/m.exec(commit.toString("ascii"));
  if (!treeMatch) return qualifiedUnavailable();
  const entries = parsePublicPruneGitTree(object(treeMatch[1]!, "tree"));
  const descriptorEntry = entries.get("shard.json");
  if (!descriptorEntry || descriptorEntry.mode !== "100644") return qualifiedUnavailable();
  const descriptor = decodePlacementDescriptor(object(descriptorEntry.oid, "blob"));
  const realm: ShardSyncRealm = descriptor.scope === "user" ? { scope: "user" } : { scope: "project", key: descriptor.key };
  const id = realm.scope === "user" ? "user" : createHash("sha256").update(realm.key).digest("hex");
  if (id !== realmId) return qualifiedUnavailable();
  const auditor = new ShardHistoryAuditor({ realm, generation, placement: true, publicPrune: true, git,
    blob: async oid => object(oid, "blob"), object: async (oid, type) => object(oid, type) });
  const history = await auditor.history(tip);
  if (history.version !== "v3" || history.manifests.size
    || root && pin && root !== pin && !await auditor.verifiedAncestor(root, pin)
    || pin && tip !== pin && !await auditor.verifiedAncestor(pin, tip)) return qualifiedUnavailable();
}

export async function verifyReboundPredecessor(home: string, finished: FinishedRemotePurgeLocal, remote: string,
  advertisement: ReadonlyMap<string, string>, transport: ReturnType<typeof purgeRemoteGit>, allowDeleted = false): Promise<VerifiedPurgePredecessor | undefined> {
  const record = readSuccessorRebind(home, finished.predecessor.epoch);
  if (!record) return;
  if (record.localEpoch !== finished.predecessor.epoch || record.localGeneration !== finished.predecessor.generation
    || record.remote !== digest(remote)) return qualifiedUnavailable();
  const announcements = [...advertisement].filter(([ref]) => ref.startsWith("refs/heads/amem-purge/"));
  if (announcements.length > MAX_ANNOUNCEMENTS) return qualifiedUnavailable();
  const matches = announcements.filter(([, oid]) => oid === record.bindingCommit);
  if (matches.length !== 1) return qualifiedUnavailable();
  const [ref] = matches[0]!;
  const prefix = `refs/heads/amem-next/${record.successorGeneration}/`;
  const advertised = [...advertisement].filter(([name]) => name.startsWith(prefix));
  if (advertised.length > 256 || advertised.some(([, tip]) => !/^[a-f0-9]{40}$/.test(tip))) return qualifiedUnavailable();
  return transport.fetchPeerObjects([...new Set([...announcements, ...advertised].map(([, tip]) => tip))], async dir => {
    const state = { bytes: 0, objects: 0 };
    const parent = await readParentBinding(home, dir, ref, record.bindingCommit, state), binding = parent.binding;
    if (binding.repository !== record.repository || binding.announcement !== record.announcement
      || binding.successor.generation !== record.successorGeneration || binding.successor.epoch !== record.successorEpoch)
      return qualifiedUnavailable();
    const retiredGenerations: string[] = [], seenGenerations = new Set([binding.successor.generation]);
    let ancestor = binding;
    while ("parent" in ancestor) {
      const { bindingCommit, predecessorEpoch } = ancestor.parent;
      const parentRef = `refs/heads/amem-purge/${predecessorEpoch}`;
      if (advertisement.get(parentRef) !== bindingCommit || retiredGenerations.length + 1 >= MAX_ANNOUNCEMENTS)
        return qualifiedUnavailable();
      ancestor = (await readParentBinding(home, dir, parentRef, bindingCommit, state)).binding;
      if (ancestor.repository !== record.repository || seenGenerations.has(ancestor.successor.generation)) return qualifiedUnavailable();
      seenGenerations.add(ancestor.successor.generation);
      retiredGenerations.push(ancestor.successor.generation);
    }
    const parentEpoch = /^refs\/heads\/amem-purge\/([a-f0-9]{64})$/.exec(ref)?.[1];
    if (!parentEpoch) return qualifiedUnavailable();
    const pins = new Map(record.heads.map(head => [head.realm, head.oid]));
    const roots = new Map(binding.realms.map(realm => [realm.realm, realm.successor]));
    if (pins.size !== record.heads.length || roots.size !== binding.realms.length
      || pins.size !== roots.size || [...roots.keys()].some(realm => !pins.has(realm))) return qualifiedUnavailable();
    const livePins = record.heads.filter(head => advertisement.has(purgeSuccessorRef(record.successorGeneration, head.realm)));
    if (allowDeleted && livePins.length !== 0 && livePins.length !== record.heads.length) return qualifiedUnavailable();
    if ((!allowDeleted || livePins.length) && !advertised.length) return qualifiedUnavailable();
    const seen = new Set<string>();
    for (const [ref, tip] of advertised) {
      const suffix = ref.slice(prefix.length);
      const realm = suffix === "u" ? "user" : /^p\/([a-f0-9]{64})$/.exec(suffix)?.[1];
      if (!realm || seen.has(realm) || !/^[a-f0-9]{40}$/.test(tip)) return qualifiedUnavailable();
      seen.add(realm);
      await verifyPublishedRealm(home, dir, record.successorGeneration, realm, roots.get(realm), pins.get(realm), tip, state);
    }
    if ((!allowDeleted || livePins.length) && [...roots.keys()].some(realm => !seen.has(realm))) return qualifiedUnavailable();
    if (allowDeleted && livePins.length === 0 && advertised.length !== 0) return qualifiedUnavailable();
    return { generation: record.successorGeneration, bindingCommit: record.bindingCommit,
      predecessorEpoch: parentEpoch, binding, record, retiredGenerations };
  });
}

/** Uses the ordinary retained Git cache as read-only evidence. Uncached history is unreached. */
export function configuredRemotePurgePort(homeInput: string, ownRoot: string, env: NodeJS.ProcessEnv,
  readFinished: () => FinishedRemotePurgeLocal, options: { http?: RemotePurgeHttp; owner?: PlacementActivationOwner;
    transport?: ReturnType<typeof purgeRemoteGit>; capability?: symbol } = {}): RemotePurgePort {
  const { http = fetchRemotePurgeHttp, owner } = options;
  const home = realPath(homeInput);
  const finished = readFinished();
  const anyRebind = readSuccessorRebind(home);
  const rebound = readSuccessorRebind(home, finished.predecessor.epoch);
  if (anyRebind && !rebound) return qualifiedUnavailable();
  if (rebound && !qualifiedPurgeEnabled(options.capability)) throw remotePurgeRefusal("qualified purge disabled");
  requireCredential(env);
  const cache = join(home, "shard-sync-placement", "objects.git"), gitEnv = ordinaryPurgeGitEnv(env);
  const rootStamp = placementCacheRootStamp(home), configStamp = placementCacheConfigStamp(cache);
  const checkCache = () => {
    if (rootStamp !== placementCacheRootStamp(home) || configStamp !== placementCacheConfigStamp(cache)) return unavailable();
  };
  if (!placementCacheTreePrivate(cache)) return unavailable();
  const result = memoryGitSync(["--git-dir", cache, "config", "--local", "--no-includes", "--null", "--list"], {
    cwd: home, env: memoryGitEnv(gitEnv, { repositoryIsolation: true, readOnlyDiagnostic: true }),
    encoding: "utf8", timeout: 10000, maxBuffer: 65536,
  });
  checkCache();
  if (result.status !== 0) return unavailable();
  const config = validatePlacementCacheConfig(result.stdout), remote = config.get("remote.origin.url");
  if (!remote || config.get("core.bare") !== "true"
    || config.has("remote.origin.pushurl") && config.get("remote.origin.pushurl") !== remote) return unavailable();
  githubPurgeTarget(remote);
  const git = options.transport ?? purgeRemoteGit(remote, gitEnv), cached = new PlacementInspectionObjects(home, checkCache, gitEnv);
  const approved = finished;
  const old = captureInspectionJournal(home, approved.predecessor.epoch);
  if (old.journal.epoch.generation !== approved.predecessor.generation) return unavailable();
  const retained = new Map<string, Set<string>>();
  for (const publication of rebound ? [] : old.publications.values()) {
    const completion = publication.facts.find(fact => fact.phase === "completed");
    if (completion?.phase !== "completed" || completion.outcome !== "committed") return unavailable();
    if (publication.bundle.root.remoteHash !== cached.remoteHash) return unavailable();
    for (const target of publication.bundle.root.targets) {
      const tip = target.commit ?? target.expectedRemoteHead;
      if (!tip) continue;
      const heads = retained.get(target.refHash) ?? new Set<string>();
      heads.add(tip); retained.set(target.refHash, heads);
    }
  }
  const refHash = (ref: string) => createHash("sha256").update(ref).digest("hex");
  const source = () => {
    try {
      const evidence = readFinished(), source = owner ? previewOwnedSyncPlacementSources(home, owner) : previewSyncPlacementSources(home);
      const markers = readPlacementRuntimeMarkers(home), active = readActivePlacementBinding(home, markers.profile, markers.shards);
      if (!active || active.profile.placementHead !== evidence.successor.epoch || active.epoch.generation !== evidence.successor.generation) return unavailable();
      const writer = activePlacementWriterContext(home, ownRoot), writerProof = hashJSON(writer.measurement.writers);
      const binding = canonicalJSON(evidence), permits = outboundPolicyEvaluator(home);
      return { ...evidence, realms: [], writerProof, policy: source.base.policyHash,
        permits: row => permits(row as unknown as Record<string, unknown>).ok,
        assertCurrent() {
          checkCache(); source.assertSourcesUnchanged(); cached.assertCurrent(); old.assertCurrent();
          writer.attest();
          if (canonicalJSON(readFinished()) !== binding) return unavailable();
        },
      } satisfies RemotePurgeSource;
    } catch { return unavailable(); }
  };
  return { remote, env, http, ...git, qualifiedCapability: options.capability,
    async predecessorNamespace() {
      if (!rebound) return;
      if (await readPurgeRepositoryIdentity(githubPurgeTarget(remote), env, http) !== rebound.repository) return qualifiedUnavailable();
      return verifyReboundPredecessor(home, readFinished(), remote, await git.peerAdvertisement(), git);
    },
    source,
    async predecessorHeads(generation?: string) {
      const heads = await git.predecessorHeads(generation), advertised = new Set([...heads.keys()].map(refHash));
      if ([...retained.keys()].some(ref => !advertised.has(ref))) return unavailable();
      return heads;
    },
    resolveRealm(_ref, head) {
      try {
        const tree = cached.object(cached.tree(head), "tree", 1024 * 1024);
        const entry = parsePublicPruneGitTree(tree).get("shard.json");
        if (!entry || entry.mode !== "100644") return unavailable();
        const descriptor = decodePlacementDescriptor(cached.object(entry.oid, "blob", 65536));
        return descriptor.scope === "user" ? { scope: "user" } : { scope: "project", key: descriptor.key };
      } catch { return unavailable(); }
    },
    async history(realm, head, generation) {
      const auditor = cached.auditor(realm, generation), history = await auditor.history(head);
      for (const recorded of retained.get(refHash(shardSyncRef(realm))) ?? []) {
        if (recorded !== head && !await auditor.verifiedAncestor(recorded, head)) return unavailable();
      }
      return history;
    },
  };
}


export async function confirmConfiguredRemotePurge(home: string, ownRoot: string, env: NodeJS.ProcessEnv,
  bytes: Uint8Array, readFinished: () => FinishedRemotePurgeLocal,
  options: { http?: RemotePurgeHttp; transport?: ReturnType<typeof purgeRemoteGit> } = {}) {
  requireCredential(env);
  const physical = realPath(home), source = previewSyncPlacementSources(physical);
  return withPlacementActivationFences(physical, source.directories, async (_mutation, owner) => {
    const port = configuredRemotePurgePort(physical, ownRoot, env, readFinished, { ...options, owner });
    return confirmRemotePurge(bytes, port);
  });
}
