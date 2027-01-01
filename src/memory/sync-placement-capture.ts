import type { PlacementPublicationSource } from "./sync-placement-publication-plan.ts";
import { validatePlacementKey, type PlacementRealm } from "./sync-placement-journal-format.ts";
import { types } from "node:util";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { canonicalJSON, generationDescriptor, hashJSON, validateVaultLinkRow, type BoundProfile, type VaultLinkRow } from "./generation.ts";
import { validatePlacementBaseV2, validatePlacementProfile, validatePlacementShards, PLACEMENT_PROFILE_SCHEMA } from "./sync-placement-format.ts";
import { planSyncPlacementActivation, type SyncPlacementActivationContext, type SyncPlacementWriterAttestation } from "./sync-placement-plan.ts";
import { readPublicPruneViewForActivation, PUBLIC_PRUNE_INTENT } from "./public-prune-view.ts";
import { realPath, DENY_NAMES, DENY_SEGMENTS } from "./platform.ts";
import { profileLockRefusal } from "./profile-lock-diagnostic.ts";
import { loadAmemConfig } from "./config.ts";
import { memoryPolicySnapshot } from "./policy.ts";
import { SegmentReader, SegmentReadBudgetError, checkedEntry, completeLines, type LegacySegment } from "./bridge.ts";
import { shardLegacySnapshotSteps } from "./shard-bridge.ts";
import { coalesceGenerationSource } from "./generation-index.ts";
import { validatePruneRow, type PruneSourceRow, type PruneRow } from "./prune.ts";
import { shardKeyHash, SHARD_SCHEMA } from "./shard.ts";
import { SyncPlacementJournalError, placementKeyId, validatePlacementActiveFence, type PlacementKey } from "./sync-placement-journal-format.ts";
import { readPlacementActivationIntent } from "./sync-placement-activation-storage.ts";
import { homeIdentityHash } from "./home-identity.ts";
import type { Entry } from "./store.ts";
import { assertPlacementRuntime } from "./sync-placement-guard.ts";
import { activationSourceMarkers, assertPlacementActivationOwner, type PlacementActivationOwner, type PlacementActivationCaptureProof } from "./sync-placement-activation-proof.ts";
import { readEffectiveSyncPlacementWriters, writerBoundPlacementContextHash, writerInventoryEvidence, type EffectiveSyncPlacementWriters } from "./sync-placement-effective-writers.ts";
import { SharedWriterRevisionError } from "./sync-placement-writer-revision-format.ts";
import { inspectionBoundReceipt, type InspectionBound } from "./inspection-bound.ts";
import { PLACEMENT_SOURCE_MAX_BYTES, PLACEMENT_SOURCE_MAX_ROWS } from "./sync-placement-bound.ts";
import { cooperativeYield } from "./sync-placement-yield.ts";
import { projectDirectorySnapshot, projectDirectorySourceFacts, PLACEMENT_PROJECT_ENTRY_LIMIT, PLACEMENT_REALM_LIMIT, ProjectDirectoryBoundError } from "./sync-placement-project-directories.ts";

/** The byte ceiling spans the home. Each file is read twice (bytes, then a stable recheck). */
export const PLACEMENT_CAPTURE_MAX_SOURCE_BYTES = PLACEMENT_SOURCE_MAX_BYTES, PLACEMENT_CAPTURE_MAX_ROWS = PLACEMENT_SOURCE_MAX_ROWS;
/** Source capture refusal before any effect. Code stays "bound" for existing callers; the message names the phase and bound. */
export class PlacementSourceBoundError extends SyncPlacementJournalError {
  readonly bound?: InspectionBound;
  readonly nextStep: string;
  declare readonly purgeRealm?: PlacementRealm["scope"];
  constructor(bound?: InspectionBound, purgeRealm?: PlacementRealm["scope"]) {
    super("bound");
    this.name = "PlacementSourceBoundError";
    this.bound = bound && { kind: bound.kind, limit: bound.limit, observed: bound.observed };
    if (bound?.kind === "rows" && (purgeRealm === "user" || purgeRealm === "project")) {
      this.purgeRealm = purgeRealm;
      const realm = purgeRealm === "user" ? "the user" : "a project";
      this.nextStep = 'Keep the home intact and see "Size limits and recovery" in docs/purge.md.';
      this.message = `Purge stopped in ${realm} realm after reading ${bound.observed} rows. The limit is ${bound.limit} rows for the user realm and each project realm. No journal, marker or source was changed. ${this.nextStep}`;
      return;
    }
    const detail = bound ? `${bound.kind} bound (observed ${bound.observed}, limit ${bound.limit})` : "read bound";
    this.nextStep = bound?.kind === "source-files" && bound.limit === PLACEMENT_PROJECT_ENTRY_LIMIT
      ? "Review the project inventory, preview eligible empty shards with amem gc --empty-shards, then rerun amem migrate --sync-placement --dry-run; retain every other input."
      : "Retain the inputs and request a reviewed chunked placement capture before retrying.";
    const scope = bound?.kind !== "source-files" ? ""
      : bound.limit === PLACEMENT_PROJECT_ENTRY_LIMIT ? ` The project-directory enumeration cap is ${PLACEMENT_PROJECT_ENTRY_LIMIT}; the realm bound remains 256.`
      : bound.limit === 256 ? " The selected and captured realm inventory remains capped at 256."
      : bound.limit === 16 ? " Each project shard and the user realm hold at most 16 metadata objects."
      : bound.limit === 4096 ? " The home-wide metadata-object cap is 4096."
      : "";
    this.message = `Sync placement source capture exceeds its supported ${detail}; no journal, marker or source was changed. This is not journal corruption.${scope} ${this.nextStep}`;
  }
}

/** A pending profile/public-prune operation blocks capture without changing the shared journal error code. */
export class PlacementPendingSourceError extends SyncPlacementJournalError {
  constructor(readonly nextStep: string) {
    super("changed");
    this.message = `Sync placement source capture is blocked by a pending operation. ${nextStep}`;
    this.name = "PlacementPendingSourceError";
  }
}

function pendingSourceError(home: string, name: "profile.lock" | typeof PUBLIC_PRUNE_INTENT): PlacementPendingSourceError {
  const nextStep = name === "profile.lock"
    ? profileLockRefusal(home) ?? "Wait for the operation holding the profile lock to finish, then rerun amem migrate --sync-placement --dry-run."
    : "Resume the retained public-prune operation with amem migrate --public-prune-view --resume, then rerun amem migrate --sync-placement --dry-run.";
  return new PlacementPendingSourceError(nextStep);
}

/** Host authentication/compatibility facts are re-read at every effect boundary, never inferred from a session marker. */
export interface PlacementCapturePort {
  attest(): { writers: readonly SyncPlacementWriterAttestation[]; legacySyncQuiesced: true };
  /** Required when a caller adds a policy callback; must change whenever its policy changes. */
  policyVersion?(): string;
}
/** Internal actual-transport proof, admitted only after the native pending plan and fetched original were validated. */
export interface PlacementPendingSource { realm: PlacementRealm; pathHash: string; offset: number; prefixHash: string; line: string }
export interface PlacementSourceRow { key: PlacementKey; row: Entry; sourcePlacement: "local" | "synced"; intrinsicLocal: boolean }
export interface PlacementSpecialSourceRow { key: PlacementKey; row: PruneRow | VaultLinkRow; sourcePlacement: "local" | "synced"; intrinsicLocal: boolean }
export interface PlacementCapture {
  home: string; context: SyncPlacementActivationContext; activeHead?: string;
  markerHash: string; fingerprint: string; directories: string[]; prefixes: PlacementPublicationSource[]; rows: Map<string, PlacementSourceRow>;
  /** Diagnostic inventory only; these rows never enter the ordinary transport/capture row map implicitly. */
  specialRows: Map<string, PlacementSpecialSourceRow>;
  sourceRowsByRealm: Map<string, readonly PruneSourceRow[]>;
  writerInventory?:EffectiveSyncPlacementWriters;
  assertCurrent(): void;
  /** Under live writer fences, inode/ctime/size checks protect the already-hashed prefixes across callbacks without reparsing rows. */
  assertUnchanged(): void;
}
export function placementCaptureContextHash(capture:Pick<PlacementCapture,"context"|"writerInventory">):string{return writerBoundPlacementContextHash(capture.context,capture.writerInventory);}
export interface PlacementActivationMarkerSnapshot {
  profileText: string; shardsText: string; profileStamp: [string,string,string,string,string]; shardsStamp: [string,string,string,string,string];
}
/** Verified segments are exposed only to the local purge owner while its placement fences are held. */
export interface PlacementReplaySegment {
  realm: PlacementRealm;
  source: PlacementPublicationSource["source"];
  path: string;
  bytes: Buffer;
}
type RetainReplaySegment = (segment: PlacementReplaySegment) => void;

/** Source facts only: no writer attestation, quiescence claim or effect authority. */
export interface PlacementSourcePreview {
  home: string; base: Omit<SyncPlacementActivationContext, "writers" | "legacySyncQuiesced">;
  activeHead?: string; markerHash: string; markers: PlacementActivationMarkerSnapshot; directories: string[]; prefixes: PlacementPublicationSource[];
  rows: Map<string, PlacementSourceRow>; specialRows: Map<string, PlacementSpecialSourceRow>;
  sourceRowsByRealm: Map<string, readonly PruneSourceRow[]>; assertSourcesUnchanged(): void;
}
function fail(code: "changed" | "invalid" | "bound" = "changed"): never { throw new SyncPlacementJournalError(code); }
const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const stamp = (s: BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].map(String);
const same = (a: BigIntStats, b: BigIntStats) => canonicalJSON(stamp(a)) === canonicalJSON(stamp(b));
function ownedDirectory(dir: string): BigIntStats {
  const s = lstatSync(dir, { bigint: true });
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== BigInt(process.getuid!()) || (s.mode & 0o022n) !== 0n) fail();
  return s;
}
/** Metadata objects are counted per scope (#550): the home markers form one scope, and each project shard
 * directory (its project.json reads included, an activated realm's second read too) or the user realm forms
 * another. An optional file that is absent opens nothing and counts nothing. */
export const PLACEMENT_METADATA_OBJECTS_PER_SCOPE = 16;
/** Whole-home safety cap on metadata objects; the 8 MiB metadata-bytes cap below bounds the metadata file bytes read. */
export const PLACEMENT_METADATA_OBJECTS_TOTAL = 4096;
export const PLACEMENT_CAPTURE_MAX_FILES = 20_000;
export const PLACEMENT_METADATA_MAX_BYTES = 8 * 1024 * 1024;

interface RenewalVerification {
  prepare(directories: string[]): void;
  witness(dir: string, key: PlacementKey): void;
}

type PurgeVisitor = (row: Entry | PruneRow | VaultLinkRow, rowHash: string, key: PlacementKey, placement: "local" | "synced") => void;
type SourceConsumer = { renewal: RenewalVerification; purge?: never } | { purge: PurgeVisitor; renewal?: never; projectBytes?: Map<string, number> };

// Rechecks must outlive the walk without keeping a generator, decoded rows or segment bytes alive.
function sourceDirectoryCheck(dir: string, before: BigIntStats): () => void {
  return () => {
    const now = ownedDirectory(dir);
    if (now.dev !== before.dev || now.ino !== before.ino) fail();
  };
}
function sourceFolderCheck(dir: string, before: BigIntStats | undefined): () => void {
  return () => {
    const now = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    if (before ? !now || !same(before, now) : now !== undefined) fail();
  };
}
function sourceFileCheck(file: string, before: BigIntStats): () => void {
  return () => {
    const now = lstatSync(file, { bigint: true });
    if (now.isSymbolicLink() || !now.isFile() || now.nlink !== 1n || !same(before, now)) fail();
  };
}

function sourceRecheck(home: string, root: BigIntStats, checks: readonly (() => void)[],
  base: PlacementSourcePreview["base"], configuration: ReturnType<typeof loadAmemConfig>["config"], policyVersion: string | undefined,
  markers: PlacementActivationMarkerSnapshot, ownerProof?: PlacementActivationCaptureProof, sourceOwner?: PlacementActivationOwner) {
  // ponytail: passive checks rely on native inode/size/ctime identity for the hashed prefixes.
  // Immutable descriptor-bound source blocks are the upgrade path for hostile same-user raw writers.
  return () => {
    try {
      const currentDefaults = memoryPolicySnapshot({ names: DENY_NAMES, segments: DENY_SEGMENTS });
      if (!currentDefaults || hashJSON({ config: configuration, defaults: currentDefaults, policyVersion }) !== base.policyHash) fail();
      const now = ownedDirectory(home); if (now.dev !== root.dev || now.ino !== root.ino) fail();
      for (const check of checks) check();
      if (ownerProof) activationSourceMarkers(ownerProof, home, markers);
      if (sourceOwner) assertPlacementActivationOwner(sourceOwner, home);
    } catch { fail(); }
  };
}

/** ponytail: ordinary previews retain up to 20,000 physical nonblank source rows across all captured realms.
 * Writer renewal and purge count 20,000 rows per complete realm. All walks keep the 64 MiB source limit across
 * realms (#414 raised it from 8 MiB after a 23 MB/10,248-row home was refused). Capture allows 16 metadata
 * objects per scope, 4,096 objects and 8 MiB of metadata per home, 2,048 project directory entries and 256 realms.
 * #550 measured 250 activated realms (about 2,250 objects) at 257 ms and +15 MB RSS. Larger homes need a reviewed
 * streaming activation proof. Capture refuses incomplete coverage. */
function* sourcePreviewSteps(homeInput: string, selected?: readonly PlacementRealm[], pending: readonly PlacementPendingSource[] = [], policyVersion?: string, ownerProof?: PlacementActivationCaptureProof, sourceOwner?:PlacementActivationOwner, retainReplaySegment?: RetainReplaySegment, consumer?: SourceConsumer): Generator<void, PlacementSourcePreview, void> {
  const { renewal, purge } = consumer ?? {};
  let selection: PlacementRealm[] | undefined;
  if (selected !== undefined) {
    if (!Array.isArray(selected) || types.isProxy(selected)) fail();
    if (selected.length > PLACEMENT_REALM_LIMIT) throw new PlacementSourceBoundError({ kind: "source-files", limit: PLACEMENT_REALM_LIMIT, observed: selected.length });
    const copied = memoryPolicySnapshot(selected); if (!copied) fail();
    selection = copied.map(realm => validatePlacementKey({ realm, id: "0".repeat(32), rowHash: "0".repeat(64) }).realm);
    if (!selection.length || new Set(selection.map(realm => canonicalJSON(realm))).size !== selection.length) fail();
  }
  const home = realPath(homeInput), root = ownedDirectory(home);
  if(sourceOwner)assertPlacementActivationOwner(sourceOwner,home);
  let metadataObjects = 0, scopeObjects = 0, metadataBytes = 0;
  const facts: unknown[] = [], sourceChecks: (() => void)[] = [];
  const pendingByPath = new Map(pending.map(item => [canonicalJSON(item.realm)+":"+item.pathHash,item]));
  if (pendingByPath.size !== pending.length) fail();
  const directoryFact = (dir: string) => {
    const stat = ownedDirectory(dir); facts.push([dir, "directory", String(stat.dev), String(stat.ino), String(stat.uid)]);
    sourceChecks.push(sourceDirectoryCheck(dir, stat));
  };
  const bytes = (file: string, optional = false): Buffer | undefined => {
    const before = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!before) { if (!optional) fail(); facts.push([file, null]); sourceChecks.push(sourceFolderCheck(file, undefined)); return undefined; }
    if (++scopeObjects > PLACEMENT_METADATA_OBJECTS_PER_SCOPE) throw new PlacementSourceBoundError({ kind: "source-files", limit: PLACEMENT_METADATA_OBJECTS_PER_SCOPE, observed: scopeObjects });
    if (++metadataObjects > PLACEMENT_METADATA_OBJECTS_TOTAL) throw new PlacementSourceBoundError({ kind: "source-files", limit: PLACEMENT_METADATA_OBJECTS_TOTAL, observed: metadataObjects });
    if (before.size > 262144n) throw new PlacementSourceBoundError({ kind: "metadata-bytes", limit: 262144, observed: Number(before.size) });
    if (metadataBytes + Number(before.size) > PLACEMENT_METADATA_MAX_BYTES) throw new PlacementSourceBoundError({ kind: "metadata-bytes", limit: PLACEMENT_METADATA_MAX_BYTES, observed: metadataBytes + Number(before.size) });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.uid !== root.uid || (before.mode & 0o022n) !== 0n) fail();
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd, { bigint: true }); if (!same(before, opened)) fail();
      const out = Buffer.alloc(Number(opened.size)); let at = 0;
      while (at < out.length) { const count = readSync(fd, out, at, out.length - at, at); if (!count) fail(); at += count; }
      const after = lstatSync(file, { bigint: true }); if (!same(opened, fstatSync(fd, { bigint: true })) || !same(opened, after)) fail();
      metadataBytes += out.length; facts.push([file, stamp(opened), digest(out)]);
      sourceChecks.push(sourceFileCheck(file, opened)); return out;
    } finally { closeSync(fd); }
  };
  const json = (file: string, optional = false): any => {
    const input = bytes(file, optional); if (!input) return undefined;
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input));
  };
  const markerStart = facts.length;
  const profileBytes = bytes(join(home, "profile.json"))!, shardsBytes = bytes(join(home, "shards.json"))!;
  const actualMarkers: PlacementActivationMarkerSnapshot = { profileText: profileBytes.toString("utf8"), shardsText: shardsBytes.toString("utf8"),
    profileStamp: [...(facts[markerStart] as [string,PlacementActivationMarkerSnapshot["profileStamp"],string])[1]], shardsStamp: [...(facts[markerStart+1] as [string,PlacementActivationMarkerSnapshot["shardsStamp"],string])[1]] };
  const markers = ownerProof ? activationSourceMarkers(ownerProof,home,actualMarkers) : actualMarkers;
  if (ownerProof) {
    facts[markerStart] = [join(home,"profile.json"),markers.profileStamp,digest(Buffer.from(markers.profileText))];
    facts[markerStart+1] = [join(home,"shards.json"),markers.shardsStamp,digest(Buffer.from(markers.shardsText))];
  }
  const decodeMarker = (text: string): unknown => JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.from(text)));
  const rawProfile = decodeMarker(markers.profileText) as { schema?: string }, rawShards = decodeMarker(markers.shardsText);
  let activeHead: string | undefined;
  let base: ReturnType<typeof validatePlacementBaseV2>;
  if (rawProfile?.schema === PLACEMENT_PROFILE_SCHEMA) {
    const profile = validatePlacementProfile(rawProfile), shards = validatePlacementShards(rawShards, profile);
    activeHead = profile.placementHead;
    const { publicationFormat: _pf, placementHead: _ph, ...p } = profile;
    const profile2 = { ...p, schema: "agent-mem.profile/v2" };
    const { publicationFormat: _sf, placementHead: _sh, ...s } = shards;
    base = validatePlacementBaseV2(profile2, { ...s, schema: "agent-mem.shards/v2", selectorRevision: hashJSON(profile2) });
  } else base = validatePlacementBaseV2(rawProfile, rawShards);
  const markerHash = hashJSON({ profile: rawProfile, shards: rawShards });
  bytes(join(home, "public-prune-input-sets", `${base.profile.pruneInputSetHash}.json`));
  readPublicPruneViewForActivation(home, base.profile.pruneInputSetHash, base.profile.generation);
  const aliases = bytes(join(home, "aliases.jsonl"), true);
  bytes(join(home, "amem.config.json"), true);
  const machine = json(join(home, "machine.json"));
  if (machine?.id !== base.shards.machine.id) fail();
  // An in-flight migration/prune is never accepted as a stable placement source.
  for (const name of ["profile.lock", PUBLIC_PRUNE_INTENT] as const) {
    if (name === "profile.lock" && ownerProof) continue; // The module-private proof validated this exact live owner and sealed intent.
    if (name === "profile.lock" && sourceOwner) { assertPlacementActivationOwner(sourceOwner, home); continue; }
    if (lstatSync(join(home, name), { throwIfNoEntry: false })) throw pendingSourceError(home, name);
  }
  if (renewal) {
    if (!activeHead) fail();
    sourceChecks.push(sourceFolderCheck(join(home, PUBLIC_PRUNE_INTENT), undefined));
  }
  const reader = new SegmentReader(2 * PLACEMENT_CAPTURE_MAX_SOURCE_BYTES, {
    maxSourceBytes: PLACEMENT_CAPTURE_MAX_SOURCE_BYTES, maxRows: PLACEMENT_CAPTURE_MAX_ROWS, maxFiles: PLACEMENT_CAPTURE_MAX_FILES,
  });
  const rows = new Map<string, PlacementSourceRow>(), specialRows = new Map<string, PlacementSpecialSourceRow>(), sourceRowsByRealm = new Map<string, readonly PruneSourceRow[]>();
  const directories = [home], prefixes: PlacementPublicationSource[] = [];
  const realms: SyncPlacementActivationContext["realms"][number][] = [];
  const realm = function* (dir: string, identity: PlacementKey["realm"], project?: string): Generator<void, void, void> {
    directories.push(dir);
    const beforeFacts = facts.length; directoryFact(dir);
    if (project !== undefined) {
      const descriptor = json(join(dir, "project.json"));
      if (descriptor?.schema !== SHARD_SCHEMA || descriptor.key !== project || typeof descriptor.local !== "boolean") fail();
      if (consumer?.purge) consumer.projectBytes?.set(dir, Buffer.byteLength(canonicalJSON(descriptor)) + 1);
    }
    const descriptor = json(join(dir, "generation.json")), sources = json(join(dir, "migration-sources.json")), seal = json(join(dir, "generation-seal.json"));
    if (canonicalJSON(descriptor) !== canonicalJSON(generationDescriptor(base.profile.generation)) || !Array.isArray(sources?.sources)
      || sources.schema !== "agent-mem.migration-sources/v1" || seal?.schema !== "agent-mem.generation-seal/v1"
      || seal.generation !== base.profile.generation || seal.descriptorHash !== hashJSON(descriptor)
      || seal.sourceDigest !== hashJSON({ sources: sources.sources, legacyCommit: sources.legacyCommit })
      || json(join(dir, "machine.json"))?.id !== machine.id) fail();
    const hasMain = !!lstatSync(join(dir, "legacy-main"), { throwIfNoEntry: false });
    if (renewal && !hasMain) sourceChecks.push(sourceFolderCheck(join(dir, "legacy-main"), undefined));
    const profile: BoundProfile = { kind: "generation", home, dir, generation: base.profile.generation, selectorRevision: hashJSON(base.profile),
      sharded: true, legacyHome: join(dir, "legacy"), ...(hasMain ? { legacyMainHome: join(dir, "legacy-main") } : {}) };
    for (const root of [profile.legacyHome!, ...(hasMain ? [profile.legacyMainHome!] : [])]) {
      directoryFact(root); bytes(join(root, "machine.json"), true);
      for(const folder of ["log","local"]) {
        const file=join(root,folder), s=lstatSync(file,{bigint:true,throwIfNoEntry:false});
        sourceChecks.push(sourceFolderCheck(file, s));
      }
    }
    let segments: LegacySegment[];
    try {
      // #462: the legacy halves are read as steps, so this collector yields between their segments.
      segments = yield* shardLegacySnapshotSteps(profile, { reader });
      for (const folder of ["log", "local"]) {
        yield;
        directoryFact(join(dir, folder));
        const folderPath=join(dir,folder), folderStamp=lstatSync(folderPath,{bigint:true});
        sourceChecks.push(sourceFolderCheck(folderPath, folderStamp));
        if(folder === "local") bytes(join(dir,folder,`publisher-boundary-${machine.id}.json`),true);
        for (const name of reader.listFiles(join(dir, folder))) {
          yield;
          if (!name.endsWith(".jsonl")) continue;
          if ( !/^[A-Za-z0-9][A-Za-z0-9._-]*\.jsonl$/.test(name)) fail();
          segments.push({ ...reader.read(join(dir, folder, name), undefined, true), source: "generation", path: `${folder}/${name}`, local: folder === "local" });
        }
      }
    } catch (error) {
      if (purge && !types.isProxy(error) && error instanceof SegmentReadBudgetError) {
        const bound = inspectionBoundReceipt(error);
        if (bound?.kind === "rows") throw new PlacementSourceBoundError(bound, identity.scope);
      }
      throw error;
    }
    const presence = new Map<string, PruneSourceRow>();
    const special = new Map<string, PlacementSpecialSourceRow>();
    const retainSpecial = (row: PruneRow | VaultLinkRow, local: boolean) => {
      const key = { realm: identity, id: row.id, rowHash: hashJSON(row) }, prior = special.get(row.id);
      if (prior && (prior.key.rowHash !== key.rowHash || prior.sourcePlacement !== (local ? "local" : "synced"))) fail();
      special.set(row.id, { key, row, sourcePlacement: local ? "local" : "synced", intrinsicLocal: row.op === "vault_link" });
    };
    for (const segment of segments) {
      yield;
      const file = join(segment.source === "generation" ? dir : segment.source === "legacy-main" ? profile.legacyMainHome! : profile.legacyHome!, segment.path);
      const fileStat = lstatSync(file);
      if (!fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.nlink !== 1 || fileStat.uid !== process.getuid?.() || (fileStat.mode & 0o022) !== 0) fail();
      let sourceHash = segment.hash, sourceLength = segment.offset;
      if (segment.tailBytes) {
        const proof = pendingByPath.get(canonicalJSON(identity)+":"+digest(segment.path));
        if (segment.source !== "generation" || !proof || proof.offset !== segment.offset || proof.prefixHash !== segment.hash
          || segment.tailBytes >= Buffer.byteLength(proof.line) || segment.tailBytes > 16384) fail();
        const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const opened = fstatSync(fd, { bigint: true });
          if (canonicalJSON(stamp(opened)) !== segment.stamp) fail();
          const tail = Buffer.alloc(segment.tailBytes); let at = 0;
          while (at < tail.length) { const n = readSync(fd, tail, at, tail.length-at, segment.offset+at); if (!n) fail(); at+=n; }
          if (!tail.equals(Buffer.from(proof.line).subarray(0,tail.length)) || !same(opened,fstatSync(fd,{bigint:true})) || !same(opened,lstatSync(file,{bigint:true}))) fail();
          sourceHash = createHash("sha256").update(segment.bytes).update(tail).digest("hex"); sourceLength += tail.length;
        } finally { closeSync(fd); }
      }
      facts.push([dir, segment.source, segment.path, sourceLength, sourceHash, segment.stamp]);
      const fileStamp=lstatSync(file,{bigint:true});
      if(canonicalJSON(stamp(fileStamp))!==segment.stamp) fail();
      sourceChecks.push(sourceFileCheck(file, fileStamp));
      if (!segment.stamp || !["generation", "legacy-local", "legacy-main"].includes(segment.source)) fail();
      const physical: unknown = JSON.parse(segment.stamp);
      if (!Array.isArray(physical) || physical.length !== 5 || !physical.every(value => typeof value === "string" && /^[0-9]+$/.test(value))) fail();
      prefixes.push({ realm: identity, source: segment.source as PlacementPublicationSource["source"], pathHash: digest(segment.path),
        dev: physical[0] as string, ino: physical[1] as string, byteLength: sourceLength, hash: sourceHash,
        mtimeNs: physical[3] as string, ctimeNs: physical[4] as string });
      for (const line of completeLines(segment.bytes)) {
        yield;
        if (!line.length) continue;
        const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
        if (segment.source === "generation" && parsed?.op === "prune") {
          const row = validatePruneRow(parsed, profile.generation, segment.local ? "local" : "synced");
          if (segment.path !== `${segment.local ? "local" : "log"}/${row.machine}.jsonl`) fail();
          retainSpecial(row, segment.local);
          continue;
        }
        if (segment.source === "generation" && parsed?.op === "vault_link") {
          const row = validateVaultLinkRow(parsed, profile.generation, segment.local ? "local" : "synced");
          if (segment.path !== `local/${row.machine}.jsonl`) fail();
          retainSpecial(row, true);
          continue;
        }
        const entry = checkedEntry(parsed);
        presence.set(entry.id, coalesceGenerationSource(presence.get(entry.id), entry, segment));
      }
    }
    if (retainReplaySegment) {
      for (const segment of segments) {
        if (segment.tailBytes || (segment.source !== "generation" && segment.source !== "legacy-local" && segment.source !== "legacy-main")) fail();
        retainReplaySegment({ realm: identity, source: segment.source, path: segment.path, bytes: segment.bytes });
      }
    }
    for (const source of special.values()) {
      yield;
      if (presence.has(source.key.id)) fail();
      if (renewal) renewal.witness(dir, source.key);
      else if (purge) {
        const key = validatePlacementKey(source.key);
        purge(source.row, key.rowHash, key, source.sourcePlacement);
      } else specialRows.set(placementKeyId(source.key), source);
    }
    if (renewal) {
      special.clear();
    } else {
      if (!purge) sourceRowsByRealm.set(canonicalJSON(identity), [...presence.values()]);
      for (const source of presence.values()) {
        yield;
        const key = { realm: identity, id: source.row.id, rowHash: hashJSON(source.row) };
        if (purge) {
          const validated = validatePlacementKey(key);
          purge(source.row, validated.rowHash, validated, source.placement);
        } else rows.set(placementKeyId(key), { key, row: source.row, sourcePlacement: source.placement,
          intrinsicLocal: source.row.op === "settle" || source.row.op === "note" && source.row.tier === "short" });
      }
    }
    // The generation and both legacy folders share one physical row allowance.
    if (renewal || purge) reader.resetRealmRows();
    const bindingHash = hashJSON(facts.slice(beforeFacts));
    realms.push({ ...identity, bindingHash });
  };
  const snapshotProjects = () => {
    try { return projectDirectorySnapshot(join(home, "projects")); }
    catch (error) {
      if (error instanceof ProjectDirectoryBoundError) throw new PlacementSourceBoundError({ kind: error.kind, limit: error.limit, observed: error.observed });
      throw error;
    }
  };
  // Freeze the complete inventory before the first renewal group. Other previews keep user-first
  // validation and the same position of project facts in the source hash (including purge plans).
  let inventory: ReturnType<typeof snapshotProjects> | undefined;
  let inventoryError: unknown;
  if (renewal) {
    try { inventory = snapshotProjects(); }
    catch (error) { inventoryError = error; } // Preserve the user realm's refusal precedence.
    if (inventory) {
      const projects = inventory.entries.filter(entry => entry.hasGeneration).map(entry => entry.dir);
      if (projects.length + 1 <= PLACEMENT_REALM_LIMIT) renewal.prepare([home, join(home, "user"), ...projects].sort());
    }
  }
  if (!selection || selection.some(item => item.scope === "user")) { scopeObjects = 0; yield* realm(join(home, "user"), { scope: "user" }); }
  if (renewal && !inventory) throw inventoryError;
  const projectSnapshot = inventory ?? snapshotProjects();
  facts.push(...projectDirectorySourceFacts(projectSnapshot));
  sourceChecks.push(projectSnapshot.assertUnchanged);
  const homeRealmCount = projectSnapshot.entries.filter(entry => entry.hasGeneration).length + 1;
  if (homeRealmCount > PLACEMENT_REALM_LIMIT) throw new PlacementSourceBoundError({ kind: "source-files", limit: PLACEMENT_REALM_LIMIT, observed: homeRealmCount });
  for (const { name, dir, hasGeneration } of projectSnapshot.entries) {
    yield;
    if (!/^[a-f0-9]{16}$/.test(name)) fail();
    if (selection && !selection.some(item => item.scope === "project" && item.keyHash.slice(0,16) === name)) continue;
    scopeObjects = 0;
    const project = json(join(dir, "project.json"));
    if (typeof project?.key !== "string" || shardKeyHash(project.key) !== name) fail();
    // Capture scaffolds are not curated realms, but their identity still binds this inventory.
    if (!hasGeneration) continue;
    const keyHash = digest(project.key);
    if (selection && !selection.some(item => item.scope === "project" && item.keyHash === keyHash)) fail();
    yield* realm(dir, { scope: "project", keyHash }, project.key);
  }
  if (realms.length > PLACEMENT_REALM_LIMIT) throw new PlacementSourceBoundError({ kind: "source-files", limit: PLACEMENT_REALM_LIMIT, observed: realms.length });
  if (selection && realms.length !== selection.length) fail();
  const defaults = memoryPolicySnapshot({ names: DENY_NAMES, segments: DENY_SEGMENTS }); if (!defaults) fail();
  const configuration = loadAmemConfig(home).config;
  const contextBase: PlacementSourcePreview["base"] = { ...base,
    homeHash: homeIdentityHash(home, root, pinnedHomeHash(home, activeHead, !!ownerProof)), sourceHash: hashJSON(facts),
    aliasesHash: digest(aliases ?? Buffer.alloc(0)), policyHash: hashJSON({ config: configuration, defaults, policyVersion }), realms };
  const assertSourcesUnchanged = sourceRecheck(home, root, sourceChecks, contextBase, configuration, policyVersion,
    actualMarkers, ownerProof, sourceOwner);
  return { home, base: contextBase, assertSourcesUnchanged, ...(activeHead ? { activeHead } : {}), markerHash, markers,
    directories: directories.sort(), prefixes, rows, specialRows, sourceRowsByRealm };
}
/** The synchronous activation and preview APIs drain the identical source steps without scheduling changes. */
function sourcePreview(home: string, selected?: readonly PlacementRealm[], pending: readonly PlacementPendingSource[] = [], policyVersion?: string, ownerProof?: PlacementActivationCaptureProof, sourceOwner?: PlacementActivationOwner, retainReplaySegment?: RetainReplaySegment, consumer?: SourceConsumer): PlacementSourcePreview {
  const steps = sourcePreviewSteps(home, selected, pending, policyVersion, ownerProof, sourceOwner, retainReplaySegment, consumer);
  let next = steps.next(); while (!next.done) next = steps.next(); return next.value;
}
/** The transport releases its caller's event loop between bounded source collection steps. */
async function sourcePreviewAsync(home: string, selected?: readonly PlacementRealm[], pending: readonly PlacementPendingSource[] = [], policyVersion?: string): Promise<PlacementSourcePreview> {
  const steps = sourcePreviewSteps(home, selected, pending, policyVersion), pause = cooperativeYield();
  let next = steps.next(); while (!next.done) { await pause(); next = steps.next(); }
  next.value.assertSourcesUnchanged(); return next.value;
}
/** The homeHash a retained epoch (or an in-flight activation) already committed to, so a reboot-renumbered device keeps binding (#444). */
function pinnedHomeHash(home: string, activeHead: string | undefined, activating: boolean): string | undefined {
  try {
    if (activeHead) return validatePlacementActiveFence(JSON.parse(readFileSync(join(home, "sync-placement", "active.json"), "utf8"))).homeHash;
    if (activating) return readPlacementActivationIntent(home)?.epoch.homeHash;
  } catch { /* unreadable metadata stays refused by the binding checks */ }
  return undefined;
}
/** Read-only preview shares the source collector, without fabricating a quiescence attestation. */
export function previewSyncPlacementSources(home: string): PlacementSourcePreview {
  return previewSources(home);
}
/** Purge receives only the complete source proof. A visitor cannot authorize a partial plan. */
function purgeSourceProof({ home, base, activeHead, markerHash, directories, assertSourcesUnchanged }: PlacementSourcePreview) {
  return { home, base, activeHead, markerHash, directories, assertSourcesUnchanged };
}
export function previewPurgeSources(home: string, visit: PurgeVisitor = () => {}) {
  return purgeSourceProof(previewSources(home, undefined, undefined, { purge: visit }));
}
export function previewOwnedPurgeSources(home: string, owner: PlacementActivationOwner, visit: PurgeVisitor = () => {}, retain?: RetainReplaySegment) {
  assertPlacementActivationOwner(owner, home);
  const projectBytes = new Map<string, number>();
  return { ...purgeSourceProof(previewSources(home, owner, retain, { purge: visit, projectBytes: retain && projectBytes })), projectBytes };
}
/** Read-only selected source facts for an offline prospective checkpoint preview; no writer authority. */
export function previewSelectedSyncPlacementSources(home: string, selected: readonly PlacementRealm[]): PlacementSourcePreview {
  try { assertPlacementRuntime(home); const preview = sourcePreview(home, selected); preview.assertSourcesUnchanged(); return preview; }
  catch (error) {
    if (error && typeof error === "object" && !types.isProxy(error)) {
      if (error instanceof SyncPlacementJournalError) throw error;
      if (error instanceof SegmentReadBudgetError) throw new PlacementSourceBoundError(inspectionBoundReceipt(error));
    }
    return fail();
  }
}
/** Internal renewal inventory under the exact live home/profile/mutation owner; no marker virtualization. */
export function previewOwnedSyncPlacementSources(home:string,owner:PlacementActivationOwner,retainReplaySegment?: RetainReplaySegment):PlacementSourcePreview {
  assertPlacementActivationOwner(owner,home);return previewSources(home,owner,retainReplaySegment);
}
/** Renewal needs a stable source proof, never a partial preview usable by publication or purge. */
export function verifyRenewalSources(home: string, owner: PlacementActivationOwner | undefined, renewal: RenewalVerification): () => void {
  if (owner) assertPlacementActivationOwner(owner, home);
  return previewSources(home, owner, undefined, { renewal }).assertSourcesUnchanged;
}
function previewSources(home:string,owner?:PlacementActivationOwner,retainReplaySegment?: RetainReplaySegment, consumer?: SourceConsumer):PlacementSourcePreview {
  try { assertPlacementRuntime(home); const preview = sourcePreview(home,undefined,[],undefined,undefined,owner,retainReplaySegment,consumer); preview.assertSourcesUnchanged(); return preview; }
  catch (error) {
    if (error && typeof error === "object" && !types.isProxy(error)) {
      if (error instanceof SyncPlacementJournalError) throw error;
      if (error instanceof SegmentReadBudgetError) throw new PlacementSourceBoundError(inspectionBoundReceipt(error));
    }
    return fail();
  }
}
function capture(home: string, port: PlacementCapturePort, selected?: readonly PlacementRealm[], pending: readonly PlacementPendingSource[] = [], ownerProof?: PlacementActivationCaptureProof): Omit<PlacementCapture, "assertCurrent"> {
  // All host callouts precede filesystem capture, including the final passive proof.
  const attestation = memoryPolicySnapshot(port.attest()) ?? fail(), policyVersion = port.policyVersion?.();
  if (port.policyVersion && typeof policyVersion !== "string") fail();
  const source = sourcePreview(home, selected, pending, policyVersion, ownerProof);
  return captureFromSource(port, source, attestation, policyVersion).snapshot;
}

type WriterAttestation = ReturnType<PlacementCapturePort["attest"]>;
interface TransportCapture extends PlacementCapture {
  /** Only the detached measurement just checked by the transport in this same synchronous proof. */
  assertTransportUnchanged(measured: WriterAttestation): void;
}
function captureFromSource(port: PlacementCapturePort, source: PlacementSourcePreview, attestation: WriterAttestation, policyVersion: string | undefined) {
  const context: SyncPlacementActivationContext = { ...source.base, writers: attestation.writers, legacySyncQuiesced: attestation.legacySyncQuiesced };
  const validated = planSyncPlacementActivation(context, "0".repeat(64));
  context.writers = validated.writers; context.realms = validated.realms;
  const writerInventory=source.activeHead&&writerInventoryEvidence(source.home,source.activeHead)?readEffectiveSyncPlacementWriters(source.home):undefined;
  if(writerInventory&&canonicalJSON(context.writers)!==canonicalJSON(writerInventory.writers))fail();
  const check = (read: PlacementCapturePort["attest"]) => {
    try {
      const currentAttestation = memoryPolicySnapshot(read()), currentVersion = port.policyVersion?.();
      if (!currentAttestation) fail();
      const checked = planSyncPlacementActivation({ ...context, writers: currentAttestation.writers, legacySyncQuiesced: currentAttestation.legacySyncQuiesced }, "0".repeat(64));
      if (canonicalJSON(checked.writers) !== canonicalJSON(context.writers) || currentVersion !== policyVersion) fail();
      writerInventory?.assertCurrent();
      if(source.activeHead&&!writerInventory&&writerInventoryEvidence(source.home,source.activeHead))fail();
      source.assertSourcesUnchanged();
    } catch { fail(); }
  };
  const snapshot = { home: source.home, context, assertUnchanged: () => check(() => port.attest()), ...(source.activeHead ? { activeHead: source.activeHead } : {}),
    ...(writerInventory?{writerInventory}:{}),markerHash: source.markerHash, fingerprint: hashJSON({ context, markerHash: source.markerHash,...(writerInventory?.revisionSequence?{writerRevisionHash:writerInventory.revisionHash}:{}) }), directories: source.directories,
    prefixes: source.prefixes, rows: source.rows, specialRows: source.specialRows, sourceRowsByRealm: source.sourceRowsByRealm };
  return { snapshot, assertTransportUnchanged: (measured: WriterAttestation) => check(() => measured) };
}

function captureInput(selected: readonly PlacementRealm[] | undefined, pendingInput: readonly PlacementPendingSource[]) {
    const selection = selected === undefined ? undefined : memoryPolicySnapshot(selected);
    if (selected !== undefined && !selection) fail();
    if (!Array.isArray(pendingInput) || types.isProxy(pendingInput) || pendingInput.length > 20000) fail("bound");
    const pending = pendingInput.map(item => {
      if (!item || typeof item !== "object" || types.isProxy(item)) fail();
      const fields = Object.getOwnPropertyDescriptors(item);
      if (Object.keys(fields).sort().join() !== "line,offset,pathHash,prefixHash,realm" || Object.values(fields).some(field => !("value" in field) || !field.enumerable)) fail();
      const realm = validatePlacementKey({realm:fields.realm!.value,id:"0".repeat(32),rowHash:"0".repeat(64)}).realm;
      const line: unknown = fields.line!.value, offset: unknown = fields.offset!.value, pathHash: unknown = fields.pathHash!.value, prefixHash: unknown = fields.prefixHash!.value;
      if (typeof line !== "string" || Buffer.byteLength(line)>16384 || !line.endsWith("\n") || typeof offset!=="number" || !Number.isSafeInteger(offset) || offset<0
        || typeof pathHash!=="string" || pathHash.length!==64 || !/^[a-f0-9]+$/.test(pathHash) || typeof prefixHash!=="string" || prefixHash.length!==64 || !/^[a-f0-9]+$/.test(prefixHash)) fail();
      return {realm,line,offset,pathHash,prefixHash};
    });
  return { selection, pending };
}
function captureFailure(error: unknown): never {
  if (error && typeof error === "object" && !types.isProxy(error)) {
    if(error instanceof SharedWriterRevisionError){const code=Object.getOwnPropertyDescriptor(error,"code")?.value;if(code==="staging"||code==="pending")throw new SharedWriterRevisionError(code);}
    if (error instanceof SyncPlacementJournalError) throw error;
    if (error instanceof SegmentReadBudgetError) throw new PlacementSourceBoundError(inspectionBoundReceipt(error));
  }
  return fail();
}
export function captureSyncPlacementContext(home: string, port: PlacementCapturePort, selected?: readonly PlacementRealm[], pendingInput: readonly PlacementPendingSource[] = []): PlacementCapture {
  try {
    const { selection, pending } = captureInput(selected, pendingInput), before = capture(home, port, selection, pending);
    return { ...before, assertCurrent: () => { try { if (capture(home, port, selection, pending).fingerprint !== before.fingerprint) fail(); } catch { fail(); } } };
  } catch (error) { return captureFailure(error); }
}
/** Transport-only cooperative capture; host callbacks and the synchronous activation API remain unchanged. */
export async function captureSyncPlacementContextAsync(home: string, port: PlacementCapturePort, selected?: readonly PlacementRealm[], pendingInput: readonly PlacementPendingSource[] = []): Promise<TransportCapture> {
  try {
    const { selection, pending } = captureInput(selected, pendingInput), attestation = memoryPolicySnapshot(port.attest()) ?? fail(), policyVersion = port.policyVersion?.();
    if (port.policyVersion && typeof policyVersion !== "string") fail();
    const source = await sourcePreviewAsync(home, selection, pending, policyVersion);
    const { snapshot: before, assertTransportUnchanged } = captureFromSource(port, source, attestation, policyVersion);
    return { ...before, assertTransportUnchanged, assertCurrent: () => { try { if (capture(home, port, selection, pending).fingerprint !== before.fingerprint) fail(); } catch { fail(); } } };
  } catch (error) { return captureFailure(error); }
}

/** Internal initial-activation capture only. Tokens require the actual profile owner, live home mutation and exact durable intent. */
export function captureSyncPlacementActivationContext(home: string, port: PlacementCapturePort, proof: PlacementActivationCaptureProof): PlacementCapture {
  try {
    const before = capture(home,port,undefined,[],proof);
    return { ...before, assertCurrent: () => { if (capture(home,port,undefined,[],proof).fingerprint !== before.fingerprint) fail(); } };
  } catch (error) {
    if (error && typeof error === "object" && !types.isProxy(error)) {
      if (error instanceof SyncPlacementJournalError) throw error;
      if (error instanceof SegmentReadBudgetError) throw new PlacementSourceBoundError(inspectionBoundReceipt(error));
    }
    return fail();
  }
}
