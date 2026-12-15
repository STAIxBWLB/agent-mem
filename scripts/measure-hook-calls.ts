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
 * No product code changes; nothing here runs on a capture path.
 * ponytail: marks are wall-clock points in one process; overlapping async stages are reported as intervals, not
 * exclusive slices, so shares can sum above 100%. Upgrade: a per-stage exclusive-time sampler if ranking needs it.
 */
import { deepStrictEqual } from "node:assert";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readHookSpoolStatus } from "../src/hook-spool.ts";
import { realPath } from "../src/memory/platform.ts";
import { hookFixture } from "../test/fakes/hooks-fixture.ts";
import { instrument, instrumentedFiles, nativeCommandKind } from "./hook-call-marks.ts";

export const callEvents = ["PreToolUse", "PostToolUse", "UserPromptSubmit", "SessionStart"] as const;
type CallEvent = typeof callEvents[number];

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
 const cache=process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH;
 const workerEnv=${workerStages}
  ? {...options?.env,BUN_OPTIONS:process.env.BUN_OPTIONS}
  : {...options?.env,BUN_RUNTIME_TRANSPILER_CACHE_PATH:cache};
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

export interface CallSample { event: CallEvent; cache: "miss" | "hit"; wallMs: number; spoolBefore: { active: number; reserve: number }; cwdEntries: number; transpilerFiles: number; captureRowsBefore: 0; captureRowsAfter?: number; stdout?: string; spoolAfter?: number; exit: number | null; marks: { child: boolean; stage: string; ms: number; id?: number; outcome?: string }[] }

function captureRowsInFixture(base: string): number {
  if (!existsSync(base)) return 0;
  let count = 0;
  for (const path of readdirSync(base, { recursive: true, encoding: "utf8" })) {
    if (!/(?:^|[\\/])capture\.db$/.test(path)) continue;
    const db = new Database(join(base, path), { readonly: true });
    try { count += (db.query("SELECT count(*) AS count FROM rows").get() as { count: number }).count; }
    finally { db.close(); }
  }
  return count;
}

function cacheFileCount(path: string): number {
  return readdirSync(path, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).length;
}

function assertWarmCache(actual: number, expected: number): void {
  if (actual === 0 || actual !== expected) {
    throw new Error(`Bun transpiler cache changed during the series (expected ${expected} files, found ${actual}); check which preload or hook path was not warmed and rerun with a fresh cache.`);
  }
}

/** Runs one installed-form hook call and returns its marks relative to the parent's spawn. */
function runCall(root: string, f: ReturnType<typeof hookFixture>, event: CallEvent, cache: "miss" | "hit", run: number, preload: string | undefined, trace: string, failure: string, transpilerCache: string, expectedCacheFiles?: number): CallSample {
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
  const transpilerFiles = cacheFileCount(transpilerCache);
  if (expectedCacheFiles !== undefined) assertWarmCache(transpilerFiles, expectedCacheFiles);
  writeFileSync(trace, "", { mode: 0o600 });
  const payload = { session_id: `calls-${run}`, hook_event_name: event, cwd: f.cwd, prompt: `call ${run}`, tool_name: "Bash", tool_input: { command: `echo ${run}` }, tool_response: { stdout: "ok" } };
  const started = performance.timeOrigin + performance.now();
  const result = Bun.spawnSync([process.execPath, "--smol", join(root, "bin/amem.js"), "hook", event], { cwd: f.cwd, env: { ...f.env, ...(preload ? { BUN_OPTIONS: `--preload=${preload}` } : {}), BUN_RUNTIME_TRANSPILER_CACHE_PATH: transpilerCache },
    stdin: Buffer.from(JSON.stringify(payload)), stdout: "pipe", stderr: "pipe", timeout: 10000 });
  const wallMs = performance.timeOrigin + performance.now() - started;
  const anchorFailure = readFileSync(failure, "utf8").trim();
  if (anchorFailure) throw new Error(`measure-hook-calls ${event} ${cache} run ${run}: preload anchor failed: ${anchorFailure}`);
  if (result.exitCode !== 0) throw new Error(`measure-hook-calls ${event} ${cache} run ${run}: exit ${result.exitCode} signal ${result.signalCode ?? "none"}, stderr: ${stderrExcerpt(result.stderr.toString())}; check that ${root}/bin/amem.js hook ${event} runs from that root and rerun`);
  const marks = readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { child: boolean; stage: string; at: number; id?: number; outcome?: string })
    .map(row => ({ child: row.child, stage: row.stage, id: row.id, outcome: row.outcome, ms: Math.round((row.at - started) * 100) / 100 }));
  if (expectedCacheFiles !== undefined) assertWarmCache(cacheFileCount(transpilerCache), expectedCacheFiles);
  const sample: CallSample = { event, cache, wallMs, spoolBefore, cwdEntries, transpilerFiles, captureRowsBefore: 0, exit: result.exitCode, marks };
  if (!preload && run >= 0) {
    const after = readHookSpoolStatus(f.base);
    if (!after.complete) throw new Error("The post-call spool inventory is incomplete; inspect the benchmark fixture and rerun.");
    sample.spoolAfter = after.active.files + after.reserve.files;
    sample.captureRowsAfter = captureRowsInFixture(f.base);
    sample.stdout = result.stdout.toString();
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

export function summarize(samples: CallSample[]) {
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
  return { event: samples[0]!.event, cache: samples[0]!.cache, runs: samples.length, outerWallP50: outer, spoolBefore: samples[0]!.spoolBefore, captureRowsBefore: 0, transpilerFiles: samples[0]!.transpilerFiles, cwdEntries: [...new Set(samples.map(s => s.cwdEntries))], workerOutcomes, cacheHitsObserved: samples.filter(s => first(s, "project-cache-hit") !== undefined).length, stages,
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
}

function warmProjectCache(root: string, fixture: ReturnType<typeof hookFixture>, transpilerCache: string): void {
  const project = JSON.stringify(join(root, "src/hook-project.ts"));
  const spool = JSON.stringify(join(root, "src/hook-spool.ts"));
  const script = `import { resolveHookProject } from ${project};
import { hookCaptureScope } from ${spool};
const cwd = process.cwd(), base = process.env.AMEM_HOME;
resolveHookProject({ cwd, base, scope: hookCaptureScope(cwd, base), timeRemaining: () => 2000 });`;
  const result = Bun.spawnSync([process.execPath, "--smol", "-e", script], {
    cwd: fixture.cwd, env: { ...fixture.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: transpilerCache }, stdout: "pipe", stderr: "pipe", timeout: 10000,
  });
  if (result.exitCode !== 0) {
    throw new Error(`Could not warm the fixture project cache: ${stderrExcerpt(result.stderr.toString())}; check the selected package root and rerun.`);
  }
}

export function measureCalls(root: string, runs: number, events: readonly CallEvent[] = callEvents, workerStages = false) {
  root = realPath(root);
  validateCallAnchors(root);
  const dir = mkdtempSync(join(tmpdir(), "amem-hook-calls-"));
  const preload = join(dir, "preload.ts"), trace = join(dir, "trace.jsonl"), failure = join(dir, "failure.txt");
  const transpilerCache = join(dir, "transpiler-cache"), workerHome = join(dir, "worker-home");
  if (workerStages) mkdirSync(workerHome);
  mkdirSync(transpilerCache);
  writeFileSync(preload, preloadSource(root, trace, failure, workerStages), { mode: 0o600 });
  writeFileSync(failure, "", { mode: 0o600 });
  try {
    const sample = (event: CallEvent, cache: "miss" | "hit", run: number, expected?: number, instrumented = true) => {
      const fixture = hookFixture();
      try {
        if (workerStages) fixture.env.HOME = workerHome;
        if (cache === "hit") warmProjectCache(root, fixture, transpilerCache);
        return runCall(root, fixture, event, cache, run, instrumented ? preload : undefined, trace, failure, transpilerCache, expected);
      } finally { fixture.close(); }
    };
    let expectedCacheFiles = 0;
    for (let sweep = 0; sweep < 5; sweep++) {
      const before = cacheFileCount(transpilerCache);
      for (const event of events) {
        sample(event, "miss", -1);
        sample(event, "hit", -1);
        if (workerStages) { sample(event, "miss", -1, undefined, false); sample(event, "hit", -1, undefined, false); }
      }
      expectedCacheFiles = cacheFileCount(transpilerCache);
      if (expectedCacheFiles > 0 && expectedCacheFiles === before) break;
      if (sweep === 4) {
        throw new Error(`Bun transpiler cache did not stabilize after five warmup sweeps (found ${expectedCacheFiles} files); check the cache path and preload, then rerun.`);
      }
    }
    const out = [];
    for (const event of events) for (const cache of ["miss", "hit"] as const) {
      const samples: CallSample[] = [], control: CallSample[] = [];
      for (let run = 0; run < runs; run++) {
        if (workerStages && run % 2 === 1) control.push(sample(event, cache, run, expectedCacheFiles, false));
        samples.push(sample(event, cache, run, expectedCacheFiles));
        if (workerStages && run % 2 === 0) control.push(sample(event, cache, run, expectedCacheFiles, false));
      }
      out.push({ summary: summarize(samples), samples, ...(workerStages ? { worker: summarizeWorker(samples, control), control } : {}) });
    }
    return out;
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
  const usage = "use --runs <positive integer>, --root <package root>, --events <comma-separated subset of " + callEvents.join(",") + "> and rerun";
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
  const events = (eventsArg?.split(",") ?? (workerStages ? callEvents.slice(0, 3) : callEvents)) as CallEvent[];
  const unknownEvents = events.filter(event => !callEvents.includes(event));
  if (unknownEvents.length) { console.error(`measure-hook-calls: unknown --events ${unknownEvents.join(",")}; use a comma-separated subset of ${callEvents.join(",")} and rerun`); process.exit(2); }
  if (process.argv.includes("--self-check")) { selfCheck(); console.log("hook call marks: OK"); process.exit(0); }
  if (process.argv.includes("--startup-gap")) { for (const row of startupGap(runs)) console.log(JSON.stringify(row)); process.exit(0); }
  if (process.argv.includes("--inventory")) { console.log(JSON.stringify(await launchInventory(), null, 1)); process.exit(0); }
  selfCheck();
  // The fixture cwd lives under os.tmpdir(); Bun's start scales with that directory (see --startup-gap), so record it.
  let tmpEntries: number | undefined; try { tmpEntries = readdirSync(tmpdir()).length; } catch { /* reported as unknown */ }
  console.log(JSON.stringify({ tmpdir: tmpdir(), tmpdirEntries: tmpEntries ?? null, launchCwdEntries: readdirSync(process.cwd()).length, bun: Bun.version, platform: process.platform }));
  for (const row of measureCalls(root, runs, events, workerStages)) {
    for (const sample of row.samples) console.log(JSON.stringify({ kind: "sample", ...sample }));
    console.log(JSON.stringify({ kind: "summary", ...row.summary }));
    if (row.worker && row.control) {
      for (const sample of row.control) console.log(JSON.stringify({ kind: "control", ...sample }));
      console.log(JSON.stringify({ kind: "worker-summary", ...row.worker }));
    }
  }
}
