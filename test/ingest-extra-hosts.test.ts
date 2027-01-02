import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { hostIngestSource, ingestHost, OPENCODE_QUIET_MS, replayGemini } from "../src/ingest-hosts.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import * as captureOpen from "../src/memory/capture-open.ts";
import * as projectKeys from "../src/memory/project.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { memoryGitSync, realPath } from "../src/memory/platform.ts";
import { shardDir, shardKeyHash } from "../src/memory/shard.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { syncMemory } from "../src/memory/sync.ts";

// #647: synthetic host stores in a temp HOME only; no real user home is read.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const day = Math.floor(Date.now() / 86400000) * 86400000 - 86400000;
const at = (minute: number) => new Date(day + minute * 60000).toISOString();
const line = (value: unknown) => JSON.stringify(value) + "\n";
const SECRET = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
function fixture() {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-host-ingest-"))); roots.push(root);
  const home = join(root, "home"), cwd = join(root, "project"), other = join(root, "other"), base = join(root, "memory");
  mkdirSync(home); mkdirSync(cwd); mkdirSync(other);
  return { root, home, cwd, other, base, env: { HOME: home } as NodeJS.ProcessEnv };
}
function rows(f: ReturnType<typeof fixture>, limit = 100) {
  const capture = new CaptureStore({ memoryDir: f.base, project: memoryProjectKey(f.cwd) });
  try { return capture.rows({ limit }); } finally { capture.close(); }
}
const listing = (dir: string) => readdirSync(dir).sort();

// --- Gemini -----------------------------------------------------------------------------------------------------
function geminiSession(f: ReturnType<typeof fixture>, slug: string, origin: string, records: unknown[], name = "session-2026-11-27T10-00-aaaa1111.jsonl") {
  const dir = join(f.home, ".gemini", "tmp", slug); mkdirSync(join(dir, "chats"), { recursive: true });
  writeFileSync(join(dir, ".project_root"), origin);
  const file = join(dir, "chats", name);
  writeFileSync(file, records.map(line).join(""));
  return file;
}
const header = (sessionId: string, extra: Record<string, unknown> = {}) => ({ sessionId, projectHash: "h".repeat(64), startTime: at(0), lastUpdated: at(1), kind: "main", ...extra });
const gem = (id: string, type: "user" | "gemini", text: string, minute: number, extra: Record<string, unknown> = {}) => ({ id, timestamp: at(minute), type, content: [{ text }], ...extra });

test("#647 AC1: gemini captures final messages once per session and message id; a second pass is a no-op", async () => {
  const f = fixture();
  const file = geminiSession(f, "proj", f.cwd, [header("s1"), gem("m1", "user", "public question", 1), gem("m2", "gemini", "public answer", 2,
    { toolCalls: [{ id: "t1", name: "read_file", args: { path: "src/a.ts" }, status: "success" }] })]);
  const first = await ingestHost("gemini", { cwd: f.cwd, base: f.base, env: f.env });
  expect(first).toMatchObject({ imported: 3, errors: 0, unattributed: 0 });
  expect(rows(f).map(row => [row.agent, row.event, row.excerpt])).toEqual([["gemini", "message", "public question"], ["gemini", "message", "public answer"], ["gemini", "function_call", JSON.stringify({ path: "src/a.ts" })]]);
  expect(await ingestHost("gemini", { cwd: f.cwd, base: f.base, env: f.env })).toMatchObject({ imported: 0, read: 0, errors: 0 });
  // Condition 1: a $set rewrite of the same messages adds no row; a new message adds exactly one.
  writeFileSync(file, [header("s1"), { $set: { messages: [gem("m1", "user", "public question", 1), gem("m2", "gemini", "public answer", 2), gem("m3", "user", "public follow up", 3)] } }].map(line).join(""));
  expect(await ingestHost("gemini", { cwd: f.cwd, base: f.base, env: f.env })).toMatchObject({ imported: 1 });
  expect(rows(f)).toHaveLength(4);
});

test("#839 A3: Gemini ingest removes leading foreign-hook text and a trailing BeforeAgent part without dropping prompts", async () => {
  const f = fixture();
  const interactive = '<hook_context>{"section":"work","text":"range 2 &lt; 3 &gt; 1"}</hook_context>\n\ninteractive prompt';
  const headless = '<hook_context>{"section":"curated","text":"synthetic context canary"}</hook_context>\n\nheadless prompt';
  const laterMention = "Keep this later mention <hook_context>literal document text</hook_context> unchanged";
  const onlyHook = '<hook_context>{"section":"work"}</hook_context>\n\n  ';
  geminiSession(f, "proj", f.cwd, [header("hook-context"), gem("m1", "user", interactive, 1), gem("m2", "user", headless, 2),
    gem("m3", "user", laterMention, 3), gem("m4", "user", onlyHook, 4),
    gem("m5", "user", "prompt stored with separate BeforeAgent context", 5, { content: [
      { text: "prompt stored with separate BeforeAgent context" }, { text: '<hook_context>{"section":"work","text":"trailing synthetic canary"}</hook_context>' },
    ] }),
    gem("m6", "user", "prompt whose final part is not only context", 6, { content: [
      { text: "prompt whose final part is not only context" }, { text: '<hook_context>{"section":"work"}</hook_context> tail' },
    ] })]);
  const first = await ingestHost("gemini", { cwd: f.cwd, base: f.base, env: f.env });
  expect(first).toMatchObject({ imported: 5, errors: 0, unattributed: 0 });
  expect(rows(f).map(row => row.excerpt)).toEqual(["interactive prompt", "headless prompt", laterMention,
    "prompt stored with separate BeforeAgent context", 'prompt whose final part is not only context\n<hook_context>{"section":"work"}</hook_context> tail']);
  expect(JSON.stringify(rows(f))).not.toContain("synthetic context canary");
  expect(JSON.stringify(rows(f))).not.toContain("trailing synthetic canary");
  expect(await ingestHost("gemini", { cwd: f.cwd, base: f.base, env: f.env })).toMatchObject({ imported: 0, read: 0, errors: 0 });
});

test("#647 D4: gemini replays $rewindTo and $patch like the native loader", () => {
  const replay = replayGemini([header("s"), gem("a", "user", "one", 1), gem("b", "gemini", "two", 2), gem("c", "user", "three", 3), { $rewindTo: "b" },
    { $patch: { id: "a", content: [{ text: "one edited" }] } }, gem("d", "gemini", "four", 4), { $patch: { removeIds: ["d"] } }].map(line).join(""));
  expect([...replay.messages.values()].map(message => [message.id, message.content[0].text])).toEqual([["a", "one edited"]]);
});

test("#647 D3: a gemini session in another project, with extra directories or no project root is skipped before any capture write", async () => {
  const f = fixture();
  geminiSession(f, "other", f.other, [header("s2"), gem("m1", "user", "elsewhere", 1)]);
  geminiSession(f, "wide", f.cwd, [header("s3", { directories: [f.cwd, f.other] }), gem("m1", "user", "two dirs", 1)]);
  const result = await ingestHost("gemini", { cwd: f.cwd, base: f.base, env: f.env });
  expect(result).toMatchObject({ imported: 0, unattributed: 2 });
  expect(rows(f)).toEqual([]);
});

test("#647 AC2: secrets, private spans and denied paths are dropped before the shard write; a corrupt line is skipped", async () => {
  const f = fixture();
  const file = geminiSession(f, "proj", f.cwd, [header("s4"), gem("m1", "user", `token ${SECRET}`, 1), gem("m2", "gemini", "keep <private>hidden detail</private> rest", 2), gem("m3", "user", "deny /secret/area/x.txt", 3)]);
  writeFileSync(file, `${line(header("s4"))}{not json\n${[gem("m1", "user", `token ${SECRET}`, 1), gem("m2", "gemini", "keep <private>hidden detail</private> rest", 2), gem("m3", "user", "touch .env", 3)].map(line).join("")}`);
  await ingestHost("gemini", { cwd: f.cwd, base: f.base, env: f.env, policy: { denyPaths: [".env"] } });
  const text = JSON.stringify(rows(f));
  expect(text).not.toContain(SECRET); expect(text).not.toContain("hidden detail"); expect(text).not.toContain(".env");
});

test("#647: gemini Records are finality-unavailable, never staged", async () => {
  const f = fixture();
  geminiSession(f, "proj", f.cwd, [header("s5"), gem("m1", "gemini", "done\namem: decision | - | gemini answers carry no completion marker", 1)]);
  const result = await ingestHost("gemini", { cwd: f.cwd, base: f.base, env: f.env });
  expect(result.records).toMatchObject({ staged: 0, refused: { "finality-unavailable": 1 } });
  expect(rows(f).some(row => row.event === "Record")).toBe(false);
});

test("#647: the gemini hook form ingests exactly its transcript_path", async () => {
  const f = fixture();
  const mine = geminiSession(f, "proj", f.cwd, [header("s6"), gem("m1", "user", "this session", 1)]);
  geminiSession(f, "proj2", f.cwd, [header("s7"), gem("m1", "user", "another session", 1)], "session-other.jsonl");
  await ingestHost("gemini", { cwd: f.cwd, base: f.base, env: f.env, transcript: mine });
  expect(rows(f).map(row => row.excerpt)).toEqual(["this session"]);
});

// --- OpenCode ---------------------------------------------------------------------------------------------------
function opencode(f: ReturnType<typeof fixture>, sessions: { id: string; directory: string; updated: number; title?: string; created?: number; messages: { id: string; role: string; finish?: string; summary?: boolean; created: number; parts: Record<string, unknown>[] }[] }[]) {
  const dir = join(f.home, ".local", "share", "opencode"); mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "opencode.db"));
  db.run("CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)");
  db.run("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL)");
  db.run("CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, data TEXT NOT NULL)");
  for (const session of sessions) {
    db.query("INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?)").run(session.id, session.directory, session.title ?? `New session - ${new Date(session.created ?? 0).toISOString()}`, session.created ?? 0, session.updated);
    for (const message of session.messages) {
      db.query("INSERT INTO message VALUES (?, ?, ?, ?)").run(message.id, session.id, message.created, JSON.stringify({ role: message.role, time: { created: message.created }, ...(message.finish ? { finish: message.finish } : {}), ...(message.summary ? { summary: true, mode: "compaction" } : {}) }));
      message.parts.forEach((part, index) => db.query("INSERT INTO part VALUES (?, ?, ?, ?)").run(`${message.id}-p${index}`, message.id, session.id, JSON.stringify(part)));
    }
  }
  db.close();
  return dir;
}

test("#647 AC1 and condition 2: opencode reads a finished, quiet session without creating any file in its data directory", async () => {
  const f = fixture(), now = day + 3600000, quiet = now - OPENCODE_QUIET_MS - 1;
  const dir = opencode(f, [{ id: "ses1", directory: f.cwd, updated: quiet, messages: [
    { id: "msg1", role: "user", created: quiet - 3000, parts: [{ type: "text", text: "public request" }] },
    { id: "msg2", role: "assistant", finish: "stop", created: quiet - 2000, parts: [{ type: "text", text: "public reply\namem: decision | - | opencode records follow a finished stop message" }, { type: "tool", tool: "bash", state: { status: "completed", input: { command: "ls" } } }] },
    { id: "msg3", role: "assistant", created: quiet - 1000, parts: [{ type: "text", text: "still streaming" }] },
  ] }]);
  const before = listing(dir);
  const result = await ingestHost("opencode", { cwd: f.cwd, base: f.base, env: f.env, now: () => now });
  expect(listing(dir)).toEqual(before);
  expect(result).toMatchObject({ imported: 3, errors: 0, records: { staged: 1 } });
  expect(rows(f).map(row => row.excerpt)).not.toContain("still streaming");
  expect(rows(f).filter(row => row.event === "Record").map(row => row.excerpt)).toEqual(["amem: decision | - | opencode records follow a finished stop message"]);
  expect(await ingestHost("opencode", { cwd: f.cwd, base: f.base, env: f.env, now: () => now })).toMatchObject({ imported: 0, read: 0 });
});

test("#647 D4: an opencode session updated within the quiet delay waits; another project's session is unattributed", async () => {
  const f = fixture(), now = day + 3600000;
  opencode(f, [
    { id: "busy", directory: f.cwd, updated: now - 1000, messages: [{ id: "b1", role: "assistant", finish: "stop", created: now - 2000, parts: [{ type: "text", text: "too fresh" }] }] },
    { id: "away", directory: f.other, updated: now - OPENCODE_QUIET_MS * 2, messages: [{ id: "a1", role: "user", created: now - OPENCODE_QUIET_MS * 3, parts: [{ type: "text", text: "elsewhere" }] }] },
  ]);
  expect(await ingestHost("opencode", { cwd: f.cwd, base: f.base, env: f.env, now: () => now })).toMatchObject({ imported: 0, unattributed: 1 });
  expect(rows(f)).toEqual([]);
});

test("#647 condition 2: an opencode store with pending WAL frames is reported, never read stale", async () => {
  const f = fixture();
  const dir = opencode(f, [{ id: "s", directory: f.cwd, updated: 1, messages: [] }]);
  writeFileSync(join(dir, "opencode.db-wal"), "frames");
  const result = await ingestHost("opencode", { cwd: f.cwd, base: f.base, env: f.env });
  expect(result).toMatchObject({ reason: "source_unavailable", remaining: true, imported: 0 });
});

// --- Antigravity ------------------------------------------------------------------------------------------------
function agy(f: ReturnType<typeof fixture>, conversations: { id: string; uris: string[]; idle: boolean; steps: Record<string, unknown>[] }[]) {
  const root = join(f.home, ".gemini", "antigravity-cli"); mkdirSync(join(root, "brain"), { recursive: true });
  const db = new Database(join(root, "conversation_summaries.db"));
  db.run("CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT, status TEXT)");
  for (const conversation of conversations) {
    db.query("INSERT INTO conversation_summaries VALUES (?, ?, ?)").run(conversation.id, JSON.stringify(conversation.uris), conversation.idle ? "CASCADE_RUN_STATUS_IDLE" : "CASCADE_RUN_STATUS_RUNNING");
    const logs = join(root, "brain", conversation.id, ".system_generated", "logs"); mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "transcript.jsonl"), conversation.steps.map(line).join(""));
  }
  db.close();
  return root;
}
const step = (index: number, type: string, status: string, content: string, extra: Record<string, unknown> = {}) => ({ step_index: index, source: "s", type, status, created_at: at(index), content, ...extra });

test("#647 AC1: agy captures DONE steps of a one-workspace conversation and stages a Record only from an idle final response", async () => {
  const f = fixture();
  const root = agy(f, [{ id: "11111111-aaaa", uris: [pathToFileURL(f.cwd).href], idle: true, steps: [
    step(0, "USER_INPUT", "DONE", "public ask"),
    step(1, "PLANNER_RESPONSE", "DONE", "calling a tool", { tool_calls: [{ name: "view_file", args: { Path: "src/a.ts" } }] }),
    step(2, "PLANNER_RESPONSE", "RUNNING", "partial"),
    step(3, "PLANNER_RESPONSE", "DONE", "final\namem: contract | - | agy records need a DONE step of an idle conversation"),
  ] }]);
  const before = listing(root);
  const result = await ingestHost("agy", { cwd: f.cwd, base: f.base, env: f.env });
  expect(listing(root)).toEqual(before);
  expect(result).toMatchObject({ errors: 0, records: { staged: 1 } });
  expect(rows(f).map(row => row.excerpt)).not.toContain("partial");
  expect(await ingestHost("agy", { cwd: f.cwd, base: f.base, env: f.env })).toMatchObject({ imported: 0, read: 0 });
});

test("#647 D3: an agy conversation with two workspaces, or another project's, is unattributed", async () => {
  const f = fixture();
  agy(f, [
    { id: "22222222-bbbb", uris: [pathToFileURL(f.cwd).href, pathToFileURL(f.other).href], idle: true, steps: [step(0, "USER_INPUT", "DONE", "two roots")] },
    { id: "33333333-cccc", uris: [pathToFileURL(f.other).href], idle: true, steps: [step(0, "USER_INPUT", "DONE", "other root")] },
  ]);
  expect(await ingestHost("agy", { cwd: f.cwd, base: f.base, env: f.env })).toMatchObject({ imported: 0, unattributed: 2 });
  expect(rows(f)).toEqual([]);
});

test("#647: agy skips project lookup for summaries without a transcript and never opens a foreign transcript", async () => {
  const f = fixture(), absent = join(f.root, "absent"), empty = join(f.root, "empty");
  mkdirSync(absent); mkdirSync(empty);
  const root = agy(f, [absent, empty, f.other].map((cwd, i) => ({
    id: `aaaaaaaa-000${i}`, uris: [pathToFileURL(cwd).href], idle: true, steps: [],
  })));
  const dir = (i: number) => join(root, "brain", `aaaaaaaa-000${i}`);
  const log = (i: number) => join(dir(i), ".system_generated", "logs", "transcript.jsonl");
  rmSync(dir(0), { recursive: true });
  rmSync(log(1));
  const lookup = spyOn(projectKeys, "memoryProjectKey"), open = spyOn(fs, "openSync");
  try {
    const result = await ingestHost("agy", { cwd: f.cwd, base: f.base, env: f.env });
    const origins = lookup.mock.calls.map(([cwd]) => cwd);
    expect(origins).toContain(f.other);
    expect(origins).not.toContain(absent);
    expect(origins).not.toContain(empty);
    const opened = open.mock.calls.map(([file]) => file);
    expect(opened).toContain(join(root, "conversation_summaries.db"));
    expect(opened).not.toContain(log(2));
    expect(result).toMatchObject({ files: 1, unattributed: 1, imported: 0, errors: 0 });
  } finally { open.mockRestore(); lookup.mockRestore(); }
});

test("#647: a missing host store is source_unavailable and opens no capture shard", async () => {
  const f = fixture();
  for (const kind of ["gemini", "opencode", "agy"] as const) expect(await ingestHost(kind, { cwd: f.cwd, base: f.base, env: f.env })).toMatchObject({ reason: "source_unavailable", imported: 0 });
  expect(readdirSync(f.root)).not.toContain("memory");
});

test("#647: a warm no-op pass stays within the 150 ms p95 for every host", async () => {
  const f = fixture(), now = day + 3600000;
  geminiSession(f, "proj", f.cwd, [header("w"), ...Array.from({ length: 200 }, (_, i) => gem(`m${i}`, i % 2 ? "gemini" : "user", `message ${i}`, i))]);
  opencode(f, [{ id: "w", directory: f.cwd, updated: now - OPENCODE_QUIET_MS * 2, messages: Array.from({ length: 200 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? "assistant" : "user", ...(i % 2 ? { finish: "stop" } : {}), created: now - 600000 + i, parts: [{ type: "text", text: `message ${i}` }] })) }]);
  agy(f, [{ id: "44444444-dddd", uris: [pathToFileURL(f.cwd).href], idle: true, steps: Array.from({ length: 200 }, (_, i) => step(i, i % 2 ? "PLANNER_RESPONSE" : "USER_INPUT", "DONE", `message ${i}`)) }]);
  for (const kind of ["gemini", "opencode", "agy"] as const) {
    await ingestHost(kind, { cwd: f.cwd, base: f.base, env: f.env, now: () => now });
    const times: number[] = [];
    for (let i = 0; i < 20; i++) { const start = performance.now(); await ingestHost(kind, { cwd: f.cwd, base: f.base, env: f.env, now: () => now }); times.push(performance.now() - start); }
    times.sort((a, b) => a - b);
    expect(times[Math.ceil(times.length * 0.95) - 1]!, kind).toBeLessThanOrEqual(150);
  }
});

test("#647 review: an opencode user message waits until a later assistant message has finished", async () => {
  const f = fixture(), now = day + 3600000, quiet = now - OPENCODE_QUIET_MS - 1;
  opencode(f, [{ id: "ses2", directory: f.cwd, updated: quiet, messages: [
    { id: "u1", role: "user", created: quiet - 4000, parts: [{ type: "text", text: "answered ask" }] },
    { id: "a1", role: "assistant", finish: "stop", created: quiet - 3000, parts: [{ type: "text", text: "done reply" }] },
    { id: "u2", role: "user", created: quiet - 2000, parts: [{ type: "text", text: "unanswered ask" }] },
    { id: "a2", role: "assistant", created: quiet - 1000, parts: [{ type: "text", text: "unfinished" }] },
  ] }]);
  await ingestHost("opencode", { cwd: f.cwd, base: f.base, env: f.env, now: () => now });
  expect(rows(f).map(row => row.excerpt)).toEqual(["answered ask", "done reply"]);
});

test("#647 review: a foreign gemini session is unattributed without opening a capture shard", async () => {
  const f = fixture();
  geminiSession(f, "other", f.other, [header("s9"), gem("m1", "user", "elsewhere", 1)]);
  expect(await ingestHost("gemini", { cwd: f.cwd, base: f.base, env: f.env })).toMatchObject({ imported: 0, unattributed: 1, errors: 0 });
  expect(readdirSync(f.root)).not.toContain("memory");
});

test("#778: opencode ingest from a cwd it admits nothing for creates no capture shard", async () => {
  const f = fixture(), now = day + 3600000, quiet = now - OPENCODE_QUIET_MS - 1;
  opencode(f, [{ id: "away", directory: f.other, updated: quiet, messages: [{ id: "a1", role: "user", created: quiet - 3000, parts: [{ type: "text", text: "elsewhere" }] }, { id: "a2", role: "assistant", finish: "stop", created: quiet - 2000, parts: [{ type: "text", text: "elsewhere reply" }] }] }]);
  for (let run = 0; run < 2; run++) expect(await ingestHost("opencode", { cwd: f.cwd, base: f.base, env: f.env, now: () => now })).toMatchObject({ imported: 0, unattributed: 1 });
  expect(existsSync(join(f.base, "projects")) ? readdirSync(join(f.base, "projects")).filter(name => /^[0-9a-f]{16}$/.test(name)).length : 0).toBe(0);
  // The owning project's ingest creates its shard on the first admitted row.
  expect(await ingestHost("opencode", { cwd: f.other, base: f.base, env: f.env, now: () => now })).toMatchObject({ errors: 0 });
  expect(rows({ ...f, cwd: f.other }).length).toBeGreaterThan(0);
  expect(readdirSync(join(f.base, "projects")).filter(name => /^[0-9a-f]{16}$/.test(name)).length).toBe(1);
});

// --- #839 B1: OpenCode titles and compaction summaries -----------------------------------------------------------
import { captureSessionKey } from "../src/memory/capture-input.ts";
function cursorFiles(f: ReturnType<typeof fixture>) {
  const capture = new CaptureStore({ memoryDir: f.base, project: memoryProjectKey(f.cwd) });
  try { return join(capture.dir, "ingest"); } finally { capture.close(); }
}
const summarySession = (f: ReturnType<typeof fixture>, now: number, extra: { title?: string; summaryText?: string; summaryFinish?: string } = {}) => ({
  id: "ses-b1", directory: f.cwd, updated: now - OPENCODE_QUIET_MS * 2, created: now - 900000, ...(extra.title !== undefined ? { title: extra.title } : {}), messages: [
    { id: "m1", role: "user", created: now - 800000, parts: [{ type: "text", text: "invented question" }] },
    { id: "m2", role: "assistant", finish: "stop", created: now - 700000, parts: [{ type: "text", text: "invented answer" }] },
    { id: "m3", role: "user", created: now - 600000, parts: [{ type: "text", text: "invented follow up" }] },
    { id: "m4", role: "assistant", summary: true, ...(extra.summaryFinish === "" ? {} : { finish: extra.summaryFinish ?? "stop" }), created: now - 500000, parts: [
      { type: "text", text: extra.summaryText ?? "Invented compaction summary.\namem: decision | - | not a record inside a summary" },
      { type: "tool", tool: "bash", state: { status: "completed", input: { command: "ls" } } }] },
  ] });

test("#839 B1: an opencode title and a summary:true message become one Title and one Compact row with the brief's session key", async () => {
  const f = fixture(), now = Date.now();
  opencode(f, [summarySession(f, now, { title: "Invented session title" })]);
  await ingestHost("opencode", { cwd: f.cwd, base: f.base, env: f.env, now: () => now });
  const all = rows(f), session = captureSessionKey("opencode:ses-b1");
  expect(all.filter(row => row.event === "Title").map(row => [row.excerpt, row.session, row.at])).toEqual([["Invented session title", session, new Date(now - 900000).toISOString()]]);
  expect(all.filter(row => row.event === "Compact").map(row => [row.excerpt, row.session])).toEqual([["Invented compaction summary.\namem: decision | - | not a record inside a summary", session]]);
  // AC6: no message, tool or Record row for the summary; the user message before it is still released.
  expect(all.some(row => row.event === "Record" || row.event === "function_call")).toBe(false);
  expect(all.filter(row => row.event === "message").map(row => row.excerpt)).toEqual(["invented question", "invented answer", "invented follow up"]);
  expect(await ingestHost("opencode", { cwd: f.cwd, base: f.base, env: f.env, now: () => now })).toMatchObject({ imported: 0 });
  // A lost cursor re-derives the same rows: the title's time is the session's creation, not its update.
  rmSync(cursorFiles(f), { recursive: true, force: true });
  const db = new Database(join(f.home, ".local", "share", "opencode", "opencode.db")); db.run("UPDATE session SET time_updated = time_updated + 1"); db.close();
  await ingestHost("opencode", { cwd: f.cwd, base: f.base, env: f.env, now: () => now });
  expect(rows(f)).toHaveLength(all.length);
});

test("#839 B1: a changed opencode title adds one row; default titles of both prefixes add none", async () => {
  const f = fixture(), now = Date.now();
  opencode(f, [summarySession(f, now)]);
  await ingestHost("opencode", { cwd: f.cwd, base: f.base, env: f.env, now: () => now });
  expect(rows(f).filter(row => row.event === "Title")).toEqual([]);
  const db = new Database(join(f.home, ".local", "share", "opencode", "opencode.db"));
  db.run("UPDATE session SET title = 'Child session - 2026-12-01T00:00:00.000Z', time_updated = time_updated + 1");
  db.close();
  await ingestHost("opencode", { cwd: f.cwd, base: f.base, env: f.env, now: () => now });
  expect(rows(f).filter(row => row.event === "Title")).toEqual([]);
  for (const title of ["First invented title", "First invented title", "Second invented title"]) {
    const edit = new Database(join(f.home, ".local", "share", "opencode", "opencode.db")); edit.query("UPDATE session SET title = ?, time_updated = time_updated + 1").run(title); edit.close();
    await ingestHost("opencode", { cwd: f.cwd, base: f.base, env: f.env, now: () => now });
  }
  expect(rows(f).filter(row => row.event === "Title").map(row => row.excerpt)).toEqual(["First invented title", "Second invented title"]);
});

test("#839 B1: a compaction already stored as a message keeps that row and gets no Compact row; an unfinished summary waits", async () => {
  const f = fixture(), now = Date.now();
  opencode(f, [summarySession(f, now, { summaryFinish: "" })]);
  await ingestHost("opencode", { cwd: f.cwd, base: f.base, env: f.env, now: () => now });
  expect(rows(f).some(row => row.event === "Compact")).toBe(false);
  const db = new Database(join(f.home, ".local", "share", "opencode", "opencode.db"));
  db.run(`UPDATE message SET data = json_set(data, '$.finish', 'stop') WHERE id = 'm4'`); db.run("UPDATE session SET time_updated = time_updated + 1"); db.close();
  await ingestHost("opencode", { cwd: f.cwd, base: f.base, env: f.env, now: () => now });
  expect(rows(f).filter(row => row.event === "Compact")).toHaveLength(1);

  // A cursor that already holds the message id (ingested before #839 as a message) adds nothing.
  const g = fixture();
  opencode(g, [summarySession(g, now)]);
  const db2 = new Database(join(g.home, ".local", "share", "opencode", "opencode.db")); db2.run(`UPDATE message SET data = json_remove(data, '$.summary') WHERE id = 'm4'`); db2.close();
  await ingestHost("opencode", { cwd: g.cwd, base: g.base, env: g.env, now: () => now });
  const before = rows(g); expect(before.some(row => row.event === "message" && row.excerpt.startsWith("Invented compaction summary"))).toBe(true);
  const db3 = new Database(join(g.home, ".local", "share", "opencode", "opencode.db")); db3.run(`UPDATE message SET data = json_set(data, '$.summary', json('true')) WHERE id = 'm4'`); db3.run("UPDATE session SET time_updated = time_updated + 1"); db3.close();
  await ingestHost("opencode", { cwd: g.cwd, base: g.base, env: g.env, now: () => now });
  expect(rows(g).some(row => row.event === "Compact")).toBe(false);
  expect(rows(g)).toHaveLength(before.length);
});

test("#839 B1: an opencode summary with a secret or private span past character 2000 leaves no text behind", async () => {
  const f = fixture(), now = Date.now(), pad = "invented filler ".repeat(160);
  opencode(f, [summarySession(f, now, { title: `Invented title ${SECRET}`, summaryText: `${pad} then ${SECRET}` })]);
  await ingestHost("opencode", { cwd: f.cwd, base: f.base, env: f.env, now: () => now });
  const text = JSON.stringify(rows(f)) + listing(cursorFiles(f)).map(name => require("node:fs").readFileSync(join(cursorFiles(f), name), "utf8")).join("");
  expect(text).not.toContain(SECRET); expect(text).not.toContain("secret-screened");
  expect(rows(f).some(row => row.event === "Title" || row.event === "Compact")).toBe(false);
  const g = fixture();
  opencode(g, [summarySession(g, now, { summaryText: `${pad} <private>invented hidden detail</private> tail` })]);
  await ingestHost("opencode", { cwd: g.cwd, base: g.base, env: g.env, now: () => now });
  const compact = rows(g).filter(row => row.event === "Compact");
  expect(compact).toHaveLength(1); expect(JSON.stringify(rows(g))).not.toContain("invented hidden detail");
});

// --- #839 B2: Gemini Recap and Antigravity Title ------------------------------------------------------------------
test("#839 B2: a Gemini $set.summary becomes one Recap row at the last message's time; a changed summary adds one, a lost cursor none", async () => {
  // Writer shape: gemini-cli v0.67.0 sessionSummaryUtils appends `{$set: metadataUpdate}` with `summary`; chatRecordingService.updateMetadata appends `{$set: updates}`.
  const f = fixture();
  const file = geminiSession(f, "proj", f.cwd, [header("sr"), gem("m1", "user", "invented question", 1), gem("m2", "gemini", "invented answer", 2), { $set: { lastUpdated: at(3) } }]);
  await ingestHost("gemini", { cwd: f.cwd, base: f.base, env: f.env });
  expect(rows(f).some(row => row.event === "Recap")).toBe(false);
  appendFileSync(file, line({ $set: { summary: "Invented one-line summary" } }));
  await ingestHost("gemini", { cwd: f.cwd, base: f.base, env: f.env });
  const recap = rows(f).filter(row => row.event === "Recap");
  expect(recap.map(row => [row.excerpt, row.at, row.session])).toEqual([["Invented one-line summary", at(2), captureSessionKey("gemini:sr")]]);
  expect(await ingestHost("gemini", { cwd: f.cwd, base: f.base, env: f.env })).toMatchObject({ imported: 0 });
  rmSync(cursorFiles(f), { recursive: true, force: true });
  await ingestHost("gemini", { cwd: f.cwd, base: f.base, env: f.env });
  expect(rows(f).filter(row => row.event === "Recap")).toHaveLength(1);
  appendFileSync(file, line({ $set: { summary: "Invented corrected summary" } }));
  await ingestHost("gemini", { cwd: f.cwd, base: f.base, env: f.env });
  expect(rows(f).filter(row => row.event === "Recap").map(row => row.excerpt)).toEqual(["Invented one-line summary", "Invented corrected summary"]);
});

test("#839 B2: a Gemini summary with a secret or a private span past character 2000 leaves no text", async () => {
  const f = fixture(), pad = "invented filler ".repeat(160);
  geminiSession(f, "proj", f.cwd, [header("ss"), gem("m1", "user", "invented question", 1), { $set: { summary: `${pad} ${SECRET}` } }]);
  await ingestHost("gemini", { cwd: f.cwd, base: f.base, env: f.env });
  expect(JSON.stringify(rows(f))).not.toContain(SECRET); expect(rows(f).some(row => row.event === "Recap")).toBe(false);
  const g = fixture();
  geminiSession(g, "proj", g.cwd, [header("sp"), gem("m1", "user", "invented question", 1), { $set: { summary: `${pad} <private>invented hidden detail</private> kept` } }]);
  await ingestHost("gemini", { cwd: g.cwd, base: g.base, env: g.env });
  expect(rows(g).filter(row => row.event === "Recap")).toHaveLength(1); expect(JSON.stringify(rows(g))).not.toContain("invented hidden detail");
});

function agyTitled(f: ReturnType<typeof fixture>, id: string, title: string, steps: Record<string, unknown>[]) {
  const root = join(f.home, ".gemini", "antigravity-cli"); mkdirSync(join(root, "brain"), { recursive: true });
  const db = new Database(join(root, "conversation_summaries.db"));
  db.run(`CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id text, title text NOT NULL DEFAULT "", preview text NOT NULL DEFAULT "", workspace_uris text NOT NULL, status text NOT NULL DEFAULT "", raw_summary blob, PRIMARY KEY (conversation_id))`);
  db.query("INSERT OR REPLACE INTO conversation_summaries (conversation_id, title, preview, workspace_uris, status, raw_summary) VALUES (?, ?, 'INVENTED PREVIEW', ?, 'CASCADE_RUN_STATUS_IDLE', ?)")
    .run(id, title, JSON.stringify([pathToFileURL(f.cwd).href]), Buffer.from("INVENTED RAW SUMMARY"));
  db.close();
  const logs = join(root, "brain", id, ".system_generated", "logs"); mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "transcript.jsonl"), steps.map(line).join(""));
}

test("#839 B2: an Antigravity title becomes one Title row; a title set later is read, the same title adds none, raw_summary and preview never", async () => {
  const f = fixture(), id = "44444444-dddd", steps = [step(0, "USER_INPUT", "DONE", "invented ask"), step(1, "PLANNER_RESPONSE", "DONE", "invented reply")];
  agyTitled(f, id, "", steps);
  await ingestHost("agy", { cwd: f.cwd, base: f.base, env: f.env });
  expect(rows(f).some(row => row.event === "Title")).toBe(false);
  agyTitled(f, id, "Invented agy title", steps);
  await ingestHost("agy", { cwd: f.cwd, base: f.base, env: f.env });
  expect(rows(f).filter(row => row.event === "Title").map(row => [row.excerpt, row.at, row.session])).toEqual([["Invented agy title", at(0), captureSessionKey(`agy:${id}`)]]);
  expect(await ingestHost("agy", { cwd: f.cwd, base: f.base, env: f.env })).toMatchObject({ imported: 0 });
  rmSync(cursorFiles(f), { recursive: true, force: true });
  await ingestHost("agy", { cwd: f.cwd, base: f.base, env: f.env });
  agyTitled(f, id, "Renamed agy title", steps);
  await ingestHost("agy", { cwd: f.cwd, base: f.base, env: f.env });
  expect(rows(f).filter(row => row.event === "Title").map(row => row.excerpt)).toEqual(["Invented agy title", "Renamed agy title"]);
  const text = JSON.stringify(rows(f));
  expect(text).not.toContain("INVENTED RAW SUMMARY"); expect(text).not.toContain("INVENTED PREVIEW");
  const g = fixture();
  agyTitled(g, id, `Title ${SECRET}`, steps);
  await ingestHost("agy", { cwd: g.cwd, base: g.base, env: g.env });
  expect(JSON.stringify(rows(g))).not.toContain(SECRET); expect(rows(g).some(row => row.event === "Title")).toBe(false);
  const dir = cursorFiles(g), cursors = listing(dir).filter(name => name.startsWith("agy-"));
  expect(cursors).toHaveLength(1);
  const cursor = readFileSync(join(dir, cursors[0]!), "utf8");
  expect(cursor).not.toContain(SECRET);
  expect(cursor).not.toContain(pathToFileURL(g.cwd).href);
  expect(JSON.parse(cursor).stamp).toMatch(/:[a-f0-9]{64}$/);
  expect(await ingestHost("agy", { cwd: g.cwd, base: g.base, env: g.env })).toMatchObject({ imported: 0, read: 0 });
});

test("#839 B2 review: a Gemini session resumed after its summary keeps one Recap, even after the cursor is lost", async () => {
  const f = fixture();
  const file = geminiSession(f, "proj", f.cwd, [header("rs"), gem("m1", "user", "invented question", 1), gem("m2", "gemini", "invented answer", 2), { $set: { summary: "Invented resumed summary" } }]);
  await ingestHost("gemini", { cwd: f.cwd, base: f.base, env: f.env });
  appendFileSync(file, line(gem("m3", "user", "invented resumed question", 5)));
  await ingestHost("gemini", { cwd: f.cwd, base: f.base, env: f.env });
  expect(rows(f).filter(row => row.event === "Recap")).toHaveLength(1);
  rmSync(cursorFiles(f), { recursive: true, force: true });
  await ingestHost("gemini", { cwd: f.cwd, base: f.base, env: f.env });
  expect(rows(f).filter(row => row.event === "Recap").map(row => [row.excerpt, row.at])).toEqual([["Invented resumed summary", at(2)]]);
});

test("agy and opencode replay committed uncheckpointed WAL frames in memory without touching the host directory", async () => {
  const f = fixture(), now = day + 3600000, quiet = now - OPENCODE_QUIET_MS - 1;
  const root = agy(f, [{ id: "55555555-eeee", uris: [pathToFileURL(f.cwd).href], idle: true, steps: [step(0, "USER_INPUT", "DONE", "base agy ask")] }]);
  const agyWriter = new Database(join(root, "conversation_summaries.db"));
  const opDir = opencode(f, [{ id: "ses-base", directory: f.cwd, updated: quiet, messages: [{ id: "m0", role: "user", created: quiet - 2000, parts: [{ type: "text", text: "base opencode ask" }] }, { id: "m1", role: "assistant", finish: "stop", created: quiet - 1000, parts: [{ type: "text", text: "base opencode reply" }] }] }]);
  const opWriter = new Database(join(opDir, "opencode.db"));
  try {
    agyWriter.run("PRAGMA journal_mode = WAL");
    agyWriter.run("PRAGMA wal_autocheckpoint = 0");
    agyWriter.query("INSERT INTO conversation_summaries VALUES (?, ?, ?)").run("66666666-ffff", JSON.stringify([pathToFileURL(f.cwd).href]), "CASCADE_RUN_STATUS_IDLE");
    const walLogs = join(root, "brain", "66666666-ffff", ".system_generated", "logs"); mkdirSync(walLogs, { recursive: true });
    writeFileSync(join(walLogs, "transcript.jsonl"), [step(0, "USER_INPUT", "DONE", "wal-only agy ask")].map(line).join(""));

    opWriter.run("PRAGMA journal_mode = WAL");
    opWriter.run("PRAGMA wal_autocheckpoint = 0");
    opWriter.query("INSERT INTO session VALUES (?, NULL, ?, ?, ?, ?)").run("ses-wal", f.cwd, "WAL session", quiet - 5000, quiet);
    opWriter.query("INSERT INTO message VALUES (?, ?, ?, ?)").run("mw1", "ses-wal", quiet - 1000, JSON.stringify({ role: "assistant", finish: "stop", time: { created: quiet - 1000 } }));
    opWriter.query("INSERT INTO part VALUES (?, ?, ?, ?)").run("mw1-p0", "mw1", "ses-wal", JSON.stringify({ type: "text", text: "wal-only opencode reply" }));

    expect(hostIngestSource("agy", f.env).state).toBe("ready");
    expect(hostIngestSource("opencode", f.env).state).toBe("ready");
    const agyBefore = listing(root), opBefore = listing(opDir);
    const agyWalSize = require("node:fs").statSync(join(root, "conversation_summaries.db-wal")).size;
    expect(agyWalSize).toBeGreaterThan(0);

    const agyRes = await ingestHost("agy", { cwd: f.cwd, base: f.base, env: f.env });
    const opRes = await ingestHost("opencode", { cwd: f.cwd, base: f.base, env: f.env, now: () => now });
    expect(agyRes).toMatchObject({ errors: 0, imported: 2 });
    expect(opRes).toMatchObject({ errors: 0, imported: 4 });
    expect(listing(root)).toEqual(agyBefore);
    expect(listing(opDir)).toEqual(opBefore);
    expect(rows(f).map(r => r.excerpt)).toContain("wal-only agy ask");
    expect(rows(f).map(r => r.excerpt)).toContain("wal-only opencode reply");
  } finally {
    agyWriter.close();
    opWriter.close();
  }
});

test("agy rejects corrupt or unreplayable WAL with source_unavailable and remaining: true", async () => {
  const f = fixture();
  const root = agy(f, [{ id: "77777777-aaaa", uris: [pathToFileURL(f.cwd).href], idle: true, steps: [step(0, "USER_INPUT", "DONE", "unreached")] }]);
  writeFileSync(join(root, "conversation_summaries.db-wal"), "frames");
  expect(hostIngestSource("agy", f.env).state).toBe("wal_pending");
  const result = await ingestHost("agy", { cwd: f.cwd, base: f.base, env: f.env });
  expect(result).toMatchObject({ reason: "source_unavailable", remaining: true, imported: 0 });
});

// Save an actual main + WAL before close checkpoints it. Only mutate the saved copies.
function twoCommits(file: string, first: (writer: Database) => void) {
  const db = new Database(file);
  try {
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA wal_autocheckpoint = 0");
    first(db);
    db.run("PRAGMA user_version = 2");
    const wal = readFileSync(file + "-wal"), frame = 24 + wal.readUInt32BE(8);
    expect(wal.length).toBeGreaterThanOrEqual(32 + 2 * frame);
    return { main: readFileSync(file), wal, frame };
  } finally { db.close(); }
}

for (const kind of ["agy", "opencode"] as const) test(`${kind}: doctor and ingest both reject a bad frame with a valid WAL header`, async () => {
  const f = fixture();
  const file = kind === "agy" ? join(agy(f, []), "conversation_summaries.db") : join(opencode(f, []), "opencode.db");
  const { main, wal } = twoCommits(file, db => db.run("PRAGMA user_version = 1"));
  wal[32 + 16] = wal[32 + 16]! ^ 1;
  writeFileSync(file, main);
  writeFileSync(file + "-wal", wal);
  expect(hostIngestSource(kind, f.env).state).toBe("wal_pending");
  expect(await ingestHost(kind, { cwd: f.cwd, base: f.base, env: f.env })).toMatchObject({ imported: 0, remaining: true, reason: "source_unavailable" });
});

test("agy refuses a gap before current WAL frames but accepts a previous-generation tail", async () => {
  const f = fixture(), opts = { cwd: f.cwd, base: f.base, env: f.env };
  const root = agy(f, [{ id: "77777777-aaaa", uris: [pathToFileURL(f.cwd).href], idle: true, steps: [step(0, "USER_INPUT", "DONE", "stale binding")] }]);
  const file = join(root, "conversation_summaries.db");
  const { main, wal, frame } = twoCommits(file, db => db.query("UPDATE conversation_summaries SET workspace_uris = ?").run(JSON.stringify([pathToFileURL(f.other).href])));
  writeFileSync(file, main);
  const gap = Buffer.from(wal);
  gap[32 + 8] = gap[32 + 8]! ^ 1;
  writeFileSync(file + "-wal", gap);
  expect(hostIngestSource("agy", f.env).state).toBe("wal_pending");
  expect(await ingestHost("agy", opts)).toMatchObject({ reason: "source_unavailable", remaining: true, imported: 0 });
  const salt = wal.length - frame + 8;
  wal[salt] = wal[salt]! ^ 1;
  writeFileSync(file + "-wal", wal);
  expect(hostIngestSource("agy", f.env).state).toBe("ready");
  expect(await ingestHost("agy", opts)).toMatchObject({ errors: 0, remaining: false, imported: 0, unattributed: 1 });
});

test("#965: agy charges invalid UTF-8 transcripts to the 256 changed-read budget and advances past them", async () => {
  const f = fixture(), uris = [pathToFileURL(f.cwd).href];
  const items = Array.from({ length: 257 }, (_, i) => ({ id: `10000000-${String(i).padStart(4, "0")}`, uris, idle: true, steps: [] }));
  const root = agy(f, items);
  for (const { id } of items.slice(0, 256)) writeFileSync(join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl"), Buffer.from([255]));
  writeFileSync(join(root, "brain", items[256]!.id, ".system_generated", "logs", "transcript.jsonl"), line(step(0, "USER_INPUT", "DONE", "eligible")));
  expect(await ingestHost("agy", { cwd: f.cwd, base: f.base, env: f.env })).toMatchObject({
    errors: 256, imported: 0, remaining: true, reason: "source_bound",
  });
  expect(existsSync(join(f.base, "projects"))).toBe(false);
  expect(await ingestHost("agy", { cwd: f.cwd, base: f.base, env: f.env })).toMatchObject({ errors: 0, imported: 1, remaining: false });
}, 30_000);

test("agy discovery orders by last_modified_time DESC and warm sessions do not starve newer or remaining sessions", async () => {
  const f = fixture();
  const root = join(f.home, ".gemini", "antigravity-cli"); mkdirSync(join(root, "brain"), { recursive: true });
  const db = new Database(join(root, "conversation_summaries.db"));
  db.run("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT NOT NULL, status TEXT NOT NULL, last_modified_time TEXT)");
  // 260 older warm sessions + 1 newest session + 1 foreign session + 1 entry without a transcript
  const insert = db.query("INSERT INTO conversation_summaries VALUES (?, ?, 'CASCADE_RUN_STATUS_IDLE', ?)");
  for (let i = 0; i < 260; i++) {
    const id = `00000000-${String(i).padStart(4, "0")}`;
    insert.run(id, JSON.stringify([pathToFileURL(f.cwd).href]), `2026-11-01 00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}+00:00`);
    const logs = join(root, "brain", id, ".system_generated", "logs"); mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "transcript.jsonl"), line(step(0, "USER_INPUT", "DONE", `warm ${i}`)));
  }
  insert.run("ffffffff-9999", JSON.stringify([pathToFileURL(f.other).href]), "2026-12-15 00:00:00+00:00");
  const foreign = join(root, "brain", "ffffffff-9999", ".system_generated", "logs");
  mkdirSync(foreign, { recursive: true });
  writeFileSync(join(foreign, "transcript.jsonl"), line(step(0, "USER_INPUT", "DONE", "foreign")));
  insert.run("ffffffff-8888", JSON.stringify([pathToFileURL(f.cwd).href]), "2026-12-15 00:01:00+00:00"); // no transcript on disk
  db.close();

  // First pass takes 256 newest matching sessions and reports remaining: true
  const first = await ingestHost("agy", { cwd: f.cwd, base: f.base, env: f.env });
  expect(first).toMatchObject({ imported: 256, remaining: true, reason: "source_bound", errors: 0, unattributed: 1 });
  const admitted = rows(f, 500).map(row => row.excerpt);
  expect(admitted).toContain("warm 259");
  expect(admitted).toContain("warm 4");
  expect(admitted).not.toContain("warm 3");
  expect(admitted).not.toContain("warm 0");
  // Second pass skips warm sessions and picks up the remaining 4 without stalling
  const probe = spyOn(captureOpen, "openCaptureStoreIfPresent");
  try {
    const second = await ingestHost("agy", { cwd: f.cwd, base: f.base, env: f.env });
    expect(second).toMatchObject({ imported: 4, remaining: false, errors: 0, unattributed: 1 });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe.mock.calls[0]![0]).toMatchObject({ readOnly: true, maxReadRows: 1 });
  } finally { probe.mockRestore(); }
  // Add a brand-new session with an older UUID but newer last_modified_time
  const db2 = new Database(join(root, "conversation_summaries.db"));
  db2.query("INSERT INTO conversation_summaries VALUES (?, ?, 'CASCADE_RUN_STATUS_IDLE', ?)").run("00000000-000a", JSON.stringify([pathToFileURL(f.cwd).href]), "2026-12-16 00:00:00+00:00");
  db2.close();
  const newLogs = join(root, "brain", "00000000-000a", ".system_generated", "logs"); mkdirSync(newLogs, { recursive: true });
  writeFileSync(join(newLogs, "transcript.jsonl"), line(step(0, "USER_INPUT", "DONE", "newest modified session")));
  const third = await ingestHost("agy", { cwd: f.cwd, base: f.base, env: f.env });
  expect(third).toMatchObject({ imported: 1, remaining: false, errors: 0 });
  expect(rows(f, 500).map(r => r.excerpt)).toContain("newest modified session");
});

function filteredPage(f: ReturnType<typeof fixture>) {
  const uris = [pathToFileURL(f.cwd).href];
  const root = agy(f, Array.from({ length: 257 }, (_, i) => ({
    id: `12345678-${String(i).padStart(4, "0")}`, uris, idle: true,
    steps: [step(0, "USER_INPUT", i === 0 || i % 2 ? "DONE" : "RUNNING", i ? SECRET : "older eligible question")],
  })));
  const db = new Database(join(root, "conversation_summaries.db"));
  db.run("ALTER TABLE conversation_summaries ADD COLUMN last_modified_time INTEGER");
  db.run("UPDATE conversation_summaries SET last_modified_time = rowid");
  db.close();
  const key = memoryProjectKey(f.cwd, { repositoryIsolation: true });
  return { root, pending: join(f.base, "ingest-pending", shardKeyHash(key), "agy-next.json"), shard: shardDir(f.base, key) };
}

test("#965: a filtered first agy page advances without a shard and sync leaves its position local", async () => {
  const f = fixture(), { pending, shard } = filteredPage(f);
  const run = () => ingestHost("agy", { cwd: f.cwd, base: f.base, env: f.env });
  expect(await run()).toMatchObject({ imported: 0, files: 256, remaining: true, reason: "source_bound", errors: 0 });
  expect(existsSync(shard)).toBe(false);
  const position = JSON.parse(readFileSync(pending, "utf8"));
  expect(position).toMatch(/^[a-f0-9]{64}$/);
  expect(fs.lstatSync(pending).mode & 0o777).toBe(0o600);

  const remote = join(f.root, "bare");
  const git = (...args: string[]) => {
    const output = memoryGitSync(args, { encoding: "utf8" });
    expect(output.status).toBe(0);
    return output.stdout;
  };
  git("init", "-q", "--bare", remote);
  const store = new MemoryStore({ memoryDir: f.base, profile: "shared-v1", deferPromotions: true });
  try {
    store.note({ op: "note", project: "example.test/fixture/sync", scope: "project", tier: "long", kind: "finding",
      peer: "fixture", source: "person", text: "published synthetic control", about: [] });
    expect(await syncMemory(store, { remote, visibility: async () => "private" })).toMatchObject({ ok: true, pushed: true });
  } finally { store.close(); }
  const commits = git("-C", remote, "rev-list", "--all").trim().split("\n");
  const history = commits.map(commit => git("-C", remote, "show", "--format=", "--root", commit)).join("");
  expect(history).toContain("published synthetic control");
  expect(history).not.toContain("ingest-pending");
  expect(history).not.toContain(position);
  expect(existsSync(shard)).toBe(false);

  expect(await run()).toMatchObject({ imported: 1, errors: 0, remaining: false });
  expect(existsSync(pending)).toBe(false);
  expect(rows(f).map(row => row.excerpt)).toEqual(["older eligible question"]);
  expect((await run()).imported).toBe(0);
}, 30_000);

test("#965: unsafe agy continuation falls back to newest first and never follows the link", async () => {
  const f = fixture(), { root, pending, shard } = filteredPage(f);
  const opts = { cwd: f.cwd, base: f.base, env: f.env };
  await ingestHost("agy", opts);
  const target = join(f.root, "saved");
  fs.renameSync(pending, target);
  const saved = readFileSync(target, "utf8");
  fs.symlinkSync(target, pending);
  expect(await ingestHost("agy", opts)).toMatchObject({ imported: 0, remaining: true, errors: 0 });
  expect(existsSync(shard)).toBe(false);
  expect(fs.lstatSync(pending).isSymbolicLink()).toBe(true);
  expect(readFileSync(target, "utf8")).toBe(saved);
  rmSync(pending);
  fs.renameSync(target, pending);
  const db = new Database(join(root, "conversation_summaries.db"));
  db.run("DELETE FROM conversation_summaries WHERE rowid=1");
  db.close();
  writeFileSync(join(root, "brain", "12345678-0256", ".system_generated", "logs", "transcript.jsonl"),
    line(step(0, "USER_INPUT", "DONE", "now eligible")));
  expect(await ingestHost("agy", opts)).toMatchObject({ imported: 1, errors: 0 });
}, 30_000);

for (const kind of ["gemini", "agy"] as const) {
  function source() {
    const f = fixture();
    if (kind === "gemini") geminiSession(f, "proj", f.cwd, [header("keep"), gem("m", "user", "original", 1)]);
    else agy(f, [{ id: "12345678-abcd", uris: [pathToFileURL(f.cwd).href], idle: true, steps: [step(0, "USER_INPUT", "DONE", "original")] }]);
    return { f, run: () => ingestHost(kind, { cwd: f.cwd, base: f.base, env: f.env }) };
  }
  test(`#965: ${kind} ignores both stamps and seen IDs after losing the capture DB`, async () => {
    const { f, run } = source();
    expect((await run()).imported).toBe(1);
    const dir = cursorFiles(f);
    rmSync(join(dir, "..", "capture.db"));
    expect(await run()).toMatchObject({ imported: 1, read: 1, errors: 0 });
    expect(rows(f).map(row => row.excerpt)).toEqual(["original"]);
    expect(await run()).toMatchObject({ imported: 0, read: 0 });
  });
  test(`#965: ${kind} validates the database identity, accepts legacy stamps and refuses a mismatched descriptor`, async () => {
    const { f, run } = source();
    expect((await run()).imported).toBe(1);
    const dir = cursorFiles(f), file = join(dir, listing(dir).find(name => name.startsWith(kind + "-"))!);
    const saved = readFileSync(file, "utf8"), { stamp, ids } = JSON.parse(saved);
    expect(stamp).toMatch(/^db-[a-f0-9]{64}:/);
    writeFileSync(file, JSON.stringify({ stamp: stamp.replace(/^db-[a-f0-9]{64}:/, ""), ids }));
    expect(await run()).toMatchObject({ imported: 0, read: 0, errors: 0 });
    writeFileSync(file, saved);
    fs.renameSync(join(dir, "..", "capture.db"), join(f.root, "old.db"));
    expect(rows(f)).toEqual([]); // Another writer has created a valid, different capture DB.
    expect(await run()).toMatchObject({ imported: 1, read: 1, errors: 0 });
    const descriptor = join(shardDir(f.base, memoryProjectKey(f.cwd)), "project.json");
    writeFileSync(descriptor, JSON.stringify({ ...JSON.parse(readFileSync(descriptor, "utf8")), key: "other" }));
    expect(await run()).toMatchObject({ imported: 0, reason: "scope_changed" });
  });
}

for (const kind of ["agy", "opencode"] as const) for (const initial of ["absent", "empty", "nonempty"]) {
  test(`#965: ${kind} refuses a WAL changed during the main read (initially ${initial})`, async () => {
    const f = fixture(), quiet = day + 1000;
    const file = kind === "agy"
      ? join(agy(f, [{ id: "12345678-abcd", uris: [pathToFileURL(f.cwd).href], idle: true, steps: [step(0, "USER_INPUT", "DONE", "stale")] }]), "conversation_summaries.db")
      : join(opencode(f, [{ id: "ses", directory: f.cwd, updated: quiet,
        messages: [{ id: "m", role: "user", created: quiet, parts: [{ type: "text", text: "stale" }] }] }]), "opencode.db");
    const { main, wal, frame } = twoCommits(file, db => db.run("PRAGMA user_version = 1"));
    writeFileSync(file, main);
    if (initial !== "absent") writeFileSync(file + "-wal", wal.subarray(0, initial === "empty" ? 0 : 32 + frame));
    const original = fs.openSync;
    let changed = false;
    const open = spyOn(fs, "openSync").mockImplementation((name, flags, mode) => {
      const fd = original(name, flags, mode);
      if (name === file && !changed) { changed = true; writeFileSync(file + "-wal", wal); }
      return fd;
    });
    try {
      const result = await ingestHost(kind, { cwd: f.cwd, base: f.base, env: f.env });
      expect(changed).toBe(true);
      expect(result).toMatchObject({ reason: "source_unavailable", remaining: true, imported: 0 });
      expect(existsSync(join(f.base, "projects"))).toBe(false);
    } finally { open.mockRestore(); }
  });
}

// Each read of the alias log fails once in turn. A stored Record past its retention makes every append read the log for eviction too.
test("#1314 gemini: no message is stored after the alias log could not be read, and found input remains", async () => {
  const read = fs.readFileSync, append = CaptureStore.prototype.append; let failures = 0, late = 0;
  // With a cutoff the last message is skipped, so nothing is stored after the first one.
  for (const since of [undefined, at(1)]) for (let reads = 0; reads < 60; reads++) {
    const f = fixture(), project = memoryProjectKey(f.cwd), past = Date.parse(at(1)) - 120 * 86_400_000, kept = new CaptureStore({ memoryDir: f.base, project, cwd: f.cwd, now: () => past });
    kept.append({ project, agent: "gemini", event: "Record", excerpt: "amem: decision | - | old", at: new Date(past).toISOString() } as never); kept.close();
    writeFileSync(join(f.base, "aliases.jsonl"), "");
    geminiSession(f, "proj", f.cwd, [header("s1"), gem("m1", "user", "public question", 1), gem("m2", "gemini", "public answer", since ? 0 : 2)]);
    let left = reads, failed = false;
    const spies = [spyOn(fs, "readFileSync").mockImplementation(((path: string, ...rest: never[]) => {
      if (String(path).endsWith("aliases.jsonl") && left-- === 0) { failed = true; throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" }); }
      return read(path, ...rest);
    }) as never), spyOn(CaptureStore.prototype, "append").mockImplementation(function (this: CaptureStore, ...args: never[]) { if (failed) late++; return (append as (...args: never[]) => never).apply(this, args); } as never)];
    let result; try { result = await ingestHost("gemini", { cwd: f.cwd, base: f.base, env: f.env, ...(since ? { since } : {}) }); } finally { for (const spy of spies) spy.mockRestore(); }
    if (!failed) break;
    failures++;
    expect([reads, result.reason, result.remaining]).toEqual([reads, "aliases_unreadable", reads > 0]);
  }
  expect([late, failures > 6, failures < 100]).toEqual([0, true, true]);
}, 60_000);
