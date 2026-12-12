import { Database } from "bun:sqlite";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { effectiveAliases } from "./aliases.ts";
import { assertFormatFloor } from "./formats.ts";
import { walkShards } from "./catalog.ts";
import { CAPTURE_BUSY_TIMEOUT_MS } from "./capture.ts";
import { lifecycleResolver } from "./lifecycle.ts";
import { processLiveness } from "./platform.ts";
import { isLocalKey, placementRealmView, shardKeyHash } from "./shard.ts";

/**
 * #778: retirement of empty, idle, capture-only local-key shards. A shard qualifies only when every proof holds; any unknown file, an unreadable
 * database or a proof that cannot be completed keeps it. Retirement re-proves emptiness under the capture write lock and renames the shard to a
 * tombstone; a later run past the grace period deletes it only if it is still empty. Nothing is appended to any log: the shard held no entries.
 */
// ponytail: a fixed 24 h idle window and a 256-entry walk per shard; make them configurable if real homes need other bounds.
export const EMPTY_SHARD_IDLE_MS = 24 * 3600_000;
const MAX_ENTRIES = 256;
const machineFile = /^(?:capture\.db|config\.json)$/;
// #839 B2: `<64hex>.title` holds only the digest of the last Kimi title an ingest cursor handled; it is capture-only state.
const cursorFile = /^(?:\.rotation-[a-z]+\.db|[0-9a-f]{64}\.db|[0-9a-f]{64}\.title|[a-z]+-[0-9a-f]{32}\.json)$/;

export interface EmptyShard { hash: string; bytes: number }
export interface EmptyShardSkip { hash: string; reason: string }

type Proof = { ok: true; bytes: number; databases: string[]; cursors: string[] } | { ok: false; reason: string };

/** Every file under the shard must be a known capture-only file, none newer than the idle bound, no WAL/journal frames, no spool segment. */
function inspect(dir: string, now: number, idleMs: number): Proof {
  let bytes = 0, entries = 0;
  const databases: string[] = [], cursors: string[] = [];
  const fresh = (mtimeMs: number) => now - mtimeMs < idleMs;
  const top = lstatSync(dir);
  if (!top.isDirectory() || top.isSymbolicLink()) return { ok: false, reason: "not a directory" };
  for (const name of readdirSync(dir)) {
    if (++entries > MAX_ENTRIES) return { ok: false, reason: "too many entries" };
    const path = join(dir, name), stat = lstatSync(path);
    if (stat.isSymbolicLink()) return { ok: false, reason: "unknown file" };
    if (name === "project.json" && stat.isFile()) { bytes += stat.size; if (fresh(stat.mtimeMs)) return { ok: false, reason: "recent" }; continue; }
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
        if (cstat.isFile() && child === "capture.db-wal") { if (cstat.size > 0) return { ok: false, reason: "busy" }; continue; }
        if (cstat.isFile() && child === "capture.db-journal") return { ok: false, reason: "busy" };
        if (fresh(cstat.mtimeMs)) return { ok: false, reason: "recent" };
        if (cstat.isFile() && machineFile.test(child)) { bytes += cstat.size; if (child === "capture.db") databases.push(file); continue; }
        if (cstat.isDirectory() && child === "spool") { if (!spoolEmpty(file)) return { ok: false, reason: "pending spool" }; continue; }
        if (cstat.isDirectory() && child === "ingest") {
          for (const cursor of readdirSync(file)) {
            if (++entries > MAX_ENTRIES) return { ok: false, reason: "too many entries" };
            const cfile = join(file, cursor), s = lstatSync(cfile);
            if (!s.isFile() || s.isSymbolicLink()) return { ok: false, reason: "unknown file" };
            if (fresh(s.mtimeMs)) return { ok: false, reason: "recent" };
            if (/\.db-(?:wal|shm|journal)$/.test(cursor)) return { ok: false, reason: "busy" };
            if (!cursorFile.test(cursor)) return { ok: false, reason: "unknown file" };
            bytes += s.size; if (cursor.endsWith(".db")) cursors.push(cfile);
          }
          continue;
        }
        return { ok: false, reason: "unknown file" };
      }
    }
  }
  return { ok: true, bytes, databases, cursors };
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

/** A grace period after the tombstone rename: a writer that opened the shard before it can still finish, and the sweep then finds its data. */
// ponytail: a fixed 10 min grace; a shared shard fence for spool writers, shard creators and retirement is the upgrade that removes it.
export const RETIRED_GRACE_MS = 10 * 60_000;
const RETIRED = "retired-shards";
const tombstoneName = /^([0-9a-f]{16})-(\d{13})-[0-9a-f-]{36}$/;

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
interface RetireOptions { confirm?: boolean; now?: () => number; idleMs?: number; graceMs?: number; /** Test seam: runs between the final check under the lock and the rename. */ beforeRename?: (dir: string) => void }

/**
 * Preview unless `confirm`. Confirmation moves each proven shard to a tombstone under `<home>/retired-shards/` (outside `projects/`, which placement
 * capture requires to hold only shards), and a later confirmation past the grace period deletes a tombstone only after proving it still empty under its
 * capture write lock. A tombstone that gained data is restored to its path, or kept and reported when that path was recreated. The report carries shard
 * hashes, counts and bytes only, never keys or paths.
 */
export function retireEmptyShards(base: string, opts: RetireOptions = {}): EmptyShardReport {
  // A pending purge or a capture floor above this reader refuses the preview and every effect, before any database is opened.
  assertFormatFloor(base, "capture");
  const now = (opts.now ?? Date.now)(), idleMs = opts.idleMs ?? EMPTY_SHARD_IDLE_MS;
  const report: EmptyShardReport = { dryRun: opts.confirm !== true, idleHours: idleMs / 3600_000, candidates: [], retired: [], removed: [], skipped: [] };
  if (!report.dryRun) sweep(base, now, opts.graceMs ?? RETIRED_GRACE_MS, report);
  const aliases = effectiveAliases(base), named = new Set([...aliases.keys(), ...aliases.values()]);
  const state = lifecycleResolver(base);
  for (const shard of walkShards(base)) {
    if (!shard.local || !isLocalKey(shard.key) || named.has(shard.key) || state(shard.key) !== "active") continue;
    if (!placementAllows(base, shard.key)) continue;
    const dir = join(base, "projects", shard.hash);
    let proof: Proof;
    try { proof = inspect(dir, now, idleMs); } catch { proof = { ok: false, reason: "unreadable" }; }
    if (!proof.ok) { if (proof.reason === "busy" || proof.reason === "pending spool") report.skipped.push({ hash: shard.hash, reason: proof.reason }); continue; }
    if (proof.cursors.some(leaseHeld)) { report.skipped.push({ hash: shard.hash, reason: "busy" }); continue; }
    if (proof.databases.some(file => rowCount(file) !== 0)) continue;
    report.candidates.push({ hash: shard.hash, bytes: proof.bytes });
    if (report.dryRun) continue;
    const reason = retireOne(base, shard.hash, shard.key, dir, now, idleMs, opts.beforeRename);
    if (reason) report.skipped.push({ hash: shard.hash, reason }); else report.retired.push({ hash: shard.hash, bytes: proof.bytes });
  }
  return report;
}

/** Re-proves under each capture database's write lock, then renames the shard to a tombstone. Returns a skip reason, or undefined when retired. */
function retireOne(base: string, hash: string, key: string, dir: string, now: number, idleMs: number, beforeRename?: (dir: string) => void): string | undefined {
  const first = (() => { try { return inspect(dir, now, idleMs); } catch { return { ok: false as const, reason: "unreadable" }; } })();
  if (!first.ok) return first.reason;
  const locks: Database[] = [];
  try {
    for (const file of first.databases) {
      const db = new Database(file); locks.push(db);
      db.run(`PRAGMA busy_timeout = ${CAPTURE_BUSY_TIMEOUT_MS}`);
      try { db.run("BEGIN IMMEDIATE"); } catch { return "busy"; }
      if ((db.query("SELECT COUNT(*) AS n FROM (SELECT 1 FROM rows LIMIT 1)").get() as { n: number }).n !== 0) return "not empty";
    }
    // Under the lock: no spool segment, no WAL frames beyond our own connection's, no live lease, nothing new, and placement still allows it.
    const again = (() => { try { return inspectLocked(dir, now, idleMs); } catch { return { ok: false as const, reason: "unreadable" }; } })();
    if (!again.ok) return again.reason;
    if (again.cursors.some(leaseHeld)) return "busy";
    if (!placementAllows(base, key)) return "placement unproved";
    beforeRename?.(dir);
    if (!admitted(base)) return "refused";
    const root = join(base, RETIRED); mkdirSync(root, { recursive: true, mode: 0o700 });
    const tombstone = join(root, `${hash}-${String(now).padStart(13, "0")}-${randomUUID()}`);
    renameSync(dir, tombstone);
    // Nothing but the SQLite lock fences other writers: anything published after the final check (a spool segment, a curated or generation file)
    // is now in the tombstone, so the whole tree is proven again and the tombstone goes back unless it is still a capture-only empty shard.
    if (!tombstoneEmpty(base, hash, tombstone)) return restore(tombstone, dir) ? "busy" : "conflict";
    return undefined;
  } catch { return "unavailable"; }
  finally { for (const db of locks) { try { db.run("ROLLBACK"); } catch { /* not started */ } db.close(); } }
}

/**
 * The complete proof on a tombstone: the same capture-only file tree (idle bound aside: our own locking touched it), no held cursor lease, empty
 * spools, and a descriptor whose local key still hashes to this name and that no alias, lifecycle op or unverified placement protects.
 */
function tombstoneEmpty(base: string, hash: string, tombstone: string): boolean {
  try {
    const proof = inspect(tombstone, Date.now(), 0);
    if (!proof.ok || proof.cursors.some(leaseHeld) || !spoolsEmpty(tombstone)) return false;
    const descriptor = JSON.parse(readFileSync(join(tombstone, "project.json"), "utf8")) as { key?: unknown; local?: unknown };
    const key = descriptor?.key;
    if (typeof key !== "string" || descriptor.local !== true || !isLocalKey(key) || shardKeyHash(key) !== hash) return false;
    const aliases = effectiveAliases(base);
    if ([...aliases.keys(), ...aliases.values()].includes(key) || lifecycleResolver(base)(key) !== "active") return false;
    return placementAllows(base, key);
  } catch { return false; }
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
function sweep(base: string, now: number, graceMs: number, report: EmptyShardReport): void {
  const root = join(base, RETIRED);
  if (!existsSync(root)) return;
  for (const name of readdirSync(root).sort()) {
    const match = tombstoneName.exec(name);
    if (!match) continue;
    const hash = match[1]!, tombstone = join(root, name), dir = join(base, "projects", hash);
    if (now - Number(match[2]) < graceMs) continue;
    const locks: Database[] = [];
    let verdict: "empty" | "busy" | "data" = "empty", bytes = 0;
    try {
      for (const machine of existsSync(join(tombstone, "machine")) ? readdirSync(join(tombstone, "machine")) : []) {
        const file = join(tombstone, "machine", machine, "capture.db");
        if (!existsSync(file)) continue;
        bytes += lstatSync(file).size;
        const db = new Database(file); locks.push(db);
        db.run(`PRAGMA busy_timeout = ${CAPTURE_BUSY_TIMEOUT_MS}`);
        try { db.run("BEGIN IMMEDIATE"); } catch { verdict = "busy"; break; }
        if ((db.query("SELECT COUNT(*) AS n FROM (SELECT 1 FROM rows LIMIT 1)").get() as { n: number }).n !== 0) { verdict = "data"; break; }
      }
      if (verdict === "empty" && !tombstoneEmpty(base, hash, tombstone)) verdict = "data";
      // A purge or floor recorded since the run began keeps the tombstone exactly where it is: no delete and no restore.
      if (!admitted(base)) { report.skipped.push({ hash, reason: "refused" }); continue; }
      if (verdict === "empty") { rmSync(tombstone, { recursive: true, force: true }); report.removed.push({ hash, bytes }); continue; }
    } catch { verdict = "busy"; }
    finally { for (const db of locks) { try { db.run("ROLLBACK"); } catch { /* not started */ } db.close(); } }
    if (verdict === "busy") { report.skipped.push({ hash, reason: "busy" }); continue; }
    try { report.skipped.push({ hash, reason: restore(tombstone, dir) ? "restored" : "conflict" }); } catch { report.skipped.push({ hash, reason: "conflict" }); }
  }
}

/** The same proof, tolerating the WAL and shared-memory files our own locking connection creates (no other connection can write while we hold it). */
function inspectLocked(dir: string, now: number, idleMs: number): Proof {
  // The locking connection itself just touched capture.db-wal/-shm; a recent mtime or busy file there is ours, so only the other rules are rechecked.
  let bytes = 0;
  const cursors: string[] = [];
  for (const machine of readdirSync(join(dir, "machine"))) {
    const mdir = join(dir, "machine", machine);
    for (const child of readdirSync(mdir)) {
      const file = join(mdir, child);
      if (child === "spool") { if (!spoolEmpty(file)) return { ok: false, reason: "pending spool" }; continue; }
      if (child === "capture.db-wal") { if (lstatSync(file).size > 0) return { ok: false, reason: "busy" }; continue; }
      if (child === "capture.db-shm" || child === "capture.db-journal") continue;
      if (child === "ingest") {
        for (const cursor of readdirSync(file)) {
          const s = lstatSync(join(file, cursor));
          if (now - s.mtimeMs < idleMs || !cursorFile.test(cursor)) return { ok: false, reason: "recent" };
          if (cursor.endsWith(".db")) cursors.push(join(file, cursor));
        }
        continue;
      }
      if (!machineFile.test(child)) return { ok: false, reason: "unknown file" };
      bytes += lstatSync(file).size;
    }
  }
  return { ok: true, bytes, databases: [], cursors };
}

/** Doctor's count: the preview's candidates, counts only. */
export function countEmptyShards(base: string, now?: number): number {
  try { return retireEmptyShards(base, { ...(now !== undefined ? { now: () => now } : {}) }).candidates.length; } catch { return 0; }
}
