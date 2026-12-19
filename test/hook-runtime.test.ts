import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareTimed, type CallSample } from "../scripts/measure-hook-calls.ts";
import { assertSeededCapture, attributeComparison, referenceDeadline } from "../scripts/check-hook-runtime.ts";
import { comparableRow, hookProgress, transpilerCacheFiles, type CallResult } from "../scripts/measure-hook-aot.ts";

test("#1076 stage evidence distinguishes a missing receipt from a drain that started", () => {
  const lookup = { dispatchMs: 4, intakeMs: 6, stageEndMs: 10, projectStartMs: 12, projectEndMs: 110, projectReceipt: false };
  expect(JSON.parse(JSON.stringify(hookProgress({ ...lookup, drainStartMs: -1, cwd: "private" })))).toEqual(lookup);
  const drain = { ...lookup, projectReceipt: true, drainStartMs: 111 };
  expect(hookProgress(drain)).toEqual(drain);
  expect(JSON.stringify(hookProgress({ projectStartMs: Infinity, projectReceipt: "private" }))).toBe("{}");
});

test("#1076 the seeded gate catches the original cold misses including all three warmups", async () => {
  const receipt = await Bun.file(join(import.meta.dir, "../docs/bench/hook-compile-1068.json")).json();
  const attempts = (platform: string): CallResult[] => {
    const { warmups, calls } = receipt.platforms[platform].equivalence;
    return [...warmups, ...calls].filter(call => call.event === "PreToolUse" && call.arm === "compiled");
  };
  expect(() => assertSeededCapture(attempts("darwin-arm64"))).toThrow("Incomplete compiled PreToolUse attempts: -1, -2, -3, 0");
  const good = attempts("linux-x64");
  assertSeededCapture(good);
  expect(() => assertSeededCapture(good.slice(3))).toThrow();
  for (const patch of [{ spoolAfter: undefined }, { spoolAfter: 1 }, { arm: "jit" }, { exit: 1 }, { signal: "SIGKILL" },
    { rows: [good[0]!.rows[0]!, good[0]!.rows[0]!] }, { rows: good[1]!.rows }]) {
    expect(() => assertSeededCapture([{ ...good[0]!, ...patch }, ...good.slice(1)])).toThrow("attempts: -1");
  }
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
  for (const change of [{ hookRuntime: "pair" }, { hookRuntime: "fallback" }, { handlerMs: 60 }, { wallMs: 350 },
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
    { stderr: "error" }, { spoolAfter: 1 }, { rssMB: 150 }, { wallMs: 301 }, { metric: '[["abandonedChildren",1]]' }])
    expect(judge(missing, { ...ok, ...change }).excepted).toBeFalse();
  for (const change of [{ handlerMs: 60 }, { captureUnreadable: undefined }, { signal: "SIGKILL" }, { stderr: "error" },
    { ownRow: "mismatch" }, { run: 1 }, { hookRuntime: "parent" }, { home: ["other"] }, { metric: "none" }])
    expect(judge({ ...missing, ...change }).excepted).toBeFalse();
  expect(judge({ ...ok, hookRuntime: undefined }, { ...ok, hookRuntime: "parent" })).toMatchObject({ side: "compiled", excepted: false });
});
