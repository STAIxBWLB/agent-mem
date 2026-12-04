import { remotePurgeRefusal } from "./purge-remote-refusal.ts";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { realPath, memoryGitEnv, memoryGitSync } from "./platform.ts";
import { githubPurgeTarget, fetchRemotePurgeHttp, readPurgeRepositoryIdentity, type RemotePurgeHttp } from "./purge-remote-fence.ts";
import { ordinaryPurgeGitEnv, purgeRemoteGit } from "./purge-remote-git.ts";
import { placementCacheConfigStamp, placementCacheRootStamp, placementCacheTreePrivate, validatePlacementCacheConfig } from "./sync-placement-cache.ts";
import { advertisedPurgeObjects, readPendingPurge, readQualifiedPurge, type PendingPurge } from "./purge-peer.ts";
import { peerPurgeObjects, readPeerPredecessor } from "./purge-peer-objects.ts";
import { readSuccessorRebind, retainedRebindHead } from "./purge-rebind.ts";
import { qualifiedPurgeEnabled } from "./purge-remote-format.ts";
import { SHARD_PACK_MAX_BYTES } from "./shard-sync-format.ts";

const unavailable = (): never => {
  throw remotePurgeRefusal("peer proof unavailable");
};
const oid = (value: string) => /^[a-f0-9]{40}$/.test(value);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export async function readConfiguredPendingPurge(homeInput: string, env: NodeJS.ProcessEnv,
  options: { http?: RemotePurgeHttp; transport?: ReturnType<typeof purgeRemoteGit>; matchesLocalCut?: (pending: PendingPurge) => boolean; verifySnapshot?: Parameters<typeof peerPurgeObjects>[1]["verifySnapshot"]; inspectAdvertisement?: (refs: ReadonlyMap<string, string>) => void; capability?: symbol; expectedCommit?: string } = {}) {
  const home = realPath(homeInput), cache = join(home, "shard-sync-placement", "objects.git");
  const gitEnv = memoryGitEnv(ordinaryPurgeGitEnv(env), { repositoryIsolation: true, readOnlyDiagnostic: true });
  if (!placementCacheTreePrivate(cache)) return unavailable();
  const root = placementCacheRootStamp(home), configStamp = placementCacheConfigStamp(cache);
  const check = () => {
    if (placementCacheRootStamp(home) !== root || placementCacheConfigStamp(cache) !== configStamp) return unavailable();
  };
  function git(dir: string, args: string[], maximum: number) {
    return memoryGitSync(["--no-replace-objects", "--git-dir", dir, "-c", "protocol.allow=never", ...args], {
      cwd: home, env: gitEnv, encoding: "buffer", timeout: 10000, maxBuffer: maximum,
    });
  }
  const config = git(cache, ["config", "--local", "--no-includes", "--null", "--list"], 65536);
  if (config.status !== 0) return unavailable();
  const settings = validatePlacementCacheConfig(config.stdout.toString("utf8")), remote = settings.get("remote.origin.url");
  if (!remote || settings.get("core.bare") !== "true"
    || settings.has("remote.origin.pushurl") && settings.get("remote.origin.pushurl") !== remote) return unavailable();
  check();
  const target = githubPurgeTarget(remote), transport = options.transport ?? purgeRemoteGit(remote, ordinaryPurgeGitEnv(env));
  const http = options.http ?? fetchRemotePurgeHttp;
  const identity = options.matchesLocalCut ? await readPurgeRepositoryIdentity(target, env, http) : undefined;
  const advertisement = await transport.peerAdvertisement();
  options.inspectAdvertisement?.(advertisement);
  const qualified = qualifiedPurgeEnabled(options.capability);
  const active = qualified && !options.matchesLocalCut ? readSuccessorRebind(home) : undefined;
  if (active && active.remote !== digest(remote)) return unavailable();
  const objects = advertisedPurgeObjects(advertisement, qualified);
  if (!objects.length) return unavailable();
  const found = await transport.fetchPeerObjects(objects, async dir => {
    let graphBytes = 0, graphObjects = 0;
    const seen = new Map<string, Buffer>();
    const object = async (id: string, type: "commit" | "tree" | "blob") => {
      if (!oid(id)) return unavailable();
      const key = `${type}:${id}`, prior = seen.get(key);
      if (prior) return prior;
      const result = git(dir, ["cat-file", type, id], type === "commit" ? 65536 : SHARD_PACK_MAX_BYTES);
      if (result.status !== 0 || ++graphObjects > 20_000 || (graphBytes += result.stdout.length) > 80 * 1024 * 1024
        || createHash("sha1").update(`${type} ${result.stdout.length}\0`).update(result.stdout).digest("hex") !== id) return unavailable();
      seen.set(key, result.stdout);
      return result.stdout;
    };
    const port = { ...peerPurgeObjects(home, {
      git: async args => { const result = git(dir, args, 8 * 1024 * 1024); if (result.status !== 0) return unavailable(); return result.stdout.toString("utf8").trim(); },
      object, blob: id => object(id, "blob"), verifySnapshot: options.verifySnapshot,
      retainedPredecessor: async ref => {
        const retained = await readPeerPredecessor(ref, async args => {
          check();
          const result = git(cache, args, 4096);
          check();
          return { code: result.status, out: result.stdout.toString("ascii").trim() };
        });
        return retained === null ? retainedRebindHead(active, ref) ?? null : retained;
      },
    }), matchesLocalCut: options.matchesLocalCut };
    return qualified ? readQualifiedPurge(advertisement, port, active, options.expectedCommit)
      : { ...await readPendingPurge(advertisement, port), chain: undefined, predecessorGeneration: undefined };
  });
  if (!found.pending) {
    if (options.matchesLocalCut) throw remotePurgeRefusal("deletion proof");
    return unavailable();
  }
  // Repository identity is the only REST evidence required here, and only for an explicit purge command.
  if ((identity ?? await readPurgeRepositoryIdentity(target, env, http)) !== found.pending.binding.repository) return unavailable();
  check();
  return { pending: found.pending, chain: found.chain, prior: active, predecessorGeneration: found.predecessorGeneration,
    remote: digest(remote), target, advertisement, assertCurrent: check };
}
