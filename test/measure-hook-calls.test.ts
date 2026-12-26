import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { measureCalls } from "../scripts/measure-hook-calls.ts";

const root = resolve(import.meta.dir, "..");

// Force queued and stored captures without a wall-clock race. Each sweep calls miss then hit.
// Both defer for two sweeps, then complete on different sweeps. Keep the counter outside the cache.
async function series(mode: "delayed" | "growth" | "stuck" | "exit" | "signal", log: Record<string, unknown>[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "amem-jit-warmup-"));
  try {
    const entry = join(dir, "hook.ts");
    // Exceed Bun's small-module cutoff so the unrelated timed import changes the real cache.
    writeFileSync(join(dir, "extra.ts"), `export const extra = "${"z".repeat(100_000)}";`);
    writeFileSync(entry, `
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stageHookCapture } from ${JSON.stringify(join(root, "src/hook-spool.ts"))};
import { memoryProjectKey } from ${JSON.stringify(join(root, "src/memory/project.ts"))};
const input = await Bun.stdin.json(), { cwd, hook_event_name: event, prompt } = input;
const base = process.env.AMEM_HOME, counter = join(process.env.HOME, "attempts");
const attempt = (existsSync(counter) ? readFileSync(counter).length : 0) + 1;
appendFileSync(counter, ".");
const mode = ${JSON.stringify(mode)}, warmup = prompt === "call -1";
const defer = warmup && (mode === "stuck" ? attempt % 2 === 0 :
  mode === "delayed" && attempt !== 5 && attempt !== 8);
if (defer) {
  if (!await stageHookCapture(event, input, { base, cwd })) throw Error("fixture did not queue");
} else {
  const { CaptureStore } = await import(${JSON.stringify(join(root, "src/memory/capture.ts"))});
  const project = memoryProjectKey(cwd, { repositoryIsolation: true });
  const store = new CaptureStore({ memoryDir: base, project, cwd });
  try { store.append({ project, event, agent: "test", excerpt: prompt, paths: [] }); }
  finally { store.close(); }
}
appendFileSync(join(base, "metrics.jsonl"), JSON.stringify({ kind: "hook", drained: defer ? 0 : 1 }));
if (["growth", "exit", "signal"].includes(mode) && prompt === "call 1") {
  await import("./extra.ts");
  if (mode === "exit") process.exit(1);
  if (mode === "signal") process.kill(process.pid, "SIGTERM");
}
`);
    if (mode === "exit" || mode === "signal") {
      // Only the default launch preloads the instrumenter and refuses a failed timed child.
      // Retain the installed entry's real anchors, running the fixture first.
      symlinkSync(join(root, "src"), join(dir, "src"), "dir");
      mkdirSync(join(dir, "bin"));
      const bin = readFileSync(join(root, "bin/amem.js"), "utf8").replace(/^#!.*\n/, "");
      writeFileSync(join(dir, "bin/amem.js"), 'await import("../hook.ts"); process.exit(0);\n' + bin);
      return await measureCalls(dir, 2, ["UserPromptSubmit"], false, undefined, row => log.push(row));
    }
    return await measureCalls(root, 2, ["UserPromptSubmit"], false,
      { argv: [process.execPath, "--smol", entry] }, row => log.push(row));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("#1213 deferred JIT sweeps warm both cache states before timing", async () => {
  const { cells } = await series("delayed");
  expect(cells.flatMap(cell => cell.samples.map(s => s.outcome))).toEqual(Array(4).fill("complete"));
}, 30000);

test("#1213 one incomplete JIT cell stops the series after five sweeps", async () => {
  const log: Record<string, unknown>[] = [];
  await expect(series("stuck", log)).rejects.toThrow(/five warmup sweeps.*UserPromptSubmit hit/);
  expect(log.some(row => row.kind === "sample")).toBeFalse();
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
