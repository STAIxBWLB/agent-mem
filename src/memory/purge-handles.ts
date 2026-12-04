import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { assertPurgeMatcherPlatform } from "./purge-matcher.ts";

function refuse(cause: "open predecessor handle" | "handle proof unavailable"): never {
  throw new Error(`Purge sidecar refused (${cause}); close amem and hub processes, then run amem purge --resume.`);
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
  assertPurgeMatcherPlatform();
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
    matched = hasMacMatch(ids, uid);
  } catch { return refuse("handle proof unavailable"); }
  if (matched) refuse("open predecessor handle");
}
