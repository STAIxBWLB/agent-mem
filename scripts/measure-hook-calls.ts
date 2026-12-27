/**
 * #698 T1 (measurement only): per-call hook cost attribution with the command line `amem setup` installs,
 * `bun --smol <root>/bin/amem.js hook <Event>` (src/setup.ts:268), so bin/amem.js does not re-exec.
 *
 * One harness. Each call runs as a child with a BUN_OPTIONS preload that records numeric marks only:
 * the existing literal anchors from test/fakes/hook-stage-preload.ts plus the few below, each validated to
 * occur exactly once in the source before any run. Per event and project-cache state (miss, hit) it reports
 * every stage's p50, its share of the p50 outer wall and its rank, and names any stage at or above a quarter.
 *
 * --startup-gap explains why one `bun --smol` start measured 4 ms in #694 and about 36-42 ms in #694 T1.
 * --inventory lists every launch command `amem setup` writes per host and whether it carries --smol.
 * --hook-exec runs one cell set on a hook launch argv of its own (a JSON array, `hook <event>` appended), with
 * --hook-env (a JSON object) and --label: #1068 times a compiled hook beside the installed command line. A compiled
 * executable takes no BUN_OPTIONS preload, so a --hook-exec cell carries no stage marks; it reports the outer wall
 * p50/p95, the hook's own peak RSS from its metrics row and whether each call drained its capture. Every arm runs under
 * one series HOME with XDG_CACHE_HOME under it, and the count is the platform cache Bun writes there, in whichever of its
 * three locations the start picks: the JIT hook writes it under XDG, and so does the worker a drain starts, because the
 * product hands that worker PATH, HOME and AMEM_HOME only and no XDG variable, which on Linux moves the cache to
 * `.bun/install/cache`. All three locations are counted, so both starts are read on either platform.
 * The project resolver probe disables caching. The installed dispatcher runs first, then a functional JIT start loads
 * the completion path under the same HOME. Each runs in a fresh fixture. A subsequent sweep must leave the count
 * stable even if every ordinary call defers. Attribution still measures a single real start in an independent home.
 * Only a fully compiled arm may leave it at 0. A call whose write-open was contended spools and exits
 * before the schema exists, so a pending spool with 0 capture rows keeps its place as an incomplete call.
 * --out writes every emitted row to one JSON array, and --compare-with <that file> compares this arm's timed calls one
 * by one against it: same event, same cache state, same position in the series, on what each call did (exit, signal,
 * masked stdout and stderr, home paths, the row it wrote, spool count, metric row) and never on how long it took. A cell
 * the reference never recorded counts as a failed comparison, and the run exits 1 rather than let a series stand for a
 * baseline it was not measured against. Every timed call keeps its place, including failures and timeouts.
 * A --hook-env may not set HOME, XDG_CACHE_HOME, AMEM_HOME,
 * AGENTHUB_HOME or XDG_CONFIG_HOME: those decide where the hook stores its capture, so an arm free to move them would be
 * timed against a home the comparison does not read. It may not set BUN_RUNTIME_TRANSPILER_CACHE_PATH either, because
 * the series counts the cache its own processes write under the series home.
 * No product code changes; nothing here runs on a capture path.
 * ponytail: marks are wall-clock points in one process; overlapping async stages are reported as intervals, not
 * exclusive slices, so shares can sum above 100%. Upgrade: a per-stage exclusive-time sampler if ranking needs it.
 */
import { deepStrictEqual, throws } from "node:assert";
import { Database } from "bun:sqlite";
import { accessSync, constants, existsSync, linkSync, symlinkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readHookSpoolStatus } from "../src/hook-spool.ts";
import { realPath } from "../src/memory/platform.ts";
import { hookFixture } from "../test/fakes/hooks-fixture.ts";
import { instrument, instrumentedFiles, nativeCommandKind } from "./hook-call-marks.ts";
import { fixtureStopPhase, transpilerCacheFiles, callOutcome, ownRowOf, captureRows, descriptorFixture, hookProgress, comparableMetric, comparableRow, homePaths, reapProof, type ReapProof, maskVolatile, skipRecorded, type CallOutcome } from "./measure-hook-aot.ts";

export const callEvents = ["PreToolUse", "PostToolUse", "UserPromptSubmit", "SessionStart"] as const;
type CallEvent = typeof callEvents[number];

const CALL_BOUND_MS = 10_000;
const COMPLETION_PRIME = -2;

/** Fail before measuring when any anchor has drifted from the source. */
export function validateCallAnchors(root: string): void {
  for (const file of instrumentedFiles()) instrument(file, readFileSync(join(root, file), "utf8"));
}

function preloadSource(root: string, trace: string, failure: string, workerStages: boolean): string {
  const worker = join(root, "src/session-brief-worker.ts");
  return `const bootAt=performance.timeOrigin+performance.now();
const {appendFileSync,readFileSync}=await import('node:fs');
const {instrument,nativeCommandKind}=await import(${JSON.stringify(join(import.meta.dir, "hook-call-marks.ts"))});
const child=process.argv[1]===${JSON.stringify(worker)},file=${JSON.stringify(trace)};
const samples=[];
const record=(row)=>{if(child)appendFileSync(file,JSON.stringify(row)+'\\n');else if(samples.length<512)samples.push(row);};
const note=(stage,id,outcome)=>record({child,stage,id,outcome,at:performance.timeOrigin+performance.now()});
if(!child)process.on('exit',()=>appendFileSync(file,samples.map(row=>JSON.stringify(row)).join('\\n')+'\\n'));
record({child,stage:'boot',at:bootAt});globalThis.__amemHookStage=note;note('preload');
Bun.plugin({name:'hook-call-marks',setup(b){b.onLoad({filter:/[/]src[/](hooks|hook-spool|hook-project|hook-project-cache|hook-native|session-brief|session-brief-worker)\\.ts$|[/]bin[/]amem\\.js$/},({path})=>{
 const rel=path.endsWith('/bin/amem.js')?'bin/amem.js':'src/'+path.slice(path.lastIndexOf('/src/')+5);
 try{return {loader:path.endsWith('.js')?'js':'ts',contents:instrument(rel,readFileSync(path,'utf8'))};}
 catch(error){appendFileSync(${JSON.stringify(failure)},String(error)+'\\n');throw error;}});}});
const spawn=Bun.spawn.bind(Bun),sync=Bun.spawnSync.bind(Bun);
let nextSpawn=0;
Bun.spawn=(argv,options)=>{
 const args=Array.isArray(argv)?argv:argv.cmd;
 const kind=args.includes(${JSON.stringify(worker)})?'worker':nativeCommandKind(args),id=++nextSpawn;
 note(kind+'-start',id);
 const workerEnv=${workerStages}
  ? {...options?.env,BUN_OPTIONS:process.env.BUN_OPTIONS}
  : {...options?.env};
 const p=spawn(argv,kind==='worker'?{...options,env:workerEnv}:options);
 void p.exited.then(()=>note(kind+'-end',id,p.signalCode==='SIGKILL'?'killed':p.signalCode?'signaled':'exited'));
 return p;
};
Bun.spawnSync=(argv,options)=>{
 const kind=nativeCommandKind(Array.isArray(argv)?argv:argv.cmd),id=++nextSpawn;
 note(kind+'-start',id);
 const result=sync(argv,options);
 note(kind+'-end',id);
 return result;
};
note("preload-ready");`;
}

/** Child stderr from the error line (Bun prints the code frame first), else its end; at most 400 characters. */
function stderrExcerpt(diagnostic: string): string {
  const errorAt = diagnostic.search(/^(?:\w*Error|error):/m);
  return (errorAt < 0 ? diagnostic.slice(-400) : diagnostic.slice(errorAt, errorAt + 400)).trim() || "(empty)";
}

export interface CallSample { reap?: ReapProof[]; descriptor?: ReturnType<typeof descriptorFixture>; hookRuntime?: string; handlerMs?: number; run?: number; projectCache?: "miss" | "hit"; event: CallEvent; cache: "miss" | "hit"; wallMs: number; stdoutBytes?: number; stopPhase?: ReturnType<typeof fixtureStopPhase>; spoolBefore: { active: number; reserve: number }; cwdEntries: number; transpilerFiles?: number; captureRowsBefore: 0; captureRowsAfter?: number; captureUnreadable?: string[]; stdout?: string; stderr?: string; home?: string[]; rows?: string[]; ownRow?: string; metric?: string; spoolAfter?: number; outcome?: CallOutcome; exit: number | null; signal?: string | number | null; failure?: string; rssMB?: number; rawRssMB?: number; drainSkipped?: boolean; marks: { child: boolean; stage: string; ms: number; id?: number; outcome?: string }[] }

/** A hook launch argv measured as its own arm; a compiled executable cannot take the BUN_OPTIONS preload. */
// preparedHome is private to the packed-install test. The CLI cannot supply a fixture HOME.
export interface HookLaunch { preparedHome?: string; stopDiagnostics?: boolean; argv: readonly string[]; env?: Record<string, string>; label?: string }

/** Rows this fixture's capture files hold; a file the reader cannot see rows in is named instead of failing the run. */
export function captureRowsInFixture(base: string): { rows: number; unreadable: string[] } {
  if (!existsSync(base)) return { rows: 0, unreadable: [] };
  const files = readdirSync(base, { recursive: true, encoding: "utf8" }).filter(path => /(?:^|[\\/])capture\.db$/.test(path));
  let rows = 0;
  const unreadable: string[] = [];
  for (const path of files) {
    const count = rowsInCaptureFile(join(base, path));
    if (count === undefined) unreadable.push(path);
    else rows += count;
  }
  return { rows, unreadable };
}

const captureCount = (db: Database): number => (db.query("SELECT count(*) AS count FROM rows").get() as { count: number }).count;

/**
 * A 0-byte file holds no rows: a contended write-open spools and exits before the schema exists, which is the hook's
 * fail-open path, not a read error. A non-zero file can still hide its `rows` table in a live writer's WAL, so that
 * one is retried briefly and then reported unreadable; neither state may fail the run, because the product permits
 * both and the sample's spool count is what tells a spooled capture from a lost one.
 */
function rowsInCaptureFile(file: string): number | undefined {
  if (statSync(file).size === 0) return 0;
  const deadline = performance.now() + 1000;
  for (;;) {
    try {
      const db = new Database(file, { readonly: true });
      try { db.run("PRAGMA busy_timeout = 500"); return captureCount(db); }
      finally { db.close(); }
    } catch (error) { if (!/no such table/i.test(String(error))) return undefined; }
    if (performance.now() >= deadline) return undefined;
    Bun.sleepSync(25);
  }
}

const scriptEntry = (part: unknown) => typeof part === "string" && /\.(?:ts|tsx|js|mjs|cjs)$/.test(part);
const jitParent = (launch?: HookLaunch) => !launch || launch.argv.some(scriptEntry);

/** Whether a start of this arm compiles TypeScript at run time, and so has a platform cache to warm. */
export function hasJitStart(launch?: HookLaunch, event?: CallEvent): boolean {
  if (jitParent(launch)) return true;
  const worker = event === "SessionStart" ? undefined : launch?.env?.AMEM_HOOK_WORKER;
  let parsed: unknown;
  try { parsed = typeof worker === "string" ? JSON.parse(worker) : undefined; } catch { parsed = undefined; }
  return Array.isArray(parsed) && parsed.some(scriptEntry);
}

function assertWarmCache(actual: number, expected: number, context = ""): void {
  if (actual !== expected) {
    throw new Error(`Bun's platform transpiler cache under the series home changed during the series${context} (expected ${expected} files, found ${actual}). Check which start compiled something new and rerun with a fresh series.`);
  }
}

/** The last `kind:"hook"` row the call itself wrote; peak RSS, the drain decision and the compared cells live there. */
function lastHookRow(base: string): Record<string, unknown> | undefined {
  const path = join(base, "metrics.jsonl");
  if (!existsSync(path)) return undefined;
  const rows = readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(line => { try { return JSON.parse(line) as Record<string, unknown>; } catch { return undefined; } });
  return [...rows].reverse().find(entry => entry?.kind === "hook");
}

/** Runs one installed-form hook call and returns its marks relative to the parent's spawn. */
async function runCall(root: string, f: ReturnType<typeof hookFixture>, event: CallEvent, cache: "miss" | "hit", run: number,
  preload: string | undefined, trace: string, failure: string, cacheHome: string, expectedCacheFiles?: number, launch?: HookLaunch,
  onRow?: (row: Record<string, unknown>) => void): Promise<CallSample> {
  const cwdEntries = readdirSync(f.cwd).length;
  const spool = readHookSpoolStatus(f.base);
  const spoolBefore = { active: spool.active.files, reserve: spool.reserve.files };
  if (!spool.complete || spoolBefore.active !== 0 || spoolBefore.reserve !== 0) {
    throw new Error("The fresh fixture has unexpected spool occupancy; check the cache warmup and rerun the measurement.");
  }
  // No database in a fresh home proves zero capture rows without opening a store.
  if (existsSync(f.base) && readdirSync(f.base, { recursive: true, encoding: "utf8" }).some(path => /(?:^|[\\/])capture\.db(?:-|$)/.test(path))) {
    throw new Error("The fresh fixture already has a capture database; inspect project-cache warmup and rerun with a clean fixture.");
  }
  // The count reads the platform cache Bun writes under the series home: the JIT hook writes it, and so does the worker
  // every arm spawns, because hooks.ts hands that worker PATH, HOME and AMEM_HOME only. A fully compiled arm writes
  // none, and 0 is then its figure rather than a missing one.
  const transpilerFiles = transpilerCacheFiles(cacheHome);
  if (expectedCacheFiles !== undefined) assertWarmCache(transpilerFiles, expectedCacheFiles, ` before ${event} ${cache} run ${run}`);
  writeFileSync(trace, "", { mode: 0o600 });
  const payload = { session_id: `calls-${run}`, hook_event_name: event, cwd: f.cwd, prompt: `call ${run}`, tool_name: "Bash", tool_input: { command: `echo ${run}` }, tool_response: { stdout: "ok" } };
  // #1213: the real dispatcher warms bin/amem.js -> require("../src/hook-runtime.ts").
  // Its 140 ms can expire before session-brief-worker.ts reaches the lazy capture and
  // brief imports. Use the installed package's host port only for the untimed prime.
  // The real hook and worker select the imports and their respective cache directories.
  const bun = launch && launch.argv.length > 1 && scriptEntry(launch.argv.at(-1))
    ? launch.argv.slice(0, -1) : [process.execPath, "--smol"];
  const argv = run === COMPLETION_PRIME ? [...bun, "-e", `
    const { hookMain } = await import(${JSON.stringify(join(root, "src/hooks.ts"))});
    await hookMain([${JSON.stringify(event)}], performance.now(), { deadlineMs: 5000 });
  `] : launch ? [...launch.argv, "hook", event] : [process.execPath, "--smol", join(root, "bin/amem.js"), "hook", event];
  // A real hook inherits the person's TMPDIR, and Bun's start cost grows with the number of entries in it. The child
  // gets the caller's directory, so the header's count describes the one the child started under, and TMPDIR=<small>
  // reruns the whole series as the small-directory control the macOS reading needs.
  const childTmpdir = process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {};
  const env: NodeJS.ProcessEnv = launch
    ? { ...f.env, ...childTmpdir, ...launch.env }
    : { ...f.env, ...childTmpdir, ...(preload ? { BUN_OPTIONS: `--preload=${preload}` } : {}) };
  // For a compiled parent with a JIT worker, only the worker may fill the cache.
  // The worker receives PATH, HOME and AMEM_HOME and never inherits this override.
  if (run === COMPLETION_PRIME && !jitParent(launch)) env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = "0";
  const started = performance.timeOrigin + performance.now();
  const result = Bun.spawnSync(argv, { cwd: f.cwd, env,
    stdin: Buffer.from(JSON.stringify(payload)), stdout: "pipe", stderr: "pipe", timeout: CALL_BOUND_MS });
  const wallMs = performance.timeOrigin + performance.now() - started;
  // A failed child can also compile a module. Count before any preload or trace error can escape.
  const filesAfter = expectedCacheFiles === undefined ? undefined : transpilerCacheFiles(cacheHome);
  const sample: CallSample = { event, cache, run, wallMs, spoolBefore, cwdEntries, transpilerFiles, captureRowsBefore: 0, exit: result.exitCode, signal: result.signalCode ?? null, marks: [] };
  try {
    const anchorFailure = readFileSync(failure, "utf8").trim();
    if (anchorFailure) throw new Error(`measure-hook-calls ${event} ${cache} run ${run}: preload anchor failed: ${anchorFailure}`);
    if ((run < 0 || preload) && (result.exitCode !== 0 || result.signalCode)) {
      throw new Error(`measure-hook-calls ${event} ${cache} warmup or preload failed: ${stderrExcerpt(result.stderr.toString())}`);
    }
    if (preload) sample.marks = readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { child: boolean; stage: string; at: number; id?: number; outcome?: string })
      .map(row => ({ child: row.child, stage: row.stage, id: row.id, outcome: row.outcome, ms: Math.round((row.at - started) * 100) / 100 }));
    const hookRow = lastHookRow(f.base);
    if (launch?.stopDiagnostics) Object.assign(sample, {
      stdoutBytes: result.stdout.byteLength,
      stopPhase: fixtureStopPhase(event, result.stdout.toString(), hookRow),
    });
    if (hookRow) {
      sample.metric = comparableMetric(hookRow);
      sample.reap = reapProof(hookRow);
      if (typeof hookRow.hookRuntime === "string") sample.hookRuntime = hookRow.hookRuntime;
      if (typeof hookRow.wallMs === "number") sample.handlerMs = hookRow.wallMs;
      Object.assign(sample, hookProgress(hookRow), { rssMB: typeof hookRow.rssMB === "number" ? hookRow.rssMB : undefined, rawRssMB: typeof hookRow.rawRssMB === "number" ? hookRow.rawRssMB : undefined, drainSkipped: skipRecorded(hookRow) });
    }
    // The functional prime must complete on its own, before any recovery callback.
    if (run === COMPLETION_PRIME && hookRow?.abandonedChildren)
      throw new Error(`JIT completion prime abandoned a worker for ${event} ${cache}. Inspect the hook worker before timing.`);
    if (run >= 0 || launch?.preparedHome || launch?.env?.AMEM_REAP_DIAGNOSTIC === "1" || hasJitStart(launch, event)) {
      sample.descriptor = descriptorFixture(f.base);
      const after = readHookSpoolStatus(f.base);
      if (after.complete) sample.spoolAfter = after.active.files + after.reserve.files;
      const capture = captureRowsInFixture(f.base);
      sample.captureRowsAfter = capture.rows;
      if (capture.unreadable.length) sample.captureUnreadable = capture.unreadable;
      sample.stdout = maskVolatile(result.stdout.toString(), f.root);
      sample.stderr = maskVolatile(result.stderr.toString(), f.root);
      if (sample.exit !== 0 || sample.signal !== null) {
        sample.failure = `exit ${sample.exit} signal ${sample.signal ?? "none"}: ${stderrExcerpt(sample.stderr)}`;
      }
      // The home is listed before the row read: opening a store could add a file of its own to the listing.
      sample.home = homePaths(f.base);
      try {
        // A fresh SessionStart queues its only row without creating a machine or a database.
        const written = run === COMPLETION_PRIME && event === "SessionStart" && !existsSync(join(f.base, "machine.json"))
          ? [] : await captureRows(f);
        sample.rows = written.map(comparableRow).sort();
        sample.ownRow = ownRowOf(written, event, run);
      } catch {
        sample.captureUnreadable ??= ["capture.db"];
      }
      sample.outcome = timedOutcome(sample);
    }
  } finally {
    // Preserve the original failure if observation stopped before a full outcome was available.
    if (filesAfter !== expectedCacheFiles) {
      onRow?.({ kind: "cache-change", event, cache, run, outcome: sample.outcome ?? "unfinished", expected: expectedCacheFiles, actual: filesAfter });
    }
  }
  if (expectedCacheFiles !== undefined && filesAfter !== undefined) {
    assertWarmCache(filesAfter, expectedCacheFiles, ` on ${event} ${cache} run ${run} (${sample.outcome})`);
  }
  return sample;
}

const first = (s: CallSample, stage: string, child = false) => s.marks.find(m => m.child === child && m.stage === stage)?.ms;
const last = (s: CallSample, stage: string, child = false) => [...s.marks].reverse().find(m => m.child === child && m.stage === stage)?.ms;
function spawnIntervals(sample: CallSample, kind: "git" | "native" | "worker") {
  const starts = new Map<number, number>();
  const intervals: { start: number; end: number; outcome?: string }[] = [];
  for (const mark of sample.marks) {
    if (mark.child || mark.id === undefined) continue;
    if (mark.stage === `${kind}-start`) starts.set(mark.id, mark.ms);
    if (mark.stage === `${kind}-end`) {
      const start = starts.get(mark.id);
      if (start !== undefined) {
        intervals.push({ start, end: mark.ms, outcome: mark.outcome });
        starts.delete(mark.id);
      }
    }
  }
  return { intervals, incomplete: starts.size };
}

function intervalUnion(intervals: readonly { start: number; end: number }[]): number {
  let total = 0, end = -Infinity;
  for (const next of [...intervals].sort((a, b) => a.start - b.start)) {
    total += Math.max(0, next.end - Math.max(end, next.start));
    end = Math.max(end, next.end);
  }
  return Math.round(total * 100) / 100;
}

/** Boundaries shared by stage durations and wall coverage. */
function stageBounds(s: CallSample): Record<string, readonly [number | undefined, number | undefined]> {
  const output = last(s, "output-ready"), outputDone = first(s, "output-done");
  return {
    "runtime start": [0, first(s, "boot")],
    "measurement preload": [first(s, "boot"), first(s, "preload")],
    "module load": [first(s, "module-start"), first(s, "module-done")],
    "stdin intake": [first(s, "intake-start"), first(s, "intake-done")],
    "project resolution": [first(s, "identity-start"), last(s, "identity-reaped")],
    ...(s.event === "SessionStart" ? {
      "metadata wait (containing)": [first(s, "parent-project-start"), first(s, "parent-project-done")] as const,
      "brief build": [first(s, "parent-brief-start"), first(s, "parent-brief-done")] as const,
      "context screen": [first(s, "parent-brief-done"), first(s, "parent-context-ready")] as const,
    } : {}),
    "screen": [first(s, "screen-start"), first(s, "screen-done")],
    "spool write": [first(s, "screen-done"), first(s, "session-stage-done") ?? first(s, "stage-done")],
    "output": [output, outputDone],
    "exit after launcher": [outputDone, s.wallMs],
  };
}

/** Stage intervals for one call. Missing marks yield undefined (not measured). */
export function callStages(s: CallSample): Record<string, number | undefined> {
  const worker = spawnIntervals(s, "worker");
  const diff = (a?: number, b?: number) => a !== undefined && b !== undefined ? Math.round((b - a) * 100) / 100 : undefined;
  const git = spawnIntervals(s, "git"), native = spawnIntervals(s, "native");
  return {
    ...Object.fromEntries(Object.entries(stageBounds(s)).map(([stage, [start, end]]) => [stage, diff(start, end)])),
    "project git spawns (count)": git.intervals.length + git.incomplete,
    "project git spawns (ms)": git.incomplete ? undefined : intervalUnion(git.intervals),
    "other native spawns (count)": native.intervals.length + native.incomplete,
    "other native spawns (ms)": native.incomplete ? undefined : intervalUnion(native.intervals),
    "worker spawn to reap": worker.intervals.length && !worker.incomplete ? intervalUnion(worker.intervals) : undefined,
  };
}

function unattributedWall(sample: CallSample): number {
  const measured = Object.values(stageBounds(sample)).flatMap(([start, end]) =>
    start === undefined || end === undefined ? [] : [{ start, end }]);
  for (const kind of ["git", "native", "worker"] as const) {
    measured.push(...spawnIntervals(sample, kind).intervals);
  }
  const clipped = measured.map(({ start, end }) => ({
    start: Math.min(sample.wallMs, Math.max(0, start)),
    end: Math.min(sample.wallMs, Math.max(0, end)),
  }));
  return Math.max(0, sample.wallMs - intervalUnion(clipped));
}

const p50 = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? Math.round(((s[(s.length - 1) >> 1]! + s[s.length >> 1]!) / 2) * 100) / 100 : undefined; };
/** Nearest-rank p95: the smallest observed value at or above 95% of the series. */
const p95 = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? Math.round(s[Math.max(0, Math.ceil(s.length * 0.95) - 1)]! * 100) / 100 : undefined; };

export function summarize(samples: CallSample[], launch?: HookLaunch) {
  const outer = p50(samples.map(s => s.wallMs))!;
  const unattributedP50 = p50(samples.map(unattributedWall))!;
  const workerOutcomes = { exited: 0, killed: 0, signaled: 0, unreaped: 0, deadline: 0, captureConfirmed: 0 };
  for (const sample of samples) {
    const worker = spawnIntervals(sample, "worker");
    workerOutcomes.unreaped += worker.incomplete;
    for (const interval of worker.intervals) {
      if (interval.outcome === "killed") workerOutcomes.killed++;
      else if (interval.outcome === "signaled") workerOutcomes.signaled++;
      else workerOutcomes.exited++;
    }
    if (first(sample, "worker-deadline") !== undefined) workerOutcomes.deadline++;
    if (first(sample, "worker-capture-confirmed") !== undefined) workerOutcomes.captureConfirmed++;
  }
  const per = samples.map(callStages), names = Object.keys(per[0] ?? {});
  const stages = names.map(stage => {
    const values = per.map(row => row[stage]).filter((v): v is number => v !== undefined);
    const value = p50(values), counting = stage.endsWith("(count)") || stage.endsWith("(ms)");
    return { stage, p50: value, ran: `${values.length}/${samples.length}`, share: value === undefined || counting ? undefined : Math.round(value / outer * 1000) / 10 };
  });
  const ranked = stages.filter(s => s.share !== undefined && s.ran === `${samples.length}/${samples.length}`).sort((a, b) => b.share! - a.share!);
  ranked.forEach((s, i) => Object.assign(s, { rank: i + 1 }));
  return { ...(launch ? { label: launch.label, hookExec: launch.argv } : {}), event: samples[0]!.event, cache: samples[0]!.cache, runs: samples.length, outerWallP50: outer, outerWallP95: p95(samples.map(s => s.wallMs)), spoolBefore: samples[0]!.spoolBefore, captureRowsBefore: 0, transpilerFiles: samples[0]!.transpilerFiles, cwdEntries: [...new Set(samples.map(s => s.cwdEntries))], workerOutcomes, projectHitsVerified: samples.filter(s => s.projectCache === "hit").length, cacheHitsObserved: samples.filter(s => first(s, "project-cache-hit") !== undefined).length,
    rssP50: p50(samples.flatMap(s => s.rssMB === undefined ? [] : [s.rssMB])), rssP95: p95(samples.flatMap(s => s.rssMB === undefined ? [] : [s.rssMB])),
    rawRssP50: p50(samples.flatMap(s => s.rawRssMB === undefined ? [] : [s.rawRssMB])), rawRssP95: p95(samples.flatMap(s => s.rawRssMB === undefined ? [] : [s.rawRssMB])),
    rssObserved: `${samples.filter(s => s.rssMB !== undefined).length}/${samples.length}`,
    drained: samples.filter(s => (s.captureRowsAfter ?? 0) > 0 && (s.spoolAfter ?? 1) === 0).length,
    pending: samples.filter(s => s.spoolAfter !== undefined && s.spoolAfter !== 0).length,
    captureUnreadable: samples.filter(s => s.captureUnreadable !== undefined).length,
    drainSkipped: samples.filter(s => s.drainSkipped === true).length,
    ownRows: samples.filter(s => s.ownRow === "exactly-one").length,
    outcomes: { complete: samples.filter(s => (s.outcome ?? "complete") === "complete").length, hostStall: samples.filter(s => s.outcome === "host-stall").length, unfinished: samples.filter(s => s.outcome === "unfinished").length }, stages,
    unattributedP50, unattributedShare: Math.round(unattributedP50 / outer * 1000) / 10,
    quarterStages: ranked.filter(s => s.share! >= 25).map(s => s.stage) };
}

function summarizeWorker(samples: CallSample[], control: CallSample[]) {
  const stages = samples.map(sample => {
    const spawn = spawnIntervals(sample, "worker").intervals[0];
    const stamp = (name: string) => first(sample, name, true);
    const span = (start?: number, end?: number) => start !== undefined && end !== undefined && end >= start ? end - start : undefined;
    return {
      "runtime start": span(spawn?.start, stamp("boot")),
      "measurement preload": span(stamp("boot"), stamp("preload-ready")),
      "static module load": span(stamp("preload-ready"), stamp("entry")),
      "capture module import": span(stamp("worker-store-import-start"), stamp("worker-store-import-done")),
      "stdin read": span(stamp("worker-stdin-start"), stamp("worker-stdin-done")),
      "drain and capture write": span(stamp("worker-drain-start"), stamp("worker-drain-done")),
      "reply write": span(stamp("worker-reply-start"), stamp("worker-reply-done")),
      "reply to exit request": span(stamp("worker-reply-done"), stamp("worker-exit")),
      "exit request to parent reap": span(stamp("worker-exit"), spawn?.end),
      "spawn to parent reap": span(spawn?.start, spawn?.end),
    };
  });
  const timings = Object.keys(stages[0]!).map(stage => {
    const values = stages.map(row => row[stage as keyof typeof row]).filter(value => value !== undefined);
    return { stage, p50: p50(values), observed: values.length };
  });
  const withPreload = p50(samples.map(sample => sample.wallMs))!;
  const withoutPreload = p50(control.map(sample => sample.wallMs))!;
  return { event: samples[0]!.event, cache: samples[0]!.cache, runs: samples.length, withPreload, withoutPreload,
    overhead: Math.round((withPreload - withoutPreload) * 100) / 100, timings,
    controlCaptured: control.filter(sample => sample.captureRowsAfter === 1).length,
    controlPending: control.filter(sample => sample.spoolAfter !== 0).length,
    controlStdoutNonempty: control.filter(sample => sample.stdout !== "").length };
}

/** The cells AC4 compares for one call: what it did and left behind, never how long it took. */
const TIMED_CELLS: readonly [string, (s: CallSample) => unknown][] = [
  ["exit", s => s.exit], ["signal", s => s.signal], ["stdout", s => s.stdout], ["stderr", s => s.stderr],
  ["home paths", s => s.home], ["capture rows", s => s.rows], ["own row", s => s.ownRow], ["spool after", s => s.spoolAfter],
  ["metric", s => s.metric],
];

function timedOutcome(row: CallSample): CallOutcome {
  if (!Array.isArray(row.rows) || row.captureRowsAfter !== row.rows.length) return "unfinished";
  return callOutcome(row);
}

export interface TimedComparison { event: CallEvent; cache: "miss" | "hit"; run: number; reference: string; arm: string; equal: boolean; differing: string[]; incomplete: string[] }

/**
 * One timed call against the JIT call with the same event, cache state and position in the series. A compiled series may
 * only stand for the baseline when every one of its calls did the same work, so a cell this arm never recorded is a
 * failed comparison rather than a pass: the rows and paths are the evidence the aggregate summary cannot carry.
 */
export function compareTimed(reference: readonly CallSample[], referenceArm: string, candidate: readonly CallSample[], candidateArm: string): TimedComparison[] {
  const groups = new Map<string, { reference: CallSample[]; candidate: CallSample[] }>();
  const group = (key: string) => { const found = groups.get(key) ?? { reference: [], candidate: [] }; groups.set(key, found); return found; };
  for (const row of reference) group(`${row.event}/${row.cache}`).reference.push(row);
  for (const row of candidate) group(`${row.event}/${row.cache}`).candidate.push(row);
  const rows: TimedComparison[] = [];
  for (const [key, pair] of [...groups].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const [event, cache] = key.split("/") as [CallEvent, "miss" | "hit"];
    for (let run = 0; run < Math.max(pair.reference.length, pair.candidate.length); run++) {
      const left = pair.reference[run], right = pair.candidate[run];
      if (!left || !right) {
        rows.push({ event, cache, run, reference: referenceArm, arm: candidateArm, equal: false, differing: [], incomplete: [left ? "candidate call missing" : "reference call missing"] });
        continue;
      }
      const differing: string[] = [], incomplete: string[] = [];
      for (const [name, side] of [["reference", left], ["candidate", right]] as const) {
        const outcome = timedOutcome(side);
        if (outcome !== "complete" || side.outcome !== "complete") incomplete.push(`${name} ${outcome !== "complete" ? outcome : "unconfirmed"}`);
        if (side.run !== run || side.projectCache !== cache) incomplete.push(`${name} run or cache`);
      }
      for (const [name, pick] of TIMED_CELLS) {
        const mine = pick(left), theirs = pick(right);
        if (mine === undefined || theirs === undefined) incomplete.push(name);
        else if (JSON.stringify(mine) !== JSON.stringify(theirs)) differing.push(name);
      }
      rows.push({ event, cache, run, reference: referenceArm, arm: candidateArm, equal: differing.length === 0 && incomplete.length === 0, differing, incomplete });
    }
  }
  return rows;
}

/** The gate the receipt quotes: every compared call equal, and at least one call compared. */
export function timedGate(rows: readonly TimedComparison[]) {
  return { calls: rows.length, equal: rows.filter(row => row.equal).length, differing: rows.filter(row => row.differing.length > 0).length,
    incomplete: rows.filter(row => row.incomplete.length > 0).length, gate: rows.length > 0 && rows.every(row => row.equal) ? "pass" as const : "withheld" as const };
}

/** Resolve aliases by identity before any measurement or output. */
function readReference(file: string, out?: string) {
  const src = statSync(file, { bigint: true });
  const dst = out === undefined ? undefined : statSync(out, { bigint: true, throwIfNoEntry: false });
  if (dst && src.dev === dst.dev && src.ino === dst.ino) throw new Error("--out aliases --compare-with. Choose a separate result file.");
  const records: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(records)) throw new Error("--compare-with expects the JSON array from --out.");
  const samples = records.filter(row => row?.kind === "sample") as CallSample[];
  if (!samples.length) throw new Error("--compare-with contains no timed samples. Supply a measured reference.");
  return { samples, arm: String(records[0]?.label ?? "unlabelled") };
}

function selfCheck(): void {
  const dir = mkdtempSync(join(tmpdir(), "amem-reference-"));
  try {
    const ref = join(dir, "ref"), contents = '[{"label":"jit"},{"kind":"sample"}]';
    writeFileSync(ref, contents);
    linkSync(ref, join(dir, "hard"));
    symlinkSync(ref, join(dir, "soft"));
    for (const name of ["ref", "hard", "soft"]) throws(() => readReference(ref, join(dir, name)), /aliases/);
    deepStrictEqual(readReference(ref, join(dir, "out")).arm, "jit");
    deepStrictEqual(readFileSync(ref, "utf8"), contents);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const mark = (stage: string, id: number, ms: number, outcome?: string) => ({ stage, id, ms, outcome, child: false });
  const sample: CallSample = { event: "PreToolUse", cache: "miss", wallMs: 20, spoolBefore: { active: 0, reserve: 0 }, cwdEntries: 1, transpilerFiles: 1, captureRowsBefore: 0, exit: 0, marks: [
    mark("git-start", 1, 1), mark("git-start", 2, 2), mark("native-start", 3, 3),
    mark("git-end", 1, 4), mark("git-end", 2, 5), mark("native-end", 3, 6),
    mark("worker-start", 4, 7), mark("worker-end", 4, 8, "exited"),
    mark("worker-start", 5, 9), mark("worker-end", 5, 10, "killed"),
  ] };
  const supervisor = ["/bin/sh", "-c", "supervisor", "amem-hook-native", "marker", "1"];
  deepStrictEqual([nativeCommandKind(["git"]), nativeCommandKind([...supervisor, "/usr/bin/git"]),
    nativeCommandKind([...supervisor, "/bin/ps"])], ["git", "git", "native"]);
  const stages = callStages(sample);
  deepStrictEqual([p50([1, 2, 3, 4]), p95([1, 2, 3, 4]), p95(Array.from({ length: 20 }, (_, i) => i + 1))], [2.5, 4, 19]);
  deepStrictEqual([stages["project git spawns (count)"], stages["project git spawns (ms)"],
    stages["other native spawns (count)"], stages["other native spawns (ms)"]], [2, 4, 1, 3]);
  deepStrictEqual(summarize([sample]).workerOutcomes, { exited: 1, killed: 1, signaled: 0, unreaped: 0, deadline: 0, captureConfirmed: 0 });
  deepStrictEqual(summarize([sample]).unattributedP50, 13);
  deepStrictEqual(summarizeWorker([sample], [0, 1, 2, undefined].map(spoolAfter => ({
    ...sample, spoolAfter,
  }))).controlPending, 3);
  const session: CallSample = { ...sample, event: "SessionStart", marks: [
    mark("parent-project-start", 1, 2), mark("identity-start", 1, 3),
    mark("identity-reaped", 1, 6), mark("parent-project-done", 1, 8),
    mark("parent-brief-start", 1, 10), mark("parent-brief-done", 1, 13),
    mark("parent-context-ready", 1, 14),
  ] };
  const sessionStages = callStages(session);
  deepStrictEqual([sessionStages["metadata wait (containing)"], sessionStages["project resolution"],
    sessionStages["brief build"], sessionStages["context screen"]], [6, 3, 3, 1]);
  deepStrictEqual(summarize([session]).unattributedP50, 10);
  const timed: CallSample = { ...sample, run: 0, projectCache: "miss", outcome: "complete", signal: null, stdout: "", stderr: "", home: ["capture.db"],
    rows: ["row-a"], captureRowsAfter: 1, ownRow: "exactly-one", spoolAfter: 0, metric: "[]" };
  const compare = (a: CallSample, b = { ...a }) => compareTimed([a], "jit", [b], "compiled");
  deepStrictEqual(timedGate(compare(timed, { ...timed, wallMs: 30 })).gate, "pass");
  deepStrictEqual(timedGate([]).gate, "withheld");
  deepStrictEqual(timedGate(compareTimed([timed], "jit", [], "compiled")).gate, "withheld");
  for (const event of callEvents.slice(0, 3)) {
    for (const patch of [{ rows: [] }, { rows: undefined }, { ownRow: "none" }, { ownRow: "duplicate" }, { ownRow: "mismatch" },
      { captureRowsAfter: 2 }, { captureUnreadable: ["capture.db"] }, { outcome: "unfinished" as const }, { spoolAfter: 1 },
      { signal: undefined }, { signal: "SIGTERM" }, { exit: 1 }, { projectCache: "hit" as const }, { metric: "none" }]) {
      deepStrictEqual(timedGate(compare({ ...timed, event, ...patch })).gate, "withheld");
    }
  }
  deepStrictEqual(timedGate(compare({ ...timed, event: "SessionStart", captureRowsAfter: 0, rows: [], ownRow: "none", spoolAfter: 1 })).gate, "pass");
  // A row carrying this call's excerpt must also be the only row: a wrong event or a duplicate is not this call's capture.
  deepStrictEqual([
    ownRowOf([{ event: "PreToolUse", excerpt: "echo 1\ncall 1" }], "PreToolUse", 1),
    ownRowOf([{ event: "PreToolUse", excerpt: "call 10" }], "PreToolUse", 1),
    ownRowOf([{ event: "PreToolUse", excerpt: "call 1" }, { event: "PreToolUse", excerpt: "call 1" }], "PreToolUse", 1),
    ownRowOf([{ event: "PostToolUse", excerpt: "call 1" }], "PreToolUse", 1),
    ownRowOf([], "PreToolUse", 1),
  ], ["exactly-one", "mismatch", "duplicate", "mismatch", "none"]);
  deepStrictEqual(compare(timed, { ...timed, signal: undefined })[0]?.incomplete.includes("signal"), true);
  deepStrictEqual(compare(timed, { ...timed, spoolAfter: 1 })[0]?.incomplete.includes("candidate unfinished"), true);
  deepStrictEqual(compare(timed, { ...timed, ownRow: "duplicate" })[0]?.differing, ["own row"]);
  deepStrictEqual(hasJitStart({ argv: ["hook"], env: { AMEM_HOOK_WORKER: '["bun","worker.ts"]' } }, "SessionStart"), false);
  // Only an arm whose starts compile TypeScript has a platform cache to warm.
  deepStrictEqual([
    hasJitStart(), hasJitStart({ argv: ["/stage/dist/amem-hook"] }),
    hasJitStart({ argv: ["/stage/dist/amem-hook"], env: { AMEM_HOOK_WORKER: "[\"/bun\", \"--smol\", \"/stage/src/session-brief-worker.ts\"]" } }),
    hasJitStart({ argv: ["/stage/dist/amem-hook"], env: { AMEM_HOOK_WORKER: "[\"/stage/dist/amem-worker\"]" } }),
    hasJitStart({ argv: ["/stage/dist/amem-hook"], env: { AMEM_HOOK_WORKER: "not json" } }),
  ], [true, false, true, false, false]);
}

/**
 * Probe the product resolver outside the clock. A hit returns without asking Git for anything. The miss
 * control must request Git and cannot publish. This helper disables Bun's transpiler cache: HOME
 * enters hookCaptureScope, so a different home would prime an unusable binding.
 */
function checkProjectCache(root: string, fixture: ReturnType<typeof hookFixture>, cache: "miss" | "hit", launch?: HookLaunch) {
  const script = `import { resolveHookProject } from ${JSON.stringify(join(root, "src/hook-project.ts"))};
import { hookCaptureScope } from ${JSON.stringify(join(root, "src/hook-spool.ts"))};
const cwd = process.cwd(), base = process.env.AMEM_HOME, scope = hookCaptureScope(cwd, base);
if (!scope) throw Error("fixture has no project scope");
const opts = { cwd, base, scope, timeRemaining: () => 2000 };
if (${cache === "hit"}) resolveHookProject(opts);
let requested = false;
try {
  resolveHookProject({ ...opts, publishCache: false, gitRead() { requested = true; throw Error("probe miss"); } });
} catch (e) { if (!requested) throw e; }
console.log(requested ? "miss" : "hit");`;
  const env = { ...fixture.env, ...launch?.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" };
  const before = transpilerCacheFiles(fixture.env.HOME!);
  const result = Bun.spawnSync([process.execPath, "--smol", "-e", script], {
    cwd: fixture.cwd, env, stdout: "pipe", stderr: "pipe", timeout: 10000,
  });
  assertWarmCache(transpilerCacheFiles(fixture.env.HOME!), before);
  const observed = result.stdout.toString().trim();
  if (result.exitCode !== 0 || observed !== cache) {
    throw new Error(`Project cache expected ${cache}, observed ${observed || "no result"}: ${stderrExcerpt(result.stderr.toString())}. Check the isolated fixture and Git lookup.`);
  }
  return observed;
}

/**
 * One untimed call per event and arm, each from a home of its own, counted after the series: the files it leaves are the
 * ones that arm's starts compile, so the figure every sample asserts is tied to a process the arm actually runs. The JIT
 * hook writes it and so does the worker a drain starts; a compiled binary writes none, which is why the fully compiled
 * arm's figure is 0 rather than missing. The call carries the measurement preload exactly when the timed calls do, so
 * the two counts differ only by the states and events the series adds up.
 */
function attributeStarts(root: string, dir: string, events: readonly CallEvent[], launch: HookLaunch | undefined, series: number, preload: string): Record<string, unknown>[] {
  const base = join(dir, "attribution");
  mkdirSync(base, { recursive: true });
  const childTmpdir = process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {};
  const preloadEnv = launch ? {} : { BUN_OPTIONS: `--preload=${preload}` };
  return events.map(event => {
    const home = mkdtempSync(join(base, `${event}-`)), fixture = hookFixture();
    try {
      fixture.env.HOME = home;
      fixture.env.XDG_CACHE_HOME = join(home, ".cache");
      const argv = launch ? [...launch.argv, "hook", event] : [process.execPath, "--smol", join(root, "bin/amem.js"), "hook", event];
      const payload = { session_id: `attribution-${event}`, hook_event_name: event, cwd: fixture.cwd, prompt: "attribution", tool_name: "Bash", tool_input: { command: "echo attribution" }, tool_response: { stdout: "ok" } };
      const result = Bun.spawnSync(argv, { cwd: fixture.cwd, env: { ...fixture.env, ...childTmpdir, ...preloadEnv, ...launch?.env }, stdin: Buffer.from(JSON.stringify(payload)), stdout: "pipe", stderr: "pipe", timeout: 10000 });
      return { kind: "cache-start", event, exit: result.exitCode, files: transpilerCacheFiles(home), series };
    } finally { fixture.close(); }
  });
}

/**
 * @param onRow receives each series row as soon as it is taken, so a start that later fails leaves the calls before it.
 */
export async function measureCalls(root: string, runs: number, events: readonly CallEvent[] = callEvents, workerStages = false, launch?: HookLaunch, onRow?: (row: Record<string, unknown>) => void,
  afterSample?: (row: CallSample, fixture: ReturnType<typeof hookFixture>) => Promise<boolean | void>) {
  root = realPath(root);
  validateCallAnchors(root);
  const dir = mkdtempSync(join(tmpdir(), "amem-hook-calls-"));
  const preload = join(dir, "preload.ts"), trace = join(dir, "trace.jsonl"), failure = join(dir, "failure.txt");
  const cacheHome = launch?.preparedHome ?? join(dir, "cache-home"), workerHome = join(dir, "worker-home");
  if (!launch?.preparedHome) mkdirSync(cacheHome);
  if (workerStages) mkdirSync(workerHome);
  // One HOME for the whole series. The product starts the worker with PATH, HOME and AMEM_HOME only, so a cache variable
  // passed to the hook can never reach it; HOME (with XDG_CACHE_HOME under it) is the one input both starts keep, and it
  // is where Bun then writes the platform cache this series counts. A fresh fixture home per call would leave that cache
  // cold for every sample. Only the cache home is shared. Each fixture owns its project, AMEM_HOME and both spools.
  const countedHome = workerStages ? workerHome : cacheHome;
  writeFileSync(preload, preloadSource(root, trace, failure, workerStages), { mode: 0o600 });
  writeFileSync(failure, "", { mode: 0o600 });
  try {
    const sample = async (event: CallEvent, cache: "miss" | "hit", run: number, expected?: number, instrumented = true) => {
      const fixture = hookFixture();
      let retained = false;
      try {
        fixture.env.HOME = countedHome;
        fixture.env.XDG_CACHE_HOME = join(countedHome, ".cache");
        const projectCache = checkProjectCache(root, fixture, cache, launch);
        const result = await runCall(root, fixture, event, cache, run, launch || !instrumented ? undefined : preload, trace, failure, countedHome, expected, launch, onRow);
        result.projectCache = projectCache;
        if (run === COMPLETION_PRIME) return result;
        if (afterSample && (run >= 0 || launch?.preparedHome || launch?.env?.AMEM_REAP_DIAGNOSTIC === "1")) retained = (await afterSample(result, fixture)) === true;
        if (run < 0 && launch?.preparedHome) onRow?.({ kind: "warmup", ...result });
        return result;
      } finally { if (!retained) fixture.close(); }
    };
    const jitEvents = launch?.preparedHome ? [] : events.filter(event => hasJitStart(launch, event));
    const sweep = async (selected: readonly CallEvent[], run: number, expected?: number) => {
      for (const event of selected) for (const instrumented of workerStages ? [true, false] : [true]) {
        for (const cache of ["miss", "hit"] as const) {
          const row = await sample(event, cache, run, expected, instrumented);
          if (run === COMPLETION_PRIME && row.outcome !== "complete")
            throw new Error(`JIT completion prime failed for ${event} ${cache}${instrumented ? "" : " control"}. Check the fixture capture and worker before timing.`);
        }
      }
    };
    let expectedCacheFiles = 0;
    for (let pass = 0; pass < 5; pass++) {
      const before = transpilerCacheFiles(countedHome);
      await sweep(events, -1, pass > 0 && jitEvents.length ? expectedCacheFiles : undefined);
      if (pass === 0 && jitEvents.length) {
        await sweep(jitEvents, COMPLETION_PRIME);
        expectedCacheFiles = transpilerCacheFiles(countedHome);
        continue; // Always verify the installed form again after priming.
      }
      expectedCacheFiles = transpilerCacheFiles(countedHome);
      if (expectedCacheFiles === before) break;
      if (pass === 4)
        throw new Error(`Bun's platform transpiler cache under ${countedHome} did not stabilize after five warmup sweeps (found ${expectedCacheFiles} files); check which start compiles new modules, then rerun.`);
    }
    // An arm with no TypeScript start writes no cache and reports 0. Any other arm leaving it empty means the measured
    // processes are not writing the cache this count reads, and the series would report an empty figure it cannot stand.
    // For installed AOT only the dispatch stub uses Bun. It can be smaller than the
    // cache threshold. The caller verifies the actual runtime on every observation.
    if (jitEvents.length && expectedCacheFiles === 0) {
      throw new Error(`the counted transpiler cache under ${countedHome} is empty after the warmup sweep, but this arm starts TypeScript through Bun; it was read at Library/Caches/bun, .cache/bun and .bun/install/cache, so check that HOME reaches that start, then rerun.`);
    }
    const out = [];
    for (const event of events) for (const cache of ["miss", "hit"] as const) {
      const samples: CallSample[] = [], control: CallSample[] = [];
      for (let run = 0; run < runs; run++) {
        if (workerStages && run % 2 === 1) { const taken = await sample(event, cache, run, expectedCacheFiles, false); control.push(taken); onRow?.({ kind: "control", ...taken }); }
        const taken = await sample(event, cache, run, expectedCacheFiles);
        samples.push(taken);
        onRow?.({ kind: "sample", ...taken });
        if (workerStages && run % 2 === 0) { const taken = await sample(event, cache, run, expectedCacheFiles, false); control.push(taken); onRow?.({ kind: "control", ...taken }); }
      }
      const summary = summarize(samples, launch);
      onRow?.({ kind: "summary", ...summary });
      const worker = workerStages ? summarizeWorker(samples, control) : undefined;
      if (worker) onRow?.({ kind: "worker-summary", ...worker });
      out.push({ summary, samples, ...(worker ? { worker, control } : {}) });
    }
    return { cells: out, attribution: launch?.preparedHome ? [] : attributeStarts(root, dir, events, launch, expectedCacheFiles, preload) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** #694 measured 4 ms, #694 T1 about 36-42 ms for "one bun --smol start". This separates the candidate causes. */
export function startupGap(runs: number) {
  const f = hookFixture(), scratch = mkdtempSync(join(tmpdir(), "amem-start-")), small = join(scratch, "small"); mkdirSync(small);
  const time = (argv: string[], cwd?: string, env?: NodeJS.ProcessEnv, stdin?: Buffer) => {
    const at = performance.now(), child = Bun.spawnSync(argv, { cwd, env, stdin, stdout: "pipe", stderr: "pipe" }), ms = performance.now() - at;
    if (child.exitCode !== 0) throw new Error(`measure-hook-calls --startup-gap: ${argv.join(" ")} in ${cwd ?? process.cwd()} exited ${child.exitCode} signal ${child.signalCode ?? "none"}, stderr: ${stderrExcerpt(child.stderr.toString())}; check that ${process.execPath} starts from that directory and rerun`);
    return ms;
  };
  const smol = [process.execPath, "--smol", "-e", "0"], empty = [process.execPath, "--smol", "-e", ""];
  const shellLine = `'${process.execPath.replaceAll("'", "'\\''")}' --smol -e 0`;
  const cases: [string, () => number][] = [
    ["bun --smol -e '' (the #694 form)", () => time(empty)],
    ["bun --smol -e 0", () => time(smol)],
    ["bun --smol -e 0, fixture env (private HOME)", () => time(smol, undefined, f.env)],
    ["bun --smol -e 0, piped stdin", () => time(smol, undefined, undefined, Buffer.from("{}"))],
    ["bun --smol -e 0, cwd = fixture project", () => time(smol, f.cwd)],
    [`bun --smol -e 0, cwd = os.tmpdir() (${tmpdir()})`, () => time(smol, tmpdir())],
    ["bun --smol -e 0, cwd = a small new dir under os.tmpdir()", () => time(smol, small)],
    ["bun --smol -e 0, cwd = /tmp", () => time(smol, "/tmp")],
    // Launch-parent control: the same start via /bin/sh -c (how a host runs the installed hook string), with sh alone as its baseline.
    ["shell-launched: /bin/sh -c ':' (shell baseline)", () => time(["/bin/sh", "-c", ":"])],
    ["shell-launched: /bin/sh -c 'bun --smol -e 0'", () => time(["/bin/sh", "-c", shellLine])],
    ["shell-launched: /bin/sh -c 'bun --smol -e 0', cwd = fixture project", () => time(["/bin/sh", "-c", shellLine], f.cwd)],
    ["shell-launched: /bin/sh -c 'bun --smol -e 0', cwd = /tmp", () => time(["/bin/sh", "-c", shellLine], "/tmp")],
  ];
  try {
    return cases.map(([name, fn]) => { fn(); return { case: name, p50: p50(Array.from({ length: runs }, fn)) }; });
  } finally { f.close(); rmSync(scratch, { recursive: true, force: true }); }
}

/** Every launch command `amem setup` writes, by host: planSetup in preview mode with a private HOME, nothing applied. */
export async function launchInventory() {
  const { planSetup, SETUP_TARGETS } = await import("../src/setup.ts");
  const f = hookFixture(), entry = resolve(import.meta.dir, "../bin/amem.js");
  try {
    return SETUP_TARGETS.map(target => {
      try {
        const env = { ...f.env, JCODE_HOME: join(f.root, "jcode") };
        const plan = planSetup(target, "preview", { env, bun: process.execPath, entry, cwd: f.cwd, native: () => {}, geminiVersion: "0.67.0" });
        const action = plan.actions.find(row => row.target === target);
        const launches = [
          ...(action?.registration ? [{ kind: "mcp", command: action.registration.join(" ") }] : []),
          ...(action?.hooks ?? []).map(hook => ({ kind: `hook ${hook.event}`, command: hook.command })),
        ].map(row => ({ ...row, command: row.command.split(process.execPath).join("<bun>").split(entry).join("<entry>"), smol: /(^|[\s'])--smol([\s']|$)/.test(row.command) }));
        return { target, lifecycle: action?.lifecycle, launches };
      } catch (error) { return { target, error: String((error as Error).message ?? error).slice(0, 200) }; }
    });
  } finally { f.close(); }
}

if (import.meta.main) {
  const usage = "use --runs <positive integer>, --root <package root>, --events <comma-separated subset of " + callEvents.join(",")
    + ">, or --hook-exec <JSON array> with --hook-env <JSON object>, an optional --label <name>, and --out <json file> or --compare-with <json file>, and rerun";
  const arg = (name: string) => {
    const i = process.argv.indexOf(name);
    if (i < 0) return undefined;
    const value = process.argv[i + 1];
    if (value === undefined || value.startsWith("--")) { console.error(`measure-hook-calls: ${name} needs a value; ${usage}`); process.exit(2); }
    return value;
  };
  const runsArg = arg("--runs"), runs = runsArg === undefined ? 10 : Number(runsArg);
  if (!Number.isSafeInteger(runs) || runs < 1) { console.error(`measure-hook-calls: --runs ${runsArg} is not a positive integer; ${usage}`); process.exit(2); }
  const rootArg = arg("--root"), eventsArg = arg("--events");
  const root = resolve(rootArg ?? resolve(import.meta.dir, ".."));
  const workerStages = process.argv.includes("--worker-stages");
  const hookExecArg = arg("--hook-exec"), hookEnvArg = arg("--hook-env"), label = arg("--label");
  let hookLaunch: HookLaunch | undefined;
  if (hookExecArg !== undefined) {
    let parsed: unknown; try { parsed = JSON.parse(hookExecArg); } catch { parsed = undefined; }
    if (!Array.isArray(parsed) || !parsed.length || parsed.some(part => typeof part !== "string" || !part)) {
      console.error(`measure-hook-calls: --hook-exec ${hookExecArg} is not a non-empty JSON array of strings; ${usage}`); process.exit(2);
    }
    const argv = parsed as string[];
    try { accessSync(argv[0]!, constants.X_OK); } catch {
      console.error(`measure-hook-calls: --hook-exec program ${argv[0]} is not an executable file; build the stage arm first and rerun`); process.exit(2);
    }
    let env: Record<string, string> | undefined;
    if (hookEnvArg !== undefined) {
      let values: unknown; try { values = JSON.parse(hookEnvArg); } catch { values = undefined; }
      if (!values || typeof values !== "object" || Array.isArray(values)) {
        console.error(`measure-hook-calls: --hook-env is not a JSON object, so nothing was read from it; ${usage}`); process.exit(2);
      }
      // The answer to a wrong --hook-env is the field and the type it carried: the value itself is not ours to print.
      const wrongType = Object.entries(values as Record<string, unknown>)
        .filter(([, value]) => typeof value !== "string")
        .map(([key, value]) => `${key} (${value === null ? "null" : Array.isArray(value) ? "array" : typeof value})`);
      if (wrongType.length) {
        console.error(`measure-hook-calls: --hook-env gives ${wrongType.join(", ")}, which ${wrongType.length === 1 ? "is" : "are"} not string values; ${usage}`);
        process.exit(2);
      }
      env = values as Record<string, string>;
      // resolveMemoryHome reads AMEM_HOME first, then the config's home under AGENTHUB_HOME: an arm that moves either
      // writes its capture where the comparison never reads, and would be reported as having drained nothing.
      const escaping = Object.keys(env).filter(key => ["HOME", "AMEM_HOME", "AGENTHUB_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"].includes(key));
      if (escaping.length) {
        console.error(`measure-hook-calls: --hook-env may not set ${escaping.join(", ")}, because the fixture's home is derived from those variables; drop them and rerun`);
        process.exit(2);
      }
      // The series counts the platform cache its own processes write under one home; a variable that splits the hook's
      // cache from the worker's would make that one count mean two things.
      if (env.BUN_RUNTIME_TRANSPILER_CACHE_PATH !== undefined) {
        console.error("measure-hook-calls: --hook-env may not set BUN_RUNTIME_TRANSPILER_CACHE_PATH, because the series counts the platform cache its own processes write under the series home; drop it and rerun");
        process.exit(2);
      }
    }
    hookLaunch = { argv, ...(env ? { env } : {}), ...(label ? { label } : {}) };
    if (workerStages) {
      console.error("measure-hook-calls: --hook-exec cannot be combined with --worker-stages, because the worker stage marks need the BUN_OPTIONS preload a compiled executable cannot take; rerun with one of them");
      process.exit(2);
    }
  } else if (hookEnvArg !== undefined) {
    console.error(`measure-hook-calls: --hook-env applies only to a --hook-exec cell; add --hook-exec and rerun`); process.exit(2);
  }
  const events = (eventsArg?.split(",") ?? (workerStages ? callEvents.slice(0, 3) : callEvents)) as CallEvent[];
  const unknownEvents = events.filter(event => !callEvents.includes(event));
  if (unknownEvents.length) { console.error(`measure-hook-calls: unknown --events ${unknownEvents.join(",")}; use a comma-separated subset of ${callEvents.join(",")} and rerun`); process.exit(2); }
  if (process.argv.includes("--self-check")) { selfCheck(); console.log("hook call marks: OK"); process.exit(0); }
  if (process.argv.includes("--startup-gap")) { for (const row of startupGap(runs)) console.log(JSON.stringify(row)); process.exit(0); }
  if (process.argv.includes("--inventory")) { console.log(JSON.stringify(await launchInventory(), null, 1)); process.exit(0); }
  selfCheck();
  // The fixture cwd lives under os.tmpdir(); Bun's start scales with that directory (see --startup-gap), so record it.
  let tmpEntries: number | undefined; try { tmpEntries = readdirSync(tmpdir()).length; } catch { /* reported as unknown */ }
  const referenceArg = arg("--compare-with"), outArg = arg("--out");
  const outPath = outArg === undefined ? undefined : resolve(outArg);
  let reference: ReturnType<typeof readReference> | undefined;
  try { if (referenceArg !== undefined) reference = readReference(resolve(referenceArg), outPath); }
  catch (error) { console.error(`measure-hook-calls: ${(error as Error).message}`); process.exit(2); }
  const records: unknown[] = [];
  const samples: CallSample[] = [];
  const emit = (row: object) => {
    records.push(row);
    if ((row as { kind?: string }).kind === "sample") samples.push(row as unknown as CallSample);
    console.log(JSON.stringify(row));
  };
  // Every row this run has taken is written out however it ends: a start that fails after the series began leaves the
  // calls before it with their exit codes and reasons, and no gate, rather than replacing them with a stack trace.
  const persist = () => { if (outPath !== undefined) writeFileSync(outPath, JSON.stringify(records, null, 1) + "\n", { mode: 0o600 }); };
  emit({ tmpdir: tmpdir(), tmpdirEntries: tmpEntries ?? null, launchCwdEntries: readdirSync(process.cwd()).length, bun: Bun.version, platform: process.platform, label: label ?? null, ...(hookLaunch ? { hookExec: hookLaunch.argv, hookEnv: Object.keys(hookLaunch.env ?? {}) } : {}) });
  try {
    const measured = await measureCalls(root, runs, events, workerStages, hookLaunch, emit);
    for (const row of measured.attribution) emit(row);
    if (reference) {
      const compared = compareTimed(reference.samples, reference.arm, samples, hookLaunch?.label ?? (hookLaunch ? "hook-exec" : "jit"));
      const gate = timedGate(compared);
      for (const row of compared) if (!row.equal) emit({ kind: "mismatch", ...row });
      emit({ kind: "equivalence", ...gate });
      if (gate.gate !== "pass") process.exitCode = 1;
    }
  } finally { persist(); }
}
