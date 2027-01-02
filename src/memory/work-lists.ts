import { builtInSettings, type SettingReader } from "./settings-file.ts";
import { sqliteWaitMs, STORE_SETTINGS, storeSettings } from "./wait-settings.ts";
import { assertFormatFloor } from "./formats.ts";
import { Database } from "bun:sqlite";
import { boundWal, closeWal } from "./sqlite-wal.ts";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { canonicalJSON, hashJSON } from "./generation.ts";
import { mutationDatabase } from "./mutation.ts";
import { canonicalPath, realPath } from "./platform.ts";
import { looksSecret } from "./screen.ts";
import { stripPrivateDeep, stripPrivateSpans } from "./private-spans.ts";
import { AliasLogError, ensureShardDescriptor, resolveAlias, shardDir } from "./shard.ts";
import { recordBriefPublicationFailure } from "./metrics.ts";
import { machineId, retireAbandonedTempFiles } from "./machine.ts";
import type { WorkBrief, WorkBriefBinding, WorkSegment } from "../brief-work.ts";
import { workBriefBytes, WORK_BRIEF_VIEWS, pruneWorkBriefs, readWorkBrief, reserveWorkBriefSlot, workLogSegments, workPolicyRevision, writeWorkBrief } from "../brief-work.ts";
import { configuredPolicyOptions } from "./config.ts";
import { createStandalonePolicy, type StandalonePolicyOptions } from "./policy.ts";

const SCHEMA = "agent-mem.work-list/v1", ROW_BYTES = 16_384;
const EXISTING_ONLY: unique symbol = Symbol("existing work-list reader");
/** The size of this store's own log segment at one point in time. */
type SegmentSize = { bytes: number; mtimeMs: number };
/** What one append changed: the frontier before and after it, and whether it is the last row the replay would apply. */
type WriteFrame = { prior?: SegmentSize; appended: SegmentSize; ordered: boolean };
export type WorkListFields = Record<string, string | number | boolean | null>;
export type WorkListPolicy = (row: unknown) => boolean | Promise<boolean>;
export interface WorkListSource { source: string; id: string; machine?: string; at?: number }
export interface WorkListView { list: string; fields: WorkListFields; items: { task: string; fields: WorkListFields }[]; closed: boolean }
interface WorkListStoreOptions {
  base: string; project: string; policy: WorkListPolicy; briefPolicyOptions?: () => StandalonePolicyOptions; now?: () => number;
  aliases?: readonly string[]; exact?: boolean; briefProject?: string; timeRemaining?: () => number; busyTimeoutMs?: number; [EXISTING_ONLY]?: true;
  [STORE_SETTINGS]?: SettingReader;
}
interface WorkRow { schema: typeof SCHEMA; project: string; machine: string; at: number; nonce: string; list: string; fields: WorkListFields; source?: WorkListSource; id: string }
interface IndexedRow { row: WorkRow; position: number; order: string }
interface Head { file: string; bytes: number; hash: string }
const forbidden = new Set(["__proto__", "constructor", "prototype"]);
const bounded = (value: unknown, max: number): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const invalid = (): never => { throw new Error("invalid work-list input"); };
function regular(path: string, directory = false): void {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile())) throw new Error("work log path is invalid");
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
interface WorkDirIdentity { path: string; dev: number; ino: number }
function workDirIdentity(dir: string): WorkDirIdentity {
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    // refusal-by-design: operator-knowledge reopen the WorkListStore only after its project work directory is regular and present.
    throw new Error("work-list directory unavailable");
  }
  return { path: realPath(dir), dev: stat.dev, ino: stat.ino };
}
function fieldsOf(input: unknown): WorkListFields {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length > 64 || Object.keys(input).length === 0) return invalid();
  const out: WorkListFields = {};
  for (const [key, value] of Object.entries(input)) {
    if (!bounded(key, 100) || forbidden.has(key) || !(value === null || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value) || typeof value === "string" && value.length <= 8000 && !value.includes("\0"))) return invalid();
    out[key] = value;
  }
  if (Object.hasOwn(out, "task") && !bounded(out.task, 300)) return invalid();
  if (typeof out.task === "string" && Object.hasOwn(out, "status") && out.status !== null && !["todo", "doing", "done", "dropped"].includes(String(out.status))) return invalid();
  return out;
}
function sourceOf(input: unknown): WorkListSource | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !["source", "id", "machine", "at"].includes(key))) return invalid();
  const source = input as WorkListSource;
  if (!bounded(source.source, 500) || !bounded(source.id, 500) || source.machine !== undefined && !bounded(source.machine, 300) || source.at !== undefined && (!Number.isSafeInteger(source.at) || source.at < 0)) return invalid();
  return { source: source.source, id: source.id, ...(source.machine === undefined ? {} : { machine: source.machine }), ...(source.at === undefined ? {} : { at: source.at }) };
}
const preparedRows = new WeakMap<object, { row: WorkRow; policy: WorkListPolicy }>();
const preparedWriters = new WeakMap<WorkListStore, (prepared: object) => Promise<{ id: string; already: boolean }>>();

export type WorkListPreparation = { status: "invalid" } | { status: "policy" } | { status: "ready"; prepared: object };

/** Build and screen the complete immutable row before an importer opens a store that would create a shard. */
export async function prepareWorkListWrite(options: { rawList: unknown; input: unknown; source?: unknown; project: string; machine: string; at: number; nonce: string; policy: WorkListPolicy; check?: () => void }): Promise<WorkListPreparation> {
  options.check?.();
  let row: WorkRow;
  try {
    if (!bounded(options.rawList, 300) || !bounded(options.project, 1000) || !/^[a-f0-9]{16}$/.test(options.machine)
      || !Number.isSafeInteger(options.at) || options.at < 0 || !/^[a-f0-9]{32}$/.test(options.nonce)) return { status: "invalid" };
    const list = stripPrivateSpans(options.rawList).trim();
    if (!bounded(list, 300)) return { status: "invalid" };
    const fields = fieldsOf(stripPrivateDeep(options.input)), origin = sourceOf(options.source);
    const body: Omit<WorkRow, "id"> = { schema: SCHEMA, project: options.project, machine: options.machine, at: options.at,
      nonce: options.nonce, list, fields, ...(origin ? { source: origin } : {}) };
    row = { ...body, id: hashJSON(body) };
    if (Buffer.byteLength(canonicalJSON(row)) > ROW_BYTES) return { status: "invalid" };
    Object.freeze(row.fields); if (row.source) Object.freeze(row.source); Object.freeze(row);
  } catch { return { status: "invalid" }; }
  let allowed = false;
  if (!looksSecret(canonicalJSON(row))) {
    try { allowed = await options.policy(row) === true; } catch (error) { if (error instanceof AliasLogError) throw error; /* Refusal remains a refusal. */ }
  }
  options.check?.();
  if (!allowed) return { status: "policy" };
  const prepared = Object.freeze({});
  preparedRows.set(prepared, { row, policy: options.policy });
  return { status: "ready", prepared };
}

export function writePreparedWorkListRow(store: WorkListStore, prepared: object): Promise<{ id: string; already: boolean }> {
  const write = preparedWriters.get(store);
  if (!write) {
    // refusal-by-design: operator-knowledge retry amem import claude-mem with the prepared row's originating store.
    throw new Error("work-list store is unavailable for a prepared write");
  }
  return write(prepared);
}

const receipt = (row: Pick<WorkRow, "source">): string | null => row.source ? hashJSON({ source: row.source.source, id: row.source.id, machine: row.source.machine ?? null }) : null;
const importPayload = (row: Pick<WorkRow, "list" | "fields" | "source">): string => hashJSON({ list: row.list, fields: row.fields, source: row.source });
/** SQLite BINARY sorts UTF-8, unlike the existing JS UTF-16 replay order. Hex code units retain that order,
 * and the terminator sorts before another code unit so a string prefix still comes first. */
function lexicalKey(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) out += value.charCodeAt(i).toString(16).padStart(4, "0");
  return out + "!";
}
/** Numeric source components compare by value; leading zeroes only break an otherwise equal full source id. */
function sourceKey(value: string): string {
  const parts = (value.match(/\d+|\D+/g) ?? []).map(part => {
    if (!/^\d+$/.test(part)) return lexicalKey(part);
    const digits = part.replace(/^0+(?=\d)/, "");
    return `0030${digits.length.toString().padStart(3, "0")}${digits}!`;
  });
  return parts.join("") + " " + lexicalKey(value);
}
// ponytail: the key spells machine, source and id as 4 hex digits a UTF-16 unit, and the source id twice
// (sourceKey keeps the full id as its tie-break), so a row at the 500-character input limits carries a key
// of several KB. Upgrade path: past a length, replace the full-id tie-break with a fixed-width hash of it.
/** Derived only: timestamp, import/native origin, natural source id, machine, append position, row hash.
 * Fixed-width safe integers and encoded strings let the persisted index supply the legacy replay order. */
function replayKey(row: WorkRow, position: number): string {
  if (!Number.isSafeInteger(position) || position < 0) throw new Error("work index has an invalid append position");
  const source = row.source;
  return [String(row.at).padStart(16, "0"), source ? "0" : "1", lexicalKey(source ? source.machine ?? "" : row.machine),
    lexicalKey(source?.source ?? ""), source ? sourceKey(source.id) : "", row.machine, String(position).padStart(16, "0"), row.id].join(" ");
}

/** Stream log bytes with bounded carry; neither a long history nor an invalid oversized row is loaded at once. */
function scan(path: string, consume?: (text: string, end: number) => void, prefixBytes = 0, check: () => void = () => {}): { bytes: number; hash: string; prefix: string } {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("work log is not a regular file");
  const fd = openSync(path, "r"), buffer = Buffer.alloc(64 * 1024), full = createHash("sha256"), prefix = createHash("sha256"), decoder = new StringDecoder("utf8");
  let bytes = 0, text = "", lineEnd = 0;
  try {
    for (;;) {
      check();
      const n = readSync(fd, buffer, 0, buffer.length, null); if (!n) break;
      const chunk = buffer.subarray(0, n); full.update(chunk);
      if (bytes < prefixBytes) prefix.update(chunk.subarray(0, Math.min(n, prefixBytes - bytes)));
      bytes += n;
      if (consume) {
        text += decoder.write(chunk);
        let end: number;
        while ((end = text.indexOf("\n")) >= 0) {
          check();
          const line = text.slice(0, end); lineEnd += Buffer.byteLength(line + "\n"); text = text.slice(end + 1);
          if (!line || Buffer.byteLength(line) > ROW_BYTES) throw new Error("work log contains an invalid row");
          consume(line, lineEnd);
        }
        if (Buffer.byteLength(text) > ROW_BYTES) throw new Error("work log contains an oversized row");
      }
    }
    check();
    if (consume && (text + decoder.end()).length) throw new Error("work log has an incomplete row");
    return { bytes, hash: full.digest("hex"), prefix: prefix.digest("hex") };
  } finally { closeSync(fd); }
}

/** The same fold `read()` performs, applied to one appended row; lists and items stay in the store's sorted order. */
function applyWorkRow(rows: WorkBrief["rows"], row: { list: string; fields: WorkListFields }): WorkBrief["rows"] {
  let view = rows.find(candidate => candidate.source.list === row.list)?.source;
  if (!view) { view = { list: row.list, fields: {}, items: [], closed: false }; rows.push({ source: view }); }
  const task = row.fields.task;
  let target: WorkListFields = view.fields;
  if (typeof task === "string") {
    const found = view.items.find(item => item.task === task);
    if (found) target = found.fields;
    else { const fields: WorkListFields = {}; view.items.push({ task, fields }); view.items.sort((a, b) => a.task.localeCompare(b.task)); target = fields; }
  }
  for (const [key, value] of Object.entries(row.fields)) if (key !== "task") { if (value === null) delete target[key]; else target[key] = value; }
  view.closed = view.fields.status === "done";
  rows.sort((a, b) => a.source.list.localeCompare(b.source.list));
  return rows;
}

/** Project-scoped append truth; the index and writer lock are independent of generations and capture eviction. */
export class WorkListStore {
  readonly dir: string;
  readonly project: string;
  private readonly base: string;
  private db: Database;
  private mutation: Database;
  private directoryIdentity: WorkDirIdentity | undefined;
  private readonly machine: string;
  private readonly policy: WorkListPolicy;
  private readonly now: () => number;
  private readonly timeRemaining: (() => number) | undefined;
  private readonly busyTimeoutMs: number;
  private readonly existingOnly: boolean;
  private readonly briefProject: string;
  private readonly ephemeral: boolean;
  private readonly readers = new Set<() => void>();
  private closed = false;
  // ponytail: retry after a possible shrink, at most every 128 writes, or after 1024 writes; a size-aware index could refine this.
  private readonly briefRetryWrites = new Map<string, { remaining: number; shrinkCooldown: number; bound: number }>();
  private readonly briefPolicyOptions: (() => StandalonePolicyOptions) | undefined;
  /** #27: the work logs of keys aliased to this project that already have one; read beside this log through their own snapshot cursors, never written. */
  private readonly aliased: WorkListStore[] = [];

  constructor(options: WorkListStoreOptions) {
    if (!bounded(options.project, 1000) || typeof options.policy !== "function") throw new Error("invalid work-list input");
    this.timeRemaining = options.timeRemaining;
    const asked = options.busyTimeoutMs;
    if (asked !== undefined && (!Number.isSafeInteger(asked) || asked < 0 || asked > 3000)) throw new Error("invalid work-list budget");
    // A no-wait open needs no settings, so the native hook path reads nothing here.
    this.busyTimeoutMs = asked === 0 ? 0 : Math.min(asked ?? 3000, sqliteWaitMs(storeSettings(canonicalPath(options.base), options)));
    if (this.timeRemaining !== undefined && typeof this.timeRemaining !== "function") throw new Error("invalid work-list budget");
    this.checkBudget();
    const base = canonicalPath(options.base);
    this.base = base;
    assertFormatFloor(base, "work-lists");
    this.project = options.exact === true ? options.project : resolveAlias(base, options.project);
    this.briefProject = options.briefProject ?? this.project;
    if (!bounded(this.briefProject, 1000)) throw new Error("invalid work-list input");
    this.existingOnly = options[EXISTING_ONLY] === true;
    const logDir = join(shardDir(base, this.project), "work", "log");
    const logStat = lstatSync(logDir, { throwIfNoEntry: false });
    if (logStat && (logStat.isSymbolicLink() || !logStat.isDirectory())) throw new Error("work log path is invalid");
    this.ephemeral = this.existingOnly && !logStat;
    regular(join(base, "projects"), true); regular(shardDir(base, this.project), true);
    this.checkBudget();
    if (!this.existingOnly) ensureShardDescriptor(base, this.project);
    this.dir = join(shardDir(base, this.project), "work");
    regular(this.dir, true); regular(join(this.dir, "log"), true);
    if (!this.existingOnly) {
      // #1085: a writer's open is the first non-hook point that sees the shard record, so an interrupted writer's temp file retires here.
      retireAbandonedTempFiles(join(shardDir(base, this.project), "project.json"));
      mkdirSync(this.dir, { recursive: true, mode: 0o700 }); chmodSync(this.dir, 0o700);
      mkdirSync(join(this.dir, "log"), { recursive: true, mode: 0o700 });
    }
    if (!this.ephemeral && (lstatSync(this.dir).isSymbolicLink() || lstatSync(join(this.dir, "log")).isSymbolicLink())) throw new Error("work log directory is invalid");
    if (!this.ephemeral) this.directoryIdentity = workDirIdentity(this.dir);
    this.checkBudget();
    this.machine = machineId(base).id;
    // #1085: machine.json is swept only after machineId made or found it, so a fresh home retires the residue of a writer that died before linking.
    if (!this.existingOnly) retireAbandonedTempFiles(join(base, "machine.json"));
    this.policy = options.policy; this.briefPolicyOptions = options.briefPolicyOptions; this.now = options.now ?? Date.now;
    if (!this.ephemeral) for (const name of ["mutation-lock.db", "index.db", "index.db-wal", "index.db-shm"]) regular(join(this.dir, name));
    let openedMutation: Database | undefined, openedDb: Database | undefined;
    try {
      this.mutation = openedMutation = this.ephemeral ? new Database(":memory:") : mutationDatabase(this.dir, this.busyTimeoutMs);
      this.checkBudget();
      this.db = openedDb = this.ephemeral ? new Database(":memory:") : new Database(join(this.dir, "index.db"), { create: true });
      if (!this.ephemeral) chmodSync(join(this.dir, "index.db"), 0o600);
      this.initializeIndex();
      for (const alias of options.exact === true ? [] : options.aliases ?? []) {
        this.checkBudget();
        if (alias === this.project || !existsSync(join(shardDir(base, alias), "work", "log"))) continue;
        this.aliased.push(new WorkListStore({ base, project: alias, policy: options.policy, ...(options.now ? { now: options.now } : {}), exact: true,
          timeRemaining: this.timeRemaining, busyTimeoutMs: this.busyTimeoutMs, [STORE_SETTINGS]: builtInSettings, ...(this.existingOnly ? { [EXISTING_ONLY]: true as const } : {}) }));
      }
      this.checkBudget();
    } catch (error) {
      for (const store of this.aliased) try { store.close(); } catch { /* Preserve the construction failure. */ }
      try { openedDb?.close(); } catch { /* Preserve the construction failure. */ }
      try { openedMutation?.close(); } catch { /* Preserve the construction failure. */ }
      throw error;
    }
    preparedWriters.set(this, prepared => this.appendPrepared(prepared));
  }

  private initializeIndex(): void {
    this.db.run(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`); boundWal(this.db);
    const needsSetup = (): boolean => {
      const mode = (this.db.query("PRAGMA journal_mode").get() as { journal_mode?: string } | null)?.journal_mode;
      const operations = this.db.query("PRAGMA table_info(work_ops)").all() as { name: string }[];
      const heads = this.db.query("PRAGMA table_info(work_heads)").all() as { name: string }[];
      const indexes = this.db.query("PRAGMA index_list(work_ops)").all() as { name: string }[];
      return mode?.toLowerCase() !== "wal" || !["id", "at", "machine", "payload", "receipt", "position", "replay"].every(name => operations.some(column => column.name === name))
        || !["file", "bytes", "hash"].every(name => heads.some(column => column.name === name))
        || !indexes.some(index => index.name === "work_receipts") || !indexes.some(index => index.name === "work_replay");
    };
    // The separate existing mutation lock serializes first-open WAL/schema setup. Without it, two first writers can
    // both open index.db and SQLite can return SQLITE_BUSY while they race to enable WAL, before append serialization begins.
    if (needsSetup()) this.mutation.transaction(() => {
      if (!needsSetup()) return;
      const mode = (this.db.query("PRAGMA journal_mode").get() as { journal_mode?: string } | null)?.journal_mode;
      if (mode?.toLowerCase() !== "wal") this.db.run("PRAGMA journal_mode = WAL");
      // The index is disposable. An older derived schema is replayed without changing a log row.
      this.checkBudget();
      const columns = this.db.query("PRAGMA table_info(work_ops)").all() as { name: string }[];
      const headColumns = this.db.query("PRAGMA table_info(work_heads)").all() as { name: string }[];
      const opsNeedRebuild = columns.length > 0 && !["id", "at", "machine", "payload", "receipt", "position"].every(name => columns.some(column => column.name === name));
      const headsNeedRebuild = headColumns.length > 0 && !["file", "bytes", "hash"].every(name => headColumns.some(column => column.name === name));
      const tablePresenceDiffers = Boolean(columns.length) !== Boolean(headColumns.length);
      if (opsNeedRebuild || headsNeedRebuild || tablePresenceDiffers) { this.db.run("DROP TABLE IF EXISTS work_ops"); this.db.run("DROP TABLE IF EXISTS work_heads"); }
      this.db.run("CREATE TABLE IF NOT EXISTS work_ops (id TEXT PRIMARY KEY, at INTEGER NOT NULL, machine TEXT NOT NULL, payload TEXT NOT NULL, receipt TEXT, position INTEGER NOT NULL, replay TEXT NOT NULL DEFAULT '')");
      this.db.run("CREATE INDEX IF NOT EXISTS work_receipts ON work_ops(receipt)");
      this.db.run("CREATE TABLE IF NOT EXISTS work_heads (file TEXT PRIMARY KEY, bytes INTEGER NOT NULL, hash TEXT NOT NULL)");
      // Take the write transaction only when the replay column or its index is missing, so an ordinary open never
      // waits on another process's refresh or rebuild (#383). The check repeats inside the transaction.
      const migrated = () => (this.db.query("PRAGMA table_info(work_ops)").all() as { name: string }[]).some(column => column.name === "replay")
        && (this.db.query("PRAGMA index_list(work_ops)").all() as { name: string }[]).some(index => index.name === "work_replay");
      this.checkBudget();
      if (!migrated()) this.db.transaction(() => {
        this.checkBudget();
        const columns = this.db.query("PRAGMA table_info(work_ops)").all() as { name: string }[];
        if (!columns.some(column => column.name === "replay")) this.db.run("ALTER TABLE work_ops ADD COLUMN replay TEXT NOT NULL DEFAULT ''");
        this.db.run("CREATE INDEX IF NOT EXISTS work_replay ON work_ops(replay)");
      }).immediate();
      this.checkBudget();
    }).immediate();
  }

  private directoryMatches(): boolean {
    if (this.ephemeral || !this.directoryIdentity) return true;
    try {
      const current = workDirIdentity(this.dir);
      return current.path === this.directoryIdentity.path && current.dev === this.directoryIdentity.dev && current.ino === this.directoryIdentity.ino;
    } catch { return false; }
  }

  /** Rebind to a replacement work directory only after the old lock transaction has rolled back. */
  private reopenChangedDirectory(): void {
    if (this.ephemeral) {
      // refusal-by-design: operator-knowledge reopen the store from the current project shard before retrying a work-list operation.
      throw new Error("work-list directory changed; reopen the store");
    }
    let identity: WorkDirIdentity;
    const mutationFile = join(this.dir, "mutation-lock.db"), indexFile = join(this.dir, "index.db");
    try {
      identity = workDirIdentity(this.dir);
      const log = lstatSync(join(this.dir, "log"));
      for (const path of [mutationFile, indexFile]) {
        const stat = lstatSync(path);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          // refusal-by-design: operator-knowledge restore a regular work database, then reopen the store from the current project shard.
          throw new Error("replacement database is not a regular file");
        }
      }
      if (log.isSymbolicLink() || !log.isDirectory()) {
        // refusal-by-design: operator-knowledge restore the project's work/log directory, then reopen the store.
        throw new Error("replacement work log is unavailable");
      }
    } catch (error) {
      // refusal-by-design: operator-knowledge restore the current project shard, then retry the work-list operation with a new store.
      throw new Error("work-list directory changed; reopen the store", { cause: error });
    }
    // Read-only iterators own stable snapshots. Let in-flight reads finish on the moved inode instead of returning a short success.
    try { this.db.close(); } catch { /* the path identity already changed; do not mutate the moved index */ }
    try { this.mutation.close(); } catch { /* the path identity already changed; do not mutate the moved lock */ }
    let mutation: Database | undefined, db: Database | undefined;
    try {
      mutation = new Database(mutationFile, { readwrite: true, create: false });
      mutation.run(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`);
      db = new Database(indexFile, { readwrite: true, create: false });
      this.mutation = mutation; this.db = db;
      this.initializeIndex();
      this.directoryIdentity = identity;
    } catch (error) {
      try { db?.close(); } catch { /* preserve the open failure */ }
      try { mutation?.close(); } catch { /* preserve the open failure */ }
      // refusal-by-design: operator-knowledge restore the current project shard, then retry the work-list operation with a new store.
      throw new Error("work-list directory changed; reopen the store", { cause: error });
    }
  }

  private checkBudget(): void {
    if (this.timeRemaining) {
      const remaining = this.timeRemaining();
      if (!Number.isFinite(remaining) || remaining <= 0) throw new Error("work-list read deadline");
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    let failure: unknown;
    for (const close of [...this.readers, () => { if (!this.ephemeral && this.directoryMatches()) closeWal(this.db); this.db.close(); }, () => this.mutation.close(), ...this.aliased.map(store => () => store.close())]) {
      try { close(); } catch (error) { failure ??= error; }
    }
    if (failure !== undefined) throw failure;
  }
  private locked<T>(run: () => T): T {
    if (this.closed) throw new Error("work-list store is closed");
    for (let attempt = 0; ; attempt++) {
      this.checkBudget();
      let started = false;
      try {
        return this.mutation.transaction(() => {
          if (!this.directoryMatches()) {
            // refusal-by-design: operator-knowledge re-open the store after its project work directory is replaced.
            throw new Error("work-list directory changed before operation");
          }
          started = true;
          const result = run();
          if (!this.directoryMatches()) {
            // refusal-by-design: operator-knowledge re-open the store after its project work directory changes during an operation.
            throw new Error("work-list directory changed during operation; reopen the store");
          }
          this.checkBudget();
          return result;
        }).immediate();
      } catch (error) {
        if (!started && attempt === 0 && !this.directoryMatches()) { this.reopenChangedDirectory(); continue; }
        throw error;
      }
    }
  }
  private decode(text: string): WorkRow {
    try {
      const row = JSON.parse(text) as WorkRow;
      if (!row || row.schema !== SCHEMA || row.project !== this.project || !/^[a-f0-9]{16}$/.test(row.machine) || !Number.isSafeInteger(row.at) || row.at < 0 || !/^[a-f0-9]{32}$/.test(row.nonce) || !bounded(row.list, 300) || !/^[a-f0-9]{64}$/.test(row.id) || Object.keys(row).some(key => !["schema", "project", "machine", "at", "nonce", "list", "fields", "source", "id"].includes(key))) throw new Error();
      fieldsOf(row.fields); sourceOf(row.source);
      const { id, ...body } = row;
      if (hashJSON(body) !== id || Buffer.byteLength(text) > ROW_BYTES) throw new Error();
      return row;
    } catch { throw new Error("work log contains an invalid hashed row"); }
  }
  private index(row: WorkRow, position: number): void {
    this.checkBudget();
    const key = receipt(row);
    if (key) for (const prior of this.db.query("SELECT payload FROM work_ops WHERE receipt = ?").iterate(key) as Iterable<{ payload: string }>) {
      this.checkBudget();
      if (importPayload(this.decode(prior.payload)) !== importPayload(row)) throw new Error("work log contains conflicting source receipts");
    }
    this.db.query("INSERT OR IGNORE INTO work_ops (id, at, machine, payload, receipt, position, replay) VALUES (?, ?, ?, ?, ?, ?, ?)").run(row.id, row.at, row.machine, canonicalJSON(row), key, position, replayKey(row, position));
  }
  private refresh(force = false): void {
    this.checkBudget();
    if (this.ephemeral) return;
    const files = readdirSync(join(this.dir, "log")).sort((a, b) => { this.checkBudget(); return a < b ? -1 : a > b ? 1 : 0; });
    if (files.some(file => !/^[a-f0-9]{16}\.jsonl$/.test(file))) throw new Error("work log has an invalid segment name");
    const heads = new Map((this.db.query("SELECT file, bytes, hash FROM work_heads").all() as Head[]).map(head => [head.file, head]));
    const scans = new Map(files.map(file => [file, scan(join(this.dir, "log", file), undefined, heads.get(file)?.bytes ?? 0, () => this.checkBudget())]));
    const reset = force || [...heads].some(([file, head]) => !scans.has(file) || scans.get(file)!.bytes < head.bytes || scans.get(file)!.prefix !== head.hash);
    this.db.transaction(() => {
      if (reset) { this.db.run("DELETE FROM work_ops"); this.db.run("DELETE FROM work_heads"); }
      for (const file of files) {
        this.checkBudget();
        const old = reset ? 0 : heads.get(file)?.bytes ?? 0, current = scans.get(file)!;
        if (old !== current.bytes) scan(join(this.dir, "log", file), (line, end) => { if (end > old) this.index(this.decode(line), end); }, 0, () => this.checkBudget());
        const head = heads.get(file);
        if (reset || !head || head.bytes !== current.bytes || head.hash !== current.hash) this.db.query("INSERT OR REPLACE INTO work_heads (file, bytes, hash) VALUES (?, ?, ?)").run(file, current.bytes, current.hash);
      }
      // Old readers may rebuild/append this disposable index without the additive replay column. Backfill one
      // row at a time, including on an otherwise unchanged refresh; no payload history is materialized.
      const missing = this.db.query("SELECT id, payload, position FROM work_ops WHERE replay = '' LIMIT 1");
      const update = this.db.query("UPDATE work_ops SET replay = ? WHERE id = ?");
      for (;;) {
        this.checkBudget();
        const old = missing.get() as { id: string; payload: string; position: number } | null;
        if (!old) break;
        update.run(replayKey(this.decode(old.payload), old.position), old.id);
      }
      this.checkBudget();
    }).immediate();
  }
  rebuild(): void { this.locked(() => this.refresh(true)); }
  private async permitted(row: WorkRow, policy: WorkListPolicy = this.policy): Promise<boolean> {
    this.checkBudget();
    if (looksSecret(canonicalJSON(row))) return false;
    const copy = structuredClone(row); Object.freeze(copy.fields); if (copy.source) Object.freeze(copy.source); Object.freeze(copy);
    let allowed = false;
    try { allowed = await policy(copy) === true; } catch (error) { if (error instanceof AliasLogError) throw error; /* Refusal remains a refusal. */ }
    this.checkBudget();
    return allowed;
  }

  /** An ordered, stable read snapshot. The separate read-only connection never holds the mutation lock across
   * a host policy await, so a concurrent append succeeds without changing this read's history frontier. */
  private operations(): IterableIterator<IndexedRow> {
    if (this.ephemeral) return [][Symbol.iterator]();
    let opened: Database | undefined;
    let state: { db: Database; rows: IterableIterator<{ payload: string; position: number; replay: string }>; first: IteratorResult<{ payload: string; position: number; replay: string }> };
    try { state = this.locked(() => {
      this.refresh();
      regular(join(this.dir, "index.db"));
      const db = opened = new Database(join(this.dir, "index.db"), { readonly: true });
      try {
        db.run(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`); db.run("PRAGMA cache_size = -2048"); db.run("PRAGMA mmap_size = 0");
        this.checkBudget();
        db.run("BEGIN");
        const rows = db.query("SELECT payload, position, replay FROM work_ops ORDER BY replay").iterate() as IterableIterator<{ payload: string; position: number; replay: string }>;
        return { db, rows, first: rows.next() }; // Establish the snapshot before releasing the writer lock.
      } catch (error) { opened = undefined; db.close(); throw error; }
    }); }
    // The mutation transaction's COMMIT can fail after the snapshot connection opened; close it then (#383).
    catch (error) { opened?.close(); throw error; }
    let first = true, closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      this.readers.delete(close);
      try { state.rows.return?.(); } finally { try { state.db.run("ROLLBACK"); } finally { state.db.close(); } }
    };
    this.readers.add(close);
    return {
      next: () => {
        if (closed) return { done: true, value: undefined };
        try {
          this.checkBudget();
          const next = first ? state.first : state.rows.next(); first = false;
          this.checkBudget();
          if (next.done) { close(); return { done: true, value: undefined }; }
          return { done: false, value: { row: this.decode(next.value.payload), position: next.value.position, order: next.value.replay } };
        } catch (error) { close(); throw error; }
      },
      return: () => { close(); return { done: true, value: undefined }; },
      [Symbol.iterator]() { return this; },
    };
  }

  /** #27: this log and the aliased keys' logs as one stream in replay order. Each store streams its own snapshot cursor ordered by the derived replay key, so a k-way merge needs no sort and no ceiling. The merge ends the cursors it opened. */
  private merged(): IterableIterator<IndexedRow> {
    if (!this.aliased.length) return this.operations();
    const cursors: IterableIterator<IndexedRow>[] = [];
    try { for (const store of [this, ...this.aliased]) cursors.push(store.operations()); }
    catch (error) { for (const cursor of cursors) cursor.return?.(); throw error; }
    let heads: IteratorResult<IndexedRow>[];
    try { heads = cursors.map(cursor => { this.checkBudget(); return cursor.next(); }); }
    catch (error) { for (const cursor of cursors) try { cursor.return?.(); } catch { /* Preserve the first failure. */ } throw error; }
    const end = () => { for (const cursor of cursors) { try { cursor.return?.(); } catch { /* the first failure is the one reported */ } } };
    return {
      next: () => {
        try {
          this.checkBudget();
          let pick = -1;
          for (let i = 0; i < heads.length; i++) {
            this.checkBudget();
            const head = heads[i]!;
            if (!head.done && (pick < 0 || head.value.order < (heads[pick]! as IteratorYieldResult<IndexedRow>).value.order)) pick = i;
          }
          if (pick < 0) { end(); return { done: true, value: undefined }; }
          const out = heads[pick]! as IteratorYieldResult<IndexedRow>;
          heads[pick] = cursors[pick]!.next();
          return { done: false, value: out.value };
        } catch (error) { end(); throw error; }
      },
      return: () => { end(); return { done: true, value: undefined }; },
      [Symbol.iterator]() { return this; },
    };
  }

  async write(rawList: string, input: WorkListFields, source?: WorkListSource): Promise<{ id: string; already: boolean }> {
    if (this.existingOnly) {
      // refusal-by-design: operator-knowledge this existing-only work-list handle cannot perform writes.
      throw new Error("work-list reader cannot write");
    }
    const origin = sourceOf(source);
    const at = origin?.at ?? this.locked(() => {
      this.refresh();
      const previous = this.db.query("SELECT max(at) AS at FROM work_ops WHERE machine = ?").get(this.machine) as { at: number | null };
      return Math.max(this.now(), (previous.at ?? -1) + 1);
    });
    if (!Number.isSafeInteger(at) || at < 0) return invalid();
    const prepared = await prepareWorkListWrite({ rawList, input, source: origin, project: this.project, machine: this.machine, at,
      nonce: randomBytes(16).toString("hex"), policy: this.policy, check: () => this.checkBudget() });
    if (prepared.status === "invalid") return invalid();
    if (prepared.status === "policy") throw new Error("work-list privacy policy refused the write");
    return writePreparedWorkListRow(this, prepared.prepared);
  }

  private async appendPrepared(prepared: object): Promise<{ id: string; already: boolean }> {
    if (this.existingOnly) {
      // refusal-by-design: operator-knowledge this existing-only work-list handle cannot perform writes.
      throw new Error("work-list reader cannot write");
    }
    const value = preparedRows.get(prepared);
    if (!value || value.policy !== this.policy || value.row.project !== this.project || value.row.machine !== this.machine) {
      // refusal-by-design: operator-knowledge retry amem import claude-mem after the prepared row and store bindings agree.
      throw new Error("prepared work-list row does not match this store");
    }
    const row = value.row;
    const log = join(this.dir, "log", `${this.machine}.jsonl`);
    let frame: WriteFrame | undefined;
    const stored = this.locked(() => {
      this.refresh();
      const key = receipt(row);
      if (key) {
        const found = this.db.query("SELECT payload FROM work_ops WHERE receipt = ? ORDER BY id LIMIT 1").get(key) as { payload: string } | null;
        if (found) {
          const prior = this.decode(found.payload);
          if (importPayload(prior) !== importPayload(row)) throw new Error("work-list source receipt conflicts with an earlier import");
          return { id: prior.id, already: true };
        }
      }
      // No metadata changes after screening: the derived index records same-machine append order.
      regular(log);
      const before = lstatSync(log, { throwIfNoEntry: false });
      const prior = before ? { bytes: before.size, mtimeMs: before.mtimeMs } : undefined;
      appendFileSync(log, canonicalJSON(row) + "\n", { mode: 0o600 });
      const after = lstatSync(log);   // the frontier this append alone reached, read under the same lock
      this.refresh();
      frame = { prior, appended: { bytes: after.size, mtimeMs: after.mtimeMs }, ordered: this.ordered(row, after.size) };
      return { id: row.id, already: false };
    });
    if (!stored.already) await this.publishBrief(row, frame);
    return stored;
  }

  /** The one write a fold may apply last: an imported row carrying a historical `at` sorts before rows already reduced. */
  private ordered(row: WorkRow, position: number): boolean {
    const order = replayKey(row, position);
    return [this, ...this.aliased].every(store => {
      const latest = store.db.query("SELECT max(replay) AS replay FROM work_ops").get() as { replay: string | null } | null;
      return !latest?.replay || order >= latest.replay;
    });
  }

  /**
   * Off-hook derived publication for the session-start work section. The common case folds the row just appended into the
   * cached views (a few hundred microseconds); a rebuild reads the whole log and is kept for a foreign or first frontier.
   * The file always records the frontier its rows were read at, so a row another writer appended in between can only make
   * the snapshot stale, never make it claim content it does not hold.
   */
  async publishBrief(row?: WorkRow, frame?: WriteFrame): Promise<void> {
    try {
      const home = configuredPolicyOptions(this.base);
      await this.publishPolicyBrief(home, undefined, row, frame);
      if (this.briefPolicyOptions) {
        const effective = this.briefPolicyOptions();
        const revision = workPolicyRevision(effective);
        if (revision !== workPolicyRevision(home)) await this.publishPolicyBrief(effective, revision, row, frame);
      }
    } catch { recordBriefPublicationFailure(this.base, "work", "write_failed"); }
  }

  private async publishPolicyBrief(options: StandalonePolicyOptions, revision: string | undefined, row?: WorkRow, frame?: WriteFrame): Promise<void> {
    const key = revision ?? "home", failed = this.briefRetryWrites.get(key);
    // #1129: a raised brief.work_bytes may fit the set that failed, so the backoff holds only under the bound it failed at.
    const retry = failed && workBriefBytes(this.base) <= failed.bound ? failed : undefined;
    const shrink = !!row && Object.values(row.fields).some(value => value === null);
    const shrinkRetry = !!retry && shrink && retry.shrinkCooldown <= 0;
    if (retry && retry.remaining > 1 && !shrinkRetry) {
      this.briefRetryWrites.set(key, { ...retry, remaining: retry.remaining - 1, shrinkCooldown: Math.max(0, retry.shrinkCooldown - 1) });
      return;
    }
    this.briefRetryWrites.delete(key);
    const standalone = createStandalonePolicy({ denyPaths: options.denyPaths, piiPatterns: options.piiPatterns });
    const segments = workLogSegments(this.base, this.project, this.aliased.map(store => store.project));
    if (!segments) return recordBriefPublicationFailure(this.base, "work", "source_unavailable");
    const binding = { base: this.base, project: this.briefProject, machine: this.machine, ...(revision ? { revision } : {}) };
    const policy = workPolicyRevision(options);
    if (row && frame?.prior && frame.ordered) {
      const cached = readWorkBrief(binding), allowed = await this.permitted(row, input => standalone.screenStandalone(input));
      const holds = !allowed || !cached?.truncated || cached.rows.some(item => item.source.list === row.list);
      if (cached && holds && cached.policy === policy
        && JSON.stringify(cached.segments) === JSON.stringify(this.frontier(segments, frame.prior))
        && JSON.stringify(segments) === JSON.stringify(this.frontier(segments, frame.appended))) {
        const rows = allowed ? applyWorkRow(cached.rows, row) : cached.rows;
        if (rows.length <= WORK_BRIEF_VIEWS) { this.publish(binding, { ...cached, segments, rows }, key, shrinkRetry); return; }
      }
    }
    const views = await this.read(undefined, true, input => standalone.screenStandalone(input));
    const rest = workLogSegments(this.base, this.project, this.aliased.map(store => store.project));
    if (!rest || JSON.stringify(segments) !== JSON.stringify(rest)) return recordBriefPublicationFailure(this.base, "work", "frontier_changed");
    if (revision && (!this.briefPolicyOptions || workPolicyRevision(this.briefPolicyOptions()) !== revision)) return recordBriefPublicationFailure(this.base, "work", "binding_changed");
    this.publish(binding, { schema: "agent-mem.brief-work/v1", project: this.briefProject, segments, policy,
      rows: views.slice(0, WORK_BRIEF_VIEWS).map(source => ({ source })), truncated: views.length > WORK_BRIEF_VIEWS }, key, shrinkRetry);
  }

  /** Publication and revision eviction share the work mutation lock. */
  private publish(binding: WorkBriefBinding, brief: WorkBrief, key: string, shrinkRetry: boolean): boolean {
    const owner = [this, ...this.aliased].find(store => store.project === binding.project);
    if (!owner) return recordBriefPublicationFailure(this.base, "work", "source_unavailable"), false;
    const bound = workBriefBytes(this.base);
    const written = owner.locked(() => {
      if (binding.revision && Buffer.byteLength(JSON.stringify(brief) + "\n") <= workBriefBytes(binding.base)) reserveWorkBriefSlot(binding);
      const ok = writeWorkBrief(binding, brief);
      if (ok && binding.revision) pruneWorkBriefs(binding);
      return ok;
    });
    if (!written) {
      recordBriefPublicationFailure(this.base, "work", "byte_bound");
      this.briefRetryWrites.set(key, { remaining: 1024, shrinkCooldown: shrinkRetry ? 128 : 0, bound });
      if (this.briefRetryWrites.size > 5) this.briefRetryWrites.delete(this.briefRetryWrites.keys().next().value!);
    }
    return written;
  }

  /** This log's own segment rewritten to one observed size, so a cached frontier can be compared against a single write. */
  private frontier(segments: WorkSegment[], own: SegmentSize): WorkSegment[] {
    const file = `${this.machine}.jsonl`;
    return segments.map(segment => segment.key !== this.project || segment.file !== file ? segment
      : { ...segment, bytes: own.bytes, mtimeMs: own.mtimeMs });
  }

  /** `policy` screens this read instead of the store's own: the off-hook snapshot uses the standalone policy, never an interactive host prompt. */
  async read(rawList?: string, includeClosed = false, policy?: WorkListPolicy): Promise<WorkListView[]> {
    this.checkBudget();
    if (rawList !== undefined && !bounded(rawList, 300) || typeof includeClosed !== "boolean") return invalid();
    const list = rawList === undefined ? undefined : stripPrivateSpans(rawList).trim();   // the same name a write stored
    if (list !== undefined && !bounded(list, 300)) return invalid();
    const rows = this.merged();
    const views = new Map<string, { fields: WorkListFields; items: Map<string, WorkListFields> }>();
    // ponytail: memory scales with the current distinct lists/items/fields, not historical operations. A caller
    // requesting an enormous current result still needs that result's memory; paged views are the upgrade path.
    try {
      for (const { row } of rows) {
        this.checkBudget();
        const allowed = await this.permitted(row, policy);
        if (this.closed) throw new Error("work-list store is closed");
        if (!allowed) continue;
        if (list !== undefined && row.list !== list) continue;
        let view = views.get(row.list); if (!view) { view = { fields: {}, items: new Map() }; views.set(row.list, view); }
        const task = row.fields.task;
        const target = typeof task === "string" ? view.items.get(task) ?? {} : view.fields;
        if (typeof task === "string") view.items.set(task, target);
        for (const [key, value] of Object.entries(row.fields)) if (key !== "task") { this.checkBudget(); if (value === null) delete target[key]; else target[key] = value; }
      }
    } finally { rows.return?.(); }
    this.checkBudget();
    const result = [...views].sort(([a], [b]) => { this.checkBudget(); return a.localeCompare(b); }).flatMap(([name, view]) => {
      this.checkBudget();
      const closed = view.fields.status === "done";
      return closed && !includeClosed ? [] : [{ list: name, fields: view.fields, items: [...view.items].sort(([a], [b]) => { this.checkBudget(); return a.localeCompare(b); }).map(([task, fields]) => { this.checkBudget(); return { task, fields }; }), closed }];
    });
    this.checkBudget();
    return result;
  }
}

/** Open work history only when this project or one of its aliases already has a log directory. Reads of an absent
 * project remain in memory and never write its descriptor or create its work folder. */
export function openWorkListStoreIfPresent(options: { base: string; project: string; policy: WorkListPolicy; briefPolicyOptions?: () => StandalonePolicyOptions; now?: () => number; aliases?: readonly string[]; briefProject?: string; timeRemaining?: () => number; busyTimeoutMs?: number; [STORE_SETTINGS]?: SettingReader }): WorkListStore | undefined {
  const base = canonicalPath(options.base), project = resolveAlias(base, options.project);
  const keys = [project, ...(options.aliases ?? []).filter(alias => alias !== project)];
  const present = keys.some(key => {
    const path = join(shardDir(base, key), "work", "log"), stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return false;
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("work log path is invalid");
    return true;
  });
  return present ? new WorkListStore({ ...options, project, [EXISTING_ONLY]: true }) : undefined;
}
