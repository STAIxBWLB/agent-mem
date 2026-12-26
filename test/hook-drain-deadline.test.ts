import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readMetrics } from "../src/memory/metrics.ts";
import { readHookSpoolStatus } from "../src/hook-spool.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";

const root = resolve(import.meta.dir, "..");
const worker = join(root, "src/session-brief-worker.ts");

// Exercise the real parent, wire and worker with isolated input. Change only a clock input
// or inject the named fault. A missing anchor must fail before the hook's fail-open catch.
function probe(mode: string) {
  const f = hookFixture();
  try {
    const preload = join(f.root, "probe.ts"), seen = join(f.root, "seen");
    let parent = readFileSync(join(root, "src/hooks.ts"), "utf8"), child = readFileSync(worker, "utf8");
    function change(source: string, from: string, to: string) {
      expect(source.split(from)).toHaveLength(2);
      return source.replace(from, to);
    }
    if (mode === "continue") parent = change(parent, "metadata = await lookup;", "metadata = await lookup; workDeadline = performance.now();")
      .replace("const workDeadline =", "let workDeadline =");
    if (mode === "expired") child = change(child, "const end = deadlineAt as number;", "const end = now() - 1;");
    if (mode === "cutoff") child = change(child, "await replay(end);", "await replay(now() + 2);");
    if (mode === "storage") child = change(child, "const appended = store!.append(input, appendOptions);",
      `require("node:fs").writeFileSync(${JSON.stringify(seen)}, ""); throw new Error("storage");`);
    const stub = mode === "kill" ? "setTimeout(() => {}, 10000)" : mode === "crash" ? "process.exit(2)" :
      mode === "invalid" ? "console.log('invalid worker output')" : undefined;
    writeFileSync(preload, `
const spawn = Bun.spawn.bind(Bun);
Bun.spawn = (args, options) => {
  if (!Array.isArray(args) || args[2] !== ${JSON.stringify(worker)}) return spawn(args, options);
  if (${mode === "spawn"}) throw new Error("spawn");
  const stub = ${JSON.stringify(stub)};
  return spawn(stub ? [process.execPath, "-e", stub] : [...args.slice(0, 2), "--preload", import.meta.path, args[2]], options);
};
Bun.plugin({name: "deadline-test", setup(b) {
  b.onLoad({filter:/[/]src[/]hooks[.]ts$/}, () => ({loader:"ts",contents:${JSON.stringify(parent)}}));
  b.onLoad({filter:/[/]src[/]session-brief-worker[.]ts$/}, () => ({loader:"ts",contents:${JSON.stringify(child)}}));
}});`);
    const result = f.runFunctional("PostToolUse", { prompt: "deadline probe" }, { BUN_OPTIONS: "--preload=" + preload },
      mode === "start" ? 1 : mode === "kill" ? 600 : 2000);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    if (mode === "storage") expect(existsSync(seen)).toBeTrue();
    const metric = readMetrics(f.base).findLast(m => m.kind === "hook");
    expect(metric).toBeDefined();
    expect(metric?.drainSkipped).toBeUndefined();
    expect(readHookSpoolStatus(f.base).active.files).toBe(mode === "normal" ? 0 : 1);
    if (mode === "normal") expect(metric?.drained).toBe(1);
    return metric;
  } finally { f.close(); }
}

for (const mode of ["start", "continue", "kill", "expired", "cutoff"]) {
  test(`#1146 PostToolUse records its drain deadline at ${mode}`, () => {
    expect(probe(mode)).toHaveProperty("drainStopReason", "deadline");
  });
}
for (const mode of ["normal", "spawn", "crash", "invalid", "storage"]) {
  test(`#1146 PostToolUse never assumes a deadline on ${mode}`, () => {
    expect(probe(mode)).not.toHaveProperty("drainStopReason");
  });
}
