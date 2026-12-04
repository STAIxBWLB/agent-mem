import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

function refuse(cause: "open predecessor handle" | "handle proof unavailable"): never {
  throw new Error(`Purge sidecar refused (${cause}); close amem and hub processes, then run amem purge --resume.`);
}

class LinuxHandleProofError extends Error {
  constructor(readonly reason: "process credentials unavailable" | "same-user descriptors inaccessible" | "scan bound exceeded") {
    super(`Purge sidecar refused (handle proof unavailable: ${reason}); close amem and hub processes, then run amem purge --resume.`);
  }
}

/** procfs inode ownership is not a credential check. Dumpability and user namespaces can change it. */
export function hasLinuxMatch(ids: ReadonlySet<string>, uid: number, deadline: number, procRoot = "/proc"): boolean {
  let visited = 0, inaccessible = false;
  const bounded = () => {
    if (++visited > 200_000 || performance.now() >= deadline) throw new LinuxHandleProofError("scan bound exceeded");
  };
  const departed = (error: unknown) => ["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "");
  const denied = (error: unknown) => ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");
  for (const pid of readdirSync(procRoot)) {
    bounded();
    if (!/^[1-9][0-9]*$/.test(pid)) continue;
    const processDir = join(procRoot, pid);
    let credentials: RegExpMatchArray | null;
    try {
      credentials = readFileSync(join(processDir, "status"), "utf8").match(/^Uid:[ 	]+([0-9]+)[ 	]+([0-9]+)[ 	]+([0-9]+)[ 	]+([0-9]+)[ 	]*$/m);
    } catch (error) {
      if (departed(error)) continue;
      throw new LinuxHandleProofError("process credentials unavailable");
    }
    if (!credentials) throw new LinuxHandleProofError("process credentials unavailable");
    if (!credentials.slice(1).some(value => Number(value) === uid)) continue;
    const descriptors = join(processDir, "fd");
    try {
      for (const fd of readdirSync(descriptors)) {
        bounded();
        try {
          const info = statSync(join(descriptors, fd), { bigint: true });
          if (ids.has(`${info.dev}:${info.ino}`)) return true;
        } catch (error) {
          if (denied(error)) inaccessible = true;
          else if (!departed(error)) throw error;
        }
      }
    } catch (error) {
      if (denied(error)) inaccessible = true;
      else if (!departed(error)) throw error;
    }
  }
  if (inaccessible) throw new LinuxHandleProofError("same-user descriptors inaccessible");
  return false;
}

function hasMacMatch(ids: ReadonlySet<string>, uid: number): boolean {
  const result = spawnSync("/usr/sbin/lsof", ["-nP", "-a", "-u", String(uid), "-FpfDti"], {
    encoding: "utf8", timeout: 1500, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error || result.status !== 0 || result.stderr.trim() || !result.stdout.startsWith("p")) refuse("handle proof unavailable");
  let device: bigint | undefined, inode: bigint | undefined, regular = false;
  const finish = () => {
    if (regular && (device === undefined || inode === undefined)) return refuse("handle proof unavailable");
    return device !== undefined && inode !== undefined && ids.has(`${device}:${inode}`);
  };
  for (const field of result.stdout.split("\n")) {
    if (/^[pf]/.test(field)) {
      if (finish()) return true;
      device = undefined; inode = undefined; regular = false;
    } else if (field === "tREG") regular = true;
    else if (/^D0x[0-9a-f]+$/i.test(field)) device = BigInt(field.slice(1));
    else if (/^i[0-9]+$/.test(field)) inode = BigInt(field.slice(1));
  }
  if (finish()) return true;
  return false;
}

/** The handle proof is off the hook path and compares native identities, including SQLite sidecars. */
export function assertPurgeSidecarsClosed(files: readonly string[]): void {
  if (!files.length) return;
  let matched: boolean;
  try {
    const uid = process.getuid?.();
    if (uid === undefined) refuse("handle proof unavailable");
    const ids = new Set<string>();
    for (const file of files) {
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        const stat = lstatSync(file + suffix, { bigint: true, throwIfNoEntry: false });
        if (!stat && suffix) continue;
        if (!stat?.isFile() || stat.uid !== BigInt(uid) || stat.nlink !== 1n) refuse("handle proof unavailable");
        ids.add(`${stat.dev}:${stat.ino}`);
      }
    }
    if (process.platform === "linux") matched = hasLinuxMatch(ids, uid, performance.now() + 1500);
    else if (process.platform === "darwin") matched = hasMacMatch(ids, uid);
    else refuse("handle proof unavailable");
  } catch (error) {
    if (error instanceof LinuxHandleProofError) throw error;
    return refuse("handle proof unavailable");
  }
  if (matched) refuse("open predecessor handle");
}
