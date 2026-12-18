import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { drainHookCaptures, hookCaptureScope, stageHookCapture, stageTranscriptCapture } from "../src/hook-spool.ts";
import { applyHookSpoolReplay, claimFor, planHookSpoolReplay } from "../src/hook-spool-replay.ts";
import { scanHookTranscriptTail } from "../src/hook-transcript.ts";
import { ingestTranscript } from "../src/ingest.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { legacySummaryReceipt } from "../src/memory/capture-input.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";

const home = process.env.HOME;
const cleanup: (() => void)[] = [];
afterEach(() => { process.env.HOME = home; for (const close of cleanup.splice(0)) close(); });
const hash = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const sessionId = "upgrade", session = hash("amem-session\0" + sessionId).slice(0, 16);

// v0.62.7 serialized the screened row in this order, then hashed the line without its LF.
// Keep this independent of the live receipt, normalization and spool writers.
function oldLine(project: string, envelope: string): string {
  const { at, agent, event, tool, paths, status, excerpt, bytes, session } = JSON.parse(envelope).capture;
  return JSON.stringify({ at, project, agent, event, tool, paths, status, excerpt, bytes, session, nonce: hash(envelope) });
}

function fixture() {
  const f = hookFixture();
  cleanup.push(f.close);
  process.env.HOME = f.env.HOME;
  const { base, project, cwd } = f;
  const spool = join(base, "hook-spool");
  mkdirSync(spool, { recursive: true, mode: 0o700 });
  const pending = () => readdirSync(spool).filter(name => name.startsWith("hook-")).sort();
  const store = new CaptureStore({ memoryDir: base, project });
  const dir = store.dir;
  store.close();
  function rows() {
    const db = new Database(join(dir, "capture.db"), { readonly: true });
    try {
      const counts = db.query("SELECT sum(bytes) AS total, (SELECT value FROM meta WHERE key = 'bytes') AS tracked FROM rows").get() as { total: number; tracked: string };
      expect(Number(counts.tracked)).toBe(counts.total);
      // A real automatic drain also captures its triggering Stop.
      return db.query("SELECT * FROM rows WHERE event <> 'Stop' ORDER BY id").all() as { id: number; spool_id: string; event: string }[];
    } finally { db.close(); }
  }
  function automatic() {
    const result = f.runFunctional("Stop", { session_id: sessionId });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(pending()).toEqual([]);
  }
  const segments = join(dir, "spool");
  function seedOld(lines: string[]) {
    const writer = new CaptureStore({ memoryDir: base, project });
    try {
      mkdirSync(segments, { recursive: true, mode: 0o700 });
      for (const line of lines) writeFileSync(join(segments, `spool-${hash(line)}.jsonl`), line + "\n", { mode: 0o600 });
      // #1046: one drain stops taking files after its 25 ms budget, and a stalled call can take none, so drain until every line is
      // accounted for, bounded with a few spare calls.
      let drained = 0, skipped = 0;
      for (let call = 0; call < lines.length + 8 && drained + skipped < lines.length; call++) { const result = writer.drain(); drained += result.drained; skipped += result.skipped; }
      expect({ drained, skipped }).toEqual({ drained: lines.length, skipped: 0 });
    } finally { writer.close(); }
    const before = rows();
    expect(before.map(row => row.spool_id).sort()).toEqual(lines.map(hash).sort());
    return before;
  }
  return { ...f, dir, spool, pending, rows, automatic, segments, seedOld };
}

function summaries(f: ReturnType<typeof fixture>, replacement = false) {
  const { cwd, base, project } = f, at = new Date().toISOString();
  const scope = hookCaptureScope(cwd, base)!;
  const stat = lstatSync(cwd), root = hash(`${stat.ino}:${stat.birthtimeMs}`);
  let transcript = "";
  const records: { name: string; envelope: string; line: string }[] = [];
  function add(event: string, excerpt: string, fields: object) {
    const paths = event === "Record" ? ["src/a.ts"] : [];
    const bytes = Buffer.byteLength(excerpt) + Buffer.byteLength(JSON.stringify(paths)) + 96;
    const capture = { at, agent: "claude", event, tool: null, paths, status: null, excerpt, bytes, session };
    const identity = event === "Title" ? [capture, "title:" + Buffer.byteLength(transcript)] : capture;
    const nonce = hash(JSON.stringify(identity)).slice(0, 32);
    const envelope = JSON.stringify({ schema: "agent-mem.hook-capture", format: 3, cwd, scope, root, nonce, capture });
    records.push({ name: `hook-v3-${hash(cwd)}-${scope}-${nonce}.json`, envelope, line: oldLine(project, envelope) });
    transcript += JSON.stringify({ cwd, sessionId, timestamp: at, ...fields }) + "\n";
  }
  add("Title", "first title", { type: "ai-title", aiTitle: "first title" });
  add("Recap", "saved recap", { type: "system", subtype: "away_summary", content: "saved recap" });
  add("Compact", "saved compact", { type: "user", isCompactSummary: true, message: { content: "saved compact" } });
  const content = "amem: finding | src/a.ts | saved record";
  add("Record", content, { type: "assistant", message: { id: "turn", role: "assistant", content } });
  // The cursor remembers the last title across replacement. Force both titles to publish again.
  if (replacement) add("Title", "final title", { type: "ai-title", aiTitle: "final title" });
  const seed = () => f.seedOld(records.map(r => r.line));
  return { records, transcript, seed };
}

for (const mode of ["automatic", "manual"]) test(`#1027 ${mode} replay acknowledges pre-upgrade claims without another summary row`, async () => {
  const f = fixture(), { records, seed } = summaries(f);
  for (const { name, envelope } of records) writeFileSync(join(f.spool, name), envelope, { mode: 0o600 });
  const plan = await planHookSpoolReplay({ base: f.base });
  expect(plan.counts.replayable).toBe(records.length);
  for (const { name } of records) {
    const suffix = mode === "manual" ? claimFor(plan.digest, name) : "a".repeat(24);
    renameSync(join(f.spool, name), join(f.spool, name + ".draining-" + suffix));
  }
  const before = seed(); // crash after the old rows committed, before the claims were removed
  if (mode === "automatic") {
    f.automatic();
    expect(f.rows()).toEqual(before);
  } else {
    const append = spyOn(CaptureStore.prototype, "append");
    try {
      expect(await applyHookSpoolReplay({ base: f.base, plan })).toMatchObject({ applied: records.length, retired: records.length, retained: 0 });
      expect(f.pending()).toEqual([]);
      expect(f.rows()).toEqual(before);
      const results = append.mock.results.map(result => result.value);
      for (const { id } of before) expect(results).toContainEqual({ id, already: true });
    } finally { append.mockRestore(); }
  }
});

test("#1027 replacement restarts the cursor and republishes acknowledged v0.62.7 summaries once", async () => {
  const f = fixture(), { transcript, records, seed } = summaries(f, true);
  const file = join(f.root, sessionId + ".jsonl");
  async function scan() {
    writeFileSync(file, transcript);
    const progress = await scanHookTranscriptTail({ cwd: f.cwd, session_id: sessionId, transcript_path: file },
      { base: f.base, cwd: f.cwd, deadline: performance.now() + 2000 });
    expect(progress?.offset).toBe(Buffer.byteLength(transcript));
    expect(f.pending()).toEqual(records.map(r => r.name).sort());
    for (const { name, envelope } of records) expect(readFileSync(join(f.spool, name), "utf8")).toBe(envelope);
  }
  await scan();
  const before = seed();
  for (const { name } of records) unlinkSync(join(f.spool, name));
  renameSync(file, file + ".old");
  await scan();
  f.automatic();
  expect(f.rows()).toEqual(before);
});

test("#1027 tool publication and replay still use the whole-record receipt", async () => {
  const f = fixture();
  const staged = (await stageHookCapture("PostToolUse", { session_id: sessionId, tool_name: "Read", tool_response: "read result" }, f))!;
  const envelope = readFileSync(join(f.spool, staged.name), "utf8");
  expect(staged.receipt).toBe(hash(envelope));
  const plan = await planHookSpoolReplay({ base: f.base });
  expect(await applyHookSpoolReplay({ base: f.base, plan })).toMatchObject({ applied: 1, retired: 1 });
  expect(f.rows().map(row => row.spool_id)).toEqual([hash(oldLine(f.project, envelope))]);
});

test("#1027 a contended tool retry keeps its plain name and ignores even a matching summary hint", async () => {
  const f = fixture();
  const options = { memoryDir: f.base, project: f.project, busyTimeoutMs: 0 };
  const staged = (await stageHookCapture("PostToolUse", { session_id: sessionId, tool_name: "Read", tool_response: "result" }, f))!;
  const line = oldLine(f.project, readFileSync(join(f.spool, staged.name), "utf8"));
  const writer = new CaptureStore(options), holder = new Database(join(f.dir, "capture.db"));
  try {
    holder.run("BEGIN IMMEDIATE");
    try {
      const result = await drainHookCaptures(f, (input, _, opts) => writer.append(input, opts));
      expect(result.captured).toEqual([staged.name]);
    } finally { holder.run("ROLLBACK"); }
    const file = readdirSync(f.segments).find(n => n.startsWith("spool-"))!;
    expect(file).toMatch(/^spool-[0-9a-f]{13}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{24}\.jsonl$/);
    expect(readFileSync(join(f.segments, file), "utf8")).toBe(line + "\n");
    expect(writer.drain()).toEqual({ drained: 1, skipped: 0 });
    const other = JSON.stringify({ ...JSON.parse(line), nonce: hash("another tool call") });
    writeFileSync(join(f.segments, file.replace(".jsonl", "-01-" + hash(line) + ".jsonl")), other + "\n");
    expect(writer.drain()).toEqual({ drained: 1, skipped: 0 });
    expect(f.rows().map(row => row.spool_id)).toEqual([hash(line), hash(other)]);
  } finally { holder.close(); writer.close(); }
});

test.each(["open", "append"])("#1027 contention during %s queues a summary that drains to the original row", async phase => {
  const f = fixture(), { name, envelope, line } = summaries(f).records[1]!;
  const before = f.seedOld([line]);
  writeFileSync(join(f.spool, name), envelope, { mode: 0o600 });
  const options = { memoryDir: f.base, project: f.project, busyTimeoutMs: 0 };
  const holder = new Database(join(f.dir, "capture.db"));
  try {
    // Make the constructor need a schema write even on this already populated fixture.
    if (phase === "open") holder.run("DROP INDEX rows_at");
    holder.run("BEGIN IMMEDIATE");
    const writer = new CaptureStore(options);
    const drain = spyOn(writer, "drain");
    try {
      const result = await drainHookCaptures(f, (input, _, opts) => writer.append(input, opts));
      expect(result.captured).toEqual([name]);
      expect(drain).toHaveBeenCalledTimes(phase === "open" ? 0 : 1);
      expect(f.pending()).toEqual([]);
    } finally { drain.mockRestore(); writer.close(); }
  } finally { if (holder.inTransaction) holder.run("ROLLBACK"); holder.close(); }

  const files = readdirSync(f.segments).filter(n => n.startsWith("spool-"));
  expect(files).toHaveLength(1);
  const queued = files[0]!, file = join(f.segments, queued);
  const body = readFileSync(file, "utf8");
  const { format, nonce } = JSON.parse(envelope);
  expect(body).toBe(JSON.stringify({ ...JSON.parse(line), nonce: hash(JSON.stringify([format, nonce])) }) + "\n");
  expect(queued + body).not.toContain(hash(envelope));
  if (phase === "open") renameSync(file, file + ".offset-0.draining-abcdef");
  const reader = new CaptureStore(options);
  try {
    const result = reader.drain();
    expect(f.rows()).toEqual(before);
    expect(result).toEqual({ drained: 0, skipped: 0 });
    expect(readdirSync(f.segments).filter(n => n.startsWith("spool-"))).toEqual([]);
    expect(queued).toMatch(/^spool-[0-9a-f]{13}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{24}-01-[0-9a-f]{64}\.jsonl$/);
    expect(queued.endsWith("-01-" + before[0]!.spool_id + ".jsonl")).toBe(true);
  } finally { reader.close(); }
});

test("#1027 a legacy filename hint applies only to an exact single-line segment and an identical stored row", () => {
  const f = fixture(), { line } = summaries(f).records[1]!;
  const before = f.seedOld([line]);
  const store = new CaptureStore({ memoryDir: f.base, project: f.project });
  const token = "0000000000001-00000002-00000003-" + "4".repeat(24);
  const stem = token + "-01-" + hash(line);
  const original = JSON.parse(line);
  const keys = [hash(line)];
  // Give each negative control a distinct primary receipt. A misapplied fallback loses that row.
  function primary(name: string, changes: object = {}, prefix = "", suffix = "", claim = "") {
    const body = JSON.stringify({ ...original, ...changes, nonce: hash(String(keys.length)) });
    const segment = join(f.segments, "spool-" + name + ".jsonl" + claim);
    writeFileSync(segment, prefix + body + "\n" + suffix, { mode: 0o600 });
    expect(store.drain()).toEqual({ drained: 1, skipped: 0 });
    keys.push(hash(body));
  }
  try {
    primary(stem.slice(1));
    primary(token + "-02-" + hash(line));
    primary(token + "-01-" + hash(line).slice(1));
    primary(stem, {}, "", "\n");
    primary(stem, {}, line + "\n");
    primary(stem, {}, line + "\n", "", ".offset-" + Buffer.byteLength(line + "\n"));
    primary(token + "-01-" + hash("missing row"));
    for (const change of [
      { at: "2025-01-01T00:00:00.000Z" }, { project: "different" }, { agent: "other" },
      { event: "Title" }, { tool: "Read" }, { paths: ["different.ts"] }, { status: "ok" },
      { excerpt: "other recap" }, { bytes: original.bytes + 1 }, { session: "f".repeat(16) }, { subagent: true },
    ]) primary(stem, change);
    const rows = f.rows();
    expect(rows[0]).toEqual(before[0]);
    expect(rows.map(row => row.spool_id)).toEqual(keys);
  } finally { store.close(); }
});

test("#1027 ingestTranscript stages a format-4 Record and counts the old row as a duplicate", async () => {
  const f = fixture(), at = new Date().toISOString(), file = join(f.root, "native.jsonl");
  const text = "amem: finding | src/a.ts | saved record", id = "turn-1";
  const key = hash("amem-session\0codex:" + sessionId).slice(0, 16);
  const turn = hash(["codex", key, id].join("\n"));
  const staged = await stageTranscriptCapture({ agent: "codex", event: "Record", at, session: key, paths: ["src/a.ts"], excerpt: text }, f, turn);
  expect(staged!.name).toStartWith("hook-v4-");
  const claim = join(f.spool, staged!.name);
  const before = f.seedOld([oldLine(f.project, readFileSync(claim, "utf8"))]);
  unlinkSync(claim); // A fresh publication must discover the duplicate in capture.db.
  const header = { type: "session_meta", timestamp: at, payload: { id: sessionId, cwd: f.cwd, source: "cli" } };
  const message = { type: "response_item", timestamp: at, payload: { type: "message", id, role: "assistant", phase: "final_answer", content: [{ type: "output_text", text }] } };
  writeFileSync(file, JSON.stringify(header) + "\n" + JSON.stringify(message) + "\n");
  const receipt = await ingestTranscript("codex", { cwd: f.cwd, base: f.base, files: [file] });
  expect(receipt).toMatchObject({ errors: 0, records: { found: 1, staged: 0, duplicatesSkipped: 1 } });
  expect(f.pending()).toEqual([]);
  expect(f.rows().filter(row => row.event === "Record")).toEqual(before);
});

test("#1027 invalid legacy receipt combinations name the cause before writing", () => {
  const f = fixture(), store = new CaptureStore({ memoryDir: f.base, project: f.project });
  const input = { at: new Date().toISOString(), project: f.project, agent: "claude", event: "Recap" };
  const legacy = { [legacySummaryReceipt]: hash("legacy"), receipt: undefined };
  try {
    expect(() => store.append(input, legacy)).toThrow("legacy summary receipt requires a primary receipt");
    expect(() => store.append({ ...input, event: "PostToolUse" }, { ...legacy, receipt: hash("primary") })).toThrow("only for transcript summaries");
    expect(store.rows()).toEqual([]);
  } finally { store.close(); }
});
