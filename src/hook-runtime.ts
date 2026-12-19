import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { ownedUnwritableDirectory, realPath } from "./memory/platform.ts";

// Private to setup and the launcher. Neither the working directory nor hook input selects code.
export class RuntimeError extends Error {
  constructor(readonly reason: string) {
    super(`Hook runtime unavailable (${reason}). Check the installation and rerun amem setup hook-runtime --apply.`);
  }
}
export const runtimeError = (reason: string) => new RuntimeError(reason);
export const protocol = 2;
export const supportedRuntime = (os = process.platform, arch = process.arch) =>
  os === "darwin" && arch === "arm64" || os === "linux" && arch === "x64";
export const hash = (bytes: string | Uint8Array) => Bun.SHA256.hash(bytes, "hex");
export const fileStamp = (s: BigIntStats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.mode}`;
export const privateDir = (dir: string) => ownedUnwritableDirectory(dir) && !(lstatSync(dir).mode & 0o077);
export const runtimeDirectory = (home: string, root: string) => join(home, ".amem-hooks", hash(root));
export interface RuntimeReceipt {
  protocol: number; version: string; bun: string; platform: string; root: string;
  inputs: string[]; fingerprint: string; image: string; stamp: string; sha256: string; owners: string[];
}

export function smallFile(file: string, privateFile = false): string {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 65536 || privateFile &&
        (stat.uid !== process.getuid?.() || stat.nlink !== 1 || stat.mode & 0o077)) throw runtimeError("unsafe runtime file");
    const bytes = Buffer.alloc(stat.size + 1);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== stat.size) throw runtimeError("runtime changed during read");
    return bytes.toString("utf8", 0, stat.size);
  } finally { closeSync(fd); }
}

export function readRuntime(dir: string, repair = false): RuntimeReceipt | undefined {
  // A fresh apply may replace a corrupt *private regular file*. Never follow or replace
  // a link, or infer an image to remove from malformed data.
  const data = smallFile(join(dir, "active.json"), true);
  try { return parseReceipt(data); }
  catch (error) { if (!repair) throw error; }
}

function parseReceipt(data: string): RuntimeReceipt {
  const record: RuntimeReceipt = JSON.parse(data);
  if (record.protocol !== protocol || typeof record.image !== "string" || typeof record.sha256 !== "string" || !/^hook-[a-f0-9]{32}$/.test(record.image) ||
      !/^[a-f0-9]{64}$/.test(record.sha256) || !Array.isArray(record.owners) || !record.owners.length ||
      !record.owners.every(owner => typeof owner === "string" && /^[a-z-]+$/.test(owner)) ||
      !Array.isArray(record.inputs) || !record.inputs.includes("src/hook-entry.ts") ||
      !record.inputs.includes("src/session-brief-worker.ts") || record.inputs.length > 512) throw runtimeError("invalid runtime receipt");
  return record;
}

export function imageStamp(file: string): string {
  const s = lstatSync(file, { bigint: true });
  if (!s.isFile() || s.nlink !== 1n || s.uid !== BigInt(process.getuid!()) || (s.mode & 0o7777n) !== 0o700n) throw runtimeError("unsafe hook image");
  return fileStamp(s);
}

/** Stat the bounded input list, including directories so added files invalidate the generation.
 * Setup hashes the binary itself. Re-reading the executable on each tool call would exceed R2. */
export function fingerprint(root: string, inputs: string[]): string {
  // One hash over the same ordered receipt bytes. Inputs are bounded and validated
  // relative POSIX paths, so there is no path normalization in the per-file loop.
  let stamps = "";
  for (const name of inputs) {
    if (!/^(?:src|bin)(?:\/[\w.-]+)*$|^package\.json$/.test(name) || name.includes("..")) throw runtimeError("invalid runtime input");
    const s = lstatSync(root + "/" + name, { bigint: true });
    if (!s.isFile() && !s.isDirectory()) throw runtimeError("linked runtime input");
    stamps += name + fileStamp(s);
  }
  const bun = realPath(process.execPath);
  return hash(stamps + bun + fileStamp(lstatSync(bun, { bigint: true })));
}

export function resolveHookRuntime(root = dirname(import.meta.dir), home = process.env.HOME): string | undefined {
  try {
    if (!supportedRuntime() || !home || !isAbsolute(home) || !lstatSync(join(home, ".amem-hooks"), { throwIfNoEntry: false })) return;
    home = realPath(home);
    root = realPath(root);
    const dir = runtimeDirectory(home, root);
    if (!ownedUnwritableDirectory(home) || !privateDir(join(home, ".amem-hooks")) || !privateDir(dir)) return;
    const r = readRuntime(dir);
    if (!r || r.root !== root || r.platform !== process.platform + "-" + process.arch || r.bun !== Bun.version) return;
    const pkg = JSON.parse(smallFile(join(root, "package.json")));
    if (pkg.name !== "@staix/agent-mem" || pkg.version !== r.version || fingerprint(root, r.inputs) !== r.fingerprint) return;
    const file = join(dir, r.image);
    if (imageStamp(file) === r.stamp) return file;
  } catch { /* A missing, untrusted or stale installation uses the source hook. */ }
}
