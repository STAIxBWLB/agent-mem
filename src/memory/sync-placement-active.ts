import type { PurgeRecovery } from "./purge-generation.ts";
import { assertNoPendingPurge } from "./purge-intent.ts";
import { freezeMetadata, isMetadataSnapshot, sameMetadataStamp } from "./profile-marker-cache.ts";
/** Metadata-only v3 admission. Publication still requires the complete journal/source/policy proof. */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { collectBindingReads, reportBindingRead } from "./binding-read-set.ts";
import { canonicalJSON, hashJSON } from "./generation.ts";
import { realPath } from "./platform.ts";
import { homeIdentityHash } from "./home-identity.ts";
import { validatePlacementProfile, validatePlacementShards, type PlacementProfile, type PlacementShards } from "./sync-placement-format.ts";
import { validatePlacementPlan, type SyncPlacementActivationPlan } from "./sync-placement-plan.ts";
import { placementEpochHash, validatePlacementEpoch, validatePlacementActiveFence, type PlacementEpoch } from "./sync-placement-journal-format.ts";
import { readPublicPruneViewForActivation } from "./public-prune-view.ts";
import { readPublicPruneInputSetChain } from "./public-prune-input-chain.ts";
import { shardDir, userShardDir } from "./shard.ts";

export interface ActivePlacementBinding { profile: PlacementProfile; shards: PlacementShards; epoch: PlacementEpoch; activation: SyncPlacementActivationPlan }
function fail(): never { throw new Error("sync placement activation metadata unavailable or changed; inspect the retained activation before continuing"); }
function owned(s: BigIntStats, directory = false): void {
  if (s.uid !== BigInt(process.getuid?.() ?? -1) || (s.mode & 0o077n) !== 0n || s.isSymbolicLink()
    || (directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1n)) fail();
}
/** Initial activation commitments remain authoritative; maintenance may only grow the same-generation prune view. */
export function assertPlacementViewAdvance(home: string, activation: SyncPlacementActivationPlan, profile: PlacementProfile, shards: PlacementShards): void {
  const initial = activation.targetProfile;
  const { pruneInputSetHash: _old, ...before } = initial, { pruneInputSetHash: _next, ...after } = profile;
  if (canonicalJSON(before) !== canonicalJSON(after)) fail();
  const initialShards = { ...shards, selectorRevision: hashJSON(initial) };
  if (hashJSON(initialShards) !== activation.targetShardsHash) fail();
  assertLivePruneAdvance(home, initial, profile);
}
function assertLivePruneAdvance(home: string, initial: PlacementProfile, profile: PlacementProfile): void {
  if (initial.pruneInputSetHash === profile.pruneInputSetHash) return;
  // #656: a fence check runs this per row. Reuse a positive answer only while every file and directory the full check read
  // keeps its dev:ino:size:mtimeNs:ctimeNs stamp; a stat error or any change takes the full check again. Only a reused-proof
  // fence check (inside withPlacementFenceMemo) uses the memo: every other reader, the brief fence included, reads in full.
  if (fenceMemoDepth === 0) { assertLivePruneAdvanceUncached(home, initial, profile); return; }
  const key = JSON.stringify([home, initial.pruneInputSetHash, profile.pruneInputSetHash, profile.generation]), cached = pruneAdvanceMemo.get(key);
  if (cached && pathStamps(cached.paths) === cached.stamps) return;
  pruneAdvanceMemo.delete(key);
  const { paths } = collectBindingReads(() => assertLivePruneAdvanceUncached(home, initial, profile));
  const stamps = pathStamps(paths);
  // The stamps are taken after the read, so the check runs once more under them: a change between the read and the stamp is never memoized.
  if (stamps !== undefined) assertLivePruneAdvanceUncached(home, initial, profile);
  if (stamps !== undefined && pathStamps(paths) === stamps) { if (pruneAdvanceMemo.size >= 32) pruneAdvanceMemo.delete(pruneAdvanceMemo.keys().next().value!); pruneAdvanceMemo.set(key, { paths, stamps }); }
}
// ponytail: 32 entries across homes, keyed by resolved home; same-size in-place rewrites within one stat tick are not seen (profile-marker-cache ceiling).
const pruneAdvanceMemo = new Map<string, { paths: string[]; stamps: string }>();
let fenceMemoDepth = 0;
/** #656: run a cheap fence check whose prune-advance answer may be reused while its files keep their stamps. */
export function withPlacementFenceMemo<T>(work: () => T): T { fenceMemoDepth++; try { return work(); } finally { fenceMemoDepth--; } }
function pathStamps(paths: readonly string[]): string | undefined {
  const out: string[] = [];
  try { for (const path of paths) { const s = lstatSync(path, { bigint: true, throwIfNoEntry: false }); if (!s) return undefined; out.push([s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs].map(String).join(":")); } }
  catch { return undefined; }
  return JSON.stringify(out);
}
function assertLivePruneAdvanceUncached(home: string, initial: PlacementProfile, profile: PlacementProfile): void {
  const oldView = readPublicPruneViewForActivation(home, initial.pruneInputSetHash, profile.generation);
  const nextView = readPublicPruneViewForActivation(home, profile.pruneInputSetHash, profile.generation);
  if (!Object.keys(oldView.realms).every(key => Object.hasOwn(nextView.realms, key))) fail();
  for (const [key, hash] of Object.entries(nextView.realms)) {
    const old = oldView.realms[key]; if (old === hash) continue;
    const dir = key === "user" ? userShardDir(home) : shardDir(home, key.slice(8));
    const chain = readPublicPruneInputSetChain({ dir, receivingGeneration: profile.generation, inputSetHash: hash });
    if (old !== undefined && !chain.commitments.includes(old)) fail();
  }
}
// Only file-reader snapshots have stable identity. Arbitrary caller objects always take the full validator.
const shardProofs = new WeakMap<object, { input: object; proof: { profile: PlacementProfile; shards: PlacementShards } }>();
export function provePlacementShards(value: unknown, profileInput: unknown): { profile: PlacementProfile; shards: PlacementShards } {
  const cached = isMetadataSnapshot(value) ? shardProofs.get(value) : undefined;
  if (cached && cached.input === profileInput) return cached.proof;
  const profile = validatePlacementProfile(profileInput);
  const proof = { profile, shards: validatePlacementShards(value, profile) };
  if (isMetadataSnapshot(value) && isMetadataSnapshot(profileInput)) {
    shardProofs.set(value, { input: profileInput, proof: freezeMetadata(proof) });
  }
  return proof;
}

type BindingProof = Pick<ActivePlacementBinding, "epoch" | "activation">;
// ponytail: only one proof per parsed shard snapshot (bounded by the marker caches), plus one for arbitrary inputs.
const snapshotBindings = new WeakMap<object, { key: string; profileInput: object; value: BindingProof }>();
let valueBinding: { key: string; value: BindingProof } | undefined;
/** No mutation/reader registration/index open. Missing preparation is distinct from malformed retained evidence. */
export function readActivePlacementBinding(homeInput: string, profileInput: unknown, shardsInput: unknown, recovery?: PurgeRecovery): ActivePlacementBinding | undefined {
  if (recovery === undefined) assertNoPendingPurge(homeInput);
  else (require("./purge-generation.ts") as typeof import("./purge-generation.ts")).assertPurgeRecovery(recovery, homeInput);
  const { profile, shards } = provePlacementShards(shardsInput, profileInput);
  const home = realPath(homeInput), root = lstatSync(home, { bigint: true }); owned(root, true);
  const stampKey = () => {
    const dir = join(home, "sync-placement", "epochs", profile.placementHead), stamps: string[] = [];
    for (const [file, isDir] of [[home, true], [join(home, "sync-placement"), true], [join(home, "sync-placement", "epochs"), true], [dir, true], [join(dir, "epoch.json"), false],
      [join(dir, "activation.json"), false], [join(home, "sync-placement", "active.json"), false], [join(home, "profile.json"), false], [join(home, "shards.json"), false]] as const) {
      const st = lstatSync(file, { bigint: true, throwIfNoEntry: false }); if (!st) return undefined; owned(st, isDir);
      reportBindingRead(file);
      stamps.push([st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].map(String).join(":"));
    }
    return JSON.stringify([home, stamps]);
  }, memoKey = stampKey();
  const snapshot = isMetadataSnapshot(profileInput) && isMetadataSnapshot(shardsInput) ? { profileInput, shardsInput } : undefined;
  const previous = snapshot && snapshotBindings.get(snapshot.shardsInput);
  const valueKey = !snapshot && memoKey !== undefined ? canonicalJSON([memoKey, profile, shards]) : undefined;
  const cached = previous && previous.key === memoKey && previous.profileInput === profileInput ? previous.value
    : valueKey !== undefined && valueBinding?.key === valueKey ? valueBinding.value : undefined;
  if (cached) {
    // The binding stamps cover the static commitments. Prune artifacts can change independently.
    assertLivePruneAdvance(home, cached.activation.targetProfile, profile);
    return { profile: { ...profile }, shards: snapshot ? structuredClone(shards) : shards, ...cached };
  }
  const checks: (() => void)[] = [() => { const now = lstatSync(home, { bigint: true }); owned(now, true); if (now.dev !== root.dev || now.ino !== root.ino) fail(); }];
  const directory = (dir: string): boolean => {
    const s = lstatSync(dir, { bigint: true, throwIfNoEntry: false }); if (!s) return false; owned(s, true); reportBindingRead(dir);
    checks.push(() => { const now = lstatSync(dir, { bigint: true }); owned(now, true); if (s.dev !== now.dev || s.ino !== now.ino) fail(); }); return true;
  };
  const read = (file: string): { value: unknown; text: string } | undefined => {
    const before = lstatSync(file, { bigint: true, throwIfNoEntry: false }); if (!before) return undefined;
    reportBindingRead(file);
    owned(before); if (before.size <= 0n || before.size > 262144n) fail();
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const s = fstatSync(fd, { bigint: true }); owned(s); if (!sameMetadataStamp(before, s)) fail();
      const bytes = Buffer.alloc(Number(s.size) + 1); let at = 0;
      while (at < bytes.length) { const n = readSync(fd, bytes, at, bytes.length - at, at); if (!n) break; at += n; }
      if (at !== Number(s.size) || !sameMetadataStamp(s, fstatSync(fd, { bigint: true })) || !sameMetadataStamp(s, lstatSync(file, { bigint: true }))) fail();
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, at)), value: unknown = JSON.parse(text);
      if (canonicalJSON(value) + "\n" !== text) fail();
      checks.push(() => { const now = lstatSync(file, { bigint: true }); owned(now); if (!sameMetadataStamp(s, now)) fail(); }); return { value, text };
    } finally { closeSync(fd); }
  };
  if (!directory(join(home, "sync-placement")) || !directory(join(home, "sync-placement", "epochs"))) return undefined;
  const dir = join(home, "sync-placement", "epochs", profile.placementHead);
  if (!directory(dir)) return undefined;
  const epochFile = read(join(dir, "epoch.json")), activationFile = read(join(dir, "activation.json")), fenceFile = read(join(home, "sync-placement", "active.json"));
  if (!epochFile || !activationFile || !fenceFile) return undefined;
  const epoch = validatePlacementEpoch(epochFile.value), activation = validatePlacementPlan(activationFile.value), fence = validatePlacementActiveFence(fenceFile.value);
  const homeHash = homeIdentityHash(home, root, epoch.homeHash);
  if (epoch.homeHash !== homeHash || epoch.generation !== profile.generation || placementEpochHash(epoch) !== profile.placementHead
    || activation.contextHash !== epoch.contextHash || activation.generation !== epoch.generation || activation.targetProfile.placementHead !== profile.placementHead
    || fence.epochHash !== profile.placementHead || fence.homeHash !== homeHash || fence.generation !== profile.generation) fail();
  if (read(join(home, "profile.json"))?.text !== canonicalJSON(profile) + "\n" || read(join(home, "shards.json"))?.text !== canonicalJSON(shards) + "\n") fail();
  assertPlacementViewAdvance(home, activation, profile, shards);
  for (const check of checks) check();
  if (memoKey !== undefined && stampKey() === memoKey) {
    const value = { epoch: freezeMetadata(epoch), activation: freezeMetadata(activation) };
    if (snapshot) snapshotBindings.set(snapshot.shardsInput, { key: memoKey, profileInput: snapshot.profileInput, value });
    else if (valueKey !== undefined) valueBinding = { key: valueKey, value };
  }
  return { profile: { ...profile }, shards: snapshot ? structuredClone(shards) : shards, epoch, activation };
}
