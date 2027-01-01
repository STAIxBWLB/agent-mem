import { compiledBuild, RELEASE_NPM_REMEDY } from "../compiled-build.ts";
import { platform } from "node:os";
import { Database } from "bun:sqlite";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, opendirSync, openSync, readSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import { amemReaderVersion, assertPurgeFormatFloors, formatFloorAtLeast, formatVersionBelow, readFormatFloors } from "./formats.ts";
import { canonicalJSON, fsyncDirectory, generationDescriptor, hashJSON, LOCAL_METADATA_MAX_BYTES, readProfileJSON, writeProfileJSON } from "./generation.ts";
import { realPath } from "./platform.ts";
import { withPlacementActivationFences, withPurgePlacementFences, writePurgePublicationBlock } from "./sync-placement-activation-locks.ts";
import type { MutationHandle } from "./mutation.ts";
import { remotePurgeRefusal } from "./purge-remote-refusal.ts";
import { localPurgeWriterRefusal, type PurgeWriterRefusalKind, type PurgeWriterRefusalPhase } from "./purge-writer-refusal.ts";
import type { FinishedRemotePurgeLocal } from "./purge-remote-configured.ts";
import { PURGE_INTENT_FILE, PURGE_PENDING, PURGE_PUBLICATION_BLOCK_FILE, PURGE_PUBLICATION_BLOCKED, purgePending, purgePublicationRefusal } from "./purge-intent.ts";
import { indexFileName } from "./index-file.ts";
import { searchFileName } from "./search-fts.ts";
import { assertPurgeSidecarsClosed, decodePurgeHandleProof, type PurgeHandleOptions, type PurgeHandleProof } from "./purge-handles.ts";
import { buildPurgeSidecar, purgeSidecarRowsFit } from "./purge-sidecars.ts";
import { BRIEF_CACHE_BYTES, CAPTURE_BRIEF, CAPTURE_BRIEF_V2, isLegacyCaptureTemp } from "./capture-brief-files.ts";
import { sidecarLocations, assertPurgeMatcherPlatform, assertPurgeSidecarUnchanged, purgeSidecarState, revalidatePurgeSidecars, type VerifiedPurgeSidecar } from "./purge-matcher.ts";
import { readMigrationSources } from "./migrate.ts";
import { buildGenerationIndex } from "./store.ts";
import { readShardDescriptor } from "./shard.ts";
import { publicPruneViewHash, readPublicPruneViewForActivation, type PublicPruneViewV1 } from "./public-prune-view.ts";
import { decodePurgePlan, revalidatePurgePlan, type PurgePreview, type PurgeRow } from "./purge-plan.ts";
import { writePurgeSurvivors } from "./purge-replay.ts";
import { withNoLiveReaderAdmission } from "./reader-lease.ts";
import { readActivePlacementBinding, type ActivePlacementBinding } from "./sync-placement-active.ts";
import { PLACEMENT_FORMAT, validatePlacementBaseV2, validatePlacementShards } from "./sync-placement-format.ts";
import { PLACEMENT_PROJECT_ENTRY_LIMIT, PLACEMENT_REALM_LIMIT } from "./sync-placement-project-directories.ts";
import { PLACEMENT_CAPTURE_MAX_FILES, PLACEMENT_CAPTURE_MAX_ROWS, PLACEMENT_CAPTURE_MAX_SOURCE_BYTES, PLACEMENT_METADATA_MAX_BYTES,
  PLACEMENT_METADATA_OBJECTS_PER_SCOPE, PLACEMENT_METADATA_OBJECTS_TOTAL, previewPurgeSources } from "./sync-placement-capture.ts";
import { invalidateCuratedCaches } from "./curated-cache-state.ts";
import { createPlacementRecord, type PlacementEvent, PLACEMENT_JOURNAL_CHUNK_MAX_BYTES, PLACEMENT_JOURNAL_MAX_OBJECTS,
  PLACEMENT_JOURNAL_MAX_RECORDS, PLACEMENT_JOURNAL_ROOT_MAX_BYTES, PLACEMENT_ACTIVE_FENCE_SCHEMA, PLACEMENT_EPOCH_SCHEMA, placementEpochHash, placementKeyId, type PlacementEpoch } from "./sync-placement-journal-format.ts";
import { appendPlacementEvent, placementWriterJournalToken, preparePlacementEpoch, readPlacementJournal } from "./sync-placement-journal-storage.ts";
import { rebuildPlacementProjection, type PlacementProjectedState } from "./sync-placement-projection.ts";
import { planSyncPlacementActivation } from "./sync-placement-plan.ts";
import { planSyncPlacementWriterRoots, SYNC_PLACEMENT_WRITER_ROOTS_FILE, writeSyncPlacementWriterRoots } from "./sync-placement-writer-roots.ts";
import { readSetupWriterRoots } from "../setup-writer-roots.ts";
import { extractSyncPlacementWriterFailure, measureSyncPlacementWriters, type SyncPlacementWriterMeasurement } from "./sync-placement-writers.ts";
import type { SyncPlacementWriterAttestation } from "./sync-placement-plan.ts";
import { readEffectiveSyncPlacementWriters } from "./sync-placement-effective-writers.ts";
import { acquireMutation, assertMutationHandle } from "./mutation.ts";
import { assertPlacementActivationOwner, type PlacementActivationOwner } from "./sync-placement-activation-proof.ts";
import { isProvenRemovedWriterRoot } from "./writer-root-presence.ts";
import { listPlacementWriters } from "./sync-placement-writer-listing.ts";

const SCHEMA = "agent-mem.purge-intent/v1";
const LIMIT = 4096;
const MAX_STAGE_ENTRIES = 4096;
const jsonBytes = (value: unknown) => Buffer.byteLength(canonicalJSON(value)) + 1;
const widthHash = "0".repeat(64); // Only for sizing fixed-width digests. Never used as evidence.
function requireSize(fits: boolean): void {
  if (!fits) {
    /* refusal-by-design: operator-knowledge an oversized replacement needs a reviewed migration. */
    throw new Error("Local purge exceeds a size limit. No purge intent was written. Keep the source intact and review the storage limits before retrying.");
  }
}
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

function purgeWriterRefusal(home: string, cause: PurgeWriterRefusalKind, phase: PurgeWriterRefusalPhase): Error {
  if (phase !== "before-intent") {
    const action = phase === "staging"
      ? "The purge intent is retained; restore the named writer state and run amem purge --resume, which will discard this incomplete stage."
      : "The cut is retained; restore the exact named writer state and run amem purge --resume.";
    return localPurgeWriterRefusal(cause, phase, `Local purge refused during ${phase}: sync placement writer set is ${cause}. ${action}`);
  }
  if (compiledBuild()) return localPurgeWriterRefusal(cause, phase, "Local purge writer verification needs a physical npm install. " + RELEASE_NPM_REMEDY);
  const ownRoot = realPath(fileURLToPath(new URL("../..", import.meta.url)));
  const renewal = listPlacementWriters(home, ownRoot, {}, { measure: false }).renewal;
  if (!renewal) return localPurgeWriterRefusal(cause, phase, `Local purge refused: sync placement writer set is ${cause}; inspect amem migrate --sync-placement --writers.`);
  return localPurgeWriterRefusal(cause, phase, `Local purge refused before continuing: sync placement writer set is ${cause}. Run ${renewal.dryRun}, then ${renewal.apply}. Then make a fresh amem purge preview: writer renewal changes writerRevision, so the saved purge plan no longer matches.`);
}

/** Purge remains strict: every declared root is present and measured, and every setup receipt root is listed. */
function assertPurgeWriterSet(home: string, roots: readonly string[], expected: readonly SyncPlacementWriterAttestation[], phase: "before-intent" | "staging" | "install"): SyncPlacementWriterMeasurement {
  let receiptRoots: string[];
  try { receiptRoots = readSetupWriterRoots(home); }
  catch { throw purgeWriterRefusal(home, "setup receipt root not listed", phase); }
  if (receiptRoots.some(root => !roots.includes(root))) throw purgeWriterRefusal(home, "setup receipt root not listed", phase);
  let measured: SyncPlacementWriterMeasurement;
  try { measured = measureSyncPlacementWriters(roots); }
  catch (error) {
    const index = extractSyncPlacementWriterFailure(error)?.rootIndex, root = index === undefined ? undefined : roots[index];
    throw purgeWriterRefusal(home, root && isProvenRemovedWriterRoot(root) ? "removed" : "changed", phase);
  }
  const byWriter = (rows: readonly SyncPlacementWriterAttestation[]) => [...rows].sort((a, b) => a.writerId.localeCompare(b.writerId));
  if (canonicalJSON(byWriter(measured.writers)) !== canonicalJSON(byWriter(expected))) {
    throw purgeWriterRefusal(home, "changed", phase);
  }
  return measured;
}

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
  // Older recovery code rejects unknown intent fields, even after the stage has gone.
  captureBriefCut?: 2;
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

export function readPrivatePurgeText(file: string, limit: number): string {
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
    const parsed = JSON.parse(text);
    const briefs = parsed?.captureBriefCut === 2;
    const input = record(parsed,
      ["schema", "phase", "source", "successor", "planSeal", "replaySeal", "seal", ...(briefs ? ["captureBriefCut"] : [])]);
    const body: Omit<PurgeState, "seal"> = { schema: SCHEMA, phase: "prepared",
      ...(briefs ? { captureBriefCut: 2 } : {}),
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
export function writePurgeState(home: string, input: Omit<PurgePreparation, "successor"> & { successor: { generation: string } }, owner: PlacementActivationOwner, captureBriefCut = false, assertFresh?: () => void): PurgeState {
  assertPlacementActivationOwner(owner, home);
  const body: Omit<PurgeState, "seal"> = { schema: SCHEMA, phase: "prepared", ...(captureBriefCut ? { captureBriefCut: 2 } : {}),
    ...preparation({ ...input, successor: { ...input.successor, nonce: randomBytes(32).toString("hex") } }) };
  const state = { ...body, seal: hashJSON(body) };
  return withNoLiveReaderAdmission(home, () => {
    assertPlacementActivationOwner(owner, home);
    if (purgePending(home)) return unavailable();
    requireSize(jsonBytes(state) <= LIMIT);
    assertFresh?.();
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

const migrationInventory = (sources: readonly unknown[]) => ({ schema: "agent-mem.migration-sources/v1", sources });
const generationSeal = (generation: string, descriptor: ReturnType<typeof generationDescriptor>, sources: readonly unknown[]) =>
  ({ schema: "agent-mem.generation-seal/v1", generation, descriptorHash: hashJSON(descriptor), sourceDigest: hashJSON({ sources }) });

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
    writeProfileJSON(join(dir, "migration-sources.json"), migrationInventory(sources));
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
    writeProfileJSON(join(dir, "generation-seal.json"), generationSeal(generation, descriptor, sources));
    fsyncDirectory(dirname(dir));
  }
}

const artifactStamp = (stat: BigIntStats) =>
  [stat.dev, stat.ino, stat.mode, stat.uid, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(":");

/** Digest the entire private stage and keep native identity only in the in-process proof. */
export function captureStage(root: string) {
  const uid = BigInt(process.getuid?.() ?? -1), stamps = new Map<string, string>();
  const artifacts: PurgeReplayFile[] = [];
  const data = Buffer.alloc(64 * 1024);
  const walk = (dir: string, prefix: string) => {
    const initial = lstatSync(dir, { bigint: true });
    if (!initial.isDirectory() || initial.uid !== uid || (initial.mode & 0o077n) !== 0n) return unavailable();
    stamps.set(dir, artifactStamp(initial));
    for (const name of readdirSync(dir).sort()) {
      // ponytail: bound the artifact inventory by the existing metadata ceiling. Split the receipt before raising this cap.
      if (stamps.size >= MAX_STAGE_ENTRIES || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return unavailable();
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
  return { artifacts, entries: stamps.size, assertCurrent };
}

export interface PurgeReplacementReceipt {
  schema: typeof REPLACEMENT_SCHEMA;
  phase: "staged";
  intentSeal: string;
  nonce: string;
  epochHash: string;
  predecessor: Record<typeof PREDECESSOR_PATHS[number], string>;
  artifacts: PurgeReplayFile[];
  predecessorCurated: PurgeReplayFile[];
  sidecarCut?: SidecarCut[];
  handleProof?: PurgeHandleProof[];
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
    const value = JSON.parse(text) as Record<string, unknown>;
    const row = record(value, ["schema", "phase", "intentSeal", "nonce", "epochHash", "predecessor", "artifacts", "predecessorCurated", "remove", "next", "seal",
      ...(Object.hasOwn(value, "sidecarCut") ? ["sidecarCut"] : []), ...(Object.hasOwn(value, "handleProof") ? ["handleProof"] : [])]);
    const epochHash = hex(row.epochHash, HASH);
    if (row.schema !== REPLACEMENT_SCHEMA || row.phase !== "staged" || row.intentSeal !== state.seal || row.nonce !== state.successor.nonce
      || epochHash === state.source.epoch || row.next !== ROTATE || !Array.isArray(row.artifacts) || !Array.isArray(row.remove)
      || row.artifacts.length === 0 || row.artifacts.length > MAX_STAGE_ENTRIES || !Array.isArray(row.predecessorCurated) || row.predecessorCurated.length > MAX_STAGE_ENTRIES) return unavailable();
    const prior = record(row.predecessor, PREDECESSOR_PATHS);
    const predecessor = Object.fromEntries(PREDECESSOR_PATHS.map(path => [path, hex(prior[path], HASH)])) as PurgeReplacementReceipt["predecessor"];
    const ids = new Set<string>();
    const decodeArtifacts = (values: unknown[], accepts: (path: string) => boolean) => {
      const paths = new Set<string>();
      return values.map(value => {
        const { path, bytes, hash } = record(value, ["path", "bytes", "hash"]);
        if (typeof path !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/.test(path)
          || paths.has(path) || !accepts(path) || typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) return unavailable();
        paths.add(path);
        return { path, bytes, hash: hex(hash, HASH) };
      });
    };
    const artifacts = decodeArtifacts(row.artifacts, path => path !== REPLACEMENT_FILE);
    const predecessorCurated = decodeArtifacts(row.predecessorCurated, curatedArtifact);
    const sidecarCut = row.sidecarCut === undefined ? undefined : decodeSidecarCut(row.sidecarCut);
    const captures = sidecarCut?.filter(cut => cut.store === "capture") ?? [];
    if ((state.captureBriefCut && !sidecarCut) || captures.some(cut => !!cut.briefFiles !== !!state.captureBriefCut)) return unavailable();
    const handleProof = Object.hasOwn(row, "handleProof") ? decodeProofs(row.handleProof, 3) : undefined;
    if (handleProof && (!sidecarCut?.length || handleProof.at(-1)?.phase !== "seal"
      || handleProof.some((proof, index) => proof.phase !== "seal" && (index !== 0 || proof.phase !== "preview")))) return unavailable();
    const remove = row.remove.map(value => {
      const { id, rowHash } = record(value, ["id", "rowHash"]), entryId = hex(id, ID);
      if (ids.has(entryId)) return unavailable();
      ids.add(entryId);
      return { id: entryId, rowHash: hex(rowHash, HASH) };
    });
    const body: Omit<PurgeReplacementReceipt, "seal"> = { schema: REPLACEMENT_SCHEMA, phase: "staged", intentSeal: state.seal,
      nonce: state.successor.nonce, epochHash, predecessor, artifacts, predecessorCurated, ...(sidecarCut ? { sidecarCut } : {}), ...(handleProof ? { handleProof } : {}), remove, next: ROTATE };
    if (row.seal !== hashJSON(body)) return unavailable();
    const receipt = { ...body, seal: row.seal };
    if (text !== canonicalJSON(receipt) + "\n" || artifactStamp(lstatSync(root, { bigint: true })) !== artifactStamp(directory)
      || readPurgeState(home)?.seal !== state.seal) return unavailable();
    return receipt;
  } catch { return unavailable(); }
}

type HoldSource = Pick<PlacementProjectedState, "key" | "sourcePlacement">;

type LockedReplay = ReturnType<typeof revalidatePurgePlan>;

function* purgeHoldEvents(epochHash: string, plan: PurgePreview, witnesses: LockedReplay["replay"]["selection"]["witnesses"],
  states: readonly PlacementProjectedState[], verified?: ReadonlyMap<string, HoldSource>): Generator<PlacementEvent> {
  const omitted = new Set(plan.remove.map(row => row.id));
  for (const state of states) {
    if (!state.held || omitted.has(state.key.id)) continue;
    const predecessorKey = placementKeyId(state.key);
    const successorKey = witnesses.get(predecessorKey) ?? state.key;
    const row = verified ? verified.get(placementKeyId(successorKey)) : { key: successorKey, sourcePlacement: state.sourcePlacement };
    if (!row || row.sourcePlacement !== state.sourcePlacement) {
      /* refusal-by-design: operator-knowledge an unmapped hold needs a reviewed preservation proof. */
      throw new Error("Local purge cannot map a surviving hold to the successor; keep the home closed and review the hold with amem doctor.");
    }
    for (const reason of state.reasons) {
      const proof = hashJSON(["agent-mem.purge-hold/v1", plan.seal, epochHash, state.key, reason]);
      yield { kind: "hold", reason, key: row.key, sourcePlacement: row.sourcePlacement, requestId: proof, effectHash: proof };
    }
  }
}

function carryPurgeHolds(install: string, epochHash: string, receipt: LockedReplay,
  verified: ReadonlyMap<string, HoldSource>, states: readonly PlacementProjectedState[], options: Parameters<typeof appendPlacementEvent>[4]): void {
  let head = epochHash;
  for (const event of purgeHoldEvents(epochHash, receipt.plan, receipt.replay.selection.witnesses, states, verified)) {
    head = appendPlacementEvent(install, epochHash, event, head, options).record.seal;
  }
}

function replayMarkers(current: LockedReplay, generation: string, view: PublicPruneViewV1) {
  const { profile: prior, shards } = validatePlacementBaseV2(current.source.base.profile, current.source.base.shards);
  const profile = { ...prior, generation, pruneInputSetHash: publicPruneViewHash(view) };
  const scratchShards = { schema: shards.schema, phase: shards.phase, generation: profile.generation,
    selectorRevision: hashJSON(profile), machine: shards.machine, sources: [] };
  return { profile, shards, scratchShards };
}

function replacementReceipt(state: Pick<PurgeState, "seal" | "successor">, epochHash: string,
  predecessor: PurgeReplacementReceipt["predecessor"], artifacts: PurgeReplayFile[], predecessorCurated: PurgeReplayFile[],
  sidecarCut: SidecarCut[] | undefined, proofs: PurgeHandleProof[], remove: PurgePreview["remove"]): PurgeReplacementReceipt {
  const body: Omit<PurgeReplacementReceipt, "seal"> = { schema: REPLACEMENT_SCHEMA, phase: "staged", intentSeal: state.seal,
    nonce: state.successor.nonce, epochHash, predecessor, artifacts, predecessorCurated, ...(sidecarCut ? { sidecarCut } : {}), ...(proofs.length ? { handleProof: proofs } : {}), remove, next: ROTATE };
  return { ...body, seal: hashJSON(body) };
}

function installedShards(shards: ReturnType<typeof replayMarkers>["scratchShards"],
  profile: ReturnType<typeof planSyncPlacementActivation>["targetProfile"], epochHash: string) {
  return validatePlacementShards({ ...shards, schema: "agent-mem.shards/v3", selectorRevision: hashJSON(profile),
    publicationFormat: PLACEMENT_FORMAT, placementHead: epochHash }, profile);
}

function stageReplacement(root: string, state: PurgeState, current: ReturnType<typeof revalidatePurgePlan>,
  view: PublicPruneViewV1, owner: PlacementActivationOwner, states: readonly PlacementProjectedState[],
  approvedSidecars: PurgePreview["sidecars"], inventories: Map<string, BriefFiles>, beforeSeal?: (root: string) => void,
  proofOptions: PurgeHandleOptions = {}, proofs: PurgeHandleProof[] = []) {
  const { profile, shards, scratchShards } = replayMarkers(current, state.successor.generation, view);
  writeProfileJSON(join(root, "profile.json"), profile);
  writeProfileJSON(join(root, "shards.json"), scratchShards);
  const install = join(root, "install");
  mkdirSync(install, { mode: 0o700 });
  // The private stage is v2. Its actual rows prove the reminted identities and hold placements.
  const verified = new Map<string, HoldSource>(), special = new Set<string>();
  const verification = previewPurgeSources(root, (row, _hash, key, sourcePlacement) => {
    const identity = placementKeyId(key);
    verified.set(identity, { key, sourcePlacement });
    if (row.op === "prune" || row.op === "vault_link") special.add(identity);
  });
  const witnesses = current.replay.selection.witnesses;
  if (special.size !== witnesses.size) return unavailable();
  for (const key of witnesses.values()) if (!special.has(placementKeyId(key))) return unavailable();
  const writerRoots = current.writers.roots;
  if (!writerRoots) return unavailable();
  const measured = assertPurgeWriterSet(current.source.home, writerRoots, current.writers.writers, "staging");
  const context = { ...verification.base, homeHash: current.source.base.homeHash, aliasesHash: current.source.base.aliasesHash,
    policyHash: current.source.base.policyHash, writers: measured.writers, legacySyncQuiesced: true as const };
  const normalized = planSyncPlacementActivation(context, "0".repeat(64));
  const derive = () => {
    const recaptured = previewPurgeSources(root);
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
    writeProfileJSON(join(install, "profile.json"), plan.targetProfile);
    writeProfileJSON(join(install, "shards.json"), installedShards(scratchShards, plan.targetProfile, epochHash));
    writeProfileJSON(join(install, "sync-placement", "active.json"), { schema: PLACEMENT_ACTIVE_FENCE_SCHEMA,
      epochHash, homeHash: epoch.homeHash, generation: epoch.generation });
    carryPurgeHolds(install, epochHash, current, verified, states, options);
  } finally { mutation(); }
  const sourceSidecars = approvedSidecars ? revalidatePurgeSidecars(current.source.home, shards.machine.id, approvedSidecars) : undefined;
  const sidecarCut = sourceSidecars ? stageSidecarCut(current.source.home, root, sourceSidecars, inventories) : undefined;
  const staged = captureStage(root);
  beforeSeal?.(root);
  staged.assertCurrent();
  if (placementEpochHash(derive()) !== epochHash) throw new PurgeStageChanged();
  assertPlacementActivationOwner(owner, current.source.home);
  staged.assertCurrent();
  const predecessor = Object.fromEntries(PREDECESSOR_PATHS.map(path => [
    path, createHash("sha256").update(readPrivatePurgeText(join(current.source.home, path), LOCAL_METADATA_MAX_BYTES)).digest("hex"),
  ])) as PurgeReplacementReceipt["predecessor"];
  const predecessorCurated = capturePredecessorCurated(current.source.home, current.source.directories);
  staged.assertCurrent();
  if (sourceSidecars) {
    const proof = assertPurgeSidecarsClosed(sourceSidecars.map(source => source.file), proofOptions, "seal");
    if (proof) proofs.push(proof);
    for (const source of sourceSidecars) assertPurgeSidecarUnchanged(source);
    // Recheck after the handle proof, including a cache-only refresh during staging.
    for (const [path, files] of inventories) assertBriefInventory(current.source.home, path, files);
    staged.assertCurrent();
  }
  const receipt = replacementReceipt(state, epochHash, predecessor, staged.artifacts, predecessorCurated, sidecarCut, proofs, current.plan.remove);
  assertPurgeFinishFits(state, receipt);
  writeProfileJSON(join(root, REPLACEMENT_FILE), receipt);
  return readPurgeReplacement(current.source.home);
}

function assertPurgeSidecarWriterFloors(home: string, writers: readonly { version: string }[]): void {
  const version = amemReaderVersion(), floors = readFormatFloors(home) ?? [];
  if (!version || !formatFloorAtLeast(home, "capture", version) || !formatFloorAtLeast(home, "candidates", version)
    || floors.some(floor => ["home", "capture", "candidates"].includes(floor.surface)
      && writers.some(writer => formatVersionBelow(writer.version, floor.minReader)))) {
    throw new Error("Purge sidecar reader floors or writer versions are insufficient; review amem formats raise and upgrade all declared writers before amem purge --resume.");
  }
}

/** Price the fresh journal with the same hold sequence and chunk rollover as appendPlacementEvent. */
function pricePurgeJournal(current: LockedReplay, states: readonly PlacementProjectedState[]): number[] {
  const chunks: number[] = [];
  let sequence = 0, head = widthHash;
  for (const event of purgeHoldEvents(widthHash, current.plan, current.replay.selection.witnesses, states)) {
    requireSize(++sequence <= PLACEMENT_JOURNAL_MAX_RECORDS);
    const record = createPlacementRecord(widthHash, sequence, head, event), bytes = jsonBytes(record);
    requireSize(bytes <= PLACEMENT_JOURNAL_CHUNK_MAX_BYTES);
    if (!chunks.length || chunks.at(-1)! + bytes > PLACEMENT_JOURNAL_CHUNK_MAX_BYTES) chunks.push(0);
    // epoch, activation, the reserved active fence and the temporary append intent.
    requireSize(chunks.length + 4 <= PLACEMENT_JOURNAL_MAX_OBJECTS);
    const index = chunks.length - 1, chunk = journalChunk(index);
    requireSize(jsonBytes({ schema: "agent-mem.sync-placement-append-intent/v1", epochHash: widthHash, record, chunk,
      prefixBytes: chunks[index], prefixHash: widthHash, lineHash: widthHash }) <= PLACEMENT_JOURNAL_ROOT_MAX_BYTES);
    chunks[index] = chunks[index]! + bytes;
    head = record.seal;
  }
  return chunks;
}

const journalChunk = (index: number) => `records-${String(index).padStart(5, "0")}.jsonl`;

// Journal inventory at installation also enumerates the home. Only charge names
// present at that point, including the publication barrier if it is new.
function checkInstallInventory(home: string, generation: string) {
  const additions = new Set([PURGE_INTENT_FILE, PURGE_PUBLICATION_BLOCK_FILE, `purge-stage-${generation}`]);
  const dir = opendirSync(home);
  let count = 0;
  try {
    for (let entry; (entry = dir.readSync());) {
      requireSize(++count <= 20_000);
      additions.delete(entry.name);
    }
  } finally { dir.closeSync(); }
  requireSize(count + additions.size <= 20_000);
}

function predecessorSizes(home: string, directories: readonly string[]) {
  let count = 0;
  return capturePredecessorCurated(home, directories, (root, path) => {
    const file = artifactPath(root, path);
    const stat = file && lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return undefined;
    requireSize(++count <= MAX_STAGE_ENTRIES);
    return { path, bytes: stat.size, hash: widthHash };
  });
}

type ReplayManifest = { schema: string; planSeal: string; realms: ReplayRealm[]; files: PurgeReplayFile[] };

/** No predicted hash is an input to staging. Unknown decimal widths use one digit,
 * and a later Linux seal can be as small as a successful helper proof. */
function pricePurgeCut({ current, generation, manifest, view, machine, measured, states, sidecarCut, proofs, predecessorCurated }: {
  current: LockedReplay; generation: string; manifest: ReplayManifest; view: PublicPruneViewV1; machine: unknown;
  measured: SyncPlacementWriterMeasurement; states: readonly PlacementProjectedState[]; sidecarCut?: SidecarCut[];
  proofs: PurgeHandleProof[]; predecessorCurated: PurgeReplayFile[];
}) {
  const { home, base } = current.source;
  const { profile, scratchShards } = replayMarkers(current, generation, view);
  // Only activated realms are staged, including exactly one user realm.
  requireSize(manifest.realms.length <= PLACEMENT_REALM_LIMIT && manifest.realms.length - 1 <= PLACEMENT_PROJECT_ENTRY_LIMIT);
  const artifacts = [...manifest.files], directories = new Set(["."]);
  let metadataBytes = 0, metadataObjects = 0, scopeObjects = 0;
  function add(path: string, bytes: number, opens = 0) {
    artifacts.push({ path, bytes, hash: widthHash });
    if (opens) {
      scopeObjects += opens;
      metadataObjects += opens;
      metadataBytes += bytes * opens;
      requireSize(scopeObjects <= PLACEMENT_METADATA_OBJECTS_PER_SCOPE && metadataObjects <= PLACEMENT_METADATA_OBJECTS_TOTAL
        && metadataBytes <= PLACEMENT_METADATA_MAX_BYTES && bytes <= LOCAL_METADATA_MAX_BYTES);
    }
  }
  function json(path: string, data: unknown, opens = 0) {
    const bytes = jsonBytes(data);
    requireSize(bytes <= LOCAL_METADATA_MAX_BYTES);
    add(path, bytes, opens);
    return bytes;
  }
  const manifestBytes = json("replay.json", manifest);
  json("machine.json", machine, 1);
  json(`public-prune-input-sets/${publicPruneViewHash(view)}.json`, view, 1);
  json("profile.json", profile, 1);
  json("shards.json", scratchShards, 1);

  const descriptor = generationDescriptor(generation), dev = String(lstatSync(home, { bigint: true }).dev);
  let totalRows = 0, totalBytes = 0, index = 0;
  for (const realm of manifest.realms) {
    const dir = replayRealmPath(realm);
    scopeObjects = 0;
    // Index bootstrap creates both directories even when every row was removed.
    directories.add(dir + "/log");
    directories.add(dir + "/local");
    const sources = [];
    let rows = 0, bytes = 0;
    while (index < manifest.files.length && manifest.files[index]!.path.startsWith(dir + "/")) {
      const segment = current.replay.segments[index]!, file = current.replay.files[index++]!;
      bytes += file.bytes;
      rows += file.rows;
      if (segment.source !== "generation") sources.push({ source: segment.source, path: segment.path,
        offset: file.bytes, hash: file.hash, tailBytes: 0, stamp: JSON.stringify([dev, "0", String(file.bytes), "0", "0"]) });
    }
    totalRows += rows;
    totalBytes += bytes;
    requireSize(rows <= PLACEMENT_CAPTURE_MAX_ROWS && bytes <= PLACEMENT_CAPTURE_MAX_SOURCE_BYTES);
    if (realm.scope === "project") add(dir + "/project.json", current.projectBytes.get(join(home, dir)) ?? unavailable(), 2);
    for (const prefix of ["", "legacy/", "legacy-main/"]) json(dir + "/" + prefix + "machine.json", machine, 1);
    json(dir + "/generation.json", descriptor, 1);
    json(dir + "/migration-sources.json", migrationInventory(sources), 1);
    json(dir + "/generation-seal.json", generationSeal(generation, descriptor, sources), 1);
    for (const db of [indexFileName(true), searchFileName(), "mutation-lock.db"]) add(dir + "/" + db, 0);
  }
  if (index !== manifest.files.length) return unavailable();
  // A fresh walk reads at most twice the admitted bytes. No publisher boundary is copied.
  requireSize(index <= PLACEMENT_CAPTURE_MAX_FILES && totalRows <= PLACEMENT_CAPTURE_MAX_ROWS && totalBytes <= PLACEMENT_CAPTURE_MAX_SOURCE_BYTES);

  const epochHash = widthHash, homeHash = base.homeHash;
  const plan = planSyncPlacementActivation({ ...base, profile, shards: scratchShards, writers: measured.writers, legacySyncQuiesced: true }, epochHash);
  const identity = { epochHash, homeHash, activationHash: plan.seal };
  const locator = planSyncPlacementWriterRoots({ ...identity, roots: measured.roots }, { ...identity, writers: plan.writers });
  const epoch = `install/sync-placement/epochs/${epochHash}/`;
  json(epoch + "epoch.json", { schema: PLACEMENT_EPOCH_SCHEMA, publicationFormat: PLACEMENT_FORMAT,
    generation, homeHash, contextHash: widthHash, nonce: widthHash.slice(0, 32) });
  json(epoch + "activation.json", plan);
  json("install/" + SYNC_PLACEMENT_WRITER_ROOTS_FILE, locator);
  json("install/profile.json", plan.targetProfile);
  json("install/shards.json", installedShards(scratchShards, plan.targetProfile, epochHash));
  json("install/sync-placement/active.json", { schema: PLACEMENT_ACTIVE_FENCE_SCHEMA, epochHash, homeHash, generation });
  add("install/mutation-lock.db", 0);
  pricePurgeJournal(current, states).forEach((bytes, i) => add(epoch + journalChunk(i), bytes));
  for (const cut of sidecarCut ?? []) add(sidecarStagePath(cut.store, cut.location), 0);
  if (platform() === "linux" && sidecarCut?.length) {
    requireSize(sidecarCut.length <= MAX_SWAP_PROOFS);
    proofs.push({ phase: "seal", handleProof: "helper", unreadableProcesses: 0 });
  }
  for (const file of artifacts) {
    for (let dir = dirname(file.path); !directories.has(dir); dir = dirname(dir)) directories.add(dir);
  }
  const stageEntries = directories.size + artifacts.length;
  requireSize(stageEntries <= MAX_STAGE_ENTRIES && artifacts.length <= MAX_STAGE_ENTRIES && predecessorCurated.length <= MAX_STAGE_ENTRIES);
  const predecessor = Object.fromEntries(PREDECESSOR_PATHS.map(path => [path, widthHash])) as PurgeReplacementReceipt["predecessor"];
  const minimum = replacementReceipt({ seal: widthHash, successor: { generation, nonce: widthHash } }, epochHash, predecessor,
    artifacts, predecessorCurated, sidecarCut, proofs, current.plan.remove);
  const minimumReplacementBytes = jsonBytes(minimum);
  requireSize(minimumReplacementBytes <= LOCAL_METADATA_MAX_BYTES);
  return { manifestBytes, stageEntries, minimumReplacementBytes };
}

/** Seal the approved predecessor before writing any survivor bytes into the private stage. */
export function stagePurgeReplay(home: string, approved: PurgePreview, successor: { generation: string }, owner: PlacementActivationOwner,
  beforeSeal?: (root: string) => void, afterIntent?: () => void, announced?: readonly PurgeRow[], proofOptions: PurgeHandleOptions = {}) {
  assertPlacementActivationOwner(owner, home);
  const initialWriters = readEffectiveSyncPlacementWriters(home);
  if (!initialWriters.roots) return unavailable();
  assertPurgeWriterSet(home, initialWriters.roots, initialWriters.writers, "before-intent");
  if (initialWriters.revisionHash !== approved.source.writerRevision) throw purgeWriterRefusal(home, "changed", "before-intent");
  const reader = amemReaderVersion();
  if (!reader) return unavailable();
  if (approved.sidecars) assertPurgeMatcherPlatform();
  assertPurgeFormatFloors(home, reader, approved.sidecars ? ["capture", "candidates"] : []);
  const current = revalidatePurgePlan(home, approved, owner, announced, successor.generation);
  const states = rebuildPlacementProjection(current.journal.epoch, current.journal.records).states();
  if (states.some(state => state.attempts.some(attempt => attempt.status === "ambiguous"))) {
    throw new Error("Local purge found an unresolved publication outcome; run amem sync --status and reconcile it before retrying.");
  }
  const { profile, shards } = validatePlacementBaseV2(current.source.base.profile, current.source.base.shards);
  const proofs: PurgeHandleProof[] = approved.handleProof && platform() === "linux" ? [approved.handleProof] : [];
  // Take the cut before publishing intent. A retry of staging must never adopt changed files.
  const inventories = new Map<string, BriefFiles>();
  let sidecars: VerifiedPurgeSidecar[] | undefined, rowsFit = true;
  if (approved.sidecars) {
    assertPurgeSidecarWriterFloors(home, current.writers.writers);
    sidecars = revalidatePurgeSidecars(home, shards.machine.id, approved.sidecars);
    for (const source of sidecars) if (source.store === "capture") {
      const path = relative(home, source.file);
      inventories.set(path, captureBriefInventory(home, path));
    }
    if (Buffer.byteLength(canonicalJSON([...inventories])) > LOCAL_METADATA_MAX_BYTES) {
      throw new Error("Capture brief inventory exceeds the purge journal limit. Stop writers, clear derived caches per docs/purge-design.md row 20 and retry amem purge.");
    }
    rowsFit = sidecars.every(purgeSidecarRowsFit);
    if (platform() === "linux") {
      const proof = assertPurgeSidecarsClosed(sidecars.map(source => source.file), proofOptions, "seal");
      if (proof) proofs.push(proof);
    }
  }
  const priorView = readPublicPruneViewForActivation(home, profile.pruneInputSetHash, approved.source.generation);
  if (Object.keys(priorView.realms).length) {
    /* refusal-by-design: operator-knowledge a surviving generation-bound prune projection needs a reviewed predecessor witness. */
    throw new Error("Purge would retain a generation-bound public prune projection; leave its generation in place and see docs/purge-design.md.");
  }
  const view: PublicPruneViewV1 = { schema: priorView.schema, receivingGeneration: successor.generation, realms: {} };
  const machine = readProfileJSON(join(home, "machine.json"), LIMIT);
  const root = join(home, `purge-stage-${hex(successor.generation, ID)}`);
  if (lstatSync(root, { throwIfNoEntry: false })) return unavailable();
  const paths = new Set<string>();
  const files: PurgeReplayFile[] = current.replay.segments.map((segment, index) => {
    const realm = replayRealmPath(segment.realm);
    const source = segment.source === "generation" ? "" : segment.source === "legacy-main" ? "legacy-main/" : "legacy/";
    if (!/^(log|local)\/[A-Za-z0-9][A-Za-z0-9._-]*\.jsonl$/.test(segment.path)) return unavailable();
    const path = `${realm}/${source}${segment.path}`;
    if (paths.has(path)) return unavailable();
    paths.add(path);
    const { bytes, hash } = current.replay.files[index]!;
    return { path, bytes, hash };
  });
  // The manifest carries only paths inside the private stage, lengths, and digests.
  const realms: ReplayRealm[] = current.source.base.realms.map(realm => realm.scope === "user"
    ? { scope: "user" }
    : { scope: "project", keyHash: realm.keyHash });
  const manifest = { schema: "agent-mem.purge-replay/v1", planSeal: approved.seal, realms, files };
  if (Buffer.byteLength(canonicalJSON(manifest)) + 1 > LOCAL_METADATA_MAX_BYTES) return unavailable();
  current.source.assertSourcesUnchanged();
  current.writers.assertCurrent();
  const declaredRoots = current.writers.roots;
  if (!declaredRoots) return unavailable();
  const measured = assertPurgeWriterSet(home, declaredRoots, current.writers.writers, "before-intent");
  requireSize(rowsFit);
  const cut = sidecars && describeSidecarCut(home, sidecars, inventories);
  const prior = predecessorSizes(home, current.source.directories);
  const price = pricePurgeCut({ current, generation: successor.generation, manifest, view, machine, measured, states,
    sidecarCut: cut, proofs: [...proofs], predecessorCurated: prior });
  const state = writePurgeState(home, { source: current.plan.source, successor, planSeal: approved.seal, replaySeal: hashJSON(manifest) },
    owner, !!approved.sidecars, () => {
      checkInstallInventory(home, successor.generation);
      if (placementWriterJournalToken(home, approved.source.epoch) !== current.journalToken ||
        canonicalJSON(predecessorSizes(home, current.source.directories)) !== canonicalJSON(prior)) return unavailable();
      if (approved.sidecars) {
        const locations = sidecarLocations(home, shards.machine.id);
        const sources = locations.files.flatMap(({ file, store, location }) => {
          const { stamp } = purgeSidecarState(file);
          return stamp === "absent" ? [] : [{ store, location, hash: hashJSON(stamp) }];
        });
        if (canonicalJSON(sources) !== canonicalJSON(approved.sidecars.sources)) return unavailable();
        locations.assertCurrent();
        for (const source of sidecars ?? []) assertPurgeSidecarUnchanged(source);
      }
      for (const [path, files] of inventories) assertBriefInventory(home, path, files);
      current.writers.assertCurrent();
      assertPurgeWriterSet(home, declaredRoots, current.writers.writers, "before-intent");
      current.source.assertSourcesUnchanged();
      assertPlacementActivationOwner(owner, home);
    });
  afterIntent?.();
  for (let attempt = 0; ; attempt++) {
    mkdirSync(root, { mode: 0o700 });
    const created = lstatSync(root, { bigint: true });
    try {
      const touched = new Set([root]);
      writePurgeSurvivors(current.replay, (index, bytes) => {
        assertPlacementActivationOwner(owner, home);
        const file = join(root, files[index]!.path), dir = dirname(file);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        for (let parent = dir; parent !== root; parent = dirname(parent)) touched.add(parent);
        const fd = openSync(file, "wx", 0o600);
        try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
      });
      for (const dir of [...touched].sort((a, b) => b.length - a.length)) fsyncDirectory(dir);
      writeProfileJSON(join(root, "replay.json"), manifest);
      fsyncDirectory(home);
      buildReplayIndexes(home, root, successor.generation, realms, machine, view, owner);
      const replacement = stageReplacement(root, state, current, view, owner, states, approved.sidecars, inventories, beforeSeal, proofOptions, [...proofs]);
      fsyncDirectory(root);
      return { state, files, replacement, price };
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

const realmRoot = /^(?:user|projects\/[a-f0-9]{16})$/;
const realmArtifact = /^(user|projects\/[a-f0-9]{16})\/(.+)$/;
const segmentArtifact = /^(?:(?:legacy|legacy-main)\/)?(?:log|local)\/[A-Za-z0-9][A-Za-z0-9._-]*\.jsonl$/;
// The boundary seals a predecessor generation and log prefix. Replay never carries it forward.
const publisherBoundaryArtifact = /^local\/publisher-boundary-[a-f0-9]{16}\.json$/;
const derivedArtifact = /^(?:index(?:-v[0-9]+(?:-i[0-9]+)?)?|search(?:-s[0-9]+)?)\.db(?:-(?:shm|wal|journal))?$/;
function curatedArtifact(path: string): boolean {
  const name = realmArtifact.exec(path)?.[2];
  return !!name && (segmentArtifact.test(name) || publisherBoundaryArtifact.test(name) || derivedArtifact.test(name) ||
    ["generation.json", "generation-seal.json", "migration-sources.json", "prune-translations.jsonl", "legacy/machine.json", "legacy-main/machine.json"].includes(name));
}

/** Every directory component must remain a private, distinct directory within the home or stage. */
function artifactPath(root: string, path: string, create = false): string | undefined {
  let dir = root;
  const base = lstatSync(root, { throwIfNoEntry: false });
  if (!base || !base.isDirectory() || base.uid !== process.getuid?.() || (base.mode & 0o022) !== 0) return unavailable();
  const parts = path.split("/");
  if (parts.some(part => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part))) return unavailable();
  for (const part of parts.slice(0, -1)) {
    const next = join(dir, part);
    if (!lstatSync(next, { throwIfNoEntry: false })) {
      if (!create) return undefined;
      mkdirSync(next, { mode: 0o700 });
      fsyncDirectory(dir);
    }
    const stat = lstatSync(next);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0) return unavailable();
    dir = next;
  }
  return join(dir, parts.at(-1)!);
}

function readPurgeArtifact(root: string, path: string, brief = false): PurgeReplayFile | undefined {
  const file = artifactPath(root, path);
  if (!file) return undefined;
  const before = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!before) return undefined;
  if (!before.isFile() || before.uid !== BigInt(process.getuid?.() ?? -1) || before.nlink !== 1n || (before.mode & 0o022n) !== 0n) return unavailable();
  if (brief && ((before.mode & 0o077n) !== 0n || before.size > BigInt(BRIEF_CACHE_BYTES))) return unavailable();
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stamp = artifactStamp(before), hash = createHash("sha256"), buf = Buffer.alloc(64 * 1024);
    const bytes = Number(before.size);
    if (!Number.isSafeInteger(bytes) || bytes < 0 || artifactStamp(fstatSync(fd, { bigint: true })) !== stamp) return unavailable();
    let offset = 0;
    while (offset < bytes) {
      const length = readSync(fd, buf, 0, Math.min(buf.length, bytes - offset), offset);
      if (!length) return unavailable();
      hash.update(buf.subarray(0, length)); offset += length;
    }
    if (artifactStamp(fstatSync(fd, { bigint: true })) !== stamp || artifactStamp(lstatSync(file, { bigint: true })) !== stamp) return unavailable();
    return { path, bytes, hash: hash.digest("hex") };
  } finally { closeSync(fd); }
}

function capturePredecessorCurated(home: string, directories: readonly string[], inspect = readPurgeArtifact): PurgeReplayFile[] {
  const files: PurgeReplayFile[] = [];
  for (const dir of directories) {
    const root = relative(home, dir);
    if (!root) continue;
    if (!realmRoot.test(root)) return unavailable();
    const add = (path: string) => {
      if (!curatedArtifact(path)) return;
      const artifact = inspect(home, path);
      if (artifact) files.push(artifact);
    };
    for (const name of readdirSync(dir).sort()) add(`${root}/${name}`);
    for (const legacy of ["legacy/", "legacy-main/", ""]) {
      if (legacy) add(`${root}/${legacy}machine.json`);
      for (const type of ["log", "local"]) {
        const path = `${root}/${legacy}${type}`, full = artifactPath(home, path);
        if (!full) continue;
        const stat = lstatSync(full, { throwIfNoEntry: false });
        if (!stat) continue;
        if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0) return unavailable();
        for (const name of readdirSync(full).sort()) add(`${path}/${name}`);
      }
    }
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

function movePurgeArtifact(from: string, to: string): void {
  renameSync(from, to);
  fsyncDirectory(dirname(to));
  fsyncDirectory(dirname(from));
}

type PurgeCutPoint = "intent" | "before-seal" | "after-seal" | "epoch" | "data" | "locator" | "active" | "shards" | "selector" | "sidecar-swap" | "sidecar-cleanup" | "retire" | "cleanup" | "stage-cleaned";
type PurgeCutOptions = PurgeHandleOptions & { checkpoint?: (point: PurgeCutPoint) => void };
const FINAL_RECEIPT = "purge-last-receipt.json";
const UNREACHED_CUT = ["old remote and retained history", "other machines", "unverified local caches and historical copies",
  "capture and candidates", "work lists", "spools", "exports and backups"] as const;
const UNREACHED_HANDLES = "open handles in unreadable processes";
const UNREACHED_SIDECARS = ["old remote and retained history", "unmatched or unverified sidecars", "other machines' databases",
  "unverified local caches and historical copies", "work lists", "pending and quarantined spools", "exports and backups",
  "OS snapshots and free blocks"] as const;

function finishedReceipt(state: PurgeState, receipt: PurgeReplacementReceipt, stageIdentity: string, handleProof?: PurgeHandleProof[]) {
  const unreached = receipt.sidecarCut ? UNREACHED_SIDECARS : UNREACHED_CUT;
  const done = { schema: "agent-mem.purge-local-receipt/v1", intentSeal: state.seal, replacementSeal: receipt.seal,
    generation: state.successor.generation, epochHash: receipt.epochHash, stageIdentity, removed: receipt.remove,
    predecessorGeneration: state.source.generation, predecessorEpochHash: state.source.epoch,
    ...(receipt.sidecarCut ? { sidecarsRemoved: receipt.sidecarCut.reduce((n, item) => n + item.removed, 0) } : {}),
    ...(handleProof ? { handleProof } : {}),
    unreached: handleProof?.some(proof => proof.handleProof === "unproven") ? [...unreached, UNREACHED_HANDLES] : unreached, next: ROTATE };
  return { ...done, seal: hashJSON(done) };
}

// One uninterrupted installation records at most one swap per cut. A crash between
// ledger.record and the rename can consume another slot on resume. Keep the live checks.
function assertPurgeFinishFits(state: PurgeState, receipt: PurgeReplacementReceipt): void {
  const swaps = receipt.handleProof ? receipt.sidecarCut!.map(cut => ({
    sidecar: sidecarKey(cut),
    proof: { phase: "swap", handleProof: "unproven", unreadableProcesses: 16_384 } as const,
  })) : [];
  const proofs = receipt.handleProof && [...receipt.handleProof, ...swaps.map(entry => entry.proof)];
  if (swaps.length > MAX_SWAP_PROOFS || jsonBytes(sealedLedger(receipt.seal, swaps)) > LOCAL_METADATA_MAX_BYTES
    || jsonBytes(finishedReceipt(state, receipt, widthHash, proofs)) > LOCAL_METADATA_MAX_BYTES) return unavailable();
}

function installReplacement(home: string, state: PurgeState, mutation: MutationHandle, owner: PlacementActivationOwner,
  readBinding: () => ActivePlacementBinding | undefined, options: PurgeCutOptions) {
  const receipt = readPurgeReplacement(home), stage = join(home, `purge-stage-${state.successor.generation}`);
  const stageIdentity = lstatSync(stage, { bigint: true });
  const linuxProof = platform() === "linux" && !!receipt.sidecarCut?.length;
  if (linuxProof !== !!receipt.handleProof) return unavailable();
  const ledger = linuxProof ? swapProofLedger(stage, receipt) : undefined;
  const staged = new Map(receipt.artifacts.map(artifact => [artifact.path, artifact.hash]));
  const prior = new Map(receipt.predecessorCurated.map(artifact => [artifact.path, artifact.hash]));
  const expectHash = (root: string, path: string, expected: string | undefined) => {
    if (readPurgeArtifact(root, path)?.hash !== expected) return unavailable();
  };
  const check = () => {
    assertPlacementActivationOwner(owner, home);
    const named = lstatSync(stage, { bigint: true });
    if (readPurgeState(home)?.seal !== state.seal || !named.isDirectory() || named.dev !== stageIdentity.dev || named.ino !== stageIdentity.ino) return unavailable();
  };
  const epoch = `sync-placement/epochs/${receipt.epochHash}`;
  const epochFiles = receipt.artifacts.filter(file => file.path.startsWith(`install/${epoch}/`));
  const namedEpoch = artifactPath(home, epoch)!;
  const epochInstalled = lstatSync(namedEpoch, { throwIfNoEntry: false }) !== undefined;
  const verifyEpoch = (root: string, prefix: string) => {
    if (!epochFiles.some(file => file.path === `install/${epoch}/epoch.json`)) return unavailable();
    for (const file of epochFiles) expectHash(root, prefix + file.path.slice("install/".length), file.hash);
  };
  const metadata = (["sync-placement/active.json", SYNC_PLACEMENT_WRITER_ROOTS_FILE, "shards.json", "profile.json"] as const);
  for (const path of metadata) {
    const actual = readPurgeArtifact(home, path)?.hash, successor = staged.get(`install/${path}`);
    if (!successor || (actual !== receipt.predecessor[path] && (!epochInstalled || actual !== successor))) return unavailable();
    expectHash(stage, `install/${path}`, successor);
  }
  const fields = receipt.artifacts.filter(item => curatedArtifact(item.path));
  const directories = [...new Set(fields.map(item => join(home, realmArtifact.exec(item.path)![1]!)))].sort();
  const currentData = () => capturePredecessorCurated(home, directories);
  if (epochInstalled) verifyEpoch(home, "");
  else {
    verifyEpoch(stage, "install/");
    for (const artifact of receipt.artifacts) expectHash(stage, artifact.path, artifact.hash);
    if (canonicalJSON(currentData()) !== canonicalJSON(receipt.predecessorCurated)) return unavailable();
  }
  check();
  writePurgePublicationBlock(home, mutation);
  // The epoch rename is the first install write. Its complete digest set records the forward-only commit point.
  if (!epochInstalled) movePurgeArtifact(artifactPath(stage, `install/${epoch}`)!, namedEpoch);
  verifyEpoch(home, "");
  options.checkpoint?.("epoch");
  const data = new Set([...prior.keys(), ...fields.map(item => item.path)]);
  const selectorInstalled = readPurgeArtifact(home, "profile.json")?.hash === staged.get("install/profile.json");
  const installData = (path: string, previous: string | undefined, next: string | undefined) => {
    check();
    const live = readPurgeArtifact(home, path)?.hash, retired = `retired/${path}`;
    const backup = readPurgeArtifact(stage, retired)?.hash;
    if (backup !== undefined && backup !== previous) return unavailable();
    if (live === next) {
      if (!selectorInstalled && previous !== undefined && previous !== next && backup !== previous) return unavailable();
      return;
    }
    if (live !== undefined) {
      if (live !== previous || backup !== undefined) return unavailable();
      movePurgeArtifact(artifactPath(home, path)!, artifactPath(stage, retired, true)!);
    } else if (previous !== undefined && backup === undefined) return unavailable();
    if (next !== undefined) {
      expectHash(stage, path, next);
      movePurgeArtifact(artifactPath(stage, path)!, artifactPath(home, path, true)!);
    }
    expectHash(home, path, next);
  };
  for (const path of data) installData(path, prior.get(path), staged.get(path));
  for (const file of receipt.artifacts.filter(item => item.path.startsWith("public-prune-input-sets/"))) {
    const live = readPurgeArtifact(home, file.path)?.hash;
    if (live !== file.hash) {
      if (live !== undefined) return unavailable();
      expectHash(stage, file.path, file.hash);
      movePurgeArtifact(artifactPath(stage, file.path)!, artifactPath(home, file.path, true)!);
    }
  }
  options.checkpoint?.("data");
  const putMetadata = (path: typeof PREDECESSOR_PATHS[number], point: PurgeCutPoint) => {
    check();
    const source = `install/${path}`, expected = staged.get(source), live = readPurgeArtifact(home, path)?.hash;
    if (live !== expected) {
      if (live !== receipt.predecessor[path] || !expected) return unavailable();
      const text = readPrivatePurgeText(artifactPath(stage, source)!, LOCAL_METADATA_MAX_BYTES);
      if (createHash("sha256").update(text).digest("hex") !== expected) return unavailable();
      writeProfileJSON(artifactPath(home, path)!, JSON.parse(text));
    }
    expectHash(home, path, expected);
    options.checkpoint?.(point);
  };
  putMetadata(SYNC_PLACEMENT_WRITER_ROOTS_FILE, "locator");
  putMetadata("sync-placement/active.json", "active");
  putMetadata("shards.json", "shards");
  putMetadata("profile.json", "selector");
  const binding = readBinding();
  if (binding?.profile.generation !== state.successor.generation || binding.profile.placementHead !== receipt.epochHash
    || readPlacementJournal(home, receipt.epochHash).pending) return unavailable();
  for (const path of data) expectHash(home, path, staged.get(path));
  if (canonicalJSON(currentData()) !== canonicalJSON([...fields].sort((a, b) => a.path.localeCompare(b.path)))) return unavailable();
  verifyEpoch(home, "");
  const locator = readPrivatePurgeText(join(home, SYNC_PLACEMENT_WRITER_ROOTS_FILE), LOCAL_METADATA_MAX_BYTES);
  const roots = (JSON.parse(locator) as { roots: { root: string }[] }).roots.map(row => row.root);
  const measured = assertPurgeWriterSet(home, roots, binding.activation.writers, "install");
  const identity = { homeHash: binding.epoch.homeHash, epochHash: receipt.epochHash, activationHash: binding.activation.seal };
  const validated = planSyncPlacementWriterRoots({ ...identity, roots: measured.roots }, { ...identity, writers: binding.activation.writers });
  if (locator !== canonicalJSON(validated) + "\n") return unavailable();
  if (receipt.sidecarCut) assertPurgeSidecarWriterFloors(home, measured.writers);
  for (const replacement of receipt.sidecarCut ?? []) {
    check();
    installSidecarCut(home, stage, replacement, staged, options, ledger);
  }
  for (const [path, expected] of prior) {
    check();
    const retired = `retired/${path}`, backup = readPurgeArtifact(stage, retired)?.hash;
    if (backup === undefined) continue;
    if (backup !== expected) return unavailable();
    const file = artifactPath(stage, retired)!;
    unlinkSync(file);
    fsyncDirectory(dirname(file));
    options.checkpoint?.("retire");
  }
  for (const cut of receipt.sidecarCut ?? []) {
    if (cut.store === "capture" && Object.keys(checkBriefCut(home, cut)).length) return unavailable();
  }
  const handleProof = ledger && [...receipt.handleProof!, ...ledger.proofs()];
  const sealed = finishedReceipt(state, receipt, purgeDirectoryIdentity(stageIdentity), handleProof);
  check();
  writeProfileJSON(join(home, FINAL_RECEIPT), sealed);
  options.checkpoint?.("cleanup");
  invalidateCuratedCaches(home);
  check();
  rmSync(stage, { recursive: true });
  fsyncDirectory(home);
  options.checkpoint?.("stage-cleaned");
  unlinkSync(join(home, PURGE_INTENT_FILE));
  fsyncDirectory(home);
  return sealed;
}

export async function applyPurge(homeInput: string, approved: PurgePreview, options: PurgeCutOptions = {}, announced?: readonly PurgeRow[]) {
  const plan = decodePurgePlan(canonicalJSON(approved), announced !== undefined);
  if (plan.sidecars) assertPurgeMatcherPlatform();
  const home = realPath(homeInput);
  const directories = previewPurgeSources(home).directories;
  await withPlacementActivationFences(home, directories, async (_mutation, owner) => {
    stagePurgeReplay(home, plan, { generation: randomBytes(16).toString("hex") }, owner,
      () => options.checkpoint?.("before-seal"), () => options.checkpoint?.("intent"), announced, options);
    options.checkpoint?.("after-seal");
  });
  return resumePurge(home, options);
}

const purgeDirectoryIdentity = (stat: BigIntStats) => hashJSON([stat.dev, stat.ino, stat.uid].map(String));

function readFinishedPurge(home: string, state?: PurgeState) {
  const file = join(home, FINAL_RECEIPT);
  if (!lstatSync(file, { throwIfNoEntry: false })) return undefined;
  const text = readPrivatePurgeText(file, LOCAL_METADATA_MAX_BYTES);
  const value = JSON.parse(text) as Record<string, unknown>;
  const sidecars = Object.hasOwn(value, "sidecarsRemoved");
  const predecessor = Object.hasOwn(value, "predecessorGeneration") || Object.hasOwn(value, "predecessorEpochHash");
  const row = record(value, ["schema", "intentSeal", "replacementSeal", "generation", "epochHash", "stageIdentity", "removed", "unreached", "next", "seal",
    ...(sidecars ? ["sidecarsRemoved"] : []), ...(predecessor ? ["predecessorGeneration", "predecessorEpochHash"] : []),
    ...(Object.hasOwn(value, "handleProof") ? ["handleProof"] : [])]);
  if (state && row.intentSeal !== state.seal) return undefined;
  const { seal, ...body } = row;
  const proofs = Object.hasOwn(row, "handleProof") ? decodeProofs(row.handleProof, MAX_SWAP_PROOFS + 3) : undefined;
  if (proofs && (!sidecars || row.sidecarsRemoved === 0 || !proofs.some(proof => proof.phase === "seal") || !proofs.some(proof => proof.phase === "swap"))) return unavailable();
  const unreached = sidecars ? UNREACHED_SIDECARS : UNREACHED_CUT;
  const expectedUnreached = proofs?.some(proof => proof.handleProof === "unproven") ? [...unreached, UNREACHED_HANDLES] : unreached;
  if (row.schema !== "agent-mem.purge-local-receipt/v1" || row.next !== ROTATE || seal !== hashJSON(body)
    || text !== canonicalJSON(row) + "\n" || (state && row.generation !== state.successor.generation)
    || canonicalJSON(row.unreached) !== canonicalJSON(expectedUnreached)
    || (sidecars && (typeof row.sidecarsRemoved !== "number" || !Number.isSafeInteger(row.sidecarsRemoved) || row.sidecarsRemoved < 0 || row.sidecarsRemoved > 1000))
    || !Array.isArray(row.removed)) return unavailable();
  for (const field of ["intentSeal", "replacementSeal", "epochHash", "stageIdentity"]) hex(row[field], HASH);
  hex(row.generation, ID);
  if (predecessor) {
    const generation = hex(row.predecessorGeneration, ID), epoch = hex(row.predecessorEpochHash, HASH);
    if (generation === row.generation || epoch === row.epochHash
      || (state && (state.source.generation !== generation || state.source.epoch !== epoch))) return unavailable();
  }
  for (const item of row.removed) {
    const target = record(item, ["id", "rowHash"]);
    hex(target.id, ID); hex(target.rowHash, HASH);
  }
  return row;
}

/** Verify the completed local cut without resuming a pending operation. */
export function readFinishedRemotePurge(home: string): FinishedRemotePurgeLocal {
  const done = readFinishedPurge(home);
  if (!done || purgePublicationRefusal(home) !== PURGE_PUBLICATION_BLOCKED
    || !Object.hasOwn(done, "predecessorGeneration") || !Object.hasOwn(done, "predecessorEpochHash")) {
    throw remotePurgeRefusal("predecessor unavailable");
  }
  return {
    localReceipt: hex(done.seal, HASH),
    predecessor: { generation: hex(done.predecessorGeneration, ID), epoch: hex(done.predecessorEpochHash, HASH) },
    successor: { generation: hex(done.generation, ID), epoch: hex(done.epochHash, HASH) },
    removed: (done.removed as unknown[]).map(item => {
      const target = record(item, ["id", "rowHash"]);
      return { id: hex(target.id, ID), rowHash: hex(target.rowHash, HASH) };
    }),
  };
}

async function finishPurgeRetirement(home: string, state: PurgeState, options: PurgeCutOptions) {
  return withPurgeRecovery(home, [], async (locked, _mutation, owner, readBinding) => {
    const done = readFinishedPurge(home, locked), binding = readBinding();
    if (locked.seal !== state.seal || !done || !binding || binding.profile.generation !== done.generation
      || binding.profile.placementHead !== done.epochHash || readPlacementJournal(home, binding.profile.placementHead).pending) return unavailable();
    const block = readPrivatePurgeText(join(home, PURGE_PUBLICATION_BLOCK_FILE), LIMIT);
    if (block !== canonicalJSON({ schema: "agent-mem.purge-publication-block/v1" }) + "\n") return unavailable();
    const root = join(home, `purge-stage-${state.successor.generation}`), stat = lstatSync(root, { bigint: true, throwIfNoEntry: false });
    assertPlacementActivationOwner(owner, home);
    if (!state.captureBriefCut && done.sidecarsRemoved) {
      // A legacy receipt has no locations. Prefer the sealed cut while it
      // exists. Without it only report possible leftovers, never unlink them.
      // No extra names are proven. Pass an empty inventory to bound each refusal.
      // Only CAPTURE_BRIEF is omitted by legacyBriefCheck, so a full batch always refuses.
      if (stat && lstatSync(join(root, REPLACEMENT_FILE), { throwIfNoEntry: false })) {
        const replacement = readPurgeReplacement(home);
        if (replacement.seal !== done.replacementSeal) return unavailable();
        for (const cut of replacement.sidecarCut ?? []) if (cut.store === "capture") {
          legacyBriefCheck(cut.path, captureBriefInventory(home, cut.path, {}));
        }
      } else {
        const locations = sidecarLocations(home, binding.shards.machine.id);
        for (const source of locations.files) if (source.store === "capture") {
          const path = relative(home, source.file);
          legacyBriefCheck(path, captureBriefInventory(home, path, {}));
        }
        locations.assertCurrent();
      }
    }
    if (stat) {
      if (!stat.isDirectory() || purgeDirectoryIdentity(stat) !== done.stageIdentity) return unavailable();
      invalidateCuratedCaches(home);
      rmSync(root, { recursive: true });
      fsyncDirectory(home);
    }
    options.checkpoint?.("stage-cleaned");
    unlinkSync(join(home, PURGE_INTENT_FILE));
    fsyncDirectory(home);
    if (purgePublicationRefusal(home) !== PURGE_PUBLICATION_BLOCKED) return unavailable();
    return done;
  });
}

async function discardIncompleteStage(home: string, state: PurgeState) {
  const root = join(home, `purge-stage-${state.successor.generation}`);
  return withPurgeRecovery(home, [], async (locked, _mutation, owner, readBinding) => {
    if (state.seal !== locked.seal || lstatSync(join(root, REPLACEMENT_FILE), { throwIfNoEntry: false })) return unavailable();
    const binding = readBinding();
    if (binding?.profile.placementHead !== state.source.epoch || binding.profile.generation !== state.source.generation
      || readPlacementJournal(home, state.source.epoch).headHash !== state.source.journal) return unavailable();
    // If a sealed receipt was lost after an epoch move, missing stage data cannot authorize discard.
    const epochs = artifactPath(home, "sync-placement/epochs")!;
    const names = readdirSync(epochs);
    if (names.length > 256 || names.some(name => !HASH.test(name))) return unavailable();
    for (const name of names) {
      const text = readPrivatePurgeText(artifactPath(home, `sync-placement/epochs/${name}/epoch.json`)!, LOCAL_METADATA_MAX_BYTES);
      if ((JSON.parse(text) as { generation?: unknown }).generation === state.successor.generation) return unavailable();
    }
    assertPlacementActivationOwner(owner, home);
    const stage = lstatSync(root, { throwIfNoEntry: false });
    if (stage) {
      if (!stage.isDirectory() || stage.uid !== process.getuid?.() || (stage.mode & 0o777) !== 0o700) return unavailable();
      rmSync(root, { recursive: true });
      fsyncDirectory(home);
    }
    unlinkSync(join(home, PURGE_INTENT_FILE));
    fsyncDirectory(home);
    return { discarded: true, next: "Run amem purge with the full entry ID to review a fresh preview. Rotate or revoke the leaked credential." };
  });
}

export async function resumePurge(homeInput: string, options: PurgeCutOptions = {}) {
  const home = realPath(homeInput), state = readPurgeState(home);
  if (!state) {
    const done = readFinishedPurge(home);
    if (!done || purgePublicationRefusal(home) !== PURGE_PUBLICATION_BLOCKED) return unavailable();
    const binding = readActivePlacementBinding(home, readProfileJSON(join(home, "profile.json")), readProfileJSON(join(home, "shards.json")));
    if (!binding || binding.profile.placementHead !== done.epochHash || binding.profile.generation !== done.generation) return unavailable();
    return done;
  }
  if (readFinishedPurge(home, state)) return finishPurgeRetirement(home, state, options);
  const replacement = join(home, `purge-stage-${state.successor.generation}`, REPLACEMENT_FILE);
  if (!lstatSync(replacement, { throwIfNoEntry: false })) return discardIncompleteStage(home, state);
  const receipt = readPurgeReplacement(home);
  if (receipt.sidecarCut) assertPurgeMatcherPlatform();
  const directories = [...new Set(receipt.artifacts.filter(item => curatedArtifact(item.path)).map(item =>
    join(home, realmArtifact.exec(item.path)![1]!)))].sort();
  return withPurgeRecovery(home, directories, async (locked, mutation, owner, readBinding) => {
    if (locked.seal !== state.seal) return unavailable();
    return installReplacement(home, locked, mutation, owner, readBinding, options);
  });
}

// A missing name means absent at the cut. Never interpret names supplied by a journal as arbitrary paths.
type BriefFiles = Record<string, string>;
const MAX_BRIEF_TEMPS = 64;
function extraBrief(name: string): boolean {
  return name === CAPTURE_BRIEF_V2 || name === CAPTURE_BRIEF + ".tmp" || name === CAPTURE_BRIEF_V2 + ".tmp" || isLegacyCaptureTemp(name);
}

function captureBriefInventory(home: string, path: string, sealed?: BriefFiles): BriefFiles {
  const dir = dirname(path);
  try {
    const db = artifactPath(home, path);
    if (!db) return {};
    const files: BriefFiles = {};
    const reader = opendirSync(dirname(db));
    try {
      let temps = 0, added = 0;
      for (let entry; (entry = reader.readSync());) {
        const name = entry.name;
        if (name !== CAPTURE_BRIEF && !extraBrief(name)) continue;
        if (!sealed && name.endsWith(".tmp") && ++temps > MAX_BRIEF_TEMPS) return unavailable();
        files[name] = readPurgeArtifact(home, dir + "/" + name, true)?.hash ?? unavailable();
        // A sealed cut already bounds known names. Collect at most one batch of
        // additions for the refusal, regardless of directory enumeration order.
        if (sealed && !Object.hasOwn(sealed, name) && ++added === MAX_BRIEF_TEMPS) break;
      }
    } finally { reader.closeSync(); }
    return files;
  } catch {
    throw new Error(`Unsafe or unreadable capture brief files in ${dir}. Stop writers, check private regular files and the ${MAX_BRIEF_TEMPS} temp limit per docs/purge-design.md row 20, then retry amem purge.`);
  }
}

function legacyBriefCheck(path: string, files: BriefFiles): void {
  const names = Object.keys(files).filter(extraBrief);
  if (names.length) throw new Error(`Older purge cannot verify capture caches in ${dirname(path)}: ${names.join(", ")}. Stop writers, clear these files per docs/purge-design.md row 20, then run amem purge --resume.`);
}

function assertBriefInventory(home: string, path: string, expected: BriefFiles): void {
  if (canonicalJSON(captureBriefInventory(home, path)) !== canonicalJSON(expected)) {
    throw new Error(`Capture briefs changed in ${dirname(path)} before sealing. Stop writers, run amem purge --resume to discard the incomplete stage, then retry the purge.`);
  }
}

function checkBriefCut(home: string, cut: SidecarCut): BriefFiles {
  const expected: BriefFiles = { ...cut.briefFiles };
  if (cut.brief !== null) expected[CAPTURE_BRIEF] = cut.brief;
  const actual = captureBriefInventory(home, cut.path, expected);
  if (!cut.briefFiles) legacyBriefCheck(cut.path, actual);
  // Removal is already the desired outcome, even before the database swap.
  const changed = Object.keys(actual).filter(name => actual[name] !== expected[name]);
  if (changed.length) {
    throw new Error(`Capture briefs changed in ${dirname(cut.path)}: ${changed.join(", ")}. Stop writers, remove only these files and retry amem purge --resume.`);
  }
  return actual;
}

interface SidecarCut {
  briefFiles?: BriefFiles;
  store: VerifiedPurgeSidecar["store"];
  location: string;
  path: string;
  stamp: string;
  companions: Record<string, string | null>;
  brief: string | null;
  removed: number;
}
const sidecarCompanions = ["-wal", "-shm", "-journal"] as const;
const sidecarStagePath = (store: SidecarCut["store"], location: string) => `sidecars/${hashJSON([store, location])}.db`;

function decodeSidecarCut(value: unknown): SidecarCut[] {
  if (!Array.isArray(value) || value.length > 1000) return unavailable();
  const locations = new Set<string>();
  const stamp = (value: unknown): string => {
    if (typeof value !== "string" || !/^[0-9]+:[0-9]+:[0-9]+:-?[0-9]+:-?[0-9]+$/.test(value) || value.length > 128) return unavailable();
    return value;
  };
  return value.map(item => {
    const extended = Object.hasOwn(item, "briefFiles");
    const row = record(item, ["store", "location", "path", "stamp", "companions", "brief", "removed", ...(extended ? ["briefFiles"] : [])]);
    const briefFiles: BriefFiles = {};
    if (extended) {
      if (row.store !== "capture" || !row.briefFiles || typeof row.briefFiles !== "object" || Array.isArray(row.briefFiles)) return unavailable();
      const names = Object.keys(row.briefFiles);
      if (names.filter(name => name.endsWith(".tmp")).length > MAX_BRIEF_TEMPS || !names.every(extraBrief)) return unavailable();
      for (const [name, hash] of Object.entries(record(row.briefFiles, names))) briefFiles[name] = hex(hash, HASH);
    }
    const { store, location, path, brief, removed } = row;
    if (typeof path !== "string" || typeof location !== "string" || typeof removed !== "number" || !Number.isSafeInteger(removed)
      || removed < 1 || removed > 1000 || locations.has(path)) return unavailable();
    if (store === "candidate") {
      if (location !== "home" || path !== "candidates.db" || brief !== null) return unavailable();
    } else if (store === "capture") {
      if (!/^[a-f0-9]{16}$/.test(location) || !new RegExp(`^projects/${location}/machine/[a-f0-9]{16}/capture[.]db$`).test(path)) return unavailable();
      if (brief !== null) hex(brief, HASH);
    } else return unavailable();
    locations.add(path);
    const evidence = record(row.companions, sidecarCompanions);
    return { store, location, path, stamp: stamp(row.stamp), companions: Object.fromEntries(sidecarCompanions.map(suffix => [
      suffix, evidence[suffix] === null ? null : stamp(evidence[suffix]),
    ])), brief: brief as string | null, ...(extended ? { briefFiles } : {}), removed };
  });
}

function stageSidecarCut(home: string, stage: string, sources: readonly VerifiedPurgeSidecar[], inventories: Map<string, BriefFiles>): SidecarCut[] {
  if (!sources.length) return [];
  const root = join(stage, "sidecars");
  mkdirSync(root, { mode: 0o700 });
  return describeSidecarCut(home, sources, inventories, root);
}

function describeSidecarCut(home: string, sources: readonly VerifiedPurgeSidecar[], inventories: Map<string, BriefFiles>, root?: string): SidecarCut[] {
  return decodeSidecarCut(sources.map(source => {
    if (root) buildPurgeSidecar(root, source);
    const path = relative(home, source.file);
    const files = source.store === "capture" ? inventories.get(path) ?? unavailable() : {};
    if (source.store === "capture") assertBriefInventory(home, path, files);
    const { [CAPTURE_BRIEF]: brief = null, ...briefFiles } = files;
    return { store: source.store, location: source.location, path, stamp: source.stamp,
      companions: source.companions, brief, ...(source.store === "capture" ? { briefFiles } : {}), removed: source.matches.length };
  }));
}

const MAX_SWAP_PROOFS = 1500;
function decodeProofs(value: unknown, max: number): PurgeHandleProof[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > max) return unavailable();
  return value.map(item => decodePurgeHandleProof(item) ?? unavailable());
}

const sidecarKey = (cut: SidecarCut) => hashJSON([cut.store, cut.location]);
function sealedLedger(replacement: string, entries: { sidecar: string; proof: PurgeHandleProof }[]) {
  const body = { replacement, entries };
  return { ...body, seal: hashJSON(body) };
}

/** Write each proof before the rename. A resumed swap cannot lose evidence from an earlier attempt. */
function swapProofLedger(stage: string, receipt: PurgeReplacementReceipt) {
  const file = join(stage, "linux-handle-proofs.json");
  const key = sidecarKey;
  const valid = new Set(receipt.sidecarCut?.map(key));
  const entries: { sidecar: string; proof: PurgeHandleProof }[] = [];
  const sealed = () => sealedLedger(receipt.seal, entries);
  if (lstatSync(file, { throwIfNoEntry: false })) {
    const text = readPrivatePurgeText(file, LOCAL_METADATA_MAX_BYTES);
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return unavailable(); }
    const value = record(parsed, ["replacement", "entries", "seal"]);
    if (value.replacement !== receipt.seal || !Array.isArray(value.entries) || value.entries.length > MAX_SWAP_PROOFS) return unavailable();
    for (const entry of value.entries) {
      const row = record(entry, ["sidecar", "proof"]), sidecar = hex(row.sidecar, HASH), proof = decodePurgeHandleProof(row.proof);
      if (!valid.has(sidecar) || proof?.phase !== "swap") return unavailable();
      entries.push({ sidecar, proof });
    }
    if (text !== canonicalJSON(sealed()) + "\n") return unavailable();
  }
  return {
    record(cut: SidecarCut, proof: PurgeHandleProof) {
      if (entries.length >= MAX_SWAP_PROOFS) return unavailable();
      entries.push({ sidecar: key(cut), proof });
      if (Buffer.byteLength(canonicalJSON(sealed())) + 1 > LOCAL_METADATA_MAX_BYTES) return unavailable();
      writeProfileJSON(file, sealed());
    },
    contains: (cut: SidecarCut) => entries.some(entry => entry.sidecar === key(cut)),
    proofs: () => entries.map(entry => entry.proof),
  };
}

function installSidecarCut(home: string, stage: string, cut: SidecarCut, artifacts: ReadonlyMap<string, string>, options: PurgeCutOptions, ledger?: ReturnType<typeof swapProofLedger>): void {
  const path = artifactPath(home, cut.path), staged = sidecarStagePath(cut.store, cut.location), expected = artifacts.get(staged);
  if (!path || !expected) return unavailable();
  const live = readPurgeArtifact(home, cut.path)?.hash;
  if (live !== expected) {
    if (readPurgeArtifact(stage, staged)?.hash !== expected) return unavailable();
    if (cut.store === "capture") checkBriefCut(home, cut);
    assertPurgeSidecarUnchanged({ ...cut, file: path, matches: [] });
    const proof = assertPurgeSidecarsClosed([path], options, "swap");
    if (ledger) {
      if (!proof) return unavailable();
      ledger.record(cut, proof);
    }
    assertPurgeSidecarUnchanged({ ...cut, file: path, matches: [] });
    // Brief publication holds the capture DB open through both renames. The
    // intent excludes new publishers and the swap proof checks existing handles.
    if (cut.store === "capture") checkBriefCut(home, cut);
    movePurgeArtifact(artifactPath(stage, staged)!, path);
  }
  if (readPurgeArtifact(home, cut.path)?.hash !== expected || (ledger && !ledger.contains(cut))) return unavailable();
  options.checkpoint?.("sidecar-swap");
  const companions = purgeSidecarState(path).companions;
  for (const suffix of sidecarCompanions) {
    const observed = companions[suffix];
    if (observed === null) continue;
    if (observed !== cut.companions[suffix]) return unavailable();
    unlinkSync(path + suffix);
    fsyncDirectory(dirname(path));
  }
  if (cut.store === "capture") {
    for (const [name, hash] of Object.entries(checkBriefCut(home, cut))) {
      const brief = dirname(cut.path) + "/" + name;
      if (readPurgeArtifact(home, brief, true)?.hash !== hash) return unavailable();
      unlinkSync(artifactPath(home, brief)!);
      fsyncDirectory(dirname(path));
    }
  }
  options.checkpoint?.("sidecar-cleanup");
}
