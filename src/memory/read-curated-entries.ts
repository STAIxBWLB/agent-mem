// SQLITE_OPEN_URI explicitly: Bun's `{ readonly: true }` omits it, and a Linux SQLite built without SQLITE_USE_URI would read the URI as a file name.
import { constants as sqlite, Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, isAbsolute } from "node:path";
import { realPath } from "./platform.ts";
import { assertFormatFloor } from "./formats.ts";
import { INDEX_VERSION, indexFileName } from "./index-file.ts";
import { lifecycleResolver } from "./lifecycle.ts";
import type { MemoryPolicy } from "./policy.ts";
import { assertNoPendingPurge } from "./purge-intent.ts";
import { readProfileJSON, readSelector } from "./generation.ts";
import { readShardDescriptor, readShardedSelection, resolveShardProfile, shardDir, shardKeyHash, userShardDir } from "./shard.ts";
import { DEFAULT_TTL_MS, PROMOTED_KINDS, UNSETTLED_MS, type View } from "./store.ts";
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

/** Bytes one call may read to prove its indexes current: newline scans and prefix hashes share it (#692); beyond it a store counts as stale. */
const FRESHNESS_HASH_BYTES = 16 * 1024 * 1024;
/** Test seam (#692): the freshness bytes a call has left when it returns. */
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
  if (!wanted.length) return { entries, incomplete };
  const sources = curatedSources(base, options.includeArchived === true);
  if (sources.incomplete) incomplete = true;
  const budget = { bytes: FRESHNESS_HASH_BYTES, copyBytes: READ_CURATED_COPY_CALL_MAX_BYTES, home: realHome(base) };
  const found = new Map<string, View>();
  for (const source of sources.list) {
    const missing = wanted.filter(id => !found.has(id));
    if (!missing.length) break;
    const read = readSource(source, missing, budget);
    if (read === undefined) { incomplete = true; continue; }
    for (const view of read) if (!found.has(view.id)) found.set(view.id, view);
  }
  freshnessLeft?.(budget.bytes);
  for (const id of wanted) {
    const view = found.get(id);
    // Screened exactly as returned; a declined view is absent, indistinguishable from a missing one.
    if (view && await options.policy.screen(view)) entries.set(id, view);
  }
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
function prefixHash(file: string, length: number, budget: { bytes: number }): string | undefined {
  if (length > budget.bytes) return undefined;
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
 * #692: every backward step is charged (bytes actually read) to the per-call budget that prefix hashing also draws from; when the next step
 * would exceed what is left, nothing more is read and the length is unknown, so the caller reports the store stale.
 */
function completeLength(file: string, budget: { bytes: number }): number | undefined {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    if (stat.size === 0) return 0;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      // Scan back for the last newline in bounded steps.
      const chunk = Buffer.alloc(65536);
      for (let end = stat.size; end > 0;) {
        const start = Math.max(0, end - chunk.length);
        if (end - start > budget.bytes) return undefined;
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
function indexFresh(db: Database, source: Source, budget: { bytes: number }): boolean {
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
