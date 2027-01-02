import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, chmodSync, existsSync, readdirSync, renameSync, rmdirSync, rmSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readSync, writeFileSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CaptureStore, type CaptureInput } from "./memory/capture.ts";
import { captureBriefNeedsRefresh } from "./brief-cache.ts";
import { buildCaptureBriefCache } from "./brief-capture.ts";
import { INGEST_FIXED } from "./memory/settings-io-defaults.ts";
import { readIngestSettings } from "./memory/settings-file.ts";
import { memoryHome } from "./memory/home.ts";
import { inspectNativeRoot, nativeRoots } from "./memory/native-roots.ts";
import type { KimiDiscoveryLimit } from "./memory/kimi-ingest.ts";
import { canonicalPath, processLiveness, processSignature, realPath } from "./memory/platform.ts";
import { looksSecret } from "./memory/screen.ts";
import { stripPrivateSpans } from "./memory/private-spans.ts";
import { createStandalonePolicy, type StandalonePolicyOptions } from "./memory/policy.ts";
import { configuredPolicyOptions, recordsEnabled } from "./memory/config.ts";
import { captureSessionKey, withholdToolArguments } from "./memory/capture-input.ts";
import { drainHookCaptures, stageTranscriptCapture } from "./hook-spool.ts";
import { recordIntakeCounts, recordRefusal, type RecordIntakeCounts, type RecordDropReason } from "./hook-record.ts";
import { IngestRecordReader, recordMainHeader, type NativeRecordTurn } from "./ingest-records.ts";
import { memoryProjectKey } from "./memory/project.ts";
import { AliasLogError, aliasWatch, effectiveAliases, shardDir, shardKeyHash, shardMachineDir } from "./memory/shard.ts";

export type IngestKind = "codex" | "kimi" | "pi" | "qwen";
export interface IngestOptions {
  cwd: string; base?: string;
  /** Trusted host/test seam. The ordinary CLI discovers native roots instead. */
  files?: readonly string[];
  since?: string; policy?: StandalonePolicyOptions; maxBytes?: number; maxFiles?: number;
  /** Untrusted Codex thread id. It orders discovered sources and never adds one. */
  thread?: string;
}
export interface IngestReceipt {
  files: number; read: number; imported: number; skipped: number; spooled: number; remaining: boolean; errors: number;
  reason?: "source_bound" | "source_unavailable" | "schema_or_time" | "cursor_busy" | "scope_changed" | "aliases_unreadable" | "unsupported_version" | "brief_unavailable";
  /** Kimi sets this on every receipt. A retry cannot extend discovery past a limit. */
  unreachable?: boolean;
  discoveryLimit?: KimiDiscoveryLimit;
  /** With `unsupported_version` (#136): the first native writer version seen that this decoder does not support. A validated version token, never transcript text. */
  version?: string;
  records?: RecordIntakeCounts;
  /** Codex only. These disjoint counts describe skipped source rows, independently of Record intake. */
  skipReasons?: { foreign: number; alreadyStored: number; nonCapturable: number; other: number };
}

type Scope = "own" | "foreign" | "unknown";
interface Position { identity: string; offset: number; anchor: string; scope: Scope; protocol: string; cutoff: string; skipping: 0 | 1 }
interface Cursor extends Position { token: string | null; pid: number | null; signature: string | null }
const { maxBytes: MAX_BYTES, defaultBytes: DEFAULT_BYTES, maxFiles: MAX_FILES, defaultFiles: DEFAULT_FILES,
  maxCursorBytes: MAX_CURSOR_BYTES, maxRecord: MAX_RECORD, maxDiscovery: MAX_DISCOVERY, anchorBytes: ANCHOR_BYTES } = INGEST_FIXED;
// Bump after extending the verified Qwen decoder: replay skipped versions with existing capture receipts deduplicating accepted rows.
const QWEN_CONTRACT = "qwen-0.27.1-v2";
/** #839 B2: Qwen writer versions whose message and compaction records are fixture-verified (native shapes read 2026-12-12). */
const QWEN_VERSIONS = ["0.26.1", "0.27.0", "0.27.1"];
/** A native writer version as reported in a receipt: a short token only, so no transcript content can pass through it (#136). */
const VERSION_TOKEN = /^[0-9]{1,6}(\.[0-9]{1,6}){1,3}([-+][0-9A-Za-z.]{1,16})?$/;   // a dotted version shape: a bare dashed number (000-00-0000) never qualifies
const versionToken = (value: unknown): string | undefined => typeof value === "string" && value.length <= 32 && VERSION_TOKEN.test(value) ? value : undefined;
const KIMI_PROTOCOLS = ["1.0", "1.1", "1.2", "1.3", "1.4", "1.5"];
const utf8 = new TextDecoder("utf-8", { fatal: true });
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const object = (value: unknown): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);
/** Every field a native header can lend to identity, child attribution or scope. Nothing else is read from it. */
const HEADER_FIELDS = ["type", "id", "source", "cwd", "version", "originator", "cli_version", "parent_thread_id", "parentSession", "subagent_role", "subagent_nickname", "agentId", "agent_id", "agentRunId", "isSidechain", "subagent"] as const;
/**
 * A real Codex `session_meta` carries about 21.8 KB of `base_instructions`, and the standalone screen refuses any single
 * string over 16 KiB, so screening the whole header line refuses the session and every Record in it. The header line is
 * never published; only the fields above are read, so those are what the screen judges.
 */
function headerScreen(kind: "codex" | "pi", raw: Record<string, any>): Record<string, unknown> {
  const meta = kind === "codex" && object(raw.payload) ? raw.payload : raw, picked: Record<string, unknown> = {};
  for (const key of HEADER_FIELDS) { const value = key === "type" ? raw.type : key in meta ? meta[key] : raw[key]; if (value !== undefined) picked[key] = value; }
  return picked;
}
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
const blank = (): Position => ({ identity: "", offset: 0, anchor: "", scope: "unknown", protocol: "", cutoff: "", skipping: 0 });
const sourceIdentity = (stat: Stats) => hash(`${stat.dev}:${stat.ino}:${stat.birthtimeMs}`);
function publicFile(file: string): number {
  // O_NONBLOCK prevents a planted FIFO from hanging before fstat can refuse it.
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd), named = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || !same(stat, named) || named.isSymbolicLink()) throw new Error("source unavailable");
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}
function readBytes(fd: number, offset: number, count: number): Buffer {
  const bytes = Buffer.alloc(count), size = readSync(fd, bytes, 0, count, offset);
  return bytes.subarray(0, size);
}
function anchor(fd: number, offset: number): string {
  const from = Math.max(0, offset - ANCHOR_BYTES);
  return hash(readBytes(fd, from, offset - from));
}
// Inspect a bounded copy. Neither ordering nor doctor takes a lease, opens SQLite on
// the live file, or promotes a pending cursor. A busy or suspect snapshot is unknown.
type CursorHint = Pick<Position, "identity" | "offset" | "anchor" | "scope">;
function cursorHint(file: string, budget: { bytes: number }): CursorHint | null | undefined {
  const fd = publicFile(file);
  try {
    const stat = fstatSync(fd);
    if (stat.size > MAX_CURSOR_BYTES || stat.size > budget.bytes || !stat.size ||
        ["-journal", "-wal", "-shm"].some(suffix => existsSync(file + suffix))) return;
    budget.bytes -= stat.size;
    const data = readBytes(fd, 0, stat.size);
    if (data.length !== stat.size || fstatSync(fd).mtimeMs !== stat.mtimeMs) return;
    const db = Database.deserialize(data, { readonly: true });
    try {
      if (!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='cursor'").get()) return;
      return db.query("SELECT identity, offset, anchor, scope FROM cursor WHERE id=1 AND token IS NULL").get() as CursorHint | null;
    } finally { db.close(); }
  } finally { closeSync(fd); }
}

type ProbeBudget = { bytes: number; headers: number };
/** Last known project scope only. A later turn_context can change it in either direction. */
function codexUnread(file: string, directory: string | undefined, cwd: string, screen: (value: unknown) => boolean, budget: ProbeBudget, pending?: string): number | undefined {
  let fd: number | undefined;
  try {
    fd = publicFile(file);
    const stat = fstatSync(fd);
    if (directory || pending) {
      const name = hash("codex\n" + file) + ".db";
      const target = directory && join(directory, name), staged = pending && join(pending, name);
      let cursor = target && lstatSync(target, { throwIfNoEntry: false }) ? target : undefined;
      // moveCursor treats a pending copy as stale once the shard cursor exists.
      if (!cursor && staged && lstatSync(staged, { throwIfNoEntry: false })) cursor = staged;
      if (cursor) {
        const saved = cursorHint(cursor, budget);
        if (!saved || saved.identity !== sourceIdentity(stat) || !Number.isSafeInteger(saved.offset) || saved.offset < 0 || saved.offset > stat.size) return;
        const size = Math.min(saved.offset, ANCHOR_BYTES);
        if (size > budget.bytes) return;
        budget.bytes -= size;
        if (saved.anchor !== anchor(fd, saved.offset)) return;
        if (saved.offset === stat.size) return 0;
        if (saved.offset) return saved.scope === "own" ? stat.size - saved.offset : undefined;
      }
    }
    if (!budget.headers) return;
    const size = Math.min(stat.size, 32 * 1024, budget.bytes);
    budget.bytes -= size;
    const bytes = readBytes(fd, 0, size), newline = bytes.indexOf(10);
    if (newline < 0) return;
    budget.headers--;
    const raw: unknown = JSON.parse(utf8.decode(bytes.subarray(0, newline)));
    // Never run Git or create a pending directory for an untrusted ordering hint.
    if (object(raw) && raw.type === "session_meta" && object(raw.payload) && typeof raw.payload.cwd === "string" &&
        isAbsolute(raw.payload.cwd) && screen(headerScreen("codex", raw)) && realPath(raw.payload.cwd) === cwd) return stat.size;
  } catch { /* The leased reader still attempts this source and reports failures. */ }
  finally { if (fd !== undefined) closeSync(fd); }
}

function privateDirectory(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory() || lstatSync(dir).isSymbolicLink()) throw new Error("cursor unavailable");
  chmodSync(dir, 0o700);
}

/** A transaction-owned per-source lease prevents concurrent awaited screens from regressing a cursor. */
type Lease = { position: Position; save(value: Position): void; close(): void };
/**
 * #778: a cursor that can live in memory, in the per-project pending cursor directory or in the shard, and moves between them. bind() moves its
 * file (when it has one) into `dir`, reopens it there and writes the last saved position through; a cursor that cannot move is detached and this
 * call's progress for that source is not kept.
 */
class CursorLease implements Lease {
  position: Position;
  private saved?: Position; private closed = false; private detached = false;
  constructor(readonly name: string, private real?: Lease) { this.position = real ? real.position : blank(); }
  save(value: Position): void { this.saved = { ...value }; this.real?.save(value); }
  close(): void { this.closed = true; this.real?.close(); this.real = undefined; }
  bind(dir: string, from?: string): void {
    if (this.detached) return;
    if (this.real) { this.real.close(); this.real = undefined; }
    if (from !== undefined && !moveCursor(from, dir, this.name)) { this.detached = true; return; }
    const real = lease(join(dir, this.name));
    if (!real) { this.detached = true; return; }
    if (this.saved) real.save(this.saved);
    if (this.closed) real.close(); else this.real = real;
  }
}
/**
 * Moves one cursor file between private directories under its lease protocol: it claims the cursor's token (refusing one another live ingest holds,
 * even while that ingest awaits outside SQL), closes the database, renames the file and releases the token at its new path. False leaves it in place
 * for a later call. A pending copy whose destination already exists is a stale duplicate (row receipts dedupe) and is removed once it is unleased.
 */
function moveCursor(from: string, to: string, name: string): boolean {
  const source = join(from, name), target = join(to, name);
  if (!existsSync(source)) return true;
  const signature = processSignature(process.pid);
  if (!signature) return false;
  const token = randomUUID();
  let db: Database | undefined;
  try {
    const stat = lstatSync(source);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_CURSOR_BYTES) return false;
    db = new Database(source);
    db.run("PRAGMA busy_timeout = 25");
    const database = db;
    const claimed = database.transaction(() => {
      const current = database.query("SELECT token, pid, signature FROM cursor WHERE id=1").get() as { token: string | null; pid: number | null; signature: string | null } | null;
      if (current?.token && processLiveness(current.pid, current.signature) !== "gone") return false;
      if (current) database.query("UPDATE cursor SET token=?, pid=?, signature=? WHERE id=1").run(token, process.pid, signature);
      return true;
    }).immediate();
    db.close(); db = undefined;
    if (!claimed) return false;
    if (existsSync(target)) { rmSync(source, { force: true }); return false; }
    if (existsSync(`${source}-journal`) || existsSync(`${source}-wal`)) return false;
    renameSync(source, target);
    db = new Database(target);
    db.query("UPDATE cursor SET token=NULL, pid=NULL, signature=NULL WHERE id=1 AND token=?").run(token);
    return true;
  } catch { return false; } finally { db?.close(); }
}
/** Moves every pending cursor it can into the shard and removes the pending directory once it is empty; the rest are retried on later calls. */
function migratePending(from: string, to: string): void {
  for (const name of readdirSync(from)) if (name.endsWith(".db")) moveCursor(from, to, name);
  try { rmdirSync(from); } catch { /* cursors left behind: retried next call */ }
}
function lease(file: string): { position: Position; save(value: Position): void; close(): void } | undefined {
  let fd: number | undefined = openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  let db: Database | undefined;
  try {
    const stat = fstatSync(fd), named = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_CURSOR_BYTES || !same(stat, named) || named.isSymbolicLink()) throw new Error("cursor unavailable");
    fchmodSync(fd, 0o600);
    // SQLite may open these names itself: reject a planted link/device before handing it the private path.
    for (const suffix of ["-journal", "-wal", "-shm"]) {
      const sidecar = lstatSync(file + suffix, { throwIfNoEntry: false });
      if (sidecar && (!sidecar.isFile() || sidecar.isSymbolicLink() || sidecar.nlink !== 1 || sidecar.size > MAX_CURSOR_BYTES)) throw new Error("cursor unavailable");
      if (sidecar) chmodSync(file + suffix, 0o600);
    }
    closeSync(fd); fd = undefined;
    db = new Database(file);
    db.run("PRAGMA busy_timeout = 25");
    db.run("CREATE TABLE IF NOT EXISTS cursor (id INTEGER PRIMARY KEY CHECK (id=1), identity TEXT NOT NULL, offset INTEGER NOT NULL, anchor TEXT NOT NULL, scope TEXT NOT NULL, protocol TEXT NOT NULL, cutoff TEXT NOT NULL DEFAULT '', skipping INTEGER NOT NULL DEFAULT 0 CHECK (skipping IN (0,1)), token TEXT, pid INTEGER, signature TEXT)");
    const columns = db.query("PRAGMA table_info(cursor)").all() as { name: string }[];
    if (!columns.some(column => column.name === "cutoff")) db.run("ALTER TABLE cursor ADD COLUMN cutoff TEXT NOT NULL DEFAULT ''");
    if (!columns.some(column => column.name === "skipping")) db.run("ALTER TABLE cursor ADD COLUMN skipping INTEGER NOT NULL DEFAULT 0 CHECK (skipping IN (0,1))");
    const signature = processSignature(process.pid);
    if (!signature) { db.close(); return undefined; }
    const token = randomUUID(), database = db;
    const acquired = database.transaction(() => {
      const current = database.query("SELECT * FROM cursor WHERE id=1").get() as Cursor | null;
      if (current?.token && processLiveness(current.pid, current.signature) !== "gone") return undefined;
      const position = current && /^[0-9a-f]{64}$/.test(current.identity) && Number.isSafeInteger(current.offset) && current.offset >= 0 && /^[0-9a-f]{64}$/.test(current.anchor)
        && ["own", "foreign", "unknown"].includes(current.scope) && typeof current.protocol === "string" && current.protocol.length <= 32 && typeof current.cutoff === "string"
        && (current.cutoff === "" || Number.isFinite(Date.parse(current.cutoff))) && (current.skipping === 0 || current.skipping === 1) ? current : blank();
      database.query("INSERT INTO cursor (id,identity,offset,anchor,scope,protocol,cutoff,skipping,token,pid,signature) VALUES (1,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET token=excluded.token,pid=excluded.pid,signature=excluded.signature")
        .run(position.identity, position.offset, position.anchor, position.scope, position.protocol, position.cutoff, position.skipping, token, process.pid, signature);
      return position;
    }).immediate();
    if (!acquired) { database.close(); return undefined; }
    return {
      position: acquired,
      save(value) {
        const result = database.query("UPDATE cursor SET identity=?,offset=?,anchor=?,scope=?,protocol=?,cutoff=?,skipping=? WHERE id=1 AND token=?")
          .run(value.identity, value.offset, value.anchor, value.scope, value.protocol, value.cutoff, value.skipping, token);
        if (result.changes !== 1) throw new Error("cursor ownership changed");
      },
      close() {
        try { database.query("UPDATE cursor SET token=NULL,pid=NULL,signature=NULL WHERE id=1 AND token=?").run(token); }
        finally { database.close(); }
      },
    };
  } catch (error) {
    // fd may already have been closed before Database construction.
    try { if (fd !== undefined) closeSync(fd); } catch { /* closed */ }
    try { db?.close(); } catch { /* closed */ }
    throw error;
  }
}

type Discovery = { files: string[]; preferred: Set<string>; bounded: boolean; unavailable: boolean; incomplete?: boolean; discoveryLimit?: IngestReceipt["discoveryLimit"] };
const pathInside = (root: string, path: string): string | undefined => {
  const rel = relative(root, path);
  return rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel : undefined;
};

type KimiIndex = Omit<Discovery, "unavailable"> & { deleted: Set<string> };

function discoverKimiIndex(folder: string, root: string, cwd: string): KimiIndex | undefined {
  const index = join(dirname(folder), "session_index.jsonl");
  let fd: number | undefined;
  try {
    fd = publicFile(index);
    const { size } = fstatSync(fd), offset = Math.max(0, size - MAX_BYTES);
    const bytes = readBytes(fd, offset, size - offset);
    // Newest valid record wins. A tombstone only needs an ID. Never take an
    // old creation row while leaving a later deletion outside the window.
    const active = new Map<string, { sessionDir: string; rel: string; own: boolean }>();
    const workDirs = new Map<string, boolean>();
    const deleted = new Set<string>();
    let bounded = offset > 0, visited = 0;
    for (let end = bytes.length - Number(bytes.at(-1) === 10); end > 0;) {
      if (++visited > MAX_DISCOVERY) { bounded = true; break; }
      const start = bytes.lastIndexOf(10, end - 1) + 1;
      if (start === 0 && offset > 0) break; // The oldest line in the byte window may be partial.
      const row = bytes.subarray(start, end);
      end = start - 1;
      if (!row.length || row.length > MAX_RECORD) continue;
      let raw: unknown;
      try { raw = JSON.parse(utf8.decode(row)); } catch { continue; }
      if (!object(raw) || typeof raw.sessionId !== "string" || !/^session_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(raw.sessionId)
        || active.has(raw.sessionId) || deleted.has(raw.sessionId)) continue;
      if (raw.deleted === true) { deleted.add(raw.sessionId); continue; }
      if (raw.deleted !== undefined && raw.deleted !== false) continue;
      if (typeof raw.sessionDir !== "string" || !isAbsolute(raw.sessionDir)) continue;
      const rel = pathInside(folder, raw.sessionDir) ?? pathInside(root, raw.sessionDir);
      if (!rel || basename(raw.sessionDir) !== raw.sessionId) continue;
      let own = false;
      if (typeof raw.workDir === "string" && isAbsolute(raw.workDir)) {
        if (!workDirs.has(raw.workDir)) {
          try { workDirs.set(raw.workDir, realPath(raw.workDir) === cwd); } catch { workDirs.set(raw.workDir, false); }
        }
        own = workDirs.get(raw.workDir)!;
      }
      active.set(raw.sessionId, { sessionDir: raw.sessionDir, rel, own });
    }
    const files = new Set<string>(), preferred = new Set<string>();
    let entries = 0, agentsBound = false, checkedMain = false;
    // Stable sort keeps newest-first index order within each group. Foreign fan-out
    // cannot spend the shared directory budget before the current project.
    for (const raw of [...active.values()].sort((a, b) => Number(b.own) - Number(a.own))) {
      try {
        const session = realPath(raw.sessionDir);
        if (session !== join(root, raw.rel) || !lstatSync(session).isDirectory() || lstatSync(session).isSymbolicLink()) continue;
        const agents = join(session, "agents"), agentStat = lstatSync(agents);
        if (!agentStat.isDirectory() || agentStat.isSymbolicLink()) continue;
        const addWire = (name: string) => {
          try {
            const agent = join(agents, name);
            if (!lstatSync(agent).isDirectory()) return;
            const wire = join(agent, "wire.jsonl"), stat = lstatSync(wire);
            if (!stat.isFile() || stat.nlink !== 1) return;
            files.add(wire); if (raw.own) preferred.add(wire);
          } catch { /* An agent without a readable wire does not hide its siblings. */ }
        };
        // The native main wire has a fixed name even when directory order puts it last.
        const mainFirst = raw.own && !checkedMain;
        if (mainFirst) { checkedMain = true; addWire("main"); }
        const dir = opendirSync(agents);
        try {
          for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
            if (++entries > MAX_DISCOVERY) { agentsBound = true; break; }
            if (!entry.isDirectory() || entry.isSymbolicLink() || (mainFirst && entry.name === "main")) continue;
            if (files.size >= MAX_DISCOVERY) { agentsBound = true; break; }
            addWire(entry.name);
          }
        } finally { dir.closeSync(); }
        if (agentsBound) break;
      } catch { /* An unavailable indexed session does not block the remaining index. */ }
    }
    return { files: [...files], preferred, bounded: bounded || agentsBound, deleted,
      ...(bounded ? { discoveryLimit: "index" } : agentsBound ? { discoveryLimit: "agents" } : {}) };
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Native roots only. Discovery never follows a directory symlink or enters an unbounded tree. */
function discover(kind: IngestKind, cwd: string, maxDepth: number, env: NodeJS.ProcessEnv = process.env): Discovery {
  if (kind === "qwen") return { ...discoverQwen(), preferred: new Set<string>() };
  const roots = nativeRoots(kind, env), seen = new Set<string>(), preferred = new Set<string>();
  const files: string[] = []; let visited = 0, bounded = false, rootsRead = 0, incomplete = false;
  const walk = (folder: string, depth: number, deleted?: ReadonlySet<string>) => {
    if (depth > maxDepth) { bounded = true; return; }
    let dir: ReturnType<typeof opendirSync>;
    try { if (lstatSync(folder).isSymbolicLink()) return; dir = opendirSync(folder); if (depth === 0) rootsRead++; } catch { incomplete = true; return; }
    try {
      for (let item = dir.readSync(); item; item = dir.readSync()) {
        if (++visited > MAX_DISCOVERY) { bounded = true; break; }
        if (item.isSymbolicLink()) continue;
        const file = join(folder, item.name);
        if (item.isDirectory()) {
          if (!deleted?.has(item.name)) walk(file, depth + 1, deleted);
        } else if (item.isFile() && (kind === "kimi" ? item.name === "wire.jsonl" : item.name.endsWith(".jsonl"))) files.push(file);
        if (bounded && visited > MAX_DISCOVERY) break;
      }
    } finally { dir.closeSync(); }
  };
  for (const { folder } of roots) {
    const root = inspectNativeRoot(folder, env.HOME?.trim() || undefined);
    if (root.state === "unsafe") incomplete = true;
    if (root.state !== "ready" || seen.has(root.path)) continue;
    seen.add(root.path);
    if (kind === "kimi") {
      const indexed = discoverKimiIndex(folder, root.path, cwd);
      if (indexed) {
        // A partial index may omit tombstones. Fall back only after a complete scan.
        if (!indexed.files.length && !indexed.bounded) { walk(root.path, 0, indexed.deleted); continue; }
        return { files: indexed.files, preferred: indexed.preferred, bounded: indexed.bounded,
          unavailable: false, discoveryLimit: indexed.discoveryLimit };
      }
    }
    walk(root.path, 0);
  }
  return { files: files.sort(), preferred, bounded, incomplete, unavailable: rootsRead === 0,
    ...(kind === "kimi" && bounded ? { discoveryLimit: "tree" } : {}) };
}

/** A snapshot of unread bytes in sources last attributed to this project, never a count of eligible rows. */
export function codexBacklog(base: string, cwd: string, project: string, machine: string | undefined, maxDepth: number, env: NodeJS.ProcessEnv) {
  let unreadBytes = 0, partial = false;
  const probes = { bytes: DEFAULT_BYTES, headers: MAX_FILES };
  try {
    const found = discover("codex", cwd, maxDepth, env);
    partial = found.bounded || !!found.incomplete || found.files.length > MAX_FILES;
    if (!found.files.length && !partial) return;
    // Work lists can create a shard before ingest migrates its pending cursors.
    const pending = join(base, "ingest-pending", shardKeyHash(project));
    let directory: string | undefined;
    if (existsSync(join(shardDir(base, project), "project.json"))) {
      if (!machine) return { unreadBytes, partial: true };
      directory = join(shardMachineDir(base, project, machine), "ingest");
    }
    if (canonicalPath(pending) !== pending || directory && canonicalPath(directory) !== directory) return { unreadBytes, partial: true };
    const policy = createStandalonePolicy(configuredPolicyOptions(base, cwd));
    // Prefer the newest date-named rollouts when discovery exceeds the inspection cap.
    for (const file of found.files.slice(-MAX_FILES).reverse()) {
      if (!probes.bytes) { partial = true; break; }
      const unread = codexUnread(file, directory, cwd, policy.screenStandalone, probes, pending);
      if (unread === undefined || !Number.isSafeInteger(unreadBytes + unread)) partial = true;
      else unreadBytes += unread;
    }
  } catch { partial = true; }
  return { unreadBytes, partial };
}

/** Only the native projects/<one directory>/chats/*.jsonl layout, never settings or account files. */
function discoverQwen(): { files: string[]; bounded: boolean; unavailable: boolean } {
  const given = process.env.QWEN_RUNTIME_DIR || process.env.QWEN_HOME || join(homedir(), ".qwen");
  const expanded = given === "~" ? homedir() : given.startsWith("~/") || given.startsWith("~\\") ? join(homedir(), ...given.slice(2).split(/[/\\]+/)) : given;
  const root = resolve(expanded);
  const files: string[] = []; let visited = 0, bounded = false;
  const open = (folder: string) => {
    const stat = lstatSync(folder);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error("native directory unavailable");
    return opendirSync(folder);
  };
  let projects: ReturnType<typeof opendirSync>;
  try { if (lstatSync(root).isSymbolicLink()) throw Error("native directory unavailable"); projects = open(join(root, "projects")); }
  catch { return { files, bounded, unavailable: true }; }
  try {
    for (let project = projects.readSync(); project; project = projects.readSync()) {
      if (++visited > MAX_DISCOVERY) { bounded = true; break; }
      if (!project.isDirectory() || project.isSymbolicLink()) continue;
      let chats: ReturnType<typeof opendirSync>;
      try { chats = open(join(root, "projects", project.name, "chats")); } catch { continue; }
      try {
        for (let item = chats.readSync(); item; item = chats.readSync()) {
          if (++visited > MAX_DISCOVERY) { bounded = true; break; }
          if (item.isFile() && !item.isSymbolicLink() && item.name.endsWith(".jsonl")) files.push(join(root, "projects", project.name, "chats", item.name));
        }
      } finally { chats.closeSync(); }
      if (bounded) break;
    }
  } finally { projects.closeSync(); }
  return { files: files.sort(), bounded, unavailable: false };
}

function timeOf(record: Record<string, any>, kind: IngestKind): string | undefined {
  const value = kind === "kimi" ? record.time : record.timestamp;
  const millis = typeof value === "number" && kind === "kimi" && Number.isFinite(value) && value >= 100_000_000_000 ? value
    : typeof value === "string" && /^\d{4}-\d\d-\d\dT/.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(millis)) return undefined;
  try { return new Date(millis).toISOString(); } catch { return undefined; }
}
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter(item => object(item) && ["text", "input_text", "output_text"].includes(item.type) && typeof item.text === "string").map(item => item.text).join("\n");
}
const qwenUuid = (value: unknown): boolean => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const qwenSession = (value: unknown): boolean => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:-agent-[a-zA-Z0-9_.-]+)?$/i.test(value);
function qwenPart(part: unknown): boolean {
  if (!object(part)) return false;
  if (part.thought === true) return true;
  if (Object.keys(part).some(key => !["text", "thought", "thoughtSignature", "functionCall", "functionResponse"].includes(key))) return false;
  if (part.thought !== undefined && typeof part.thought !== "boolean" || part.thoughtSignature !== undefined && typeof part.thoughtSignature !== "string") return false;
  const forms = ["text", "functionCall", "functionResponse"].filter(key => part[key] !== undefined);
  if (forms.length !== 1) return false;
  if (forms[0] === "text") return typeof part.text === "string";
  const value = part[forms[0]!];
  return object(value) && typeof value.name === "string" && value.name.length > 0
    && (value.id === undefined || typeof value.id === "string")
    && (forms[0] === "functionCall" ? value.args === undefined || object(value.args)
      : object(value.response) && (value.parts === undefined || Array.isArray(value.parts)));
}
function qwenRecord(raw: Record<string, any>): boolean {
  // ponytail: CLI version is not a schema tag. Support only the QWEN_VERSIONS writer shapes: 0.26.1 verified at QwenLM/qwen-code
  // 1ce173117196ab9a9f77b5d19ac148cbabe25dfd, 0.27.0 and 0.27.1 against native records (#839); extend with native fixtures, not version guessing.
  if (!QWEN_VERSIONS.includes(raw.version) || !qwenUuid(raw.uuid) || !qwenSession(raw.sessionId)
    || raw.parentUuid !== null && !qwenUuid(raw.parentUuid) || !["user", "assistant", "tool_result", "system"].includes(raw.type)
    || typeof raw.cwd !== "string" || !isAbsolute(raw.cwd) || !timeOf(raw, "qwen")) return false;
  if (raw.type === "system" || raw.message === undefined) return true;
  return object(raw.message) && raw.message.role === (raw.type === "assistant" ? "model" : "user")
    && Array.isArray(raw.message.parts) && raw.message.parts.every(qwenPart);
}
/**
 * #839 B2: a Qwen `chat_compression` checkpoint's summary is only compressedHistory[0], the user turn holding a closed
 * <state_snapshot>. The rest of the summary prefix is the model's acknowledgement and restored file contents, never captured.
 */
function qwenCompaction(raw: Record<string, any>): string | undefined {
  const payload = raw.systemPayload;
  if (raw.subtype !== "chat_compression" || !object(payload) || !Number.isInteger(payload.summaryPrefixLength) || payload.summaryPrefixLength < 1
    || !Array.isArray(payload.compressedHistory)) return undefined;
  const first = payload.compressedHistory[0];
  if (!object(first) || first.role !== "user" || !Array.isArray(first.parts)) return undefined;
  const text = first.parts.filter((part: unknown) => object(part) && part.thought !== true && typeof part.text === "string").map((part: Record<string, any>) => part.text).join("\n");
  return /<state_snapshot>[\s\S]*<\/state_snapshot>/.test(text) && text.trim() ? text : undefined;
}
function extractQwen(raw: Record<string, any>, project: string): CaptureInput | undefined {
  if (raw.type === "system") {
    const summary = qwenCompaction(raw);
    // Main sessions only: a sub-agent session id carries an -agent- suffix.
    return summary && !/-agent-/.test(raw.sessionId) ? { project, agent: "qwen", event: "Compact", excerpt: summary, session: captureSessionKey(`qwen:${raw.sessionId}`)! } : undefined;
  }
  if (!object(raw.message)) return undefined;
  const excerpts: string[] = [], tools: string[] = [], events: string[] = [];
  for (const part of raw.message.parts) {
    if (part.thought === true) continue;
    if (typeof part.text === "string") { if (part.text) { excerpts.push(part.text); events.push("message"); } }
    else if (object(part.functionCall)) {
      const call = part.functionCall;
      excerpts.push(withholdToolArguments(JSON.stringify({ functionCall: { name: call.name, ...(call.id !== undefined ? { id: call.id } : {}), ...(call.args !== undefined ? { args: call.args } : {}) } })));
      tools.push(call.name); events.push("function_call");
    } else if (object(part.functionResponse)) {
      const response = part.functionResponse;
      // FunctionResponse.parts contains media, not textual tool output. Never stringify it into capture.
      excerpts.push(JSON.stringify({ functionResponse: { name: response.name, ...(response.id !== undefined ? { id: response.id } : {}), response: response.response } }));
      tools.push(response.name); events.push("function_call_output");
    }
  }
  if (!excerpts.length) return undefined;
  return { project, agent: "qwen", event: events.every(event => event === events[0]) ? events[0]! : "message", excerpt: excerpts.join("\n").slice(0, 2000),
    ...(tools.length && tools.every(tool => tool === tools[0]) ? { tool: tools[0]!.slice(0, 64) } : {}) };
}
/**
 * #839 B1: summaries Pi 1.9.1 already stores (session-manager.ts CompactionEntry, BranchSummaryEntry, SessionInfoEntry).
 * The text is returned whole: the policy screen sees all of it, and the capture normalizer applies the byte bound.
 */
function iso(millis: number): string | undefined { try { return new Date(millis).toISOString(); } catch { return undefined; } }
function headerTime(bytes: Buffer): string | undefined {
  try { const raw = JSON.parse(utf8.decode(bytes)); return object(raw) ? timeOf(raw, "pi") : undefined; } catch { return undefined; }
}
function piSummary(raw: Record<string, any>): { event: "Title" | "Compact"; excerpt: string } | undefined {
  const text = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;
  const summary = raw.type === "compaction" || raw.type === "branch_summary" ? text(raw.summary) : undefined;
  if (summary !== undefined) return { event: "Compact", excerpt: summary };
  const name = raw.type === "session_info" ? text(raw.name) : undefined;
  return name === undefined ? undefined : { event: "Title", excerpt: name.trim() };
}

function extract(kind: IngestKind, raw: Record<string, any>, project: string): CaptureInput | undefined {
  if (kind === "qwen") return extractQwen(raw, project);
  if (kind === "pi") { const summary = piSummary(raw); if (summary) return { project, agent: kind, ...summary }; }
  // #839 B2: Kimi 2.9.0 wire protocol 1.5 persists a compaction's raw summary as a string; only the main agent's counts.
  if (kind === "kimi" && raw.type === "context.apply_compaction") {
    return raw.agentId === "main" && typeof raw.summary === "string" && raw.summary.trim() ? { project, agent: kind, event: "Compact", excerpt: raw.summary } : undefined;
  }
  const message = kind === "codex" && raw.type === "response_item" ? raw.payload
    : kind === "pi" && raw.type === "message" ? raw.message
      : kind === "kimi" && raw.type === "context.append_message" ? raw.message : undefined;
  if (!object(message)) return undefined;
  if (kind === "codex" && ["function_call", "function_call_output"].includes(message.type)) {
    const excerpt = typeof message.arguments === "string" ? withholdToolArguments(message.arguments) : typeof message.output === "string" ? message.output : "";
    return { project, agent: kind, event: message.type, ...(typeof message.name === "string" ? { tool: message.name.slice(0, 64) } : {}), excerpt: excerpt.slice(0, 2000) };
  }
  if (!["assistant", "user", "tool", "toolResult"].includes(message.role)) return undefined;
  const excerpt = contentText(message.content);
  if (!excerpt) return undefined;
  return { project, agent: kind, event: "message", excerpt: excerpt.slice(0, 2000),
    ...(typeof message.toolName === "string" ? { tool: message.toolName.slice(0, 64) } : {}),
    ...(typeof message.isError === "boolean" ? { status: message.isError ? "error" : "success" } : {}) };
}

/**
 * Incremental deterministic native-message ingestion; no watcher, account, model or network operation.
 * Native source contracts: Codex rust-v0.163.0 protocol RolloutItem; Pi session-manager v3;
 * Kimi b5e28fd6 human/persist/v2/wire.ts (protocol 1.5) and sessionIndexSource.recoverCwd;
 * Qwen 1ce173117196ab9a9f77b5d19ac148cbabe25dfd ChatRecord and config/storage.ts.
 * Qwen discovery uses exported environment roots, not merged settings or .env files. For a configured
 * advanced.runtimeOutputDir, export its resolved path as QWEN_RUNTIME_DIR or pass a trusted native file.
 * ponytail: Kimi reads up to the newest 4096 session-index rows within 16 MiB and 4096 agent entries in total;
 * recursive discovery covers at most 4096 directory entries and depth 8 when no valid index exists.
 * Larger Kimi sources report unreachable, discoveryLimit and source_bound. A native cursor could extend discovery across calls.
 * Within that bound a durable hash-only rotation admits at most maxFiles source attempts per call, including
 * completed and partial files. A stable full tour without unfinished data may report remaining false.
 * Cursors assume append-only native logs, checking the last 1024 committed bytes plus inode/birthtime. In-place
 * historical edits outside that anchor are not tracked; use a new native file identity for rewritten history.
 * Oversized physical records retain only a discard flag and byte offset until the newline; ordinary partial
 * records remain uncommitted. Broader cutoff/replacement/truncation resets clear that discard state.
 */
export async function ingestTranscript(kind: IngestKind, options: IngestOptions): Promise<IngestReceipt> {
  const recordCounts = recordIntakeCounts(kind !== "qwen");
  const result: IngestReceipt = { records: recordCounts, files: 0, read: 0, imported: 0, skipped: 0, spooled: 0, remaining: false, errors: 0 };
  if (kind === "codex") result.skipReasons = { foreign: 0, alreadyStored: 0, nonCapturable: 0, other: 0 };
  const skip = (reason: keyof NonNullable<IngestReceipt["skipReasons"]> = "other") => {
    result.skipped++;
    if (result.skipReasons) result.skipReasons[reason]++;
  };
  if (kind === "kimi") result.unreachable = false;
  const limitDiscovery = (limit: KimiDiscoveryLimit) => {
    result.unreachable = true;
    result.discoveryLimit ??= limit;
    result.reason ??= "source_bound";
  };
  const fail = (reason: NonNullable<IngestReceipt["reason"]>, remaining = false) => { result.errors++; result.reason ??= reason; result.remaining ||= remaining; };
  /** An alias log that cannot be read stops every source, so it is the reason to show whatever else failed (#1314). */
  const aliasFailure = (error: unknown) => { if (!(error instanceof AliasLogError)) return false; result.reason = "aliases_unreadable"; delete result.version; return true; };
  // An unsupported writer version explains its records better than the generic schema reason, so it replaces only that one; cursors and replay are untouched.
  // The version is screened by the current policy every time it would be reported, including one restored from a cursor written under an older policy.
  const unsupported = async (version: string, screen: (value: unknown) => Promise<boolean>) => {
    if (!await screen({ version })) { fail("schema_or_time"); return; }
    result.errors++; if (result.reason === undefined || result.reason === "schema_or_time") { result.reason = "unsupported_version"; result.version = version; }
  };
  const bytes = options.maxBytes ?? DEFAULT_BYTES, count = options.maxFiles ?? DEFAULT_FILES;
  if (!["codex", "kimi", "pi", "qwen"].includes(kind) || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_BYTES || !Number.isSafeInteger(count) || count < 1 || count > MAX_FILES
    || options.files !== undefined && (!Array.isArray(options.files) || options.files.length > MAX_FILES || options.files.some(file => typeof file !== "string" || !isAbsolute(file) || file.includes("\0")))
    || options.since !== undefined && !Number.isFinite(Date.parse(options.since))) { fail("source_bound"); return result; }
  const since = options.since === undefined ? undefined : new Date(options.since).toISOString();
  /** Whether the sources are still being read, so a failure between two of them leaves some. */
  let unopened = false;
  let capture: CaptureStore | undefined, rotation: ReturnType<typeof lease> = undefined;
  try {
    const cwd = realPath(options.cwd), base = canonicalPath(options.base ?? memoryHome()), steady = aliasWatch(base), aliases = effectiveAliases(base);
    const { maxFiles, maxRecords, maxDepth } = readIngestSettings(base);
    const aliasStamp = JSON.stringify([...aliases].sort()), requested = memoryProjectKey(cwd, { repositoryIsolation: true }), project = aliases.get(requested) ?? requested;
    const policyOptions = configuredPolicyOptions(base, cwd, options.policy);
    const recordPolicyStamp = JSON.stringify(policyOptions);
    const policy = createStandalonePolicy(policyOptions);
    const scopes = new Map<string, Scope>();
    // #778: a source attributed to this project keeps its cursors (skip state, cutoffs, rotation) before any row is admitted, outside the shard.
    let owned = () => {};
    const guard = () => { steady(); if (JSON.stringify([...effectiveAliases(base)].sort()) !== aliasStamp) throw new Error("scope changed"); };
    const scopeOf = (value: unknown): Scope => {
      if (typeof value !== "string" || !isAbsolute(value)) return "unknown";
      if (scopes.has(value)) return scopes.get(value)!;
      let scope: Scope = "unknown";
      try { const key = memoryProjectKey(realPath(value), { repositoryIsolation: true }); scope = (aliases.get(key) ?? key) === project ? "own" : "foreign"; } catch { /* unavailable cwd */ }
      if (scope === "own") owned();
      if (scopes.size < 64) scopes.set(value, scope);
      return scope;
    };
    // #778: the shard is created only on the first admitted row. Before that, cursors stay in memory; once a source attributed to this project is
    // read, they move to `<home>/ingest-pending/<shard hash>/`, outside every shard, and into the shard's ingest directory when it is created.
    // A call that sees only other projects' sources persists nothing and does at most the existing per-call work (maxFiles sources, maxBytes read).
    // ponytail: pending cursor directories are never retired; add idle retirement to `amem gc --empty-shards` if they accumulate.
    const pendingDir = join(base, "ingest-pending", shardKeyHash(project));
    let directory: string | undefined;
    const tracked: CursorLease[] = [];
    const materialize = () => {
      capture = new CaptureStore({ memoryDir: base, project, cwd });
      const from = directory, target = join(capture.dir, "ingest"); privateDirectory(target);
      directory = target;
      for (const item of tracked) item.bind(target, from);
      // Cursors this call did not open move too; a leased, conflicting or busy one stays behind and a later call retries it.
      if (existsSync(pendingDir)) migratePending(pendingDir, target);
    };
    if (existsSync(join(shardDir(base, project), "project.json"))) materialize();
    else if (existsSync(pendingDir)) { privateDirectory(pendingDir); directory = pendingDir; }
    const store = (): CaptureStore => { steady(); if (!capture) materialize(); return capture!; };
    /** #839 B2: Kimi `state.json` title (titleKind custom or generated; `replaceable` is first-prompt text, never a title). */
    const kimiTitle = async (metadata: Record<string, any>, canonical: string) => {
      const title = typeof metadata.title === "string" ? metadata.title.trim() : "";
      const at = typeof metadata.createdAt === "number" && metadata.createdAt >= 100_000_000_000 ? iso(metadata.createdAt) : undefined;
      if (!title || !at || !["custom", "generated"].includes(metadata.titleKind) || since !== undefined && at < since) return;
      const session = captureSessionKey(`kimi:${canonical}`)!;
      // The store dedupes only while a row survives, so an evicted or capped title would come back. The last handled title is
      // kept as a digest beside the shard's cursors; only a different title is read again.
      const marker = capture ? join(capture.dir, "ingest", `${hash(`kimi-title\n${canonical}`)}.title`) : undefined, digest = hash(`kimi\n${session}\ntitle\n${title}`);
      try { if (marker && readFileSync(marker, "utf8") === digest) return; } catch { /* not handled yet */ }
      const handled = () => { const target = join(store().dir, "ingest", `${hash(`kimi-title\n${canonical}`)}.title`); writeFileSync(target + ".tmp", digest, { mode: 0o600 }); renameSync(target + ".tmp", target); };
      const input: CaptureInput = { project, agent: "kimi", event: "Title", excerpt: title, at, session };
      const allowed = !looksSecret(stripPrivateSpans(title)) && await policy.screen(input);
      guard();
      if (!allowed) { result.skipped++; if (capture) handled(); return; }
      const appended = store().append(input, { receipt: digest });
      if ("spooled" in appended) result.spooled++; else if (appended.already) result.skipped++; else result.imported++;
      if (!("spooled" in appended)) handled();
    };
    owned = () => {
      if (directory !== undefined) return;
      privateDirectory(join(base, "ingest-pending")); privateDirectory(pendingDir);
      directory = pendingDir;
      for (const item of tracked) item.bind(pendingDir);
    };
    const open = (name: string): Lease | undefined => {
      if (directory === undefined) { const item = new CursorLease(name); tracked.push(item); return item; }
      const real = lease(join(directory, name));
      if (!real) return undefined;
      const item = new CursorLease(name, real); tracked.push(item); return item;
    };
    const found: Discovery = options.files === undefined ? discover(kind, cwd, maxDepth) : { files: [...new Set(options.files)], preferred: new Set<string>(), bounded: false, unavailable: false };
    if (found.unavailable) fail("source_unavailable");
    if (found.discoveryLimit) limitDiscovery(found.discoveryLimit);
    else if (found.bounded) { result.remaining = true; result.reason = "source_bound"; }
    const shardless = directory === undefined;
    const candidates = found.files.map(file => {
      const id = hash(`${kind}\n${file}`), preferred = found.preferred.has(file);
      try { const stat = lstatSync(file); return { file, id, preferred, mtime: stat.mtimeMs, stamp: hash(`${id}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`) }; }
      catch { return { file, id, preferred, mtime: 0, stamp: "unavailable" }; }
    }).sort((a, b) => Number(b.preferred) - Number(a.preferred) || a.id.localeCompare(b.id));
    if (!candidates.length) return result;
    rotation = open(`.rotation-${kind}.db`);
    if (!rotation) { fail("cursor_busy", true); return result; }
    // A thread id is an ordering hint only. Never construct a path from it or enlarge discovery.
    // Every source still passes the ordinary descriptor, project, main-session and policy checks.
    const thread = kind === "codex" && options.files === undefined ? options.thread : undefined;
    const matches = thread && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(thread)
      ? candidates.filter(({ file }) => basename(file).startsWith("rollout-") && file.endsWith(`-${thread}.jsonl`)) : [];
    const current = matches.length === 1 ? matches[0] : undefined;
    const fingerprint = hash(JSON.stringify([since ?? "", candidates.map(item => [item.id, item.stamp]), ...(current ? [current.id] : [])]));
    const tour = rotation.position;
    const backfillDue = tour.protocol === "rotation-backfill";
    const changed = tour.scope === "own" && tour.anchor !== fingerprint;
    // Save the position before resetting coverage. An append invalidates the count, but the
    // next attempt still follows the last wire in preference order, even across smaller IDs.
    const hasPreferred = candidates[0]!.preferred;
    const previous = hasPreferred && tour.offset > 0 && tour.cutoff === (since ?? "")
      ? candidates.findIndex(item => item.id === tour.identity) : -1;
    if (tour.anchor !== fingerprint || tour.offset >= candidates.length || (hasPreferred && previous < 0)) {
      tour.offset = 0; tour.scope = "unknown";
    }
    tour.anchor = fingerprint; tour.protocol = "rotation-v1"; tour.cutoff = since ?? "";
    // #778: without a cursor directory start at the newest preferred source, or newest overall.
    // ponytail: a shardless call persists no tour, so it restarts at the same source each call; when the maxFiles sources from there admit and
    // attribute nothing (foreign or unfinished), later own sources wait for a newer own session. Persist a shardless tour if that bites.
    let start: number;
    if (shardless) {
      start = candidates.reduce((best, item, index) => {
        if (hasPreferred && !item.preferred) return best;
        return item.mtime > candidates[best]!.mtime ? index : best;
      }, 0);
    } else if (hasPreferred) {
      start = (previous + 1) % candidates.length;
    } else {
      start = Math.max(0, candidates.findIndex(item => item.id > tour.identity));
    }
    const ring = [...candidates.slice(start), ...candidates.slice(0, start)];
    const left = candidates.length - tour.offset, limit = Math.min(count, maxFiles);
    const ordered = ring.slice(0, Math.min(limit, left));
    const priority = new Set<string>();
    let budget = bytes, records = 0;
    if (kind === "codex" && options.files === undefined && !backfillDue) {
      if (current && (!tour.offset || tour.scope === "own")) {
        // A hint can earn another turn even after its slot in the ring passed.
        priority.add(current.id);
        const index = ordered.indexOf(current);
        if (index >= 0) ordered.splice(index, 1);
        ordered.unshift(current);
        if (ordered.length > limit) ordered.pop();
      } else if (!current && !changed && !options.policy?.host && bytes > MAX_RECORD * 2) {
        // Charge hints against the same limits. Leave enough for any legal record.
        const probes = { bytes: Math.floor(bytes / 4), headers: Math.floor(maxRecords / 4) };
        budget -= probes.bytes; records += probes.headers;
        for (const item of ordered) {
          if (!probes.bytes) break;
          if (codexUnread(item.file, directory, cwd, policy.screenStandalone, probes)) priority.add(item.id);
        }
        budget += probes.bytes; records -= probes.headers;
        ordered.sort((a, b) => Number(priority.has(b.id)) - Number(priority.has(a.id)));
      }
    }
    if (priority.size) tour.identity ||= ring.at(-1)!.id;
    const visited = new Set<string>();
    let covered = 0;
    // Publish the current session before a slow backfill can spend the rest of the hook deadline.
    // A backfill commit of a Record or summary removes the cache, so rebuild before the next source.
    // One early failure waits for the final attempt, which alone reports an unavailable brief.
    let preparedThrough = 0, briefFailed = false;
    const prepareBrief = (probeMissing: boolean, final = false) => {
      guard();
      if (!capture || options.policy?.host || briefFailed && !final) return;
      try {
        if (captureBriefNeedsRefresh(capture, preparedThrough, probeMissing)) {
          buildCaptureBriefCache(capture, { base, project, cwd, builtThrough: capture.briefCommitId, policy: options.policy });
          preparedThrough = capture.briefCommitId;
        }
      } catch { briefFailed = true; if (final) fail("brief_unavailable", true); }
    };
    let attempted = 0, unfinished = tour.scope === "own";
    let hasUnreadInput = false;
    unopened = true;
    for (const { file, id: sourceId } of ordered) {
      if (budget <= 0 || records >= maxRecords) break;
      if (attempted && current) prepareBrief(attempted === 1);
      attempted++;
      const errorsBefore = result.errors;
      let sourceRemaining = false, progressed = false, stopped = false;
      let fd: number | undefined, cursor: ReturnType<typeof lease> = undefined;
      try {
        fd = publicFile(file);
        const canonical = realPath(file), initial = fstatSync(fd), identity = sourceIdentity(initial);
        cursor = open(hash(`${kind}\n${canonical}`) + ".db");
        if (!cursor) { fail("cursor_busy", true); continue; }
        let position = cursor.position;
        const cutoff = since ?? "", broader = position.cutoff !== "" && (cutoff === "" || cutoff < position.cutoff);
        // Existing ordinary --since backfill must not recruit historical Records.
        const recordFrom = broader && position.identity === identity ? position.offset : 0;
        if (position.identity !== identity || position.offset > initial.size || position.anchor !== anchor(fd, position.offset) || broader
          || kind === "qwen" && position.protocol !== QWEN_CONTRACT) position = { ...blank(), identity };
        if (kind === "qwen") position.protocol = QWEN_CONTRACT;
        position.cutoff = cutoff;
        if (!position.anchor) position.anchor = anchor(fd, position.offset);
        cursor.save(position); result.files++;
        let metadataGuard = () => {};
        if (kind === "kimi") {
          let metadata: Record<string, any> | undefined;
          for (let folder = dirname(file), depth = 0; depth < 3 && !metadata; depth++, folder = dirname(folder)) {
            let stateFd: number | undefined;
            try {
              const stateFile = join(folder, "state.json"); stateFd = publicFile(stateFile);
              const stat = fstatSync(stateFd); if (stat.size > MAX_RECORD) throw new Error("metadata bound");
              const body = readBytes(stateFd, 0, stat.size), decoded: unknown = JSON.parse(utf8.decode(body));
              if (!object(decoded) || !await policy.screen(decoded)) throw new Error("metadata unavailable");
              metadata = decoded;
              metadataGuard = () => { const now = lstatSync(stateFile); if (!same(stat, now) || stat.size !== now.size || stat.mtimeMs !== now.mtimeMs) throw new Error("metadata changed"); };
              position.scope = scopeOf(metadata.cwd ?? metadata.workDir ?? (object(metadata.custom) ? metadata.custom.cwd : undefined));
            } catch { /* Only a known, public native metadata record may bind this wire. */ }
            finally { if (stateFd !== undefined) closeSync(stateFd); }
          }
          if (!metadata) position.scope = "unknown";
          // #839 B2: the main agent's session title, read from the state.json that binds this wire on every pass, so a title set
          // after the last wire line is still read. It is timed at the session's creation: the same title is the same row.
          else if (position.scope === "own" && basename(dirname(file)) === "main" && basename(dirname(dirname(file))) === "agents") await kimiTitle(metadata, canonical);
        }
        if (position.offset === initial.size) {
          if (position.skipping) { sourceRemaining = true; result.reason ??= "source_bound"; }
          continue;
        }
        const from = position.offset;
        const window = readBytes(fd, from, Math.min(budget, initial.size - from)); budget -= window.length;
        const recordReader = recordsEnabled(base, cwd) ? new IngestRecordReader(kind) : undefined;
        let mainHeader: { binding: ReturnType<typeof recordMainHeader>; permitted: boolean; bytes: Buffer } | undefined;
        const header = async () => {
          if (!mainHeader) {
            // Read identity metadata only, never rescan historical messages or reset an existing cursor.
            const prefix = readBytes(fd!, 0, Math.min(MAX_RECORD, initial.size)), newline = prefix.indexOf(10);
            const bytes = newline < 0 ? Buffer.alloc(0) : prefix.subarray(0, newline + 1);
            let raw: unknown;
            try { raw = JSON.parse(utf8.decode(bytes)); } catch { /* No positive native session binding. */ }
            const binding = recordMainHeader(kind as "codex" | "pi", raw);
            const meta = object(raw) && kind === "codex" ? raw.payload : raw;
            if (!object(meta) || scopeOf(meta.cwd) !== "own") binding.main = false;
            mainHeader = { binding, permitted: bytes.length > 0 && await policy.screen(object(raw) ? headerScreen(kind as "codex" | "pi", raw) : raw), bytes };
          }
          return mainHeader;
        };
        // #369 N1: receipts this call counted as `staged` and has not yet seen drained; bounded by this call's Records.
        const freshThisCall = new Set<string>();
        const intakeRecords = async (turns: NativeRecordTurn[]) => {
          for (const turn of turns) {
            const stagedReceipts = new Map<string, { fresh: boolean; checked: boolean; current: () => void }>();
            const binding = turn.header ? await header() : undefined;
            if (binding?.binding.child) continue;
            if (since !== undefined && turn.at !== undefined && turn.at < since) continue;
            const found = turn.parsed.records.length + Object.values(turn.parsed.drops).reduce<number>((total, count) => total + (count ?? 0), 0);
            recordCounts.found += found;
            for (const [reason, count] of Object.entries(turn.parsed.drops)) recordRefusal(recordCounts, reason as RecordDropReason, count!);
            let refusal = turn.refusal;
            if (binding && !binding.permitted) refusal = "record_policy";
            else if (binding && !binding.binding.main) refusal = "record_identity";
            else if (!turn.at) refusal = "record_timestamp";
            if (!recordsEnabled(base, cwd) || !await policy.screen(turn.sources)) refusal = "record_policy";
            if (refusal) { if (turn.parsed.records.length) recordRefusal(recordCounts, refusal, turn.parsed.records.length); continue; }
            const current = () => {
              guard(); metadataGuard();
              const now = fstatSync(fd!), named = lstatSync(file);
              if (!same(initial, now) || !same(initial, named) || now.size !== initial.size || now.mtimeMs !== initial.mtimeMs
                || hash(readBytes(fd!, turn.start, turn.end - turn.start)) !== hash(window.subarray(turn.start - from, turn.end - from))
                || binding && !readBytes(fd!, 0, binding.bytes.length).equals(binding.bytes)
                || !recordsEnabled(base, cwd) || JSON.stringify(configuredPolicyOptions(base, cwd, options.policy)) !== recordPolicyStamp) throw new Error("record source changed");
            };
            const session = captureSessionKey(`${kind}:${binding?.binding.session ?? canonical}`)!;
            for (const record of turn.parsed.records) {
              let dropped = false;
              const pending = await stageTranscriptCapture({ agent: kind, event: "Record", excerpt: record.line, paths: record.anchors, at: turn.at!, session },
                { cwd, base, policy: options.policy, deferAtCapacity: true }, hash(`${kind}\n${session}\n${turn.identity}`),
                reason => { dropped = true; recordRefusal(recordCounts, reason); }, current);
              if (!pending) { if (!dropped) recordRefusal(recordCounts, "record_policy"); continue; }
              // `backlog` only reports older pending work, so a fresh Record published behind it would be miscounted as a
              // duplicate; the exact-duplicate witness is the only signal that this call added nothing.
              if (pending.duplicate) recordCounts.duplicatesSkipped++; else recordCounts.staged++;
              if (!stagedReceipts.has(pending.receipt)) stagedReceipts.set(pending.receipt, { fresh: !pending.duplicate, checked: false, current });
              if (!pending.duplicate) freshThisCall.add(pending.receipt);
            }
            if (stagedReceipts.size) await drainHookCaptures({ cwd, base, project, policy: options.policy, stopAtAliasLog: true }, (input, receipt, appendOptions) => {
              const staged = stagedReceipts.get(receipt);
              staged?.current();
              const appended = store().append(input, appendOptions);
              const already = "already" in appended && appended.already;
              if (staged && !staged.checked && staged.fresh && already) {
                recordCounts.staged--; recordCounts.duplicatesSkipped++;
              } else if (!staged && already && freshThisCall.delete(receipt)) {
                // #369 N1: a Record this call counted as staged in an earlier turn, drained here, was already stored. The append
                // result is the witness, so no second store read. A Record this call never found leaves its counts unchanged.
                recordCounts.staged--; recordCounts.duplicatesSkipped++;
              }
              if (staged) { staged.checked = true; freshThisCall.delete(receipt); }
              return appended;
            });
          }
        };
        let consumed = 0, pendingSkips = 0;
        while (consumed < window.length && records < maxRecords) {
          const end = window.indexOf(10, consumed);
          if (position.skipping) {
            // This physical record was already counted and rejected. Persist only its scan offset, never bytes.
            const next = end < 0 ? window.length : end + 1;
            position.offset += next - consumed;
            position.skipping = end < 0 ? 1 : 0;
            position.anchor = anchor(fd, position.offset); cursor.save(position);
            consumed = next;
            if (end < 0) { sourceRemaining = true; result.reason ??= "source_bound"; break; }
            continue;
          }
          if (end < 0) {
            sourceRemaining = true;
            const unread = window.length - consumed;
            if (unread > MAX_RECORD) {
              // Confirmed oversized without parsing it. Later calls discard bounded chunks through its newline.
              records++; result.read++; skip(); fail("source_bound");
              if (recordReader) await intakeRecords(recordReader.finish("record_length"));
              position.offset = from + window.length; position.skipping = 1;
              position.anchor = anchor(fd, position.offset); cursor.save(position);
            }
            break;
          }
          const offset = from + consumed, line = window.subarray(consumed, end), next = offset + line.length + 1;
          records++; result.read++;
          let raw: unknown, inert = false;
          try { if (line.length > MAX_RECORD) throw new Error("record bound"); raw = JSON.parse(utf8.decode(line)); if (!object(raw)) throw new Error("record shape"); }
          catch { fail("schema_or_time"); skip(); if (recordReader) await intakeRecords(recordReader.finish("record_invalid")); }
          if (object(raw)) {
            const context = kind === "codex" && ["session_meta", "turn_context"].includes(raw.type) ? raw.payload
              : kind === "pi" && raw.type === "session" ? raw : undefined;
            const permitted = await policy.screen(context === undefined ? raw : headerScreen(kind as "codex" | "pi", raw));
            guard(); metadataGuard();
            const known = kind !== "qwen" || qwenRecord(raw);
            if (kind === "qwen") position.scope = permitted && known ? scopeOf(raw.cwd) : "unknown";
            else if (context !== undefined) position.scope = permitted && object(context) ? scopeOf(context.cwd) : "unknown";
            else if (raw.cwd !== undefined) position.scope = permitted ? scopeOf(raw.cwd) : "unknown";
            if (kind === "kimi" && raw.type === "metadata") {
              // A validated unsupported version is kept (not "unknown") so later records can name it; the gate below still refuses it.
              // Supported literals carry no content and are kept as before; only an unsupported token is gated on the policy, so a declined record never lends it to the cursor or receipt.
              position.protocol = typeof raw.protocol_version === "string" && KIMI_PROTOCOLS.includes(raw.protocol_version) ? raw.protocol_version
                : permitted ? versionToken(raw.protocol_version) ?? "unknown" : "unknown";
            }
            const qwenVersion = kind === "qwen" && !known && permitted ? versionToken(raw.version) : undefined;
            if (!known) { if (qwenVersion !== undefined && !QWEN_VERSIONS.includes(qwenVersion)) await unsupported(qwenVersion, value => policy.screen(value)); else fail("schema_or_time"); }
            const input = known ? extract(kind, raw, project) : undefined;
            inert = permitted && !input && raw.cwd === undefined && (
              kind === "codex" && raw.type === "event_msg" ||
              kind === "kimi" && raw.type !== "metadata" && raw.agentId !== "main");
            if (input) {
              const at = timeOf(raw, kind);
              if (kind === "kimi" && permitted && at && position.scope !== "unknown" && position.protocol !== "unknown" && versionToken(position.protocol) !== undefined && !KIMI_PROTOCOLS.includes(position.protocol)) { await unsupported(position.protocol, value => policy.screen(value)); skip(); }
              else if (!at || position.scope === "unknown" || kind === "kimi" && !KIMI_PROTOCOLS.includes(position.protocol)) { fail("schema_or_time"); skip(); }
              else if (!permitted || position.scope !== "own" || since !== undefined && at < since) skip(position.scope === "foreign" ? "foreign" : "other");
              else {
                input.at = at;
                // #839 B1: a Pi summary follows the Pi Record identity rules: only a permitted main-session header binds it, and it
                // carries that session key so the SessionStart brief groups it. A child or unbound session gets no summary row.
                const summary = kind === "pi" && (input.event === "Title" || input.event === "Compact");
                const binding = summary ? await header() : undefined;
                if (binding) {
                  input.session = captureSessionKey(`${kind}:${binding.binding.session ?? canonical}`)!;
                  // The store dedupes on the whole row, so a title row takes the session header's time: the same name set again
                  // is the same row, and a lost cursor cannot add a copy. A header without a valid time skips the title.
                  if (input.event === "Title") input.at = headerTime(binding.bytes);
                }
                // #839 B2: a Kimi compaction carries the session key Kimi Records use (the wire file); Qwen's is set in extractQwen.
                if (kind === "kimi" && input.event === "Compact") input.session = captureSessionKey(`${kind}:${canonical}`)!;
                if (binding && (!input.at || !binding.permitted || !binding.binding.main || binding.binding.child)) skip();
                // A summary the secret screen would mask is refused whole rather than stored as the marker.
                else if ((input.event === "Title" || input.event === "Compact") && looksSecret(stripPrivateSpans(input.excerpt ?? "")) || !await policy.screen(input)) skip();
                else {
                  guard(); metadataGuard();
                  const now = fstatSync(fd), named = lstatSync(file);
                  if (!same(initial, now) || !same(initial, named) || now.size !== initial.size || now.mtimeMs !== initial.mtimeMs
                    || hash(readBytes(fd, offset, line.length)) !== hash(line)) throw new Error("source changed");
                  // A Pi title is keyed by session and name, so the same name set again adds no row and a new name adds one.
                  const receipt = summary && input.event === "Title" ? hash(`${kind}\n${input.session}\ntitle\n${input.excerpt}`)
                    : hash(`${kind}\n${identity}\n${offset}\n${hash(line)}`);
                  const appended = store().append(input, { receipt });
                  if ("spooled" in appended) result.spooled++;
                  else if (appended.already) skip("alreadyStored");
                  else result.imported++;
                }
              }
            } else skip(position.scope === "foreign" ? "foreign" : permitted ? "nonCapturable" : "other");
            if (recordReader && offset >= recordFrom) {
              if (!known || position.scope !== "own") await intakeRecords(recordReader.finish("record_identity"));
              else {
                const turns = recordReader.read(raw, offset, next, timeOf(raw, kind), permitted, position.protocol);
                await intakeRecords(turns);
                // Only rewind skipped step rows, never an interleaved capture, protocol change or completed turn.
                if (kind === "kimi") {
                  if (recordReader.pendingStepStart === offset) pendingSkips = 1;
                  else if (input || turns.length || raw.type === "metadata") pendingSkips = 0;
                  else if (pendingSkips) pendingSkips++;
                }
              }
            }
          }
          const committed = Math.min(next, recordReader?.pendingStart ?? next);
          position.offset = committed;
          consumed = end + 1;
          // Only screened rows with no capture, identity or turn effect can share a cursor write.
          // Save at every pass boundary. An interruption can replay at most 63 such rows.
          if (inert && recordReader?.pendingStart === undefined && records % 64 !== 0 && records < maxRecords && window.indexOf(10, consumed) >= 0) continue;
          position.anchor = anchor(fd, committed); cursor.save(position);
        }
        // The cursor already points to the open step. Require forward progress even when
        // another source used part of the budget: rotation can visit that source first again.
        if (recordReader && pendingSkips && records === maxRecords && window.indexOf(10, consumed) >= 0 &&
            position.offset > from && position.offset === recordReader.pendingStepStart) {
          result.skipped -= pendingSkips;
        } else if (recordReader) {
          await intakeRecords(recordReader.finish());
          const committed = from + consumed;
          if (committed > position.offset) { position.offset = committed; position.anchor = anchor(fd, committed); cursor.save(position); }
        }
        progressed = position.offset > from;
        if (position.offset < initial.size) sourceRemaining = true;
      } catch (error) {
        stopped = aliasFailure(error); fail("source_unavailable", true);
        if (stopped) break;
      }
      finally {
        try { cursor?.close(); }
        finally {
          if (fd !== undefined) closeSync(fd);
          hasUnreadInput ||= sourceRemaining;
          unfinished ||= sourceRemaining || result.errors > errorsBefore;
          // Only a stable local tail making forward progress can keep the next
          // slice. An append changes the fingerprint and restores ring order.
          const resume = priority.has(sourceId) && !current && progressed && sourceRemaining && (budget <= 0 || records >= maxRecords);
          tour.protocol = priority.has(sourceId) && (current || !progressed) ? "rotation-backfill" : "rotation-v1";
          // Save only a contiguous prefix. Out-of-order attempts may revisit EOF.
          if (!resume) visited.add(sourceId);
          while (covered < left && visited.has(ring[covered]!.id)) {
            tour.identity = ring[covered++]!.id; tour.offset++;
          }
          tour.scope = unfinished ? "own" : "unknown";
          if (!stopped) rotation.save(tour); // The next run visits this source first again.
        }
      }
    }
    unopened = false;
    // Nothing more is stored for a project that is no longer certain.
    if (result.reason === "aliases_unreadable") return result;
    const completeTour = tour.offset >= candidates.length;
    if (kind === "kimi" && options.files === undefined && directory === undefined) {
      // Without a saved position, unread input stalls rotation (#985). An error on a
      // fully read wire adds no work a retry can advance (#994). Keep explicit retries.
      if (!completeTour || hasUnreadInput) limitDiscovery("rotation");
    } else result.remaining ||= !completeTour || unfinished;
    if (completeTour) { tour.offset = 0; tour.scope = "unknown"; rotation.save(tour); }
    // Also recover a cache made unavailable by an earlier interrupted ingest, even at EOF.
    prepareBrief(!preparedThrough, true);
  } catch (error) { fail("scope_changed", aliasFailure(error) && unopened); }
  finally { try { rotation?.close(); } finally { capture?.close(); } }
  return result;
}
