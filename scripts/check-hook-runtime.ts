import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readHookSpoolStatus } from "../src/hook-spool.ts";
import { resolveHookRuntime, supportedRuntime } from "../src/hook-runtime.ts";
import { processSignature, realPath } from "../src/memory/platform.ts";
import { R2_RSS_CEILING_MB, R2_WALL_MAX_MS } from "./budget-attempt.ts";
import { compareTimed, measureCalls, type CallSample } from "./measure-hook-calls.ts";
import { captureRows, compareCalls, deadlineVerdict, equivalenceEvents, homePaths, maskVolatile, observeDeadline } from "./measure-hook-aot.ts";
import { hookFixture } from "../test/fakes/hooks-fixture.ts";
import { callOutcome, comparableRow, runArm, type Arm, type CallResult } from "./measure-hook-aot.ts";

/** #1076. A compiled omission fails even when the JIT reference also misses its deadline. */
export function assertSeededCapture(calls: readonly CallResult[]): void {
  deepStrictEqual(calls.map(call => call.run), [-1, -2, -3, 0, 1, 2], "Keep all six seeded PreToolUse attempts in order");
  const common = { project: "project@<hex8>", paths: [] };
  const seed = comparableRow({ ...common, agent: "fixture", event: "PostToolUse", excerpt: "p3 public capture fixture", status: null, tool: null });
  const failures = [];
  for (const call of calls) {
    const event = "PreToolUse", own = comparableRow({ ...common, agent: "claude", event, tool: "Bash", status: "ok", excerpt: `echo ${call.run}\naot ${call.run}` });
    if (call.arm !== "compiled" || call.event !== event || callOutcome(call, 1) !== "complete"
      || !call.rows.includes(seed) || !call.rows.includes(own) || call.masked.stdout || call.masked.stderr)
      failures.push(call.run);
  }
  if (failures.length) throw new Error(`Incomplete compiled PreToolUse attempts: ${failures.join(", ")}`);
}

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
    } finally { fixture.close(); }
  }
  assertSeededCapture(calls);
  return calls;
}

const log = (kind: string, data: object) => console.log(JSON.stringify({ kind, ...data }));
const events = ["PreToolUse", "PostToolUse", "UserPromptSubmit"] as const;
const command = (root: string) => [process.execPath, "--smol", join(root, "bin/amem.js")];
const arm = (root: string, name: string): Arm => ({ name, argv: [...command(root), "hook"], env: {} });

/** A pending, otherwise clean source call that hit the work deadline is the sole
 * exception. Never grant it to a native run or a substituted runtime. */
export function referenceDeadline(row: CallResult | CallSample): boolean {
  const output = "masked" in row ? row.masked : row;
  return row.event !== "SessionStart" && row.outcome === "unfinished" && row.hookRuntime === undefined &&
    row.exit === 0 && row.signal === null && row.ownRow === "none" && row.spoolAfter === 1 &&
    output.stdout === "" && output.stderr === "" && (row.handlerMs ?? 0) >= 107 && row.wallMs < 300;
}

async function seeded(root: string, jitHome: string, home: string): Promise<string[]> {
  const native = arm(root, "compiled"), jit = arm(root, "jit");
  const attempts = await seededPreToolUse(native, home);
  const errors: string[] = [];

  const take = async (a: Arm, event: typeof equivalenceEvents[number], run: number, home: string) => {
    const f = hookFixture();
    try {
      await f.seed();
      const call = await runArm(a, f, event, run, home);
      log("equivalence", call);
      return call;
    } finally { f.close(); }
  };
  for (const event of equivalenceEvents) {
    const expected = event === "SessionStart" ? "parent" : "pair";
    for (const [i, run] of [-1, -2, -3, 0, 1, 2].entries()) {
      const candidate = event === "PreToolUse" ? attempts[i]! : await take(native, event, run, home);
      const reference = await take(jit, event, run, jitHome);
      const verdict = compareCalls([reference], [candidate]);
      const excepted = referenceDeadline(reference) && !verdict.differing.some(field => ["exit","signal","stdout","stderr"].includes(field));
      if (!verdict.equal) log("comparison", { ...verdict, run, excepted });
      if (candidate.hookRuntime !== expected || candidate.outcome !== "complete" || candidate.wallMs > R2_WALL_MAX_MS || !(candidate.rssMB! < R2_RSS_CEILING_MB) ||
          reference.hookRuntime || !(verdict.equal || excepted)) errors.push("seeded " + event + " " + run);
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
      if (preparedHome && (row.outcome !== "complete" || row.hookRuntime !== "pair" || row.stdout !== "" || row.stderr !== "" ||
          typeof row.wallMs !== "number" || row.wallMs > R2_WALL_MAX_MS || typeof row.rssMB !== "number" || row.rssMB >= R2_RSS_CEILING_MB)) {
        errors.push([label, row.kind, row.event, row.cache, row.run].join(" "));
      }
    });
  const jit = await take("jit"), compiled = await take("compiled", home);
  strictEqual(compiled.cells.length, 6);
  for (const [i, cell] of compiled.cells.entries()) {
    const baseline = jit.cells[i]!, { event, cache } = cell.summary;
    const median = (samples: CallSample[]) => samples.map(s => s.wallMs).sort((a, b) => a - b)[7]!;
    const reduction = 100 * (1 - median(cell.samples) / median(baseline.samples));
    const comparisons = compareTimed(baseline.samples, "jit", cell.samples, "compiled");
    for (const row of comparisons) if (!row.equal) {
      const ref = baseline.samples[row.run]!;
      const excepted = referenceDeadline(ref) && ref.projectCache === cache && ref.run === row.run &&
        !row.differing.some(field => ["exit","signal","stdout","stderr"].includes(field)) &&
        !row.incomplete.some(text => text !== "reference unfinished");
      log("comparison", { ...row, excepted });
      if (!excepted) errors.push([event, cache, row.run, "mismatch"].join(" "));
    }
    const stats = ({ summary: s }: typeof cell) => ({ p50: s.outerWallP50, p95: s.outerWallP95, rssP95: s.rssP95, files: s.transpilerFiles });
    log("gate", { event, cache, reduction, jit: stats(baseline), native: stats(cell) });
    if (cell.samples.length !== 15 || baseline.samples.length !== 15 || comparisons.length !== 15 ||
        !(reduction >= 25) || !(cell.summary.outerWallP95! < 150)) errors.push(event + " " + cache + " budget");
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
        const result = Bun.spawnSync([...command(root), "hook", event, ...(managed ? ["--host", name] : [])], {
          cwd: f.cwd, env, stdin: jcode ? "ignore" : Buffer.from(name === "malformed" ? "{" : JSON.stringify(input)),
          stdout: "pipe", stderr: "pipe", timeout: 3000,
        });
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
        return { view, metric };
      } finally { f.close(); }
    };
    const candidate = await take(home), reference = await take(jitHome), view = candidate.view;
    if (candidate.metric.hookRuntime !== (name === "gemini" ? undefined : capture ? "pair" : "parent") || reference.metric.hookRuntime ||
        view.exit !== 0 || view.signal || view.stderr || view.spool !== 0 || !view.rows || view.rows.length !== (capture ? 2 : 1) ||
        (managed ? !view.stdout.includes("p3-work-marker") : !!view.stdout) ||
        (capture && !view.rows.some(row => row.includes("host fixture"))) ||
        JSON.stringify(view) !== JSON.stringify(reference.view)) problems.push(name);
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
    const verdict = deadlineVerdict(deadline);
    log("recovery", { ...deadline, command: undefined, workerPattern: undefined, ...verdict });
    if (!verdict.ok || deadline.metric?.hookRuntime !== "pair") errors.push("deadline or recovery");
    errors.push(...await timed(root, home));
    errors.push(...await hostMatrix(root, home, jitHome));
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
    deepStrictEqual(errors, [], "Compiled hook release blocked: " + errors.join(", "));
    log("pass", { seeded: 24, timed: 90, cells: 6 });
  } finally {
    if (initial === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = initial;
    if (existsSync(join(lab, "package"))) chmodSync(join(lab, "package"), 0o700);
    rmSync(lab, { recursive: true, force: true });
  }
}

if (import.meta.main) await checkInstalled();
