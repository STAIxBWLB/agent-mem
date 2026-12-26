import { accessSync, chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, opendirSync, readFileSync, readSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readHookSpoolStatus } from "./hook-spool.ts";
import { CaptureStore, type CaptureRow } from "./memory/capture.ts";
import { openCaptureStoreIfPresent } from "./memory/capture-open.ts";
import { memoryHome } from "./memory/home.ts";
import { memoryGitSync, ownedUnwritableDirectory, processGroupLiveness, processLiveness, processSignature, realPath } from "./memory/platform.ts";
import { memoryProjectKey } from "./memory/project.ts";
import { fileStamp, fingerprint, hash, imageStamp, privateDir, protocol, readRuntime, resolveHookRuntime, runtimeDirectory, RuntimeError, runtimeError, smallFile, supportedRuntime, type RuntimeReceipt } from "./hook-runtime.ts";

const inventoryLimit = 64;

export interface HookRuntimeRetirementPreview {
  complete: boolean;
  inspected: number;
  counts: Record<"unknown-entry" | "unsafe-directory" | "receipt-unavailable" | "foreign-receipt" | "image-unverified" |
    "root-unavailable" | "references-unverified" | "changed-entry", number>;
  issues: Array<"home-unavailable" | "cache-unavailable" | "cache-changed" | "entry-limit">;
}

function isPhysicalDirectory(path: string): boolean {
  if (!isAbsolute(path) || resolve(path) !== path) return false;
  const components = path.split(sep).slice(1);
  if (components.length > inventoryLimit) return false;
  let current: string = sep;
  for (const component of components) {
    current = join(current, component);
    if (!lstatSync(current, { throwIfNoEntry: false })?.isDirectory()) return false;
  }
  return true;
}

function inspectRuntimeEntry(home: string, dir: string): keyof HookRuntimeRetirementPreview["counts"] {
  if (!privateDir(dir)) return "unsafe-directory";
  const before = fileStamp(lstatSync(dir, { bigint: true }));
  const receiptPath = join(dir, "active.json");
  let receipt: RuntimeReceipt | undefined, receiptStamp: string;
  try {
    receiptStamp = fileStamp(lstatSync(receiptPath, { bigint: true }));
    receipt = readRuntime(dir);
    if (fileStamp(lstatSync(receiptPath, { bigint: true })) !== receiptStamp) return "changed-entry";
  } catch { return "receipt-unavailable"; }
  if (!receipt || typeof receipt.root !== "string" || !isAbsolute(receipt.root) || runtimeDirectory(home, receipt.root) !== dir)
    return "foreign-receipt";
  try {
    if (imageStamp(join(dir, receipt.image)) !== receipt.stamp) return "image-unverified";
  } catch { return "image-unverified"; }
  let rootAvailable = false;
  try { rootAvailable = isPhysicalDirectory(receipt.root); }
  catch { /* An unreadable or offline root is unresolved. */ }
  if (fileStamp(lstatSync(dir, { bigint: true })) !== before ||
      fileStamp(lstatSync(receiptPath, { bigint: true })) !== receiptStamp) return "changed-entry";
  // Receipt owners are setup hints. Older launchers and plugin references can exist outside the receipt.
  return rootAvailable ? "references-unverified" : "root-unavailable";
}

function scanRuntimeCache(home: string, visit: (dir: string) => void) {
  const scan: Pick<HookRuntimeRetirementPreview, "inspected" | "issues"> & { cacheStamp?: string } = { inspected: 0, issues: [] };
  try {
    if (!isPhysicalDirectory(home) || !ownedUnwritableDirectory(home)) {
      scan.issues.push("home-unavailable");
      return scan;
    }
  } catch {
    scan.issues.push("home-unavailable");
    return scan;
  }
  const cache = join(home, ".amem-hooks");
  try {
    const start = lstatSync(cache, { bigint: true, throwIfNoEntry: false });
    if (!start) return scan;
    if (!privateDir(cache)) {
      scan.issues.push("cache-unavailable");
      return scan;
    }
    const stamp = fileStamp(start);
    scan.cacheStamp = stamp;
    const cacheUnchanged = () => {
      const current = lstatSync(cache, { bigint: true, throwIfNoEntry: false });
      return current && fileStamp(current) === stamp;
    };
    const reader = opendirSync(cache, { bufferSize: 1 });
    try {
      while (scan.inspected < inventoryLimit) {
        if (!cacheUnchanged()) break;
        const entry = reader.readSync();
        if (!entry) break;
        scan.inspected++;
        visit(join(cache, entry.name));
      }
      if (scan.inspected === inventoryLimit && cacheUnchanged() && reader.readSync()) scan.issues.push("entry-limit");
    } finally { reader.closeSync(); }
    if (!cacheUnchanged()) scan.issues.push("cache-changed");
  } catch {
    scan.issues.push("cache-unavailable");
  }
  return scan;
}

export function previewHookRuntimeRetirement(home: string): HookRuntimeRetirementPreview {
  const counts: HookRuntimeRetirementPreview["counts"] = {
    "unknown-entry": 0, "unsafe-directory": 0, "receipt-unavailable": 0, "foreign-receipt": 0,
    "image-unverified": 0, "root-unavailable": 0, "references-unverified": 0, "changed-entry": 0,
  };
  const scan = scanRuntimeCache(home, dir => {
    if (!cacheEntryName(dir)) { counts["unknown-entry"]++; return; }
    try { counts[inspectRuntimeEntry(home, dir)]++; }
    catch { counts["changed-entry"]++; }
  });
  return { inspected: scan.inspected, issues: scan.issues, counts, complete: scan.issues.length === 0 && scan.inspected === 0 };
}

type Lock = <T>(dir: string, run: () => T) => T;
type RetirementReason = "root-removed" | "runtime-mismatch";
type RetirementEntry = {
  state: RetirementReason | "active" | "manual";
  key: string;
  evidence?: string[];
  pair?: { dir: string; root: string; image: string; receiptStamp: string; imageStamp: string; sha256: string; bytes: number };
};
export interface HookRuntimeRetirementPlan {
  complete: boolean;
  inspected: number;
  issues: HookRuntimeRetirementPreview["issues"];
  counts: Record<RetirementEntry["state"], number>;
  bytes: number;
  fingerprint: string | null;
}
type HookRuntimeRetirementResult = { status: "retired" | "unchanged" | "refused" | "partial"; removed: number; bytes: number };

const cacheEntryName = (dir: string) => /^[a-f0-9]{64}$/.test(dir.slice(dir.lastIndexOf(sep) + 1));
const dirIdentity = (dir: string) => {
  const s = lstatSync(dir, { bigint: true });
  return `${s.dev}:${s.ino}:${s.mode}:${s.uid}`;
};

const versionTag = /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?$/;

function retirementEntry(home: string, dir: string): RetirementEntry {
  const key = dir.slice(dir.lastIndexOf(sep) + 1);
  const manual: RetirementEntry = { key, state: "manual" };
  try {
    if (!cacheEntryName(dir) || !privateDir(dir) || !supportedRuntime()) return manual;
    const identity = dirIdentity(dir);
    const receiptPath = join(dir, "active.json");
    const receiptStamp = fileStamp(lstatSync(receiptPath, { bigint: true }));
    const receipt = readRuntime(dir);
    if (!receipt || typeof receipt.root !== "string" || !isAbsolute(receipt.root)
      || resolve(receipt.root) !== receipt.root || runtimeDirectory(home, receipt.root) !== dir
      || typeof receipt.version !== "string" || !versionTag.test(receipt.version)
      || typeof receipt.bun !== "string" || !versionTag.test(receipt.bun)
      || typeof receipt.platform !== "string" || !/^[a-z]+-[a-z0-9]+$/.test(receipt.platform) || typeof receipt.fingerprint !== "string"
      || !/^[a-f0-9]{64}$/.test(receipt.fingerprint)) return manual;
    const cache = dirname(dir);
    if (receipt.root === cache || receipt.root.startsWith(cache + sep) || cache.startsWith(receipt.root + sep)) return manual;
    const image = join(dir, receipt.image);
    const stamp = imageStamp(image);
    if (stamp !== receipt.stamp) return manual;

    const parent = dirname(receipt.root);
    if (!isPhysicalDirectory(parent)) return manual;
    accessSync(parent, constants.R_OK | constants.X_OK);
    const parentIdentity = dirIdentity(parent);
    let root = lstatSync(receipt.root, { bigint: true, throwIfNoEntry: false });
    let state: RetirementEntry["state"] = "root-removed";
    const evidence = [identity, receiptStamp, stamp, parentIdentity];
    if (root) {
      if (!root.isDirectory()) return manual;
      accessSync(receipt.root, constants.R_OK | constants.X_OK);
      const rootStamp = fileStamp(root);
      const packagePath = join(receipt.root, "package.json");
      const packageStamp = fileStamp(lstatSync(packagePath, { bigint: true }));
      const pkg: unknown = JSON.parse(smallFile(packagePath));
      if (!pkg || typeof pkg !== "object" || !("name" in pkg) || pkg.name !== "@staix/agent-mem"
        || !("version" in pkg) || typeof pkg.version !== "string" || !versionTag.test(pkg.version)) return manual;
      // The resolver collapses I/O failures into undefined. Only a verified mismatch of
      // readable inputs is evidence here. Reject linked ancestors before hashing stamps.
      for (const name of receipt.inputs) {
        if (typeof name !== "string" || !/^(?:src|bin)(?:\/[\w.-]+)*$|^package\.json$/.test(name)
          || name.includes("..") || !isPhysicalDirectory(dirname(join(receipt.root, name)))) return manual;
        accessSync(join(receipt.root, name), constants.R_OK);
      }
      const current = fingerprint(receipt.root, receipt.inputs);
      root = lstatSync(receipt.root, { bigint: true });
      if (fileStamp(root) !== rootStamp || fileStamp(lstatSync(packagePath, { bigint: true })) !== packageStamp) return manual;
      state = receipt.version === pkg.version && receipt.bun === Bun.version
        && receipt.platform === process.platform + "-" + process.arch && receipt.fingerprint === current
        ? "active" : "runtime-mismatch";
      evidence.push(rootStamp, packageStamp, current);
    }
    if (!isPhysicalDirectory(parent) || dirIdentity(parent) !== parentIdentity
      || !root && lstatSync(receipt.root, { throwIfNoEntry: false })
      || dirIdentity(dir) !== identity || fileStamp(lstatSync(receiptPath, { bigint: true })) !== receiptStamp
      || imageStamp(image) !== stamp) return manual;
    return { key, state, evidence, pair: { dir, root: receipt.root, image, receiptStamp, imageStamp: stamp,
      sha256: receipt.sha256, bytes: lstatSync(image).size } };
  } catch { return manual; }
}

function retirementSnapshot(home: string) {
  const entries: RetirementEntry[] = [];
  const scan = scanRuntimeCache(home, dir => entries.push(retirementEntry(home, dir)));
  entries.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const counts = { active: 0, manual: 0, "root-removed": 0, "runtime-mismatch": 0 };
  for (const { state } of entries) counts[state]++;
  const candidate = entries.find(entry => entry.state === "root-removed" || entry.state === "runtime-mismatch");
  const complete = scan.issues.length === 0;
  const plan: HookRuntimeRetirementPlan = {
    inspected: scan.inspected, issues: scan.issues, complete, counts,
    bytes: complete ? candidate?.pair?.bytes ?? 0 : 0,
    fingerprint: complete ? hash(JSON.stringify([home, scan.cacheStamp, entries.map(({ key, state, evidence, pair }) =>
      [key, state, evidence, pair?.sha256])])) : null,
  };
  return { plan, pair: candidate?.pair };
}

export function planHookRuntimeRetirement(home: string): HookRuntimeRetirementPlan {
  return retirementSnapshot(home).plan;
}

function verifiedRetirementImage(pair: NonNullable<RetirementEntry["pair"]>): boolean {
  const fd = openSync(pair.image, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const start = fstatSync(fd, { bigint: true });
    if (fileStamp(start) !== pair.imageStamp || !start.isFile() || start.nlink !== 1n) return false;
    // ponytail: qualify at most 128 MiB per apply. If supported images outgrow
    // this ceiling, revise the retirement budget before accepting larger images.
    if (start.size > 128n * 1024n * 1024n) return false;
    const bytes = Buffer.alloc(64 * 1024), sha = createHash("sha256");
    let remaining = Number(start.size);
    while (remaining > 0) {
      const count = readSync(fd, bytes, 0, Math.min(bytes.length, remaining), null);
      if (!count) return false;
      sha.update(bytes.subarray(0, count));
      remaining -= count;
    }
    return sha.digest("hex") === pair.sha256 && fileStamp(fstatSync(fd, { bigint: true })) === pair.imageStamp;
  } finally { closeSync(fd); }
}

export function applyHookRuntimeRetirement(home: string, fingerprint: string, lock: Lock,
  inUse: (image: string, root: string) => boolean): HookRuntimeRetirementResult {
  let status: HookRuntimeRetirementResult["status"] = "refused";
  let removed = 0, bytes = 0;
  try {
    const before = retirementSnapshot(home);
    if (before.plan.fingerprint !== fingerprint) return { status, removed, bytes };
    if (!before.pair) return { status: "unchanged", removed, bytes };
    const pair = before.pair;
    if (!privateDir(dirname(pair.dir)) || !privateDir(pair.dir)) return { status, removed, bytes };
    lock(pair.dir, () => {
      if (!privateDir(dirname(pair.dir)) || !privateDir(pair.dir) || !verifiedRetirementImage(pair)) return;
      const after = retirementSnapshot(home);
      if (after.plan.fingerprint !== fingerprint || after.pair?.dir !== pair.dir || inUse(pair.image, pair.root)) return;
      const receipt = join(pair.dir, "active.json");
      const stat = lstatSync(receipt, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o077n)
        || fileStamp(stat) !== pair.receiptStamp || imageStamp(pair.image) !== pair.imageStamp) return;
      unlinkSync(receipt);
      status = "partial";
      if (imageStamp(pair.image) !== pair.imageStamp) return;
      unlinkSync(pair.image);
      removed = 1;
      bytes = pair.bytes;
      status = "retired";
    });
  } catch { /* Return a path-free refusal or partial receipt and preserve other files. */ }
  return { status, removed, bytes };
}

const runtimePreview = "Build and verify a local hook executable (about 65-95 MB plus staging space). Keep the Bun source hook if preparation fails.";
// Only constant causes and remedies may reach setup output. Native errors can contain private paths.
type RuntimeStatus = "build" | "reuse" | "active" | "retired" | "absent" | "source" | "unavailable" | "unchanged";
const result = (status: RuntimeStatus, message: string) => ({ status, message });
const unavailable = (why: string) => result("unavailable", "Compiled hook unavailable. " + why);
// Only fixture state and fixed categories may reach the setup report, never metric values or native errors.
export class QualificationMetricError extends RuntimeError {
  constructor(readonly seeded: boolean, readonly category: "missing" | "unreadable" | "invalid" | "parent" | "fallback" | "wrong runtime" | "capture drop" | "abandoned worker") {
    super("hook qualification metric");
  }
}

function failure(error: unknown, stage: string) {
  if (!(error instanceof RuntimeError)) return unavailable(stage);
  if (error instanceof QualificationMetricError)
    return unavailable("The first capture metric did not confirm a compiled pair with no dropped captures or abandoned workers. Check the local Bun install and storage latency."
      + " Qualification (" + (error.seeded ? "seeded" : "fresh") + "): " + error.category + ".");
  switch (error.reason) {
    case "unsafe runtime directory": return unavailable("Check that the hook cache is an owner-only directory without symlinks.");
    case "runtime input limit": return unavailable("This install exceeds 512 build inputs. Use a clean package or the Bun source hook.");
    case "unknown install": case "linked runtime input": case "invalid runtime input":
      return unavailable("Check the installed package for missing or linked inputs.");
    case "native build": return unavailable("Local compilation failed. Check Bun, free space and cache permissions.");
    case "fixture init": return unavailable("The test project could not be initialized. Check Git on PATH.");
    case "hook qualification process":
      return unavailable("The first capture process did not exit cleanly with empty output. Check local executable permissions and Bun.");
    case "hook qualification spool":
      return unavailable("The first capture spool could not be verified empty after recovery. Check local storage permissions and latency.");
    case "hook verification":
      return unavailable("First capture verification failed: expected rows did not each appear once. Check local storage permissions and latency.");
    default: return unavailable("Check the installation and private cache for unsafe or changed files.");
  }
}
const token = () => randomUUID().replaceAll("-", "");

function ensurePrivate(dir: string, preview: boolean): void {
  if (!lstatSync(dir, { throwIfNoEntry: false })) {
    if (preview) return;
    mkdirSync(dir, { mode: 0o700 });
  }
  if (!privateDir(dir)) throw runtimeError("unsafe runtime directory");
}

const QUALIFY_TIMEOUT_MS = 5000;

export interface ReapProof { pid: number; signature: string; groupKill: true }

export function reapProof(metric: Record<string, unknown> | undefined): ReapProof[] | undefined {
  const evidence: unknown = metric?.workerReapEvidence;
  if (!Array.isArray(evidence) || !evidence.length || evidence.length !== metric?.abandonedChildren) return;
  if (!evidence.every(item => item && Number.isSafeInteger(item.pid) && item.pid > 0 &&
      typeof item.signature === "string" && /^[a-f0-9]{64}$/.test(item.signature) && item.groupKill === true)) return;
  if (new Set(evidence.map(item => item.pid)).size !== evidence.length) return;
  return evidence;
}

export const QUALIFICATION_EXIT_LIMIT_MS = 200;
type CaptureState = "stored" | "pending" | "missing" | "unknown";
const qualificationRow = (row: CaptureRow) =>
  row.agent === "claude" && row.event === "PreToolUse" && row.excerpt === "echo 0\naot 0";

// A missing database is normal in the fresh fixture. Check its sole native
// publication too, without replaying it or opening a missing store for write.
function qualificationCapture(base: string, cwd: string, project: string): CaptureState {
  // A worker can finish draining between the two reads. Check the store last.
  const { kinds } = readHookSpoolStatus(base);
  const store = openCaptureStoreIfPresent({ memoryDir: base, cwd, project, readOnly: true, busyTimeoutMs: 0 });
  try {
    const rows = store?.readPage({ project, limit: 3 }).rows ?? [];
    if (rows.some(qualificationRow)) return "stored";
  } finally { store?.close(); }
  if (!kinds.complete || kinds.summaries || kinds.native > 1) return "unknown";
  return kinds.native ? "pending" : "missing";
}

// Measure detection from hook return. Require the detached group to disappear
// too. A changed signature can mean PID reuse, so never infer exit from it.
function qualificationExit({ pid, signature }: ReapProof, returnedAt: number): number | "not-exited" | "unknown" {
  const deadline = returnedAt + QUALIFICATION_EXIT_LIMIT_MS;
  let checked = false;
  while (performance.now() < deadline) {
    const live = processLiveness(pid), group = processGroupLiveness(pid);
    const now = performance.now();
    if (live === "gone" && group === "gone" && now <= deadline) return Math.ceil(now - returnedAt);
    if (live !== "live" || group !== "live") return "unknown";
    if (!checked) {
      const current = processSignature(pid);
      if (current && current !== signature) return "unknown";
      checked = true;
    }
    Bun.sleepSync(Math.max(0, Math.min(5, deadline - performance.now())));
  }
  // Signal zero also succeeds for zombies. Require positive evidence of
  // the same non-zombie process still running at the observation limit.
  // Allow a slow ps to finish without extending the exit observation window.
  const state = Bun.spawnSync(["/bin/ps", "-p", String(pid), "-o", "stat="],
    { stdin: "ignore", stderr: "ignore", stdout: "pipe", timeout: 1000 });
  return state.exitCode === 0 && /^[RSDITWU]/.test(state.stdout.toString().trim()) &&
    processSignature(pid) === signature && processGroupLiveness(pid) === "live" ? "not-exited" : "unknown";
}

export function observeQualificationWorker(metric: Record<string, unknown>, returnedAt: number, readCapture: () => CaptureState) {
  const evidence = metric.workerReapEvidence;
  const raw = Array.isArray(evidence) && evidence.length === 1 ? evidence[0]?.pid : undefined;
  const pid: number | null = Number.isSafeInteger(raw) && raw > 0 && raw <= 2147483647 ? raw : null;
  const worker = reapProof(metric)?.[0], limitMs = QUALIFICATION_EXIT_LIMIT_MS;
  let observed: ReturnType<typeof qualificationExit> = "unknown";
  if (worker && pid !== null) try { observed = qualificationExit(worker, returnedAt); }
  catch { /* Keep the capture observation even when the process cannot be checked. */ }
  let capture: CaptureState = "unknown";
  try { capture = readCapture(); } catch { /* An unreadable fixture is never a missing row. */ }
  return { pid, exit: typeof observed === "number" ? "exited" : observed,
    observedAfterHookReturnMs: typeof observed === "number" ? observed : null, limitMs, capture };
}

function qualificationPending(base: string): number {
  try {
    const spool = readHookSpoolStatus(base);
    if (spool.complete) return spool.active.files + spool.reserve.files;
  } catch { /* Only the fixed failure reason may leave the fixture. */ }
  throw runtimeError("hook qualification spool");
}

// The receipt binds HOME as part of its scope. Keep setup's HOME untouched and
// drain inside a child that uses the same isolated environment as the hook.
function drainQualification(base: string, cwd: string, project: string, env: NodeJS.ProcessEnv, timeout: number): void {
  if (timeout <= 0) throw runtimeError("hook qualification spool");
  const output = Bun.spawnSync([process.execPath, "--no-install", "--smol", "--eval", `
    import { drainHookCaptures } from ${JSON.stringify(fileURLToPath(new URL("./hook-spool.ts", import.meta.url)))};
    import { CaptureStore } from ${JSON.stringify(fileURLToPath(new URL("./memory/capture.ts", import.meta.url)))};
    const [base, project] = process.argv.slice(1);
    const cwd = process.cwd(), store = new CaptureStore({ memoryDir: base, cwd, project, busyTimeoutMs: 0 });
    try {
      const drained = await drainHookCaptures({ base, project, cwd }, (input, _receipt, options) => store.append(input, options));
      if (drained.captured.length !== 1 || drained.blocked !== 0) process.exitCode = 1;
    } finally { store.close(); }
  `, base, project], { cwd, env, timeout, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  if (output.exitCode !== 0 || output.signalCode) throw runtimeError("hook qualification spool");
}

// The seeded case must preserve its seed. The empty home must also create its
// own capture database. Each case has one hook invocation.
function qualify(image: string, scratch: string, env: NodeJS.ProcessEnv, seeded: boolean, diagnosticAttempt?: number): void {
  const cwd = join(scratch, seeded ? "project" : "empty"), base = join(scratch, seeded ? "memory" : "fresh");
  mkdirSync(cwd);
  if (memoryGitSync(["init", "-q", "--template=", cwd], { env, cwd, timeout: 3000 }).status !== 0) throw runtimeError("fixture init");
  const project = memoryProjectKey(cwd, { repositoryIsolation: true });
  if (seeded) {
    const store = new CaptureStore({ memoryDir: base, cwd, project });
    try { store.append({ project, agent: "fixture", event: "PostToolUse", excerpt: "p3 public capture fixture" }); }
    finally { store.close(); }
  }
  // Only the installed check opts in. The hook's asynchronous signature
  // lookup after worker spawn can affect timing even on a successful run.
  const event = "PreToolUse", hookEnv = { ...env, AMEM_HOME: base, CLAUDECODE: "1",
    ...(diagnosticAttempt ? { AMEM_REAP_DIAGNOSTIC: "1" } : {}) };
  const deadline = performance.now() + QUALIFY_TIMEOUT_MS;
  const r = Bun.spawnSync([image, "hook", event], {
    cwd, env: hookEnv, timeout: QUALIFY_TIMEOUT_MS, stdout: "pipe", stderr: "pipe",
    stdin: Buffer.from(JSON.stringify({ session_id: "aot-PreToolUse-0", hook_event_name: event, source: "startup", cwd,
      prompt: "aot 0", tool_name: "Bash", tool_input: { command: "echo 0" }, tool_response: { stdout: "ok" } })),
  });
  const returnedAt = diagnosticAttempt ? performance.now() : 0;
  if (r.exitCode !== 0 || r.signalCode || r.stdout.length || r.stderr.length) throw runtimeError("hook qualification process");
  let line: string;
  try { line = readFileSync(join(base, "metrics.jsonl"), "utf8").trim().split("\n").at(-1)!; }
  catch (error) { throw new QualificationMetricError(seeded, (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable"); }
  let metric;
  try { metric = JSON.parse(line); }
  catch { throw new QualificationMetricError(seeded, "invalid"); }
  if (metric?.hookRuntime !== "pair")
    throw new QualificationMetricError(seeded, metric?.hookRuntime === "parent" ? "parent" : metric?.hookRuntime === "fallback" ? "fallback" : "wrong runtime");
  if ((metric.captureDrops ?? 0) !== 0) throw new QualificationMetricError(seeded, "capture drop");
  if ((metric.abandonedChildren ?? 0) !== 0) {
    if (diagnosticAttempt) try {
      const observation = observeQualificationWorker(metric, returnedAt, () => qualificationCapture(base, cwd, project));
      console.error(JSON.stringify({ kind: "qualification-worker", attempt: diagnosticAttempt, fixture: seeded ? "seeded" : "fresh", ...observation }));
    } catch { /* A diagnostic failure cannot change the verdict. */ }
    throw new QualificationMetricError(seeded, "abandoned worker");
  }
  const pending = qualificationPending(base);
  if (pending > 1) throw runtimeError("hook qualification spool");
  if (pending === 1) drainQualification(base, cwd, project, hookEnv, Math.floor(deadline - performance.now()));
  if (qualificationPending(base) !== 0) throw runtimeError("hook qualification spool");
  try {
    const check = new CaptureStore({ memoryDir: base, cwd, project, readOnly: true });
    try {
      const expected = seeded ? 2 : 1;
      const rows = check.readPage({ project, limit: 3 }).rows;
      if (rows.length !== expected || check.stats().rows !== expected ||
          seeded && !rows.some(row => row.agent === "fixture" && row.event === "PostToolUse" && row.excerpt === "p3 public capture fixture") ||
          !rows.some(qualificationRow))
        throw runtimeError("hook verification");
    } finally { check.close(); }
  } catch { throw runtimeError("hook verification"); }
}

/** One verification case. A parameter only so tests can make one fail; setup always uses the default. */
export type QualifyAttempt = typeof qualify;
// #1146 Decision 2. Fixed texts: a retry stays visible without any content.
const RETRY_PASSED = " The first verification left an abandoned worker, so setup verified the same build once more.";
const RETRY_REFUSED = " Setup had already retried once after an abandoned worker.";

function build(dir: string, root: string, owners: string[], attempt: QualifyAttempt, onRetry: () => void): RuntimeReceipt {
  const inputs = ["bin", "bin/amem.js", "package.json", "src",
    ...readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" }).sort().map(name => "src/" + name)];
  if (inputs.length > 512) throw runtimeError("runtime input limit");
  const before = fingerprint(root, inputs);
  const pkg = JSON.parse(smallFile(join(root, "package.json")));
  if (pkg.name !== "@staix/agent-mem" || typeof pkg.version !== "string") throw runtimeError("unknown install");
  const scratch = mkdtempSync(join(dir, "build-")), scratches = [scratch], image = "hook-" + token(), file = join(dir, image);
  const isolated = (home: string) => ({ HOME: home, PATH: process.env.PATH, TMPDIR: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
  const verify = (home: string) => {
    const diagnosticAttempt = process.env.AMEM_QUALIFICATION_DIAGNOSTIC === "1" ? scratches.length : undefined;
    try { for (const seeded of [true, false]) attempt(file, home, isolated(home), seeded, diagnosticAttempt); }
    catch (error) { throw error instanceof RuntimeError ? error : runtimeError("hook qualification process"); }
  };
  try {
    const env = isolated(scratch);
    const bun = realPath(process.execPath);
    const source = [bun, "--smol", join(root, "src/session-brief-worker.ts")];
    const compile = Bun.spawnSync([bun, "--no-install", "build", "--compile", "--aot", "--minify-whitespace", "--compile-executable-path=" + bun,
      "--define", "AMEM_JIT_WORKER=" + JSON.stringify(source), "--outfile", file, "src/hook-entry.ts"],
      { cwd: root, env, stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 120000 });
    if (compile.exitCode !== 0 || compile.signalCode) throw runtimeError("native build");
    chmodSync(file, 0o700);
    const stamp = imageStamp(file), sha256 = hash(readFileSync(file));
    try { verify(scratch); }
    catch (error) {
      // Only this reason, and only once. The second attempt repeats both cases in its own directory and shares just the image.
      if (!(error instanceof QualificationMetricError) || error.category !== "abandoned worker") throw error;
      const second = mkdtempSync(join(dir, "build-")); scratches.push(second);
      onRetry(); // only now does a second attempt really run
      verify(second);
    }
    if (imageStamp(file) !== stamp || before !== fingerprint(root, inputs)) throw runtimeError("runtime changed during build");
    return { protocol, version: pkg.version, root, platform: process.platform + "-" + process.arch, bun: Bun.version,
      inputs, fingerprint: before, image, stamp, sha256, owners };
  } catch (error) { rmSync(file, { force: true }); throw error; }
  finally {
    // An abandoned worker can still write here. One directory that cannot be removed must not keep the other or replace the result.
    for (const home of scratches) try { rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch { /* left for the cache report */ }
  }
}

function retire(dir: string, record: RuntimeReceipt): void {
  const image = join(dir, record.image);
  try { if (imageStamp(image) === record.stamp && hash(readFileSync(image)) === record.sha256) unlinkSync(image); }
  catch { /* Preserve unknown or altered files. */ }
}

/** Never compile a foreign --root. Setup may register it, but only that install can build its own code. */
export function prepareHookRuntime(targets: string[], mode: "preview" | "apply" | "undo", lock: Lock, attempt: QualifyAttempt = qualify) {
  if (!supportedRuntime()) return result("source", "This platform uses the Bun source hook.");
  const preview = mode === "preview", undo = mode === "undo";
  let stage = "Check HOME and write access to the private hook cache.", retried = false;
  try {
    if (!process.env.HOME || !isAbsolute(process.env.HOME)) return unavailable("Set HOME to an absolute path.");
    const home = realPath(process.env.HOME), root = realPath(dirname(import.meta.dir));
    const cache = join(home, ".amem-hooks"), dir = runtimeDirectory(home, root);
    const memory = memoryHome();
    if (!ownedUnwritableDirectory(home)) return unavailable("Check HOME ownership and remove group or other write access.");
    if ([root, memory].some(base => cache === base || cache.startsWith(base + sep) || base.startsWith(cache + sep)))
      return unavailable("Keep the package and memory home separate from the hook cache.");
    const active = join(dir, "active.json");
    if (undo && !lstatSync(active, { throwIfNoEntry: false })) return result("absent", "No compiled hook is registered.");
    ensurePrivate(cache, preview);
    ensurePrivate(dir, preview);
    const inspect = () => {
      stage = "Check the private hook receipt and its permissions.";
      const old = lstatSync(active, { throwIfNoEntry: false }) ? readRuntime(dir, !undo) : undefined;
      if (undo && !old) return result("absent", "No compiled hook is registered.");
      if (old && old.root !== root) return unavailable("The receipt belongs to another installation. Check the install root.");
      const reusable = old && !undo && resolveHookRuntime(root, home) && hash(readFileSync(join(dir, old.image))) === old.sha256;
      if (preview) return reusable ? result("reuse", "Reuse the verified compiled hook for this installation.") : result("build", runtimePreview);
      stage = "Check permissions and free space in the private hook cache.";
      const owners = new Set(old?.owners);
      for (const target of targets) if (undo) owners.delete(target); else owners.add(target);
      if (!owners.size && old) {
        unlinkSync(active);
        retire(dir, old);
        return result("retired", "Retired the compiled hook.");
      }
      const next = old && (undo || reusable) ? { ...old, owners: [...owners] } : build(dir, root, [...owners], attempt, () => { retried = true; });
      const temporary = join(dir, "pending-" + token());
      try {
        writeFileSync(temporary, JSON.stringify(next), { mode: 0o600, flag: "wx" });
        renameSync(temporary, active);
      } catch (error) {
        rmSync(temporary, { force: true });
        if (next.image !== old?.image) retire(dir, next);
        throw error;
      }
      if (old && old.image !== next.image) retire(dir, old);
      if (undo) return result("active", "Other targets still use the compiled hook.");
      return reusable ? result("reuse", "Compiled hook is current.") : result("active", "Verified and activated the compiled hook." + (retried ? RETRY_PASSED : ""));
    };
    if (preview) return inspect();
    stage = "Check the setup lock and wait for active setup to finish.";
    return lock(dir, inspect);
  } catch (error) {
    const refused = failure(error, stage);
    return retried ? { ...refused, message: refused.message + RETRY_REFUSED } : refused;
  }
}
