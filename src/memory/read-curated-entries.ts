// SQLITE_OPEN_URI explicitly: Bun's `{ readonly: true }` omits it, and a Linux SQLite built without SQLITE_USE_URI would read the URI as a file name.
import { constants as sqlite, Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, isAbsolute } from "node:path";
import { openCuratedProof, type CuratedProof } from "./curated-proof.ts";
import { realPath } from "./platform.ts";
import { assertFormatFloor, formatsPath } from "./formats.ts";
import { INDEX_VERSION, indexFileName } from "./index-file.ts";
import { aliasLogPath, aliasedKeys, resolveAlias } from "./aliases.ts";
import { lifecyclePath } from "./lifecycle-log.ts";
import { activeLegacyArchive, checkedEntry, inspectLegacySnapshot, legacyHead, SegmentReadBudgetError, SegmentReader, type LegacyCheckpoint, type LegacySegmentInspector } from "./bridge.ts";
import { readShardLegacySnapshot } from "./shard-bridge.ts";
import { PUBLIC_PRUNE_INTENT, readPublicPruneView } from "./public-prune-view.ts";
import { lifecycleResolver } from "./lifecycle.ts";
import { placementSelectorRefusal } from "./sync-placement-guard.ts";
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

// ponytail: 32 MiB per source for prefix proof and tail scan, at most 2 GiB for readCuratedEntries (64 sources).
// Reuse a full hash only on an independently attested object revision. Other volumes still need a qualified provider.
const FRESHNESS_HASH_BYTES = 32 * 1024 * 1024;
const FRESHNESS_TAIL_CHUNK = 65536;
/** Test seam (#692): bytes left in the last source's proof budget. */
let freshnessLeft: ((bytes: number) => void) | undefined;
export function setReadCuratedFreshnessHook(hook: ((bytes: number) => void) | undefined): void { freshnessLeft = hook; }
/** #684: bytes (main file plus `-wal`) one index may copy to read pending WAL frames, and the total one call may copy. */
export const READ_CURATED_COPY_MAX_BYTES = 128 * 1024 * 1024;
export const READ_CURATED_COPY_CALL_MAX_BYTES = 256 * 1024 * 1024;

interface Source { profile?: BoundProfile; dir: string; key?: string; generation: boolean; foreign: boolean; /** Shared-v1 holds every project in one store: rows are filtered by their project's lifecycle. */ admits?: (project: string) => boolean }
/** The home a store was read as, and the revision of what names it: two samples agreeing on it bound the read to one home. */
interface Home { shape: string; revision: string }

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
  const budget = { deadline: performance.now() + 1000, bytes: FRESHNESS_HASH_BYTES, copyBytes: READ_CURATED_COPY_CALL_MAX_BYTES, home: realHome(base) };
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
    const { selector: selected, revision: selectorRevision } = readSelector(base);
    if (selected?.kind === "generation" && selected.generation) {
      const state = lifecycleResolver(base);
      const admits = (project: string) => { const lifecycle = state(project); return lifecycle === "active" || lifecycle === "archived" && includeArchived; };
      const dir = join(base, "generations", selected.generation);
      const profile: BoundProfile = { kind: "generation", dir, home: base, generation: selected.generation, selectorRevision };
      return { list: [{ dir, generation: true, foreign: false, admits, profile }], incomplete: false };
    }
    if (!existsSync(join(base, "log")) && !existsSync(join(base, "local"))) return { list: [], incomplete: false };
    const state = lifecycleResolver(base);
    const admits = (project: string) => { const lifecycle = state(project); return lifecycle === "active" || lifecycle === "archived" && includeArchived; };
    const profile: BoundProfile = { kind: "shared-v1", dir: base, home: base, selectorRevision };
    return { list: [{ dir: base, generation: false, foreign: false, admits, profile }], incomplete: false };
  }
  readShardedSelection(base);
  const state = lifecycleResolver(base), list: Source[] = [];
  let incomplete = false;
  const userDir = userShardDir(base);
  if (existsSync(join(userDir, "generation.json"))) {
    try { const profile = resolveShardProfile(base, { user: true }); list.push({ profile, dir: userDir, generation: true, foreign: !!profile.foreignPruneFormat }); } catch { incomplete = true; }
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
    try { const profile = resolveShardProfile(base, { project: descriptor.key }); list.push({ profile, dir, key: descriptor.key, generation: true, foreign: !!profile.foreignPruneFormat }); }
    catch { incomplete = true; }
  }
  return { list, incomplete };
}

/** #871: a one-off whole-key count may prove a larger log than the per-source lookup budget (a real log already passed 16 MiB). */
export const CURATED_COUNT_FRESHNESS_BYTES = 256 * 1024 * 1024;
/**
 * #871: the project note count of one key, resolved directly (no lifecycle or 64-shard filter, which would read as absent),
 * counted as the catalog does. `absent` when that key's store has no curated source; `unavailable` when the index is
 * missing, of another version, behind its logs, holds pending WAL frames or changes during the read; `limited` (#889) when
 * its logs exceed `freshnessBytes`, so freshness cannot be proved at all and no refresh helps; `bounded` (#1048) when the
 * source holds more segments than the inventory bound, which is a per-source walk limit and not a byte budget, so no refresh
 * or retry raises it either and the caller names that bound rather than a wait. Writes nothing.
 * #1048: rows the catalog's own refresh prunes are not counted (their deadline passed, or they are the counted promotion ancestry of such
 * a copy), because its reads hide them. A row that refresh keeps stays counted: a source a live copy stands in for, and a forgotten one, are
 * rows no prune deletes. A generation index is never pruned, so there the count is the shard's raw total, as its catalog reports it. A
 * shared-v1 home the catalog refuses (its placement activation pending, its placement metadata invalid) is `unavailable`, never a number.
 */
export function countProjectCuratedNotes(base: string, key: string, freshnessBytes = CURATED_COUNT_FRESHNESS_BYTES,
  options: { selector?: "any" | "shared" } = {}): number | "absent" | "unavailable" | "limited" | "bounded" {
  const selector = options.selector ?? "any";
  // Presence alone decides: neither file is parsed, and `existsSync` would follow a dangling link and read it as absent.
  const isSplit = (): boolean => lstatSync(join(base, "profile.json"), { throwIfNoEntry: false }) !== undefined
    || lstatSync(join(base, "shards.json"), { throwIfNoEntry: false }) !== undefined;
  // A marker stamp tells a replacement that keeps the name: deactivating a generation writes a shared-v1 selector over `profile.json`, so
  // its presence alone cannot tell the two homes apart and the ladder over which marker exists answers the same either way.
  const stamp = (name: string): string => {
    const stat = lstatSync(join(base, name), { throwIfNoEntry: false });
    return stat ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}` : "absent";
  };
  const SHARED: Home = { shape: "shared", revision: "absent" };
  /**
   * What the catalog would resolve on its next read, as its shape and the revision of what names it. Every reader re-resolves the split
   * markers and the selector, so one published, replaced or withdrawn during this read names a home whose rows the count no longer covers,
   * and neither the index stamp nor the segment walk can see it. An unresolved public prune intent refuses every reader of a profile-less
   * home, so it is reported rather than waited out.
   */
  const resolved = (): Home | "refused" => {
    if (lstatSync(join(base, "shards.json"), { throwIfNoEntry: false })) return { shape: "split", revision: `split:${stamp("profile.json")}:${stamp("shards.json")}` };
    if (!lstatSync(join(base, "profile.json"), { throwIfNoEntry: false })) {
      return lstatSync(join(base, PUBLIC_PRUNE_INTENT), { throwIfNoEntry: false }) ? "refused" : SHARED;
    }
    // `readSelector` proves the marker pair, the public prune view it names and the absence of an intent while it reads them.
    const { selector: named, revision } = readSelector(base);
    return named?.kind === "generation" && named.generation ? { shape: `generation:${named.generation}`, revision } : { shape: "shared", revision };
  };
  const unchanged = (sample: Home | "refused"): boolean => sample !== "refused" && sample.shape === expected.shape && sample.revision === expected.revision;
  let source: Source, expected: Home;
  try {
    if (selector === "shared") {
      // #1048: a transition counts a shared-v1 home only, bound to this directory rather than to whatever a selector names now.
      if (isSplit()) return "unavailable";
      if (!existsSync(join(base, "log")) && !existsSync(join(base, "local"))) return "absent";
      // The catalog refuses a home whose placement activation is pending or whose placement metadata is invalid, so its count would
      // name rows no listing shows.
      if (placementSelectorRefusal(base)) return "unavailable";
      source = { dir: base, generation: false, foreign: false };
      expected = SHARED;
    } else if (!existsSync(join(base, "shards.json"))) {
      const selected = readSelector(base);
      if (selected.selector?.kind === "generation" && selected.selector.generation) {
        // The profile proves the descriptor, seal and machine identity of the generation under that selector, so the bridge proof below
        // reads a home whose own metadata names the generation this sample was taken over.
        const profile = resolveProfile(base);
        if (profile.kind !== "generation" || profile.generation !== selected.selector.generation) return "unavailable";
        source = { dir: profile.dir, generation: true, foreign: !!profile.foreignPruneFormat, profile };
        expected = { shape: `generation:${profile.generation}`, revision: selected.revision };
      } else if (existsSync(join(base, "log")) || existsSync(join(base, "local"))) {
        if (placementSelectorRefusal(base)) return "unavailable";
        source = { dir: base, generation: false, foreign: false };
        expected = { shape: "shared", revision: selected.revision };
      } else return "absent";
    } else {
      const dir = shardDir(base, key);
      if (!existsSync(join(dir, "generation.json"))) return existsSync(join(dir, "generation-seal.json")) || segmentFiles(dir).length ? "unavailable" : "absent";
      const profile = resolveShardProfile(base, { project: key });
      source = { dir, key, generation: true, foreign: !!profile.foreignPruneFormat, profile };
      expected = { shape: "split", revision: `split:${stamp("profile.json")}:${stamp("shards.json")}` };
    }
  } catch { return "unavailable"; }
  const file = join(source.dir, indexFileName(source.foreign));
  // The byte budget is shared with the legacy proof below, so one flag names a byte exhaustion wherever it is thrown from, and the catch
  // below reads it to tell a byte bound from a per-source file bound.
  const budget = { bytes: freshnessBytes, limited: false };
  try {
    // The proof is bound to the source selection, not to which marker exists: a selector that published or replaced one between the
    // choice and this sample was never the home the source was chosen over, and its rows are read differently.
    preflight?.(file);
    if (!unchanged(resolved())) return "unavailable";
    const pending = lstatSync(`${file}-wal`, { throwIfNoEntry: false });
    if (pending && pending.size > 0 || lstatSync(`${file}-journal`, { throwIfNoEntry: false })) return "unavailable";   // #1039: a hot journal
    const before = indexStamp(file), db = openIndex(file);
    if (!db) return "unavailable";
    // ponytail: the inventory proof stops at PROJECT_EXPORT_MAX_FILES (4096) segments per source, so a home past that reports `bounded`
    // rather than a short count. Upgrade: prove the directory listing itself, without the per-file reader bound.
    const inventory = () => canonicalJSON(exportOwnFiles(source.dir, !source.generation).map(name => [name, exportStamp(name)]));
    let count: number, segments: string;
    try {
      segments = inventory();
      if (!indexFresh(db, source, budget)) return budget.limited ? "limited" : "unavailable";
      if (source.profile?.kind === "generation") {
        // #1048: the imported checkpoints are proven against the bytes they name, as `readProjectSnapshot` proves them. A legacy client that
        // appends a complete line or completes a new segment after the migration leaves the index short of rows the catalog applies, and no
        // offset the seal recorded ever moves to show it.
        const pinned = new Map<string, string>();
        verifyExportLegacy(db, source.profile, budget, path => {
          const stat = exportStamp(path), prior = pinned.get(path);
          if (prior !== undefined && prior !== stat) throw unprovableExport;
          pinned.set(path, stat);
        });
        // A public prune advance republishes the view without touching a segment, so the stored mask is trusted only while the selected
        // realm's input set is the one the stamp was written over: otherwise a newly masked row stays counted until a writable refresh.
        const profile = source.profile;
        if (profile.foreignPruneFormat) {
          if (!profile.pruneInputSetHash || !profile.generation || !profile.sharded) return "unavailable";
          const view = readPublicPruneView(profile.home, profile.pruneInputSetHash, profile.generation);
          const realm = view.realms[profile.shardUser ? "user" : `project:${profile.shardKey}`];
          const applied = (db.query("SELECT value FROM generation_state WHERE key='foreignStamp'").get() as { value: string } | null)?.value;
          if (realm !== applied) return "unavailable";
        }
      }
      count = countLiveRows(db, source, key);
    } finally { db.close(); }
    afterRead?.(file);
    // The closing inventory is taken first and every guard after it: publishing a selector or a journal changes neither `log/` nor
    // `local/`, so the walk is blind to it and a guard read before the walk would settle a number over a home that already left it. Its
    // comparison also precedes the sidecar, index and marker guards, so a change during the walk is caught by the sample that follows it.
    finalInventory?.(file);
    const after = inventory();
    if (after !== segments) return "unavailable";
    const wal = lstatSync(`${file}-wal`, { throwIfNoEntry: false });
    // A segment appended or created, a hot journal or a checkpoint after the proof leaves a number the catalog no longer agrees with, and
    // the index stamp alone cannot see them.
    if (wal && wal.size > 0 || lstatSync(`${file}-journal`, { throwIfNoEntry: false }) || indexStamp(file) !== before) return "unavailable";
    // A marker published, replaced or withdrawn during the walk is invisible to `log/` and `local/`, and a shared-v1 home must show both of
    // its markers absent here however its first sample read.
    if (!unchanged(resolved())) return "unavailable";
    return count;
  } catch (error) {
    // #1048: a per-source file or row bound is permanent, so it names itself instead of the plain `unavailable` a caller reads as a maybe-
    // transient index doubt; a byte exhaustion keeps the `limited` reason, wherever in the proof it was thrown from.
    if (error === boundedExport) return budget.limited ? "limited" : "bounded";
    return error instanceof SegmentReadBudgetError && error.bound?.kind === "source-files" ? "bounded" : "unavailable";
  }
}

/**
 * #1048: the key's rows minus the ones the catalog's own refresh prunes, inside one deferred read transaction with one clock. Expiry never
 * touches a segment offset or hash, so a deadline passing leaves the index fresh and its rows counted; the store's own fold is the definition
 * of expiry, so this reads exactly what `expiry` needs: the rows that can expire (short-term now, or long-term demoted), the demote, settle
 * and forget ops that decide their fate, their promotion ancestry, and the settlements of their tasks. Every one of those sets needs the whole
 * store.
 */
function countLiveRows(db: Database, source: Source, key: string): number {
  const ofKey = `scope = 'project' AND project = ?${source.foreign ? " AND id NOT IN (SELECT id FROM generation_targets)" : ""}`;
  const expirable = `${ofKey} AND (tier = 'short' OR id IN (SELECT target FROM ops WHERE op = 'demote'))`;
  return db.transaction(() => {
    const total = (db.query(`SELECT COUNT(*) AS n FROM entries WHERE ${ofKey}`).get(key) as { n: number }).n;
    // A generation index is never pruned (`MemoryStore.prune` is a no-op there, its raw rows staying authoritative), so the catalog
    // reports every row the shard holds and subtracting expiry here would name a number the catalog refuses.
    if (source.generation) return total;
    const now = Date.now();
    const rows = db.query(`SELECT id, at, tier, kind, task, expires, promoted_from FROM entries WHERE ${expirable}`).all(key) as Record<string, string | null>[];
    const ops = db.query(`SELECT id, op, at, target, by FROM ops
      WHERE (op = 'demote' AND target IN (SELECT id FROM entries WHERE ${expirable}))
         OR (op = 'settle' AND target IN (SELECT task FROM entries WHERE ${expirable} AND task IS NOT NULL))
         OR (op = 'forget' AND target IN (SELECT id FROM entries WHERE ${ofKey}))
      ORDER BY at, id`).all(key, key, key) as { id: string; op: string; at: string; target: string; by: string | null }[];
    const state = foldLiveState({ now, ttl: DEFAULT_TTL_MS, unsettledMs: UNSETTLED_MS, promotedKinds: PROMOTED_KINDS, rows, ops });
    const parentRows = db.query(`SELECT id, promoted_from FROM entries WHERE ${ofKey} AND promoted_from IS NOT NULL`).all(key) as { id: string; promoted_from: string }[];
    const parents = new Map(parentRows.map(row => [row.id, row.promoted_from] as const));
    // The source of a copy stays a row even once its own deadline passes: `prune` starts from the rows its reads show, and a copy
    // standing in for it hides it. Those rows stay in the index the catalog counts, so only expiry the prune acts on can go.
    const covered = new Set(parentRows.map(row => row.promoted_from));
    const holds = db.query(`SELECT 1 AS yes FROM entries WHERE id = ? AND ${ofKey}`);
    const gone = new Set<string>();
    for (const row of rows) {
      const id = row.id!;
      const at = state.expiry(row);
      if (at === null || Date.parse(at) > now) continue;
      if (state.forgotten.has(id) || covered.has(id) || (row.promoted_from && state.forgotten.has(row.promoted_from))) continue;
      // The prune deletes an expired copy's whole promotion ancestry with it, or the ancestor would reappear once its copy is gone.
      // An ancestor this machine never received was never counted, so the walk stops at the last row the key holds.
      for (let cursor: string | undefined = id; cursor && !gone.has(cursor); cursor = parents.get(cursor)) {
        if (!holds.get(cursor, key)) break;
        gone.add(cursor);
      }
    }
    return total - gone.size;
  }).deferred();
}

export const CURATED_LOOKUP_NEAR_LIMIT = "the largest source is near the proof limit. Read-only ID lookups may become incomplete";
export const CURATED_LOOKUP_OVER_LIMIT = "the largest source estimate exceeds the proof limit. Read-only ID lookups may be incomplete";
type FreshnessEstimate =
  | { status: "ok"; requiredBytes: number; limitBytes: number }
  | { status: "attention"; requiredBytes: number; limitBytes: number; hint: string }
  | { status: "unavailable"; limitBytes: number };

/** Doctor's conservative largest-source bound. Metadata only: no segment reads, locks or database opens. */
export function estimateCuratedFreshness(base: string): FreshnessEstimate {
  const limitBytes = FRESHNESS_HASH_BYTES;
  const unavailable = { status: "unavailable", limitBytes } as const;
  const segmentProofBytes = (file: string): number => {
    const segment = lstatSync(file);
    if (!segment.isFile() || !Number.isSafeInteger(segment.size)) throw unavailable;
    // The backward scan and the verified prefix overlap by at most one chunk, even with a partial tail.
    return segment.size + Math.min(segment.size, FRESHNESS_TAIL_CHUNK);
  };
  const logBytes = (dir: string): number => {
    let bytes = 0;
    for (const folder of ["log", "local"]) {
      const path = join(dir, folder), stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isDirectory()) throw unavailable;
      for (const name of readdirSync(path)) {
        if (name.endsWith(".jsonl")) bytes += segmentProofBytes(join(path, name));
      }
    }
    return bytes;
  };
  try {
    const split = readProfileJSON(join(base, "shards.json")) as { schema?: string; phase?: string; generation?: string } | undefined;
    const sources: string[] = [];
    let generation: string | undefined;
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
        generation = selector.generation!;
        sources.push(join(base, "generations", generation));
      } else sources.push(base);
    }
    let requiredBytes = 0;
    for (const dir of sources) {
      const source = lstatSync(dir, { throwIfNoEntry: false });
      if (!source && dir === base) continue;
      if (!source?.isDirectory()) return unavailable;
      // Read-only show spends the same budget on indexFresh and verifyExportLegacy for this profile.
      let bytes = logBytes(dir);
      if (split) {
        for (const name of ["legacy", "legacy-main"]) {
          const root = join(dir, name), stat = lstatSync(root, { throwIfNoEntry: false });
          if (!stat && name === "legacy-main") continue;
          if (!stat?.isDirectory()) return unavailable;
          bytes += logBytes(root);
        }
      } else if (generation) {
        bytes += logBytes(base);
        const archive = activeLegacyArchive(base, generation, limitBytes, PROJECT_EXPORT_MAX_FILES);
        if (archive) {
          const root = join(dir, "bridge-snapshots", archive.commit);
          if (!lstatSync(join(root, "log")).isDirectory()) return unavailable;
          for (const segment of archive.segments) bytes += segmentProofBytes(join(root, segment.path));
        }
      }
      if (!Number.isSafeInteger(bytes)) return unavailable;
      requiredBytes = Math.max(requiredBytes, bytes);
    }
    if (requiredBytes >= limitBytes * 0.8) {
      return { status: "attention", requiredBytes, limitBytes,
        hint: requiredBytes > limitBytes ? CURATED_LOOKUP_OVER_LIMIT : CURATED_LOOKUP_NEAR_LIMIT };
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
  // #1039: only an absent folder reads as empty; any other listing failure throws, so freshness cannot be claimed over an unseen log.
  try { return readdirSync(join(dir, folder)).filter(name => name.endsWith(".jsonl")).sort().map(name => `${folder}/${name}`); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
});

/** The sha256 of a file's first `length` bytes, read through one non-following descriptor; undefined when it cannot be proved within budget. */
function prefixHash(file: string, length: number, budget: { bytes: number; limited?: boolean }): string | undefined {
  if (length > budget.bytes) { budget.limited = true; return undefined; }
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { return undefined; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < length) return undefined;
    const hash = createHash("sha256"), bytes = Buffer.alloc(Math.min(FRESHNESS_TAIL_CHUNK, length));
    for (let at = 0; at < length;) {
      const n = readSync(fd, bytes, 0, Math.min(bytes.length, length - at), at);
      if (n <= 0) return undefined;
      budget.bytes -= n;
      at += n;
      hash.update(bytes.subarray(0, n));
    }
    return hash.digest("hex");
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
function indexFresh(db: Database, source: Source, budget: { bytes: number; limited?: boolean }, proof?: CuratedProof): boolean {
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
      if (length > 0) {
        const path = join(source.dir, file);
        if (row.hash === null || (!proof?.covers(path, length, row.hash) && prefixHash(path, length, budget) !== row.hash)) return false;
      }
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
/** Test seam (#1048 review): runs just before the closing inventory walk, so a test can publish a selector or a journal where only the guards after that walk can see it. */
let finalInventory: ((file: string) => void) | undefined;
export function setReadCuratedFinalInventoryHook(hook: ((file: string) => void) | undefined): void { finalInventory = hook; }
/** Test seam (#1048): the sample a count is bound to, taken once its source is chosen and before its first read. */
let preflight: ((file: string) => void) | undefined;
export function setReadCuratedPreflightHook(hook: ((file: string) => void) | undefined): void { preflight = hook; }

interface Budget { deadline: number; bytes: number; copyBytes: number; home: string | undefined }
const realHome = (base: string): string | undefined => { try { return realPath(base); } catch { return undefined; } };

// The revision batch covers indexed nonempty files. Pin membership and the
// remaining files as well, like read-only show, including on the WAL copy path.
function lookupProof(source: Source, db: Database, deadline: number): CuratedProof | undefined {
  const proof = openCuratedProof(source.profile, db, deadline, false);
  if (!proof) return;
  const inventory = () => canonicalJSON(exportOwnFiles(source.dir, !source.generation).map(file => [file, exportStamp(file)]));
  try {
    const initial = inventory();
    return {
      covers: proof.covers,
      current() {
        try { return proof.current() && inventory() === initial; }
        catch { return false; }
      },
    };
  } catch { return; }
}

function readSource(source: Source, ids: readonly string[], budget: Budget): View[] | undefined {
  const file = join(source.dir, indexFileName(source.foreign));
  const pending = lstatSync(`${file}-wal`, { throwIfNoEntry: false });
  if (pending && pending.size > 0) return readViaPrivateCopy(file, source, ids, budget);
  const before = indexStamp(file);
  const db = openIndex(file);
  if (!db) return undefined;
  const proof = lookupProof(source, db, budget.deadline);
  let views: View[] | undefined;
  try {
    if (!indexFresh(db, source, budget, proof)) return undefined;
    views = readViews(db, source, ids);
  } catch { return undefined; }
  finally { db.close(); }
  afterRead?.(file);
  // Without locking, a writer that started meanwhile may have checkpointed into the main file: any change to it or its WAL drops this read.
  const wal = lstatSync(`${file}-wal`, { throwIfNoEntry: false });
  if ((proof && !proof.current()) || wal && wal.size > 0 || indexStamp(file) !== before) return undefined;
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
    const proof = lookupProof(source, db, budget.deadline);
    if (indexFresh(db, source, budget, proof)) read = readViews(db, source, ids);
    db.close(); db = undefined;
    if (read === undefined) return undefined;
    afterRead?.(file);
    if ((proof && !proof.current()) || indexStamp(file) !== before) return undefined;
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
interface ProjectExportNotes {
  entries(after: string, since: string): Iterable<{ note: NoteEntry; source?: NoteEntry }>;
  assertCurrent(): void;
}
type ProjectCuratedNotes = { incomplete: false; exportNotes: ProjectExportNotes }
  | { incomplete: true; reason: ProjectExportReason };
type EntryMetadata = Record<string, string | null>;
type IndexedOp = { id: string; op: string; at: string; target: string; by: string | null };
type IndexedRealm = { id: string; own: number; legacy: number };
const PROJECT_EXPORT_MAX_ROWS = 20_000, PROJECT_EXPORT_MAX_FILES = 4096;
/** #1048: the per-source file and row ceiling the count reports as `bounded`, named so the advice says which limit it is. */
export const CURATED_COUNT_MAX_FILES = PROJECT_EXPORT_MAX_FILES;
// ponytail: full-history integrity proof and the lightweight lifecycle fold retain separate safety ceilings.
// Verified append offsets and an indexed lifecycle projection are the upgrade before increasing these ceilings.
const PROJECT_EXPORT_PROOF_BYTES = 1024 * 1024 * 1024, PROJECT_EXPORT_METADATA_ROWS = 1_000_000;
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

function verifyExportLegacy(db: Database, profile: BoundProfile, budget: { bytes: number; limited?: boolean }, pin: (file: string) => void, proof?: CuratedProof): void {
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
    const hash = prior && proof?.covers(file, offset, prior.hash) ? prior.hash : prefixHash(file, offset, budget);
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
type ProjectSnapshot = ProjectCurrentViews | { incomplete: false; views: View[]; exportNotes: ProjectExportNotes };

export function readProjectCuratedNotes(base: string, key: string): ProjectCuratedNotes {
  const snapshot = readProjectSnapshot(base, key);
  if (snapshot.incomplete) return { incomplete: true, reason: snapshot.reason };
  if ("exportNotes" in snapshot) return { incomplete: false, exportNotes: snapshot.exportNotes };
  return { incomplete: true, reason: "unprovable" };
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
  const incomplete = (reason: ProjectExportReason): ProjectSnapshot => ({ views: [], incomplete: true, reason });
  try {
    const guards = new Map<string, string>();
    const proofs: CuratedProof[] = [], deadline = performance.now() + 1000;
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
    if (keys.length > MAX_SHARDS) return incomplete(showIds ? "bounds" : "unprovable");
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
    const owners = new Map<string, number[]>(), selected = new Map<string, EntryMetadata>(), pruned = new Set<string>(), held = new Set<string>();
    const exportBudget = { bytes: PROJECT_EXPORT_PROOF_BYTES, limited: false };
    const metadataLimit = showIds ? PROJECT_EXPORT_MAX_ROWS : PROJECT_EXPORT_METADATA_ROWS;
    const bounded = <T>(values: T[]): T[] => {
      if (values.length > metadataLimit) throw boundedExport;
      return values;
    };
    const put = <T>(map: Map<string, T>, id: string, value: T) => {
      const prior = map.get(id);
      if (prior !== undefined && canonicalJSON(prior) !== canonicalJSON(value)) throw unprovableExport;
      map.set(id, value);
      if (map.size > metadataLimit) throw boundedExport;
    };
    for (const [index, profile] of profiles.entries()) {
      // Read-only show proves each source independently, including its legacy inputs. Export shares one call-wide budget.
      const budget = showIds ? { bytes: FRESHNESS_HASH_BYTES, limited: false } : exportBudget;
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
        const proof = showIds ? openCuratedProof(profile, db, deadline, true) : undefined;
        if (proof) proofs.push(proof);
        if (!indexFresh(db, { dir: profile.dir, generation: profile.kind === "generation", foreign: !!profile.foreignPruneFormat }, budget, proof)) return incomplete(budget.limited ? showIds ? "bounds" : "unprovable" : "stale");
        if (profile.kind === "generation") verifyExportLegacy(db, profile, budget, pin, proof);
        if (profile.foreignPruneFormat) {
          if (!profile.pruneInputSetHash || !profile.generation || !profile.sharded) return incomplete("unprovable");
          const view = readPublicPruneView(profile.home, profile.pruneInputSetHash, profile.generation);
          const expected = view.realms[profile.shardUser ? "user" : `project:${profile.shardKey}`];
          const applied = (db.query("SELECT value FROM generation_state WHERE key='foreignStamp'").get() as { value: string } | null)?.value;
          if (expected !== applied) return incomplete("stale");
        }
        const localRows = bounded(db.query("SELECT id, project, at, tier, kind, task, expires, supersedes, promoted_from FROM entries LIMIT ?")
          .all(metadataLimit + 1) as EntryMetadata[]);
        const localOps = bounded(db.query("SELECT id, op, at, target, by FROM ops LIMIT ?").all(metadataLimit + 1) as IndexedOp[]);
        const localRealms = new Map(profile.kind === "generation" ? bounded(db.query("SELECT id, own, legacy FROM generation_rows LIMIT ?")
          .all(metadataLimit + 1) as IndexedRealm[]).map(row => [row.id, row]) : []);
        for (const [id, realm] of localRealms) {
          const previous = realms.get(id);
          realms.set(id, { id, own: realm.own || previous?.own || 0, legacy: realm.legacy || previous?.legacy || 0 });
          if (realms.size > metadataLimit) return incomplete(showIds ? "bounds" : "unprovable");
        }
        for (const row of localRows) put(rows, row.id!, row);
        for (const op of localOps) put(ops, op.id, op);
        if (profile.kind === "generation") for (const { id } of bounded(db.query("SELECT id FROM generation_targets LIMIT ?").all(metadataLimit + 1) as { id: string }[])) pruned.add(id);
        if (pruned.size > metadataLimit) return incomplete(showIds ? "bounds" : "unprovable");
        const owns = (id: string) => profile.kind === "shared-v1" || localRealms.get(id)?.own === 1;
        const settled = new Set(localOps.filter(op => op.op === "settle" && owns(op.id)).map(op => op.target));
        if (showIds) {
          const matches = db.query(`SELECT * FROM entries WHERE id IN (SELECT value FROM json_each(?))
            AND (project IN (SELECT value FROM json_each(?)) OR scope = 'shared')`).all(JSON.stringify(showIds), JSON.stringify(keys)) as EntryMetadata[];
          for (const row of matches) {
            put(selected, row.id!, row);
            if (row.task && owns(row.id!) && settled.has(row.task)) held.add(row.id!);
          }
        } else {
          for (const row of localRows) {
            if (!keys.includes(row.project!)) continue;
            const id = row.id!, prior = owners.get(id);
            if (prior) prior.push(index); else owners.set(id, [index]);
            if (row.task && owns(id) && settled.has(row.task)) held.add(id);
          }
        }
      } finally { db.close(); }
      afterRead?.(file);
    }
    const assertCurrent = () => {
      assertNoPendingPurge(base);
      assertFormatFloor(base, "curated");
      if (proofs.some(proof => !proof.current()) || canonicalJSON(resolveSources()) !== canonicalJSON(profiles)
        || profiles.some((profile, index) => canonicalJSON(exportOwnFiles(profile.dir, profile.kind === "shared-v1")) !== canonicalJSON(ownFiles[index]))
        || [...guards].some(([file, stamp]) => exportStamp(file) !== stamp)) throw unprovableExport;
    };
    assertCurrent();
    const now = Date.now(), input = { now, ttl: DEFAULT_TTL_MS, unsettledMs: UNSETTLED_MS, promotedKinds: PROMOTED_KINDS,
      rows: [...rows.values()], ops: [...ops.values()].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)),
      ...(profiles[0]?.kind === "shared-v1" ? {} : { realms }), pruned };
    const live = (state: ReturnType<typeof foldLiveState>, row: EntryMetadata) => {
      const id = row.id!, expires = state.expiry(row);
      return !pruned.has(id) && !state.forgotten.has(id) && !(row.promoted_from && state.forgotten.has(row.promoted_from))
        && !state.promoted.has(id) && !state.superseded.has(id) && !(expires && Date.parse(expires) <= now);
    };
    const before = foldLiveState(input);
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
      return { views, incomplete: false };
    }
    // Keep only the IDs and ownership map in memory. Materialize authored bodies on demand once liveness is known.
    const bodyReader = () => {
      const indexes = new Map<number, Database>();
      const read = (id: string): NoteEntry => {
        let note: NoteEntry | undefined, canonical: string | undefined;
        for (const index of owners.get(id) ?? []) {
          let db = indexes.get(index);
          if (!db) {
            const profile = profiles[index]!, file = join(profile.dir, indexFileName(!!profile.foreignPruneFormat));
            if (exportStamp(file) !== guards.get(file) || exportStamp(file + "-wal") !== guards.get(file + "-wal")) throw unprovableExport;
            db = openIndex(file);
            if (!db) throw unprovableExport;
            indexes.set(index, db);
          }
          const row = db.query("SELECT line FROM generation_rows WHERE id=?").get(id) as { line: string } | null;
          if (typeof row?.line !== "string" || (canonical !== undefined && row.line !== canonical)) throw unprovableExport;
          if (note) continue;
          const authored = checkedEntry(JSON.parse(row.line));
          if (authored.op !== "note" || authored.id !== id || canonicalJSON(authored) !== row.line || !keys.includes(authored.project)
            || ["entryId", "machineId", "contentHash", "incomplete"].some(field => Object.hasOwn(authored, field))) throw unprovableExport;
          canonical = row.line;
          note = authored;
        }
        if (!note) throw unprovableExport;
        return note;
      };
      return { read, close: () => { for (const db of indexes.values()) db.close(); } };
    };
    const projectNote = (note: NoteEntry) => {
      const view: View = { ...note, source: note.source ?? "hub", title: note.title ?? null, task: note.task ?? null, supersededBy: null,
        supersedes: before.supersedes.get(note.id) ?? [], promotedFrom: note.promotedFrom ?? null, expiresAt: null, local: true };
      return projectedPromotedNote(note, view, note.project);
    };
    const promotions = new Map<string, string>(), projection = bodyReader();
    try {
      for (const id of held) {
        const row = rows.get(id)!;
        if (row.tier !== "short" || before.demoted.has(id) || !PROMOTED_KINDS.includes(row.kind as NoteEntry["kind"])
          || before.expiry(row) !== null || !live(before, row)) continue;
        const projected = projectNote(projection.read(id));
        if (owners.has(projected.id) || promotions.has(projected.id)) throw unprovableExport;
        promotions.set(projected.id, id);
        rows.set(projected.id, { id: projected.id, at: projected.at, tier: projected.tier, kind: projected.kind,
          task: projected.task ?? null, expires: null, supersedes: projected.supersedes ?? null, promoted_from: id });
        realms.set(projected.id, { id: projected.id, own: 1, legacy: 0 });
      }
    } finally { projection.close(); }
    const after = promotions.size ? foldLiveState({ ...input, rows: [...rows.values()] }) : before;
    const ids = [...owners.keys(), ...promotions.keys()].sort();
    assertCurrent();
    return { views: [], incomplete: false, exportNotes: {
      assertCurrent,
      *entries(cursor, since) {
        const reader = bodyReader();
        try {
          for (const id of ids) {
            const row = rows.get(id)!;
            if (id <= cursor || row.at! < since || !live(after, row)) continue;
            const original = promotions.get(id);
            if (!original) yield { note: reader.read(id) };
            else {
              const source = reader.read(original), note = projectNote(source);
              if (note.id !== id) throw unprovableExport;
              yield { note, source };
            }
          }
        } finally { reader.close(); }
      },
    } };
  } catch (error) {
    if (error === boundedExport || error instanceof SegmentReadBudgetError) return incomplete(showIds ? "bounds" : "unprovable");
    return incomplete(error === staleExport ? "stale" : "unprovable");
  }
}
