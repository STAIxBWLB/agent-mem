import { createHash } from "node:crypto";
import { purgeSuccessorRef, type PeerPurgeReadPort } from "./purge-peer.ts";
import { parsePublicPruneGitTree } from "./shard-sync-graph.ts";
import { ShardHistoryAuditor } from "./shard-sync-history.ts";
import { decodePlacementDescriptor } from "./sync-placement-format.ts";
import { compilePlacementGitObjects } from "./sync-placement-git.ts";
import { shardSyncRef, type ShardSyncRealm } from "./shard-sync-format.ts";

const unavailable = (): never => {
  throw new Error("Peer purge proof objects are unavailable; run amem purge remote --peer --out to verify the announcement again.");
};

interface PeerObjectReader {
  git(args: string[]): Promise<string>;
  object(oid: string, type: "commit" | "tree"): Promise<Buffer>;
  blob(oid: string, path: string): Promise<Buffer>;
  retainedPredecessor(ref: string): Promise<string | undefined>;
}

export function peerPurgeObjects(reader: PeerObjectReader): PeerPurgeReadPort {
  const tree = async (head: string) => {
    const commit = await reader.object(head, "commit");
    const first = commit.subarray(0, commit.indexOf(10)).toString("ascii"), match = /^tree ([a-f0-9]{40})$/.exec(first);
    if (!match) return unavailable();
    return parsePublicPruneGitTree(await reader.object(match[1]!, "tree"));
  };
  const fixedBlob = async (entries: Awaited<ReturnType<typeof tree>>, name: string) => {
    const entry = entries.get(name);
    if (!entry || entry.mode !== "100644") return unavailable();
    return reader.blob(entry.oid, name);
  };
  const identify = async (head: string): Promise<ShardSyncRealm> => {
    const descriptor = decodePlacementDescriptor(await fixedBlob(await tree(head), "shard.json"));
    return descriptor.scope === "user" ? { scope: "user" } : { scope: "project", key: descriptor.key };
  };
  const realmId = (realm: ShardSyncRealm) => realm.scope === "user" ? "user" : createHash("sha256").update(realm.key).digest("hex");
  const audit = (realm: ShardSyncRealm, generation: string) => new ShardHistoryAuditor({ realm, generation, placement: true, publicPrune: true,
    git: args => reader.git(args), blob: (object, path) => reader.blob(object, path), object: (object, type) => reader.object(object, type) });
  return {
    async payload(head) {
      const entries = await tree(head);
      if (entries.size !== 2) return unavailable();
      return { announcement: await fixedBlob(entries, "announcement.json"), binding: await fixedBlob(entries, "binding.json") };
    },
    retainedPredecessor: ref => reader.retainedPredecessor(ref),
    async verifyPredecessorAncestor(ref, id, generation, retained, tip) {
      const realm = await identify(tip);
      return shardSyncRef(realm) === ref && realmId(realm) === id && await audit(realm, generation).verifiedAncestor(retained, tip);
    },
    async verifySuccessor(ref, head, advertisedHead, pending) {
      const generation = pending.binding.successor.generation;
      const realm = await identify(head);
      if (purgeSuccessorRef(generation, realmId(realm)) !== ref) return false;
      const auditor = audit(realm, generation);
      const initial = await auditor.history(head);
      if (initial.version !== "v3" || initial.manifests.size || compilePlacementGitObjects(initial.files, null, 0).commit !== head) return false;
      if (head !== advertisedHead && !await auditor.verifiedAncestor(head, advertisedHead)) return false;
      const current = head === advertisedHead ? initial : await auditor.history(advertisedHead);
      return pending.announcement.removed.every(row => !current.rows.has(row.id));
    },
  };
}
