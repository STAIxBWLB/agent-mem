import { peerPurgeChainRecorded } from "./purge-peer-cut.ts";
import { remotePurgeRefusal } from "./purge-remote-refusal.ts";
import { canonicalJSON, hashJSON } from "./generation.ts";
import { readFinishedRemotePurge } from "./purge-generation.ts";
import { previewOwnedPurgeSources, previewPurgeSources } from "./sync-placement-capture.ts";
import type { PlacementActivationOwner } from "./sync-placement-activation-proof.ts";
import { withPlacementActivationFences } from "./sync-placement-activation-locks.ts";
import { activePlacementWriterContext } from "../sync-placement-writer-context.ts";
import { writeSuccessorRebind, decodeSuccessorRebind, sealSuccessorRebind } from "./purge-rebind.ts";
import { readConfiguredPendingPurge } from "./purge-peer-configured.ts";
import { purgeSuccessorRef } from "./purge-peer.ts";
import { planPeerLocalPurge } from "./purge-plan.ts";

const unavailable = (): never => {
  throw remotePurgeRefusal("rebind proof differs");
};

type ReadProof = () => Promise<Pick<Awaited<ReturnType<typeof readConfiguredPendingPurge>>, "pending" | "remote" | "advertisement"> & Partial<Pick<Awaited<ReturnType<typeof readConfiguredPendingPurge>>, "chain" | "prior">>>;
export async function previewConfiguredSuccessorRebind(home: string, ownRoot: string, read: ReadProof, owner?: PlacementActivationOwner) {
  const proof = await read(), cut = readFinishedRemotePurge(home);
  const known = new Map<string, string>();
  const chain = proof.chain ?? [proof.pending];
  // Collect membership first, but defer every refusal until the complete source proof has succeeded.
  let conflict = false, present = false;
  for (const row of [...(proof.prior?.removed ?? []), ...chain.flatMap(step => step.announcement.removed)]) {
    if (known.has(row.id) && known.get(row.id) !== row.rowHash) conflict = true;
    known.set(row.id, row.rowHash);
  }
  const visit = (row: { id: string }) => { if (known.has(row.id)) present = true; };
  const source = owner ? previewOwnedPurgeSources(home, owner, visit) : previewPurgeSources(home, visit);
  if (chain.length > 1 && !peerPurgeChainRecorded(home, chain, cut)) return unavailable();
  if (conflict || known.size > 1000) return unavailable();
  const removed = [...known].map(([id, rowHash]) => ({ id, rowHash })).sort((a, b) => a.id.localeCompare(b.id));
  if (source.activeHead !== cut.successor.epoch || cut.removed.some(item => known.get(item.id) !== item.rowHash)) return unavailable();
  // A complete local source proves all selected rows gone. Dependency closure was reviewed during the cut.
  if (present) return unavailable();
  if (!owner && planPeerLocalPurge(home, removed).remove.length) return unavailable();
  const writers = activePlacementWriterContext(home, ownRoot);
  const heads = proof.pending.binding.realms.map(realm => {
    const oid = proof.advertisement.get(purgeSuccessorRef(proof.pending.binding.successor.generation, realm.realm));
    if (!oid) return unavailable();
    return { realm: realm.realm, oid };
  });
  source.assertSourcesUnchanged(); writers.attest();
  return sealSuccessorRebind({ localEpoch: cut.successor.epoch, localGeneration: cut.successor.generation, localReceipt: cut.localReceipt,
    remote: proof.remote, repository: proof.pending.binding.repository, announcement: proof.pending.binding.announcement,
    bindingCommit: proof.pending.commit, successorGeneration: proof.pending.binding.successor.generation,
    successorEpoch: proof.pending.binding.successor.epoch, policy: source.base.policyHash,
    writers: hashJSON(writers.measurement.writers), heads, removed }, "parent" in proof.pending.binding);
}

export async function confirmConfiguredSuccessorRebind(home: string, ownRoot: string, bytes: Uint8Array, read: ReadProof) {
  const approved = decodeSuccessorRebind(bytes), preview = await previewConfiguredSuccessorRebind(home, ownRoot, read);
  if (canonicalJSON(preview) !== canonicalJSON(approved)) return unavailable();
  const dirs = previewPurgeSources(home).directories;
  return withPlacementActivationFences(home, dirs, async (_mutation, owner) => {
    const proof = await read();
    return writeSuccessorRebind(home, approved, owner, () => previewConfiguredSuccessorRebind(home, ownRoot, read, owner),
      "parent" in proof.pending.binding);
  });
}
