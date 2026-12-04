import { spawnSync } from "node:child_process";
import { closeSync, lstatSync, openSync, readFileSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

function refuse(cause: "open predecessor handle" | "handle proof unavailable"): never {
  throw new Error(`Purge sidecar refused (${cause}); close amem and hub processes, then run amem purge --resume.`);
}

class LinuxHandleProofError extends Error {
  constructor(readonly reason: "process credentials unavailable" | "process lock table unavailable" | "scan bound exceeded") {
    super(`Purge sidecar refused (handle proof unavailable: ${reason}); close amem and hub processes, then run amem purge --resume.`);
  }
}

/** procfs inode ownership is not a credential check. Dumpability and user namespaces can change it. */
export function hasLinuxMatch(ids: ReadonlySet<string>, uid: number, deadline: number, procRoot = "/proc"): boolean {
  let visited = 0;
  const inaccessible = new Set<string>();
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
          if (denied(error)) inaccessible.add(pid);
          else if (!departed(error)) throw error;
        }
      }
    } catch (error) {
      if (denied(error)) inaccessible.add(pid);
      else if (!departed(error)) throw error;
    }
  }
  return inaccessible.size > 0 && linuxLockMatches(procRoot, ids, inaccessible, bounded);
}

// ponytail: a non-dumpable process with a raw fd or an idle SQLite connection in rollback
// mode may hold no lock. Use a privileged handle-inspection helper to cover lockless fds.
function linuxLockMatches(procRoot: string, ids: ReadonlySet<string>, pids: ReadonlySet<string>, bounded: () => void): boolean {
  const keys = new Set([...ids].map(identity => {
    const [encoded, inode] = identity.split(":"), dev = BigInt(encoded!);
    // Linux's dev_t stores the high bits of the major and minor in separate ranges.
    const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
    const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
    return `${major}:${minor}:${inode}`;
  }));
  let locks: string;
  try {
    const fd = openSync(join(procRoot, "locks"), "r");
    try {
      const bytes = Buffer.alloc(4 * 1024 * 1024 + 1);
      let length = 0;
      while (length < bytes.length) {
        bounded();
        const size = readSync(fd, bytes, length, bytes.length - length, null);
        if (!size) break;
        length += size;
      }
      if (length === bytes.length) throw new LinuxHandleProofError("scan bound exceeded");
      locks = bytes.toString("utf8", 0, length);
    } finally { closeSync(fd); }
  } catch (error) {
    if (error instanceof LinuxHandleProofError) throw error;
    throw new LinuxHandleProofError("process lock table unavailable");
  }
  for (const line of locks.split("\n")) {
    if (!line.trim()) continue;
    bounded();
    const fields = line.trim().split(/\s+/);
    if (fields[1] === "->") continue; // A waiter has not acquired this lock.
    const pid = fields[4], device = fields[5]?.match(/^([0-9a-f]+):([0-9a-f]+):([0-9]+)$/i);
    if (!pid || !/^(?:-1|[0-9]+)$/.test(pid) || !device) throw new LinuxHandleProofError("process lock table unavailable");
    const key = `${BigInt("0x" + device[1])}:${BigInt("0x" + device[2])}:${BigInt(device[3]!)}`;
    // An ownerless OFD lock cannot be attributed to a different process.
    if ((pid === "-1" || pids.has(pid)) && keys.has(key)) return true;
  }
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
