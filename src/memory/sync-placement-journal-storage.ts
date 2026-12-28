import { types } from "node:util";
/** Private bounded placement evidence. Caller supplies the live home mutation fence and fresh authority proof. */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, unlinkSync, writeSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { canonicalJSON, hashJSON } from "./generation.ts";
import { realPath } from "./platform.ts";
import { assertMutationHandle, type MutationHandle } from "./mutation.ts";
import { validatePlacementPlan, type SyncPlacementActivationPlan } from "./sync-placement-plan.ts";
import { validatePlacementProfile, validatePlacementShards } from "./sync-placement-format.ts";
import { PLACEMENT_ACTIVE_FENCE_SCHEMA, PLACEMENT_JOURNAL_MAX_RECORDS, PLACEMENT_JOURNAL_MAX_OBJECTS, PLACEMENT_JOURNAL_CHUNK_MAX_BYTES, PLACEMENT_JOURNAL_ROOT_MAX_BYTES,
  SyncPlacementJournalError, createPlacementRecord, placementEpochHash, validatePlacementActiveFence, validatePlacementEpoch, validatePlacementEvent, validatePlacementRecord,
  type PlacementActiveFence, type PlacementEpoch, type PlacementEvent, type PlacementRealm, type PlacementRecord, type SyncPlacementJournalErrorCode } from "./sync-placement-journal-format.ts";
import { validatePlacementPublicationRoot, validatePlacementPublicationBundle, validatePlacementPublicationFact, decodePlacementPublicationChunk, publicationFileNames, placementDecisionReuseEnabled, PLACEMENT_PUBLICATION_PLAN_V2_SCHEMA,
  PLACEMENT_PUBLICATION_RECORD_MAX_BYTES, type PlacementPublicationRoot, type PlacementPublicationChunkDescriptor, type PlacementDecisionOwner, type PlacementPublicationBundle, type PlacementPublicationFact } from "./sync-placement-publication-plan.ts";
import { PlacementProjection } from "./sync-placement-projection.ts";
import { WRITER_RENEWAL_INTENT_FILE, WRITER_RENEWAL_INTENT_MAX_BYTES, WRITER_COMMIT_LOG, writerHistoryFileLimit, writerRevisionFile } from "./sync-placement-writer-revision-format.ts";
import { isWriterRenewalIntentTempName } from "./sync-placement-writer-history.ts";
import { PLACEMENT_BATCH_INTENT_MAX_BYTES, planPlacementBatchIntent, validatePlacementBatchIntent, type PlacementBatchIntent } from "./sync-placement-batch-intent.ts";
import { formatFloorAtLeast } from "./formats.ts";
import { resolvePlacementWindow, placementWindowToken, releasePlacementCheckpointCaches, type ResolvedPlacementWindow } from "./sync-placement-checkpoint-storage.ts";
import { isCheckpointSealedName, PLACEMENT_CHECKPOINT_MANIFEST_MAX_BYTES, type CheckpointMember } from "./sync-placement-checkpoint-format.ts";
import { cooperativeYield, type CooperativeYield } from "./sync-placement-yield.ts";

export type PlacementStoragePhase = "epoch-written" | "epoch-fsync" | "activation-written" | "activation-fsync" | "fence-written" | "fence-fsync"
  | "intent-written" | "intent-fsync" | "chunk-written" | "chunk-fsync" | "intent-cleared"
  | "publication-slot-written" | "publication-slot-fsync" | "publication-chunk-written" | "publication-chunk-fsync"
  | "publication-root-written" | "publication-root-fsync" | "publication-fact-written" | "publication-fact-fsync" | "publication-durability-file-fsync" | "publication-durability-dir-fsync";
export interface PlacementStorageOptions { mutation: MutationHandle; assertCurrent(): void; phase?(phase: PlacementStoragePhase): void; publicationAttemptHash?: string }
export interface PlacementJournalRead {
  epoch: PlacementEpoch; activation: SyncPlacementActivationPlan; records: PlacementRecord[]; headHash: string; sequence: number; objects: number; pending: boolean; pendingRecordSequence?: number; pendingRecord?: PlacementRecord; pendingBatch?: { attemptHash: string; count: number }; publicationReservation?: { attemptHash: string; reservedRecords: number; consumedRecords: number };
}
type AnchorMetadata = Pick<PlacementJournalRead, "epoch" | "activation" | "sequence" | "headHash">;
export type PlacementWriterJournalAnchors = AnchorMetadata & { seals: readonly string[] };
interface Paths { home: string; root: string; epochs: string; dir: string; hash: string; epochDir: string; window: ResolvedPlacementWindow }
interface Chunk { name: string; size: number; hash: string }
interface Intent { schema: "agent-mem.sync-placement-append-intent/v1"; epochHash: string; record: PlacementRecord; chunk: string; prefixBytes: number; prefixHash: string; lineHash: string }
interface Snapshot extends PlacementJournalRead { chunks: Chunk[]; projection: PlacementProjection; intent?: Intent; batchIntent?: PlacementBatchIntent; intentPending: boolean; fencePending: boolean }
const inflight = new WeakSet<MutationHandle>(), hex = (value: unknown, width = 64): value is string => typeof value === "string" && value.length === width && new RegExp(`^[a-f0-9]{${width}}$`).test(value);
function fail(code: SyncPlacementJournalErrorCode = "corrupt"): never { throw new SyncPlacementJournalError(code); }
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const line = (value: unknown) => Buffer.from(canonicalJSON(value) + "\n");
const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const knownError = (error: unknown): error is SyncPlacementJournalError => !!error && typeof error === "object" && !types.isProxy(error) && error instanceof SyncPlacementJournalError;
// #504: a refused or failed read drops the token memos, so nothing decoded before an IO error is reused after it.
function protectedIO<T>(work: () => T): T { try { return work(); } catch (error) { dropTokenMemos(); if (knownError(error)) throw error; return fail(); } }
function owned(stat: BigIntStats, directory = false): void {
  const uid = process.getuid?.();
  if (uid === undefined || stat.uid !== BigInt(uid) || (stat.mode & 0o077n) !== 0n || stat.isSymbolicLink()
    || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n)) fail();
}
function state(file: string, directory = false): BigIntStats | undefined {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false }); if (stat) owned(stat, directory); return stat;
}
function paths(home: string, epochHash: string): Paths {
  if (!hex(epochHash)) return fail("invalid");
  const canonical = realPath(home); owned(lstatSync(home, { bigint: true }), true);
  // #288: the one window resolver selects the live window; epoch.json and activation.json stay in frozen window 0.
  const window = resolvePlacementWindow(canonical, epochHash), epochDir = join(canonical, "sync-placement", "epochs", epochHash);
  return { home: canonical, root: join(canonical, "sync-placement"), epochs: join(canonical, "sync-placement", "epochs"), dir: window.dir, hash: epochHash, epochDir, window };
}
/** Archived journal chunks in replay order: every frozen window's `records-*` members, by their global chunk index. */
function archivedChunks(p: Paths): { dir: string; name: string; member: CheckpointMember }[] {
  return p.window.archived.flatMap(window => window.members.filter(member => /^records-\d{5}\.jsonl$/.test(member.name)).map(member => ({ dir: window.dir, name: member.name, member })));
}
const checkpointMember = (name: string) => isCheckpointSealedName(name);
function names(dir: string, maximum: number): string[] {
  const reader = opendirSync(dir), result: string[] = [];
  try { for (;;) { const entry = reader.readSync(); if (!entry) break; if (result.length >= maximum) fail("bound"); result.push(entry.name); } }
  finally { reader.closeSync(); }
  return result.sort();
}
function renewalIntentObjects(home:string):{count:number;token:unknown[]} {
  const token:unknown[]=[];
  for(const name of names(home,20000)){
    if(name!==WRITER_RENEWAL_INTENT_FILE&&!isWriterRenewalIntentTempName(name))continue;
    const s=lstatSync(join(home,name),{bigint:true});
    if(!s.isFile()||s.isSymbolicLink()||s.uid!==BigInt(process.getuid?.()??-1)||(s.mode&0o777n)!==0o600n||![1n,2n].includes(s.nlink))fail();
    if(s.size>BigInt(WRITER_RENEWAL_INTENT_MAX_BYTES))fail("bound");
    token.push([name,String(s.dev),String(s.ino),String(s.size),String(s.nlink),String(s.mtimeNs),String(s.ctimeNs)]);
  }
  return{count:token.length,token};
}
function inventory(p: Paths) {
  if (!placementInventoryProbe.enabled) return inventoryScan(p);
  const started = performance.now();
  try { return inventoryScan(p); } finally { const ms = performance.now() - started; placementInventoryProbe.scans++; placementInventoryProbe.totalMs += ms; if (ms > placementInventoryProbe.maxMs) placementInventoryProbe.maxMs = ms; }
}
function inventoryScan(p: Paths) {
  const parents: unknown[] = [];
  for (const dir of [p.home, p.root, p.epochs, p.epochDir, ...(p.window.window ? [p.dir] : [])]) { const stat = state(dir, true); parents.push([dir, stat ? [String(stat.dev), String(stat.ino)] : null]); }
  if (state(p.root, true)) for (const name of names(p.root, 2)) {
    if (name === "epochs") state(p.epochs, true); else if (name === "active.json") { const stat = state(join(p.root, name))!; if (stat.size > BigInt(PLACEMENT_JOURNAL_ROOT_MAX_BYTES)) fail("bound"); }
    else fail();
  }
  const files = new Map<string, BigIntStats>(), live = p.window.window > 0;
  if (state(p.dir, true)) for (const name of names(p.dir, PLACEMENT_JOURNAL_MAX_OBJECTS - 1)) {
    const chunk = /^records-\d{5}\.jsonl$/.test(name);
    const writerLimit=writerHistoryFileLimit(name), sealed = live && checkpointMember(name);
    // Window 0 holds the epoch's own metadata; a later live window holds the checkpoint's sealed files instead.
    if (!chunk && !publicationName(name) && writerLimit===undefined && !sealed && ![...(live ? [] : ["epoch.json", "activation.json"]), "append-intent.json"].includes(name)) fail();
    const stat = state(join(p.dir, name))!;
    if (stat.size > BigInt(writerLimit??(sealed ? PLACEMENT_CHECKPOINT_MANIFEST_MAX_BYTES : name === "append-intent.json" ? PLACEMENT_BATCH_INTENT_MAX_BYTES : chunk || /-chunk-\d{5}\.json$/.test(name) ? PLACEMENT_JOURNAL_CHUNK_MAX_BYTES : PLACEMENT_JOURNAL_ROOT_MAX_BYTES))) fail("bound");
    files.set(name, stat);
  }
  // The frozen epoch metadata still binds every read once the live window moved on.
  const metadata = live ? ["epoch.json", "activation.json"].map(name => { const stat = state(join(p.epochDir, name)); return [name, stat ? stamp(stat) : null]; }) : [];
  // One global active.json slot is always reserved, whether that fence exists yet or not. Only the live window is charged (#288).
  const renewal=renewalIntentObjects(p.home);
  if (files.size + 1 + renewal.count > PLACEMENT_JOURNAL_MAX_OBJECTS) fail("bound");
  const fence = state(join(p.root, "active.json"));
  const evidence = { parents, renewal: renewal.token, window: placementWindowToken(p.home, p.hash), metadata,
    fence: fence ? [String(fence.dev), String(fence.ino), String(fence.size), String(fence.mtimeNs), String(fence.ctimeNs)] : null };
  const stamps = [...files].map(([name, stat]) => [name, String(stat.dev), String(stat.ino), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)] as const);
  // Compare narrower evidence only after a real race. Cache keys and strict reads always use the full token.
  const profileToken = (includeRows: boolean) => canonicalJSON({ ...evidence, files: stamps.filter(([name]) =>
    !publicationName(name) && (includeRows || (name !== "append-intent.json" && !name.startsWith("records-")))) });
  return { files, renewalObjects: renewal.count, token: canonicalJSON({ ...evidence, files: stamps }), profileToken };
}
function readOwned(file: string, maximum: number): Buffer | undefined {
  const before = state(file); if (!before) return undefined;
  if (before.size > BigInt(maximum)) fail("bound");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true }); owned(opened); if (!same(before, opened)) fail("changed");
    const bytes = Buffer.alloc(Number(opened.size) + 1); let count = 0;
    while (count < bytes.length) { const size = readSync(fd, bytes, count, bytes.length - count, count); if (!size) break; count += size; }
    const named = state(file); if (count !== Number(opened.size) || !named || !same(opened, fstatSync(fd, { bigint: true })) || !same(opened, named)) fail("changed");
    return bytes.subarray(0, count);
  } finally { closeSync(fd); }
}
function decode<T>(bytes: Buffer | undefined, validate: (value: unknown) => T): T {
  if (!bytes || !bytes.length || bytes.at(-1) !== 10) return fail("pending");
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), value = validate(JSON.parse(text));
  if (canonicalJSON(value) + "\n" !== text) return fail(); return value;
}
function activation(epoch: PlacementEpoch, epochHash: string, value: unknown): SyncPlacementActivationPlan {
  const plan = validatePlacementPlan(value);
  if (plan.generation !== epoch.generation || plan.contextHash !== epoch.contextHash || plan.targetProfile.placementHead !== epochHash) return fail("conflict");
  return plan;
}
function intent(value: unknown, epochHash: string): Intent {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join() !== "chunk,epochHash,lineHash,prefixBytes,prefixHash,record,schema") return fail();
  const input = value as Intent, record = validatePlacementRecord(input.record);
  if (input.schema !== "agent-mem.sync-placement-append-intent/v1" || input.epochHash !== epochHash || record.epochHash !== epochHash
    || !/^records-\d{5}\.jsonl$/.test(input.chunk) || !Number.isSafeInteger(input.prefixBytes) || input.prefixBytes < 0 || !hex(input.prefixHash) || !hex(input.lineHash)
    || input.lineHash !== digest(line(record)) || input.prefixBytes + line(record).length > PLACEMENT_JOURNAL_CHUNK_MAX_BYTES) return fail();
  return { schema: input.schema, epochHash, record, chunk: input.chunk, prefixBytes: input.prefixBytes, prefixHash: input.prefixHash, lineHash: input.lineHash };
}
const stamp = (stat: BigIntStats) => [String(stat.dev), String(stat.ino), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)].join(":");
const freeze = <T>(value: T): T => { if (value && typeof value === "object" && !Object.isFrozen(value)) { for (const inner of Object.values(value)) freeze(inner); Object.freeze(value); } return value; };
/**
 * Decoded journal prefix (every chunk but the last) keyed by directory and the stat stamps of epoch.json and those chunks (#420).
 * Appends only grow the last chunk or add a new one, so a sync re-decodes at most one 64 KiB chunk per snapshot instead of
 * the whole journal. A changed stamp is a miss and the chunk is read and decoded again; the end-of-snapshot token check still runs.
 * ponytail: one entry per process and stat stamps as identity (the same trust the token check already gives an unchanged file);
 * keep a content digest per chunk if an in-place same-size rewrite inside one timestamp tick must be caught.
 */
let journalPrefix: { key: string; count: number; records: PlacementRecord[]; chunks: Chunk[]; projection: PlacementProjection } | undefined;
/** Decoded last chunk, matched by its bytes: a grown last chunk decodes only the appended suffix (#420). */
let journalTail: { key: string; name: string; bytes: Buffer; records: PlacementRecord[]; projection: PlacementProjection } | undefined;
/** Whole snapshot for an unchanged inventory token (every file snapshot reads is in it). Callers get fresh arrays and a projection clone. */
let journalSnapshot: { token: string; value: Snapshot } | undefined;
/** #870: keep only the verified frontier and ordered seals on a reader's cold admission. */
let journalAnchors: { token: string; value: PlacementWriterJournalAnchors } | undefined;
function rememberAnchors(token: string, { epoch, activation, sequence, headHash }: AnchorMetadata, seals: string[]): PlacementWriterJournalAnchors {
  const value = { epoch, activation, sequence, headHash, seals: Object.freeze(seals) };
  journalAnchors = { token, value };
  return value;
}
/** #462: the validated batch intent by its exact bytes; a pure function of content, so a hit cannot change a result. */
let batchIntentMemo: { key: string; value: PlacementBatchIntent } | undefined;
/** Drop every decoded journal/publication memo; a sync calls this when it ends so a resident host never keeps a journal's records. */
export function releasePlacementStorageCaches(): void { publicationMemo = undefined; journalPrefix = undefined; journalTail = undefined; journalSnapshot = undefined; journalAnchors = undefined; publicationBundle = undefined; reservationRoot = undefined; batchIntentMemo = undefined; reservedNamesMemo = undefined; archiveReplay = undefined; releasePlacementCheckpointCaches(); }
// Records are frozen and shared (the bulk); every small mutable field is a fresh copy, so a caller's mutation never reaches the memo.
const detachSnapshot = (value: Snapshot): Snapshot => ({ ...value, records: value.records.map(freeze), chunks: value.chunks.map(chunk => ({ ...chunk })), projection: value.projection.clone(),
  epoch: structuredClone(value.epoch), activation: structuredClone(value.activation),
  ...(value.intent ? { intent: structuredClone(value.intent) } : {}), ...(value.batchIntent ? { batchIntent: freeze(value.batchIntent) } : {}), ...(value.pendingBatch ? { pendingBatch: { ...value.pendingBatch } } : {}), ...(value.pendingRecord ? { pendingRecord: structuredClone(value.pendingRecord) } : {}) });
/**
 * #288: the replayed frozen windows for one committed checkpoint chain, keyed by the resolver's token and the last manifest.
 * The replay is verified once against the sealed projection snapshot; later snapshots replay only the live tail.
 */
let archiveReplay: { key: string; records: PlacementRecord[]; chunks: Chunk[]; projection: PlacementProjection } | undefined;
/** Both readers apply every verified row. Only full snapshots retain records for transport and recovery. */
function applyChunk(bytes: Buffer, projection: PlacementProjection, records: PlacementRecord[], seals?: string[]): void {
  let start = 0;
  while (start < bytes.length) {
    const end = bytes.indexOf(10, start); if (end < 0 || end === start) fail();
    if (projection.sequence >= PLACEMENT_JOURNAL_MAX_RECORDS) fail("bound");
    const row = decode(bytes.subarray(start, end + 1), validatePlacementRecord);
    projection.apply(row);
    if (seals) seals.push(row.seal); else records.push(freeze(row));
    start = end + 1;
  }
}
/** Archived chunks are closed: their reported size is the chunk ceiling, so no append or reservation ever reuses one. */
function replayArchive(p: Paths, epoch: PlacementEpoch, seals?: string[]): { records: PlacementRecord[]; chunks: Chunk[]; projection: PlacementProjection } | undefined {
  const manifest = p.window.manifests.at(-1); if (!manifest) return undefined;
  const key = canonicalJSON([p.hash, manifest.seal, p.window.token]);
  if (!seals && archiveReplay?.key === key) return { records: [...archiveReplay.records], chunks: archiveReplay.chunks.map(chunk => ({ ...chunk })), projection: archiveReplay.projection.clone() };
  const projection = new PlacementProjection(epoch, seals ? "seals" : "records"), records: PlacementRecord[] = [], chunks: Chunk[] = [];
  for (const [index, chunk] of archivedChunks(p).entries()) {
    if (chunk.name !== `records-${String(index).padStart(5, "0")}.jsonl`) fail();
    const bytes = readOwned(join(chunk.dir, chunk.name), PLACEMENT_JOURNAL_CHUNK_MAX_BYTES);
    if (!bytes?.length || bytes.length !== chunk.member.size || digest(bytes) !== chunk.member.sha256) fail();
    applyChunk(bytes, projection, records, seals);
    chunks.push({ name: chunk.name, size: PLACEMENT_JOURNAL_CHUNK_MAX_BYTES, hash: chunk.member.sha256 });
  }
  const sealed = p.window.projection;
  if (chunks.length !== manifest.journal.chunks || projection.sequence !== manifest.journal.sequence || projection.headHash !== manifest.journal.headHash
    || !sealed || sealed.projectionHash !== projection.digest()) fail();
  if (!seals) archiveReplay = { key, records: [...records], chunks: chunks.map(chunk => ({ ...chunk })), projection: projection.clone() };
  return { records, chunks, projection };
}
function epochMetadataStamp(p: Paths): string {
  const stat = state(join(p.epochDir, "epoch.json")); if (!stat) fail("changed"); return stamp(stat);
}
export interface ProfileJournalCheck { changed(): void; recheck?(): void }
function snapshot(p: Paths): Snapshot;
function snapshot(p: Paths, mode: "anchors", profile?: ProfileJournalCheck): PlacementWriterJournalAnchors;
function snapshot(p: Paths, mode: "full" | "anchors" = "full", profile?: ProfileJournalCheck): Snapshot | PlacementWriterJournalAnchors {
  // #288: a started checkpoint owns the window until resume or abandon; no journal reader treats it as settled.
  if (p.window.pending) fail("checkpoint-pending");
  const before = inventory(p), token = canonicalJSON([p.dir, before.token]);
  // Keep the original evidence even on a cache hit. Re-scan only if a later row token moved.
  if (profile) profile.recheck = () => protectedIO(() => verifyMovement(inventory(p)));
  if (journalAnchors?.token !== token) journalAnchors = undefined;
  if (mode === "anchors" && journalAnchors) return journalAnchors.value;
  const fromFull = (full: Snapshot) => rememberAnchors(token, full, full.records.map(record => record.seal));
  if (journalSnapshot?.token === token) {
    const full = journalSnapshot.value;
    return mode === "anchors" ? fromFull(full) : detachSnapshot(full);
  }
  // An append changes the token several times. Keep using this epoch's incremental verifier
  // for writer checks. The archive, prefix and tail still have to pass their own exact checks.
  const warm = journalTail?.projection.epochHash === p.hash || archiveReplay?.projection.epochHash === p.hash
    || journalPrefix?.projection.epochHash === p.hash;
  const seals: string[] | undefined = mode === "anchors" && !warm ? [] : undefined;
  if (seals) placementAnchorDecodes.cold++;
  else placementStorageDecodes.snapshot++;
  const epoch = decode(readOwned(join(p.epochDir, "epoch.json"), PLACEMENT_JOURNAL_ROOT_MAX_BYTES), validatePlacementEpoch);
  if (placementEpochHash(epoch) !== p.hash) return fail("conflict");
  const plan = decode(readOwned(join(p.epochDir, "activation.json"), PLACEMENT_JOURNAL_ROOT_MAX_BYTES), value => activation(epoch, p.hash, value));
  if (p.window.manifests.some(manifest => manifest.activationHash !== plan.seal)) fail("conflict");
  // #1223: only sealed profile lookups can tolerate concurrent publication. The inventory
  // has already checked every member's name, ownership, type, size and the total object cap.
  function verifyMovement(after: ReturnType<typeof inventory>) {
    if (after.token === before.token) return;
    if (!profile || after.profileToken(false) !== before.profileToken(false)) return fail("changed");
    for (const [name, old] of before.files) if (name.startsWith("records-") || publicationName(name)) {
      const next = after.files.get(name);
      if (!next || next.dev !== old.dev || next.ino !== old.ino || next.size < old.size) return fail("changed");
      if (name.startsWith("records-") && next.size === old.size && !same(old, next)) return fail("changed");
    }
    if (after.profileToken(true) === before.profileToken(true)) return;
    profile.changed();
    fail("changed");
  }
  const readRowFile = (name: string, bound: number) => {
    try { return readOwned(join(p.dir, name), bound); }
    catch (error) {
      if (profile && knownError(error) && error.code === "changed") verifyMovement(inventory(p));
      throw error;
    }
  };
  const pendingBytes = readRowFile("append-intent.json", PLACEMENT_BATCH_INTENT_MAX_BYTES);
  const intentPending = pendingBytes !== undefined && (!pendingBytes.length || pendingBytes.at(-1) !== 10);
  let pending: Intent | undefined, batch: PlacementBatchIntent | undefined;
  if (pendingBytes && !intentPending) {
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(pendingBytes)) as { schema?: unknown };
    if (parsed?.schema === "agent-mem.sync-placement-append-intent/v2") {
      const key = canonicalJSON([p.hash, digest(pendingBytes)]);
      batch = batchIntentMemo?.key === key ? batchIntentMemo.value : freeze(decode(pendingBytes, value => validatePlacementBatchIntent(value, p.hash)));
      if (!seals) batchIntentMemo = { key, value: batch };
    }
    else { if (pendingBytes.length > PLACEMENT_JOURNAL_ROOT_MAX_BYTES) fail("bound"); pending = decode(pendingBytes, value => intent(value, p.hash)); }
  }
  const archive = replayArchive(p, epoch, seals), base = archive?.chunks.length ?? 0;
  let projection = archive?.projection ?? new PlacementProjection(epoch, seals ? "seals" : "records");
  const records = archive?.records ?? [], chunks = archive?.chunks ?? [];
  const apply = (bytes: Buffer) => applyChunk(bytes, projection, records, seals);
  const chunkNames = [...before.files.keys()].filter(name => /^records-\d{5}\.jsonl$/.test(name));
  const prefixKey = (count: number) => canonicalJSON([p.dir, epochMetadataStamp(p), archive ? p.window.token : null, chunkNames.slice(0, count).map(name => [name, stamp(before.files.get(name)!)])]);
  // #462: a batch only touches its own chunks, so a prefix that ends before the batch's first chunk is still exact.
  const batchStart = batch ? Number(batch.chunks[0]!.name.slice(8, 13)) - base : Infinity;
  const cached = !seals && journalPrefix && journalPrefix.count < chunkNames.length && journalPrefix.count <= batchStart && journalPrefix.key === prefixKey(journalPrefix.count) ? journalPrefix : undefined;
  let batchPartial = false;
  let prefix: typeof journalPrefix, tail: typeof journalTail;
  if (cached) { projection = cached.projection.clone(); records.length = 0; records.push(...cached.records); chunks.length = 0; chunks.push(...cached.chunks); }
  for (const [index, name] of chunkNames.entries()) {
    if (index < (cached?.count ?? 0)) continue;
    if (!seals && !batch && index > 0 && index === chunkNames.length - 1) prefix = { key: prefixKey(index), count: index, records: records.map(freeze), chunks: [...chunks], projection: projection.clone() };
    // Chunk names stay global across windows: the live window continues after the archived chunks (#288).
    if (name !== `records-${String(base + index).padStart(5, "0")}.jsonl`) fail();
    const bytes = readRowFile(name, PLACEMENT_JOURNAL_CHUNK_MAX_BYTES)!;
    const batchChunk = batch?.chunks.find(chunk => chunk.name === name);
    if (batchChunk) {
      if (batchPartial || bytes.length < batchChunk.prefixBytes || digest(bytes.subarray(0, batchChunk.prefixBytes)) !== batchChunk.prefixHash) fail();
      if (batchChunk.prefixBytes) {
        if (batchChunk.first !== 0) fail();
        chunks.push({ name, size: batchChunk.prefixBytes, hash: batchChunk.prefixHash });
        apply(bytes.subarray(0, batchChunk.prefixBytes));
      }
      const suffix = bytes.subarray(batchChunk.prefixBytes);
      const expected = Buffer.concat(batch!.records.slice(batchChunk.first, batchChunk.first + batchChunk.count).map(line));
      if (suffix.length > expected.length || !expected.subarray(0, suffix.length).equals(suffix)) fail();
      if (suffix.length !== expected.length) batchPartial = true;
    } else if (batch && Number(name.slice(8, 13)) >= Number(batch.chunks[0]!.name.slice(8, 13))) fail();
    else if (pending?.chunk === name) {
      chunks.push({ name, size: bytes.length, hash: digest(bytes) });
      if (index !== chunkNames.length - 1 || bytes.length < pending.prefixBytes || digest(bytes.subarray(0, pending.prefixBytes)) !== pending.prefixHash) fail();
      apply(bytes.subarray(0, pending.prefixBytes));
      if (projection.headHash !== pending.record.previousHash || projection.sequence + 1 !== pending.record.sequence) fail();
      const suffix = bytes.subarray(pending.prefixBytes), expected = line(pending.record);
      if (suffix.length > expected.length || !expected.subarray(0, suffix.length).equals(suffix)) fail();
      if (suffix.length === expected.length) apply(suffix);
    } else {
      chunks.push({ name, size: bytes.length, hash: digest(bytes) });
      if (!bytes.length) fail();
      const last = !seals && index === chunkNames.length - 1, known = last ? journalTail : undefined;
      if (known && known.key === prefixKey(index) && known.name === name && bytes.length >= known.bytes.length && bytes.subarray(0, known.bytes.length).equals(known.bytes)) {
        projection = known.projection.clone(); records.length = 0; records.push(...known.records); apply(bytes.subarray(known.bytes.length));
      } else apply(bytes);
      if (last) tail = { key: prefixKey(index), name, bytes: Buffer.from(bytes), records: records.map(freeze), projection: projection.clone() };
    }
  }
  if (pending) {
    const found = chunkNames.includes(pending.chunk);
    if (!found && (pending.chunk !== `records-${String(base + chunkNames.length).padStart(5, "0")}.jsonl` || pending.prefixBytes !== 0 || pending.prefixHash !== digest(Buffer.alloc(0)))) fail();
    if (!found && (projection.headHash !== pending.record.previousHash || projection.sequence + 1 !== pending.record.sequence)) fail();
    if (pending.record.sequence > PLACEMENT_JOURNAL_MAX_RECORDS) fail("bound");
  }
  if (batch) {
    const first = batch.chunks[0]!, firstIndex = Number(first.name.slice(8, 13));
    const existingIndex = first.prefixBytes ? firstIndex : firstIndex - 1;
    if (chunks.length !== existingIndex + 1 || projection.headHash !== batch.previousHash
      || projection.sequence + 1 !== batch.records[0]!.sequence || (first.prefixBytes && !chunkNames.includes(first.name))
      || (!first.prefixBytes && first.prefixHash !== digest(Buffer.alloc(0)))) fail();
    let absent = false;
    for (const descriptor of batch.chunks) {
      if (!chunkNames.includes(descriptor.name)) absent = true;
      else if (absent) fail();
    }
  }
  let fencePending = false, activeFence: PlacementActiveFence | undefined;
  const fenceBytes = readOwned(join(p.root, "active.json"), PLACEMENT_JOURNAL_ROOT_MAX_BYTES);
  if (fenceBytes !== undefined) {
    if (!fenceBytes.length || fenceBytes.at(-1) !== 10) fencePending = true;
    else activeFence = decode(fenceBytes, validatePlacementActiveFence);
  }
  // A durable append always follows the immutable fence's fsync. Missing/wrong fence evidence cannot be repaired
  // by inventing publication history. Only a completely empty, intent-free epoch can have a recoverable fence prefix.
  if ((projection.sequence > 0 || pendingBytes !== undefined) && (!activeFence || fencePending || activeFence.epochHash !== p.hash
    || activeFence.homeHash !== epoch.homeHash || activeFence.generation !== epoch.generation)) fail();
  verifyMovement(inventory(p));
  const metadata = { epoch, activation: plan, headHash: projection.headHash, sequence: projection.sequence };
  if (seals) return rememberAnchors(token, metadata, seals);
  if (prefix) journalPrefix = prefix;
  if (tail) journalTail = tail;
  const result: Snapshot = { ...metadata, records, projection, objects: before.files.size + 1 + before.renewalObjects, pending: !!pending || !!batch || intentPending || fencePending, chunks, intentPending, fencePending, ...(pending ? { pendingRecordSequence: pending.record.sequence, pendingRecord: validatePlacementRecord(pending.record) } : {}), ...(pending ? { intent: pending } : {}), ...(batch ? { batchIntent: batch, pendingBatch: { attemptHash: batch.attemptHash, count: batch.records.length }, pendingRecordSequence: batch.records[0]!.sequence, pendingRecord: validatePlacementRecord(batch.records[0]!) } : {}) };
  journalSnapshot = { token, value: detachSnapshot(result) };
  return mode === "anchors" ? fromFull(result) : result;
}
export function readPlacementJournal(home: string, epochHash: string): PlacementJournalRead {
  return protectedIO(() => {
    const p = paths(home, epochHash), before = inventory(p).token;
    const { chunks: _chunks, projection: _projection, intent: _intent, batchIntent: _batchIntent, intentPending: _intentPending, fencePending: _fencePending, ...result } = snapshot(p);
    const reservation = pendingPublication(p);
    if (reservation) {
      const root = reservation.bundle.root, consumedRecords = result.sequence - root.journal.sequence;
      const frontier = root.journal.sequence ? result.records[root.journal.sequence - 1]?.seal : p.hash;
      if (frontier !== root.journal.headHash || consumedRecords < 0 || consumedRecords > root.reservedRecords) fail("conflict");
      result.publicationReservation = { attemptHash: root.seal, reservedRecords: root.reservedRecords, consumedRecords };
    }
    if (inventory(p).token !== before) fail("changed"); return result;
  });
}
/** Writer history only needs the authoritative row prefix, including during owned publication-root writes.
 * Full transport/recovery still uses readPlacementJournal and its reservation proof. */
export function placementWriterJournalToken(home: string, epochHash: string, profile?: ProfileJournalCheck): string {
  return protectedIO(()=>{
    const p=paths(home,epochHash),dir=state(p.dir,true);if(!dir)fail("changed");
    // #288: a checkpoint commit moves the live window, so the window's own identity is part of the anchor token.
    const rows:unknown[]=[["window",p.window.window,placementWindowToken(p.home,p.hash)],["directory",String(dir.dev),String(dir.ino),String(dir.mode),String(dir.uid)]];
    for(const name of names(p.dir,PLACEMENT_JOURNAL_MAX_OBJECTS-1))if(name.startsWith("records-")||name==="append-intent.json"){
      const s = state(join(p.dir, name));
      if (!s) {
        // A writer may unlink its completed intent between enumeration and stat.
        // Require the same inventory proof as a changed token before retrying.
        if (name === "append-intent.json") profile?.recheck?.();
        fail("changed");
      }
      rows.push([name,String(s.dev),String(s.ino),String(s.mode),String(s.uid),String(s.nlink),String(s.size),String(s.mtimeNs),String(s.ctimeNs)]);
    }
    return canonicalJSON(rows);
  });
}
export function readPlacementWriterJournalAnchors(home: string, epochHash: string, profile?: ProfileJournalCheck): PlacementWriterJournalAnchors {
  return protectedIO(() => {
    const read = snapshot(paths(home, epochHash), "anchors", profile);
    return { ...read, epoch: structuredClone(read.epoch), activation: structuredClone(read.activation) };
  });
}
function current(p: Paths, opts: PlacementStorageOptions, required: readonly string[] = []): void {
  try { assertMutationHandle(opts.mutation, p.home); } catch { return fail("busy"); }
  try { opts.assertCurrent(); } catch (error) { if (knownError(error)) throw error; return fail("changed"); }
  try { assertMutationHandle(opts.mutation, p.home); } catch { return fail("busy"); }
  // #288: a started checkpoint refuses every placement effect until it is resumed or abandoned; a committed one moved the window.
  if (p.window.pending) fail("checkpoint-pending");
  if (placementWindowToken(p.home, p.hash) !== p.window.token) fail("changed");
  const found = inventory(p), names = new Set([...found.files.keys(), ...required, ...reservedPublicationJournalNames(p, found)]);
  if(found.renewalObjects)fail("pending");
  if (names.size + 1 + found.renewalObjects > PLACEMENT_JOURNAL_MAX_OBJECTS) fail("bound");
}
/** One shared budget includes the outside intent and its transient immutable-publication companion. */
export function writerRenewalCapacity(home:string,epochHash:string,sequence:number):{objects:number;remainingObjects:number} {
  return protectedIO(()=>{
    const p=paths(home,epochHash),found=inventory(p),next=new Set([...found.files.keys(),...reservedPublicationJournalNames(p,found),WRITER_COMMIT_LOG,writerRevisionFile(sequence)]);
    const objects=next.size+1+Math.max(2,found.renewalObjects);
    if(objects>PLACEMENT_JOURNAL_MAX_OBJECTS)fail("bound");
    return{objects,remainingObjects:PLACEMENT_JOURNAL_MAX_OBJECTS-objects};
  });
}
function writer<T>(home: string, epochHash: string, opts: PlacementStorageOptions, work: (p: Paths) => T, incompleteAttempt?: string, preflight?: readonly string[] | ((p: Paths) => readonly string[])): T {
  return protectedIO(() => {
    const p = paths(home, epochHash); current(p, opts);
    if (preflight) current(p, opts, typeof preflight === "function" ? preflight(p) : preflight);
    if (inflight.has(opts.mutation)) return fail("busy"); inflight.add(opts.mutation);
    try { reestablishPublicationDurability(p, opts, incompleteAttempt); const result = work(p); reestablishPublicationDurability(p, opts, incompleteAttempt); return result; } finally { inflight.delete(opts.mutation); }
  });
}
function syncDirectory(p: Paths, opts: PlacementStorageOptions, dir: string, required: readonly string[]): void {
  current(p, opts, required); const before = state(dir, true)!;
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { const opened = fstatSync(fd, { bigint: true }); owned(opened, true); if (!same(before, opened)) fail("changed"); current(p, opts, required); if (!same(opened, fstatSync(fd, { bigint: true })) || !same(opened, state(dir, true)!)) fail("changed"); fsyncSync(fd); if (!same(opened, state(dir, true)!)) fail("changed"); }
  finally { closeSync(fd); }
}
function directories(p: Paths, opts: PlacementStorageOptions, required: readonly string[]): void {
  for (const dir of [p.root, p.epochs, p.dir]) if (!state(dir, true)) {
    current(p, opts, required); mkdirSync(dir, { mode: 0o700 }); owned(lstatSync(dir, { bigint: true }), true);
    syncDirectory(p, opts, dir === p.root ? p.home : dir === p.epochs ? p.root : p.epochs, required);
  }
}
/** Exact prefix completion is the sole recovery write; no file is ever truncated or replaced. */
function complete(p: Paths, opts: PlacementStorageOptions, file: string, expected: Buffer, maximum: number, required: readonly string[], written: PlacementStoragePhase, synced: PlacementStoragePhase): boolean {
  if (expected.length > maximum) return fail("bound");
  current(p, opts, required); const prior = readOwned(file, maximum);
  if (prior && (prior.length > expected.length || !expected.subarray(0, prior.length).equals(prior))) return fail("conflict");
  const created = prior === undefined; current(p, opts, required);
  const fd = openSync(file, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK | (created ? constants.O_CREAT | constants.O_EXCL : 0), 0o600);
  try {
    let stat = fstatSync(fd, { bigint: true }); owned(stat);
    if (!same(stat, state(file)!)) fail("changed");
    let offset = prior?.length ?? 0;
    if (Number(stat.size) !== offset || !readOwned(file, maximum)?.equals(prior ?? Buffer.alloc(0))) fail("changed");
    while (offset < expected.length) {
      current(p, opts, required); owned(fstatSync(fd, { bigint: true })); if (!same(stat, state(file)!)) fail("changed");
      const size = writeSync(fd, expected, offset, expected.length - offset, offset); if (size < 1) fail(); offset += size; stat = fstatSync(fd, { bigint: true });
    }
    if (created || (prior?.length ?? 0) !== expected.length) opts.phase?.(written);
    current(p, opts, required);
    if (!same(stat, state(file)!) || !readOwned(file, maximum)?.equals(expected)) fail("changed");
    current(p, opts, required); owned(fstatSync(fd, { bigint: true }));
    if (!same(stat, state(file)!) || !same(stat, fstatSync(fd, { bigint: true }))) fail("changed");
    fsyncSync(fd);
  } finally { closeSync(fd); }
  syncDirectory(p, opts, file.startsWith(p.dir + "/") ? p.dir : p.root, required); opts.phase?.(synced);
  current(p, opts, required); if (!readOwned(file, maximum)?.equals(expected)) fail("changed");
  return prior?.equals(expected) === true;
}
export function preparePlacementEpoch(home: string, value: PlacementEpoch, activationPlan: unknown, opts: PlacementStorageOptions): void {
  const epoch = validatePlacementEpoch(value), epochHash = placementEpochHash(epoch);
  writer(home, epochHash, opts, p => {
    const plan = activation(epoch, epochHash, activationPlan), required = ["epoch.json", "activation.json"];
    if (p.window.window) fail("conflict"); // A checkpointed epoch was prepared long ago; its metadata is frozen.
    current(p, opts, required); directories(p, opts, required);
    complete(p, opts, join(p.dir, "epoch.json"), line(epoch), PLACEMENT_JOURNAL_ROOT_MAX_BYTES, required, "epoch-written", "epoch-fsync");
    complete(p, opts, join(p.dir, "activation.json"), line(plan), PLACEMENT_JOURNAL_ROOT_MAX_BYTES, required, "activation-written", "activation-fsync");
    current(p, opts); const read = snapshot(p); if (canonicalJSON(read.epoch) !== canonicalJSON(epoch) || canonicalJSON(read.activation) !== canonicalJSON(plan) || read.records.length || read.pending) fail("conflict");
  });
}
function ensureFence(p: Paths, epoch: PlacementEpoch, opts: PlacementStorageOptions, required: readonly string[]): void {
  const profile = decode(readOwned(join(p.home, "profile.json"), PLACEMENT_JOURNAL_ROOT_MAX_BYTES), validatePlacementProfile);
  decode(readOwned(join(p.home, "shards.json"), PLACEMENT_JOURNAL_ROOT_MAX_BYTES), value => validatePlacementShards(value, profile));
  if (profile.generation !== epoch.generation || profile.placementHead !== p.hash) fail("changed");
  const fence: PlacementActiveFence = validatePlacementActiveFence({ schema: PLACEMENT_ACTIVE_FENCE_SCHEMA, epochHash: p.hash, homeHash: epoch.homeHash, generation: epoch.generation });
  complete(p, opts, join(p.root, "active.json"), line(fence), PLACEMENT_JOURNAL_ROOT_MAX_BYTES, required, "fence-written", "fence-fsync");
}
export function ensurePlacementFence(home: string, epochHash: string, opts: PlacementStorageOptions): void {
  writer(home, epochHash, opts, p => { const read = snapshot(p); ensureFence(p, read.epoch, opts, []); current(p, opts); });
}
function sameEvent(record: PlacementRecord, value: PlacementEvent): boolean {
  const { schema: _schema, epochHash: _epoch, sequence: _seq, previousHash: _previous, seal: _seal, ...event } = record;
  return canonicalJSON(validatePlacementEvent(event)) === canonicalJSON(value);
}

/** A publication step is one durable intent; chunk writes remain bounded and prefix-only. */
export function appendPlacementEvents(home: string, epochHash: string, values: readonly PlacementEvent[], expectedHead: string,
  opts: PlacementStorageOptions): { records: PlacementRecord[]; already: boolean } {
  if (!values.length || !hex(expectedHead) || !opts.publicationAttemptHash) fail("invalid");
  if (!formatFloorAtLeast(home, "sync", "0.28.0")) throw new Error("Placement batch append requires the sync or home format floor 0.28.0; upgrade all readers and run amem formats raise sync 0.28.0 before retrying.");
  const events = values.map(validatePlacementEvent);
  return writer(home, epochHash, opts, p => {
    const read = snapshot(p);
    if (read.intent || read.fencePending || read.headHash !== expectedHead) fail("conflict");
    checkPublicationAppend(p, read, events[0]!, opts);
    let head = expectedHead;
    // #504: the batch loop does no I/O, so one publication read checks every record of the batch.
    const publication = opts.publicationAttemptHash ? publicationRead(p, opts.publicationAttemptHash) : undefined;
    const records = events.map((event, index) => {
      const record = createPlacementRecord(epochHash, read.sequence + index + 1, head, event);
      head = record.seal; checkPublicationRecord(p, record, opts, publication); read.projection.apply(record); return record;
    });
    const transaction = planPlacementBatchIntent(epochHash, opts.publicationAttemptHash!, records, read.chunks);
    if (read.batchIntent && canonicalJSON(read.batchIntent) !== canonicalJSON(transaction)) fail("pending");
    const required = ["append-intent.json", ...transaction.chunks.map(chunk => chunk.name)];
    const encoded = line(transaction), saved = readOwned(join(p.dir, "append-intent.json"), PLACEMENT_BATCH_INTENT_MAX_BYTES);
    if (saved && (saved.length > encoded.length || !encoded.subarray(0, saved.length).equals(saved))) fail("conflict");
    current(p, opts, required); ensureFence(p, read.epoch, opts, required);
    complete(p, opts, join(p.dir, "append-intent.json"), encoded, PLACEMENT_BATCH_INTENT_MAX_BYTES, required, "intent-written", "intent-fsync");
    for (const chunk of transaction.chunks) {
      const prior = readOwned(join(p.dir, chunk.name), PLACEMENT_JOURNAL_CHUNK_MAX_BYTES) ?? Buffer.alloc(0);
      if (prior.length < chunk.prefixBytes || digest(prior.subarray(0, chunk.prefixBytes)) !== chunk.prefixHash) fail("changed");
      const suffix = Buffer.concat(records.slice(chunk.first, chunk.first + chunk.count).map(line));
      const expected = Buffer.concat([prior.subarray(0, chunk.prefixBytes), suffix]);
      complete(p, opts, join(p.dir, chunk.name), expected, PLACEMENT_JOURNAL_CHUNK_MAX_BYTES, required, "chunk-written", "chunk-fsync");
    }
    current(p, opts, required);
    if (!readOwned(join(p.dir, "append-intent.json"), PLACEMENT_BATCH_INTENT_MAX_BYTES)?.equals(encoded)) fail("changed");
    unlinkSync(join(p.dir, "append-intent.json")); syncDirectory(p, opts, p.dir, []); opts.phase?.("intent-cleared");
    current(p, opts); const done = snapshot(p); if (done.pending || done.headHash !== head) fail("changed");
    return { records, already: false };
  });
}
export function appendPlacementEvent(home: string, epochHash: string, value: PlacementEvent, expectedHead: string, opts: PlacementStorageOptions): { record: PlacementRecord; already: boolean } {
  const event = validatePlacementEvent(value); if (!hex(expectedHead)) return fail("invalid");
  return writer(home, epochHash, opts, p => {
    const read = snapshot(p);
    checkPublicationAppend(p, read, event, opts);
    if (read.intent) {
      const pending = read.intent;
      checkPublicationRecord(p, pending.record, opts);
      if (pending.record.previousHash !== expectedHead || !sameEvent(pending.record, event)) return fail("pending");
      if (read.projection.headHash !== pending.record.seal) read.projection.apply(pending.record);
      const required = ["append-intent.json", pending.chunk]; current(p, opts, required); ensureFence(p, read.epoch, opts, required);
      const chunk = readOwned(join(p.dir, pending.chunk), PLACEMENT_JOURNAL_CHUNK_MAX_BYTES) ?? Buffer.alloc(0);
      const expected = Buffer.concat([chunk.subarray(0, pending.prefixBytes), line(pending.record)]);
      const already = complete(p, opts, join(p.dir, pending.chunk), expected, PLACEMENT_JOURNAL_CHUNK_MAX_BYTES, required, "chunk-written", "chunk-fsync");
      current(p, opts, required); const ownedIntent = readOwned(join(p.dir, "append-intent.json"), PLACEMENT_JOURNAL_ROOT_MAX_BYTES);
      if (!ownedIntent?.equals(line(pending))) fail("changed");
      unlinkSync(join(p.dir, "append-intent.json")); syncDirectory(p, opts, p.dir, []); opts.phase?.("intent-cleared");
      current(p, opts); const done = snapshot(p); if (done.pending || done.headHash !== pending.record.seal) fail("changed");
      return { record: pending.record, already };
    }
    const existing = read.projection.request(event.requestId);
    if (existing) {
      if (!sameEvent(existing, event) || existing.previousHash !== expectedHead || read.headHash !== existing.seal) return fail("conflict");
      current(p, opts); const latest = snapshot(p); if (latest.pending || latest.headHash !== existing.seal) fail("changed"); return { record: existing, already: true };
    }
    if (read.intent || read.headHash !== expectedHead) return fail(read.intent ? "pending" : "conflict");
    const record = createPlacementRecord(epochHash, read.sequence + 1, expectedHead, event), bytes = line(record);
    checkPublicationRecord(p, record, opts);
    read.projection.apply(record); // Conflict/source/outcome validation must precede even the immutable fence write.
    if (bytes.length > PLACEMENT_JOURNAL_CHUNK_MAX_BYTES) fail("bound");
    const prior = read.chunks.at(-1), reuse = prior !== undefined && prior.size + bytes.length <= PLACEMENT_JOURNAL_CHUNK_MAX_BYTES;
    const chunk = reuse ? prior.name : `records-${String(read.chunks.length).padStart(5, "0")}.jsonl`;
    const transaction: Intent = { schema: "agent-mem.sync-placement-append-intent/v1", epochHash, record, chunk, prefixBytes: reuse ? prior.size : 0,
      prefixHash: reuse ? prior.hash : digest(Buffer.alloc(0)), lineHash: digest(bytes) };
    const required = ["append-intent.json", chunk], transactionBytes = line(transaction);
    if (transactionBytes.length > PLACEMENT_JOURNAL_ROOT_MAX_BYTES) fail("bound");
    // Torn intent has no acknowledged effect. Only the freshly proved request may complete an exact owned prefix;
    // snapshot already required every existing chunk to be complete and in-chain when the intent was unparseable.
    const savedIntent = readOwned(join(p.dir, "append-intent.json"), PLACEMENT_JOURNAL_ROOT_MAX_BYTES);
    if (savedIntent && (savedIntent.length > transactionBytes.length || !transactionBytes.subarray(0, savedIntent.length).equals(savedIntent))) fail("conflict");
    current(p, opts, required); // Reserve both future objects before even the immutable active fence is written.
    ensureFence(p, read.epoch, opts, required);
    complete(p, opts, join(p.dir, "append-intent.json"), line(transaction), PLACEMENT_JOURNAL_ROOT_MAX_BYTES, required, "intent-written", "intent-fsync");
    const prefix = reuse ? readOwned(join(p.dir, chunk), PLACEMENT_JOURNAL_CHUNK_MAX_BYTES)! : Buffer.alloc(0);
    if (prefix.length !== transaction.prefixBytes || digest(prefix) !== transaction.prefixHash) fail("changed");
    complete(p, opts, join(p.dir, chunk), Buffer.concat([prefix, bytes]), PLACEMENT_JOURNAL_CHUNK_MAX_BYTES, required, "chunk-written", "chunk-fsync");
    current(p, opts, required); if (!readOwned(join(p.dir, "append-intent.json"), PLACEMENT_JOURNAL_ROOT_MAX_BYTES)?.equals(line(transaction))) fail("changed");
    unlinkSync(join(p.dir, "append-intent.json")); syncDirectory(p, opts, p.dir, []); opts.phase?.("intent-cleared");
    current(p, opts); const done = snapshot(p); if (done.pending || done.headHash !== record.seal) fail("changed");
    return { record, already: false };
  }, undefined, p => placementAppendRequired(p, event, expectedHead, opts));
}

const publicationPattern = /^publication-([a-f0-9]{64})-(?:root|chunk-\d{5}|artifact|intent|receipt)\.json$/;
function publicationName(name: string): boolean { const m = publicationPattern.exec(name); return !!m && m[0] === name; }
export interface PlacementPublicationStored {
  bundle: PlacementPublicationBundle; phase: "prepared" | "artifact-built" | "publication-intent" | "completed";
  facts: PlacementPublicationFact[]; pending: boolean; pendingPhase?: PlacementPublicationFact["phase"];
}
/** Validated plan bundle keyed by the stat stamps of epoch.json, the root and every plan chunk (#420); same ceiling as journalPrefix. */
let publicationBundle: { key: string; bundle: PlacementPublicationBundle } | undefined;
function publicationFacts(dir: string, stem: string, root: PlacementPublicationRoot, archived?: readonly CheckpointMember[]): Pick<PlacementPublicationStored, "phase" | "facts" | "pending" | "pendingPhase"> {
  const facts: PlacementPublicationFact[] = []; let phase: PlacementPublicationStored["phase"] = "prepared", pending = false, absent = false; let pendingPhase: PlacementPublicationFact["phase"] | undefined;
  for (const [index, suffix] of ["artifact", "intent", "receipt"].entries()) {
    const bytes = readOwned(join(dir, stem + suffix + ".json"), PLACEMENT_JOURNAL_ROOT_MAX_BYTES);
    if (bytes === undefined) fail("corrupt");
    if (archived) { const member = archived.find(value => value.name === stem + suffix + ".json"); if (!member || member.size !== bytes.length || member.sha256 !== digest(bytes)) fail("corrupt"); }
    if (!bytes.length) { absent = true; continue; }
    if (absent && (suffix !== "receipt" || pendingPhase)) fail("corrupt");
    if (bytes.at(-1) !== 10) { pending = true; pendingPhase = (["artifact-built", "publication-intent", "completed"] as const)[index]; absent = true; continue; }
    const fact = decode(bytes, validatePlacementPublicationFact), previous = facts.at(-1)?.seal ?? root.seal;
    if (fact.attemptHash !== root.seal || fact.previousHash !== previous || fact.phase !== (["artifact-built", "publication-intent", "completed"] as const)[index]) fail("corrupt");
    const intentFact = facts.find(fact => fact.phase === "publication-intent");
    if (fact.phase === "publication-intent" && (fact.artifactFactHash !== previous || fact.policyHash !== root.policyHash || fact.policyCheckUnixMs !== root.policySnapshotUnixMs)
      || fact.phase === "completed" && (fact.intentFactHash !== (intentFact?.seal ?? null) || fact.journal.sequence < root.journal.sequence || fact.journal.sequence > root.journal.sequence + root.reservedRecords
        || fact.outcome === "committed" && (!intentFact || fact.journal.sequence !== root.journal.sequence + root.reservedRecords))) fail("corrupt");
    facts.push(fact); phase = fact.phase;
  }
  return { phase, facts, pending, ...(pendingPhase ? { pendingPhase } : {}) };
}
function referencedDecision(p: Paths, root: PlacementPublicationRoot, descriptor: PlacementPublicationChunkDescriptor) {
  const attempt = descriptor.ownerAttemptHash!;
  const archived = p.window.catalog.get(attempt), dir = archived?.dir ?? p.dir, stem = `publication-${attempt}-`;
  const rootBytes = readOwned(join(dir, stem + "root.json"), PLACEMENT_JOURNAL_ROOT_MAX_BYTES);
  if (archived) { const member = archived.members.find(value => value.name === stem + "root.json"); if (!member || !rootBytes || member.size !== rootBytes.length || member.sha256 !== digest(rootBytes)) fail("corrupt"); }
  const owner = decode(rootBytes, validatePlacementPublicationRoot);
  if (owner.seal !== attempt || owner.schema !== PLACEMENT_PUBLICATION_PLAN_V2_SCHEMA || owner.epochHash !== root.epochHash || owner.generation !== root.generation || owner.homeHash !== root.homeHash || owner.journal.sequence >= root.journal.sequence) fail("corrupt");
  const allowed = new Set(publicationFileNames(owner));
  if (archived && [...allowed].some(name => !archived.members.some(member => member.name === name))) fail("corrupt");
  const facts = publicationFacts(dir, stem, owner, archived?.members), completed = facts.facts.find(fact => fact.phase === "completed");
  if (facts.phase !== "completed" || facts.pending || !completed || completed.outcome !== "committed" || completed.journal.sequence > root.journal.sequence) fail("corrupt");
  const matches = owner.chunks.filter(c => c.kind === "decisions" && !c.ownerAttemptHash && c.bucket === descriptor.bucket && c.hash === descriptor.hash && c.count === descriptor.count && c.bytes === descriptor.bytes);
  if (matches.length !== 1) fail("corrupt");
  const match = matches[0]!, name = `${stem}chunk-${String(match.index).padStart(5, "0")}.json`;
  if (archived && !archived.members.some(member => member.name === name && member.sha256 === match.hash && member.size === match.bytes)) fail("corrupt");
  const bytes = readOwned(join(dir, name), PLACEMENT_JOURNAL_CHUNK_MAX_BYTES);
  if (!bytes || bytes.length !== match.bytes || digest(bytes) !== match.hash) fail("corrupt");
  const chunk = decodePlacementPublicationChunk(owner, match, decode(bytes, value => value));
  return { ...chunk, index: descriptor.index };
}
/**
 * #504 (Refs #462): validated live-window publication reads for one exact inventory token, by attempt. The token covers
 * live objects and parent identities, the window resolver's token and frozen epoch metadata. Archived attempts and
 * live bundles with archived decision owners still verify sealed members on every read. Each live call runs inventory;
 * only the decode and validation are reused. Stored only when the token read before and after the decode matches, dropped
 * when the token moves, on any refused or failed read and when a sync releases its caches. The format floor file is outside the
 * token, so a hit on a v2 root rechecks the decision-reuse floor exactly as a decode would.
 * ponytail: one token generation per process, bounded by the 256-object live window; key by content digests if a same-stamp
 * rewrite must be caught.
 */
let publicationMemo: { token: string; reads: Map<string, PlacementPublicationStored> } | undefined;
const detachPublication = (read: PlacementPublicationStored): PlacementPublicationStored => ({ ...read, bundle: freeze(read.bundle), facts: structuredClone(read.facts) });
function publicationRead(p: Paths, attemptHash: string): PlacementPublicationStored {
  if (p.window.catalog.has(attemptHash)) return publicationReadUncached(p, attemptHash);
  const token = canonicalJSON([p.dir, inventory(p).token]);
  if (publicationMemo && publicationMemo.token !== token) publicationMemo = undefined;
  const hit = publicationMemo?.reads.get(attemptHash);
  if (hit) {
    if (hit.bundle.root.schema === PLACEMENT_PUBLICATION_PLAN_V2_SCHEMA && !placementDecisionReuseEnabled(p.home)) fail("corrupt");
    return detachPublication(hit);
  }
  const read = publicationReadUncached(p, attemptHash);
  const usesArchive = read.bundle.root.chunks.some(chunk => chunk.ownerAttemptHash && p.window.catalog.has(chunk.ownerAttemptHash));
  if (!usesArchive && canonicalJSON([p.dir, inventory(p).token]) === token) {
    if (publicationMemo?.token !== token) publicationMemo = { token, reads: new Map() };
    publicationMemo.reads.set(attemptHash, detachPublication(read));
  }
  return read;
}
function publicationReadUncached(p: Paths, attemptHash: string): PlacementPublicationStored {
  placementStorageDecodes.publication++;
  // #288: a completed publication frozen by a checkpoint resolves through the sealed catalog, never the live window.
  // Its members were content-verified by the resolver, so their sealed hashes stand in for the live stat stamps.
  const archived = p.window.catalog.get(attemptHash);
  const dir = archived?.dir ?? p.dir, stem = `publication-${attemptHash}-`;
  const files: Map<string, string> = archived ? new Map(archived.members.map(member => [member.name, member.sha256]))
    : new Map([...inventory(p).files].map(([name, stat]) => [name, stamp(stat)]));
  const keyOf = (found: Map<string, string>) => canonicalJSON([dir, attemptHash, epochMetadataStamp(p), [...found].filter(([name]) => name === stem + "root.json" || name.startsWith(stem + "chunk-"))]);
  const key = keyOf(files);
  let bundle = publicationBundle?.key === key && publicationBundle.bundle.root.schema !== PLACEMENT_PUBLICATION_PLAN_V2_SCHEMA ? publicationBundle.bundle : undefined;
  if (!bundle) {
    const root = decode(readOwned(join(dir, stem + "root.json"), PLACEMENT_JOURNAL_ROOT_MAX_BYTES), validatePlacementPublicationRoot);
    if (root.schema === PLACEMENT_PUBLICATION_PLAN_V2_SCHEMA && !placementDecisionReuseEnabled(p.home)) fail("corrupt");
    const epoch = decode(readOwned(join(p.epochDir, "epoch.json"), PLACEMENT_JOURNAL_ROOT_MAX_BYTES), validatePlacementEpoch);
    if (root.seal !== attemptHash || root.epochHash !== p.hash || root.generation !== epoch.generation || root.homeHash !== epoch.homeHash) fail("corrupt");
    const chunks = root.chunks.map(c => {
      if (!c.ownerAttemptHash) return decodePlacementPublicationChunk(root, c, decode(readOwned(join(dir, `${stem}chunk-${String(c.index).padStart(5, "0")}.json`), PLACEMENT_JOURNAL_CHUNK_MAX_BYTES), value => value));
      return referencedDecision(p, root, c);
    });
    bundle = freeze(validatePlacementPublicationBundle({ root, chunks }));
    const after = archived ? files : new Map([...inventory(p).files].map(([name, stat]) => [name, stamp(stat)]));
    if (root.schema !== PLACEMENT_PUBLICATION_PLAN_V2_SCHEMA && keyOf(after) === key) publicationBundle = { key, bundle }; // Never cache bytes read across a concurrent change.
  }
  const root = bundle.root, allowed = new Set(publicationFileNames(root));
  for (const name of files.keys()) if (name.startsWith(stem) && !allowed.has(name)) fail("corrupt");
  if (archived && [...allowed].some(name => !files.has(name))) fail("corrupt");
  return { bundle, ...publicationFacts(dir, stem, root, archived?.members) };
}
function publicationRoots(p: Paths): string[] {
  const names = [...inventory(p).files.keys()].filter(publicationName), roots = names.filter(n => n.endsWith("-root.json"));
  const attempts = new Set(roots.map(n => n.slice(12, 76)));
  for (const name of names) if (!attempts.has(name.slice(12, 76))) fail("pending");
  return roots.map(name => name.slice(12, 76));
}
function pendingPublication(p: Paths): PlacementPublicationStored | undefined {
  let pending: PlacementPublicationStored | undefined;
  for (const hash of publicationRoots(p)) {
    const read = publicationRead(p, hash);
    if (read.phase !== "completed" || read.pending) { if (pending) fail("corrupt"); pending = read; }
  }
  return pending;
}
/** Simulate whole-record appends exactly; no 2048*N approximation lowers the existing record ceiling. */
export function placementPublicationReservedJournalNames(root: PlacementPublicationRoot, read: PlacementJournalRead, chunkSizes: readonly number[]): string[] {
  return reserveJournalNames(root, read, chunkSizes);
}
function reserveJournalNames(root: PlacementPublicationRoot, read: Readonly<Pick<PlacementJournalRead, "sequence" | "headHash">>, chunkSizes: readonly number[]): string[] {
  const consumed = read.sequence - root.journal.sequence;
  if (consumed < 0 || consumed > root.reservedRecords || root.journal.sequence === read.sequence && root.journal.headHash !== read.headHash) fail("conflict");
  let count = chunkSizes.length, size = chunkSizes.at(-1) ?? 0; const names: string[] = [];
  for (const bytes of root.reservedRecordBytes.slice(consumed)) {
    if (!count || size + bytes > PLACEMENT_JOURNAL_CHUNK_MAX_BYTES) { names.push(`records-${String(count).padStart(5, "0")}.jsonl`); count++; size = 0; }
    size += bytes;
  }
  if (consumed < root.reservedRecords) names.push("append-intent.json");
  return names;
}
function dropTokenMemos(): void { journalSnapshot = undefined; journalAnchors = undefined; reservedNamesMemo = undefined; publicationMemo = undefined; }
/** #504: decode counters for tests and the isolated measurement; never part of a result. */
export const placementStorageDecodes = { snapshot: 0, publication: 0 };
export const placementAnchorDecodes = { cold: 0 };
/** Diagnostic inventory scan timing (#511 measurement), off unless the bench script enables it; no decision reads it. */
export const placementInventoryProbe = { enabled: false, scans: 0, totalMs: 0, maxMs: 0 };
/** #504: the publication memo's current size, for the isolated measurement. Serializes the memo, so only tests and scripts call it. */
export function placementPublicationMemoStats(): { entries: number; bytes: number } {
  if (!publicationMemo) return { entries: 0, bytes: 0 };
  let bytes = 0; for (const read of publicationMemo.reads.values()) bytes += Buffer.byteLength(canonicalJSON(read));
  return { entries: publicationMemo.reads.size, bytes };
}
/** #462: reserved names for one exact inventory token. Every input (roots, receipts, chunks, intent) lives under that token, the same trust journalSnapshot uses. */
let reservedNamesMemo: { token: string; names: string[] } | undefined;
function reservedPublicationJournalNames(p: Paths, found: ReturnType<typeof inventory>): string[] {
  const token = canonicalJSON([p.dir, found.token]);
  if (reservedNamesMemo?.token === token) return [...reservedNamesMemo.names];
  const names = reservedPublicationJournalNamesUncached(p, found.files, token);
  if (canonicalJSON([p.dir, inventory(p).token]) === token) reservedNamesMemo = { token, names: [...names] };
  return names;
}
/** #511: the reserved journal names for the current inventory, for the memo-equivalence test only. */
export function placementReservedJournalNames(home: string, epochHash: string): string[] {
  return protectedIO(() => { const p = paths(home, epochHash); return reservedPublicationJournalNames(p, inventory(p)); });
}
function reservationFrontier(p: Paths, token: string) {
  if (p.window.pending) fail("checkpoint-pending");
  // Reservation arithmetic needs no mutable projection or journal records.
  const read = journalSnapshot?.token === token ? journalSnapshot.value : snapshot(p);
  const sizes = read.chunks.map(chunk => chunk.size);
  if (read.intent && read.projection.headHash !== read.intent.record.seal && read.chunks.at(-1)?.name === read.intent.chunk) {
    sizes[sizes.length - 1] = read.intent.prefixBytes;
  }
  return Object.freeze({ sequence: read.sequence, headHash: read.headHash, sizes: Object.freeze(sizes) });
}

function reservedPublicationJournalNamesUncached(p: Paths, files: ReadonlyMap<string, BigIntStats>, token: string): string[] {
  // A partial root has no acknowledgement and blocks append through checkPublicationAppend. Its exact preparer
  // passes its entire required-name reservation on every write. Complete roots enforce reservations globally.
  const complete = publicationRootsForReservation(p, files); if (!complete.length) return [];
  const frontier = reservationFrontier(p, token), names: string[] = [];
  for (const root of complete) names.push(...reserveJournalNames(root, frontier, frontier.sizes));
  return names;
}
/** #288 step 1: which holders fill the journal-objects bound. Counts only, never a name, path or row. */
export interface PlacementJournalObjectComposition {
  epochFixed:number; writerHistory:number; journalChunks:number;
  completedPublications:{ count:number; objects:number };
  newPlan:{ chunks:number; slots:number; reservedJournalChunks:number } | null;
}
/**
 * Splits the objects `assertPlanCapacity` counts, over exactly the inputs it counts: the epoch directory's names, one
 * planned publication and the journal names that plan reserves. Every counted name lands in one class, so the parts
 * always sum to the counted total, and a name outside the known families counts as fixed - `inventory()` has already
 * refused an unknown epoch member, so the remainder is the epoch's own fixed set rather than a silent fifth holder.
 * `plan` is absent where nothing is planned yet (the renewal preview), which reports `newPlan: null`.
 */
export function placementJournalObjectComposition(input:{ names:readonly string[]; plan?:{ root:PlacementPublicationRoot; reserved:readonly string[] } }):PlacementJournalObjectComposition {
  const planned = new Set(input.plan ? publicationFileNames(input.plan.root) : []), reserved = new Set(input.plan?.reserved ?? []);
  // One global active.json slot is always reserved, whether that fence exists yet or not: the counted total's `+ 1`.
  const composition:PlacementJournalObjectComposition = { epochFixed:1, writerHistory:0, journalChunks:0, completedPublications:{ count:0, objects:0 },
    newPlan:input.plan ? { chunks:input.plan.root.chunks.length, slots:planned.size, reservedJournalChunks:reserved.size } : null };
  const sealed = new Set<string>();
  for (const name of new Set([...input.names, ...planned, ...reserved])) {
    if (reserved.has(name) || planned.has(name)) continue; // counted in newPlan, whether or not the file already exists
    if (writerHistoryFileLimit(name) !== undefined) { composition.writerHistory++; continue; }
    if (/^records-\d{5}\.jsonl$/.test(name)) { composition.journalChunks++; continue; }
    const attempt = publicationName(name) ? publicationPattern.exec(name)![1]! : undefined;
    if (attempt) { sealed.add(attempt); composition.completedPublications.objects++; continue; }
    composition.epochFixed++; // epoch.json, activation.json and a pending append-intent.json
  }
  composition.completedPublications.count = sealed.size;
  return composition;
}
/** The composition as one numbers-only clause for a refusal or a preview, in the counted total's own order. */
export function placementJournalObjectCompositionText(composition:PlacementJournalObjectComposition):string {
  const plan = composition.newPlan ? `, new plan ${composition.newPlan.chunks} chunks/${composition.newPlan.slots} slots/${composition.newPlan.reservedJournalChunks} reserved journal chunks` : "";
  const sum = composition.epochFixed + composition.writerHistory + composition.journalChunks + composition.completedPublications.objects
    + (composition.newPlan ? composition.newPlan.slots + composition.newPlan.reservedJournalChunks : 0);
  return `Objects by holder (${sum}): epoch fixed ${composition.epochFixed}, writer history ${composition.writerHistory}, journal chunks ${composition.journalChunks}, `
    + `completed publications ${composition.completedPublications.count} (${composition.completedPublications.objects} objects)${plan}.`;
}
/** A complete (newline-terminated) root is immutable: keep the last decoded one by its stat stamp (#420), same ceiling as journalPrefix. */
let reservationRoot: { key: string; root: PlacementPublicationRoot } | undefined;
function publicationRootsForReservation(p: Paths, files: ReadonlyMap<string, BigIntStats>): PlacementPublicationRoot[] {
  const roots: PlacementPublicationRoot[] = [];
  for (const [name, stat] of files) if (/^publication-[a-f0-9]{64}-root\.json$/.test(name)) {
    const key = canonicalJSON([p.dir, name, stamp(stat)]);
    let root = reservationRoot?.key === key ? reservationRoot.root : undefined;
    if (!root) {
      const bytes = readOwned(join(p.dir, name), PLACEMENT_JOURNAL_ROOT_MAX_BYTES);
      if (!bytes?.length || bytes.at(-1) !== 10) continue;
      root = freeze(decode(bytes, validatePlacementPublicationRoot));
      const now = state(join(p.dir, name)); if (now && stamp(now) === stamp(stat)) reservationRoot = { key, root };
    }
    const receiptBytes = readOwned(join(p.dir, `publication-${root.seal}-receipt.json`), PLACEMENT_JOURNAL_ROOT_MAX_BYTES);
    if (receiptBytes?.length && receiptBytes.at(-1) === 10) {
      const read = publicationRead(p, root.seal); if (read.phase === "completed" && !read.pending) continue;
    }
    roots.push(root);
  }
  if (roots.length > 1) fail("corrupt"); return roots;
}
function checkPublicationAppend(p: Paths, read: Snapshot, event: PlacementEvent, opts: PlacementStorageOptions): void {
  const pending = pendingPublication(p);
  if (!pending) { if (opts.publicationAttemptHash) fail("conflict"); return; }
  const root = pending.bundle.root;
  if (pending.pending || opts.publicationAttemptHash !== root.seal || event.kind === "release") fail("busy");
  const frontier = root.journal.sequence ? read.records[root.journal.sequence - 1]?.seal : p.hash;
  if (frontier !== root.journal.headHash || read.sequence < root.journal.sequence || read.sequence > root.journal.sequence + root.reservedRecords) fail("conflict");
  if (read.sequence === root.journal.sequence + root.reservedRecords && !read.projection.request(event.requestId)) fail("bound");
}
function checkPublicationRecord(p: Paths, record: PlacementRecord, opts: PlacementStorageOptions, known?: PlacementPublicationStored): void {
  if (!opts.publicationAttemptHash) return;
  const read = known ?? publicationRead(p, opts.publicationAttemptHash), root = read.bundle.root, index = record.sequence - root.journal.sequence - 1;
  if (record.kind === "release" || index < 0 || index >= root.reservedRecordBytes.length || line(record).length > PLACEMENT_PUBLICATION_RECORD_MAX_BYTES
    || line(record).length !== root.reservedRecordBytes[index]) fail("conflict");
}
export interface PlacementPublicationMetadataIO {
  names(): string[]; read(name: string): Buffer | undefined; journal(): PlacementJournalRead;
  reservedJournalNames(root: PlacementPublicationRoot): string[];
  publication(attemptHash: string): PlacementPublicationStored;
  /** #288: completed publications frozen by a checkpoint, by attempt; `publication()` resolves them through the same catalog. */
  archivedPublications(): string[];
  complete(name: string, bytes: Buffer, written: PlacementStoragePhase, synced: PlacementStoragePhase): boolean;
  check(): void;
}
function metadataIO(p: Paths, opts?: PlacementStorageOptions, required: readonly string[] = []): PlacementPublicationMetadataIO {
  const valid = (name: string) => { if (!publicationName(name)) fail("invalid"); return /-chunk-\d{5}\.json$/.test(name) ? PLACEMENT_JOURNAL_CHUNK_MAX_BYTES : PLACEMENT_JOURNAL_ROOT_MAX_BYTES; };
  return {
    names: () => [...inventory(p).files.keys()], read: name => readOwned(join(p.dir, name), valid(name)), journal: () => snapshot(p),
    reservedJournalNames: root => { const read = snapshot(p); return placementPublicationReservedJournalNames(root, read, read.chunks.map(c => c.size)); },
    publication: hash => { if (!hex(hash)) fail("invalid"); return publicationRead(p, hash); },
    archivedPublications: () => [...p.window.catalog.keys()].sort(),
    complete: (name, bytes, written, synced) => { const maximum = valid(name); if (!opts || !required.includes(name)) fail("invalid"); return complete(p, opts, join(p.dir, name), bytes, maximum, required, written, synced); },
    check: () => { if (opts) current(p, opts, required); else inventory(p); },
  };
}
/** A read-only metadata snapshot can be rechecked after asynchronous object verification. No writer fence or recovery is acquired. */
export function capturePlacementPublicationMetadata<T>(home: string, epochHash: string, work: (io: PlacementPublicationMetadataIO) => T): { value: T; assertCurrent(): void } {
  return protectedIO(() => {
    const p = paths(home, epochHash), before = inventory(p).token, value = work(metadataIO(p));
    const assertCurrent = () => protectedIO(() => { if (inventory(p).token !== before) fail("changed"); });
    assertCurrent(); return { value, assertCurrent };
  });
}
export function readPlacementPublicationMetadata<T>(home: string, epochHash: string, work: (io: PlacementPublicationMetadataIO) => T): T {
  return capturePlacementPublicationMetadata(home, epochHash, work).value;
}
export interface PlacementDecisionCandidate { root: PlacementPublicationRoot; facts: readonly PlacementPublicationFact[]; phase: PlacementPublicationStored["phase"]; pending: boolean }
/** Windows are newest first; the loader reads only roots and phase facts, never chunks. */
export async function latestDecisionOwners(windows: readonly (readonly string[])[], beforeSequence: number, targets: readonly PlacementRealm[], load: (attempt: string) => PlacementDecisionCandidate, pause: CooperativeYield = cooperativeYield()): Promise<PlacementDecisionOwner[]> {
  const targetKey = canonicalJSON(targets.map(realm => canonicalJSON(realm)).sort());
  for (const attempts of windows) {
    let latest: PlacementDecisionCandidate | undefined, sequence = -1, ambiguous = false;
    for (const attempt of attempts) {
      await pause();
      const candidate = load(attempt), root = candidate.root, completed = candidate.facts.find(fact => fact.phase === "completed");
      if (candidate.phase !== "completed" || candidate.pending || !completed || completed.outcome !== "committed" || completed.journal.sequence > beforeSequence || root.journal.sequence >= beforeSequence || root.schema !== PLACEMENT_PUBLICATION_PLAN_V2_SCHEMA
        || canonicalJSON(root.targets.map(target => canonicalJSON(target.realm)).sort()) !== targetKey) continue;
      if (completed.journal.sequence > sequence) { latest = candidate; sequence = completed.journal.sequence; ambiguous = false; }
      else if (completed.journal.sequence === sequence && latest?.root.seal !== root.seal) ambiguous = true;
    }
    if (ambiguous) return [];
    if (latest) return latest.root.chunks.flatMap(chunk => chunk.kind === "decisions" && typeof chunk.bucket === "string" ? [{ bucket: chunk.bucket, hash: chunk.hash, count: chunk.count, bytes: chunk.bytes, ownerAttemptHash: chunk.ownerAttemptHash ?? latest!.root.seal }] : []);
  }
  return [];
}
/** Candidate discovery validates root and receipt only; staging re-verifies each chosen physical chunk. */
export async function placementDecisionOwners(home: string, epochHash: string, beforeSequence: number, targets: readonly PlacementRealm[]): Promise<PlacementDecisionOwner[]> {
  const p = protectedIO(() => paths(home, epochHash)), before = protectedIO(() => inventory(p).token), pause = cooperativeYield();
  const grouped = new Map<number, string[]>();
  for (const [attempt, entry] of p.window.catalog) { await pause(); const group = grouped.get(entry.window) ?? []; group.push(attempt); grouped.set(entry.window, group); }
  const live = protectedIO(() => [...inventory(p).files.keys()].flatMap(name => /^publication-([a-f0-9]{64})-root\.json$/.exec(name)?.[1] ?? []));
  grouped.set(p.window.window, live);
  const epoch = protectedIO(() => decode(readOwned(join(p.epochDir, "epoch.json"), PLACEMENT_JOURNAL_ROOT_MAX_BYTES), validatePlacementEpoch));
  const result = await latestDecisionOwners([...grouped].sort(([a], [b]) => b - a).map(([, attempts]) => attempts), beforeSequence, targets, attempt => protectedIO(() => {
    const archived = p.window.catalog.get(attempt), dir = archived?.dir ?? p.dir, stem = `publication-${attempt}-`, bytes = readOwned(join(dir, stem + "root.json"), PLACEMENT_JOURNAL_ROOT_MAX_BYTES);
    if (archived) { const member = archived.members.find(value => value.name === stem + "root.json"); if (!member || !bytes || member.size !== bytes.length || member.sha256 !== digest(bytes)) fail("corrupt"); }
    const root = decode(bytes, validatePlacementPublicationRoot);
    if (root.seal !== attempt || root.epochHash !== epochHash || root.generation !== epoch.generation || root.homeHash !== epoch.homeHash) fail("corrupt");
    return { root, ...publicationFacts(dir, stem, root, archived?.members) };
  }), pause);
  protectedIO(() => { if (inventory(p).token !== before) fail("changed"); });
  return result;
}
function assertPublicationActive(p: Paths): void {
  const epoch = decode(readOwned(join(p.epochDir, "epoch.json"), PLACEMENT_JOURNAL_ROOT_MAX_BYTES), validatePlacementEpoch);
  const profile = decode(readOwned(join(p.home, "profile.json"), PLACEMENT_JOURNAL_ROOT_MAX_BYTES), validatePlacementProfile);
  decode(readOwned(join(p.home, "shards.json"), PLACEMENT_JOURNAL_ROOT_MAX_BYTES), value => validatePlacementShards(value, profile));
  const fence = decode(readOwned(join(p.root, "active.json"), PLACEMENT_JOURNAL_ROOT_MAX_BYTES), validatePlacementActiveFence);
  if (profile.generation !== epoch.generation || profile.placementHead !== p.hash || fence.epochHash !== p.hash || fence.generation !== epoch.generation || fence.homeHash !== epoch.homeHash) fail("changed");
}
export function withPlacementPublicationMetadata<T>(home: string, epochHash: string, opts: PlacementStorageOptions, required: readonly string[], work: (io: PlacementPublicationMetadataIO) => T): T {
  if (required.some(name => !publicationName(name) && !/^records-\d{5}\.jsonl$/.test(name) && name !== "append-intent.json")) fail("invalid");
  const p = paths(home, epochHash), guarded = { ...opts, assertCurrent() { opts.assertCurrent(); assertPublicationActive(p); } };
  const attempts = new Set(required.filter(publicationName).map(name => name.slice(12, 76)));
  if (attempts.size > 1) fail("invalid");
  return writer(home, epochHash, guarded, p => { current(p, guarded, required); return work(metadataIO(p, guarded, required)); }, [...attempts][0], required);
}


/** A fingerprint is useful only while this exact kernel-backed mutation handle remains live. */
const publicationDurability = new WeakMap<MutationHandle, Map<string, string>>();
function publicationGroupToken(p: Paths, hash: string): string {
  const found = inventory(p), dir = state(p.dir, true)!;
  return canonicalJSON({ dir: [String(dir.dev), String(dir.ino)], files: [...found.files].filter(([name]) => name.startsWith(`publication-${hash}-`))
    .map(([name, s]) => [name, String(s.dev), String(s.ino), String(s.size), String(s.mtimeNs), String(s.ctimeNs), String(s.mode)]) });
}
function reestablishPublicationDurability(p: Paths, opts: PlacementStorageOptions, incompleteAttempt?: string): void {
  const groups = new Set([...inventory(p).files.keys()].filter(publicationName).map(name => name.slice(12, 76)));
  if (!groups.size) return;
  let cache = publicationDurability.get(opts.mutation);
  if (!cache) { cache = new Map(); publicationDurability.set(opts.mutation, cache); }
  for (const hash of groups) {
    const token = publicationGroupToken(p, hash); if (cache.get(hash) === token) continue;
    let read: PlacementPublicationStored;
    try { read = publicationRead(p, hash); }
    catch (error) {
      // Only an exact preparer may finish its own unacknowledged root/chunk prefixes. Ordinary journal
      // writers and explicit durability recovery refuse them, never treating them as a free reservation.
      if (hash === incompleteAttempt && knownError(error) && error.code === "pending") { cache.delete(hash); continue; }
      throw error;
    }
    const partial = read.pendingPhase ? `publication-${hash}-${read.pendingPhase === "artifact-built" ? "artifact" : read.pendingPhase === "publication-intent" ? "intent" : "receipt"}.json` : undefined;
    for (const name of publicationFileNames(read.bundle.root)) {
      if (name === partial) continue; // A known incomplete fact has no acknowledgement until exact prefix completion.
      current(p, opts); const file = join(p.dir, name), before = state(file)!;
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const opened = fstatSync(fd, { bigint: true }); owned(opened);
        if (!same(opened, before) || !same(opened, state(file)!)) fail("changed");
        current(p, opts); if (!same(opened, fstatSync(fd, { bigint: true })) || !same(opened, state(file)!)) fail("changed");
        fsyncSync(fd);
        if (!same(opened, state(file)!)) fail("changed"); opts.phase?.("publication-durability-file-fsync");
      } finally { closeSync(fd); }
    }
    syncDirectory(p, opts, p.dir, []); opts.phase?.("publication-durability-dir-fsync"); current(p, opts);
    if (publicationGroupToken(p, hash) !== token) fail("changed"); cache.set(hash, token);
  }
}
/** Fresh-owner barrier before transport effects or use of a terminal receipt to free journal capacity.
 * Complete canonical bytes left by a dead owner are not a substitute for this fsync acknowledgement. */
export function ensurePlacementPublicationDurability(home: string, epochHash: string, opts: PlacementStorageOptions): void {
  protectedIO(() => {
    const p = paths(home, epochHash), guarded = { ...opts, assertCurrent() { opts.assertCurrent(); assertPublicationActive(p); } };
    writer(home, epochHash, guarded, () => undefined);
  });
}

function placementAppendRequired(p: Paths, event: PlacementEvent, expectedHead: string, opts: PlacementStorageOptions): string[] {
  const read = snapshot(p); checkPublicationAppend(p, read, event, opts);
  if (read.intent) {
    const pending = read.intent; checkPublicationRecord(p, pending.record, opts);
    if (pending.record.previousHash !== expectedHead || !sameEvent(pending.record, event)) fail("pending");
    if (read.projection.headHash !== pending.record.seal) read.projection.apply(pending.record);
    return ["append-intent.json", pending.chunk];
  }
  const existing = read.projection.request(event.requestId);
  if (existing) {
    if (!sameEvent(existing, event) || existing.previousHash !== expectedHead || read.headHash !== existing.seal) fail("conflict");
    return [];
  }
  if (read.headHash !== expectedHead) fail("conflict");
  const record = createPlacementRecord(p.hash, read.sequence + 1, expectedHead, event), bytes = line(record);
  checkPublicationRecord(p, record, opts); read.projection.apply(record);
  if (bytes.length > PLACEMENT_JOURNAL_CHUNK_MAX_BYTES) fail("bound");
  const prior = read.chunks.at(-1), reuse = prior !== undefined && prior.size + bytes.length <= PLACEMENT_JOURNAL_CHUNK_MAX_BYTES;
  const chunk = reuse ? prior.name : `records-${String(read.chunks.length).padStart(5, "0")}.jsonl`;
  const transaction: Intent = { schema: "agent-mem.sync-placement-append-intent/v1", epochHash: p.hash, record, chunk, prefixBytes: reuse ? prior.size : 0,
    prefixHash: reuse ? prior.hash : digest(Buffer.alloc(0)), lineHash: digest(bytes) };
  const expected = line(transaction), saved = readOwned(join(p.dir, "append-intent.json"), PLACEMENT_JOURNAL_ROOT_MAX_BYTES);
  if (expected.length > PLACEMENT_JOURNAL_ROOT_MAX_BYTES) fail("bound");
  if (saved && (saved.length > expected.length || !expected.subarray(0, saved.length).equals(saved))) fail("conflict");
  return ["append-intent.json", chunk];
}
