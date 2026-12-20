import { chmodSync, lstatSync, mkdirSync, mkdtempSync, opendirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readHookSpoolStatus } from "./hook-spool.ts";
import { CaptureStore } from "./memory/capture.ts";
import { memoryHome } from "./memory/home.ts";
import { memoryGitSync, ownedUnwritableDirectory, realPath } from "./memory/platform.ts";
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

export function previewHookRuntimeRetirement(home: string): HookRuntimeRetirementPreview {
  const report: HookRuntimeRetirementPreview = { complete: false, inspected: 0, issues: [], counts: {
    "unknown-entry": 0, "unsafe-directory": 0, "receipt-unavailable": 0, "foreign-receipt": 0,
    "image-unverified": 0, "root-unavailable": 0, "references-unverified": 0, "changed-entry": 0,
  } };
  try {
    if (!isPhysicalDirectory(home) || !ownedUnwritableDirectory(home)) {
      report.issues.push("home-unavailable");
      return report;
    }
  } catch {
    report.issues.push("home-unavailable");
    return report;
  }
  const cache = join(home, ".amem-hooks");
  try {
    const start = lstatSync(cache, { bigint: true, throwIfNoEntry: false });
    if (!start) { report.complete = true; return report; }
    if (!privateDir(cache)) { report.issues.push("cache-unavailable"); return report; }
    const stamp = fileStamp(start);
    const cacheUnchanged = () => {
      const current = lstatSync(cache, { bigint: true, throwIfNoEntry: false });
      return current && fileStamp(current) === stamp;
    };
    const reader = opendirSync(cache, { bufferSize: 1 });
    try {
      while (report.inspected < inventoryLimit) {
        if (!cacheUnchanged()) break;
        const entry = reader.readSync();
        if (!entry) break;
        report.inspected++;
        if (!/^[a-f0-9]{64}$/.test(entry.name)) { report.counts["unknown-entry"]++; continue; }
        let status: keyof HookRuntimeRetirementPreview["counts"];
        try { status = inspectRuntimeEntry(home, join(cache, entry.name)); }
        catch { status = "changed-entry"; }
        report.counts[status]++;
      }
      if (report.inspected === inventoryLimit && cacheUnchanged() && reader.readSync()) report.issues.push("entry-limit");
    } finally { reader.closeSync(); }
    if (!cacheUnchanged()) report.issues.push("cache-changed");
    // Every nonempty classification still needs manual review, including valid receipts.
    report.complete = report.issues.length === 0 && report.inspected === 0;
  } catch { report.issues.push("cache-unavailable"); }
  return report;
}

type Lock = <T>(dir: string, run: () => T) => T;
const runtimePreview = "Build and verify a local hook executable (about 65-95 MB plus staging space). Keep the Bun source hook if preparation fails.";
// Only constant causes and remedies may reach setup output. Native errors can contain private paths.
type RuntimeStatus = "build" | "reuse" | "active" | "retired" | "absent" | "source" | "unavailable" | "unchanged";
const result = (status: RuntimeStatus, message: string) => ({ status, message });
const unavailable = (why: string) => result("unavailable", "Compiled hook unavailable. " + why);
function failure(error: unknown, stage: string) {
  if (!(error instanceof RuntimeError)) return unavailable(stage);
  switch (error.reason) {
    case "unsafe runtime directory": return unavailable("Check that the hook cache is an owner-only directory without symlinks.");
    case "runtime input limit": return unavailable("This install exceeds 512 build inputs. Use a clean package or the Bun source hook.");
    case "unknown install": case "linked runtime input": case "invalid runtime input":
      return unavailable("Check the installed package for missing or linked inputs.");
    case "native build": return unavailable("Local compilation failed. Check Bun, free space and cache permissions.");
    case "fixture init": return unavailable("The test project could not be initialized. Check Git on PATH.");
    case "hook qualification process":
      return unavailable("The first capture process did not exit cleanly with empty output. Check local executable permissions and Bun.");
    case "hook qualification metric":
      return unavailable("The first capture metric did not confirm a compiled pair with no dropped captures or abandoned workers. Check the local Bun install and storage latency.");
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
function qualify(image: string, scratch: string, env: NodeJS.ProcessEnv, seeded: boolean): void {
  const cwd = join(scratch, seeded ? "project" : "empty"), base = join(scratch, seeded ? "memory" : "fresh");
  mkdirSync(cwd);
  if (memoryGitSync(["init", "-q", "--template=", cwd], { env, cwd, timeout: 3000 }).status !== 0) throw runtimeError("fixture init");
  const project = memoryProjectKey(cwd, { repositoryIsolation: true });
  if (seeded) {
    const store = new CaptureStore({ memoryDir: base, cwd, project });
    try { store.append({ project, agent: "fixture", event: "PostToolUse", excerpt: "p3 public capture fixture" }); }
    finally { store.close(); }
  }
  const event = "PreToolUse", hookEnv = { ...env, AMEM_HOME: base, CLAUDECODE: "1" };
  const deadline = performance.now() + QUALIFY_TIMEOUT_MS;
  const r = Bun.spawnSync([image, "hook", event], {
    cwd, env: hookEnv, timeout: QUALIFY_TIMEOUT_MS, stdout: "pipe", stderr: "pipe",
    stdin: Buffer.from(JSON.stringify({ session_id: "aot-PreToolUse-0", hook_event_name: event, source: "startup", cwd,
      prompt: "aot 0", tool_name: "Bash", tool_input: { command: "echo 0" }, tool_response: { stdout: "ok" } })),
  });
  if (r.exitCode !== 0 || r.signalCode || r.stdout.length || r.stderr.length) throw runtimeError("hook qualification process");
  try {
    const metric = JSON.parse(readFileSync(join(base, "metrics.jsonl"), "utf8").trim().split("\n").at(-1)!);
    if (metric.hookRuntime !== "pair" || (metric.captureDrops ?? 0) !== 0 || (metric.abandonedChildren ?? 0) !== 0)
      throw runtimeError("hook qualification metric");
  } catch { throw runtimeError("hook qualification metric"); }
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
          !rows.some(row => row.agent === "claude" && row.event === event && row.excerpt === "echo 0\naot 0"))
        throw runtimeError("hook verification");
    } finally { check.close(); }
  } catch { throw runtimeError("hook verification"); }
}

function build(dir: string, root: string, owners: string[]): RuntimeReceipt {
  const inputs = ["bin", "bin/amem.js", "package.json", "src",
    ...readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" }).sort().map(name => "src/" + name)];
  if (inputs.length > 512) throw runtimeError("runtime input limit");
  const before = fingerprint(root, inputs);
  const pkg = JSON.parse(smallFile(join(root, "package.json")));
  if (pkg.name !== "@staix/agent-mem" || typeof pkg.version !== "string") throw runtimeError("unknown install");
  const scratch = mkdtempSync(join(dir, "build-")), image = "hook-" + token(), file = join(dir, image);
  try {
    const env = { HOME: scratch, PATH: process.env.PATH, TMPDIR: scratch, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    const bun = realPath(process.execPath);
    const source = [bun, "--smol", join(root, "src/session-brief-worker.ts")];
    const compile = Bun.spawnSync([bun, "--no-install", "build", "--compile", "--aot", "--minify-whitespace", "--compile-executable-path=" + bun,
      "--define", "AMEM_JIT_WORKER=" + JSON.stringify(source), "--outfile", file, "src/hook-entry.ts"],
      { cwd: root, env, stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 120000 });
    if (compile.exitCode !== 0 || compile.signalCode) throw runtimeError("native build");
    chmodSync(file, 0o700);
    const stamp = imageStamp(file), sha256 = hash(readFileSync(file));
    try {
      qualify(file, scratch, env, true);
      qualify(file, scratch, env, false);
    } catch (error) {
      throw error instanceof RuntimeError ? error : runtimeError("hook qualification process");
    }
    if (imageStamp(file) !== stamp || before !== fingerprint(root, inputs)) throw runtimeError("runtime changed during build");
    return { protocol, version: pkg.version, root, platform: process.platform + "-" + process.arch, bun: Bun.version,
      inputs, fingerprint: before, image, stamp, sha256, owners };
  } catch (error) { rmSync(file, { force: true }); throw error; }
  finally { rmSync(scratch, { recursive: true, force: true }); }
}

function retire(dir: string, record: RuntimeReceipt): void {
  const image = join(dir, record.image);
  try { if (imageStamp(image) === record.stamp && hash(readFileSync(image)) === record.sha256) unlinkSync(image); }
  catch { /* Preserve unknown or altered files. */ }
}

/** Never compile a foreign --root. Setup may register it, but only that install can build its own code. */
export function prepareHookRuntime(targets: string[], mode: "preview" | "apply" | "undo", lock: Lock) {
  if (!supportedRuntime()) return result("source", "This platform uses the Bun source hook.");
  const preview = mode === "preview", undo = mode === "undo";
  let stage = "Check HOME and write access to the private hook cache.";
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
      const next = old && (undo || reusable) ? { ...old, owners: [...owners] } : build(dir, root, [...owners]);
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
      return reusable ? result("reuse", "Compiled hook is current.") : result("active", "Verified and activated the compiled hook.");
    };
    if (preview) return inspect();
    stage = "Check the setup lock and wait for active setup to finish.";
    return lock(dir, inspect);
  } catch (error) { return failure(error, stage); }
}
