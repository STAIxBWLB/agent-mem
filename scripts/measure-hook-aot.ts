/**
 * #1068 T2 (measurement only): the AOT (compiled) hook stage, its AC4 equivalence cells and its deadline kill.
 *
 * `bun check --aot` only reports what `bun build --compile --aot` would refuse; the executable itself comes from the
 * build. Three source assumptions do not survive compilation, and this file makes exactly those three edits in a
 * stage copy outside the package (never in the repository):
 * 1. bin/amem.js re-execs itself with `process.execve` for `--smol`; a compiled binary has no interpreter to enter.
 * 2. src/hooks.ts spawns `./session-brief-worker.ts` through `process.execPath`; the stage names the worker argv.
 * 3. src/memory/formats.ts reads `../../package.json` beside the module; the stage keeps the build's own release.
 * Then it builds both entries, re-runs `bun check --aot` on both, and compares the compiled arms against the installed
 * JIT command line on fresh fixtures per event: exit status, the memory home's file paths, the capture rows the call
 * wrote, stdout (fixture hashes, times and paths masked), the drained spool (a call that exits 0 without writing its
 * capture does not count as completed) and the hook's own `kind: "hook"` metric row minus timers and RSS. Each arm's
 * first calls per event are cold starts and are recorded apart as warmups, never compared.
 * One arm stops the worker with SIGSTOP — by the hook's own child pid, because a `pgrep -f` poll costs longer than the
 * worker lives — so the parent's deadline kill, its reap bound and the retained capture are observed on the compiled
 * pair rather than only asserted by the JIT test fixture.
 *
 * Nothing here runs on a capture path and no product file changes; the stage lives under os.tmpdir().
 * ponytail: three stage patches, not build flags, because the assumptions are source-level (an execve, a `.ts` worker
 * path, a package.json beside the binary). Upgrade: `--define`/`--asset`/a worker argv flag once a compiled build can
 * name the worker and the release by itself.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { readHookSpoolStatus, stageHookCapture } from "../src/hook-spool.ts";
import { hookFixture } from "../test/fakes/hooks-fixture.ts";

export const equivalenceEvents = ["PreToolUse", "PostToolUse", "UserPromptSubmit", "SessionStart"] as const;
type EquivalenceEvent = typeof equivalenceEvents[number];
type Fixture = ReturnType<typeof hookFixture>;
type Metric = Record<string, unknown>;

/** The events whose handler drains the worker's capture; SessionStart keeps its one spool file by design on every arm. */
const DRAINING_EVENTS: ReadonlySet<string> = new Set(["PreToolUse", "PostToolUse", "UserPromptSubmit"]);
/** A call that neither drained nor recorded a deadline kill overran on its own, which measures the host, not the stage. */
const STALL_RETAKES = 2;
/** The deadline call's own wait on the hook: far above the host's 1 s budget, and finite so a stuck hook is recorded. */
const DEADLINE_EXIT_BOUND_MS = 20_000;

/** Fields only the volatile wrapper carries: a row's identity and clock, never its content. */
const VOLATILE_ROW_FIELDS = ["id", "at", "session"] as const;
/** Metric fields a stage must not move. wallMs, rssMB, rawRssMB, drainStartMs and at are timers or memory, compared apart. */
const METRIC_COMPARED = ["abandonedChildren", "captureDrops", "captureDropReason", "drainSkipped", "drained", "recapShown", "recapSkip", "rssScope", "rssSources", "transcriptOffset", "transcriptStopReason"] as const;

const stagePatches = (version: string) => [
  {
    file: "bin/amem.js",
    anchor: `    // Replace this bootstrap before importing stores/policy. One PID, stdin and process group survive;
    // there is no third resident Bun process and the original invocation still owns the wall budget.
    if (!process.execArgv.includes("--smol")) {
      process.execve(process.execPath, [process.execPath, "--smol", ...process.execArgv, import.meta.path, ...args],
        { ...process.env, AMEM_HOOK_BOOT_AT: String(absoluteStart) });
    }`,
    replacement: `    // #1068 T2 patch 1/3: a compiled executable cannot execve into an interpreter, so this stage keeps its own PID.
    // Only the re-exec is dropped; the boot clock handoff below is the real one, so the deadline path stays shipped.`,
  },
  {
    file: "src/hooks.ts",
    anchor: `    const child = Bun.spawn([process.execPath, "--smol", fileURLToPath(new URL("./session-brief-worker.ts", import.meta.url))],`,
    replacement: `    // #1068 T2 patch 2/3: a compiled parent has no TypeScript worker beside it; the stage names the worker argv.
    const stagedWorker = process.env.AMEM_HOOK_WORKER ? JSON.parse(process.env.AMEM_HOOK_WORKER) as string[] : undefined;
    const child = Bun.spawn(stagedWorker ?? [process.execPath, "--smol", fileURLToPath(new URL("./session-brief-worker.ts", import.meta.url))],`,
  },
  {
    file: "src/memory/formats.ts",
    anchor: `const READER_VERSION: string | undefined = (() => {
  try { const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: unknown }; return typeof version === "string" && SEMVER.test(version) ? version : undefined; }
  catch { return undefined; }
})();`,
    replacement: `// #1068 T2 patch 3/3: a compiled executable has no package.json beside it; its own build release is the literal.
const READER_VERSION: string | undefined = ${JSON.stringify(version)};`,
  },
];

/** One substitution, refused unless the anchor occurs exactly once; the stage must never patch by luck. */
export function replaceOnce(file: string, text: string, anchor: string, replacement: string): string {
  const count = text.split(anchor).length - 1;
  if (count !== 1) throw new Error(`${file}: the stage anchor occurs ${count} times, not once; the base moved and the patch needs a re-read`);
  return text.replace(anchor, replacement);
}

/** Fail before building when any anchor drifted: the stage copy then differs from the shipped source. */
export function validateStageAnchors(root: string): void {
  const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
  for (const patch of stagePatches(version)) replaceOnce(patch.file, readFileSync(join(root, patch.file), "utf8"), patch.anchor, patch.replacement);
}

function excerpt(text: string): string {
  const errorAt = text.search(/^(?:\w*error|error):/m);
  return (errorAt < 0 ? text.slice(-400) : text.slice(errorAt, errorAt + 400)).trim() || "(empty)";
}

/** Bun reports a signal as a name or its number; the receipt and the comparison need one spelling. */
const signalName = (value: string | number | null | undefined): string | null => value === null || value === undefined ? null : String(value);

function runCommand(argv: string[], cwd: string, timeout = 600_000, env?: NodeJS.ProcessEnv) {
  const result = Bun.spawnSync(argv, { cwd, ...(env ? { env } : {}), stdout: "pipe", stderr: "pipe", timeout });
  return { exit: result.exitCode, signal: signalName(result.signalCode), stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

export interface StageEntry { file: string; bytes: number; buildMs: number; buildId?: string; bundleModules?: number; checkedLines?: number; output: string }
export interface Stage { dir: string; version: string; hook: StageEntry; worker: StageEntry }

function compile(dir: string, entry: string, name: string): StageEntry {
  const outfile = join(dir, "dist", name);
  mkdirSync(dirname(outfile), { recursive: true });
  const started = performance.now();
  const built = runCommand([process.execPath, "build", "--compile", "--aot", "--outfile", outfile, entry], dir);
  const buildMs = Math.round(performance.now() - started);
  if (built.exit !== 0) {
    throw new Error(`bun build --compile --aot refused ${entry} (exit ${built.exit}): ${excerpt(built.stderr || built.stdout)}; a named flag or a new stage patch would be needed, so stop and report`);
  }
  const number = (pattern: RegExp) => { const found = pattern.exec(built.stdout); return found ? Number(found[1]!.replaceAll(",", "")) : undefined; };
  return { file: outfile, bytes: statSync(outfile).size, buildMs, buildId: /build id\s+([0-9a-f]{32})/.exec(built.stdout)?.[1],
    bundleModules: number(/bundle\s+([\d,]+) modules/), checkedLines: number(/check\s+([\d,]+) lines/), output: built.stdout.trim() };
}

/** git archive HEAD (or a --tree copy of an existing package tree) into an empty directory, the three named patches, then both compiled entries. */
export function buildStage(root: string, dir: string, tree?: string): Stage {
  if (existsSync(join(dir, "bin/amem.js"))) throw new Error(`${dir} already holds a tree; give a new --stage directory so the stage stays the base plus its named patches`);
  if (tree && (!existsSync(join(tree, "package.json")) || !existsSync(join(tree, "bin/amem.js")))) throw new Error(`${tree} is not a package tree; --tree needs a directory holding package.json and bin/amem.js`);
  mkdirSync(dir, { recursive: true });
  const tar = join(dirname(dir), `amem-stage-${process.pid}.tar`);
  try {
    if (tree) {
      // A mirrored tree carries no .git and shares the package root's node_modules; copy the package files only.
      const copied = runCommand(["tar", "-cf", tar, "-C", tree, "--exclude=./node_modules", "--exclude=./.git", "--exclude=./dist", "."], tree);
      if (copied.exit !== 0) throw new Error(`tar copy of ${tree} failed (exit ${copied.exit}): ${excerpt(copied.stderr)}; check the --tree and rerun`);
    } else {
      const archived = runCommand(["git", "-C", root, "archive", "--format=tar", "-o", tar, "HEAD"], root);
      if (archived.exit !== 0) throw new Error(`git archive HEAD failed (exit ${archived.exit}): ${excerpt(archived.stderr)}; check the --root, or pass --tree for a tree that carries no .git, and rerun`);
    }
    const extracted = runCommand(["tar", "-xf", tar, "-C", dir], root);
    if (extracted.exit !== 0) throw new Error(`tar extraction failed (exit ${extracted.exit}): ${excerpt(extracted.stderr)}; rerun with a writable --stage directory`);
  } finally { if (existsSync(tar)) unlinkSync(tar); }
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  const version = (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version: string }).version;
  for (const patch of stagePatches(version)) {
    const path = join(dir, patch.file), text = readFileSync(path, "utf8");
    const mode = statSync(path).mode;
    writeFileSync(path, replaceOnce(patch.file, text, patch.anchor, patch.replacement), { mode });
  }
  return { dir, version, hook: compile(dir, "bin/amem.js", "amem-hook"), worker: compile(dir, "src/session-brief-worker.ts", "amem-worker") };
}

export interface AotReview { entry: string; exit: number | null; signal: string | null; errors: number; warnings: Record<string, number>; locations: string[]; files?: number; lines?: number; runTimeRegex?: string; output: string }

/** `bun check --aot` for one entry: findings counted by code, with the file and line of each. */
export function reviewAot(stage: string, entry: string): AotReview {
  const checked = runCommand([process.execPath, "check", "--aot", "--no-pretty", entry], stage);
  const text = `${checked.stdout}${checked.stderr}`;
  const warnings: Record<string, number> = {};
  const locations: string[] = [];
  for (const found of text.matchAll(/^(.+?)\((\d+),(\d+)\): warning (TS\d+):/gm)) {
    const code = found[4]!;
    warnings[code] = (warnings[code] ?? 0) + 1;
    locations.push(`${found[1]}:${found[2]}:${found[3]}`);
  }
  const summary = /No type errors in ([\d,]+) files, ([\d,]+) lines/.exec(text);
  const regex = /note\s+(.+ compiled at run time.*)/.exec(text)?.[1]?.trim();
  return { entry, exit: checked.exit, signal: checked.signal, errors: (text.match(/^.+\(\d+,\d+\): error TS\d+:/gm) ?? []).length,
    warnings, locations: locations.sort(), files: summary ? Number(summary[1]!.replaceAll(",", "")) : undefined,
    lines: summary ? Number(summary[2]!.replaceAll(",", "")) : undefined, runTimeRegex: regex, output: text.trim() };
}

export interface Arm { name: string; argv: string[]; env: Record<string, string> }
/** The three cells of #1068 T2: the installed JIT command line, then the compiled pair in two steps. */
export function stageArms(root: string, stage: Stage): Arm[] {
  const worker = JSON.stringify([process.execPath, "--smol", join(stage.dir, "src/session-brief-worker.ts")]);
  return [
    { name: "jit", argv: [process.execPath, "--smol", join(root, "bin/amem.js"), "hook"], env: {} },
    { name: "compiled-hook+jit-worker", argv: [join(stage.dir, "dist/amem-hook"), "hook"], env: { AMEM_HOOK_WORKER: worker } },
    { name: "compiled", argv: [join(stage.dir, "dist/amem-hook"), "hook"], env: { AMEM_HOOK_WORKER: JSON.stringify([join(stage.dir, "dist/amem-worker")]) } },
  ];
}

const payload = (event: EquivalenceEvent, cwd: string, run: number) => ({
  session_id: `aot-${event}-${run}`, hook_event_name: event, source: "startup", cwd,
  prompt: `aot ${run}`, tool_name: "Bash", tool_input: { command: `echo ${run}` }, tool_response: { stdout: "ok" },
});

function readMetrics(base: string): Metric[] {
  const file = join(base, "metrics.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap(line => {
    try { return [JSON.parse(line) as Metric]; } catch { return []; }
  });
}

async function captureRows(f: Fixture): Promise<Record<string, unknown>[]> {
  const { CaptureStore } = await import("../src/memory/capture.ts");
  try {
    const store = new CaptureStore({ memoryDir: f.base, project: f.project, cwd: f.cwd });
    try { return store.readPage({ project: f.project, limit: 256 }).rows as unknown as Record<string, unknown>[]; } finally { store.close(); }
  } catch (error) {
    if (/no such table: rows/i.test((error as Error)?.message ?? "")) return [];
    throw error;
  }
}

/**
 * A fixture's own hashes: its directory is fresh per arm and per run, so the project log key, the project
 * directory, the session file name and the row's `project@` label all differ while nothing about the call does.
 */
export function maskHash(text: string): string {
  return text.replace(/\b[0-9a-f]{64}\b/g, "<hex64>").replace(/\b[0-9a-f]{16}\b/g, "<hex16>").replace(/\b[0-9a-f]{8}\b/g, "<hex8>");
}

/** Paths under the memory home, minus the files whose names or contents are per-call (spool items carry a uuid name). */
function homePaths(base: string): string[] {
  if (!existsSync(base)) return [];
  return readdirSync(base, { recursive: true, encoding: "utf8" })
    .filter(path => !/(?:^|[\\/])hook-spool(?:[\\/]|$)/.test(path) && !/(?:-wal|-shm|\.lock)$/.test(path))
    .sort()
    .map(maskHash);
}

/** What a call must reproduce exactly: content, not its clock, its row ids or its fixture hashes. */
export function comparableRow(row: Record<string, unknown>): string {
  const kept = Object.entries(row).filter(([key]) => !(VOLATILE_ROW_FIELDS as readonly string[]).includes(key)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return JSON.stringify(kept.map(([key, value]) => [key, typeof value === "string" ? maskHash(value) : value]));
}

export function comparableMetric(metric: Metric | undefined): string {
  if (!metric) return "none";
  return JSON.stringify(METRIC_COMPARED.flatMap(key => metric[key] === undefined ? [] : [[key, metric[key]] as [string, unknown]]));
}

/** Volatile text only: the fixture root, a fixture hash, an ISO stamp, and a bare elapsed figure. */
export function maskVolatile(text: string, root: string): string {
  return maskHash(text.split(root).join("<root>"))
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "<at>")
    .replace(/\b\d+(?:\.\d+)? ?ms\b/g, "<ms>");
}

/**
 * A call that ended with work still spooled, having neither drained it nor recorded the deadline kill that would
 * account for it, overran on its own — the host stalled, so the call says nothing about the stage. A recorded kill
 * (`drainSkipped`) is the opposite: that is the compiled arm hitting the deadline, and it must be compared.
 */
export function stalledCall(event: string, pending: number, metric: Metric | undefined): boolean {
  return DRAINING_EVENTS.has(event) && pending > 0 && metric?.drained === undefined && metric?.drainSkipped === undefined;
}

export interface CallResult { arm: string; event: string; run: number; exit: number | null; signal: string | null; wallMs: number; rssMB?: number; stdoutBytes: number; home: string[]; rows: string[]; spoolAfter: number; metric: string; stalled: boolean; masked: { stdout: string; stderr: string } }

async function runArm(arm: Arm, f: Fixture, event: EquivalenceEvent, run: number): Promise<CallResult> {
  const spoolBefore = readHookSpoolStatus(f.base);
  if (!spoolBefore.complete) throw new Error(`the fixture spool inventory is incomplete before ${event}; rerun with a fresh fixture`);
  const metricsBefore = readMetrics(f.base).length;
  const started = performance.now();
  const result = Bun.spawnSync([...arm.argv, event], { cwd: f.cwd, env: { ...f.env, ...arm.env },
    stdin: Buffer.from(JSON.stringify(payload(event, f.cwd, run))), stdout: "pipe", stderr: "pipe", timeout: 10_000 });
  const wallMs = Math.round((performance.now() - started) * 100) / 100;
  const spoolAfter = readHookSpoolStatus(f.base);
  if (!spoolAfter.complete) throw new Error(`the fixture spool inventory is incomplete after ${event}; inspect the call and rerun`);
  const metric = readMetrics(f.base).slice(metricsBefore).filter(row => row.kind === "hook").at(-1);
  const pending = spoolAfter.active.files + spoolAfter.reserve.files;
  return {
    arm: arm.name, event, run, exit: result.exitCode, signal: signalName(result.signalCode), wallMs, rssMB: typeof metric?.rssMB === "number" ? Math.round(metric.rssMB * 10) / 10 : undefined,
    stdoutBytes: result.stdout.byteLength, home: homePaths(f.base),
    rows: (await captureRows(f)).map(comparableRow).sort(),
    spoolAfter: pending, metric: comparableMetric(metric),
    stalled: stalledCall(event, pending, metric),
    masked: { stdout: maskVolatile(result.stdout.toString(), f.root), stderr: maskVolatile(result.stderr.toString(), f.root) },
  };
}

export interface Verdict { event: string; reference: string; arm: string; equal: boolean; differing: string[]; runs: number }

function compareCalls(reference: CallResult[], candidate: CallResult[]): Verdict {
  const differing: string[] = [];
  const field = (name: string, pick: (row: CallResult) => unknown) => {
    const left = reference.map(row => JSON.stringify(pick(row))), right = candidate.map(row => JSON.stringify(pick(row)));
    if (left.length !== right.length || left.some((value, index) => value !== right[index])) differing.push(name);
  };
  field("exit", row => row.exit);
  field("signal", row => row.signal);
  field("stdout", row => row.masked.stdout);
  field("stderr", row => row.masked.stderr);
  field("home paths", row => row.home);
  field("capture rows", row => row.rows);
  field("spool after", row => row.spoolAfter);
  field("metric", row => row.metric);
  const first = reference[0];
  return { event: first?.event ?? "?", reference: first?.arm ?? "?", arm: candidate[0]?.arm ?? "?", equal: differing.length === 0, differing, runs: reference.length };
}

/**
 * One cell per event and arm; a compiled arm that exits 0 without its capture does not match a JIT call that wrote one.
 * Each arm's first calls per event pay a cold start (a freshly written executable has no pages in the buffer cache, and
 * the first run of the worker has no transpile cache) that can outlast the handler deadline, so three throwaway calls
 * are recorded apart as warmups and never compared: the cells measure the warm path. Three, because a freshly built
 * compiled hook has needed more than one call before it fits the deadline on this host, and the count is fixed rather
 * than driven by the outcome so that a missing capture on a warm call still shows up as a differing cell.
 * A cell that overran on its own — work left spooled with neither a drain nor a recorded deadline kill — is re-taken
 * twice and every discarded attempt is recorded, so one host stall on either arm is reported rather than counted as a
 * divergence; an arm that keeps overrunning exhausts the retakes and stays a differing cell.
 */
export const WARMUP_RUNS = 3;

export async function equivalence(root: string, stage: Stage, events: readonly EquivalenceEvent[] = equivalenceEvents, runs = 3): Promise<{ warmups: CallResult[]; stalls: CallResult[]; calls: CallResult[]; verdicts: Verdict[] }> {
  const arms = stageArms(root, stage), warmups: CallResult[] = [], stalls: CallResult[] = [], calls: CallResult[] = [], verdicts: Verdict[] = [];
  for (const event of events) {
    const byArm = new Map<string, CallResult[]>();
    for (const arm of arms) {
      const results: CallResult[] = [];
      for (let warmRun = 0; warmRun < WARMUP_RUNS; warmRun++) {
        const warm = hookFixture();
        try { await warm.seed(); warmups.push(await runArm(arm, warm, event, -1 - warmRun)); } finally { warm.close(); }
      }
      for (let run = 0; run < runs; run++) {
        for (let retake = 0; ; retake++) {
          const f = hookFixture();
          let result: CallResult;
          try { await f.seed(); result = await runArm(arm, f, event, run); } finally { f.close(); }
          if (!result.stalled || retake >= STALL_RETAKES) { results.push(result); break; }
          stalls.push(result);
        }
      }
      byArm.set(arm.name, results);
      calls.push(...results);
    }
    const reference = byArm.get("jit")!;
    for (const arm of arms.slice(1)) verdicts.push(compareCalls(reference, byArm.get(arm.name)!));
  }
  return { warmups, stalls, calls, verdicts };
}

/** The argv the parent spawns for its worker: any arguments the worker actually runs, so the caught pid can be named. */
function workerPattern(arm: Arm, root: string): string {
  const argv = arm.env.AMEM_HOOK_WORKER ? JSON.parse(arm.env.AMEM_HOOK_WORKER) as string[] : [join(root, "src/session-brief-worker.ts")];
  return argv.find(value => value.endsWith(".ts") || value.endsWith("amem-worker"))!;
}

/**
 * A pid's children, cheaply enough to poll: `pgrep -f` costs 45 ms a round here, longer than the worker lives, so a
 * name poll can never land inside it. macOS libproc answers in microseconds; Linux exposes the same list as a file.
 */
type ChildLister = (pid: number) => number[];

async function childLister(): Promise<ChildLister> {
  if (process.platform === "linux") {
    return pid => { try { return readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").split(" ").filter(Boolean).map(Number); } catch { return []; } };
  }
  if (process.platform !== "darwin") throw new Error(`no child listing on ${process.platform}; the deadline observation needs macOS libproc or Linux procfs`);
  const { dlopen, FFIType, ptr } = await import("bun:ffi");
  const lib = dlopen("/usr/lib/libproc.dylib", { proc_listchildpids: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 } });
  return pid => {
    const buffer = Buffer.alloc(1024);
    // proc_listchildpids returns a count of pids, not a byte length.
    const count = lib.symbols.proc_listchildpids(pid, ptr(buffer), buffer.byteLength) as number;
    return Array.from(new Int32Array(buffer.buffer, buffer.byteOffset, Math.max(0, count)));
  };
}

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
};

/**
 * A pid's own argv from procfs, with no subprocess. Linux lists a child from the instant of clone and keeps the
 * parent's argv until execve replaces the image, so for that instant the file reads as the parent's command line.
 */
function procCommandLine(pid: number): string | undefined {
  try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).join(" "); } catch { return undefined; }
}

/** Whether a pid's argv names the worker: a pre-exec clone carries its parent's argv, so it is not a candidate. */
export function namesWorker(command: string | undefined, pattern: string): boolean {
  return command !== undefined && command.includes(pattern);
}

function workerCommand(pid: number): string | undefined {
  const found = Bun.spawnSync(["ps", "-o", "command=", "-p", String(pid)], { stdout: "pipe", stderr: "pipe", timeout: 3000 });
  return found.exitCode === 0 ? found.stdout.toString().trim() || undefined : undefined;
}

async function goneWithin(pids: number[], ms: number): Promise<number> {
  const until = performance.now() + ms;
  for (;;) { const live = pids.filter(alive); if (!live.length) return 0; if (performance.now() >= until) return live.length; await Bun.sleep(1); }
}

async function stageBacklog(f: Fixture, count: number): Promise<void> {
  const previous = process.env.HOME;
  process.env.HOME = f.env.HOME;
  try { for (let index = 0; index < count; index++) await stageHookCapture("PostToolUse", { session_id: "aot-deadline", tool_name: "Read", tool_response: `aot backlog ${index}` }, { cwd: f.cwd, base: f.base }); }
  finally { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; }
}

export interface DeadlineObservation { arm: string; exit: number | null; hookExit: "exit" | "bound"; signal: string | null; wallMs: number; stopped: number[]; workerPattern: string; command?: string; survivorsAfterExit: number; metric: Metric | undefined; spoolAfter: number; recoveredRows: number; recoveredBacklog: number; spoolAfterRecovery: number }

/**
 * Stop the worker before it can drain, so the parent's own deadline kill, its 10 ms reap bound and the retained
 * capture are observed on this arm. The call still exits 0; the backlog must survive the kill and the next call drain it.
 */
export async function deadlineObservation(root: string, stage: Stage, armName: "compiled" | "jit", event: "Stop" | "SessionEnd" = "Stop"): Promise<DeadlineObservation> {
  const arm = stageArms(root, stage).find(candidate => candidate.name === armName)!;
  const pattern = workerPattern(arm, root), children = await childLister(), f = hookFixture(), stopped: number[] = [];
  try {
    await f.seed();
    await stageBacklog(f, 4);
    const transcript = join(f.root, "aot-deadline.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "ai-title", aiTitle: "aot deadline fixture", timestamp: new Date().toISOString() }) + "\n");
    const metricsBefore = readMetrics(f.base).length;
    const started = performance.now();
    const child = Bun.spawn([...arm.argv, event], { cwd: f.cwd, env: { ...f.env, ...arm.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    child.stdin.write(JSON.stringify({ session_id: "aot-deadline", hook_event_name: event, cwd: f.cwd, prompt: "", tool_name: "Bash", tool_input: {}, tool_response: {}, transcript_path: transcript }) + "\n");
    child.stdin.flush();
    child.stdin.end();
    // The worker is this call's own child and spawns before native metadata, so its pid is listed, never searched for.
    // Linux lists it from the instant of clone, before execve: that pid still carries the hook's argv, and stopping it
    // leaves the hook blocked in vfork (measured on dgx01, 2026-12-19 — the parent sat in D/kernel_clone for seconds and
    // never exited). So Linux waits for the argv that names the worker. macOS lists through libproc and the caught pid's
    // command is read after the stop, so an unexpected pid is reported there rather than blocked.
    const until = performance.now() + 1500;
    while (!stopped.length && performance.now() < until) {
      for (const pid of children(child.pid)) {
        if (process.platform === "linux" && !namesWorker(procCommandLine(pid), pattern)) continue;
        try { process.kill(pid, "SIGSTOP"); stopped.push(pid); } catch { /* exited first */ }
      }
      if (!stopped.length) await Bun.sleep(0.2);
    }
    const command = stopped.length ? workerCommand(stopped[0]!) : undefined;
    // A hook the host bounds at 1 s that outlives this bound is recorded as not exiting: an unbounded await here once
    // cost a whole remote run when a stopped child held the hook in vfork.
    const outcome = await Promise.race([child.exited, Bun.sleep(DEADLINE_EXIT_BOUND_MS).then(() => "bound" as const)]);
    const exit = outcome === "bound" ? null : outcome, wallMs = Math.round((performance.now() - started) * 100) / 100;
    if (outcome === "bound") { try { child.kill("SIGKILL"); } catch { /* already gone */ } }
    const survivorsAfterExit = await goneWithin(stopped, 200);
    for (const pid of stopped) { try { process.kill(pid, "SIGCONT"); } catch { /* already gone */ } }
    const metric = readMetrics(f.base).slice(metricsBefore).filter(row => row.kind === "hook").at(-1);
    const spoolAfter = readHookSpoolStatus(f.base);
    // The kill must not cost the staged capture: one ordinary JIT call drains what the killed call left pending.
    const jit = stageArms(root, stage)[0]!;
    Bun.spawnSync([...jit.argv, "PostToolUse"], { cwd: f.cwd, env: { ...f.env }, stdin: Buffer.from(JSON.stringify(payload("PostToolUse", f.cwd, 99))), stdout: "pipe", stderr: "pipe", timeout: 10_000 });
    const spoolAfterRecovery = readHookSpoolStatus(f.base);
    const recovered = await captureRows(f);
    // Only the four staged backlog excerpts count: the recovery call stages and drains one more of its own.
    const recoveredBacklog = recovered.filter(row => JSON.stringify(row).includes("aot backlog")).length;
    return { arm: arm.name, exit, hookExit: outcome === "bound" ? "bound" : "exit", signal: signalName(child.signalCode), wallMs, stopped, workerPattern: pattern, ...(command ? { command } : {}), survivorsAfterExit, metric,
      spoolAfter: spoolAfter.active.files + spoolAfter.reserve.files, recoveredRows: recovered.length, recoveredBacklog,
      spoolAfterRecovery: spoolAfterRecovery.active.files + spoolAfterRecovery.reserve.files };
  } finally {
    // A worker the parent abandoned (or this harness stopped after the hook exited) must not be left suspended.
    for (const pid of stopped) if (alive(pid)) { try { process.kill(pid, "SIGCONT"); process.kill(pid, "SIGKILL"); } catch { /* exited between the checks */ } }
    f.close();
  }
}

/** The receipt's plain statements, derived here so the numbers in prose come from the run. */
export function deadlineVerdict(observation: DeadlineObservation): { killed: boolean; stoppedWorker: boolean; reaped: boolean; deadlineRecorded: boolean; drainSkipped: boolean; captureRetained: boolean; captureRecovered: boolean; ok: boolean; notes: string[] } {
  const metric = observation.metric ?? {};
  const notes: string[] = [];
  if (observation.stopped.length === 0) notes.push("no worker was caught to stop, so this run exercised the ordinary path, not the deadline");
  if (observation.hookExit === "bound") notes.push(`the hook did not exit within the harness bound of ${DEADLINE_EXIT_BOUND_MS} ms and was killed, so this run says nothing about the deadline`);
  const stoppedWorker = observation.stopped.length > 0 && (observation.command ?? "").includes(observation.workerPattern);
  if (observation.stopped.length > 0 && !stoppedWorker) notes.push(`the stopped pid is not the worker: ${observation.command ?? "no command line"}`);
  if (observation.survivorsAfterExit) notes.push(`${observation.survivorsAfterExit} stopped worker process(es) were still alive after the hook exited`);
  if (metric.abandonedChildren !== undefined) notes.push(`abandonedChildren=${String(metric.abandonedChildren)}`);
  if (metric.drainStartMs !== undefined) notes.push(`the worker reached its drain frame (drainStartMs=${String(metric.drainStartMs)}, drained=${String(metric.drained)}), so the stop landed inside the drain`);
  const killed = observation.exit === 0 && stoppedWorker;
  const reaped = observation.survivorsAfterExit === 0 && metric.abandonedChildren === undefined;
  const deadlineRecorded = metric.transcriptStopReason === "deadline" && metric.transcriptOffset === undefined;
  const drainSkipped = metric.drainSkipped === 1 && metric.captureDrops === undefined;
  const captureRetained = observation.spoolAfter > 0;
  const captureRecovered = observation.spoolAfterRecovery === 0 && observation.recoveredBacklog >= 4;
  if (observation.recoveredBacklog < 4) notes.push(`only ${observation.recoveredBacklog} of the 4 staged backlog excerpts reached the capture, so the kill cost a staged call`);
  return { killed, stoppedWorker, reaped, deadlineRecorded, drainSkipped, captureRetained, captureRecovered, ok: killed && reaped && deadlineRecorded && drainSkipped && captureRetained && captureRecovered, notes };
}

export function selfCheck(): void {
  const patch = stagePatches("0.63.0");
  for (const candidate of patch) {
    const patched = replaceOnce(candidate.file, `head\n${candidate.anchor}\ntail\n`, candidate.anchor, candidate.replacement);
    if (patched.includes(candidate.anchor) || patched === `head\n${candidate.anchor}\ntail\n`) throw new Error(`self-check: ${candidate.file} patch did not replace its anchor`);
  }
  let refused = false;
  try { replaceOnce("x.ts", "a\na\n", "a", "b"); } catch { refused = true; }
  if (!refused) throw new Error("self-check: a twice-occurring anchor was accepted");
  if (maskVolatile("at /w/p id 0123456789abcdef t 2026-12-19T10:00:00.000Z wall 12.5 ms", "/w/p") !== "at <root> id <hex16> t <at> wall <ms>") {
    throw new Error(`self-check: maskVolatile changed: ${maskVolatile("at /w/p id 0123456789abcdef t 2026-12-19T10:00:00.000Z wall 12.5 ms", "/w/p")}`);
  }
  const row = (extra: Record<string, unknown>) => ({ id: 1, at: "a", session: "s", project: "p", agent: "a", event: "PreToolUse", tool: "Bash", paths: [], status: null, excerpt: "e", ...extra });
  if (comparableRow(row({ id: 2 })) !== comparableRow(row({ id: 7, at: "b", session: "t" }))) throw new Error("self-check: a volatile row field survived comparison");
  if (comparableRow(row({})) === comparableRow(row({ excerpt: "other" }))) throw new Error("self-check: row content was masked");
  if (comparableRow(row({ project: "project@d8581f23" })) !== comparableRow(row({ project: "project@0ed6a37e" }))) throw new Error("self-check: a fixture's project label survived comparison");
  if (maskHash("projects/c1bbeec1e3335b22/machine/3dcede26547efd66/capture.db") !== "projects/<hex16>/machine/<hex16>/capture.db") throw new Error(`self-check: home path masking changed: ${maskHash("projects/c1bbeec1e3335b22/machine/3dcede26547efd66/capture.db")}`);
  if (maskHash("hook-project/d8581f23c6686a295e571034480d5792124655c66a36c31ddb77269ed5b52874.json") !== "hook-project/<hex64>.json") throw new Error(`self-check: 64-hex masking changed: ${maskHash("hook-project/d8581f23c6686a295e571034480d5792124655c66a36c31ddb77269ed5b52874.json")}`);
  if (comparableMetric({ drainSkipped: 1, rssMB: 2, wallMs: 3 }) !== comparableMetric({ drainSkipped: 1, rssMB: 9, wallMs: 8 })) throw new Error("self-check: a timer or RSS reading entered the metric comparison");
  if (comparableMetric({ drainSkipped: 1 }) === comparableMetric({ drainSkipped: 2 })) throw new Error("self-check: a compared metric field was dropped");
  if (comparableMetric(undefined) !== "none") throw new Error("self-check: a missing metric row is not distinct");
  if (!stalledCall("PreToolUse", 1, {})) throw new Error("self-check: a call with work left behind is not a stall");
  if (stalledCall("PreToolUse", 0, {})) throw new Error("self-check: a call with nothing pending is a stall");
  if (stalledCall("PreToolUse", 1, { drained: 1 })) throw new Error("self-check: a drained call is a stall");
  if (stalledCall("PreToolUse", 1, { drainSkipped: 1 })) throw new Error("self-check: an accounted deadline kill is a stall");
  if (stalledCall("SessionStart", 1, { recapSkip: "off" })) throw new Error("self-check: SessionStart's own spool file is a stall");
  const workerArgv = "bun --smol /stage/src/session-brief-worker.ts";
  if (!namesWorker(workerArgv, "/stage/src/session-brief-worker.ts")) throw new Error("self-check: the worker's own argv was not recognised");
  if (namesWorker("bun --smol /root/bin/amem.js hook Stop", "/stage/src/session-brief-worker.ts")) throw new Error("self-check: a pre-exec clone carrying the hook's argv was accepted as the worker");
  if (namesWorker(undefined, "/stage/src/session-brief-worker.ts")) throw new Error("self-check: a pid with no readable argv was accepted as the worker");
}

if (import.meta.main) {
  const usage = "use --root <package root>, --stage <new directory>, --tree <existing package tree to copy instead of git archive HEAD>, --events <comma-separated subset of " + equivalenceEvents.join(",") + ">, --runs <positive integer> and --out <json file>";
  const arg = (name: string) => {
    const index = process.argv.indexOf(name);
    if (index < 0) return undefined;
    const value = process.argv[index + 1];
    if (value === undefined || value.startsWith("--")) { console.error(`measure-hook-aot: ${name} needs a value; ${usage}`); process.exit(2); }
    return value;
  };
  if (process.argv.includes("--self-check")) { selfCheck(); console.log("hook aot stage: OK"); process.exit(0); }
  const root = resolve(arg("--root") ?? resolve(import.meta.dir, ".."));
  const runsArg = arg("--runs"), runs = runsArg === undefined ? 3 : Number(runsArg);
  if (!Number.isSafeInteger(runs) || runs < 1) { console.error(`measure-hook-aot: --runs ${runsArg} is not a positive integer; ${usage}`); process.exit(2); }
  const events = (arg("--events")?.split(",") ?? [...equivalenceEvents]) as EquivalenceEvent[];
  const unknown = events.filter(event => !equivalenceEvents.includes(event));
  if (unknown.length) { console.error(`measure-hook-aot: unknown --events ${unknown.join(",")}; ${usage}`); process.exit(2); }
  const out = arg("--out");
  const records: unknown[] = [];
  const emit = (row: unknown) => { records.push(row); console.log(JSON.stringify(row)); };
  selfCheck();
  validateStageAnchors(root);
  let tmpEntries: number | undefined; try { tmpEntries = readdirSync(tmpdir()).length; } catch { /* unknown */ }
  emit({ kind: "env", root, bun: Bun.version, platform: process.platform, arch: process.arch, tmpdir: tmpdir(), tmpdirEntries: tmpEntries ?? null });
  const stage = buildStage(root, arg("--stage") ?? mkdtempSync(join(tmpdir(), "amem-aot-stage-")), arg("--tree") ? resolve(arg("--tree")!) : undefined);
  const trimmed = (entry: StageEntry) => ({ ...entry, output: entry.output.split("\n").slice(0, 40).join("\n") });
  emit({ kind: "stage", dir: stage.dir, version: stage.version, hook: trimmed(stage.hook), worker: trimmed(stage.worker) });
  for (const entry of ["bin/amem.js", "src/session-brief-worker.ts"]) emit({ kind: "aot-check", ...reviewAot(stage.dir, entry) });
  const { warmups, stalls, calls, verdicts } = await equivalence(root, stage, events, runs);
  for (const call of warmups) emit({ kind: "equivalence-warmup", ...call });
  for (const call of stalls) emit({ kind: "equivalence-stall", ...call });
  for (const call of calls) emit({ kind: "equivalence", ...call });
  for (const verdict of verdicts) emit({ kind: "equivalence-verdict", ...verdict });
  for (const armName of ["jit", "compiled"] as const) {
    const observation = await deadlineObservation(root, stage, armName);
    emit({ kind: "deadline", ...observation, metric: observation.metric, verdict: deadlineVerdict(observation) });
  }
  if (out) writeFileSync(out, `${JSON.stringify(records, null, 1)}\n`, { mode: 0o600 });
}
