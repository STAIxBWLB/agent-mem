// AMEM_BACKLOG_RUNS=3 bun test ./scripts/measure-transcript-backlog.ts
// Synthetic Linux fixtures only. Run serially from this repository with the test home guard.
import "../test/home.ts";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { hookBin, hookFixture } from "../test/fakes/hooks-fixture.ts";
import { readBriefCache } from "../src/brief-cache.ts";
import { captureSessionKey } from "../src/memory/capture-input.ts";
import { captureShardDir } from "../src/memory/shard.ts";
import { readMetrics } from "../src/memory/metrics.ts";
import { HOOK_TRANSCRIPT_BYTES } from "../src/hook-transcript.ts";
import { measuredHookRss } from "./hook-rss-check.ts";
import { readTranscriptCursorOffset } from "./transcript-cursor-read.ts";

const runs = Number(process.env.AMEM_BACKLOG_RUNS ?? 3);
const session = "synthetic-current", key = captureSessionKey(session)!;
const newest = "latest native recap", compact = "last compact marker", older = "earlier recap", record = "final record marker";
const round = (value: number) => Math.round(value * 100) / 100;
const count = (value: string, marker: string) => value.split(marker).length - 1;
type Fixture = ReturnType<typeof hookFixture>;

function snapshot(f: Fixture, cursor: string) {
  const offset = existsSync(cursor) ? readTranscriptCursorOffset(cursor) : 0;
  const id = JSON.parse(readFileSync(join(f.base, "machine.json"), "utf8")).id;
  const directory = captureShardDir(f.base, f.project, id);
  const cache = readBriefCache({ directory, project: f.project, section: "capture" }, 2);
  const cached = (cache?.rows ?? []).map(row => (row.source as { excerpt: string }).excerpt).join("\n");
  const db = new Database(join(directory, "capture.db"), { readonly: true });
  try {
    const rows = db.query("SELECT event, excerpt FROM rows WHERE session=? AND event IN ('Record','Recap','Compact')").all(key) as { event: string; excerpt: string }[];
    const copies = (event: string, marker: string) => rows.filter(row => row.event === event && row.excerpt.includes(marker)).length;
    return { offset, cachedNewest: count(cached, newest), cachedOlder: count(cached, older), cachedCompact: count(cached, compact),
      durableNewest: copies("Recap", newest), durableCompact: copies("Compact", compact), durableRecord: copies("Record", record) };
  } finally { db.close(); }
}

// One read at exit, then the same two-second grace as the dedicated transcript budget if needed.
function survivors() {
  const ps = Bun.spawnSync(["ps", "-axo", "command="], { stdout: "pipe", stderr: "pipe", timeout: 3000 });
  expect(ps.exitCode).toBe(0);
  return ps.stdout.toString().split("\n").filter(line => line.includes(resolve(import.meta.dir, "../src/session-brief-worker.ts"))).length;
}

function measure(f: Fixture, turnKiB: number, final: "Stop" | "SessionEnd", late: boolean) {
  const file = join(f.root, session + ".jsonl"), cursor = join(f.base, "hook-transcripts", key + ".db");
  const epoch = Math.floor(Date.now() / 1000) * 1000 - 21 * 60_000;
  const line = (at: number, fields: object) => JSON.stringify({ sessionId: session, cwd: f.cwd, timestamp: new Date(at).toISOString(), ...fields }) + "\n";
  const recap = (at: number, content: string) => line(at, { type: "system", subtype: "away_summary", content });
  const summary = (at: number) => line(at, { type: "user", isCompactSummary: true, message: { content: compact } });
  const append = (text: string, at: number) => {
    appendFileSync(file, text, { mode: 0o600 });
    utimesSync(file, new Date(at), new Date(at));
  };
  const samples: { left: number }[] = [];
  let prior = 0;
  function call(event: "Stop" | "SessionEnd" | "SessionStart", phase: string, source?: string) {
    const fresh = source === "startup";
    const input = { session_id: fresh ? "new-synthetic" : session, transcript_path: fresh ? join(f.root, "new-synthetic.jsonl") : file, source };
    const before = readMetrics(f.base).filter(row => row.kind === "hook" && row.wallMs !== undefined).length;
    const start = performance.now(), result = f.run(event, input), wallMs = performance.now() - start;
    expect(result.exitCode).toBe(0);
    const metrics = readMetrics(f.base).filter(row => row.kind === "hook" && row.wallMs !== undefined);
    expect(metrics.length).toBe(before + 1);
    const m = metrics.at(-1)!;
    const rss = measuredHookRss(m, result.resourceUsage.maxRSS / 1048576);
    const active = survivors();
    if (active) Bun.sleepSync(2000);
    const left = active ? survivors() : 0;
    const sample = { phase, event, wallMs: round(wallMs), handlerMs: round(m.wallMs!), peakMB: round(rss.rssMB), active, left };
    if (source) {
      const output = result.stdout.length ? JSON.parse(result.stdout.toString()) : {};
      expect(output.systemMessage).toBeUndefined();
      const context = output.hookSpecificOutput?.additionalContext ?? "";
      expect(Buffer.byteLength(context)).toBeLessThanOrEqual(1200);
      samples.push(sample);
      return { newest: count(context, newest), older: count(context, older), compact: count(context, compact),
        deferred: context.includes("history deferred"), bytes: Buffer.byteLength(context) };
    }
    expect(result.stdout.length).toBe(0);
    const offset = existsSync(cursor) ? readTranscriptCursorOffset(cursor) : 0;
    const bytes = statSync(file).size - offset;
    expect(offset).toBeGreaterThanOrEqual(prior);
    expect(offset - prior).toBeLessThanOrEqual(HOOK_TRANSCRIPT_BYTES);
    prior = offset;
    if (m.transcriptOffset !== undefined) {
      expect(m.transcriptOffset).toBe(offset);
      expect(m.transcriptBacklogBytes).toBe(bytes);
    }
    const measured = { ...sample, offset, bytes, measuredBytes: m.transcriptBacklogBytes ?? null, lagMs: m.transcriptBacklogMs ?? null,
      reason: m.transcriptStopReason ?? null };
    samples.push(measured);
  }
  if (late) {
    append(summary(epoch), epoch);
    // This control requires an already cached Compact, independent of cold-start timing.
    const seed = f.runFunctional("Stop", { session_id: session, transcript_path: file });
    expect(seed.exitCode).toBe(0);
    const initial = snapshot(f, cursor);
    expect(initial).toMatchObject({ cachedCompact: 1, durableCompact: 1, offset: statSync(file).size });
    prior = initial.offset;
    append(recap(epoch + 60_000, newest), epoch + 60_000);
  } else {
    for (let turn = 1; turn <= 20; turn++) {
      const at = epoch + turn * 60_000;
      const tail = turn === 20 ? line(at - 2, { type: "assistant", message: { id: "last-turn", role: "assistant", content: "amem: finding | src/a.ts | " + record } })
        + summary(at - 1) + recap(at, newest) : turn === 1 || turn % 5 === 0 ? recap(at, older + " " + turn) : "";
      const plain = (text: string) => line(at - 3, { type: "assistant", message: { role: "assistant", content: text } });
      const emptySize = Buffer.byteLength(plain("")), ordinary = plain("x".repeat(4096 - emptySize));
      const room = turnKiB * 1024 - Buffer.byteLength(tail) - emptySize;
      const data = ordinary.repeat(Math.floor(room / 4096)) + plain("y".repeat(room % 4096)) + tail;
      expect(Buffer.byteLength(data)).toBe(turnKiB * 1024);
      append(data, at);
      call("Stop", "turn");
    }
  }
  const afterTurns = snapshot(f, cursor);
  if (!late) call(final, "next");
  const beforeDisplay = snapshot(f, cursor);
  const compactDisplay = call("SessionStart", "compact", "compact");
  const freshDisplay = call("SessionStart", "startup", "startup");
  expect(snapshot(f, cursor)).toEqual(beforeDisplay);
  const doctor = Bun.spawnSync([hookBin, "doctor", "--json"], { env: f.env, cwd: f.cwd, stdout: "pipe", stderr: "pipe", timeout: 15000 });
  expect(doctor.exitCode).toBe(0);
  const backlog = JSON.parse(doctor.stdout.toString()).sections.transcriptBacklog;
  expect(backlog.samples).toBeGreaterThan(0);
  const size = statSync(file).size;
  for (let n = 0; n < 32 && prior < size; n++) call("Stop", "replay");
  const afterReplay = snapshot(f, cursor);
  expect(samples.every(sample => sample.left === 0)).toBe(true);
  return { turnKiB, final: late ? null : final, size, afterTurns, beforeDisplay, compactDisplay, freshDisplay, backlog, afterReplay, samples };
}

// Run the actual released reader, outside the timed paths. v0.62.0 through v0.62.2
// share the same metrics.ts blob. This opt-in driver needs the v0.62.2 commit locally.
async function checkLegacyReader(f: Fixture) {
  const release = "e55d728aa56251b9e3e941d53246d76c2de82700";
  const dir = join(f.root, "legacy");
  mkdirSync(join(dir, "memory"), { recursive: true });
  for (const name of ["memory/metrics.ts", "hook-resources.ts", "hook-contract.ts"]) {
    const file = Bun.spawnSync(["git", "show", release + ":src/" + name],
      { cwd: resolve(import.meta.dir, ".."), env: f.env, stdout: "pipe", stderr: "pipe" });
    expect(file.exitCode).toBe(0);
    writeFileSync(join(dir, name), file.stdout);
  }
  const legacy = await import(pathToFileURL(join(dir, "memory/metrics.ts")).href);
  const oldContract = await import(pathToFileURL(join(dir, "hook-contract.ts")).href);
  const samples = readMetrics(f.base);
  expect(samples.some(row => row.transcriptBacklogBytes !== undefined)).toBe(true);
  expect(legacy.readMetrics(f.base)).toEqual(samples);
  expect(legacy.readCaptureDrops(f.base)).toMatchObject({ readable: true, malformedLines: 0 });
  const scan = { cwd: f.cwd, base: f.base, event: "Stop", deadlineAt: Date.now() + 2000,
    transcript: { session_id: session, transcript_path: join(f.root, session + ".jsonl"), cwd: f.cwd } };
  const child = Bun.spawnSync([process.execPath, "--smol", resolve(import.meta.dir, "../src/session-brief-worker.ts")], {
    detached: true, cwd: f.cwd, env: f.env, stdin: Buffer.from(JSON.stringify({ ownedGroup: true, scan }) + "\n"),
    stdout: "pipe", stderr: "pipe", timeout: 3000,
  });
  const frames = child.stdout.toString().trim().split("\n").map(line => JSON.parse(line).transcript).filter(Boolean);
  expect(frames.length).toBeGreaterThan(0);
  for (const frame of frames) expect(oldContract.isHookTranscriptProgress(frame)).toBe(true);
  return { samples: samples.length, malformed: 0, acceptedFrames: frames.length };
}

test("serial isolated transcript backlog measurement", async () => {
  expect(process.platform).toBe("linux");
  expect(process.env.AGENTHUB_HOME).toContain("amem-test-home-");
  expect(process.env.AMEM_HOME).toBeUndefined();
  expect(Number.isSafeInteger(runs) && runs > 0 && runs <= 10).toBe(true);
  for (let run = 1; run <= runs; run++) {
    for (const [kib, event, late] of [[128, "Stop", false], [384, "Stop", false], [384, "SessionEnd", false], [0, "Stop", true]] as const) {
      const f = hookFixture();
      try {
        const result = measure(f, kib, event, late);
        const legacy = await checkLegacyReader(f);
        console.log(JSON.stringify({ run, ...result, legacy }));
      } finally { f.close(); }
    }
  }
}, 300_000);
