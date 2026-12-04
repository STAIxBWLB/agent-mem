import { canonicalJSON, hashJSON } from "./generation.ts";

export const REMOTE_PURGE_MAX_BYTES = 256 * 1024;
const ID = /^[a-f0-9]{32}$/, HASH = /^[a-f0-9]{64}$/, OID = /^[a-f0-9]{40}$/;
const ROW_LIMIT = 1000, REALM_LIMIT = 256;
const ANNOUNCEMENT = "agent-mem.purge-announcement/v1";
const BINDING = "agent-mem.purge-remote-binding/v1";
const BINDING_V2 = "agent-mem.purge-remote-binding/v2";
const QUALIFIED_PURGE_ENABLED = false;
export const testQualifiedPurgeCapability = Symbol("qualified purge fixture");
export function qualifiedPurgeEnabled(capability?: symbol): boolean {
  return QUALIFIED_PURGE_ENABLED || capability === testQualifiedPurgeCapability;
}
const PLAN = "agent-mem.purge-remote-plan/v1";
export const invalidRemotePurge = (): never => {
  throw new Error("Remote purge proof is invalid or exceeds its bound; run amem purge remote --out with a new plan file.");
};

export interface PurgeAnnouncementV1 {
  schema: typeof ANNOUNCEMENT;
  removed: { id: string; rowHash: string }[];
}
export interface PurgeRemoteBindingV1 {
  schema: typeof BINDING;
  repository: string;
  predecessor: { generation: string; epoch: string };
  successor: { generation: string; epoch: string };
  announcement: string;
  realms: { realm: string; predecessor: string; successor: string }[];
}
export interface PurgeBindingParent { bindingCommit: string; predecessorEpoch: string }
export interface PurgeRemoteBindingV2 extends Omit<PurgeRemoteBindingV1, "schema"> {
  schema: typeof BINDING_V2;
  parent: PurgeBindingParent;
}
export type PurgeRemoteBinding = PurgeRemoteBindingV1 | PurgeRemoteBindingV2;
export interface RemotePurgePlan {
  schema: typeof PLAN;
  localReceipt: string;
  writerProof: string;
  policy: string;
  fence: string;
  announcement: PurgeAnnouncementV1;
  binding: PurgeRemoteBinding;
  bindingCommit: string;
  seal: string;
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) return invalidRemotePurge();
  return value as Record<string, unknown>;
}
function hex(value: unknown, pattern: RegExp): string {
  return typeof value === "string" && pattern.test(value) ? value : invalidRemotePurge();
}
function ordered<T>(value: unknown, max: number, item: (value: unknown) => T, key: (value: T) => string): T[] {
  if (!Array.isArray(value) || !value.length || value.length > max) return invalidRemotePurge();
  let prior = "";
  return value.map(value => {
    const result = item(value), current = key(result);
    if (current <= prior) return invalidRemotePurge();
    prior = current;
    return result;
  });
}
function announcement(value: unknown): PurgeAnnouncementV1 {
  const row = record(value, ["schema", "removed"]);
  if (row.schema !== ANNOUNCEMENT) return invalidRemotePurge();
  const removed = ordered(row.removed, ROW_LIMIT, item => {
    const row = record(item, ["id", "rowHash"]);
    return { id: hex(row.id, ID), rowHash: hex(row.rowHash, HASH) };
  }, row => row.id);
  return { schema: ANNOUNCEMENT, removed };
}
function binding(value: unknown): PurgeRemoteBinding {
  const schema = (value as { schema?: unknown } | null)?.schema;
  if (schema !== BINDING && schema !== BINDING_V2) return invalidRemotePurge();
  const row = record(value, ["schema", "repository", "predecessor", "successor", "announcement", "realms", ...(schema === BINDING_V2 ? ["parent"] : [])]);
  const epoch = (item: unknown) => {
    const row = record(item, ["generation", "epoch"]);
    return { generation: hex(row.generation, ID), epoch: hex(row.epoch, HASH) };
  };
  const predecessor = epoch(row.predecessor), successor = epoch(row.successor);
  if (predecessor.epoch === successor.epoch || predecessor.generation === successor.generation) return invalidRemotePurge();
  const realms = ordered(row.realms, REALM_LIMIT, item => {
    const row = record(item, ["realm", "predecessor", "successor"]);
    const realm = row.realm === "user" ? "user" : hex(row.realm, HASH);
    const predecessor = hex(row.predecessor, OID), successor = hex(row.successor, OID);
    // An unchanged parentless survivor tree can have the same OID in a different namespace.
    if (schema === BINDING && predecessor === successor) return invalidRemotePurge();
    return { realm, predecessor, successor };
  }, row => row.realm);
  const common = { repository: hex(row.repository, HASH), predecessor, successor, announcement: hex(row.announcement, HASH), realms };
  if (schema === BINDING) return { schema, ...common };
  const parent = record(row.parent, ["bindingCommit", "predecessorEpoch"]);
  const predecessorEpoch = hex(parent.predecessorEpoch, HASH);
  if (predecessorEpoch === predecessor.epoch || predecessorEpoch === successor.epoch) return invalidRemotePurge();
  return { schema, ...common, parent: { bindingCommit: hex(parent.bindingCommit, OID), predecessorEpoch } };
}

export function canonicalPurgeBytes(value: unknown): Buffer {
  const bytes = Buffer.from(canonicalJSON(value) + "\n");
  return bytes.length <= REMOTE_PURGE_MAX_BYTES ? bytes : invalidRemotePurge();
}
function decode<T>(bytes: Uint8Array, interpret: (value: unknown) => T): T {
  if (!bytes.byteLength || bytes.byteLength > REMOTE_PURGE_MAX_BYTES) return invalidRemotePurge();
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), value = interpret(JSON.parse(text));
    if (canonicalPurgeBytes(value).toString("utf8") !== text) return invalidRemotePurge();
    return value;
  } catch { return invalidRemotePurge(); }
}

export function decodePurgeAnnouncement(bytes: Uint8Array): PurgeAnnouncementV1 { return decode(bytes, announcement); }
export function decodePurgeRemoteBinding(bytes: Uint8Array): PurgeRemoteBinding { return decode(bytes, binding); }
export function makePurgeAnnouncement(removed: readonly PurgeAnnouncementV1["removed"][number][]): PurgeAnnouncementV1 {
  return announcement({ schema: ANNOUNCEMENT, removed: [...removed].sort((a, b) => a.id.localeCompare(b.id)) });
}
export function makePurgeRemoteBinding(input: Omit<PurgeRemoteBindingV1, "schema">): PurgeRemoteBindingV1 {
  return binding({ ...input, schema: BINDING }) as PurgeRemoteBindingV1;
}
export function makeQualifiedPurgeRemoteBinding(input: Omit<PurgeRemoteBindingV2, "schema">): PurgeRemoteBindingV2 {
  return binding({ ...input, schema: BINDING_V2 }) as PurgeRemoteBindingV2;
}
export function decodeRemotePurgePlan(bytes: Uint8Array): RemotePurgePlan {
  return decode(bytes, value => {
    const row = record(value, ["schema", "localReceipt", "writerProof", "policy", "fence", "announcement", "binding", "bindingCommit", "seal"]);
    if (row.schema !== PLAN) return invalidRemotePurge();
    const body: Omit<RemotePurgePlan, "seal"> = {
      schema: PLAN, localReceipt: hex(row.localReceipt, HASH), writerProof: hex(row.writerProof, HASH),
      policy: hex(row.policy, HASH), fence: hex(row.fence, HASH), announcement: announcement(row.announcement), binding: binding(row.binding),
      bindingCommit: hex(row.bindingCommit, OID),
    };
    const seal = hex(row.seal, HASH);
    if (hashJSON(body) !== seal || body.binding.announcement !== hashJSON(body.announcement)) return invalidRemotePurge();
    return { ...body, seal };
  });
}
export function makeRemotePurgePlan(input: Omit<RemotePurgePlan, "schema" | "seal">): RemotePurgePlan {
  const body = { ...input, schema: PLAN };
  return decodeRemotePurgePlan(canonicalPurgeBytes({ ...body, seal: hashJSON(body) }));
}
