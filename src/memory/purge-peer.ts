import { lstatSync } from "node:fs";
import { join } from "node:path";
import { canonicalJSON, hashJSON, readProfileJSON, writeProfileJSON } from "./generation.ts";
import { canonicalPurgeBytes, decodePurgeAnnouncement, decodePurgeRemoteBinding,
  type PurgeAnnouncementV1, type PurgeRemoteBindingV1 } from "./purge-remote-format.ts";
import { compilePurgeBindingGitObjects } from "./sync-placement-git.ts";

const NOTICE_FILE = "purge-peer-status.json";
const SCHEMA = "agent-mem.purge-peer-status/v1";
const MAX_ANNOUNCEMENTS = 16;
const OID = /^[a-f0-9]{40}$/, HASH = /^[a-f0-9]{64}$/;
export const PEER_PURGE_NEXT = "Run amem purge remote --peer --out <file>, then amem purge remote --peer --confirm --plan <file>.";
export const REBIND_PURGE_NEXT = "Run amem purge remote --rebind --out <file>, then amem purge remote --rebind --confirm --plan <file>.";

export class PendingPeerPurgeRefusal extends Error {
  constructor() { super(`Placement sync refused (pending peer purge); ${PEER_PURGE_NEXT}`); }
}

export interface PendingPurge {
  commit: string;
  announcement: PurgeAnnouncementV1;
  binding: PurgeRemoteBindingV1;
}
export type PeerPurgeStatus = { status: "unknown" | "none" | "advertised" }
  | { status: "pending"; announcement: string; entries: number; realms: number };

export interface PeerPurgeReadPort {
  /** Get the fixed two blobs from the exact object, without following Git aliases. */
  payload(commit: string): Promise<{ announcement: Buffer; binding: Buffer }>;
  /** Existing verified cache/journal evidence for this configured remote. */
  publishedByLocalCut?(pending: PendingPurge): boolean;
  verifyPublishedSnapshot?(ref: string, realm: string, predecessor: string, successor: string, pending: PendingPurge): Promise<boolean>;
  retainedPredecessor(ref: string): Promise<string | null | undefined>;
  /** True only for project realms outside the verified local inventory. */
  unadmittedProject?(realm: string): boolean;
  verifyPredecessor?(ref: string, realm: string, generation: string, retained: string | null, tip: string): Promise<boolean>;
  /** Verify a standalone v3 successor tree and its complete survivor row proofs. */
  verifySuccessor(ref: string, head: string, advertisedHead: string, pending: PendingPurge): Promise<boolean>;
}

export function purgePredecessorRef(realm: string): string {
  return realm === "user" ? "refs/heads/amem/u" : `refs/heads/amem/p/${realm.slice(0, 16)}`;
}
export function purgeSuccessorRef(generation: string, realm: string): string {
  return `refs/heads/amem-next/${generation}/${realm === "user" ? "u" : `p/${realm}`}`;
}

async function verifyAnnouncement(ref: string, commit: string, advertised: ReadonlyMap<string, string>, port: PeerPurgeReadPort): Promise<PendingPurge | undefined> {
  try {
    const raw = await port.payload(commit);
    const announcement = decodePurgeAnnouncement(raw.announcement), binding = decodePurgeRemoteBinding(raw.binding);
    if (`refs/heads/amem-purge/${binding.predecessor.epoch}` !== ref || hashJSON(announcement) !== binding.announcement
      || compilePurgeBindingGitObjects(canonicalPurgeBytes(announcement), canonicalPurgeBytes(binding)).commit !== commit) return;
    const candidate = { commit, announcement, binding }, unique = new Set<string>();
    const ownPublication = port.publishedByLocalCut?.(candidate) === true;
    let anchored = ownPublication;
    for (const realm of binding.realms) {
      const predecessor = purgePredecessorRef(realm.realm), predecessorAdvertised = advertised.get(predecessor);
      const successor = purgeSuccessorRef(binding.successor.generation, realm.realm), successorHead = advertised.get(successor);
      const retained = ownPublication ? realm.predecessor : await port.retainedPredecessor(predecessor);
      if (retained === undefined || (retained !== null && !OID.test(retained)) || unique.has(predecessor)
        || (predecessorAdvertised !== undefined && predecessorAdvertised !== realm.predecessor)
        || (retained === null && (realm.realm === "user" || !port.unadmittedProject?.(realm.realm)))
        || (retained !== realm.predecessor && (predecessorAdvertised !== realm.predecessor
          || !await port.verifyPredecessor?.(predecessor, realm.realm, binding.predecessor.generation, retained, realm.predecessor)))
        || (ownPublication && predecessorAdvertised !== undefined
          && !await port.verifyPublishedSnapshot?.(predecessor, realm.realm, realm.predecessor, realm.successor, candidate))
        || !successorHead || !OID.test(successorHead)
        || !await port.verifySuccessor(successor, realm.successor, successorHead, candidate)) return;
      anchored ||= retained !== null;
      unique.add(predecessor);
    }
    if (!anchored || [...advertised.keys()].some(ref => /^refs\/heads\/amem\/(?:u$|p\/)/.test(ref) && !unique.has(ref))) return;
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
    const candidate = await verifyAnnouncement(ref, oid, advertised, port);
    if (!candidate) continue;
    if (pending) return { status: { status: "advertised" } };
    pending = candidate;
  }
  return pending ? { pending, status: { status: "pending", announcement: pending.binding.announcement,
    entries: pending.announcement.removed.length, realms: pending.binding.realms.length } }
    : { status: { status: "advertised" } };
}

/** The advertisement does not reveal the binding tree. Bound the superset of named successor objects. */
export function advertisedPurgeObjects(advertised: ReadonlyMap<string, string>): string[] {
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
