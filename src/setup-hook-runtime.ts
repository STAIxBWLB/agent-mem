import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, sep } from "node:path";
import { readHookSpoolStatus } from "./hook-spool.ts";
import { CaptureStore } from "./memory/capture.ts";
import { memoryHome } from "./memory/home.ts";
import { memoryGitSync, ownedUnwritableDirectory, realPath } from "./memory/platform.ts";
import { memoryProjectKey } from "./memory/project.ts";
import { fingerprint, hash, imageStamp, privateDir, protocol, readRuntime, resolveHookRuntime, runtimeDirectory, runtimeError, smallFile, supportedRuntime, type RuntimeReceipt } from "./hook-runtime.ts";

type Lock = <T>(dir: string, run: () => T) => T;
export const runtimePreview = "Build and verify a local hook executable (about 70-95 MB plus staging space). Keep the Bun source hook if preparation fails.";
const fallback = "Compiled hook unavailable. Use the Bun source hook and rerun amem setup hook-runtime --apply to retry.";
const token = () => randomUUID().replaceAll("-", "");

function ensurePrivate(dir: string): void {
  if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
  if (!privateDir(dir)) throw runtimeError("unsafe runtime directory");
}

// Execute a real first request in isolation. The image must pass before it can be selected by a host.
function qualify(image: string, scratch: string, env: NodeJS.ProcessEnv): void {
  const cwd = join(scratch, "project"), base = join(scratch, "memory");
  mkdirSync(cwd);
  if (memoryGitSync(["init", "-q", "--template=", cwd], { env, cwd, timeout: 3000 }).status !== 0) throw runtimeError("fixture init");
  const project = memoryProjectKey(cwd, { repositoryIsolation: true });
  const store = new CaptureStore({ memoryDir: base, cwd, project });
  try { store.append({ project, agent: "fixture", event: "PostToolUse", excerpt: "p3 public capture fixture" }); }
  finally { store.close(); }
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
    if (rows.length !== 2 || !rows.some(row => row.agent === "fixture" && row.excerpt === "p3 public capture fixture") ||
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
    const compile = Bun.spawnSync([bun, "--no-install", "build", "--compile", "--aot", "--compile-executable-path=" + bun,
      "--define", "AMEM_JIT_WORKER=" + JSON.stringify(source), "--outfile", file, "src/hook-entry.ts"],
      { cwd: root, env, stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 120000 });
    if (compile.exitCode !== 0 || compile.signalCode) throw runtimeError("native build");
    chmodSync(file, 0o700);
    const stamp = imageStamp(file), sha256 = hash(readFileSync(file));
    qualify(file, scratch, env);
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
export function prepareHookRuntime(targets: string[], undo: boolean, lock: Lock): string {
  if (!supportedRuntime()) return "This platform uses the Bun source hook.";
  try {
    if (!process.env.HOME || !isAbsolute(process.env.HOME)) return fallback;
    const home = realPath(process.env.HOME), root = realPath(dirname(import.meta.dir));
    const cache = join(home, ".amem-hooks"), dir = runtimeDirectory(home, root);
    const memory = memoryHome();
    if (!ownedUnwritableDirectory(home) || [root, memory].some(base => cache === base || cache.startsWith(base + sep) || base.startsWith(cache + sep))) return fallback;
    const active = join(dir, "active.json");
    if (undo && !lstatSync(active, { throwIfNoEntry: false })) return "No compiled hook is registered.";
    ensurePrivate(cache);
    ensurePrivate(dir);
    return lock(dir, () => {
      const old = lstatSync(active, { throwIfNoEntry: false }) ? readRuntime(dir, !undo) : undefined;
      if (undo && !old) return "No compiled hook is registered.";
      if (old && old.root !== root) return fallback;
      const owners = new Set(old?.owners);
      for (const target of targets) if (undo) owners.delete(target); else owners.add(target);
      if (!owners.size && old) {
        unlinkSync(active);
        retire(dir, old);
        return "Retired the compiled hook.";
      }
      const reusable = old && resolveHookRuntime(root, home) && hash(readFileSync(join(dir, old.image))) === old.sha256;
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
      return undo ? "Other targets still use the compiled hook." : reusable ? "Compiled hook is current." : "Verified and activated the compiled hook.";
    });
  } catch { return fallback; }
}
