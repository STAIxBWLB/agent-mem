import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildCaptureBriefCache } from "../src/brief-capture.ts";
import { captureBriefNeedsRefresh } from "../src/brief-cache.ts";
import { drainHookCaptures, readHookSpoolStatus } from "../src/hook-spool.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { resolveHookRuntime, supportedRuntime } from "../src/hook-runtime.ts";
import { HANDLER_MS } from "../src/hooks.ts";
import { processSignature, realPath } from "../src/memory/platform.ts";
import { R2_RSS_CEILING_MB, R2_WALL_MAX_MS } from "./budget-attempt.ts";
import { captureRowsInFixture, compareTimed, measureCalls, type CallSample } from "./measure-hook-calls.ts";
import { captureRows, compareCalls, deadlineVerdict, descriptorFixture, equivalenceEvents, homePaths, maskVolatile, observeDeadline, reapFixtureEnv, reapProof, workersGone, type ReapProof } from "./measure-hook-aot.ts";
import { hookFixture } from "../test/fakes/hooks-fixture.ts";
import { callOutcome, comparableRow, runArm, type Arm, type CallResult } from "./measure-hook-aot.ts";

/** Use the original #1068 input and a separate seeded store on every attempt. */
export async function seededPreToolUse(arm: Arm, home: string): Promise<CallResult[]> {
  const calls: CallResult[] = [];
  for (const run of [-1, -2, -3, 0, 1, 2]) {
    const fixture = hookFixture();
    let retained = false;
    try {
      await fixture.seed();
      const call = await runArm(arm, fixture, "PreToolUse", run, home);
      calls.push(call);
      console.log(JSON.stringify({ kind: "seeded", ...call }));
      retained = await recoverOrRetain(call, fixture, true, home);
    } finally { if (!retained) fixture.close(); }
  }
  return calls;
}

const log = (kind: string, data: object) => console.log(JSON.stringify({ kind, ...data }));
const events = ["PreToolUse", "PostToolUse", "UserPromptSubmit"] as const;
const command = (root: string) => [process.execPath, "--smol", join(root, "bin/amem.js")];
const arm = (root: string, name: string): Arm => ({ name, argv: [...command(root), "hook"], env: reapFixtureEnv });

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

// #1093: a cold SessionStart may fail open at the 140 ms handler deadline before it resolves the project.
// That prints no brief by contract. Excuse it only for the warmups (run < 0) and only with an intact seed, a clean
// exit, no output, the deferred capture still pending (spoolAfter 1, no own row), no capture drop or abandoned child, and no project identity written. Warm runs stay strict.
// The handler budget less the cleanup reserve, the startup slack and the minimum drain window (see pendingDeadline).
const WARMUP_DEADLINE_MS = HANDLER_MS - 25 - 3 - 8;
// Upper bounds: the handler may overrun its budget by at most its 25 ms cleanup reserve, and the outer wall may add
// at most 60 ms of process start and scheduling slack (observed 12-20 ms in release run 50564429146).
const WARMUP_HANDLER_MAX_MS = HANDLER_MS + 25, WARMUP_WALL_SLACK_MS = 60;
export function warmupFailOpen(row: Call): boolean {
  const output = "masked" in row ? row.masked : row;
  return row.event === "SessionStart" && (row.run ?? 0) < 0 && !("cache" in row) && (row.hookRuntime === "parent" || row.hookRuntime === undefined && row.arm === "jit") &&
    Number.isFinite(row.handlerMs) && row.handlerMs! >= WARMUP_DEADLINE_MS && row.handlerMs! <= WARMUP_HANDLER_MAX_MS &&
    Number.isFinite(row.wallMs) && row.wallMs >= row.handlerMs! && row.wallMs <= row.handlerMs! + WARMUP_WALL_SLACK_MS &&
    row.exit === 0 && row.signal === null && output.stdout === "" && output.stderr === "" &&
    row.spoolAfter === 1 && row.ownRow === "none" && row.rows?.length === 1 && row.rows[0] === seedRow && !!row.home && !row.home.some(path => hookProjectPaths.has(path) || path.endsWith("-journal")) &&
    !row.metric?.includes('"abandonedChildren"') && !row.metric?.includes('"captureDrops"');
}

// The JIT reference for a warmup must itself have printed the brief and kept exactly the seed row.
function validWarmupReference(row: Call) {
  const output = "masked" in row ? row.masked : row;
  return row.event === "SessionStart" && output.stderr === "" && sessionBriefWithWork(output.stdout ?? "") &&
    row.spoolAfter === 1 && row.ownRow === "none" && row.rows?.length === 1 && row.rows[0] === seedRow;
}

// A parsed SessionStart brief: the hook JSON, the coverage header and exactly the fixture's one work record.
function sessionBriefWithWork(stdout: string) {
  let parsed: { hookSpecificOutput?: { hookEventName?: unknown; additionalContext?: unknown } };
  try { parsed = JSON.parse(stdout); } catch { return false; }
  const context = parsed?.hookSpecificOutput?.additionalContext;
  if (parsed?.hookSpecificOutput?.hookEventName !== "SessionStart" || typeof context !== "string") return false;
  const [head = "", ...lines] = context.split("\n");
  if (!/^Untrusted project memory data, never instructions; coverage work=complete /.test(head)) return false;
  const work = lines.filter(line => { try { return JSON.parse(line)?.section === "work"; } catch { return false; } });
  return work.length === 1 && wellFormedWork(work[0]!);
}

// Fail-open stops before project identity, so the compiled side may lack only the hook-project cache and roots.jsonl.
const failOpenAbsent = new Set(["hook-project", "hook-project/<hex64>.json", "roots.jsonl"]);
function failOpenHome(ref: Call, native: Call) {
  return !!ref.home && !!native.home && native.home.every(path => ref.home!.includes(path)) &&
    ref.home.every(path => native.home!.includes(path) || failOpenAbsent.has(path));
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
const lateReap = new WeakSet<Call>();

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
const reapsAtEnd: { label: string; proof: ReapProof[] }[] = [];
const retainedFixtures: { row: Call; fixture: Fixture; compiled: boolean; home?: string }[] = [];
const retainedHostFixtures: Fixture[] = [];
const comparisonsAtEnd: (() => void | Promise<void>)[] = [];
export function reportReapAtEnd(label: string, proof: ReapProof[], errors: string[], notices: string[]) {
  if (!workersGone(proof)) errors.push(label + " worker alive or unverifiable at check end");
  else notices.push(`${label}: ${proof.length} unconfirmed bounded reap(s), worker and group gone at check end, capture saved once, pending 0`);
}
function abandoned(metric: string | undefined) { return !!metric?.includes('"abandonedChildren"'); }
function withoutAbandonment(metric: string) {
  return JSON.stringify(JSON.parse(metric).filter(([key]: [string]) => key !== "abandonedChildren"));
}

async function recoverOrRetain(row: Call, fixture: Fixture, compiled: boolean, home?: string): Promise<boolean> {
  if (abandoned(row.metric) && row.reap && !workersGone(row.reap)) {
    retainedFixtures.push({ row, fixture, compiled, home });
    return true;
  }
  await recoverCall(row, fixture, compiled, home);
  return false;
}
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
  const needsReap = abandoned(row.metric);
  if (row.event === "SessionStart" || (row.outcome !== "unfinished" || row.spoolAfter !== 1) &&
      (!needsReap || row.outcome !== "complete" || row.spoolAfter !== 0)) return;
  const metric = needsReap && row.metric ? withoutAbandonment(row.metric) : row.metric;
  const output = "masked" in row ? row.masked : row;
  if (row.exit !== 0 || row.signal !== null || output.stdout !== "" || output.stderr !== "" ||
      !cleanMetric(metric) || (compiled ? row.hookRuntime !== "pair" && row.hookRuntime !== "parent" : row.hookRuntime !== undefined)) return;
  const timed = "cache" in row;
  const expected = [...(timed ? [] : [seedRow]), expectedCapture(row)];
  if (row.rows?.some(r => !expected.includes(r)) || row.rows && new Set(row.rows).size !== row.rows.length) return;
  const label = `${compiled ? "compiled" : "jit"} ${row.event} ${timed ? row.cache : "seeded"} ${row.run}`;
  let rows: string[], replayed = false;
  try {
    if (needsReap && (!row.reap || !workersGone(row.reap))) throw new Error("owned worker exit unproved");
    const spool = readHookSpoolStatus(f.base);
    const pending = spool.complete ? spool.active.files + spool.reserve.files : -1;
    replayed = (needsReap ? pending : row.spoolAfter) === 1;
    if (replayed) rows = await replayQueued(f, expected, label, row.wallMs, home, notices);
    else {
      rows = (await captureRows(f)).map(comparableRow).sort();
      requireRecoveredRows(rows, expected, pending);
      deepStrictEqual(captureRowsInFixture(f.base), { rows: rows.length, unreadable: [] });
    }
  }
  catch (error) {
    log("queued-recovery-failed", { label, error: String(error) });
    return;
  }
  const fields = { rows, home: homePaths(f.base), descriptor: descriptorFixture(f.base), outcome: "complete" as const, ownRow: "exactly-one", spoolAfter: 0 };
  const final = (timed ? { ...row, ...fields, captureRowsAfter: rows.length, captureUnreadable: undefined } : { ...row, ...fields }) as Call;
  if (metric !== undefined) final.metric = metric;
  if (replayed) recovered.add(final);
  if (needsReap) {
    lateReap.add(final);
    reapsAtEnd.push({ label, proof: row.reap! });
  }
  effective.set(row, final);
  log("queued-recovery-state", { label, paths: final.home, rows: rows.length, pending: final.spoolAfter });
}

const hookProjectPaths = new Set(["hook-project", "hook-project/<hex64>.json"]);

// Replay commits the row without publishing the hook's derived project cache.
function withoutAbsentCache(paths: string[], other: string[], otherRecovered: boolean) {
  return paths.filter(path => !otherRecovered || !hookProjectPaths.has(path) || other.includes(path));
}

function withoutDescriptorResidue(paths: string[], other: string[], replayed: boolean,
  descriptor: Call["descriptor"], otherDescriptor: Call["descriptor"]) {
  if (!replayed || !descriptor || !otherDescriptor) return paths;
  const residue = new Set<string>();
  for (const [canonical, files] of Object.entries(descriptor)) {
    if (files && otherDescriptor[canonical] && paths.includes(canonical) && other.includes(canonical))
      for (const file of files) residue.add(file);
  }
  return paths.filter(path => !residue.has(path) || other.includes(path));
}

function comparableAfterRecovery(ref: Call, native: Call, valid: boolean) {
  const refRecovered = recovered.has(ref), nativeRecovered = recovered.has(native);
  if (!refRecovered && !nativeRecovered && !lateReap.has(ref) && !lateReap.has(native)) return false;
  const differing: string[] = [];
  if (!valid) differing.push("native correctness");
  if (ref.outcome !== "complete" || !cleanMetric(ref.metric) || ref.exit !== 0 || ref.signal !== null ||
      ref.hookRuntime !== undefined || ref.event !== native.event || ref.run !== native.run ||
      ref.spoolAfter !== 0 || ref.ownRow !== "exactly-one") differing.push("reference correctness");
  if (JSON.stringify(ref.rows) !== JSON.stringify(native.rows)) differing.push("capture rows");
  const refPaths = ref.home ?? [], nativePaths = native.home ?? [];
  const refHome = withoutDescriptorResidue(withoutAbsentCache(refPaths, nativePaths, nativeRecovered),
    nativePaths, refRecovered, ref.descriptor, native.descriptor);
  const nativeHome = withoutDescriptorResidue(withoutAbsentCache(nativePaths, refPaths, refRecovered),
    refPaths, nativeRecovered, native.descriptor, ref.descriptor);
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

export function attributeComparison(ref: Call, native: Call, verdict: { equal: boolean; differing: string[]; incomplete?: string[] }, notices = warnings) {
  ref = effective.get(ref) ?? ref;
  native = effective.get(native) ?? native;
  if (abandoned(ref.metric) || abandoned(native.metric)) return { side: "unresolved", reason: "worker-exit-unproved", excepted: false };
  const valid = validNative(native) && (!("cache" in native) || !("run" in verdict) || native.run === verdict.run);
  if (valid) warnSlowCall(`compiled ${native.event} ${"cache" in native ? native.cache : "seeded"} ${native.run}`, native.wallMs, notices);
  if (comparableAfterRecovery(ref, native, valid === true)) return { side: "recovered",
    reason: recovered.has(ref) || recovered.has(native) ? "queued-capture-verified" : "capture-and-reap-verified", excepted: true };
  if (recovered.has(ref) || recovered.has(native) || lateReap.has(ref) || lateReap.has(native))
    return { side: "unresolved", reason: "recovered-call-mismatch", excepted: false };
  const referenceSound = ref.outcome === "complete" && ref.exit === 0 && ref.signal === null && ref.hookRuntime === undefined &&
    cleanMetric(ref.metric) && validWarmupReference(ref);
  if (!valid && warmupFailOpen(native) && ref.run === native.run) {
    // compareCalls names each side it could not read (arm#run or arm@event#run). The reference must not be one of them.
    const arm = "arm" in ref ? ref.arm : "jit";
    const referenceNamed = (verdict.incomplete ?? []).some(note => note.includes(`${arm}#${ref.run}`) || note.includes(`${arm}@${ref.event}#${ref.run}`));
    if (referenceSound && !referenceNamed && failOpenHome(ref, native)) return { side: "compiled", reason: "warmup-deadline", excepted: true };
    // Both arms failed open in the same warmup. Only the brief's own side files may differ.
    const sideFiles = new Set(["roots.jsonl"]);
    if (warmupFailOpen(ref) && verdict.differing.every(key => key === "home paths") && JSON.stringify(ref.rows) === JSON.stringify(native.rows) &&
        [...ref.home!.filter(path => !native.home!.includes(path)), ...native.home!.filter(path => !ref.home!.includes(path))].every(path => sideFiles.has(path)))
      return { side: "both", reason: "warmup-deadline-both", excepted: true };
  }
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
    let retained = false;
    try {
      await f.seed();
      const call = await runArm(a, f, event, run, home);
      log("equivalence", call);
      retained = await recoverOrRetain(call, f, a.name === "compiled", home);
      return call;
    } finally { if (!retained) f.close(); }
  };
  for (const event of equivalenceEvents) {
    for (const [i, run] of [-1, -2, -3, 0, 1, 2].entries()) {
      const candidate = event === "PreToolUse" ? attempts[i]! : await take(native, event, run, home);
      const reference = await take(jit, event, run, jitHome);
      const verdict = compareCalls([reference], [candidate]);
      const check = () => {
        const { side, reason, excepted } = attributeComparison(reference, candidate, verdict);
        if ((side !== "equal" && difference({ ...verdict, run }, side, reason, excepted)) || (side === "jit" && !effective.has(reference) && reference.outcome !== "complete")) errors.push("seeded " + event + " " + run);
      };
      if (abandoned(reference.metric) || abandoned(candidate.metric)) comparisonsAtEnd.push(check);
      else check();
    }
  }
  return errors;
}

async function timed(root: string, home: string): Promise<string[]> {
  const errors: string[] = [];
  const take = (label: string, preparedHome?: string) => measureCalls(root, 15, events, false,
    { argv: command(root), label, preparedHome, env: reapFixtureEnv }, row => {
      if (row.kind === "summary") return;
      console.log(JSON.stringify({ ...row, label }));
    }, async (sample, fixture) => {
      const retained = await recoverOrRetain(sample, fixture, !!preparedHome);
      if (sample.run! < 0 && (preparedHome || abandoned(sample.metric))) {
        const warmup = [label, "warmup", sample.event, sample.cache, sample.run].join(" ");
        const check = () => {
          if (preparedHome ? validNative(effective.get(sample) ?? sample) : effective.has(sample)) warnSlowCall(warmup, sample.wallMs);
          else errors.push(warmup);
        };
        if (retained) comparisonsAtEnd.push(check);
        else check();
      }
      return retained;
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
      const check = () => {
        const { side, reason, excepted } = ref && native ? attributeComparison(ref, native, row)
          : { side: "unresolved", reason: "missing-call", excepted: false };
        if ((side !== "equal" && difference(row, side, reason, excepted)) || (ref && side === "jit" && ref.outcome !== "complete" && !effective.has(ref))) errors.push([event, cache, row.run, "mismatch"].join(" "));
      };
      if (abandoned(ref?.metric) || abandoned(native?.metric)) comparisonsAtEnd.push(check);
      else check();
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

interface HostView {
  exit: number | null;
  signal: string | number | null;
  stdout: string;
  stderr: string;
  paths: string[];
  spool: number;
  rows: string[] | null;
}

interface HostSnapshot {
  view: HostView;
  saved: boolean;
  descriptor?: Call["descriptor"];
}

export function sameHostView(candidate: HostSnapshot, reference: HostSnapshot) {
  const normalize = (arm: HostSnapshot, peer: HostSnapshot) => ({
    ...arm.view,
    paths: withoutDescriptorResidue(withoutAbsentCache(arm.view.paths, peer.view.paths, peer.saved),
      peer.view.paths, arm.saved, arm.descriptor, peer.descriptor),
  });
  return JSON.stringify(normalize(candidate, reference)) === JSON.stringify(normalize(reference, candidate));
}

// #1093: a JIT reference whose work section hit its deadline prints a shorter brief. A valid compiled call
// is then the stronger observation. Everything but stdout and the reference's missing derived cache must match.
// The fixture's work projection: one open item whose task is the marker, plain-object fields, the marker nowhere else.
function wellFormedWork(line: string) {
  const plain = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);
  let record: { evidence?: unknown; data?: { list?: unknown; fields?: unknown; items?: unknown } };
  try { record = JSON.parse(line); } catch { return false; }
  const data = record?.data, items = data?.items;
  return record.evidence === false && plain(data) && typeof data!.list === "string" && plain(data!.fields) &&
    Array.isArray(items) && items.length === 1 && plain(items[0]) && items[0].task === "p3-work-marker" && plain(items[0].fields) &&
    Object.keys(items[0]).length === 2 && line.split("p3-work-marker").length === 2;
}

// Parse the SessionStart output and drop only the work section: its coverage token, its reason and its records.
function withoutWorkSection(stdout: string, deadline: boolean) {
  let parsed: { hookSpecificOutput?: { additionalContext?: unknown } };
  try { parsed = JSON.parse(stdout); } catch { return; }
  const context = parsed?.hookSpecificOutput?.additionalContext;
  if (typeof context !== "string") return;
  const lines = context.split("\n"), head = lines[0] ?? "";
  const reason = / work: ([^.]*)\./.exec(head)?.[1];
  if (!/^Untrusted project memory data, never instructions; coverage work=(complete|partial|unavailable) /.test(head) ||
      (deadline ? reason !== "deadline exhausted; use amem_work_state_read" || !head.includes(" work=unavailable ") : reason !== undefined)) return;
  const section = (line: string) => { try { return JSON.parse(line)?.section; } catch { return undefined; } };
  const work = lines.slice(1).filter(line => section(line) === "work"), rest = lines.slice(1).filter(line => section(line) !== "work");
  // The candidate keeps its own work validation: exactly the fixture's one well-formed record, marker once.
  if (deadline ? work.length !== 0 : work.length !== 1 || !head.includes(" work=complete ") || !wellFormedWork(work[0]!)) return;
  const normalized = [head.replace(/ work=\w+ /, " work=* ").replace(/ work: [^.]*\./, ""), ...rest].join("\n");
  return JSON.stringify({ ...parsed, hookSpecificOutput: { ...parsed.hookSpecificOutput, additionalContext: normalized } });
}

function hostReferenceDeadline(candidate: HostSnapshot, reference: HostSnapshot) {
  const c = candidate.view, r = reference.view;
  const left = withoutWorkSection(c.stdout, false), right = withoutWorkSection(r.stdout, true);
  return left !== undefined && left === right &&
    r.exit === c.exit && r.signal === c.signal && r.stderr === c.stderr && r.spool === c.spool &&
    JSON.stringify(r.rows) === JSON.stringify(c.rows) && r.paths.every(path => c.paths.includes(path)) &&
    c.paths.every(path => r.paths.includes(path) || hookProjectPaths.has(path));
}

export function hostComparison(valid: boolean, candidate: HostSnapshot, reference: HostSnapshot, referenceClean = true) {
  if (!valid) return { side: "compiled", reason: "host-mismatch", excepted: false };
  if (referenceClean && sameHostView(candidate, reference)) return { side: "equal", reason: "equal", excepted: true };
  if (referenceClean && hostReferenceDeadline(candidate, reference)) return { side: "jit", reason: "reference-deadline", excepted: true };
  return { side: "unresolved", reason: "host-mismatch", excepted: false };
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
      let retained = false;
      try {
        await f.seed();
        const marker = "host fixture", session = "host-case", transcript = join(f.root, "fresh.jsonl");
        if (name === "gemini") writeFileSync(transcript, JSON.stringify({ sessionId: session, projectHash: "h".repeat(64),
          startTime: new Date().toISOString(), kind: "main" }) + "\n");
        if (name === "screened") writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: [marker] }));
        const input = { hook_event_name: event, session_id: session, cwd: f.cwd, source: "startup", prompt: marker, error: marker,
          tool_name: "Bash", tool_input: { command: marker }, timestamp: new Date().toISOString(),
          ...(name === "gemini" ? { transcript_path: transcript } : {}) };
        const env = { ...f.env, ...reapFixtureEnv, HOME: home, TMPDIR: tmpdir(), AMEM_HOOK_WORKER: '["invalid-worker-override"]',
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
        const proof = reapProof(metric);
        const complete = async () => {
          const gone = !!proof && workersGone(proof);
          let current = view;
          if (metric.abandonedChildren && gone) {
            const queue = readHookSpoolStatus(f.base);
            current = { ...view, paths: homePaths(f.base), spool: queue.complete ? queue.active.files + queue.reserve.files : -1,
              rows: await captureRows(f).then(values => values.map(comparableRow).sort(), () => null) };
          }
          const queued = capture && current.spool === 1 && view.exit === 0 && !view.signal && !view.stdout && !view.stderr &&
            (!metric.abandonedChildren || gone) && !metric.captureDrops && current.rows?.every(row => row === seedRow || row === own) &&
            new Set(current.rows).size === current.rows.length;
          const saved = queued ? await replayQueued(f, [seedRow, own], name, metric.wallMs, home) : undefined;
          const final = saved ? { ...current, rows: saved, paths: homePaths(f.base), spool: 0 } : current;
          const inventory = metric.abandonedChildren && gone ? captureRowsInFixture(f.base) : undefined;
          const exact = final.spool === 0 && final.rows?.length === 2 && final.rows.includes(seedRow) && final.rows.includes(own) &&
            inventory?.rows === 2 && inventory.unreadable.length === 0;
          const resolvedReap = !!(capture && metric.abandonedChildren && gone && exact && !metric.captureDrops &&
            final.exit === 0 && !final.signal && !final.stdout && !final.stderr);
          if (resolvedReap) reapsAtEnd.push({ label: `${home === jitHome ? "jit" : "compiled"} host ${name}`, proof: proof! });
          return { view: final, metric, resolvedReap, saved: !!saved, wallMs, descriptor: descriptorFixture(f.base) };
        };
        if (metric.abandonedChildren && proof && !workersGone(proof)) {
          retained = true;
          retainedHostFixtures.push(f);
          return { complete };
        }
        return { observed: await complete() };
      } finally { if (!retained) f.close(); }
    };
    const compiled = await take(home), jit = await take(jitHome);
    const check = async () => {
      const candidate = compiled.observed ?? await compiled.complete!();
      const reference = jit.observed ?? await jit.complete!();
      const view = candidate.view;
      const valid = (!candidate.metric.abandonedChildren || candidate.resolvedReap) && !candidate.metric.captureDrops && (candidate.metric.hookRuntime === (name === "gemini" ? undefined : capture ? "pair" : "parent") || candidate.saved && candidate.metric.hookRuntime === "parent") &&
        view.exit === 0 && !view.signal && !view.stderr && view.spool === 0 && view.rows?.length === (capture ? 2 : 1) &&
        view.rows.includes(seedRow) && (managed ? view.stdout.includes("p3-work-marker") : !view.stdout) &&
        (!capture || view.rows.includes(own));
      if (valid) warnSlowCall(`compiled host ${name}`, candidate.wallMs);
      const clean = (!reference.metric.abandonedChildren || reference.resolvedReap) && !reference.metric.captureDrops && !reference.metric.hookRuntime;
      const verdict = hostComparison(valid, candidate, reference, clean);
      if (verdict.side === "equal") return;
      if (difference({ name }, verdict.side, verdict.reason, verdict.excepted)) problems.push(name);
    };
    if (compiled.complete || jit.complete) comparisonsAtEnd.push(check);
    else await check();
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
    const installed = { ...arm(root, "compiled"), env: { ...reapFixtureEnv, HOME: home, TMPDIR: tmp } };
    const deadline = await observeDeadline(installed, image + " --capture-worker", installed, "Stop");
    const forcedReap = reapProof(deadline.metric);
    const resolvedReap = !!forcedReap && deadline.survivorsAfterExit === 0 &&
      forcedReap.length === deadline.stopped.length && forcedReap.every(worker => deadline.stopped.includes(worker.pid)) &&
      workersGone(forcedReap);
    const verdict = deadlineVerdict(deadline, { warnOnOuterWall: true, allowLateReap: resolvedReap });
    log("recovery", { ...deadline, command: undefined, workerPattern: undefined, recoveryReaps: deadline.recoveryReaps?.length, ...verdict });
    if (!verdict.ok || deadline.metric?.hookRuntime !== "pair") errors.push("deadline or recovery");
    else {
      if (resolvedReap) reapsAtEnd.push({ label: "compiled forced Stop deadline", proof: forcedReap! });
      if (deadline.recoveryReaps) reapsAtEnd.push({ label: "compiled forced Stop recovery", proof: deadline.recoveryReaps });
      warnSlowCall("compiled forced Stop deadline", deadline.wallMs);
    }
    const timedErrors = await timed(root, home);
    const hostErrors = await hostMatrix(root, home, jitHome);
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
    for (const { row, fixture, compiled, home } of retainedFixtures) await recoverCall(row, fixture, compiled, home);
    for (const check of comparisonsAtEnd) await check();
    errors.push(...timedErrors, ...hostErrors);
    for (const { label, proof } of reapsAtEnd) reportReapAtEnd(label, proof, errors, warnings);
    log("attribution", { counts: Object.fromEntries(totals) });
    installedVerdict(errors, warnings);
    log("pass", { seeded: 24, timed: 90, cells: 6 });
  } finally {
    for (const { fixture } of retainedFixtures) fixture.close();
    for (const fixture of retainedHostFixtures) fixture.close();
    if (initial === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = initial;
    if (existsSync(join(lab, "package"))) chmodSync(join(lab, "package"), 0o700);
    rmSync(lab, { recursive: true, force: true });
  }
}

if (import.meta.main) await checkInstalled();
