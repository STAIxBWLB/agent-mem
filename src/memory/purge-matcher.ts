import { Database, constants as sqlite } from "bun:sqlite";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { platform } from "node:os";
import { pathToFileURL } from "node:url";
import { canonicalJSON, hashJSON } from "./generation.ts";
import { MODEL_REVIEW_TABLE } from "./model-review-schema.ts";
import { realPath } from "./platform.ts";

const MATCHER_BYTES = 4096, MAX_ROWS = 4_000_000, MAX_MATCHES = 1000, MAX_SHARDS = 4096, MAX_SCAN_MS = 120_000;
const unavailable = (): never => { throw new Error(/* refusal-by-design: operator-knowledge close the sidecar readers or supply a private bounded file. */ "Purge matcher input is unavailable, unclean or over its preview bound; close capture and candidate readers and check docs/purge-design.md."); };
export function assertPurgeMatcherPlatform(): void {
  if (platform() === "darwin" || platform() === "linux") return;
  /* refusal-by-design: world-action the platform cannot prove all predecessor handles are closed. */
  throw new Error("Purge matcher refused (open-handle proof unavailable on this platform); stop amem and hub processes, then remove matched capture and candidate data using the manual procedure in docs/purge.md.");
}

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

type SidecarLocation = Pick<PurgeSidecarSource, "store" | "location"> & { file: string };
export interface VerifiedPurgeSidecar extends SidecarLocation {
  matches: readonly PurgeSidecarMatch[];
  stamp: string;
  companions: Record<string, string | null>;
}

export function purgeSidecarState(file: string): { stamp: string; companions: Record<string, string | null> } {
  const db = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  const companions: Record<string, string | null> = {};
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = lstatSync(file + suffix, { bigint: true, throwIfNoEntry: false });
    if (sidecar && (!sidecar.isFile() || sidecar.nlink !== 1n || sidecar.uid !== BigInt(process.getuid?.() ?? -1)
      || (suffix !== "-shm" && sidecar.size !== 0n) || (sidecar.mode & 0o022n) !== 0n)) return unavailable();
    companions[suffix] = sidecar ? nativeStamp(sidecar) : null;
  }
  if (db && (!db.isFile() || db.nlink !== 1n || db.uid !== BigInt(process.getuid?.() ?? -1)
    || (db.mode & 0o077n) !== 0n || realPath(file) !== file)) return unavailable();
  return { stamp: db ? nativeStamp(db) : "absent", companions };
}

const nativeStamp = (db: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  [db.dev, db.ino, db.size, db.mtimeNs, db.ctimeNs].join(":");

export function sidecarLocations(home: string, machine: string) {
  if (!/^[a-f0-9]{16}$/.test(machine)) return unavailable();
  const projects = join(home, "projects"), root = lstatSync(projects, { throwIfNoEntry: false });
  if (root && (!root.isDirectory() || realPath(projects) !== projects)) return unavailable();
  const dirs = root ? readdirSync(projects).sort() : [];
  if (dirs.length > MAX_SHARDS) return unavailable();
  const files: SidecarLocation[] = dirs.filter(location => /^[a-f0-9]{16}$/.test(location))
    .map(location => ({ store: "capture", location, file: join(projects, location, "machine", machine, "capture.db") }));
  files.push({ store: "candidate", location: "home", file: join(home, "candidates.db") });
  const assertCurrent = () => {
    const now = lstatSync(projects, { throwIfNoEntry: false });
    if (root ? !now?.isDirectory() || now.dev !== root.dev || now.ino !== root.ino
      || canonicalJSON(readdirSync(projects).sort()) !== canonicalJSON(dirs) : !!now) return unavailable();
  };
  return { files, assertCurrent };
}

export function openImmutablePurgeSidecar(file: string): Database {
  // Bun's boolean readonly option omits SQLITE_OPEN_URI.
  return new Database(`${pathToFileURL(file).href}?immutable=1`, sqlite.SQLITE_OPEN_READONLY | sqlite.SQLITE_OPEN_URI);
}

export function purgeMatchTables(db: Database, store: PurgeSidecarMatch["store"]): string[] {
  if (store === "capture") return ["rows"];
  return db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(MODEL_REVIEW_TABLE)
    ? ["candidates", MODEL_REVIEW_TABLE] : ["candidates"];
}

export function purgeMatchRows(db: Database, store: PurgeSidecarMatch["store"], matches: readonly PurgeSidecarMatch[]): Map<string, Map<string, string>> {
  const tables = new Map(purgeMatchTables(db, store).map(name => [name, new Map<string, string>()]));
  for (const match of matches) {
    const valid = [...tables.keys()].filter(name => {
      const row = db.query(`SELECT * FROM ${name} WHERE id = ?`).get(store === "capture" ? Number(match.id) : match.id);
      return row && hashJSON(row) === match.rowHash;
    });
    if (valid.length !== 1) return unavailable();
    const table = tables.get(valid[0]!)!;
    if (table.has(match.id)) return unavailable();
    table.set(match.id, match.rowHash);
  }
  return tables;
}

export function assertPurgeSidecarUnchanged(source: VerifiedPurgeSidecar): void {
  const current = purgeSidecarState(source.file);
  if (current.stamp !== source.stamp || canonicalJSON(current.companions) !== canonicalJSON(source.companions)) return unavailable();
}

/** Re-verify the sealed inventory and row hashes without retaining the matcher or its literal. */
export function revalidatePurgeSidecars(home: string, machine: string,
  sealed: { matches: readonly PurgeSidecarMatch[]; sources: readonly PurgeSidecarSource[] }): VerifiedPurgeSidecar[] {
  try {
    const locations = sidecarLocations(home, machine), sources: PurgeSidecarSource[] = [];
    const verified: VerifiedPurgeSidecar[] = [];
    const observed = locations.files.map(item => ({ ...item, ...purgeSidecarState(item.file), matches: sealed.matches.filter(match =>
      item.store === match.store && item.location === match.location) }));
    if (sealed.matches.length > MAX_MATCHES || observed.reduce((sum, row) => sum + row.matches.length, 0) !== sealed.matches.length) return unavailable();
    for (const source of observed) {
      if (source.stamp === "absent") { if (source.matches.length) return unavailable(); continue; }
      sources.push({ store: source.store, location: source.location, hash: hashJSON(source.stamp) });
      if (!source.matches.length) continue;
      const db = openImmutablePurgeSidecar(source.file);
      try {
        purgeMatchRows(db, source.store, source.matches);
      } finally { db.close(); }
      verified.push(source);
    }
    if (canonicalJSON(sealed.sources) !== canonicalJSON(sources)) return unavailable();
    for (const source of observed) assertPurgeSidecarUnchanged(source);
    locations.assertCurrent();
    return verified;
  } catch { return unavailable(); }
}

/** Stream immutable, checkpointed databases without opening SQLite sidecars or copying the main files. */
export function previewPurgeMatches(home: string, machine: string, needle: string): { matches: PurgeSidecarMatch[]; sources: PurgeSidecarSource[] } {
  try {
    const { files, assertCurrent } = sidecarLocations(home, machine);
    const matches: PurgeSidecarMatch[] = [], sources: PurgeSidecarSource[] = [];
    let rowsLeft = MAX_ROWS;
    const deadline = performance.now() + MAX_SCAN_MS;
    const observed: VerifiedPurgeSidecar[] = [];
    for (const { store, location, file } of files) {
      const before = { store, location, file, ...purgeSidecarState(file), matches: [] };
      observed.push(before);
      if (before.stamp === "absent") continue;
      if (performance.now() >= deadline) return unavailable();
      // Bun's boolean readonly option omits SQLITE_OPEN_URI. SQLite builds without USE_URI need the flag explicitly.
      const db = openImmutablePurgeSidecar(file);
      try {
        for (const table of purgeMatchTables(db, store)) {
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
        }
      } finally { db.close(); }
      assertPurgeSidecarUnchanged(before);
      // The source digest binds filesystem identity; every selected row also carries its own content hash.
      sources.push({ store, location, hash: hashJSON(before.stamp) });
    }
    for (const source of observed) assertPurgeSidecarUnchanged(source);
    assertCurrent();
    return { matches, sources };
  } catch { return unavailable(); }
}
