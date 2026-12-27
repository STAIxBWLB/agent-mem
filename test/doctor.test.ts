import { exportProject } from "../src/memory/project-export.ts";
import { catalogKeys, scanCatalog } from "../src/memory/catalog.ts";
import { captureFinding, writerFinding } from "../src/memory/doctor-text.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { activatePublicPruneView } from "../src/memory/public-prune-activation.ts";
import { preparePublicPruneInput, persistPublicPruneInput } from "../src/memory/public-prune-inputs.ts";
import { readSelector } from "../src/memory/generation.ts";
import { appendAlias, resolveShardProfile } from "../src/memory/shard.ts";
import { publicPruneGraph } from "./fixtures/public-prune-graph.ts";
import { indexFileName } from "../src/memory/index-file.ts";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ingestTranscript } from "../src/ingest.ts";
import { runCli } from "../src/cli.ts";
import { DOCTOR_GIT_TIMEOUT_MS, captureHint, doctorReport, sweepStaleScratch } from "../src/memory/doctor.ts";
import { CandidateStore } from "../src/memory/candidates.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { WorkListStore } from "../src/memory/work-lists.ts";
import { memoryGitSync, realPath } from "../src/memory/platform.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { MemoryStore, openShardStore } from "../src/memory/store.ts";
import { PLACEMENT_PROJECT_ENTRY_WARNING_AT } from "../src/memory/sync-placement-project-directories.ts";
import { readSetupWriterRoots } from "../src/setup.ts";

const cleanup: (() => void)[] = [];
beforeEach(() => {
  // doctor also probes native CLI stores outside AMEM_HOME, including in child processes.
  const home = realPath(mkdtempSync(join(tmpdir(), "amem-doctor-native-")));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  for (const [name, value] of Object.entries({ HOME: home, CODEX_HOME: join(home, ".codex"), XDG_DATA_HOME: join(home, ".local", "share"), GEMINI_CLI_HOME: home })) {
    const prior = process.env[name];
    cleanup.push(() => { if (prior === undefined) delete process.env[name]; else process.env[name] = prior; });
    process.env[name] = value;
  }
});
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
function rig() {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-doctor-test-"))); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const memory = join(root, "memory"), cwd = join(root, "repo");
  mkdirSync(cwd, { recursive: true });
  expect(memoryGitSync(["init", "-q", cwd], { encoding: "utf8" }).status).toBe(0);   // a real repository: the stale check resolves its root with git
  const project = memoryProjectKey(cwd);
  const note = (text: string, extra: Record<string, unknown> = {}) => { const s = new MemoryStore({ memoryDir: memory, deferPromotions: true }); try { return s.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", peer: "me", source: "person", text, about: [], ...extra } as never); } finally { s.close(); } };
  const capture = (agent: string, at: string) => { const c = new CaptureStore({ memoryDir: memory, project, cwd, now: () => Date.parse(at) }); try { c.append({ project, agent, event: "PostToolUse", excerpt: `from ${agent}` }); } finally { c.close(); } };
  return { root, memory, cwd, project, note, capture };
}
test("doctor reads one settings snapshot across pending candidates, brief and capture", async () => {
  const r = rig(), file = join(r.memory, "settings.json");
  r.note("snapshot"); r.capture("codex", new Date().toISOString());
  const pending = new CandidateStore({ memoryDir: r.memory });
  try { pending.put({ project: r.project, kind: "memory", text: "a candidate" } as never, "public"); } finally { pending.close(); }
  const deep = join(process.env.CODEX_HOME!, "sessions", "one", "two");
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, "local.jsonl"), JSON.stringify({ type: "session_meta", payload: { cwd: r.cwd } }) + "\n");
  writeFileSync(file, JSON.stringify({ "brief.session_tokens": 1024, "candidates.age_days": 20, "ingest.max_depth": 1 }));
  const original = fs.openSync;
  let reads = 0;
  const spy = spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
    const fd = original(...args);
    if (args[0] === file && ++reads === 1) {
      writeFileSync(file + ".next", "invalid");
      renameSync(file + ".next", file);
    }
    return fd;
  });
  try {
    const report = await doctor(r);
    expect(reads).toBe(1);
    expect(report.sections.candidates).toMatchObject({ count: 1, oldestExpiresInDays: 20 });
    expect(report.sections.brief.budget).toBe(1024);
    expect(report.sections.capture.clis.codex.backlog).toEqual({ unreadBytes: 0, partial: true });
  } finally { spy.mockRestore(); }
}, 30000);

async function doctor(r: ReturnType<typeof rig>, args: string[] = ["doctor", "--json"], env: Record<string, string> = {}): Promise<any> {
  const saved = process.env.AMEM_HOME; process.env.AMEM_HOME = r.memory;
  try { const out = await runCli(args, { cwd: r.cwd, env, stdinTTY: false }); return args.includes("--json") ? JSON.parse(out) : out; }
  finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; }
}
/** Content hash and size of every file, so a before and after comparison sees any byte that changed or any file that appeared. */
function tree(dir: string, rel = ""): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(join(dir, rel))) return out;
  for (const name of readdirSync(join(dir, rel)).sort()) {
    const path = join(rel, name), stat = statSync(join(dir, path));
    if (stat.isDirectory()) Object.assign(out, tree(dir, path));
    else out[path] = `${createHash("sha1").update(readFileSync(join(dir, path))).digest("hex").slice(0, 10)}:${stat.size}`;
  }
  return out;
}

/**
 * Every file, byte for byte. Two kinds of SQLite bookkeeping are normalised, nothing else: a `-shm` file (wal-index scratch memory, changed by any read-only open) and an EMPTY
 * `-wal` file. Linux removes both when the last connection closes cleanly and a read-only open of that database creates them again empty (macOS leaves them in place), which
 * Ubuntu CI showed; neither holds data. A `-wal` that holds data is still compared byte for byte, and so is every database, log, lock and sidecar: the reviewer's probe found
 * doctor checkpointing both WALs (53592 to 0 bytes), which this still catches.
 */
function exact(r: ReturnType<typeof rig>) {
  return Object.fromEntries(Object.entries(tree(r.memory)).filter(([file, value]) => !/-shm$/.test(file) && !(/-wal$/.test(file) && value.endsWith(":0"))));
}
/** What a clean close leaves on Linux: no -wal and no -shm beside any database. Applying it on every platform makes macOS take the same path Ubuntu does. */
function cleanClose(r: ReturnType<typeof rig>) { for (const file of Object.keys(tree(r.memory))) if (/-(wal|shm)$/.test(file)) rmSync(join(r.memory, file), { force: true }); }

test("doctor is read-only: a home that was never used stays absent, and the FIRST run on a populated home changes no byte (-wal included)", async () => {
  const r = rig();
  const empty = await doctor(r);
  expect(existsSync(r.memory)).toBe(false);                                   // nothing created for a home nobody used
  for (const name of ["duplicates", "stale", "index"]) expect(empty.sections[name].status).toBe("skipped");
  expect(empty.sections.spool).toMatchObject({ status: "ok", fill: "empty", complete: true, active: { files: 0 }, reserve: { files: 0 },
    kinds: { native: 0, summaries: 0, unclassified: 0, complete: true }, classificationCoverage: "complete" });
  expect(empty.status).not.toBe("attention");                                  // nothing to check is not a problem
  r.note("a decision about caching"); r.capture("claude", new Date(Date.now() - 86400_000).toISOString());
  const pending = new CandidateStore({ memoryDir: r.memory }); pending.put({ project: r.project, kind: "memory", text: "a candidate" } as never, "public"); pending.close();
  cleanClose(r);                                                              // the state a normal close leaves on Linux, where a read-only open recreates -wal and -shm
  const before = exact(r);                                                    // no warm-up run: the first doctor is the one measured
  const report = await doctor(r);
  expect(exact(r)).toEqual(before);
  const created = Object.keys(tree(r.memory)).filter(file => !/-(wal|shm)$/.test(file));
  expect(created.sort()).toEqual(Object.keys(before).sort());                 // no file other than SQLite's own bookkeeping appeared
  expect(report.sections.candidates).toMatchObject({ status: "ok", count: 1, unshown: 1 });     // doctor never stamps a candidate as shown
  expect(readdirSync(join(r.memory)).includes("readers") ? readdirSync(join(r.memory, "readers")) : []).toEqual([]);   // and takes no reader lease
  const check = new CandidateStore({ memoryDir: r.memory }); try { expect(check.list({ project: r.project, status: "pending" })).toHaveLength(1); } finally { check.close(); }
});

test("#1239 doctor estimates the unread Codex suffix from a read-only cursor snapshot", async () => {
  const r = rig(), folder = join(process.env.CODEX_HOME!, "sessions");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "rollout-sensitive-name.jsonl"), timestamp = new Date().toISOString();
  const header = JSON.stringify({ type: "session_meta", payload: { cwd: r.cwd }, timestamp }) + "\n";
  const message = JSON.stringify({ type: "response_item", timestamp, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "public text" }] } }) + "\n";
  const suffix = JSON.stringify({ type: "event_msg", payload: { type: "token_count" } }) + "\n";
  writeFileSync(file, header + message + suffix);
  const backlog = async () => (await doctor(r)).sections.capture.clis.codex.backlog;
  expect(await backlog()).toEqual({ unreadBytes: Buffer.byteLength(header + message + suffix), partial: false });
  expect(existsSync(r.memory)).toBe(false);
  const run = (maxBytes?: number) => ingestTranscript("codex", { base: r.memory, cwd: r.cwd, maxBytes });
  expect(await run(Buffer.byteLength(header))).toMatchObject({ read: 1, remaining: true });
  const pending = exact(r);
  expect(await backlog()).toEqual({ unreadBytes: Buffer.byteLength(message + suffix), partial: false });
  expect(exact(r)).toEqual(pending);
  expect(await run(Buffer.byteLength(message))).toMatchObject({ imported: 1, remaining: true });
  writeFileSync(join(folder, "unknown.jsonl"), "unfinished");
  const before = exact(r), native = tree(folder);
  expect(await backlog()).toEqual({ unreadBytes: Buffer.byteLength(suffix), partial: true });
  const human = await doctor(r, ["doctor"]);
  expect(human).toContain("codex project backlog");
  expect(human).toContain("(partial)");
  expect(human).not.toContain("sensitive-name");
  expect(exact(r)).toEqual(before);
  expect(tree(folder)).toEqual(native);
  rmSync(join(folder, "unknown.jsonl"));
  expect(await run()).toMatchObject({ read: 1, remaining: false });
  expect(await backlog()).toEqual({ unreadBytes: 0, partial: false });
});

test("#1239 doctor still reads a pending Codex cursor after a work list creates the shard", async () => {
  const r = rig(), folder = join(process.env.CODEX_HOME!, "sessions");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "rollout-pending.jsonl");
  const header = JSON.stringify({ type: "session_meta", payload: { cwd: r.cwd }, timestamp: new Date().toISOString() }) + "\n";
  writeFileSync(file, header);
  expect(await ingestTranscript("codex", { base: r.memory, cwd: r.cwd })).toMatchObject({ read: 1, imported: 0 });
  const work = new WorkListStore({ base: r.memory, project: r.project, policy: () => true });
  try { await work.write("fixture", { status: "open" }); } finally { work.close(); }
  const before = exact(r);
  const backlog = async () => (await doctor(r)).sections.capture.clis.codex.backlog;
  expect(await backlog()).toEqual({ unreadBytes: 0, partial: false });
  const suffix = JSON.stringify({ type: "event_msg", payload: { type: "token_count" } }) + "\n";
  fs.appendFileSync(file, suffix);
  expect(await backlog()).toEqual({ unreadBytes: Buffer.byteLength(suffix), partial: false });
  expect(exact(r)).toEqual(before);

  // As in moveCursor, a shard cursor supersedes the older pending copy.
  const pending = join(r.memory, "ingest-pending"), saved = join(r.root, "saved");
  renameSync(pending, saved);
  expect(await ingestTranscript("codex", { base: r.memory, cwd: r.cwd })).toMatchObject({ read: 2, remaining: false });
  fs.appendFileSync(file, suffix);
  expect(await backlog()).toEqual({ unreadBytes: Buffer.byteLength(suffix), partial: false });
  renameSync(saved, pending);
  const both = exact(r);
  expect(await backlog()).toEqual({ unreadBytes: Buffer.byteLength(suffix), partial: false });
  expect(exact(r)).toEqual(both);

  // An unreadable shard cursor cannot fall back to a stale copy or a header.
  const name = createHash("sha256").update("codex\n" + file).digest("hex") + ".db";
  const cursor = Object.keys(both).find(key => key.endsWith("/ingest/" + name))!;
  writeFileSync(join(r.memory, cursor), "invalid fixture cursor");
  const corrupt = exact(r);
  expect(await backlog()).toEqual({ unreadBytes: 0, partial: true });
  expect(exact(r)).toEqual(corrupt);
  renameSync(pending, saved);
  expect(await backlog()).toEqual({ unreadBytes: 0, partial: true });
});

test("#1239 doctor marks a shard with missing machine identity partial without counting the header again", async () => {
  const r = rig(), folder = join(process.env.CODEX_HOME!, "sessions"), timestamp = new Date().toISOString();
  mkdirSync(folder, { recursive: true });
  const header = JSON.stringify({ type: "session_meta", payload: { cwd: r.cwd }, timestamp });
  const message = JSON.stringify({ type: "response_item", timestamp, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "fixture" }] } });
  writeFileSync(join(folder, "rollout-machine.jsonl"), header + "\n" + message + "\n");
  expect(await ingestTranscript("codex", { base: r.memory, cwd: r.cwd })).toMatchObject({ imported: 1 });
  rmSync(join(r.memory, "machine.json"));
  const before = exact(r);
  expect((await doctor(r)).sections.capture.clis.codex.backlog).toEqual({ unreadBytes: 0, partial: true });
  expect(exact(r)).toEqual(before);
});

test("#1239 doctor reports partial coverage at the file cap without creating cursors", async () => {
  const r = rig(), folder = join(process.env.CODEX_HOME!, "sessions");
  mkdirSync(folder, { recursive: true });
  const header = JSON.stringify({ type: "session_meta", payload: { cwd: r.cwd } }) + "\n";
  for (let i = 0; i < 129; i++) writeFileSync(join(folder, i + ".jsonl"), header);
  const codex = (await doctor(r)).sections.capture.clis.codex;
  expect(codex.backlog).toEqual({ unreadBytes: 128 * Buffer.byteLength(header), partial: true });
  expect(existsSync(r.memory)).toBe(false);
});

test("#931 doctor counts recent hook measurements without identifying sessions or treating unknown lag as zero", async () => {
  const r = rig();
  const file = join(r.memory, "metrics.jsonl");
  mkdirSync(r.memory, { recursive: true });
  const row = { at: new Date().toISOString(), kind: "hook", transcriptOffset: 23 };
  const write = (samples: object[]) => writeFileSync(file, samples.map(extra => JSON.stringify({ ...row, ...extra })).join("\n") + "\n");
  write([{}]);
  expect((await doctor(r)).sections.transcriptBacklog).toBeUndefined();
  write([{ transcriptBacklogBytes: 22 }]);
  expect((await doctor(r)).sections.transcriptBacklog).toMatchObject({ samples: 1, timedSamples: 0, maxMs: null });
  write([{ transcriptBacklogBytes: 9999999 }, ...Array(195).fill({}), { transcriptBacklogBytes: 22 },
    { transcriptBacklogBytes: 51, transcriptBacklogMs: 7000, session: "hidden-value" }, { transcriptBacklogBytes: 0, transcriptBacklogMs: 0 },
    { transcriptBacklogBytes: -1 }, { transcriptBacklogBytes: "hidden-value" }, { kind: "search", transcriptBacklogBytes: 500 }]);
  const before = tree(r.memory);
  expect((await doctor(r)).sections.transcriptBacklog).toEqual({ status: "ok", samples: 3, behind: 2, maxBytes: 51, timedSamples: 2, maxMs: 7000 });
  const human = await doctor(r, ["doctor"]);
  expect(human).toContain("2 of 3 scans");
  expect(human).not.toContain("hidden-value");
  expect(tree(r.memory)).toEqual(before);
});

test("#930 doctor reports full hook-project and missing cwds without publishing paths or touching the cache", async () => {
  const r = rig(), dir = join(r.memory, "hook-project");
  expect((await doctor(r)).sections.hookProjectCache).toBeUndefined();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 128; i++) {
    const cwd = join(r.root, "private-worktree-" + i);
    if (i < 40) mkdirSync(cwd);
    const file = join(dir, createHash("sha256").update(cwd).digest("hex") + ".json");
    writeFileSync(file, JSON.stringify({ schema: "agent-mem.hook-project/v1", cwd, scope: "a".repeat(64),
      validity: "b".repeat(64), binary: "c".repeat(64), project: "private-project" }), { mode: 0o600 });
  }
  const before = tree(dir);
  expect((await doctor(r)).sections.hookProjectCache).toEqual({
    status: "ok", entries: 128, limit: 128, atCapacity: true, missingCwds: 88, complete: true,
  });
  const output = await doctor(r, ["doctor"]);
  expect(output).toContain("at capacity");
  expect(output).toContain("88 missing");
  expect(output).not.toContain("private-worktree");
  expect(tree(dir)).toEqual(before);
  writeFileSync(join(dir, "unexpected"), "unrelated");
  expect((await doctor(r)).sections.hookProjectCache).toMatchObject({ complete: false, atCapacity: true });
  fs.renameSync(dir, dir + "-other");
  symlinkSync(dir + "-other", dir);
  const unavailable = (await doctor(r)).sections.hookProjectCache;
  expect(unavailable).toMatchObject({ status: "unavailable" });
  expect(JSON.stringify(unavailable)).not.toContain(r.root);
});

test("doctor leaves a live index that is behind the logs untouched: a foreign machine segment and a writer that died before closing", async () => {
  const r = rig(); r.note("indexed by this machine");
  // Another machine's segment arrives (a sync pull) after this machine's index was last refreshed, so the live index is behind the logs.
  const { machineSegment } = await import("./fakes/foreign-segment.ts");
  machineSegment(r.memory, r.project, "another machine's note");
  const before = exact(r);
  const report = await doctor(r);
  expect(exact(r)).toEqual(before);                                           // not refreshed, not checkpointed, no lease
  expect(report.sections.index.status).toBe("ok");                            // the snapshot is brought level in the scratch copy, as a reader would
  const again = await doctor(r);
  expect(exact(r)).toEqual(before); expect(again.sections.duplicates.notes).toBe(2);   // the foreign note is read from the copy
});

test("ordinary doctor keeps its existing telemetry copy inputs", async () => {
  const r = rig(); r.note("synthetic doctor copy");
  const metrics = join(r.memory, "metrics.jsonl"), variants = join(r.memory, "record-variants.jsonl");
  writeFileSync(metrics, ""); writeFileSync(variants, "");
  const copy = fs.copyFileSync, seen: string[] = [];
  const spy = spyOn(fs, "copyFileSync").mockImplementation((from, to, flags) => {
    seen.push(String(from)); return copy(from, to, flags);
  });
  try { await doctor(r); expect(seen).toContain(metrics); expect(seen).toContain(variants); }
  finally { spy.mockRestore(); }
});

test("doctor never migrates or recreates a work list: a deleted lock file stays deleted, and a log with no index still counts in the brief", async () => {
  const r = rig(); r.note("n");
  const { WorkListStore } = await import("../src/memory/work-lists.ts");
  const work = new WorkListStore({ base: r.memory, project: r.project, policy: () => true });
  await work.write("todo", { task: "a work item that must show in the brief" }); work.close();
  const dir = join(r.memory, "projects", readdirSync(join(r.memory, "projects"))[0]!, "work");
  rmSync(join(dir, "mutation-lock.db"), { force: true });
  const before = exact(r);
  const withIndex = await doctor(r);
  expect(exact(r)).toEqual(before);                                           // the lock file was not recreated, nothing migrated
  expect(existsSync(join(dir, "mutation-lock.db"))).toBe(false);
  expect(withIndex.sections.brief.coverage.work).toBe("complete");
  const small = withIndex.sections.brief.tokens;
  rmSync(join(dir, "index.db"), { force: true }); rmSync(join(dir, "index.db-wal"), { force: true }); rmSync(join(dir, "index.db-shm"), { force: true });
  const noIndex = await doctor(r);
  expect(existsSync(join(dir, "index.db"))).toBe(false);                      // not rebuilt in the home
  expect(noIndex.sections.brief.tokens).toBe(small);                          // the log alone gives the same brief: the work item is not dropped (review finding 3)
  expect(noIndex.sections.brief.coverage.work).toBe("complete");
});

test("measureOnly never reaches the live work list: without a scratch work base the work section is unavailable, not claimed complete", async () => {
  const r = rig(); r.note("n");
  const { WorkListStore } = await import("../src/memory/work-lists.ts");
  const work = new WorkListStore({ base: r.memory, project: r.project, policy: () => true });
  await work.write("todo", { task: "a work item" }); work.close();
  const { sessionStartBrief } = await import("../src/session-brief.ts");
  const before = exact(r);
  const none = await sessionStartBrief({ cwd: r.cwd, base: r.memory, project: r.project, measureOnly: {} });
  expect(none.coverage.work).toBe("unavailable");                             // never a silent "complete" for a section that was not read
  expect(none.context).not.toContain("a work item");
  expect(exact(r)).toEqual(before);                                           // and the live work list was not opened (no migration, no lock file, no lease)
  const real = await sessionStartBrief({ cwd: r.cwd, base: r.memory, project: r.project });
  expect(real.coverage.work).toBe("complete"); expect(real.context).toContain("a work item");   // the ordinary brief is unchanged
});

test("doctor creates no project, work-list, capture or lease file for a project the home has never seen, while a note-only home still gets its brief cost", async () => {
  const r = rig(); r.note("only a curated note");
  const before = tree(r.memory);
  const report = await doctor(r);
  const created = Object.keys(tree(r.memory)).filter(file => !(file in before));
  expect(created.filter(file => /^projects\/|work|readers\//.test(file))).toEqual([]);
  expect(report.sections.brief).toMatchObject({ status: "ok", coverage: { curated: "complete" } });
  expect(report.sections.brief.tokens).toBeGreaterThan(0);
});

test("doctor reports notes with identical text as duplicates, a note about a deleted path as stale, and an index that equals a rebuild", async () => {
  const r = rig(); writeFileSync(join(r.cwd, "keep.ts"), "x");
  r.note("same words");
  const single = await doctor(r);
  expect(single.sections.duplicates).toMatchObject({ status: "ok", notes: 1, identicalGroups: 0 });
  const s = new MemoryStore({ memoryDir: r.memory }); try { s.note({ op: "note", project: r.project, scope: "project", tier: "long", kind: "finding", peer: "other", source: "person", text: "  Same   words ", about: [] } as never); } finally { s.close(); }
  const twice = await doctor(r);
  expect(twice.sections.duplicates).toMatchObject({ status: "attention", notes: 2, identicalGroups: 1 });   // case and spacing do not hide a duplicate
  expect(twice.sections.duplicates.examples[0]).toHaveLength(2);
  expect(twice.sections.duplicates.examples[0].every((id: string) => /^[a-f0-9]{8}$/.test(id))).toBe(true);   // ids only, never note text
  expect(JSON.stringify(twice)).not.toContain("same words");
  r.note("this refers to a file", { about: ["path:gone/missing.ts"] }); r.note("this refers to a kept file", { about: ["path:keep.ts"] });
  const stale = await doctor(r);
  expect(stale.sections.stale).toMatchObject({ status: "attention", missingReferences: 1, hint: expect.stringContaining("own shell") });
  expect(stale.sections.index).toMatchObject({ status: "ok" });
});

test("doctor checks stale paths only for the bound project and its aliases", async () => {
  const r = rig();
  const alias = "example.test/old-project";
  const localId = r.note("bound project note", { about: ["path:missing.ts", "path:gone.ts"] });
  const aliasId = r.note("aliased project note", { project: alias, about: ["path:old.ts"] });
  r.note("foreign shared note", { project: "example.test/foreign", scope: "shared", about: ["path:foreign.ts"] });
  writeFileSync(join(r.cwd, "present.ts"), "");
  r.note("bound project note with an existing path", { about: ["path:present.ts", "path:absent.ts"] });
  appendAlias(r.memory, { alias, key: r.project, actor: "person", machine: "fixture" });

  const report = await doctor(r);
  expect(report.sections.duplicates.notes).toBe(4);
  expect(report.sections.stale).toMatchObject({ status: "attention", checked: 3, missingReferences: 2 });
  expect([...report.sections.stale.examples].sort()).toEqual([localId.slice(0, 8), aliasId.slice(0, 8)].sort());
});

test("doctor detects an index that differs from a rebuild of the logs", async () => {
  const r = rig(); r.note("one"); r.note("two");
  expect((await doctor(r)).sections.index.status).toBe("ok");
  const { Database } = await import("bun:sqlite");
  const db = new Database(join(r.memory, indexFileName(false))); db.run("DELETE FROM entries WHERE rowid = (SELECT MIN(rowid) FROM entries)"); db.close();
  const sick = await doctor(r);
  expect(sick.sections.index.status).toBe("attention"); expect(sick.sections.index.hint).toContain("amem rebuild");
  expect(sick.status).toBe("attention");
});

test("capture freshness is reported per CLI, from the hook receipts and the capture rows, and a CLI without a hook is manual", async () => {
  const r = rig(); r.note("n");
  const { applySetup, planSetup } = await import("../src/setup.ts");
  const calls: string[][] = [];
  const entry = join(r.root, "installed", "bin", "amem.js");
  const env = { HOME: r.root, AMEM_HOME: r.memory, CODEX_HOME: join(r.root, ".codex"), KIMI_CODE_HOME: join(r.root, ".kimi-code"), PI_CODING_AGENT_DIR: join(r.root, ".pi", "agent") };
  // The stand-in for `codex mcp add amem -- <bun> <entry> mcp`: what the real CLI would write into the staged CODEX_HOME.
  const native = (argv: string[], staged: Record<string, string | undefined>) => {
    calls.push(argv); const marker = argv.indexOf("--"), launch = argv.slice(marker + 1);
    mkdirSync(staged.CODEX_HOME!, { recursive: true });
    writeFileSync(join(staged.CODEX_HOME!, "config.toml"), Bun.TOML.stringify({ mcp_servers: { amem: { command: launch[0], args: launch.slice(1) } } }));
  };
  const options = { env, entry, native } as never;
  applySetup(planSetup("codex", "apply", options), options);
  const tenDaysAgo = new Date(Date.now() - 10 * 86400_000).toISOString();
  r.capture("codex", tenDaysAgo); r.capture("claude", new Date().toISOString());
  const report = await doctor(r);
  const clis = report.sections.capture.clis;
  expect(clis.codex).toMatchObject({ hook: "registered", capture: "stale", rows: 1 });         // registered by a real setup receipt, last capture older than 7 days
  expect(clis.claude).toMatchObject({ hook: "manual", capture: "fresh", rows: 1 });
  expect(clis.kimi).toMatchObject({ hook: "manual", capture: "never", lastCaptureAt: null, rows: 0 });
  expect(clis.pi).toMatchObject({ hook: "manual", capture: "never" });
  expect(clis.codex.hint).toContain("amem ingest codex");
  expect(report.sections.capture.status).toBe("attention");                                    // a registered hook whose capture went stale
  expect(report.sections.cadence.ingest).toMatchObject({ codex: "session end", claude: "manual", kimi: "manual", pi: "manual", qwen: "manual" });
  expect(report.sections.cadence.manual).toEqual(["claude", "kimi", "pi", "qwen", "gemini", "opencode", "agy"]);
  expect(clis.qwen).toMatchObject({ hook: "manual", capture: "never" });
  expect(calls.length).toBeGreaterThan(0);
});

test("a receipt that is not a setup receipt of that CLI is not a registered hook", async () => {
  const r = rig(); r.note("n"); mkdirSync(join(r.memory, "setup"), { recursive: true });
  writeFileSync(join(r.memory, "setup", "codex.json"), JSON.stringify({ target: "kimi", phase: "applied" }));
  writeFileSync(join(r.memory, "setup", "kimi.json"), "{ not json");
  symlinkSync(join(r.memory, "setup", "codex.json"), join(r.memory, "setup", "pi.json"));
  const report = await doctor(r);
  for (const cli of ["codex", "kimi", "pi"]) expect(report.sections.capture.clis[cli].hook).toBe("manual");
});

test("a setup that was prepared but not applied is not a registered hook, and says so", async () => {
  const r = rig(); r.note("n"); mkdirSync(join(r.memory, "setup"), { recursive: true });
  writeFileSync(join(r.memory, "setup", "kimi.json"), JSON.stringify({ target: "kimi", phase: "prepared" }));
  const report = await doctor(r);
  expect(report.sections.capture.clis.kimi).toMatchObject({ hook: "manual", setup: "prepared, not applied" });
  expect(report.sections.cadence.ingest.kimi).toBe("manual");
});

test("reader leases of a live and of a gone process are counted, and doctor itself takes none", async () => {
  const r = rig(); r.note("n");
  mkdirSync(join(r.memory, "readers"), { recursive: true });
  const lease = (pid: number, signature: string) => writeFileSync(join(r.memory, "readers", `${pid}-${signature}.json`), JSON.stringify({ schema: "agent-mem.reader-lease/v1", pid, signature, renewedAt: new Date().toISOString() }));
  const { processSignature } = await import("../src/memory/platform.ts");
  const parentSig = processSignature(process.ppid) ?? "a".repeat(64);
  lease(process.ppid, parentSig); lease(99999999, "b".repeat(64));
  writeFileSync(join(r.memory, "readers", "junk.json"), "{ nope");
  const report = await doctor(r);
  expect(report.sections.readers).toMatchObject({ status: "attention", stale: 1, unreadable: 1 });
  expect(report.sections.readers.live).toBe(1);                                  // the parent's lease only: doctor opens no live store, so it holds none
});

test("the policy section names what is in effect and the brief reports its budget", async () => {
  const r = rig(); r.note("n");
  writeFileSync(join(r.memory, "amem.config.json"), JSON.stringify({ denyPaths: ["secret/"], piiPatterns: ["alice"], briefBytes: 900 }));
  const report = await doctor(r);
  expect(report.sections.policy).toMatchObject({ status: "ok", denyPaths: 1, piiPatterns: 1, briefBytes: 900 });
  expect(report.sections.brief.budget).toBe(900);
});

test("#1129 a raised brief.session_tokens never makes doctor measure a brief above the hook's own budget", async () => {
  const r = rig(); for (let i = 0; i < 12; i++) r.note(`note ${i} ${"brief filler words ".repeat(12)}`);
  writeFileSync(join(r.memory, "settings.json"), JSON.stringify({ "brief.session_tokens": 8192 }));
  const report = await doctor(r);
  expect(report.sections.brief.budget).toBe(1200);
  expect(report.sections.brief.tokens).toBeGreaterThan(0); expect(report.sections.brief.tokens).toBeLessThanOrEqual(1200);
});

test("the human report names every section, marks attention and shows the hint", async () => {
  const r = rig(); r.note("n");
  const text = await doctor(r, ["doctor"]);
  for (const name of ["duplicates", "stale", "candidates", "capture", "brief", "index", "readers", "policy", "cadence", "drops", "spool"]) expect(text).toContain(`${name}:`);
  expect(text).toMatch(/^ amem doctor  (ok|warning|unknown)$/m);
});

test("#431 AC1: an agent-marked doctor gives the same report a person gets and still creates no home", async () => {
  const r = rig(), env = { HOME: r.root, AMEM_HOME: r.memory };
  const person = JSON.parse(await runCli(["doctor", "--json"], { cwd: r.cwd, env, stdinTTY: false }));
  const agent = JSON.parse(await runCli(["doctor", "--json"], { cwd: r.cwd, env: { ...env, CODEX_THREAD_ID: "x" }, stdinTTY: false }));
  expect(agent.schema).toBe(person.schema); expect(Object.keys(agent).sort()).toEqual(Object.keys(person).sort());
  expect(existsSync(r.memory)).toBe(false);
});

// ---- #435: the scratch copy never outlives an interrupted doctor ----

/**
 * How a doctor ended by `name` must look to its parent: SIGINT, SIGTERM and SIGHUP are re-raised, so the parent sees the signal itself. SIGQUIT's default action is a core dump,
 * which Bun honours (measured on Linux: a 5.9 GB core file and seconds of delay in a container with `ulimit -c unlimited`), so doctor exits with the status that death would have
 * had, 128 + 3, instead. Ubuntu CI is where this showed: it has core dumps on and the re-raised SIGQUIT outlasted the test's wait.
 */
function ended(child: { signalCode: string | number | null; exitCode: number | null }, name: NodeJS.Signals): void {
  if (name === "SIGQUIT") { expect(child.exitCode, name).toBe(131); expect(child.signalCode, name).toBeNull(); }
  else { expect(child.signalCode, name).toBe(name); }
}

function scratchDirs(tmp: string): string[] { return readdirSync(tmp).filter(name => name.startsWith("amem-doctor-")).sort(); }

/** The real binary, run as `amem doctor` with its own TMPDIR so leftovers are countable, stalled inside doctor by a fake `git` that sleeps: the scratch copy is made before that point. */
async function interruptedDoctor(name: NodeJS.Signals | "SIGKILL", group = true): Promise<{ left: string[]; tmp: string; exit: number | null; signal: string | number | null }> {
  const r = rig(); r.note("a note to copy"); r.capture("claude", new Date().toISOString());
  const tmp = join(r.root, "tmp"); mkdirSync(tmp);
  const fake = join(r.root, "bin"); mkdirSync(fake);
  // Real git for everything, except that once doctor's scratch copy exists the next git call (the stale check's repository lookup) stalls like a hung disk: the interrupt then
  // lands while the scratch is there. Before that point (the CLI's own project lookup) it must behave, or doctor would stall before it has a scratch to remove.
  const realGit = Bun.which("git")!;
  const pidFile = join(r.root, "git.pid");
  writeFileSync(join(fake, "git"), `#!/bin/sh\nfor d in ${JSON.stringify(tmp)}/amem-doctor-*; do [ -d "$d" ] && { echo $$ > ${JSON.stringify(pidFile)}; exec sleep 120; }; done\nexec ${JSON.stringify(realGit)} "$@"\n`, { mode: 0o755 });
  const bin = join(import.meta.dir, "../bin/amem.js");
  const env = { ...process.env, AMEM_HOME: r.memory, TMPDIR: tmp, PATH: `${fake}:${process.env.PATH}` } as Record<string, string | undefined>;
  for (const key of ["CLAUDECODE", "CODEX_THREAD_ID", "AGENTHUB_PEER_ID", "CLAUDE_CODE_SESSION_ID", "PI_SESSION_ID"]) delete env[key];
  // Its own process group, so one signal can reach doctor and everything it started the way a terminal's Ctrl-C reaches the whole foreground group.
  const child = Bun.spawn([process.execPath, bin, "doctor"], { cwd: r.cwd, env: env as Record<string, string>, stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
  try {
    // Signal only once git is actually stalled (its pid file exists): a signal sent the instant the scratch appears can land BEFORE doctor spawns that git, and Bun then defers the
    // handler until the loop turns, which a hung synchronous call never lets happen (the stated limit below). That is a different case from the one this test is about.
    for (let i = 0; i < 240 && !existsSync(pidFile); i++) await Bun.sleep(50);
    expect(existsSync(pidFile)).toBe(true);
    expect(scratchDirs(tmp).length).toBe(1);                                                    // the scratch copy exists while doctor runs
    expect(scratchDirs(tmp)[0]).toContain(`amem-doctor-${child.pid}-`);                         // and is named for its owner
    if (group) process.kill(-child.pid, name); else child.kill(name);
    await Promise.race([child.exited, Bun.sleep(12_000)]);
    return { left: scratchDirs(tmp), tmp, exit: child.exitCode, signal: child.signalCode };
  } finally { try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); } }   // the whole group, so a stalled git is never left behind by a failing test
}

test("a signal in the instant between the scratch being made and doctor going on is still handled: the guard is installed before the directory exists (#435, measured: 4 of 60 runs lost it)", async () => {
  // Deterministic, not a race: a child process runs doctorReport with the test seam `afterScratch`, which signals the process itself the moment the directory exists. If the guard
  // were installed after mkdtemp, that signal would take its default action and strand the directory; installed before, the handler removes it and re-raises the signal.
  const r = rig(); r.note("n");
  const tmp = join(r.root, "tmp"); mkdirSync(tmp);
  const script = join(r.root, "instant.ts");
  writeFileSync(script, `const { doctorReport } = await import(${JSON.stringify(join(import.meta.dir, "../src/memory/doctor.ts"))});
const { MemoryStore } = await import(${JSON.stringify(join(import.meta.dir, "../src/memory/store.ts"))});
const name = process.argv[2] as NodeJS.Signals;
await doctorReport({ home: ${JSON.stringify(r.memory)}, homeSource: "test", cwd: ${JSON.stringify(r.cwd)}, project: ${JSON.stringify(r.project)}, aliases: [], now: Date.now(),
  openCurated: (base: string) => new MemoryStore({ memoryDir: base, deferPromotions: true }), afterScratch: () => { process.kill(process.pid, name); } });
console.log("doctor finished");
`);
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const) {
    const child = Bun.spawn([process.execPath, script, name], { env: { ...process.env, TMPDIR: tmp }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    await Promise.race([child.exited, Bun.sleep(12_000)]);
    ended(child, name);                                                                            // ended by the signal (or its conventional status for SIGQUIT), not by finishing
    expect(scratchDirs(tmp), name).toEqual([]);                                                   // and the directory it had just made is gone
    expect(await new Response(child.stdout).text()).not.toContain("doctor finished");
  }
}, 90_000);

for (const name of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const) test(`${name} during doctor removes the scratch copy and still ends doctor with that signal (#435)`, async () => {
  const run = await interruptedDoctor(name);
  expect(run.left).toEqual([]);
  ended({ signalCode: run.signal, exitCode: run.exit }, name);                                  // re-raised after the cleanup, so the shell sees the right status
}, 90_000);

/**
 * Doctor, with a stand-in `git` that logs each call made while the scratch copy exists and stalls call number `stallAt` (0: none). Bun runs a signal handler only when the event loop
 * turns, so a signal that reaches doctor ALONE during a synchronous git call is handled once that call returns: this runs doctor, signals it during the stall, then ends the
 * stalled git (what a terminal's group signal does at once), and reports what is left.
 */
async function stalledAt(stallAt: number, name: NodeJS.Signals | null, endGit = true): Promise<{ calls: number; left: string[]; signal: string | number | null; exit: number | null }> {
  const r = rig(); r.note("n"); r.capture("claude", new Date().toISOString());
  const tmp = join(r.root, "tmp"); mkdirSync(tmp);
  const fake = join(r.root, "bin"); mkdirSync(fake);
  const realGit = Bun.which("git")!, count = join(r.root, "git.count"), pidFile = join(r.root, "git.pid");
  writeFileSync(count, "");
  writeFileSync(join(fake, "git"), `#!/bin/sh
for d in ${JSON.stringify(tmp)}/amem-doctor-*; do
  if [ -d "$d" ]; then
    echo x >> ${JSON.stringify(count)}
    n=$(wc -l < ${JSON.stringify(count)} | tr -d ' ')
    [ "$n" = "${stallAt}" ] && { echo $$ > ${JSON.stringify(pidFile)}; exec sleep 120; }
  fi
done
exec ${JSON.stringify(realGit)} "$@"
`, { mode: 0o755 });
  const env = { ...process.env, AMEM_HOME: r.memory, TMPDIR: tmp, PATH: `${fake}:${process.env.PATH}` } as Record<string, string | undefined>;
  for (const key of ["CLAUDECODE", "CODEX_THREAD_ID", "AGENTHUB_PEER_ID", "CLAUDE_CODE_SESSION_ID", "PI_SESSION_ID"]) delete env[key];
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../bin/amem.js"), "doctor"], { cwd: r.cwd, env: env as Record<string, string>, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  const calls = () => readFileSync(count, "utf8").split("\n").filter(Boolean).length;
  try {
    if (name !== null) {
      for (let i = 0; i < 240 && !existsSync(pidFile); i++) await Bun.sleep(50);
      expect(existsSync(pidFile), `git call ${stallAt} was never reached`).toBe(true);
      child.kill(name);                                                                           // doctor alone: its stalled git does not get it
      await Bun.sleep(150); expect(child.exitCode).toBeNull();                                    // still inside the synchronous call
      if (endGit) process.kill(Number(readFileSync(pidFile, "utf8").trim()), "SIGKILL");          // the stalled git ends, the call returns
    }
    await Promise.race([child.exited, Bun.sleep(endGit ? 12_000 : 20_000)]);
    return { calls: calls(), left: scratchDirs(tmp), signal: child.signalCode, exit: child.exitCode };
  } finally { child.kill("SIGKILL"); }
}

test("a signal that reaches doctor alone during ANY git call it makes after the scratch exists still removes the scratch and ends doctor with that signal (#435)", async () => {
  const plain = await stalledAt(0, null);
  expect(plain.exit).toBe(0); expect(plain.left).toEqual([]);
  expect(plain.calls).toBeGreaterThan(1);                                                         // there is more than one place to stall
  for (let k = 1; k <= plain.calls; k++) {
    const run = await stalledAt(k, "SIGTERM");
    expect(run.left, `stalled at git call ${k} of ${plain.calls}`).toEqual([]);
    expect(run.signal, `stalled at git call ${k} of ${plain.calls}`).toBe("SIGTERM");
  }
}, 90_000);

test("a lone signal does not wait for a git that never returns: doctor's own git timeout lets the handler run (#437, measured: 20 s with 4 s calls)", async () => {
  const started = Date.now();
  const run = await stalledAt(1, "SIGTERM", false);                                                // nobody ends the stalled git: only the timeout can
  expect(run.signal).toBe("SIGTERM"); expect(run.left).toEqual([]);
  expect(Date.now() - started).toBeLessThan(DOCTOR_GIT_TIMEOUT_MS + 8_000);
}, 60_000);

test("SIGKILL cannot be handled: the scratch stays, and the next doctor sweeps it because its owner is gone (#435)", async () => {
  const run = await interruptedDoctor("SIGKILL");
  expect(run.left.length).toBe(1);
  const dead = run.left[0]!;
  expect(sweepStaleScratch(run.tmp)).toBe(1);
  expect(existsSync(join(run.tmp, dead))).toBe(false);
}, 90_000);

test("the sweep removes only a scratch directory of a dead owner that this user owns, and nothing else (#435)", () => {
  const tmp = realPath(mkdtempSync(join(tmpdir(), "amem-sweep-"))); cleanup.push(() => rmSync(tmp, { recursive: true, force: true }));
  const make = (name: string) => { mkdirSync(join(tmp, name)); writeFileSync(join(tmp, name, "log"), "a copy of the notes"); return join(tmp, name); };
  const dead = make("amem-doctor-999999-abcdef"), live = make("amem-doctor-4242-ghijkl"), unknown = make("amem-doctor-31337-mnopqr");
  const other = make("amem-doctor-notes"), longer = make("amem-doctor-123-too-long-suffix"), unrelated = make("keep-me");
  // A link and a plain file, both named like a scratch directory with a DEAD owner: only the name test and the type test stand between them and removal.
  const link = join(tmp, "amem-doctor-999998-stuvwx"); symlinkSync(unrelated, link);
  const file = join(tmp, "amem-doctor-999997-yzabcd"); writeFileSync(file, "not a directory");
  const state: Record<number, boolean> = { 999999: false, 999998: false, 999997: false, 4242: true, 31337: true };
  expect(sweepStaleScratch(tmp, pid => state[pid] ?? true)).toBe(1);
  expect(existsSync(dead)).toBe(false);
  for (const kept of [live, unknown, other, longer, unrelated, file]) expect(existsSync(kept), kept).toBe(true);
  expect(lstatSync(link).isSymbolicLink()).toBe(true);                                           // the link itself is still there (existsSync would follow it)
  expect(readFileSync(join(unrelated, "log"), "utf8")).toBe("a copy of the notes");              // and its target is untouched
});

test("the sweep leaves a dead owner's directory alone when this user does not own it (#435)", () => {
  const tmp = realPath(mkdtempSync(join(tmpdir(), "amem-sweep-"))); cleanup.push(() => rmSync(tmp, { recursive: true, force: true }));
  mkdirSync(join(tmp, "amem-doctor-999999-abcdef"));
  const mine = statSync(join(tmp, "amem-doctor-999999-abcdef")).uid;
  expect(sweepStaleScratch(tmp, () => false, Date.now(), mine + 1)).toBe(0);                      // another user's directory in a shared temp directory: not ours to remove
  expect(sweepStaleScratch(tmp, () => false, Date.now(), mine)).toBe(1);
});

test("doctor itself sweeps a dead run's scratch directory before it makes its own (#435)", async () => {
  const r = rig(); r.note("n");
  const tmp = join(r.root, "tmp"); mkdirSync(tmp);
  mkdirSync(join(tmp, "amem-doctor-999999-abcdef")); writeFileSync(join(tmp, "amem-doctor-999999-abcdef", "log"), "left by a killed doctor");
  mkdirSync(join(tmp, `amem-doctor-${process.pid}-liveRun`));                                      // a live run's directory (this test process): never touched
  const env = { ...process.env, AMEM_HOME: r.memory, TMPDIR: tmp } as Record<string, string | undefined>;
  for (const key of ["CLAUDECODE", "CODEX_THREAD_ID", "AGENTHUB_PEER_ID", "CLAUDE_CODE_SESSION_ID", "PI_SESSION_ID"]) delete env[key];
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../bin/amem.js"), "doctor"], { cwd: r.cwd, env: env as Record<string, string>, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await child.exited;
  expect(scratchDirs(tmp)).toEqual([`amem-doctor-${process.pid}-liveRun`]);
}, 90_000);

test("a scratch directory from before the owner's pid was in the name goes only after a day, and a live run's never does (#435)", () => {
  const tmp = realPath(mkdtempSync(join(tmpdir(), "amem-sweep-"))); cleanup.push(() => rmSync(tmp, { recursive: true, force: true }));
  mkdirSync(join(tmp, "amem-doctor-AbC123"));
  const now = Date.now();
  expect(sweepStaleScratch(tmp, () => true, now)).toBe(0);                                      // an hour old at most: could be a run of an older amem in progress
  expect(sweepStaleScratch(tmp, () => true, now + 25 * 3600_000)).toBe(1);
  expect(existsSync(join(tmp, "amem-doctor-AbC123"))).toBe(false);
  expect(sweepStaleScratch(join(tmp, "does-not-exist"))).toBe(0);                               // an unreadable temp directory is not an error
});

test("an ordinary doctor run leaves no scratch directory and no process handler behind (#435)", async () => {
  const r = rig(); r.note("n");
  const before = (["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const).map(name => process.listenerCount(name)), exits = process.listenerCount("exit");
  const tmp = realPath(tmpdir()), had = scratchDirs(tmp);
  await doctor(r);
  expect((["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const).map(name => process.listenerCount(name))).toEqual(before);
  expect(process.listenerCount("exit")).toBe(exits);
  expect(scratchDirs(tmp).filter(name => !had.includes(name))).toEqual([]);
});

test("#132: qwen capture and cadence come from its setup receipt and its capture rows", async () => {
  const r = rig(); r.note("n"); mkdirSync(join(r.memory, "setup"), { recursive: true });
  writeFileSync(join(r.memory, "setup", "qwen.json"), JSON.stringify({ target: "qwen", phase: "applied" }));
  r.capture("qwen", new Date().toISOString());
  const report = await doctor(r);
  expect(report.schema).toBe("amem.doctor/v1");
  expect(report.sections.capture.clis.qwen).toMatchObject({ hook: "registered", hookEvidence: "setup receipt", capture: "fresh", rows: 1 });
  expect(report.sections.cadence.ingest.qwen).toBe("session end");
  expect(report.sections.cadence.manual ?? []).not.toContain("qwen");
});

test("#132: a registered codex hook that never captured names the /hooks trust review", async () => {
  const r = rig(); r.note("n"); mkdirSync(join(r.memory, "setup"), { recursive: true });
  writeFileSync(join(r.memory, "setup", "codex.json"), JSON.stringify({ target: "codex", phase: "applied" }));
  const report = await doctor(r);
  expect(report.sections.capture.clis.codex).toMatchObject({ hook: "registered", capture: "never" });
  expect(report.sections.capture.clis.codex.hint).toContain("/hooks trust review");
  expect(report.sections.capture.status).toBe("attention");
  expect(await doctor(r, ["doctor"])).toContain("/hooks trust review");
});

test("#217: doctor reports both full hook spool tiers without changing pending files", async () => {
  const r = rig(), active = join(r.memory, "hook-spool"), reserve = join(active, ".capacity");
  mkdirSync(reserve, { recursive: true, mode: 0o700 });
  const prefix = `hook-v2-${"a".repeat(64)}-${"b".repeat(64)}-`;
  for (let i = 0; i < 256; i++) writeFileSync(join(active, `${prefix}${i.toString(16).padStart(32, "0")}.json${i === 0 ? ".draining-" + "c".repeat(24) : ""}`), "pending", { mode: 0o600 });
  for (let i = 0; i < 32; i++) writeFileSync(join(reserve, `${prefix}${i.toString(16).padStart(32, "0")}.json`), "reserved", { mode: 0o600 });
  const before = exact(r), report = await doctor(r);
  expect(report.sections.spool).toMatchObject({ status: "attention", fill: "full", coverage: "complete", complete: true, claimed: 1,
    active: { files: 256, bytes: 256 * 7, maxFiles: 256, maxBytes: 2 * 1024 * 1024 },
    reserve: { files: 32, bytes: 32 * 8, maxFiles: 32, maxBytes: 256 * 1024 },
    kinds: { native: 0, summaries: 0, unclassified: 288, complete: false }, classificationCoverage: "partial" });
  expect(Number.isFinite(Date.parse(report.sections.spool!.oldestAt))).toBe(true);
  expect(report.sections.spool!.hint).toContain("pending hook spool needs attention");
  expect(exact(r)).toEqual(before);
  const text = await doctor(r, ["doctor"]);
  expect(text).toMatch(/^  !  warning +spool:/m);
  expect(text).toContain("active 256 of 256 files"); expect(text).toContain("reserve 32 of 32 files");
  expect(text).toContain("1 claimed"); expect(text).not.toContain("amem spool replay");
  expect(text).toContain("native 0, summaries 0, unclassified 288");
  expect(text).toContain("classification partial (native and summary counts are lower bounds)");
  expect(exact(r)).toEqual(before);
});

test("#217: doctor distinguishes known native and summary backlog without exposing capture bodies", async () => {
  const r = rig(), { stageHookCapture, stageTranscriptCapture } = await import("../src/hook-spool.ts");
  const options = { cwd: r.cwd, base: r.memory };
  expect(await stageHookCapture("PostToolUse", { prompt: "native backlog body canary" }, options)).toBeDefined();
  expect(await stageTranscriptCapture({ agent: "claude", event: "Title", at: new Date().toISOString(), excerpt: "summary backlog body canary" }, options)).toBeDefined();
  const before = exact(r), report = await doctor(r);
  expect(report.sections.spool).toMatchObject({ status: "ok", fill: "pending", coverage: "complete", classificationCoverage: "complete",
    kinds: { native: 1, summaries: 1, unclassified: 0, complete: true } });
  const text = await doctor(r, ["doctor"]);
  expect(text).toContain("native 1, summaries 1, unclassified 0; classification complete");
  for (const canary of ["native backlog body canary", "summary backlog body canary"]) {
    expect(JSON.stringify(report)).not.toContain(canary); expect(text).not.toContain(canary);
  }
  expect(exact(r)).toEqual(before);
});

test("#217: doctor flags a nearly full byte cap even when few pending files exist", async () => {
  const r = rig(), active = join(r.memory, "hook-spool");
  mkdirSync(active, { recursive: true, mode: 0o700 });
  writeFileSync(join(active, "pending.json"), Buffer.alloc(Math.ceil(2 * 1024 * 1024 * 0.9)));
  const before = exact(r), report = await doctor(r);
  expect(report.sections.spool).toMatchObject({ status: "attention", fill: "nearly_full", coverage: "complete", active: { files: 1 } });
  expect(exact(r)).toEqual(before);
});

for (const surface of ["active", "reserve"] as const) test("#217: a symlinked hook spool tier is unavailable, never a healthy zero: " + surface, async () => {
  const r = rig(), target = join(r.root, "foreign"), active = join(r.memory, "hook-spool");
  mkdirSync(target); writeFileSync(join(target, "leave-alone"), "foreign pending bytes");
  mkdirSync(surface === "active" ? r.memory : active, { recursive: true, mode: 0o700 });
  const linked = surface === "active" ? active : join(active, ".capacity");
  symlinkSync(target, linked);
  const before = tree(target), report = await doctor(r);
  expect(report.sections.spool).toMatchObject({ status: "unavailable", reason: "hook spool could not be read safely" });
  expect(report.sections.spool!.active).toBeUndefined();
  expect(lstatSync(linked).isSymbolicLink()).toBe(true); expect(tree(target)).toEqual(before);
  const text = await doctor(r, ["doctor"]);
  expect(text).toMatch(/^  [?]  unknown +spool:/m); expect(text).not.toContain("active 0 of 256 files");
});

test("#132: recent capture drops by reason are an attention item with counts only", async () => {
  const r = rig(); r.note("n");
  expect((await doctor(r)).sections.drops).toMatchObject({ status: "ok", total: 0, counts: {} });
  const { appendMetrics } = await import("../src/memory/metrics.ts");
  const at = new Date().toISOString();
  appendMetrics(r.memory, [{ at, kind: "hook", captureDrops: 2, captureDropReason: "spool_full" }, { at, kind: "hook", captureDrops: 1, captureDropReason: "cwd_removed" }, { at, kind: "search", wallMs: 3 }]);
  const report = await doctor(r);
  expect(report.sections.drops).toMatchObject({ status: "attention", total: 3, counts: { spool_full: 2, cwd_removed: 1 }, window: "recent metrics tail" });
  expect(report.status).toBe("attention");
  expect(Object.keys(report.sections.drops).sort()).toEqual(["counts", "hint", "status", "total", "window"]);
  const text = await doctor(r, ["doctor"]);
  expect(text).toMatch(/^  !  warning +drops:/m); expect(text).toContain("spool full 2, cwd removed 1");
});

test("#132: an existing metrics file doctor cannot read is unavailable, never a healthy zero", async () => {
  const r = rig(); r.note("n"); mkdirSync(r.memory, { recursive: true });
  writeFileSync(join(r.memory, "metrics.jsonl"), Buffer.from([0xff, 0xfe, 0x0a]));   // invalid UTF-8
  const bad = (await doctor(r)).sections.drops;
  expect(bad).toMatchObject({ status: "unavailable", reason: "metrics.jsonl cannot be read or is not UTF-8" });
  const { captureDropSummary } = await import("../src/memory/metrics.ts");
  expect(captureDropSummary(r.memory)).toEqual({});   // hooks still fail open
  rmSync(join(r.memory, "metrics.jsonl")); mkdirSync(join(r.memory, "metrics.jsonl"));
  expect((await doctor(r)).sections.drops.status).toBe("unavailable");
});

test("#132: a torn metrics line is counted, a tail with no decodable record is unavailable", async () => {
  const r = rig(); r.note("n"); mkdirSync(r.memory, { recursive: true });
  const at = new Date().toISOString(), good = JSON.stringify({ at, kind: "hook", captureDrops: 2, captureDropReason: "spool_full" });
  writeFileSync(join(r.memory, "metrics.jsonl"), `${good}\n${good}\n{"at":"${at}","kind":"ho`);
  expect((await doctor(r)).sections.drops).toMatchObject({ status: "attention", total: 4, malformedLines: 1 });
  writeFileSync(join(r.memory, "metrics.jsonl"), "not json\n{also not\n");
  const garbage = (await doctor(r)).sections.drops;
  expect(garbage).toMatchObject({ status: "unavailable", reason: "metrics.jsonl has no decodable record in its recent tail" });
  const text = await doctor(r, ["doctor"]);
  expect(text).toMatch(/^  [?]  unknown +drops:/m); expect(text).not.toContain("none in the recent metrics tail");
  const { captureDropSummary } = await import("../src/memory/metrics.ts");
  expect(captureDropSummary(r.memory)).toEqual({});
});

for (const withRealm of [false, true]) test(`doctor keeps all curated sections available on an activated v2 home, realm=${withRealm}`, async () => {
  const r = rig(); r.note("healthy v2 doctor control");
  await migrateShards({ memoryDir: r.memory, mode: "apply", authorizedPerson: true, tty: true });
  const profile = resolveShardProfile(r.memory, { project: r.project }), realms: Record<string, string> = {};
  if (withRealm) {
    const graph = publicPruneGraph({ note: { project: r.project }, manifest: value => { value.realm = {scope:"project",key:r.project}; } });
    const binding = { realm: graph.manifest.realm, receivingGeneration: profile.generation!, selectorRevision: profile.selectorRevision, inputSetHash: null };
    const registered = persistPublicPruneInput(preparePublicPruneInput({dir:profile.dir,binding,current:()=>binding,input:graph.input}));
    realms[`project:${r.project}`] = registered.inputSetHash;
  }
  await activatePublicPruneView({memoryDir:r.memory,mode:"apply",authorizedPerson:true,tty:true,
    view:{schema:"agent-mem.public-prune-view/v1",receivingGeneration:profile.generation!,realms}});
  const selector = readSelector(r.memory).selector;
  expect(selector?.schema).toBe("agent-mem.profile/v2");
  if (selector?.schema !== "agent-mem.profile/v2") throw new Error("v2 fixture not activated");
  // An unrelated root record must stay out of scratch; only the committed map is copied.
  writeFileSync(join(r.memory,"public-prune-input-sets","f".repeat(64)+".json"),"UNREGISTERED-ROOT-RECORD",{mode:0o600});
  const before = exact(r); let opened = false;
  const report = await doctorReport({home:r.memory,homeSource:"test",cwd:r.cwd,project:r.project,aliases:[],now:Date.now(),openCurated:base=>{
    opened = true; const directory = join(base,"public-prune-input-sets"), file = join(directory,selector.pruneInputSetHash+".json");
    expect(readdirSync(directory)).toEqual([selector.pruneInputSetHash+".json"]);
    expect(lstatSync(directory).mode & 0o777).toBe(0o700); expect(lstatSync(file).mode & 0o777).toBe(0o600);
    return openShardStore({memoryDir:base,project:r.project,deferPromotions:true});
  }});
  expect(opened).toBe(true);
  for (const name of ["duplicates","stale","brief"] as const) expect(report.sections[name].status,name).toBe("ok");
  expect(report.sections.index.status).toBe("skipped"); // Existing split-index diagnostic semantics, rather than copy failure.
  expect(report.sections.brief).toMatchObject({coverage:{curated:"complete"}}); expect(exact(r)).toEqual(before);
  const cli = await doctor(r);
  for (const name of ["duplicates","stale","brief"]) expect(cli.sections[name].status,name).toBe("ok");
  expect(cli.sections.index.status).toBe("skipped");
  expect(exact(r)).toEqual(before);
});

test("#217: doctor preflights the hook-spool floor before inventory", async () => {
  const r = rig(); mkdirSync(r.memory, { recursive: true });
  writeFileSync(join(r.memory, "formats.json"), JSON.stringify([{ surface: "hook-spool", minReader: "99.0.0", since: "2026-11-02" }]));
  const before = exact(r);
  await expect(doctor(r)).rejects.toThrow("hook-spool format floor");
  expect(exact(r)).toEqual(before);
});

test("#453: doctor checks a valid placement home through a private snapshot without changing it", async () => {
  const r = rig();
  const { createPlacementInspectionFixture } = await import("./fakes/sync-placement-inspection.ts");
  const f = await createPlacementInspectionFixture({ project: r.project }); cleanup.push(f.close);
  const before = tree(f.home), saved = process.env.AMEM_HOME; process.env.AMEM_HOME = f.home;
  try {
    const report = JSON.parse(await runCli(["doctor", "--json"], { cwd: r.cwd, env: {}, stdinTTY: false }));
    for (const name of ["duplicates", "stale", "brief"]) expect(["ok", "attention"], `${name}: ${JSON.stringify(report.sections[name])}`).toContain(report.sections[name].status);
    expect(report.sections.index).toMatchObject({ status: "skipped", reason: expect.stringContaining("not applicable to the placement layout") });
    expect(String(report.sections.index.reason).includes("amem rebuild")).toBe(false); expect(report.sections.index.hint).toBeUndefined();
    expect(tree(f.home)).toEqual(before);
  } finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; }
}, 120_000);

test("#863 S4: doctor warns when the project-entry inventory reaches its early warning threshold", async () => {
  const r = rig();
  const { createPlacementInspectionFixture } = await import("./fakes/sync-placement-inspection.ts");
  const f = await createPlacementInspectionFixture({ project: r.project }); cleanup.push(f.close);
  const projects = join(f.home, "projects"), names = new Set(readdirSync(projects));
  for (let i = 0; names.size < PLACEMENT_PROJECT_ENTRY_WARNING_AT; i++) {
    const name = `e${i.toString(16).padStart(15, "0")}`;
    if (names.has(name)) continue;
    mkdirSync(join(projects, name), { mode: 0o700 }); names.add(name);
  }
  const before = tree(f.home), saved = process.env.AMEM_HOME; process.env.AMEM_HOME = f.home;
  try {
    const json = JSON.parse(await runCli(["doctor", "--json"], { cwd: r.cwd, env: {}, stdinTTY: false }));
    expect(json.sections.placementSource).toMatchObject({ status: "attention", entries: PLACEMENT_PROJECT_ENTRY_WARNING_AT,
      entryLimit: 2048, realms: 2, realmLimit: 256, hint: "placement source inventory is nearing its entry or realm limit" });
    const human = await runCli(["doctor"], { cwd: r.cwd, env: {}, stdinTTY: false });
    expect(human).toContain("placement source inventory is nearing its bound");
    expect(human).toContain("amem migrate --sync-placement --dry-run");
    expect(tree(f.home)).toEqual(before);
  } finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; }
});

test("#863 S4: doctor counts the user realm at both sides of the 80% realm warning boundary", async () => {
  const { createPlacementInspectionFixture } = await import("./fakes/sync-placement-inspection.ts");
  for (const [projectMarkers, expectedStatus] of [[203, "ok"], [204, "attention"]] as const) {
    const r = rig(), f = await createPlacementInspectionFixture({ project: r.project }); cleanup.push(f.close);
    const projects = join(f.home, "projects"), names = new Set(readdirSync(projects));
    let markers = [...names].filter(name => existsSync(join(projects, name, "generation.json"))).length;
    for (let i = 0; markers < projectMarkers; i++) {
      const name = `e${i.toString(16).padStart(15, "0")}`;
      if (names.has(name)) continue;
      const dir = join(projects, name); mkdirSync(dir, { mode: 0o700 });
      writeFileSync(join(dir, "generation.json"), "{}\n", { mode: 0o600 });
      names.add(name); markers++;
    }
    const saved = process.env.AMEM_HOME; process.env.AMEM_HOME = f.home;
    try {
      const report = JSON.parse(await runCli(["doctor", "--json"], { cwd: r.cwd, env: {}, stdinTTY: false }));
      expect(report.sections.placementSource).toMatchObject({ status: expectedStatus, entries: projectMarkers,
        entryLimit: 2048, realms: projectMarkers + 1, realmLimit: 256 });
    } finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; }
  }
});

test("#863 S4: unavailable placement inventory shows its reason and next step without placeholder counts", async () => {
  const r = rig();
  const { createPlacementInspectionFixture } = await import("./fakes/sync-placement-inspection.ts");
  const f = await createPlacementInspectionFixture({ project: r.project }); cleanup.push(f.close);
  const marker = join(f.home, "projects", readdirSync(join(f.home, "projects"))[0]!, "generation.json");
  rmSync(marker); symlinkSync(join(f.home, "machine.json"), marker);
  const saved = process.env.AMEM_HOME; process.env.AMEM_HOME = f.home;
  try {
    const json = JSON.parse(await runCli(["doctor", "--json"], { cwd: r.cwd, env: {}, stdinTTY: false }));
    expect(json.sections.placementSource).toMatchObject({ status: "unavailable", reason: "project source inventory could not be checked",
      nextStep: expect.stringContaining("amem migrate --sync-placement --dry-run") });
    const human = await runCli(["doctor"], { cwd: r.cwd, env: {}, stdinTTY: false });
    expect(human).toContain("project source inventory could not be checked");
    expect(human).toContain("next: Inspect the inventory with amem migrate --sync-placement --dry-run");
    expect(human).not.toContain("undefined of undefined");
  } finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; }
});

test("#448: doctor checks an admitted realm through its private snapshot without changing the live home", async () => {
  const r = rig();
  const { inventoryFixture, closeInventoryFixtures } = await import("./fakes/sync-placement-inventory.ts");
  const { applyRealmAdmission } = await import("../src/memory/sync-placement-realm-admission.ts");
  const f = await inventoryFixture(1, ["example.test/doctor/initial"], true); cleanup.push(closeInventoryFixtures);
  expect(await applyRealmAdmission(f.home, r.project, { mode: "apply" })).toMatchObject({ state: "admitted" });
  const before = tree(f.home), saved = process.env.AMEM_HOME; process.env.AMEM_HOME = f.home;
  try {
    const report = JSON.parse(await runCli(["doctor", "--json"], { cwd: r.cwd, env: {}, stdinTTY: false }));
    for (const name of ["duplicates", "stale", "brief"]) expect(["ok", "attention", "skipped"], `${name}: ${JSON.stringify(report.sections[name])}`).toContain(report.sections[name].status);
    expect(report.sections.index).toMatchObject({ status: "skipped", reason: expect.stringContaining("not applicable to the placement layout") });
    expect(String(report.sections.index.reason).includes("amem rebuild")).toBe(false); expect(report.sections.index.hint).toBeUndefined();
    expect(tree(f.home)).toEqual(before);
  } finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; }
}, 120_000);

test("#453: doctor does not report a divergent live placement index as healthy", async () => {
  const r = rig();
  const { createPlacementInspectionFixture } = await import("./fakes/sync-placement-inspection.ts");
  const { shardDir } = await import("../src/memory/shard.ts");
  const { Database } = await import("bun:sqlite");
  const f = await createPlacementInspectionFixture({ project: r.project }); cleanup.push(f.close);
  const db = new Database(join(shardDir(f.home, r.project), indexFileName(true)));
  try { expect(db.run("DELETE FROM entries WHERE rowid = (SELECT MIN(rowid) FROM entries)").changes).toBe(1); }
  finally { db.close(); }
  const before = tree(f.home), saved = process.env.AMEM_HOME; process.env.AMEM_HOME = f.home;
  try {
    const report = JSON.parse(await runCli(["doctor", "--json"], { cwd: r.cwd, env: {}, stdinTTY: false }));
    expect(report.sections.index).toMatchObject({ status: "skipped", reason: expect.stringContaining("not applicable to the placement layout") });
    expect(String(report.sections.index.reason).includes("amem rebuild")).toBe(false); expect(report.sections.index.hint).toBeUndefined();
    expect(tree(f.home)).toEqual(before);
  } finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; }
}, 120_000);

test("#453: doctor reports the real placement guard refusal for broken activation", async () => {
  const r = rig();
  const { createPlacementInspectionFixture } = await import("./fakes/sync-placement-inspection.ts");
  const { placementRuntimeRefusal } = await import("../src/memory/sync-placement-guard.ts");
  const f = await createPlacementInspectionFixture({ project: r.project }); cleanup.push(f.close);
  rmSync(join(f.home, "sync-placement", "active.json"));
  const refusal = placementRuntimeRefusal(f.home); expect(refusal).toBeDefined();
  const before = tree(f.home), saved = process.env.AMEM_HOME; process.env.AMEM_HOME = f.home;
  try {
    const report = JSON.parse(await runCli(["doctor", "--json"], { cwd: r.cwd, env: {}, stdinTTY: false }));
    for (const name of ["duplicates", "stale", "brief", "index"]) expect(report.sections[name]).toMatchObject({ status: "unavailable", reason: expect.stringContaining(refusal!) });
    expect(tree(f.home)).toEqual(before);
  } finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; }
}, 120_000);

test("#453: scratch admission is absent from public entries and only doctor imports its creator", async () => {
  for (const entry of [await import("../src/index.ts"), await import("../src/memory/platform.ts"), await import("../src/ui/plugin.ts")]) {
    expect(Object.hasOwn(entry, "withDoctorPlacementScratch")).toBe(false);
    expect(Object.hasOwn(entry, "doctorScratchBinding")).toBe(false);
    expect(Object.hasOwn(entry, "doctorScratchInventory")).toBe(false);
  }
  const root = join(import.meta.dir, "../src"), users: string[] = [];
  const walk = (dir: string): void => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, item.name);
      if (item.isDirectory()) walk(file);
      else if (item.name.endsWith(".ts") && item.name !== "sync-placement-guard.ts"
        && readFileSync(file, "utf8").includes("withDoctorPlacementScratch")) users.push(file);
    }
  };
  walk(root); expect(users).toEqual([join(root, "memory/doctor.ts")]);
});


test("#453: admission rejects an unrelated directory and a replaced scratch inode", async () => {
  const r = rig();
  const { createPlacementInspectionFixture } = await import("./fakes/sync-placement-inspection.ts");
  const { withDoctorPlacementScratch, doctorScratchBinding, doctorScratchInventory, placementRuntimeRefusal } = await import("../src/memory/sync-placement-guard.ts");
  const f = await createPlacementInspectionFixture({ project: r.project }); cleanup.push(f.close);
  const other = join(r.root, "other"); mkdirSync(other, { mode: 0o700 });
  for (const name of ["profile.json", "shards.json"]) copyFileSync(join(f.home, name), join(other, name));
  await withDoctorPlacementScratch(f.home, () => {}, async scratch => {
    const home = join(scratch, "home");
    for (const name of ["profile.json", "shards.json"]) copyFileSync(join(f.home, name), join(home, name));
    expect(doctorScratchBinding(home)).toBeDefined();
    expect(doctorScratchInventory(home)).toBeDefined();
    expect(doctorScratchBinding(other)).toBeUndefined();
    expect(doctorScratchInventory(other)).toBeUndefined();
    expect(placementRuntimeRefusal(other)).toBeDefined();
    renameSync(home, join(scratch, "original")); mkdirSync(home, { mode: 0o700 });
    for (const name of ["profile.json", "shards.json"]) copyFileSync(join(f.home, name), join(home, name));
    expect(doctorScratchBinding(home)).toBeUndefined();
    expect(doctorScratchInventory(home)).toBeUndefined();
    expect(placementRuntimeRefusal(home)).toBeDefined();
  });
  expect(doctorScratchBinding(other)).toBeUndefined();
}, 120_000);

function otherProject(r: ReturnType<typeof rig>, name: string) {
  const cwd = join(r.root, name); mkdirSync(cwd, { recursive: true });
  expect(memoryGitSync(["init", "-q", cwd], { encoding: "utf8" }).status).toBe(0);
  const project = memoryProjectKey(cwd);
  const capture = (agent: string, at: string, excerpt: string) => { const c = new CaptureStore({ memoryDir: r.memory, project, cwd, now: () => Date.parse(at) }); try { c.append({ project, agent, event: "PostToolUse", excerpt }); } finally { c.close(); } };
  return { cwd, project, capture };
}

function captureDbs(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) { const p = join(dir, name); if (statSync(p).isDirectory()) out.push(...captureDbs(p)); else if (name === "capture.db") out.push(p); }
  return out;
}

test("#510 AC1/AC3: a CLI fresh in another project is not used here, unflagged, and nothing of that project leaks", async () => {
  const r = rig(); r.note("n");
  mkdirSync(join(r.memory, "setup"), { recursive: true });
  writeFileSync(join(r.memory, "setup", "qwen.json"), JSON.stringify({ target: "qwen", phase: "applied" }));
  const other = otherProject(r, "elsewhere-secret-repo"), now = new Date().toISOString();
  other.capture("qwen", now, "SECRET-ROW-TEXT-qwen"); other.capture("qwen", now, "SECRET-ROW-TEXT-qwen-2");
  r.capture("claude", now);
  const report = await doctor(r);
  const qwen = report.sections.capture.clis.qwen;
  expect(qwen).toMatchObject({ hook: "registered", capture: "never", rows: 0, machineCapture: "fresh", machineRows: 2, note: "not used in this project" });
  expect(qwen.hint).toBeUndefined();
  expect(report.sections.capture.status).toBe("ok");
  const text = await doctor(r, ["doctor"]);
  expect(text).toContain("not used in this project");
  for (const out of [JSON.stringify(report), String(text)]) for (const leak of [other.project, other.cwd, "elsewhere-secret-repo", "SECRET-ROW-TEXT"]) expect(out).not.toContain(leak);
});

test("#510 AC2: a registered CLI stale across every shard is flagged, with a machine-wide hint", async () => {
  const r = rig(); r.note("n");
  mkdirSync(join(r.memory, "setup"), { recursive: true });
  writeFileSync(join(r.memory, "setup", "kimi.json"), JSON.stringify({ target: "kimi", phase: "applied" }));
  const old = new Date(Date.now() - 30 * 86400_000).toISOString();
  otherProject(r, "a").capture("kimi", old, "x"); r.capture("kimi", old);
  const report = await doctor(r);
  expect(report.sections.capture.clis.kimi).toMatchObject({ capture: "stale", machineCapture: "stale", machineRows: 2 });
  expect(report.sections.capture.clis.kimi.hint).toContain("on this machine");
  expect(report.sections.capture.clis.kimi.hint).toContain("amem ingest kimi --json");
  expect(report.sections.capture.status).toBe("attention");
});

test("#926: Kimi doctor keeps setup and unsafe root advice separate from the stale capture check", () => {
  const unsafe = captureHint("kimi", true, "stale", "project", ["sessions"]);
  expect(unsafe).toContain("unsafe symlink");
  expect(captureFinding("kimi", unsafe).next).toEqual([]);
  const setup = captureHint("kimi", false, "never", "setup");
  expect(captureFinding("kimi", setup).next).toEqual(["amem setup kimi --apply"]);
  const stale = captureHint("kimi", false, "stale", "project");
  expect(captureFinding("kimi", stale).next).toEqual(["amem ingest kimi --json"]);
});

test("#926: stale Kimi advice in doctor JSON and text requires no ingest or index reads", async () => {
  const r = rig(); r.note("n");
  const previous = process.env.KIMI_CODE_HOME, native = join(r.root, "native"), index = join(native, "session_index.jsonl");
  cleanup.push(() => { if (previous === undefined) delete process.env.KIMI_CODE_HOME; else process.env.KIMI_CODE_HOME = previous; });
  process.env.KIMI_CODE_HOME = native;
  r.capture("kimi", new Date(Date.now() - 30 * 86400_000).toISOString());
  const rows = Array.from({ length: 33 }, (_, n) => {
    const sessionId = "session_00000000-0000-4000-8000-" + String(n).padStart(12, "0");
    const sessionDir = join(native, "sessions", sessionId);
    mkdirSync(join(sessionDir, "agents", "main"), { recursive: true });
    writeFileSync(join(sessionDir, "state.json"), JSON.stringify({ cwd: r.cwd }));
    writeFileSync(join(sessionDir, "agents", "main", "wire.jsonl"), "");
    return JSON.stringify({ sessionId, sessionDir, workDir: r.cwd }) + "\n";
  }).join("");
  const ingest = () => doctor(r, ["ingest", "kimi", "--json"], { AMEM_HOME: r.memory });
  const check = async () => {
    const before = exact(r);
    const open = spyOn(fs, "openSync"), read = spyOn(fs, "readFileSync");
    try {
      const hint = (await doctor(r)).sections.capture.clis.kimi.hint;
      for (const text of [hint, await doctor(r, ["doctor"])]) {
        expect(text.replace(/\s+/g, " ")).toContain("Open a Kimi session in this project");
        expect(text).toContain("amem ingest kimi --json");
        expect(text).not.toMatch(/amem ingest kimi(?! --json)/);
        expect(text).toContain("unreachable");
        expect(text).toContain("remaining");
        expect(text).not.toContain(native);
      }
      const files = [...open.mock.calls, ...read.mock.calls].map(args => String(args[0]));
      expect(files.filter(file => file === index || file.includes("/ingest/") || file.includes("/ingest-pending/"))).toEqual([]);
      return hint;
    } finally {
      open.mockRestore(); read.mockRestore();
      expect(exact(r)).toEqual(before);
    }
  };
  writeFileSync(index, rows);
  expect(await ingest()).toMatchObject({ files: 32, remaining: true, unreachable: false });
  const retryHint = await check();
  writeFileSync(index, rows + "{}\n".repeat(4096));
  expect(await ingest()).toMatchObject({ files: 0, remaining: false, unreachable: true, reason: "source_bound" });
  expect(await check()).toBe(retryHint);
}, 30000);

test("#510: an unreadable other-shard capture.db makes the machine-wide state unknown, not never, and is not an error", async () => {
  const r = rig(); r.note("n");
  const other = otherProject(r, "b"); other.capture("pi", new Date().toISOString(), "x");
  const own = new Set(captureDbs(r.memory));
  r.capture("claude", new Date().toISOString());
  const mine = captureDbs(r.memory).filter(p => !own.has(p));
  for (const p of captureDbs(r.memory)) if (!mine.includes(p)) { rmSync(p, { force: true }); for (const s of ["-wal", "-shm"]) rmSync(p + s, { force: true }); writeFileSync(p, "not a database"); }
  const report = await doctor(r);
  expect(report.sections.capture.status).toBe("ok");
  expect(report.sections.capture.clis.kimi).toMatchObject({ capture: "never", machineCapture: "unknown" });
  expect(report.sections.capture.clis.claude).toMatchObject({ capture: "fresh", machineCapture: "fresh" });
});

test("#510 AC2: another machine's fresh rows do not mask a stale local CLI", async () => {
  const r = rig(); r.note("n");
  mkdirSync(join(r.memory, "setup"), { recursive: true });
  writeFileSync(join(r.memory, "setup", "kimi.json"), JSON.stringify({ target: "kimi", phase: "applied" }));
  const other = otherProject(r, "c"), old = new Date(Date.now() - 30 * 86400_000).toISOString();
  r.capture("kimi", old);
  const { CaptureStore: Store } = await import("../src/memory/capture.ts");
  const c = new Store({ memoryDir: r.memory, project: other.project, cwd: other.cwd, machine: "abcdefabcdefabcd", now: () => Date.now() });
  try { c.append({ project: other.project, agent: "kimi", event: "PostToolUse", excerpt: "remote" }); } finally { c.close(); }
  const report = await doctor(r);
  expect(report.sections.capture.clis.kimi).toMatchObject({ capture: "stale", machineCapture: "stale", machineRows: 1 });
  expect(report.sections.capture.status).toBe("attention");
});

test("#509: doctor names an unsafe configured native root without exposing its path or suggesting trust review", async () => {
  const r = rig(), home = join(r.root, "home"), native = join(home, "private-profile"), outside = join(r.root, "outside");
  mkdirSync(native, { recursive: true }); mkdirSync(outside);
  symlinkSync(outside, join(native, "sessions"));
  mkdirSync(join(r.memory, "setup"), { recursive: true });
  writeFileSync(join(r.memory, "setup", "codex.json"), JSON.stringify({ target: "codex", phase: "applied" }));
  const savedHome = process.env.HOME, savedCodex = process.env.CODEX_HOME;
  process.env.HOME = home; process.env.CODEX_HOME = native;
  try {
    const report = await doctor(r), hint = report.sections.capture.clis.codex.hint;
    expect(report.sections.capture.status).toBe("attention");
    expect(hint).toContain("codex sessions root"); expect(hint).toContain("unsafe symlink"); expect(hint).toContain("amem ingest codex");
    expect(hint).not.toContain("trust review");
    for (const output of [JSON.stringify(report.sections.capture), await doctor(r, ["doctor"])]) {
      expect(output).not.toContain(native); expect(output).not.toContain(outside); expect(output).toContain("unsafe symlink");
    }
  } finally { if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome; if (savedCodex === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodex; }
});

test("#511: stale example IDs tell a marked reader that the person inspects them", async () => {
  const r = rig(), id = r.note("PRIVATE_SENTINEL stale entry", { about: ["path:gone/missing.ts"] });
  writeFileSync(join(r.memory, "amem.config.json"), JSON.stringify({ piiPatterns: ["PRIVATE_SENTINEL"] }));
  const saved = process.env.AMEM_HOME; process.env.AMEM_HOME = r.memory;
  const context = { cwd: r.cwd, env: { CODEX_THREAD_ID: "fixture" }, stdinTTY: false };
  try {
    const report = JSON.parse(await runCli(["doctor", "--json"], context));
    expect(report.sections.stale.examples).toContain(id.slice(0, 8));
    expect(report.sections.stale.hint).toContain("own shell");
    expect(report.sections.stale.hint).toContain("amem show <id>");
    expect(await runCli(["doctor"], context)).toContain("open the examples from your own shell");
    const shown = await runCli(["show", id, "--json"], context);
    expect(shown).not.toContain("PRIVATE_SENTINEL");
  } finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; }
});

// #520: placement sync reads every `agy-<hash>.json`, so another workspace's receipt with a missing install blocks the
// whole writer inventory. Doctor reports it by target and phase, never by the recorded path, and never opens the other
// workspace's native configuration.
test("#520: doctor reports another workspace's agy receipt whose install is gone, and sync reads it too", async () => {
  const r = rig(); r.note("n");
  chmodSync(r.memory, 0o700); mkdirSync(join(r.memory, "setup"), { recursive: true, mode: 0o700 });
  const removed = join(r.root, "removed agy release"), image = (value: unknown) => ({ mode: 0o600, bytes: Buffer.from(JSON.stringify(value)).toString("base64") });
  const native = join(r.root, "another workspace", "settings.json");
  mkdirSync(join(r.root, "another workspace"), { recursive: true, mode: 0o700 }); writeFileSync(native, "PRIVATE_OTHER_WORKSPACE", { mode: 0o600 });
  const after = { mcpServers: { amem: { command: "/fixture/bin/bun", args: ["--smol", join(removed, "bin", "amem.js"), "mcp"] } } };
  writeFileSync(join(r.memory, "setup", `agy-${"d".repeat(64)}.json`), JSON.stringify({ version: 2, target: "agy", intent: "a".repeat(64), phase: "applied",
    changes: [{ key: "agy:0", path: native, before: { mode: 0o600, bytes: null }, after: image(after) }] }), { mode: 0o600 });
  let caught: unknown; try { readSetupWriterRoots(r.memory); } catch (error) { caught = error; }
  expect(caught).toMatchObject({ category: "unavailable", target: "agy" });   // the same receipt refuses a placement sync
  const opened: string[] = [], open = fs.openSync;
  const guard = spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
    opened.push(String(args[0])); if (String(args[0]) === native) throw Error("another workspace's native configuration was opened");
    return Reflect.apply(open, fs, args);
  }) as typeof fs.openSync);
  let report: any;
  try { report = await doctor(r); } finally { guard.mockRestore(); }
  const section = report.sections.setup as { status: string; entries: { file?: string; target?: string; phase?: string; entry?: string; reason?: string; kind?: string }[] };
  expect(section.status).toBe("attention");
  const row = section.entries.find(item => item.file === "setup receipt of another workspace")!;
  expect(row).toMatchObject({ target: "agy", phase: "applied", entry: "amem install", kind: "drift" });
  expect(row.reason).toContain("the applied agy setup receipt names an amem install that no longer exists");
  expect(row.reason).toContain("amem setup agy --list");
  expect(writerFinding({ reason: row.reason }).next).toEqual(["amem setup agy --refresh", "amem setup agy --list"]);
  expect(row.reason).toContain("amem setup agy --apply"); expect(row.reason).toContain("amem setup agy --undo");
  expect(opened).toContain(join(r.memory, "setup", `agy-${"d".repeat(64)}.json`));   // the guard sees the receipt read itself
  expect(opened).not.toContain(native); expect(JSON.stringify(section)).not.toContain(removed); expect(JSON.stringify(section)).not.toContain(native); expect(JSON.stringify(section)).not.toContain("PRIVATE_OTHER_WORKSPACE");
});

// #520: doctor never reports the setup inventory complete when sync's writer inventory would refuse it: an overflowing
// setup directory, a malformed foreign agy receipt and a non-directory install root each give an explicit pathless entry.
function setupRig() {
  const r = rig(); r.note("n");
  chmodSync(r.memory, 0o700); mkdirSync(join(r.memory, "setup"), { recursive: true, mode: 0o700 });
  return r;
}
type SetupSection = { status: string; entries: { file?: string; target?: string; entry?: string; reason?: string; kind?: string }[] };
test("#520: an overflowing setup directory is reported as incomplete, not ok", async () => {
  const r = setupRig();
  for (let i = 0; i < 300; i++) writeFileSync(join(r.memory, "setup", `stray-${i}.json.stale-0`), "", { mode: 0o600 });
  let caught: unknown; try { readSetupWriterRoots(r.memory); } catch (error) { caught = error; }
  expect(caught).toMatchObject({ category: "bound" });
  const section = (await doctor(r)).sections.setup as SetupSection;
  expect(section.status).not.toBe("ok");
  expect(section.entries).toContainEqual(expect.objectContaining({ target: "agy", entry: "receipts", kind: "unavailable" }));
  expect(JSON.stringify(section)).not.toContain(r.memory);
});
test("#520: a malformed foreign agy receipt is reported, not skipped", async () => {
  const r = setupRig();
  writeFileSync(join(r.memory, "setup", `agy-${"e".repeat(64)}.json`), "{not json", { mode: 0o600 });
  let caught: unknown; try { readSetupWriterRoots(r.memory); } catch (error) { caught = error; }
  expect(caught).toMatchObject({ category: "unsupported" });
  const section = (await doctor(r)).sections.setup as SetupSection;
  expect(section.status).not.toBe("ok");
  const row = section.entries.find(item => item.file === "setup receipt of another workspace")!;
  expect(row).toMatchObject({ target: "agy", kind: "unavailable" });
  expect(row.reason).toContain("amem setup agy --undo"); expect(JSON.stringify(section)).not.toContain(r.memory);
});
test("#520: an existing non-directory install root is not called a missing install", async () => {
  const r = setupRig();
  const file = join(r.root, "not a release"); writeFileSync(file, "a file where the install root was", { mode: 0o600 });
  const image = (value: unknown) => ({ mode: 0o600, bytes: Buffer.from(JSON.stringify(value)).toString("base64") });
  // The recorded root (dirname(dirname(entry))) resolves to an existing regular file.
  const after2 = { mcpServers: { amem: { command: "/fixture/bin/bun", args: ["--smol", join(file, "bin", "amem.js"), "mcp"] } } };
  const native = join(r.root, "another workspace", "settings.json");
  writeFileSync(join(r.memory, "setup", `agy-${"f".repeat(64)}.json`), JSON.stringify({ version: 2, target: "agy", intent: "a".repeat(64), phase: "applied",
    changes: [{ key: "agy:0", path: native, before: { mode: 0o600, bytes: null }, after: image(after2) }] }), { mode: 0o600 });
  let caught: unknown; try { readSetupWriterRoots(r.memory); } catch (error) { caught = error; }
  expect(caught).toMatchObject({ category: "unavailable" }); expect((caught as { target?: unknown }).target).toBeUndefined();
  const section = (await doctor(r)).sections.setup as SetupSection;
  expect(section.status).not.toBe("ok");
  const row = section.entries.find(item => item.entry === "amem install")!;
  expect(row.kind).toBe("unavailable"); expect(row.reason).not.toContain("no longer exists");
  expect(JSON.stringify(section)).not.toContain(file);
});
test("#520: a foreign agy receipt without a supported launcher is reported, not ok", async () => {
  const r = setupRig();
  const image = (value: unknown) => ({ mode: 0o600, bytes: Buffer.from(JSON.stringify(value)).toString("base64") });
  const native = join(r.root, "another workspace", "settings.json");
  writeFileSync(join(r.memory, "setup", `agy-${"c".repeat(64)}.json`), JSON.stringify({ version: 2, target: "agy", intent: "a".repeat(64), phase: "applied",
    changes: [{ key: "agy:0", path: native, before: { mode: 0o600, bytes: null }, after: image({ mcpServers: {} }) }] }), { mode: 0o600 });
  let caught: unknown; try { readSetupWriterRoots(r.memory); } catch (error) { caught = error; }
  expect(caught).toMatchObject({ category: "unsupported" });
  const section = (await doctor(r)).sections.setup as SetupSection;
  expect(section.status).not.toBe("ok");
  const row = section.entries.find(item => item.file === "setup receipt of another workspace")!;
  expect(row).toMatchObject({ target: "agy", entry: "amem install", kind: "unavailable" });
  expect(row.reason).toContain("amem setup agy --undo"); expect(JSON.stringify(section)).not.toContain(native);
});
test("#520: a linked setup directory is reported, never enumerated", async () => {
  const r = rig(); r.note("n"); chmodSync(r.memory, 0o700);
  const elsewhere = join(r.root, "elsewhere setup"); mkdirSync(elsewhere, { mode: 0o700 });
  writeFileSync(join(elsewhere, `agy-${"b".repeat(64)}.json`), "{}", { mode: 0o600 });
  symlinkSync(elsewhere, join(r.memory, "setup"));
  let caught: unknown; try { readSetupWriterRoots(r.memory); } catch (error) { caught = error; }
  expect(caught).toBeDefined();
  const opened: string[] = [], openDir = fs.opendirSync;
  const guard = spyOn(fs, "opendirSync").mockImplementation(((...args: Parameters<typeof fs.opendirSync>) => { opened.push(String(args[0])); return Reflect.apply(openDir, fs, args); }) as typeof fs.opendirSync);
  let section: SetupSection;
  try { section = (await doctor(r)).sections.setup as SetupSection; } finally { guard.mockRestore(); }
  expect(section!.status).not.toBe("ok");
  expect(section!.entries).toContainEqual(expect.objectContaining({ target: "agy", entry: "receipts", kind: "unavailable" }));
  expect(opened).not.toContain(join(r.memory, "setup")); expect(JSON.stringify(section!)).not.toContain(elsewhere);
});

test("#782: doctor counts recent authored notes by source without modifying the home", async () => {
  const r = rig();
  const record = (text: string, source: "hub" | "person" | "claude-mem", time: number, session?: string) => {
    const store = new MemoryStore({ memoryDir: r.memory, now: () => time, deferPromotions: true });
    try {
      store.note({ op: "note", project: r.project, scope: "project", tier: "long", kind: "finding",
        peer: "fixture", text, about: [], source }, { ...(session ? { session } : {}) });
    } finally { store.close(); }
  };
  const now = Date.now(), day = 86_400_000, session = "1234567890abcdef";
  record("Attributed hub note", "hub", now - day, session);
  record("Sessionless hub note", "hub", now - day);
  record("Sessionless person note", "person", now - day);
  record("Older source excluded", "claude-mem", now - 31 * day, session);
  const before = exact(r);
  const report = await doctor(r);
  expect(report.sections.sessionCoverage).toMatchObject({ status: "ok", windowDays: 30, bySource: [
    { source: "hub", total: 2, withSession: 1, share: 0.5 },
    { source: "person", total: 1, withSession: 0, share: 0 },
  ] });
  expect(JSON.stringify(report.sections.sessionCoverage)).not.toContain(session);
  expect(await doctor(r, ["doctor"])).toContain("1/2 (50.0%)");
  expect(exact(r)).toEqual(before);
  expect(await doctor(r, ["status"])).toContain("Run amem doctor for note session coverage");
});

test("#916: a recent writer refusal behind eight busy skips stays reported; a newer success hides an older refusal; skips touch no cadence state", async () => {
  const r = rig(); r.note("a note so the home exists");
  const { SyncProgress, syncProgressSidecar, syncStatusSnapshot } = await import("../src/memory/sync-progress.ts");
  const { readSyncState, recordSyncAttempt } = await import("../src/memory/sync-cadence.ts");
  const clock = { wall: Date.now() - 60_000 }, now = () => clock.wall, sink = syncProgressSidecar(r.memory), refusal = { causeClass: "missing", rootCategory: "setup receipt" } as const;
  const holder = new SyncProgress({ sink: snapshot => sink(syncStatusSnapshot(snapshot, refusal)), intervalMs: 0, now, mono: now, operationId: "f".repeat(16) });
  holder.phase("writer-verification");
  const state = readSyncState(r.memory); // baseline before any skip
  for (let index = 0; index < 8; index++) { clock.wall += 1000; new SyncProgress({ sink, intervalMs: 0, now, mono: now, operationId: (index + 1).toString(16).padStart(16, "0") }).skipBusy(); }
  clock.wall += 1000; holder.finish("failed", "unavailable", "writer-pin");
  const first = await doctor(r);
  expect(first.sections.cadence.sync.writerRefusal).toEqual(refusal);
  expect(readSyncState(r.memory)).toEqual(state); // skips neither record a failure nor refresh the last success
  recordSyncAttempt(r.memory, true, clock.wall + 1000); // a newer successful sync
  expect((await doctor(r)).sections.cadence.sync.writerRefusal).toBeUndefined();
}, 60_000);

for (const kind of ["bound", "writer"] as const) test(`#1217: doctor keeps a ${kind} refusal through nine later busy skips`, async () => {
  const r = rig(); r.note("a note so the home exists");
  const { SyncProgress, syncProgressSidecar, syncStatusSnapshot, SYNC_PROGRESS_DIR } = await import("../src/memory/sync-progress.ts");
  const refusal = { causeClass: "changed", rootCategory: "setup receipt" } as const;
  let time = Date.now() - 60_000;
  const now = () => time, run = () => {
    time += 1000;
    const sink = syncProgressSidecar(r.memory, { pid: process.pid });
    return new SyncProgress({ now, mono: now, sink: snapshot => sink(syncStatusSnapshot(snapshot, kind === "writer" ? refusal : undefined)) });
  };
  const failed = run();
  if (kind === "bound") failed.finish("failed", "bound", "size-bound");
  else failed.finish("failed", "unavailable", "writer-pin");
  // Avoid ties on filesystems where the nine skips fit in one mtime tick.
  fs.utimesSync(join(r.memory, SYNC_PROGRESS_DIR, `${failed.operationId}.json`), new Date(time), new Date(time));
  for (let i = 0; i < 9; i++) run().skipBusy();
  const field = kind === "bound" ? "boundRefusal" : "writerRefusal";
  expect((await doctor(r)).sections.cadence.sync[field]).toEqual(kind === "bound" ? { cause: "bound", category: "size-bound" } : refusal);
  run().finish("cancelled", "cancelled");
  expect((await doctor(r)).sections.cadence.sync[field]).toBeUndefined();
}, 60_000);

test("#1215 AC5: a sync stopped at a size bound is an attention with its cause and category until a newer success", async () => {
  const r = rig(); r.note("a note so the home exists");
  const { SyncProgress, syncProgressSidecar } = await import("../src/memory/sync-progress.ts");
  const { readSyncState, recordSyncAttempt } = await import("../src/memory/sync-cadence.ts");
  const clock = { wall: Date.now() - 60_000 }, now = () => clock.wall, sink = syncProgressSidecar(r.memory), state = readSyncState(r.memory);
  const fail = (operationId: string, cause: "bound" | "unavailable", category: "size-bound" | "other") => {
    clock.wall += 1000;
    const run = new SyncProgress({ sink, intervalMs: 0, now, mono: now, operationId }); run.phase("publication-plan"); run.finish("failed", cause, category);
  };
  fail("e".repeat(16), "unavailable", "other");
  expect((await doctor(r)).sections.cadence.sync.boundRefusal).toBeUndefined();
  fail("f".repeat(16), "bound", "size-bound");
  const cadence = (await doctor(r)).sections.cadence;
  expect(cadence).toMatchObject({ status: "attention", hint: expect.stringContaining("run amem sync") });
  expect(cadence.sync.boundRefusal).toEqual({ cause: "bound", category: "size-bound" });
  expect(await doctor(r, ["doctor"])).toContain("last failure: bound (size-bound)");
  // A committed batch before the bound: neither rendering may say that nothing was published, and both name the recorded outcomes.
  clock.wall += 1000;
  const partial = new SyncProgress({ sink, intervalMs: 0, now, mono: now, operationId: "d".repeat(16) }); partial.phase("publication-plan");
  partial.inventory({ publications: 2, completed: 1, realms: 1, outcomes: [{ realm: "user", outcome: "committed" }] }); partial.finish("failed", "bound", "size-bound");
  const partialCadence = (await doctor(r)).sections.cadence, partialText = await doctor(r, ["doctor"]);
  expect(partialCadence.sync.boundRefusal).toEqual({ cause: "bound", category: "size-bound" });
  for (const rendering of [partialCadence.hint, partialText]) {
    expect(rendering).toContain("possibly after publishing earlier batches"); expect(rendering).toContain("amem sync --status"); expect(rendering).not.toContain("published nothing");
  }
  expect(readSyncState(r.memory)).toEqual(state); // a local refusal still spends no sync backoff
  recordSyncAttempt(r.memory, true, clock.wall + 1000);
  expect((await doctor(r)).sections.cadence.sync.boundRefusal).toBeUndefined();
}, 60_000);

test("doctor reports wal pending for agy only when its WAL is not replayable", async () => {
  const r = rig(); r.note("n");
  const agyDir = join(process.env.HOME!, ".gemini", "antigravity-cli");
  mkdirSync(join(agyDir, "brain"), { recursive: true });
  const { Database } = await import("bun:sqlite");
  const db = new Database(join(agyDir, "conversation_summaries.db"));
  db.run("CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT, status TEXT)");
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA wal_autocheckpoint = 0");
  db.query("INSERT INTO conversation_summaries VALUES ('11111111-aaaa', '[]', 'CASCADE_RUN_STATUS_IDLE')").run();
  try {
    const replayable = await doctor(r, ["doctor", "--json"]);
    expect(replayable.sections.capture.clis.agy.source).toBeUndefined();
  } finally { db.close(); }
  writeFileSync(join(agyDir, "conversation_summaries.db-wal"), "frames");
  const warning = "wal pending: ingest waits until Antigravity checkpoints its database";
  expect((await doctor(r)).sections.capture.clis.agy.source).toBe(warning);
  for (const args of [["doctor"], ["doctor", "--verbose"]]) {
    const text = await doctor(r, args);
    expect(text).toContain("agy hook");
    expect(text).toContain(warning);
  }
});

test("#1121 an unsafe machine root is unavailable, not a missing hook history", async () => {
  const r = rig(); r.note("n"); r.capture("codex", new Date().toISOString());
  const machine = join(r.memory, "projects", readdirSync(join(r.memory, "projects"))[0]!, "machine");
  renameSync(machine, join(r.root, "outside")); symlinkSync(join(r.root, "outside"), machine);
  const section = (await doctor(r)).sections.capture;
  expect(section.status).toBe("unavailable");
  expect(section.clis?.codex?.capture).not.toBe("never");
});

for (const entry of ["machine", "project.json", "projects"]) for (const surface of ["catalog", "gc", "doctor", "export"]) {
  test.skipIf(process.getuid?.() === 0)(`#1121 unreadable ${entry} with a healthy sibling: ${surface}`, async () => {
    const r = rig(); r.note("n"); r.capture("codex", new Date().toISOString());
    const hash = readdirSync(join(r.memory, "projects"))[0]!;
    const target = entry === "projects" ? join(r.memory, "projects") : join(r.memory, "projects", hash, entry);
    const mode = statSync(target).mode & 0o777;
    const sibling = new CaptureStore({ memoryDir: r.memory, project: "sibling" });
    try { sibling.append({ project: "sibling", agent: "codex", event: "Record", excerpt: "healthy" }); }
    finally { sibling.close(); }
    const saved = process.env.AMEM_HOME;
    chmodSync(target, 0);
    try {
      if (surface === "catalog") {
        const rows = scanCatalog(r.memory);
        if (entry === "projects") {
          expect(rows).toEqual([]);
          expect(() => catalogKeys(r.memory)).toThrow();
          return;
        }
        if (entry === "machine") {
          expect(rows.map(row => row.key).sort()).toEqual(catalogKeys(r.memory).sort());
          expect(rows.find(row => row.key === r.project)?.captureRows).toBe(0);
        } else {
          expect(rows.map(row => row.key)).toEqual(["sibling"]);
          expect(() => catalogKeys(r.memory)).toThrow();
        }
        expect(rows.find(row => row.key === "sibling")?.captureRows).toBe(1);
      } else if (surface === "export") {
        const to = join(r.root, "export.json");
        const result = exportProject(r.memory, r.project, { to, includeCapture: true });
        await expect(result).rejects.toThrow(/Cannot read.*Restore read permissions.*retry amem project export/);
        await expect(result).rejects.not.toThrow(r.root);
        expect(existsSync(to)).toBe(false);
      } else if (surface === "gc") {
        process.env.AMEM_HOME = r.memory;
        const codes: number[] = [];
        const out = await runCli(["gc", "--confirm"], { cwd: r.cwd, env: {}, stdinTTY: false, onExitCode: code => codes.push(code) });
        expect(codes).toContain(1);
        expect(out).toContain(entry === "projects" ? "projects" : hash);
        expect(out).toContain("unsafe shard");
        if (entry !== "projects") expect(out).toContain("sibling");
        expect(out).toContain("permissions");
        expect(out).not.toContain(r.root);
      } else {
        const capture = (await doctor(r)).sections.capture;
        expect(capture.status).toBe("unavailable");
        expect(capture.reason).toContain("permissions");
      }
    } finally {
      chmodSync(target, mode);
      if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved;
    }
  });
}
