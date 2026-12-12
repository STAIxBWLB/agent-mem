import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Shared bounded transport for prebuilt brief sections; never a database or a refresh on read. */
export const BRIEF_CACHE_BYTES = 32 * 1024;
/** `preferences` (#370) is a separate file, so a reader that only knows `curated` never opens it. */
export interface BriefCacheBinding { directory: string; project: string; section: "capture" | "curated" | "preferences" }
export interface BriefCacheRow { source: unknown; data: unknown; partial: boolean }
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
  return selection === 2 && binding.section === "capture" ? join(binding.directory, "brief-capture-v2.json") : join(binding.directory, `brief-${binding.section}.json`);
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

/** Atomic private replacement; callers serialize publication with their source-store writers. Refuse a replacement when a newer committed-row watermark is already visible. */
export function writeBriefCache(binding: BriefCacheBinding, cache: BriefCache, selection?: 2): void {
  if (selection === 2 && (binding.section !== "capture" || cache.captureSelection !== 2)) {
    // refusal-by-design: operator-knowledge selection-2 cache writers must set the version marker for the separate v2 path.
    throw new Error("capture selection cache marker required");
  }
  const text = JSON.stringify(cache) + "\n";
  if (Buffer.byteLength(text) > BRIEF_CACHE_BYTES) throw new Error("brief cache byte bound");
  const file = briefCacheFile(binding, selection), temporary = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
    const prior = readBriefCache(binding, selection);
    if (prior && prior.builtThrough > cache.builtThrough) return;
    renameSync(temporary, file);
  } finally { rmSync(temporary, { force: true }); }
}
