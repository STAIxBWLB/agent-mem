import { Database } from "bun:sqlite";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { effectiveAliases } from "./aliases.ts";
import { assertFormatFloor } from "./formats.ts";
import { discoverShards } from "./shard-discovery.ts";
import { CAPTURE_BUSY_TIMEOUT_MS } from "./capture.ts";
import { lifecycleResolver } from "./lifecycle.ts";
import { processLiveness } from "./platform.ts";
import { machineSettings, type SettingReader } from "./settings-file.ts";
import { isLocalKey, placementRealmView, shardKeyHash } from "./shard.ts";

/**
 * #778: retirement of empty, idle local-key shards with capture or work state. A shard qualifies only when every proof holds; any unknown file, an unreadable
 * database or a proof that cannot be completed keeps it. Retirement re-proves emptiness under the capture and work claims and renames the shard to a
 * tombstone; a later run past the grace period deletes it only if it is still empty. Nothing is appended to any log: the shard held no entries.
 */
// ponytail: a fixed 256-entry walk per shard; make it configurable if real homes need another bound. The idle window is a setting (#1129).
export const EMPTY_SHARD_IDLE_MS = 24 * 3600_000;
const MAX_ENTRIES = 256;
const machineFile = /^(?:capture\.db|config\.json)$/;
// #839 B2: `<64hex>.title` holds only the digest of the last Kimi title an ingest cursor handled; it is capture-only state.
const cursorFile = /^(?:\.rotation-[a-z]+\.db|[0-9a-f]{64}\.db|[0-9a-f]{64}\.title|[a-z]+-[0-9a-f]{32}\.json)$/;

export interface EmptyShard { hash: string; bytes: number }
export interface EmptyShardSkip { hash: string; reason: string; nextStep?: string }

interface WorkFiles { dir: string; index?: string; mutation?: string }
type Proof = { ok: true; bytes: number; databases: string[]; cursors: string[]; work?: WorkFiles } | { ok: false; reason: string };

/** Every work file must be known and idle; every log segment must be empty. */
function inspectWork(dir: string, now: number, idleMs: number): { ok: true; bytes: number; entries: number; files: WorkFiles } | { ok: false; reason: string } {
  let bytes = 0, entries = 0;
  const files: WorkFiles = { dir };
  const fresh = (mtimeMs: number) => now - mtimeMs < idleMs;
  const root = lstatSync(dir);
  if (root.isSymbolicLink() || !root.isDirectory()) return { ok: false, reason: "unknown file" };
  let recent = false; // Closing the index can unlink derived WAL sidecars and update this directory's mtime.
  for (const name of readdirSync(dir)) {
    if (++entries > MAX_ENTRIES) return { ok: false, reason: "too many entries" };
    const path = join(dir, name), stat = lstatSync(path);
    if (stat.isSymbolicLink()) return { ok: false, reason: "unknown file" };
    if (name === "log" && stat.isDirectory()) {
      recent ||= fresh(stat.mtimeMs);
      for (const segment of readdirSync(path)) {
        if (++entries > MAX_ENTRIES) return { ok: false, reason: "too many entries" };
        const file = join(path, segment), row = lstatSync(file);
        if (row.isSymbolicLink() || !row.isFile() || !/^[a-f0-9]{16}\.jsonl$/.test(segment)) return { ok: false, reason: "unknown file" };
        recent ||= fresh(row.mtimeMs);
        if (row.size > 0) return { ok: false, reason: "work log data" };
      }
      continue;
    }
    if (!stat.isFile()) return { ok: false, reason: "unknown file" };
    if (name === "index.db") { if (files.index) return { ok: false, reason: "unknown file" }; files.index = path; bytes += stat.size; recent ||= fresh(stat.mtimeMs); continue; }
    if (name === "mutation-lock.db") { if (files.mutation) return { ok: false, reason: "unknown file" }; files.mutation = path; bytes += stat.size; recent ||= fresh(stat.mtimeMs); continue; }
    if (name === "index.db-wal" || name === "index.db-shm" || name === "index.db-journal") {
      if (name === "index.db-journal") return { ok: false, reason: "busy" };
      // The derived WAL/shared-memory sidecars may change on an idle open; work-log bytes and the claimed index carry the durable proof.
      bytes += stat.size; continue;
    }
    if (name === "mutation-lock.db-journal") return { ok: false, reason: "busy" };
    return { ok: false, reason: "unknown file" };
  }
  if (recent) return { ok: false, reason: "recent" };
  return { ok: true, bytes, entries, files };
}

function inspect(dir: string, now: number, idleMs: number): Proof {
  let bytes = 0, entries = 0;
  const databases: string[] = [], cursors: string[] = [];
  let work: WorkFiles | undefined;
  let recent = false;
  const fresh = (mtimeMs: number) => now - mtimeMs < idleMs;
  const top = lstatSync(dir);
  if (!top.isDirectory() || top.isSymbolicLink()) return { ok: false, reason: "not a directory" };
  for (const name of readdirSync(dir)) {
    if (++entries > MAX_ENTRIES) return { ok: false, reason: "too many entries" };
    const path = join(dir, name), stat = lstatSync(path);
    if (stat.isSymbolicLink()) return { ok: false, reason: "unknown file" };
    if (name === "project.json" && stat.isFile()) { bytes += stat.size; recent ||= fresh(stat.mtimeMs); continue; }
    if (name === "work" && stat.isDirectory()) {
      const checked = inspectWork(path, now, idleMs);
      if (!checked.ok) return checked;
      entries += checked.entries;
      if (entries > MAX_ENTRIES) return { ok: false, reason: "too many entries" };
      bytes += checked.bytes; work = checked.files; continue;
    }
    if (name !== "machine" || !stat.isDirectory()) return { ok: false, reason: "unknown file" };
    for (const machine of readdirSync(path)) {
      const mdir = join(path, machine), mstat = lstatSync(mdir);
      if (!/^[a-f0-9]{16}$/.test(machine) || !mstat.isDirectory() || mstat.isSymbolicLink()) return { ok: false, reason: "unknown file" };
      for (const child of readdirSync(mdir)) {
        if (++entries > MAX_ENTRIES) return { ok: false, reason: "too many entries" };
        const file = join(mdir, child), cstat = lstatSync(file);
        if (cstat.isSymbolicLink()) return { ok: false, reason: "unknown file" };
        // A closed WAL database keeps an empty -wal and its -shm; readers touch both, so only frames in the WAL or a rollback journal count as busy.
        if (cstat.isFile() && child === "capture.db-shm") continue;
        if (cstat.isFile() && child === "capture.db-wal") continue;
        if (cstat.isFile() && child === "capture.db-journal") return { ok: false, reason: "busy" };
        if (cstat.isFile() && machineFile.test(child)) { bytes += cstat.size; if (child === "capture.db") databases.push(file); recent ||= fresh(cstat.mtimeMs); continue; }
        if (cstat.isDirectory() && child === "spool") { if (!spoolEmpty(file)) return { ok: false, reason: "pending spool" }; recent ||= fresh(cstat.mtimeMs); continue; }
        if (cstat.isDirectory() && child === "ingest") {
          for (const cursor of readdirSync(file)) {
            if (++entries > MAX_ENTRIES) return { ok: false, reason: "too many entries" };
            const cfile = join(file, cursor), s = lstatSync(cfile);
            if (!s.isFile() || s.isSymbolicLink()) return { ok: false, reason: "unknown file" };
            if (/\.db-(?:wal|shm|journal)$/.test(cursor)) return { ok: false, reason: "busy" };
            if (!cursorFile.test(cursor)) return { ok: false, reason: "unknown file" };
            recent ||= fresh(s.mtimeMs);
            bytes += s.size; if (cursor.endsWith(".db")) cursors.push(cfile);
          }
          continue;
        }
        return { ok: false, reason: "unknown file" };
      }
    }
  }
  if (recent) return { ok: false, reason: "recent" };
  return { ok: true, bytes, databases: databases.sort(), cursors, ...(work ? { work } : {}) };
}

/** A cursor or rotation lease whose owner is not proven gone keeps the shard. */
function leaseHeld(file: string): boolean {
  let db: Database | undefined;
  try {
    db = new Database(file, { readonly: true });
    const row = db.query("SELECT token, pid, signature FROM cursor WHERE id=1").get() as { token: string | null; pid: number | null; signature: string | null } | null;
    return !!row?.token && processLiveness(row.pid, row.signature) !== "gone";
  } catch { return true; } finally { db?.close(); }
}

function rowCount(file: string): number | undefined {
  let db: Database | undefined;
  try {
    // Read-write without create: a read-only WAL connection cannot remove its -shm on close, which would later read as busy.
    db = new Database(file, { readwrite: true, create: false });
    return (db.query("SELECT COUNT(*) AS n FROM (SELECT 1 FROM rows LIMIT 1)").get() as { n: number }).n;
  } catch { return undefined; } finally { db?.close(); }
}

type WorkIndexCount = "empty" | "not empty" | "busy" | "unreadable";
function sqliteBusy(error: unknown): boolean {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED";
}

function workIndexCount(file: string): WorkIndexCount {
  let db: Database | undefined;
  try { db = new Database(file, { readwrite: true, create: false }); return workOperationCount(db); }
  catch (error) { return sqliteBusy(error) ? "busy" : "unreadable"; }
  finally { db?.close(); }
}

type ShardClaims = { captures: Map<string, Database>; mutation?: Database; workIndex?: Database; files: Proof & { ok: true } };
type ClaimResult = { claims: ShardClaims } | { reason: string };

function beginMutationClaim(file: string, waitMs: number): Database {
  const db = new Database(file, { readwrite: true, create: false });
  try {
    db.run(`PRAGMA busy_timeout = ${waitMs}`);
    // On an empty mutex BEGIN IMMEDIATE can create the very rollback journal that
    // inspectWork must reject. This connection only holds the lock and rolls back.
    if (lstatSync(file).size === 0) db.run("PRAGMA journal_mode = MEMORY");
    db.run("BEGIN IMMEDIATE");
    return db;
  } catch (error) { db.close(); throw error; }
}

/** WAL locking_mode=EXCLUSIVE detects an idle, long-lived store connection as well as an active transaction. */
function beginExclusiveClaim(file: string, waitMs: number): Database {
  const db = new Database(file, { readwrite: true, create: false });
  try {
    const mode = db.query("PRAGMA locking_mode = EXCLUSIVE").get() as { locking_mode?: string } | null;
    if (mode?.locking_mode?.toLowerCase() !== "exclusive") {
      // refusal-by-design: operator-knowledge amem gc --empty-shards --confirm needs an exclusive reader claim before it can retire this file.
      throw new Error("exclusive mode unavailable");
    }
    db.run(`PRAGMA busy_timeout = ${waitMs}`);
    db.run("BEGIN EXCLUSIVE");
    return db;
  } catch (error) { db.close(); throw error; }
}

function tableNames(db: Database): Set<string> {
  return new Set((db.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map(row => row.name));
}

/** Keep lock contention separate from an index whose schema or contents cannot prove it empty. */
function workOperationCount(db: Database): WorkIndexCount {
  try {
    const tables = tableNames(db);
    if (tables.size === 0) return "unreadable";
    if (tables.size !== 2 || !tables.has("work_ops") || !tables.has("work_heads")) return "unreadable";
    return (db.query("SELECT 1 AS present FROM work_ops LIMIT 1").get() as { present: number } | null) ? "not empty" : "empty";
  } catch (error) { return sqliteBusy(error) ? "busy" : "unreadable"; }
}

function captureHasRows(db: Database): boolean | undefined {
  try {
    if (!tableNames(db).has("rows")) return undefined;
    return Boolean(db.query("SELECT 1 AS present FROM rows LIMIT 1").get());
  } catch { return undefined; }
}

function acquireShardClaims(files: Proof & { ok: true }, waitMs: number): ClaimResult {
  const captures = new Map<string, Database>();
  let mutation: Database | undefined, workIndex: Database | undefined;
  try {
    for (const file of files.databases) {
      const db = beginExclusiveClaim(file, waitMs); captures.set(file, db);
      const hasRows = captureHasRows(db);
      if (hasRows === undefined) {
        // refusal-by-design: operator-knowledge amem gc --empty-shards --confirm keeps an unreadable capture database for review.
        throw new Error("unreadable capture database");
      }
      if (hasRows) {
        // refusal-by-design: operator-knowledge amem gc --empty-shards --confirm keeps every shard that still has capture rows.
        throw new Error("not empty");
      }
    }
    // Lock order is capture databases by path, then the work mutation lock, then its WAL index witness.
    if (files.work?.mutation) mutation = beginMutationClaim(files.work.mutation, waitMs);
    if (files.work?.index) {
      workIndex = beginExclusiveClaim(files.work.index, waitMs);
      const count = workOperationCount(workIndex);
      if (count === "not empty") throw new Error(/* refusal-by-design: operator-knowledge amem gc --empty-shards --confirm retains every work-list operation. */ "work data");
      if (count === "unreadable") throw new Error(/* refusal-by-design: operator-knowledge restore or repair the index, then rerun amem gc --empty-shards. */ "unreadable work index");
      if (count === "busy") throw new Error(/* refusal-by-design: operator-knowledge close the work-list holder, then retry amem gc --empty-shards. */ "busy work index");
    }
    return { claims: { captures, ...(mutation ? { mutation } : {}), ...(workIndex ? { workIndex } : {}), files } };
  } catch (error) {
    for (const db of [...captures.values(), ...(mutation ? [mutation] : []), ...(workIndex ? [workIndex] : [])]) closeClaim(db);
    const code = (error as { code?: string }).code;
    const message = error instanceof Error ? error.message : "";
    return { reason: message === "not empty" || message === "work data" ? "not empty"
      : message === "unreadable work index" ? "unreadable work index"
      : message === "busy work index" || code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" ? "busy" : "unavailable" };
  }
}

function closeClaim(db: Database): void {
  try { db.run("ROLLBACK"); } catch { /* no active transaction */ }
  try { db.close(); } catch { /* preserve the caller's result */ }
}

function closeClaims(claims: ShardClaims): void {
  for (const db of [...claims.captures.values(), ...(claims.mutation ? [claims.mutation] : []), ...(claims.workIndex ? [claims.workIndex] : [])]) closeClaim(db);
}

function claimsProveEmpty(claims: ShardClaims): ClaimProof {
  for (const db of claims.captures.values()) {
    const rows = captureHasRows(db);
    if (rows === true) return "not empty";
    if (rows === undefined) return "unreadable capture database";
  }
  if (!claims.workIndex) return "empty";
  const work = workOperationCount(claims.workIndex);
  return work === "empty" ? "empty" : work === "not empty" ? "not empty"
    : work === "busy" ? "busy" : "unreadable work index";
}

/** A grace period after the tombstone rename: a writer that opened the shard before it can still finish, and the sweep then finds its data. */
// ponytail: a fixed 10 min grace; a shared shard fence for spool writers, shard creators and retirement is the upgrade that removes it.
export const RETIRED_GRACE_MS = 10 * 60_000;
const RETIRED = "retired-shards";
const tombstoneName = /^([0-9a-f]{16})-(\d{13})-[0-9a-f-]{36}$/;
const UNREADABLE_WORK_INDEX_NEXT = "Restore or repair the work index, then rerun amem gc --empty-shards; the shard was kept for review.";
type ClaimProof = "empty" | "not empty" | "busy" | "unreadable capture database" | "unreadable work index";

/** Only a verified placement view counts: a non-v3 home (`none`) or an inventory that does not admit the key. Anything unproved keeps the shard. */
function placementAllows(base: string, key: string): boolean {
  try {
    const view = placementRealmView(base);
    if (!view) return false;
    if (view.kind === "none") return true;
    view.assertCurrent();
    return !view.admitted(createHash("sha256").update(key).digest("hex"));
  } catch { return false; }
}
/** The spool holds nothing but possibly an empty `.writing` staging directory. */
function spoolEmpty(dir: string): boolean {
  for (const name of readdirSync(dir)) {
    const stat = lstatSync(join(dir, name));
    if (name !== ".writing" || !stat.isDirectory() || stat.isSymbolicLink() || readdirSync(join(dir, name)).length) return false;
  }
  return true;
}
/** Every spool under a shard (or tombstone) directory is empty. */
function spoolsEmpty(dir: string): boolean {
  const machines = join(dir, "machine");
  if (!existsSync(machines)) return true;
  for (const machine of readdirSync(machines)) { const spool = join(machines, machine, "spool"); if (existsSync(spool) && !spoolEmpty(spool)) return false; }
  return true;
}

export interface EmptyShardReport { dryRun: boolean; idleHours: number; candidates: EmptyShard[]; retired: EmptyShard[]; removed: EmptyShard[]; skipped: EmptyShardSkip[] }
interface RetireOptions { confirm?: boolean; now?: () => number; idleMs?: number; graceMs?: number; /** The caller's settings snapshot; read from the home when absent. */ setting?: SettingReader; /** Test seam: runs between the final check under the lock and the rename. */ beforeRename?: (dir: string) => void }

/**
 * Preview unless `confirm`. Confirmation moves each proven shard to a tombstone under `<home>/retired-shards/` (outside `projects/`, which placement
 * capture requires to hold only shards), and a later confirmation past the grace period deletes a tombstone only after proving it still empty under its
 * capture write lock. A tombstone that gained data is restored to its path, or kept and reported when that path was recreated. The report carries shard
 * hashes, counts and bytes only, never keys or paths.
 */
export function retireEmptyShards(base: string, opts: RetireOptions = {}): EmptyShardReport {
  // A pending purge or a capture floor above this reader refuses the preview and every effect, before any database is opened.
  assertFormatFloor(base, "capture");
  const setting = opts.setting ?? machineSettings(base);
  const now = (opts.now ?? Date.now)(), idleMs = opts.idleMs ?? setting("empty_shards.idle_ms", EMPTY_SHARD_IDLE_MS);
  const waitMs = setting("capture.busy_timeout_ms", CAPTURE_BUSY_TIMEOUT_MS);
  const report: EmptyShardReport = { dryRun: opts.confirm !== true, idleHours: idleMs / 3600_000, candidates: [], retired: [], removed: [], skipped: [] };
  if (!report.dryRun) sweep(base, now, opts.graceMs ?? setting("empty_shards.retired_grace_ms", RETIRED_GRACE_MS), waitMs, report);
  const aliases = effectiveAliases(base), named = new Set([...aliases.keys(), ...aliases.values()]);
  const state = lifecycleResolver(base);
  const { shards, unsafe } = discoverShards(base);
  for (const hash of unsafe) report.skipped.push({
    hash: hash ?? "projects", reason: "unsafe shard",
    nextStep: "Check permissions, restore regular directories and a matching project.json, then retry amem gc --empty-shards.",
  });
  for (const shard of shards) {
    if (!shard.local || !isLocalKey(shard.key) || named.has(shard.key) || state(shard.key) !== "active") continue;
    if (!placementAllows(base, shard.key)) continue;
    const dir = join(base, "projects", shard.hash);
    let proof: Proof;
    try { proof = inspect(dir, now, idleMs); } catch { proof = { ok: false, reason: "unreadable" }; }
    if (!proof.ok) {
      if (["busy", "pending spool", "unknown file", "unreadable", "too many entries", "work log data"].includes(proof.reason)) report.skipped.push({ hash: shard.hash, reason: proof.reason });
      continue;
    }
    if (proof.cursors.some(leaseHeld)) { report.skipped.push({ hash: shard.hash, reason: "busy" }); continue; }
    if (proof.databases.some(file => rowCount(file) !== 0)) continue;
    if (proof.work?.index) {
      const count = workIndexCount(proof.work.index);
      if (count !== "empty") {
        const unreadable = count === "unreadable";
        report.skipped.push({ hash: shard.hash, reason: unreadable ? "unreadable work index" : count === "busy" ? "busy" : "not empty",
          ...(unreadable ? { nextStep: UNREADABLE_WORK_INDEX_NEXT } : {}) });
        continue;
      }
    }
    report.candidates.push({ hash: shard.hash, bytes: proof.bytes });
    if (report.dryRun) continue;
    const reason = retireOne(base, shard.hash, shard.key, dir, now, idleMs, waitMs, opts.beforeRename);
    if (reason) report.skipped.push({ hash: shard.hash, reason, ...(reason === "unreadable work index" ? { nextStep: UNREADABLE_WORK_INDEX_NEXT } : {}) });
    else report.retired.push({ hash: shard.hash, bytes: proof.bytes });
  }
  return report;
}

/** Re-proves under capture and work claims, then renames the whole shard to a tombstone. */
function retireOne(base: string, hash: string, key: string, dir: string, now: number, idleMs: number, waitMs: number, beforeRename?: (dir: string) => void): string | undefined {
  const first = (() => { try { return inspect(dir, now, idleMs); } catch { return { ok: false as const, reason: "unreadable" }; } })();
  if (!first.ok) return first.reason;
  const acquired = acquireShardClaims(first, waitMs);
  if ("reason" in acquired) return acquired.reason;
  const { claims } = acquired;
  try {
    const again = (() => { try { return inspectLocked(dir, now); } catch { return { ok: false as const, reason: "unreadable" }; } })();
    if (!again.ok) return again.reason;
    if (!sameProofPaths(first, again)) return "busy";
    const claimProof = claimsProveEmpty(claims);
    if (claimProof !== "empty") return claimProof;
    if (again.cursors.some(leaseHeld)) return "busy";
    if (!placementAllows(base, key)) return "placement unproved";
    beforeRename?.(dir);
    if (!admitted(base)) return "refused";
    const root = join(base, RETIRED); mkdirSync(root, { recursive: true, mode: 0o700 });
    const tombstone = join(root, `${hash}-${String(now).padStart(13, "0")}-${randomUUID()}`);
    renameSync(dir, tombstone);
    // ponytail: a pre-versioned process that opened a database but had not acquired SQLite's lock at rename can fail
    // its path-based append with ENOENT, or reach the tombstone and be restored by the next proof/sweep. Eliminating
    // that ceiling requires descriptor-relative log appends shared by every writer version.
    const tombstoneProof = tombstoneEmpty(base, hash, tombstone, claims);
    if (tombstoneProof !== "empty") return restore(tombstone, dir) ? tombstoneProof === "unreadable work index" ? tombstoneProof : "busy" : "conflict";
    return undefined;
  } catch { return "unavailable"; }
  finally { closeClaims(claims); }
}

function sameProofPaths(left: Proof & { ok: true }, right: Proof & { ok: true }): boolean {
  return left.databases.length === right.databases.length
    && left.databases.every((file, index) => file === right.databases[index])
    && left.work?.index === right.work?.index && left.work?.mutation === right.work?.mutation;
}

function sameProofShape(left: Proof & { ok: true }, right: Proof & { ok: true }): boolean {
  return left.databases.length === right.databases.length
    && Boolean(left.work) === Boolean(right.work)
    && Boolean(left.work?.index) === Boolean(right.work?.index)
    && Boolean(left.work?.mutation) === Boolean(right.work?.mutation);
}

/** The complete tombstone proof is repeated while every existing capture and work database remains claimed. */
function tombstoneEmpty(base: string, hash: string, tombstone: string, claims: ShardClaims): ClaimProof {
  try {
    const proof = inspectLocked(tombstone, Date.now());
    if (!proof.ok || !sameProofShape(claims.files, proof)) return "not empty";
    const claimProof = claimsProveEmpty(claims);
    if (claimProof !== "empty") return claimProof;
    if (proof.cursors.some(leaseHeld)) return "not empty";
    if (!spoolsEmpty(tombstone)) return "not empty";
    const descriptor = JSON.parse(readFileSync(join(tombstone, "project.json"), "utf8")) as { key?: unknown; local?: unknown };
    const key = descriptor?.key;
    if (typeof key !== "string" || descriptor.local !== true || !isLocalKey(key) || shardKeyHash(key) !== hash) return "not empty";
    const aliases = effectiveAliases(base);
    if ([...aliases.keys(), ...aliases.values()].includes(key) || lifecycleResolver(base)(key) !== "active") return "not empty";
    return placementAllows(base, key) ? "empty" : "not empty";
  } catch { return "not empty"; }
}

/** Rechecks the pending-purge barrier and capture format admission immediately before a destructive step. */
function admitted(base: string): boolean {
  try { assertFormatFloor(base, "capture"); return true; } catch { return false; }
}

/** Puts a tombstone back at its shard path; false (and the tombstone kept) when that path was recreated meanwhile. */
function restore(tombstone: string, dir: string): boolean {
  if (existsSync(dir)) return false;
  renameSync(tombstone, dir);
  return true;
}

/** Deletes tombstones past the grace period that are still provably empty; restores or keeps any that gained data. */
function sweep(base: string, now: number, graceMs: number, waitMs: number, report: EmptyShardReport): void {
  const root = join(base, RETIRED);
  if (!existsSync(root)) return;
  for (const name of readdirSync(root).sort()) {
    const match = tombstoneName.exec(name);
    if (!match) continue;
    const hash = match[1]!, tombstone = join(root, name), dir = join(base, "projects", hash);
    if (now - Number(match[2]) < graceMs) continue;
    let verdict: "empty" | "busy" | "data" | "unreadable work index" = "empty", bytes = 0;
    let claims: ShardClaims | undefined;
    try {
      let proof: Proof;
      try { proof = inspect(tombstone, now, 0); } catch { proof = { ok: false, reason: "unreadable" }; }
      if (!proof.ok) verdict = "data";
      else {
        bytes = proof.bytes;
        const acquired = acquireShardClaims(proof, waitMs);
        if ("reason" in acquired) verdict = acquired.reason === "busy" ? "busy" : acquired.reason === "unreadable work index" ? "unreadable work index" : "data";
        else {
          claims = acquired.claims;
          const again = inspectLocked(tombstone, now);
          const claimProof = claimsProveEmpty(claims);
          const tombstoneProof = again.ok ? tombstoneEmpty(base, hash, tombstone, claims) : "not empty";
          if (claimProof === "unreadable work index" || tombstoneProof === "unreadable work index") verdict = "unreadable work index";
          else if (claimProof === "busy" || tombstoneProof === "busy") verdict = "busy";
          else if (!again.ok || !sameProofPaths(proof, again) || claimProof !== "empty" || again.cursors.some(leaseHeld) || tombstoneProof !== "empty") verdict = "data";
        }
      }
      // A purge or floor recorded since the run began keeps the tombstone exactly where it is: no delete and no restore.
      if (!admitted(base)) { report.skipped.push({ hash, reason: "refused" }); continue; }
      if (verdict === "empty") { rmSync(tombstone, { recursive: true, force: true }); report.removed.push({ hash, bytes }); continue; }
    } catch { verdict = "busy"; }
    finally { if (claims) closeClaims(claims); }
    if (verdict === "busy") { report.skipped.push({ hash, reason: "busy" }); continue; }
    if (verdict === "unreadable work index") {
      try {
        const restored = restore(tombstone, dir);
        report.skipped.push({ hash, reason: restored ? "unreadable work index" : "conflict", ...(restored ? { nextStep: UNREADABLE_WORK_INDEX_NEXT } : {}) });
      } catch { report.skipped.push({ hash, reason: "conflict" }); }
      continue;
    }
    try { report.skipped.push({ hash, reason: restore(tombstone, dir) ? "restored" : "conflict" }); } catch { report.skipped.push({ hash, reason: "conflict" }); }
  }
}

/** Rechecks the complete tree without applying the idle timestamp to database files opened by our own claims. */
function inspectLocked(dir: string, now: number): Proof { return inspect(dir, now, 0); }

/** Doctor's count: the preview's candidates, counts only. */
export function countEmptyShards(base: string, now?: number, setting?: SettingReader): number {
  try { return retireEmptyShards(base, { ...(setting ? { setting } : {}), ...(now !== undefined ? { now: () => now } : {}) }).candidates.length; } catch { return 0; }
}
