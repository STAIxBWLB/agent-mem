import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** Every file under `dir`, recursively, as sorted relative paths. */
export const homeFiles = (dir: string, under = ""): string[] => readdirSync(join(dir, under), { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? homeFiles(dir, join(under, e.name)) : [join(under, e.name)]).sort();

/**
 * #1039, #1041: a whole-home snapshot for read-only checks. Every file keeps its size and inode, and every file but an existing
 * full `-shm` its mtime and ctime (SQLite may rewrite WAL-index contents in place). With `hash`, non-`-shm` files add their sha256.
 */
export const homeSnapshot = (dir: string, options: { hash?: boolean } = {}) => Object.fromEntries(homeFiles(dir).map(name => {
  const s = statSync(join(dir, name), { bigint: true });
  if (name.endsWith("-shm")) return [name, { size: s.size, ino: s.ino }];
  return [name, { size: s.size, ino: s.ino, mtimeNs: s.mtimeNs, ctimeNs: s.ctimeNs,
    ...(options.hash ? { sha256: createHash("sha256").update(readFileSync(join(dir, name))).digest("hex") } : {}) }];
}));
