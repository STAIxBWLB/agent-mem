/** Current host-library API and the oldest host API this implementation supports. */
export const HOST_API_VERSION = 1 as const;
export const HOST_API_MIN = 1 as const;
// Single-source platform helpers. Hub, local and Pi modules re-export these functions unchanged.
import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { SpawnSyncOptions, SpawnSyncOptionsWithBufferEncoding, SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from "node:child_process";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
let processes: typeof import("node:child_process") | undefined;
// Path/policy-only hook parents never need a process module. Node-safe synchronous users load it on demand.
const childProcess = () => processes ??= require("node:child_process") as typeof import("node:child_process");
import { createHash } from "node:crypto";

type SessionPlatform = { cwd: string; home: string };
let sessionPlatform: import("node:async_hooks").AsyncLocalStorage<SessionPlatform> | undefined;
export function withMemorySessionPlatform<T>(scope: SessionPlatform, work: () => T): T {
  sessionPlatform ??= new (require("node:async_hooks").AsyncLocalStorage)();
  return sessionPlatform!.run(scope, work);
}
export function memorySubprocessEnv(): NodeJS.ProcessEnv {
  const scope = sessionPlatform?.getStore();
  return scope ? { HOME: scope.home, PATH: "/usr/bin:/bin", LC_ALL: "C" } : process.env;
}
export function memorySessionProcessOptions(): { cwd?: string; env?: NodeJS.ProcessEnv } {
  const scope = sessionPlatform?.getStore();
  return scope ? { cwd: scope.cwd, env: memorySubprocessEnv() } : {};
}

const canonical = (path: string): string => {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(canonical(parent), basename(absolute));
  }
};

export function canonicalPath(path: string): string {
  return canonical(path);
}

/**
 * Resolve existing paths physically. Bun folds `..` after symlinks lexically (#403), so parent segments use the
 * system realpath. Bun versions that reject literal backslashes also use that fallback (#26, #121). It returns
 * names as stored on disk for guardPath's name checks and refuses missing paths and dangling symlinks.
 */
export function realPath(path: string): string {
  const hasParent = path.split(sep).includes("..");
  let error: unknown;
  if (!hasParent) {
    try {
      return realpathSync(path);
    } catch (caught) {
      if (!resolve(path).includes("\\")) throw caught; // a relative path can sit under a backslash directory too
      error = caught;
    }
  }
  // Keep the original spelling: resolve() would fold a `..` after a symlink by text. GNU realpath accepts a
  // dangling last component unless told -e; the BSD one on macOS refuses it by default.
  const argv = process.platform === "darwin" ? ["/bin/realpath", "--", path] : ["realpath", "-e", "--", path];
  const r = childProcess().spawnSync(argv[0]!, argv.slice(1), { ...memorySessionProcessOptions(), encoding: "utf8" });
  if (r.status !== 0 || !r.stdout.endsWith("\n")) throw error ?? new Error(`Cannot resolve existing path: ${path}`);
  return r.stdout.slice(0, -1);
}

/** An existing physical directory must belong to this user and resist group/world writes. */
export function ownedUnwritableDirectory(path: string): boolean {
  try {
    const stat = lstatSync(path), uid = process.getuid?.();
    return uid !== undefined && stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === uid && (stat.mode & 0o022) === 0;
  } catch { return false; }
}

/** One denylist for core extraction, hub path guards, sandbox rules and capture. */
// `.agenthub/archive` holds reset state directories, including task text and PII.
export const DENY_SEGMENTS = [".maru/secrets", ".agenthub/state", ".agenthub/archive", ".agenthub/suite/secrets"];
/** Regex sources, matched against a file's basename. */
export const DENY_NAMES = ["^\\.env", "\\.pem$", "\\.key$", "^id_rsa", "^id_ed25519", "^credentials(\\.|$)", "^auth\\.json$", "^\\.netrc$", "^\\.npmrc$", "^\\.pypirc$"];
const denyNamePatterns = new Map(DENY_NAMES.map(source => [source, new RegExp(source)]));

const hasSegment = (rel: string, seg: string) => `/${rel}/`.includes(`/${seg}/`);

/** True when a path names something the worker must never read, write or report. `extra`: substrings from `local.deny`. */
export function isDenied(path: string, extra: string[] = []): boolean {
  const norm = path.split(sep).join("/");
  if (DENY_SEGMENTS.some((s) => hasSegment(norm, s))) return true;
  const name = basename(norm);
  // Reuse the fixed patterns without caching arbitrary additions to the exported list.
  return DENY_NAMES.some((re) => (denyNamePatterns.get(re) ?? new RegExp(re)).test(name)) || extra.some((e) => e && norm.includes(e));
}

/**
 * The one helper for every git call the hub makes outside the sandbox (#281): the repository's own configuration
 * must not name a program the hub then runs with its own rights (defense in depth behind the seatbelt profile,
 * which refuses a sandboxed command the writes that would plant one). Every call gets:
 * - core.fsmonitor=false: the file-system monitor is an arbitrary command read from the repo config.
 * - core.hooksPath=/dev/null: hooks come from a non-directory, so every hook lookup fails closed.
 * - diff.external= (empty): no external diff driver.
 * - core.pager=cat and --no-pager: no pager, whatever the config says (stdout is a pipe everywhere anyway).
 * - credential.helper= (empty resets the list) and core.askpass= (empty fails closed), with GIT_TERMINAL_PROMPT=0:
 *   no hub command authenticates, so any prompt is a bug and must fail instead of running a configured helper.
 * git has no global switch for filter drivers or textconv: both are per-driver config keys. Of the hub's commands
 * only the snapshot's `add`/`restore` would run a filter driver, and only a content diff would run textconv — the
 * hub's one content diff is `diff --no-index`, which DOES read the repository's config (verified: a planted
 * diff.external runs for it), so that call passes `--no-ext-diff` and `--no-textconv` on top of the config here,
 * and the driver command of a filter lives in the `.git/config` the seatbelt profile refuses to a sandboxed
 * command. GIT_CONFIG_NOSYSTEM/global are left alone: those files are the user's own.
 */
const SAFE_CONFIG = ["core.fsmonitor=false", "core.hooksPath=/dev/null", "diff.external=", "core.pager=cat", "credential.helper=", "core.askpass="];
/** Hub memory sync (#258) pushes to the person's own remote: their global credential helper stays, the rest does not. */
const CREDENTIAL_KEYS = new Set(["credential.helper=", "core.askpass="]);

/**
 * `["git", ...safe options, ...args]`: use instead of a literal "git" argv anywhere under src/. `credentials` keeps the
 * person's credential helper, for a repository the hub created itself (the memory store), never a project's.
 */
export const memoryGitArgv = (args: string[], opts: { credentials?: boolean } = {}): string[] =>
  ["git", "--no-pager", ...SAFE_CONFIG.filter((c) => !opts.credentials || !CREDENTIAL_KEYS.has(c)).flatMap((c) => ["-c", c]), ...args];

/** The caller's env plus the no-prompt switch; existing keys (childEnv, GIT_OPTIONAL_LOCKS=0) pass through. */
export function memoryGitEnv(env: NodeJS.ProcessEnv = memorySubprocessEnv(), options: { repositoryIsolation?: boolean; readOnlyDiagnostic?: boolean } = {}): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env, GIT_TERMINAL_PROMPT: "0" };
  if (options.readOnlyDiagnostic) {
    // Fixed diagnostic commands must not inherit tracing/test/config switches that can write or lazily fetch.
    // This is an environment projection, not permission to execute arbitrary Git commands.
    for (const key of Object.keys(result)) if (key.startsWith("GIT_")) delete result[key];
    Object.assign(result, { GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
  }
  if (options.repositoryIsolation) {
    for (const key of Object.keys(result)) if (["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_SHALLOW_FILE", "GIT_GRAFT_FILE", "GIT_REPLACE_REF_BASE", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"].includes(key) || /^GIT_CONFIG_(KEY|VALUE)_/.test(key)) delete result[key];
    result.GIT_NO_REPLACE_OBJECTS = "1";
  }
  return result;
}

/** spawnSync form of the same call: the env option is merged with memoryGitEnv, everything else passes through. */
export function memoryGitSync(args: string[], options: SpawnSyncOptionsWithStringEncoding): SpawnSyncReturns<string>;
export function memoryGitSync(args: string[], options: SpawnSyncOptionsWithBufferEncoding): SpawnSyncReturns<Buffer>;
export function memoryGitSync(args: string[], options: SpawnSyncOptions): SpawnSyncReturns<string | Buffer> {
  const argv = memoryGitArgv(args);
  const timeout = gitTimeoutContext?.getStore();
  return childProcess().spawnSync(argv[0]!, argv.slice(1), { ...memorySessionProcessOptions(), ...(timeout !== undefined ? { timeout, killSignal: "SIGKILL" as const } : {}), ...options, env: memoryGitEnv(options.env ?? memorySubprocessEnv()) });
}
let gitTimeoutContext: import("node:async_hooks").AsyncLocalStorage<number> | undefined;
/**
 * Bound `memoryGitSync` calls inside this async operation unless a call supplies its own timeout.
 * Nested and concurrent operations keep independent contexts; unrelated host calls retain their own options.
 * Load async_hooks only when a caller requests a deadline, keeping path-only hook imports unchanged.
 */
export async function withGitTimeout<T>(ms: number, work: () => Promise<T>): Promise<T> {
  gitTimeoutContext ??= new (require("node:async_hooks").AsyncLocalStorage)();
  return gitTimeoutContext!.run(ms, work);
}

/**
 * The one process-identity contract behind the Pi owner claim, every later liveness
 * re-inspection, the terminal-recovery launcher signature and any other hub identity
 * hash: pid plus the `ps` rendering of its start time and command. `lstart` follows
 * the reader's TZ and locale, so the read pins LC_ALL=C and TZ=UTC, the same contract
 * as `processTable` in src/hub/child-process.ts. Without the pin a writer and a reader
 * in different environments hash different strings for the same process and the valid
 * owner is refused (#174, #177). Only the `ps` invocation is pinned; the user's own
 * environment is untouched. Node APIs only: the extension runs inside Pi, not Bun.
 */
export function processSignature(pid: number): string | undefined {
  try {
    const text = childProcess().execFileSync("ps", ["-p", String(pid), "-o", "lstart=,comm="], { encoding: "utf8", ...memorySessionProcessOptions(), env: { ...memorySubprocessEnv(), LC_ALL: "C", TZ: "UTC" } }).trim();
    return text ? createHash("sha256").update(text).digest("hex") : undefined;
  } catch { return undefined; }
}

/** Nonblocking counterpart of the exact same pinned ps identity contract, for request-serving hosts. */
function processFieldAsync(pid: number, fields: string): Promise<string | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return Promise.resolve(undefined);
  return new Promise(resolve => {
    try {
      childProcess().execFile("ps", ["-p", String(pid), "-o", fields], { encoding: "utf8", timeout: 500, killSignal: "SIGKILL", maxBuffer: 16 * 1024,
        ...memorySessionProcessOptions(), env: { ...memorySubprocessEnv(), LC_ALL: "C", TZ: "UTC" } }, (error, text) => resolve(error ? undefined : text.trim() || undefined));
    } catch { resolve(undefined); }
  });
}
export async function processSignatureAsync(pid: number): Promise<string | undefined> {
  const text = await processFieldAsync(pid, "lstart=,comm=");
  return text ? createHash("sha256").update(text).digest("hex") : undefined;
}
export async function processGroupIdAsync(pid: number): Promise<number | undefined> {
  const text = await processFieldAsync(pid, "pgid=");
  const group = text && /^[0-9]+$/.test(text) ? Number(text) : undefined;
  return group !== undefined && Number.isSafeInteger(group) && group > 0 ? group : undefined;
}

export type Liveness = "live" | "gone" | "unknown";

/** Observation only, never authority to signal an old group. Zombies/unreadable groups are not gone. */
export function processGroupLiveness(group: unknown): Liveness {
  if (typeof group !== "number" || !Number.isSafeInteger(group) || group <= 0) return "unknown";
  try { process.kill(-group, 0); return "live"; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "unknown"; }
}

/**
 * #226: the one ownership check behind every recorded pid (hub manifest, registry claim, recovery runner, manager
 * owner, launcher records). With a recorded `signature` the identity decides: equal is live, different is gone (the
 * pid was reused, after a reboot for example, also by a process we may not signal), and a pid that exists but whose
 * identity cannot be read is unknown. Without one (records written by 0.12.20 and older) the pid probe answers as it
 * always did: live, gone on ESRCH, unknown otherwise. Unknown is never gone.
 */
// ponytail: `ps lstart` is derived from boot time plus the process's age; a wall-clock step on Linux can change it for a
// live process, which then reads as gone (a second hub could take its claim). Upgrade path: a boot-id or start-tick
// (Linux /proc/<pid>/stat field 22) component in the signature.
export function processLiveness(pid: unknown, signature?: string | null, identity: (pid: number) => string | undefined = processSignature): Liveness {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return "unknown";
  if (signature) {
    let current: string | undefined;
    try { current = identity(pid); } catch { /* unreadable: the pid probe below decides between gone and unknown */ }
    if (current) return current === signature ? "live" : "gone";
  }
  try { process.kill(pid, 0); return signature ? "unknown" : "live"; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "unknown"; }
}

/** Preserve the start time from each ps observation. A disappearing/reused pid cannot supply pair evidence. */
export function formatProcessTable(field: "args" | "comm", starts: Map<number, string>): string {
  const table = childProcess().execFileSync("ps", ["-axo", "pid=,lstart=," + field + "="], {
    encoding: "utf8", timeout: 3000, maxBuffer: 4 * 1024 * 1024, env: { ...memorySubprocessEnv(), LC_ALL: "C", TZ: "UTC" },
  });
  return table.split("\n").map(line => {
    if (!line.trim()) return "";
    const match = /^\s*(\d+)\s+(\w{3} \w{3} +\d+ \d\d:\d\d:\d\d \d{4})\s*(.*)$/.exec(line);
    if (!match) throw Error("amem formats raise: process start time unavailable");
    const pid = Number(match[1]), start = match[2]!;
    starts.set(pid, field === "args" || starts.get(pid) === start ? start : "");
    return pid + " " + match[3];
  }).join("\n");
}

export function processImageIdentity(pid: number, deadline: number, trace?: string[]) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  const read = (file: string, args: string[]) => {
    const timeout = Math.min(500, Math.floor(deadline - performance.now()));
    if (timeout <= 0) return;
    const r = childProcess().spawnSync(file, args, { ...memorySessionProcessOptions(), encoding: "utf8",
      env: { ...memorySubprocessEnv(), LC_ALL: "C", TZ: "UTC" }, timeout, killSignal: "SIGKILL", maxBuffer: 64 * 1024 });
    if (!r.error && r.status === 0 && !r.stderr) return r.stdout;
  };
  try {
    const start = () => read("/bin/ps", ["-p", String(pid), "-o", "lstart="])?.trim();
    trace?.push("initial ps");
    const before = start();
    if (!before) return;
    if (process.platform === "linux") {
      trace?.push("image stat");
      const exe = "/proc/" + pid + "/exe", { dev, ino, nlink } = statSync(exe, { bigint: true });
      trace?.push("image link");
      const path = readlinkSync(exe);
      if (!nlink || path.endsWith(" (deleted)")) { trace?.push("deleted"); return; }
      trace?.push("final ps");
      const after = start();
      if (after === before) return { path, dev, ino, start: before };
      if (after) trace?.push("start changed");
    } else if (process.platform === "darwin") {
      // Only the leading executable txt record counts. Later txt records include mapped libraries.
      const records = read("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-d", "txt", "-FpfDin"]);
      const match = /^p(\d+)\nftxt\nD(0x[0-9a-f]+)\ni(\d+)\nn(\/[^\n]+)\n/i.exec(records ?? "");
      if (match && Number(match[1]) === pid && start() === before)
        return { path: match[4]!, dev: BigInt(match[2]!), ino: BigInt(match[3]!), start: before };
    }
  } catch { /* Losing the process or its image never grants writer evidence. */ }
}
