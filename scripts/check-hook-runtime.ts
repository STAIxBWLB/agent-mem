import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildCaptureBriefCache } from "../src/brief-capture.ts";
import { captureBriefNeedsRefresh } from "../src/brief-cache.ts";
import { drainHookCaptures, readHookSpoolStatus } from "../src/hook-spool.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { resolveHookRuntime, supportedRuntime } from "../src/hook-runtime.ts";
import { processSignature, realPath } from "../src/memory/platform.ts";
import { R2_RSS_CEILING_MB, R2_WALL_MAX_MS } from "./budget-attempt.ts";
import { captureRowsInFixture, compareTimed, measureCalls, type CallSample } from "./measure-hook-calls.ts";
import { captureRows, compareCalls, deadlineVerdict, equivalenceEvents, homePaths, maskVolatile, observeDeadline } from "./measure-hook-aot.ts";
import { hookFixture } from "../test/fakes/hooks-fixture.ts";
import { callOutcome, comparableRow, runArm, type Arm, type CallResult } from "./measure-hook-aot.ts";

/** Use the original #1068 input and a separate seeded store on every attempt. */
export async function seededPreToolUse(arm: Arm, home: string): Promise<CallResult[]> {
  const calls: CallResult[] = [];
  for (const run of [-1, -2, -3, 0, 1, 2]) {
    const fixture = hookFixture();
    try {
      await fixture.seed();
      const call = await runArm(arm, fixture, "PreToolUse", run, home);
      calls.push(call);
      console.log(JSON.stringify({ kind: "seeded", ...call }));
      await recoverCall(call, fixture, true, home);
    } finally { fixture.close(); }
  }
  return calls;
}

const log = (kind: string, data: object) => console.log(JSON.stringify({ kind, ...data }));
const events = ["PreToolUse", "PostToolUse", "UserPromptSubmit"] as const;
const command = (root: string) => [process.execPath, "--smol", join(root, "bin/amem.js")];
const arm = (root: string, name: string): Arm => ({ name, argv: [...command(root), "hook"], env: {} });

type Call = CallResult | CallSample;
const project = "projects/<hex16>", machine = project + "/machine/<hex16>";
const created = new Set(["hook-project", "hook-project/<hex64>.json", "machine.json", project + "/project.json",
  "projects", project, project + "/machine", machine, machine + "/capture.db", machine + "/spool"]);
const seedRow = comparableRow({ project: "project@<hex8>", paths: [], agent: "fixture", event: "PostToolUse",
  excerpt: "p3 public capture fixture", tool: null, status: null });

// The worker declines a drain with less than 8 ms left in its 140 - 3 - 25 ms window.
// A clock alone is insufficient. Require a clean exit, one durable pending item and the source runtime.
function pendingDeadline(ms: number | undefined, pending: number | undefined) {
  return pending === 1 && Number.isFinite(ms) && ms! >= 140 - 3 - 25 - 8;
}

export function referenceDeadline(row: Call): boolean {
  const output = "masked" in row ? row.masked : row;
  return row.event !== "SessionStart" && row.outcome === "unfinished" && row.hookRuntime === undefined &&
    row.exit === 0 && row.signal === null && pendingDeadline(row.handlerMs, row.spoolAfter) &&
    output.stdout === "" && output.stderr === "" && Number.isFinite(row.wallMs) && row.wallMs >= 0 &&
    (row.ownRow === "none" || row.ownRow === "exactly-one" ||
      ("cache" in row && row.ownRow === undefined && !!row.captureUnreadable?.length));
}

function pendingKind(row: Call) {
  if (row.ownRow === "exactly-one") return "pending-after-row";
  if (!row.home?.includes(machine + "/capture.db")) return "pending-no-store";
  if ("cache" in row && row.captureUnreadable?.length) return "pending-unreadable";
  return "pending-no-row";
}

// An interrupted source write can leave a journal and only a prefix of the new shard.
// No unrelated file difference is explained by a capture deadline.
function pendingPaths(left: string[] | undefined, right: string[] | undefined): boolean {
  return !!left && !!right && right.includes(machine + "/capture.db") && right.includes(machine + "/spool") &&
    !right.includes(machine + "/capture.db-journal") && left.every(p => right.includes(p) || p === machine + "/capture.db-journal") &&
    right.every(p => left.includes(p) || created.has(p));
}

function expectedCapture(row: Call) {
  const message = ("cache" in row ? "call " : "aot ") + row.run;
  const excerpt = row.event === "UserPromptSubmit" ? message : `echo ${row.run}\n${message}`;
  return comparableRow({ project: "project@<hex8>", paths: [], agent: "claude", event: row.event, excerpt, tool: "Bash", status: "ok" });
}

type Fixture = ReturnType<typeof hookFixture>;
const recovered = new WeakSet<Call>();
const effective = new WeakMap<Call, Call>();

export function requireRecoveredRows(rows: readonly string[], expected: readonly string[], spool: number) {
  strictEqual(spool, 0, "Recovery left a pending capture or incomplete spool inventory");
  deepStrictEqual([...rows].sort(), [...expected].sort(), "Recovery must commit each expected row exactly once");
}

export function installedVerdict(errors: readonly string[], warnings: readonly string[], emit = console.warn) {
  for (const warning of warnings) emit("::warning::" + warning);
  deepStrictEqual(errors, [], "Compiled hook correctness failed: " + errors.join(", "));
}

export function speedWarnings(cell: string, reduction: number, p95: number): string[] {
  return [
    ...(!(reduction >= 25) ? [`${cell}: p50 reduction ${reduction.toFixed(2)}%, target 25%`] : []),
    ...(!(p95 < 150) ? [`${cell}: p95 ${p95.toFixed(2)} ms, limit below 150 ms`] : []),
  ];
}

const warnings: string[] = [];
function warnSlowCall(label: string, wallMs: number, notices = warnings) {
  if (wallMs > R2_WALL_MAX_MS) notices.push(`${label}: call took ${wallMs.toFixed(2)} ms, target at most ${R2_WALL_MAX_MS} ms`);
}
function cleanMetric(metric: string | undefined) {
  return !!metric && metric !== "none" && !metric.includes('"abandonedChildren"') && !metric.includes('"captureDrops"');
}

export async function replayQueued(f: Fixture, expected: string[], label: string, wallMs: number, home = f.env.HOME!, notices = warnings) {
  const pending = readHookSpoolStatus(f.base);
  strictEqual(pending.complete && pending.active.files + pending.reserve.files, 1, "Expected one publication to recover: " + label);
  // Use the ordinary worker drain, which can reclaim the timed worker's owned spool name.
  const { base, project, cwd } = f;
  const store = new CaptureStore({ memoryDir: base, project, cwd, busyTimeoutMs: 0 });
  let drained: Awaited<ReturnType<typeof drainHookCaptures>>;
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    let committed = false;
    drained = await drainHookCaptures({ base, project, cwd }, (input, _receipt, appendOptions) => {
      const appended = store.append(input, appendOptions);
      committed ||= "id" in appended;
      return appended;
    });
    if (captureBriefNeedsRefresh(store, 0, committed))
      buildCaptureBriefCache(store, { base, project, cwd, builtThrough: store.briefCommitId });
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    store.close();
  }
  const rows = (await captureRows(f)).map(comparableRow).sort();
  const spool = readHookSpoolStatus(f.base);
  const remaining = spool.complete ? spool.active.files + spool.reserve.files : -1;
  log("queued-recovery", { label, captured: drained.captured.length, blocked: drained.blocked, rows: rows.length, pending: remaining, wallMs });
  requireRecoveredRows(rows, expected, remaining);
  deepStrictEqual(captureRowsInFixture(f.base), { rows: rows.length, unreadable: [] }, "Recovery left additional or unreadable capture rows");
  notices.push(`${label}: 1 queued capture recovered exactly once after a ${wallMs.toFixed(2)} ms call`);
  return rows;
}

export async function recoverCall(row: Call, f: Fixture, compiled: boolean, home?: string, notices = warnings) {
  if (row.outcome !== "unfinished" || row.event === "SessionStart" || row.spoolAfter !== 1) return;
  const output = "masked" in row ? row.masked : row;
  if (row.exit !== 0 || row.signal !== null || output.stdout !== "" || output.stderr !== "" ||
      !cleanMetric(row.metric) || (compiled ? row.hookRuntime !== "pair" && row.hookRuntime !== "parent" : row.hookRuntime !== undefined)) return;
  const timed = "cache" in row;
  const expected = [...(timed ? [] : [seedRow]), expectedCapture(row)];
  if (row.rows?.some(r => !expected.includes(r)) || row.rows && new Set(row.rows).size !== row.rows.length) return;
  const label = `${compiled ? "compiled" : "jit"} ${row.event} ${timed ? row.cache : "seeded"} ${row.run}`;
  let rows: string[];
  try { rows = await replayQueued(f, expected, label, row.wallMs, home, notices); }
  catch (error) {
    log("queued-recovery-failed", { label, error: String(error) });
    return;
  }
  const fields = { rows, home: homePaths(f.base), outcome: "complete" as const, ownRow: "exactly-one", spoolAfter: 0 };
  const final = timed ? { ...row, ...fields, captureRowsAfter: rows.length, captureUnreadable: undefined } : { ...row, ...fields };
  recovered.add(final);
  effective.set(row, final);
  log("queued-recovery-state", { label, paths: final.home, rows: final.rows.length, pending: final.spoolAfter });
}

const hookProjectPaths = new Set(["hook-project", "hook-project/<hex64>.json"]);

function comparableAfterRecovery(ref: Call, native: Call, valid: boolean) {
  const refRecovered = recovered.has(ref), nativeRecovered = recovered.has(native);
  if (!refRecovered && !nativeRecovered) return false;
  const differing: string[] = [];
  if (!valid) differing.push("native correctness");
  if (ref.outcome !== "complete" || !cleanMetric(ref.metric) || ref.exit !== 0 || ref.signal !== null ||
      ref.hookRuntime !== undefined || ref.event !== native.event || ref.run !== native.run ||
      ref.spoolAfter !== 0 || ref.ownRow !== "exactly-one") differing.push("reference correctness");
  if (JSON.stringify(ref.rows) !== JSON.stringify(native.rows)) differing.push("capture rows");
  const refPaths = ref.home ?? [], nativePaths = native.home ?? [];
  // Replay commits the row without publishing the hook's derived project cache.
  const withoutAbsentCache = (paths: string[], other: string[], otherRecovered: boolean) =>
    paths.filter(path => !otherRecovered || !hookProjectPaths.has(path) || other.includes(path));
  // src/memory/shard.ts writes a shard descriptor as `project.json.<pid>.<hex8>.tmp` and unlinks it in a finally, so a
  // JIT call killed inside that window leaves the temp behind and the replay that commits its capture never retries the
  // write. Excuse that one shape, and only beside a descriptor the compiled home already holds. A compiled call's own
  // capture is proved by validNative, so its residue stays a difference, as does every other temp name.
  const interruptedDescriptor = (path: string, other: string[]) => {
    const shard = /^(projects\/<hex16>)\/project\.json\.(?:[0-9]+|<hex8>)\.<hex8>\.tmp$/.exec(path)?.[1];
    return !!shard && other.includes(shard + "/project.json");
  };
  const refHome = withoutAbsentCache(refPaths, nativePaths, nativeRecovered)
    .filter(path => !refRecovered || !interruptedDescriptor(path, nativePaths));
  const nativeHome = withoutAbsentCache(nativePaths, refPaths, refRecovered);
  if (!ref.home || !native.home || JSON.stringify(refHome) !== JSON.stringify(nativeHome)) differing.push("home paths");
  if ("cache" in ref && (!("cache" in native) || ref.cache !== native.cache || ref.projectCache !== ref.cache ||
      ref.captureUnreadable?.length)) differing.push("reference cache state");
  const output = "masked" in ref ? ref.masked : ref;
  if (output.stdout !== "" || output.stderr !== "") differing.push("reference output");
  const metric = (s: string) => JSON.stringify(JSON.parse(s).filter(([key]: [string]) => key !== "drained" && key !== "rssSources"));
  if (!cleanMetric(ref.metric) || !cleanMetric(native.metric) || metric(ref.metric!) !== metric(native.metric!)) differing.push("metric");
  log("queued-recovery-comparison", { event: native.event, run: native.run, cache: "cache" in native ? native.cache : "seeded", differing });
  return differing.length === 0;
}

function validNative(row: Call) {
  const timed = "cache" in row, deferred = row.event === "SessionStart", output = timed ? row : row.masked;
  return !row.metric?.includes('"abandonedChildren"') && !row.metric?.includes('"captureDrops"') &&
    (row.hookRuntime === (deferred ? "parent" : "pair") || recovered.has(row) && row.hookRuntime === "parent") && row.outcome === "complete" &&
    callOutcome(row, timed ? 0 : 1) === "complete" && Number.isFinite(row.wallMs) && row.wallMs >= 0 && row.rssMB! < R2_RSS_CEILING_MB &&
    (timed ? row.captureRowsAfter === row.rows?.length && row.cache === row.projectCache : row.rows.includes(seedRow)) &&
    output.stderr === "" && (deferred ? output.stdout?.includes("p3-work-marker") : output.stdout === "" && row.rows?.includes(expectedCapture(row)));
}

function pendingMatch(ref: Call, native: Call) {
  if (!referenceDeadline(ref) || !pendingPaths(ref.home, native.home) || ref.event !== native.event || ref.run !== native.run) return false;
  if ("cache" in ref) {
    if (!("cache" in native) || ref.cache !== native.cache || ref.projectCache !== ref.cache ||
        ref.captureRowsAfter !== (ref.ownRow === "exactly-one" ? 1 : 0)) return false;
  } else if ("cache" in native || !ref.rows.includes(seedRow)) return false;
  if (ref.ownRow === "exactly-one" && JSON.stringify(ref.rows) !== JSON.stringify(native.rows)) return false;
  if (ref.ownRow !== "exactly-one" && (ref.rows?.length ?? 0) !== ("cache" in ref ? 0 : 1)) return false;
  // A JIT deadline may also have exhausted its bounded reap. Retain that evidence.
  // A missing child on the compiled side or a drop on either side is never excused.
  if (!ref.metric || ref.metric === "none" || !native.metric) return false;
  const stable = (metric: string, source: boolean) => JSON.stringify(JSON.parse(metric).filter(([key]: [string]) =>
    key !== "drained" && key !== "rssSources" && !(source && key === "abandonedChildren")));
  return stable(ref.metric, true) === stable(native.metric, false);
}

export function attributeComparison(ref: Call, native: Call, verdict: { equal: boolean; differing: string[] }, notices = warnings) {
  ref = effective.get(ref) ?? ref;
  native = effective.get(native) ?? native;
  const valid = validNative(native) && (!("cache" in native) || !("run" in verdict) || native.run === verdict.run);
  if (valid) warnSlowCall(`compiled ${native.event} ${"cache" in native ? native.cache : "seeded"} ${native.run}`, native.wallMs, notices);
  if (comparableAfterRecovery(ref, native, valid === true)) return { side: "recovered", reason: "queued-capture-verified", excepted: true };
  const jit = ref.hookRuntime !== undefined || ref.outcome !== "complete" || !cleanMetric(ref.metric);
  const excepted = !!valid && !verdict.equal && !verdict.differing.some(key => ["stdout","stderr","signal","exit"].includes(key))
    && pendingMatch(ref, native);
  const side = valid ? jit ? "jit" : verdict.equal ? "equal" : "unresolved" : jit ? "both" : "compiled";
  const reason = referenceDeadline(ref) ? pendingKind(ref) + (ref.metric?.includes('"abandonedChildren"') ? "-reap-timeout" : "") : side;
  return { side, reason, excepted };
}

const totals = new Map<string, number>();
function difference(details: object, side: string, reason: string, excepted: boolean) {
  const key = side + "/" + reason;
  totals.set(key, (totals.get(key) ?? 0) + 1);
  log("comparison", { ...details, side, reason, excepted });
  return !excepted;
}

async function seeded(root: string, jitHome: string, home: string): Promise<string[]> {
  const native = arm(root, "compiled"), jit = arm(root, "jit");
  const attempts = await seededPreToolUse(native, home);
  const errors: string[] = [];

  deepStrictEqual(attempts.map(call => call.run), [-1, -2, -3, 0, 1, 2]);
  const take = async (a: Arm, event: typeof equivalenceEvents[number], run: number, home: string) => {
    const f = hookFixture();
    try {
      await f.seed();
      const call = await runArm(a, f, event, run, home);
      log("equivalence", call);
      await recoverCall(call, f, a.name === "compiled", home);
      return call;
    } finally { f.close(); }
  };
  for (const event of equivalenceEvents) {
    for (const [i, run] of [-1, -2, -3, 0, 1, 2].entries()) {
      const candidate = event === "PreToolUse" ? attempts[i]! : await take(native, event, run, home);
      const reference = await take(jit, event, run, jitHome);
      const verdict = compareCalls([reference], [candidate]);
      const { side, reason, excepted } = attributeComparison(reference, candidate, verdict);
      if ((side !== "equal" && difference({ ...verdict, run }, side, reason, excepted)) || (side === "jit" && !effective.has(reference) && reference.outcome !== "complete")) errors.push("seeded " + event + " " + run);
    }
  }
  return errors;
}

async function timed(root: string, home: string): Promise<string[]> {
  const errors: string[] = [];
  const take = (label: string, preparedHome?: string) => measureCalls(root, 15, events, false,
    { argv: command(root), label, preparedHome }, row => {
      if (row.kind === "summary") return;
      console.log(JSON.stringify({ ...row, label }));
    }, async (sample, fixture) => {
      await recoverCall(sample, fixture, !!preparedHome);
      if (preparedHome && sample.run! < 0) {
        const warmup = [label, "warmup", sample.event, sample.cache, sample.run].join(" ");
        if (validNative(effective.get(sample) ?? sample)) warnSlowCall(warmup, sample.wallMs);
        else errors.push(warmup);
      }
    });
  const jit = await take("jit"), compiled = await take("compiled", home);
  strictEqual(compiled.cells.length, 6);
  for (const [i, cell] of compiled.cells.entries()) {
    const baseline = jit.cells[i]!, { event, cache } = cell.summary;
    const median = (samples: CallSample[]) => samples.map(s => s.wallMs).sort((a, b) => a - b)[7]!;
    const reduction = 100 * (1 - median(cell.samples) / median(baseline.samples));
    const comparisons = compareTimed(baseline.samples, "jit", cell.samples, "compiled");
    for (const row of comparisons) {
      const ref = baseline.samples[row.run], native = cell.samples[row.run];
      const { side, reason, excepted } = ref && native ? attributeComparison(ref, native, row)
        : { side: "unresolved", reason: "missing-call", excepted: false };
      if ((side !== "equal" && difference(row, side, reason, excepted)) || (ref && side === "jit" && ref.outcome !== "complete" && !effective.has(ref))) errors.push([event, cache, row.run, "mismatch"].join(" "));
    }
    const stats = ({ summary: s }: typeof cell) => ({ p50: s.outerWallP50, p95: s.outerWallP95, rssP95: s.rssP95, files: s.transpilerFiles });
    log("gate", { event, cache, reduction, jit: stats(baseline), native: stats(cell) });
    if (cell.samples.length !== 15 || baseline.samples.length !== 15 || comparisons.length !== 15 ||
        !Number.isFinite(reduction) || !Number.isFinite(cell.summary.outerWallP95)) errors.push(event + " " + cache + " invalid measurements");
    else warnings.push(...speedWarnings(event + " " + cache, reduction, cell.summary.outerWallP95!));
  }
  return errors;
}

function install(lab: string): string {
  const cwd = dirname(import.meta.dir);
  const run = (argv: string[]) => {
    const child = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
    strictEqual(child.exitCode, 0, argv[0] + " failed: " + child.stderr.toString().slice(0, 400));
    return child.stdout.toString().trim();
  };
  const tarball = run(["npm", "pack", "--ignore-scripts", "--silent", "--pack-destination", lab]);
  run(["tar", "-xzf", join(lab, tarball), "-C", lab]);
  symlinkSync(join(cwd, "node_modules"), join(lab, "node_modules"), "dir");
  const root = join(lab, "package");
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  deepStrictEqual(pkg, JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")));
  const identity = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd, stderr: "ignore" });
  log("package", { version: pkg.version, commit: identity.exitCode === 0 ? identity.stdout.toString().trim() : process.env.AMEM_MEASURE_COMMIT,
    platform: process.platform, arch: process.arch, bun: Bun.version, tmpEntries: readdirSync(tmpdir()).length });
  return root;
}

function setup(root: string, home: string, flag?: string): string {
  const child = Bun.spawnSync([...command(root), "setup", "hook-runtime", ...(flag ? [flag] : []), "--json"], {
    cwd: home, env: { HOME: home, AMEM_HOME: join(home, "memory"), PATH: process.env.PATH, TMPDIR: tmpdir(), BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    stdin: "ignore", stderr: "pipe", stdout: "pipe", timeout: 140_000,
  });
  strictEqual(child.exitCode, 0, "setup hook-runtime failed: " + child.stderr.toString().slice(0, 400));
  const { hookRuntime: result, hookRuntimeStatus } = JSON.parse(child.stdout.toString());
  log("setup", { action: flag ?? "preview", result, hookRuntimeStatus });
  return hookRuntimeStatus;
}

// Cover the remaining host transports without installing any real client configuration.
async function hostMatrix(root: string, home: string, jitHome: string): Promise<string[]> {
  const problems: string[] = [];
  for (const name of ["codex", "qwen", "kimi", "gemini", "post_tool", "turn_end", "PostToolUseFailure", "Stop", "SessionEnd", "malformed", "screened"]) {
    const managed = ["codex", "qwen", "kimi", "gemini"].includes(name);
    const jcode = name === "post_tool" || name === "turn_end";
    const capture = !managed && name !== "malformed" && name !== "screened";
    const event = managed ? name === "gemini" ? "BeforeAgent" : "SessionStart" : jcode ? "jcode" : capture ? name : "PreToolUse";
    const own = comparableRow({ project: "project@<hex8>", paths: [], agent: jcode ? "jcode" : "claude",
      event: jcode ? name === "post_tool" ? "PostToolUse" : "Stop" : event, tool: name === "turn_end" ? null : "Bash",
      status: name === "PostToolUseFailure" ? "failed" : "ok", excerpt: name === "PostToolUseFailure" ? "host fixture\nhost fixture" : "host fixture" });
    const take = async (home: string) => {
      const f = hookFixture();
      try {
        await f.seed();
        const marker = "host fixture", session = "host-case", transcript = join(f.root, "fresh.jsonl");
        if (name === "gemini") writeFileSync(transcript, JSON.stringify({ sessionId: session, projectHash: "h".repeat(64),
          startTime: new Date().toISOString(), kind: "main" }) + "\n");
        if (name === "screened") writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: [marker] }));
        const input = { hook_event_name: event, session_id: session, cwd: f.cwd, source: "startup", prompt: marker, error: marker,
          tool_name: "Bash", tool_input: { command: marker }, timestamp: new Date().toISOString(),
          ...(name === "gemini" ? { transcript_path: transcript } : {}) };
        const env = { ...f.env, HOME: home, TMPDIR: tmpdir(), AMEM_HOOK_WORKER: '["invalid-worker-override"]',
          ...(jcode ? { JCODE_HOOK_EVENT: name, JCODE_HOOK_STATUS: "ok", JCODE_HOOK_CWD: f.cwd, JCODE_HOOK_SESSION_ID: session,
            JCODE_HOOK_TOOL_NAME: "Bash", JCODE_HOOK_TOOL_INPUT: JSON.stringify(input.tool_input), JCODE_HOOK_LAST_ASSISTANT_TEXT: marker } : {}) };
        const started = performance.now();
        const result = Bun.spawnSync([...command(root), "hook", event, ...(managed ? ["--host", name] : [])], {
          cwd: f.cwd, env, stdin: jcode ? "ignore" : Buffer.from(name === "malformed" ? "{" : JSON.stringify(input)),
          stdout: "pipe", stderr: "pipe", timeout: 3000,
        });
        const wallMs = performance.now() - started;
        const spool = readHookSpoolStatus(f.base);
        // BeforeAgent is deliberately metric-free. Check the absence on both paths.
        const metrics = join(f.base, "metrics.jsonl");
        if (name === "gemini") ok(!existsSync(metrics));
        const metric = name === "gemini" ? {} : JSON.parse(readFileSync(metrics, "utf8").trim().split("\n").at(-1)!);
        // A locked database is a failed observation. Preserve the failure and continue
        // recording the matrix without reopening the store or repairing its schema.
        const paths = homePaths(f.base);
        const rows = await captureRows(f).then(values => values.map(comparableRow).sort(), () => null);
        const view = { exit: result.exitCode, signal: result.signalCode ?? null, stdout: maskVolatile(result.stdout.toString(), f.root),
          stderr: maskVolatile(result.stderr.toString(), f.root), paths,
          spool: spool.complete ? spool.active.files + spool.reserve.files : -1, rows };
        log("host", { name, mode: name === "gemini" ? "no-metric" : metric.hookRuntime ?? "jit", ms: metric.wallMs, ...view });
        const queued = capture && view.spool === 1 && view.exit === 0 && !view.signal && !view.stdout && !view.stderr &&
          !metric.abandonedChildren && !metric.captureDrops && view.rows?.every(row => row === seedRow || row === own) &&
          new Set(view.rows).size === view.rows.length;
        const saved = queued ? await replayQueued(f, [seedRow, own], name, metric.wallMs, home) : undefined;
        return { view: saved ? { ...view, rows: saved, paths: homePaths(f.base), spool: 0 } : view, metric, saved: !!saved, wallMs };
      } finally { f.close(); }
    };
    const candidate = await take(home), reference = await take(jitHome), view = candidate.view;
    const ref = reference.view;
    const valid = !candidate.metric.abandonedChildren && !candidate.metric.captureDrops && (candidate.metric.hookRuntime === (name === "gemini" ? undefined : capture ? "pair" : "parent") || candidate.saved && candidate.metric.hookRuntime === "parent") &&
      view.exit === 0 && !view.signal && !view.stderr && view.spool === 0 && view.rows?.length === (capture ? 2 : 1) &&
      view.rows.includes(seedRow) && (managed ? view.stdout.includes("p3-work-marker") : !view.stdout) &&
      (!capture || view.rows.includes(own));
    if (valid) warnSlowCall(`compiled host ${name}`, candidate.wallMs);
    if (valid && !reference.metric.abandonedChildren && !reference.metric.captureDrops && !reference.metric.hookRuntime && JSON.stringify(view) === JSON.stringify(ref)) continue;
    difference({ name }, valid ? "unresolved" : "compiled", "host-mismatch", false);
    problems.push(name);
  }
  return problems;
}

async function checkInstalled(): Promise<void> {
  ok(supportedRuntime(), "Run on native macOS arm64 or Linux x64");
  const lab = realPath(mkdtempSync(join(tmpdir(), "amem-installed-")));
  const initial = process.env.TMPDIR;
  try {
    // Nested repositories deliberately bypass the project cache. Reject this layout
    // before paying for a build or making a single reference or candidate call.
    for (let dir = lab; ; dir = dirname(dir)) {
      ok(!existsSync(join(dir, ".git")), "Set TMPDIR outside any Git checkout for the hit cells");
      if (dir === dirname(dir)) break;
    }
    const home = join(lab, "native"), jitHome = join(lab, "jit"), tmp = join(lab, "tmp");
    for (const dir of [home, jitHome, tmp]) mkdirSync(dir, { mode: 0o700 });
    process.env.TMPDIR = tmp;
    const root = install(lab);
    strictEqual(setup(root, home), "build");
    ok(!existsSync(join(home, ".amem-hooks")));
    chmodSync(root, 0o555);
    strictEqual(setup(root, home, "--apply"), "active");
    const image = resolveHookRuntime(root, home);
    ok(image, "Setup did not activate a qualified binary from the packed install");
    log("image", { bytes: statSync(image).size });
    const errors = await seeded(root, jitHome, home);
    const installed = { ...arm(root, "compiled"), env: { HOME: home, TMPDIR: tmp } };
    const deadline = await observeDeadline(installed, image + " --capture-worker", installed, "Stop");
    const verdict = deadlineVerdict(deadline, { warnOnOuterWall: true });
    log("recovery", { ...deadline, command: undefined, workerPattern: undefined, ...verdict });
    if (!verdict.ok || deadline.metric?.hookRuntime !== "pair") errors.push("deadline or recovery");
    else warnSlowCall("compiled forced Stop deadline", deadline.wallMs);
    errors.push(...await timed(root, home));
    errors.push(...await hostMatrix(root, home, jitHome));
    log("attribution", { counts: Object.fromEntries(totals) });
    strictEqual(setup(root, home, "--apply"), "reuse");
    strictEqual(resolveHookRuntime(root, home), image);
    // A running builder and abandoned staging files must leave the previous generation usable.
    const dir = dirname(image), lock = join(dir, "setup.lock"), pending = join(dir, "pending-fixture");
    const signature = processSignature(process.pid);
    ok(signature);
    writeFileSync(pending, "{", { mode: 0o600 });
    writeFileSync(lock, JSON.stringify({ pid: process.pid, signature }), { flag: "wx", mode: 0o600 });
    try {
      strictEqual(setup(root, home, "--undo"), "unavailable");
      strictEqual(resolveHookRuntime(root, home), image);
    } finally { rmSync(lock); }
    // Same version, different source file. Only reapply may rebuild, even if no host changed.
    const source = join(root, "src/hook-entry.ts");
    chmodSync(source, 0o600);
    writeFileSync(source, readFileSync(source, "utf8") + "\n");
    ok(!resolveHookRuntime(root, home));
    strictEqual(setup(root, home, "--apply"), "active");
    const rebuilt = resolveHookRuntime(root, home);
    ok(rebuilt && rebuilt !== image && !existsSync(image));
    strictEqual(setup(root, home, "--undo"), "retired");
    ok(!existsSync(rebuilt) && !resolveHookRuntime(root, home) && existsSync(pending));
    installedVerdict(errors, warnings);
    log("pass", { seeded: 24, timed: 90, cells: 6 });
  } finally {
    if (initial === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = initial;
    if (existsSync(join(lab, "package"))) chmodSync(join(lab, "package"), 0o700);
    rmSync(lab, { recursive: true, force: true });
  }
}

if (import.meta.main) await checkInstalled();
