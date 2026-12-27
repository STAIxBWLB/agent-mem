import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { measureCalls } from "../scripts/measure-hook-calls.ts";

const root = resolve(import.meta.dir, "..");

// Force queued and stored captures without a wall-clock race. Each sweep calls miss then hit.
// The dispatcher can defer both cells or just the miss on every sweep. Timing always reaches the worker.
async function series(mode: "delayed" | "warm-growth" | "growth" | "stuck" | "exit" | "signal", log: Record<string, unknown>[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "amem-jit-warmup-"));
  try {
    const entry = join(dir, "hook.ts");
    // Exceed Bun's small-module cutoff so the unrelated timed import changes the real cache.
    writeFileSync(join(dir, "extra.ts"), `export const extra = "${"z".repeat(100_000)}";`);
    writeFileSync(entry, `
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stageHookCapture } from ${JSON.stringify(join(root, "src/hook-spool.ts"))};
import { runHook } from ${JSON.stringify(join(root, "src/hooks.ts"))};
const input = await Bun.stdin.json(), { cwd, hook_event_name: event, prompt } = input;
const base = process.env.AMEM_HOME, counter = join(process.env.HOME, "attempts");
const attempt = (existsSync(counter) ? readFileSync(counter).length : 0) + 1;
appendFileSync(counter, ".");
const mode = ${JSON.stringify(mode)}, warmup = prompt === "call -1";
const defer = warmup && (mode === "delayed" || mode === "stuck" && attempt % 2 === 1);
if (defer) {
  if (!await stageHookCapture(event, input, { base, cwd })) throw Error("fixture did not queue");
  appendFileSync(join(base, "metrics.jsonl"), JSON.stringify({ kind: "hook", drained: 0 }));
} else {
  // Use the real worker. It compiles capture.ts without the parent's XDG_CACHE_HOME.
  const result = await runHook(event, input, { base, cwd }, { deadlineMs: 5000 });
  if (!result.captured) throw Error("fixture did not complete");
}
if (warmup) appendFileSync(${JSON.stringify(join(dir, "sweeps"))}, defer ? "Q" : "C");
if (mode === "warm-growth" && warmup && attempt === 3 ||
    ["growth", "exit", "signal"].includes(mode) && prompt === "call 1") {
  await import("./extra.ts");
  if (mode === "exit") process.exit(1);
  if (mode === "signal") process.kill(process.pid, "SIGTERM");
}
`);
    const preloaded = mode === "exit" || mode === "signal";
    if (preloaded) {
      // Only the default launch preloads the instrumenter and refuses a failed timed child.
      // Retain the installed entry's real anchors, running the fixture first.
      symlinkSync(join(root, "src"), join(dir, "src"), "dir");
      mkdirSync(join(dir, "bin"));
      const bin = readFileSync(join(root, "bin/amem.js"), "utf8").replace(/^#!.*\n/, "");
      writeFileSync(join(dir, "bin/amem.js"), 'await import("../hook.ts"); process.exit(0);\n' + bin);
    }
    const measured = await measureCalls(preloaded ? dir : root, 2, ["UserPromptSubmit"], false,
      preloaded ? undefined : { argv: [process.execPath, "--smol", entry] }, row => log.push(row));
    return { ...measured, sweeps: readFileSync(join(dir, "sweeps"), "utf8") };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

for (const mode of ["delayed", "stuck"] as const) {
  test(`#1213 completed calls add no cache files when ${mode === "delayed" ? "all cells" : "misses"} defer on every sweep`, async () => {
    const { cells, sweeps } = await series(mode);
    expect(sweeps).toMatch(mode === "delayed" ? /^(QQ){2,5}$/ : /^(QC){2,5}$/);
    const samples = cells.flatMap(cell => cell.samples);
    expect(samples.map(s => s.outcome)).toEqual(Array(4).fill("complete"));
    expect(new Set(samples.map(s => s.transpilerFiles)).size).toBe(1);
    expect(samples.every(s => s.captureRowsBefore === 0 && s.spoolBefore.active === 0 && s.spoolBefore.reserve === 0)).toBeTrue();
  }, 30000);
}

test("#1213 the installed sweep after priming cannot absorb an unexpected import", async () => {
  const log: Record<string, unknown>[] = [];
  await expect(series("warm-growth", log)).rejects.toThrow("changed during the series");
  expect(log.some(row => row.kind === "sample")).toBeFalse();
  expect(log.at(-1)).toMatchObject({ kind: "cache-change", event: "UserPromptSubmit", cache: "miss", run: -1, outcome: "complete" });
}, 30000);

test("#1213 an unrelated timed import still fails and identifies the call", async () => {
  const log: Record<string, unknown>[] = [];
  await expect(series("growth", log)).rejects.toThrow("changed during the series");
  const change = log.at(-1)!;
  expect(change).toMatchObject({ kind: "cache-change", event: "UserPromptSubmit", cache: "miss", run: 1, outcome: "complete" });
  expect(change.actual as number).toBeGreaterThan(change.expected as number);
}, 30000);

for (const mode of ["exit", "signal"] as const) {
  test(`#1213 preloaded JIT reports cache growth before a timed ${mode} failure`, async () => {
    const log: Record<string, unknown>[] = [];
    await expect(series(mode, log)).rejects.toThrow("warmup or preload failed");
    expect(log.filter(row => row.kind === "sample").map(row => row.run)).toEqual([0]);
    const changes = log.filter(row => row.kind === "cache-change");
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ event: "UserPromptSubmit", cache: "miss", run: 1, outcome: "unfinished" });
    expect(changes[0]!.actual as number).toBeGreaterThan(changes[0]!.expected as number);
  }, 30000);
}
