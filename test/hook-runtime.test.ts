import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertSeededCapture, referenceDeadline } from "../scripts/check-hook-runtime.ts";
import { hookProgress, transpilerCacheFiles, type CallResult } from "../scripts/measure-hook-aot.ts";

test("#1076 stage evidence distinguishes a missing receipt from a drain that started", () => {
  const lookup = { projectStartMs: 12, projectEndMs: 110, projectReceipt: false };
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
