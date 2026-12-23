import { applyHookRuntimeRetirement, planHookRuntimeRetirement, prepareHookRuntime, previewHookRuntimeRetirement } from "./setup-hook-runtime.ts";
import { compiledBuild } from "./compiled-build.ts";
import { suiteAmemCurrentEntry, suiteAmemShim, suiteReceiptRuntime } from "./setup-suite-wiring.ts";
import { installVersion } from "./memory/formats-raise.ts";
import { compiledPackageVersion } from "./memory/formats.ts";
import { resolveSuiteWriterRoot } from "./setup-suite-writer-root.ts";
import { isAdmittedPlacementWriter, isAdmittedSuitePlacementWriter } from "./sync-placement-writer-context.ts";
import { installSkills, skillRoot, type SkillInstallReport } from "./skills-install.ts";
import { Report, cellWidth } from "@staix/cli-output";
import { cliAttribution } from "./memory/cli-attribution.ts";
import { configuredPolicy } from "./memory/config.ts";
import { SETUP_CONFIG_BYTES, updateTomlArray } from "./setup-toml.ts";
import { amemBeforeAgentCommand, amemCaptureCommand, amemCaptureHooks, amemSessionStartCommand, compiledMcpLauncher, managedAfter, mcpLauncher, mcpRecord, putMcpRecord, restoreOwned, retiresOriginalHook, sameImage, setupCommandTokens, setupHookCommands, type ConfigImage } from "./setup-owned.ts";
import { opencodeServer } from "./setup-opencode.ts";
import { assertGeminiHome, assertGeminiRuntime, GEMINI_REMOVE, geminiAddCommand } from "./setup-gemini.ts";
import { resolveSetupPaths, opencodeConfigRoot } from "./setup-paths.ts";
import { JCODE_CAPTURE_EVENTS, jcodeHookCommands, putJcodeHooks } from "./setup-jcode.ts";
/** jcode parses hook command lines shell-style and runs them directly (no shell), so single quotes group each path. */
const jcodeHookCommand = (bun: string, entry: string) => `${quote(bun)} --smol ${quote(entry)} hook jcode`;
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, opendirSync, readFileSync, readSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, types } from "node:util";
import { HOOK_EVENTS } from "./hook-contract.ts";
import { decodeReceipt, JOURNAL_MAX, receiptLauncher, receiptStamp, recordedInstallAbsent, readSetupWriterLaunchers, readSetupWriterRoots, setupReceiptRemedy, SetupWriterRootsError, SETUP_TARGETS, type Receipt, type SetupTarget } from "./setup-writer-roots.ts";
export { readSetupWriterRoots, setupReceiptRemedy, SetupWriterRootsError, SETUP_TARGETS, type SetupTarget };
import { readEffectiveSyncPlacementWriters } from "./memory/sync-placement-effective-writers.ts";
import { placementMarkerState } from "./memory/sync-placement-guard.ts";
import { memoryHome } from "./memory/home.ts";
import { listAgyReceiptLocations } from "./setup-drift.ts";
import { consoleSetup, consoleSetupText, type ConsoleSetup } from "./setup-console.ts";
import { PLAIN, singleLine, type Style } from "./memory/style.ts";
import { canonicalPath, memoryGitEnv, memoryGitSync, processLiveness, processSignature, realPath } from "./memory/platform.ts";

/** Workspace-scoped Antigravity setup is always selected explicitly. */
export const SETUP_ALL_TARGETS = SETUP_TARGETS.filter(target => target !== "agy");
// Only recorded layout verification versions belong here; null means no version was recorded.
const SETUP_VERIFIED_VERSIONS: Readonly<Record<SetupTarget, string | null>> = {
  claude: null, codex: "0.165.0", kimi: null, pi: null, qwen: "0.26.1", jcode: "0.99.1", opencode: "1.18.35", gemini: "0.61.0", agy: null,
};
interface ClientVersion { output: string | null; verified: string | null; matches: boolean | null }
type Env = Readonly<Record<string, string | undefined>>;
type Image = ConfigImage;
interface PlannedHook { event: string; command: string; timeout: number; matcher?: string }
interface Change { key: string; path: string; before: Image; after: Image; start?: Image }
interface DirectoryIdentity { dev: number; ino: number }
export interface SetupContext {
  env?: Env; bun?: string; entry?: string; stdinTTY?: boolean; cwd?: string;
  /** `--root`: an absolute amem install root to register instead of the running one (#199). Ignored when `entry` is given. */
  root?: string;
  /** `--adopt-current` (#241): with apply, set a stale receipt aside and adopt the live wiring as the new baseline. A receipt that is not stale is kept. */
  adoptCurrent?: boolean;
  /** @deprecated Retained for source compatibility; explicit apply/undo modes do not prompt. */
  confirm?: (plan: SetupPlan) => Promise<boolean>;
  /** Host-only race fixture, called after temporary-file fsync and before the final comparison/rename. */
  beforePublish?: (file: string) => void;
  /** Trusted test seam; production always runs the named native CLI in a private staging HOME. */
  native?: (argv: readonly string[], env: Env, cwd: string) => void;
  /** Test seam (#647): the installed Gemini CLI version; production runs `gemini --version` in the staging HOME. */
  geminiVersion?: string | null;
}
export type SetupSkillResult = { target: SetupTarget; report?: SkillInstallReport; reason?: string; refused?: boolean };
export interface SetupPlan {
  skills?: SetupSkillResult[];
  targets: SetupTarget[]; mode: "preview" | "apply" | "undo"; root?: InstallRoot;
  actions: { target: SetupTarget; version?: ClientVersion; files: string[]; receipt: string; cwd?: string; registration: string[] | null; lifecycle: string; available: boolean; hooks: PlannedHook[]; removes?: { file: string; event: string; command: string }[]; mcpChange: "add" | "replace" | "restore" | "unchanged"; commands: string[][]; state: string; suiteManaged?: { hooksCurrent: boolean; receiptUpdate?: true; /** #1138: set when this executable could not check hooks; `next` is the npm call that can. */ hooksChecked?: false; /** Set with `hooksChecked: false` when setup installs no hooks for this host, so only its receipt is unchecked. */ hookless?: true; next?: string } }[];
  notes: string[];
  /** #551, additive: the placement-inventory warning, repeated on the apply receipt so `--apply` shows it too. */
  placementWriter?: string;
}
const MAX = SETUP_CONFIG_BYTES;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("setup configuration must be an object");
  return value as Record<string, unknown>;
}
function json(image: Image): Record<string, unknown> {
  try { return image.bytes === null ? {} : record(JSON.parse(Buffer.from(image.bytes, "base64").toString("utf8"))); }
  catch { throw Error("setup configuration does not parse as a JSON object"); }
}
function toml(text: string): Record<string, unknown> {
  try { return record(Bun.TOML.parse(text)); } catch { throw Error("setup configuration does not parse as TOML"); }
}
function image(text: string, mode = 0o600): Image { return { bytes: Buffer.from(text).toString("base64"), mode }; }
function objectImage(value: unknown, before: Image): Image { return image(JSON.stringify(value, null, 2) + "\n", before.mode); }
function names(file: string): void {
  // Configuration files and their containing directories cannot redirect an apply/undo through a symlink.
  let cursor = file;
  while (true) {
    try { if (lstatSync(cursor).isSymbolicLink()) throw Error("setup refuses symbolic-link configuration paths"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const parent = dirname(cursor); if (parent === cursor) break; cursor = parent;
  }
}
function read(file: string, max = MAX): Image {
  names(file);
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { bytes: null, mode: 0o600 }; throw error; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > max) throw Error("setup configuration unavailable or oversized");
    const data = Buffer.alloc(stat.size + 1), size = readSync(fd, data, 0, data.length, 0), after = fstatSync(fd);
    if (size !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw Error("setup configuration changed while reading");
    return { bytes: data.subarray(0, size).toString("base64"), mode: stat.mode & 0o777 };
  } finally { closeSync(fd); }
}
function write(file: string, value: Image, expected?: Image, beforePublish?: (file: string) => void): void {
  names(file);
  if (value.bytes === null) { beforePublish?.(file); if (expected && !sameImage(read(file), expected)) throw Error("setup configuration changed before removal"); rmSync(file, { force: true }); return; }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); names(dirname(file));
  const temporary = join(dirname(file), `.amem-setup-${randomUUID()}`);
  try {
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, Buffer.from(value.bytes, "base64")); fchmodSync(fd, value.mode); fsyncSync(fd); }
    finally { closeSync(fd); }
    beforePublish?.(file);
    if (expected && !sameImage(read(file), expected)) throw Error("setup configuration changed before publication");
    // ponytail: an external CLI can still write between this comparison and rename; a shared CLI lock or native transactional API is needed to close that window.
    names(file); renameSync(temporary, file); const parent = openSync(dirname(file), constants.O_RDONLY); try { fsyncSync(parent); } finally { closeSync(parent); }
  } finally { rmSync(temporary, { force: true }); }
}
interface WorkspaceBinding { root: string; ignored: boolean; assertCurrent(): void }
function workspaceBinding(options: SetupContext): WorkspaceBinding {
  const requestedCwd = resolve(options.cwd ?? process.cwd()), cwd = realPath(requestedCwd), env = memoryGitEnv({ ...process.env, ...options.env }, { repositoryIsolation: true });
  for (const key of ["GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"]) delete env[key];
  const git = (args: string[]) => memoryGitSync(["-C", cwd, ...args], { env, encoding: "utf8", timeout: 5000, maxBuffer: MAX });
  const location = (args: string[]) => {
    const result = git(args);
    if (result.status !== 0 || result.error || !result.stdout.endsWith("\n")) throw Error("Antigravity setup needs an available Git repository");
    return realPath(result.stdout.slice(0, -1));
  };
  const root = location(["rev-parse", "--show-toplevel"]), gitDir = location(["rev-parse", "--absolute-git-dir"]), stat = lstatSync(root);
  const within = relative(root, cwd);
  if (!stat.isDirectory() || within === ".." || within.startsWith("../") || isAbsolute(within)) throw Error("Antigravity workspace must contain the calling directory");
  const tracked = () => {
    // Case aliases can name the same tracked file on macOS. Refuse them on every host.
    const result = git(["ls-files", "--error-unmatch", "--", ":(top,icase,literal).agents/mcp_config.json"]);
    if (result.status === 0) throw Error("Antigravity setup refuses Git-tracked .agents/mcp_config.json in every mode");
    if (result.status !== 1 || result.error) throw Error("Antigravity setup cannot verify configuration tracking");
  };
  const assertCurrent = () => {
    const current = lstatSync(root);
    if (realPath(requestedCwd) !== cwd || current.dev !== stat.dev || current.ino !== stat.ino || location(["rev-parse", "--show-toplevel"]) !== root || location(["rev-parse", "--absolute-git-dir"]) !== gitDir) throw Error("Antigravity workspace binding changed");
    tracked();
  };
  assertCurrent();
  const ignored = git(["check-ignore", "-q", "--", join(root, ".agents", "mcp_config.json")]);
  if (![0, 1].includes(ignored.status ?? -1) || ignored.error) throw Error("Antigravity setup cannot verify configuration ignore status");
  return { root, ignored: ignored.status === 0, assertCurrent };
}
export function setupMemoryHome(env: NodeJS.ProcessEnv, home = realPath(resolve(env.HOME?.trim() || homedir()))): string {
  return canonicalPath(memoryHome({ ...env, AGENTHUB_HOME: env.AGENTHUB_HOME?.trim() || join(home, ".agenthub") }));
}

function context(options: SetupContext, workspace?: WorkspaceBinding) {
  const env = options.env ?? process.env, home = realPath(resolve(env.HOME?.trim() || homedir()));
  const { paths, legacyPaths, redirects } = resolveSetupPaths(env, home, workspace?.root);
  const executable = compiledBuild() && options.entry === undefined && options.root === undefined ? process.execPath : undefined;
  const requestedBun = executable ?? options.bun ?? "bun", bun = requestedBun === "bun" ? Bun.which("bun", { PATH: env.PATH ?? process.env.PATH }) : requestedBun;
  const install = options.entry === undefined && options.root !== undefined ? installRoot(options.root) : undefined;
  const entry = executable ?? options.entry ?? (install ? join(install.path, "bin", "amem.js") : fileURLToPath(new URL("../bin/amem.js", import.meta.url)));
  if (!bun || !isAbsolute(bun) || !isAbsolute(entry)) throw Error("setup needs a PATH-resolved absolute Bun runtime and an absolute installed entry");
  // The trusted native fixture may use a temporary package; ordinary CLI installation must outlive bunx's cache.
  if (!options.native && !executable) {
    const roots = [resolve(tmpdir()), realPath(tmpdir())], entries = [resolve(entry), realPath(entry)];
    if (roots.some(root => entries.some(file => { const part = relative(root, file); return part !== ".." && !part.startsWith("../") && !isAbsolute(part); }))) throw Error("setup refuses a temporary package entry; install amem in a persistent location first");
  }
  let geminiHook: boolean | "unknown" | undefined;
  return { env, home, paths, legacyPaths, redirects, bun, entry, executable, root: install, workspace, state: join(setupMemoryHome(env, home), "setup"),
    /** Gemini CLI 0.67.0 gates both SessionEnd ingest and BeforeAgent context hooks; older and unknown versions get MCP only. Probed once, lazily. */
    geminiHook(): boolean | "unknown" {
      if (geminiHook === undefined) geminiHook = geminiHookSupported(options.geminiVersion !== undefined ? options.geminiVersion : options.native ? null : probeGeminiVersion(env));
      return geminiHook;
    } };
}
/** #647: the SessionEnd hook budget. Gemini CLI hook timeouts are milliseconds; the hook never blocks session exit. */
export const GEMINI_HOOK_TIMEOUT_MS = 3000;
const GEMINI_HOOK_MIN = [0, 67, 0] as const;
/** "unknown" when the probe failed, timed out or printed no version: that is not evidence of an old version. */
export function geminiHookSupported(version: string | null): boolean | "unknown" {
  const parts = version?.match(/(\d+)\.(\d+)\.(\d+)/)?.slice(1).map(Number);
  if (!parts) return "unknown";
  for (let i = 0; i < 3; i++) if (parts[i]! !== GEMINI_HOOK_MIN[i]) return parts[i]! > GEMINI_HOOK_MIN[i]!;
  return true;
}
function probeGeminiVersion(env: Env): string | null {
  if (!Bun.which("gemini", { PATH: env.PATH ?? process.env.PATH })) return null;
  let staging: string | undefined;
  try {
    staging = mkdtempSync(join(realPath(tmpdir()), "amem-setup-"));
    const result = spawnSync("gemini", ["--version"], { cwd: staging, env: { ...env, HOME: staging, GEMINI_CLI_HOME: staging }, encoding: "utf8", timeout: 3000, maxBuffer: 4096, stdio: ["ignore", "pipe", "pipe"] });
    return result.status === 0 && !result.error ? singleLine(result.stdout).trim() || null : null;
  } catch { return null; } finally { if (staging) try { rmSync(staging, { recursive: true, force: true }); } catch { /* best effort */ } }
}
export interface InstallRoot { path: string; version: string }
const PACKAGE_JSON_MAX = 64 * 1024;
/**
 * An amem install root to register, such as `<install>/releases/<version>/` (#199). It is resolved to its real path, so a `current` link
 * registers the release it names, and replacing another install never changes what the registered hooks and MCP server load. The root must
 * hold a regular `package.json` named `@staix/agent-mem` (read on one non-following, non-blocking descriptor, at most 64 KiB) and a regular
 * `bin/amem.js`.
 */
export function installRoot(root: string): InstallRoot {
  if (!isAbsolute(root)) throw Error("setup --root must be an absolute path");
  const refused = (why: string) => Error(`setup --root ${root}: ${why}`);
  let path: string;
  try { path = realPath(root); } catch { throw refused("not found"); }
  let fd: number;
  try { fd = openSync(join(path, "package.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { throw refused("no readable package.json"); }
  let text: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > PACKAGE_JSON_MAX) throw refused("package.json is not a regular file of at most 64 KiB");
    const data = Buffer.alloc(PACKAGE_JSON_MAX + 1); let size = 0, n: number;
    while (size < data.length && (n = readSync(fd, data, size, data.length - size, null)) > 0) size += n;
    if (size > PACKAGE_JSON_MAX) throw refused("package.json is not a regular file of at most 64 KiB");
    text = data.subarray(0, size).toString("utf8");
  } finally { closeSync(fd); }
  let pkg: unknown;
  try { pkg = JSON.parse(text); } catch { throw refused("package.json is not JSON"); }
  const { name, version } = (pkg && typeof pkg === "object" ? pkg : {}) as { name?: unknown; version?: unknown };
  if (name !== "@staix/agent-mem" || typeof version !== "string") throw refused("not an @staix/agent-mem install root");
  if (!lstatSync(join(path, "bin", "amem.js"), { throwIfNoEntry: false })?.isFile()) throw refused("no regular bin/amem.js");
  return { path, version };
}
function mcpArgs(c: ReturnType<typeof context>): string[] {
  return c.executable ? ["mcp"] : ["--smol", c.entry, "mcp"];
}
function command(target: SetupTarget, c: ReturnType<typeof context>): string[] | null {
  if (target === "kimi" || target === "jcode" || target === "opencode" || target === "agy") return null;
  if (target === "qwen") return [target, "mcp", "add", "--scope", "user", "--transport", "stdio", "amem", c.bun, "--", ...mcpArgs(c)];
  if (target === "gemini") return geminiAddCommand(c.bun, mcpArgs(c));
  return [target, "mcp", "add", ...(target === "claude" ? ["--scope", "user", "--transport", "stdio"] : []), "amem", "--", c.bun, ...mcpArgs(c)];
}
/**
 * OpenCode 1.18.35 resolves its config root with xdg-basedir 5.1.0, which uses XDG_CONFIG_HOME verbatim when set
 * (no trim) and falls back to ~/.config only when it is unset or empty. A relative value would resolve against
 * OpenCode's own cwd, so setup refuses it rather than guess. An absolute value keeps its literal spelling.
 */
function assertJcodeHome(env: Env): void {
  if (env.JCODE_HOME !== undefined && !isAbsolute(env.JCODE_HOME)) throw Error("setup requires an absolute JCODE_HOME; unset it to use the default");
}
function assertJcodeRuntime(c: ReturnType<typeof context>): void {
  assertJcodeHome(c.env);
  if ([c.bun, c.entry].some(value => value.includes("${"))) throw Error("Jcode interpolates environment placeholders in MCP command paths; setup cannot register this runtime exactly");
}
/** OpenCode merges config.json, opencode.json, then opencode.jsonc from its global directory, and env routes can replace it. */
function assertOpencodeLayout(c: ReturnType<typeof context>, mode: SetupPlan["mode"]): void {
  const xdg = c.env.XDG_CONFIG_HOME;
  if (xdg !== undefined && xdg !== "" && !isAbsolute(xdg)) throw Error("OpenCode setup requires an absolute XDG_CONFIG_HOME; unset it to use ~/.config");
  if (mode !== "undo") for (const key of ["OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT"]) if (c.env[key]?.trim()) throw Error(`OpenCode setup refuses ${key}: it routes configuration away from the global file this setup owns`);
  const dir = dirname(c.paths.opencode[0]!);
  for (const name of ["opencode.jsonc", "config.json"]) if (read(join(dir, name)).bytes !== null) throw Error(`OpenCode setup supports one strict-JSON global opencode.json; ${name} beside it is merged too and is not supported`);
  if ([c.bun, c.entry].some(value => /\{(?:env|file):/.test(value))) throw Error("OpenCode substitutes {env:} and {file:} in configuration; setup cannot register this runtime exactly");
}
function intent(c: ReturnType<typeof context>, target: SetupTarget, suiteManaged = false): string { return digest([1, target, c.paths[target], c.bun, c.entry, ...(target === "claude" && !suiteManaged ? ["claude-origin-v1"] : []), ...(["codex", "kimi", "qwen"].includes(target) ? ["capture-json-v1"] : []), ...(target === "codex" ? ["codex-session-start-v1"] : []), ...(target === "qwen" ? ["qwen-session-start-v1"] : []), ...(target === "kimi" ? ["kimi-session-start-v1"] : []), ...(target === "jcode" ? ["jcode-hooks-v1"] : []), ...(["claude", "codex", "kimi", "pi", "qwen", "jcode"].includes(target) ? ["root-hooks-v2"] : []), ...(target === "gemini" && c.geminiHook() === true ? ["gemini-hook-v1", "gemini-before-agent-v1"] : []), ...(target === "agy" ? [c.workspace!.root] : [])]); }
function journal(c: ReturnType<typeof context>, target: SetupTarget): string { return join(c.state, target === "agy" ? `agy-${digest(c.workspace!.root)}.json` : `${target}.json`); }
function receipt(c: ReturnType<typeof context>, target: SetupTarget, requireRuntime = false, strict = false): Receipt | undefined {
  const raw = read(journal(c, target), JOURNAL_MAX); if (raw.bytes === null) return;
  const value = decodeReceipt(record(JSON.parse(Buffer.from(raw.bytes, "base64").toString("utf8"))), target, c.paths[target].length, strict);
  if (requireRuntime && value.intent !== intent(c, target)) throw Error("setup receipt does not match this installation");
  for (let i = 0; i < value.changes.length; i++) {
    const change = value.changes[i]!, currentPath = c.paths[target][i], legacyRedirect = c.redirects.some(row => row.target === target && row.from === change.path && row.to === currentPath);
    if (target === "claude" && i === 0 && typeof change.path === "string" && change.path !== currentPath && !legacyRedirect
      && resolveSetupPaths({ ...c.env, CLAUDE_CONFIG_DIR: dirname(change.path) }, c.home).redirects.some(row => row.from === change.path && row.to === currentPath))
      throw Error("setup receipt was written from an Orca Claude profile; rerun setup from that Orca profile");
    if (change.path !== currentPath && !legacyRedirect) throw Error("setup receipt target mismatch");
  }
  return value;
}
/** Setup installs no hooks for these hosts, from any amem install: OpenCode, Antigravity and a Gemini CLI known to be below 0.67.0. */
function installsNoHooks(c: ReturnType<typeof context>, target: SetupTarget): boolean {
  return target === "opencode" || target === "agy" || target === "gemini" && c.geminiHook() === false;
}
function plannedHooks(c: ReturnType<typeof context>, target: SetupTarget): PlannedHook[] {
  if (c.executable || installsNoHooks(c, target)) return [];
  if (target === "gemini") {
    if (c.geminiHook() !== true) return [];
    const launch = `${quote(c.bun)} --smol ${quote(c.entry)}`;
    return [
      { event: "SessionEnd", command: `${launch} ingest gemini --hook-input --json`, timeout: GEMINI_HOOK_TIMEOUT_MS },
      { event: "BeforeAgent", command: `${launch} hook BeforeAgent --host gemini`, timeout: GEMINI_HOOK_TIMEOUT_MS },
    ];
  }
  if (target === "jcode") return JCODE_CAPTURE_EVENTS.map(event => ({ event, command: jcodeHookCommand(c.bun, c.entry), timeout: 1 }));
  const launch = `${quote(c.bun)} --smol ${quote(c.entry)}`;
  return target === "claude" ? HOOK_EVENTS.map(event => ({ event, command: `${launch} hook ${event}`, timeout: 1 }))
    : target === "codex" ? [
      { event: "SessionEnd", command: `${launch} ingest codex --json`, timeout: 3 },
      { event: "SessionStart", command: `${launch} hook SessionStart --host codex`, timeout: 1 },
    ]
    : target === "qwen" ? [
      { event: "SessionEnd", command: `${launch} ingest qwen --json`, timeout: 3 },
      { event: "SessionStart", command: `${launch} hook SessionStart --host qwen`, timeout: 5 },
    ]
    : target === "kimi" ? [
      { event: "SessionEnd", command: `${launch} ingest kimi --json`, timeout: 3 },
      { event: "SessionStart", command: `${launch} hook SessionStart --host kimi`, matcher: "^(startup|resume)$", timeout: 5 },
    ]
    : [{ event: target === "pi" ? "session_shutdown" : "SessionEnd", command: `${launch} ingest ${target}${target === "pi" ? "" : " --json"}`, timeout: target === "pi" ? 2.5 : 3 }];
}
/** The file index of a target's capture hook surface (#512): Qwen keeps hooks in its MCP settings file. */
const HOOK_SURFACE: Partial<Record<SetupTarget, number>> = { codex: 1, kimi: 1, qwen: 0, pi: 1, gemini: 0 };
/** #512: amem capture entries of this target in the live surface that are not the current one: what apply removes, whatever their install root. */
function strayCaptures(target: SetupTarget, image: Image, current: string): { event: string; command: string }[] {
  if (HOOK_SURFACE[target] === undefined) return [];
  try {
    const rows = amemCaptureHooks(target, image);
    // Pi: only an extension that is byte-for-byte setup's own output for some install root is amem's; customized content is never replaced.
    if (target === "pi" && !rows.every(row => { const launch = amemCaptureCommand(row.command); return !!launch && image.bytes === Buffer.from(piExtension(launch.bun, launch.entry)).toString("base64"); })) return [];
    // Identical duplicates of the current entry are strays too (AC1: exactly one remains); apply removes every copy and adds one back.
    return rows.filter(row => row.command !== current || rows.filter(other => other.command === current).length > 1);
  } catch { return []; }
}
function lifecycle(target: SetupTarget, hooks: readonly PlannedHook[]): string {
  if (target === "gemini" && hooks.length) return "BeforeAgent brief once on a fresh session; SessionStart is omitted because its headless context drops prompts on resume; SessionEnd ingest of the session transcript";
  if (target === "opencode" || target === "gemini" || target === "agy") return `manual transcript ingest with amem ingest ${target}`;
  return target === "jcode" ? "post_tool and turn_end capture hooks" : target === "claude" ? "seven bounded native hooks" : ["codex", "qwen", "kimi"].includes(target) ? "SessionStart context and SessionEnd ingest hooks" : target === "pi" ? "session_shutdown incremental ingest" : "SessionEnd incremental ingest";
}
/**
 * #551 AC2: the placement writer inventory this home's sync will verify. A root the inventory provably does not hold is named
 * as such with the renewal step to take first; an inventory that cannot be read is reported as unverified, never as a missing
 * entry. It writes nothing, refuses nothing and returns undefined on a home that is not activated for placement sync.
 */
function placementWriterInventoryNote(root: string, home: string, repairing = false): string | undefined {
  // #551 AC2: only a proven non-placement home stays silent. Markers that cannot be read or parsed prove nothing either way,
  // so they fall through to the inventory read below, which reports the state as unverified instead of as a missing root.
  if (placementMarkerState(home) === "not placement") return undefined;
  let roots: readonly string[] | undefined;
  try { roots = readEffectiveSyncPlacementWriters(home).roots; } catch { roots = undefined; }
  if (roots === undefined) return "WARNING: the active placement writer inventory could not be verified here, so this root is neither confirmed nor refused. Setup registers it exactly as previewed and changes no inventory entry; check the inventory with the person before relying on placement sync.";
  let canonical: string;
  try { canonical = realPath(root); } catch { return undefined; }
  if (roots.includes(canonical)) return undefined;
  // #927: sync's writer check (activePlacementWriterContext) also accepts a root proved locally by the same admission rule,
  // with the same environment; such a root needs no renewal, so setup does not ask for one.
  if (isAdmittedPlacementWriter(home, canonical)) return undefined;
  // #660 AC4: refreshing a receipt whose recorded install is gone is the repair the refusal asked for; the renewal comes after it.
  if (repairing) return `WARNING: this install root is not yet in the active placement writer inventory. Finish applying setup to repair the stale receipt, then renew the inventory: list the roots with amem migrate --sync-placement --writers and run the command it prints. Setup writes no inventory entry and never refuses on this alone.`;
  // #551 AC2: the suggested argument is shell-quoted, so a root with a space, a quote or a shell metacharacter stays one argument.
  return `WARNING: this install root is outside the active placement writer inventory, so placement sync stops in writer verification once setup registers it. Renew the inventory with the person while sessions keep running. Run amem migrate --sync-placement --dry-run --writer-root ${quote(canonical)}, adding --writer-root for every other install root, then use --apply with the same roots. If the live window needs compaction, save the preview with amem migrate --sync-placement --checkpoint --writer-root ${quote(canonical)} --out checkpoint-plan.json, adding the same other roots, and confirm with amem migrate --sync-placement --checkpoint --confirm --plan checkpoint-plan.json. Rerun setup after renewal. Setup writes no inventory entry and never refuses on this alone.`;
}
function suiteBinding(c: ReturnType<typeof context>, target: SetupTarget, image = read(c.paths[target][0]!)) {
  // Preserve the setup format refusals when this ownership probe runs before ordinary planning.
  if (target === "codex") toml(Buffer.from(image.bytes ?? "", "base64").toString("utf8"));
  else if (target !== "agy" && target !== "jcode") json(image);
  const shim = suiteAmemShim(mcpRecord(target, image), target);
  if (!shim) return;
  try {
    const entry = suiteAmemCurrentEntry(shim, { ...c.env, PATH: c.env.PATH ?? process.env.PATH }, installVersion);
    return { shim, entry: entry && lstatSync(entry, { throwIfNoEntry: false })?.isFile() ? entry : undefined };
  } catch { return { shim, entry: undefined }; }
}

/** #822: read-only probe for `amem skills status`; true when the host's MCP entry is agent-suite's amem shim. Any read or parse failure reads as not bound. */
export function skillHostSuiteBound(target: SetupTarget, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const home = realPath(resolve(env.HOME?.trim() || homedir())), file = resolveSetupPaths(env, home).paths[target][0];
    if (!file) return false;
    const image = read(file);
    return image.bytes !== null && suiteAmemShim(mcpRecord(target, image), target) !== undefined;
  } catch { return false; }
}

// refusal-by-design: world-action The active shim must resolve to an installed package before setup can plan safe hook commands.
const UNVERIFIED_SUITE = "agent-suite manages MCP and skills, but its active amem install could not be verified. Run amem doctor to inspect it";

/** #1138 D4: the executable can neither inspect nor install hooks, so behind a suite shim it never calls them current. */
const UNCHECKED_SUITE = "hooks not checked by this executable (agent-suite manages MCP and skills)";
/** A host without setup hooks has only its setup receipt left unchecked, and only the npm entry can write that. */
const uncheckedReceipt = (target: SetupTarget): string => `setup receipt not checked by this executable (agent-suite manages MCP and skills; amem installs no hooks for ${target})`;
// src/cli.ts matches these two fixed prefixes for marked sessions.
const UNCHECKED_RECEIPT_REFUSED = "this amem executable cannot write the setup receipt for a host whose MCP agent-suite manages; nothing was changed. Run setup from the npm install.";
const UNCHECKED_SUITE_REFUSED = "this amem executable cannot check or install hooks for a host whose MCP agent-suite manages; nothing was changed. Run setup from the npm install.";
/** The same setup call through the suite's npm entry, quoted for a shell; without a resolved entry, the package to install. */
function suiteNpmCommand(entry: string | undefined, target: SetupTarget, mode: SetupPlan["mode"], options: SetupContext & { json?: boolean; verbose?: boolean }): string {
  const args = ["setup", target, ...(mode === "apply" ? ["--apply", ...(options.adoptCurrent ? ["--adopt-current"] : [])] : []),
    ...(options.json ? ["--json"] : []), ...(options.verbose ? ["--verbose"] : [])].join(" ");
  if (entry) return `bun ${quote(realPath(entry))} ${args}`;
  const version = compiledPackageVersion() ?? installVersion(fileURLToPath(new URL("..", import.meta.url)));
  return `install @staix/agent-mem${version ? `@${version}` : ""} with npm, then run its bin/amem.js with the arguments: ${args}`;
}
/** Refuse the whole apply, `setup all` included, before the setup lock or any staging. */
function refuseUncheckedSuite(c: ReturnType<typeof context>, targets: readonly SetupTarget[], options: SetupContext): void {
  if (!c.executable) return;
  const refused = targets.flatMap(target => {
    const managed = available(c, target, options) ? suiteBinding(c, target) : undefined;
    return managed ? [{ target, next: `${target}: ${suiteNpmCommand(managed.entry, target, "apply", options)}` }] : [];
  });
  if (refused.length) {
    const reason = refused.every(row => installsNoHooks(c, row.target)) ? UNCHECKED_RECEIPT_REFUSED : UNCHECKED_SUITE_REFUSED;
    // refusal-by-design: world-action Only the npm entry can install hooks or write the receipt; the message names its command for each host.
    throw Error(`${reason} ${refused.map(row => row.next).join("; ")}${targets.length > 1 ? ". Set up any other client on its own with amem setup <client> --apply" : ""}`);
  }
}

export function planSetup(target: string, mode: SetupPlan["mode"] = "preview", options: SetupContext = {}): SetupPlan {
  if (target !== "all" && !SETUP_TARGETS.includes(target as SetupTarget)) throw Error("usage: amem setup claude|codex|kimi|pi|qwen|jcode|opencode|gemini|agy|all [--apply|--undo]");
  const targets: SetupTarget[] = target === "all" ? [...SETUP_ALL_TARGETS] : [target as SetupTarget];
  if (targets.includes("jcode")) assertJcodeHome(options.env ?? process.env);
  const c = context(options, targets.includes("agy") ? workspaceBinding(options) : undefined);
  if (mode !== "undo" && targets.includes("jcode")) assertJcodeRuntime(c);
  if (targets.includes("opencode") && (target === "opencode" || available(c, "opencode", options))) assertOpencodeLayout(c, mode);
  if (targets.includes("gemini") && (target === "gemini" || available(c, "gemini", options))) assertGeminiHome(c.env);
  if (mode !== "undo" && targets.includes("gemini")) assertGeminiRuntime(c.bun, c.entry);
  const suite = new Map(targets.map(target => [target, suiteBinding(c, target)]));
  const pluginNotes: string[] = [];
  for (const row of c.redirects.filter(row => targets.includes(row.target))) {
    pluginNotes.push(`${row.target}: ${row.from} -> ${row.to}. ${row.reason}; start a new Orca session to receive the change.`);
  }
  if (targets.includes("claude")) {
    const settingsPath = mode === "undo" ? receipt(c, "claude", false)?.changes[1]?.path ?? c.paths.claude[1]! : c.paths.claude[1]!;
    const settings = json(read(settingsPath));
    // The settings-derived ids are computed outside the registry guard, so a broken installed_plugins.json cannot hide them.
    const ids = new Set<string>();
    try { for (const key of Object.keys(record(settings.enabledPlugins ?? {}))) ids.add(key); } catch { /* Optional plugin metadata must never prevent setup or recovery. */ }
    try { for (const key of Object.keys(record(json(read(join(dirname(settingsPath), "plugins", "installed_plugins.json"))).plugins ?? {}))) ids.add(key); } catch { /* Optional plugin metadata must never prevent setup or recovery; authoritative settings/receipts keep their guards. */ }
    for (const id of [...ids].filter(key => /^agent-mem(?:@[A-Za-z0-9._-]+)?$/.test(key))) pluginNotes.push(`Installed Claude plugin ${id} detected: if enabled, direct setup would duplicate its MCP server and seven hooks. Choose plugin installation or direct setup; disable/uninstall the plugin before applying direct setup.`);
  }
  if (targets.includes("qwen")) pluginNotes.push("Qwen capture supports the verified 0.26.1, 0.27.0 and 0.27.1 native formats. For custom advanced.runtimeOutputDir, export the matching QWEN_RUNTIME_DIR for manual and SessionEnd ingest.");
  if (targets.includes("jcode")) pluginNotes.push("Jcode setup registers MCP and adds `amem hook jcode` to the post_tool and turn_end lifecycle hooks in JCODE_HOME/config.toml, keeping any existing command for those events (array form). Each event is scoped by its own JCODE_HOOK_CWD; events with no cwd, or outside a project, are skipped. Saved sessions and journals are still not ingested (no per-message origin), and user prompts are not captured.");
  if (targets.includes("gemini")) pluginNotes.push("Gemini CLI setup registers MCP at user scope in ~/.gemini/settings.json (GEMINI_CLI_HOME moves it), through the native gemini mcp add in a private staging HOME. Antigravity's ~/.gemini/config/mcp_config.json is never touched. A workspace .gemini/settings.json defining mcpServers.amem overrides this entry. From Gemini CLI 0.67.0 setup adds SessionEnd transcript ingest and a BeforeAgent brief hook (each timeout is 3000 ms). The brief appears once on the first prompt of a fresh transcript; the bounded transcript probe is silent for used, unreadable, invalid or over-256-KiB transcripts. SessionStart is omitted because Gemini's headless resume drops prompts from messages that contain its additionalContext. The prompt is removed immediately after JSON parsing, before policy screening or further processing, and is never modified. Older versions get MCP only and run amem ingest gemini by hand. See docs/gemini-cli.md.");
  if (targets.includes("opencode")) pluginNotes.push("OpenCode setup registers MCP only in the global strict-JSON opencode.json (mcp.amem, a local server started in the session's project directory). No plugin or ingest hook is installed. Run amem ingest opencode for manual capture, as described in docs/opencode.md. A project opencode.json defining mcp.amem overrides this entry.");
  if (c.workspace) {
    pluginNotes.push(`Antigravity MCP is pinned to this repository only: ${c.workspace.root}. Restart the CLI/IDE and use one workspace; no global or plugin definitions are replaced, and same-name definitions elsewhere are unsupported. Native capture is unavailable; no hooks are installed. Only strict JSON is supported; JSONC is refused. Native TUI/IDE presence and live behavior are unverified; availability means this direct configuration operation is supported.`);
    if (!c.workspace.ignored) pluginNotes.push("WARNING: .agents/mcp_config.json is not Git-ignored; it contains absolute local paths. Setup will refuse it if it becomes tracked.");
  }
  if (c.root && targets.some(target => !suite.get(target))) pluginNotes.push(`Registers the install root ${c.root.path} (amem ${c.root.version}) for hooks and MCP; current registrations change only on --apply.`);
  // #551: the root this plan registers may not be in the home's active placement inventory, which stops sync in writer verification.
  let repairing = false;
  try { repairing = mode !== "undo" ? readSetupWriterLaunchers(dirname(c.state), { recordedOnly: true }).some(row => row.state === "missing" && targets.includes(row.target)) : false; } catch { repairing = false; }
  const placementWriter = !c.executable && targets.some(target => !suite.get(target) && available(c, target, options))
    ? placementWriterInventoryNote(c.root?.path ?? fileURLToPath(new URL("..", import.meta.url)), dirname(c.state), repairing)
    : undefined;
  if (placementWriter) pluginNotes.push(placementWriter);
  if (target === "all") pluginNotes.push("Antigravity is repository-scoped and excluded from all; run amem setup agy explicitly inside its repository.");
  if (targets.includes("jcode")) pluginNotes.push("Launch Jcode with JCODE_DISABLE_CLAUDE_MCP=1 and without a same-name project override: imported Claude stdio entries can replace this private amem binding with a shared daemon-cwd server. Use a new workspace-bound session when changing projects.");
  if (c.executable && (mode === "undo" || targets.some(target => !suite.get(target)))) pluginNotes.push("For hooks and skills, apply npm setup first (bun <root>/bin/amem.js setup <client> --apply). Then run this executable's amem setup <client> --apply for MCP only. Repeat the executable step after applying npm setup again.");
  const skills = mode === "undo" || c.executable ? [] : skillResults(c, targets.filter(target => !suite.get(target) && available(c, target, options)), "preview", mode);
  return { targets, mode, ...(skills.length ? { skills } : {}), ...(c.root ? { root: c.root } : {}), ...(placementWriter ? { placementWriter } : {}), actions: targets.map(target => {
    const managed = suite.get(target);
    if (managed) {
      const files = c.paths[target], availableClient = available(c, target, options);
      const hooks = managed.entry && mode !== "undo" ? plannedHooks({ ...c, entry: managed.entry }, target) : [];
      const prepared = !c.executable && managed.entry && mode !== "undo" ? prepare(c, target, options, managed.entry) : undefined;
      const unchecked = !!c.executable && mode !== "undo", hookless = unchecked && installsNoHooks(c, target);
      const hooksCurrent = !!c.executable && mode === "undo" || !!prepared && prepared.publish.every((after, i) => sameImage(after, prepared.expected[i]!));
      const state = hookless ? uncheckedReceipt(target) : unchecked ? UNCHECKED_SUITE : !managed.entry ? UNVERIFIED_SUITE : mode === "undo" ? "agent-suite manages MCP and skills"
        : hooksCurrent ? "current (agent-suite manages MCP and skills)" : "hook changes needed (agent-suite manages MCP and skills)";
      const receiptUpdate = !!prepared && !prepared.unchanged;
      if (receiptUpdate) pluginNotes.push(`${target}: apply records the suite-managed wiring in the setup receipt.`);
      return { target, available: availableClient, files, receipt: journal(c, target), ...(target === "agy" ? { cwd: c.workspace!.root } : {}),
        registration: null, lifecycle: mode === "undo" ? "restore setup-owned hooks" : lifecycle(target, hooks),
        hooks: hooksCurrent || unchecked ? [] : hooks,
        mcpChange: "unchanged" as const, commands: [], state, suiteManaged: { hooksCurrent, ...(receiptUpdate ? { receiptUpdate: true as const } : {}),
          ...(unchecked ? { hooksChecked: false as const, ...(hookless ? { hookless: true as const } : {}), next: suiteNpmCommand(managed.entry, target, mode, options) } : {}) } };
    }
    const receipted = receipt(c, target, false), files = mode === "undo" && receipted ? receipted.changes.map(change => change.path) : c.paths[target];
    for (const file of files) read(file);
    const stale = mode !== "undo" && !!receipted && staleReceipt(target, receipted);
    if (stale) pluginNotes.push(options.adoptCurrent
      ? `${target}: the setup receipt is stale (its managed entries were replaced at another amem install root outside setup). Apply keeps it as ${journal(c, target)}.stale-<UTC time> and adopts the current wiring; --undo then restores that wiring.`
      : `${target}: the setup receipt is stale (its managed entries were replaced at another amem install root outside setup). Apply refuses; rerun with --apply --adopt-current to keep the receipt aside and adopt the current wiring, which --undo then restores.`);
    // An adopted stale receipt plans like the receipt-less path that apply takes.
    const prior = stale && options.adoptCurrent ? undefined : receipted;
    if (mode === "undo" && prior?.changes.some((change, index) => change.path !== c.paths[target][index])) {
      pluginNotes.push(`${target}: undo restores the historical receipt files, not the new personal source: ${prior.changes.map(change => change.path).join(", ")}`);
    }
    const original = read(files[0]!);
    const document: Record<string, unknown> = target === "agy" ? {} : target === "codex" ? toml(original.bytes === null ? "" : Buffer.from(original.bytes, "base64").toString("utf8")) : json(original);
    const hasAmem = target === "jcode" || target === "opencode" || target === "agy" ? mcpRecord(target, original) !== undefined : Object.hasOwn(record(document[target === "codex" ? "mcp_servers" : "mcpServers"] ?? {}), "amem");
    const hooks = plannedHooks(c, target);
    if (!prior && mode !== "undo" && (target === "claude" || target === "codex")) {
      try {
        const server = mcpRecord(target, original);
        const sameBinding = server && typeof server === "object" && !Array.isArray(server)
          && (server as Record<string, unknown>).command === c.bun
          && isDeepStrictEqual((server as Record<string, unknown>).args, mcpArgs(c))
          && (server as Record<string, unknown>).enabled !== false;
        const hookFile = json(read(c.paths[target][1]!)), groups = record(hookFile.hooks ?? {});
        const sameHook = hooks.some(row => Array.isArray(groups[row.event]) && hasHook(groups[row.event] as unknown[], row.command, row.timeout));
        if (sameBinding || sameHook) pluginNotes.push(`${target}: matching amem entries are already present without a setup receipt; apply will not duplicate matching hook commands, and undo preserves the original entries.`);
      } catch { /* Advisory only: preparing the real change retains the existing configuration validation. */ }
    }
    const surface = HOOK_SURFACE[target], planned = hooks[0];
    const removes = mode === "undo" || surface === undefined || !planned ? [] : strayCaptures(target, read(c.paths[target][surface]!), planned.command).filter((row, index, all) => row.command !== planned.command || all.findIndex(other => other.command === planned.command) !== index).map(row => ({ file: c.paths[target][surface]!, ...row }));
    const unchanged = !!prior && prior.phase === "applied" && prior.intent === intent(c, target) && prior.changes.every((change, index) => { try { const live = read(change.path); restoreChange(prior, change, index, live); return managedAfter(target, index, change.before, change.after, live); } catch { return false; } }) && !removes.length;
    const add = command(target, c), remove = target === "gemini" ? [...GEMINI_REMOVE] : [target, "mcp", "remove", ...(target === "claude" || target === "qwen" ? ["--scope", "user"] : []), "amem"];
    const installed = available(c, target, options), version = installed && target !== "agy" && mode !== "undo" ? probeClientVersion(c, target, options) : undefined;
    if (version?.matches === false) pluginNotes.push(`WARNING: ${target} version ${version.output}; layout verified on ${version.verified}. Apply remains guarded by native configuration validation.`);
    return { target, available: installed, ...(version ? { version } : {}), files, receipt: journal(c, target), ...(target === "agy" ? { cwd: c.workspace!.root } : {}), registration: mode === "undo" ? null : add, lifecycle: mode === "undo" ? "restore original MCP/hook files" : lifecycle(target, hooks), hooks: mode === "undo" || unchanged ? [] : hooks, ...(removes.length ? { removes } : {}), mcpChange: mode === "undo" ? prior ? "restore" : "unchanged" : unchanged ? "unchanged" : hasAmem ? "replace" : "add", commands: mode === "undo" || prior?.intent === intent(c, target) || !add || !installed ? [] : [...(hasAmem ? [remove] : []), add], state: stale ? options.adoptCurrent ? "stale receipt; current wiring will be adopted" : "stale receipt; apply needs --adopt-current" : prior && prior.intent !== intent(c, target) ? "runtime changed; managed entries will update" : prior?.phase ?? "not installed" };
  }), notes: [...pluginNotes, ...(/\/[^/]*\d+\.\d+[^/]*\/(?:bin\/)?bun$/.test(c.bun) ? ["this bun path is version-specific; rerun setup --apply after changing Bun"] : []), "Preview only unless --apply or --undo is passed; explicit modes apply without a prompt.", "Native registration commands run in a private staging HOME; only the listed configuration files are published.", "Original file bytes restore exactly when untouched; otherwise undo preserves CLI-owned changes and restores only managed entries, refusing edits to those entries.", "No AGENTS.md, CLAUDE.md or rule files are edited.", `A private ${join(c.state, "setup.lock")} serializes mutations; temporary ${join(realPath(tmpdir()), "amem-setup-*")} staging homes are removed.`, "Codex requires its native /hooks review before newly registered hooks run; setup does not grant hook trust. Runtime registrations use the PATH-resolved absolute Bun path without resolving its stable symlink; setup all reports and skips missing clients."] };
}
/** Native probes and registration share one private HOME, cwd and configuration layout. */
function stagingEnvironment(c: ReturnType<typeof context>, target: SetupTarget, options: SetupContext, staging: string) {
  const env: Record<string, string | undefined> = { ...c.env, HOME: staging, AMEM_HOME: join(staging, "memory"), AGENTHUB_HOME: join(staging, "hub"), CODEX_HOME: join(staging, ".codex"), KIMI_CODE_HOME: join(staging, ".kimi-code"), PI_CODING_AGENT_DIR: join(staging, ".pi", "agent"), QWEN_HOME: join(staging, ".qwen"), JCODE_HOME: join(staging, ".jcode") };
  Object.assign(env, { XDG_CONFIG_HOME: join(staging, ".config"), XDG_DATA_HOME: join(staging, ".local", "share"), XDG_CACHE_HOME: join(staging, ".cache"), XDG_STATE_HOME: join(staging, ".local", "state"), TMPDIR: join(staging, "tmp"), TMP: join(staging, "tmp"), TEMP: join(staging, "tmp") });
  env.QWEN_RUNTIME_DIR = join(staging, "qwen-runtime");
  env.QWEN_CODE_SYSTEM_SETTINGS_PATH = join(staging, "qwen-system-settings.json");
  env.QWEN_CODE_SYSTEM_DEFAULTS_PATH = join(staging, "qwen-system-defaults.json");
  // Gemini CLI: GEMINI_CLI_HOME overrides HOME for all its state; system settings paths are isolated too.
  env.GEMINI_CLI_HOME = staging;
  env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = join(staging, "gemini-system-settings.json");
  env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH = join(staging, "gemini-system-defaults.json");
  mkdirSync(env.TMPDIR!, { mode: 0o700 });
  if (c.env.CLAUDE_CONFIG_DIR?.trim()) env.CLAUDE_CONFIG_DIR = join(staging, ".claude"); else delete env.CLAUDE_CONFIG_DIR;
  // The staging workspace is a trusted private binding, not a Git repository or the real caller cwd.
  const staged = context({ ...options, env, cwd: staging }, target === "agy" ? { root: staging, ignored: true, assertCurrent() {} } : undefined);
  // Codex refuses an explicit CODEX_HOME that does not exist, even for mcp add.
  mkdirSync(dirname(staged.paths[target][0]!), { recursive: true, mode: 0o700 });
  return { env, staged };
}
/** Advisory only: never queried by apply/undo or persisted in the ownership receipt. */
function probeClientVersion(c: ReturnType<typeof context>, target: SetupTarget, options: SetupContext): ClientVersion {
  const verified = SETUP_VERIFIED_VERSIONS[target];
  let output: string | null = null;
  // Like the help probe, trusted native fixtures do not invoke installed executables.
  if (!options.native) {
    let staging: string | undefined;
    try {
      staging = mkdtempSync(join(realPath(tmpdir()), "amem-setup-"));
      const { env } = stagingEnvironment(c, target, options, staging);
      const result = spawnSync(target, ["--version"], { cwd: staging, env: { ...env }, encoding: "utf8", timeout: 1000, maxBuffer: 4096, stdio: ["ignore", "pipe", "pipe"] });
      if (result.status === 0 && !result.error) output = Array.from(singleLine(result.stdout).trim()).slice(0, 256).join("") || null;
    } catch { /* An absent, failed or timed-out native version never prevents setup. */ }
    finally { if (staging) try { rmSync(staging, { recursive: true, force: true }); } catch { output = null; } }
  }
  const observed = output?.match(/(?:^|\s)v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?=\s|$)/)?.[1];
  return { output, verified, matches: observed === undefined || verified === null ? null : observed === verified };
}
function verifyNativeMcp(target: SetupTarget, env: Env, cwd: string): void {
  // In older free-form Pi CLIs, an unknown subcommand can be treated as a model prompt.
  const help = spawnSync(target, ["--help"], { cwd, env: { ...env }, encoding: "utf8", timeout: 5000, maxBuffer: MAX, stdio: ["ignore", "pipe", "pipe"] });
  if (help.status !== 0 || !/^\s+(?:(?:pi|qwen|gemini)\s+)?mcp(?:\s|$)/m.test(help.stdout)) throw Error(`installed ${target} CLI does not expose MCP registration; no registration command was run`);
}
function native(argv: readonly string[], env: Env, cwd: string): void {
  const result = spawnSync(argv[0]!, argv.slice(1), { cwd, env: { ...env }, encoding: "utf8", timeout: 10_000, maxBuffer: MAX, stdio: ["ignore", "pipe", "pipe"] });
  if (result.status !== 0) {
    const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
    const argumentsRejected = argv[0] === "qwen" && `${result.stderr ?? ""}\n${result.stdout ?? ""}`.includes("Not enough non-option arguments:");
    const reason = timedOut ? "timed out" : argumentsRejected ? "rejected command arguments" : "failed";
    throw Error(`${argv[0]} MCP registration ${reason} in staging; no native output disclosed`);
  }
}
function hasHook(rows: readonly unknown[], command: string, timeout: number): boolean {
  return rows.some(row => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return false;
    const group = record(row);
    return [undefined, "", "*"].some(value => value === group.matcher) && Array.isArray(group.hooks)
      && group.hooks.some((h: unknown) => { const value = record(h); return value.type === "command" && value.command === command && value.timeout === timeout; });
  });
}
function hookDocument(before: Image, events: readonly string[], commandFor: (event: string) => string, timeout = 1, previousFor?: (event: string) => readonly string[]): Image {
  const document = json(before), hooks = document.hooks === undefined ? {} : record(document.hooks);
  for (const event of events) {
    const rawRows = hooks[event] ?? []; if (!Array.isArray(rawRows)) throw Error("setup hook groups must be arrays");
    let rows: unknown[] = rawRows;
    const previous = previousFor?.(event);
    if (previous?.length) rows = rows.flatMap(value => {
      const group = record(value); if (!Array.isArray(group.hooks)) throw Error("setup hook handlers must be arrays");
      let removed = false;
      const kept = group.hooks.filter(h => {
        const handler = record(h);
        if (handler.type !== "command" || !previous.includes(String(handler.command))) return true;
        // ponytail: upgrade generated shapes only; customized controls require review.
        // Upgrade path: lexical command-only migration with native control validation.
        if (![undefined, "", "*"].includes(group.matcher as string | undefined) || handler.timeout !== timeout
          || Object.keys(group).some(key => !["matcher", "hooks", "trusted_hash", "trustedHash"].includes(key))
          || Object.keys(handler).some(key => !["type", "command", "timeout", "trusted_hash", "trustedHash"].includes(key)))
          throw Error("previous-runtime hook settings are customized; review hook configuration before retrying setup");
        removed = true; return false;
      });
      return removed ? kept.length ? [{ ...group, hooks: kept }] : [] : [value];
    });
    const command = commandFor(event);
    if (!hasHook(rows, command, timeout)) rows.push({ hooks: [{ type: "command", command, timeout }] });
    hooks[event] = rows;
  }
  document.hooks = hooks; return objectImage(document, before);
}
function piExtension(bun: string, entry: string): string {
  return `// amem setup managed session-end ingest; no resident worker or instruction injection.\nimport { spawnSync } from 'node:child_process';\nexport default function (pi) {\n  pi.on('session_shutdown', (_event, ctx) => {\n    try { spawnSync(${JSON.stringify(bun)}, ['--smol', ${JSON.stringify(entry)}, 'ingest', 'pi'], { cwd: ctx.cwd, stdio: 'ignore', timeout: 2500 }); } catch {}\n  });\n}\n`;
}
/** Bind old hooks to exact current/receipted MCP launchers, including an adopted baseline.
 * The feature intent tag forces one repair of receipts from the old add-only installer. */
function previousRuntimes(target: SetupTarget, images: readonly Image[], bun: string, entry: string): { bun: string; entry: string }[] {
  const found = new Map<string, { bun: string; entry: string }>();
  for (const image of images) {
    const runtime = mcpLauncher(mcpRecord(target, image));
    if (runtime && (runtime.bun !== bun || runtime.entry !== entry)) found.set(JSON.stringify([runtime.bun, runtime.entry]), runtime);
  }
  return [...found.values()];
}
/** Generated capture commands of a prior runtime, current and pre-#145 (no `--json`) forms. */
const priorCaptures = (launches: readonly string[], kind: string) => launches.flatMap(launch => [`${launch} ingest ${kind} --json`, `${launch} ingest ${kind}`]);
const STALE_RECEIPT = "setup receipt is stale: its managed entries were replaced at another amem install root; rerun with --adopt-current to adopt the current wiring";
/**
 * #241: the receipt cannot restore, none of its runtime's entries remain in its files, and the live MCP entry launches another install root.
 * The wiring was moved outside setup, so the receipt no longer owns anything live. Any trace of the receipt's runtime keeps it authoritative.
 */
function staleReceipt(target: SetupTarget, prior: Receipt): boolean {
  let files: Image[];
  try {
    files = prior.changes.map(change => read(change.path));
    const installedEntry = (image: Image) => {
      const record = mcpRecord(target, image);
      return mcpLauncher(record, target)?.entry ?? compiledMcpLauncher(record, target);
    };
    const owned = installedEntry(prior.changes[0]!.after), live = installedEntry(files[0]!);
    if (!owned || !live || live === owned) return false;
    // Raw and shell-quoted entry, searched in the raw text (with JSON escaping, for the Pi extension source)
    // and in every decoded JSON/TOML string value, so escapes such as `\/` cannot hide a live entry.
    const traces = [owned, quote(owned)], escaped = traces.map(value => JSON.stringify(value).slice(1, -1));
    if (files.some(file => file.bytes !== null && decodedTexts(Buffer.from(file.bytes, "base64").toString("utf8"))
      .some((value, index) => (index === 0 ? [...traces, ...escaped] : traces).some(trace => value.includes(trace))))) return false;
  } catch { return false; }
  try { prior.changes.forEach((change, index) => restoreChange(prior, change, index, files[index]!)); return false; } catch { return true; }
}
/** The raw text first, then every string value it decodes to as JSON, else as TOML. */
function decodedTexts(raw: string): string[] {
  const out = [raw], walk = (value: unknown): void => {
    if (typeof value === "string") out.push(value);
    else if (value && typeof value === "object") for (const item of Object.values(value)) walk(item);
  };
  try { walk(JSON.parse(raw)); } catch { try { walk(Bun.TOML.parse(raw)); } catch { /* Not JSON or TOML (the Pi extension): the raw text alone. */ } }
  return out;
}
/** Keep a stale receipt beside the new one instead of deleting it; the person can inspect or restore it. */
function setReceiptAside(file: string): void {
  const aside = `${file}.stale-${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "")}`;
  names(aside);
  if (lstatSync(aside, { throwIfNoEntry: false })) throw Error("setup is busy; retry after the active setup exits");
  renameSync(file, aside); const parent = openSync(dirname(file), constants.O_RDONLY); try { fsyncSync(parent); } finally { closeSync(parent); }
}
interface Prepared { value: Receipt; expected: Image[]; publish: Image[]; unchanged: boolean; setAside?: string }
function restoreChange(value: Receipt, change: Change, index: number, live: Image): Image {
  if (index > 0 && sameImage(change.before, change.after)
    && compiledMcpLauncher(mcpRecord(value.target, value.changes[0]!.after), value.target)) return live;
  const suiteOwnsMcp = index === 0 && !!suiteReceiptRuntime(value.target, value.changes[0]!);
  const restore = (before: Image, after: Image, current: Image) =>
    restoreOwned(value.target, index, before, after, current, suiteOwnsMcp);
  const start = value.phase === "prepared" && change.start && !sameImage(change.start, change.before) ? change.start : undefined;
  if (start) {
    const newest = managedAfter(value.target, index, change.before, change.after, live), previous = managedAfter(value.target, index, change.before, start, live);
    if (newest && previous) return restore(change.before, start, restore(change.before, change.after, live));
    if (previous) return restore(change.before, start, live);
    if (newest) return restore(change.before, change.after, live);
  }
  return restore(change.before, change.after, live);
}
function prepare(c: ReturnType<typeof context>, target: SetupTarget, options: SetupContext, suiteEntry?: string): Prepared {
  if (suiteEntry) c = { ...c, entry: suiteEntry };
  if (target === "jcode") assertJcodeRuntime(c);
  if (target === "opencode") assertOpencodeLayout(c, "apply");
  if (target === "gemini") assertGeminiHome(c.env);
  const recorded = receipt(c, target, false);
  let prior = recorded && !!suiteReceiptRuntime(target, recorded.changes[0]!) === !!suiteEntry ? recorded : undefined;
  let setAside: string | undefined;
  if (prior && staleReceipt(target, prior)) {
    if (!options.adoptCurrent) throw Error(STALE_RECEIPT);
    // Adopt the live wiring through the receipt-less path (#238); the receipt is set aside only when this target publishes.
    setAside = journal(c, target); prior = undefined;
  }
  const expected = c.paths[target].map(path => read(path));
  const binding = suiteBinding(c, target, expected[0]);
  if (!!suiteEntry !== !!binding || suiteEntry && binding?.entry !== suiteEntry) throw Error("setup configuration changed during preparation");
  // Only a same-file before-image can restore a target. A newly authoritative personal source owns its current bytes.
  // Mapped per current path: a pre-#203 jcode receipt covers mcp.json only, so config.toml starts from its live image.
  const restored = c.paths[target].map((path, index) => { const change = prior?.changes[index];
    // Validate ownership at the historical path before adopting a new source, without publishing to the copy.
    if (prior && change && change.path !== path) restoreChange(prior, change, index, read(change.path));
    return prior && change && change.path === path ? restoreChange(prior, change, index, expected[index]!) : expected[index]!; });
  const surface = HOOK_SURFACE[target], currentCapture = plannedHooks(c, target)[0]?.command ?? "";
  // The restored baseline can carry an orphan back from the prior receipt's before-image: retire strays from both images (#512).
  const strays = c.executable || surface === undefined ? [] : [...new Set([...strayCaptures(target, expected[surface]!, currentCapture), ...strayCaptures(target, restored[surface]!, currentCapture)].map(row => row.command))];
  if (!suiteEntry && !strays.length && prior?.phase === "applied" && prior.intent === intent(c, target) && prior.changes.every((change, index) => managedAfter(target, index, change.before, change.after, expected[index]!))) return { value: prior, expected, publish: expected, unchanged: true };
  const changes: Change[] = c.paths[target].map((path, i) => ({ key: `${target}:${i}`, path, before: restored[i]!, after: c.executable ? expected[i]! : restored[i]!, start: expected[i]! }));
  const previousMcp = (suiteEntry ? recorded : prior)?.changes[0];
  const previous = c.executable ? [] : previousRuntimes(target, [expected[0]!, ...(previousMcp && previousMcp.path === c.paths[target][0] ? [previousMcp.before, previousMcp.after, ...(previousMcp.start ? [previousMcp.start] : [])] : [])], c.bun, c.entry);
  if (suiteEntry && (target === "claude" || target === "jcode")) {
    const hooks = [expected[1]!, restored[1]!].flatMap(image =>
      target === "jcode" ? jcodeHookCommands(image) : setupHookCommands(target, image));
    for (const { event, command } of hooks) {
      const args = setupCommandTokens(command);
      const bun = args?.[0], entry = args?.[2];
      if (args && bun && entry && isAbsolute(bun) && isAbsolute(entry) && entry.endsWith("/@staix/agent-mem/bin/amem.js")
        && entry !== c.entry && args.length === 5 && args[1] === "--smol" && args[3] === "hook"
        && (target === "jcode" ? args[4] === "jcode" : args[4] === event && (HOOK_EVENTS as readonly string[]).includes(event))
        && !previous.some(row => row.bun === bun && row.entry === entry)) previous.push({ bun, entry });
    }
  }
  const oldLaunches = previous.map(runtime => `${quote(runtime.bun)} --smol ${quote(runtime.entry)}`);
  const sessionStartTarget = !c.executable && (target === "codex" || target === "qwen" || target === "kimi");
  const sessionStartIndex = target === "qwen" ? 0 : 1;
  const previousSessionStarts = sessionStartTarget ? [...new Set([expected[sessionStartIndex]!, restored[sessionStartIndex]!]
    .flatMap(image => setupHookCommands(target, image).filter(row => row.event === "SessionStart").map(row => row.command))
    .filter(command => amemSessionStartCommand(command)?.host === target))] : [];
  const previousLaunchStarts = sessionStartTarget ? oldLaunches.flatMap(launch => [
    `${launch} hook SessionStart --host ${target}`,
    ...(target === "codex" ? [`${launch} hook SessionStart`] : []),
  ]) : [];
  const previousStarts = [...previousSessionStarts, ...previousLaunchStarts];
  const previousGeminiBeforeAgents = !c.executable && target === "gemini" ? [...new Set([expected[0]!, restored[0]!]
    .flatMap(image => setupHookCommands("gemini", image).filter(row => row.event === "BeforeAgent").map(row => row.command))
    .filter(command => {
      const runtime = amemBeforeAgentCommand(command);
      return runtime !== undefined && (runtime.bun !== c.bun || runtime.entry !== c.entry);
    }))] : [];
  const previousLaunchBeforeAgents = target === "gemini" ? oldLaunches.map(launch => `${launch} hook BeforeAgent --host gemini`) : [];
  const previousBeforeAgents = [...previousGeminiBeforeAgents, ...previousLaunchBeforeAgents];
  let staging: string | undefined;
  try {
    const argv = suiteEntry ? null : command(target, c);
    if (suiteEntry) {
      // Suite owns MCP, including when a hook shares this file. Only reapply hook edits to the live record.
      if (target === "qwen" || target === "gemini") {
        const liveMcp = mcpRecord(target, expected[0]!);
        if (!isDeepStrictEqual(mcpRecord(target, changes[0]!.before), liveMcp))
          changes[0]!.before = putMcpRecord(target, changes[0]!.before, liveMcp);
        changes[0]!.after = changes[0]!.before;
      } else changes[0]!.after = changes[0]!.before = expected[0]!;
    }
    else if (argv && prior?.intent === intent(c, target)) {
      changes[0]!.after = putMcpRecord(target, changes[0]!.after, mcpRecord(target, prior.changes[0]!.after));
    } else if (argv) {
      staging = mkdtempSync(join(realPath(tmpdir()), "amem-setup-"));
      const { env, staged } = stagingEnvironment(c, target, options, staging);
      for (let i = 0; i < changes.length; i++) if (expected[i]!.bytes !== null) write(staged.paths[target][i]!, expected[i]!);
      if (!options.native) verifyNativeMcp(target, env, staging);
      const text = expected[0]!.bytes === null ? "" : Buffer.from(expected[0]!.bytes!, "base64").toString("utf8");
      const document = target === "codex" ? toml(text) : json(expected[0]!);
      const servers = document[target === "codex" ? "mcp_servers" : "mcpServers"];
      if (servers && Object.hasOwn(record(servers), "amem")) (options.native ?? native)(target === "gemini" ? [...GEMINI_REMOVE] : [target, "mcp", "remove", ...(target === "claude" || target === "qwen" ? ["--scope", "user"] : []), "amem"], env, staging);
      (options.native ?? native)(argv, env, staging);
      changes[0]!.after = { ...read(staged.paths[target][0]!), mode: changes[0]!.before.mode };
      if (changes[0]!.after.bytes === null) throw Error(`${target} native registration produced no configuration`);
      const installedText = Buffer.from(changes[0]!.after.bytes!, "base64").toString("utf8");
      let installed: Record<string, unknown>, installedServer: Record<string, unknown>;
      try {
        installed = target === "codex" ? toml(installedText) : json(changes[0]!.after);
        installedServer = record(record(installed[target === "codex" ? "mcp_servers" : "mcpServers"]).amem);
      } catch { throw Error(`${target} native registration produced invalid configuration; no configuration published`); }
      if (installedServer.command !== c.bun || !isDeepStrictEqual(installedServer.args, mcpArgs(c)) || installedServer.enabled === false) throw Error(`${target} native registration did not produce the planned amem server`);
      if (target === "claude") installedServer.env = { AMEM_ORIGIN_HOST: "claude" };
      const serverKey = target === "codex" ? "mcp_servers" : "mcpServers";
      const withoutAmem = (value: Record<string, unknown>) => { const copy = { ...value }, servers = { ...record(value[serverKey] ?? {}) }; delete servers.amem; copy[serverKey] = servers; return copy; };
      const originalUnrelated = withoutAmem(document), installedUnrelated = withoutAmem(installed);
      if (target === "codex") {
        // Restore the omitted default only in this detached comparison, never in native output.
        const originalServers = record(originalUnrelated[serverKey]), installedServers = record(installedUnrelated[serverKey]);
        for (const [name, value] of Object.entries(originalServers)) {
          if (!Object.hasOwn(installedServers, name)) continue;
          const before = record(value), after = installedServers[name];
          if (typeof before.command === "string" && Object.hasOwn(before, "args") && Array.isArray(before.args) && before.args.length === 0
              && after && typeof after === "object" && !Array.isArray(after) && !Object.hasOwn(after, "args")) {
            installedServers[name] = { ...after, args: [] };
          }
        }
      }
      if (!isDeepStrictEqual(originalUnrelated[serverKey], installedUnrelated[serverKey])) throw Error(`${target} native registration changed unrelated MCP servers; no configuration published`);
      if (target === "codex") {
        if (!isDeepStrictEqual(originalUnrelated, installedUnrelated)) throw Error("codex native registration changed unrelated settings; no configuration published");
        changes[0]!.after = putMcpRecord(target, changes[0]!.before, installedServer);
      } else {
        // Keep all unrelated JSON settings from the original; use only the CLI-generated server record.
        // Qwen's restored image also retires its previous managed hook on a runtime upgrade.
        const kept = target === "qwen" && !c.executable ? json(changes[0]!.before) : document;
        kept.mcpServers = { ...record(kept.mcpServers ?? {}), amem: installedServer };
        changes[0]!.after = objectImage(kept, changes[0]!.before);
      }
    } else if (target === "agy") {
      changes[0]!.after = putMcpRecord(target, changes[0]!.after, { command: c.bun, args: mcpArgs(c), cwd: c.workspace!.root });
    } else if (target === "jcode") {
      // Shared native pools use the daemon cwd; amem must bind the calling session's project.
      changes[0]!.after = putMcpRecord(target, changes[0]!.after, { command: c.bun, args: mcpArgs(c), shared: false });

    } else if (target === "opencode") {
      // `opencode mcp add` is interactive for local servers and has no remove; edit the owned entry directly.
      changes[0]!.after = putMcpRecord(target, changes[0]!.after, opencodeServer(c.bun, mcpArgs(c)));
    } else {
      changes[0]!.after = putMcpRecord(target, changes[0]!.after, { command: c.bun, args: mcpArgs(c) });
    }
    if (!c.executable) {
      if (target === "jcode") changes[1]!.after = putJcodeHooks(changes[1]!.before, jcodeHookCommand(c.bun, c.entry), previous.map(runtime => jcodeHookCommand(runtime.bun, runtime.entry)));
      const capture = (kind: string) => `${quote(c.bun)} --smol ${quote(c.entry)} ingest ${kind} --json`;
      if (target === "claude") changes[1]!.after = hookDocument(changes[1]!.before, HOOK_EVENTS, event => `${quote(c.bun)} --smol ${quote(c.entry)} hook ${event}`, 1, event => oldLaunches.map(launch => `${launch} hook ${event}`));
      if (target === "codex") {
        changes[1]!.after = hookDocument(changes[1]!.before, ["SessionEnd"], () => capture("codex"), 3, () => [...priorCaptures(oldLaunches, "codex"), ...strays]);
        changes[1]!.after = hookDocument(changes[1]!.after, ["SessionStart"], () => plannedHooks(c, "codex")[1]!.command, 1, () => [
          ...previousStarts,
        ]);
      }
      // Qwen's user MCP and hooks share settings.json: publish and journal one combined image.
      if (target === "qwen") {
        changes[0]!.after = hookDocument(changes[0]!.after, ["SessionEnd"], () => capture("qwen"), 3, () => [...priorCaptures(oldLaunches, "qwen"), ...strays]);
        const start = plannedHooks(c, "qwen").find(hook => hook.event === "SessionStart")!;
        changes[0]!.after = hookDocument(changes[0]!.after, ["SessionStart"], () => start.command, start.timeout, () => previousStarts);
      }
      // Gemini's MCP entry and hooks share settings.json; one combined image is journaled.
      if (target === "gemini" && c.geminiHook() === true) {
        const hooks = plannedHooks(c, "gemini"), end = hooks.find(hook => hook.event === "SessionEnd")!, beforeAgent = hooks.find(hook => hook.event === "BeforeAgent")!;
        changes[0]!.after = hookDocument(changes[0]!.after, ["SessionEnd"], () => end.command, end.timeout,
          () => [...oldLaunches.map(launch => `${launch} ingest gemini --hook-input --json`), ...strays]);
        changes[0]!.after = hookDocument(changes[0]!.after, ["BeforeAgent"], () => beforeAgent.command, beforeAgent.timeout, () => previousBeforeAgents);
      }
      if (target === "kimi") {
        const old = changes[1]!.before.bytes === null ? "" : Buffer.from(changes[1]!.before.bytes!, "base64").toString("utf8");
        const parsed = toml(old), rawHooks = parsed.hooks ?? [];
        if (!Array.isArray(rawHooks)) throw Error("Kimi hooks must be an array");
        let hooks: unknown[] = rawHooks;
        const retireCaptures = [...priorCaptures(oldLaunches, "kimi"), ...strays];
        const start = plannedHooks(c, "kimi").find(hook => hook.event === "SessionStart")!;
        if (retireCaptures.length || previousStarts.length) hooks = hooks.filter(h => {
          const row = record(h);
          const retiringCapture = row.event === "SessionEnd" && retireCaptures.includes(String(row.command));
          const retiringStart = row.event === "SessionStart" && previousStarts.includes(String(row.command));
          if (!retiringCapture && !retiringStart) return true;
          if ((retiringStart ? row.matcher !== start.matcher : ![undefined, "", "*"].includes(row.matcher as string | undefined))
            || row.timeout !== (retiringStart ? start.timeout : 3)
            || Object.keys(row).some(key => !["event", "command", "matcher", "timeout"].includes(key)))
            throw Error("previous-runtime hook settings are customized; review hook configuration before retrying setup");
          return false;
        });
        const retired = updateTomlArray(old, ["hooks"], hooks);
        if (!hooks.some(h => record(h).event === "SessionEnd" && record(h).command === capture("kimi"))) hooks.push({ event: "SessionEnd", command: capture("kimi"), timeout: 3 });
        if (!hooks.some(h => { const row = record(h); return row.event === start.event && row.command === start.command && row.matcher === start.matcher && row.timeout === start.timeout; }))
          hooks.push({ event: start.event, command: start.command, matcher: start.matcher, timeout: start.timeout });
        changes[1]!.after = image(updateTomlArray(retired, ["hooks"], hooks), changes[1]!.before.mode);
      }
      if (target === "pi") {
        const content = piExtension(c.bun, c.entry);
        if (!prior && changes[1]!.before.bytes !== null && changes[1]!.before.bytes !== image(content).bytes
          && !previous.some(runtime => changes[1]!.before.bytes === image(piExtension(runtime.bun, runtime.entry)).bytes)
          && !strays.length) throw Error("Pi amem-session extension already exists and is not this setup's file; inspect it, move your changes to another extension file or remove it, then rerun setup");
        changes[1]!.after = image(content, changes[1]!.before.mode);
      }
    }
    if (suiteEntry) {
      for (const [i, change] of changes.entries()) {
        const live = expected[i]!;
        if (sameImage(change.after, live)) continue;
        const parse = target === "kimi" && i === 1 || target === "jcode" && i === 1
          ? (value: Image) => toml(Buffer.from(value.bytes ?? "", "base64").toString("utf8")) : json;
        if (target !== "pi" && change.after.bytes !== null && live.bytes !== null && isDeepStrictEqual(parse(change.after), parse(live))) change.after = live;
      }
    }
    if (suiteEntry && prior?.phase === "applied" && prior.intent === intent(c, target, true)
      && changes.every((change, i) => sameImage(change.after, expected[i]!)))
      return { value: prior, expected, publish: expected, unchanged: true };
    const publish = changes.map(change => change.after);
    if (suiteEntry) {
      // The strict placement receipt reader expects a generated launcher in after. Keep that
      // compatibility image separate from the live bytes, which keep the suite shim.
      const launcher = target === "opencode" ? opencodeServer(c.bun, ["--smol", suiteEntry, "mcp"])
        : { command: c.bun, args: ["--smol", suiteEntry, "mcp"] };
      changes[0]!.after = putMcpRecord(target, changes[0]!.after, launcher);
    }
    if (publish.some(after => after.bytes !== null && Buffer.from(after.bytes, "base64").byteLength > MAX))
      throw Error("planned setup configuration exceeds the size bound; no configuration published");
    // Never publish an image that this installer's own read/undo boundary cannot reopen.
    if (changes.some(change => change.after.bytes !== null && Buffer.from(change.after.bytes, "base64").byteLength > MAX)) throw Error("planned setup configuration exceeds the size bound; no configuration published");
    return { value: { version: (c.executable ? prior?.version === 2 : !!(previous.length || strays.length) && changes.some((change, index) => retiresOriginalHook(target, index, change.before, change.after))) ? 2 : 1, target, intent: intent(c, target, !!suiteEntry), phase: "prepared", changes, ...(prior?.createdDirectory ? { createdDirectory: prior.createdDirectory } : {}) }, expected, publish, unchanged: false, ...(setAside ? { setAside } : {}) };
  } finally { if (staging) rmSync(staging, { recursive: true, force: true }); }
}
function save(c: ReturnType<typeof context>, value: Receipt): void { write(journal(c, value.target), image(JSON.stringify(value) + "\n")); }
function available(c: ReturnType<typeof context>, target: SetupTarget, options: SetupContext): boolean { return target === "agy" || !!options.native || Bun.which(target, { PATH: c.env.PATH ?? process.env.PATH }) !== null; }
export interface SetupApplyResult { skills?: SetupSkillResult[]; applied: SetupTarget[]; unchanged: SetupTarget[]; skipped?: { target: SetupTarget; reason: string }[]; warnings?: string[] }
function skillResults(c: ReturnType<typeof context>, targets: SetupTarget[], mode: "preview" | "apply" | "undo", requested: SetupPlan["mode"] = mode, prior?: SetupSkillResult[]): SetupSkillResult[] {
  return targets.flatMap((target): SetupSkillResult[] => {
    const retry = `amem setup ${target} ${requested === "undo" ? "--undo" : "--apply"}${requested !== "undo" && c.root ? ` --root ${quote(c.root.path)}` : ""}`;
    try {
      const root = skillRoot(target, c.env, c.home);
      if (!root) return [];
      const planned = prior?.find(row => row.target === target)?.report;
      if (mode === "apply" && planned?.actions.every(action => action.change === "refused")) return [{ target, report: planned }];
      const expected = mode === "apply" && planned ? { root: planned.root, ...(planned.linkedFrom ? { linkedFrom: planned.linkedFrom } : {}) } : undefined;
      return [{ target, report: installSkills(root, mode, c.root?.path, c.root?.version, retry, c.env, expected) }];
    }
    catch (error) { return [{ target, refused: true, reason: `${error instanceof Error ? error.message : String(error)}; inspect and retry ${retry}` }]; }
  });
}
/** Claim only a directory this invocation actually created, never one merely absent at preview. */
function prepareCreatedDirectory(c: ReturnType<typeof context>, value: Receipt): void {
  if (value.target !== "agy") return;
  const dir = dirname(c.paths.agy[0]!); names(dir);
  try { mkdirSync(dir, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return; throw error; }
  // ponytail: mkdir/lstat and lstat/rmdir below cannot exclude external namespace swaps.
  // Descriptor-relative conditional removal or a shared writer lock is the upgrade.
  const stat = lstatSync(dir); value.createdDirectory = { dev: stat.dev, ino: stat.ino };
  // ponytail: a crash between mkdir and this save can leave an empty directory unclaimed.
  // A durable filesystem intent protocol is the upgrade; never guess ownership during undo.
  save(c, value);
}
function removeCreatedDirectory(c: ReturnType<typeof context>, value: Receipt): void {
  if (value.target !== "agy" || !value.createdDirectory) return; // Legacy receipts prove no directory ownership.
  const dir = dirname(c.paths.agy[0]!), stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat?.isDirectory() || stat.isSymbolicLink() || stat.dev !== value.createdDirectory.dev || stat.ino !== value.createdDirectory.ino) return;
  try { rmdirSync(dir); } // Atomic empty-only removal also preserves files added after the identity check.
  catch (error) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
}
function contextForPlan(plan: SetupPlan, options: SetupContext) {
  const c = context(options, plan.targets.includes("agy") ? workspaceBinding(options) : undefined);
  if (c.workspace) {
    const action = plan.actions.find(action => action.target === "agy");
    if (!action || action.cwd !== c.workspace.root || !isDeepStrictEqual(action.files, c.paths.agy)) throw Error("Antigravity workspace changed since preview");
  }
  return c;
}
function publishGuard(c: ReturnType<typeof context>, target: SetupTarget, options: SetupContext) {
  return target === "agy" ? (file: string) => { options.beforePublish?.(file); c.workspace!.assertCurrent(); } : options.beforePublish;
}
/** CLI-owned unrelated fields remain live. */
function applyUnlocked(plan: SetupPlan, options: SetupContext = {}): SetupApplyResult {
  const c = contextForPlan(plan, options), skipped: { target: SetupTarget; reason: string }[] = [];
  const targets = plan.targets.filter(target => { if (available(c, target, options)) return true; if (plan.targets.length === 1) throw Error(`${target} CLI is not installed`); skipped.push({ target, reason: "CLI not installed" }); return false; });
  refuseUncheckedSuite(c, targets, options); // Again under the lock: the host's MCP record may have changed since the first check.
  const managed = new Set<SetupTarget>();
  const prepared = targets.flatMap(target => {
    const live = suiteBinding(c, target);
    const planned = plan.actions.find(action => action.target === target)?.suiteManaged;
    if (!!live !== !!planned) throw Error("setup configuration changed during preparation");
    if (!live) return [prepare(c, target, options)];
    if (!live.entry) throw Error(UNVERIFIED_SUITE);
    managed.add(target);
    const item = prepare(c, target, options, live.entry);
    if (!isDeepStrictEqual(suiteBinding(c, target, item.expected[0]), live)) throw Error("setup configuration changed during preparation");
    return [item];
  });
  for (const item of prepared) if (!item.unchanged) for (let i = 0; i < item.value.changes.length; i++) if (!sameImage(read(item.value.changes[i]!.path), item.expected[i]!)) throw Error("setup configuration changed during preparation");
  const applied: SetupTarget[] = [], unchanged: SetupTarget[] = [];
  for (const item of prepared) {
    const value = item.value;
    if (value.target === "agy") c.workspace!.assertCurrent();
    if (item.unchanged) { unchanged.push(value.target); continue; }
    if (item.setAside) setReceiptAside(item.setAside);
    save(c, value);
    prepareCreatedDirectory(c, value);
    for (let i = 0; i < value.changes.length; i++) { const change = value.changes[i]!; if (!sameImage(item.expected[i]!, item.publish[i]!)) write(change.path, item.publish[i]!, item.expected[i]!, publishGuard(c, value.target, options)); }
    value.phase = "applied"; save(c, value); applied.push(value.target);
  }
  const skills = c.executable ? [] : skillResults(c, targets.filter(target => !managed.has(target) && !suiteBinding(c, target)), "apply", "apply", plan.skills);
  return { applied, unchanged, ...(skills.length ? { skills } : {}), ...(skipped.length ? { skipped } : {}) };
}
/** Byte-exact for untouched files, otherwise remove/restore only this installer's owned entries. */
function undoUnlocked(plan: SetupPlan, options: SetupContext = {}): { restored: SetupTarget[]; skills?: SetupSkillResult[] } {
  const c = contextForPlan(plan, options);
  const managed = new Set(plan.targets.filter(target => suiteBinding(c, target)));
  const receipts = plan.targets.map(target => receipt(c, target, false)).filter((value): value is Receipt => !!value);
  for (const value of receipts) {
    const suiteOwned = !!suiteReceiptRuntime(value.target, value.changes[0]!);
    if (managed.has(value.target) && !suiteOwned) {
      throw Error(`agent-suite manages MCP and skills; run amem setup ${value.target} --apply to update the setup receipt before undo`);
    }
    if (suiteOwned) managed.add(value.target);
  }
  const pending = receipts.map(value => ({ value, files: value.changes.map((change, index) => { const expected = read(change.path); return { change, expected, restored: restoreChange(value, change, index, expected) }; }) }));
  for (const item of pending) for (const file of item.files) if (!sameImage(read(file.change.path), file.expected)) throw Error("setup configuration changed during undo preparation");
  for (const item of pending) { if (item.value.target === "agy") c.workspace!.assertCurrent(); for (const file of item.files) if (!sameImage(file.expected, file.restored)) write(file.change.path, file.restored, file.expected, publishGuard(c, item.value.target, options)); removeCreatedDirectory(c, item.value); rmSync(journal(c, item.value.target)); }
  const skills = c.executable ? [] : skillResults(c, plan.targets.filter(target => !managed.has(target) && !suiteBinding(c, target)), "undo");
  return { restored: receipts.map(value => value.target), ...(skills.length ? { skills } : {}) };
}

function withSetupLock<T>(options: SetupContext, run: () => T): T {
  const c = context(options); names(c.state); mkdirSync(c.state, { recursive: true, mode: 0o700 });
  if (lstatSync(c.state).mode & 0o077) throw Error("setup backup directory must be private");
  return withDirectoryLock(c.state, run);
}

function withDirectoryLock<T>(dir: string, run: () => T): T {
  const file = join(dir, "setup.lock"), signature = processSignature(process.pid);
  if (!signature) throw Error("setup process identity unavailable");
  let fd: number;
  try { fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const original = read(file), owner = original.bytes && record(JSON.parse(Buffer.from(original.bytes, "base64").toString("utf8")));
    if (!owner || !Number.isSafeInteger(owner.pid) || Number(owner.pid) <= 0 || typeof owner.signature !== "string") throw Error("setup is busy or its lock is unreadable");
    const live = processLiveness(Number(owner.pid)), actual = live === "live" ? processSignature(Number(owner.pid)) : undefined;
    const stale = live === "gone" || live === "live" && actual !== undefined && actual !== owner.signature;
    if (!stale || digest(read(file)) !== digest(original)) throw Error("setup is busy; retry after the active setup exits");
    rmSync(file); fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  }
  const token = JSON.stringify({ pid: process.pid, signature, nonce: randomUUID() });
  try { writeFileSync(fd, token); fsyncSync(fd); return run(); }
  finally { closeSync(fd); if (read(file).bytes === Buffer.from(token).toString("base64")) rmSync(file); }
}
export function retireSetupReceipt(target: SetupTarget, options: Omit<SetupContext, "confirm"> & { confirm?: boolean } = {}): {
  target: SetupTarget; state: "eligible" | "retired" | "absent"; confirmCommand?: string;
} {
  const { confirm, ...setupOptions } = options;
  const workspace = target === "agy" ? workspaceBinding(setupOptions) : undefined;
  const c = context(setupOptions, workspace), file = journal(c, target), home = dirname(c.state);
  const retry = `run amem setup ${target} --retire-receipt again`;
  const stamp = (path: string, kind: "directory" | "file") => {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat) return undefined;
    if (stat.uid !== BigInt(process.getuid?.() ?? -1) || (stat.mode & 0o077n) !== 0n
      || (kind === "directory" ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n))
      throw Error(`the ${target} receipt path is unsafe. Run amem doctor to inspect ownership and permissions`);
    return kind === "directory" ? `${stat.dev}:${stat.ino}` : receiptStamp(stat);
  };
  const inspect = () => {
    const homeStamp = stamp(home, "directory"), directory = stamp(c.state, "directory");
    if (!homeStamp || !directory) return;
    const identity = stamp(file, "file");
    if (!identity) return;
    let value: Receipt | undefined;
    let runtime: ReturnType<typeof receiptLauncher>;
    try {
      value = receipt(c, target, false, true);
      runtime = value?.phase === "applied" ? receiptLauncher(value) : undefined;
    } catch {
      throw Error(`the ${target} setup receipt cannot be verified. Run amem doctor to inspect it`);
    }
    if (!value || !runtime) throw Error(`the ${target} setup receipt lacks an applied launcher. Run amem doctor to inspect it`);
    if (!recordedInstallAbsent(runtime.entry))
      throw Error(`the ${target} receipt's recorded install is still present or its absence cannot be verified. Run amem doctor to inspect it`);
    const suiteRoot = resolveSuiteWriterRoot(value, basename(file), runtime.entry, c.env, { remaining: 32 * 1024 * 1024 });
    if (!suiteRoot) throw Error(`the ${target} MCP and hook wiring does not all resolve to agent-suite. Run amem doctor to inspect it`);
    const marker = placementMarkerState(home);
    if (marker === "unverified" || marker === "placement" && !isAdmittedSuitePlacementWriter(home, suiteRoot, c.env))
      throw Error(`the ${target} agent-suite writer cannot be verified for this placement home. Run amem doctor to inspect it`);
    workspace?.assertCurrent();
    if (stamp(home, "directory") !== homeStamp || stamp(c.state, "directory") !== directory || stamp(file, "file") !== identity
      || !recordedInstallAbsent(runtime.entry))
      throw Error(`the ${target} setup receipt or recorded install changed. Please ${retry}`);
    return { homeStamp, directory, identity, suiteRoot, entry: runtime.entry };
  };
  const preview = inspect();
  if (!preview) return { target, state: "absent" };
  if (!confirm) return { target, state: "eligible", confirmCommand: `amem setup ${target} --retire-receipt --confirm` };
  return withSetupLock(setupOptions, () => {
    const current = inspect();
    if (!isDeepStrictEqual(preview, current)) throw Error(`the ${target} setup receipt or suite wiring changed. Please ${retry}`);
    const fd = openSync(c.state, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const dir = fstatSync(fd, { bigint: true });
      if (`${dir.dev}:${dir.ino}` !== preview.directory || stamp(c.state, "directory") !== preview.directory
        || stamp(file, "file") !== preview.identity || !recordedInstallAbsent(preview.entry))
        throw Error(`the ${target} setup receipt or recorded install changed. Please ${retry}`);
      unlinkSync(file);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    return { target, state: "retired" };
  });
}

export function applySetup(plan: SetupPlan, options: SetupContext = {}): SetupApplyResult {
  if (plan.targets.includes("jcode")) assertJcodeHome(options.env ?? process.env);
  if (plan.targets.includes("agy") || compiledBuild()) refuseUncheckedSuite(contextForPlan(plan, options), plan.targets, options);
  const result = withSetupLock(options, () => applyUnlocked(plan, options));
  // #551 AC2: `--apply` prints only this result, so the plan's placement warning is repeated on the receipt.
  return plan.placementWriter ? { ...result, warnings: [plan.placementWriter] } : result;
}
/** #751: hosts whose skill root `skillRoot` resolves; the only targets `amem skills remove` accepts. */
export const SKILL_REMOVE_TARGETS = ["claude", "codex", "kimi", "qwen"] as const;
/**
 * #751 `amem skills remove <host>`: the skills-only hand-over. It previews unless `apply`, and removes only directories whose
 * `.amem-skill.json` marker verifies against the tree (installSkills' undo checks). It never reads or writes a host config,
 * hook, MCP entry or setup receipt; apply holds the transient setup lock so it cannot interleave with setup.
 */
export function removeSkills(target: string, apply: boolean, options: SetupContext = {}): SetupSkillResult[] {
  if (!(SKILL_REMOVE_TARGETS as readonly string[]).includes(target)) throw Error(`amem skills remove refuses ${target}: it has no amem skill root; run amem skills remove claude|codex|kimi|qwen`);
  const run = (): SetupSkillResult[] => {
    const host = target as SetupTarget, retry = `amem skills remove ${host} --apply`;
    try {
      const env = options.env ?? process.env, root = skillRoot(host, env, realPath(resolve(env.HOME?.trim() || homedir())));
      if (!root) throw Error(`${host} has no amem skill root; run amem skills remove claude|codex|kimi|qwen`);
      return [{ target: host, report: installSkills(root, apply ? "undo" : "undo-preview", undefined, undefined, retry, env) }];
    } catch (error) { return [{ target: host, refused: true, reason: `${error instanceof Error ? error.message : String(error)}; inspect and retry ${retry}` }]; }
  };
  return apply ? withSetupLock(options, run) : run();
}
export function undoSetup(plan: SetupPlan, options: SetupContext = {}): { restored: SetupTarget[]; skills?: SetupSkillResult[] } {
  if (plan.targets.includes("jcode")) assertJcodeHome(options.env ?? process.env);
  if (plan.targets.includes("agy")) contextForPlan(plan, options);
  return withSetupLock(options, () => undoUnlocked(plan, options));
}

interface SetupRenderOptions { columns?: number; verbose?: boolean; writerCommands?: readonly string[] }
type SetupResult = SetupApplyResult | { restored: SetupTarget[]; skills?: SetupSkillResult[] };

function setupHookSummary(hooks: SetupPlan["actions"][number]["hooks"]): string {
  const events = hooks.map(hook => hook.event).join(", ");
  if (hooks.length === 1) return `${events}: ${hooks[0]!.command} (timeout ${hooks[0]!.timeout})`;
  const templates = hooks.map(hook => hook.command.endsWith(` ${hook.event}`) ? `${hook.command.slice(0, -hook.event.length)}<event>` : hook.command);
  const first = templates[0];
  return first !== undefined && templates.every(value => value === first) && hooks.every(hook => hook.timeout === hooks[0]!.timeout)
    ? `${events}; ${first} (timeout ${hooks[0]!.timeout})` : `${events}; commands differ (see --verbose or --json)`;
}

/** Human-only shortening; --json retains the exact path and command bytes. */
function setupDisplay(value: string, columns?: number): string {
  const limit = columns === undefined ? undefined : Math.max(12, columns - 30);
  if (limit === undefined) return singleLine(value);
  return singleLine(value).replace(/\S+/g, token => {
    if (cellWidth(token) <= limit) return token;
    const graphemes = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(token)].map(item => item.segment);
    let left = "", right = ""; const budget = limit - 3;
    while (graphemes.length && cellWidth(left) < Math.floor(budget / 2)) left += graphemes.shift();
    while (graphemes.length && cellWidth(left + "..." + graphemes.at(-1) + right) <= limit) right = graphemes.pop() + right;
    return left + "..." + right;
  });
}

function setupWriterCommands(plan: SetupPlan): string[] {
  if (!plan.placementWriter) return [];
  try {
    // The plan's receipt uses the same resolved memory home as setup, including HOME-only contexts.
    const receipt = plan.actions[0]?.receipt;
    if (!receipt) return ["amem doctor"];
    const home = dirname(dirname(receipt)), roots = readEffectiveSyncPlacementWriters(home).roots;
    if (!roots) return ["amem doctor"];
    const root = plan.root?.path ?? realPath(fileURLToPath(new URL("..", import.meta.url)));
    const all = [...new Set([...roots, ...readSetupWriterRoots(home), root].map(realPath))].sort();
    if (all.some(value => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value))) return ["amem doctor"];
    const flags = all.map(value => `--writer-root ${quote(value)}`).join(" ");
    return [`amem migrate --sync-placement --dry-run ${flags}`, `amem migrate --sync-placement --apply ${flags}`,
      `amem migrate --sync-placement --checkpoint ${flags} --out checkpoint-plan.json`, "amem migrate --sync-placement --checkpoint --confirm --plan checkpoint-plan.json"];
  } catch { return ["amem doctor"]; }
}

function renderSetup(plan: SetupPlan, result: SetupResult | undefined, s: Style, options: SetupRenderOptions = {}): string {
  const report = new Report(options.columns, s.ascii, { keepTokensWhole: true });
  const verb = plan.mode, changed = new Set(result && "applied" in result ? result.applied : result && "restored" in result ? result.restored : plan.actions.filter(action => action.mcpChange !== "unchanged" || action.suiteManaged?.receiptUpdate).map(action => action.target));
  const skipped = new Map<SetupTarget, string>(result && "skipped" in result ? result.skipped?.map(row => [row.target, row.reason]) : !result && plan.mode !== "undo" ? plan.actions.filter(action => !action.available).map(action => [action.target, "CLI not installed"]) : []);
  const skills = result?.skills ?? plan.skills ?? [], warnings = plan.notes.filter(note => (note.startsWith("WARNING:") || note.includes("detected:") || note.includes("version-specific") && changed.size > 0) && note !== plan.placementWriter);
  let warningCount = 0;
  const counts = { notChecked: 0, toChange: 0, applied: 0, unchanged: 0, skipped: 0, restored: 0, nothing: 0 };
  report.header("amem", "Setup"); report.line(`${verb}: ${plan.targets.length} target${plan.targets.length === 1 ? "" : "s"}`);
  if ((plan.mode !== "undo" && plan.placementWriter) || warnings.length) {
    report.section("Attention");
    if (plan.mode !== "undo" && plan.placementWriter) {
      const writerCommands = options.writerCommands ?? ["amem doctor"];
      warningCount++; // #927: the cause comes from the same note --json prints; a renewal command that could not be built only changes the next step.
      const outside = plan.placementWriter.includes("outside the active") || plan.placementWriter.includes("not yet in the active");
      report.bullet("warn", outside ? writerCommands[0] === "amem doctor"
        ? "This install root is outside the active placement writer inventory; sync may refuse until it is renewed. The renewal command could not be built here safely; amem doctor shows why."
        : "This install root is outside the active placement writer inventory; sync may refuse until it is renewed."
        : "The active placement writer inventory could not be verified.");
      for (const command of writerCommands) report.next(command);
    }
    const versionWarnings = warnings.filter(note => /layout verified on/.test(note));
    if (versionWarnings.length) { warningCount++; report.bullet("warn", `${versionWarnings.length} client version${versionWarnings.length === 1 ? " differs" : "s differ"} from a verified layout; native validation remains enabled.`); }
    for (const warning of [...new Set(warnings.filter(note => !versionWarnings.includes(note)))]) { warningCount++; report.bullet("warn", setupDisplay(warning.replace(/^WARNING:\s*/, ""), options.columns)); }
  }
  for (const action of plan.actions) {
    report.section(action.target);
    const reason = skipped.get(action.target) ?? (!result && plan.mode !== "undo" && !action.available ? "CLI not installed" : undefined);
    const state = reason ? `skipped: ${reason}` : action.suiteManaged ? "unchanged (agent-suite managed)" : plan.mode === "undo" && action.mcpChange === "unchanged" ? "no setup receipt; nothing to restore" : result ? changed.has(action.target) ? plan.mode === "undo" ? "restored" : "applied" : "unchanged" : action.mcpChange === "unchanged" ? "unchanged" : `${action.mcpChange}: ${action.state}`;
    const rows: [string, string][] = [["MCP", state]];
    if (!reason) {
      if (action.suiteManaged) rows.push(["Setup", action.state]);
      if (action.version) rows.push(["Version", `${action.version.output === null ? "unknown" : action.version.verified && action.version.matches === null ? `unrecognised (${action.version.output})` : action.version.output}; ${action.version.verified ? `verified ${action.version.verified}` : "unverified"}`]);
      if (plan.root) rows.push(["Install", setupDisplay(`${plan.root.path} (amem ${plan.root.version})`, options.columns)]);
      if (action.files.length) rows.push(["Files", action.files.map(file => setupDisplay(file, options.columns)).join(", ")]);
      if (action.cwd) rows.push(["Directory", setupDisplay(action.cwd, options.columns)]);
      rows.push(["Receipt", setupDisplay(action.receipt, options.columns)]);
      if (!result && action.available && action.registration) rows.push(["Command", setupDisplay(action.registration.map(quote).join(" "), options.columns)]);
      if (action.hooks.length) rows.push(["Hooks", setupDisplay(setupHookSummary(action.hooks), options.columns)]);
      for (const removal of action.removes ?? []) rows.push(["Remove", setupDisplay(`${removal.event}: ${removal.command} (in ${removal.file})`, options.columns)]);
    }
    const skill = skills.find(row => row.target === action.target);
    const skillChanged = skill?.report?.actions.some(item => ["install", "replace", "remove"].includes(item.change)) === true;
    const unchecked = !reason && action.suiteManaged?.hooksChecked === false;
    if (reason) counts.skipped++;
    else if (unchecked) counts.notChecked++;
    else if (plan.mode === "undo") { if (changed.has(action.target) || skillChanged) counts.restored++; else counts.nothing++; }
    else if (result) { if (changed.has(action.target) || skillChanged) counts.applied++; else counts.unchanged++; }
    else if (changed.has(action.target) || skillChanged) counts.toChange++; else counts.unchanged++;
    if (skill?.report) {
      const changedSkills = skill.report.actions.filter(item => item.change !== "unchanged" && item.change !== "absent");
      const unchanged = skill.report.actions.filter(item => item.change === "unchanged").length;
      const summary = [...changedSkills.map(item => `${item.name} ${item.change}`), ...(unchanged ? [`${unchanged} unchanged`] : []), ...(skill.report.linkedFrom ? [`root ${setupDisplay(skill.report.root, options.columns)} (linked from ${setupDisplay(skill.report.linkedFrom, options.columns)})`] : [])];
      rows.push(["Skills", summary.join(", ") || "no changes"]);
    } else if (skill?.reason) rows.push(["Skills", skill.refused ? "refused" : "unavailable"]);
    report.kv(rows);
    if (unchecked && action.suiteManaged?.next) report.next(action.suiteManaged.next);
    if (options.verbose) for (const hook of action.hooks) report.note(singleLine(`${hook.event}: ${hook.command} (timeout ${hook.timeout})`));
    if (skill?.reason) { warningCount++; report.bullet("warn", singleLine(skill.reason)); }
    for (const item of skill?.report?.actions ?? []) if (item.reason) { warningCount++; report.bullet("warn", singleLine(`${item.name}: ${item.reason}`)); }
  }
  const actionable = plan.actions.some(action => changed.has(action.target) && (plan.mode === "undo" || action.available))
    || skills.some(row => row.report?.actions.some(item => ["install", "replace", "remove"].includes(item.change)));
  const notes = plan.notes.filter(note => note !== plan.placementWriter && !warnings.includes(note));
  const noteTargets: [RegExp, SetupTarget][] = [[/^Codex requires/, "codex"], [/^Qwen capture/, "qwen"], [/^(Jcode setup|Launch Jcode)/, "jcode"], [/^Gemini CLI setup/, "gemini"], [/^OpenCode setup/, "opencode"], [/^Antigravity MCP/, "agy"]];
  const visibleNotes = options.verbose ? notes : notes.filter(note => (plan.mode !== "undo" && noteTargets.some(([pattern, target]) => pattern.test(note) && changed.has(target) && plan.actions.some(action => action.target === target && action.available))) || plan.actions.some(action => changed.has(action.target) && note.startsWith(`${action.target}: `)) || (plan.mode !== "undo" && actionable && note.startsWith("Antigravity is repository-scoped")));
  if (visibleNotes.length) { report.section("Notes"); for (const note of [...new Set(visibleNotes)]) report.note(setupDisplay(note, options.columns)); }
  if (!result && plan.mode === "preview" && actionable) {
    if (plan.root && /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(plan.root.path)) {
      warningCount++; report.bullet("warn", "The install root contains control characters; inspect it with --json before rerunning setup.");
    } else {
      const apply = (target: string, actions: SetupPlan["actions"]) => report.next(`amem setup ${target} --apply${actions.some(action => action.state.includes("apply needs --adopt-current")) ? " --adopt-current" : ""}${plan.root ? ` --root ${quote(plan.root.path)}` : ""}`);
      // `all --apply` refuses while a host's hooks cannot be checked, so name each client that this executable can set up.
      if (plan.targets.length > 1 && counts.notChecked) {
        for (const action of plan.actions) if (action.available && action.suiteManaged?.hooksChecked !== false && (changed.has(action.target)
          || skills.some(row => row.target === action.target && row.report?.actions.some(item => ["install", "replace", "remove"].includes(item.change))))) apply(action.target, [action]);
      } else apply(plan.targets.length === 1 ? plan.targets[0]! : "all", plan.actions);
    }
  }
  const outcomes = plan.mode === "undo" ? `${counts.restored} restored, ${counts.nothing} nothing to restore`
    : result ? `${counts.applied} applied, ${counts.unchanged} unchanged, ${counts.skipped} skipped`
    : [...(counts.notChecked ? [`${counts.notChecked} not checked`] : []), ...(counts.toChange || !counts.notChecked ? [`${counts.toChange} to change`] : []), `${counts.unchanged} unchanged`, `${counts.skipped} skipped`].join(", ");
  report.line("");
  report.line(`Summary: ${outcomes}${warningCount ? `, ${warningCount} warning${warningCount === 1 ? "" : "s"}` : ""}`);
  return report.render(s.color).join("\n");
}

export function setupPlanText(plan: SetupPlan, s: Style = PLAIN, options: SetupRenderOptions = {}): string { return renderSetup(plan, undefined, s, options); }
function setupResultText(result: SetupResult, s: Style, plan: SetupPlan, options: SetupRenderOptions = {}): string { return renderSetup(plan, result, s, options); }
/** Compatibility formatter for confirmation-style callers: the raw plan under `--json`, the readable plan otherwise. */
export function setupConfirmationText(plan: SetupPlan, json: boolean, s: Style = PLAIN): string { return json ? JSON.stringify(plan, null, 2) : setupPlanText(plan, s); }

export interface AgyRefreshRow { workspace: string; change: "update" | "unchanged" | "not-checked" | "missing-workspace" | "refused"; reason?: string }
/**
 * #659: `amem setup agy --refresh [--apply]` previews, then refreshes, every applied Antigravity receipt in one run, each through the
 * same per-workspace plan and apply as `cd <workspace> && amem setup agy --apply`. Only receipted workspaces are touched; one
 * workspace's refusal is reported and never stops the others.
 */
export function refreshAgyWorkspaces(mode: "preview" | "apply", options: SetupContext = {}): { workspaces: AgyRefreshRow[]; incomplete: boolean } {
  const listed = listAgyReceiptLocations(setupMemoryHome((options.env ?? process.env) as NodeJS.ProcessEnv));
  const agent = cliAttribution()?.actor === "agent";
  const workspaces = listed.receipts.map(({ workspace }): AgyRefreshRow => {
    try {
      if (!lstatSync(workspace, { throwIfNoEntry: false })?.isDirectory())
        return { workspace, change: "missing-workspace", reason: "the repository directory no longer exists; restore it, then run amem setup agy --undo there to remove its receipt" };
      const context = { ...options, cwd: workspace };
      // Each plan must still bind exactly the receipt's workspace; one that now resolves elsewhere is that row's refusal.
      const planned = (planMode: "preview" | "apply") => {
        const plan = planSetup("agy", planMode, context);
        if (plan.actions.length !== 1 || plan.actions[0]!.cwd !== workspace) throw Error("the receipt's repository no longer resolves to the same workspace; run amem setup agy --list and repair it from that repository");
        // The agent screen `amem setup agy --apply` applies before any write, per workspace.
        if (agent && !configuredPolicy(memoryHome(options.env ?? process.env), workspace).screenStandalone(JSON.parse(JSON.stringify(plan)))) throw Error("Memory operation unavailable or refused; no partial result is shown.");
        return plan;
      };
      const preview = planned("preview");
      // #1138: a release executable cannot check a suite-managed workspace, as `amem setup agy` says there; the others still refresh.
      if (preview.actions[0]!.suiteManaged?.hooksChecked === false) {
        // Only an apply plan's npm command carries --apply, and the workspace may have changed since the preview.
        const live = (mode === "apply" ? planned("apply") : preview).actions[0]!.suiteManaged;
        if (live?.hooksChecked !== false) throw Error("the workspace's MCP configuration changed during the refresh; run amem setup agy --refresh --apply again");
        return { workspace, change: "not-checked", reason: `setup receipt not checked by this executable; in that directory run: ${live.next}` };
      }
      if (preview.actions.every(action => action.mcpChange === "unchanged")) return { workspace, change: "unchanged" };
      if (mode === "apply") applySetup(planned("apply"), context);
      return { workspace, change: "update" };
    } catch (error) { return { workspace, change: "refused", reason: singleLine((error as Error).message) }; }
  });
  return { workspaces, incomplete: listed.incomplete };
}
export function agyRefreshText(result: ReturnType<typeof refreshAgyWorkspaces>, mode: "preview" | "apply"): string {
  const verb = (row: AgyRefreshRow) => row.change === "update" && mode === "preview" ? "would update" : row.change === "update" ? "updated" : row.change === "not-checked" ? "not checked" : row.change;
  const lines = result.workspaces.map(row => `${verb(row)}: ${row.workspace}${row.reason ? ` (${row.reason})` : ""}`);
  if (!lines.length) lines.push("No Antigravity setup receipts found.");
  if (result.incomplete) lines.push("Some Antigravity setup receipts could not be listed safely; run amem setup agy --list.");
  if (mode === "preview" && result.workspaces.some(row => row.change === "update")) lines.push("Preview only; run amem setup agy --refresh --apply to update them.");
  return lines.join("\n");
}

function usesRunningInstall(options: SetupContext): boolean {
  return !compiledBuild() && !options.native && !options.entry && (!options.env || options.env === process.env);
}

// Undo still releases the owner's reference after the host is uninstalled. A no-change
// reapply has no hook edits, but still carries its installed lifecycle.
export function hookRuntimeTargets(plan: SetupPlan, options: SetupContext): SetupTarget[] {
  if (!usesRunningInstall(options) || plan.root && plan.root.path !== realPath(dirname(import.meta.dir))) return [];
  return plan.actions.filter(action => (plan.mode === "undo" || action.available) &&
    (["claude", "qwen", "codex", "kimi", "jcode"].includes(action.target) ||
      action.target === "gemini" && (plan.mode === "undo" || action.hooks.some(hook => hook.event === "BeforeAgent") ||
        action.lifecycle.startsWith("BeforeAgent ")))).map(action => action.target);
}

function hookCacheHome(env: NodeJS.ProcessEnv): string {
  let home = "";
  // Resolve the configured HOME as setup does. The scan checks descendants without following links.
  if (env.HOME && isAbsolute(env.HOME)) {
    try { home = realPath(env.HOME); }
    catch { /* Report an unavailable HOME without exposing its configured path. */ }
  }
  return home;
}

export function listHookRuntimeCache(env: NodeJS.ProcessEnv, json: boolean) {
  const result = previewHookRuntimeRetirement(hookCacheHome(env));
  const lines = [`Compiled hook cache: ${result.inspected} entries inspected (${result.complete ? "complete" : "incomplete"}).`];
  if (!result.complete) lines.push("Manual review is needed for unresolved entries or checks.");
  for (const [reason, count] of Object.entries(result.counts)) if (count) lines.push(`  ${reason}: ${count}`);
  for (const issue of result.issues) {
    lines.push(`  ${issue}`);
    if (issue === "home-unavailable") lines.push("Set HOME to an absolute path to an existing directory you own, then rerun amem setup hook-runtime --list.");
    if (issue === "cache-unavailable") lines.push("Check the hook cache ownership, private permissions and links, then rerun amem setup hook-runtime --list.");
  }
  return { result, output: json ? JSON.stringify(result, null, 2) : lines.join("\n") };
}

function hookInstallInUse(image: string, root: string): boolean {
  const name = basename(image);
  for (const field of ["comm", "args"]) {
    const result = spawnSync("/bin/ps", ["-axww", "-o", `pid=,${field}=`], {
      encoding: "utf8", timeout: 1000, maxBuffer: 1024 * 1024,
    });
    if (result.status !== 0 || !result.stdout?.trim()) return true;
    for (const line of result.stdout.trimEnd().split("\n")) {
      const row = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (!row) return true;
      const pid = Number(row[1]);
      if (pid === process.pid) continue;
      const command = row[2]!.trim();
      const comm = field === "comm" ? basename(command) : "";
      // Linux may show a truncated kernel command name. The argument list
      // also catches a launcher still running from the now missing install.
      const matches = comm === name || comm === name.slice(0, 15)
        || field === "args" && (command.includes(root + sep) || command.includes(image));
      if (matches && processLiveness(pid) !== "gone") return true;
    }
  }
  return false;
}

export function runHookRuntimeRetirement(env: NodeJS.ProcessEnv, json: boolean, fingerprint?: string) {
  const home = hookCacheHome(env);
  const retry = "Run amem setup hook-runtime --retire to preview again.";
  if (fingerprint !== undefined) {
    const result = applyHookRuntimeRetirement(home, fingerprint, withDirectoryLock, hookInstallInUse);
    const output = {
      retired: `Retired one compiled hook image and reclaimed ${result.bytes} bytes. ${retry}`,
      unchanged: "No compiled hook images retired.",
      refused: `Compiled hook retirement could not be verified. ${retry}`,
      // refusal-by-design: operator-knowledge A partly removed pair cannot establish ownership of its surviving image.
      partial: `The receipt was removed and the image needs manual review. ${retry}`,
    }[result.status];
    return { result, output: json ? JSON.stringify(result, null, 2) : output,
      ok: result.status === "retired" || result.status === "unchanged" };
  }
  const result = planHookRuntimeRetirement(home);
  const eligible = result.counts["root-removed"] + result.counts["runtime-mismatch"];
  const lines = [
    `Compiled hook retirement: ${result.inspected} inspected (${result.complete ? "complete" : "incomplete"}).`,
    `${eligible} eligible, ${result.counts.active} active, ${result.counts.manual} for manual review.`,
  ];
  if (result.fingerprint) lines.push(`Next confirmation retires at most one image (${result.bytes} bytes).`,
    `Confirm with amem setup hook-runtime --retire --confirm --fingerprint ${result.fingerprint}.`);
  else lines.push(...result.issues, "Check the cache with amem setup hook-runtime --list, then rerun amem setup hook-runtime --retire.");
  return { result, output: json ? JSON.stringify(result, null, 2) : lines.join("\n"), ok: result.complete };
}

export async function runSetup(target: string, mode: SetupPlan["mode"], options: SetupContext & { json?: boolean; style?: Style; columns?: number; verbose?: boolean } = {}): Promise<string> {
  if (target === "hook-runtime") {
    const { message: hookRuntime, status: hookRuntimeStatus } = usesRunningInstall(options) ? prepareHookRuntime(["plugin"], mode, withDirectoryLock)
      : { status: "unchanged", message: "Hook runtime not changed in an overridden setup context. Run amem setup hook-runtime from the installed CLI." };
    return options.json ? JSON.stringify({ hookRuntime, hookRuntimeStatus }, null, 2) : hookRuntime;
  }
  const plan = planSetup(target, mode, options), s = options.json ? PLAIN : options.style ?? PLAIN;
  const renderOptions: SetupRenderOptions = { columns: options.columns, verbose: options.verbose, ...(!options.json && mode !== "undo" && plan.placementWriter ? { writerCommands: setupWriterCommands(plan) } : {}) };
  if (cliAttribution()?.actor === "agent") {
    const policy = configuredPolicy(memoryHome(options.env ?? process.env), options.cwd ?? process.cwd());
    if (!policy.screenStandalone(JSON.parse(JSON.stringify(plan))) || (renderOptions.writerCommands && !policy.screenStandalone(renderOptions.writerCommands))) throw Error("Memory operation unavailable or refused; no partial result is shown.");
  }
  const targets = hookRuntimeTargets(plan, options);
  const result = mode === "preview" ? undefined : mode === "apply" ? applySetup(plan, options) : undoSetup(plan, options);
  const output = withConsole(options.json ? JSON.stringify(result ?? plan, null, 2)
    : result ? setupResultText(result, s, plan, renderOptions) : setupPlanText(plan, s, renderOptions));
  if (!targets.length) return output;
  const { message: hookRuntime, status: hookRuntimeStatus } = prepareHookRuntime(targets, mode, withDirectoryLock);
  return options.json ? JSON.stringify({ ...JSON.parse(output), hookRuntime, hookRuntimeStatus }, null, 2) : output + "\n" + hookRuntime;
  // #659: `setup all` keeps an acon plugin manifest the person already installed in step, from the same install root; it never
  // creates one, and undo leaves it to `setup console --undo`. A refresh error after setup applied is a note, never a throw.
  function withConsole(output: string): string {
    const env = options.env ?? process.env;
    if (compiledBuild() || target !== "all" || mode === "undo") return output;
    let plugin: ConsoleSetup | { error: string };
    // The inspection is part of the optional refresh: any error here, after native setup may have applied, is a note.
    try {
      plugin = consoleSetup(mode, env, plan.root ? join(plan.root.path, "src", "ui", "plugin.ts") : undefined, { existingOnly: true });
      if (plugin.change === "none") return output;
    } catch (error) { plugin = { error: `console plugin not refreshed: ${singleLine((error as Error).message)}; run amem setup console --apply after fixing it` }; }
    if (options.json) return JSON.stringify({ ...JSON.parse(output), console: plugin }, null, 2);
    return `${output}\n${"error" in plugin ? plugin.error : consoleSetupText(plugin, mode)}`;
  }
}


