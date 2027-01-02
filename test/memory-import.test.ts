import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { existsSync, mkdtempSync, realpathSync, rmSync, readFileSync, statSync, unlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importClaudeMem, importClaudeMemCapture } from "../src/memory/import.ts";
import { MemoryStore, type NoteInput } from "../src/memory/store.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { appendAlias, shardDir } from "../src/memory/shard.ts";
import { appendLifecycle } from "../src/memory/lifecycle.ts";
import { machineId } from "../src/memory/machine.ts";

const originalReadFileSync = fs.readFileSync;

// #258 phase 3: claude-mem import, model-suggested edges kept out of evidence, and the measurement inputs.

const dirs: string[] = [];
const cleanup: (() => unknown)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const temp = (name: string) => { const d = realpathSync(mkdtempSync(join(tmpdir(), `ahub-mem3-${name}-`))); dirs.push(d); return d; };
const open = () => { const s = new MemoryStore({ home: temp("home") }); cleanup.push(() => s.close()); return s; };
const note = (text: string, over: Partial<NoteInput> = {}): NoteInput => ({ op: "note", project: "work/app", scope: "project", tier: "long", kind: "decision", peer: "codex", text, about: [], source: "hub", ...over });

test("claude-mem import copies the hub's notes of this project once, never model answers, PII or secrets, and never writes claude-mem", () => {
  const file = join(temp("cm"), "claude-mem.db");
  const db = new Database(file);
  db.run("CREATE TABLE observations (id INTEGER PRIMARY KEY, project TEXT, title TEXT, text TEXT, narrative TEXT, created_at_epoch INTEGER, metadata TEXT)");
  const add = (project: string, title: string, text: string, metadata: unknown) => db.query("INSERT INTO observations (project, title, text, narrative, created_at_epoch, metadata) VALUES (?, ?, ?, NULL, ?, ?)").run(project, title, text, 1_790_000_000_000, metadata === null ? null : JSON.stringify(metadata));
  add("app", "agent-hub task #3: parser", "regex split fails on quotes", { peer: "codex", task: 3, kind: "fail" });
  add("app", "a decision", "the parser owns quoting", { peer: "claude", kind: "decision" });
  add("app", "ahub ask (model answer): why", "A: because", { peer: "hub", kind: "finding", source: "ahub ask" });
  add("app", "call", "phone 900101-1234567 back", { peer: "codex", kind: "finding" });
  add("app", "creds", "token: abcdefgh12345678", { peer: "codex", kind: "finding" });
  add("other", "elsewhere", "another repo's note", { peer: "codex", kind: "decision" });
  add("work", "superproject", "the superproject's note, under its own policy", { peer: "codex", kind: "decision" });
  add("app", "native observation", "captured by a hook, not a hub note", null);
  db.close();
  // #138, AC9: the import is read-only. The source's bytes (and their SHA-256) must not change, and no -wal/-shm side file may appear.
  const before = readFileSync(file), beforeHash = createHash("sha256").update(before).digest("hex");
  const sideFiles = () => [`${file}-wal`, `${file}-shm`, `${file}-journal`].filter(path => existsSync(path));
  expect(sideFiles()).toEqual([]);
  const s = open();
  const isPii = (t: string) => /\d{6}-\d{7}/.test(t);
  const nodes = (text: string) => text.includes("parser") ? ["symbol:parse@src/csv.ts"] : [];
  const r = importClaudeMem(s, { project: "github.com/o/app", chain: ["work", "app"], isPii, nodes, db: file });
  expect(r).toMatchObject({ read: 5, added: 2, skipped: { model: 1, pii: 1, secret: 1 }, more: false, cursor: 5 }); // only the repository's own name, not the chain above it
  const got = s.list();
  expect(got.map((v) => v.text).sort()).toEqual(["regex split fails on quotes", "the parser owns quoting"]);
  expect(got.every((v) => v.tier === "long" && v.source === "claude-mem" && v.project === "github.com/o/app")).toBe(true);
  expect(got.find((v) => v.kind === "fail")!.about).toEqual(["symbol:parse@src/csv.ts"]); // the text's own nodes, never a bare task number
  // The same observation imported on another machine is the same entry.
  const other = open();
  importClaudeMem(other, { project: "github.com/o/app", chain: ["app"], isPii, nodes, db: file });
  expect(other.list().map((v) => v.id).sort()).toEqual(got.map((v) => v.id).sort());
  // A second import adds nothing, and claude-mem's file is unchanged.
  expect(importClaudeMem(s, { project: "github.com/o/app", chain: ["work", "app"], isPii, db: file }).added).toBe(0);
  const after = readFileSync(file);
  expect(after.equals(before)).toBe(true);
  expect(createHash("sha256").update(after).digest("hex")).toBe(beforeHash);
  expect(sideFiles()).toEqual([]);
  expect(() => importClaudeMem(s, { project: "github.com/o/app", chain: ["app"], isPii, db: join(temp("none"), "missing.db") })).toThrow("no claude-mem store");
});

test("suggested edges remain outside retrieval until confirmed; rejected edges disappear and project scope is enforced", async () => {
  const s = open();
  const a = s.note(note("use a regex split", { about: ["path:src/csv.ts"] }));
  const b = s.note(note("never split with a regex", { about: ["path:src/other.ts"] }));
  const sid = s.suggest(a, b, "contradicts")!;
  expect(s.suggest(a, b, "contradicts")).toBeUndefined(); // once
  const related = () => s.related("work/app", ["path:src/csv.ts"], 8).map((v) => v.id);
  expect(related()).toEqual([a]);
  const edges = () => s.graph("work/app", `mem:${a}`).edges.filter((e) => e.from === `mem:${a}` && e.to === `mem:${b}`).map((e) => e.rel);
  expect(edges()).toEqual(["suggested contradicts"]);
  s.judge(sid.slice(0, 8), "confirm", "user");
  expect(related()).toEqual([a, b]);
  expect(edges()).toEqual(["contradicts"]);
  const other = s.note(note("unrelated", { about: ["path:src/x.ts"] }));
  const rid = s.suggest(a, other, "same_topic")!;
  s.judge(rid, "reject", "user");
  expect(s.graph("work/app", `mem:${a}`).edges.some((e) => e.to === `mem:${other}`)).toBe(false);
  expect(s.suggestions().map((x) => x.status).sort()).toEqual(["confirmed", "rejected"]);
  // Review of #356: another project sees no suggestion between this project's entries, and cannot judge one.
  const third = s.suggest(b, other, "same_topic")!;
  expect(s.suggestions("work/other")).toEqual([]);
  expect(s.judge(third, "confirm", "user", "work/other")).toBeUndefined();
  expect(s.suggestions("work/app").map((x) => x.id)).toContain(third);

});

function sourceRows(rows: { project?: string; text?: string; metadata?: string }[]) {
  const file = join(temp("cursor-source"), "claude-mem.db");
  const db = new Database(file);
  db.run("CREATE TABLE observations (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, title TEXT, text TEXT, narrative TEXT, created_at_epoch INTEGER, metadata TEXT)");
  for (const r of rows) db.query("INSERT INTO observations (project, title, text, created_at_epoch, metadata) VALUES (?, '', ?, 1790000000000, ?)")
    .run(r.project ?? "app", r.text ?? "a useful note", r.metadata ?? '{"peer":"codex"}');
  db.close();
  return file;
}

test("claude-mem project filtering prevents starvation and the local cursor advances bounded windows, including skipped rows", () => {
  const file = sourceRows([
    ...Array.from({ length: 6 }, () => ({ project: "other" })),
    { text: "one" }, { metadata: '{"peer":42}' }, { text: "two" }, { text: "" },
    { metadata: '{"peer":broken}' }, { text: "three" },
  ]);
  const s = open();
  const opts = { project: "github.com/o/app", chain: ["app"], isPii: () => false, db: file, limit: 1 };
  const cursors: number[] = [];
  for (let i = 0; i < 6; i++) {
    const r = importClaudeMem(s, opts);
    expect(r.read).toBe(1);
    expect(r.more).toBe(true);
    cursors.push(r.cursor);
  }
  expect(cursors).toEqual([7, 8, 9, 10, 11, 12]);
  expect(s.list().map((v) => v.text).sort()).toEqual(["one", "three", "two"]);
  expect(importClaudeMem(s, opts)).toMatchObject({ read: 0, added: 0, more: false, cursor: 12 });
  expect(importClaudeMem(s, { ...opts, restart: true, limit: 100 })).toMatchObject({ read: 6, added: 0, more: false, cursor: 12 });
  const cursorFile = join(s.dir, "import-state.json");
  expect(statSync(cursorFile).mode & 0o777).toBe(0o600);
  expect(Object.values(JSON.parse(readFileSync(cursorFile, "utf8")))).toEqual([12]);
  // The same claude-mem basename can belong to distinct hub namespaces; their cursors cannot starve each other.
  expect(importClaudeMem(s, { ...opts, project: "github.com/other/app", limit: 100 })).toMatchObject({ read: 6, added: 3, cursor: 12 });
  const before = s.dump(); s.rebuild(); expect(s.dump()).toBe(before);
});

test("claude-mem cursor survives reopen and resets a recreated project source even when unrelated rows have higher ids", () => {
  const file = sourceRows([{ text: "old one" }, { text: "old two" }]);
  const s = open();
  const opts = { project: "github.com/o/app", chain: ["app"], isPii: () => false, db: file };
  expect(importClaudeMem(s, opts)).toMatchObject({ read: 2, added: 2, cursor: 2 });
  const otherHandle = new MemoryStore({ home: s.dir.slice(0, -"/memory".length) });
  cleanup.push(() => otherHandle.close());
  expect(importClaudeMem(otherHandle, opts)).toMatchObject({ read: 0, added: 0, cursor: 2 });
  // Recreate the database at the same real path: this project restarted below the cursor,
  // while unrelated projects already have ids above it. A global MAX(id) must not hide the reset.
  unlinkSync(file);
  const db = new Database(file);
  db.run("CREATE TABLE observations (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, title TEXT, text TEXT, narrative TEXT, created_at_epoch INTEGER, metadata TEXT)");
  db.run(`INSERT INTO observations (project, text, created_at_epoch, metadata) VALUES ('app', 'new source', 1790000000000, '{"peer":"codex"}')`);
  for (const text of ["foreign two", "foreign three", "foreign four"]) db.query("INSERT INTO observations (project, text, created_at_epoch, metadata) VALUES (?, ?, ?, ?)").run("other", text, 1_790_000_000_000, '{"peer":"codex"}');
  expect(db.query("SELECT MAX(id) AS id FROM observations").get()).toEqual({ id: 4 });
  db.close();
  expect(importClaudeMem(s, opts)).toMatchObject({ read: 1, added: 1, more: false, cursor: 1 });
  expect(s.list().map((v) => v.text).sort()).toEqual(["new source", "old one", "old two"]);
  expect(importClaudeMem(s, opts)).toMatchObject({ read: 0, added: 0, more: false, cursor: 1 });
  writeFileSync(join(s.dir, "import-state.json"), "{broken");
  expect(importClaudeMem(s, opts)).toMatchObject({ read: 1, added: 0, cursor: 1 });
});

test("claude-mem cursor records completed rows after a callback error and restart reconsiders earlier privacy skips", () => {
  const file = sourceRows([{ text: "public first" }, { text: "private later" }, { text: "public last" }]);
  const s = open();
  const base = { project: "github.com/o/app", chain: ["app"], db: file };
  expect(() => importClaudeMem(s, { ...base, isPii: (text) => { if (text.includes("private")) throw new Error("policy unavailable"); return false; } })).toThrow("policy unavailable");
  expect(importClaudeMem(s, { ...base, isPii: (text) => text.includes("private") })).toMatchObject({ read: 2, added: 1, skipped: { pii: 1 }, cursor: 3 });
  // A new policy cannot implicitly revisit skipped history: that is the explicit restart operation.
  expect(importClaudeMem(s, { ...base, isPii: () => false })).toMatchObject({ read: 0, added: 0 });
  expect(importClaudeMem(s, { ...base, restart: true, isPii: () => false })).toMatchObject({ read: 3, added: 1, cursor: 3 });
  expect(s.list()).toHaveLength(3);
});


test("claude-mem import succeeds with a warning when machine-local cursor persistence fails", () => {
  const file = sourceRows([{ text: "recoverable import" }]), s = open(), logs: string[] = [];
  mkdirSync(join(s.dir, "import-state.json")); // a rename onto a directory cannot succeed, even under a privileged user
  const opts = { project: "github.com/o/app", chain: ["app"], db: file, isPii: () => false, log: (line: string) => logs.push(line) };
  expect(importClaudeMem(s, opts)).toMatchObject({ read: 1, added: 1, cursor: 1 });
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain("could not be saved");
  expect(importClaudeMem(s, opts)).toMatchObject({ read: 1, added: 0 });
  expect(s.list()).toHaveLength(1);
});

const CAPTURE_NOW = Date.parse("2026-10-25T00:00:00.000Z"), CAPTURE_DAY = 86_400_000;
function captureFixture() {
  const base = temp("capture-home"), cwd = temp("capture-cwd"), sourceDir = temp("capture-source"), file = join(sourceDir, "claude-mem.db"), db = new Database(file);
  db.run("CREATE TABLE observations (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, title TEXT, text TEXT, narrative TEXT, created_at_epoch INTEGER, origin_device_id TEXT, origin_local_id TEXT)");
  db.run("CREATE TABLE session_summaries (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, request TEXT, investigated TEXT, learned TEXT, completed TEXT, next_steps TEXT, notes TEXT, created_at_epoch INTEGER, origin_device_id TEXT, origin_local_id TEXT)");
  let sequence = 0;
  const origin = () => ["device", String(++sequence)];
  const addObservation = (project: string, text: string, at = CAPTURE_NOW - CAPTURE_DAY) => db.query("INSERT INTO observations (project, text, created_at_epoch, origin_device_id, origin_local_id) VALUES (?, ?, ?, ?, ?)").run(project, text, at, ...origin());
  const addSummary = (project: string, learned: string, at = CAPTURE_NOW - CAPTURE_DAY) => db.query("INSERT INTO session_summaries (project, learned, created_at_epoch, origin_device_id, origin_local_id) VALUES (?, ?, ?, ?, ?)").run(project, learned, at, ...origin());
  const opts = { base, project: "github.com/o/app", cwd, days: 7, now: CAPTURE_NOW, db: file };
  const alias = () => appendAlias(base, { alias: "old/app", key: opts.project, actor: "person", machine: "fixture" });
  const openCapture = () => new CaptureStore({ memoryDir: base, project: opts.project, cwd, now: () => CAPTURE_NOW });
  return { base, cwd, sourceDir, file, db, addObservation, addSummary, opts, alias, openCapture };
}

test("claude-mem capture import leaves an absent project shard alone when no row is admitted", async () => {
  const empty = captureFixture(); empty.alias(); empty.db.close();
  expect(await importClaudeMemCapture(empty.opts)).toMatchObject({ read: 0, added: 0, skipped: 0 });
  expect(existsSync(shardDir(empty.base, empty.opts.project))).toBe(false);

  const screened = captureFixture(); screened.alias(); screened.addObservation("old/app", "withheld capture"); screened.db.close();
  expect(await importClaudeMemCapture({ ...screened.opts, policy: { piiPatterns: ["withheld"] } }))
    .toMatchObject({ read: 1, added: 0, skipped: 1 });
  expect(existsSync(shardDir(screened.base, screened.opts.project))).toBe(false);
});

test("claude-mem capture import scans skipped pages until a row is admitted, then keeps an all-skipped source shard-free", async () => {
  const admitted = captureFixture(); admitted.alias();
  admitted.addObservation("old/app", ""); admitted.addObservation("old/app", ""); admitted.addObservation("old/app", "valid after skipped pages"); admitted.db.close();
  expect(await importClaudeMemCapture({ ...admitted.opts, limit: 1 })).toMatchObject({ read: 3, added: 1, skipped: 2 });
  expect(existsSync(shardDir(admitted.base, admitted.opts.project))).toBe(true);
  const capture = admitted.openCapture();
  try { expect(capture.rows().map(row => row.excerpt)).toEqual(["valid after skipped pages"]); } finally { capture.close(); }

  const skipped = captureFixture(); skipped.alias();
  skipped.addObservation("old/app", ""); skipped.addObservation("old/app", ""); skipped.addObservation("old/app", ""); skipped.db.close();
  expect(await importClaudeMemCapture({ ...skipped.opts, limit: 1 })).toMatchObject({ read: 3, added: 0, skipped: 3, more: false });
  expect(existsSync(shardDir(skipped.base, skipped.opts.project))).toBe(false);
});

test("claude-mem capture import preserves archive and forget refusals before opening a store", async () => {
  for (const op of ["archive", "forget"] as const) {
    const f = captureFixture(); f.alias();
    const capture = f.openCapture(); capture.close();
    appendLifecycle(f.base, { op, key: f.opts.project, actor: "person", machine: machineId(f.base).id });
    f.db.close();
    let error: unknown;
    try { await importClaudeMemCapture(f.opts); } catch (caught) { error = caught; }
    expect(String(error)).toContain(op === "archive" ? "is archived" : "is forgotten");
    expect(existsSync(shardDir(f.base, f.opts.project))).toBe(true);
  }
});

test("claude-mem capture import uses reviewed aliases, bounds days and pages, preserves bytes and rebuilds equal indexes", async () => {
  const f = captureFixture();
  f.addObservation("old/app", "recent observation one"); f.addObservation("old/app", "recent observation two");
  f.addObservation("old/app", "too old", CAPTURE_NOW - 8 * CAPTURE_DAY); f.addObservation("other/app", "unreviewed project");
  f.addSummary("old/app", "recent summary"); f.addSummary("old/app", "old summary", CAPTURE_NOW - 8 * CAPTURE_DAY);
  f.db.close(); const before = readFileSync(f.file);
  expect(await importClaudeMemCapture(f.opts)).toMatchObject({ read: 0, added: 0 });
  f.alias();
  expect(await importClaudeMemCapture({ ...f.opts, limit: 1 })).toMatchObject({ read: 2, added: 2, spooled: 0, more: true });
  expect(await importClaudeMemCapture({ ...f.opts, limit: 1 })).toMatchObject({ read: 1, added: 1, spooled: 0 });
  expect(await importClaudeMemCapture({ ...f.opts, limit: 1 })).toMatchObject({ read: 0, added: 0, more: false });
  const copy = join(f.sourceDir, "copy.db"); writeFileSync(copy, before);
  expect(await importClaudeMemCapture({ ...f.opts, db: copy, restart: true })).toMatchObject({ read: 3, added: 0, skipped: 3 });
  const store = f.openCapture(), dir = store.dir, rows = store.rows(), search = store.readPage({ project: f.opts.project, query: "recent", limit: 10 }).rows;
  expect(rows.map(row => row.event).sort()).toEqual(["observation", "observation", "summary"]);
  expect(rows.some(row => row.excerpt.includes("Learned: recent summary"))).toBe(true);
  expect(rows.every(row => row.agent === "claude-mem" && row.project === f.opts.project)).toBe(true);
  store.close();
  const db = new Database(join(dir, "capture.db"));
  for (const trigger of ["rows_ai", "rows_ad", "rows_au", "rows_mcp_ai", "rows_mcp_ad", "rows_mcp_au"]) db.run(`DROP TRIGGER IF EXISTS ${trigger}`);
  db.run("DROP TABLE IF EXISTS fts"); db.run("DROP TABLE IF EXISTS mcp_fts"); db.close();
  const rebuilt = f.openCapture();
  try {
    expect(rebuilt.rows()).toEqual(rows);
    expect(rebuilt.readPage({ project: f.opts.project, query: "recent", limit: 10 }).rows).toEqual(search);
  } finally { rebuilt.close(); }
  expect(readFileSync(f.file)).toEqual(before);
});

test("claude-mem capture import skips configured policy and secret rows before writing", async () => {
  const f = captureFixture(); f.alias();
  f.addObservation("old/app", "public capture"); f.addObservation("old/app", "withheld capture"); f.addObservation("old/app", "token: abcdefgh12345678"); f.db.close();
  expect(await importClaudeMemCapture({ ...f.opts, policy: { piiPatterns: ["withheld"] } })).toMatchObject({ read: 3, added: 1, skipped: 2 });
  const store = f.openCapture();
  try { expect(store.rows().map(row => row.excerpt)).toEqual(["public capture"]); } finally { store.close(); }
});

test("claude-mem capture import screens observation and summary secrets across the excerpt boundary", async () => {
  const f = captureFixture(); f.alias();
  const secret = `${"a".repeat(1979)} sk-${"Q".repeat(30)}`;
  f.addObservation("old/app", secret); f.addSummary("old/app", secret); f.db.close();
  expect(await importClaudeMemCapture(f.opts)).toMatchObject({ read: 2, added: 0, skipped: 2 });
  const store = f.openCapture();
  try { expect(store.rows()).toEqual([]); } finally { store.close(); }
});

test("claude-mem capture import follows capture cap and retention on every append", async () => {
  const f = captureFixture(); f.alias();
  f.addObservation("old/app", "retention-expired", CAPTURE_NOW - 3 * CAPTURE_DAY);
  for (let index = 0; index < 8; index++) f.addObservation("old/app", `recent-${index}-${"x".repeat(1400)}`);
  f.db.close(); writeFileSync(join(f.base, "capture-config.json"), JSON.stringify({ cap_mb: 0.004, retention_days: 1 }), { mode: 0o600 });
  // #1104: a row older than the tool window (here bounded by the 1-day retention) is not read at all.
  expect(await importClaudeMemCapture(f.opts)).toMatchObject({ read: 8, added: 8 });
  const store = f.openCapture();
  try {
    const rows = store.rows(), stats = store.stats();
    expect(rows.length).toBeGreaterThan(0); expect(rows.length).toBeLessThan(9);
    expect(stats.bytes).toBeLessThanOrEqual(0.004 * 1024 * 1024);
    expect(rows.some(row => row.excerpt.includes("recent-7"))).toBe(true);
    expect(rows.some(row => row.excerpt.includes("retention-expired"))).toBe(false);
  } finally { store.close(); }
});

test("#1121 capture import filters by the windows of the open store, not by a later read of the config", async () => {
  const f = captureFixture(); f.alias();
  f.addObservation("old/app", "twenty days old", CAPTURE_NOW - 20 * CAPTURE_DAY); f.db.close();
  const config = join(f.base, "capture-config.json");
  const windows = (tool: number) => writeFileSync(config, JSON.stringify({ cap_mb: 512, retention_days: 45, tool_retention_days: tool }));
  windows(40); f.openCapture().close();
  let swapped = false;
  const spy = spyOn(fs, "readFileSync").mockImplementation(((path: fs.PathOrFileDescriptor, options?: unknown) => {
    const value = (originalReadFileSync as (p: fs.PathOrFileDescriptor, o?: unknown) => string | Buffer)(path, options);
    if (!swapped && String(path).endsWith("capture-config.json")) { swapped = true; windows(7); }
    return value;
  }) as typeof fs.readFileSync);
  try { expect(await importClaudeMemCapture({ ...f.opts, days: 90 })).toMatchObject({ read: 1, added: 1 }); } finally { spy.mockRestore(); }
  expect(swapped).toBe(true);
});

test("#1121 a store the import creates settles the cutoff before anything is appended, for every source table", async () => {
  const f = captureFixture(); f.alias();
  f.addObservation("old/app", "twenty days old", CAPTURE_NOW - 20 * CAPTURE_DAY); f.addSummary("old/app", "one day old"); f.db.close();
  const config = join(f.base, "capture-config.json");
  const windows = (tool: number) => writeFileSync(config, JSON.stringify({ cap_mb: 512, retention_days: 45, tool_retention_days: tool }));
  windows(7);   // the provisional cutoff skips the old observation; the first admitted row is the summary
  const policy = { host: { screen: async () => { windows(40); return true; } } };
  expect(await importClaudeMemCapture({ ...f.opts, days: 90, policy })).toMatchObject({ read: 2, added: 2, skipped: 0 });
  const store = f.openCapture();
  try { expect(store.stats().rows).toBe(2); } finally { store.close(); }
});

test("#1314 a claude-mem capture import stores nothing after the alias log could not be read", async () => {
  const late: number[] = []; let failures = 0;
  for (let reads = 0; reads < 60; reads++) {
    const f = captureFixture(); f.alias(); f.addObservation("old/app", "first row"); f.addObservation("old/app", "second row"); f.addObservation("old/app", "third row"); f.addObservation("old/app", "withheld row"); f.db.close();
    const opts = { ...f.opts, policy: { piiPatterns: ["withheld"] } };
    const past = CAPTURE_NOW - 120 * CAPTURE_DAY, old = new CaptureStore({ memoryDir: f.base, project: f.opts.project, cwd: f.cwd, now: () => past });
    old.append({ project: f.opts.project, agent: "claude", event: "Record", excerpt: "amem: decision | - | old", at: new Date(past).toISOString() } as never); old.close();
    let left = reads, before: number | undefined, done = false;
    const count = () => { const db = new Database(join(shardDir(f.base, f.opts.project), "machine", machineId(f.base).id, "capture.db"), { readonly: true }); try { return (db.query("SELECT count(*) AS n FROM rows WHERE agent = 'claude-mem'").get() as { n: number }).n; } finally { db.close(); } };
    const spy = spyOn(fs, "readFileSync").mockImplementation(((path: string, ...rest: never[]) => {
      if (String(path).endsWith("aliases.jsonl") && left-- === 0) { before = 0; before = count(); throw Object.assign(new Error("EIO: fixture"), { code: "EIO" }); }
      return originalReadFileSync(path, ...rest);
    }) as never);
    try { await importClaudeMemCapture(opts).then(() => { done = true; }, () => {}); } finally { spy.mockRestore(); }
    if (before === undefined) { expect(done).toBe(true); break; }
    // The next run reads the row of the failure again, and each admitted row is there once.
    failures++; if (done || count() > before || (await importClaudeMemCapture(opts)).read < (before ? 5 - before : 4) || count() !== 3) late.push(reads);
  }
  expect([late, failures > 3, failures < 60]).toEqual([[], true, true]);
}, 60_000);

test("#1314 a claude-mem note import stops at the note whose publication could not read the alias log", () => {
  const late: number[] = []; let failures = 0;
  for (let reads = 0; reads < 60; reads++) {
    const base = temp("note-home"), file = join(temp("note-source"), "claude-mem.db"), db = new Database(file), project = "github.com/o/app";
    db.run("CREATE TABLE observations (id INTEGER PRIMARY KEY, project TEXT, title TEXT, text TEXT, narrative TEXT, created_at_epoch INTEGER, metadata TEXT)");
    for (const text of ["first note", "second note", "third note"]) db.query("INSERT INTO observations (project, title, text, created_at_epoch, metadata) VALUES ('app', 't', ?, 1700000000000, ?)").run(text, JSON.stringify({ peer: "codex", kind: "decision" }));
    db.close(); writeFileSync(join(base, "aliases.jsonl"), "");
    const store = new MemoryStore({ memoryDir: base }), importNote = store.importNote.bind(store);
    let left = reads, failed = false, done = false;
    store.importNote = ((...args: Parameters<typeof importNote>) => { if (failed) late.push(reads); return importNote(...args); }) as typeof store.importNote;
    const run = () => importClaudeMem(store, { project, chain: ["app"], isPii: () => false, db: file });
    const spy = spyOn(fs, "readFileSync").mockImplementation(((path: string, ...rest: never[]) => {
      if (String(path).endsWith("aliases.jsonl") && left-- === 0) { failed = true; throw Object.assign(new Error("EIO: fixture"), { code: "EIO" }); }
      return originalReadFileSync(path, ...rest);
    }) as never);
    try { run(); done = true; } catch { /* checked below */ } finally { spy.mockRestore(); }
    const stopped = failed; failed = false;
    try {
      if (!stopped) { expect(done).toBe(true); break; }
      // The next run handles the note of the failure again and stores each once.
      failures++; if (done || run().read < 1 || store.list().length !== 3) late.push(reads);
    } finally { store.close(); }
  }
  expect([late, failures > 2, failures < 60]).toEqual([[], true, true]);
}, 60_000);
