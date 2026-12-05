import { Database } from "bun:sqlite";
import { lstatSync, readdirSync, renameSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { effectiveAliases } from "./aliases.ts";
import { walkShards } from "./catalog.ts";
import { CAPTURE_BUSY_TIMEOUT_MS } from "./capture.ts";
import { lifecycleResolver } from "./lifecycle.ts";
import { processLiveness } from "./platform.ts";
import { isLocalKey, placementRealmView } from "./shard.ts";

/**
 * #778: retirement of empty, idle, capture-only local-key shards. A shard qualifies only when every proof holds; any unknown file, an unreadable
 * database or a proof that cannot be completed keeps it. Removal re-proves emptiness under the capture write lock, renames the shard to a tombstone in
 * the same parent (walkShards matches only 16-hex names, so a tombstone is never read as a shard) and then removes it. Nothing is appended to any log:
 * the shard held no entries.
 */
// ponytail: a fixed 24 h idle window and a 256-entry walk per shard; make them configurable if real homes need other bounds.
export const EMPTY_SHARD_IDLE_MS = 24 * 3600_000;
const MAX_ENTRIES = 256;
const machineFile = /^(?:capture\.db|config\.json)$/;
const cursorFile = /^(?:\.rotation-[a-z]+\.db|[0-9a-f]{64}\.db|[a-z]+-[0-9a-f]{32}\.json)$/;

export interface EmptyShard { hash: string; bytes: number }
export interface EmptyShardSkip { hash: string; reason: string }
export interface EmptyShardReport { dryRun: boolean; idleHours: number; candidates: EmptyShard[]; removed: EmptyShard[]; skipped: EmptyShardSkip[] }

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
        if (cstat.isDirectory() && child === "spool") { if (readdirSync(file).length) return { ok: false, reason: "pending spool" }; continue; }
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

/** Preview unless `confirm`. Keys and paths never leave this function: the report carries shard hashes, counts and bytes only. */
export function retireEmptyShards(base: string, opts: { confirm?: boolean; now?: () => number; idleMs?: number } = {}): EmptyShardReport {
  const now = (opts.now ?? Date.now)(), idleMs = opts.idleMs ?? EMPTY_SHARD_IDLE_MS;
  const report: EmptyShardReport = { dryRun: opts.confirm !== true, idleHours: idleMs / 3600_000, candidates: [], removed: [], skipped: [] };
  const aliases = effectiveAliases(base), named = new Set([...aliases.keys(), ...aliases.values()]);
  const state = lifecycleResolver(base);
  let view: ReturnType<typeof placementRealmView>;
  try { view = placementRealmView(base); } catch { return report; } // no placement proof: keep everything
  for (const shard of walkShards(base)) {
    if (!shard.local || !isLocalKey(shard.key) || named.has(shard.key) || state(shard.key) !== "active") continue;
    if (view?.kind === "inventory" && view.admitted(shard.hash)) continue;
    const dir = join(base, "projects", shard.hash);
    let proof: Proof;
    try { proof = inspect(dir, now, idleMs); } catch { proof = { ok: false, reason: "unreadable" }; }
    if (!proof.ok) { if (proof.reason === "busy" || proof.reason === "pending spool") report.skipped.push({ hash: shard.hash, reason: proof.reason }); continue; }
    if (proof.cursors.some(leaseHeld)) { report.skipped.push({ hash: shard.hash, reason: "busy" }); continue; }
    if (proof.databases.some(file => rowCount(file) !== 0)) continue;
    report.candidates.push({ hash: shard.hash, bytes: proof.bytes });
    if (report.dryRun) continue;
    const reason = retireOne(base, shard.hash, dir, now, idleMs);
    if (reason) report.skipped.push({ hash: shard.hash, reason }); else report.removed.push({ hash: shard.hash, bytes: proof.bytes });
  }
  return report;
}

/** Re-proves under each capture database's write lock, then tombstones and removes. Returns a skip reason, or undefined when removed. */
function retireOne(base: string, hash: string, dir: string, now: number, idleMs: number): string | undefined {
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
    // Under the lock: no spool segment, no WAL or journal frames beyond our own connection's, no live lease, nothing new.
    const again = (() => { try { return inspectLocked(dir, now, idleMs); } catch { return { ok: false as const, reason: "unreadable" }; } })();
    if (!again.ok) return again.reason;
    if (again.cursors.some(leaseHeld)) return "busy";
    const tombstone = join(base, "projects", `.retired-${hash}-${randomUUID()}`);
    renameSync(dir, tombstone);
    for (const db of locks.splice(0)) { try { db.run("ROLLBACK"); } catch { /* closing releases it */ } db.close(); }
    rmSync(tombstone, { recursive: true, force: true });
    return undefined;
  } catch { return "unavailable"; }
  finally { for (const db of locks) { try { db.run("ROLLBACK"); } catch { /* not started */ } db.close(); } }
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
      if (child === "spool") { if (readdirSync(file).length) return { ok: false, reason: "pending spool" }; continue; }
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
