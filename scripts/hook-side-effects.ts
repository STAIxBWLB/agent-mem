/**
 * #694 T1 AC2: run the same hook events through a root's unchanged bin/amem.js in a private home and print
 * a normalized record of side effects: memory-home file tree, capture rows and stdout, with volatile
 * ids, times, pids and the private root path replaced. Compare two roots with --compare <rootA> <rootB>.
 * Subprocess runs only: in-process tests import src/ directly and are not AC2 evidence.
 */
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { hookEvents, hookFixture } from "../test/fakes/hooks-fixture.ts";

// Project keys and machine ids derive from each fixture's random temp cwd, never from the entry under test.
const volatile = /\b[0-9a-f]{32,64}\b|\b[0-9a-f]{16}\b|@[0-9a-f]{8}\b|\d{4}-\d{2}-\d{2}T[\d:.]+Z|\b1[78]\d{11}\b/g;

export function hookSideEffects(root: string, options: { drainWaitMs?: number; functional?: boolean } = {}) {
  const f = hookFixture(), bin = resolve(root, "bin/amem.js");
  const scrub = (value: string) => value.split(f.root).join("<root>").replace(volatile, "<v>");
  // Functional mode: the same subprocess hook path with the fixture's 2000 ms host deadline, so the drain is not a
  // race against the 140 ms budget on a loaded runner. It imports this root's src/hooks.ts (the bundle in a stage).
  const entry = join(f.root, "functional-hook.ts");
  if (options.functional) writeFileSync(entry, `import { hookMain } from ${JSON.stringify(resolve(root, "src/hooks.ts"))};const startedAt=performance.now();const output=await hookMain(process.argv.slice(2),startedAt,{deadlineMs:2000});if(output)console.log(output);`, { mode: 0o600 });
  const argv = (event: string) => options.functional ? [process.execPath, "--smol", entry, event] : [bin, "hook", event];
  try {
    const transcript = join(f.root, "transcript.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "ai-title", aiTitle: "ac2 title" }) + "\n");
    const outputs: { event: string; exit: number | null; stdout: string }[] = [];
    for (const event of hookEvents) {
      const payload = { session_id: "ac2", hook_event_name: event, cwd: f.cwd, prompt: `ac2 prompt ${event}`, tool_name: "Bash",
        tool_input: { command: "echo ac2" }, tool_response: { stdout: "ac2" }, transcript_path: transcript };
      const result = Bun.spawnSync(argv(event), { cwd: f.cwd, env: f.env, stdin: Buffer.from(JSON.stringify(payload)), stdout: "pipe", stderr: "pipe", timeout: 10000 });
      outputs.push({ event, exit: result.exitCode, stdout: scrub(result.stdout.toString()) });
    }
    Bun.sleepSync(options.drainWaitMs ?? 1500);
    const files: string[] = [], raw: string[] = [];
    const walk = (dir: string) => { for (const name of readdirSync(dir).sort()) { const path = join(dir, name); if (statSync(path).isDirectory()) walk(path); else { raw.push(path); files.push(scrub(relative(f.base, path))); } } };
    walk(f.base);
    const rows: unknown[] = [];
    const db = raw.find(file => file.endsWith("capture.db"));
    if (db) {
      const handle = new Database(db, { readonly: true });
      try {
        const tables = handle.query("select name from sqlite_master where type='table' and sql not like 'CREATE VIRTUAL%' and name not like '%fts%' order by name").all() as { name: string }[];
        for (const { name } of tables) for (const row of handle.query(`select * from "${name}"`).all()) rows.push(scrub(JSON.stringify({ table: name, row })));
      } finally { handle.close(); }
    }
    return { outputs, files: files.sort(), rows: (rows as string[]).sort() };
  } finally { f.close(); }
}

/** Outer wall of the real bin/amem.js hook path plus runtime-start and module-load attribution for one root. */
export function hookWall(root: string, runs: number) {
  const f = hookFixture(), bin = resolve(root, "bin/amem.js"), hooks = resolve(root, "src/hooks.ts");
  const time = (argv: string[], stdin?: string) => { const at = performance.now(); const r = Bun.spawnSync(argv, { cwd: f.cwd, env: f.env, stdin: stdin ? Buffer.from(stdin) : undefined, stdout: "pipe", stderr: "pipe", timeout: 10000 }); if (r.exitCode !== 0) throw new Error("wall run failed"); return performance.now() - at; };
  const p50 = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return Math.round(((s[(s.length - 1) >> 1]! + s[s.length >> 1]!) / 2) * 100) / 100; };
  try {
    const wall: number[] = [], runtime: number[] = [], load: number[] = [];
    for (let run = 0; run < runs; run++) {
      const payload = JSON.stringify({ session_id: "wall", hook_event_name: "PostToolUse", cwd: f.cwd, tool_name: "Bash", tool_input: { command: "echo " + run }, tool_response: { stdout: "ok" } });
      wall.push(time([bin, "hook", "PostToolUse"], payload));
      runtime.push(time([process.execPath, "--smol", "-e", "0"]));
      load.push(time([process.execPath, "--smol", "-e", `await import(${JSON.stringify(hooks)})`]));
    }
    return { runs, outerWallP50: p50(wall), runtimeStartP50: p50(runtime), moduleLoadP50: Math.round((p50(load) - p50(runtime)) * 100) / 100,
      handlerP50: Math.round((p50(wall) - p50(load)) * 100) / 100 };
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
  if (at < 0) { console.log(JSON.stringify(hookSideEffects(process.argv[2] ?? resolve(import.meta.dir, "..")), null, 1)); process.exit(0); }
  const functional = process.argv.includes("--functional");
  const [a, b] = [process.argv[at + 1], process.argv[at + 2]].map(root => hookSideEffects(resolve(root!), { functional }));
  const same = JSON.stringify(a) === JSON.stringify(b);
  console.log(JSON.stringify({ equivalent: same, files: a!.files.length, rows: a!.rows.length, outputs: a!.outputs.length,
    captureDb: a!.files.some(file => file.endsWith("capture.db")), spool: a!.files.filter(file => file.startsWith("hook-spool/")).length }));
  if (!same) { console.log(JSON.stringify({ a, b }, null, 1)); process.exit(1); }
}
