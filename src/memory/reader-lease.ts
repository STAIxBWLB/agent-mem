import { constants, Database } from "bun:sqlite";
import { readDeadline, remainingReadMs } from "./read-deadline.ts";
import { assertNoPendingPurge } from "./purge-intent.ts";
import { lstatSync, mkdirSync, readdirSync, rmSync, type BigIntStats } from "node:fs";
import { basename, join } from "node:path";
import { readProfileJSON, writeProfileJSON } from "./generation.ts";
import { readerAdmissionDatabase } from "./mutation.ts";
import { processLiveness, processSignature, realPath } from "./platform.ts";
import { waitForPublicPruneWriter, PUBLIC_PRUNE_INTENT, PendingPruneIntent } from "./public-prune-view.ts";
import { ProfileLockError, profileLockRecoveryError, UNKNOWN_PROFILE_LOCK_MESSAGE } from "./profile-lock-diagnostic.ts";

const READER_LEASE_SCHEMA = "agent-mem.reader-lease/v1";
const RENEW_MS = 25_000;
interface Lease { schema: typeof READER_LEASE_SCHEMA; pid: number; signature: string; renewedAt: string }
export interface ReaderLease { (): void; verify(): void }
interface OpenLease { refs: number; timer: ReturnType<typeof setInterval>; busyTimeoutMs: number }
const open = new Map<string, OpenLease>();
let activeIdentity: { pid: number; signature: string } | undefined;

type LeaseScope = "legacy" | "shard";
const leaseFolder = (scope: LeaseScope) => scope === "shard" ? "shard-readers" : "readers";
const fileFor = (memoryDir: string, pid: number, signature: string, scope: LeaseScope) => join(memoryDir, leaseFolder(scope), `${pid}-${signature}.json`);
const record = (pid: number, signature: string): Lease => ({ schema: READER_LEASE_SCHEMA, pid, signature, renewedAt: new Date().toISOString() });

function withFence<T>(memoryDir: string, work: () => T, busyTimeoutMs = 3000): T {
  const db = readerAdmissionDatabase(memoryDir, busyTimeoutMs);
  try { return db.transaction(work).immediate(); } finally { db.close(); }
}

function checkReadersDir(memoryDir: string, scope: LeaseScope): string {
  const dir = join(memoryDir, leaseFolder(scope));
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) throw new Error("reader lease directory is not a regular directory");
  return dir;
}

function readLease(memoryDir: string, file: string, scope: LeaseScope): Lease | undefined {
  try {
    const value = readProfileJSON(file) as Partial<Lease> | undefined;
    if (value === undefined) return undefined;
    if (!value || value.schema !== READER_LEASE_SCHEMA || !Number.isSafeInteger(value.pid) || value.pid! <= 0
      || typeof value.signature !== "string" || !/^[0-9a-f]{64}$/.test(value.signature)
      || fileFor(memoryDir, value.pid!, value.signature, scope) !== file || typeof value.renewedAt !== "string" || Number.isNaN(Date.parse(value.renewedAt))) throw new Error();
    return value as Lease;
  } catch { throw new Error("reader lease is unreadable or unverifiable"); }
}

function ownedLease(memoryDir: string, file: string, signature: string, scope: LeaseScope): void {
  checkReadersDir(memoryDir, scope);
  const lease = readLease(memoryDir, file, scope);
  if (!lease || lease.pid !== process.pid || lease.signature !== signature) throw new Error("reader lease ownership is unavailable");
}

/** #632: how many lease names one registration scans; later registrations clear what a large backlog leaves. */
const GONE_LEASE_SCAN_LIMIT = 256;

/** One syscall, no identity probe: only ESRCH proves the recorded process is gone. */
function pidIsGone(pid: number): boolean {
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

/** #632: a registration clears leases of processes that are provably gone in its own scope, so doctor's
 * `readers` attention state does not need a migration. The caller holds the admission fence, and each
 * candidate is re-read there: a pid that exists (reused included), an unreadable or unverifiable file,
 * a link or any non-regular file stays exactly as it is, and nothing here throws. Migration admission
 * keeps its pid-plus-signature test, which is what clears a reused pid's lease. */
function removeGoneLeases(memoryDir: string, scope: LeaseScope, own: string): void {
  const dir = join(memoryDir, leaseFolder(scope));
  let names: string[];
  try { names = readdirSync(dir).filter(name => name.endsWith(".json")).sort().slice(0, GONE_LEASE_SCAN_LIMIT); }
  catch { return; }
  for (const name of names) {
    if (name === own) continue;
    const file = join(dir, name);
    try {
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat || !stat.isFile()) continue;
      const lease = readLease(memoryDir, file, scope);
      if (!lease || !pidIsGone(lease.pid)) continue;
      const again = readLease(memoryDir, file, scope);
      if (!again || again.pid !== lease.pid) continue;
      rmSync(file);
    } catch { /* unreadable or unverifiable evidence, or a file that moved under us, stays as it is */ }
  }
}

/** Preserve the observed inode and times for MCP without serializing them with the error. */
export class ProfileLockWithoutIntent extends ProfileLockError {
  readonly #stamp: BigIntStats;
  constructor(stamp: BigIntStats) { super("unknown", "unknown"); this.#stamp = stamp; }
  get stamp(): BigIntStats { return this.#stamp; }
}

function admitReader(memoryDir: string): void {
  assertNoPendingPurge(memoryDir);
  // The profile lock is created under the same reader admission fence, then held across migration awaits.
  // Even a malformed or stale marker refuses admission; only the profile-lock owner may reclaim it.
  let observedIntent = false;
  let lockOnly: BigIntStats | undefined;
  try {
    waitForPublicPruneWriter(memoryDir);
    const lock = lstatSync(join(memoryDir, "profile.lock"), { bigint: true, throwIfNoEntry: false });
    if (!lock) return;
    // The diagnostic can miss a staged intent or one removed after this
    // observation. Only MCP verifies the writer or completion, outside this fence.
    observedIntent = !!lstatSync(join(memoryDir, PUBLIC_PRUNE_INTENT), { throwIfNoEntry: false });
    if (!observedIntent) lockOnly = lock;
  } catch { /* Refuse admission below, including when a check could not run. */ }
  const diagnostic = profileLockRecoveryError(memoryDir, lockOnly);
  if (diagnostic) throw diagnostic;
  if (lockOnly) throw new ProfileLockWithoutIntent(lockOnly);
  if (observedIntent) throw new PendingPruneIntent(UNKNOWN_PROFILE_LOCK_MESSAGE);
  throw new ProfileLockError("unknown", "unknown");
}

/** One lease per process/physical home/namespace, reference-counted across handles.
 * Shard scope shares root admission and native identity; it grants no authority.
 * An unref'd timer does not keep the process resident.
 * `admissionTimeoutMs` (#893) bounds only this registration's admission wait, never below what `busyTimeoutMs` fixes for the
 * lease: renewal and release keep the lease's own wait, so a display read's short budget cannot shorten them. */
export function registerReaderLease(memoryDir: string, options: { busyTimeoutMs?: number; admissionTimeoutMs?: number; signature?: string; scope?: "shard" } = {}): ReaderLease {
  if (options.scope !== undefined && options.scope !== "shard") throw new Error("invalid reader lease scope");
  const scope: LeaseScope = options.scope === "shard" ? "shard" : "legacy";
  const requestedTimeout = options.busyTimeoutMs ?? 3000;
  if (!Number.isSafeInteger(requestedTimeout) || requestedTimeout < 0 || requestedTimeout > 3000) throw new Error("invalid reader admission busy timeout");
  if (options.admissionTimeoutMs !== undefined && (!Number.isSafeInteger(options.admissionTimeoutMs) || options.admissionTimeoutMs < 0 || options.admissionTimeoutMs > 3000)) throw new Error("invalid reader admission busy timeout");
  if (options.signature !== undefined && (typeof options.signature !== "string" || !/^[a-f0-9]{64}$/.test(options.signature))) throw new Error("invalid reader lease identity");
  const pid = process.pid;
  // A live reference already established this process lifetime; nested readers keep the same identity.
  // Ownership and admission are still checked under the fence for every registration.
  const inherited = open.size > 0 && activeIdentity?.pid === pid ? activeIdentity.signature : undefined;
  if (inherited && options.signature !== undefined && options.signature !== inherited) throw new Error("reader lease identity changed");
  // Host-only: the supplied hash must already describe this process's pinned native ps identity.
  const signature = inherited ?? options.signature ?? processSignature(pid);
  if (!signature) throw new Error("cannot establish reader lease identity");
  assertNoPendingPurge(memoryDir);
  mkdirSync(memoryDir, { recursive: true, mode: 0o700 });
  // Pin the map key and renewal/verify/close closures to one physical home, not its caller spelling.
  memoryDir = realPath(memoryDir);
  const file = fileFor(memoryDir, process.pid, signature, scope);
  const busyTimeoutMs = open.get(file)?.busyTimeoutMs ?? requestedTimeout;
  // A nested registration takes its own admission wait, capped by the lease's established wait.
  const deadline = readDeadline();
  const admissionMs = Math.min(busyTimeoutMs, options.admissionTimeoutMs ?? busyTimeoutMs,
    deadline === undefined ? Infinity : remainingReadMs(deadline));
  withFence(memoryDir, () => {
    admitReader(memoryDir);
    const current = open.get(file);
    if (current) {
      ownedLease(memoryDir, file, signature, scope);
      current.refs++;
      return;
    }
    const dir = checkReadersDir(memoryDir, scope);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // #632: a first registration for this file clears leases of provably gone processes; nested readers returned above.
    removeGoneLeases(memoryDir, scope, basename(file));
    // A failed earlier close may have retained evidence. Never overwrite an unverifiable replacement.
    const existing = readLease(memoryDir, file, scope);
    if (existing && (existing.pid !== process.pid || existing.signature !== signature)) throw new Error("reader lease ownership is unavailable");
    writeProfileJSON(file, record(process.pid, signature));
    const timer = setInterval(() => {
      if (!open.has(file)) return;
      try {
        withFence(memoryDir, () => {
          ownedLease(memoryDir, file, signature, scope);
          writeProfileJSON(file, record(process.pid, signature));
        }, busyTimeoutMs);
      } catch { /* keep unknown evidence; migration admission remains fail-closed */ }
    }, RENEW_MS);
    timer.unref();
    open.set(file, { refs: 1, timer, busyTimeoutMs });
    activeIdentity = { pid, signature };
  }, admissionMs);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const held = open.get(file);
    if (!held) return;
    held.refs--;
    if (held.refs > 0) return;
    clearInterval(held.timer);
    open.delete(file);
    try {
      withFence(memoryDir, () => {
        ownedLease(memoryDir, file, signature, scope);
        rmSync(file);
      }, held.busyTimeoutMs);
    } catch { /* Contention or replacement keeps evidence; never remove another actor's lease. */ }
  };
  return Object.assign(release, {
    verify(): void {
      if (released || process.pid !== pid || !open.has(file)) throw new Error("reader lease ownership is unavailable");
      // The held lifetime lease blocks legitimate migration. No DB fence or refcount mutation.
      // Only a refusal with a tagged placement lock can probe the owner's process identity.
      // ponytail: no atomic same-user concurrent path-swap claim; descriptor-relative ownership checks are the upgrade path.
      admitReader(memoryDir);
      ownedLease(memoryDir, file, signature, scope);
    },
  });
}

/** Default migration checks legacy readers only; v2 activation opts into both
 * namespaces under the same root admission fence. Scope is cooperation, not authentication. */
type ReaderCheck = { includeShards?: boolean; onDeadLeaseRemoved?: (event: { pid: number; lease: string }) => void; preserveFilesOnBusy?: true; leasesOnly?: true };
type ReaderCheckResult = { removed: number };
export function assertNoLiveReaders(memoryDir: string, options: ReaderCheck = {}): ReaderCheckResult {
  return withNoLiveReaderAdmission(memoryDir, counts => counts, options);
}

/** Publish a synchronous admission barrier before reopening reader registration. */
export function withNoLiveReaderAdmission<T>(memoryDir: string, work: (counts: ReaderCheckResult) => T, options: ReaderCheck = {}): T {
  const check = () => {
    let removed = 0;
    const scopes: LeaseScope[] = options.includeShards === true ? ["legacy", "shard"] : ["legacy"];
    for (const scope of scopes) {
      const dir = checkReadersDir(memoryDir, scope);
      let names: string[] = [];
      try { names = readdirSync(dir).filter((name) => name.endsWith(".json")).sort(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw new Error("reader lease directory is unreadable"); }
      for (const name of names) {
        if (!/^[1-9][0-9]*-[0-9a-f]{64}\.json$/.test(name)) throw new Error("unverifiable reader lease filename");
        const file = join(dir, name);
        const lease = readLease(memoryDir, file, scope);
        if (!lease) throw new Error("reader lease is unreadable or unverifiable");
        const liveness = processLiveness(lease.pid, lease.signature);
        if (liveness === "live") throw new Error(`legacy reader is live (pid ${lease.pid}); close it before migration`);
        if (liveness === "unknown") throw new Error(`legacy reader liveness is unknown (pid ${lease.pid})`);
        if (options.preserveFilesOnBusy) continue;
        rmSync(file);
        removed++;
        options.onDeadLeaseRemoved?.({ pid: lease.pid, lease: name });
      }
    }
    return { removed };
  };
  if (!options.preserveFilesOnBusy) return withFence(memoryDir, () => work(check()));
  // A no-write probe of registered leases only, for a caller that rechecks under the fence before any effect.
  if (options.leasesOnly) return work(check());
  // Refuse an already-registered reader before opening a fence at all. Recheck under the same fence that registers new readers.
  check();
  const fence = join(memoryDir, "reader-admission.db");
  const stat = lstatSync(fence, { throwIfNoEntry: false });
  if (!stat) return withFence(memoryDir, () => work(check()), 0);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const entry = lstatSync(fence + suffix, { throwIfNoEntry: false });
    // refusal-by-design: world-action the local reader-admission file or sidecar must be inspected before compaction.
    if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error("amem capture compact requires a regular reader admission fence; inspect the memory home before retrying");
  }
  // The normal opener chmods the fence unconditionally. This path leaves an existing fence and stale leases alone.
  const db = new Database(fence, constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_NOFOLLOW);
  try {
    db.run("PRAGMA busy_timeout = 0");
    return db.transaction(() => work(check())).immediate();
  } finally { db.close(); }
}
