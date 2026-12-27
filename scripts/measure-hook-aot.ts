/**
 * #1068 T2 (measurement only): the AOT (compiled) hook stage, its AC4 equivalence cells and its deadline kill.
 *
 * `bun check --aot` only reports what `bun build --compile --aot` would refuse; the executable itself comes from the
 * build. Two source assumptions do not survive compilation:
 * 1. bin/amem.js re-execs itself with `process.execve` for `--smol`; a compiled binary has no interpreter to enter.
 * 2. src/hooks.ts spawns `./session-brief-worker.ts` through `process.execPath`, which a compiled parent resolves to itself.
 * A third site looks broken and is not: src/memory/formats.ts reads `../../package.json` beside the module, and a
 * compiled binary resolves that URL inside its own embedded snapshot, where `bun build --compile` places the package
 * root's package.json, so the release reads back as the build's version. The check still reports the read (TS100098,
 * "file read not embedded"), because a checker cannot tell which snapshot files a runtime URL will land on; the measured
 * behaviour is what this script records, and the stage therefore leaves that file alone.
 * AC1 is read on the package root as it is, before any patch, and a separate row reports the patched stage, because a
 * check of the stage answers a question about the stage rather than about the release. The stage then builds both
 * entries with two patches, one per assumption. Which of those a flag could replace is measured by --flag-probe rather
 * than argued: `--compile-exec-argv=--smol` puts `--smol` into `process.execArgv` (exactly what patch 1 drops the re-exec
 * for), no flag names a second compiled binary, so patch 2 remains the one real source change, and the release read needs
 * no flag at all — a vanilla build of bin/amem.js already reports its own version from the snapshot.
 * It compares the compiled arms against the installed JIT command line on fresh fixtures per event: exit status, the
 * memory home's file paths, the capture rows the call wrote, stdout (fixture hashes, times and paths masked), the
 * drained spool (a call that exits 0 without writing its capture does not count as completed) and the hook's own
 * `kind: "hook"` metric row minus timers and RSS. Each arm's first calls per event are cold starts and are recorded
 * apart as warmups, never compared. Every arm of one series starts under one throwaway HOME (with XDG_CACHE_HOME inside
 * it), because a worker started on TypeScript writes Bun's transpile cache there: a HOME per arm would make each arm
 * pay that compile again at every event even after its warmups, and the call count that filled the cache is recorded
 * per cell so a measured call that compiled anything cannot be read as the warm path.
 * One arm identifies the worker among the hook's own direct children by its argv and then stops it with SIGSTOP, so the
 * parent's deadline kill, its reap bound and the retained capture are observed on the compiled pair rather than only
 * asserted by the JIT test fixture.
 *
 * Nothing here runs on a capture path and no product file changes; the stage lives under os.tmpdir().
 * ponytail: the stage carries the two patches even though one has a flag equivalent, so that the timed arms and the
 * flag probe run byte-identical sources apart from the flags each names. Upgrade: build the release from flags once the
 * worker argv has one, which would retire the stage for everything except the measurement.
 */
import { deepStrictEqual, throws } from "node:assert";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { hookCaptureScope, readHookSpoolStatus, stageHookCapture } from "../src/hook-spool.ts";
import { readShardDescriptor, shardKeyHash } from "../src/memory/shard.ts";
import { reapProof, type ReapProof } from "../src/setup-hook-runtime.ts";
export { reapProof, type ReapProof };
import { processGroupLiveness, processLiveness } from "../src/memory/platform.ts";
import { R2_WALL_MAX_MS } from "./budget-attempt.ts";
import { inspectWorkloadAccounting, readWorkloadDatabase, type WorkloadRow } from "./hook-drain-accounting.ts";
import { captureSessionKey } from "../src/memory/capture-input.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { hookFixture, workMarker } from "../test/fakes/hooks-fixture.ts";

export const equivalenceEvents = ["PreToolUse", "PostToolUse", "UserPromptSubmit", "SessionStart"] as const;
type EquivalenceEvent = typeof equivalenceEvents[number];
type Fixture = ReturnType<typeof hookFixture>;
type Metric = Record<string, unknown>;

type HookStopPhase = "intake" | "native-metadata" | "brief";

const fixturePathParts = new Set(["hook-project", "projects", "machine", "machine.json", "project.json", "local",
  "log", "readers", "spool", "work", "capture.db", "index.db", "metrics.jsonl", "roots.jsonl", "record-variants.jsonl",
  "reader-admission.db", "mutation-lock.db", "brief-work.json", "brief-curated.json", "brief-capture.json", "brief-preferences.json"]);

function pathDeltaSide(paths: readonly string[], peer: readonly string[]) {
  const peerPaths = new Set(peer);
  const delta = [...new Set(paths)].filter(path => !peerPaths.has(path)).sort();
  const visible = delta.filter(path => path.split("/").every(part => fixturePathParts.has(part)
    || /^(?:<hex(?:8|16|64)>(?:\.jsonl?)?|(?:index-v|search-s)\d+\.db)$/.test(part)));
  return { paths: visible.slice(0, 24), omitted: delta.length - Math.min(visible.length, 24) };
}

/** Call after comparison. Never mask or remove a path from the inputs to the verdict. */
export function fixturePathDelta(reference: readonly string[], candidate: readonly string[]) {
  return { jitOnly: pathDeltaSide(reference, candidate), compiledOnly: pathDeltaSide(candidate, reference) };
}

/** Report only phases supported by the hook's existing metric or context envelope. */
export function fixtureStopPhase(event: string, stdout: string, metric?: Metric): HookStopPhase | null {
  if (stdout.includes("work: deadline exhausted; use amem_work_state_read")) return "brief";
  if (event === "SessionStart" && !stdout && metric) {
    const progress = hookProgress(metric);
    if (progress.dispatchMs !== undefined && progress.intakeMs === undefined) return "intake";
    if (progress.projectStartMs !== undefined && progress.projectEndMs === undefined) return "native-metadata";
  }
  return null;
}

export const reapFixtureEnv = { AMEM_REAP_DIAGNOSTIC: "1" };

export function workersGone(proof: readonly ReapProof[], pid = processLiveness, group = processGroupLiveness): boolean {
  return proof.length > 0 && proof.every(worker => pid(worker.pid, worker.signature) === "gone" && group(worker.pid) === "gone");
}

/** The bound one timed call runs under: a call ended by it is the only observation that names the host. */
const HARNESS_BOUND_MS = 10_000;
/** The bound is enforced at the kill, so a call it ended reports at least this much wall time below the bound. */
const HARNESS_BOUND_SLACK_MS = 1_000;
/** src/hooks.ts REAP_BOUND_MS: how long the parent waits for a killed worker before abandoning it. */
const PRODUCT_REAP_BOUND_MS = 10;
const HANDLER_MS = 140, WORK_MS = HANDLER_MS - 25; // src/hooks.ts reserves 25 ms for cleanup.
/** The deadline probe waits beyond the 140 ms handler and 1 s host budgets, and finite so a stuck hook is recorded. */
const DEADLINE_EXIT_BOUND_MS = 20_000;

/** Fields only the volatile wrapper carries: a row's identity and clock, never its content. */
const VOLATILE_ROW_FIELDS = ["id", "at", "session"] as const;
/** Metric fields a stage must not move. Compare clocks and memory apart. A worker can hit
 * its deadline after saving the capture, so drainStopReason is timing evidence for recovery. */
const METRIC_COMPARED = ["abandonedChildren", "captureDrops", "captureDropReason", "drainSkipped", "drained", "recapShown", "recapSkip", "rssScope", "rssSources", "transcriptOffset", "transcriptStopReason"] as const;

const stagePatches = () => [
  {
    file: "bin/amem.js",
    anchor: `    // Replace this bootstrap before importing stores/policy. One PID, stdin and process group survive;
    // there is no third resident Bun process and the original invocation still owns the wall budget.
    if (!process.execArgv.includes("--smol")) {
      process.execve(process.execPath, [process.execPath, "--smol", ...process.execArgv, import.meta.path, ...args],
        { ...process.env, AMEM_HOOK_BOOT_AT: String(absoluteStart) });
    }`,
    replacement: `    // #1068 T2 patch 1/2: a compiled executable cannot execve into an interpreter, so this stage keeps its own PID.
    // Only the re-exec is dropped; the boot clock handoff below is the real one, so the deadline path stays shipped.`,
  },
  {
    file: "src/hooks.ts",
    anchor: `    } else child = launch([process.execPath, "--smol", fileURLToPath(new URL("./session-brief-worker.ts", import.meta.url))]);`,
    replacement: `    } else {
    // #1068 T2 patch 2/2: a compiled parent has no TypeScript worker beside it; the stage names the worker argv.
    const stagedWorker = process.env.AMEM_HOOK_WORKER ? JSON.parse(process.env.AMEM_HOOK_WORKER) as string[] : undefined;
    child = launch(stagedWorker ?? [process.execPath, "--smol", fileURLToPath(new URL("./session-brief-worker.ts", import.meta.url))]);
    }`,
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
  for (const patch of stagePatches()) replaceOnce(patch.file, readFileSync(join(root, patch.file), "utf8"), patch.anchor, patch.replacement);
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

/** The stage's own release, as its copied package.json carries it. */
const packageVersion = (dir: string): string => (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version: string }).version;

/** The next minor release: a floor no build of this version can meet, so a refusal is the floor and not the fixture. */
const bumped = (version: string): string => {
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!parts) throw new Error(`${version} is not a release this probe can step past`);
  return `${parts[1]}.${Number(parts[2]) + 1}.0`;
};

function checkStageTree(dir: string): void {
  for (const name of readdirSync(dir)) {
    const file = join(dir, name), stat = lstatSync(file);
    if (stat.isDirectory()) checkStageTree(file);
    else if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Unsafe stage entry ${file}. Use a clean package tree without links or special files.`);
  }
}

/** One stage patch applied to the copied tree, keeping the file's mode. */
function applyPatch(dir: string, patch: { file: string; anchor: string; replacement: string }): void {
  const path = join(dir, patch.file), text = readFileSync(path, "utf8");
  writeFileSync(path, replaceOnce(patch.file, text, patch.anchor, patch.replacement), { mode: statSync(path).mode });
}

/**
 * One compiled entry at an explicit path. `outfile`, `entry` and `cwd` are all read from the same resolved directory:
 * a relative outfile beside a `cwd` that is that same relative directory names the directory twice, which is how the
 * earlier harness built into `<stage>/<stage>/dist`.
 */
function build(dir: string, entry: string, outfile: string, flags: readonly string[] = []): StageEntry {
  mkdirSync(dirname(outfile), { recursive: true });
  const started = performance.now();
  const built = runCommand([process.execPath, "build", "--compile", "--aot", ...flags, "--outfile", outfile, entry], dir);
  const buildMs = Math.round(performance.now() - started);
  if (built.exit !== 0) {
    throw new Error(`bun build --compile --aot refused ${entry} (exit ${built.exit}): ${excerpt(built.stderr || built.stdout)}; a named flag or a new stage patch would be needed, so stop and report`);
  }
  const number = (pattern: RegExp) => { const found = pattern.exec(built.stdout); return found ? Number(found[1]!.replaceAll(",", "")) : undefined; };
  return { file: outfile, bytes: statSync(outfile).size, buildMs, buildId: /build id\s+([0-9a-f]{32})/.exec(built.stdout)?.[1],
    bundleModules: number(/bundle\s+([\d,]+) modules/), checkedLines: number(/check\s+([\d,]+) lines/), output: built.stdout.trim() };
}

const compile = (dir: string, entry: string, name: string): StageEntry => build(dir, entry, join(dir, "dist", name));

/**
 * git archive HEAD (or a --tree copy of an existing package tree) into an empty directory: the base, with no patch and no
 * build. Extraction has no keep-existing option, so the target must be fresh or a verified-empty real directory; the
 * archive itself lives in private temporary storage, never beside the directory the caller chose.
 */
export function copyTree(root: string, dir: string, tree?: string): void {
  const existing = lstatSync(dir, { throwIfNoEntry: false });
  if (existing && (!existing.isDirectory() || readdirSync(dir).length)) {
    throw new Error(`${dir} is not a fresh directory (${existing.isDirectory() ? "it still holds files" : "it is not a directory"}); give a new --stage directory so the stage stays the base plus its named patches`);
  }
  if (tree && (!existsSync(join(tree, "package.json")) || !existsSync(join(tree, "bin/amem.js")))) throw new Error(`${tree} is not a package tree; --tree needs a directory holding package.json and bin/amem.js`);
  mkdirSync(dir, { recursive: true });
  const scratch = mkdtempSync(join(tmpdir(), "amem-stage-tar-")), tar = join(scratch, "stage.tar");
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
  } finally { rmSync(scratch, { recursive: true, force: true }); }
  // Validate the archive before adding the one deliberate link to dependencies. This also covers
  // copied parents of patch targets, the release manifest, probe sources and compiler output paths.
  checkStageTree(dir);
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
}

/** The copied tree, the two named patches, then both compiled entries. No build flag: both entries read their own release from the snapshot. */
export function buildStage(root: string, dir: string, tree?: string): Stage {
  copyTree(root, dir, tree);
  const version = packageVersion(dir);
  for (const patch of stagePatches()) applyPatch(dir, patch);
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

export interface Arm { name: string; argv: string[]; env: Record<string, string>; stopDiagnostics?: boolean }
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

/** Every capture row a fixture's store holds, in the same shape the equality cells compare. */
export async function captureRows(f: Fixture): Promise<Record<string, unknown>[]> {
  const { CaptureStore } = await import("../src/memory/capture.ts");
  try {
    const store = new CaptureStore({ memoryDir: f.base, project: f.project, cwd: f.cwd, readOnly: true });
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
export function homePaths(base: string): string[] {
  if (!existsSync(base)) return [];
  return readdirSync(base, { recursive: true, encoding: "utf8" })
    .filter(path => !/(?:^|[\\/])hook-spool(?:[\\/]|$)/.test(path) && !/(?:-wal|-shm|\.lock)$/.test(path))
    .sort()
    .map(maskHash);
}

/** Keep unmasked shard identity until the descriptor and its directory agree. */
function shardResidue(base: string): string[] | undefined {
  try {
    const projects = join(base, "projects");
    if (!lstatSync(projects).isDirectory()) return;
    const shards = readdirSync(projects, { withFileTypes: true }).filter(entry => /^[0-9a-f]{16}$/.test(entry.name));
    // A masked comparison cannot correlate two different shards within the same fixture.
    if (shards.length !== 1 || !shards[0]!.isDirectory()) return;
    const shard = shards[0]!.name;
    const dir = join(projects, shard);
    if (!lstatSync(join(dir, "project.json")).isFile()) return;
    const descriptor = readShardDescriptor(base, shard);
    if (!descriptor || !descriptor.key || shardKeyHash(descriptor.key) !== shard) return;
    return readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && /^project\.json\.[1-9][0-9]*\.[0-9a-f]{8}\.tmp$/.test(entry.name))
      .map(entry => maskHash(`projects/${shard}/${entry.name}`));
  } catch { return undefined; }
}

function machineResidue(base: string): string[] | undefined {
  try {
    const canonical = join(base, "machine.json");
    if (!lstatSync(canonical).isFile()) return;
    const id = JSON.parse(readFileSync(canonical, "utf8"))?.id;
    if (typeof id !== "string" || !/^[0-9a-f]{16}$/.test(id)) return;
    return readdirSync(base, { withFileTypes: true })
      .filter(entry => entry.isFile() && /^machine\.json\.[1-9][0-9]*\.[0-9a-f]{8}\.tmp$/.test(entry.name))
      .map(entry => maskHash(entry.name));
  } catch { return undefined; }
}

export function descriptorFixture(base: string): Record<string, string[] | undefined> {
  return { "projects/<hex16>/project.json": shardResidue(base), "machine.json": machineResidue(base) };
}

/** What a call must reproduce exactly: content, not its clock, its row ids or its fixture hashes. */
export function comparableRow(row: Record<string, unknown>): string {
  const kept = Object.entries(row).filter(([key]) => !(VOLATILE_ROW_FIELDS as readonly string[]).includes(key)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return JSON.stringify(kept.map(([key, value]) => [key, typeof value === "string" ? maskHash(value) : value]));
}

/** Timings explain which stage a failed call reached. They never affect equivalence. */
export function hookProgress(metric?: Metric) {
  const ms = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  return {
    dispatchMs: ms(metric?.dispatchMs),
    intakeMs: ms(metric?.intakeMs),
    stageEndMs: ms(metric?.stageEndMs),
    projectStartMs: ms(metric?.projectStartMs),
    projectEndMs: ms(metric?.projectEndMs),
    projectReceipt: typeof metric?.projectReceipt === "boolean" ? metric.projectReceipt : undefined,
    drainStartMs: ms(metric?.drainStartMs),
  };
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

/** The worker inherits HOME without XDG_CACHE_HOME, so Linux can use a different cache from its parent. */
export function transpilerCacheFiles(home: string): number {
  return [join(home, "Library/Caches/bun"), join(home, ".cache/bun"), join(home, ".bun/install/cache")]
    .filter(dir => existsSync(dir))
    .reduce((total, dir) => total + readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).length, 0);
}

/** Whether this arm makes a Bun process compile TypeScript at run time, and so has a transpile cache to warm. */
export function jitArm(arm: Arm): boolean {
  const worker = arm.env.AMEM_HOOK_WORKER ? JSON.parse(arm.env.AMEM_HOOK_WORKER) as string[] : [];
  return [...arm.argv, ...worker].some(part => part.endsWith(".ts"));
}

export type CallOutcome = "complete" | "host-stall" | "unfinished";

export function skipRecorded(metric: Metric | undefined): boolean {
  const skipped = metric?.drainSkipped;
  return typeof skipped === "number" ? skipped > 0 : skipped === true;
}

/** Check the event and the run marker before masking volatile fields. T2 also has one known seed row. */
export function ownRowOf(rows: readonly Record<string, unknown>[], event: string, run: number, prefix = "call") {
  if (!rows.length) return "none";
  const marker = new RegExp(`(?:^|[^0-9])${prefix} ${run}(?:[^0-9]|$)`);
  const own = rows.filter(row => row.event === event && marker.test(String(row.excerpt ?? "")));
  return own.length > 1 ? "duplicate" : own.length === 1 && rows.length === 1 ? "exactly-one" : "mismatch";
}

interface Observation {
  event: string; exit: number | null; signal?: string | number | null; wallMs: number;
  rows?: string[]; ownRow?: string; spoolAfter?: number; metric?: string; captureUnreadable?: string[];
}

/** Equal omissions on the two sides are still failures. SessionStart defers its capture to the next worker. */
export function callOutcome(row: Observation, seedRows = 0): CallOutcome {
  if (row.signal === "SIGTERM" && row.wallMs >= HARNESS_BOUND_MS - HARNESS_BOUND_SLACK_MS) return "host-stall";
  if (row.exit !== 0 || row.signal !== null || !row.metric || row.metric === "none" || row.captureUnreadable?.length) return "unfinished";
  const deferred = row.event === "SessionStart";
  return row.spoolAfter === (deferred ? 1 : 0) && row.rows?.length === seedRows + (deferred ? 0 : 1)
    && row.ownRow === (deferred ? "none" : "exactly-one") ? "complete" : "unfinished";
}

type Omission = "deadline" | "unavailable" | "policy" | "error";
export function omissionDiagnostic(event: string, metric: Metric | undefined, stdoutBytes: number): { sessionStartOmission?: Omission } {
  const reason = metric?.sessionStartOmission;
  if (event === "SessionStart" && stdoutBytes === 0 &&
      (reason === "deadline" || reason === "unavailable" || reason === "policy" || reason === "error")) return { sessionStartOmission: reason };
  return {};
}

/** #1232: only the exact recorded reason counts. A missing cache file alone proves nothing. */
export function cacheSkipDiagnostic(event: string, metric: Metric | undefined): { projectCacheSkip?: "deadline" } {
  return event === "SessionStart" && metric?.projectCacheSkip === "deadline" ? { projectCacheSkip: "deadline" } : {};
}

// CaptureStore also throws plain errors without a code. Never emit messages or arbitrary codes.
export function snapshotReadError(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === undefined && error instanceof Error) return "store-uncoded";
  if (typeof code !== "string") return "other";
  switch (code.split("_", 2).join("_")) {
    case "SQLITE_BUSY": return "busy";
    case "SQLITE_LOCKED": return "locked";
    case "SQLITE_IOERR": return "io";
    case "SQLITE_CANTOPEN": return "cantopen";
    case "SQLITE_READONLY": return "readonly";
    case "SQLITE_CORRUPT": return "corrupt";
    case "SQLITE_NOTADB": return "notadb";
    case "SQLITE_SCHEMA": return "schema";
    default: return "other";
  }
}

export interface CallResult { snapshotReadError?: ReturnType<typeof snapshotReadError>; sessionStartOmission?: Omission; projectCacheSkip?: "deadline"; reap?: ReapProof[]; descriptor?: ReturnType<typeof descriptorFixture>; hookRuntime?: string; handlerMs?: number; arm: string; event: string; run: number; exit: number | null; signal: string | null; wallMs: number; rssMB?: number; stdoutBytes: number; stopPhase?: HookStopPhase | null; home: string[]; rows: string[]; ownRow: string; spoolAfter?: number; metric: string; outcome: CallOutcome; transpilerFiles: number; masked: { stdout: string; stderr: string } }

export async function runArm(arm: Arm, f: Fixture, event: EquivalenceEvent, run: number, home: string): Promise<CallResult> {
  const spoolBefore = readHookSpoolStatus(f.base);
  if (!spoolBefore.complete) throw new Error(`the fixture spool inventory is incomplete before ${event}; rerun with a fresh fixture`);
  const metricsBefore = readMetrics(f.base).length;
  const started = performance.now();
  // The child inherits the caller's TMPDIR, as a real hook inherits the person's: Bun's start cost grows with the
  // entries there, so the recorded count names the directory this call started under and TMPDIR=<small> is the control.
  const result = Bun.spawnSync([...arm.argv, event], { cwd: f.cwd, env: { ...f.env, HOME: home, XDG_CACHE_HOME: join(home, ".cache"), ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}), ...arm.env },
    stdin: Buffer.from(JSON.stringify(payload(event, f.cwd, run))), stdout: "pipe", stderr: "pipe", timeout: HARNESS_BOUND_MS });
  const wallMs = performance.now() - started;
  const spoolAfter = readHookSpoolStatus(f.base);

  const metric = readMetrics(f.base).slice(metricsBefore).filter(row => row.kind === "hook").at(-1);
  const pending = spoolAfter.complete ? spoolAfter.active.files + spoolAfter.reserve.files : undefined;
  const homeFiles = homePaths(f.base);
  let unreadable: ReturnType<typeof snapshotReadError> | undefined;
  const written = await captureRows(f).catch(error => { unreadable = snapshotReadError(error); return []; });
  const fresh = written.filter(row => !(row.agent === "fixture" && row.event === "PostToolUse" && row.excerpt === "p3 public capture fixture"));
  const ownRow = unreadable ? "unreadable" : fresh.length === written.length - 1 ? ownRowOf(fresh, event, run, "aot") : "missing seed";
  const observed = {
    ...(unreadable && { snapshotReadError: unreadable } as const),
    arm: arm.name, event, run, exit: result.exitCode, signal: signalName(result.signalCode), wallMs, rssMB: typeof metric?.rssMB === "number" ? Math.round(metric.rssMB * 10) / 10 : undefined,
    hookRuntime: typeof metric?.hookRuntime === "string" ? metric.hookRuntime : undefined,
    ...omissionDiagnostic(event, metric, result.stdout.byteLength),
    ...cacheSkipDiagnostic(event, metric),
    ...hookProgress(metric),
    handlerMs: typeof metric?.wallMs === "number" ? metric.wallMs : undefined,
    stdoutBytes: result.stdout.byteLength, ...(arm.stopDiagnostics ? { stopPhase: fixtureStopPhase(event, result.stdout.toString(), metric) } : {}), home: homeFiles, descriptor: descriptorFixture(f.base), rows: written.map(comparableRow).sort(), ownRow,
    spoolAfter: pending, metric: comparableMetric(metric), reap: reapProof(metric),
    transpilerFiles: transpilerCacheFiles(home),
    masked: { stdout: maskVolatile(result.stdout.toString(), f.root), stderr: maskVolatile(result.stderr.toString(), f.root) },
  };
  return { ...observed, outcome: callOutcome(observed, 1) };
}

export interface Verdict { event: string; reference: string; arm: string; equal: boolean; differing: string[]; incomplete: string[]; runs: number }

export function compareCalls(reference: CallResult[], candidate: CallResult[]): Verdict {
  const differing: string[] = [], incomplete: string[] = [];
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
  field("own row", row => row.ownRow);
  // A call that did not finish its own work leaves the cell unproven even where every recorded cell agrees: it is a hole
  // in the series, not a matching observation, so the gate is withheld rather than read as equivalence.
  const unfinished = [...reference, ...candidate].filter(row => row.outcome !== "complete" || callOutcome(row, 1) !== "complete");
  for (const row of [...reference, ...candidate]) {
    if (row.event !== "SessionStart") continue;
    let context: unknown;
    try { context = JSON.parse(row.masked.stdout).hookSpecificOutput.additionalContext; } catch { /* no brief */ }
    if (typeof context !== "string" || !context.includes(workMarker)) incomplete.push(`${row.arm}#${row.run} missing seeded context`);
  }
  if (unfinished.length) incomplete.push(`${unfinished.length} unfinished call(s): ${unfinished.map(row => `${row.arm}@${row.event}#${row.run} ${row.outcome}`).join(", ")}`);
  const first = reference[0];
  return { event: first?.event ?? "?", reference: first?.arm ?? "?", arm: candidate[0]?.arm ?? "?", equal: differing.length === 0 && incomplete.length === 0, differing, incomplete, runs: reference.length };
}

/**
 * One cell per event and arm; a compiled arm that exits 0 without its capture does not match a JIT call that wrote one.
 * Each arm's first calls per event pay a cold start (a freshly written executable has no pages in the buffer cache, and
 * the first run of the worker has no transpile cache) that can outlast the handler deadline, so three throwaway calls
 * are recorded apart as warmups and never compared: the cells measure the warm path. Three, because a freshly built
 * compiled hook has needed more than one call before it fits the deadline on this host, and the count is fixed rather
 * than driven by the outcome so that a missing capture on a warm call still shows up as a differing cell.
 * Every subsequent attempt stays at its original position, including timeouts.
 */
export const WARMUP_RUNS = 3;

export async function equivalence(root: string, stage: Stage, events: readonly EquivalenceEvent[] = equivalenceEvents, runs = 3): Promise<{ home: string; warmups: CallResult[]; calls: CallResult[]; verdicts: Verdict[] }> {
  const arms = stageArms(root, stage), warmups: CallResult[] = [], calls: CallResult[] = [], verdicts: Verdict[] = [];
  // One throwaway HOME for the whole series: only the TypeScript worker writes a transpile cache under it, so a home per
  // arm would make each arm recompile the worker at every event and the arms would then be compared on cache state too.
  const home = mkdtempSync(join(tmpdir(), "amem-aot-home-"));
  try {
    for (const event of events) {
      const byArm = new Map<string, CallResult[]>();
      for (const arm of arms) {
        const results: CallResult[] = [];
        for (let warmRun = 0; warmRun < WARMUP_RUNS; warmRun++) {
          const warm = hookFixture();
          try { await warm.seed(); warmups.push(await runArm(arm, warm, event, -1 - warmRun, home)); } finally { warm.close(); }
        }
        for (let run = 0; run < runs; run++) {
          const f = hookFixture();
          try { await f.seed(); results.push(await runArm(arm, f, event, run, home)); } finally { f.close(); }
        }
        byArm.set(arm.name, results);
        calls.push(...results);
      }
      const reference = byArm.get("jit")!;
      for (const arm of arms.slice(1)) verdicts.push(compareCalls(reference, byArm.get(arm.name)!));
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
  return { home, warmups, calls, verdicts };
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

/** A pid's command line by the cheapest route this platform offers: procfs on Linux, `ps` on macOS (libproc lists pids only). */
function pidCommand(pid: number): string | undefined {
  return process.platform === "linux" ? procCommandLine(pid) : workerCommand(pid);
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

export interface RecoveryInventory { spoolComplete: boolean; backlogRows: number; backlogOnce: boolean; stopRows: number }

/**
 * What a successful recovery must leave, read from the store's rows rather than from a count of one substring: each of
 * the four staged backlog records exactly once, and the killed call's own row exactly once.
 */
export function recoveryInventory(rows: readonly { event?: unknown; excerpt?: unknown }[], event: string, spoolComplete: boolean): RecoveryInventory {
  const counts = [0, 1, 2, 3].map(index => rows.filter(row => JSON.stringify(row).includes(`aot backlog ${index}`)).length);
  return { spoolComplete, backlogRows: counts.reduce((total, count) => total + count, 0), backlogOnce: counts.every(count => count === 1),
    stopRows: rows.filter(row => row.event === event).length };
}

/** The hook's own reap clocks: a bounded-reap claim cites these, and the harness noticing a pid gone afterwards proves nothing about the bound. */
export function reapTiming(metric: Metric | undefined): { killAtMs?: number; boundedWaitReturnAtMs?: number; workerExitObserved?: number } | undefined {
  const timing = metric?.transcriptTiming;
  if (!timing || typeof timing !== "object") return undefined;
  const record = timing as Record<string, unknown>;
  const read = (name: string) => typeof record[name] === "number" ? record[name] as number : undefined;
  const killAtMs = read("killAtMs"), boundedWaitReturnAtMs = read("boundedWaitReturnAtMs"), workerExitObserved = read("workerExitObserved");
  return { ...(killAtMs === undefined ? {} : { killAtMs }), ...(boundedWaitReturnAtMs === undefined ? {} : { boundedWaitReturnAtMs }),
    ...(workerExitObserved === undefined ? {} : { workerExitObserved }) };
}

interface RecoveryStep {
  call: number | "library";
  saved: number;
  pending: number;
  capturePending: number;
  acknowledged: number;
  deadline: boolean;
}

// A stored row and its unretired publication are one capture only if the normalized
// contents and the receipt behind spool_id both match. Reuse the budget probe's proof.
export function deadlineInventory(f: Fixture, event: string, calls: number) {
  const { base, cwd, project } = f;
  const previous = process.env.HOME;
  let scope: string | undefined;
  try { process.env.HOME = f.env.HOME; scope = hookCaptureScope(cwd, base); }
  finally { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; }
  if (!scope) throw Error("missing fixture scope");
  const store = new CaptureStore({ memoryDir: base, project, cwd, readOnly: true });
  const captureDir = store.dir;
  store.close();
  const database = readWorkloadDatabase(captureDir);
  const session = captureSessionKey("aot-deadline");
  const expected: WorkloadRow[] = Array.from({ length: 4 }, (_, i) =>
    ({ event: "PostToolUse", agent: "claude", excerpt: `aot backlog ${i}`, session }));
  expected.push({ event, agent: "claude", excerpt: "", session });
  for (let i = 99; i < 99 + calls; i++) expected.push({ event: "PostToolUse", agent: "claude",
    excerpt: `echo ${i}\naot ${i}`, session: captureSessionKey(`aot-PostToolUse-${i}`) });
  const seedRows = database.filter(row => row.agent === "fixture" && row.event === "PostToolUse" && row.excerpt === "p3 public capture fixture").length;
  if (seedRows !== 1) throw Error("missing or duplicated seed");
  const invocation = (row: WorkloadRow) => expected.findIndex(e =>
    e.event === row.event && e.excerpt === row.excerpt && e.session === row.session) + 1;
  const proof = inspectWorkloadAccounting({ database, captureDir, base, cwd, project, scope, baselineRows: 1,
    expected: expected.length, countedRetirements: 0, workload: new Map(expected.map((row, i) => [i + 1, row])), invocation });
  // A capture segment acknowledges a drain even when SQLite was busy. A
  // segment awaiting retirement after commit must not earn a second credit.
  const savedSlots = database.map(invocation).filter(Boolean);
  const durable = new Set(savedSlots);
  for (const row of proof.pendingRecords) if (row.location === "capture") durable.add(row.id);
  const spool = readHookSpoolStatus(base);
  const pending = spool.active.files + spool.reserve.files;
  const captureFiles = join(captureDir, "spool");
  const segments = existsSync(captureFiles) ? readdirSync(captureFiles).filter(name => name !== ".writing").length : 0;
  const inventory = recoveryInventory(database, event, spool.complete);
  const followups = expected.slice(5).map(item => database.filter(row => row.event === item.event && row.excerpt === item.excerpt).length);
  const missingSlots = proof.missingInvocations.map(id => id < 5 ? `backlog-${id - 1}` : id === 5 ? event : `follow-up-${id - 5}`);
  const stop = proof.pendingRecords.find(row => row.id === 5);
  const publication = stop?.handoffFrom ?? stop?.location ?? (inventory.stopRows ? "saved" : "absent");
  return { seedRows, rows: database.length, inventory, followups, pending, segments, saved: proof.databaseRows, missingSlots, publication,
    acknowledged: proof.acknowledgedPendingRows, missing: proof.unaccountedItems, duplicates: proof.duplicateItems,
    complete: proof.accountingComplete && spool.complete, capturePending: proof.capturePendingRows,
    savedSlots, durableSlots: [...durable], durable: durable.size };
}

// Collect metric, reap and storage evidence in the same bounded read. Only
// the numeric inventory, fixed reasons and verified worker proofs leave it.
export function recoverySnapshot(f: Fixture, event: string, calls: number, before?: number) {
  const rows = readMetrics(f.base);
  const metrics = before === undefined ? [] : rows.slice(before).filter(row => row.kind === "hook");
  const metric = metrics[0], proof = metric?.abandonedChildren ? reapProof(metric) : undefined;
  let error: string | undefined;
  if (before !== undefined) {
    if (!metric || metrics.length !== 1 || metric.captureDrops) error = "unproved capture";
    else if (metric.abandonedChildren && (!proof || !workersGone(proof))) error = "unproved recovery reap";
  }
  return { state: deadlineInventory(f, event, calls), metricCount: rows.length,
    deadline: metric?.drainStopReason === "deadline", proof, error };
}

// SQLite and filesystem reads are synchronous. Bound each snapshot by the
// remaining recovery budget, including the initial and post-replay snapshots.
export function boundedSnapshot(f: Fixture, event: string, calls: number, timeout: number, before?: number) {
  const code = `import {recoverySnapshot} from ${JSON.stringify(import.meta.path)};
    const {fixture,event,calls,before}=await Bun.stdin.json();
    console.log(JSON.stringify(recoverySnapshot(fixture,event,calls,before)));`;
  const fixture = { base: f.base, project: f.project, cwd: f.cwd, env: { HOME: f.env.HOME } };
  const r = Bun.spawnSync([process.execPath, "--smol", "-e", code], { cwd: f.cwd,
    env: { ...f.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }, timeout, stdout: "pipe", stderr: "pipe",
    stdin: Buffer.from(JSON.stringify({ fixture, event, calls, before })) });
  if (r.exitCode !== 0 || r.signalCode || r.stderr.length) throw Error("recovery inventory failed or timed out");
  return JSON.parse(r.stdout.toString()) as ReturnType<typeof recoverySnapshot>;
}

/** A last replay proves durability, never the ability of the next installed hook to drain under load.
 * Run it in a child so the bound also covers synchronous store operations. */
function libraryReplay(f: Fixture, timeout: number) {
  const code = `import {existsSync,readdirSync} from "node:fs";
    import {join} from "node:path";
    import {drainHookCaptures} from ${JSON.stringify(join(import.meta.dir, "../src/hook-spool.ts"))};
    import {CaptureStore} from ${JSON.stringify(join(import.meta.dir, "../src/memory/capture.ts"))};
    const {base,project,cwd}=await Bun.stdin.json();
    const store=new CaptureStore({memoryDir:base,project,cwd,busyTimeoutMs:0});
    try {
      const drained=await drainHookCaptures({base,project,cwd}, (input,receipt,options)=>store.append(input,options));
      const spool=join(store.dir,"spool"), waiting=()=>existsSync(spool) && readdirSync(spool).some(name=>name!==".writing");
      if(drained.blocked) throw Error("incomplete replay");
      // One drain stops at its time budget with segments left, so a slow runner needs more passes.
      for(let pass=0; waiting() && pass<100; pass++) if(store.drain().skipped) throw Error("incomplete replay");
      if(waiting()) throw Error("incomplete replay");
    } finally {store.close();}`;
  const result = Bun.spawnSync([process.execPath, "--smol", "-e", code], { cwd: f.cwd,
    env: { ...f.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }, timeout, stdout: "pipe", stderr: "pipe",
    stdin: Buffer.from(JSON.stringify({ base: f.base, cwd: f.cwd, project: f.project })) });
  if (result.exitCode !== 0 || result.signalCode || result.stderr.length || result.stdout.length) throw Error("library drain failed");
}

interface KilledCall {
  exit: number | null;
  signal: string | null;
  bound: boolean;
  workerStopped: boolean;
  metric?: Metric;
}

export async function recoverDeadline(f: Fixture, event: "Stop" | "SessionEnd", recovery: Arm, killed?: KilledCall) {
  const end = performance.now() + 40_000, recoveryReaps: ReapProof[] = [], recoverySteps: RecoveryStep[] = [];
  let recoveryCalls = 0, hookSaved = 0, libraryDrain = false;
  let state: ReturnType<typeof deadlineInventory> | undefined;
  const { dispatchMs, intakeMs, stageEndMs } = hookProgress(killed?.metric);
  // The isolated fixture has just four tiny backlog files, so the capacity helper
  // cannot run. Entering hookWorker here follows a successful spool rename.
  // Dispatch without completed intake proves no stage, never the reason intake ended.
  const initial = {
    started: killed?.metric ? true : null, intakeComplete: dispatchMs === undefined ? null : intakeMs !== undefined,
    stageComplete: stageEndMs !== undefined || killed?.workerStopped ? true : dispatchMs === undefined ? null : false,
    workerStopped: killed?.workerStopped, exit: killed?.exit, signal: killed?.signal, bound: killed?.bound,
  };
  let publication: ReturnType<typeof deadlineInventory>["publication"] | undefined;
  let reason = "inventory";
  const fail = (code: string): never => { reason = code; throw Error(code); };
  const remaining = () => {
    const ms = Math.min(10_000, Math.floor(end - performance.now()));
    return ms > 0 ? ms : fail("recovery timeout");
  };
  const inspect = (before?: number) => {
    reason = "inventory";
    state = undefined;
    const snapshot = boundedSnapshot(f, event, recoveryCalls, remaining(), before);
    remaining();
    state = snapshot.state;
    if (snapshot.error) fail(snapshot.error);
    if (snapshot.proof) recoveryReaps.push(...snapshot.proof);
    publication ??= state.publication;
    if (state.missing) {
      if (state.missingSlots.includes(event)) {
        if (initial.stageComplete || publication !== "absent") fail("published capture disappeared");
        if (!recoveryCalls && initial.intakeComplete === false && state.inventory.spoolComplete)
          fail("the killed call never staged its capture");
        fail("missing capture (cause unclear)");
      }
      fail("missing capture");
    }
    if (state.duplicates) fail("duplicated capture");
    if (!state.complete) fail("incomplete inventory");
    return snapshot;
  };
  try {
    let snapshot = inspect();
    let current = snapshot.state;
    while (current.pending && recoveryCalls < 3) {
      const result = Bun.spawnSync([...recovery.argv, "PostToolUse"], { cwd: f.cwd, env: { ...f.env, ...recovery.env },
        stdin: Buffer.from(JSON.stringify(payload("PostToolUse", f.cwd, 99 + recoveryCalls))), stdout: "pipe", stderr: "pipe", timeout: remaining() });
      recoveryCalls++;
      if (result.exitCode !== 0 || result.signalCode || result.stderr.length || result.stdout.length) fail("unclean recovery exit");
      const previous = current;
      snapshot = inspect(snapshot.metricCount);
      current = snapshot.state;
      const { saved, pending, capturePending, acknowledged } = current;
      recoverySteps.push({ call: recoveryCalls, saved, pending, capturePending, acknowledged, deadline: snapshot.deadline });
      // A new acknowledgement must not hide another slot going backwards.
      if (previous.savedSlots.some(id => !current.savedSlots.includes(id)) ||
          previous.durableSlots.some(id => !current.durableSlots.includes(id))) fail("saved capture disappeared");
      if (current.durable === previous.durable && !snapshot.deadline)
        fail("no progress without recorded deadline");
      hookSaved += saved - previous.saved;
    }
    if (current.pending || current.segments) {
      libraryDrain = true;
      reason = "library drain failed";
      libraryReplay(f, remaining());
      current = inspect().state;
      const { saved, pending, capturePending, acknowledged } = current;
      recoverySteps.push({ call: "library", saved, pending, capturePending, acknowledged, deadline: false });
    }
    remaining();
    if (current.pending || current.segments || current.saved !== 5 + recoveryCalls || current.rows !== 6 + recoveryCalls ||
        !current.inventory.backlogOnce || current.inventory.stopRows !== 1 || !current.followups.every(n => n === 1)) fail("incomplete recovery");
    return { killedCall: { ...initial, publication }, recoveryCalls, recoveredRows: current.rows, recoveredBacklog: current.inventory.backlogRows, recovered: current.inventory,
      spoolAfterRecovery: current.pending, recoverySteps, hookSaved, libraryDrain,
      ...(libraryDrain ? { recoveryLimit: "Library replay proves durability. A later installed hook has not been shown to drain these captures." } : {}),
      ...(recoveryReaps.length ? { recoveryReaps } : {}) };
  } catch {
    console.error(JSON.stringify({ kind: "deadline-recovery-failure", event, killedCall: { ...initial, publication }, recoveryCalls, ...state, recoverySteps, libraryDrain, reason }));
    throw Error(`The deadline recovery calls must also save their own captures exactly once (${reason})`);
  }
}

export interface DeadlineObservation {
  arm: string; event: string; exit: number | null; hookExit: "exit" | "bound"; signal: string | null; wallMs: number;
  stopped: number[]; workerPattern: string; command?: string; selection: { polls: number; ambiguous: number };
  survivorsAfterExit: number; timing?: { killAtMs?: number; boundedWaitReturnAtMs?: number; workerExitObserved?: number };
  metric: Metric | undefined; spoolAfter: number; recoveryCalls: number; recoveredRows: number; recoveredBacklog: number;
  killedCall?: Awaited<ReturnType<typeof recoverDeadline>>["killedCall"];
  recoverySteps?: RecoveryStep[]; hookSaved?: number; libraryDrain?: boolean; recoveryLimit?: string;
  recovered: RecoveryInventory; spoolAfterRecovery: number; recoveryReaps?: ReapProof[];
}

/**
 * Stop the worker before it can drain, so the parent's own deadline kill, its 10 ms reap bound and the retained
 * capture are observed on this arm. The call still exits 0; the backlog must survive the kill and the next call drain it.
 * The reap is claimed from the metric's own clocks and recovery from a complete inventory, so neither rests on the
 * harness noticing a pid gone after the fact.
 */
export async function deadlineObservation(root: string, stage: Stage, armName: "compiled" | "jit", event: "Stop" | "SessionEnd" = "Stop"): Promise<DeadlineObservation> {
  const arm = stageArms(root, stage).find(candidate => candidate.name === armName)!;
  return observeDeadline(arm, workerPattern(arm, root), stageArms(root, stage)[0]!, event);
}

export async function observeDeadline(arm: Arm, pattern: string, recovery: Arm, event: "Stop" | "SessionEnd"): Promise<DeadlineObservation> {
  const children = await childLister(), f = hookFixture(), stopped: number[] = [];
  if (arm.env.HOME) f.env.HOME = arm.env.HOME;
  // A pid is signaled only while it still runs this arm's worker: the parent's kill may have retired it already, and the
  // system can hand the number to an unrelated process.
  const stillWorker = (pid: number): boolean => alive(pid) && namesWorker(pidCommand(pid), pattern);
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
    // The worker is this call's own direct child (it spawns before native metadata), so its pid is listed, never searched
    // for; identification still precedes the stop, on both platforms. A pre-exec clone carries the hook's argv, so it is
    // never a candidate: Linux lists a child from the instant of clone, and stopping that pid left the hook blocked in
    // vfork for seconds on Linux. Exactly one child names the worker; two at once is ambiguous, so nothing
    // is stopped and the poll is noted rather than one of them being picked by list order.
    const selection = { polls: 0, ambiguous: 0 };
    const until = performance.now() + 1500;
    let command: string | undefined;
    while (!stopped.length && performance.now() < until) {
      selection.polls++;
      const named = children(child.pid).flatMap(pid => {
        const found = pidCommand(pid);
        return namesWorker(found, pattern) ? [{ pid, command: found! }] : [];
      });
      if (named.length > 1) { selection.ambiguous++; await Bun.sleep(0.2); continue; }
      const [first] = named;
      if (first) { try { process.kill(first.pid, "SIGSTOP"); stopped.push(first.pid); command = first.command; } catch { /* exited first */ } }
      if (!stopped.length) await Bun.sleep(0.2);
    }
    // A hook the host bounds at 1 s that outlives this bound is recorded as not exiting: an unbounded await here once
    // cost a whole remote run when a stopped child held the hook in vfork.
    const outcome = await Promise.race([child.exited, Bun.sleep(DEADLINE_EXIT_BOUND_MS).then(() => "bound" as const)]);
    const exit = outcome === "bound" ? null : outcome, wallMs = performance.now() - started;
    if (outcome === "bound") { try { child.kill("SIGKILL"); } catch { /* already gone */ } }
    const survivorsAfterExit = await goneWithin(stopped, 200);
    for (const pid of stopped) if (stillWorker(pid)) { try { process.kill(pid, "SIGCONT"); } catch { /* exited between the checks */ } }
    const metric = readMetrics(f.base).slice(metricsBefore).filter(row => row.kind === "hook").at(-1);
    const spoolAfter = readHookSpoolStatus(f.base);
    const recovered = await recoverDeadline(f, event, recovery, {
      metric, exit, signal: signalName(child.signalCode), bound: outcome === "bound", workerStopped: stopped.length > 0,
    });
    const timing = reapTiming(metric);
    return { arm: arm.name, event, exit, hookExit: outcome === "bound" ? "bound" : "exit", signal: signalName(child.signalCode), wallMs, stopped,
      workerPattern: pattern, ...(command ? { command } : {}), selection, survivorsAfterExit, ...(timing ? { timing } : {}), metric,
      spoolAfter: spoolAfter.active.files + spoolAfter.reserve.files, ...recovered };
  } finally {
    // A worker the parent abandoned (or this harness stopped after the hook exited) must not be left suspended.
    for (const pid of stopped) if (stillWorker(pid)) { try { process.kill(pid, "SIGCONT"); process.kill(pid, "SIGKILL"); } catch { /* exited between the checks */ } }
    f.close();
  }
}

/** The receipt's plain statements, derived here so the numbers in prose come from the run. */
export function deadlineVerdict(observation: DeadlineObservation, { warnOnOuterWall = false, allowLateReap = false } = {}): { killed: boolean; stoppedWorker: boolean; reaped: boolean; reapMs?: number; deadlineRecorded: boolean; drainSkipped: boolean; captureRetained: boolean; captureRecovered: boolean; ok: boolean; notes: string[] } {
  const metric = observation.metric ?? {};
  const notes: string[] = [];
  if (observation.stopped.length === 0) notes.push("no worker was caught to stop, so this run exercised the ordinary path, not the deadline");
  if (observation.selection.ambiguous) notes.push(`${observation.selection.ambiguous} poll(s) found two children naming the worker at once, so none was stopped in them`);
  if (observation.hookExit === "bound") notes.push(`the hook did not exit within the harness bound of ${DEADLINE_EXIT_BOUND_MS} ms and was killed, so this run says nothing about the deadline`);
  const stoppedWorker = observation.stopped.length > 0 && (observation.command ?? "").includes(observation.workerPattern);
  if (observation.stopped.length > 0 && !stoppedWorker) notes.push(`the stopped pid is not the worker: ${observation.command ?? "no command line"}`);
  if (observation.survivorsAfterExit) notes.push(`${observation.survivorsAfterExit} stopped worker process(es) were still alive after the hook exited`);
  if (metric.abandonedChildren !== undefined) notes.push(`abandonedChildren=${String(metric.abandonedChildren)}`);
  if (metric.drainStartMs !== undefined) notes.push(`the worker reached its drain frame (drainStartMs=${String(metric.drainStartMs)}, drained=${String(metric.drained)}), so the stop landed inside the drain`);
  const { killAtMs, boundedWaitReturnAtMs, workerExitObserved } = observation.timing ?? {};
  const reapMs = killAtMs === undefined || boundedWaitReturnAtMs === undefined ? undefined : boundedWaitReturnAtMs - killAtMs;
  const onTime = killAtMs !== undefined && killAtMs >= 0 && killAtMs <= WORK_MS
    && typeof metric.wallMs === "number" && metric.wallMs >= 0 && metric.wallMs <= HANDLER_MS
    && Number.isFinite(observation.wallMs) && observation.wallMs >= 0 && (warnOnOuterWall || observation.wallMs <= R2_WALL_MAX_MS);
  if (!onTime) notes.push(`Check worker kill (${killAtMs} ms), handler (${metric.wallMs} ms) and outer wall (${observation.wallMs} ms) against ${WORK_MS}/${HANDLER_MS}/${R2_WALL_MAX_MS} ms.`);
  if (reapMs === undefined) notes.push("the hook metric records no kill or bounded-wait clock, so the bounded reap has no timing that names this run");
  else if (!(reapMs >= 0)) notes.push("the bounded wait must end after the kill");
  else if (reapMs > PRODUCT_REAP_BOUND_MS) notes.push(`the bounded wait returned ${reapMs} ms after the kill, past the product's ${PRODUCT_REAP_BOUND_MS} ms bound`);
  if (workerExitObserved !== 1) notes.push(`the worker's exit was not observed inside the bounded wait (workerExitObserved=${String(workerExitObserved)})`);
  const killed = observation.exit === 0 && observation.signal === null && observation.hookExit === "exit" && stoppedWorker;
  const reaped = observation.survivorsAfterExit === 0 && metric.abandonedChildren === undefined && reapMs !== undefined && reapMs >= 0 && reapMs <= PRODUCT_REAP_BOUND_MS && workerExitObserved === 1;
  const deadlineRecorded = metric.transcriptStopReason === "deadline" && metric.transcriptOffset === undefined;
  const drainSkipped = metric.drainSkipped === 1 && metric.captureDrops === undefined;
  const captureRetained = observation.spoolAfter > 0;
  const { spoolComplete, backlogRows, backlogOnce, stopRows } = observation.recovered;
  const captureRecovered = observation.spoolAfterRecovery === 0 && spoolComplete && backlogOnce && backlogRows === 4 && stopRows === 1;
  const lateReap = allowLateReap && observation.survivorsAfterExit === 0 && metric.abandonedChildren === 1 &&
    workerExitObserved === 0 && reapMs !== undefined && reapMs >= 0;
  if (!spoolComplete) notes.push("the spool inventory was incomplete after recovery, so the recovered counts are a lower bound");
  if (!backlogOnce) notes.push(`the four staged backlog excerpts did not each reach the capture once (${backlogRows} rows)`);
  if (stopRows !== 1) notes.push(`the killed call's own ${observation.event} row reached the capture ${stopRows} time(s), not once`);
  return { killed, stoppedWorker, reaped, ...(reapMs === undefined ? {} : { reapMs }), deadlineRecorded, drainSkipped, captureRetained, captureRecovered, ok: onTime && killed && (reaped || lateReap) && deadlineRecorded && drainSkipped && captureRetained && captureRecovered, notes };
}

export interface FlagProbeResult {
  kind: "flag-probe"; probe: string; question: string; tree: string; patches: number[]; flags: string[]; entry: string;
  build: { exit: number | null; signal: string | null; bytes?: number; refusal?: string };
  observed: Record<string, unknown>; verdict: "confirmed" | "refuted"; note: string;
}

/**
 * Which of the two stage patches a build flag could replace, and which of the build's own reads need no flag, measured
 * on copied trees. Each probe builds an entry and reads what it prints or records: nothing here is argued from the
 * source. Probe 2 launches one vanilla build of the real hook entry before and after the tree's package.json is edited,
 * because the release read resolves inside the build's snapshot and a version that follows the executable's directory
 * would show the edit. Probe 3 drives the real hook entry with both patches applied and points it at the compiled worker,
 * because the capture row a floor can refuse is written by the worker rather than the hook; the floor file is the only
 * difference between its calls, and the version that file names is the only difference between two of them.
 */
export async function flagProbe(root: string, dir: string, tree?: string): Promise<FlagProbeResult[]> {
  const rows: FlagProbeResult[] = [];
  copyTree(root, dir, tree);
  const version = packageVersion(dir);
  mkdirSync(join(dir, "probe"));
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "probe/exec-argv.ts"), `console.log(JSON.stringify({ execArgv: process.execArgv }));\n`);
  const compiled = (entry: string, outfile: string, flags: readonly string[]) => {
    const built = runCommand([process.execPath, "build", "--compile", "--aot", ...flags, "--outfile", outfile, entry], dir);
    return { file: outfile, exit: built.exit, signal: built.signal, bytes: existsSync(outfile) ? statSync(outfile).size : undefined,
      ...(built.exit === 0 ? {} : { refusal: excerpt(built.stderr || built.stdout) }) };
  };
  const launched = (build: { file: string; exit: number | null; signal: string | null; bytes?: number; refusal?: string }) => {
    const result = Bun.spawnSync([build.file], { cwd: dir, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
    let printed: Record<string, unknown> | undefined;
    try { printed = JSON.parse(result.stdout.toString().trim()) as Record<string, unknown>; } catch { printed = undefined; }
    return { build: { exit: build.exit, signal: build.signal, ...(build.bytes === undefined ? {} : { bytes: build.bytes }), ...(build.refusal ? { refusal: build.refusal } : {}) },
      run: { exit: result.exitCode, signal: signalName(result.signalCode), printed: printed ?? null, stderr: result.stderr.toString().trim().slice(-400) } };
  };

  const smolFlag = launched(compiled("probe/exec-argv.ts", join(dir, "dist/probe-exec-argv-smol"), ["--compile-exec-argv=--smol"]));
  const bare = launched(compiled("probe/exec-argv.ts", join(dir, "dist/probe-exec-argv-bare"), []));
  const execArgv = (run: typeof smolFlag) => Array.isArray(run.run.printed?.execArgv) ? run.run.printed!.execArgv as string[] : null;
  rows.push({ kind: "flag-probe", probe: "exec-argv", question: "does --compile-exec-argv put --smol into process.execArgv, the list bin/amem.js's re-exec guard reads?",
    tree: "stage copy, no patch", patches: [], flags: ["--compile-exec-argv=--smol"], entry: "probe/exec-argv.ts", build: smolFlag.build,
    observed: { withFlag: { build: smolFlag.build, run: { ...smolFlag.run, execArgv: execArgv(smolFlag) } }, withoutFlag: { build: bare.build, run: { ...bare.run, execArgv: execArgv(bare) } } },
    verdict: execArgv(smolFlag)?.includes("--smol") && !execArgv(bare)?.includes("--smol") ? "confirmed" : "refuted",
    note: "with the flag the guard is already satisfied and the binary keeps its own pid and stdio; without it execArgv is empty, so the guard would execve into a missing interpreter path" });

  const releaseDir = join(dir, "release");
  copyTree(root, releaseDir, tree);
  const builtFromRelease = (entry: string, outfile: string, cwd: string) => {
    const built = runCommand([process.execPath, "build", "--compile", "--aot", "--outfile", outfile, entry], cwd);
    return { file: outfile, exit: built.exit, signal: built.signal, bytes: existsSync(outfile) ? statSync(outfile).size : undefined,
      ...(built.exit === 0 ? {} : { refusal: excerpt(built.stderr || built.stdout) }) };
  };
  const printedVersion = (file: string) => {
    const run = Bun.spawnSync([file, "--version"], { cwd: dir, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
    const text = `${run.stdout.toString()}${run.stderr.toString()}`.trim();
    return { exit: run.exitCode, printed: /amem (\S+)/.exec(text)?.[1] ?? text.slice(0, 120) };
  };
  const releaseBuild = builtFromRelease("bin/amem.js", join(dir, "dist/probe-release"), releaseDir);
  const buildVersion = packageVersion(releaseDir);
  const readBeforeEdit = printedVersion(releaseBuild.file);
  // The executable's own directory has no package.json; the value below can only come from the build's snapshot.
  writeFileSync(join(releaseDir, "package.json"), `${JSON.stringify({ ...JSON.parse(readFileSync(join(releaseDir, "package.json"), "utf8")) as Record<string, unknown>, version: bumped(buildVersion) }, null, 2)}\n`);
  const readAfterEdit = printedVersion(releaseBuild.file);
  rows.push({ kind: "flag-probe", probe: "release-read", question: "does a vanilla compiled bin/amem.js read its own release without --asset package.json, i.e. from the build rather than from a file beside it?",
    tree: "second stage copy, no patch", patches: [], flags: [], entry: "bin/amem.js",
    build: { exit: releaseBuild.exit, signal: releaseBuild.signal, ...(releaseBuild.bytes === undefined ? {} : { bytes: releaseBuild.bytes }), ...(releaseBuild.refusal ? { refusal: releaseBuild.refusal } : {}) },
    observed: { buildVersion, onDiskAfterEdit: bumped(buildVersion), beforeEdit: readBeforeEdit, afterEdit: readAfterEdit },
    verdict: readBeforeEdit.printed === buildVersion && readAfterEdit.printed === buildVersion ? "confirmed" : "refuted",
    note: "one binary, two launches, and the only change between them is the package.json on disk: a build that read beside the executable would report the edited version, so reporting its own is what keeps every recorded format floor working" });

  for (const patch of stagePatches()) applyPatch(dir, patch);
  // The capture row is written by the worker, not by the hook: the parent only stages a spool file, so the release read a
  // floor can refuse is the one the worker makes when it opens the store. Both entries here carry the two stage patches
  // and no build flag, so the floor file is the only variable between the calls.
  const hook = compiled("bin/amem.js", join(dir, "dist/probe-hook"), []);
  const worker = compiled("src/session-brief-worker.ts", join(dir, "dist/probe-worker"), []);
  const floorCall = async (floor: string | undefined) => {
    const once = async (attempt: number) => {
      const f = hookFixture();
      try {
        await f.seed();
        if (floor !== undefined) writeFileSync(join(f.base, "formats.json"), `${JSON.stringify([{ surface: "capture", minReader: floor, since: "2026-12-19" }])}\n`);
        const before = readMetrics(f.base).length;
        const result = Bun.spawnSync([hook.file, "hook", "PreToolUse"], { cwd: f.cwd, env: { ...f.env, ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}), AMEM_HOOK_WORKER: JSON.stringify([worker.file]) },
          stdin: Buffer.from(JSON.stringify(payload("PreToolUse", f.cwd, 1))), stdout: "pipe", stderr: "pipe", timeout: 20_000 });
        const metric = readMetrics(f.base).slice(before).filter(row => row.kind === "hook").at(-1);
        const spool = readHookSpoolStatus(f.base);
        return { attempt, floor: floor ?? null, exit: result.exitCode, signal: signalName(result.signalCode), spoolAfter: spool.active.files + spool.reserve.files,
          drained: metric?.drained ?? null, drainSkipped: metric?.drainSkipped ?? null, captureDrops: metric?.captureDrops ?? null,
          stderr: result.stderr.toString().trim().slice(0, 200) };
      } finally { f.close(); }
    };
    // A freshly built pair's first calls can record no drain frame at all — two execs of 64-75 MB images with nothing in
    // the page cache — which says nothing about the floor; this diagnostic is outside both comparison series. A
    // measured call that records no drain is retaken, and only a call that reached the worker is read as the answer.
    let row = await once(1);
    for (let attempt = 2; row.drained === null && attempt <= 4; attempt++) row = await once(attempt);
    return row;
  };
  // One throwaway call first: it warms both binaries, so the measured rows start from the warm path.
  await floorCall(undefined);
  const atVersion = await floorCall(version), aboveVersion = await floorCall(bumped(version)), withoutFloor = await floorCall(undefined);
  const floorVerdict = (at: typeof atVersion, above: typeof aboveVersion, none: typeof withoutFloor) =>
    at.exit === 0 && none.drained === at.drained && at.drained === 1 && above.drained === 0 && above.spoolAfter === 1;
  rows.push({ kind: "flag-probe", probe: "release-floor", question: "does the compiled pair read the release a capture floor compares against, so a floor at that release drains and the next release up refuses?",
    tree: "stage copy, both patches", patches: [1, 2], flags: [], entry: "src/session-brief-worker.ts", build: { exit: worker.exit, signal: worker.signal, ...(worker.bytes === undefined ? {} : { bytes: worker.bytes }) },
    observed: { floorAtVersion: version, floorAboveVersion: bumped(version), hook: { build: { exit: hook.exit, signal: hook.signal, ...(hook.bytes === undefined ? {} : { bytes: hook.bytes }) } },
      workerAtVersion: atVersion, workerAboveVersion: aboveVersion, workerWithoutFloor: withoutFloor },
    verdict: floorVerdict(atVersion, aboveVersion, withoutFloor) ? "confirmed" : "refuted",
    note: "the floor file is the only difference between the three calls, and the version it names is the only difference between two of them, so this separates the release the compiled worker reads from every other patch; neither stage patch touches the release read, so this is that read unpatched" });

  // The same tree and the same three calls again, with --asset package.json added to both builds: the only difference is
  // the flag, so an unchanged answer says the flag is not needed for a floor rather than that a floor hides the read.
  const flaggedHook = compiled("bin/amem.js", join(dir, "dist/probe-hook-asset"), ["--asset", "package.json"]);
  const flaggedWorker = compiled("src/session-brief-worker.ts", join(dir, "dist/probe-worker-asset"), ["--asset", "package.json"]);
  const flaggedCall = async (floor: string | undefined) => {
    const once = async (attempt: number) => {
      const f = hookFixture();
      try {
        await f.seed();
        if (floor !== undefined) writeFileSync(join(f.base, "formats.json"), `${JSON.stringify([{ surface: "capture", minReader: floor, since: "2026-12-19" }])}\n`);
        const before = readMetrics(f.base).length;
        const result = Bun.spawnSync([flaggedHook.file, "hook", "PreToolUse"], { cwd: f.cwd, env: { ...f.env, ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}), AMEM_HOOK_WORKER: JSON.stringify([flaggedWorker.file]) },
          stdin: Buffer.from(JSON.stringify(payload("PreToolUse", f.cwd, 1))), stdout: "pipe", stderr: "pipe", timeout: 20_000 });
        const metric = readMetrics(f.base).slice(before).filter(row => row.kind === "hook").at(-1);
        const spool = readHookSpoolStatus(f.base);
        return { attempt, floor: floor ?? null, exit: result.exitCode, signal: signalName(result.signalCode), spoolAfter: spool.active.files + spool.reserve.files,
          drained: metric?.drained ?? null, drainSkipped: metric?.drainSkipped ?? null, captureDrops: metric?.captureDrops ?? null,
          stderr: result.stderr.toString().trim().slice(0, 200) };
      } finally { f.close(); }
    };
    let row = await once(1);
    for (let attempt = 2; row.drained === null && attempt <= 4; attempt++) row = await once(attempt);
    return row;
  };
  await flaggedCall(undefined);
  const flaggedAtVersion = await flaggedCall(version), flaggedAboveVersion = await flaggedCall(bumped(version)), flaggedWithoutFloor = await flaggedCall(undefined);
  const sameFloor = (a: typeof atVersion, b: typeof flaggedAtVersion) => a.exit === b.exit && a.drained === b.drained && a.drainSkipped === b.drainSkipped && a.spoolAfter === b.spoolAfter && a.captureDrops === b.captureDrops;
  rows.push({ kind: "flag-probe", probe: "asset-package-json", question: "does --asset package.json change what the compiled pair reads for a capture floor, on the same tree and the same calls without the flag?",
    tree: "stage copy, both patches", patches: [1, 2], flags: ["--asset", "package.json"], entry: "src/session-brief-worker.ts",
    build: { exit: flaggedWorker.exit, signal: flaggedWorker.signal, ...(flaggedWorker.bytes === undefined ? {} : { bytes: flaggedWorker.bytes }), ...(flaggedWorker.refusal ? { refusal: flaggedWorker.refusal } : {}) },
    observed: { hook: { build: { exit: flaggedHook.exit, signal: flaggedHook.signal, ...(flaggedHook.bytes === undefined ? {} : { bytes: flaggedHook.bytes }) } },
      workerAtVersion: flaggedAtVersion, workerAboveVersion: flaggedAboveVersion, workerWithoutFloor: flaggedWithoutFloor,
      withoutFlag: { workerAtVersion: atVersion, workerAboveVersion: aboveVersion, workerWithoutFloor: withoutFloor } },
    verdict: floorVerdict(flaggedAtVersion, flaggedAboveVersion, flaggedWithoutFloor) && sameFloor(atVersion, flaggedAtVersion) && sameFloor(aboveVersion, flaggedAboveVersion) && sameFloor(withoutFloor, flaggedWithoutFloor) ? "confirmed" : "refuted",
    note: "both builds carry the flag and every other build input is the patched tree probe 3 already used, so identical rows say the flag neither supplies the release nor is needed to read it" });
  return rows;
}

export function selfCheck(): void {
  for (const candidate of stagePatches()) {
    const patched = replaceOnce(candidate.file, `head\n${candidate.anchor}\ntail\n`, candidate.anchor, candidate.replacement);
    if (patched.includes(candidate.anchor) || patched === `head\n${candidate.anchor}\ntail\n`) throw new Error(`self-check: ${candidate.file} patch did not replace its anchor`);
  }
  if (stagePatches().length !== 2) throw new Error(`self-check: ${stagePatches().length} stage patches, not the two the receipt records`);
  if (bumped("0.63.0") !== "0.64.0" || bumped("1.9.7") !== "1.10.0" || bumped("0.63.0") === "0.63.0") throw new Error(`self-check: bumped() changed: ${bumped("0.63.0")}, ${bumped("1.9.7")}`);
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
  if (skipRecorded({ drainSkipped: 1 }) !== true || skipRecorded({ drainSkipped: 0 }) !== false || skipRecorded({}) !== false) throw new Error(`self-check: the numeric deadline skip counter is not read as a count`);
  const complete: CallResult = { arm: "jit", event: "PreToolUse", run: 0, exit: 0, signal: null, wallMs: 100,
    stdoutBytes: 0, home: [], ownRow: "exactly-one", rows: ["seed", "mine"], spoolAfter: 0, metric: "[]", outcome: "complete",
    transpilerFiles: 0, masked: { stdout: "", stderr: "" } };
  const seed = { event: "PostToolUse", excerpt: "p3 public capture fixture" };
  const captured = { event: "PreToolUse", excerpt: "echo 1 | aot 1" };
  deepStrictEqual(ownRowOf([captured], "PreToolUse", 1, "aot"), "exactly-one");
  deepStrictEqual(ownRowOf([captured, captured], "PreToolUse", 1, "aot"), "duplicate");
  deepStrictEqual(ownRowOf([seed], "PreToolUse", 1, "aot"), "mismatch");
  deepStrictEqual(ownRowOf([{ ...captured, excerpt: "echo 10 | aot 10" }], "PreToolUse", 1, "aot"), "mismatch");
  const equalPair = (r: CallResult) => compareCalls([r], [r]).equal;
  deepStrictEqual(equalPair(complete), true);
  for (const patch of [{ spoolAfter: 1 }, { rows: ["seed"] }, { ownRow: "duplicate" }, { ownRow: "mismatch" }, { exit: 1 }, { signal: "SIGTERM" }]) {
    deepStrictEqual(equalPair({ ...complete, ...patch }), false);
  }
  const session = { ...complete, event: "SessionStart", rows: ["seed"], spoolAfter: 1, ownRow: "none" };
  deepStrictEqual(equalPair(session), false);
  deepStrictEqual(equalPair({ ...session, masked: { stdout: JSON.stringify({ hookSpecificOutput: { additionalContext: workMarker } }), stderr: "" } }), true);
  deepStrictEqual(callOutcome({ ...complete, signal: "SIGTERM", wallMs: HARNESS_BOUND_MS }), "host-stall");
  const backlogRow = (index: number) => ({ event: "PostToolUse", excerpt: `aot backlog ${index}` });
  const clean = recoveryInventory([0, 1, 2, 3].map(backlogRow).concat([{ event: "Stop", excerpt: "e" }, { event: "PostToolUse", excerpt: "echo 99" }]), "Stop", true);
  if (!clean.spoolComplete || !clean.backlogOnce || clean.backlogRows !== 4 || clean.stopRows !== 1) throw new Error(`self-check: a complete recovery inventory was not read as complete: ${JSON.stringify(clean)}`);
  const doubled = recoveryInventory([0, 1, 1, 2, 3].map(backlogRow).concat([{ event: "Stop", excerpt: "e" }, { event: "Stop", excerpt: "e" }]), "Stop", false);
  if (doubled.backlogOnce || doubled.backlogRows !== 5 || doubled.stopRows !== 2) throw new Error(`self-check: a duplicated recovery inventory was read as complete: ${JSON.stringify(doubled)}`);
  const missing = recoveryInventory([0, 1, 2].map(backlogRow), "Stop", true);
  if (missing.backlogOnce || missing.backlogRows !== 3 || missing.stopRows !== 0) throw new Error(`self-check: a short recovery inventory was read as complete: ${JSON.stringify(missing)}`);
  const bounded: DeadlineObservation = { arm: "jit", event: "Stop", exit: 0, hookExit: "exit", signal: null, wallMs: 123, stopped: [1], workerPattern: "/w.ts",
    command: "bun /w.ts", selection: { polls: 1, ambiguous: 0 }, survivorsAfterExit: 0, timing: { killAtMs: 113, boundedWaitReturnAtMs: 113.4, workerExitObserved: 1 },
    metric: { wallMs: 115, transcriptStopReason: "deadline", drainSkipped: 1 }, spoolAfter: 5, recoveryCalls: 1, recoveredRows: 7, recoveredBacklog: 4,
    recovered: { spoolComplete: true, backlogRows: 4, backlogOnce: true, stopRows: 1 }, spoolAfterRecovery: 0 };
  if (deadlineVerdict(bounded).ok !== true) throw new Error(`self-check: a bounded reap and complete recovery did not pass: ${deadlineVerdict(bounded).notes.join("; ")}`);
  const slow = { ...bounded, wallMs: R2_WALL_MAX_MS + 1 };
  if (!deadlineVerdict(slow, { warnOnOuterWall: true }).ok ||
      deadlineVerdict({ ...slow, survivorsAfterExit: 1 }, { warnOnOuterWall: true }).ok)
    throw new Error("self-check: advisory outer wall must keep the worker-liveness gate");
  for (const broken of [
    { patch: { timing: { killAtMs: 116, boundedWaitReturnAtMs: 117, workerExitObserved: 1 } }, note: "a late kill" },
    { patch: { timing: { killAtMs: 113, boundedWaitReturnAtMs: 112, workerExitObserved: 1 } }, note: "a reversed interval" },
    { patch: { timing: { killAtMs: 113, boundedWaitReturnAtMs: 123.001, workerExitObserved: 1 } }, note: "rounding down an overrun" },
    { patch: { wallMs: R2_WALL_MAX_MS + 1 }, note: "an over-budget invocation" },
    { patch: { metric: { ...bounded.metric, wallMs: HANDLER_MS + 1 } }, note: "an over-budget handler" },
    { patch: { timing: { killAtMs: 113, boundedWaitReturnAtMs: 131 } }, note: "a bounded wait past the product's reap bound" },
    { patch: { timing: { killAtMs: 113, boundedWaitReturnAtMs: 113.4, workerExitObserved: 0 } }, note: "an unobserved worker exit" },
    { patch: { timing: undefined }, note: "no reap clocks at all" },
    { patch: { recovered: { spoolComplete: true, backlogRows: 5, backlogOnce: false, stopRows: 1 } }, note: "a duplicated backlog record" },
    { patch: { recovered: { spoolComplete: true, backlogRows: 4, backlogOnce: true, stopRows: 2 } }, note: "the killed call's own row twice" },
    { patch: { recovered: { spoolComplete: false, backlogRows: 4, backlogOnce: true, stopRows: 1 } }, note: "an incomplete spool inventory" },
  ] as { patch: Partial<DeadlineObservation>; note: string }[]) {
    if (deadlineVerdict({ ...bounded, ...broken.patch }).ok) throw new Error(`self-check: ${broken.note} still passed the deadline verdict`);
  }
  const scratch = mkdtempSync(join(tmpdir(), "amem-stage-check-"));
  try {
    const tree = join(scratch, "tree"), sentinel = join(scratch, "original");
    mkdirSync(tree);
    writeFileSync(sentinel, "intact");
    for (const target of [sentinel, scratch]) {
      const link = join(tree, "linked");
      symlinkSync(target, link);
      throws(() => checkStageTree(tree), /Unsafe stage entry/);
      rmSync(link);
    }
    deepStrictEqual(readFileSync(sentinel, "utf8"), "intact");
  } finally { rmSync(scratch, { recursive: true, force: true }); }
  const workerArgv = "bun --smol /stage/src/session-brief-worker.ts";
  if (!namesWorker(workerArgv, "/stage/src/session-brief-worker.ts")) throw new Error("self-check: the worker's own argv was not recognised");
  if (namesWorker("bun --smol /root/bin/amem.js hook Stop", "/stage/src/session-brief-worker.ts")) throw new Error("self-check: a pre-exec clone carrying the hook's argv was accepted as the worker");
  if (namesWorker(undefined, "/stage/src/session-brief-worker.ts")) throw new Error("self-check: a pid with no readable argv was accepted as the worker");
}

if (import.meta.main) {
  const usage = "use --root <package root>, --stage <new directory>, --tree <existing package tree to copy instead of git archive HEAD>, --flag-probe [--probe-stage <new directory>], --events <comma-separated subset of " + equivalenceEvents.join(",") + ">, --runs <positive integer> and --out <json file>";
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
  // The rows already emitted are the evidence for the checks that ran before a later stage fails: the unmodified-tree
  // checks sit under everything else, so the receipt is written whatever happens after the first row, and a run that
  // stopped leaves its failure beside the rows it did produce rather than no file at all.
  const write = () => { if (out) writeFileSync(out, `${JSON.stringify(records, null, 1)}\n`, { mode: 0o600 }); };
  try {
    selfCheck();
    validateStageAnchors(root);
    let tmpEntries: number | undefined; try { tmpEntries = readdirSync(tmpdir()).length; } catch { /* unknown */ }
    emit({ kind: "env", root, bun: Bun.version, platform: process.platform, arch: process.arch, tmpdir: tmpdir(), tmpdirEntries: tmpEntries ?? null });
    // AC1 is read on the package root as it stands, before any patch: a check of the stage would answer about the stage.
    for (const entry of ["bin/amem.js", "src/session-brief-worker.ts"]) emit({ kind: "aot-check", entryType: "package", ...reviewAot(root, entry) });
    // One resolution, against the invoking directory. The build runs with the stage as its cwd, so a relative --stage
    // would otherwise have a relative outfile resolved under it a second time (bench-stage/bench-stage/dist/...) while
    // every read after the build resolves against the invoker.
    const stage = buildStage(root, resolve(arg("--stage") ?? mkdtempSync(join(tmpdir(), "amem-aot-stage-"))), arg("--tree") ? resolve(arg("--tree")!) : undefined);
    const trimmed = (entry: StageEntry) => ({ ...entry, output: entry.output.split("\n").slice(0, 40).join("\n") });
    emit({ kind: "stage", dir: stage.dir, version: stage.version, hook: trimmed(stage.hook), worker: trimmed(stage.worker) });
    for (const entry of ["bin/amem.js", "src/session-brief-worker.ts"]) emit({ kind: "aot-check", entryType: "stage", ...reviewAot(stage.dir, entry) });
    if (process.argv.includes("--flag-probe")) {
      for (const row of await flagProbe(root, resolve(arg("--probe-stage") ?? mkdtempSync(join(tmpdir(), "amem-aot-probe-"))), arg("--tree") ? resolve(arg("--tree")!) : undefined)) emit(row);
    }
    const { warmups, calls, verdicts } = await equivalence(root, stage, events, runs);
    for (const call of warmups) emit({ kind: "equivalence-warmup", ...call });
    for (const call of calls) emit({ kind: "equivalence", ...call });
    for (const verdict of verdicts) emit({ kind: "equivalence-verdict", ...verdict });
    for (const armName of ["jit", "compiled"] as const) {
      const observation = await deadlineObservation(root, stage, armName);
      emit({ kind: "deadline", ...observation, metric: observation.metric, verdict: deadlineVerdict(observation) });
    }
  } catch (error) {
    emit({ kind: "failure", message: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    write();
  }
}
