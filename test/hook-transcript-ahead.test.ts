import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hookFixture } from "./fakes/hooks-fixture.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { captureSessionKey } from "../src/memory/capture-input.ts";
import { drainHookCaptures, hookCaptureScope } from "../src/hook-spool.ts";
import { HOOK_TRANSCRIPT_BYTES as cap, scanHookTranscriptTail } from "../src/hook-transcript.ts";
import { isHookTranscriptProgress } from "../src/hook-contract.ts";
import { readMetrics } from "../src/memory/metrics.ts";

const fixtures: ReturnType<typeof hookFixture>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); });
const pad = (size: number) => (" ".repeat(4095) + "\n").repeat(Math.floor(size / 4096)) + (size % 4096 ? " ".repeat(size % 4096 - 1) + "\n" : "");

function fixture() {
  const f = hookFixture(); fixtures.push(f);
  const session = "current", file = join(f.root, session + ".jsonl");
  const cursor = join(f.base, "hook-transcripts", captureSessionKey(session) + ".db");
  const payload = { session_id: session, cwd: f.cwd, transcript_path: file };
  const line = (fields: object, delta = 0) => JSON.stringify({ cwd: f.cwd, sessionId: session, timestamp: new Date(Date.now() + delta).toISOString(), ...fields }) + "\n";
  const recap = (content: string, extra: object = {}) => line({ type: "system", subtype: "away_summary", content, ...extra });
  const compact = line({ type: "user", isCompactSummary: true, message: { content: "cached compact" } }, -1000);
  const record = line({ type: "assistant", message: { id: "late", role: "assistant", content: "amem: finding | src/a.ts | delayed record" } });
  const hook = (event: string, extra: object = {}) => {
    const result = f.runFunctional(event, { ...payload, ...extra });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    if (event !== "SessionStart") { expect(result.stdout.length).toBe(0); return ""; }
    const output = JSON.parse(result.stdout.toString());
    expect(output.systemMessage).toBeUndefined();
    const context = output.hookSpecificOutput.additionalContext as string;
    expect(Buffer.byteLength(context)).toBeLessThanOrEqual(1200);
    return context;
  };
  const show = (source = "compact", extra: object = {}) => hook("SessionStart", { source, ...extra });
  const scan = (extra: Partial<Parameters<typeof scanHookTranscriptTail>[1]> = {}) => scanHookTranscriptTail(payload,
    { base: f.base, cwd: f.cwd, deadline: performance.now() + 2000, finishSummaries: true, backlog: true, ...extra });
  const sql = (query: string) => {
    const db = new Database(cursor);
    try { return db.query(query).all() as { start: number }[]; } finally { db.close(); }
  };
  const marks = () => sql("SELECT start FROM ahead WHERE start >= 0");
  return { ...f, session, file, cursor, payload, line, recap, compact, record, hook, show, scan, sql, marks };
}

for (const event of ["Stop", "SessionEnd"]) test("#931 " + event + " stages only the newest of each kind ahead and leaves Records for forward replay", () => {
  const f = fixture();
  const final = f.recap("newest verified");
  // Split a marker at a chunk edge. The last, incomplete line is never accepted.
  const suffix = f.recap("older summary") + f.compact.replace("cached", "former") + f.record + f.compact + final;
  writeFileSync(f.file, pad(3 * cap) + suffix + pad(cap - final.length + 1) + "{");
  f.hook(event);
  const metric = readMetrics(f.base).findLast(row => row.transcriptOffset !== undefined)!;
  expect(metric.transcriptOffset).toBe(cap);
  expect(f.marks()).toHaveLength(2);
  const first = f.rows();
  expect(first.filter(row => row.event === "Recap").map(row => row.excerpt)).toEqual(["newest verified"]);
  expect(first.filter(row => row.event === "Compact").map(row => row.excerpt)).toEqual(["cached compact"]);
  expect(first.some(row => row.event === "Record")).toBe(false);
  expect(f.show("startup", { transcript_path: join(f.root, "absent.jsonl"), session_id: f.session })).toContain("newest verified");
  for (let step = 0; step < 5; step++) f.hook("Stop");
  expect(f.marks()).toEqual([]);
  const rows = f.rows();
  expect(rows.filter(row => row.excerpt === "newest verified")).toHaveLength(1);
  expect(rows.filter(row => row.excerpt === "cached compact")).toHaveLength(1);
  expect(rows.filter(row => row.event === "Record" && row.excerpt.includes("delayed record"))).toHaveLength(1);
});

test("#931 old cursor writer passes marks, new writer discards them and accepts changed bytes at the same offset", async () => {
  const f = fixture(), data = pad(3 * cap) + f.recap("old sample");
  writeFileSync(f.file, data);
  f.hook("Stop");
  expect(f.marks()).toHaveLength(1);
  // The v0.61.0 and v0.62.x writer updates only cursor, with no knowledge of ahead.
  const db = new Database(f.cursor);
  try {
    expect(db.query("PRAGMA table_info(cursor)").all().map(row => (row as { name: string }).name)).toEqual(
      ["id", "offset", "dev", "ino", "size", "title", "at", "readStart", "readAt", "skipping"]);
    db.query("UPDATE cursor SET offset=?,dev=dev,ino=ino,size=?,title='',at='',skipping=0 WHERE id=1").run(data.length, data.length);
  } finally { db.close(); }
  expect(f.marks()).toHaveLength(1);
  await f.scan();
  expect(f.marks()).toHaveLength(0);
  writeFileSync(f.file, "");
  await f.scan();
  writeFileSync(f.file, data.replace("old sample", "new sample"));
  f.hook("SessionEnd");
  expect(f.rows().some(row => row.excerpt === "new sample")).toBe(true);
});

test("#931 guard mismatch drops even uncovered marks, and changed bytes cannot match a valid mark", async () => {
  const f = fixture(), data = pad(5 * cap) + f.recap("one");
  writeFileSync(f.file, data);
  f.hook("Stop");
  expect(f.marks()).toHaveLength(1);
  f.sql("UPDATE cursor SET title=lower(hex(randomblob(32)))");
  await f.scan({ finishSummaries: false });
  expect(f.marks()).toEqual([]);
  f.hook("Stop");
  expect(f.marks()).toHaveLength(1);
  writeFileSync(f.file, data.replace('"one"', '"two"'));
  f.hook("Stop");
  expect(f.rows().filter(row => row.event === "Recap").map(row => row.excerpt).sort()).toEqual(["one", "two"]);
  renameSync(f.file, f.file + ".old");
  writeFileSync(f.file, "");
  await f.scan();
  expect(f.marks()).toEqual([]);
});

test("#931 matching marks suppress staging itself when replay reaches both summaries", async () => {
  const f = fixture();
  writeFileSync(f.file, pad(3 * cap) + f.compact + f.recap("already ahead"));
  await f.scan();
  expect(f.marks()).toHaveLength(2);
  let attempts = 0;
  for (let i = 0; i < 3; i++) await f.scan({ onPublication: async () => { attempts++; } });
  expect(attempts).toBe(0);
  expect(f.marks()).toHaveLength(0);
});

test("#1014 a lost ahead mark lets forward republish the same Recap and Compact under the ahead receipt, so each stores one row", () => {
  const f = fixture();
  writeFileSync(f.file, pad(3 * cap) + f.compact + f.recap("ahead then forward"));
  f.hook("Stop");
  expect(f.marks()).toHaveLength(2);
  // A cursor transaction that rolled back after each ahead publication leaves no mark, so forward publishes again.
  for (let step = 0; step < 5; step++) { f.sql("DELETE FROM ahead"); f.hook("Stop"); }
  const rows = f.rows();
  expect(rows.filter(row => row.excerpt === "ahead then forward")).toHaveLength(1);
  expect(rows.filter(row => row.excerpt === "cached compact")).toHaveLength(1);
});

test("#1014 forward republishes both marked lines from another scope without adding rows", async () => {
  const f = fixture(), sub = join(f.cwd, "sub");
  mkdirSync(sub);
  const data = pad(3 * cap) + f.compact + f.recap("same line, different scope");
  writeFileSync(f.file, data);
  const store = new CaptureStore({ memoryDir: f.base, project: f.project });
  const drain = (cwd: string) => drainHookCaptures({ base: f.base, project: f.project, cwd },
    (input, receipt) => store.append(input, { receipt }));
  try {
    await f.scan();
    expect((await drain(f.cwd)).captured).toHaveLength(2);
    const ahead = store.rows();
    expect(ahead.map(row => row.event).sort()).toEqual(["Compact", "Recap"]);
    await f.scan({ finishSummaries: false });
    expect((await f.scan({ finishSummaries: false }))?.offset).toBe(3 * cap);
    expect(f.marks()).toHaveLength(2);
    expect(hookCaptureScope(sub, f.base)).not.toBe(hookCaptureScope(f.cwd, f.base));
    // Leave both marks intact. Only the forward pass can publish from this directory.
    const published: string[] = [];
    const progress = await scanHookTranscriptTail({ ...f.payload, cwd: sub }, {
      base: f.base, cwd: sub, deadline: performance.now() + 2000,
      onPublication: async pending => { published.push(pending.name); },
    });
    expect(progress?.offset).toBe(Buffer.byteLength(data));
    expect(published).toHaveLength(2);
    expect((await drain(sub)).captured.sort()).toEqual(published.sort());
    expect(store.rows()).toEqual(ahead);
  } finally { store.close(); }
});

test("#931 a full ledger, replay pressure and expired work defer only lookahead with numeric reasons", async () => {
  const f = fixture();
  writeFileSync(f.file, pad(6 * cap) + f.recap("delayed"));
  const check = async (reason: number, offset: number, extra: Parameters<typeof f.scan>[0]) => {
    const progress = await f.scan(extra);
    expect(progress).toMatchObject({ aheadDeferred: reason, offset, stopReason: "cap" });
    expect(isHookTranscriptProgress(progress)).toBe(true);
    expect(isHookTranscriptProgress({ ...progress, aheadDeferred: "private" })).toBe(false);
  };
  await check(1, cap, { workBudgetMs: 0 });
  await check(2, cap * 2, { allowAhead: () => false });
  await f.scan();
  expect(f.marks()).toHaveLength(1);
  f.sql("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<511) INSERT INTO ahead SELECT 1400000+i,1400001+i,'dummy' FROM n");
  appendFileSync(f.file, f.recap("too many"));
  await check(3, cap * 4, {});
  expect(f.marks()).toHaveLength(512);
});

test("#931 compact selects the late current Recap once without advancing the cursor or persisting a summary", () => {
  const f = fixture();
  writeFileSync(f.file, f.compact);
  f.hook("Stop");
  const before = readFileSync(f.cursor);
  appendFileSync(f.file, f.recap("latest current recap"));
  writeFileSync(join(f.root, "other.jsonl"), f.recap("newer other session", { sessionId: "other", timestamp: new Date(Date.now() + 1000).toISOString() }));
  expect(f.show("startup")).not.toContain("latest current recap");
  expect(f.show("resume")).not.toContain("latest current recap");
  const context = f.show();
  expect(context.match(/latest current recap/g)).toHaveLength(1);
  expect(context).not.toContain("cached compact");
  expect(context).not.toContain("newer other session");
  expect(readFileSync(f.cursor).equals(before)).toBe(true);
  expect(f.rows().some(row => row.event === "Recap")).toBe(false);
  f.hook("Stop");
  expect(f.show().match(/latest current recap/g)).toHaveLength(1);
  f.hook("SessionEnd");
  expect(f.rows().filter(row => row.excerpt === "latest current recap")).toHaveLength(1);
});

test("#1001 compact never mixes the current recap with newer sibling history", () => {
  const f = fixture();
  writeFileSync(f.file, f.compact);
  f.hook("Stop");
  const before = readFileSync(f.cursor);
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ showSessionRecap: true }));
  const start = () => JSON.parse(f.runFunctional("SessionStart", { ...f.payload, source: "compact" }).stdout.toString());
  expect(start().systemMessage).toBeUndefined();
  const now = Date.now();
  for (const [index, sessionId] of ["first", "second"].entries()) {
    writeFileSync(join(f.root, sessionId + ".jsonl"), f.recap(sessionId + " sibling", {
      sessionId, timestamp: new Date(now + index).toISOString(),
    }));
  }
  const fallback = start();
  expect(fallback.systemMessage).toBe("Other session history\n- second sibling\n- first sibling");
  expect(fallback.hookSpecificOutput.additionalContext.match(/other session history/g)).toHaveLength(2);
  appendFileSync(f.file, f.recap("current\r\ntext <private>hidden</private>", { timestamp: new Date(now - 1000).toISOString() }));
  const output = start();
  expect(output.systemMessage).toBe("Current session recap\n- current  text");
  expect(output.hookSpecificOutput.additionalContext).not.toContain("sibling");
  expect(output.hookSpecificOutput.additionalContext).not.toContain("other session history");
  expect(JSON.stringify(output)).not.toContain("hidden");
  expect(readFileSync(f.cursor).equals(before)).toBe(true);
  expect(f.rows().some(row => row.event === "Recap")).toBe(false);
});

test("#931 compact never substitutes cached history when the current transcript is unsafe or absent", () => {
  const f = fixture();
  writeFileSync(f.file, f.recap("old cached history"));
  f.hook("Stop");
  const real = f.file + ".original";
  renameSync(f.file, real);
  symlinkSync(real, f.file);
  for (const extra of [{}, { transcript_path: "" }, { session_id: "" }, { agent_id: "child" }]) {
    const context = f.show("compact", extra);
    expect(context).not.toContain("old cached history");
    expect(context).toContain("capture history deferred");
  }
});

test("#931 both paths reject foreign, contradictory, private, subagent, policy-refused and incomplete rows", () => {
  const f = fixture();
  mkdirSync(f.base, { recursive: true });
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["policy marker"] }));
  const denied = [{ cwd: f.root }, { cwd: join(f.root, "missing") }, { sessionId: "other" }, { agentId: "worker" },
    { isSidechain: true }, { agent_id: "child" }, { private: true }, { detail: "policy marker" }, { timestamp: "unknown" }];
  writeFileSync(f.file, pad(3 * cap) + denied.map(row => f.recap("rejected row", row)).join("") + f.recap("incomplete recap").trimEnd());
  expect(f.show()).toContain("capture history deferred");
  expect(existsSync(f.cursor)).toBe(false);
  f.hook("Stop");
  expect(f.rows().filter(row => row.event === "Recap")).toHaveLength(0);
  linkSync(f.file, join(f.root, "hardlink"));
  appendFileSync(f.file, "\n" + f.recap("unsafe link"));
  expect(f.show()).not.toContain("unsafe link");
});

test("#931 wrong file name and current row identity, path policy and subagent payload cannot publish lookahead", async () => {
  const f = fixture(), data = pad(cap * 3) + f.recap("wrong binding");
  writeFileSync(f.file, data);
  expect(f.show("compact", { agent_id: "child" })).not.toContain("wrong binding");
  const wrong = join(f.root, "wrong.jsonl");
  writeFileSync(wrong, data);
  expect(f.show("compact", { transcript_path: wrong })).not.toContain("wrong binding");
  const options = { cwd: f.cwd, base: f.base, finishSummaries: true, deadline: performance.now() + 2000 };
  await scanHookTranscriptTail({ ...f.payload, agent_id: "child" }, options);
  await scanHookTranscriptTail({ ...f.payload, transcript_path: wrong }, options);
  await f.scan({ policy: { denyPaths: ["current.jsonl"] } });
  // SessionStart itself has a normal reserve entry. Neither tier may contain a transcript publication.
  expect(readdirSync(join(f.base, "hook-spool"), { recursive: true }).some(name => name.includes("hook-v3-"))).toBe(false);
});

test("#931 current display rechecks the same bytes and file after policy, even on a same-size rewrite", async () => {
  const { readCurrentTranscriptTail } = await import("../src/hook-transcript-ahead.ts");
  const f = fixture(), data = f.recap("original");
  for (const mode of ["rewrite", "replace", "truncate", "deadline", "append"]) {
    writeFileSync(f.file, data);
    let expired = false, checked = false;
    const row = await readCurrentTranscriptTail({ path: f.file, sessionId: f.session, cwd: f.cwd, base: f.base, due: () => expired,
      screen: async raw => {
        if (typeof raw === "object" && raw && "content" in raw) {
          checked = true;
          if (mode === "rewrite") writeFileSync(f.file, data.replace("original", "modified"));
          if (mode === "replace") { renameSync(f.file, f.file + ".old"); writeFileSync(f.file, data); }
          if (mode === "truncate") writeFileSync(f.file, "");
          if (mode === "deadline") expired = true;
          if (mode === "append") appendFileSync(f.file, "{}\n");
        }
        return true;
      } });
    expect(checked).toBe(true);
    expect(row?.excerpt).toBe(mode === "append" ? "original" : undefined);
  }
  expect(existsSync(f.cursor)).toBe(false);
});

test("#931 a cached startup recap without a verified fresh tail reports deferred history", () => {
  const f = fixture();
  writeFileSync(f.file, f.recap("cached before new input"));
  f.hook("Stop");
  appendFileSync(f.file, pad(2 * cap) + f.recap("unread latest"));
  const context = f.show("startup");
  expect(context).toContain("cached before new input");
  expect(context).not.toContain("unread latest");
  expect(context).toContain("capture history deferred");
});

test("#931 compact screens the entire source and never displays private spans, including as sibling history", () => {
  const f = fixture();
  writeFileSync(f.file, f.recap("public part <private>hidden span</private>"));
  const current = f.show();
  expect(current).toContain("public part");
  expect(current).not.toContain("hidden span");
  expect(existsSync(join(f.base, "hook-project"))).toBe(false);
  const other = f.show("compact", { transcript_path: join(f.root, "next.jsonl"), session_id: "next" });
  expect(other).toContain("other session history");
  expect(other).not.toContain("hidden span");
  expect(existsSync(f.cursor)).toBe(false);
});

test("#1104: on compact, a resumed session's own recap past the authored window is not shown; one inside it still is", async () => {
  const day = 86_400_000;
  const expired = fixture();
  writeFileSync(expired.file, expired.compact);
  expired.hook("Stop");
  appendFileSync(expired.file, expired.recap("fifty day own recap", { timestamp: new Date(Date.now() - 50 * day).toISOString() }));
  expect(expired.show()).not.toContain("fifty day own recap");   // past the 45-day authored window
  const retained = fixture();
  writeFileSync(retained.file, retained.compact);
  retained.hook("Stop");
  appendFileSync(retained.file, retained.recap("ten day own recap", { timestamp: new Date(Date.now() - 10 * day).toISOString() }));
  expect(retained.show()).toContain("ten day own recap");
});
