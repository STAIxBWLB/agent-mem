import { Database } from "bun:sqlite";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { hashJSON } from "./generation.ts";
import { realPath } from "./platform.ts";

const MATCHER_BYTES = 4096, DB_BYTES = 64 * 1024 * 1024, MAX_ROWS = 100_000, MAX_SHARDS = 4096;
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

/** Preview from a private in-memory image. An uncheckpointed WAL is never silently ignored. */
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
    let budget = DB_BYTES, rowsLeft = MAX_ROWS;
    const observed: { file: string; stamp: string }[] = [];
    const state = (file: string) => {
      const db = lstatSync(file, { throwIfNoEntry: false });
      for (const suffix of ["-wal", "-journal"]) {
        const sidecar = lstatSync(file + suffix, { throwIfNoEntry: false });
        if (sidecar && (!sidecar.isFile() || sidecar.size !== 0)) return unavailable();
      }
      if (db && (!db.isFile() || realPath(file) !== file)) return unavailable();
      return db ? stamp(db) : "absent";
    };
    for (const { store, location, file } of files) {
      const before = state(file);
      observed.push({ file, stamp: before });
      if (before === "absent") continue;
      const bytes = privateBytes(file, budget);
      budget -= bytes.length;
      const image = new Uint8Array(bytes);
      if (image.length < 100 || Buffer.from(image.subarray(0, 15)).toString("latin1") !== "SQLite format 3" || image[15] !== 0) return unavailable();
      // The detached main-file image has no WAL. Normalize its journal header in memory only.
      if (image[18] === 2) image[18] = 1;
      if (image[19] === 2) image[19] = 1;
      const db = Database.deserialize(image, { readonly: true });
      try {
        const query = store === "capture" ? "SELECT * FROM rows ORDER BY id LIMIT ?" : "SELECT * FROM candidates ORDER BY id LIMIT ?";
        for (const row of db.query(query).iterate(rowsLeft + 1) as Iterable<Record<string, unknown>>) {
          if (--rowsLeft < 0) return unavailable();
          const input = store === "capture" ? row.excerpt : JSON.parse(String(row.payload));
          if (!contains(input, needle)) continue;
          if (store === "capture" ? typeof row.id !== "number" || !Number.isSafeInteger(row.id) || row.id < 1
            : typeof row.id !== "string" || !/^[a-f0-9]{64}$/.test(row.id)) return unavailable();
          matches.push({ store, location, id: String(row.id), rowHash: hashJSON(row) });
        }
      } finally { db.close(); }
      sources.push({ store, location, hash: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") });
    }
    if (observed.some(item => state(item.file) !== item.stamp) || (root && JSON.stringify(readdirSync(projects).sort()) !== JSON.stringify(dirs))) return unavailable();
    return { matches, sources };
  } catch { return unavailable(); }
}
