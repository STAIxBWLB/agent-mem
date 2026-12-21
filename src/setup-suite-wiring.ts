import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { realPath } from "./memory/platform.ts";
import type { SetupEnvironment } from "./setup-paths.ts";
import { mcpLauncher, mcpRecord, type ConfigImage } from "./setup-owned.ts";
import type { SetupTarget } from "./setup-writer-roots.ts";

const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

export function readSuiteConfigImage(path: string, max: number, budget?: { remaining: number }): ConfigImage | "unsafe" | "changed" {
  let cursor = resolve(path);
  while (true) {
    try { if (lstatSync(cursor).isSymbolicLink()) return "unsafe"; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const parent = dirname(cursor); if (parent === cursor) break; cursor = parent;
  }
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { bytes: null, mode: 0o600 }; throw error; }
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || before.size > max || budget && before.size > budget.remaining) return "unsafe";
    if (budget) budget.remaining -= before.size;
    const data = Buffer.alloc(before.size + 1), size = readSync(fd, data, 0, data.length, 0), after = fstatSync(fd);
    if (size !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino || after.dev !== before.dev) return "changed";
    return { bytes: data.subarray(0, size).toString("base64"), mode: before.mode & 0o777 };
  } finally { closeSync(fd); }
}

export function suiteAmemShim(record: unknown, target: SetupTarget): string | undefined {
  if (!plain(record)) return undefined;
  const argv = target === "opencode" ? record.command
    : Array.isArray(record.args) ? [record.command, ...record.args] : undefined;
  if (!Array.isArray(argv) || argv.length !== 3) return undefined;
  const [command, verb, tool] = argv;
  return typeof command === "string" && (command === "asuite" || isAbsolute(command) && basename(command) === "asuite")
    && verb === "mcp-shim" && tool === "amem" ? command : undefined;
}

export const resolvedPath = (path: string): string | undefined => {
  try { return realPath(path); } catch { return undefined; }
};

function suiteLauncherStore(executable: string): string | undefined {
  // The direct CLI can select a store from its environment. The managed launcher belongs to its own store.
  if (basename(executable) !== ".asuite-launcher" || basename(dirname(executable)) !== "bin"
    || !lstatSync(executable, { throwIfNoEntry: false })?.isFile()) return undefined;
  try { accessSync(executable, constants.X_OK); } catch { return undefined; }
  return dirname(dirname(executable));
}

/** Read suite-owned installation evidence for the exact measured package, including nested release bundles. */
export function suiteWriterReceipt(root: string, version: string, env: SetupEnvironment): string | undefined {
  const configured = env.AGENT_SUITE_HOME?.trim() || join(env.AGENTHUB_HOME?.trim() || join(homedir(), ".agenthub"), "suite");
  if (!isAbsolute(configured)) return;
  const result = inspectSuiteReceipt(root, version, configured);
  return "bytes" in result ? result.bytes : undefined;
}

export function inspectSuiteReceipt(root: string, version: string, configured: string):
  { check: string } | { bytes: string; receipt: Record<string, unknown> } {
  let check = "store ownership and mode";
  try {
    const store = realPath(configured), info = lstatSync(store);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) return { check };
    check = "launcher";
    const launcher = join(store, "bin", ".asuite-launcher");
    const launcherInfo = lstatSync(launcher);
    if (realPath(launcher) !== launcher || suiteLauncherStore(launcher) !== store
      || launcherInfo.uid !== info.uid || (launcherInfo.mode & 0o022) !== 0) return { check };
    check = "package path";
    const [pkgs, tool, release, ...packagePath] = relative(store, root).split(sep);
    if (pkgs !== "pkgs" || !tool || !/^[a-z0-9][a-z0-9_-]*$/.test(tool)
      || !release || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(release)
      || packagePath.slice(-3).join("/") !== "node_modules/@staix/agent-mem" || realPath(root) !== root) return { check };
    const install = join(store, "pkgs", tool, release);
    if (realPath(install) !== install) return { check };
    check = "receipt";
    const receiptPath = join(install, ".suite.json"), receiptInfo = lstatSync(receiptPath);
    if (receiptInfo.uid !== info.uid || (receiptInfo.mode & 0o022) !== 0) return { check };
    const image = readSuiteConfigImage(receiptPath, 1024 * 1024);
    if (typeof image === "string" || image.bytes === null) return { check };
    const receipt: unknown = JSON.parse(Buffer.from(image.bytes, "base64").toString("utf8"));
    if (!plain(receipt) || typeof receipt.source !== "string" || !receipt.source) return { check };
    if (receipt.version !== release) return { check: "receipt version" };
    if (typeof receipt.tree_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(receipt.tree_sha256)) return { check: "tree_sha256" };
    if (!plain(receipt.resolved_versions) || receipt.resolved_versions[packagePath.join("/")] !== version) return { check: "resolved_versions" };
    return { bytes: image.bytes, receipt };
  } catch { return { check }; }
}

/** Read the agent-hub release evidence for this exact canonical amem copy. */
export function agentHubReleaseWriterReceipt(root: string, env: SetupEnvironment): string | undefined {
  try {
    if (realPath(root) !== root) return;
    const configured = env.AGENTHUB_HOME?.trim() || join(homedir(), ".agenthub");
    if (!isAbsolute(configured)) return;
    const home = realPath(configured), homeInfo = lstatSync(home, { bigint: true });
    if (homeInfo.isSymbolicLink() || !homeInfo.isDirectory()) return;
    const parts = relative(home, root).split(sep);
    const hubVersion = parts[1];
    if (parts.length !== 6 || parts[0] !== "releases" || !/^\d+\.\d+\.\d+$/.test(hubVersion ?? "")
      || !/^source-[a-f0-9]{64}$/.test(parts[2] ?? "") || parts[3] !== "node_modules"
      || parts[4] !== "@staix" || parts[5] !== "agent-mem") return;
    const uid = BigInt(process.getuid?.() ?? -1), privatePath = (path: string, directory: boolean) => {
      const stat = lstatSync(path, { bigint: true });
      if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())
        || stat.uid !== uid || (stat.mode & 0o022n) !== 0n || realPath(path) !== path) return false;
      return true;
    };
    const release = join(home, "releases"), versionDir = join(release, hubVersion!), source = join(versionDir, parts[2]!);
    const packageDir = join(source, "node_modules", "@staix", "agent-mem");
    for (const directory of [release, versionDir, source, join(source, "node_modules"), join(source, "node_modules", "@staix"), packageDir]) {
      if (!privatePath(directory, true)) return;
    }
    const registry = join(versionDir, "registry"), evidence = join(registry, "verified.json");
    if (!privatePath(registry, true) || !privatePath(evidence, false)) return;
    const image = readSuiteConfigImage(evidence, 1024 * 1024);
    if (typeof image === "string" || image.bytes === null) return;
    const record: unknown = JSON.parse(Buffer.from(image.bytes, "base64").toString("utf8"));
    if (!plain(record) || typeof record.digest !== "string" || record.digest !== parts[2]!.slice("source-".length)) return;
    return image.bytes;
  } catch { return undefined; }
}

function suiteAmemBinding(shim: string, env: SetupEnvironment, installVersion: (root: string) => string | null, requireManagedLauncher: boolean) {
  const executable = isAbsolute(shim) ? resolvedPath(shim)
    : env.PATH?.split(delimiter).filter(isAbsolute).map(folder => resolvedPath(join(folder, shim))).find(Boolean);
  if (!executable || basename(dirname(executable)) !== "bin") return;
  if (requireManagedLauncher && suiteLauncherStore(executable) === undefined) return;
  // ponytail: follows the on-disk shim and current layout (STAIxBWLB/agent-suite#1).
  // Use a suite-published layout version or resolver file when that layout changes.
  const current = join(dirname(dirname(executable)), "pkgs", "amem", "current");
  for (const path of [current, join(current, "node_modules", "@staix", "agent-mem")]) {
    const root = resolvedPath(path);
    if (root && installVersion(root) !== null) return { root, entry: join(path, "bin", "amem.js") };
  }
}

export function suiteAmemRoot(shim: string, env: SetupEnvironment, installVersion: (root: string) => string | null, requireManagedLauncher = false): string | undefined {
  return suiteAmemBinding(shim, env, installVersion, requireManagedLauncher)?.root;
}

export function suiteAmemCurrentEntry(shim: string, env: SetupEnvironment, installVersion: (root: string) => string | null): string | undefined {
  return suiteAmemBinding(shim, env, installVersion, false)?.entry;
}

/** The saved launcher is for receipt readers. A shim in the before-image identifies suite ownership. */
export function suiteReceiptRuntime(target: SetupTarget, change: { before: ConfigImage; after: ConfigImage }) {
  if (!suiteAmemShim(mcpRecord(target, change.before), target)) return;
  const runtime = mcpLauncher(mcpRecord(target, change.after), target);
  if (runtime?.entry.includes("/pkgs/amem/current/") && runtime.entry.endsWith("/bin/amem.js")) return runtime;
}

export function suiteHookEntry(actual: string, expected: string): boolean {
  if (!isAbsolute(actual) || !actual.includes("/pkgs/amem/current/")) return false;
  const entry = resolvedPath(actual);
  return entry !== undefined && entry === resolvedPath(expected);
}
