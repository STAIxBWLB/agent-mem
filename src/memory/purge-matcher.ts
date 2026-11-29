import { Database, constants as sqlite } from "bun:sqlite";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { hashJSON } from "./generation.ts";
import { realPath } from "./platform.ts";

const MATCHER_BYTES = 4096, MAX_ROWS = 4_000_000, MAX_MATCHES = 1000, MAX_SHARDS = 4096, MAX_SCAN_MS = 120_000;
const unavailable = (): never => { throw new Error(/* refusal-by-design: operator-knowledge close the sidecar readers or supply a private bounded file. */ "Purge matcher input is unavailable, unclean or over its preview bound; close capture and candidate readers and check docs/purge-design.md."); };
const stamp = (stat: ReturnType<typeof fstatSync>) => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");

function privateBytes(file: string, maximum: number): Buffer {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || before.uid !== process.getuid?.() || (before.mode & 0o077) !== 0 || before.size > maximum) return unavailable();
    const result = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < result.length) {
      const count = readSync(fd, result, offset, result.length - offset, offset);
      if (!count) return unavailable();
      offset += count;
    }
    if (stamp(fstatSync(fd)) !== stamp(before) || stamp(lstatSync(file)) !== stamp(before)) return unavailable();
    return result;
  } finally { closeSync(fd); }
}

export function openPurgeMatcher(file: string): string {
  try {
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(privateBytes(file, MATCHER_BYTES));
    if (!raw.length || raw.includes(String.fromCharCode(0))) return unavailable();
    return raw;
  } catch { return unavailable(); }
}

export interface PurgeSidecarMatch { store: "capture" | "candidate"; location: string; id: string; rowHash: string }
export interface PurgeSidecarSource { store: PurgeSidecarMatch["store"]; location: string; hash: string }
function contains(value: unknown, needle: string): boolean {
  const pending = [value];
  while (pending.length) {
    const next = pending.pop();
    if (typeof next === "string" && next.includes(needle)) return true;
    if (next && typeof next === "object") for (const child of Object.values(next)) pending.push(child);
  }
  return false;
}

/** Stream immutable, checkpointed databases without opening SQLite sidecars or copying the main files. */
export function previewPurgeMatches(home: string, machine: string, needle: string): { matches: PurgeSidecarMatch[]; sources: PurgeSidecarSource[] } {
  try {
    const files: { store: PurgeSidecarMatch["store"]; location: string; file: string }[] = [];
    const projects = join(home, "projects"), root = lstatSync(projects, { throwIfNoEntry: false });
    if (root && (!root.isDirectory() || realPath(projects) !== projects)) return unavailable();
    const dirs = root ? readdirSync(projects).sort() : [];
    if (dirs.length > MAX_SHARDS) return unavailable();
    for (const location of dirs) if (/^[a-f0-9]{16}$/.test(location)) files.push({ store: "capture", location, file: join(projects, location, "machine", machine, "capture.db") });
    files.push({ store: "candidate", location: "home", file: join(home, "candidates.db") });
    const matches: PurgeSidecarMatch[] = [], sources: PurgeSidecarSource[] = [];
    let rowsLeft = MAX_ROWS;
    const deadline = performance.now() + MAX_SCAN_MS;
    const observed: { file: string; stamp: string }[] = [];
    const state = (file: string) => {
      const db = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      for (const suffix of ["-wal", "-journal"]) {
        const sidecar = lstatSync(file + suffix, { throwIfNoEntry: false });
        if (sidecar && (!sidecar.isFile() || sidecar.size !== 0)) return unavailable();
      }
      if (db && (!db.isFile() || db.nlink !== 1n || db.uid !== BigInt(process.getuid?.() ?? -1)
        || (db.mode & 0o077n) !== 0n || realPath(file) !== file)) return unavailable();
      return db ? [db.dev, db.ino, db.size, db.mtimeNs, db.ctimeNs].join(":") : "absent";
    };
    for (const { store, location, file } of files) {
      const before = state(file);
      observed.push({ file, stamp: before });
      if (before === "absent") continue;
      if (performance.now() >= deadline) return unavailable();
      // Bun's boolean readonly option omits SQLITE_OPEN_URI. SQLite builds without USE_URI need the flag explicitly.
      const db = new Database(`${pathToFileURL(file).href}?immutable=1`, sqlite.SQLITE_OPEN_READONLY | sqlite.SQLITE_OPEN_URI);
      try {
        const table = store === "capture" ? "rows" : "candidates";
        if (!db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table)) return unavailable();
        const query = `SELECT * FROM ${table} ORDER BY id LIMIT ?`;
        for (const row of db.query(query).iterate(rowsLeft + 1) as Iterable<Record<string, unknown>>) {
          if (--rowsLeft < 0 || performance.now() >= deadline) return unavailable();
          const input = store === "capture" ? [row.excerpt, JSON.parse(String(row.paths)), row.tool] : JSON.parse(String(row.payload));
          if (!contains(input, needle)) continue;
          if (store === "capture" ? typeof row.id !== "number" || !Number.isSafeInteger(row.id) || row.id < 1
            : typeof row.id !== "string" || !/^[a-f0-9]{64}$/.test(row.id)) return unavailable();
          if (matches.length >= MAX_MATCHES) return unavailable();
          matches.push({ store, location, id: String(row.id), rowHash: hashJSON(row) });
        }
      } finally { db.close(); }
      if (state(file) !== before) return unavailable();
      // The source digest binds filesystem identity; every selected row also carries its own content hash.
      sources.push({ store, location, hash: hashJSON(before) });
    }
    if (observed.some(item => state(item.file) !== item.stamp) || (root && JSON.stringify(readdirSync(projects).sort()) !== JSON.stringify(dirs))) return unavailable();
    return { matches, sources };
  } catch { return unavailable(); }
}
