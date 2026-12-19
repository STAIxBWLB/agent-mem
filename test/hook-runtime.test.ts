import { hookFixture } from "./fakes/hooks-fixture.ts";
import { readHookSpoolStatus, stageHookCapture } from "../src/hook-spool.ts";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareTimed, type CallSample } from "../scripts/measure-hook-calls.ts";
import { attributeComparison, installedVerdict, referenceDeadline, recoverCall, replayQueued, requireRecoveredRows, speedWarnings } from "../scripts/check-hook-runtime.ts";
import { captureRows, comparableRow, compareCalls, homePaths, hookProgress, transpilerCacheFiles, type CallResult } from "../scripts/measure-hook-aot.ts";

test("#1076 stage evidence distinguishes a missing receipt from a drain that started", () => {
  const lookup = { dispatchMs: 4, intakeMs: 6, stageEndMs: 10, projectStartMs: 12, projectEndMs: 110, projectReceipt: false };
  expect(JSON.parse(JSON.stringify(hookProgress({ ...lookup, drainStartMs: -1, cwd: "private" })))).toEqual(lookup);
  const drain = { ...lookup, projectReceipt: true, drainStartMs: 111 };
  expect(hookProgress(drain)).toEqual(drain);
  expect(JSON.stringify(hookProgress({ projectStartMs: Infinity, projectReceipt: "private" }))).toBe("{}");
});

test("#1076 count the Linux worker transpiler cache even without the parent's XDG cache", () => {
  const home = mkdtempSync(join(tmpdir(), "amem-cache-"));
  try {
    expect(transpilerCacheFiles(home)).toBe(0);
    for (const [index, root] of [".bun/install/cache", ".cache/bun", "Library/Caches/bun"].entries()) {
      const dir = join(home, root, "@t@");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "fixture.pile"), "");
      expect(transpilerCacheFiles(home)).toBe(index + 1);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("#1076 a pending JIT deadline cannot excuse a native miss or a different failure", () => {
  const row = { event: "PreToolUse", outcome: "unfinished", exit: 0, signal: null, ownRow: "none", spoolAfter: 1,
    masked: { stdout: "", stderr: "" }, handlerMs: 111, wallMs: 119 } as CallResult;
  expect(referenceDeadline(row)).toBeTrue();
  for (const change of [{ hookRuntime: "pair" }, { hookRuntime: "fallback" }, { handlerMs: 60 }, { wallMs: NaN },
    { signal: "SIGTERM" }, { exit: 1 }, { event: "SessionStart" }, { spoolAfter: 0 }, { masked: { stdout: "", stderr: "error" } }])
    expect(referenceDeadline({ ...row, ...change })).toBeFalse();
});

test("#1076 attribute the two pending queues without accepting a compiled miss", () => {
  const own = comparableRow({ project: "project@<hex8>", paths: [], agent: "claude", event: "PreToolUse",
    tool: "Bash", status: "ok", excerpt: "echo 0\ncall 0" });
  const shard = "projects/<hex16>/machine/<hex16>";
  const ok = { event: "PreToolUse", run: 0, cache: "miss", projectCache: "miss", handlerMs: 61, wallMs: 64,
    exit: 0, signal: null, stdout: "", stderr: "", hookRuntime: "pair", rssMB: 72, metric: '[["drained",1]]',
    outcome: "complete", rows: [own], ownRow: "exactly-one", spoolAfter: 0, captureRowsAfter: 1,
    home: ["metrics.jsonl", shard + "/capture.db", shard + "/spool"] } as CallSample;
  // Hosted JIT stopped before the database existed. Only its row and spool evidence are incomplete.
  const missing: CallSample = { ...ok, hookRuntime: undefined, handlerMs: 106.55, wallMs: 112, metric: "[]",
    outcome: "unfinished", home: ["metrics.jsonl"], rows: undefined, ownRow: undefined, spoolAfter: 1,
    captureRowsAfter: 0, captureUnreadable: ["capture.db"] };
  expect(referenceDeadline(missing)).toBeTrue();
  const judge = (ref: CallSample, native = ok) => attributeComparison(ref, native, compareTimed([ref], "jit", [native], "compiled")[0]!);
  expect(judge(missing)).toMatchObject({ side: "jit", reason: "pending-no-store", excepted: true });
  expect(judge({ ...missing, home: [...ok.home!, shard + "/capture.db-journal"] })).toMatchObject({ reason: "pending-unreadable", excepted: true });
  expect(judge({ ...missing, home: ok.home, rows: [], ownRow: "none", captureUnreadable: undefined })).toMatchObject({ reason: "pending-no-row", excepted: true });
  expect(judge({ ...missing, home: ok.home, rows: [own], ownRow: "exactly-one", captureRowsAfter: 1, captureUnreadable: undefined })).toMatchObject({ reason: "pending-after-row", excepted: true });
  expect(judge({ ...missing, metric: '[["abandonedChildren",1]]' })).toMatchObject({ reason: "pending-no-store-reap-timeout", excepted: true });
  expect(judge(missing, { ...missing, hookRuntime: "pair" })).toMatchObject({ side: "both", excepted: false });
  for (const change of [{ captureRowsAfter: 0 }, { rows: [own.replace("call 0", "call 1")] }, { rows: [] },
    { home: [...ok.home!, "unexpected"] }, { hookRuntime: "fallback" }, { exit: 1 }, { signal: "SIGKILL" },
    { stderr: "error" }, { spoolAfter: 1 }, { rssMB: 150 }, { wallMs: NaN }, { metric: '[["abandonedChildren",1]]' }])
    expect(judge(missing, { ...ok, ...change }).excepted).toBeFalse();
  for (const change of [{ handlerMs: 60 }, { captureUnreadable: undefined }, { signal: "SIGKILL" }, { stderr: "error" },
    { ownRow: "mismatch" }, { run: 1 }, { hookRuntime: "parent" }, { home: ["other"] }, { metric: "none" }])
    expect(judge({ ...missing, ...change }).excepted).toBeFalse();
  expect(judge({ ...ok, hookRuntime: undefined }, { ...ok, hookRuntime: "parent" })).toMatchObject({ side: "compiled", excepted: false });
});

test("#1076 reports speed misses but fails the installed check on missing or duplicated recovery", () => {
  const messages: string[] = [];
  const warn = (message: string) => messages.push(message);
  const speed = speedWarnings("UserPromptSubmit hit", 24.28, 150);
  expect(() => installedVerdict([], speed, warn)).not.toThrow();
  expect(messages).toEqual([
    "::warning::UserPromptSubmit hit: p50 reduction 24.28%, target 25%",
    "::warning::UserPromptSubmit hit: p95 150.00 ms, limit below 150 ms",
  ]);
  expect(speedWarnings("PreToolUse miss", 25, 149.99)).toEqual([]);
  expect(() => requireRecoveredRows(["seed", "event"], ["event", "seed"], 0)).not.toThrow();
  for (const [rows, spool] of [[["seed"], 0], [["seed", "event", "event"], 0], [["seed", "event"], 1], [["seed", "event"], -1]] as const)
    expect(() => requireRecoveredRows(rows, ["event", "seed"], spool)).toThrow();
  expect(() => installedVerdict(["missing event after recovery"], speed, warn)).toThrow("Compiled hook correctness failed");
});


test("#1076 recovery saves the queued fixture once and rejects a missing expected event", async () => {
  const f = hookFixture();
  try {
    await f.seed();
    const seed = (await captureRows(f)).map(comparableRow);
    const queue = async () => {
      const previousHome = process.env.HOME;
      process.env.HOME = f.env.HOME;
      try {
        return await stageHookCapture("PreToolUse", { hook_event_name: "PreToolUse", cwd: f.cwd,
          session_id: "exercise-recovery", tool_name: "Bash", tool_input: { command: "echo 42" }, prompt: "queued event" },
        { base: f.base, cwd: f.cwd });
      } finally {
        if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
      }
    };
    const expected = comparableRow({ project: "project@<hex8>", agent: "claude", event: "PreToolUse",
      paths: [], tool: "Bash", status: "ok", excerpt: "echo 42\nqueued event" });
    const staged = await queue();
    expect(staged).toBeDefined();
    const file = join(f.base, "hook-spool", staged!.name);
    renameSync(file, file + ".draining-" + "a".repeat(24));
    expect(readHookSpoolStatus(f.base).claimed).toBe(1);
    const rows = await replayQueued(f, [...seed, expected], "fixture", 116.32);
    expect(rows).toContain(expected);
    expect(await queue()).toBeDefined();
    await expect(replayQueued(f, [...rows, expected.replace("queued event", "lost event")], "wrong fixture", 116.32)).rejects.toThrow("exactly once");
  } finally { f.close(); }
});


test("#1076 AC2 under option B warns for a slow seeded call only after it saves its queued capture", async () => {
  const f = hookFixture();
  try {
    await f.seed();
    const seed = (await captureRows(f)).map(comparableRow);
    const input = { hook_event_name: "PreToolUse", cwd: f.cwd, session_id: "aot-PreToolUse--1",
      tool_name: "Bash", tool_input: { command: "echo -1" }, prompt: "aot -1" };
    expect(await stageHookCapture("PreToolUse", input, { base: f.base, cwd: f.cwd })).toBeDefined();
    const own = comparableRow({ project: "project@<hex8>", agent: "claude", event: "PreToolUse",
      paths: [], tool: "Bash", status: "ok", excerpt: "echo -1\naot -1" });
    const native: CallResult = {
      arm: "compiled", event: "PreToolUse", run: -1, exit: 0, signal: null, wallMs: 378.69, rssMB: 70,
      hookRuntime: "pair", stdoutBytes: 0, home: homePaths(f.base), rows: seed, ownRow: "none", spoolAfter: 1,
      metric: '[["drained",0]]', outcome: "unfinished", transpilerFiles: 0, masked: { stdout: "", stderr: "" },
    };
    const reference: CallResult = {
      ...native, arm: "jit", hookRuntime: undefined, rows: [...seed, own].sort(), ownRow: "exactly-one",
      spoolAfter: 0, metric: '[["drained",1]]', outcome: "complete",
    };
    const verdict = compareCalls([reference], [native]);
    const warnings: string[] = [];
    const judge = (call: CallResult) => {
      const result = attributeComparison(reference, call, verdict, warnings);
      installedVerdict(result.excepted ? [] : [result.reason], warnings, () => {});
    };
    const lost = { ...native, spoolAfter: 0 };
    await recoverCall(lost, f, true, process.env.HOME, warnings);
    expect(() => judge(lost)).toThrow("Compiled hook correctness failed");
    expect(warnings).toEqual([]);
    expect(() => judge(native)).toThrow("Compiled hook correctness failed");
    await recoverCall(native, f, true, process.env.HOME, warnings);
    const recoveredPaths = homePaths(f.base);
    reference.home = [...recoveredPaths, "hook-project", "hook-project/<hex64>.json"].sort();
    expect(() => judge(native)).not.toThrow();
    expect(warnings).toEqual([
      "compiled PreToolUse seeded -1: 1 queued capture recovered exactly once after a 378.69 ms call",
      "compiled PreToolUse seeded -1: call took 378.69 ms, target at most 300 ms",
    ]);
    reference.home = [...reference.home, "hook-project/unrelated.json"].sort();
    expect(() => judge(native)).toThrow("Compiled hook correctness failed");
    reference.home = recoveredPaths;
    reference.rows = seed;
    expect(() => judge(native)).toThrow("Compiled hook correctness failed");
    expect(() => judge({ ...native, metric: '[["abandonedChildren",1]]' })).toThrow("Compiled hook correctness failed");
  } finally { f.close(); }
});

test("#1076 excuse a recovered call's interrupted shard descriptor write only beside that descriptor", async () => {
  const f = hookFixture();
  try {
    await f.seed();
    const seed = (await captureRows(f)).map(comparableRow);
    expect(await stageHookCapture("PreToolUse", { hook_event_name: "PreToolUse", cwd: f.cwd,
      session_id: "aot-PreToolUse-8", tool_name: "Bash", tool_input: { command: "echo 8" }, prompt: "aot 8" },
    { base: f.base, cwd: f.cwd })).toBeDefined();
    const project = readdirSync(join(f.base, "projects"), { withFileTypes: true })
      .find(entry => entry.isDirectory() && /^[0-9a-f]{16}$/.test(entry.name))!.name;
    const target = "projects/<hex16>/project.json";
    expect(homePaths(f.base)).toContain(target);
    // A call killed between that write and its unlink leaves the temp behind, so it outlives the call.
    const dead = `${target}.3772.<hex8>.tmp`;
    writeFileSync(join(f.base, "projects", project, "project.json.3772.deadbeef.tmp"), "");
    const own = comparableRow({ project: "project@<hex8>", agent: "claude", event: "PreToolUse",
      paths: [], tool: "Bash", status: "ok", excerpt: "echo 8\naot 8" });
    const native: CallResult = {
      arm: "compiled", event: "PreToolUse", run: 8, exit: 0, signal: null, wallMs: 103.68, rssMB: 61,
      hookRuntime: "pair", stdoutBytes: 0, home: homePaths(f.base).filter(path => path !== dead),
      rows: [...seed, own].sort(), ownRow: "exactly-one", spoolAfter: 0, metric: '[["drained",1]]',
      outcome: "complete", transpilerFiles: 54, masked: { stdout: "", stderr: "" },
    };
    const reference: CallResult = { ...native, arm: "jit", hookRuntime: undefined, wallMs: 153.82, rows: [],
      ownRow: "none", spoolAfter: 1, metric: '[["drained",0]]', outcome: "unfinished", home: homePaths(f.base) };
    const verdict = compareCalls([reference], [native]);
    expect(verdict.differing).toContain("home paths");
    const warnings: string[] = [];
    await recoverCall(reference, f, false, process.env.HOME, warnings);
    expect(homePaths(f.base)).toContain(dead);
    expect(warnings).toEqual(["jit PreToolUse seeded 8: 1 queued capture recovered exactly once after a 153.82 ms call"]);
    expect(attributeComparison(reference, native, verdict, warnings)).toMatchObject({ side: "recovered", excepted: true });
    // The same temp with no target on the other side is a write that really was lost.
    const lost = { ...native, home: native.home.filter(path => path !== target) };
    expect(attributeComparison(reference, lost, compareCalls([reference], [lost]))).toMatchObject({ excepted: false });
    // Residue of the same shape on the compiled side is still compared.
    const residue = { ...native, home: [...native.home, dead].sort() };
    expect(attributeComparison(reference, residue, compareCalls([reference], [residue]))).toMatchObject({ side: "unresolved", excepted: false });
  } finally { f.close(); }
});

test("#1076 keep a recovered call's other temp files as a home difference", async () => {
  const f = hookFixture();
  try {
    await f.seed();
    const seed = (await captureRows(f)).map(comparableRow);
    expect(await stageHookCapture("PreToolUse", { hook_event_name: "PreToolUse", cwd: f.cwd,
      session_id: "aot-PreToolUse-7", tool_name: "Bash", tool_input: { command: "echo 7" }, prompt: "aot 7" },
    { base: f.base, cwd: f.cwd })).toBeDefined();
    // A temp of another product file, in that file's own temp shape, is not the shard descriptor's write.
    const other = "machine.json.3772.<hex8>.tmp";
    writeFileSync(join(f.base, "machine.json.3772.deadbeef.tmp"), "");
    expect(homePaths(f.base)).toEqual(expect.arrayContaining(["machine.json", other]));
    const own = comparableRow({ project: "project@<hex8>", agent: "claude", event: "PreToolUse",
      paths: [], tool: "Bash", status: "ok", excerpt: "echo 7\naot 7" });
    const native: CallResult = {
      arm: "compiled", event: "PreToolUse", run: 7, exit: 0, signal: null, wallMs: 101.5, rssMB: 61,
      hookRuntime: "pair", stdoutBytes: 0, home: homePaths(f.base).filter(path => path !== other),
      rows: [...seed, own].sort(), ownRow: "exactly-one", spoolAfter: 0, metric: '[["drained",1]]',
      outcome: "complete", transpilerFiles: 54, masked: { stdout: "", stderr: "" },
    };
    const reference: CallResult = { ...native, arm: "jit", hookRuntime: undefined, wallMs: 148.2, rows: [],
      ownRow: "none", spoolAfter: 1, metric: '[["drained",0]]', outcome: "unfinished", home: homePaths(f.base) };
    const warnings: string[] = [];
    await recoverCall(reference, f, false, process.env.HOME, warnings);
    expect(homePaths(f.base)).toContain(other);
    const verdict = compareCalls([reference], [native]);
    expect(verdict.differing).toContain("home paths");
    expect(attributeComparison(reference, native, verdict, warnings)).toMatchObject({ excepted: false });
  } finally { f.close(); }
});
