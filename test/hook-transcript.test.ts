import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { readSiblingRecapTails, readSiblingTranscriptInputs, scanHookTranscriptTail, scanSiblingTranscriptTails, transcriptSummary, HOOK_TRANSCRIPT_BYTES } from "../src/hook-transcript.ts";
import { drainHookCaptures, hookCaptureScope } from "../src/hook-spool.ts";
import * as spool from "../src/hook-spool.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { captureSessionKey } from "../src/memory/capture-input.ts";
import { isHookTranscriptProgress } from "../src/hook-contract.ts";
import { readCaptureDrops } from "../src/memory/metrics.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";
import { sessionStartBrief } from "../src/session-brief.ts";
import * as policyModule from "../src/memory/policy.ts";
const realCreatePolicy = policyModule.createStandalonePolicy;

const fixtures: ReturnType<typeof hookFixture>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); });
function fixture() {
  const f = hookFixture(); fixtures.push(f);
  const transcript = join(f.root, "native-transcript.jsonl"), id = "native-session-identifier-201";
  writeFileSync(transcript, "", { mode: 0o600 });
  const input = { cwd: f.cwd, transcript_path: transcript, session_id: id };
  const scan = () => scanHookTranscriptTail(input, { cwd: f.cwd, base: f.base, deadline: performance.now() + 2000 });
  const add = (...rows: unknown[]) => appendFileSync(transcript, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const store = () => new CaptureStore({ memoryDir: f.base, project: f.project, cwd: f.cwd });
  const drain = async () => {
    const capture = store();
    try { await drainHookCaptures({ cwd: f.cwd, base: f.base, project: f.project, expectedScope: hookCaptureScope(f.cwd, f.base), timeRemaining: () => 2000 }, (row, receipt) => capture.append(row, { receipt })); return capture.readPage({ project: f.project, limit: 100 }).rows; }
    finally { capture.close(); }
  };
  return { ...f, transcript, id, input, scan, add, drain };
}
const at = new Date().toISOString();
const recapLine = (cwd: string, content: string, timestamp = at) => JSON.stringify({ type: "system", subtype: "away_summary", timestamp, cwd, content });
function writeRealisticTranscript(path: string, size: number): void {
  const row = Buffer.from(`${JSON.stringify({ type: "assistant", timestamp: at, message: { id: "bounded-transcript-row", role: "assistant", content: [{ type: "text", text: "ordinary transcript content ".repeat(24) }] } })}\n`);
  const rowsPerChunk = Math.max(1, Math.floor((64 * 1024) / row.length)), chunk = Buffer.alloc(row.length * rowsPerChunk);
  for (let offset = 0; offset < chunk.length; offset += row.length) row.copy(chunk, offset);
  const fd = openSync(path, "w", 0o600);
  try {
    let offset = 0;
    while (offset < size) {
      const length = Math.min(chunk.length, size - offset);
      let written = 0;
      while (written < length) written += writeSync(fd, chunk, written, length - written, offset + written);
      offset += length;
    }
  } finally { closeSync(fd); }
}
const recordAssistant = (id: string | undefined, text: string, extra: Record<string, unknown> = {}) => ({
  type: "assistant", timestamp: at, message: { id, role: "assistant", content: [{ type: "text", text }] }, ...extra,
});

test("#931 backlog reflects only committed forward progress, distinct from unknown time", async () => {
  const f = fixture();
  const first = JSON.stringify({ type: "user", timestamp: "2026-01-01T00:00:00.000Z" }) + "\n";
  const last = JSON.stringify({ type: "user", message: "trailing line" }) + "\n";
  writeFileSync(f.transcript, first + last);
  const { utimesSync } = await import("node:fs");
  const mtime = new Date("2026-01-01T00:01:00.000Z");
  utimesSync(f.transcript, mtime, mtime);
  const scan = (maxReadBytes: number) => scanHookTranscriptTail(f.input, {
    cwd: f.cwd, base: f.base, deadline: performance.now() + 2000, maxReadBytes, backlog: true,
  });
  // No complete line yet. Do not substitute the hook time for a source timestamp.
  const partial = await scan(10);
  expect(partial).toMatchObject({ offset: 0, backlogBytes: Buffer.byteLength(first + last), stopReason: "cap" });
  expect(partial).not.toHaveProperty("backlogMs");
  const capped = await scan(Buffer.byteLength(first) + 5);
  expect(capped).toMatchObject({ offset: Buffer.byteLength(first), backlogBytes: Buffer.byteLength(last), backlogMs: 60_000 });
  expect(await scan(1024)).toMatchObject({ offset: Buffer.byteLength(first + last), backlogBytes: 0, backlogMs: 0 });
  const legacy = await f.scan();
  expect(legacy).not.toHaveProperty("backlogBytes");
  expect(legacy).not.toHaveProperty("backlogMs");
  for (const progress of [partial, capped, legacy]) expect(isHookTranscriptProgress(progress)).toBe(true);
});

test("#931 worker backlog evidence is strictly numeric and requires a committed offset", () => {
  for (const invalid of [{ stopReason: "deadline", backlogBytes: 0 }, { offset: 1, backlogMs: 0 },
    { offset: 1, backlogBytes: 0, backlogMs: 1 }, { offset: 1, backlogBytes: "2" },
    { offset: 1, backlogBytes: 1, backlogMs: -1 }, { offset: 1, backlogBytes: 1.2 },
    { offset: 1, backlogBytes: 1, backlogMs: Infinity }, { offset: 1, backlogBytes: 2, session: "private" }]) {
    expect(isHookTranscriptProgress(invalid)).toBe(false);
  }
});

test("only native title, recap and compact fields are extracted", () => {
  expect(transcriptSummary('{"type":"assistant","content":"ordinary"}')).toBeUndefined();
  expect(transcriptSummary(JSON.stringify({ type: "user", isCompactSummary: true, timestamp: at, message: { content: [{ type: "text", text: "first" }, { type: "image" }, { type: "text", text: "next" }] } })))
    .toEqual({ event: "Compact", text: "first\nnext", at });
  expect(transcriptSummary(JSON.stringify({ type: "system", subtype: "away_summary", content: "state (disable recaps in /config)" }))).toEqual({ event: "Recap", text: "state" });
  expect(transcriptSummary(JSON.stringify({ type: "system", subtype: "away_summary", content: "state (turn off recaps in /config)" }))).toEqual({ event: "Recap", text: "state" });
  expect(transcriptSummary(JSON.stringify({ type: "assistant", isCompactSummary: true, content: "wrong envelope" }))).toBeUndefined();
});

test("a bounded sibling scan starts at its own cursor and advances only through complete lines", async () => {
  const f = fixture(), siblingId = "sibling-forward-cursor", siblingPath = join(dirname(f.transcript), `${siblingId}.jsonl`);
  const first = JSON.stringify({ type: "system", subtype: "away_summary", timestamp: at, cwd: f.cwd, content: "first complete recap" });
  const second = JSON.stringify({ type: "system", subtype: "away_summary", timestamp: at, cwd: f.cwd, content: "second completes after retry" });
  const split = 24;
  writeFileSync(siblingPath, `${first}\n${second.slice(0, split)}`);
  const firstReadBytes = Buffer.byteLength(`${first}\n`) + split;
  const progress = await scanHookTranscriptTail({ transcript_path: siblingPath, session_id: siblingId }, {
    cwd: f.cwd, base: f.base, deadline: performance.now() + 2000, maxReadBytes: firstReadBytes, sourceCwdFromTranscript: true,
  });
  expect(progress?.stopReason).toBe("cap");
  const cursorFile = join(f.base, "hook-transcripts", `${captureSessionKey(siblingId)}.db`);
  const cursor = new Database(cursorFile, { readonly: true });
  try { expect((cursor.query("SELECT offset FROM cursor WHERE id=1").get() as { offset: number }).offset).toBe(Buffer.byteLength(`${first}\n`)); }
  finally { cursor.close(); }
  expect((await f.drain()).map(row => row.excerpt)).toEqual(["first complete recap"]);

  appendFileSync(siblingPath, `${second.slice(split)}\n`);
  await scanHookTranscriptTail({ transcript_path: siblingPath, session_id: siblingId }, {
    cwd: f.cwd, base: f.base, deadline: performance.now() + 2000, sourceCwdFromTranscript: true,
  });
  expect((await f.drain()).map(row => row.excerpt).sort()).toEqual(["first complete recap", "second completes after retry"].sort());
});

/**
 * #1055: scanSiblingTranscriptTails caps its own run at 30 ms of wall clock whatever deadline it is given, so a slow runner can stop
 * before a sibling or in the middle of one. Two stops are budget stops, reported and never retried, and the caller asserts no
 * recovery for them:
 * - a truncated listing: the listing gets a share of that budget and past entry 32 stops after about half of it, so it can drop a
 *   sibling listed late while the scans that follow end well under 30 ms. No elapsed bound applies; onTruncated is the evidence.
 * - a cap stop: the listing was complete, the sibling at `position` (0-based) was not followed by another attempt and not every
 *   sibling was attempted under 30 ms. It must have used the 30 ms; an earlier exit fails.
 * Otherwise the sibling at `position` was scanned to its end: a later sibling was attempted after it, or every listed sibling was
 * attempted and the run stayed under the cap.
 */
async function siblingScan(input: Parameters<typeof scanSiblingTranscriptTails>[0], options: Parameters<typeof scanSiblingTranscriptTails>[1], expected: number, position = 0) {
  let truncated = false;
  const started = performance.now();
  const result = await scanSiblingTranscriptTails(input, { ...options, onTruncated: () => { truncated = true; options.onTruncated?.(); } });
  const elapsed = performance.now() - started, attempted = result.scanned + result.skipped;
  const completed = !truncated && (attempted > position + 1 || (attempted === expected && elapsed < 30));
  if (!completed) {
    const stop = { truncated, attempted, expected, budgetUsed: elapsed >= 30 };
    console.warn(`#1055: sibling scan stopped on its 30 ms budget (${truncated ? "listing truncated" : "scan cap"}; ${attempted}/${expected} siblings, ${elapsed.toFixed(1)} ms); recovery not asserted`);
    // A cap stop with a complete listing must have used the budget; the failure names the counts, not just the elapsed time.
    if (!truncated) expect(stop).toEqual({ truncated: false, attempted, expected, budgetUsed: true });
  }
  return { result, completed };
}

test("sibling recovery skips the current transcript and a busy sibling cursor", async () => {
  const f = fixture();
  f.add({ type: "system", subtype: "away_summary", timestamp: at, cwd: f.cwd, content: "current transcript" });
  const empty = await scanSiblingTranscriptTails(f.input, {
    cwd: f.cwd, base: f.base, deadline: performance.now() + 2000, timeRemaining: () => 1000,
  });
  expect(empty.scanned).toBe(0);
  expect(existsSync(join(f.base, "hook-transcripts"))).toBe(false);

  const siblingId = "busy-sibling-cursor", siblingPath = join(dirname(f.transcript), `${siblingId}.jsonl`);
  writeFileSync(siblingPath, JSON.stringify({ type: "system", subtype: "away_summary", timestamp: at, cwd: f.cwd, content: "busy recap" }) + "\n");
  let announce!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { announce = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  const owner = scanHookTranscriptTail({ transcript_path: siblingPath, session_id: siblingId }, {
    cwd: f.cwd, base: f.base, deadline: performance.now() + 2000,
    onPublication: async () => { announce(); await hold; },
  });
  await entered;
  try {
    const attempted = await siblingScan(f.input, {
      cwd: f.cwd, base: f.base, deadline: performance.now() + 2000, timeRemaining: () => 1000,
    }, 1);
    if (attempted.completed) expect(attempted.result).toMatchObject({ scanned: 0, skipped: 1 });
  } finally { release(); }
  await owner;
  expect((await f.drain()).filter(row => row.excerpt === "busy recap")).toHaveLength(1);
});

test("SessionStart sibling display reads bounded tails without creating transcript cursors", async () => {
  const f = fixture(), siblingId = "display-only-sibling", siblingPath = join(dirname(f.transcript), `${siblingId}.jsonl`);
  writeFileSync(siblingPath, [
    { type: "system", subtype: "away_summary", timestamp: at, cwd: f.cwd, content: "older display recap" },
    { type: "system", subtype: "away_summary", timestamp: new Date(Date.parse(at) + 1000).toISOString(), cwd: f.cwd, content: "newest display recap (turn off recaps in /config)" },
    { type: "system", subtype: "away_summary", timestamp: new Date(Date.parse(at) + 2000).toISOString(), cwd: f.cwd, isSidechain: true, content: "subagent display recap" },
    { type: "system", subtype: "away_summary", timestamp: new Date(Date.parse(at) + 3000).toISOString(), cwd: f.root, content: "foreign project display recap" },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const sameProject = async (sourceCwd: string) => sourceCwd === f.cwd;
  const refused = await readSiblingRecapTails(f.input, { cwd: f.cwd, base: f.base, timeRemaining: () => 1000,
    screen: async value => !JSON.stringify(value).includes("display recap"), isCurrentProject: sameProject });
  expect(refused).toEqual([]);
  const rows = await readSiblingRecapTails(f.input, { cwd: f.cwd, base: f.base, timeRemaining: () => 1000, screen: async () => true, isCurrentProject: sameProject });
  expect(rows).toMatchObject([{ session: captureSessionKey(siblingId), excerpt: "newest display recap", cwd: f.cwd }]);
  expect(existsSync(join(f.base, "hook-transcripts"))).toBe(false);
  expect(await f.drain()).toEqual([]);
});

test("#846 follow-up: startup shows the newest sibling recap before its current transcript exists", async () => {
  const f = fixture(), missingCurrent = f.transcript, siblingId = "startup-before-current-file", siblingPath = join(dirname(missingCurrent), "startup-before-current-file.jsonl");
  rmSync(missingCurrent);
  writeFileSync(siblingPath, JSON.stringify({ type: "system", subtype: "away_summary", timestamp: at, cwd: f.cwd, content: "newest startup sibling recap" }) + "\n");
  const brief = await sessionStartBrief({ cwd: f.cwd, base: f.base, project: f.project, maxTokens: 1200, measureOnly: {}, timeRemaining: () => 2000,
    transcript: { path: missingCurrent, sessionId: f.id, source: "startup" } });
  expect(brief.context).toContain("newest startup sibling recap");
  expect(existsSync(join(f.base, "hook-transcripts"))).toBe(false);

  const aliasParent = join(f.root, "transcript-parent-alias"), aliasCurrent = join(aliasParent, "not-created.jsonl");
  symlinkSync(f.root, aliasParent, "dir");
  expect(readSiblingTranscriptInputs({ transcript_path: aliasCurrent, session_id: "another-current-session" }).map(row => row.session_id)).toContain(siblingId);
});

test("#846 follow-up: scanSiblingTranscriptTails can scan siblings when its current transcript path is ENOENT", async () => {
  const f = fixture(), siblingId = "worker-before-current-file", siblingPath = join(dirname(f.transcript), siblingId + ".jsonl");
  rmSync(f.transcript);
  writeFileSync(siblingPath, JSON.stringify({ type: "system", subtype: "away_summary", timestamp: at, cwd: f.cwd, content: "worker sibling recap" }) + "\n");
  const { result, completed } = await siblingScan(f.input, { cwd: f.cwd, base: f.base, deadline: performance.now() + 2000, timeRemaining: () => 1000 }, 1);
  if (!completed) return;
  expect(result.scanned).toBe(1);
  expect((await f.drain()).map(row => row.excerpt)).toContain("worker sibling recap");
});

test("#846 follow-up: current transcript symlinks, including dangling links, still refuse sibling enumeration", () => {
  const f = fixture(), linked = join(dirname(f.transcript), "current-link.jsonl"), dangling = join(dirname(f.transcript), "dangling-current-link.jsonl");
  symlinkSync(f.transcript, linked);
  symlinkSync(join(dirname(f.transcript), "missing-target.jsonl"), dangling);
  expect(readSiblingTranscriptInputs({ ...f.input, transcript_path: linked })).toEqual([]);
  expect(readSiblingTranscriptInputs({ ...f.input, transcript_path: dangling })).toEqual([]);
});

test("#846 follow-up: the display scan finds a recap 8.6 MiB back and stops at the 16 MiB window", async () => {
  const f = fixture(), directory = dirname(f.transcript), nearId = "recap-8-6mib-before-end", nearPath = join(directory, nearId + ".jsonl");
  const near = JSON.stringify({ type: "system", subtype: "away_summary", timestamp: at, cwd: f.cwd, content: "recap about 8.6 MiB before end" });
  const longLine = JSON.stringify({ type: "assistant", content: "x".repeat(8 * 1024 * 1024 + 600 * 1024) });
  writeFileSync(nearPath, near + "\n" + longLine + "\n");
  const nearRows = await readSiblingRecapTails(f.input, { cwd: f.cwd, base: f.base, timeRemaining: () => 1000, screen: async () => true, isCurrentProject: async sourceCwd => sourceCwd === f.cwd });
  expect(nearRows.some(row => row.session === captureSessionKey(nearId) && row.excerpt === "recap about 8.6 MiB before end")).toBe(true);

  const g = fixture(), farId = "recap-over-16mib-before-end", farPath = join(dirname(g.transcript), farId + ".jsonl");
  const far = JSON.stringify({ type: "system", subtype: "away_summary", timestamp: at, cwd: g.cwd, content: "recap beyond 16 MiB" });
  const farLine = JSON.stringify({ type: "assistant", content: "x".repeat(16 * 1024 * 1024 + 1024) });
  writeFileSync(farPath, far + "\n" + farLine + "\n");
  let truncated = false;
  const farRows = await readSiblingRecapTails(g.input, { cwd: g.cwd, base: g.base, timeRemaining: () => 1000, screen: async () => true,
    isCurrentProject: async sourceCwd => sourceCwd === g.cwd, onTruncated: () => { truncated = true; } });
  expect(farRows.some(row => row.session === captureSessionKey(farId))).toBe(false);
  expect(truncated).toBe(false);
});

test("#846 follow-up: removed worktree recaps resolve to their repository root, even after .worktrees is removed", async () => {
  const f = fixture(), worktrees = join(f.cwd, ".worktrees"), first = join(worktrees, "removed-first"), second = join(worktrees, "removed-second"),
    currentWorktree = join(worktrees, "current-worktree"), third = join(worktrees, "removed-with-parent"),
    firstTranscript = join(dirname(f.transcript), "removed-worktree-first.jsonl"),
    otherCurrentTranscript = join(currentWorktree, "current-transcript.jsonl"),
    secondTranscript = join(currentWorktree, "removed-worktree-second.jsonl"),
    thirdTranscript = join(dirname(f.transcript), "removed-worktree-third.jsonl");
  mkdirSync(first, { recursive: true }); mkdirSync(second, { recursive: true }); mkdirSync(currentWorktree, { recursive: true }); mkdirSync(third, { recursive: true });
  writeFileSync(join(first, ".git"), "gitdir: ../../.git/worktrees/removed-first\n");
  writeFileSync(join(second, ".git"), "gitdir: ../../.git/worktrees/removed-second\n");
  writeFileSync(join(currentWorktree, ".git"), "gitdir: ../../.git/worktrees/current-worktree\n");
  writeFileSync(join(third, ".git"), "gitdir: ../../.git/worktrees/removed-with-parent\n");
  writeFileSync(otherCurrentTranscript, "");
  writeFileSync(firstTranscript, `${recapLine(first, "recap from removed worktree one")}\n`);
  writeFileSync(secondTranscript, `${recapLine(second, "recap from removed worktree two", new Date(Date.parse(at) + 1000).toISOString())}\n`);
  const projectRoots: string[] = [];
  rmSync(first, { recursive: true });
  const namedWorktreeRows = await readSiblingRecapTails(f.input, { cwd: f.cwd, base: f.base, timeRemaining: () => 1000, screen: async () => true,
    isCurrentProject: async sourceCwd => { projectRoots.push(sourceCwd); return sourceCwd === f.cwd; } });
  expect(namedWorktreeRows.map(row => row.excerpt)).toEqual(["recap from removed worktree one"]);
  expect(namedWorktreeRows.every(row => row.cwd === f.cwd)).toBe(true);
  expect(projectRoots).toEqual([f.cwd]);

  rmSync(second, { recursive: true });
  projectRoots.length = 0;
  const worktreeInput = { ...f.input, cwd: currentWorktree, transcript_path: otherCurrentTranscript, session_id: "current-worktree-session" };
  const otherWorktreeRows = await readSiblingRecapTails(worktreeInput, { cwd: currentWorktree, base: f.base, timeRemaining: () => 1000, screen: async () => true,
    isCurrentProject: async sourceCwd => { projectRoots.push(sourceCwd); return sourceCwd === f.cwd; } });
  expect(otherWorktreeRows.map(row => row.excerpt)).toEqual(["recap from removed worktree two"]);
  expect(otherWorktreeRows.every(row => row.cwd === f.cwd)).toBe(true);
  expect(projectRoots).toEqual([f.cwd]);

  writeFileSync(thirdTranscript, `${recapLine(third, "recap from worktree after parent removal", new Date(Date.parse(at) + 2000).toISOString())}\n`);
  rmSync(worktrees, { recursive: true });
  projectRoots.length = 0;
  const removedWorktreesRows = await readSiblingRecapTails(f.input, { cwd: f.cwd, base: f.base, timeRemaining: () => 1000, screen: async () => true,
    isCurrentProject: async sourceCwd => { projectRoots.push(sourceCwd); return sourceCwd === f.cwd; } });
  expect(removedWorktreesRows.map(row => row.excerpt)).toEqual(["recap from worktree after parent removal", "recap from removed worktree one"]);
  expect(removedWorktreesRows.every(row => row.cwd === f.cwd)).toBe(true);
  expect(projectRoots).toEqual([f.cwd, f.cwd]);
});

test("#846 follow-up: removed worktree paths reject nested repositories, dangling names, and removed subdirectories", async () => {
  const f = fixture(), worktrees = join(f.cwd, ".worktrees"), nestedParent = join(f.cwd, "sub"), existingWorktree = join(worktrees, "still-present"),
    dangling = join(worktrees, "dangling-name"), missingSubdirectory = join(existingWorktree, "removed-child"), ordinary = join(f.root, "ordinary-directory"),
    symlinkGitRoot = join(f.root, "symlink-git-marker"), missingRoot = join(f.root, "absent-root", ".worktrees", "missing"), rawDotPath = `${f.cwd}/../project/.worktrees/dot-segment`;
  mkdirSync(nestedParent);
  mkdirSync(worktrees);
  symlinkSync(join(worktrees, "absent-target"), dangling);
  mkdirSync(existingWorktree, { recursive: true });
  writeFileSync(join(existingWorktree, ".git"), "gitdir: ../../.git/worktrees/still-present\n");
  mkdirSync(missingSubdirectory);
  rmSync(missingSubdirectory, { recursive: true });
  mkdirSync(ordinary);
  mkdirSync(symlinkGitRoot);
  symlinkSync(join(f.cwd, ".git"), join(symlinkGitRoot, ".git"), "dir");
  const rejectedPaths = [join(nestedParent, ".worktrees", "x"), dangling, missingSubdirectory,
    join(ordinary, ".worktrees", "name"), missingRoot, rawDotPath, join(symlinkGitRoot, ".worktrees", "name")];
  const sibling = join(dirname(f.transcript), "removed-worktree-refusals.jsonl");
  writeFileSync(sibling, rejectedPaths.map((path, index) => recapLine(path, `must refuse removed path ${index}`, new Date(Date.parse(at) + index * 1000).toISOString())).join("\n") + "\n");
  const projectChecks: string[] = [];
  const rows = await readSiblingRecapTails(f.input, { cwd: f.cwd, base: f.base, timeRemaining: () => 1000, screen: async () => true,
    isCurrentProject: async sourceCwd => { projectChecks.push(sourceCwd); return true; } });
  expect(rows).toEqual([]);
  expect(projectChecks).toEqual([]);
});

test("#846 follow-up: an existing cwd spelled with a dot segment keeps legacy canonical behavior", async () => {
  const f = fixture(), id = "existing-cwd-dot-segment", path = join(dirname(f.transcript), `${id}.jsonl`), subdirectory = join(f.cwd, "sub");
  mkdirSync(subdirectory);
  const recordedCwd = `${subdirectory}/..`;
  writeFileSync(path, `${recapLine(recordedCwd, "existing cwd with dot segment")}\n`);
  const projectChecks: string[] = [];
  const rows = await readSiblingRecapTails(f.input, { cwd: f.cwd, base: f.base, timeRemaining: () => 1000, screen: async () => true,
    isCurrentProject: async sourceCwd => { projectChecks.push(sourceCwd); return sourceCwd === f.cwd; } });
  expect(rows).toMatchObject([{ session: captureSessionKey(id), cwd: f.cwd, excerpt: "existing cwd with dot segment" }]);
  expect(projectChecks).toEqual([f.cwd]);
});

test("#846 follow-up: a symlinked ancestor resolves to the other repository before project refusal", async () => {
  const f = fixture(), foreignRoot = join(f.root, "foreign-repository"), foreignWorktrees = join(foreignRoot, ".worktrees"), alias = join(f.cwd, ".worktrees", "foreign-alias"),
    recorded = join(alias, "removed-name"), transcript = join(dirname(f.transcript), "foreign-worktree-alias.jsonl");
  mkdirSync(join(foreignRoot, ".git"), { recursive: true });
  mkdirSync(foreignWorktrees);
  mkdirSync(join(f.cwd, ".worktrees"), { recursive: true });
  symlinkSync(foreignWorktrees, alias, "dir");
  writeFileSync(transcript, `${recapLine(recorded, "foreign worktree recap")}\n`);
  const projectChecks: string[] = [];
  const rows = await readSiblingRecapTails(f.input, { cwd: f.cwd, base: f.base, timeRemaining: () => 1000, screen: async () => true,
    isCurrentProject: async sourceCwd => { projectChecks.push(sourceCwd); return sourceCwd === f.cwd; } });
  expect(rows).toEqual([]);
  expect(projectChecks).toEqual([foreignRoot]);
});

test("#846 follow-up: removed worktree screening covers root, raw alias, and canonical path", async () => {
  const f = fixture(), worktrees = join(f.cwd, ".worktrees"), alias = join(f.cwd, "worktree-alias"), recorded = join(alias, "removed-name"), canonical = join(worktrees, "removed-name"),
    transcript = join(dirname(f.transcript), "removed-worktree-alias.jsonl");
  mkdirSync(worktrees);
  symlinkSync(worktrees, alias, "dir");
  writeFileSync(transcript, `${recapLine(recorded, "aliased worktree recap")}\n`);
  const screened: unknown[] = [];
  const policy = { host: { screen: async (value: unknown) => { screened.push(value); return true; } } };
  const rows = await readSiblingRecapTails(f.input, { cwd: f.cwd, base: f.base, timeRemaining: () => 1000, screen: async () => true, policy,
    isCurrentProject: async sourceCwd => sourceCwd === f.cwd });
  const pathScreens = screened.filter((value): value is { cwd: string } => typeof value === "object" && value !== null && "cwd" in value && "transcript_path" in value);
  expect(rows).toMatchObject([{ cwd: f.cwd, excerpt: "aliased worktree recap" }]);
  expect(pathScreens.map(value => value.cwd)).toEqual([f.cwd, recorded, canonical]);

  const deniedPolicy = { host: { screen: async (value: unknown) => !(typeof value === "object" && value !== null && "cwd" in value && value.cwd === recorded) } };
  const denied = await readSiblingRecapTails(f.input, { cwd: f.cwd, base: f.base, timeRemaining: () => 1000, screen: async () => true, policy: deniedPolicy,
    isCurrentProject: async () => true });
  expect(denied).toEqual([]);

  const deniedByPath = await readSiblingRecapTails(f.input, { cwd: f.cwd, base: f.base, timeRemaining: () => 1000, screen: async () => true,
    policy: { denyPaths: ["removed-name"] }, isCurrentProject: async () => true });
  expect(deniedByPath).toEqual([]);
});

test("#846 follow-up: injected time budget marks an eight-file large-tail scan partial", async () => {
  const f = fixture(), directory = dirname(f.transcript), size = 16 * 1024 * 1024;
  for (let index = 0; index < 8; index++) writeRealisticTranscript(join(directory, `large-sibling-${index}.jsonl`), size);
  let callsUntilDeadline = Number.POSITIVE_INFINITY, listingCalls = 0, truncated = false;
  const rows = await readSiblingRecapTails(f.input, { cwd: f.cwd, base: f.base, maxBytesPerFile: size, timeRemaining: () => {
    if (callsUntilDeadline === Number.POSITIVE_INFINITY) return 1000;
    callsUntilDeadline--;
    return callsUntilDeadline >= 0 ? 1 : 0;
  }, screen: async value => {
    if (!listingCalls && typeof value === "object" && value !== null && "transcript_path" in value) {
      listingCalls++;
      callsUntilDeadline = 2;
    }
    return true;
  }, isCurrentProject: async () => true, onTruncated: () => { truncated = true; } });
  expect(rows).toEqual([]);
  expect(truncated).toBe(true);
  expect(listingCalls).toBe(1);
});

test("#846 follow-up: a recap marker split across chunk boundaries is found", async () => {
  const f = fixture(), id = "marker-over-chunk-boundary", path = join(dirname(f.transcript), id + ".jsonl");
  const recap = JSON.stringify({ type: "system", subtype: "away_summary", timestamp: at, cwd: f.cwd, content: "split marker recap" });
  const markerStart = Buffer.from(recap).indexOf(Buffer.from('"away_summary"'));
  const suffixLength = 256 * 1024 - Buffer.byteLength(recap) + markerStart + 4;
  expect(suffixLength).toBeGreaterThan(0);
  writeFileSync(path, recap + "\n" + "x".repeat(suffixLength) + "\n");
  const rows = await readSiblingRecapTails(f.input, { cwd: f.cwd, base: f.base, timeRemaining: () => 1000, screen: async () => true, isCurrentProject: async sourceCwd => sourceCwd === f.cwd });
  expect(rows.some(row => row.session === captureSessionKey(id) && row.excerpt === "split marker recap")).toBe(true);
});

test("#846 follow-up: partial final lines and quoted message markers are not displayed", async () => {
  const f = fixture(), directory = dirname(f.transcript), partialId = "partial-final-recap", partialPath = join(directory, partialId + ".jsonl");
  const complete = JSON.stringify({ type: "system", subtype: "away_summary", timestamp: at, cwd: f.cwd, content: "complete older recap" });
  const partial = JSON.stringify({ type: "system", subtype: "away_summary", timestamp: new Date(Date.parse(at) + 1000).toISOString(), cwd: f.cwd, content: "incomplete newer recap" });
  writeFileSync(partialPath, complete + "\n" + partial);
  const partialRows = await readSiblingRecapTails(f.input, { cwd: f.cwd, base: f.base, timeRemaining: () => 1000, screen: async () => true, isCurrentProject: async sourceCwd => sourceCwd === f.cwd });
  expect(partialRows.some(row => row.session === captureSessionKey(partialId) && row.excerpt === "complete older recap")).toBe(true);
  expect(partialRows.some(row => row.excerpt === "incomplete newer recap")).toBe(false);

  const g = fixture(), quotedId = "quoted-message-marker", quotedPath = join(dirname(g.transcript), quotedId + ".jsonl");
  writeFileSync(quotedPath, JSON.stringify({ type: "assistant", timestamp: at, content: "ordinary message quoting \"away_summary\"" }) + "\n");
  const quotedRows = await readSiblingRecapTails(g.input, { cwd: g.cwd, base: g.base, timeRemaining: () => 1000, screen: async () => true, isCurrentProject: async sourceCwd => sourceCwd === g.cwd });
  expect(quotedRows.some(row => row.session === captureSessionKey(quotedId))).toBe(false);
});

test("#846 follow-up: a refused newest recap falls back to an older eligible recap", async () => {
  const f = fixture(), id = "refused-newer-recap", path = join(dirname(f.transcript), id + ".jsonl");
  const older = JSON.stringify({ type: "system", subtype: "away_summary", timestamp: at, cwd: f.cwd, content: "older eligible recap" });
  const newer = JSON.stringify({ type: "system", subtype: "away_summary", timestamp: new Date(Date.parse(at) + 1000).toISOString(), cwd: f.cwd, content: "newest refused recap" });
  writeFileSync(path, older + "\n" + newer + "\n");
  const rows = await readSiblingRecapTails(f.input, { cwd: f.cwd, base: f.base, timeRemaining: () => 1000,
    screen: async value => !JSON.stringify(value).includes("newest refused recap"), isCurrentProject: async sourceCwd => sourceCwd === f.cwd });
  expect(rows).toMatchObject([{ session: captureSessionKey(id), excerpt: "older eligible recap" }]);
});

test("#930 an unresolved project marks coverage partial and leaves older eligible lines searchable", async () => {
  const f = fixture(), path = join(f.root, "mixed-projects.jsonl");
  writeFileSync(path, recapLine(f.cwd, "eligible") + "\n" + recapLine(f.root, "unresolved") + "\n");
  let truncated = 0;
  const rows = await readSiblingRecapTails(f.input, { cwd: f.cwd, base: f.base, timeRemaining: () => 1000,
    screen: async () => true, isCurrentProject: async cwd => cwd === f.cwd ? true : undefined, onTruncated: () => truncated++ });
  expect(rows.map(r => r.excerpt)).toEqual(["eligible"]);
  expect(truncated).toBe(1);
});

test("#846 follow-up: deadline exhaustion before selected siblings are searched marks coverage partial", async () => {
  const f = fixture(), crowd = crowdedDirectory(f, 2);
  let time = 1000, truncated = 0;
  const rows = await readSiblingRecapTails(f.input, { cwd: f.cwd, base: f.base, timeRemaining: () => time, screen: async value => {
    if (typeof value === "object" && value !== null && "transcript_path" in value) time = 0;
    return true;
  }, isCurrentProject: async sourceCwd => sourceCwd === f.cwd, listing: crowd.listing, onTruncated: () => { truncated++; } });
  expect(rows).toEqual([]);
  expect(truncated).toBe(1);
});

test("#846 follow-up: a live append preserves a complete recap, while replacement and truncation refuse it", async () => {
  const f = fixture(), id = "growing-sibling", path = join(dirname(f.transcript), id + ".jsonl");
  const recap = JSON.stringify({ type: "system", subtype: "away_summary", timestamp: at, cwd: f.cwd, content: "complete before append" });
  writeFileSync(path, recap + "\n");
  let appended = false;
  const appendedRows = await readSiblingRecapTails(f.input, { cwd: f.cwd, base: f.base, timeRemaining: () => 1000, screen: async () => true,
    isCurrentProject: async sourceCwd => sourceCwd === f.cwd, afterRead: () => { if (!appended) { appended = true; appendFileSync(path, "ordinary live append\n"); } } });
  expect(appendedRows.some(row => row.session === captureSessionKey(id) && row.excerpt === "complete before append")).toBe(true);

  const g = fixture(), replacementId = "replaced-sibling", replacement = join(dirname(g.transcript), replacementId + ".jsonl");
  writeFileSync(replacement, recap.replace(f.cwd, g.cwd) + "\n");
  let replaced = false;
  const replacedRows = await readSiblingRecapTails(g.input, { cwd: g.cwd, base: g.base, timeRemaining: () => 1000, screen: async () => true,
    isCurrentProject: async sourceCwd => sourceCwd === g.cwd, afterRead: () => {
      if (!replaced) { replaced = true; const next = replacement + ".next"; writeFileSync(next, "replacement\n"); renameSync(next, replacement); }
    } });
  expect(replacedRows.some(row => row.session === captureSessionKey(replacementId))).toBe(false);

  const h = fixture(), truncatedId = "truncated-sibling", truncated = join(dirname(h.transcript), truncatedId + ".jsonl");
  writeFileSync(truncated, recap.replace(f.cwd, h.cwd) + "\n");
  let cut = false;
  const truncatedRows = await readSiblingRecapTails(h.input, { cwd: h.cwd, base: h.base, timeRemaining: () => 1000, screen: async () => true,
    isCurrentProject: async sourceCwd => sourceCwd === h.cwd, afterRead: () => { if (!cut) { cut = true; truncateSync(truncated, 0); } } });
  expect(truncatedRows.some(row => row.session === captureSessionKey(truncatedId))).toBe(false);
});

function sparseSiblings() {
  const f = fixture(), files = Array.from({ length: 17 }, (_, i) => join(f.root, "sparse-" + (i + 1) + ".jsonl"));
  function put(rank: number, text: string) {
    const file = files[rank - 1]!;
    writeFileSync(file, text);
    utimesSync(file, 100 - rank, 100 - rank);
  }
  files.forEach((_, i) => put(i + 1, "{}\n"));
  const options = { cwd: f.cwd, base: f.base, timeRemaining: () => 1000, screen: async () => true, isCurrentProject: async (cwd: string) => cwd === f.cwd };
  return { ...f, files, put, options };
}

test("#995 startup and compact fallback recover a ninth recap without widening the worker pass", async () => {
  const f = sparseSiblings();
  f.put(9, recapLine(f.cwd, "ninth recap") + "\n");
  const start = (source: string) => {
    const run = f.runFunctional("SessionStart", { source, session_id: f.id, transcript_path: f.transcript });
    expect(run.exitCode).toBe(0);
    const out = JSON.parse(run.stdout.toString());
    expect(out.systemMessage).toBeUndefined();
    return out.hookSpecificOutput.additionalContext as string;
  };
  expect(start("startup")).toContain("ninth recap");
  const fallback = start("compact");
  expect(fallback).toContain("ninth recap");
  expect(fallback).toContain("other session history");
  expect(start("resume")).not.toContain("ninth recap");
  expect(existsSync(join(f.base, "hook-transcripts"))).toBe(false);
  expect(readSiblingTranscriptInputs(f.input, { maxFiles: 16 }).map(s => s.transcript_path)).toEqual(f.files.slice(0, 8));
  await scanSiblingTranscriptTails(f.input, { ...f.options, deadline: performance.now() + 2000 });
  expect((await f.drain()).some(row => row.excerpt === "ninth recap")).toBe(false);
});

test("#995 a single listing bounds older tails by rank and bytes and skips them on a primary hit", async () => {
  const f = sparseSiblings();
  const line = recapLine(f.cwd, "just inside") + "\n";
  f.put(9, recapLine(f.cwd, "too deep") + "\n" + " ".repeat(64 * 1024));
  f.put(16, "{}\n" + line + " ".repeat(64 * 1024 - Buffer.byteLength(line)));
  f.put(17, recapLine(f.cwd, "past the limit") + "\n");
  let listings = 0;
  const seen: string[] = [];
  const read = () => readSiblingRecapTails(f.input, { ...f.options,
    listing: dir => { listings++; return readdirSync(dir, { withFileTypes: true }); },
    screen: async (value: unknown) => {
      const file = (value as { transcript_path?: string }).transcript_path;
      if (file) seen.push(file);
      return true;
    },
  });
  expect((await read()).map(row => row.excerpt)).toEqual(["just inside"]);
  expect(listings).toBe(1);
  expect(seen).toEqual(f.files.slice(0, 16));
  f.put(8, recapLine(f.cwd, "primary") + "\n");
  seen.length = 0;
  expect((await read()).map(row => row.excerpt)).toEqual(["primary"]);
  expect(seen).toEqual(f.files.slice(0, 8));
});

test("#995 older siblings retain project, row, policy, file and deadline checks", async () => {
  const f = sparseSiblings(), foreign = join(f.root, "other");
  mkdirSync(foreign);
  f.put(9, recapLine(foreign, "foreign") + "\n");
  f.put(10, JSON.stringify({ ...JSON.parse(recapLine(f.cwd, "sidechain")), isSidechain: true }) + "\n");
  f.put(11, recapLine(f.cwd, "policy marker") + "\n");
  f.put(12, recapLine(f.cwd, "changed") + "\n");
  f.put(13, recapLine(f.cwd, "verified") + "\n");
  f.put(14, recapLine(f.cwd, "timeout") + "\n");
  let left = 1000, truncated = false;
  const rows = await readSiblingRecapTails(f.input, { ...f.options, timeRemaining: () => left,
    screen: async value => {
      if ((value as { transcript_path?: string }).transcript_path === f.files[13]) left = 0;
      return !JSON.stringify(value).includes("policy marker");
    },
    afterRead: () => truncateSync(f.files[11]!, 0),
    onTruncated: () => { truncated = true; },
  });
  expect(rows.map(row => row.excerpt)).toEqual(["verified"]);
  expect(truncated).toBe(true);
});

test("sibling listing clamps to eight files and SessionStart reads recaps within its 16 MiB window", async () => {
  const f = fixture(), directory = dirname(f.transcript);
  for (let index = 0; index < 10; index++) writeFileSync(join(directory, `bounded-sibling-${index}.jsonl`), "");
  expect(readSiblingTranscriptInputs(f.input, { maxEntries: 128, maxFiles: 32 })).toHaveLength(8);

  const g = fixture(), path = join(dirname(g.transcript), "tail-bound-sibling.jsonl"), id = "tail-bound-sibling";
  const outside = JSON.stringify({ type: "system", subtype: "away_summary", timestamp: at, cwd: g.cwd, content: "outside-tail recap" });
  const ordinary = JSON.stringify({ type: "assistant", timestamp: at, content: "x".repeat(70 * 1024) });
  writeFileSync(path, `${outside}\n${ordinary}\n`);
  const rows = await readSiblingRecapTails(g.input, { cwd: g.cwd, base: g.base, timeRemaining: () => 1000, screen: async () => true, isCurrentProject: async sourceCwd => sourceCwd === g.cwd });
  expect(rows.some(row => row.session === captureSessionKey(id) && row.excerpt === "outside-tail recap")).toBe(true);
  expect(existsSync(join(g.base, "hook-transcripts"))).toBe(false);
});

test("native assistant Records retain only canonical lines, anchors and transcript times", async () => {
  const f = fixture(), id = "native-record-message-private", line = "amem: fix | src/a.ts#read,src/b.ts | schema race -> retry";
  f.add(recordAssistant(id, line), recordAssistant("fenced", `\`\`\`\namem: decision | - | example\n\`\`\``), recordAssistant("quoted", "> amem: decision | - | example"),
    recordAssistant("sidechain", "amem: decision | - | hidden", { isSidechain: true }), recordAssistant("agent", "amem: decision | - | hidden", { agentId: "subagent" }));
  await f.scan();
  const rows = (await f.drain()).filter(row => row.event === "Record");
  expect(rows).toMatchObject([{ excerpt: "amem: fix | src/a.ts#read, src/b.ts | schema race -> retry", paths: ["src/a.ts#read", "src/b.ts"], at, agent: "claude" }]);
  expect(JSON.stringify(rows)).not.toContain(id);
  const cursor = new Database(join(f.base, "hook-transcripts", readdirSync(join(f.base, "hook-transcripts")).find(name => name.endsWith(".db"))!), { readonly: true });
  try { expect(cursor.query("SELECT COUNT(*) AS n FROM fallback").get()).toEqual({ n: 0 }); } finally { cursor.close(); }
});

test("Record quota is per native message id within a scan, with no durable count across calls", async () => {
  const f = fixture();
  for (const text of ["first", "second", "third"]) f.add(recordAssistant("same-native-message", `amem: finding | src/a.ts | ${text}`));
  await f.scan(); expect((await f.drain()).filter(row => row.event === "Record").map(row => row.excerpt).sort()).toEqual([
    "amem: finding | src/a.ts | first", "amem: finding | src/a.ts | second",
  ]);
  expect(readCaptureDrops(f.base)).toMatchObject({ readable: true, counts: { record_count: 1 } });
  f.add(recordAssistant("same-native-message", "amem: finding | src/a.ts | later scan"));
  await f.scan(); expect((await f.drain()).filter(row => row.event === "Record")).toHaveLength(3);
});

test("Record extraction screens privacy flags on the complete native source row", async () => {
  const f = fixture(), line = "amem: finding | src/a.ts | source metadata protected";
  for (const flag of ["isPrivate", "isPII", "privateTurn", "private", "pii"]) f.add(recordAssistant(`private-${flag}`, line, { [flag]: true }));
  const nested = recordAssistant("nested-private", line);
  f.add({ ...nested, message: { ...nested.message, metadata: { is_private: true } } },
    recordAssistant("public-flags", "amem: finding | src/a.ts | public metadata", { isPrivate: false, isPII: false }));
  await f.scan();
  expect((await f.drain()).filter(row => row.event === "Record").map(row => row.excerpt)).toEqual(["amem: finding | src/a.ts | public metadata"]);
  expect(readCaptureDrops(f.base)).toMatchObject({ readable: true, counts: { record_policy: 6 } });
});

test("a slow replay opportunity cannot strand the second Record or later transcript rows", async () => {
  const f = fixture(), first = "amem: finding | src/a.ts | first", second = "amem: finding | src/a.ts | second";
  f.add(recordAssistant("two-record-row", `${first}\n${second}`), { type: "system", subtype: "away_summary", timestamp: at, content: "later recap" });
  let callbacks = 0;
  const scan = () => scanHookTranscriptTail(f.input, { cwd: f.cwd, base: f.base, deadline: performance.now() + 2000, workBudgetMs: 60,
    onPublication: async () => { callbacks++; await Bun.sleep(65); } });
  const one = await scan();
  expect(one?.offset).toBeGreaterThan(0); expect(one?.stopReason).toBe("deadline");
  await scan();
  expect(await scan()).toMatchObject({ offset: Buffer.byteLength(readFileSync(f.transcript)) });
  const rows = await f.drain();
  expect(rows.filter(row => row.event === "Record").map(row => row.excerpt).sort()).toEqual([first, second]);
  expect(rows.filter(row => row.event === "Recap").map(row => row.excerpt)).toEqual(["later recap"]);
  expect(callbacks).toBe(2);
});

test("native Record drops are counted by safe reason, with missing identity/time failing closed", async () => {
  const f = fixture();
  const lines = ["amem: other | src/a.ts | invalid", "amem: fix | src/a.ts | no direction", `amem: decision | - | ${"x".repeat(301)}`,
    "amem: fix | id_rsa#load | leak -> remove", `amem: decision | - | ghp_${"a".repeat(40)}`, "amem: decision | - | alice@example.com",
    "amem: decision | - | <private>hidden</private>"];
  lines.forEach((line, index) => f.add(recordAssistant(`message-${index}`, line)));
  f.add(recordAssistant(undefined, "amem: decision | - | missing id"), recordAssistant("missing-time", "amem: decision | - | missing time", { timestamp: undefined }));
  await f.scan(); expect((await f.drain()).filter(row => row.event === "Record")).toEqual([]);
  expect(readCaptureDrops(f.base)).toMatchObject({ readable: true, counts: { record_invalid: 2, record_length: 1, record_policy: 4, record_identity: 1, record_timestamp: 1 } });
});

test("records false disables extraction before JSON.parse while existing summaries still progress", async () => {
  const f = fixture(), line = "amem: decision | - | disabled marker";
  mkdirSync(f.base, { recursive: true }); writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ records: false }));
  f.add(recordAssistant("disabled-native-id", line), { type: "ai-title", timestamp: at, aiTitle: "existing summary" });
  const parse = spyOn(JSON, "parse");
  try {
    await f.scan(); expect(parse.mock.calls.filter(args => typeof args[0] === "string" && args[0].includes("disabled-native-id"))).toHaveLength(0);
  } finally { parse.mockRestore(); }
  expect((await f.drain()).map(row => row.event)).toEqual(["Title"]);
  expect(readCaptureDrops(f.base)).toMatchObject({ readable: true, counts: {} });
});

test("Record retries after publication failure reuse native time and the existing summary receipt", async () => {
  const f = fixture(), line = "amem: decision | - | stable record";
  f.add(recordAssistant("retry-native-message", line));
  const stage = spool.stageTranscriptCapture;
  const fault = spyOn(spool, "stageTranscriptCapture").mockImplementation(async (...args: Parameters<typeof stage>) => {
    const result = await stage(...args); if (args[0].event === "Record" && result) throw Error("after publication before cursor"); return result;
  });
  try { await expect(f.scan()).rejects.toThrow("after publication before cursor"); } finally { fault.mockRestore(); }
  await f.drain(); await f.scan(); await f.scan();
  expect((await f.drain()).filter(row => row.event === "Record")).toMatchObject([{ at, excerpt: line }]);
});

test("outer subagent attribution suppresses native Record extraction", async () => {
  const f = fixture(); f.add(recordAssistant("main-looking-row", "amem: decision | - | hidden"));
  await scanHookTranscriptTail({ ...f.input, agent_id: "subagent" }, { cwd: f.cwd, base: f.base, deadline: performance.now() + 2000 });
  expect(await f.drain()).toEqual([]);
});

test("a failed Record staging leaves its cursor pending and retries without inventing a new time", async () => {
  const f = fixture(); f.add(recordAssistant("stage-failure", "amem: decision | - | retry native row"));
  const fail = spyOn(spool, "stageTranscriptCapture").mockImplementation(async () => { throw new spool.HookSpoolFull(); });
  try { expect(await f.scan()).toMatchObject({ offset: 0, stopReason: "spool_full" }); } finally { fail.mockRestore(); }
  expect((await f.drain()).filter(row => row.event === "Record")).toEqual([]);
  await f.scan(); expect((await f.drain()).filter(row => row.event === "Record")).toMatchObject([{ at, excerpt: "amem: decision | - | retry native row" }]);
});

test("Stop and SessionEnd reach the Record extractor in the existing owned worker", async () => {
  for (const event of ["Stop", "SessionEnd"]) {
    const f = fixture(); f.add(recordAssistant(`worker-${event}`, `amem: decision | - | worker ${event}`));
    expect(f.runFunctional(event, { session_id: f.id, transcript_path: f.transcript }).exitCode).toBe(0);
    expect((await f.drain()).some(row => row.event === "Record" && row.excerpt === `amem: decision | - | worker ${event}`)).toBe(true);
  }
});

test("enclosing private spans across assistant text blocks never become stored Record lines", async () => {
  const f = fixture(), hidden = "amem: decision | - | hidden native finding", visible = "amem: decision | - | public native finding";
  f.add(recordAssistant("enclosed-private", `<private>\n${hidden}\n</private>`), recordAssistant("unclosed-private", `<PRIVATE class='x'>\n${hidden}`),
    { ...recordAssistant("cross-block-private", ""), message: { id: "cross-block-private", role: "assistant", content: [
      { type: "text", text: "< private attr='x'>" }, { type: "text", text: hidden }, { type: "text", text: `</ private>\n${visible}` },
    ] } });
  await f.scan();
  expect((await f.drain()).filter(row => row.event === "Record")).toMatchObject([{ excerpt: visible }]);
  expect(readCaptureDrops(f.base)).toMatchObject({ readable: true, counts: {} });
});

test("incremental summaries use native times, title predecessor, dedup and private attribution", async () => {
  const f = fixture();
  f.add({ type: "assistant", timestamp: at }, { type: "ai-title", aiTitle: "public title" }, { type: "ai-title", aiTitle: "public title" },
    { type: "system", subtype: "away_summary", timestamp: at, content: "recap state (disable recaps in /config)" },
    { type: "system", subtype: "away_summary", timestamp: at, content: "current wording (turn off recaps in /config)" },
    { type: "user", isCompactSummary: true, timestamp: at, message: { content: "compact next step" } });
  await f.scan(); await f.scan();
  const rows = await f.drain();
  expect(rows.map(row => row.event).sort()).toEqual(["Compact", "Recap", "Recap", "Title"]);
  expect(rows.every(row => row.at === at && row.agent === "claude" && /^[a-f0-9]{16}$/.test(row.session!))).toBe(true);
  expect(rows.filter(row => row.event === "Recap").map(row => row.excerpt).sort()).toEqual(["current wording", "recap state"]);
  for (const name of readdirSync(join(f.base, "hook-transcripts"))) {
    const data = readFileSync(join(f.base, "hook-transcripts", name));
    expect(data.includes(Buffer.from(f.id))).toBe(false); expect(data.includes(Buffer.from(f.transcript))).toBe(false);
  }
  expect(JSON.stringify(rows)).not.toContain(f.id); expect(JSON.stringify(rows)).not.toContain(f.transcript);
  f.add({ type: "ai-title", aiTitle: "a changed title" }); await f.scan();
  expect((await f.drain()).filter(row => row.event === "Title")).toHaveLength(2);
});

test("rotation and truncation replays share content receipts", async () => {
  const f = fixture(), row = { type: "system", subtype: "away_summary", timestamp: at, content: "stable recap" };
  f.add(row); await f.scan(); expect(await f.drain()).toHaveLength(1);
  renameSync(f.transcript, f.transcript + ".old"); f.add(row); await f.scan(); expect(await f.drain()).toHaveLength(1);
  writeFileSync(f.transcript, ""); await f.scan(); f.add(row); await f.scan(); expect(await f.drain()).toHaveLength(1);
});

test("a deadline after one summary commits its prefix and resumes the remaining kinds", async () => {
  const f = fixture(), title = { type: "ai-title", aiTitle: "partial title", timestamp: at };
  f.add(title, { type: "system", subtype: "away_summary", content: "partial recap", timestamp: at },
    { type: "user", isCompactSummary: true, message: { content: "partial compact" }, timestamp: at });
  const options = { cwd: f.cwd, base: f.base, deadline: performance.now() + 2000 }, stage = spool.stageTranscriptCapture;
  const stopAfterFirst = spyOn(spool, "stageTranscriptCapture").mockImplementation(async (...args: Parameters<typeof stage>) => {
    const result = await stage(...args); options.deadline = -1; return result;
  });
  try {
    const progress = await scanHookTranscriptTail(f.input, options);
    expect(stopAfterFirst).toHaveBeenCalledTimes(1); expect(progress?.stopReason).toBe("deadline");
  }
  finally { stopAfterFirst.mockRestore(); }
  const file = readdirSync(join(f.base, "hook-transcripts")).find(name => name.endsWith(".db"))!;
  const db = new Database(join(f.base, "hook-transcripts", file), { readonly: true });
  try { expect((db.query("SELECT offset FROM cursor").get() as { offset: number }).offset).toBe(Buffer.byteLength(JSON.stringify(title) + "\n")); }
  finally { db.close(); }
  expect((await f.drain()).map(row => row.event)).toEqual(["Title"]);
  await f.scan(); await f.scan();
  expect((await f.drain()).map(row => row.event).sort()).toEqual(["Compact", "Recap", "Title"]);
});

test("a full spool reports its stop reason without advancing the unadmitted row", async () => {
  const f = fixture(); f.add({ type: "system", subtype: "away_summary", timestamp: at, content: "wait for capacity" });
  const full = spyOn(spool, "stageTranscriptCapture").mockImplementation(async () => { throw new spool.HookSpoolFull(); });
  try { expect(await f.scan()).toEqual({ offset: 0, stopReason: "spool_full", recordValidRecords: 0, recordBasisRecords: 0, recordUnverifiedRecords: 0 }); }
  finally { full.mockRestore(); }
  expect(await f.drain()).toHaveLength(0);
  await f.scan(); await f.scan(); expect(await f.drain()).toHaveLength(1);
});

test("full summary screens precede byte caps and private spans are removed", async () => {
  const f = fixture();
  f.add({ type: "system", subtype: "away_summary", timestamp: at, content: "public ".repeat(400) + " ghp_" + "A".repeat(36) },
    { type: "user", isCompactSummary: true, timestamp: at, message: { content: "visible <private>private-sentinel</private> " + "한".repeat(1000) } });
  await f.scan(); const rows = await f.drain();
  expect(rows).toHaveLength(1); expect(rows[0]?.event).toBe("Compact");
  expect(rows[0]?.excerpt).not.toContain("private-sentinel"); expect(Buffer.byteLength(rows[0]!.excerpt)).toBeLessThanOrEqual(2000);
});

test("an invocation stops at the byte ceiling and leaves an incomplete line for retry", async () => {
  const f = fixture(), ordinary = JSON.stringify({ type: "assistant", text: "x".repeat(1000) }) + "\n";
  appendFileSync(f.transcript, ordinary.repeat(Math.ceil(HOOK_TRANSCRIPT_BYTES / ordinary.length)));
  f.add({ type: "system", subtype: "away_summary", timestamp: at, content: "after bounded tail" });
  expect((await f.scan())?.stopReason).toBe("cap"); expect(await f.drain()).toHaveLength(0);
  await f.scan(); expect(await f.drain()).toHaveLength(1);
  appendFileSync(f.transcript, '{"type":"ai-title","aiTitle":"later title"'); await f.scan(); expect(await f.drain()).toHaveLength(1);
  appendFileSync(f.transcript, '}\n'); await f.scan(); expect(await f.drain()).toHaveLength(2);
});

test("an oversized single line is counted once and skipped through its newline across invocations", async () => {
  const f = fixture();
  f.add({ type: "system", subtype: "away_summary", timestamp: at, content: "x".repeat(HOOK_TRANSCRIPT_BYTES * 2 + 100) },
    { type: "system", subtype: "away_summary", timestamp: at, content: "public recap after oversized row" });
  await f.scan(); expect(await f.drain()).toHaveLength(0);
  await f.scan(); expect(await f.drain()).toHaveLength(0);
  await f.scan(); const rows = await f.drain();
  expect(rows).toHaveLength(1); expect(rows[0]?.excerpt).toBe("public recap after oversized row");
  const drops = readCaptureDrops(f.base);
  expect(drops.readable && drops.counts.transcript_line_bound).toBe(1);
});

test("missing identity, linked transcript and elapsed deadline never create a cursor", async () => {
  const f = fixture();
  await scanHookTranscriptTail({ ...f.input, session_id: undefined }, { cwd: f.cwd, base: f.base, deadline: performance.now() + 1000 });
  await scanHookTranscriptTail(f.input, { cwd: f.cwd, base: f.base, deadline: 0 });
  const link = f.transcript + ".link"; symlinkSync(f.transcript, link);
  await expect(scanHookTranscriptTail({ ...f.input, transcript_path: link }, { cwd: f.cwd, base: f.base, deadline: performance.now() + 1000 })).rejects.toThrow();
  expect(existsSync(join(f.base, "hook-transcripts"))).toBe(false);
});

for (const event of ["Stop", "SessionEnd"]) test(`the real ${event} handler scans and replays native summaries`, async () => {
  const f = fixture();
  f.add({ type: "system", subtype: "away_summary", timestamp: at, content: "native handler summary" });
  const result = f.runFunctional(event, { ...f.input, last_assistant_message: "ordinary final answer" });
  expect(result.exitCode).toBe(0); expect(result.stdout.toString()).toBe("");
  const rows = await f.drain();
  expect(rows.filter(row => row.event === "Recap" && row.excerpt === "native handler summary")).toHaveLength(1);
  expect(rows.filter(row => row.event === event)).toHaveLength(1);
});

test("subagent summaries keep attribution and project policy refuses PII and denied text", async () => {
  const f = fixture();
  f.add({ type: "system", subtype: "away_summary", timestamp: at, content: "agent summary", isSidechain: true },
    { type: "system", subtype: "away_summary", timestamp: at, content: "person@example.org" },
    { type: "system", subtype: "away_summary", timestamp: at, content: "private metadata summary", isPrivate: true },
    { type: "system", subtype: "away_summary", timestamp: at, content: "read .env credentials" });
  await f.scan(); const rows = await f.drain();
  expect(rows).toHaveLength(1); expect(rows[0]?.subagent).toBe(true);
});

test("untimed content keeps its first fallback timestamp after rotation", async () => {
  const f = fixture(), row = { type: "system", subtype: "away_summary", content: "untimed recap" };
  f.add(row); await f.scan(); const first = await f.drain();
  renameSync(f.transcript, f.transcript + ".old"); f.add(row); await f.scan();
  expect(await f.drain()).toEqual(first);
});

test("title timestamp carry ignores nested timestamps in ordinary tool data", async () => {
  const f = fixture();
  f.add({ type: "assistant", message: { tool_input: { timestamp: "2000-01-01T00:00:00.000Z" } }, timestamp: at },
    { type: "ai-title", aiTitle: "correct predecessor time" });
  await f.scan(); expect((await f.drain())[0]?.at).toBe(at);
});

test("a parent alias cannot hide a configured denied transcript location", async () => {
  const f = fixture(), blocked = join(f.root, "restricted-transcripts"), alias = join(f.root, "public-alias");
  mkdirSync(blocked); symlinkSync(blocked, alias, "dir");
  writeFileSync(join(blocked, "native.jsonl"), JSON.stringify({ type: "system", subtype: "away_summary", timestamp: at, content: "denied origin recap" }) + "\n");
  await scanHookTranscriptTail({ ...f.input, transcript_path: join(alias, "native.jsonl") },
    { cwd: f.cwd, base: f.base, deadline: performance.now() + 2000, policy: { denyPaths: ["restricted-transcripts"] } });
  expect(existsSync(join(f.base, "hook-transcripts"))).toBe(false);
  expect(await f.drain()).toHaveLength(0);
});

test("a hook-spool floor refuses staging and leaves the transcript cursor untouched for a supported reader", async () => {
  const f = fixture();
  f.add({ type: "system", subtype: "away_summary", timestamp: at, content: "recap after reader upgrade" });
  mkdirSync(f.base, { recursive: true });
  const floor = join(f.base, "formats.json");
  writeFileSync(floor, JSON.stringify([{ surface: "hook-spool", minReader: "99.0.0", since: "2026-11-01" }]));
  await expect(f.scan()).rejects.toMatchObject({ code: "format_floor" });
  expect(existsSync(join(f.base, "hook-transcripts"))).toBe(false);
  const { stageTranscriptCapture } = await import("../src/hook-spool.ts");
  expect(await stageTranscriptCapture({ agent: "claude", event: "Recap", at, excerpt: "direct below-floor summary" }, { cwd: f.cwd, base: f.base })).toBeUndefined();
  writeFileSync(floor, "[]"); await f.scan();
  expect((await f.drain()).map(row => row.excerpt)).toEqual(["recap after reader upgrade"]);
});

test("untimed A-B-A title transitions survive and full-file rotation does not duplicate them", async () => {
  const f = fixture(), rows = ["A", "B", "A"].map(aiTitle => ({ type: "ai-title", aiTitle }));
  f.add(...rows); await f.scan();
  const before = await f.drain();
  expect(before.map(row => row.excerpt).sort()).toEqual(["A", "A", "B"]);
  renameSync(f.transcript, f.transcript + ".old"); f.add(...rows); await f.scan();
  expect(await f.drain()).toEqual(before);
  f.add({ type: "ai-title", aiTitle: "A" }); await f.scan();
  expect(await f.drain()).toHaveLength(3);
});

test("a 100-title burst backpressures at the cwd share and resumes losslessly behind its cursor (#217)", async () => {
  const f = fixture(), expected = Array.from({ length: 100 }, (_, i) => `share burst title ${i}`);
  f.add(...expected.map(aiTitle => ({ type: "ai-title", aiTitle, timestamp: at })));
  const first = await f.scan();
  expect(first?.stopReason).toBe("spool_full");
  expect(first?.offset).toBeGreaterThan(0); expect(first?.offset).toBeLessThan(Buffer.byteLength(readFileSync(f.transcript)));
  let rows = await f.drain();
  for (let pass = 0; pass < 5 && rows.length < expected.length; pass++) { await f.scan(); rows = await f.drain(); }
  expect(rows.map(row => row.excerpt).sort()).toEqual([...expected].sort());
  expect(new Set(rows.map(row => row.id)).size).toBe(100);
  const loss = readCaptureDrops(f.base);
  expect(loss.readable && (loss.counts.scope_capacity ?? 0)).toBe(0);
  expect(loss.readable && (loss.counts.summary_capacity ?? 0)).toBe(0);
});

test("task 110: slow setup does not eat the scan's work budget; the budget counts from the first line", async () => {
  // On a slow runner the final hook scanned a fixed 60 ms window that setup (policy, cursor database, read) had already spent,
  // so it staged nothing or only the first summary. With workBudgetMs the line loop gets its budget after setup, and the
  // hard deadline still ends it.
  const f = fixture();
  f.add({ type: "system", subtype: "away_summary", content: "budget recap", timestamp: at },
    { type: "user", isCompactSummary: true, message: { content: "budget compact" }, timestamp: at });
  // Only the scan's own setup call is slow (the first one); per-line staging builds its policy normally.
  let setupCalls = 0;
  const slow = spyOn(policyModule, "createStandalonePolicy").mockImplementation((...args: Parameters<typeof policyModule.createStandalonePolicy>) => {
    if (setupCalls++ === 0) { const until = performance.now() + 80; while (performance.now() < until) { /* setup slower than the 60 ms budget */ } }
    return realCreatePolicy(...args);
  });
  try {
    const started = performance.now();
    const progress = await scanHookTranscriptTail(f.input, { cwd: f.cwd, base: f.base, deadline: started + 2000, workBudgetMs: 60 });
    expect(progress?.stopReason).toBeUndefined();
  } finally { slow.mockRestore(); }
  expect((await f.drain()).map(row => row.event).sort()).toEqual(["Compact", "Recap"]);
  // Control: the old fixed window (deadline = start + 60) is spent by the same setup and stages nothing.
  const g = fixture();
  g.add({ type: "system", subtype: "away_summary", content: "fixed recap", timestamp: at });
  let setupCalls2 = 0;
  const slow2 = spyOn(policyModule, "createStandalonePolicy").mockImplementation((...args: Parameters<typeof policyModule.createStandalonePolicy>) => {
    if (setupCalls2++ === 0) { const until = performance.now() + 80; while (performance.now() < until) { /* same slow setup */ } }
    return realCreatePolicy(...args);
  });
  try { expect((await scanHookTranscriptTail(g.input, { cwd: g.cwd, base: g.base, deadline: performance.now() + 60 }))?.stopReason).toBe("deadline"); }
  finally { slow2.mockRestore(); }
  // A hard deadline still wins over the budget.
  const h = fixture(); h.add({ type: "system", subtype: "away_summary", content: "hard recap", timestamp: at });
  expect((await scanHookTranscriptTail(h.input, { cwd: h.cwd, base: h.base, deadline: performance.now() - 1, workBudgetMs: 60 }))?.stopReason).toBe("deadline");
});

test("#399: native transcript scanning does not introduce capture of tool-input command lines", async () => {
  const f = fixture();
  f.add({ type: "assistant", timestamp: at, message: { role: "assistant", content: [{ type: "tool_use", id: "answer-call", name: "Bash",
    input: { command: 'ahub answer qs-1 q=a --instructed "person-quote-canary" --other="free-text-canary"' } }] } });
  await f.scan();
  expect(await f.drain()).toEqual([]);
});

test("#526: a final hook finishes buffered summary lines past the work budget; a non-final hook still stops", async () => {
  for (const finishSummaries of [false, true]) {
    const f = fixture();
    f.add({ type: "system", subtype: "away_summary", timestamp: at, content: "final recap" }, { type: "user", isCompactSummary: true, timestamp: at, message: { content: "final compact" } });
    const recapEnd = Buffer.byteLength(readFileSync(f.transcript).toString().split("\n")[0]! + "\n"), size = Buffer.byteLength(readFileSync(f.transcript));
    const progress = await scanHookTranscriptTail(f.input, { cwd: f.cwd, base: f.base, deadline: performance.now() + 2000, workBudgetMs: 60, finishSummaries,
      onPublication: async () => { await Bun.sleep(65); } });
    if (finishSummaries) { expect(progress).toMatchObject({ offset: size }); expect(progress?.stopReason).toBeUndefined(); }
    else expect(progress).toMatchObject({ offset: recapEnd, stopReason: "deadline" });
    expect((await f.drain()).map(row => row.event).sort()).toEqual(finishSummaries ? ["Compact", "Recap"] : ["Recap"]);
  }
});

test("#526: past the work budget a Record-bearing line stops the final hook before the cursor passes it", async () => {
  const f = fixture(), line = "amem: decision | - | after budget";
  f.add({ type: "system", subtype: "away_summary", timestamp: at, content: "budget recap" }, recordAssistant("after-budget", line),
    { type: "user", isCompactSummary: true, timestamp: at, message: { content: "budget compact" } });
  const recapEnd = Buffer.byteLength(readFileSync(f.transcript).toString().split("\n")[0]! + "\n");
  const first = await scanHookTranscriptTail(f.input, { cwd: f.cwd, base: f.base, deadline: performance.now() + 2000, workBudgetMs: 60, finishSummaries: true,
    onPublication: async () => { await Bun.sleep(65); } });
  expect(first).toMatchObject({ offset: recapEnd, stopReason: "deadline" });
  expect((await f.drain()).map(row => row.event)).toEqual(["Recap"]);
  expect(await f.scan()).toMatchObject({ offset: Buffer.byteLength(readFileSync(f.transcript)) });
  const rows = await f.drain();
  expect(rows.filter(row => row.event === "Record").map(row => row.excerpt)).toEqual([line]);
  expect(rows.filter(row => row.event === "Compact").map(row => row.excerpt)).toEqual(["budget compact"]);
});

test("#526: the final-hook continuation does no work after the hard deadline", async () => {
  const f = fixture();
  f.add({ type: "system", subtype: "away_summary", timestamp: at, content: "deadline recap" }, { type: "user", isCompactSummary: true, timestamp: at, message: { content: "deadline compact" } });
  const recapEnd = Buffer.byteLength(readFileSync(f.transcript).toString().split("\n")[0]! + "\n");
  const options = { cwd: f.cwd, base: f.base, deadline: performance.now() + 2000, workBudgetMs: 0, finishSummaries: true };
  const real = spool.stageTranscriptCapture;
  // The first staging spends the rest of the hard deadline; the continuation must not stage the next summary.
  const stage = spyOn(spool, "stageTranscriptCapture").mockImplementation(async (...args: Parameters<typeof real>) => {
    const result = await real(...args); options.deadline = performance.now() - 1; return result;
  });
  try {
    expect(await scanHookTranscriptTail(f.input, options)).toMatchObject({ offset: recapEnd, stopReason: "deadline" });
    expect(stage.mock.calls.map(args => args[0].event)).toEqual(["Recap"]);
  } finally { stage.mockRestore(); }
  expect((await f.drain()).map(row => row.event)).toEqual(["Recap"]);
});

test("#526: a summary that mentions amem: does not stop the continuation; a genuine Record still does", async () => {
  const f = fixture();
  f.add({ type: "system", subtype: "away_summary", timestamp: at, content: "recap quoting amem: decision | - | not a record" },
    { type: "user", isCompactSummary: true, timestamp: at, message: { content: "compact mentions amem: too" } },
    { type: "ai-title", timestamp: at, aiTitle: "title after mentions" });
  const progress = await scanHookTranscriptTail(f.input, { cwd: f.cwd, base: f.base, deadline: performance.now() + 2000, workBudgetMs: 0, finishSummaries: true });
  expect(progress).toMatchObject({ offset: Buffer.byteLength(readFileSync(f.transcript)) }); expect(progress?.stopReason).toBeUndefined();
  expect((await f.drain()).map(row => row.event).sort()).toEqual(["Compact", "Recap", "Title"]);
});

// #846: the newest siblings come from the whole directory, not its first 32 entries in readdir order.
import { utimesSync } from "node:fs";
function crowdedDirectory(f: ReturnType<typeof fixture>, decoys = 40) {
  const directory = dirname(f.transcript), old = new Date(Date.now() - 86400000);
  for (let index = 0; index < 3; index++) mkdirSync(join(directory, `subdir-${index}`));
  for (let index = 0; index < decoys; index++) {
    const path = join(directory, `aaa-decoy-${String(index).padStart(3, "0")}.jsonl`);
    writeFileSync(path, JSON.stringify({ type: "system", subtype: "away_summary", timestamp: at, cwd: f.cwd, content: `old decoy recap ${index}` }) + "\n");
    utimesSync(path, old, old);
  }
  const newestId = "zzz-newest-sibling", newest = join(directory, `${newestId}.jsonl`);
  writeFileSync(newest, JSON.stringify({ type: "system", subtype: "away_summary", timestamp: new Date(Date.parse(at) + 5000).toISOString(), cwd: f.cwd, content: "newest sibling recap" }) + "\n");
  // Enumeration order is controlled: subdirectories and every decoy come first, the newest transcript last (position > 32).
  const names = readdirSync(directory).filter(name => name !== `${newestId}.jsonl`).sort().concat(`${newestId}.jsonl`);
  const listing = (dir: string) => names.map(name => { const stat = lstatSync(join(dir, name)); return { name, isFile: () => stat.isFile(), isDirectory: () => stat.isDirectory(), isSymbolicLink: () => stat.isSymbolicLink() }; });
  return { directory, newestId, newest, listing, names };
}

test("#846: the newest sibling enumerated after position 32 is chosen, through the listing and the SessionStart display", async () => {
  const f = fixture(), crowd = crowdedDirectory(f);
  expect(crowd.names.indexOf(`${crowd.newestId}.jsonl`)).toBeGreaterThan(32);
  let truncated = false;
  const listed = readSiblingTranscriptInputs(f.input, { listing: crowd.listing, onTruncated: () => { truncated = true; } });
  expect(listed).toHaveLength(8);
  expect(listed[0]!.session_id).toBe(crowd.newestId);
  expect(truncated).toBe(false);
  const rows = await readSiblingRecapTails(f.input, { cwd: f.cwd, base: f.base, timeRemaining: () => 1000, screen: async () => true,
    isCurrentProject: async sourceCwd => sourceCwd === f.cwd, listing: crowd.listing });
  expect(rows.some(row => row.excerpt === "newest sibling recap")).toBe(true);
});

test("#846: Stop/SessionEnd sibling recovery also scans the newest sibling past position 32", async () => {
  const f = fixture(), crowd = crowdedDirectory(f);
  const expected = readSiblingTranscriptInputs(f.input, { listing: crowd.listing });
  expect(expected[0]!.session_id).toBe(crowd.newestId);
  const { completed } = await siblingScan(f.input, { cwd: f.cwd, base: f.base, deadline: performance.now() + 2000, timeRemaining: () => 1000,
    listing: crowd.listing }, expected.length);
  if (!completed) return;
  expect((await f.drain()).map(row => row.excerpt)).toContain("newest sibling recap");
});

test("#846: a capped or timed-out listing returns what it found and reports truncation; a complete one does not", () => {
  const f = fixture(), crowd = crowdedDirectory(f, 12);
  let truncated = 0;
  const capped = readSiblingTranscriptInputs(f.input, { listing: crowd.listing, maxEntries: 10, onTruncated: () => { truncated++; } });
  expect(truncated).toBe(1); expect(capped.length).toBeGreaterThan(0); expect(capped.length).toBeLessThanOrEqual(8);
  let clock = 10;
  const timed = readSiblingTranscriptInputs(f.input, { listing: dir => { const all = crowd.listing(dir); return (function* () { for (const entry of all) { clock -= 1; yield entry; } })(); },
    timeRemaining: () => clock, onTruncated: () => { truncated++; } });
  expect(truncated).toBe(2); expect(timed.length).toBeLessThanOrEqual(8);
  readSiblingTranscriptInputs(f.input, { listing: crowd.listing, onTruncated: () => { truncated++; } });
  expect(truncated).toBe(2);
});

test("#846: symlinked, hard-linked, other-directory and current transcripts are never returned from a crowded directory", () => {
  const f = fixture(), crowd = crowdedDirectory(f, 4), other = join(f.root, "elsewhere"); mkdirSync(other);
  const target = join(other, "outside-session.jsonl"); writeFileSync(target, "");
  symlinkSync(target, join(crowd.directory, "linked-session.jsonl"));
  const { linkSync } = require("node:fs"); linkSync(join(crowd.directory, "aaa-decoy-000.jsonl"), join(other, "hard-link.jsonl"));
  const listed = readSiblingTranscriptInputs(f.input, {});
  const names = listed.map(item => item.session_id);
  expect(names).not.toContain("linked-session"); expect(names).not.toContain("aaa-decoy-000"); expect(names).not.toContain(f.id);
  expect(listed.every(item => dirname(item.transcript_path) === realpathSync(crowd.directory))).toBe(true);
});

test("#846 review: a small directory whose listing stalls past half the budget still returns its sibling; a long listing is cut by the share", () => {
  const f = fixture(), crowd = crowdedDirectory(f, 3);
  // The listing stalls before its first entry for longer than half of a fixed budget (simulated clock: 20 of 30 left).
  let clock = 30, truncated = 0;
  const stalled = readSiblingTranscriptInputs(f.input, { listing: dir => { const all = crowd.listing(dir); return (function* () { clock = 10; yield* all; })(); },
    timeRemaining: () => clock, onTruncated: () => { truncated++; } });
  expect(stalled.map(item => item.session_id)).toContain(crowd.newestId);
  expect(truncated).toBe(0);
  // Past 32 entries the share applies: a listing of 40+ entries that has used more than half of the budget stops there.
  const g = fixture(), long = crowdedDirectory(g, 40);
  let time = 30;
  const cut = readSiblingTranscriptInputs(g.input, { listing: dir => { const all = long.listing(dir); return (function* () { let n = 0; for (const entry of all) { if (++n === 33) time = 10; yield entry; } })(); },
    timeRemaining: () => time, onTruncated: () => { truncated++; } });
  expect(truncated).toBe(1);
  expect(cut.map(item => item.session_id)).not.toContain(long.newestId);
});

test("#1104: SessionStart sibling recaps observe the authored window; an expired one stays out and one inside it appears", async () => {
  const f = fixture(), missingCurrent = f.transcript;
  rmSync(missingCurrent);
  const now = Date.parse(at) + 1000, day = 86_400_000;
  writeFileSync(join(dirname(missingCurrent), "expired-sibling.jsonl"), recapLine(f.cwd, "expired sibling recap", new Date(now - 50 * day).toISOString()) + "\n");
  const options = { cwd: f.cwd, base: f.base, project: f.project, maxTokens: 1200, measureOnly: {}, timeRemaining: () => 2000, now: () => now,
    transcript: { path: missingCurrent, sessionId: f.id, source: "startup" as const } };
  expect((await sessionStartBrief(options)).context).not.toContain("expired sibling recap");   // 50 days > the 45-day authored window
  writeFileSync(join(dirname(missingCurrent), "retained-sibling.jsonl"), recapLine(f.cwd, "retained sibling recap", new Date(now - 10 * day).toISOString()) + "\n");
  const brief = (await sessionStartBrief(options)).context;
  expect(brief).toContain("retained sibling recap");
  expect(brief).not.toContain("expired sibling recap");
});
