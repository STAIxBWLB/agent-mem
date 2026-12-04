import { join } from "node:path";
import { canonicalJSON, hashJSON } from "./generation.ts";
import { realPath, memoryGitEnv, memoryGitSync } from "./platform.ts";
import { githubPurgeTarget, fetchRemotePurgeHttp, type RemotePurgeHttp } from "./purge-remote-fence.ts";
import { ordinaryPurgeGitEnv, purgeRemoteGit } from "./purge-remote-git.ts";
import type { RemotePurgePort, RemotePurgeSource } from "./purge-remote.ts";
import { placementCacheConfigStamp, placementCacheRootStamp, placementCacheTreePrivate, validatePlacementCacheConfig } from "./sync-placement-cache.ts";
import { PlacementInspectionObjects } from "./sync-placement-inspection-evidence.ts";
import { parsePublicPruneGitTree } from "./shard-sync-graph.ts";
import { decodePlacementDescriptor } from "./sync-placement-format.ts";
import { readPlacementRuntimeMarkers } from "./sync-placement-guard.ts";
import { readActivePlacementBinding } from "./sync-placement-active.ts";
import { previewOwnedSyncPlacementSources, previewSyncPlacementSources } from "./sync-placement-capture.ts";
import { outboundPolicyEvaluator } from "./sync-screen.ts";
import { withPlacementActivationFences } from "./sync-placement-activation-locks.ts";
import type { PlacementActivationOwner } from "./sync-placement-activation-proof.ts";
import { confirmRemotePurge } from "./purge-remote.ts";
import { activePlacementWriterContext } from "../sync-placement-writer-context.ts";

const unavailable = (): never => {
  throw new Error("Remote purge lacks verified local cut or retained predecessor evidence; use amem doctor and review the manual move in docs/purge.md.");
};

export type FinishedRemotePurgeLocal = Pick<RemotePurgeSource, "localReceipt" | "predecessor" | "successor" | "removed">;

/** Uses the ordinary retained Git cache as read-only evidence. Uncached history is unreached. */
export function configuredRemotePurgePort(homeInput: string, ownRoot: string, env: NodeJS.ProcessEnv,
  readFinished: () => FinishedRemotePurgeLocal, http: RemotePurgeHttp = fetchRemotePurgeHttp, owner?: PlacementActivationOwner): RemotePurgePort {
  if (!env.GH_TOKEN?.trim() && !env.GITHUB_TOKEN?.trim()) {
    throw new Error("Remote purge refused (token absent); run amem purge remote with a repository administration token, for example GH_TOKEN=$(gh auth token).");
  }
  const home = realPath(homeInput), cache = join(home, "shard-sync-placement", "objects.git"), gitEnv = ordinaryPurgeGitEnv(env);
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
  const git = purgeRemoteGit(remote, gitEnv), cached = new PlacementInspectionObjects(home, checkCache, gitEnv);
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
          checkCache(); source.assertSourcesUnchanged(); cached.assertCurrent();
          writer.attest();
          if (canonicalJSON(readFinished()) !== binding) return unavailable();
        },
      } satisfies RemotePurgeSource;
    } catch { return unavailable(); }
  };
  return { remote, env, http, ...git, source,
    resolveRealm(_ref, head) {
      try {
        const tree = cached.object(cached.tree(head), "tree", 1024 * 1024);
        const entry = parsePublicPruneGitTree(tree).get("shard.json");
        if (!entry || entry.mode !== "100644") return unavailable();
        const descriptor = decodePlacementDescriptor(cached.object(entry.oid, "blob", 65536));
        return descriptor.scope === "user" ? { scope: "user" } : { scope: "project", key: descriptor.key };
      } catch { return unavailable(); }
    },
    history: (realm, head, generation) => cached.auditor(realm, generation).history(head),
  };
}


export async function confirmConfiguredRemotePurge(home: string, ownRoot: string, env: NodeJS.ProcessEnv,
  bytes: Uint8Array, readFinished: () => FinishedRemotePurgeLocal) {
  const physical = realPath(home), source = previewSyncPlacementSources(physical);
  return withPlacementActivationFences(physical, source.directories, async (_mutation, owner) => {
    const port = configuredRemotePurgePort(physical, ownRoot, env, readFinished, fetchRemotePurgeHttp, owner);
    return confirmRemotePurge(bytes, port);
  });
}
