import { lstatSync } from "node:fs";
import { join } from "node:path";
import { canonicalJSON, hashJSON, readProfileJSON, writeProfileJSON } from "./generation.ts";
import { canonicalPurgeBytes, decodePurgeAnnouncement, decodePurgeRemoteBinding,
  type PurgeAnnouncementV1, type PurgeRemoteBinding } from "./purge-remote-format.ts";
import { compilePurgeBindingGitObjects } from "./sync-placement-git.ts";

const NOTICE_FILE = "purge-peer-status.json";
const SCHEMA = "agent-mem.purge-peer-status/v1";
export const MAX_ANNOUNCEMENTS = 16;
const OID = /^[a-f0-9]{40}$/, HASH = /^[a-f0-9]{64}$/;
export const PEER_PURGE_NEXT = "Run amem purge remote --peer --out <file>, then amem purge remote --peer --confirm --plan <file>.";
export const REBIND_PURGE_NEXT = "Run amem purge remote --rebind --out <file>, then amem purge remote --rebind --confirm --plan <file>.";

export class PendingPeerPurgeRefusal extends Error {
  constructor() { super(`Placement sync refused (pending peer purge); ${PEER_PURGE_NEXT}`); }
}

export interface PendingPurge {
  commit: string;
  announcement: PurgeAnnouncementV1;
  binding: PurgeRemoteBinding;
}
export type PeerPurgeStatus = { status: "unknown" | "none" | "advertised" }
  | { status: "pending"; announcement: string; entries: number; realms: number };

export interface PeerPurgeReadPort {
  /** Get the fixed two blobs from the exact object, without following Git aliases. */
  payload(commit: string): Promise<{ announcement: Buffer; binding: Buffer }>;
  /** Existing verified cache/journal evidence for this configured remote. */
  matchesLocalCut?(pending: PendingPurge): boolean;
  verifyPublishedSnapshot?(ref: string, realm: string, predecessor: string, successor: string, pending: PendingPurge): Promise<boolean>;
  retainedPredecessor(ref: string): Promise<string | null | undefined>;
  /** True only for project realms outside the verified local inventory. */
  unadmittedProject?(realm: string): boolean;
  verifyPredecessor?(ref: string, realm: string, generation: string, retained: string | null, tip: string): Promise<boolean>;
  /** Verify a standalone v3 successor tree and its complete survivor row proofs. */
  verifySuccessor(ref: string, head: string, advertisedHead: string, pending: PendingPurge): Promise<boolean>;
}

export function purgePredecessorRef(realm: string, generation?: string): string {
  if (generation) return purgeSuccessorRef(generation, realm);
  return realm === "user" ? "refs/heads/amem/u" : `refs/heads/amem/p/${realm.slice(0, 16)}`;
}
export function inPredecessorNamespace(ref: string, generation?: string): boolean {
  const namespace = generation ? `refs/heads/amem-next/${generation}` : "refs/heads/amem";
  return ref === namespace + "/u" || ref.startsWith(namespace + "/p/");
}
export function purgeSuccessorRef(generation: string, realm: string): string {
  return `refs/heads/amem-next/${generation}/${realm === "user" ? "u" : `p/${realm}`}`;
}

export async function readPurgeAnnouncementObject(ref: string, commit: string, port: Pick<PeerPurgeReadPort, "payload">): Promise<PendingPurge | undefined> {
  try {
    const raw = await port.payload(commit);
    const announcement = decodePurgeAnnouncement(raw.announcement), binding = decodePurgeRemoteBinding(raw.binding);
    if (`refs/heads/amem-purge/${binding.predecessor.epoch}` !== ref || hashJSON(announcement) !== binding.announcement
      || compilePurgeBindingGitObjects(canonicalPurgeBytes(announcement), canonicalPurgeBytes(binding)).commit !== commit) return;
    return { commit, announcement, binding };
  } catch { return; }
}

async function verifyAnnouncement(candidate: PendingPurge, advertised: ReadonlyMap<string, string>, port: PeerPurgeReadPort,
  options: { generation?: string; intermediate?: boolean; removed?: PurgeAnnouncementV1["removed"] } = {}): Promise<PendingPurge | undefined> {
  try {
    const { binding } = candidate;
    const unique = new Set<string>();
    const ownPublication = port.matchesLocalCut?.(candidate) === true;
    let anchored = ownPublication;
    for (const realm of binding.realms) {
      const predecessor = purgePredecessorRef(realm.realm, options.generation), predecessorAdvertised = advertised.get(predecessor);
      const successor = purgeSuccessorRef(binding.successor.generation, realm.realm), successorHead = advertised.get(successor);
      const retained = ownPublication ? realm.predecessor : await port.retainedPredecessor(predecessor);
      if (retained === undefined || (retained !== null && !OID.test(retained)) || unique.has(predecessor)
        || (predecessorAdvertised !== undefined && predecessorAdvertised !== realm.predecessor)
        || (retained === null && (realm.realm === "user" || !port.unadmittedProject?.(realm.realm)))
        || (retained !== realm.predecessor && (predecessorAdvertised !== realm.predecessor
          || !await port.verifyPredecessor?.(predecessor, realm.realm, binding.predecessor.generation, retained, realm.predecessor)))
        || (ownPublication && predecessorAdvertised !== undefined
          && !await port.verifyPublishedSnapshot?.(predecessor, realm.realm, realm.predecessor, realm.successor, candidate))
        || (!successorHead && !options.intermediate)
        || (successorHead !== undefined && (!OID.test(successorHead)
          || !await port.verifySuccessor(successor, realm.successor, successorHead, options.removed && !options.intermediate
            ? { ...candidate, announcement: { ...candidate.announcement, removed: options.removed } } : candidate)))) return;
      anchored ||= retained !== null;
      unique.add(predecessor);
    }
    if (!anchored || [...advertised.keys()].some(ref => inPredecessorNamespace(ref, options.generation) && !unique.has(ref))) return;
    return candidate;
  } catch { return; }
}

/** Advertisement and cache only. An unavailable object is never affirmative absence or permission. */
export async function readPendingPurge(advertised: ReadonlyMap<string, string>, port: PeerPurgeReadPort): Promise<{ status: PeerPurgeStatus; pending?: PendingPurge }> {
  const refs = [...advertised].filter(([ref]) => ref.startsWith("refs/heads/amem-purge/"));
  if (!refs.length) return { status: { status: "none" } };
  if (refs.length > MAX_ANNOUNCEMENTS) return { status: { status: "advertised" } };
  let pending: PendingPurge | undefined;
  for (const [ref, oid] of refs) {
    if (!OID.test(oid)) return { status: { status: "advertised" } };
    const raw = await readPurgeAnnouncementObject(ref, oid, port);
    if (!raw || "parent" in raw.binding) continue;
    const candidate = await verifyAnnouncement(raw, advertised, port);
    if (!candidate) continue;
    if (pending) return { status: { status: "advertised" } };
    pending = candidate;
  }
  return pending ? { pending, status: { status: "pending", announcement: pending.binding.announcement,
    entries: pending.announcement.removed.length, realms: pending.binding.realms.length } }
    : { status: { status: "advertised" } };
}

/** Chain selection is anchored in the locally accepted namespace, or the completed publisher cut. */
export async function readQualifiedPurge(advertised: ReadonlyMap<string, string>, port: PeerPurgeReadPort,
  active?: { bindingCommit: string; successorGeneration: string; repository: string; removed?: PurgeAnnouncementV1["removed"] }, expectedCommit?: string): Promise<{
  status: PeerPurgeStatus; pending?: PendingPurge; chain?: PendingPurge[]; predecessorGeneration?: string;
}> {
  const refs = [...advertised].filter(([ref]) => ref.startsWith("refs/heads/amem-purge/"));
  const unverified = { status: { status: "advertised" } } as const;
  if (!refs.length) return { status: { status: "none" } };
  if (refs.length > MAX_ANNOUNCEMENTS) return unverified;
  const nodes = new Map<string, PendingPurge>();
  for (const [ref, oid] of refs) {
    if (!OID.test(oid) || nodes.has(oid)) return unverified;
    const node = await readPurgeAnnouncementObject(ref, oid, port);
    if (!node) return unverified;
    nodes.set(oid, node);
  }
  const parentOf = (node: PendingPurge) => {
    if (!("parent" in node.binding)) return;
    const link = node.binding.parent, parent = nodes.get(link.bindingCommit);
    if (parent?.binding.predecessor.epoch === link.predecessorEpoch
      && parent.binding.repository === node.binding.repository
      && parent.binding.successor.generation !== node.binding.successor.generation) return parent;
  };
  const publish = [...nodes.values()].filter(node => port.matchesLocalCut?.(node) && (!expectedCommit || expectedCommit === node.commit));
  let anchor: PendingPurge | undefined;
  let chain: PendingPurge[];
  if (port.matchesLocalCut) {
    if (publish.length !== 1) return unverified;
    const target = publish[0]!;
    anchor = parentOf(target);
    if ("parent" in target.binding && !anchor) return unverified;
    chain = [target];
  } else {
    anchor = active && nodes.get(active.bindingCommit);
    if (active && (!anchor || anchor.binding.successor.generation !== active.successorGeneration
      || anchor.binding.repository !== active.repository)) return unverified;
    const candidates = [...nodes.values()].filter(node => anchor ? parentOf(node) === anchor : !("parent" in node.binding));
    const first = candidates[0];
    if (!first) return anchor ? { status: { status: "none" } } : unverified;
    if (candidates.length !== 1) return unverified;
    chain = [first];
    const visited = new Set([first.binding.successor.generation, ...(anchor ? [anchor.binding.successor.generation] : [])]);
    while (true) {
      const children = [...nodes.values()].filter(node => parentOf(node) === chain.at(-1));
      if (!children.length) break;
      const next = children[0]!;
      if (children.length !== 1 || visited.has(next.binding.successor.generation)) return unverified;
      visited.add(next.binding.successor.generation);
      chain.push(next);
    }
  }
  const removed = new Map<string, string>();
  for (const row of [...(active?.removed ?? []), ...chain.flatMap(node => node.announcement.removed)]) {
    const prior = removed.get(row.id);
    if (prior !== undefined && prior !== row.rowHash) return unverified;
    removed.set(row.id, row.rowHash);
  }
  if (removed.size > 1000) return unverified;
  const allRemoved = [...removed].map(([id, rowHash]) => ({ id, rowHash }));
  if (!await verifyAnnouncement(chain[0]!, advertised, port, { generation: anchor?.binding.successor.generation,
    intermediate: chain.length > 1, removed: allRemoved })) return unverified;
  // Intermediate proof trees can be gone after a fenced cut. Verify the exact structural
  // parent chain and full realm coverage, then audit the final advertised survivor trees.
  for (let i = 1; i < chain.length; i++) {
    const node = chain[i]!, parent = chain[i - 1]!, generation = parent.binding.successor.generation;
    const covered = new Set(node.binding.realms.map(realm => realm.realm));
    if (parent.binding.realms.some(realm => !covered.has(realm.realm))) return unverified;
    for (const realm of node.binding.realms) {
      const prior = advertised.get(purgePredecessorRef(realm.realm, generation));
      const parentHead = parent.binding.realms.find(previous => previous.realm === realm.realm)?.successor;
      if (prior !== undefined && (prior !== realm.predecessor || (parentHead && parentHead !== prior
        && !await port.verifyPredecessor?.(purgePredecessorRef(realm.realm, generation), realm.realm, generation, parentHead, prior).catch(() => false)))) return unverified;
      if (i === chain.length - 1) {
        const ref = purgeSuccessorRef(node.binding.successor.generation, realm.realm), tip = advertised.get(ref);
        if (!tip || !await port.verifySuccessor(ref, realm.successor, tip, { ...node, announcement: { ...node.announcement, removed: allRemoved } }).catch(() => false)) return unverified;
      }
    }
    const predecessors = new Set(node.binding.realms.map(realm => purgePredecessorRef(realm.realm, generation)));
    if ([...advertised.keys()].some(ref => inPredecessorNamespace(ref, generation) && !predecessors.has(ref))) return unverified;
  }
  const pending = chain.at(-1)!;
  const entries = new Set(chain.flatMap(node => node.announcement.removed.map(row => row.id))).size;
  return { pending, chain, predecessorGeneration: parentOf(pending)?.binding.successor.generation,
    status: { status: "pending", announcement: pending.binding.announcement, entries, realms: pending.binding.realms.length } };
}

/** The advertisement does not reveal the binding tree. Bound the superset of named successor objects. */
export function advertisedPurgeObjects(advertised: ReadonlyMap<string, string>, qualified = false): string[] {
  const announcements: string[] = [], successors: string[] = [], predecessors: string[] = [];
  const namespaces = new Set<string>();
  for (const [ref, oid] of advertised) {
    if (/^refs\/heads\/amem-purge\/[a-f0-9]{64}$/.test(ref) && OID.test(oid)) announcements.push(oid);
    if (/^refs\/heads\/amem\/(?:u|p\/[a-f0-9]{16})$/.test(ref) && OID.test(oid)) predecessors.push(oid);
    const namespace = /^refs\/heads\/amem-next\/([a-f0-9]{32})\/(?:u|p\/[a-f0-9]{64})$/.exec(ref);
    if (namespace && OID.test(oid)) { successors.push(oid); namespaces.add(namespace[1]!); }
  }
  // Without the announcement body, don't fetch an unrelated generation to guess which one it names.
  // Multiple competing announcements/namespaces remain advertised but unverified.
  if (qualified) return announcements.length && announcements.length <= MAX_ANNOUNCEMENTS && successors.length + predecessors.length <= 512
    ? [...new Set([...announcements, ...successors, ...predecessors])] : [];
  if (announcements.length !== 1 || namespaces.size !== 1 || successors.length > 256 || predecessors.length > 256) return [];
  return [...new Set([...announcements, ...successors, ...predecessors])];
}

/** Atomic derived note. It never authorizes a cut or rebind and carries no paths, identifiers or bodies. */
export function recordPeerPurgeStatus(home: string, status: PeerPurgeStatus): void {
  const file = join(home, NOTICE_FILE);
  const found = lstatSync(file, { throwIfNoEntry: false });
  if (found && (!found.isFile() || found.nlink !== 1 || found.uid !== process.getuid?.() || (found.mode & 0o077) !== 0)) return;
  if (canonicalJSON(readPeerPurgeStatus(home)) === canonicalJSON(status) && found) return;
  writeProfileJSON(file, { schema: SCHEMA, ...status });
}

export function readPeerPurgeStatus(home: string): PeerPurgeStatus {
  try {
    const file = join(home, NOTICE_FILE), stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) return { status: "unknown" };
    const row = readProfileJSON(file, 4096) as Record<string, unknown> | undefined;
    if (!row || row.schema !== SCHEMA) return { status: "unknown" };
    if ((row.status === "none" || row.status === "advertised") && Object.keys(row).length === 2) return { status: row.status };
    if (row.status !== "pending" || Object.keys(row).length !== 5 || typeof row.announcement !== "string" || !HASH.test(row.announcement)
      || typeof row.entries !== "number" || !Number.isSafeInteger(row.entries) || row.entries < 1 || row.entries > 1000
      || typeof row.realms !== "number" || !Number.isSafeInteger(row.realms) || row.realms < 1 || row.realms > 256) return { status: "unknown" };
    return { status: "pending", announcement: row.announcement, entries: row.entries, realms: row.realms };
  } catch { return { status: "unknown" }; }
}
