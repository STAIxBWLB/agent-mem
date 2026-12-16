import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, type BigIntStats } from "node:fs";
import { resolve } from "node:path";
import { ownedUnwritableDirectory } from "./platform.ts";

export const MAX_REVISION_FILES = 64;

/** Opt in only through an executable the person built in their own protected home. */
export function curatedRevisionHelper(home: string): string | undefined {
  if (process.platform !== "darwin" || !process.getuid || home.split("/").includes("..")) return;
  try {
    const file = resolve(home, "amem-curated-revision-v1"), uid = process.getuid();
    const st = lstatSync(file, { throwIfNoEntry: false });
    // Require the local provisioning step. A normal shared-v1 Git checkout can
    // create an executable owned by this user, but does not give it mode 0500.
    if (!st?.isFile() || st.uid !== uid || st.nlink !== 1 || (st.mode & 0o7777) !== 0o500) return;
    if (ownedUnwritableDirectory(home)) return file;
  } catch { /* Ordinary full hashing remains available. */ }
}

function identity(st: BigIntStats): string | undefined {
  if (!st.isFile() || st.nlink !== 1n || st.uid !== BigInt(process.getuid!()) || (st.mode & 0o022n)
    || st.ino <= 0n || !(st.birthtimeNs > 0n && st.mtimeNs > 0n && st.ctimeNs > 0n)
    || st.size > BigInt(Number.MAX_SAFE_INTEGER)) return;
  return [st.dev, st.ino, st.birthtimeNs, st.size, st.mtimeNs, st.ctimeNs, st.mode].join(":");
}

export interface ContentRevision { fd: number; token: string; size: number }

/** Observe one batch on read-only descriptors, bound to the names on both sides of the call.
 * The callback may hash from those same descriptors. The caller must compare a second observation
 * after that work. A data generation of zero (including an active writable mapping) proves nothing. */
export function withContentRevisions<T>(home: string, files: readonly string[], deadline: number,
  observe: (values: ContentRevision[]) => T): T | undefined {
  const fds: number[] = [];
  try {
    if (!files.length || files.length > MAX_REVISION_FILES || performance.now() >= deadline) return;
    const stats = [];
    for (const file of files) {
      const named = lstatSync(file, { bigint: true });
      const stamp = identity(named);
      if (!stamp) return;
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      fds.push(fd);
      if (identity(fstatSync(fd, { bigint: true })) !== stamp) return;
      stats.push({ fd, stamp, named, file });
    }
    const helper = curatedRevisionHelper(home);
    const timeout = Math.min(100, Math.floor(deadline - performance.now()));
    if (!helper || timeout < 1) return;
    const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
    const result = spawnSync(helper, [String(fds.length)], {
      stdio: ["ignore", "pipe", "pipe", ...fds], env: {}, cwd: "/", timeout, killSignal: "SIGKILL", maxBuffer: 16384,
    });
    const out = result.stdout;
    // AMEM921A, boot and volume UUIDs, fsid, then inode/device/generation per fd.
    if (result.error || result.status !== 0 || result.signal || result.stderr.length || performance.now() > deadline
      || out.length !== 48 + 16 * files.length || out.toString("latin1", 0, 8) !== "AMEM921A"
      || !out.subarray(8, 24).some(Boolean) || !out.subarray(24, 40).some(Boolean) || !out.subarray(40, 48).some(Boolean)) return;
    const revisions: ContentRevision[] = [];
    for (const [i, item] of stats.entries()) {
      const { fd, stamp, file, named } = item, at = 48 + 16 * i;
      if (!out.readUInt32LE(at + 12) || out.readBigUInt64LE(at) !== named.ino
        || out.readUInt32LE(at + 8) !== Number(BigInt.asUintN(32, named.dev))
        || identity(fstatSync(fd, { bigint: true })) !== stamp || identity(lstatSync(file, { bigint: true })) !== stamp) return;
      const token = createHash("sha256").update(out.subarray(0, 48)).update(out.subarray(at, at + 16)).update(stamp).digest("hex");
      revisions.push({ fd, token, size: Number(named.size) });
    }
    return observe(revisions);
  } catch { return; }
  finally { for (const fd of fds) { try { closeSync(fd); } catch { /* already closed */ } } }
}
