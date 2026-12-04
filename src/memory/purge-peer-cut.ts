import { canonicalJSON, hashJSON } from "./generation.ts";
import { applyPurge } from "./purge-generation.ts";
import { planPeerLocalPurge, type PurgeRow } from "./purge-plan.ts";
import { canonicalPurgeBytes, REMOTE_PURGE_MAX_BYTES } from "./purge-remote-format.ts";
import type { PendingPurge } from "./purge-peer.ts";

const SCHEMA = "agent-mem.peer-purge-plan/v1";
const unavailable = (): never => {
  throw new Error("Peer purge refused (local plan or announcement changed); run amem purge remote --peer --out with a new plan file.");
};

interface PeerBody {
  schema: typeof SCHEMA;
  binding: string;
  announcement: string;
  localSeal: string;
  removed: PurgeRow[];
}
export interface PeerPurgePlan extends PeerBody { seal: string }

function local(home: string, pending: PendingPurge) {
  const plan = planPeerLocalPurge(home, pending.announcement.removed);
  const body: PeerBody = { schema: SCHEMA, binding: pending.commit, announcement: pending.binding.announcement,
    localSeal: plan.seal, removed: plan.remove };
  return { local: plan, plan: { ...body, seal: hashJSON(body) } };
}

export function previewPeerPurge(home: string, pending: PendingPurge): PeerPurgePlan {
  return local(home, pending).plan;
}

export async function confirmPeerPurge(home: string, bytes: Uint8Array, readPending: () => Promise<PendingPurge>) {
  if (bytes.byteLength === 0 || bytes.byteLength > REMOTE_PURGE_MAX_BYTES) return unavailable();
  const pending = await readPending(), current = local(home, pending);
  // Exact canonical comparison is stronger than accepting any client-supplied subset or local closure.
  if (!canonicalPurgeBytes(current.plan).equals(bytes)) return unavailable();
  if (!current.local.remove.length) return { binding: pending.commit, announcement: pending.binding.announcement, removed: [] };
  return applyPurge(home, current.local, {}, pending.announcement.removed);
}
