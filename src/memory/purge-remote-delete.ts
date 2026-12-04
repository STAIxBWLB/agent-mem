import { canonicalJSON, hashJSON } from "./generation.ts";
import { readFinishedRemotePurge } from "./purge-generation.ts";
import { canonicalPurgeBytes, decodePurgeRemoteBinding, makePurgeAnnouncement, qualifiedPurgeEnabled, REMOTE_PURGE_MAX_BYTES, type PurgeRemoteBinding } from "./purge-remote-format.ts";
import { readConfiguredPendingPurge } from "./purge-peer-configured.ts";
import { purgePredecessorRef, purgeSuccessorRef, type PendingPurge } from "./purge-peer.ts";
import { fetchDeletionAppHttp, fetchRemotePurgeHttp, verifyRemotePurgeFence, type RemotePurgeHttp } from "./purge-remote-fence.ts";
import { deleteExactPurgeHeads, ordinaryPurgeGitEnv, purgeRemoteGit } from "./purge-remote-git.ts";
import { readPurgeDeletionDescriptor, withPurgeDeletionToken, type DeletionAppHttp } from "./purge-github-app.ts";
import { previewOwnedSyncPlacementSources, previewSyncPlacementSources } from "./sync-placement-capture.ts";
import { withPlacementActivationFences } from "./sync-placement-activation-locks.ts";
import { compilePlacementGitObjects } from "./sync-placement-git.ts";
import { restrictedPurgeSuccessorFiles } from "./purge-remote.ts";
import { outboundPolicyEvaluator } from "./sync-screen.ts";
import { realPath } from "./platform.ts";
import { verifyReboundPredecessor } from "./purge-remote-configured.ts";
import { readSuccessorRebind } from "./purge-rebind.ts";
import { remotePurgeRefusal as refuse } from "./purge-remote-refusal.ts";

const SCHEMA = "agent-mem.purge-remote-deletion-plan/v1";
const OID = /^[a-f0-9]{40}$/, HASH = /^[a-f0-9]{64}$/;
const changed = (): never => { throw refuse("deletion changed"); };
const noProof = (): never => { throw refuse("deletion proof"); };
export interface RemoteDeletionPlan {
  schema: typeof SCHEMA;
  localReceipt: string;
  remote: string;
  fence: string;
  binding: PurgeRemoteBinding;
  bindingCommit: string;
  predecessorGeneration?: string;
  seal: string;
}

export interface RemoteDeletionReceipt {
  schema: "agent-mem.purge-remote-deletion-receipt/v1";
  plan: string;
  bindingCommit: string;
  predecessorRefsAbsent: number;
  unreached: readonly string[];
  next: string;
}

type Head = { ref: string; oid: string };
export interface RemoteDeletionOptions {
  env: NodeJS.ProcessEnv;
  http?: RemotePurgeHttp;
  appHttp?: DeletionAppHttp;
  transport?: ReturnType<typeof purgeRemoteGit>;
  deleteHeads?: (remote: string, token: string, heads: readonly Head[], fixture: boolean, predecessorGeneration?: string) => Promise<void>;
  capability?: symbol;
}

export function decodeRemoteDeletionPlan(bytes: Uint8Array): RemoteDeletionPlan {
  try {
    if (bytes.length === 0 || bytes.length > REMOTE_PURGE_MAX_BYTES) throw refuse("deletion plan");
    const plan = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as RemoteDeletionPlan;
    if (!plan || plan.schema !== SCHEMA || ![plan.fence, plan.localReceipt, plan.remote, plan.seal].every(value => typeof value === "string" && HASH.test(value))
      || typeof plan.bindingCommit !== "string" || !OID.test(plan.bindingCommit)) throw refuse("deletion plan");
    const binding = decodePurgeRemoteBinding(canonicalPurgeBytes(plan.binding));
    const keys = ["binding", "bindingCommit", "fence", "localReceipt", "remote", "schema", "seal",
      ...(binding.schema === "agent-mem.purge-remote-binding/v2" ? ["predecessorGeneration"] : [])].sort();
    if (Object.keys(plan).sort().join(",") !== keys.join(",")
      || (binding.schema === "agent-mem.purge-remote-binding/v2"
        ? typeof plan.predecessorGeneration !== "string" || !/^[a-f0-9]{32}$/.test(plan.predecessorGeneration)
        : plan.predecessorGeneration !== undefined)) throw refuse("deletion plan");
    const { seal, ...body } = plan;
    if (seal !== hashJSON(body) || !Buffer.from(bytes).equals(canonicalPurgeBytes(plan))) throw refuse("deletion plan");
    return plan;
  } catch { throw refuse("deletion plan"); }
}

function exactHeads(plan: RemoteDeletionPlan, refs: ReadonlyMap<string, string>): Head[] {
  const { binding, bindingCommit } = plan;
  const namespace = binding.schema === "agent-mem.purge-remote-binding/v2" ? plan.predecessorGeneration : undefined;
  if (binding.schema === "agent-mem.purge-remote-binding/v2" && !namespace) return noProof();
  if (refs.get(`refs/heads/amem-purge/${binding.predecessor.epoch}`) !== bindingCommit) return noProof();
  if ("parent" in binding && refs.get(`refs/heads/amem-purge/${binding.parent.predecessorEpoch}`) !== binding.parent.bindingCommit)
    return noProof();
  const expected = new Map<string, string>();
  for (const realm of binding.realms) {
    if (refs.get(purgeSuccessorRef(binding.successor.generation, realm.realm)) !== realm.successor) return noProof();
    const ref = purgePredecessorRef(realm.realm, namespace);
    if (expected.has(ref)) return noProof();
    expected.set(ref, realm.predecessor);
  }
  const remaining: Head[] = [];
  for (const [ref, oid] of refs) {
    if (namespace
      ? !ref.startsWith(`refs/heads/amem-next/${namespace}/`)
      : !/^refs\/heads\/amem\/(?:u$|p\/)/.test(ref)) continue;
    if (expected.get(ref) !== oid) return changed();
    remaining.push({ ref, oid });
  }
  return remaining;
}

async function deletionProof(home: string, appId: number, options: RemoteDeletionOptions, approved?: RemoteDeletionPlan) {
  const local = readFinishedRemotePurge(home);
  const matchesLocalCut = ({ binding, announcement }: PendingPurge) =>
    canonicalJSON(local.predecessor) === canonicalJSON(binding.predecessor)
    && canonicalJSON(local.successor) === canonicalJSON(binding.successor)
    && canonicalJSON(makePurgeAnnouncement(local.removed)) === canonicalJSON(announcement);
  const http = options.http ?? fetchRemotePurgeHttp, permits = outboundPolicyEvaluator(home);
  const localRebind = readSuccessorRebind(home, local.predecessor.epoch);
  if (localRebind && !qualifiedPurgeEnabled(options.capability)) throw refuse("qualified purge disabled");
  const proof = await readConfiguredPendingPurge(home, options.env, { http, transport: options.transport,
    matchesLocalCut, capability: options.capability, expectedCommit: approved?.bindingCommit,
    inspectAdvertisement: approved ? refs => { exactHeads(approved, refs); } : undefined,
    verifySnapshot(realm, history, successor, { announcement }) {
      const omitted = new Map(announcement.removed.map(row => [row.id, row.rowHash]));
      const files = restrictedPurgeSuccessorFiles(realm, history, omitted, row => permits(row as unknown as Record<string, unknown>).ok);
      return compilePlacementGitObjects(files, null, 0).commit === successor;
    } });
  if (!matchesLocalCut(proof.pending)) return noProof();
  const { binding, commit: bindingCommit } = proof.pending;
  const predecessorGeneration = "parent" in binding ? proof.predecessorGeneration : undefined;
  if (localRebind && !("parent" in binding)) return noProof();
  let retiredGenerations: readonly string[] | undefined;
  if ("parent" in binding) {
    if (!localRebind) return noProof();
    const verified = await verifyReboundPredecessor(home, local, proof.target.cloneUrl, proof.advertisement,
      options.transport ?? purgeRemoteGit(proof.target.cloneUrl, ordinaryPurgeGitEnv(options.env)), approved !== undefined);
    if (!verified || verified.generation !== predecessorGeneration
      || verified.bindingCommit !== binding.parent.bindingCommit || verified.predecessorEpoch !== binding.parent.predecessorEpoch)
      return noProof();
    retiredGenerations = verified.retiredGenerations;
  }
  const branches = binding.realms.map(realm => purgePredecessorRef(realm.realm, predecessorGeneration).slice("refs/heads/".length));
  const protectedRefs = ["u", "p/probe", "p/nested/probe"].map(suffix => `amem-next/${binding.successor.generation}/${suffix}`);
  protectedRefs.push(`amem-purge/${binding.predecessor.epoch}`);
  protectedRefs.push(...binding.realms.map(realm => `amem-next/${binding.successor.generation}/${realm.realm === "user" ? "u" : `p/${realm.realm}`}`));
  const fence = await verifyRemotePurgeFence(proof.target, options.env, http, branches, appId,
    predecessorGeneration ? { generation: predecessorGeneration, successorGeneration: binding.successor.generation,
      bindingEpoch: binding.predecessor.epoch, protectedRefs, retiredGenerations } : undefined);
  if (fence.repository !== binding.repository) return noProof();
  const body = { schema: SCHEMA, localReceipt: local.localReceipt, remote: proof.remote, fence: fence.fence, binding, bindingCommit,
    ...(predecessorGeneration ? { predecessorGeneration } : {}) } as const;
  const plan = { ...body, seal: hashJSON(body) };
  if (approved && canonicalJSON(approved) !== canonicalJSON(plan)) return changed();
  const remaining = exactHeads(plan, proof.advertisement);
  proof.assertCurrent();
  return { plan, remaining, target: proof.target, repositoryId: fence.repositoryId, assertCurrent: proof.assertCurrent };
}

export async function previewPredecessorDeletion(homeInput: string, descriptorFile: string, options: RemoteDeletionOptions): Promise<RemoteDeletionPlan> {
  const home = realPath(homeInput);
  const app = readPurgeDeletionDescriptor(descriptorFile, home);
  const source = previewSyncPlacementSources(home), proof = await deletionProof(home, app.appId, options);
  if (source.activeHead !== proof.plan.binding.successor.epoch) return noProof();
  source.assertSourcesUnchanged(); proof.assertCurrent();
  return proof.plan;
}

const receipt = (plan: RemoteDeletionPlan): RemoteDeletionReceipt => ({
  schema: "agent-mem.purge-remote-deletion-receipt/v1", plan: plan.seal, bindingCommit: plan.bindingCommit,
  predecessorRefsAbsent: plan.binding.realms.length,
  unreached: ["provider retention and garbage collection", "other machines and historical copies"],
  next: "Rotate or revoke the leaked credential.",
});

export async function confirmPredecessorDeletion(homeInput: string, bytes: Uint8Array, descriptorFile: string,
  options: RemoteDeletionOptions): Promise<RemoteDeletionReceipt> {
  const home = realPath(homeInput), approved = decodeRemoteDeletionPlan(bytes);
  const app = readPurgeDeletionDescriptor(descriptorFile, home);
  const directories = previewSyncPlacementSources(home).directories;
  return withPlacementActivationFences(home, directories, async (_mutation, owner) => {
    const source = previewOwnedSyncPlacementSources(home, owner);
    if (source.activeHead !== approved.binding.successor.epoch) return noProof();
    const initial = await deletionProof(home, app.appId, options, approved);
    if (!initial.remaining.length) return receipt(approved);
    const { target, repositoryId } = initial;
    return withPurgeDeletionToken(app, home, { repository: target.repository, repositoryId }, options.appHttp ?? fetchDeletionAppHttp, async token => {
      const current = await deletionProof(home, app.appId, options, approved);
      if (repositoryId !== current.repositoryId || target.repository !== current.target.repository) return changed();
      const git = options.transport ?? purgeRemoteGit(current.target.cloneUrl, ordinaryPurgeGitEnv(options.env));
      const readBack = async () => {
        try { return await git.peerAdvertisement(); }
        catch { throw refuse("deletion retry"); }
      };
      const remaining = exactHeads(approved, await readBack());
      // A ref that reappeared after the snapshot audit was not approved by that audit.
      if (remaining.some(head => !current.remaining.some(verified => verified.ref === head.ref && verified.oid === head.oid))) return changed();
      source.assertSourcesUnchanged(); current.assertCurrent();
      if (remaining.length) {
        try {
          await (options.deleteHeads ?? deleteExactPurgeHeads)(`https://github.com/${target.repository}.git`, token, remaining,
            false, approved.predecessorGeneration);
        } catch { /* Exit status cannot distinguish a rejected push from a lost acknowledgement. */ }
      }
      if (exactHeads(approved, await readBack()).length) throw refuse("deletion retry");
      return receipt(approved);
    });
  });
}
