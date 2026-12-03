import { Database } from "bun:sqlite";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, rmSync, unlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { types } from "node:util";
import { amemReaderVersion, assertPurgeFormatFloors } from "./formats.ts";
import { canonicalJSON, fsyncDirectory, generationDescriptor, hashJSON, LOCAL_METADATA_MAX_BYTES, readProfileJSON, writeProfileJSON } from "./generation.ts";
import { realPath } from "./platform.ts";
import { withPurgePlacementFences } from "./sync-placement-activation-locks.ts";
import type { MutationHandle } from "./mutation.ts";
import { PURGE_INTENT_FILE, PURGE_PENDING, purgePending } from "./purge-intent.ts";
import { indexFileName } from "./index-file.ts";
import { searchFileName } from "./search-fts.ts";
import { readMigrationSources } from "./migrate.ts";
import { buildGenerationIndex } from "./store.ts";
import { readShardDescriptor } from "./shard.ts";
import { publicPruneViewHash, readPublicPruneViewForActivation, type PublicPruneViewV1 } from "./public-prune-view.ts";
import { revalidatePurgePlan, type PurgePreview } from "./purge-plan.ts";
import { withNoLiveReaderAdmission } from "./reader-lease.ts";
import { readActivePlacementBinding, type ActivePlacementBinding } from "./sync-placement-active.ts";
import { PLACEMENT_FORMAT, validatePlacementBaseV2, validatePlacementShards } from "./sync-placement-format.ts";
import { previewSyncPlacementSources } from "./sync-placement-capture.ts";
import { PLACEMENT_ACTIVE_FENCE_SCHEMA, PLACEMENT_EPOCH_SCHEMA, placementEpochHash, type PlacementEpoch } from "./sync-placement-journal-format.ts";
import { preparePlacementEpoch } from "./sync-placement-journal-storage.ts";
import { planSyncPlacementActivation } from "./sync-placement-plan.ts";
import { SYNC_PLACEMENT_WRITER_ROOTS_FILE, writeSyncPlacementWriterRoots } from "./sync-placement-writer-roots.ts";
import { measureSyncPlacementWriters } from "./sync-placement-writers.ts";
import { acquireMutation, assertMutationHandle } from "./mutation.ts";
import { assertPlacementActivationOwner, type PlacementActivationOwner } from "./sync-placement-activation-proof.ts";

const SCHEMA = "agent-mem.purge-intent/v1";
const LIMIT = 4096;
const REPLACEMENT_FILE = "replacement.json";
const REPLACEMENT_SCHEMA = "agent-mem.purge-replacement/v1";
const ROTATE = "Rotate or revoke the leaked credential.";
const PREDECESSOR_PATHS = ["profile.json", "shards.json", "sync-placement/active.json", SYNC_PLACEMENT_WRITER_ROOTS_FILE] as const;
const ID = /^[a-f0-9]{32}$/;
const HASH = /^[a-f0-9]{64}$/;
class PurgeStageChanged extends Error {
  constructor() { super("Local purge staging changed before sealing; keep the home closed and use amem doctor to check the barrier."); }
}
const unavailable = (): never => { throw new Error("Local purge intent is unavailable or invalid; keep the home closed and use amem doctor to check the barrier."); };

interface PurgeBinding {
  generation: string;
  epoch: string;
}

export interface PurgePreparation {
  source: PurgeBinding & { binding: string; writerRevision: string; journal: string };
  successor: { generation: string; nonce: string };
  planSeal: string;
  replaySeal: string;
}

export interface PurgeState extends PurgePreparation {
  schema: typeof SCHEMA;
  phase: "prepared";
  seal: string;
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || types.isProxy(value) || Array.isArray(value)) return unavailable();
  const fields = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(fields).length !== keys.length || !keys.every(key => fields[key]?.enumerable && "value" in fields[key]!)) return unavailable();
  return Object.fromEntries(keys.map(key => [key, fields[key]!.value]));
}

function hex(value: unknown, pattern: RegExp): string {
  return typeof value === "string" && pattern.test(value) ? value : unavailable();
}

function preparation(value: unknown): PurgePreparation {
  const input = record(value, ["source", "successor", "planSeal", "replaySeal"]);
  const source = record(input.source, ["generation", "epoch", "binding", "writerRevision", "journal"]);
  const successor = record(input.successor, ["generation", "nonce"]);
  const state: PurgePreparation = {
    source: {
      generation: hex(source.generation, ID), epoch: hex(source.epoch, HASH), binding: hex(source.binding, HASH),
      writerRevision: hex(source.writerRevision, HASH), journal: hex(source.journal, HASH),
    },
    successor: { generation: hex(successor.generation, ID), nonce: hex(successor.nonce, HASH) },
    planSeal: hex(input.planSeal, HASH), replaySeal: hex(input.replaySeal, HASH),
  };
  if (state.source.generation === state.successor.generation) return unavailable();
  return state;
}

function readPrivatePurgeText(file: string, limit: number): string {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { return unavailable(); }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(process.getuid?.() ?? -1)
      || (stat.mode & 0o777n) !== 0o600n || stat.size > BigInt(limit)) return unavailable();
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, length);
      if (count === 0) break;
      length += count;
    }
    const after = fstatSync(fd, { bigint: true }), named = lstatSync(file, { bigint: true });
    if (length !== Number(stat.size) || [after, named].some(value =>
      value.dev !== stat.dev || value.ino !== stat.ino || value.size !== stat.size || value.ctimeNs !== stat.ctimeNs)) return unavailable();
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
  } catch { return unavailable(); }
  finally { closeSync(fd); }
}

/** A structured intent is diagnostic evidence. Every other file shape still blocks ordinary admission. */
export function readPurgeState(home: string): PurgeState | undefined {
  if (!purgePending(home)) return undefined;
  try {
    const text = readPrivatePurgeText(join(home, PURGE_INTENT_FILE), LIMIT);
    const input = record(JSON.parse(text),
      ["schema", "phase", "source", "successor", "planSeal", "replaySeal", "seal"]);
    const body: Omit<PurgeState, "seal"> = { schema: SCHEMA, phase: "prepared",
      ...preparation({ source: input.source, successor: input.successor, planSeal: input.planSeal, replaySeal: input.replaySeal }) };
    if (input.schema !== SCHEMA || input.phase !== body.phase || input.seal !== hashJSON(body)) return unavailable();
    const state = { ...body, seal: input.seal };
    if (text !== canonicalJSON(state) + "\n") return unavailable();
    return state;
  } catch { return unavailable(); }
}

declare const recoveryBrand: unique symbol;
export type PurgeRecovery = { readonly [recoveryBrand]: true };
const recovery = new WeakMap<PurgeRecovery, { home: string; seal: string }>();

/** Internal checks for the two guarded entry points. Serialized data cannot authorize admission. */
export function assertPurgeRecovery(capability: PurgeRecovery, home: string): void {
  const authority = recovery.get(capability);
  if (!authority || authority.home !== realPath(home) || readPurgeState(home)?.seal !== authority.seal) throw new Error(PURGE_PENDING);
}

/** Recovery starts under the profile fence, then validates the intent with reader admission closed.
 * The token expires even when the lock acquisition or recovery operation throws. */
export async function withPurgeRecovery<T>(homeInput: string, directories: readonly string[],
  work: (state: PurgeState, mutation: MutationHandle, owner: PlacementActivationOwner, readBinding: () => ActivePlacementBinding | undefined) => Promise<T>): Promise<T> {
  const home = realPath(homeInput);
  let capability: PurgeRecovery | undefined;
  let state: PurgeState | undefined;
  try {
    return await withPurgePlacementFences(home, directories, () => withNoLiveReaderAdmission(home, () => {
      state = readPurgeState(home);
      if (!state) return unavailable();
      const staged = join(home, `purge-stage-${state.successor.generation}`, REPLACEMENT_FILE);
      if (lstatSync(staged, { throwIfNoEntry: false })) readPurgeReplacement(home);
      capability = Object.freeze({}) as PurgeRecovery;
      recovery.set(capability, { home, seal: state.seal });
      return capability;
    }, { includeShards: true }), async (mutation, owner) => {
      if (!capability || !state) return unavailable();
      assertPurgeRecovery(capability, home);
      const authorized = capability;
      const readBinding = () => {
        assertPurgeRecovery(authorized, home);
        return readActivePlacementBinding(home, readProfileJSON(join(home, "profile.json")), readProfileJSON(join(home, "shards.json")), authorized);
      };
      try { return await work(state, mutation, owner, readBinding); }
      finally { recovery.delete(authorized); }
    });
  } finally {
    if (capability) recovery.delete(capability);
  }
}

/** Install the first local barrier while the profile lock and mutation fences are held. */
export function writePurgeState(home: string, input: Omit<PurgePreparation, "successor"> & { successor: { generation: string } }, owner: PlacementActivationOwner): PurgeState {
  assertPlacementActivationOwner(owner, home);
  const body: Omit<PurgeState, "seal"> = { schema: SCHEMA, phase: "prepared", ...preparation({ ...input, successor: { ...input.successor, nonce: randomBytes(32).toString("hex") } }) };
  const state = { ...body, seal: hashJSON(body) };
  return withNoLiveReaderAdmission(home, () => {
    assertPlacementActivationOwner(owner, home);
    if (purgePending(home)) return unavailable();
    writeProfileJSON(join(home, PURGE_INTENT_FILE), state);
    assertPlacementActivationOwner(owner, home);
    return state;
  }, { includeShards: true });
}

interface PurgeReplayFile {
  path: string;
  bytes: number;
  hash: string;
}

type ReplayRealm = { scope: "user" } | { scope: "project"; keyHash: string };

function replayRealmPath(realm: ReplayRealm): string {
  return realm.scope === "user" ? "user" : `projects/${hex(realm.keyHash, HASH).slice(0, 16)}`;
}

function buildReplayIndexes(home: string, root: string, generation: string, realms: readonly ReplayRealm[],
  machine: unknown, view: PublicPruneViewV1, owner: PlacementActivationOwner): void {
  const pruneInputSetHash = publicPruneViewHash(view);
  writeProfileJSON(join(root, "machine.json"), machine);
  mkdirSync(join(root, "public-prune-input-sets"), { mode: 0o700 });
  writeProfileJSON(join(root, "public-prune-input-sets", `${pruneInputSetHash}.json`), view);
  const descriptor = generationDescriptor(generation);
  for (const realm of realms) {
    assertPlacementActivationOwner(owner, home);
    const dir = join(root, replayRealmPath(realm)), legacyHome = join(dir, "legacy"), legacyMainHome = join(dir, "legacy-main");
    for (const folder of [legacyHome, legacyMainHome]) {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeProfileJSON(join(folder, "machine.json"), machine);
    }
    const project = realm.scope === "project" ? readShardDescriptor(home, realm.keyHash.slice(0, 16)) : undefined;
    if (realm.scope === "project" && (!project || createHash("sha256").update(project.key).digest("hex") !== realm.keyHash)) return unavailable();
    if (project) writeProfileJSON(join(dir, "project.json"), project);
    writeProfileJSON(join(dir, "machine.json"), machine);
    writeProfileJSON(join(dir, "generation.json"), descriptor);
    const sources = [...readMigrationSources(legacyHome), ...readMigrationSources(legacyMainHome).map(source => ({ ...source, source: "legacy-main" }))];
    writeProfileJSON(join(dir, "migration-sources.json"), { schema: "agent-mem.migration-sources/v1", sources });
    // Bind the bootstrap to the private stage, so the live home's pending barrier never needs to be bypassed for an index build.
    buildGenerationIndex({ kind: "generation", home: root, dir, generation, selectorRevision: "absent", legacyHome, legacyMainHome,
      sharded: true, foreignPruneFormat: "agent-mem.public-prune-witness/v1", pruneInputSetHash,
      ...(project ? { shardKey: project.key } : { shardUser: true }) }, sources, undefined, { rebuildSearch: true });
    for (const file of [indexFileName(true), searchFileName()]) {
      const database = join(dir, file);
      const db = new Database(database, { create: false });
      try {
        const mode = db.query("PRAGMA journal_mode = DELETE").get() as { journal_mode: string } | null;
        if (mode?.journal_mode !== "delete") return unavailable();
      } finally { db.close(); }
      // The private database is closed in DELETE mode. A leftover shared-memory file is
      // process-local, and a nonempty WAL is evidence that finalization did not finish.
      for (const suffix of ["-wal", "-shm"]) {
        const path = database + suffix, stat = lstatSync(path, { throwIfNoEntry: false });
        if (!stat) continue;
        if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (suffix === "-wal" && stat.size !== 0)) return unavailable();
        unlinkSync(path);
      }
      const fd = openSync(database, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { fsyncSync(fd); } finally { closeSync(fd); }
    }
    writeProfileJSON(join(dir, "generation-seal.json"), { schema: "agent-mem.generation-seal/v1", generation,
      descriptorHash: hashJSON(descriptor), sourceDigest: hashJSON({ sources }) });
    fsyncDirectory(dirname(dir));
  }
}

const artifactStamp = (stat: BigIntStats) =>
  [stat.dev, stat.ino, stat.mode, stat.uid, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(":");

/** Digest the entire private stage and keep native identity only in the in-process proof. */
function captureStage(root: string) {
  const uid = BigInt(process.getuid?.() ?? -1), stamps = new Map<string, string>();
  const artifacts: PurgeReplayFile[] = [];
  const data = Buffer.alloc(64 * 1024);
  const walk = (dir: string, prefix: string) => {
    const initial = lstatSync(dir, { bigint: true });
    if (!initial.isDirectory() || initial.uid !== uid || (initial.mode & 0o077n) !== 0n) return unavailable();
    stamps.set(dir, artifactStamp(initial));
    for (const name of readdirSync(dir).sort()) {
      // ponytail: bound the artifact inventory by the existing metadata ceiling. Split the receipt before raising this cap.
      if (stamps.size >= 4096 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return unavailable();
      const file = join(dir, name), path = prefix + name, before = lstatSync(file, { bigint: true });
      if (before.isDirectory()) { walk(file, path + "/"); continue; }
      if (!before.isFile() || before.uid !== uid || before.nlink !== 1n || (before.mode & 0o077n) !== 0n) return unavailable();
      const stamp = artifactStamp(before), fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (artifactStamp(fstatSync(fd, { bigint: true })) !== stamp) throw new PurgeStageChanged();
        const hash = createHash("sha256");
        const bytes = Number(before.size);
        if (!Number.isSafeInteger(bytes) || bytes < 0) return unavailable();
        let offset = 0;
        while (offset < bytes) {
          const read = readSync(fd, data, 0, Math.min(data.length, bytes - offset), offset);
          if (!read) return unavailable();
          hash.update(data.subarray(0, read));
          offset += read;
        }
        if (artifactStamp(fstatSync(fd, { bigint: true })) !== stamp) throw new PurgeStageChanged();
        fsyncSync(fd);
        artifacts.push({ path, bytes, hash: hash.digest("hex") });
        stamps.set(file, stamp);
      } finally { closeSync(fd); }
    }
  };
  walk(root, "");
  const assertCurrent = () => {
    for (const [path, expected] of stamps) {
      const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (!current || artifactStamp(current) !== expected) throw new PurgeStageChanged();
    }
  };
  assertCurrent();
  return { artifacts, assertCurrent };
}

export interface PurgeReplacementReceipt {
  schema: typeof REPLACEMENT_SCHEMA;
  phase: "staged";
  intentSeal: string;
  nonce: string;
  epochHash: string;
  predecessor: Record<typeof PREDECESSOR_PATHS[number], string>;
  artifacts: PurgeReplayFile[];
  remove: PurgePreview["remove"];
  next: typeof ROTATE;
  seal: string;
}

export function readPurgeReplacement(home: string): PurgeReplacementReceipt {
  try {
    const state = readPurgeState(home);
    if (!state) return unavailable();
    const root = join(realPath(home), `purge-stage-${state.successor.generation}`);
    const directory = lstatSync(root, { bigint: true });
    if (!directory.isDirectory() || directory.uid !== BigInt(process.getuid?.() ?? -1) || (directory.mode & 0o077n) !== 0n) return unavailable();
    const text = readPrivatePurgeText(join(root, REPLACEMENT_FILE), LOCAL_METADATA_MAX_BYTES);
    const row = record(JSON.parse(text), ["schema", "phase", "intentSeal", "nonce", "epochHash", "predecessor", "artifacts", "remove", "next", "seal"]);
    const epochHash = hex(row.epochHash, HASH);
    if (row.schema !== REPLACEMENT_SCHEMA || row.phase !== "staged" || row.intentSeal !== state.seal || row.nonce !== state.successor.nonce
      || epochHash === state.source.epoch || row.next !== ROTATE || !Array.isArray(row.artifacts) || !Array.isArray(row.remove)
      || row.artifacts.length === 0 || row.artifacts.length > 4096 || row.remove.length === 0) return unavailable();
    const prior = record(row.predecessor, PREDECESSOR_PATHS);
    const predecessor = Object.fromEntries(PREDECESSOR_PATHS.map(path => [path, hex(prior[path], HASH)])) as PurgeReplacementReceipt["predecessor"];
    const paths = new Set<string>(), ids = new Set<string>();
    const artifacts = row.artifacts.map(value => {
      const { path, bytes, hash } = record(value, ["path", "bytes", "hash"]);
      if (typeof path !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/.test(path)
        || paths.has(path) || path === REPLACEMENT_FILE || typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) return unavailable();
      paths.add(path);
      return { path, bytes, hash: hex(hash, HASH) };
    });
    const remove = row.remove.map(value => {
      const { id, rowHash } = record(value, ["id", "rowHash"]), entryId = hex(id, ID);
      if (ids.has(entryId)) return unavailable();
      ids.add(entryId);
      return { id: entryId, rowHash: hex(rowHash, HASH) };
    });
    const body: Omit<PurgeReplacementReceipt, "seal"> = { schema: REPLACEMENT_SCHEMA, phase: "staged", intentSeal: state.seal,
      nonce: state.successor.nonce, epochHash, predecessor, artifacts, remove, next: ROTATE };
    if (row.seal !== hashJSON(body)) return unavailable();
    const receipt = { ...body, seal: row.seal };
    if (text !== canonicalJSON(receipt) + "\n" || artifactStamp(lstatSync(root, { bigint: true })) !== artifactStamp(directory)
      || readPurgeState(home)?.seal !== state.seal) return unavailable();
    return receipt;
  } catch { return unavailable(); }
}

function stageReplacement(root: string, state: PurgeState, current: ReturnType<typeof revalidatePurgePlan>,
  view: PublicPruneViewV1, owner: PlacementActivationOwner, beforeSeal?: (root: string) => void) {
  const { profile: prior, shards } = validatePlacementBaseV2(current.source.base.profile, current.source.base.shards);
  const profile = { ...prior, generation: state.successor.generation, pruneInputSetHash: publicPruneViewHash(view) };
  const scratchShards = { schema: shards.schema, phase: shards.phase, generation: profile.generation,
    selectorRevision: hashJSON(profile), machine: shards.machine, sources: [] };
  writeProfileJSON(join(root, "profile.json"), profile);
  writeProfileJSON(join(root, "shards.json"), scratchShards);
  const install = join(root, "install");
  mkdirSync(install, { mode: 0o700 });
  const verification = previewSyncPlacementSources(root);
  const writerRoots = current.writers.roots;
  if (!writerRoots) return unavailable();
  const measured = measureSyncPlacementWriters(writerRoots);
  const sortWriters = (writers: readonly (typeof measured.writers)[number][]) => [...writers].sort((a, b) => a.writerId.localeCompare(b.writerId));
  if (canonicalJSON(sortWriters(measured.writers)) !== canonicalJSON(sortWriters(current.writers.writers))) return unavailable();
  const context = { ...verification.base, homeHash: current.source.base.homeHash, aliasesHash: current.source.base.aliasesHash,
    policyHash: current.source.base.policyHash, writers: measured.writers, legacySyncQuiesced: true as const };
  const normalized = planSyncPlacementActivation(context, "0".repeat(64));
  const derive = () => {
    const recaptured = previewSyncPlacementSources(root);
    if (canonicalJSON(recaptured.base) !== canonicalJSON(verification.base)) throw new PurgeStageChanged();
    const epoch: PlacementEpoch = { schema: PLACEMENT_EPOCH_SCHEMA, publicationFormat: PLACEMENT_FORMAT,
      generation: profile.generation, homeHash: context.homeHash, contextHash: hashJSON({ ...context, writers: normalized.writers, realms: normalized.realms }),
      // Preserve the released epoch's 128-bit nonce shape while binding the entire 256-bit intent nonce.
      nonce: hashJSON(["agent-mem.purge-epoch/v1", state.successor.nonce]).slice(0, 32) };
    return epoch;
  };
  const epoch = derive(), epochHash = placementEpochHash(epoch);
  if (epochHash === state.source.epoch) return unavailable();
  const plan = planSyncPlacementActivation(context, epochHash);
  const mutation = acquireMutation(install, install);
  if (!mutation) return unavailable();
  try {
    const options = { mutation, assertCurrent() { assertPlacementActivationOwner(owner, current.source.home); assertMutationHandle(mutation, install); } };
    preparePlacementEpoch(install, epoch, plan, options);
    writeSyncPlacementWriterRoots(install, { epochHash, homeHash: epoch.homeHash, activationHash: plan.seal, roots: measured.roots }, plan.writers, options);
  } finally { mutation(); }
  writeProfileJSON(join(install, "profile.json"), plan.targetProfile);
  writeProfileJSON(join(install, "shards.json"),
    validatePlacementShards({ ...scratchShards, schema: "agent-mem.shards/v3", selectorRevision: hashJSON(plan.targetProfile),
      publicationFormat: PLACEMENT_FORMAT, placementHead: epochHash }, plan.targetProfile));
  writeProfileJSON(join(install, "active.json"), { schema: PLACEMENT_ACTIVE_FENCE_SCHEMA,
    epochHash, homeHash: epoch.homeHash, generation: epoch.generation });
  const staged = captureStage(root);
  beforeSeal?.(root);
  staged.assertCurrent();
  if (placementEpochHash(derive()) !== epochHash) throw new PurgeStageChanged();
  assertPlacementActivationOwner(owner, current.source.home);
  staged.assertCurrent();
  const predecessor = Object.fromEntries(PREDECESSOR_PATHS.map(path => [
    path, createHash("sha256").update(readPrivatePurgeText(join(current.source.home, path), LOCAL_METADATA_MAX_BYTES)).digest("hex"),
  ])) as PurgeReplacementReceipt["predecessor"];
  staged.assertCurrent();
  const body: Omit<PurgeReplacementReceipt, "seal"> = { schema: REPLACEMENT_SCHEMA, phase: "staged", intentSeal: state.seal,
    nonce: state.successor.nonce, epochHash, predecessor, artifacts: staged.artifacts, remove: current.plan.remove, next: ROTATE };
  const receipt = { ...body, seal: hashJSON(body) };
  writeProfileJSON(join(root, REPLACEMENT_FILE), receipt);
  return readPurgeReplacement(current.source.home);
}

/** Seal the approved predecessor before writing any survivor bytes into the private stage. */
export function stagePurgeReplay(home: string, approved: PurgePreview, successor: { generation: string }, owner: PlacementActivationOwner,
  beforeSeal?: (root: string) => void) {
  assertPlacementActivationOwner(owner, home);
  if (approved.sidecars) {
    throw new Error("Local purge replay cannot stage capture or candidate matches; run amem purge with the full entry ID and omit --match-file.");
  }
  const reader = amemReaderVersion();
  if (!reader) return unavailable();
  assertPurgeFormatFloors(home, reader);
  const current = revalidatePurgePlan(home, approved, owner);
  const { profile } = validatePlacementBaseV2(current.source.base.profile, current.source.base.shards);
  const priorView = readPublicPruneViewForActivation(home, profile.pruneInputSetHash, approved.source.generation);
  if (Object.keys(priorView.realms).length) {
    /* refusal-by-design: operator-knowledge a surviving generation-bound prune projection needs a reviewed predecessor witness. */
    throw new Error("Purge would retain a generation-bound public prune projection; leave its generation in place and see docs/purge-design.md.");
  }
  const view: PublicPruneViewV1 = { schema: priorView.schema, receivingGeneration: successor.generation, realms: {} };
  const machine = readProfileJSON(join(home, "machine.json"), LIMIT);
  const root = join(home, `purge-stage-${hex(successor.generation, ID)}`);
  if (lstatSync(root, { throwIfNoEntry: false })) return unavailable();
  const entries = new Map<string, Buffer>();
  for (const segment of current.survivors) {
    const realm = replayRealmPath(segment.realm);
    const source = segment.source === "generation" ? "" : segment.source === "legacy-main" ? "legacy-main/" : "legacy/";
    if (!/^(log|local)\/[A-Za-z0-9][A-Za-z0-9._-]*\.jsonl$/.test(segment.path)) return unavailable();
    const path = `${realm}/${source}${segment.path}`;
    if (entries.has(path)) return unavailable();
    entries.set(path, segment.bytes);
  }
  const files: PurgeReplayFile[] = [...entries].map(([path, bytes]) => ({
    path, bytes: bytes.length, hash: createHash("sha256").update(bytes).digest("hex"),
  }));
  // The manifest carries only paths inside the private stage, lengths, and digests.
  const realms: ReplayRealm[] = current.source.base.realms.map(realm => realm.scope === "user"
    ? { scope: "user" }
    : { scope: "project", keyHash: realm.keyHash });
  const manifest = { schema: "agent-mem.purge-replay/v1", planSeal: approved.seal, realms, files };
  if (Buffer.byteLength(canonicalJSON(manifest)) + 1 > LOCAL_METADATA_MAX_BYTES) return unavailable();
  current.source.assertSourcesUnchanged();
  current.writers.assertCurrent();
  const state = writePurgeState(home, { source: current.plan.source, successor, planSeal: approved.seal, replaySeal: hashJSON(manifest) }, owner);
  for (let attempt = 0; ; attempt++) {
    mkdirSync(root, { mode: 0o700 });
    const created = lstatSync(root, { bigint: true });
    try {
      const touched = new Set([root]);
      for (const [path, bytes] of entries) {
        assertPlacementActivationOwner(owner, home);
        const file = join(root, path), dir = dirname(file);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        for (let parent = dir; parent !== root; parent = dirname(parent)) touched.add(parent);
        const fd = openSync(file, "wx", 0o600);
        try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
      }
      for (const dir of [...touched].sort((a, b) => b.length - a.length)) fsyncDirectory(dir);
      writeProfileJSON(join(root, "replay.json"), manifest);
      fsyncDirectory(home);
      buildReplayIndexes(home, root, successor.generation, realms, machine, view, owner);
      const replacement = stageReplacement(root, state, current, view, owner, beforeSeal);
      fsyncDirectory(root);
      return { state, files, replacement };
    } catch (error) {
      if (!(error instanceof PurgeStageChanged)) throw error;
      assertPlacementActivationOwner(owner, home);
      const named = lstatSync(root, { bigint: true });
      if (readPurgeState(home)?.seal !== state.seal || !named.isDirectory() || named.dev !== created.dev || named.ino !== created.ino
        || lstatSync(join(root, REPLACEMENT_FILE), { throwIfNoEntry: false })) return unavailable();
      rmSync(root, { recursive: true });
      fsyncDirectory(home);
      if (attempt === 1) throw error;
    }
  }
}
