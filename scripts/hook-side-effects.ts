/**
 * #694 T1 AC2: run the same hook events as subprocesses of one root in a private home and print a normalized record
 * of side effects: memory-home file tree, capture rows and stdout, with volatile ids, times and the fixture-derived
 * project and machine keys replaced. Each root must first prove it ran: every event exits 0 and capture.db holds one
 * row per expected fixture event. Only then are two roots compared.
 *
 * Two entry modes, reported separately:
 * - "bin": the real launcher, `<root>/bin/amem.js hook <event>`, with the native deadline.
 * - "direct": a subprocess that imports `<root>/src/hooks.ts` and calls hookMain with the fixture's 2000 ms host
 *   deadline. It bypasses the launcher and its `--smol` re-exec, and compares the recorded file paths, selected database rows and stdout.
 * Subprocess runs only: in-process tests import src/ directly and are not AC2 evidence.
 */
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { hookEvents, hookFixture } from "../test/fakes/hooks-fixture.ts";

export type HookEntryMode = "bin" | "direct";
// Project keys and machine ids derive from each fixture's random temp cwd, never from the entry under test.
const volatile = /\b[0-9a-f]{32,64}\b|\b[0-9a-f]{16}\b|@[0-9a-f]{8}\b|\d{4}-\d{2}-\d{2}T[\d:.]+Z|\b1[78]\d{11}\b/g;
/** Capture rows the fixture must persist: one per hook event, plus the transcript title. */
const expectedEvents = [...hookEvents, "Title"].sort();

const retry = (root: string) => `check that ${root} has bin/amem.js and src/hooks.ts (a stage from scripts/build-hook.ts, or the source checkout), then rerun`;

export function hookSideEffects(root: string, mode: HookEntryMode, options: { drainWaitMs?: number } = {}) {
  const f = hookFixture(), bin = resolve(root, "bin/amem.js");
  const scrub = (value: string) => value.split(f.root).join("<root>").replace(volatile, "<v>");
  const entry = join(f.root, "direct-hook.ts");
  if (mode === "direct") writeFileSync(entry, `import { hookMain } from ${JSON.stringify(resolve(root, "src/hooks.ts"))};const startedAt=performance.now();const output=await hookMain(process.argv.slice(2),startedAt,{deadlineMs:2000});if(output)console.log(output);`, { mode: 0o600 });
  const argv = (event: string) => mode === "direct" ? [process.execPath, "--smol", entry, event] : [bin, "hook", event];
  try {
    const transcript = join(f.root, "transcript.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "ai-title", aiTitle: "ac2 title" }) + "\n");
    const outputs: { event: string; exit: number | null; stdout: string }[] = [];
    for (const event of hookEvents) {
      const payload = { session_id: "ac2", hook_event_name: event, cwd: f.cwd, prompt: `ac2 prompt ${event}`, tool_name: "Bash",
        tool_input: { command: "echo ac2" }, tool_response: { stdout: "ac2" }, transcript_path: transcript };
      const result = Bun.spawnSync(argv(event), { cwd: f.cwd, env: f.env, stdin: Buffer.from(JSON.stringify(payload)), stdout: "pipe", stderr: "pipe", timeout: 10000 });
      if (result.exitCode !== 0) throw new Error(`hook-side-effects ${mode} ${root} ${event}: exit ${result.exitCode} signal ${result.signalCode ?? "none"}; ${retry(root)}`);
      outputs.push({ event, exit: result.exitCode, stdout: scrub(result.stdout.toString()) });
    }
    Bun.sleepSync(options.drainWaitMs ?? 1500);
    const files: string[] = [], raw: string[] = [];
    const walk = (dir: string) => { for (const name of readdirSync(dir).sort()) { const path = join(dir, name); if (statSync(path).isDirectory()) walk(path); else { raw.push(path); files.push(scrub(relative(f.base, path))); } } };
    walk(f.base);
    const rows: string[] = [], events: string[] = [];
    const db = raw.find(file => file.endsWith("capture.db"));
    if (db) {
      const handle = new Database(db, { readonly: true });
      try {
        const tables = handle.query("select name from sqlite_master where type='table' and sql not like 'CREATE VIRTUAL%' and name not like '%fts%' order by name").all() as { name: string }[];
        for (const { name } of tables) for (const row of handle.query(`select * from "${name}"`).all()) rows.push(scrub(JSON.stringify({ table: name, row })));
        for (const row of handle.query("select event from rows").all() as { event: string }[]) events.push(row.event);
      } finally { handle.close(); }
    }
    const persisted = JSON.stringify(events.sort()) === JSON.stringify(expectedEvents);
    return { mode, persisted, events, outputs, files: files.sort(), rows: rows.sort() };
  } finally { f.close(); }
}

/** Outer wall of the real launcher, with runtime start, the launcher re-exec and module load measured as their own stages. */
export function hookWall(root: string, runs: number) {
  const f = hookFixture(), bin = resolve(root, "bin/amem.js"), hooks = resolve(root, "src/hooks.ts");
  const time = (stage: string, argv: string[], stdin?: string) => {
    const at = performance.now();
    const r = Bun.spawnSync(argv, { cwd: f.cwd, env: f.env, stdin: stdin ? Buffer.from(stdin) : undefined, stdout: "pipe", stderr: "pipe", timeout: 10000 });
    if (r.exitCode !== 0) throw new Error(`hook-side-effects --wall ${root} stage ${stage} (PostToolUse): exit ${r.exitCode} signal ${r.signalCode ?? "none"} stderr ${r.stderr.toString().slice(0, 200)}; ${retry(root)}`);
    return performance.now() - at;
  };
  const p50 = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return Math.round(((s[(s.length - 1) >> 1]! + s[s.length >> 1]!) / 2) * 100) / 100; };
  // The launcher's runtime cost without hook work: a bun start that execve's a second `bun --smol` start, as
  // bin/amem.js does before importing the hook. The extra over one start is the re-exec overhead.
  const reexec = `process.execve(process.execPath,[process.execPath,"--smol","-e","0"],process.env)`;
  try {
    const wall: number[] = [], runtime: number[] = [], twoStarts: number[] = [], load: number[] = [];
    for (let run = 0; run < runs; run++) {
      const payload = JSON.stringify({ session_id: "wall", hook_event_name: "PostToolUse", cwd: f.cwd, tool_name: "Bash", tool_input: { command: "echo " + run }, tool_response: { stdout: "ok" } });
      wall.push(time("outer-wall", [bin, "hook", "PostToolUse"], payload));
      runtime.push(time("runtime-start", [process.execPath, "--smol", "-e", "0"]));
      twoStarts.push(time("runtime-start-reexec", [process.execPath, "-e", reexec]));
      load.push(time("module-load", [process.execPath, "--smol", "-e", `await import(${JSON.stringify(hooks)})`]));
    }
    const round = (n: number) => Math.round(n * 100) / 100;
    return { runs, outerWallP50: p50(wall), runtimeStartP50: p50(runtime), reexecStartP50: p50(twoStarts),
      reexecOverheadP50: round(p50(twoStarts) - p50(runtime)), moduleLoadP50: round(p50(load) - p50(runtime)),
      // Arithmetic residual across separate probes, using the modeled two-start cost.
      residualP50: round(p50(wall) - p50(twoStarts) - (p50(load) - p50(runtime))) };
  } finally { f.close(); }
}

if (import.meta.main) {
  const wallAt = process.argv.indexOf("--wall");
  if (wallAt >= 0) {
    const runs = Number(process.argv[wallAt + 1]) || 20, roots = process.argv.slice(wallAt + 2);
    for (const root of roots) console.log(JSON.stringify({ root, ...hookWall(resolve(root), runs) }));
    process.exit(0);
  }
  const at = process.argv.indexOf("--compare");
  const mode: HookEntryMode = process.argv.includes("--direct") ? "direct" : "bin";
  if (at < 0) { console.log(JSON.stringify(hookSideEffects(resolve(process.argv[2] ?? resolve(import.meta.dir, "..")), mode), null, 1)); process.exit(0); }
  const [a, b] = [process.argv[at + 1], process.argv[at + 2]].map(root => hookSideEffects(resolve(root!), mode));
  const summary = { mode, persistedA: a!.persisted, persistedB: b!.persisted, files: a!.files.length, rows: a!.rows.length, outputs: a!.outputs.length };
  // Equivalence is meaningful only when both roots demonstrably ran and persisted the fixture's events.
  if (!a!.persisted || !b!.persisted) {
    const next = mode === "bin"
      ? "Check the reported persisted events and hook-spool/. Rerun with --direct for partial evidence only. It does not replace the launcher result."
      : "Check the reported persisted events, hook-spool/ and both roots, then rerun with --direct.";
    console.log(JSON.stringify({ ...summary, equivalent: null, reason: "a root did not persist every expected fixture event", eventsA: a!.events, eventsB: b!.events, next }));
    process.exit(2);
  }
  const same = JSON.stringify(a) === JSON.stringify(b);
  console.log(JSON.stringify({ ...summary, equivalent: same }));
  if (!same) {
    console.log(JSON.stringify({ a, b, reason: "the roots produced different comparison records",
      next: "Compare the printed a/b records, fix the differing root or rebuild the stage, then rerun the comparison." }, null, 1));
    process.exit(1);
  }
}
