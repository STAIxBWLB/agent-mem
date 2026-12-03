import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { realPath } from "./memory/platform.ts";
import type { SetupEnvironment } from "./setup-paths.ts";
import type { ConfigImage } from "./setup-owned.ts";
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

export function suiteAmemRoot(shim: string, env: SetupEnvironment, installVersion: (root: string) => string | null, requireManagedLauncher = false): string | undefined {
  const executable = isAbsolute(shim) ? resolvedPath(shim)
    : env.PATH?.split(delimiter).filter(isAbsolute).map(folder => resolvedPath(join(folder, shim))).find(Boolean);
  if (!executable || basename(dirname(executable)) !== "bin") return undefined;
  if (requireManagedLauncher) {
    // Only the suite launcher ties the shim to its own store. The direct CLI can select a store from its environment.
    if (basename(executable) !== ".asuite-launcher" || !lstatSync(executable, { throwIfNoEntry: false })?.isFile()) return undefined;
    try { accessSync(executable, constants.X_OK); } catch { return undefined; }
  }
  // ponytail: follows the on-disk shim and current layout (STAIxBWLB/agent-suite#1).
  // Use a suite-published layout version or resolver file when that layout changes.
  const current = resolvedPath(join(dirname(dirname(executable)), "pkgs", "amem", "current"));
  if (!current) return undefined;
  if (installVersion(current) !== null) return current;
  const npmRoot = resolvedPath(join(current, "node_modules", "@staix", "agent-mem"));
  return npmRoot && installVersion(npmRoot) !== null ? npmRoot : undefined;
}

export function suiteHookEntry(actual: string, expected: string): boolean {
  if (!isAbsolute(actual) || !actual.includes("/pkgs/amem/current/")) return false;
  const entry = resolvedPath(actual);
  return entry !== undefined && entry === resolvedPath(expected);
}
