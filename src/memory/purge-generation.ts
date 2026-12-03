import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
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
import { validatePlacementBaseV2 } from "./sync-placement-format.ts";
import { assertPlacementActivationOwner, type PlacementActivationOwner } from "./sync-placement-activation-proof.ts";

const SCHEMA = "agent-mem.purge-intent/v1";
const LIMIT = 4096;
const ID = /^[a-f0-9]{32}$/;
const HASH = /^[a-f0-9]{64}$/;
const unavailable = (): never => { throw new Error("Local purge intent is unavailable or invalid; keep the home closed and use amem doctor to check the barrier."); };

interface PurgeBinding {
  generation: string;
  epoch: string;
}

export interface PurgePreparation {
  source: PurgeBinding & { binding: string; writerRevision: string; journal: string };
  successor: PurgeBinding;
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
  const successor = record(input.successor, ["generation", "epoch"]);
  const state: PurgePreparation = {
    source: {
      generation: hex(source.generation, ID), epoch: hex(source.epoch, HASH), binding: hex(source.binding, HASH),
      writerRevision: hex(source.writerRevision, HASH), journal: hex(source.journal, HASH),
    },
    successor: { generation: hex(successor.generation, ID), epoch: hex(successor.epoch, HASH) },
    planSeal: hex(input.planSeal, HASH), replaySeal: hex(input.replaySeal, HASH),
  };
  if (state.source.generation === state.successor.generation || state.source.epoch === state.successor.epoch) return unavailable();
  return state;
}

/** A structured receipt is diagnostic evidence. Every other file shape still blocks normal admission. */
export function readPurgeState(home: string): PurgeState | undefined {
  if (!purgePending(home)) return undefined;
  const file = join(home, PURGE_INTENT_FILE);
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { return unavailable(); }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(process.getuid?.() ?? -1)
      || (stat.mode & 0o777n) !== 0o600n || stat.size > BigInt(LIMIT)) return unavailable();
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
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    const input = record(JSON.parse(text),
      ["schema", "phase", "source", "successor", "planSeal", "replaySeal", "seal"]);
    const body: Omit<PurgeState, "seal"> = { schema: SCHEMA, phase: "prepared",
      ...preparation({ source: input.source, successor: input.successor, planSeal: input.planSeal, replaySeal: input.replaySeal }) };
    if (input.schema !== SCHEMA || input.phase !== body.phase || input.seal !== hashJSON(body)) return unavailable();
    const state = { ...body, seal: input.seal };
    if (text !== canonicalJSON(state) + "\n") return unavailable();
    return state;
  } catch { return unavailable(); }
  finally { closeSync(fd); }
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
export function writePurgeState(home: string, input: PurgePreparation, owner: PlacementActivationOwner): PurgeState {
  assertPlacementActivationOwner(owner, home);
  const body: Omit<PurgeState, "seal"> = { schema: SCHEMA, phase: "prepared", ...preparation(input) };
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
  return realm.scope === "user" ? "user" : `projects/${hex(realm.keyHash, HASH)}`;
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
      const fd = openSync(join(dir, file), constants.O_RDONLY | constants.O_NOFOLLOW);
      try { fsyncSync(fd); } finally { closeSync(fd); }
    }
    writeProfileJSON(join(dir, "generation-seal.json"), { schema: "agent-mem.generation-seal/v1", generation,
      descriptorHash: hashJSON(descriptor), sourceDigest: hashJSON({ sources }) });
    fsyncDirectory(dirname(dir));
  }
}

/** Seal the approved predecessor before writing any survivor bytes into the private stage. */
export function stagePurgeReplay(home: string, approved: PurgePreview, successor: PurgePreparation["successor"], owner: PlacementActivationOwner) {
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
  mkdirSync(root, { mode: 0o700 });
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
  fsyncDirectory(root);
  return { state, files };
}
