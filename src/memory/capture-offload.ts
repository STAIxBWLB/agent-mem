import { constants as sqlite, Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, unlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { CaptureStore } from "./capture.ts";
import { ADVANCE_CAPTURE_OFFLOAD, CAPTURE_OFFLOAD_CAP_LOSS, CAPTURE_OFFLOAD_WATERMARK, captureMetaCount, captureOffloadHold } from "./capture-internal.ts";
import { CaptureMaintenanceRefusal, captureMaintenanceSource, captureMaintenanceVersion, localCaptureMaintenanceShards } from "./capture-prune.ts";
import { amemReaderVersion, assertFormatFloor } from "./formats.ts";
import { fsyncDirectory } from "./generation.ts";
import { projectState } from "./lifecycle.ts";
import { realPath } from "./platform.ts";
import type { MemoryPolicy } from "./policy.ts";
import { captureExportRows, projectExportScreen } from "./project-export.ts";
import { assertNoPendingPurge } from "./purge-intent.ts";
import { shardKeyHash } from "./shard.ts";

const ROW_SCHEMA = "agent-mem.capture-offload/v1";
const MANIFEST_SCHEMA = "agent-mem.capture-offload-manifest/v1";
const READ = sqlite.SQLITE_OPEN_READONLY | sqlite.SQLITE_OPEN_URI | sqlite.SQLITE_OPEN_NOFOLLOW;
const WRITE = sqlite.SQLITE_OPEN_READWRITE | sqlite.SQLITE_OPEN_NOFOLLOW;

export interface CaptureOffloadRequest { to: string; project?: string; policy?: MemoryPolicy }
interface ShardFacts {
  project: string; rows: number; excerptBytes: number; withheld: number; writtenRows: number;
  first: number | null; through: number; bytes: number; sha256: string;
}
type ShardReceipt = ShardFacts & { archiveFile: string | null };
interface ShardPlan { rangeDigest?: string; file: string; stamp: string; watermark: number; facts: ShardReceipt }
export interface CaptureOffloadPreview { preview: true; target: string; fingerprint: string; shards: ShardReceipt[] }
export interface CaptureOffloadResult { preview: false; target: string; fingerprint: string; manifest?: string; shards: ShardReceipt[] }
export type CaptureOffloadStatus = { rows: number; oldestDays: number | null; capLoss: number; hold: boolean } | { unavailable: true };
export const captureOffloadHooks: { link?: typeof linkSync; afterArchivePublished?: () => void } = {};

const changed = () => new Error("Capture or its destination changed. Preview amem capture offload again.");
const targetError = () => new Error("Capture offload needs a directory outside the memory home. Choose a local directory with amem capture offload --to.");
export class CaptureOffloadConflict extends Error {
  constructor(readonly file: string) {
    super("An existing archive file does not match the pending capture range. Keep the archive and reconcile the file with its manifest before previewing amem capture offload again.");
  }
}

function destination(base: string, option: string): { path: string; stamp: string } {
  if (!option.trim()) throw targetError();
  const to = resolve(option);
  let path: string;
  try { path = join(realPath(dirname(to)), basename(to)); } catch { throw targetError(); }
  if (path === base || path.startsWith(base + sep)) throw targetError();
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw targetError();
  const parent = lstatSync(dirname(path), { bigint: true });
  return { path, stamp: [parent.dev, parent.ino, stat?.dev, stat?.ino].join(":") };
}

function openSnapshot(base: string, file: string) {
  assertNoPendingPurge(base);
  return new Database(pathToFileURL(file).href + "?immutable=1", READ);
}

async function screenRange(base: string, db: Database, project: string, watermark: number, screen: ReturnType<typeof projectExportScreen>, emit?: (line: string) => void): Promise<ShardFacts> {
  const hash = createHash("sha256");
  const max = db.query("SELECT max(id) AS id FROM rows").get() as { id: number | null };
  const through = Math.max(watermark, max.id ?? 0);
  if (!Number.isSafeInteger(through)) throw changed();
  let rows = 0, excerptBytes = 0, withheld = 0, bytes = 0, first: number | null = null;
  for (const { id, row } of captureExportRows(db, watermark, through)) {
    rows++;
    first ??= id;
    excerptBytes += Buffer.byteLength(row.excerpt);
    const allowed = await screen.allowed(row);
    assertNoPendingPurge(base);
    if (!allowed) { withheld++; continue; }
    const line = JSON.stringify({ schema: ROW_SCHEMA, project, id, ...row }) + "\n";
    bytes += Buffer.byteLength(line);
    hash.update(line);
    emit?.(line);
  }
  screen.assertCurrent();
  return { project, rows, excerptBytes, withheld, writtenRows: rows - withheld, first, through, bytes, sha256: hash.digest("hex") };
}

// Bind all source rows, including withheld rows and fields omitted from the archive.
// This digest stays in memory and never enters the preview, fingerprint or manifest.
function rangeDigest(db: Database, after: number, through: number): string {
  const hash = createHash("sha256");
  for (const row of db.query("SELECT * FROM rows WHERE id > ? AND id <= ? ORDER BY id").iterate(after, through))
    hash.update(JSON.stringify(row)).update("\n");
  return hash.digest("hex");
}

async function plan(base: string, request: CaptureOffloadRequest, confirming = false) {
  base = realPath(base);
  assertNoPendingPurge(base);
  assertFormatFloor(base, "capture");
  const target = destination(base, request.to), screen = projectExportScreen(base, request.policy);
  const bound = createHash("sha256").update(JSON.stringify([base, target, request.project ?? null]));
  const shards: ShardPlan[] = [];
  for (const { project, file } of localCaptureMaintenanceShards(base, request.project)) {
    if (projectState(base, project) === "forgotten") {
      if (request.project !== undefined) throw new Error("A forgotten project cannot be archived. Choose an active or archived project with amem capture offload --project.");
      continue;
    }
    const stamp = captureMaintenanceVersion(file), db = openSnapshot(base, file);
    try {
      const watermark = captureMetaCount(db, CAPTURE_OFFLOAD_WATERMARK) ?? 0;
      const screened = await screenRange(base, db, project, watermark, screen);
      const archiveFile = screened.first === null ? null : join(target.path, shardKeyHash(project),
        basename(dirname(file)), screened.first + "-" + screened.through + ".jsonl");
      const facts = { ...screened, archiveFile };
      bound.update(JSON.stringify([stamp, watermark, facts]));
      const digest = confirming && facts.rows ? rangeDigest(db, watermark, facts.through) : undefined;
      shards.push({ file, stamp, watermark, facts, rangeDigest: digest });
    } finally { db.close(); }
    if (captureMaintenanceVersion(file) !== stamp) throw changed();
  }
  assertNoPendingPurge(base);
  if (destination(base, request.to).stamp !== target.stamp) throw changed();
  return { base, screen, target, shards, fingerprint: bound.digest("hex") };
}

export async function previewCaptureOffload(base: string, request: CaptureOffloadRequest): Promise<CaptureOffloadPreview> {
  const result = await plan(base, request);
  return { preview: true, target: result.target.path, fingerprint: result.fingerprint, shards: result.shards.map(shard => shard.facts) };
}

/** Status reports only bounded-scope capture metadata and never opens the archive. */
export function captureOffloadStatus(base: string, project: string, now = Date.now()): CaptureOffloadStatus | undefined {
  try {
    if (!lstatSync(base, { throwIfNoEntry: false })) return;
    base = realPath(base);
    assertNoPendingPurge(base);
    assertFormatFloor(base, "capture");
    const shard = localCaptureMaintenanceShards(base, project)[0];
    if (!shard) return;
    const stamp = captureMaintenanceVersion(shard.file), db = openSnapshot(base, shard.file);
    try {
      const watermark = captureMetaCount(db, CAPTURE_OFFLOAD_WATERMARK) ?? 0;
      const { rows, oldest } = db.query("SELECT count(*) AS rows, min(at) AS oldest FROM rows WHERE id > ?")
        .get(watermark) as { rows: number; oldest: string | null };
      const capLoss = captureMetaCount(db, CAPTURE_OFFLOAD_CAP_LOSS) ?? 0;
      const age = oldest === null ? null : Math.max(0, Math.floor((now - Date.parse(oldest)) / 86_400_000));
      if (captureMaintenanceVersion(shard.file) !== stamp || age !== null && !Number.isFinite(age)) return { unavailable: true };
      return { rows, oldestDays: age, capLoss, hold: captureOffloadHold(dirname(shard.file), base) };
    } finally { db.close(); }
  } catch { return { unavailable: true }; }
}

function assertDirectory(path: string) {
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (!found) mkdirSync(path, { mode: 0o700 });
  if (realPath(path) !== path || !lstatSync(path).isDirectory()) throw targetError();
}

function newTemporary(dir: string): { path: string; fd: number } {
  const path = join(dir, ".amem-offload-" + randomBytes(16).toString("hex"));
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { fchmodSync(fd, 0o600); }
  catch (error) { closeSync(fd); unlinkSync(path); throw error; }
  return { path, fd };
}

function publish(temp: string, final: string, temporaries: Set<string>) {
  try { (captureOffloadHooks.link ?? linkSync)(temp, final); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw new CaptureOffloadConflict(final);
    if (code && ["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EPERM"].includes(code))
      throw new Error("The archive filesystem refused a hard link. Use amem capture offload --to on a local filesystem that supports hard links.");
    throw error;
  }
  unlinkSync(temp);
  temporaries.delete(temp);
  fsyncDirectory(dirname(final));
}

function overlappingRange(dir: string, first: number, through: number, exact: string): string | undefined {
  return readdirSync(dir).find(name => {
    if (name === exact) return false;
    const match = /^(\d+)-(\d+)\.jsonl$/.exec(name);
    return match && Number(match[1]) <= through && Number(match[2]) >= first;
  });
}

function fileStamp(stat: BigIntStats | undefined): string | undefined {
  if (stat?.isFile() && (stat.mode & 0o7777n) === 0o600n) return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

/** Hash outside the writer lock. The returned identity binds the verified bytes for the locked recheck. */
function matchesPublished(path: string, bytes: number, digest: string): string | undefined {
  const existing = lstatSync(path, { throwIfNoEntry: false, bigint: true });
  if (!existing) return undefined;
  const stamp = fileStamp(existing);
  if (!stamp || existing.size !== BigInt(bytes)) throw new CaptureOffloadConflict(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (fileStamp(fstatSync(fd, { bigint: true })) !== stamp) throw new CaptureOffloadConflict(path);
    const hash = createHash("sha256"), chunk = Buffer.allocUnsafe(64 * 1024);
    for (let offset = 0; offset < bytes;) {
      const read = readSync(fd, chunk, 0, Math.min(chunk.length, bytes - offset), offset);
      if (!read) throw new CaptureOffloadConflict(path);
      hash.update(chunk.subarray(0, read));
      offset += read;
    }
    const after = fstatSync(fd, { bigint: true });
    const named = lstatSync(path, { throwIfNoEntry: false, bigint: true });
    if (hash.digest("hex") !== digest || fileStamp(after) !== stamp || fileStamp(named) !== stamp) throw new CaptureOffloadConflict(path);
    return stamp;
  } finally { closeSync(fd); }
}

async function stageShard(base: string, shard: ShardPlan, temp: { path: string; fd: number }, screen: ReturnType<typeof projectExportScreen>) {
  try {
    const db = openSnapshot(base, shard.file);
    try {
      const facts = await screenRange(base, db, shard.facts.project, shard.watermark, screen, line => writeFileSync(temp.fd, line));
      if (JSON.stringify({ ...facts, archiveFile: shard.facts.archiveFile }) !== JSON.stringify(shard.facts)
        || captureMaintenanceVersion(shard.file) !== shard.stamp) throw changed();
      fsyncSync(temp.fd);
    } finally { db.close(); }
  } finally { closeSync(temp.fd); }
}

// The immediate transaction sees committed WAL rows. Only an appended suffix may
// extend the published range, and it belongs to the next offload.
function checkPublishedRange(writer: Database, shard: ShardPlan): void {
  const source = captureMaintenanceSource(shard.file);
  if (!source.pendingWal && source.version === shard.stamp) return;
  if (!shard.stamp.startsWith(source.identity + ":")
    || !writer.query("SELECT 1 FROM rows WHERE id > ? LIMIT 1").get(shard.facts.through)
    || rangeDigest(writer, shard.watermark, shard.facts.through) !== shard.rangeDigest
    || captureMaintenanceSource(shard.file).version !== source.version) throw changed();
}

function withCurrentShard(shard: ShardPlan, base: string, screen: ReturnType<typeof projectExportScreen>, phase: "publish" | "advance", action: (db: Database) => void): void {
  assertNoPendingPurge(base);
  try {
    const writer = new Database(shard.file, WRITE);
    try {
      writer.run("PRAGMA busy_timeout = 0");
      writer.transaction(() => {
        assertNoPendingPurge(base);
        assertFormatFloor(base, "capture");
        screen.assertCurrent();
        if (phase === "advance") {
          checkPublishedRange(writer, shard);
          assertNoPendingPurge(base);
          assertFormatFloor(base, "capture");
          screen.assertCurrent();
        } else if (captureMaintenanceVersion(shard.file) !== shard.stamp) throw changed();
        action(writer);
      }).immediate();
    } finally { writer.close(); }
  } catch (error) {
    if (/^SQLITE_(BUSY|LOCKED)(_|$)/.test((error as NodeJS.ErrnoException).code ?? ""))
      throw new CaptureMaintenanceRefusal("busy");
    throw error;
  }
}

/** CLI callers supply the fingerprint from a write-free preview. */
export async function confirmCaptureOffload(base: string, request: CaptureOffloadRequest, fingerprint: string): Promise<CaptureOffloadResult> {
  const result = await plan(base, request, true);
  assertNoPendingPurge(result.base);
  if (result.fingerprint !== fingerprint) throw changed();
  const target = result.target.path, facts = result.shards.map(shard => shard.facts);
  const pending = result.shards.filter(shard => shard.facts.first !== null);
  if (!pending.length) return { preview: false, target, fingerprint, shards: facts };
  assertDirectory(target);
  fsyncDirectory(dirname(target));
  const staged: { shard: ShardPlan; temporary?: string; verified?: string; final: string }[] = [];
  const temporaries = new Set<string>();
  try {
    for (const shard of pending) {
      assertNoPendingPurge(result.base);
      const { archiveFile: final, first, through } = shard.facts;
      if (final === null || first === null) throw changed();
      const dir = dirname(final);
      assertDirectory(dirname(dir));
      assertDirectory(dir);
      fsyncDirectory(target);
      fsyncDirectory(dirname(dir));
      const overlap = overlappingRange(dir, first, through, basename(final));
      if (overlap) throw new CaptureOffloadConflict(join(dir, overlap));
      const verified = matchesPublished(final, shard.facts.bytes, shard.facts.sha256);
      if (verified) {
        staged.push({ shard, final, verified });
        continue;
      }
      const temp = newTemporary(dir);
      temporaries.add(temp.path);
      staged.push({ shard, temporary: temp.path, final });
      await stageShard(result.base, shard, temp, result.screen);
    }
    for (const { shard, temporary, verified, final } of staged) {
      withCurrentShard(shard, result.base, result.screen, "publish", () => {
        if (temporary) publish(temporary, final, temporaries);
        else {
          if (fileStamp(lstatSync(final, { bigint: true, throwIfNoEntry: false })) !== verified) throw new CaptureOffloadConflict(final);
          fsyncDirectory(dirname(final));
        }
        captureOffloadHooks.afterArchivePublished?.();
      });
    }
    assertNoPendingPurge(result.base);
    const published = staged.map(({ shard, final }) => {
      const stamp = matchesPublished(final, shard.facts.bytes, shard.facts.sha256);
      if (!stamp) throw new CaptureOffloadConflict(final);
      return { shard, final, stamp };
    });
    const manifest = join(target, "offload-" + fingerprint + ".json");
    const receipt = JSON.stringify({ schema: MANIFEST_SCHEMA, version: amemReaderVersion(),
      files: staged.map(({ shard: { facts: { archiveFile, ...fileFacts } }, final }) =>
        ({ ...fileFacts, file: final.slice(target.length + 1) })) }) + "\n";
    if (!matchesPublished(manifest, Buffer.byteLength(receipt), createHash("sha256").update(receipt).digest("hex"))) {
      const temp = newTemporary(target);
      temporaries.add(temp.path);
      try { writeFileSync(temp.fd, receipt); fsyncSync(temp.fd); } finally { closeSync(temp.fd); }
      assertNoPendingPurge(result.base);
      publish(temp.path, manifest, temporaries);
    }
    fsyncDirectory(target);
    for (const { shard, final, stamp } of published) {
      withCurrentShard(shard, result.base, result.screen, "advance", writer => {
        if (fileStamp(lstatSync(final, { bigint: true, throwIfNoEntry: false })) !== stamp) throw new CaptureOffloadConflict(final);
        CaptureStore[ADVANCE_CAPTURE_OFFLOAD](writer, shard.watermark, shard.facts.through);
      });
    }
    return { preview: false, target, fingerprint, manifest, shards: facts };
  } finally { for (const temporary of temporaries) unlinkSync(temporary); }
}
