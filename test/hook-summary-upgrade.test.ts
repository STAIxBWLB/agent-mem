import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hookCaptureScope, stageHookCapture } from "../src/hook-spool.ts";
import { applyHookSpoolReplay, claimFor, planHookSpoolReplay } from "../src/hook-spool-replay.ts";
import { scanHookTranscriptTail } from "../src/hook-transcript.ts";
import { CaptureStore } from "../src/memory/capture.ts";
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
      return db.query("SELECT * FROM rows WHERE event <> 'Stop' ORDER BY id").all() as { id: number; spool_id: string }[];
    } finally { db.close(); }
  }
  function automatic() {
    const result = f.runFunctional("Stop", { session_id: sessionId });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(pending()).toEqual([]);
  }
  return { ...f, dir, spool, pending, rows, automatic };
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
  function seed() {
    const store = new CaptureStore({ memoryDir: base, project });
    try {
      const spool = join(f.dir, "spool");
      mkdirSync(spool, { recursive: true, mode: 0o700 });
      for (const { line } of records) writeFileSync(join(spool, `spool-${hash(line)}.jsonl`), line + "\n", { mode: 0o600 });
      expect(store.drain()).toEqual({ drained: records.length, skipped: 0 });
    } finally { store.close(); }
    const before = f.rows();
    expect(before.map(row => row.spool_id).sort()).toEqual(records.map(r => hash(r.line)).sort());
    return before;
  }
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
