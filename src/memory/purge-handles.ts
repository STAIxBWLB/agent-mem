import { spawnSync } from "node:child_process";
import { closeSync, lstatSync, openSync, opendirSync, readSync, statSync, constants } from "node:fs";
import { platform } from "node:os";
import { runLinuxHandleHelper } from "./purge-handle-helper.ts";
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

type ProofPhase = "preview" | "seal" | "swap";
export interface PurgeHandleProof {
  phase: ProofPhase;
  handleProof: "helper" | "unproven";
  unreadableProcesses: number;
}
export interface PurgeHandleOptions { acceptUnprovenHandles?: boolean }
const incompleteScan = Symbol("incomplete Linux descriptor scan");
const MAX_PROCESSES = 16_384, MAX_FDS = 65_536;

export function decodePurgeHandleProof(value: unknown): PurgeHandleProof | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const proof = value as PurgeHandleProof;
  if (Object.keys(proof).sort().join(",") !== "handleProof,phase,unreadableProcesses"
    || !["preview", "seal", "swap"].includes(proof.phase) || !["helper", "unproven"].includes(proof.handleProof)
    || !Number.isSafeInteger(proof.unreadableProcesses) || proof.unreadableProcesses < 0 || proof.unreadableProcesses > MAX_PROCESSES
    || (proof.handleProof === "helper" && proof.unreadableProcesses !== 0)) return;
  return proof;
}

function linuxOpenHandle(): never {
  throw new Error("Purge sidecar refused (open predecessor handle); stop amem and hub processes and retry, or run amem purge --resume for a pending cut.");
}

function linuxUnavailable(phase: ProofPhase): never {
  const next = phase === "preview" ? "amem purge --match-file --out --accept-unproven-handles"
    : phase === "seal" ? "amem purge --confirm --plan --accept-unproven-handles"
      : "amem purge --resume --accept-unproven-handles";
  throw new Error(`Purge sidecar refused (Linux handle proof unavailable); install the helper per docs/purge.md, or stop amem and hub processes and rerun ${next}.`);
}

/** Scan readable descriptors. An unreadable identity is evidence only of incomplete coverage. */
export function scanReadableLinuxHandles(ids: ReadonlySet<string>, uid: number, proc = "/proc"): { matched: boolean; unreadableProcesses: number } {
  let unreadableProcesses = 0, processes = 0, descriptors = 0;
  const deadline = performance.now() + 4000;
  const expired = () => performance.now() > deadline;
  const gone = (file: string) => {
    try { return !lstatSync(file, { throwIfNoEntry: false }); } catch { return false; }
  };
  const table = opendirSync(proc);
  try {
    for (let entry = table.readSync(); entry; entry = table.readSync()) {
      if (!/^[1-9][0-9]*$/.test(entry.name)) continue;
      if (++processes > MAX_PROCESSES || expired()) throw incompleteScan;
      const pid = `${proc}/${entry.name}`;
      let relevant: boolean;
      try {
        const fd = openSync(`${pid}/status`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const buffer = Buffer.alloc(4096), size = readSync(fd, buffer);
          const identity = /^Uid:[ 	]+([0-9]+)[ 	]+([0-9]+)[ 	]+([0-9]+)[ 	]+([0-9]+)[ 	]*$/m.exec(buffer.subarray(0, size).toString("ascii"));
          if (!identity) throw incompleteScan;
          relevant = identity.slice(1).some(value => Number(value) === uid);
        } finally { closeSync(fd); }
      } catch {
        if (!gone(pid)) unreadableProcesses++;
        continue;
      }
      if (!relevant) continue;
      let fds: ReturnType<typeof opendirSync>;
      try { fds = opendirSync(`${pid}/fd`); }
      catch {
        if (!gone(pid)) unreadableProcesses++;
        continue;
      }
      let incomplete = false;
      try {
        for (let entry = fds.readSync(); entry; entry = fds.readSync()) {
          if (++descriptors > MAX_FDS || expired()) throw incompleteScan;
          if (!/^[0-9]+$/.test(entry.name)) continue;
          const path = `${pid}/fd/${entry.name}`;
          try {
            const stat = statSync(path, { bigint: true });
            if (ids.has(`${stat.dev}:${stat.ino}`)) return { matched: true, unreadableProcesses };
          } catch {
            if (!gone(path)) incomplete = true;
          }
        }
      } catch (error) {
        if (error === incompleteScan) throw error;
        if (!gone(pid)) incomplete = true;
      } finally { fds.closeSync(); }
      if (incomplete) unreadableProcesses++;
    }
  } finally { table.closeSync(); }
  return { matched: false, unreadableProcesses };
}

/** The handle proof is off the hook path and compares native identities, including SQLite sidecars. */
export function assertPurgeSidecarsClosed(files: readonly string[], options: PurgeHandleOptions = {}, phase: ProofPhase = "swap"):
  PurgeHandleProof | undefined {
  if (!files.length) return;
  assertPurgeMatcherPlatform();
  const linux = platform() === "linux", uid = process.getuid?.();
  const unavailable = (): never => linux ? linuxUnavailable(phase) : refuse("handle proof unavailable");
  if (uid === undefined) return unavailable();
  const ids = new Set<string>();
  try {
    for (const file of files) {
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        const stat = lstatSync(file + suffix, { bigint: true, throwIfNoEntry: false });
        if (!stat && suffix) continue;
        if (!stat?.isFile() || stat.uid !== BigInt(uid) || stat.nlink !== 1n) return unavailable();
        ids.add(`${stat.dev}:${stat.ino}`);
      }
    }
  } catch { return unavailable(); }
  if (!linux) {
    let matched: boolean;
    try { matched = hasMacMatch(ids, uid); }
    catch { return unavailable(); }
    if (matched) refuse("open predecessor handle");
    return;
  }
  const full = runLinuxHandleHelper(ids);
  if (full === "match") linuxOpenHandle();
  if (full === "no-match") return { phase, handleProof: "helper", unreadableProcesses: 0 };
  if (!options.acceptUnprovenHandles) return unavailable();
  let result: ReturnType<typeof scanReadableLinuxHandles>;
  try { result = scanReadableLinuxHandles(ids, uid); }
  catch { return unavailable(); }
  if (result.matched) linuxOpenHandle();
  return { phase, handleProof: "unproven", unreadableProcesses: result.unreadableProcesses };
}
