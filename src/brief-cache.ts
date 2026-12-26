import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BRIEF_CACHE_BYTES, CAPTURE_BRIEF, CAPTURE_BRIEF_V2, isLegacyCaptureTemp } from "./memory/capture-brief-files.ts";
import type { CaptureStore } from "./memory/capture.ts";

/** Shared bounded transport for prebuilt brief sections; never a database or a refresh on read. */
export { BRIEF_CACHE_BYTES };
/** `preferences` (#370) is a separate file, so a reader that only knows `curated` never opens it. */
export interface BriefCacheBinding { directory: string; project: string; section: "capture" | "curated" | "preferences" }
export interface BriefCacheRow {
  source: unknown; data: unknown; partial: boolean;
  /** #1121, on a Recap in the selection-2 capture cache only: the session's newer Compact, shown once the Recap leaves its window.
   * `null` means the session had none; an absent key means unknown (an older writer, no room or a refused row). */
  fallback?: { source: unknown; data: unknown; partial: boolean } | null;
}
export interface CuratedBriefMetadata { builtAt: number; binding: string; expiresAt: number | null }
export interface BriefCache {
  schema: "agent-mem.brief-cache/v1"; project: string; section: BriefCacheBinding["section"];
  builtThrough: number; partial: boolean; rows: BriefCacheRow[];
  /** Capture selection v2 lives at a separate path so older writers cannot replace it. */
  captureSelection?: 2;
  curated?: CuratedBriefMetadata;
  /** #370: the preference sidecar's stamp, in its own key so the curated file's `curated` stamp parses exactly as released readers expect. */
  preferences?: CuratedBriefMetadata;
}
export function briefCacheFile(binding: BriefCacheBinding, selection?: 2): string {
  return join(binding.directory, binding.section === "capture" ? (selection === 2 ? CAPTURE_BRIEF_V2 : CAPTURE_BRIEF) : `brief-${binding.section}.json`);
}

export function readBriefCache(binding: BriefCacheBinding, selection?: 2): BriefCache | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(briefCacheFile(binding, selection), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.size < 1 || stat.size > BRIEF_CACHE_BYTES || (stat.mode & 0o077) !== 0) return;
    const bytes = Buffer.alloc(BRIEF_CACHE_BYTES + 1);
    const size = readSync(fd, bytes, 0, bytes.length, 0); // one bounded read, including an oversize sentinel
    const after = fstatSync(fd);
    if (size !== stat.size || size > BRIEF_CACHE_BYTES || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs) return;
    const cache = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size))) as BriefCache;
    if (cache.schema !== "agent-mem.brief-cache/v1" || cache.project !== binding.project || cache.section !== binding.section
      || cache.captureSelection !== undefined && (cache.section !== "capture" || cache.captureSelection !== 2)
      || selection === 2 && cache.captureSelection !== 2
      || !Number.isSafeInteger(cache.builtThrough) || cache.builtThrough < 1 || typeof cache.partial !== "boolean"
      || (cache.curated !== undefined && (cache.section !== "curated" || !cache.curated || !Number.isFinite(cache.curated.builtAt)
        || typeof cache.curated.binding !== "string" || !cache.curated.binding
        || !(cache.curated.expiresAt === null || Number.isFinite(cache.curated.expiresAt))))
      || (cache.preferences !== undefined && (cache.section !== "preferences" || !cache.preferences || !Number.isFinite(cache.preferences.builtAt)
        || typeof cache.preferences.binding !== "string" || !cache.preferences.binding
        || !(cache.preferences.expiresAt === null || Number.isFinite(cache.preferences.expiresAt))))
      || !Array.isArray(cache.rows) || cache.rows.length > 8
      || cache.rows.some(row => !row || typeof row.partial !== "boolean" || row.source === undefined || row.data === undefined)) return;
    return cache;
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Invalidate under the source store's write transaction, before a summary can commit. */
export function invalidateBriefCache(binding: BriefCacheBinding, selection?: 2): void { rmSync(briefCacheFile(binding, selection), { force: true }); }

/** Evicting an older row can invalidate a snapshot without advancing its committed row id. */
export const pendingBriefEvictions = new WeakSet<CaptureStore>();
export function captureBriefRefreshRequired(store: CaptureStore, preparedThrough: number): boolean {
  return store.briefCommitId > preparedThrough || pendingBriefEvictions.has(store);
}

/** Writer only. A missing file survives a worker interruption even when its in-memory commit id does not. */
export function captureBriefNeedsRefresh(store: CaptureStore, preparedThrough: number, probeMissing: boolean): boolean {
  const required = captureBriefRefreshRequired(store, preparedThrough);
  if (!required && !probeMissing) return false;
  const binding = { directory: store.dir, project: store.key, section: "capture" as const };
  const selectedFile = briefCacheFile(binding, 2), sharedFile = briefCacheFile(binding);
  const selected = !required && lstatSync(selectedFile, { throwIfNoEntry: false });
  const shared = !required && lstatSync(sharedFile, { throwIfNoEntry: false });
  if (selected && shared) return false;
  if ((selected && !selected.isFile()) || (shared && !shared.isFile())) return false;
  // Avoid creating empty caches for tool-only shards. The same bounded reads supply the eventual snapshot.
  if (!(selected || shared || store.briefCommitId || store.readBriefSummaries(1).rows.length || store.readBriefRecords(1).rows.length)) return false;
  // Read-only hint before any snapshot or screening. The locked writer still rechecks and opens exclusively.
  // Hook callers ignore this error unless a new commit needs the cache. Ingest reports it.
  if (captureTempState(selectedFile + ".tmp") === "blocked" && captureTempState(sharedFile + ".tmp") === "blocked") throw new CaptureTempBlockedError();
  return true;
}

function captureTempState(file: string): "absent" | "reclaimable" | "blocked" {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return "absent";
  return stat.isFile() && stat.uid === process.getuid?.() && stat.nlink === 1 && !(stat.mode & 0o077) && stat.size <= BRIEF_CACHE_BYTES
    ? "reclaimable" : "blocked";
}

function removeCaptureTemp(file: string): void {
  if (captureTempState(file) === "reclaimable") unlinkSync(file);
}

export class CaptureTempBlockedError extends Error {
  constructor() { super("capture cache publication cannot safely reuse brief-capture-v2.json.tmp or brief-capture.json.tmp"); }
}

/** The snapshot lock covers both renames. Either name can safely stage either file, one at a time. */
function openCaptureTemp(binding: BriefCacheBinding, selection?: 2): { temporary: string; fd: number } {
  for (const slot of [selection, selection === 2 ? undefined : 2] as const) {
    const temporary = briefCacheFile(binding, slot) + ".tmp";
    removeCaptureTemp(temporary);
    try { return { temporary, fd: openSync(temporary, "wx", 0o600) }; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new CaptureTempBlockedError();
}

/** Only under the capture snapshot transaction, which excludes other publishers, including older writers. */
export function cleanLegacyCaptureTemps(directory: string): void {
  // ponytail: inspect at most 32 entries per publication. A larger sweep belongs in off-hook maintenance.
  try {
    const reader = opendirSync(directory);
    try {
      for (let i = 0; i < 32; i++) {
        const entry = reader.readSync();
        if (!entry) break;
        if (isLegacyCaptureTemp(entry.name))
          removeCaptureTemp(join(directory, entry.name));
      }
    } finally { reader.closeSync(); }
  } catch { /* Legacy cleanup is best effort, independent of publication. */ }
}

/** Atomic private replacement; callers serialize publication with their source-store writers. Refuse a replacement when a newer committed-row watermark is already visible. */
export function writeBriefCache(binding: BriefCacheBinding, cache: BriefCache, selection?: 2): void {
  if (selection === 2 && (binding.section !== "capture" || cache.captureSelection !== 2)) {
    // refusal-by-design: operator-knowledge selection-2 cache writers must set the version marker for the separate v2 path.
    throw new Error("capture selection cache marker required");
  }
  const text = JSON.stringify(cache) + "\n";
  if (Buffer.byteLength(text) > BRIEF_CACHE_BYTES) throw new Error("brief cache byte bound");
  const file = briefCacheFile(binding, selection);
  const staged = binding.section === "capture" ? openCaptureTemp(binding, selection) : undefined;
  const temporary = staged?.temporary ?? `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = staged?.fd ?? openSync(temporary, "wx", 0o600);
  try {
    try { writeFileSync(fd, text); } finally { closeSync(fd); }
    const prior = readBriefCache(binding, selection);
    if (prior && prior.builtThrough > cache.builtThrough) return;
    renameSync(temporary, file);
  } finally { rmSync(temporary, { force: true }); }
}
