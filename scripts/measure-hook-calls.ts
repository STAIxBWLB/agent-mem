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
 * Only those calls fill it: the project-cache warm keeps the series HOME and diverts only the Bun cache its own start
 * writes, and one untimed call per event reports what a single start of the arm leaves, so the warm figure every sample
 * asserts belongs to processes the series ran. The warm must publish a binding under that same home, because the scope
 * it is validated against hashes HOME; a `hit` sample is taken only after the harness has read that binding back and
 * resolved through it with a Git reader that refuses every read, so a `hit` cell means the call hit, not that a warm ran.
 * A warmup sweep per event and cache state must leave it stable, and only an arm whose starts are all compiled may leave
 * it at 0, which is then its reading rather than a missing one. A call whose write-open was contended spools and exits
 * before the schema exists, so it is reported as a pending spool with 0 capture rows readable, never as a failed run.
 * --out writes every emitted row to one JSON array, and --compare-with <that file> compares this arm's timed calls one
 * by one against it: same event, same cache state, same position in the series, on what each call did (exit, signal,
 * masked stdout and stderr, home paths, the row it wrote, spool count, metric row) and never on how long it took. The
 * reference is read before anything is written, an --out naming that same file is refused rather than allowed to replace
 * the baseline, and the complete record is written whether the gate passes or not. A cell
 * the reference never recorded counts as a failed comparison, and the run exits 1 rather than let a series stand for a
 * baseline it was not measured against. Only a call this harness's own bound ended is retaken, twice at most, with every
 * retake kept beside the sample, because that bound is the only observation that names the host; a call that left its own
 * work spooled with neither a drain nor a deadline record is unfinished, keeps its place in the series and withholds the
 * gate, and so does a call that exited non-zero on its own. A --hook-env may not set HOME, AMEM_HOME,
 * AGENTHUB_HOME or XDG_CONFIG_HOME: those decide where the hook stores its capture, so an arm free to move them would be
 * timed against a home the comparison does not read. It may not set BUN_RUNTIME_TRANSPILER_CACHE_PATH either, because
 * the series counts the cache its own processes write under the series home.
 * No product code changes; nothing here runs on a capture path.
 * ponytail: marks are wall-clock points in one process; overlapping async stages are reported as intervals, not
 * exclusive slices, so shares can sum above 100%. Upgrade: a per-stage exclusive-time sampler if ranking needs it.
 */
import { deepStrictEqual } from "node:assert";
import { Database } from "bun:sqlite";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { hookCaptureScope, readHookSpoolStatus } from "../src/hook-spool.ts";
import { resolveHookProject } from "../src/hook-project.ts";
import { realPath } from "../src/memory/platform.ts";
import { hookFixture } from "../test/fakes/hooks-fixture.ts";
import { instrument, instrumentedFiles, nativeCommandKind } from "./hook-call-marks.ts";
import { captureRows, comparableMetric, comparableRow, homePaths, maskVolatile, skipRecorded, type CallOutcome } from "./measure-hook-aot.ts";

export const callEvents = ["PreToolUse", "PostToolUse", "UserPromptSubmit", "SessionStart"] as const;
type CallEvent = typeof callEvents[number];

/** The bound one timed call runs under: a call ended by it is the only observation that names the host. */
const CALL_BOUND_MS = 10_000;
/** The bound is enforced at the kill, so a call it ended reports at least this much wall time below the bound. */
const CALL_BOUND_SLACK_MS = 1_000;
/** The events whose call drains capture: only these can leave a spool this call never explained. */
const DRAINING_EVENTS: ReadonlySet<string> = new Set(["PostToolUse", "UserPromptSubmit"]);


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

export interface CallSample { event: CallEvent; cache: "miss" | "hit"; wallMs: number; spoolBefore: { active: number; reserve: number }; cwdEntries: number; transpilerFiles?: number; captureRowsBefore: 0; captureRowsAfter?: number; captureUnreadable?: string[]; stdout?: string; stderr?: string; home?: string[]; rows?: string[]; ownRow?: string; metric?: string; spoolAfter?: number; outcome?: CallOutcome; exit: number | null; signal?: string | number | null; failure?: string; rssMB?: number; rawRssMB?: number; drainSkipped?: boolean; marks: { child: boolean; stage: string; ms: number; id?: number; outcome?: string }[] }

/** A hook launch argv measured as its own arm; a compiled executable cannot take the BUN_OPTIONS preload. */
export interface HookLaunch { argv: readonly string[]; env?: Record<string, string>; label?: string }

/** Rows this fixture's capture files hold; a file the reader cannot see rows in is named instead of failing the run. */
function captureRowsInFixture(base: string): { rows: number; unreadable: string[] } {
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

function cacheFileCount(path: string): number {
  return readdirSync(path, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).length;
}

/**
 * Bun's platform transpiler cache under one home, in every location Bun 1.5.0 writes it to: `Library/Caches/bun` when
 * macOS is what decides, `.cache/bun` when the start carries XDG_CACHE_HOME, and `.bun/install/cache` when it carries
 * neither. Measured on both platforms: one start writes exactly one of the three (25 `@t@/*.pile` files from the same
 * module set in each), so the sum is that start's cache and a location this platform never picks stays absent at 0.
 */
function platformCacheFiles(home: string): number {
  return [["Library", "Caches", "bun"], [".cache", "bun"], [".bun", "install", "cache"]]
    .map(relative => join(home, ...relative)).filter(path => existsSync(path)).map(cacheFileCount).reduce((a, b) => a + b, 0);
}

/** Whether a start of this arm compiles TypeScript at run time, and so has a platform cache to warm. */
export function hasJitStart(launch?: HookLaunch): boolean {
  if (!launch) return true;
  const worker = launch.env?.AMEM_HOOK_WORKER;
  let parsed: unknown;
  try { parsed = typeof worker === "string" ? JSON.parse(worker) : undefined; } catch { parsed = undefined; }
  return [...launch.argv, ...(Array.isArray(parsed) ? parsed.filter((part): part is string => typeof part === "string") : [])]
    .some(part => /\.(?:ts|tsx|js|mjs|cjs)$/.test(part));
}

/**
 * What one timed call's own work came to. Only this harness's bound ends a call with SIGTERM, and that bound is the one
 * observation that names the host; the handler's own worker deadline sits far below it, inside the handler's 140 ms
 * budget, so a call the product killed is never a host stall. Any other non-zero exit or signal is the arm's own
 * failure, and a call that left work spooled with neither a drain nor a deadline record did not finish its own work.
 * Both are unfinished: retaking either would hide exactly the difference AC4 compares.
 */
export function callOutcome(event: CallEvent, sample: { exit: number | null; signal?: string | number | null; pending?: number; metric?: Record<string, unknown>; wallMs: number }): CallOutcome {
  if (sample.signal === "SIGTERM" && sample.wallMs >= CALL_BOUND_MS - CALL_BOUND_SLACK_MS) return "host-stall";
  if (sample.exit !== 0) return "unfinished";
  if (DRAINING_EVENTS.has(event) && (sample.pending ?? 0) > 0 && sample.metric?.drained === undefined) return "unfinished";
  return "complete";
}

function assertWarmCache(actual: number, expected: number): void {
  if (actual !== expected) {
    throw new Error(`Bun's platform transpiler cache under the series home changed during the series (expected ${expected} files, found ${actual}); check which start compiled something new and rerun with a fresh series.`);
  }
}

/** The last `kind:"hook"` row the call itself wrote; peak RSS, the drain decision and the compared cells live there. */
function lastHookRow(base: string): Record<string, unknown> | undefined {
  const path = join(base, "metrics.jsonl");
  if (!existsSync(path)) return undefined;
  const rows = readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(line => { try { return JSON.parse(line) as Record<string, unknown>; } catch { return undefined; } });
  return [...rows].reverse().find(entry => entry?.kind === "hook");
}

/**
 * How this call's own capture row stands against what the store holds: exactly one row and it is this call's, more than
 * one row carrying this call's excerpt, rows that never name this call, or none at all. A drain reported over a
 * duplicate or a foreign row is not the capture this call staged.
 */
export function ownRowOf(rows: readonly Record<string, unknown>[], event: string, run: number): "exactly-one" | "duplicate" | "mismatch" | "none" {
  if (!rows.length) return "none";
  const marker = new RegExp(`(?:^|[^0-9])call ${run}(?:[^0-9]|$)`);
  const own = rows.filter(row => row.event === event && marker.test(String(row.excerpt ?? "")));
  return own.length > 1 ? "duplicate" : own.length === 1 && rows.length === 1 ? "exactly-one" : "mismatch";
}

/** Runs one installed-form hook call and returns its marks relative to the parent's spawn. */
async function runCall(root: string, f: ReturnType<typeof hookFixture>, event: CallEvent, cache: "miss" | "hit", run: number, preload: string | undefined, trace: string, failure: string, cacheHome: string, expectedCacheFiles?: number, launch?: HookLaunch): Promise<CallSample> {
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
  const transpilerFiles = platformCacheFiles(cacheHome);
  if (expectedCacheFiles !== undefined) assertWarmCache(transpilerFiles, expectedCacheFiles);
  writeFileSync(trace, "", { mode: 0o600 });
  const payload = { session_id: `calls-${run}`, hook_event_name: event, cwd: f.cwd, prompt: `call ${run}`, tool_name: "Bash", tool_input: { command: `echo ${run}` }, tool_response: { stdout: "ok" } };
  const argv = launch ? [...launch.argv, "hook", event] : [process.execPath, "--smol", join(root, "bin/amem.js"), "hook", event];
  // A real hook inherits the person's TMPDIR, and Bun's start cost grows with the number of entries in it. The child
  // gets the caller's directory, so the header's count describes the one the child started under, and TMPDIR=<small>
  // reruns the whole series as the small-directory control the macOS reading needs.
  const childTmpdir = process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {};
  const env = launch
    ? { ...f.env, ...childTmpdir, ...launch.env }
    : { ...f.env, ...childTmpdir, ...(preload ? { BUN_OPTIONS: `--preload=${preload}` } : {}) };
  const started = performance.timeOrigin + performance.now();
  const result = Bun.spawnSync(argv, { cwd: f.cwd, env,
    stdin: Buffer.from(JSON.stringify(payload)), stdout: "pipe", stderr: "pipe", timeout: CALL_BOUND_MS });
  const wallMs = performance.timeOrigin + performance.now() - started;
  const anchorFailure = readFileSync(failure, "utf8").trim();
  if (anchorFailure) throw new Error(`measure-hook-calls ${event} ${cache} run ${run}: preload anchor failed: ${anchorFailure}`);
  // A call this harness's own bound ended still yields the evidence of what it left; the retake loop replaces it. A timed
  // call that failed on its own is recorded with its exit and cause and holds its place in the series, so one bad cell
  // costs neither that call's cells nor every later call's row; only a warmup or instrumentation failure stops the run.
  const boundEnded = result.signalCode === "SIGTERM" && wallMs >= CALL_BOUND_MS - CALL_BOUND_SLACK_MS;
  const callFailure = result.exitCode === 0 || boundEnded ? undefined
    : `exit ${result.exitCode} signal ${result.signalCode ?? "none"}: ${stderrExcerpt(result.stderr.toString())}`;
  if (callFailure !== undefined && run < 0) throw new Error(`measure-hook-calls ${event} ${cache} run ${run}: ${callFailure}; check that ${argv.join(" ")} runs from that root and rerun`);
  const marks = preload ? readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { child: boolean; stage: string; at: number; id?: number; outcome?: string })
    .map(row => ({ child: row.child, stage: row.stage, id: row.id, outcome: row.outcome, ms: Math.round((row.at - started) * 100) / 100 })) : [];
  if (expectedCacheFiles !== undefined) assertWarmCache(platformCacheFiles(cacheHome), expectedCacheFiles);
  const sample: CallSample = { event, cache, wallMs, spoolBefore, cwdEntries, transpilerFiles, captureRowsBefore: 0, exit: result.exitCode, signal: result.signalCode ?? null,
    ...(callFailure === undefined ? {} : { failure: callFailure }), marks };
  const hookRow = lastHookRow(f.base);
  if (hookRow) {
    sample.metric = comparableMetric(hookRow);
    Object.assign(sample, { rssMB: typeof hookRow.rssMB === "number" ? hookRow.rssMB : undefined, rawRssMB: typeof hookRow.rawRssMB === "number" ? hookRow.rawRssMB : undefined, drainSkipped: skipRecorded(hookRow) });
  }
  // Every compared cell is read after the clock stopped, so the evidence costs the timed call nothing.
  if (run >= 0) {
    const after = readHookSpoolStatus(f.base);
    if (!after.complete) throw new Error("The post-call spool inventory is incomplete; inspect the benchmark fixture and rerun.");
    sample.spoolAfter = after.active.files + after.reserve.files;
    const capture = captureRowsInFixture(f.base);
    sample.captureRowsAfter = capture.rows;
    if (capture.unreadable.length) sample.captureUnreadable = capture.unreadable;
    sample.stdout = result.stdout.toString();
    sample.stderr = maskVolatile(result.stderr.toString(), f.root);
    // The home is listed before the row read: opening a store could add a file of its own to the listing.
    sample.home = homePaths(f.base);
    const written = await captureRows(f);
    sample.rows = written.map(comparableRow).sort();
    sample.ownRow = ownRowOf(written, event, run);
    sample.outcome = callOutcome(event, { exit: result.exitCode, signal: result.signalCode ?? null, pending: sample.spoolAfter, metric: hookRow, wallMs });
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
  return { ...(launch ? { label: launch.label, hookExec: launch.argv } : {}), event: samples[0]!.event, cache: samples[0]!.cache, runs: samples.length, outerWallP50: outer, outerWallP95: p95(samples.map(s => s.wallMs)), spoolBefore: samples[0]!.spoolBefore, captureRowsBefore: 0, transpilerFiles: samples[0]!.transpilerFiles, cwdEntries: [...new Set(samples.map(s => s.cwdEntries))], workerOutcomes, cacheHitsObserved: samples.filter(s => first(s, "project-cache-hit") !== undefined).length,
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

/**
 * The spool count each event's own capture is expected to leave: the events whose call drains end at an empty spool, and
 * SessionStart stages one record it never drains. An event not listed writes no capture, so its row set is optional.
 */
const CAPTURE_LEFTOVERS: Readonly<Record<string, number>> = { PostToolUse: 0, UserPromptSubmit: 0, SessionStart: 1 };

/**
 * Whether one side's call left the capture that call staged: a readable row set holding exactly the one row this call
 * wrote, and the spool count its event is expected to leave. Two calls that both staged nothing produce matching empty
 * rows and matching leftover spools, and neither is the work the other did.
 */
function captureEvidence(event: string, sample: CallSample): string[] {
  const expected = CAPTURE_LEFTOVERS[event];
  if (expected === undefined) return [];
  const missing: string[] = [];
  if (sample.captureUnreadable !== undefined) missing.push("capture unreadable");
  if (sample.ownRow !== "exactly-one") missing.push(`own row ${sample.ownRow ?? "unrecorded"}`);
  if (sample.spoolAfter !== expected) missing.push(`spool after ${sample.spoolAfter ?? "unrecorded"}, not ${expected}`);
  return missing;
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
      // A call that did not finish its own work says so whatever the other cells happen to show, and the outcome names
      // whether this harness's bound ended it or it left the work unfinished.
      const unfinished = [left.outcome, right.outcome].find(outcome => outcome !== undefined && outcome !== "complete");
      if (unfinished) incomplete.push(`${unfinished} call`);
      for (const [name, pick] of TIMED_CELLS) {
        const mine = pick(left), theirs = pick(right);
        if (mine === undefined || theirs === undefined) incomplete.push(name);
        else if (JSON.stringify(mine) !== JSON.stringify(theirs)) differing.push(name);
      }
      // Equal cells are not equal work when both sides staged nothing: each side must also hold its own capture.
      for (const [side, sideSample] of [[referenceArm, left], [candidateArm, right]] as const) {
        for (const reason of captureEvidence(event, sideSample)) incomplete.push(`${side} ${reason}`);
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

function selfCheck(): void {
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
  const timed: CallSample = { ...session, stdout: "done\n", stderr: "", home: ["capture.db"], rows: ["row-a"], ownRow: "exactly-one", spoolAfter: 1, signal: null, metric: "{\"kind\":\"hook\"}" };
  const other: CallSample = { ...timed, wallMs: 999 };
  const compared = compareTimed([timed, timed], "jit", [other, other], "compiled");
  deepStrictEqual([compared.length, timedGate(compared).gate], [2, "pass"]);
  deepStrictEqual([compared[0]!.event, compared[0]!.cache, compared[0]!.run, compared[0]!.reference, compared[0]!.arm], ["SessionStart", "miss", 0, "jit", "compiled"]);
  deepStrictEqual(compareTimed([timed], "jit", [{ ...timed, spoolAfter: 0 }], "compiled").map(row => [row.differing, row.incomplete]),
    [[["spool after"], ["compiled spool after 0, not 1"]]]);
  deepStrictEqual(compareTimed([timed], "jit", [{ ...timed, rows: undefined }], "compiled").map(row => [row.equal, row.incomplete]), [[false, ["capture rows"]]]);
  deepStrictEqual(compareTimed([timed, timed], "jit", [timed], "compiled").map(row => row.incomplete), [[], ["candidate call missing"]]);
  deepStrictEqual([timedGate([]).calls, timedGate([]).gate, timedGate(compareTimed([timed], "jit", [{ ...timed, exit: 1 }], "compiled")).differing],
    [0, "withheld", 1]);
  // A missing signal field is not a null one: it stays an incomplete cell instead of being compared as an absent signal.
  deepStrictEqual(compareTimed([timed], "jit", [{ ...timed, signal: undefined }], "compiled").map(row => [row.equal, row.incomplete]), [[false, ["signal"]]]);
  // Equal cells are not equal work when both sides staged nothing: a draining event must show its own row and an empty
  // spool on each side, while SessionStart's one staging spool is that event's own expectation.
  const drain: CallSample = { ...timed, event: "PostToolUse", spoolAfter: 0 };
  deepStrictEqual(compareTimed([drain], "jit", [drain], "compiled").map(row => [row.equal, row.incomplete]), [[true, []]]);
  deepStrictEqual(compareTimed([drain], "jit", [{ ...drain, rows: [], ownRow: "none" }], "compiled").map(row => [row.differing, row.incomplete]),
    [[["capture rows", "own row"], ["compiled own row none"]]]);
  deepStrictEqual(compareTimed([drain], "jit", [{ ...drain, spoolAfter: 1 }], "compiled").map(row => [row.differing, row.incomplete]),
    [[["spool after"], ["compiled spool after 1, not 0"]]]);
  deepStrictEqual(compareTimed([drain], "jit", [{ ...drain, captureUnreadable: ["capture.db"] }], "compiled").map(row => row.incomplete), [["compiled capture unreadable"]]);
  // A match of two empty row sets and two empty spools is two calls that both failed to capture, not an equivalent pair.
  deepStrictEqual(compareTimed([{ ...drain, rows: [], ownRow: "none" }], "jit", [{ ...drain, rows: [], ownRow: "none" }], "compiled")
    .map(row => [row.equal, row.incomplete]), [[false, ["jit own row none", "compiled own row none"]]]);
  // A row carrying this call's excerpt must also be the only row: a wrong event or a duplicate is not this call's capture.
  deepStrictEqual([
    ownRowOf([{ event: "PreToolUse", excerpt: "echo 1\ncall 1" }], "PreToolUse", 1),
    ownRowOf([{ event: "PreToolUse", excerpt: "call 10" }], "PreToolUse", 1),
    ownRowOf([{ event: "PreToolUse", excerpt: "call 1" }, { event: "PreToolUse", excerpt: "call 1" }], "PreToolUse", 1),
    ownRowOf([{ event: "PostToolUse", excerpt: "call 1" }], "PreToolUse", 1),
    ownRowOf([], "PreToolUse", 1),
  ], ["exactly-one", "mismatch", "duplicate", "mismatch", "none"]);
  deepStrictEqual(compareTimed([{ ...timed, ownRow: "exactly-one" }], "jit", [{ ...timed, ownRow: "duplicate" }], "compiled").map(row => row.differing), [["own row"]]);
  deepStrictEqual(compareTimed([{ ...timed, ownRow: "exactly-one", outcome: "unfinished" }], "jit", [{ ...timed, ownRow: "exactly-one" }], "compiled").map(row => [row.equal, row.incomplete]), [[false, ["unfinished call"]]]);
  // Only this harness's own bound names the host. A non-zero exit, a signal below that bound and an unexplained spool
  // are all this arm's own unfinished work, and a recorded deadline skip does not turn the second into a host stall.
  deepStrictEqual([
    callOutcome("PostToolUse", { exit: 0, pending: 1, metric: {}, wallMs: 120 }),
    callOutcome("PostToolUse", { exit: 0, pending: 0, metric: {}, wallMs: 120 }),
    callOutcome("PostToolUse", { exit: 0, pending: 1, metric: { drained: 1 }, wallMs: 120 }),
    callOutcome("PostToolUse", { exit: 3, pending: 1, metric: { drainSkipped: 1 }, wallMs: 120 }),
    callOutcome("PostToolUse", { exit: 0, pending: 1, metric: { drainSkipped: 1 }, wallMs: 120 }),
    callOutcome("PreToolUse", { exit: 3, pending: 0, metric: {}, wallMs: 120 }),
    callOutcome("PreToolUse", { exit: 0, pending: 1, metric: {}, wallMs: 120 }),
    callOutcome("SessionStart", { exit: null, signal: "SIGTERM", pending: 0, metric: {}, wallMs: CALL_BOUND_MS + 12 }),
    callOutcome("PreToolUse", { exit: null, signal: "SIGTERM", pending: 0, metric: {}, wallMs: 120 }),
    callOutcome("PreToolUse", { exit: null, signal: "SIGSEGV", pending: 0, metric: {}, wallMs: CALL_BOUND_MS + 12 }),
  ], ["unfinished", "complete", "complete", "unfinished", "unfinished", "unfinished", "complete", "host-stall", "unfinished", "unfinished"]);
  // Only an arm whose starts compile TypeScript has a platform cache to warm.
  deepStrictEqual([
    hasJitStart(), hasJitStart({ argv: ["/stage/dist/amem-hook"] }),
    hasJitStart({ argv: ["/stage/dist/amem-hook"], env: { AMEM_HOOK_WORKER: "[\"/bun\", \"--smol\", \"/stage/src/session-brief-worker.ts\"]" } }),
    hasJitStart({ argv: ["/stage/dist/amem-hook"], env: { AMEM_HOOK_WORKER: "[\"/stage/dist/amem-worker\"]" } }),
    hasJitStart({ argv: ["/stage/dist/amem-hook"], env: { AMEM_HOOK_WORKER: "not json" } }),
  ], [true, false, true, false, false]);
}

/**
 * Warms the hook's own project cache for a `hit` call. It runs under the series home, because the binding it writes
 * carries that home: `hookCaptureScope` hashes HOME into both the scope and the validity, so a binding warmed anywhere
 * else could never match the call it exists to serve. Only the Bun cache this warm's own start writes is diverted, so
 * the platform cache every sample asserts stays what the series' own calls made it.
 */
function warmProjectCache(root: string, fixture: ReturnType<typeof hookFixture>, home: string, transpilerCache: string): void {
  const project = JSON.stringify(join(root, "src/hook-project.ts"));
  const spool = JSON.stringify(join(root, "src/hook-spool.ts"));
  const script = `import { resolveHookProject } from ${project};
import { hookCaptureScope } from ${spool};
const cwd = process.cwd(), base = process.env.AMEM_HOME;
resolveHookProject({ cwd, base, scope: hookCaptureScope(cwd, base), timeRemaining: () => 2000 });`;
  const result = Bun.spawnSync([process.execPath, "--smol", "-e", script], {
    cwd: fixture.cwd, env: { ...fixture.env, HOME: home, XDG_CACHE_HOME: join(home, ".cache"), BUN_RUNTIME_TRANSPILER_CACHE_PATH: transpilerCache }, stdout: "pipe", stderr: "pipe", timeout: 10000,
  });
  if (result.exitCode !== 0) {
    throw new Error(`Could not warm the fixture project cache: ${stderrExcerpt(result.stderr.toString())}; check the selected package root and rerun.`);
  }
}

/**
 * Whether that warm published a binding this call can hit, read inside this process without a mark: the resolver is
 * asked under the same home with a Git reader that refuses every read, so only a binding whose cwd, scope, validity,
 * binary and project all still match can answer. A miss throws here, before any sample is taken, because a `hit` cell
 * labelled by construction alone would be a timing of whatever the call actually found.
 */
function projectCacheHit(fixture: ReturnType<typeof hookFixture>): boolean {
  const previousHome = process.env.HOME;
  try {
    process.env.HOME = fixture.env.HOME;
    resolveHookProject({ cwd: fixture.cwd, base: fixture.base, scope: hookCaptureScope(fixture.cwd, fixture.base), publishCache: false,
      timeRemaining: () => 2000, gitRead: () => { throw new Error("project cache miss"); } });
    return true;
  } catch { return false; }
  finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
  }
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
      return { kind: "cache-start", event, exit: result.exitCode, files: platformCacheFiles(home), series };
    } finally { fixture.close(); }
  });
}

/**
 * @param onRow receives each series row as soon as it is taken, so a start that later fails leaves the calls before it.
 */
export async function measureCalls(root: string, runs: number, events: readonly CallEvent[] = callEvents, workerStages = false, launch?: HookLaunch, onRow?: (row: Record<string, unknown>) => void) {
  root = realPath(root);
  validateCallAnchors(root);
  const dir = mkdtempSync(join(tmpdir(), "amem-hook-calls-"));
  const preload = join(dir, "preload.ts"), trace = join(dir, "trace.jsonl"), failure = join(dir, "failure.txt");
  const cacheHome = join(dir, "cache-home"), workerHome = join(dir, "worker-home"), warmTranspilerCache = join(dir, "warm-transpiler");
  mkdirSync(cacheHome);
  mkdirSync(warmTranspilerCache);
  if (workerStages) mkdirSync(workerHome);
  // One HOME for the whole series. The product starts the worker with PATH, HOME and AMEM_HOME only, so a cache variable
  // passed to the hook can never reach it; HOME (with XDG_CACHE_HOME under it) is the one input both starts keep, and it
  // is where Bun then writes the platform cache this series counts. A fresh fixture home per call would leave that cache
  // cold for every sample, so the series home is shared and the warmup sweep is what fills it, out of real calls only.
  // The project-cache warm runs under this same home, which is the only home the binding it publishes can answer for.
  const countedHome = workerStages ? workerHome : cacheHome;
  writeFileSync(preload, preloadSource(root, trace, failure, workerStages), { mode: 0o600 });
  writeFileSync(failure, "", { mode: 0o600 });
  try {
    const sample = async (event: CallEvent, cache: "miss" | "hit", run: number, expected?: number, instrumented = true) => {
      const fixture = hookFixture();
      try {
        fixture.env.HOME = countedHome;
        fixture.env.XDG_CACHE_HOME = join(countedHome, ".cache");
        if (cache === "hit") {
          warmProjectCache(root, fixture, countedHome, warmTranspilerCache);
          if (!projectCacheHit(fixture)) {
            throw new Error(`the warmed project cache did not answer a hit for ${event} under ${countedHome}, so the series would time a miss and call it a hit; check the fixture cwd, scope and git validity, then rerun.`);
          }
        }
        return await runCall(root, fixture, event, cache, run, launch || !instrumented ? undefined : preload, trace, failure, countedHome, expected, launch);
      } finally { fixture.close(); }
    };
    // One throwaway sweep per event and cache state warms every start this arm makes. The count it leaves is then fixed
    // for the series, so a call that compiles something new is reported instead of averaged into the p50.
    let expectedCacheFiles = 0;
    for (let sweep = 0; sweep < 5; sweep++) {
      const before = platformCacheFiles(countedHome);
      for (const event of events) {
        await sample(event, "miss", -1);
        await sample(event, "hit", -1);
        if (workerStages) { await sample(event, "miss", -1, undefined, false); await sample(event, "hit", -1, undefined, false); }
      }
      expectedCacheFiles = platformCacheFiles(countedHome);
      if (expectedCacheFiles === before) break;
      if (sweep === 4) {
        throw new Error(`Bun's platform transpiler cache under ${countedHome} did not stabilize after five warmup sweeps (found ${expectedCacheFiles} files); check which start compiles new modules, then rerun.`);
      }
    }
    // An arm with no TypeScript start writes no cache and reports 0. Any other arm leaving it empty means the measured
    // processes are not writing the cache this count reads, and the series would report an empty figure it cannot stand.
    if (hasJitStart(launch) && expectedCacheFiles === 0) {
      throw new Error(`the counted transpiler cache under ${countedHome} is empty after the warmup sweep, but this arm starts TypeScript through Bun; it was read at Library/Caches/bun, .cache/bun and .bun/install/cache, so check that HOME reaches that start, then rerun.`);
    }
    const out = [];
    for (const event of events) for (const cache of ["miss", "hit"] as const) {
      const samples: CallSample[] = [], control: CallSample[] = [], retakes: CallSample[] = [];
      for (let run = 0; run < runs; run++) {
        if (workerStages && run % 2 === 1) { const taken = await sample(event, cache, run, expectedCacheFiles, false); control.push(taken); onRow?.({ kind: "control", ...taken }); }
        let taken = await sample(event, cache, run, expectedCacheFiles);
        // Only a call this harness's own bound ended is the host's, not the arm's, so only it is retaken; the retakes
        // stay beside the sample the series uses, and one that survives both retakes is compared as incomplete.
        for (let retake = 1; taken.outcome === "host-stall" && retake <= 2; retake++) { retakes.push(taken); onRow?.({ kind: "retake", ...taken }); taken = await sample(event, cache, run, expectedCacheFiles); }
        samples.push(taken);
        onRow?.({ kind: "sample", ...taken });
        if (workerStages && run % 2 === 0) { const taken = await sample(event, cache, run, expectedCacheFiles, false); control.push(taken); onRow?.({ kind: "control", ...taken }); }
      }
      const summary = summarize(samples, launch);
      onRow?.({ kind: "summary", ...summary });
      if (workerStages) onRow?.({ kind: "worker-summary", ...summarizeWorker(samples, control) });
      out.push({ summary, samples, retakes, ...(workerStages ? { worker: summarizeWorker(samples, control), control } : {}) });
    }
    return { cells: out, attribution: attributeStarts(root, dir, events, launch, expectedCacheFiles, preload) };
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
      const escaping = Object.keys(env).filter(key => ["HOME", "AMEM_HOME", "AGENTHUB_HOME", "XDG_CONFIG_HOME"].includes(key));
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
  // The reference is read before anything is written. Two paths that name one file would make the write destroy the
  // baseline this run is judged against, and a reference that is not a record stops the run before it starts.
  let referenceRows: unknown[] | undefined;
  if (referenceArg !== undefined) {
    const referencePath = resolve(referenceArg);
    const real = (path: string) => { try { return realPath(path); } catch { return path; } };
    if (outPath !== undefined && (outPath === referencePath || real(outPath) === real(referencePath))) {
      console.error(`measure-hook-calls: --out ${outArg} and --compare-with ${referenceArg} name the same file, so writing this run would replace the baseline it is compared against; give --out a path of its own and rerun`);
      process.exit(2);
    }
    let reference: unknown;
    try { reference = JSON.parse(readFileSync(referencePath, "utf8")); } catch { reference = undefined; }
    if (!Array.isArray(reference)) { console.error(`measure-hook-calls: --compare-with ${referenceArg} is not the --out record of another run; write that run with --out and rerun`); process.exit(2); }
    referenceRows = reference as unknown[];
  }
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
  let measured: Awaited<ReturnType<typeof measureCalls>>;
  try { measured = await measureCalls(root, runs, events, workerStages, hookLaunch, emit); }
  catch (error) { persist(); throw error; }
  // What each of this arm's own starts leaves in the cache the series asserts, before the series rows that quote it.
  for (const row of measured.attribution) emit(row);
  let withheld = false;
  if (referenceRows !== undefined) {
    const referenceSamples = (referenceRows as { kind?: string }[]).filter(row => row.kind === "sample") as CallSample[];
    const referenceArm = ((referenceRows[0] as { label?: string | null } | undefined)?.label) ?? "unlabelled";
    const compared = compareTimed(referenceSamples, referenceArm, samples, hookLaunch?.label ?? (hookLaunch ? "hook-exec" : "jit"));
    const gate = timedGate(compared);
    for (const row of compared) if (!row.equal) emit({ kind: "mismatch", ...row });
    emit({ kind: "equivalence", ...gate });
    withheld = gate.gate !== "pass";
  }
  persist();
  if (withheld) process.exitCode = 1;
}
