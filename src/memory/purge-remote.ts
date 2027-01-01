import { createHash } from "node:crypto";
import { types } from "node:util";
import { remotePurgeRefusal as refuse } from "./purge-remote-refusal.ts";
import { canonicalJSON, hashJSON } from "./generation.ts";
import { canonicalPurgeBytes, decodeRemotePurgePlan, makePurgeAnnouncement, makePurgeRemoteBinding,
  makeRemotePurgePlan, makeQualifiedPurgeRemoteBinding,
  type PurgeAnnouncementV1, type PurgeRemoteBinding, type PurgeRemoteBindingV1, type RemotePurgePlan } from "./purge-remote-format.ts";
import { githubPurgeTarget, verifyRemotePurgeFence, type RemotePurgeHttp } from "./purge-remote-fence.ts";
import { encodeShardPacks, shardSyncRef, type ShardSyncRealm, type ShardSyncRow } from "./shard-sync-format.ts";
import { ShardHistoryError, type ShardHistory } from "./shard-sync-history.ts";
import { PLACEMENT_DESCRIPTOR_SCHEMA, PLACEMENT_FORMAT } from "./sync-placement-format.ts";
import { compilePlacementGitObjects, compilePurgeBindingGitObjects, type PlacementGitObjects } from "./sync-placement-git.ts";

export interface VerifiedPurgePredecessor {
  generation: string;
  retiredGenerations: readonly string[];
  bindingCommit: string;
  predecessorEpoch: string;
  binding: PurgeRemoteBinding;
  record: import("./purge-rebind.ts").SuccessorRebindPlan;
}
export interface RemotePurgeSource {
  localReceipt: string;
  predecessor: PurgeRemoteBindingV1["predecessor"];
  successor: PurgeRemoteBindingV1["successor"];
  removed: PurgeAnnouncementV1["removed"];
  policy: string;
  writerProof: string;
  /** Known, authorized realm identities, including any positively mapped remote-only realm. */
  realms: readonly ShardSyncRealm[];
  permits(row: ShardSyncRow): boolean;
  assertCurrent(): void;
}

export interface RemotePurgePort {
  remote: string;
  env: Readonly<Record<string, string | undefined>>;
  http: RemotePurgeHttp;
  source(): RemotePurgeSource;
  predecessorHeads(generation?: string): Promise<ReadonlyMap<string, string>>;
  predecessorNamespace?(): Promise<VerifiedPurgePredecessor | undefined>;
  resolveRealm?(ref: string, head: string): ShardSyncRealm;
  history(realm: ShardSyncRealm, head: string, generation: string): Promise<ShardHistory>;
  readRef(ref: string): Promise<string | undefined>;
  /** A plain non-force push of one independent root commit to the supplied ref. */
  publish(ref: string, root: PlacementGitObjects): Promise<void>;
}

const key = (realm: ShardSyncRealm) => realm.scope === "user" ? "user" : createHash("sha256").update(realm.key).digest("hex");
const bindingRef = (binding: PurgeRemoteBinding) => `refs/heads/amem-purge/${binding.predecessor.epoch}`;
const successorRef = (generation: string, realm: string) => `refs/heads/amem-next/${generation}/${realm === "user" ? "u" : `p/${realm}`}`;
const sortedHeads = (heads: ReadonlyMap<string, string>) => canonicalJSON([...heads].sort(([a], [b]) => a.localeCompare(b)));

/** Deterministic survivor files shared by publication and the pre-deletion read-back. */
export function restrictedPurgeSuccessorFiles(realm: ShardSyncRealm, history: ShardHistory, omitted: ReadonlyMap<string, string>,
  permits: RemotePurgeSource["permits"]): Map<string, Buffer> {
  if (history.version !== "v3" || history.manifests.size > 0) throw refuse("unsupported history");
  const kept = [];
  for (const row of history.rows.values()) {
    const removed = omitted.get(row.id);
    if (removed !== undefined) {
      if (hashJSON(row) !== removed) throw refuse("coverage or policy unverified");
      continue;
    }
    if (row.op === "prune") throw refuse("unsupported history");
    if (!permits(row)) throw refuse("coverage or policy unverified");
    if (row.op === "note" ? row.promotedFrom && omitted.has(row.promotedFrom)
      : row.op === "goal" ? row.dependsOn.some(id => omitted.has(id))
      : omitted.has(row.target) || row.op === "supersede" && row.by && omitted.has(row.by)
        || row.op === "suggest" && row.by && omitted.has(row.by.split(":").at(-1)!)) throw refuse("coverage or policy unverified");
    kept.push(row);
  }
  const files = encodeShardPacks(kept);
  files.set("shard.json", canonicalPurgeBytes({ schema: PLACEMENT_DESCRIPTOR_SCHEMA, publicationFormat: PLACEMENT_FORMAT, ...realm }));
  return files;
}

function publishedHistoryRowsExceeded(error: unknown): boolean {
  try {
    if (!error || typeof error !== "object" || types.isProxy(error) || !(error instanceof ShardHistoryError)
      || Object.getOwnPropertyDescriptor(error, "code")?.value !== "bound") return false;
    const bound: unknown = Object.getOwnPropertyDescriptor(error, "bound")?.value;
    return !!bound && typeof bound === "object" && !types.isProxy(bound)
      && Object.getOwnPropertyDescriptor(bound, "kind")?.value === "history-rows";
  } catch { return false; }
}

async function prepare(port: RemotePurgePort) {
  const source = port.source();
  const predecessor = await port.predecessorNamespace?.();
  const target = githubPurgeTarget(port.remote);
  // The configured qualified port checks private identity before fetching the parent.
  const namespace = predecessor ? { generation: predecessor.generation, successorGeneration: source.successor.generation,
    bindingEpoch: source.predecessor.epoch, retiredGenerations: predecessor.retiredGenerations } : undefined;
  const firstFence = await verifyRemotePurgeFence(target, port.env, port.http, [], undefined, namespace);
  if (predecessor && firstFence.repository !== predecessor.record.repository) throw refuse("qualified predecessor proof");
  const heads = await port.predecessorHeads(predecessor?.generation);
  source.assertCurrent();
  const byRef = new Map(source.realms.map(realm => [predecessor ? `refs/heads/amem-next/${predecessor.generation}/${realm.scope === "user" ? "u" : `p/${key(realm)}`}` : shardSyncRef(realm), realm]));
  if (!heads.size || heads.size > 256 || byRef.size !== source.realms.length)
    throw refuse("coverage or policy unverified");
  const announcement = makePurgeAnnouncement(source.removed), omitted = new Map(announcement.removed.map(row => [row.id, row.rowHash]));
  const priorRemoved = new Set(predecessor?.record.removed.map(row => row.id));
  const snapshots = new Map<string, PlacementGitObjects>(), realms: PurgeRemoteBindingV1["realms"] = [];
  let total = 0;
  for (const [oldRef, old] of [...heads].sort(([a], [b]) => a.localeCompare(b))) {
    const realm = byRef.get(oldRef) ?? port.resolveRealm?.(oldRef, old);
    const expectedRef = realm && (predecessor
      ? `refs/heads/amem-next/${predecessor.generation}/${realm.scope === "user" ? "u" : `p/${key(realm)}`}`
      : shardSyncRef(realm));
    if (!realm || expectedRef !== oldRef) throw refuse("coverage or policy unverified");
    let history: ShardHistory;
    try { history = await port.history(realm, old, predecessor?.generation ?? source.predecessor.generation); }
    catch (error) { throw refuse(publishedHistoryRowsExceeded(error) ? "published history rows" : "coverage or policy unverified"); }
    source.assertCurrent();
    if ([...history.rows.keys()].some(id => priorRemoved.has(id))) throw refuse("rebind proof differs");
    const files = restrictedPurgeSuccessorFiles(realm, history, omitted, row => source.permits(row));
    for (const bytes of files.values()) total += bytes.length;
    if (total > 80 * 1024 * 1024) throw refuse("coverage or policy unverified");
    const root = compilePlacementGitObjects(files, null, 0), identity = key(realm);
    snapshots.set(successorRef(source.successor.generation, identity), root);
    realms.push({ realm: identity, predecessor: old, successor: root.commit });
  }
  realms.sort((a, b) => a.realm.localeCompare(b.realm));
  const branches = [...heads.keys()].map(ref => ref.slice("refs/heads/".length));
  const protectedRefs = predecessor ? [
    ...realms.map(item => `amem-next/${source.successor.generation}/${item.realm === "user" ? "u" : `p/${item.realm}`}`),
    `amem-purge/${source.predecessor.epoch}`,
  ] : undefined;
  const check = async () => {
    source.assertCurrent();
    const currentPredecessor = await port.predecessorNamespace?.();
    if (canonicalJSON(currentPredecessor) !== canonicalJSON(predecessor)) throw refuse("approved inputs changed");
    const proof = await verifyRemotePurgeFence(target, port.env, port.http, branches, undefined,
      namespace ? { ...namespace, protectedRefs } : undefined);
    if (canonicalJSON(proof) !== canonicalJSON(firstFence) || sortedHeads(await port.predecessorHeads(predecessor?.generation)) !== sortedHeads(heads))
      throw refuse("approved inputs changed");
    source.assertCurrent();
  };
  await check();
  const binding = predecessor
    ? makeQualifiedPurgeRemoteBinding({ repository: firstFence.repository, predecessor: source.predecessor,
      successor: source.successor, announcement: hashJSON(announcement), realms,
      parent: { bindingCommit: predecessor.bindingCommit, predecessorEpoch: predecessor.predecessorEpoch } })
    : makePurgeRemoteBinding({ repository: firstFence.repository, predecessor: source.predecessor,
      successor: source.successor, announcement: hashJSON(announcement), realms });
  const root = compilePurgeBindingGitObjects(canonicalPurgeBytes(announcement), canonicalPurgeBytes(binding));
  const plan = makeRemotePurgePlan({ localReceipt: source.localReceipt, policy: source.policy, writerProof: source.writerProof,
    fence: firstFence.fence, announcement, binding, bindingCommit: root.commit });
  return { plan, root, snapshots, check };
}

export async function previewRemotePurge(port: RemotePurgePort): Promise<RemotePurgePlan> {
  return (await prepare(port)).plan;
}

export async function confirmRemotePurge(bytes: Uint8Array, port: RemotePurgePort) {
  const approved = decodeRemotePurgePlan(bytes), prepared = await prepare(port);
  if (canonicalJSON(approved) !== canonicalJSON(prepared.plan)) throw refuse("approved inputs changed");
  const read = async (ref: string) => {
    try { return await port.readRef(ref); } catch { throw refuse("read-back unavailable"); }
  };
  const initial = async (ref: string, expected: string) => {
    const observed = await read(ref);
    if (observed !== undefined && observed !== expected) throw refuse("ref changed");
    return observed;
  };
  const exact = async (ref: string, expected: string) => {
    const observed = await read(ref);
    if (observed === undefined) throw refuse("read-back unavailable");
    if (observed !== expected) throw refuse("ref changed");
  };
  const put = async (ref: string, root: PlacementGitObjects) => {
    await prepared.check();
    if (await initial(ref, root.commit) === undefined) {
      // A transport error is not evidence of failure. Only exact read-back settles it.
      try { await port.publish(ref, root); } catch { /* Reconcile immediately below. */ }
    }
    await exact(ref, root.commit);
  };
  const slot = bindingRef(approved.binding), existing = await initial(slot, prepared.root.commit);
  for (const [ref, root] of prepared.snapshots) await initial(ref, root.commit);
  for (const [ref, root] of prepared.snapshots) {
    if (existing === undefined) await put(ref, root);
    else await exact(ref, root.commit);
  }
  await prepared.check();
  for (const [ref, root] of prepared.snapshots) await exact(ref, root.commit);
  await put(slot, prepared.root);
  for (const [ref, root] of prepared.snapshots) await exact(ref, root.commit);
  await prepared.check();
  await exact(slot, prepared.root.commit);
  return { seal: approved.seal, bindingCommit: approved.bindingCommit };
}
