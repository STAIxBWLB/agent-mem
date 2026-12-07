import { createHash } from "node:crypto";
import { readActivePlacementBinding } from "./sync-placement-active.ts";
import { readPlacementRuntimeMarkers } from "./sync-placement-guard.ts";
import { readEffectiveRealmInventory } from "./sync-placement-realm-effective.ts";
import { purgePredecessorRef, purgeSuccessorRef, type PeerPurgeReadPort, type PendingPurge } from "./purge-peer.ts";
import { parsePublicPruneGitTree } from "./shard-sync-graph.ts";
import { ShardHistoryAuditor, type ShardHistory } from "./shard-sync-history.ts";
import { decodePlacementDescriptor } from "./sync-placement-format.ts";
import { compilePlacementGitObjects } from "./sync-placement-git.ts";
import type { ShardSyncRealm } from "./shard-sync-format.ts";

const unavailable = (): never => {
  throw new Error("Peer purge proof objects are unavailable; run amem purge remote --peer --out to verify the announcement again.");
};

interface PeerObjectReader {
  git(args: string[]): Promise<string>;
  object(oid: string, type: "commit" | "tree"): Promise<Buffer>;
  blob(oid: string, path: string): Promise<Buffer>;
  verifySnapshot?(realm: ShardSyncRealm, history: ShardHistory, successor: string, pending: PendingPurge): boolean;
  retainedPredecessor(ref: string): Promise<string | null | undefined>;
}

/** Undefined is unavailable. A separate existence check distinguishes clean absence from a broken ref. */
export async function readPeerPredecessor(ref: string, git: (args: string[]) => Promise<{ code: number | null; out: string }>): Promise<string | null | undefined> {
  if ((await git(["symbolic-ref", "--quiet", ref])).code !== 1) return;
  const observed = await git(["rev-parse", "--verify", "--quiet", ref]);
  if (observed.code === 0 && /^[a-f0-9]{40}$/.test(observed.out)) return observed.out;
  if (observed.code === 1 && (await git(["show-ref", "--exists", ref])).code === 2) return null;
}

export function peerPurgeObjects(home: string, reader: PeerObjectReader): PeerPurgeReadPort {
  let inventory: ReturnType<typeof readEffectiveRealmInventory> | undefined;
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
  const matchesPredecessor = (ref: string, id: string) => {
    if (purgePredecessorRef(id) === ref) return true;
    const generation = /^refs\/heads\/amem-next\/([a-f0-9]{32})\//.exec(ref)?.[1];
    return generation !== undefined && purgePredecessorRef(id, generation) === ref;
  };
  const audit = (realm: ShardSyncRealm, generation: string) => new ShardHistoryAuditor({ realm, generation, placement: true, publicPrune: true,
    git: args => reader.git(args), blob: (object, path) => reader.blob(object, path), object: (object, type) => reader.object(object, type) });
  return {
    async payload(head) {
      const entries = await tree(head);
      if (entries.size !== 2) return unavailable();
      return { announcement: await fixedBlob(entries, "announcement.json"), binding: await fixedBlob(entries, "binding.json") };
    },
    retainedPredecessor: ref => reader.retainedPredecessor(ref),
    unadmittedProject(id) {
      if (!inventory) {
        const markers = readPlacementRuntimeMarkers(home);
        const active = readActivePlacementBinding(home, markers.profile, markers.shards);
        if (!active) return false;
        inventory = readEffectiveRealmInventory(home, active);
      }
      inventory.assertCurrent();
      return !inventory.realms.some(realm => realm.scope === "project" && realm.keyHash === id);
    },
    async verifyPredecessor(ref, id, generation, retained, tip) {
      const realm = await identify(tip);
      if (!matchesPredecessor(ref, id) || realmId(realm) !== id) return false;
      const auditor = audit(realm, generation);
      if ((await auditor.history(tip)).version !== "v3") return false;
      return retained === null || await auditor.verifiedAncestor(retained, tip);
    },
    async verifyPublishedSnapshot(ref, id, tip, successor, pending) {
      const realm = await identify(tip);
      if (!reader.verifySnapshot || !matchesPredecessor(ref, id) || realmId(realm) !== id) return false;
      return reader.verifySnapshot(realm, await audit(realm, pending.binding.predecessor.generation).history(tip), successor, pending);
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
