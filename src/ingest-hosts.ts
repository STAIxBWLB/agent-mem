import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, openSync, opendirSync, readSync, constants, chmodSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CaptureStore, type CaptureInput } from "./memory/capture.ts";
import { openCaptureStoreIfPresent } from "./memory/capture-open.ts";
import { memoryHome } from "./memory/home.ts";
import { canonicalPath, realPath } from "./memory/platform.ts";
import { createStandalonePolicy, type StandalonePolicyOptions } from "./memory/policy.ts";
import { configuredPolicyOptions, recordsEnabled } from "./memory/config.ts";
import { captureSessionKey, RecordNormalizationRefusal, withholdToolArguments } from "./memory/capture-input.ts";
import { stripPrivateSpans } from "./memory/private-spans.ts";
import { looksSecret } from "./memory/screen.ts";
import { parseRecordLines, recordIntakeCounts, recordRefusal, type RecordIntakeCounts } from "./hook-record.ts";
import { memoryProjectKey } from "./memory/project.ts";
import { AliasLogError, aliasWatch, effectiveAliases, shardDir, shardKeyHash } from "./memory/shard.ts";
import { replayGemini } from "./gemini-transcript.ts";
export { replayGemini } from "./gemini-transcript.ts";

/**
 * #647: session transcript capture for OpenCode, Gemini CLI and Antigravity (agy). Owner decisions 2026-11-28 (#647 D3, D4):
 * a session is attributed as a whole to the one project directory it is bound to (any other session is skipped), and only
 * messages final at read time are captured, keyed by session and message id, never retracted. Native stores are read only:
 * a JSONL file through one non-following descriptor, a SQLite store from its main file and committed WAL frames in memory, so no -wal,
 * -shm or journal file is ever created in the host's data directory. No watcher, daemon, model or network call.
 * Sources (verified 2026-11-28 against the installed CLIs, structure only):
 * - Gemini CLI 0.67.0 packages/core/src/services/chatRecordingService.ts: `<home>/.gemini/tmp/<slug>/chats/session-*.jsonl`,
 *   a header {sessionId, projectHash, startTime, kind, directories?}, message records {id, timestamp, type, content}, and
 *   `$set.messages`, `$patch` and `$rewindTo` records replayed here like the native loader; `<slug>/.project_root` holds the cwd.
 * - OpenCode 1.19.5 `<xdgData>/opencode/opencode.db`: session(directory, time_updated), message(data.role, data.finish, data.time),
 *   part(data.type text|tool).
 * - Antigravity CLI 1.5.18 `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl` steps {step_index,
 *   source, type, status, created_at, content, tool_calls}, and conversation_summaries.db(conversation_id, workspace_uris, status).
 */
export type HostIngestKind = "opencode" | "gemini" | "agy";
export const HOST_INGEST_KINDS: readonly HostIngestKind[] = ["opencode", "gemini", "agy"];
export interface HostIngestOptions {
  cwd: string; base?: string; env?: NodeJS.ProcessEnv;
  /** Gemini SessionEnd hook: exactly this transcript, as the host passes it on stdin. */
  transcript?: string;
  since?: string; policy?: StandalonePolicyOptions;
  /** Tests pin the clock for the OpenCode quiet delay. */
  now?: () => number;
}
export interface HostIngestReceipt {
  files: number; read: number; imported: number; skipped: number; spooled: number; remaining: boolean; errors: number;
  reason?: "source_bound" | "source_unavailable" | "schema_or_time" | "cursor_busy" | "scope_changed" | "aliases_unreadable" | "unsupported_version";
  /** Sessions not bound to exactly one project directory (#647 D3), and sessions bound to another project. */
  unattributed?: number;
  records?: RecordIntakeCounts;
}

const MAX_SOURCE_BYTES = 16 * 1024 * 1024, MAX_DB_BYTES = 64 * 1024 * 1024, MAX_SESSIONS = 256, MAX_MESSAGES = 4096, MAX_DISCOVERY = 4096;
// ponytail: cap Antigravity summary scan at 65,536 rows within the 64 MiB DB bound; switch to a project-filtered SQL query or cursor if stores exceed this.
const MAX_AGY_SUMMARIES = 65_536;
/** OpenCode rows are rewritten while a reply streams; a finished assistant message is taken only once its session has been quiet this long. */
export const OPENCODE_QUIET_MS = 30_000;
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const object = (value: unknown): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);
const utf8 = new TextDecoder("utf-8", { fatal: true });
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
const iso = (value: unknown): string | undefined => {
  const millis = typeof value === "number" && Number.isFinite(value) ? value : typeof value === "string" && /^\d{4}-\d\d-\d\dT/.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(millis)) return undefined;
  try { return new Date(millis).toISOString(); } catch { return undefined; }
};
function expandHome(value: string): string {
  return value === "~" ? homedir() : value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
}

/** One regular, singly linked, non-symlink file read whole through one descriptor, within a byte bound; any other file reads as unavailable. */
const UNAVAILABLE = new Error("");
function readPublic(file: string, max: number): { bytes: Buffer; stat: Stats } {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd), named = lstatSync(file);
    // Callers catch this and report the `source_unavailable` reason; it never reaches a person.
    if (!stat.isFile() || stat.nlink !== 1 || !same(stat, named) || named.isSymbolicLink() || stat.size > max) throw UNAVAILABLE;
    const bytes = Buffer.alloc(stat.size); let read = 0;
    while (read < stat.size) { const n = readSync(fd, bytes, read, stat.size - read, read); if (n <= 0) break; read += n; }
    return { bytes: bytes.subarray(0, read), stat };
  } finally { closeSync(fd); }
}
function walChecksum(buf: Uint8Array, start: number, len: number, s0: number, s1: number, bigEndian: boolean): [number, number] {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let i = start; i < start + len; i += 8) {
    const x0 = view.getUint32(i, !bigEndian);
    const x1 = view.getUint32(i + 4, !bigEndian);
    s0 = (s0 + x0 + s1) >>> 0;
    s1 = (s1 + x1 + s0) >>> 0;
  }
  return [s0, s1];
}
function applyWal(main: Uint8Array, wal: Uint8Array, pageSize: number): Uint8Array | undefined {
  if (wal.length < 32) return undefined;
  const view = new DataView(wal.buffer, wal.byteOffset, wal.byteLength);
  const magic = view.getUint32(0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) return undefined;
  const bigEndian = magic === 0x377f0683;
  if (view.getUint32(4) !== 3007000 || view.getUint32(8) !== pageSize) return undefined;
  const salt1 = view.getUint32(16), salt2 = view.getUint32(20), hck0 = view.getUint32(24), hck1 = view.getUint32(28);
  const [c0, c1] = walChecksum(wal, 0, 24, 0, 0, bigEndian);
  if (c0 !== hck0 || c1 !== hck1) return undefined;
  const frameSize = 24 + pageSize;
  if ((wal.length - 32) % frameSize !== 0) return undefined;
  let s0 = c0, s1 = c1, finalPages = Math.floor(main.length / pageSize);
  const pending = new Map<number, Uint8Array>(), applied = new Map<number, Uint8Array>();
  let oldTail = false;
  for (let off = 32; off + frameSize <= wal.length; off += frameSize) {
    const pgno = view.getUint32(off), dbPages = view.getUint32(off + 4);
    if (view.getUint32(off + 8) !== salt1 || view.getUint32(off + 12) !== salt2) { oldTail = true; continue; }
    // SQLite can leave an older generation at the end. A current frame after
    // a salt gap makes the committed prefix ambiguous, so refuse the image.
    if (oldTail) return undefined;
    [s0, s1] = walChecksum(wal, off, 8, s0, s1, bigEndian);
    [s0, s1] = walChecksum(wal, off + 24, pageSize, s0, s1, bigEndian);
    if (s0 !== view.getUint32(off + 16) || s1 !== view.getUint32(off + 20)) return undefined;
    if (pgno === 0) return undefined;
    pending.set(pgno, wal.subarray(off + 24, off + 24 + pageSize));
    if (dbPages > 0) {
      for (const [page, data] of pending) applied.set(page, data);
      pending.clear();
      finalPages = dbPages;
    }
  }
  if (finalPages < 1 || finalPages * pageSize > MAX_DB_BYTES) return undefined;
  const image = new Uint8Array(finalPages * pageSize);
  image.set(main.subarray(0, Math.min(main.length, image.length)));
  for (const [pgno, data] of applied) if (pgno <= finalPages) image.set(data, (pgno - 1) * pageSize);
  return image;
}
function unchangedFile(before: Stats | undefined, after: Stats | undefined): boolean {
  if (!before || !after) return before === after;
  return after.isFile() && after.nlink === 1 && same(before, after) && before.size === after.size
    && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}
/**
 * A SQLite store opened from an in-memory copy of its main file (with any committed WAL frames replayed in memory): nothing is created or
 * written in the host's directory. A store whose WAL cannot be safely replayed reports `walPending` instead of falling back to stale data.
 */
function snapshotDatabase(file: string, wal = lstatSync(`${file}-wal`, { throwIfNoEntry: false })): { db: Database; stat: Stats } | { walPending: true } {
  if (wal && (!wal.isFile() || wal.nlink !== 1 || wal.size > MAX_DB_BYTES)) return { walPending: true };
  const { bytes, stat } = readPublic(file, MAX_DB_BYTES);
  // Even an initially absent or empty WAL can receive a commit during the main read.
  let walRead: ReturnType<typeof readPublic> | undefined;
  try {
    if (wal?.size) {
      walRead = readPublic(`${file}-wal`, MAX_DB_BYTES);
      if (!unchangedFile(wal, walRead.stat) || walRead.bytes.length !== wal.size) return { walPending: true };
    }
    if (bytes.length !== stat.size || !unchangedFile(stat, lstatSync(file, { throwIfNoEntry: false }))
      || !unchangedFile(wal, lstatSync(`${file}-wal`, { throwIfNoEntry: false }))) return { walPending: true };
  } catch { return { walPending: true }; }
  if (bytes.length < 100 || Buffer.from(bytes.subarray(0, 16)).toString("latin1") !== "SQLite format 3\0") throw UNAVAILABLE;
  const rawPageSize = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(16);
  const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) throw UNAVAILABLE;
  let image: Uint8Array;
  if (walRead) {
    const merged = applyWal(bytes, walRead.bytes, pageSize);
    if (!merged) return { walPending: true };
    image = merged;
  } else {
    image = new Uint8Array(bytes);
  }
  // WAL mode is a header flag; an in-memory image must use rollback mode or SQLite reaches for the sidecar files.
  if (image[18] === 2) image[18] = 1;
  if (image[19] === 2) image[19] = 1;
  try {
    const db = Database.deserialize(image, { readonly: true });
    db.run("PRAGMA busy_timeout = 0");
    return { db, stat };
  } catch (error) {
    if (wal && wal.size > 0) return { walPending: true };
    throw error;
  }
}

// A replaced capture.db invalidates both the discovery stamp and its cached message IDs.
// Keep the existing { stamp, ids } format. Untagged stamps still work on an intact store.
function captureIdentity(dir: string): string {
  const s = lstatSync(join(dir, "capture.db"), { bigint: true });
  return "db-" + hash(`${s.dev}:${s.ino}:${s.birthtimeNs}`) + ":";
}
function existingCapture(base: string, project: string, cwd: string) {
  const store = openCaptureStoreIfPresent({ memoryDir: base, project, cwd, readOnly: true, recentReadRows: true, maxReadRows: 1 });
  if (!store) return;
  try {
    const dir = join(store.dir, "ingest"), stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw UNAVAILABLE;
    return { dir, identity: captureIdentity(store.dir) };
  } finally { store.close(); }
}

// ponytail: one opaque next-summary digest per project, bounded by the 65,536-row discovery window.
// A larger store would need a paged host query. The hint never authorizes a read or marks a row seen.
function agyPosition(base: string, project: string, root: string) {
  const parent = join(base, "ingest-pending"), dir = join(parent, shardKeyHash(project)), file = join(dir, "agy-next.json");
  const digest = (id: string) => hash(JSON.stringify([project, root, id]));
  const safe = (create: boolean) => {
    for (const path of [base, parent, dir]) {
      if (create && !lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { recursive: path === base, mode: 0o700 });
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat?.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & (path === base ? 0o022 : 0o077))) return false;
    }
    const stat = lstatSync(file, { throwIfNoEntry: false });
    return !stat || stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() && !(stat.mode & 0o077) && stat.size <= 128;
  };
  const start = (entries: AgySummaryEntry[]) => {
    try {
      if (safe(false)) {
        const value = JSON.parse(readPublic(file, 128).bytes.toString("utf8"));
        if (typeof value === "string" && value !== digest("") && /^[a-f0-9]{64}$/.test(value))
          return Math.max(0, entries.findIndex(entry => digest(entry.id) === value));
      }
    } catch { /* A missing or unreadable hint starts at the newest summary. */ }
    return 0;
  };
  const save = (next: string | undefined) => {
    try {
      if (!safe(next !== undefined)) return;
      if (next === undefined) { unlinkSync(file); return; }
      const temp = join(dir, `.agy-next-${randomUUID()}.tmp`);
      writeFileSync(temp, JSON.stringify(digest(next)), { mode: 0o600, flag: "wx" });
      try { if (safe(false)) renameSync(temp, file); }
      finally { try { unlinkSync(temp); } catch { /* Already renamed. */ } }
    } catch { /* Advisory only. Never turn an unavailable continuation into an ingest failure. */ }
  };
  return { start, save };
}
/** A per-source cursor of message ids already taken. Private, bounded, replaced atomically; it only saves work, receipts dedupe. */
interface Seen { stamp: string; ids: string[] }
const MAX_SEEN = 8192;
function seenFile(dir: string, kind: HostIngestKind, source: string) { return join(dir, `${kind}-${hash(source).slice(0, 32)}.json`); }
function loadSeen(file: string, identity?: string): Seen {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) return { stamp: "", ids: [] };
    const value = JSON.parse(readFileSync(file, "utf8")) as Seen;
    if (identity && typeof value.stamp === "string" && value.stamp.startsWith("db-")) {
      if (!value.stamp.startsWith(identity)) return { stamp: "", ids: [] };
      value.stamp = value.stamp.slice(identity.length);
    }
    return typeof value.stamp === "string" && Array.isArray(value.ids) && value.ids.every(id => typeof id === "string" && /^[a-f0-9]{64}$/.test(id)) ? value : { stamp: "", ids: [] };
  } catch { return { stamp: "", ids: [] }; }
}
function saveSeen(file: string, value: Seen): void {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ stamp: value.stamp, ids: value.ids.slice(-MAX_SEEN) }), { mode: 0o600, flag: "w" });
  renameSync(temp, file);
}

/** A final message ready to capture: its stable key, time, the capture row, and an assistant text a Record may come from. */
interface FinalMessage { key: string; at: string; input: Omit<CaptureInput, "project">; recordText?: string; recordFinal?: boolean; sources: unknown[] }
interface Session { source: string; stamp: string; id: string; origin: string | undefined; ambiguous: boolean; messages: FinalMessage[] }

// --- Gemini ---------------------------------------------------------------------------------------------------------
function geminiRoot(env: NodeJS.ProcessEnv): string {
  const configured = env.GEMINI_CLI_HOME?.trim();
  return join(configured && isAbsolute(configured) ? resolve(configured) : env.HOME?.trim() || homedir(), ".gemini");
}
function geminiFiles(env: NodeJS.ProcessEnv): { files: string[]; bounded: boolean; unavailable: boolean } {
  const root = join(geminiRoot(env), "tmp"), files: string[] = []; let visited = 0, bounded = false;
  let projects: ReturnType<typeof opendirSync>;
  const unavailable = { files, bounded, unavailable: true };
  try { if (lstatSync(root).isSymbolicLink()) return unavailable; projects = opendirSync(root); } catch { return unavailable; }
  try {
    for (let slug = projects.readSync(); slug; slug = projects.readSync()) {
      if (++visited > MAX_DISCOVERY) { bounded = true; break; }
      if (!slug.isDirectory() || slug.isSymbolicLink()) continue;
      const chats = join(root, slug.name, "chats");
      let dir: ReturnType<typeof opendirSync>;
      try { if (lstatSync(chats).isSymbolicLink()) continue; dir = opendirSync(chats); } catch { continue; }
      try {
        for (let item = dir.readSync(); item; item = dir.readSync()) {
          if (++visited > MAX_DISCOVERY) { bounded = true; break; }
          if (item.isFile() && !item.isSymbolicLink() && /^session-.*\.jsonl$/.test(item.name)) files.push(join(chats, item.name));
        }
      } finally { dir.closeSync(); }
      if (bounded) break;
    }
  } finally { projects.closeSync(); }
  return { files: files.sort(), bounded, unavailable: false };
}
const geminiText = (content: unknown): string => typeof content === "string" ? content
  : Array.isArray(content) ? content.filter(part => object(part) && typeof part.text === "string" && part.thought !== true).map(part => part.text).join("\n") : "";
/** Gemini records the injected hook context as a synthetic user turn; its escaped body cannot contain a literal `<`. */
const stripGeminiHookContext = (text: string): string => text.replace(/^<hook_context>[^<]*<\/hook_context>\s*/, "");
function withoutTrailingGeminiHookPart(content: unknown): unknown {
  if (!Array.isArray(content) || content.length < 2) return content;
  const last = content.at(-1);
  if (!object(last) || typeof last.text !== "string" || !/^<hook_context>[^<]*<\/hook_context>$/.test(last.text)) return content;
  return content.slice(0, -1);
}
function geminiOrigin(file: string): string | undefined {
  try {
    const rootFile = join(file, "..", "..", ".project_root"), stat = lstatSync(rootFile);
    if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 4096) return readFileSync(rootFile, "utf8").trim();
  } catch { /* no origin */ }
  return undefined;
}
function geminiSession(file: string, bytes: Buffer, stamp: string): Session | undefined {
  let text: string;
  try { text = utf8.decode(bytes); } catch { return undefined; }
  const { header, messages, summary, summaryAfter } = replayGemini(text);
  if (!header || typeof header.sessionId !== "string") return undefined;
  // D3: the session's origin is its project's .project_root; any extra directory makes it ambiguous.
  let origin = geminiOrigin(file), ambiguous = Array.isArray(header.directories) && header.directories.length > 1;
  if (Array.isArray(header.directories) && header.directories.length === 1 && typeof header.directories[0] === "string" && origin && resolve(header.directories[0]) !== resolve(origin)) ambiguous = true;
  const out: FinalMessage[] = [];
  for (const message of messages.values()) {
    const at = iso(message.timestamp); if (!at) continue;
    if (message.type !== "user" && message.type !== "gemini") continue;
    const parts = message.type === "user" ? withoutTrailingGeminiHookPart(message.content) : message.content;
    const rawExcerpt = geminiText(parts);
    const excerpt = message.type === "user" ? stripGeminiHookContext(rawExcerpt) : rawExcerpt;
    const tools = Array.isArray(message.toolCalls) ? message.toolCalls.filter(object) : [];
    if (excerpt) out.push({ key: `${message.id}`, at, input: { agent: "gemini", event: "message", excerpt: excerpt.slice(0, 2000), status: message.type === "user" ? "user" : "assistant" },
      // Gemini records carry no completion marker, so a Record from it is finality-unavailable (#395).
      ...(message.type === "gemini" ? { recordText: excerpt, recordFinal: false } : {}), sources: [message] });
    for (const call of tools) {
      if (typeof call.name !== "string" || typeof call.id !== "string") continue;
      out.push({ key: `${message.id}/${call.id}`, at, input: { agent: "gemini", event: "function_call", tool: call.name.slice(0, 64),
        excerpt: withholdToolArguments(JSON.stringify(call.args ?? {})).slice(0, 2000), ...(typeof call.status === "string" ? { status: call.status.slice(0, 64) } : {}) }, sources: [call] });
    }
  }
  // #839 B2: the session summary Gemini wrote one session late is a Recap, keyed by its text and timed at the last message before
  // it in file order (the start time when there is none), so a re-read re-derives the same row and the brief orders it by its session.
  if (summary?.trim()) {
    const at = iso(summaryAfter) ?? iso(header.startTime);
    if (at) out.push({ key: `recap:${hash(summary)}`, at, input: { agent: "gemini", event: "Recap", excerpt: summary }, sources: [summary] });
  }
  return { source: file, stamp, id: header.sessionId, origin, ambiguous, messages: out };
}

// --- OpenCode -------------------------------------------------------------------------------------------------------
function opencodeDatabase(env: NodeJS.ProcessEnv): string {
  const data = env.XDG_DATA_HOME?.trim();
  return join(data && isAbsolute(data) ? data : join(env.HOME?.trim() || homedir(), ".local", "share"), "opencode", "opencode.db");
}
/** OpenCode v1.19.5 packages/opencode/src/session/session.ts isDefaultTitle: an unnamed session's generated title. */
const OPENCODE_DEFAULT_TITLE = /^(New session - |Child session - )\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
function opencodeSessions(db: Database, now: number): Session[] {
  const sessions = db.query("SELECT id, directory, title, time_created, time_updated FROM session WHERE parent_id IS NULL ORDER BY time_updated DESC LIMIT ?").all(MAX_SESSIONS) as { id: string; directory: string; title: unknown; time_created: number; time_updated: number }[];
  const out: Session[] = [];
  const messages = db.query("SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id LIMIT ?");
  const parts = db.query("SELECT id, data FROM part WHERE message_id = ? ORDER BY id LIMIT 256");
  for (const session of sessions) {
    // D4: rows are rewritten while a reply streams; a session that changed within the quiet delay is left for a later pass.
    if (now - session.time_updated < OPENCODE_QUIET_MS) continue;
    const list: FinalMessage[] = [];
    // A user message is final only once a later assistant message of the session has finished.
    const pending: FinalMessage[] = [];
    for (const row of messages.all(session.id, MAX_MESSAGES) as { id: string; time_created: number; data: string }[]) {
      let data: unknown; try { data = JSON.parse(row.data); } catch { continue; }
      if (!object(data) || !["user", "assistant"].includes(data.role)) continue;
      const at = iso(object(data.time) ? data.time.created : row.time_created); if (!at) continue;
      // Only a finished assistant message is final; it also releases the user messages before it.
      if (data.role === "assistant" && (typeof data.finish !== "string" || data.finish === "")) continue;
      if (data.role === "assistant") list.push(...pending.splice(0));
      if (data.role === "assistant" && data.summary === true) {
        // #839 B1: a finished compaction summary is one Compact row under its message key: no message, tool or Record rows.
        // The whole text goes to the policy screen; the capture normalizer applies the byte bound.
        const texts: string[] = [];
        for (const part of parts.all(row.id) as { id: string; data: string }[]) {
          let value: unknown; try { value = JSON.parse(part.data); } catch { continue; }
          if (object(value) && value.type === "text" && typeof value.text === "string" && value.synthetic !== true) texts.push(value.text);
        }
        const excerpt = texts.join("\n");
        if (excerpt.trim()) list.push({ key: row.id, at, input: { agent: "opencode", event: "Compact", excerpt }, sources: [data, excerpt] });
        continue;
      }
      const target = data.role === "user" ? pending : list;
      const texts: string[] = [];
      for (const part of parts.all(row.id) as { id: string; data: string }[]) {
        let value: unknown; try { value = JSON.parse(part.data); } catch { continue; }
        if (!object(value)) continue;
        if (value.type === "text" && typeof value.text === "string" && value.synthetic !== true) texts.push(value.text);
        if (value.type === "tool" && typeof value.tool === "string" && object(value.state) && ["completed", "error"].includes(value.state.status)) {
          list.push({ key: `${row.id}/${part.id}`, at, input: { agent: "opencode", event: "function_call", tool: value.tool.slice(0, 64),
            excerpt: withholdToolArguments(JSON.stringify(value.state.input ?? {})).slice(0, 2000), status: value.state.status === "error" ? "error" : "success" }, sources: [value] });
        }
      }
      const excerpt = texts.join("\n");
      if (excerpt) target.push({ key: row.id, at, input: { agent: "opencode", event: "message", excerpt: excerpt.slice(0, 2000), status: data.role },
        ...(data.role === "assistant" ? { recordText: excerpt, recordFinal: data.finish === "stop" } : {}), sources: [data] });
    }
    // #839 B1: a named session's title, keyed by its text. Its time is the session's creation, which never moves, so a lost
    // cursor re-derives the identical row instead of a copy.
    const title = typeof session.title === "string" ? session.title.trim() : "", created = iso(session.time_created);
    if (title && created && !OPENCODE_DEFAULT_TITLE.test(title)) {
      list.push({ key: `title:${hash(title)}`, at: created, input: { agent: "opencode", event: "Title", excerpt: title }, sources: [title] });
    }
    out.push({ source: `opencode:${session.id}`, stamp: String(session.time_updated), id: session.id, origin: typeof session.directory === "string" ? session.directory : undefined, ambiguous: false, messages: list });
  }
  return out;
}

// --- Antigravity ----------------------------------------------------------------------------------------------------
function agyRoot(env: NodeJS.ProcessEnv): string { return join(env.HOME?.trim() || homedir(), ".gemini", "antigravity-cli"); }
interface AgySummaryEntry { id: string; workspace: { uris: string[]; idle: boolean; title?: string } }
function agySummaries(root: string): { entries: AgySummaryEntry[]; bounded: boolean } | { walPending: true } | undefined {
  let opened: ReturnType<typeof snapshotDatabase>;
  try { opened = snapshotDatabase(join(root, "conversation_summaries.db")); } catch { return undefined; }
  if ("walPending" in opened) return opened;
  try {
    // #839 B2: the title column is read only where the database has it, so an older store still ingests its messages. raw_summary is never read.
    const columns = new Set((opened.db.query("PRAGMA table_info(conversation_summaries)").all() as { name: string }[]).map(column => column.name));
    const titled = columns.has("title"), dated = columns.has("last_modified_time");
    const rows = opened.db.query(`SELECT conversation_id, workspace_uris, status${titled ? ", title" : ""} FROM conversation_summaries${dated ? " ORDER BY last_modified_time DESC" : ""} LIMIT ?`).all(MAX_AGY_SUMMARIES + 1) as { conversation_id: string; workspace_uris: string; status: string; title?: unknown }[];
    const bounded = rows.length > MAX_AGY_SUMMARIES;
    const entries: AgySummaryEntry[] = [];
    for (const row of rows.slice(0, MAX_AGY_SUMMARIES)) {
      if (typeof row.conversation_id !== "string") continue;
      let uris: unknown; try { uris = JSON.parse(row.workspace_uris); } catch { uris = undefined; }
      const title = typeof row.title === "string" ? row.title.trim() : "";
      // The title enters the workspace record, and so the session stamp: a title set after the last step is still read.
      entries.push({ id: row.conversation_id, workspace: { uris: Array.isArray(uris) ? uris.filter(uri => typeof uri === "string") : [], idle: row.status === "CASCADE_RUN_STATUS_IDLE", ...(title ? { title } : {}) } });
    }
    return { entries, bounded };
  } catch { return undefined; } finally { opened.db.close(); }
}
function agySession(id: string, file: string, bytes: Buffer, stamp: string, workspace: { uris: string[]; idle: boolean; title?: string } | undefined): Session | undefined {
  let text: string;
  try { text = utf8.decode(bytes); } catch { return undefined; }
  const uris = workspace?.uris ?? [];
  let origin: string | undefined;
  if (uris.length === 1) { try { origin = fileURLToPath(uris[0]!); } catch { origin = undefined; } }
  const out: FinalMessage[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let step: unknown; try { step = JSON.parse(line); } catch { continue; }
    // D4: only a step the native writer marked DONE is final.
    if (!object(step) || step.status !== "DONE" || !Number.isSafeInteger(step.step_index)) continue;
    const at = iso(step.created_at); if (!at) continue;
    if ((step.type === "USER_INPUT" || step.type === "PLANNER_RESPONSE") && typeof step.content === "string" && step.content) {
      out.push({ key: String(step.step_index), at, input: { agent: "agy", event: "message", excerpt: step.content.slice(0, 2000), status: step.type === "USER_INPUT" ? "user" : "assistant" },
        // A planner response is a completed turn only when the conversation is idle and it called no tool.
        ...(step.type === "PLANNER_RESPONSE" ? { recordText: step.content, recordFinal: workspace?.idle === true && !(Array.isArray(step.tool_calls) && step.tool_calls.length) } : {}), sources: [step] });
    }
    if (Array.isArray(step.tool_calls)) step.tool_calls.forEach((call: unknown, index: number) => {
      if (!object(call) || typeof call.name !== "string") return;
      out.push({ key: `${step.step_index}/${index}`, at, input: { agent: "agy", event: "function_call", tool: call.name.slice(0, 64), excerpt: withholdToolArguments(JSON.stringify(call.args ?? {})).slice(0, 2000) }, sources: [call] });
    });
  }
  // #839 B2: the conversation title, keyed by its text and timed at the first final step, so a re-read adds no copy.
  const first = out.map(message => message.at).sort()[0];
  if (workspace?.title && first) out.push({ key: `title:${hash(workspace.title)}`, at: first, input: { agent: "agy", event: "Title", excerpt: workspace.title }, sources: [workspace.title] });
  return { source: file, stamp, id, origin, ambiguous: uris.length !== 1, messages: out };
}
/** Where a host's capture is read from; doctor reports this, never content. */
export function hostIngestSource(kind: HostIngestKind, env: NodeJS.ProcessEnv = process.env): { path: string; state: "ready" | "absent" | "wal_pending" } {
  const path = kind === "gemini" ? join(geminiRoot(env), "tmp") : kind === "opencode" ? opencodeDatabase(env) : join(agyRoot(env), "brain");
  const present = lstatSync(path, { throwIfNoEntry: false });
  if (!present) return { path, state: "absent" };
  if (kind !== "gemini") {
    const file = kind === "opencode" ? path : join(agyRoot(env), "conversation_summaries.db");
    try {
      const wal = lstatSync(`${file}-wal`, { throwIfNoEntry: false });
      if (wal && (!wal.isFile() || wal.size > 0)) {
        const snapshot = snapshotDatabase(file, wal);
        if ("walPending" in snapshot) return { path, state: "wal_pending" };
        snapshot.db.close();
      }
    } catch { return { path, state: "wal_pending" }; }
  }
  return { path, state: "ready" };
}

/** `amem ingest opencode|gemini|agy`: capture-only, one bounded pass, no resident process. */
export async function ingestHost(kind: HostIngestKind, options: HostIngestOptions): Promise<HostIngestReceipt> {
  const records = recordIntakeCounts(kind !== "gemini");
  const result: HostIngestReceipt = { records, files: 0, read: 0, imported: 0, skipped: 0, spooled: 0, remaining: false, errors: 0, unattributed: 0 };
  const fail = (reason: NonNullable<HostIngestReceipt["reason"]>, remaining = false) => { result.errors++; result.reason = reason === "aliases_unreadable" ? reason : result.reason ?? reason; result.remaining ||= remaining; };
  if (!HOST_INGEST_KINDS.includes(kind) || options.since !== undefined && !Number.isFinite(Date.parse(options.since))
    || options.transcript !== undefined && (kind !== "gemini" || typeof options.transcript !== "string" || !isAbsolute(options.transcript) || options.transcript.includes("\0"))) { fail("source_bound"); return result; }
  const env = options.env ?? process.env, since = options.since === undefined ? undefined : new Date(options.since).toISOString(), now = options.now ?? Date.now;
  /** Whether the project is known. A failed alias read after that leaves input that was found but not read to its end. */
  let resolved = false;
  let capture: CaptureStore | undefined;
  try {
    const cwd = realPath(options.cwd), base = canonicalPath(options.base ?? memoryHome()), steady = aliasWatch(base), aliases = effectiveAliases(base);
    const requested = memoryProjectKey(cwd, { repositoryIsolation: true }), project = aliases.get(requested) ?? requested;
    resolved = true;
    const policyOptions = configuredPolicyOptions(base, cwd, options.policy), policy = createStandalonePolicy(policyOptions);
    const owned = new Map<string, boolean>();
    const ownProject = (origin: string | undefined) => {
      if (!origin || !isAbsolute(expandHome(origin))) return false;
      // Memoized: a project key resolves the repository root, and many sessions share one origin.
      const known = owned.get(origin); if (known !== undefined) return known;
      let mine = false;
      try { const key = memoryProjectKey(realPath(expandHome(origin)), { repositoryIsolation: true }); mine = (aliases.get(key) ?? key) === project; } catch { mine = false; }
      owned.set(origin, mine); return mine;
    };
    // Discovery first, so a host with no store opens no capture shard.
    const sessions: Session[] = [];
    // Probe the descriptor and store once. An absent store stays cold for this whole pass,
    // even when an earlier session in the batch has since created a new capture.db.
    let prior: ReturnType<typeof existingCapture> | null;
    const probe = () => {
      if (prior === undefined) prior = existingCapture(base, project, cwd) ?? null;
      return prior;
    };
    let progress: ReturnType<typeof agyPosition> | undefined, next: string | undefined;
    const unchanged = (stamp: string, source: string) => {
      const cursor = probe();
      return !!cursor && loadSeen(seenFile(cursor.dir, kind, source), cursor.identity).stamp === stamp;
    };
    if (kind === "gemini") {
      const found = options.transcript !== undefined ? { files: [options.transcript], bounded: false, unavailable: false } : geminiFiles(env);
      if (found.unavailable) { fail("source_unavailable"); return result; }
      if (found.bounded) { result.remaining = true; result.reason = "source_bound"; }
      for (const file of found.files.slice(0, MAX_SESSIONS)) {
        const stat = lstatSync(file, { throwIfNoEntry: false });
        // D3 before any read: a session whose project root is another project's (or missing) is never parsed.
        if (!ownProject(geminiOrigin(file))) { result.files++; result.unattributed!++; continue; }
        if (stat && unchanged(`${stat.ino}:${stat.size}:${stat.mtimeMs}`, file)) { result.files++; continue; }
        try {
          const { bytes, stat } = readPublic(file, MAX_SOURCE_BYTES);
          const session = geminiSession(file, bytes, `${stat.ino}:${stat.size}:${stat.mtimeMs}`);
          if (session) sessions.push(session); else fail("schema_or_time");
        } catch { fail("source_unavailable"); }
      }
    } else if (kind === "opencode") {
      const file = opencodeDatabase(env);
      if (!lstatSync(file, { throwIfNoEntry: false })) { fail("source_unavailable"); return result; }
      let opened: ReturnType<typeof snapshotDatabase>;
      try { opened = snapshotDatabase(file); } catch { fail("source_unavailable"); return result; }
      // Committed WAL frames replay in memory. Never fall back to stale main-file rows on replay failure.
      if ("walPending" in opened) { fail("source_unavailable", true); return result; }
      try { sessions.push(...opencodeSessions(opened.db, now())); } catch { fail("schema_or_time"); } finally { opened.db.close(); }
    } else {
      const root = agyRoot(env), brain = join(root, "brain");
      let brainStat: Stats | undefined;
      try { brainStat = lstatSync(brain); } catch { brainStat = undefined; }
      if (!brainStat || !brainStat.isDirectory() || brainStat.isSymbolicLink()) { fail("source_unavailable"); return result; }
      const summaries = agySummaries(root);
      if (!summaries) { fail("source_unavailable"); return result; }
      if ("walPending" in summaries) { fail("source_unavailable", true); return result; }
      if (summaries.bounded) { result.remaining = true; result.reason = "source_bound"; }
      if (!probe()) progress = agyPosition(base, project, root);
      const start = progress?.start(summaries.entries) ?? 0;
      // A completed cold scan resets to newest on the next pass, including newly eligible rows.
      if (start) next = "";
      let attempts = 0;
      for (let index = start; index < summaries.entries.length; index++) {
        const { id, workspace } = summaries.entries[index]!;
        if (!/^[0-9a-f-]{8,64}$/.test(id)) continue;
        // Summary-only conversations need no Git lookup.
        const convDir = join(brain, id);
        let convStat: Stats | undefined;
        try { convStat = lstatSync(convDir); } catch { convStat = undefined; }
        if (!convStat || !convStat.isDirectory() || convStat.isSymbolicLink()) continue;
        const file = join(convDir, ".system_generated", "logs", "transcript.jsonl");
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (!stat) continue;
        // D3: check the binding before any cursor lookup or transcript content read.
        const uris = workspace.uris;
        let origin: string | undefined; if (uris.length === 1) { try { origin = fileURLToPath(uris[0]!); } catch { origin = undefined; } }
        if (uris.length !== 1 || !ownProject(origin)) { result.files++; result.unattributed!++; continue; }
        // The cursor must notice changed titles and bindings without retaining either.
        const workspaceHash = hash(JSON.stringify(workspace));
        const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${workspaceHash}`;
        // Warm pass: an unchanged file whose cursor matches is not read again, and does not consume MAX_SESSIONS.
        if (unchanged(stamp, file)) { result.files++; continue; }
        if (attempts >= MAX_SESSIONS) { next = id; result.remaining = true; result.reason = "source_bound"; break; }
        attempts++;
        try {
          const { bytes, stat: read } = readPublic(file, MAX_SOURCE_BYTES);
          const session = agySession(id, file, bytes, `${read.ino}:${read.size}:${read.mtimeMs}:${workspaceHash}`, workspace);
          if (session) sessions.push(session); else fail("schema_or_time");
        } catch { fail("source_unavailable"); }
      }
    }
    if (!sessions.length) {
      if (next !== undefined) progress?.save(next);
      return result;
    }
    // #778: defer creation until an admitted row. No transcript receipts in the cold scan hint.
    let cursorDir: string | undefined, stampPrefix = "";
    const materialize = () => {
      capture = new CaptureStore({ memoryDir: base, project, cwd });
      if (kind !== "opencode") stampPrefix = captureIdentity(capture.dir);
      cursorDir = join(capture.dir, "ingest");
      mkdirSync(cursorDir, { recursive: true, mode: 0o700 });
      if (!lstatSync(cursorDir).isDirectory()) throw UNAVAILABLE;
      chmodSync(cursorDir, 0o700);
    };
    if (kind === "opencode" ? existsSync(join(shardDir(base, project), "project.json")) : probe()) materialize();
    const store = (): CaptureStore => { steady(); if (!capture) materialize(); return capture!; };
    const enabled = recordsEnabled(base, cwd);
    for (const session of sessions) {
      result.files++;
      // D3: a whole session belongs to the one project directory it is bound to; anything else is skipped.
      if (session.ambiguous || !ownProject(session.origin)) { result.unattributed!++; result.skipped += session.messages.length; continue; }
      const seen = cursorDir && (kind === "opencode" || prior?.identity === stampPrefix)
        ? loadSeen(seenFile(cursorDir, kind, session.source), stampPrefix) : { stamp: "", ids: [] as string[] };
      const fresh = session.messages.filter(message => !seen.ids.includes(hash(`${kind}\n${session.id}\n${message.key}`)));
      if (seen.stamp === session.stamp && !fresh.length) continue;
      const sessionKey = captureSessionKey(`${kind}:${session.id}`);
      for (const message of fresh) {
        result.read++;
        const receipt = hash(`${kind}\n${session.id}\n${message.key}`);
        if (since !== undefined && message.at < since) { result.skipped++; seen.ids.push(receipt); continue; }
        const input: CaptureInput = { ...message.input, project, at: message.at, ...(sessionKey ? { session: sessionKey } : {}) } as CaptureInput;
        // #839 B1: a summary the secret screen would mask is refused whole, never stored as the marker.
        const summary = input.event === "Title" || input.event === "Compact" || input.event === "Recap";
        if (summary && looksSecret(stripPrivateSpans(input.excerpt ?? ""))
          || !await policy.screen(message.sources) || !await policy.screen(input)) { result.skipped++; seen.ids.push(receipt); continue; }
        // D4: keyed by session and message id, so a rewritten message never adds a second row.
        const appended = store().append(input, { receipt });
        if ("spooled" in appended) result.spooled++; else if (appended.already) result.skipped++; else result.imported++;
        if (message.recordText?.includes("amem:")) {
          const parsed = parseRecordLines(message.recordText);
          const found = parsed.records.length + Object.values(parsed.drops).reduce<number>((total, count) => total + (count ?? 0), 0);
          records.found += found;
          for (const [reason, count] of Object.entries(parsed.drops)) recordRefusal(records, reason as never, count!);
          if (!message.recordFinal) { if (parsed.records.length) recordRefusal(records, "finality-unavailable", parsed.records.length); }
          else if (!enabled) { if (parsed.records.length) recordRefusal(records, "record_policy", parsed.records.length); }
          else {
            // Appended directly with its own receipt instead of through the hook spool, so the spool format and its older readers are unchanged.
            for (const record of parsed.records) {
              const row: CaptureInput = { project, agent: kind, event: "Record", excerpt: record.line, paths: record.anchors, at: message.at, ...(sessionKey ? { session: sessionKey } : {}) };
              if (stripPrivateSpans(record.line) !== record.line || !await policy.screen({ cwd, input: row, paths: record.anchors.map(anchor => anchor.split("#")[0]!) })) { recordRefusal(records, "record_policy"); continue; }
              try {
                const stored = store().append(row, { receipt: hash(`${kind}\n${session.id}\n${message.key}\nrecord\n${record.line}`) });
                if ("already" in stored && stored.already) records.duplicatesSkipped++; else records.staged++;
              } catch (error) { if (error instanceof RecordNormalizationRefusal) recordRefusal(records, "record_length"); else throw error; }
            }
          }
        }
        seen.ids.push(receipt);
      }
      steady(); // The last append can have met it too.
      seen.stamp = stampPrefix + session.stamp;
      if (cursorDir) { try { saveSeen(seenFile(cursorDir, kind, session.source), seen); } catch { fail("cursor_busy"); } }
    }
    if (result.imported) progress?.save(undefined);
    else if (next !== undefined) progress?.save(next);
  } catch (error) { if (error instanceof AliasLogError) fail("aliases_unreadable", resolved); else fail("scope_changed"); }
  finally { capture?.close(); }
  return result;
}
