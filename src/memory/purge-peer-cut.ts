import { join } from "node:path";
import { previewOwnedSyncPlacementSources, previewSyncPlacementSources } from "./sync-placement-capture.ts";
import { withPlacementActivationFences } from "./sync-placement-activation-locks.ts";
import { remotePurgeRefusal } from "./purge-remote-refusal.ts";
import { canonicalJSON, hashJSON, writeProfileJSON } from "./generation.ts";
import { applyPurge, readFinishedRemotePurge, readPrivatePurgeText } from "./purge-generation.ts";
import { planPeerLocalPurge, type PurgeRow } from "./purge-plan.ts";
import { canonicalPurgeBytes, REMOTE_PURGE_MAX_BYTES } from "./purge-remote-format.ts";
import type { PendingPurge } from "./purge-peer.ts";

const SCHEMA = "agent-mem.peer-purge-plan/v1";
const unavailable = (): never => {
  throw remotePurgeRefusal("peer plan changed");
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
  // An all-absent peer still needs a new local epoch so the old publication proofs never acquire new ref meanings.
  return applyPurge(home, current.local, {}, pending.announcement.removed);
}

/** A chain preview binds each approved local removal and the first local epoch. */
export function previewPeerPurgeChain(home: string, chain: readonly PendingPurge[]) {
  const seen = new Set<string>();
  const steps = chain.map(pending => {
    const { local: plan } = local(home, pending);
    const removed = plan.remove.filter(row => {
      if (seen.has(row.id)) return false;
      seen.add(row.id);
      return true;
    });
    return { commit: pending.commit, announcement: pending.binding.announcement, removed, source: plan.source };
  });
  const body = { schema: "agent-mem.peer-purge-chain-plan/v1", steps };
  return { ...body, seal: hashJSON(body) };
}

const chainReceiptFile = "purge-peer-chain-receipt.json";
export function peerPurgeChainRecorded(home: string, chain: readonly PendingPurge[], cut: ReturnType<typeof readFinishedRemotePurge>): boolean {
  const body = { schema: "agent-mem.peer-purge-chain-receipt/v1", commits: chain.map(step => step.commit), localReceipt: cut.localReceipt };
  try {
    return readPrivatePurgeText(join(home, chainReceiptFile), 4096) === canonicalJSON({ ...body, seal: hashJSON(body) }) + "\n";
  } catch { return false; }
}

export async function confirmPeerPurgeChain(home: string, bytes: Uint8Array, read: () => Promise<{
  pending: PendingPurge; chain?: readonly PendingPurge[];
}>) {
  if (bytes.byteLength === 0 || bytes.byteLength > REMOTE_PURGE_MAX_BYTES) return unavailable();
  const initial = await read(), chain = initial.chain;
  if (!chain || chain.length < 2) return unavailable();
  const approved = previewPeerPurgeChain(home, chain);
  if (!canonicalPurgeBytes(approved).equals(bytes)) return unavailable();
  const commits = chain.map(step => step.commit);
  const compare = async () => {
    const next = await read();
    if (canonicalJSON(next.chain?.map(step => step.commit) ?? []) !== canonicalJSON(commits)) return unavailable();
  };
  let result: Awaited<ReturnType<typeof applyPurge>> | undefined;
  for (const [index, pending] of chain.entries()) {
    await compare();
    const { local: plan } = local(home, pending);
    const expected = approved.steps[index]!;
    if ((!index && canonicalJSON(plan.source) !== canonicalJSON(expected.source))
      || canonicalJSON(plan.remove) !== canonicalJSON(expected.removed)) return unavailable();
    result = await applyPurge(home, plan, {}, pending.announcement.removed);
  }
  if (!result) return unavailable();
  const cut = readFinishedRemotePurge(home), source = previewSyncPlacementSources(home);
  if (source.activeHead !== cut.successor.epoch) return unavailable();
  await withPlacementActivationFences(home, source.directories, async (_mutation, owner) => {
    await compare();
    const verified = previewOwnedSyncPlacementSources(home, owner);
    if (verified.activeHead !== cut.successor.epoch || readFinishedRemotePurge(home).localReceipt !== cut.localReceipt) return unavailable();
    const body = { schema: "agent-mem.peer-purge-chain-receipt/v1", commits, localReceipt: cut.localReceipt };
    writeProfileJSON(join(home, chainReceiptFile), { ...body, seal: hashJSON(body) });
  });
  return result;
}

export async function confirmConfiguredPeerPurge(home: string, bytes: Uint8Array, read: () => Promise<{
  pending: PendingPurge; chain?: readonly PendingPurge[];
}>) {
  const proof = await read();
  return proof.chain && proof.chain.length > 1 ? confirmPeerPurgeChain(home, bytes, read)
    : confirmPeerPurge(home, bytes, async () => {
      const current = await read();
      if (current.chain && current.chain.length > 1) return unavailable();
      return current.pending;
    });
}
