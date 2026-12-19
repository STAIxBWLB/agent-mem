import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, sep } from "node:path";
import { readHookSpoolStatus } from "./hook-spool.ts";
import { CaptureStore } from "./memory/capture.ts";
import { memoryHome } from "./memory/home.ts";
import { memoryGitSync, ownedUnwritableDirectory, realPath } from "./memory/platform.ts";
import { memoryProjectKey } from "./memory/project.ts";
import { fingerprint, hash, imageStamp, privateDir, protocol, readRuntime, resolveHookRuntime, runtimeDirectory, RuntimeError, runtimeError, smallFile, supportedRuntime, type RuntimeReceipt } from "./hook-runtime.ts";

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
    case "hook qualification": case "hook verification":
      return unavailable("First capture verification failed. Check executable permissions and local storage latency.");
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

// The first seeded request catches a cold worker. A separate empty home must also
// finish creating capture.db, committing the event and retiring its receipt.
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
  const event = "PreToolUse";
  const r = Bun.spawnSync([image, "hook", event], {
    cwd, env: { ...env, AMEM_HOME: base, CLAUDECODE: "1" }, timeout: 5000, stdout: "pipe", stderr: "pipe",
    stdin: Buffer.from(JSON.stringify({ session_id: "aot-PreToolUse-0", hook_event_name: event, source: "startup", cwd,
      prompt: "aot 0", tool_name: "Bash", tool_input: { command: "echo 0" }, tool_response: { stdout: "ok" } })),
  });
  const spool = readHookSpoolStatus(base);
  if (r.exitCode !== 0 || r.signalCode || r.stdout.length || r.stderr.length || !spool.complete || spool.active.files || spool.reserve.files ||
    JSON.parse(readFileSync(join(base, "metrics.jsonl"), "utf8").trim().split("\n").at(-1)!).hookRuntime !== "pair") throw runtimeError("hook qualification");
  const check = new CaptureStore({ memoryDir: base, cwd, project, readOnly: true });
  try {
    const rows = check.readPage({ project, limit: 3 }).rows;
    if (rows.length !== (seeded ? 2 : 1) || seeded && !rows.some(row => row.agent === "fixture" && row.excerpt === "p3 public capture fixture") ||
      !rows.some(row => row.event === event && row.excerpt === "echo 0\naot 0")) throw runtimeError("hook verification");
  } finally { check.close(); }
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
      throw error instanceof RuntimeError ? error : runtimeError("hook qualification");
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
