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

function runHookChild(root: string, context: string, argv: string[], fixture: ReturnType<typeof hookFixture>, stdin?: Buffer) {
  const failure = (cause: string) => new Error(
    `hook-side-effects ${context} in ${root}: ${cause}. Check the root's bin/amem.js and src/hooks.ts, fix the reported error, and rerun.`,
  );
  let child;
  try {
    child = Bun.spawnSync(argv, { cwd: fixture.cwd, env: fixture.env, stdin, stdout: "pipe", stderr: "pipe", timeout: 10000 });
  } catch (error) {
    throw failure(`could not start the child: ${String(error).slice(0, 200)}`);
  }
  if (child.exitCode !== 0) {
    const diagnostic = child.stderr.toString();
    const errorAt = diagnostic.search(/^(?:\w*Error|error):/m);
    const stderr = (errorAt < 0 ? diagnostic.slice(-400) : diagnostic.slice(errorAt, errorAt + 400)).trim();
    throw failure(`exit ${child.exitCode}, signal ${child.signalCode ?? "none"}, stderr: ${stderr || "(empty)"}`);
  }
  return child;
}

export function hookSideEffects(root: string, mode: HookEntryMode, options: { drainWaitMs?: number } = {}) {
  const f = hookFixture(), bin = resolve(root, "bin/amem.js");
  const scrub = (value: string) => value.split(f.root).join("<root>").replace(volatile, "<v>");
  const entry = join(f.root, "direct-hook.ts");
  const argv = (event: string) => mode === "direct" ? [process.execPath, "--smol", entry, event] : [bin, "hook", event];
  try {
    if (mode === "direct") writeFileSync(entry, `import { hookMain } from ${JSON.stringify(resolve(root, "src/hooks.ts"))};const startedAt=performance.now();const output=await hookMain(process.argv.slice(2),startedAt,{deadlineMs:2000});if(output)console.log(output);`, { mode: 0o600 });
    const transcript = join(f.root, "transcript.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "ai-title", aiTitle: "ac2 title" }) + "\n");
    const outputs: { event: string; exit: number | null; stdout: string }[] = [];
    for (const event of hookEvents) {
      const payload = { session_id: "ac2", hook_event_name: event, cwd: f.cwd, prompt: `ac2 prompt ${event}`, tool_name: "Bash",
        tool_input: { command: "echo ac2" }, tool_response: { stdout: "ac2" }, transcript_path: transcript };
      const result = runHookChild(root, `${mode} ${event}`, argv(event), f, Buffer.from(JSON.stringify(payload)));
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
    runHookChild(root, `--wall stage ${stage} (PostToolUse)`, argv, f, stdin ? Buffer.from(stdin) : undefined);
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
  function runFixture<T>(root: string, run: () => T): T {
    try { return run(); }
    catch (error) {
      if (!(error instanceof Error) || !("code" in error)) throw error;
      throw new Error(`Could not read or write the hook fixture for ${root}: ${error.message}. Fix the reported fixture or filesystem error and rerun bun scripts/hook-side-effects.ts with the same arguments.`);
    }
  }
  const requireRoots = (roots: (string | undefined)[], usage: string): string[] =>
    roots.map(root => {
      if (!root || root.startsWith("--")) throw new Error(`Missing a root path. Rerun bun scripts/hook-side-effects.ts ${usage}.`);
      return resolve(root);
    });
  const wallAt = process.argv.indexOf("--wall");
  if (wallAt >= 0) {
    const runs = Number(process.argv[wallAt + 1]);
    const usage = "--wall <positive run count> <root> [<root> ...]";
    if (!Number.isSafeInteger(runs) || runs < 1) throw new Error(`Invalid or missing run count. Rerun bun scripts/hook-side-effects.ts ${usage}.`);
    const roots = requireRoots([process.argv[wallAt + 2], ...process.argv.slice(wallAt + 3)], usage);
    for (const root of roots) console.log(JSON.stringify({ root, ...runFixture(root, () => hookWall(root, runs)) }));
    process.exit(0);
  }
  const at = process.argv.indexOf("--compare");
  const mode: HookEntryMode = process.argv.includes("--direct") ? "direct" : "bin";
  if (at < 0) {
    const root = resolve(process.argv.slice(2).find(arg => !arg.startsWith("--")) ?? resolve(import.meta.dir, ".."));
    console.log(JSON.stringify(runFixture(root, () => hookSideEffects(root, mode)), null, 1));
    process.exit(0);
  }
  const roots = requireRoots([process.argv[at + 1], process.argv[at + 2]], "--compare <source> <stage> [--direct]");
  const [a, b] = roots.map(root => runFixture(root, () => hookSideEffects(root, mode)));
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
