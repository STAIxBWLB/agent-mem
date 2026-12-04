import { remotePurgeRefusal } from "./purge-remote-refusal.ts";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { canonicalJSON, hashJSON, readProfileJSON, writeProfileJSON } from "./generation.ts";
import { purgeSuccessorRef } from "./purge-peer.ts";
import { purgePublicationRefusal, PURGE_PUBLICATION_BLOCKED } from "./purge-intent.ts";
import { assertPlacementActivationOwner, type PlacementActivationOwner } from "./sync-placement-activation-proof.ts";

const FILE = "purge-successor-binding.json";
const SCHEMA = "agent-mem.purge-successor-binding/v1";
const MAX_BYTES = 128 * 1024;
const ID = /^[a-f0-9]{32}$/, HASH = /^[a-f0-9]{64}$/, OID = /^[a-f0-9]{40}$/;
const unavailable = (): never => {
  throw remotePurgeRefusal("rebind proof unavailable");
};

interface RebindBody {
  schema: typeof SCHEMA;
  localGeneration: string;
  localEpoch: string;
  localReceipt: string;
  remote: string;
  repository: string;
  announcement: string;
  bindingCommit: string;
  successorGeneration: string;
  successorEpoch: string;
  policy: string;
  writers: string;
  heads: { realm: string; oid: string }[];
  removed: { id: string; rowHash: string }[];
}

export interface SuccessorRebindPlan extends RebindBody { seal: string }
const fields = ["schema", "localGeneration", "localEpoch", "localReceipt", "remote", "repository", "announcement",
  "bindingCommit", "successorGeneration", "successorEpoch", "policy", "writers", "heads", "removed", "seal"];

function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== keys.length
    || !keys.every(key => Object.hasOwn(value, key))) return unavailable();
  return value as Record<string, unknown>;
}
function hex(value: unknown, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) return unavailable();
  return value;
}

export function decodeSuccessorRebind(bytes: Uint8Array): SuccessorRebindPlan {
  try {
    if (!bytes.length || bytes.length > MAX_BYTES) return unavailable();
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const row = exact(JSON.parse(text), fields);
    if (row.schema !== SCHEMA || canonicalJSON(row) + "\n" !== text
      || !Array.isArray(row.heads) || !row.heads.length || row.heads.length > 256) return unavailable();
    let previous = "";
    const heads = row.heads.map(value => {
      const item = exact(value, ["realm", "oid"]), realm = item.realm === "user" ? "user" : hex(item.realm, HASH);
      if (realm <= previous) return unavailable();
      previous = realm;
      return { realm, oid: hex(item.oid, OID) };
    });
    if (!Array.isArray(row.removed) || !row.removed.length || row.removed.length > 1000) return unavailable();
    let previousId = "";
    const removed = row.removed.map(value => {
      const item = exact(value, ["id", "rowHash"]), id = hex(item.id, ID);
      if (id <= previousId) return unavailable();
      previousId = id;
      return { id, rowHash: hex(item.rowHash, HASH) };
    });
    const body: RebindBody = {
      schema: SCHEMA, localGeneration: hex(row.localGeneration, ID), localEpoch: hex(row.localEpoch, HASH),
      localReceipt: hex(row.localReceipt, HASH), remote: hex(row.remote, HASH), repository: hex(row.repository, HASH),
      announcement: hex(row.announcement, HASH), bindingCommit: hex(row.bindingCommit, OID),
      successorGeneration: hex(row.successorGeneration, ID), successorEpoch: hex(row.successorEpoch, HASH),
      policy: hex(row.policy, HASH), writers: hex(row.writers, HASH), heads, removed,
    };
    const seal = hex(row.seal, HASH);
    if (seal !== hashJSON(body)) return unavailable();
    return { ...body, seal };
  } catch { return unavailable(); }
}

export function sealSuccessorRebind(input: Omit<RebindBody, "schema">): SuccessorRebindPlan {
  const body: RebindBody = { ...input, schema: SCHEMA };
  return decodeSuccessorRebind(Buffer.from(canonicalJSON({ ...body, seal: hashJSON(body) }) + "\n"));
}

export function readSuccessorRebind(home: string): SuccessorRebindPlan | undefined {
  const file = join(home, FILE);
  if (!lstatSync(file, { throwIfNoEntry: false })) return undefined;
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { return unavailable(); }
  const stamp = (value: ReturnType<typeof fstatSync>) => [value.dev, value.ino, value.nlink, value.size, value.mode, value.mtimeMs, value.ctimeMs].join(":");
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.uid !== process.getuid?.() || before.nlink !== 1 || (before.mode & 0o777) !== 0o600
      || before.size < 1 || before.size > MAX_BYTES) return unavailable();
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const size = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!size) return unavailable();
      offset += size;
    }
    if (stamp(fstatSync(fd)) !== stamp(before) || stamp(lstatSync(file)) !== stamp(before)) return unavailable();
    return decodeSuccessorRebind(bytes);
  } finally { closeSync(fd); }
}

/** A scoped resolver. A rebound peer's local generation need not equal the remote generation. */
export function successorRefFor(record: SuccessorRebindPlan, realm: string): string {
  if (!record.heads.some(head => head.realm === realm)) return unavailable();
  return purgeSuccessorRef(record.successorGeneration, realm);
}

/** The old block stays on disk so binaries without this record cannot resume publication. */
export async function writeSuccessorRebind(home: string, plan: SuccessorRebindPlan, owner: PlacementActivationOwner,
  revalidate: () => Promise<SuccessorRebindPlan>): Promise<SuccessorRebindPlan> {
  assertPlacementActivationOwner(owner, home);
  if (purgePublicationRefusal(home) !== PURGE_PUBLICATION_BLOCKED
    || canonicalJSON(plan) !== canonicalJSON(await revalidate())) return unavailable();
  assertPlacementActivationOwner(owner, home);
  const previous = readSuccessorRebind(home);
  if (previous) {
    if (canonicalJSON(previous) !== canonicalJSON(plan)) return unavailable();
    return previous;
  }
  writeProfileJSON(join(home, FILE), plan);
  const read = readSuccessorRebind(home);
  if (!read || read.seal !== plan.seal) return unavailable();
  return read;
}

export function successorBindingForHome(home: string, profile: { generation?: string; placementHead?: string; publicationFormat?: string }): SuccessorRebindPlan | undefined {
  if (profile.publicationFormat !== "agent-mem.sync-placement/v1" || purgePublicationRefusal(home) !== PURGE_PUBLICATION_BLOCKED) return;
  try {
    const binding = readSuccessorRebind(home);
    return binding?.localGeneration === profile.generation && binding?.localEpoch === profile.placementHead ? binding : undefined;
  } catch { return undefined; }
}


export function currentSuccessorBinding(home: string): SuccessorRebindPlan | undefined {
  try {
    const profile = readProfileJSON(join(home, "profile.json"), 4096) as { generation?: string; placementHead?: string; publicationFormat?: string } | undefined;
    return profile && successorBindingForHome(home, profile);
  } catch { return undefined; }
}
