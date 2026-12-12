import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, openSync, opendirSync, readSync, constants, chmodSync, mkdirSync, readFileSync, writeFileSync, renameSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CaptureStore, type CaptureInput } from "./memory/capture.ts";
import { memoryHome } from "./memory/home.ts";
import { canonicalPath, realPath } from "./memory/platform.ts";
import { createStandalonePolicy, type StandalonePolicyOptions } from "./memory/policy.ts";
import { configuredPolicyOptions, recordsEnabled } from "./memory/config.ts";
import { captureSessionKey, RecordNormalizationRefusal, withholdToolArguments } from "./memory/capture-input.ts";
import { stripPrivateSpans } from "./memory/private-spans.ts";
import { looksSecret } from "./memory/screen.ts";
import { parseRecordLines, recordIntakeCounts, recordRefusal, type RecordIntakeCounts } from "./hook-record.ts";
import { memoryProjectKey } from "./memory/project.ts";
import { effectiveAliases, shardDir } from "./memory/shard.ts";

/**
 * #647: session transcript capture for OpenCode, Gemini CLI and Antigravity (agy). Owner decisions 2026-11-28 (#647 D3, D4):
 * a session is attributed as a whole to the one project directory it is bound to (any other session is skipped), and only
 * messages final at read time are captured, keyed by session and message id, never retracted. Native stores are read only:
 * a JSONL file through one non-following descriptor, a SQLite store from an in-memory copy of its main file, so no -wal,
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
  reason?: "source_bound" | "source_unavailable" | "schema_or_time" | "cursor_busy" | "scope_changed" | "unsupported_version";
  /** Sessions not bound to exactly one project directory (#647 D3), and sessions bound to another project. */
  unattributed?: number;
  records?: RecordIntakeCounts;
}

const MAX_SOURCE_BYTES = 16 * 1024 * 1024, MAX_DB_BYTES = 64 * 1024 * 1024, MAX_SESSIONS = 256, MAX_MESSAGES = 4096, MAX_DISCOVERY = 4096;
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
/**
 * A SQLite store opened from an in-memory copy of its main file (condition 2 of the plan review): nothing is created or written in the
 * host's directory. A store whose WAL holds frames not yet checkpointed cannot be read this way; it reports `walPending` instead of
 * falling back to stale data, and doctor names it.
 */
function snapshotDatabase(file: string): { db: Database; stat: Stats } | { walPending: true } {
  const wal = lstatSync(`${file}-wal`, { throwIfNoEntry: false });
  if (wal && (!wal.isFile() || wal.isSymbolicLink() || wal.size > 0)) return { walPending: true };
  const { bytes, stat } = readPublic(file, MAX_DB_BYTES);
  const image = new Uint8Array(bytes);
  if (image.length < 100 || Buffer.from(image.subarray(0, 16)).toString("latin1") !== "SQLite format 3\0") throw UNAVAILABLE;
  // WAL mode is a header flag; an in-memory image must use rollback mode or SQLite reaches for the sidecar files.
  if (image[18] === 2) image[18] = 1;
  if (image[19] === 2) image[19] = 1;
  const db = Database.deserialize(image, { readonly: true });
  db.run("PRAGMA busy_timeout = 0");
  return { db, stat };
}

/** A per-source cursor of message ids already taken. Private, bounded, replaced atomically; it only saves work, receipts dedupe. */
interface Seen { stamp: string; ids: string[] }
const MAX_SEEN = 8192;
function seenFile(dir: string, kind: HostIngestKind, source: string) { return join(dir, `${kind}-${hash(source).slice(0, 32)}.json`); }
function loadSeen(file: string): Seen {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) return { stamp: "", ids: [] };
    const value = JSON.parse(readFileSync(file, "utf8")) as Seen;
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
/** Replays a session file the way the native loader does: $set.messages replaces, $patch edits or removes, $rewindTo truncates. */
export function replayGemini(text: string): { header?: Record<string, any>; messages: Map<string, Record<string, any>>; invalid: number; summary?: string; summaryAfter?: unknown } {
  const messages = new Map<string, Record<string, any>>(); let header: Record<string, any> | undefined, invalid = 0, summary: string | undefined, summaryAfter: unknown;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let record: unknown;
    try { record = JSON.parse(line); } catch { invalid++; continue; }
    if (!object(record)) { invalid++; continue; }
    if (typeof record.$rewindTo === "string") {
      let found = false;
      for (const id of [...messages.keys()]) { if (id === record.$rewindTo) found = true; if (found) messages.delete(id); }
      if (!found) messages.clear();
    } else if (object(record.$patch)) {
      const patches = [record.$patch, ...(Array.isArray(record.$patch.updates) ? record.$patch.updates : [])];
      for (const patch of patches) if (object(patch) && typeof patch.id === "string" && messages.has(patch.id) && patch.content !== undefined) messages.get(patch.id)!.content = patch.content;
      if (Array.isArray(record.$patch.removeIds)) for (const id of record.$patch.removeIds) if (typeof id === "string") messages.delete(id);
    } else if (object(record.$set)) {
      // #839 B2: Gemini 0.67.0 sessionSummaryUtils appends {$set: {summary, ...}} for the previous session; the newest one wins.
      // Its time is the last message before it in file order, which a later append (a resumed session) cannot move.
      if (typeof record.$set.summary === "string") { summary = record.$set.summary; summaryAfter = [...messages.values()].at(-1)?.timestamp; }
      if (Array.isArray(record.$set.messages)) { messages.clear(); for (const message of record.$set.messages) if (object(message) && typeof message.id === "string") messages.set(message.id, message); }
    } else if (typeof record.sessionId === "string" && typeof record.projectHash === "string") header = { ...header, ...record };
    else if (typeof record.id === "string") messages.set(record.id, record);
    else invalid++;
  }
  return { header, messages, invalid, ...(summary !== undefined ? { summary, summaryAfter } : {}) };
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
    const rawExcerpt = geminiText(message.content);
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
function agyWorkspaces(root: string): Map<string, { uris: string[]; idle: boolean; title?: string }> | { walPending: true } | undefined {
  let opened: ReturnType<typeof snapshotDatabase>;
  try { opened = snapshotDatabase(join(root, "conversation_summaries.db")); } catch { return undefined; }
  if ("walPending" in opened) return opened;
  try {
    // #839 B2: the title column is read only where the database has it, so an older store still ingests its messages. raw_summary is never read.
    const titled = (opened.db.query("PRAGMA table_info(conversation_summaries)").all() as { name: string }[]).some(column => column.name === "title");
    const rows = opened.db.query(`SELECT conversation_id, workspace_uris, status${titled ? ", title" : ""} FROM conversation_summaries LIMIT ?`).all(MAX_DISCOVERY) as { conversation_id: string; workspace_uris: string; status: string; title?: unknown }[];
    const out = new Map<string, { uris: string[]; idle: boolean; title?: string }>();
    for (const row of rows) {
      let uris: unknown; try { uris = JSON.parse(row.workspace_uris); } catch { uris = undefined; }
      const title = typeof row.title === "string" ? row.title.trim() : "";
      // The title enters the workspace record, and so the session stamp: a title set after the last step is still read.
      out.set(row.conversation_id, { uris: Array.isArray(uris) ? uris.filter(uri => typeof uri === "string") : [], idle: row.status === "CASCADE_RUN_STATUS_IDLE", ...(title ? { title } : {}) });
    }
    return out;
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
function agyFiles(root: string): { files: { id: string; file: string }[]; bounded: boolean; unavailable: boolean } {
  const brain = join(root, "brain"), files: { id: string; file: string }[] = []; let visited = 0, bounded = false;
  let dir: ReturnType<typeof opendirSync>;
  const unavailable = { files, bounded, unavailable: true };
  try { if (lstatSync(brain).isSymbolicLink()) return unavailable; dir = opendirSync(brain); } catch { return unavailable; }
  try {
    for (let item = dir.readSync(); item; item = dir.readSync()) {
      if (++visited > MAX_DISCOVERY) { bounded = true; break; }
      if (!item.isDirectory() || item.isSymbolicLink() || !/^[0-9a-f-]{8,64}$/.test(item.name)) continue;
      files.push({ id: item.name, file: join(brain, item.name, ".system_generated", "logs", "transcript.jsonl") });
    }
  } finally { dir.closeSync(); }
  return { files: files.sort((a, b) => a.id.localeCompare(b.id)), bounded, unavailable: false };
}

/** Where a host's capture is read from; doctor reports this, never content. */
export function hostIngestSource(kind: HostIngestKind, env: NodeJS.ProcessEnv = process.env): { path: string; state: "ready" | "absent" | "wal_pending" } {
  const path = kind === "gemini" ? join(geminiRoot(env), "tmp") : kind === "opencode" ? opencodeDatabase(env) : join(agyRoot(env), "brain");
  const present = lstatSync(path, { throwIfNoEntry: false });
  if (!present) return { path, state: "absent" };
  if (kind === "opencode") { const wal = lstatSync(`${path}-wal`, { throwIfNoEntry: false }); if (wal && wal.size > 0) return { path, state: "wal_pending" }; }
  return { path, state: "ready" };
}

/** `amem ingest opencode|gemini|agy`: capture-only, one bounded pass, no resident process. */
export async function ingestHost(kind: HostIngestKind, options: HostIngestOptions): Promise<HostIngestReceipt> {
  const records = recordIntakeCounts(kind !== "gemini");
  const result: HostIngestReceipt = { records, files: 0, read: 0, imported: 0, skipped: 0, spooled: 0, remaining: false, errors: 0, unattributed: 0 };
  const fail = (reason: NonNullable<HostIngestReceipt["reason"]>, remaining = false) => { result.errors++; result.reason ??= reason; result.remaining ||= remaining; };
  if (!HOST_INGEST_KINDS.includes(kind) || options.since !== undefined && !Number.isFinite(Date.parse(options.since))
    || options.transcript !== undefined && (kind !== "gemini" || typeof options.transcript !== "string" || !isAbsolute(options.transcript) || options.transcript.includes("\0"))) { fail("source_bound"); return result; }
  const env = options.env ?? process.env, since = options.since === undefined ? undefined : new Date(options.since).toISOString(), now = options.now ?? Date.now;
  let capture: CaptureStore | undefined;
  try {
    const cwd = realPath(options.cwd), base = canonicalPath(options.base ?? memoryHome()), aliases = effectiveAliases(base);
    const requested = memoryProjectKey(cwd, { repositoryIsolation: true }), project = aliases.get(requested) ?? requested;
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
    // The cursor directory is found through a read-only capture view, which creates nothing; when the shard does not exist yet nothing is warm.
    let cursorRoot: string | null | undefined;
    const unchanged = (stamp: string, source: string) => {
      if (cursorRoot === undefined) { try { const view = new CaptureStore({ memoryDir: base, project, readOnly: true }); cursorRoot = join(view.dir, "ingest"); view.close(); } catch { cursorRoot = null; } }
      return cursorRoot !== null && loadSeen(seenFile(cursorRoot, kind, source)).stamp === stamp;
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
      // Condition 2: a store with uncheckpointed WAL frames is skipped and reported, never read stale.
      if ("walPending" in opened) { fail("source_unavailable", true); return result; }
      try { sessions.push(...opencodeSessions(opened.db, now())); } catch { fail("schema_or_time"); } finally { opened.db.close(); }
    } else {
      const root = agyRoot(env), found = agyFiles(root);
      if (found.unavailable) { fail("source_unavailable"); return result; }
      if (found.bounded) { result.remaining = true; result.reason = "source_bound"; }
      const workspaces = agyWorkspaces(root);
      if (workspaces && "walPending" in workspaces) { fail("source_unavailable", true); return result; }
      for (const { id, file } of found.files.slice(0, MAX_SESSIONS)) {
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (!stat) continue;
        const workspace = workspaces?.get(id), stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${JSON.stringify(workspace ?? null)}`;
        // D3 before any read: the conversation's workspace list is in the summaries, so a foreign or multi-root one is never parsed.
        const uris = workspace?.uris ?? [];
        let origin: string | undefined; if (uris.length === 1) { try { origin = fileURLToPath(uris[0]!); } catch { origin = undefined; } }
        if (uris.length !== 1 || !ownProject(origin)) { result.files++; result.unattributed!++; continue; }
        // Warm pass: an unchanged file whose cursor matches is not read again.
        if (unchanged(stamp, file)) { result.files++; continue; }
        try {
          const { bytes, stat: read } = readPublic(file, MAX_SOURCE_BYTES);
          const session = agySession(id, file, bytes, `${read.ino}:${read.size}:${read.mtimeMs}:${JSON.stringify(workspace ?? null)}`, workspace);
          if (session) sessions.push(session); else fail("schema_or_time");
        } catch { fail("source_unavailable"); }
      }
    }
    if (!sessions.length) return result;
    // #778: the shard is created on the first admitted row. Until then no seen state is written; the next call rereads at most the same bounded sessions.
    let cursorDir: string | undefined;
    const materialize = () => {
      capture = new CaptureStore({ memoryDir: base, project, cwd });
      cursorDir = join(capture.dir, "ingest"); mkdirSync(cursorDir, { recursive: true, mode: 0o700 }); chmodSync(cursorDir, 0o700);
    };
    if (existsSync(join(shardDir(base, project), "project.json"))) materialize();
    const store = (): CaptureStore => { if (!capture) materialize(); return capture!; };
    const enabled = recordsEnabled(base, cwd);
    for (const session of sessions) {
      result.files++;
      // D3: a whole session belongs to the one project directory it is bound to; anything else is skipped.
      if (session.ambiguous || !ownProject(session.origin)) { result.unattributed!++; result.skipped += session.messages.length; continue; }
      const seen = cursorDir ? loadSeen(seenFile(cursorDir, kind, session.source)) : { stamp: "", ids: [] as string[] };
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
      seen.stamp = session.stamp;
      if (cursorDir) { try { saveSeen(seenFile(cursorDir, kind, session.source), seen); } catch { fail("cursor_busy"); } }
    }
  } catch { fail("scope_changed"); }
  finally { capture?.close(); }
  return result;
}
