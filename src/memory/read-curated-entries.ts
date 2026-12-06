// SQLITE_OPEN_URI explicitly: Bun's `{ readonly: true }` omits it, and a Linux SQLite built without SQLITE_USE_URI would read the URI as a file name.
import { constants as sqlite, Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, isAbsolute } from "node:path";
import { realPath } from "./platform.ts";
import { assertFormatFloor, formatsPath } from "./formats.ts";
import { INDEX_VERSION, indexFileName } from "./index-file.ts";
import { aliasLogPath, aliasedKeys, resolveAlias } from "./aliases.ts";
import { lifecyclePath } from "./lifecycle-log.ts";
import { checkedEntry, inspectLegacySnapshot, legacyHead, SegmentReadBudgetError, SegmentReader, type LegacyCheckpoint, type LegacySegmentInspector } from "./bridge.ts";
import { readShardLegacySnapshot } from "./shard-bridge.ts";
import { readPublicPruneView } from "./public-prune-view.ts";
import { lifecycleResolver } from "./lifecycle.ts";
import { bindHostPolicyFloor } from "./host-policy-floor.ts";
import type { MemoryPolicy } from "./policy.ts";
import { assertNoPendingPurge } from "./purge-intent.ts";
import { canonicalJSON, legacyProfileMarkerShape, readProfileJSON, readSelector, resolveProfile, validGeneration, type BoundProfile } from "./generation.ts";
import { readShardDescriptor, readShardedSelection, resolveShardProfile, SHARDED_SCHEMA, SHARDED_V2_SCHEMA, shardDir, shardKeyHash, userShardDir } from "./shard.ts";
import { DEFAULT_TTL_MS, PROMOTED_KINDS, UNSETTLED_MS, projectedPromotedNote, type NoteEntry, type View } from "./store.ts";
import { foldLiveState } from "./live-state.ts";

/**
 * #680: a read-only curated lookup by id for read-only hosts (vault-mem `evidence --cross-store`). It opens nothing writable: no mkdir, chmod,
 * schema write, reader lease, machine id, index refresh or rebuild. Each index is opened `readonly`, or `immutable=1` only when no WAL frames
 * are pending; an index that is absent, of another version or behind its logs makes the answer `incomplete` instead of being rebuilt.
 * Liveness is the store's own fold (`foldLiveState`), so a returned view is what `MemoryStore.get` shows; a policy-declined id is simply absent.
 */
export interface ReadCuratedEntriesOptions { policy: MemoryPolicy; includeArchived?: boolean; maxRows?: number }
export interface ReadCuratedEntriesResult { entries: Map<string, View>; incomplete: boolean }

export const READ_CURATED_MAX_IDS = 256;
const MAX_SHARDS = 64;

// ponytail: each of at most 64 sources may spend 16 MiB on full prefix proofs plus tail scanning. The 256 MiB copy cap is shared by the call.
// To avoid rescanning history within a source, adopt a verified offset and a tail check with append-only integrity evidence.
const FRESHNESS_HASH_BYTES = 16 * 1024 * 1024;
const FRESHNESS_TAIL_CHUNK = 65536;
/** Test seam (#692): bytes left in the last source's proof budget. */
let freshnessLeft: ((bytes: number) => void) | undefined;
export function setReadCuratedFreshnessHook(hook: ((bytes: number) => void) | undefined): void { freshnessLeft = hook; }
/** #684: bytes (main file plus `-wal`) one index may copy to read pending WAL frames, and the total one call may copy. */
export const READ_CURATED_COPY_MAX_BYTES = 128 * 1024 * 1024;
export const READ_CURATED_COPY_CALL_MAX_BYTES = 256 * 1024 * 1024;

interface Source { dir: string; key?: string; generation: boolean; foreign: boolean; /** Shared-v1 holds every project in one store: rows are filtered by their project's lifecycle. */ admits?: (project: string) => boolean }

export async function readCuratedEntries(base: string, ids: readonly string[], options: ReadCuratedEntriesOptions): Promise<ReadCuratedEntriesResult> {
  if (!options || typeof options.policy?.screen !== "function") throw new Error(/* refusal-by-design: operator-knowledge a host programming error, fixed in the calling code */ "readCuratedEntries needs a policy");
  const maxRows = options.maxRows ?? READ_CURATED_MAX_IDS;
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > READ_CURATED_MAX_IDS) throw new Error(/* refusal-by-design: operator-knowledge a host programming error, fixed in the calling code */ `maxRows must be 1..${READ_CURATED_MAX_IDS}`);
  if (!Array.isArray(ids) || ids.length > READ_CURATED_MAX_IDS) throw new Error(/* refusal-by-design: operator-knowledge a host programming error, fixed in the calling code */ `at most ${READ_CURATED_MAX_IDS} ids`);
  const wanted = [...new Set(ids.map(id => typeof id === "string" ? id.replace(/^mem:/, "") : "").filter(id => /^[A-Za-z0-9_-]{1,128}$/.test(id)))].slice(0, maxRows);
  const entries = new Map<string, View>();
  let incomplete = wanted.length < new Set(ids).size && ids.length > maxRows;
  // Gates first: a purge barrier or a curated format floor refuses before any store file is opened.
  assertNoPendingPurge(base);
  assertFormatFloor(base, "curated");
  const policy = bindHostPolicyFloor(base, options.policy);
  if (!wanted.length) return { entries, incomplete };
  const sources = curatedSources(base, options.includeArchived === true);
  if (sources.incomplete) incomplete = true;
  const budget = { bytes: FRESHNESS_HASH_BYTES, copyBytes: READ_CURATED_COPY_CALL_MAX_BYTES, home: realHome(base) };
  const found = new Map<string, View>();
  for (const source of sources.list) {
    const missing = wanted.filter(id => !found.has(id));
    if (!missing.length) break;
    budget.bytes = FRESHNESS_HASH_BYTES;
    const read = readSource(source, missing, budget);
    if (read === undefined) { incomplete = true; continue; }
    for (const view of read) if (!found.has(view.id)) found.set(view.id, view);
  }
  freshnessLeft?.(budget.bytes);
  for (const id of wanted) {
    const view = found.get(id);
    // Screened exactly as returned; a declined view is absent, indistinguishable from a missing one.
    if (view && await policy.screen(view)) entries.set(id, view);
  }
  policy.assertCurrent();
  return { entries, incomplete };
}

/** The curated stores of a home, in lookup order, from read-only metadata only. */
function curatedSources(base: string, includeArchived: boolean): { list: Source[]; incomplete: boolean } {
  if (!existsSync(join(base, "shards.json"))) {
    // Shared-v1 (or a generation profile in the home itself): one store.
    const selected = readSelector(base).selector;
    if (selected?.kind === "generation" && selected.generation) {
      const state = lifecycleResolver(base);
      const admits = (project: string) => { const lifecycle = state(project); return lifecycle === "active" || lifecycle === "archived" && includeArchived; };
      return { list: [{ dir: join(base, "generations", selected.generation), generation: true, foreign: false, admits }], incomplete: false };
    }
    if (!existsSync(join(base, "log")) && !existsSync(join(base, "local"))) return { list: [], incomplete: false };
    const state = lifecycleResolver(base);
    const admits = (project: string) => { const lifecycle = state(project); return lifecycle === "active" || lifecycle === "archived" && includeArchived; };
    return { list: [{ dir: base, generation: false, foreign: false, admits }], incomplete: false };
  }
  readShardedSelection(base);
  const state = lifecycleResolver(base), list: Source[] = [];
  let incomplete = false;
  const userDir = userShardDir(base);
  if (existsSync(join(userDir, "generation.json"))) {
    try { const profile = resolveShardProfile(base, { user: true }); list.push({ dir: userDir, generation: true, foreign: !!profile.foreignPruneFormat }); } catch { incomplete = true; }
  }
  let hashes: string[] = [];
  try { hashes = readdirSync(join(base, "projects"), { withFileTypes: true }).filter(e => e.isDirectory() && /^[0-9a-f]{16}$/.test(e.name)).map(e => e.name).sort(); } catch { /* no shards */ }
  for (const hash of hashes) {
    const descriptor = readShardDescriptor(base, hash);
    if (!descriptor || shardKeyHash(descriptor.key) !== hash) continue;
    const lifecycle = state(descriptor.key);
    if (lifecycle === "forgotten" || lifecycle === "archived" && !includeArchived) continue;
    const dir = shardDir(base, descriptor.key);
    if (!existsSync(join(dir, "generation.json"))) continue; // capture-only: no curated store
    if (list.length >= MAX_SHARDS) { incomplete = true; break; }
    try { const profile = resolveShardProfile(base, { project: descriptor.key }); list.push({ dir, key: descriptor.key, generation: true, foreign: !!profile.foreignPruneFormat }); }
    catch { incomplete = true; }
  }
  return { list, incomplete };
}

type FreshnessEstimate =
  | { status: "ok"; requiredBytes: number; limitBytes: number }
  | { status: "unavailable"; limitBytes: number };

/** Doctor's conservative largest-source bound. Selection hints and file sizes only: no content hashes, locks or database opens. */
export function estimateCuratedFreshness(base: string): FreshnessEstimate {
  const limitBytes = FRESHNESS_HASH_BYTES;
  const unavailable = { status: "unavailable", limitBytes } as const;
  try {
    const split = readProfileJSON(join(base, "shards.json")) as { schema?: string; phase?: string; generation?: string } | undefined;
    const sources: string[] = [];
    if (split !== undefined) {
      if (!split || ![SHARDED_SCHEMA, SHARDED_V2_SCHEMA, "agent-mem.shards/v3"].includes(split.schema ?? "")
        || split.phase !== "active" || !validGeneration(split.generation)) return unavailable;
      const projects = join(base, "projects");
      // Include on-disk curated shards regardless of lifecycle. This is an upper bound, not a claim that the binding is readable.
      const root = lstatSync(projects, { throwIfNoEntry: false });
      if (root && !root.isDirectory()) return unavailable;
      const potential = [userShardDir(base), ...(root ? readdirSync(projects, { withFileTypes: true })
        .filter(entry => /^[a-f0-9]{16}$/.test(entry.name) && entry.isDirectory())
        .map(entry => join(projects, entry.name)) : [])];
      for (const dir of potential) {
        const stat = lstatSync(dir, { throwIfNoEntry: false });
        if (!stat) continue;
        if (!stat.isDirectory()) return unavailable;
        const marker = lstatSync(join(dir, "generation.json"), { throwIfNoEntry: false });
        if (!marker) continue;
        if (!marker.isFile() || sources.length === MAX_SHARDS) return unavailable;
        sources.push(dir);
      }
    } else {
      const selector = readProfileJSON(join(base, "profile.json"));
      if (!legacyProfileMarkerShape(selector)) return unavailable;
      if (selector?.kind === "generation") {
        if (!lstatSync(join(base, "generations"), { throwIfNoEntry: false })?.isDirectory()) return unavailable;
        sources.push(join(base, "generations", selector.generation!));
      } else sources.push(base);
    }
    let requiredBytes = 0;
    for (const dir of sources) {
      const source = lstatSync(dir, { throwIfNoEntry: false });
      if (!source && dir === base) continue;
      if (!source?.isDirectory()) return unavailable;
      let bytes = 0;
      for (const folder of ["log", "local"]) {
        const path = join(dir, folder), stat = lstatSync(path, { throwIfNoEntry: false });
        if (!stat) continue;
        if (!stat.isDirectory()) return unavailable;
        for (const name of readdirSync(path)) {
          if (!name.endsWith(".jsonl")) continue;
          const segment = lstatSync(join(path, name));
          if (!segment.isFile() || !Number.isSafeInteger(segment.size)) return unavailable;
          // The backward scan and the verified prefix overlap by at most one chunk, even with a partial tail.
          bytes += segment.size + Math.min(segment.size, FRESHNESS_TAIL_CHUNK);
          if (!Number.isSafeInteger(bytes)) return unavailable;
        }
      }
      requiredBytes = Math.max(requiredBytes, bytes);
    }
    return { status: "ok", requiredBytes, limitBytes };
  } catch { return unavailable; }
}

/**
 * A handle on an existing index that writes nothing, or undefined. Even a `readonly` connection to a WAL database writes its `-shm` index, so the
 * only zero-write form is `immutable=1`, and that is sound only while no WAL frames are pending. With frames pending the index cannot be read
 * without a write, so the caller reports `incomplete` (#680 measured exactly that `-shm` change).
 */
function openIndex(file: string): Database | undefined {
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
  const wal = lstatSync(`${file}-wal`, { throwIfNoEntry: false });
  if (wal && !(wal.isFile() && wal.size === 0)) return undefined;
  let db: Database | undefined;
  try {
    db = new Database(`file:${encodeURI(file).replace(/\?/g, "%3F").replace(/#/g, "%23")}?immutable=1`, sqlite.SQLITE_OPEN_READONLY | sqlite.SQLITE_OPEN_URI);
    db.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return db;
  } catch { try { db?.close(); } catch { /* nothing to close */ } return undefined; }
}

const segmentFiles = (dir: string): string[] => ["log", "local"].flatMap(folder => {
  try { return readdirSync(join(dir, folder)).filter(name => name.endsWith(".jsonl")).sort().map(name => `${folder}/${name}`); } catch { return []; }
});

/** The sha256 of a file's first `length` bytes, read through one non-following descriptor; undefined when it cannot be proved within budget. */
function prefixHash(file: string, length: number, budget: { bytes: number; limited?: boolean }): string | undefined {
  if (length > budget.bytes) { budget.limited = true; return undefined; }
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { return undefined; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < length) return undefined;
    const bytes = Buffer.alloc(length); let at = 0;
    while (at < length) { const n = readSync(fd, bytes, at, length - at, at); if (n <= 0) return undefined; at += n; }
    budget.bytes -= length;
    return createHash("sha256").update(bytes).digest("hex");
  } finally { closeSync(fd); }
}
/**
 * The complete-line length of a segment now; a trailing partial line is not yet indexable, so it does not make the index stale.
 * #692: every backward step is charged (bytes actually read) to the freshness budget that prefix hashing also draws from; when the next step
 * would exceed what is left, nothing more is read and the length is unknown, so the caller reports the store stale.
 */
function completeLength(file: string, budget: { bytes: number; limited?: boolean }): number | undefined {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    if (stat.size === 0) return 0;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      // Scan back for the last newline in bounded steps.
      const chunk = Buffer.alloc(FRESHNESS_TAIL_CHUNK);
      for (let end = stat.size; end > 0;) {
        const start = Math.max(0, end - chunk.length);
        if (end - start > budget.bytes) { budget.limited = true; return undefined; }
        const n = readSync(fd, chunk, 0, end - start, start);
        budget.bytes -= n;
        if (n <= 0) return undefined;
        const at = chunk.subarray(0, n).lastIndexOf(10);
        if (at >= 0) return start + at + 1;
        end = start;
      }
      return 0;
    } finally { closeSync(fd); }
  } catch { return undefined; }
}

/**
 * Proves the index holds every complete line of the store's own segments, without reading the segments into it: the version, each segment's
 * recorded offset equal to its complete length, and the recorded prefix hash equal to the bytes on disk. Any doubt means stale.
 */
function indexFresh(db: Database, source: Source, budget: { bytes: number; limited?: boolean }): boolean {
  try {
    if ((db.query("PRAGMA user_version").get() as { user_version: number }).user_version !== INDEX_VERSION) return false;
    const files = segmentFiles(source.dir);
    const recorded = source.generation
      ? db.query("SELECT path AS file, offset, hash FROM generation_segments WHERE source = 'generation'").all() as { file: string; offset: number; hash: string | null }[]
      : db.query("SELECT s.file, s.offset, h.hash FROM segments s LEFT JOIN heads h ON h.file = s.file").all() as { file: string; offset: number; hash: string | null }[];
    const byFile = new Map(recorded.map(row => [row.file, row]));
    if (recorded.some(row => !files.includes(row.file))) return false;
    for (const file of files) {
      const length = completeLength(join(source.dir, file), budget);
      if (length === undefined) return false;
      const row = byFile.get(file);
      if (!row) { if (length > 0) return false; continue; }
      if (row.offset !== length) return false;
      if (length > 0 && (row.hash === null || prefixHash(join(source.dir, file), length, budget) !== row.hash)) return false;
    }
    // Imported (legacy) sources of a generation shard: their checkpoints must still cover the sealed migration inputs.
    if (source.generation) {
      const sealed = readProfileJSON(join(source.dir, "migration-sources.json")) as { sources?: { source?: string; path?: string; offset?: number; hash?: string }[] } | undefined;
      const imported = new Map((db.query("SELECT source, path, offset, hash FROM generation_segments WHERE source != 'generation'").all() as { source: string; path: string; offset: number; hash: string }[])
        .map(row => [`${row.source}:${row.path}`, row]));
      for (const input of sealed?.sources ?? []) {
        const row = imported.get(`${input.source}:${input.path}`);
        if (!row || typeof input.offset !== "number" || row.offset < input.offset) return false;
      }
    }
    return true;
  } catch { return false; }
}

/** The identity of the index and its WAL: `immutable=1` takes no lock, so a read is trusted only when this is the same before and after it. */
function indexStamp(file: string): string {
  const stamp = (path: string) => { const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false }); return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(":") : "absent"; };
  return `${stamp(file)}|${stamp(`${file}-wal`)}`;
}
/** Test seam (#680 review): runs between the read and its recheck, so a test can write in the gap. */
let afterRead: ((file: string) => void) | undefined;
export function setReadCuratedAfterReadHook(hook: ((file: string) => void) | undefined): void { afterRead = hook; }

interface Budget { bytes: number; copyBytes: number; home: string | undefined }
const realHome = (base: string): string | undefined => { try { return realPath(base); } catch { return undefined; } };

function readSource(source: Source, ids: readonly string[], budget: Budget): View[] | undefined {
  const file = join(source.dir, indexFileName(source.foreign));
  const pending = lstatSync(`${file}-wal`, { throwIfNoEntry: false });
  if (pending && pending.size > 0) return readViaPrivateCopy(file, source, ids, budget);
  const before = indexStamp(file);
  const db = openIndex(file);
  if (!db) return undefined;
  let views: View[] | undefined;
  try {
    if (!indexFresh(db, source, budget)) return undefined;
    views = readViews(db, source, ids);
  } catch { return undefined; }
  finally { db.close(); }
  afterRead?.(file);
  // Without locking, a writer that started meanwhile may have checkpointed into the main file: any change to it or its WAL drops this read.
  const wal = lstatSync(`${file}-wal`, { throwIfNoEntry: false });
  if (wal && wal.size > 0 || indexStamp(file) !== before) return undefined;
  return views;
}

/** A source file fit to copy: a regular, single-link, private file of this process's user. */
function privateSource(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return !!stat && stat.isFile() && stat.nlink === 1 && (stat.mode & 0o077) === 0 && (process.getuid === undefined || stat.uid === process.getuid());
}

/** Copies `size` bytes of `from` (opened O_NOFOLLOW, the inode that was checked) into a new private file `to`; false on any doubt. */
function copyBounded(from: string, to: string, size: number): boolean {
  let source: number | undefined, target: number | undefined;
  try {
    const checked = lstatSync(from);
    source = openSync(from, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = fstatSync(source);
    if (!opened.isFile() || opened.dev !== checked.dev || opened.ino !== checked.ino || opened.size !== size) return false;
    target = openSync(to, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const chunk = Buffer.alloc(1024 * 1024);
    for (let at = 0; at < size;) {
      const n = readSync(source, chunk, 0, Math.min(chunk.length, size - at), at);
      if (n <= 0) return false;
      for (let done = 0; done < n;) done += writeSync(target, chunk, done, n - done, at + done);
      at += n;
    }
    return true;
  } catch { return false; }
  finally { for (const fd of [source, target]) if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ } }
}

/** Test seam (#684): runs after both source files are copied and before the post-copy stamp, so a test can change a source in the gap. */
let afterCopy: ((file: string, copyDir: string) => void) | undefined;
export function setReadCuratedAfterCopyHook(hook: ((file: string, copyDir: string) => void) | undefined): void { afterCopy = hook; }

/**
 * #684: pending WAL frames cannot be read in place without writing `-shm`, so the index and its WAL are copied into a fresh private directory
 * outside the memory home and read there, read-only. The copy is bounded, its sources must be private single-link regular files, and the source
 * stamp is taken once before both copies (WAL first, then main, so a checkpoint during the copy always changes a stamp) and compared after both
 * copies and again after the read. The directory is removed on every path; a failed removal makes this store incomplete.
 */
function readViaPrivateCopy(file: string, source: Source, ids: readonly string[], budget: Budget): View[] | undefined {
  if (budget.home === undefined || existsSync(`${file}-journal`) || !privateSource(file) || !privateSource(`${file}-wal`)) return undefined;
  const mainSize = lstatSync(file).size, walSize = lstatSync(`${file}-wal`).size, total = mainSize + walSize;
  if (total > READ_CURATED_COPY_MAX_BYTES || total > budget.copyBytes) return undefined;
  budget.copyBytes -= total;
  let dir: string | undefined, db: Database | undefined, views: View[] | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), "amem-read-"));
    chmodSync(dir, 0o700);
    const rel = relative(budget.home, realPath(dir));
    if (rel === "" || !rel.startsWith("..") && !isAbsolute(rel)) return undefined; // never inside the memory home
    const before = indexStamp(file);
    const copy = join(dir, "index.db");
    if (!copyBounded(`${file}-wal`, `${copy}-wal`, walSize) || !copyBounded(file, copy, mainSize)) return undefined;
    afterCopy?.(file, dir);
    if (indexStamp(file) !== before) return undefined;
    // Read-only on the private copy: SQLite replays its WAL and keeps its -shm there, never in the home.
    db = new Database(copy, sqlite.SQLITE_OPEN_READONLY);
    let read: View[] | undefined;
    if (indexFresh(db, source, budget)) read = readViews(db, source, ids);
    db.close(); db = undefined;
    if (read === undefined) return undefined;
    afterRead?.(file);
    if (indexStamp(file) !== before) return undefined;
    views = read;
  } catch { return undefined; }
  finally {
    try { db?.close(); } catch { /* preserve the read result */ }
    if (dir !== undefined) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* checked below */ }
      // ponytail: a SIGKILL between mkdtemp and here leaves a private 0700 amem-read-* directory in tmpdir; upgrade: sweep stale ones per call.
      if (existsSync(dir)) views = undefined;
    }
  }
  return views;
}

function readViews(db: Database, source: Source, ids: readonly string[]): View[] {
    // One read transaction: metadata, ops and bodies describe one snapshot.
    return db.transaction(() => {
      const rows = db.query("SELECT id, at, tier, kind, task, expires, supersedes, promoted_from FROM entries").all() as Record<string, string | null>[];
      const ops = db.query("SELECT id, op, at, target, by FROM ops ORDER BY at, id").all() as { id: string; op: string; at: string; target: string; by: string | null }[];
      const pruned = source.generation ? new Set((db.query("SELECT id FROM generation_targets").all() as { id: string }[]).map(row => row.id)) : undefined;
      const realms = source.generation ? new Map((db.query("SELECT id, own, legacy FROM generation_rows").all() as { id: string; own: number; legacy: number }[]).map(row => [row.id, row])) : undefined;
      const now = Date.now();
      const state = foldLiveState({ now, ttl: DEFAULT_TTL_MS, unsettledMs: UNSETTLED_MS, promotedKinds: PROMOTED_KINDS, rows, ops, realms, pruned });
      const bodies = db.query("SELECT * FROM entries WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify(ids)) as Record<string, string | null>[];
      const out: View[] = [];
      for (const r of bodies) {
        const id = r.id!;
        if (pruned?.has(id) || state.forgotten.has(id) || (r.promoted_from && state.forgotten.has(r.promoted_from)) || state.promoted.has(id)) continue;
        if (state.superseded.has(id)) continue;
        if (source.admits && r.scope !== "shared" && !source.admits(r.project!)) continue;
        const expiresAt = state.expiry(r);
        if (expiresAt !== null && Date.parse(expiresAt) <= now) continue;
        out.push({ id, at: r.at!, machine: r.machine!, project: r.project!, scope: r.scope as View["scope"], tier: (state.demoted.has(id) ? "short" : r.tier) as View["tier"], kind: r.kind as View["kind"], peer: r.peer!,
          title: r.title ?? null, text: r.text!, task: r.task ?? null, about: JSON.parse(r.about!), source: r.source!, supersededBy: null, supersedes: state.supersedes.get(id) ?? [],
          promotedFrom: r.promoted_from ?? null, expiresAt, local: r.tier === "short" });
      }
      return out;
    }).deferred();
}

export type ProjectExportReason = "cold" | "stale" | "pending-wal" | "pending-prune" | "bounds" | "unprovable";
type ProjectCuratedNotes = { notes: NoteEntry[]; promotionSources: ReadonlyMap<string, NoteEntry>; incomplete: false }
  | { notes: []; incomplete: true; reason: ProjectExportReason };
type EntryMetadata = Record<string, string | null>;
type IndexedOp = { id: string; op: string; at: string; target: string; by: string | null };
type IndexedRealm = { id: string; own: number; legacy: number };
const PROJECT_EXPORT_MAX_ROWS = 20_000, PROJECT_EXPORT_MAX_FILES = 4096;
const PROJECT_EXPORT_MAX_BODY_BYTES = 16 * 1024 * 1024;
const unprovableExport = Symbol("unprovable project export");
const boundedExport = Symbol("project export bound exceeded");
const staleExport = Symbol("stale project export");

function exportStamp(file: string): string {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return "absent";
  if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) throw unprovableExport;
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function exportOwnFiles(dir: string, allowMissing = false): string[] {
  const reader = new SegmentReader(Infinity, { maxRows: PROJECT_EXPORT_MAX_FILES });
  return ["log", "local"].flatMap(folder => {
    const path = join(dir, folder);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat && allowMissing) return [path];
    if (!stat?.isDirectory()) throw unprovableExport;
    return [path, ...reader.listFiles(path).filter(name => name.endsWith(".jsonl")).map(name => join(path, name))];
  });
}

function verifyExportLegacy(db: Database, profile: BoundProfile, budget: { bytes: number; limited?: boolean }, pin: (file: string) => void): void {
  const rows = db.query("SELECT source,path,offset,hash,commit_id AS `commit` FROM generation_segments WHERE source != 'generation' LIMIT ?")
    .all(PROJECT_EXPORT_MAX_FILES + 1) as LegacyCheckpoint[];
  if (rows.length > PROJECT_EXPORT_MAX_FILES) throw boundedExport;
  const indexed = new Set(rows.map(row => row.source + ":" + row.path));
  for (const folder of [profile.legacyHome ?? profile.home, profile.legacyMainHome]) {
    if (folder) for (const name of ["log", "local", "machine.json"]) pin(join(folder, name));
  }
  const inspect: LegacySegmentInspector = (file, context, prior) => {
    pin(file);
    const offset = completeLength(file, budget);
    if (offset === undefined) throw budget.limited ? boundedExport : unprovableExport;
    if ((prior?.offset ?? 0) !== offset) throw staleExport;
    const hash = prefixHash(file, offset, budget);
    if (hash === undefined) throw budget.limited ? boundedExport : unprovableExport;
    if (prior && prior.hash !== hash) throw staleExport;
    indexed.delete(context.source + ":" + context.path);
    return { ...context, offset, hash, tailBytes: 0, bytes: Buffer.alloc(0) };
  };
  const options = { checkpoints: rows.map(({ commit, ...row }) => ({ ...row, ...(commit ? { commit } : {}) })), reader: new SegmentReader(Infinity, { maxSourceBytes: budget.bytes, maxRows: PROJECT_EXPORT_MAX_FILES }) };
  if (profile.sharded) readShardLegacySnapshot(profile, options, inspect);
  else {
    const commit = legacyHead(profile.home, profile.generation!, budget.bytes, PROJECT_EXPORT_MAX_FILES);
    const recorded = (db.query("SELECT value FROM generation_state WHERE key='legacyCommit'").get() as { value: string } | null)?.value;
    if (commit !== recorded) throw staleExport;
    inspectLegacySnapshot(profile.home, { ...options, generation: profile.generation, commit }, inspect);
  }
  if (indexed.size) throw staleExport;
}

type ProjectCurrentViews = { views: View[]; incomplete: false } | { views: []; incomplete: true; reason: ProjectExportReason };
type ProjectSnapshot = ProjectCuratedNotes & { views: View[] };

export function readProjectCuratedNotes(base: string, key: string): ProjectCuratedNotes {
  const snapshot = readProjectSnapshot(base, key);
  return snapshot.incomplete ? { notes: [], incomplete: true, reason: snapshot.reason }
    : { notes: snapshot.notes, promotionSources: snapshot.promotionSources, incomplete: false };
}

export function readProjectCurrentViews(base: string, key: string, ids: readonly string[]): ProjectCurrentViews {
  const snapshot = readProjectSnapshot(base, key, ids);
  return snapshot.incomplete ? { views: [], incomplete: true, reason: snapshot.reason }
    : { views: snapshot.views, incomplete: false };
}

/** Certify a combined immutable project snapshot without opening a writable store or copying a WAL. */
function readProjectSnapshot(base: string, key: string, showIds?: readonly string[]): ProjectSnapshot {
  assertNoPendingPurge(base);
  assertFormatFloor(base, "curated");
  const incomplete = (reason: ProjectExportReason): ProjectSnapshot => ({ notes: [], views: [], incomplete: true, reason });
  try {
    const guards = new Map<string, string>();
    const pin = (file: string) => {
      const stamp = exportStamp(file), previous = guards.get(file);
      if (previous !== undefined && previous !== stamp) throw unprovableExport;
      guards.set(file, stamp);
    };
    for (const file of ["profile.json", "shards.json", "machine.json"]) pin(join(base, file));
    pin(formatsPath(base)); pin(aliasLogPath(base)); pin(lifecyclePath(base));
    const project = resolveAlias(base, key.trim()), stateOf = lifecycleResolver(base);
    if (!project || project.length > 400 || (showIds ? stateOf(project) !== "active" : stateOf(project) === "forgotten")) return incomplete("unprovable");
    const keys = [project, ...aliasedKeys(base, project)].filter(candidate => stateOf(candidate) !== "forgotten");
    if (keys.length > MAX_SHARDS) return incomplete("bounds");
    const resolveSources = (): BoundProfile[] => {
      if (!existsSync(join(base, "shards.json"))) {
        const profile = resolveProfile(base);
        return profile.kind === "generation" || showIds && existsSync(join(base, "machine.json")) ? [profile] : [];
      }
      readShardedSelection(base);
      const hasGeneration = (dir: string) => {
        if (existsSync(join(dir, "generation.json"))) return true;
        // A capture-only shard is normal. A missing generation marker beside curated artifacts is not.
        if (["generation-seal.json", "migration-sources.json", "log", "local"].some(name => existsSync(join(dir, name))))
          throw unprovableExport;
        return false;
      };
      return [
        ...keys.filter(candidate => hasGeneration(shardDir(base, candidate)))
          .map(candidate => resolveShardProfile(base, { project: candidate })),
        ...(hasGeneration(userShardDir(base)) ? [resolveShardProfile(base, { user: true })] : []),
      ];
    };
    const profiles = resolveSources();
    if (!profiles.length) return incomplete(existsSync(join(base, "machine.json")) ? "unprovable" : "cold");
    const ownFiles = profiles.map(profile => exportOwnFiles(profile.dir, profile.kind === "shared-v1"));
    const rows = new Map<string, EntryMetadata>(), ops = new Map<string, IndexedOp>(), realms = new Map<string, IndexedRealm>();
    const bodies = new Map<string, NoteEntry>(), selected = new Map<string, EntryMetadata>(), pruned = new Set<string>(), held = new Set<string>();
    const budget = { bytes: FRESHNESS_HASH_BYTES, limited: false };
    let bodyBytes = 0;
    const bounded = <T>(values: T[]): T[] => {
      if (values.length > PROJECT_EXPORT_MAX_ROWS) throw boundedExport;
      return values;
    };
    const put = <T>(map: Map<string, T>, id: string, value: T) => {
      const prior = map.get(id);
      if (prior !== undefined && canonicalJSON(prior) !== canonicalJSON(value)) throw unprovableExport;
      map.set(id, value);
      if (map.size > PROJECT_EXPORT_MAX_ROWS) throw boundedExport;
    };
    for (const [index, profile] of profiles.entries()) {
      const file = join(profile.dir, indexFileName(!!profile.foreignPruneFormat));
      for (const name of ["generation.json", "generation-seal.json", "migration-sources.json", "machine.json", "project.json"])
        pin(join(profile.dir, name));
      for (const path of [file, file + "-wal", file + "-journal", ...ownFiles[index]!]) pin(path);
      const prunePlans = join(profile.dir, "prune-plans");
      pin(prunePlans);
      if (existsSync(prunePlans)
        && new SegmentReader(Infinity, { maxRows: PROJECT_EXPORT_MAX_FILES }).listFiles(prunePlans).some(name => name.startsWith("pending-")))
        return incomplete("pending-prune");
      const wal = lstatSync(file + "-wal", { throwIfNoEntry: false });
      if (wal && !wal.isFile()) return incomplete("unprovable");
      if (wal?.size || existsSync(file + "-journal")) return incomplete("pending-wal");
      if (!lstatSync(file, { throwIfNoEntry: false })) return incomplete("stale");
      const db = openIndex(file);
      if (!db) return incomplete("unprovable");
      try {
        if (!indexFresh(db, { dir: profile.dir, generation: profile.kind === "generation", foreign: !!profile.foreignPruneFormat }, budget)) return incomplete(budget.limited ? "bounds" : "stale");
        if (profile.kind === "generation") verifyExportLegacy(db, profile, budget, pin);
        if (profile.foreignPruneFormat) {
          if (!profile.pruneInputSetHash || !profile.generation || !profile.sharded) return incomplete("unprovable");
          const view = readPublicPruneView(profile.home, profile.pruneInputSetHash, profile.generation);
          const expected = view.realms[profile.shardUser ? "user" : `project:${profile.shardKey}`];
          const applied = (db.query("SELECT value FROM generation_state WHERE key='foreignStamp'").get() as { value: string } | null)?.value;
          if (expected !== applied) return incomplete("stale");
        }
        const localRows = bounded(db.query("SELECT id, at, tier, kind, task, expires, supersedes, promoted_from FROM entries LIMIT ?")
          .all(PROJECT_EXPORT_MAX_ROWS + 1) as EntryMetadata[]);
        const localOps = bounded(db.query("SELECT id, op, at, target, by FROM ops LIMIT ?").all(PROJECT_EXPORT_MAX_ROWS + 1) as IndexedOp[]);
        const localRealms = new Map(profile.kind === "generation" ? bounded(db.query("SELECT id, own, legacy FROM generation_rows LIMIT ?")
          .all(PROJECT_EXPORT_MAX_ROWS + 1) as IndexedRealm[]).map(row => [row.id, row]) : []);
        for (const [id, realm] of localRealms) {
          const previous = realms.get(id);
          realms.set(id, { id, own: realm.own || previous?.own || 0, legacy: realm.legacy || previous?.legacy || 0 });
          if (realms.size > PROJECT_EXPORT_MAX_ROWS) return incomplete("bounds");
        }
        for (const row of localRows) put(rows, row.id!, row);
        for (const op of localOps) put(ops, op.id, op);
        if (profile.kind === "generation") for (const { id } of bounded(db.query("SELECT id FROM generation_targets LIMIT ?").all(PROJECT_EXPORT_MAX_ROWS + 1) as { id: string }[])) pruned.add(id);
        if (pruned.size > PROJECT_EXPORT_MAX_ROWS) return incomplete("bounds");
        const owns = (id: string) => profile.kind === "shared-v1" || localRealms.get(id)?.own === 1;
        const settled = new Set(localOps.filter(op => op.op === "settle" && owns(op.id)).map(op => op.target));
        if (showIds) {
          const matches = db.query(`SELECT * FROM entries WHERE id IN (SELECT value FROM json_each(?))
            AND (project IN (SELECT value FROM json_each(?)) OR scope = 'shared')`).all(JSON.stringify(showIds), JSON.stringify(keys)) as EntryMetadata[];
          for (const row of matches) {
            put(selected, row.id!, row);
            if (row.task && owns(row.id!) && settled.has(row.task)) held.add(row.id!);
          }
        } else for (const row of db.query("SELECT e.id, g.line FROM entries e LEFT JOIN generation_rows g ON e.id = g.id WHERE e.project IN (SELECT value FROM json_each(?))")
          .iterate(JSON.stringify(keys)) as Iterable<{ id: string; line: string | null }>) {
          if (typeof row.line !== "string") return incomplete("unprovable");
          if ((bodyBytes += Buffer.byteLength(row.line)) > PROJECT_EXPORT_MAX_BODY_BYTES) return incomplete("bounds");
          const note = checkedEntry(JSON.parse(row.line));
          if (note.op !== "note" || note.id !== row.id || canonicalJSON(note) !== row.line || !keys.includes(note.project)
            || ["entryId", "machineId", "contentHash", "incomplete"].some(field => Object.hasOwn(note, field))) return incomplete("unprovable");
          put(bodies, note.id, note);
          if (note.task && localRealms.get(note.id)?.own && settled.has(note.task)) held.add(note.id);
        }
      } finally { db.close(); }
      afterRead?.(file);
    }
    assertNoPendingPurge(base);
    assertFormatFloor(base, "curated");
    if (canonicalJSON(resolveSources()) !== canonicalJSON(profiles)
      || profiles.some((profile, index) => canonicalJSON(exportOwnFiles(profile.dir, profile.kind === "shared-v1")) !== canonicalJSON(ownFiles[index]))
      || [...guards].some(([file, stamp]) => exportStamp(file) !== stamp)) return incomplete("unprovable");
    const now = Date.now(), input = { now, ttl: DEFAULT_TTL_MS, unsettledMs: UNSETTLED_MS, promotedKinds: PROMOTED_KINDS,
      rows: [...rows.values()], ops: [...ops.values()].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)),
      ...(profiles[0]?.kind === "shared-v1" ? {} : { realms }), pruned };
    const live = (state: ReturnType<typeof foldLiveState>, row: EntryMetadata) => {
      const id = row.id!, expires = state.expiry(row);
      return !pruned.has(id) && !state.forgotten.has(id) && !(row.promoted_from && state.forgotten.has(row.promoted_from))
        && !state.promoted.has(id) && !state.superseded.has(id) && !(expires && Date.parse(expires) <= now);
    };
    const before = foldLiveState(input), promotionSources = new Map<string, NoteEntry>();
    if (showIds) {
      const views: View[] = [];
      for (const row of selected.values()) {
        const id = row.id!;
        if (!live(before, row)) continue;
        const expiresAt = before.expiry(row), tier = (before.demoted.has(id) ? "short" : row.tier) as View["tier"], kind = row.kind as View["kind"];
        // Do not return the held revision if an ordinary refreshing writer would replace it.
        if (held.has(id) && row.tier === "short" && tier === "short" && expiresAt === null && PROMOTED_KINDS.includes(kind)) continue;
        views.push({ id, at: row.at!, machine: row.machine!, project: keys.includes(row.project!) ? project : row.project!,
          scope: row.scope as View["scope"], tier, kind, peer: row.peer!, title: row.title ?? null, text: row.text!,
          task: row.task ?? null, about: JSON.parse(row.about!), source: row.source!, supersededBy: null,
          supersedes: before.supersedes.get(id) ?? [], promotedFrom: row.promoted_from ?? null, expiresAt, local: row.tier === "short" });
      }
      return { notes: [], views, promotionSources, incomplete: false };
    }
    for (const note of [...bodies.values()]) {
      const row = rows.get(note.id);
      if (!row) return incomplete("unprovable");
      if (!held.has(note.id) || row.tier !== "short" || before.demoted.has(note.id) || !PROMOTED_KINDS.includes(note.kind)
        || before.expiry(row) !== null || !live(before, row)) continue;
      const view: View = { ...note, source: note.source ?? "hub", title: note.title ?? null, task: note.task ?? null, supersededBy: null,
        supersedes: before.supersedes.get(note.id) ?? [], promotedFrom: note.promotedFrom ?? null, expiresAt: null, local: true };
      const projected = projectedPromotedNote(note, view, note.project);
      if (bodies.has(projected.id)) return incomplete("unprovable");
      bodies.set(projected.id, projected);
      promotionSources.set(projected.id, note);
      rows.set(projected.id, { id: projected.id, at: projected.at, tier: projected.tier, kind: projected.kind,
        task: projected.task ?? null, expires: null, supersedes: projected.supersedes ?? null, promoted_from: note.id });
      realms.set(projected.id, { id: projected.id, own: 1, legacy: 0 });
    }
    const after = promotionSources.size ? foldLiveState({ ...input, rows: [...rows.values()] }) : before;
    return { notes: [...bodies.values()].filter(note => live(after, rows.get(note.id)!))
      .sort((a, b) => a.id.localeCompare(b.id)), views: [], promotionSources, incomplete: false };
  } catch (error) {
    if (error === boundedExport || error instanceof SegmentReadBudgetError) return incomplete("bounds");
    return incomplete(error === staleExport ? "stale" : "unprovable");
  }
}
