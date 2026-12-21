import { randomBytes } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, opendirSync, readFileSync, rmSync, writeFileSync, type Dir, type Stats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { processLiveness } from "./platform.ts";

export interface Machine { id: string; label: string }

/** Temp-file candidates one sweep inspects, so a directory full of abandoned temp files cannot make a write unbounded. */
const TEMP_SCAN_LIMIT = 64;
/**
 * Names one sweep reads at most. It is larger than the candidate bound because every unrelated name beside the record
 * costs a read, and #1090 records what followed from one bound serving both: a root holding more than 64 other entries
 * kept a stale temp file listed behind them unretired on every write. A root with more names than this still bounds one
 * sweep, and its window does not move between writes.
 */
const TEMP_SCAN_ENTRIES = 1024;
/** Past this age a temp file is not in flight, whatever pid it names: a reused pid can be a live, unrelated process. */
const TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface RetireTempFilesOptions {
  /** Whether the pid a temp file names still runs. The default asks the platform's own identity probe. */
  isLive?: (pid: number) => boolean;
  now?: number;
  maxAgeMs?: number;
  /** Temp files one sweep inspects. */
  limit?: number;
  /** Names one sweep reads, matching or not. */
  entries?: number;
}

/**
 * #1085: retire the `<file>.<pid>.<hex8>.tmp` files an interrupted writer leaves behind. Both `machine.json` and a
 * shard's `project.json` publish by linking a private temp file into place and unlinking it, so a writer that dies in
 * between leaves that file, and the next writer that finds the canonical file never looked at it. Only the exact
 * pattern beside an existing canonical `file` is removed: the canonical file, a live writer's temp file and every
 * other name stay. Only a pid that is gone decides, as in the scratch sweep beside it: a pid whose liveness cannot be
 * told keeps its file, and a live one can be a reused pid whose file the age bound answers for. Returns how many files
 * it retired.
 *
 * The one caller is the work-list writer open (`src/memory/work-lists.ts`), which runs no earlier than the first
 * work-list write and never on the hook path: `capture.ts` reads `machineId` and `ensureShardDescriptor` on every
 * capture, so a sweep on their found paths would sit inside `HANDLER_MS`.
 */
export function retireAbandonedTempFiles(file: string, options: RetireTempFilesOptions = {}): number {
  const limit = options.limit ?? TEMP_SCAN_LIMIT, entries = options.entries ?? TEMP_SCAN_ENTRIES;
  if (limit <= 0 || entries <= 0) return 0;
  try { if (!lstatSync(file).isFile()) return 0; } catch { return 0; }
  const dir = dirname(file), now = options.now ?? Date.now(), maxAgeMs = options.maxAgeMs ?? TEMP_MAX_AGE_MS;
  const isLive = options.isLive ?? ((pid: number) => processLiveness(pid) !== "gone");
  const owned = (stat: Stats): boolean => {
    const uid = process.getuid?.();
    return !stat.isSymbolicLink() && stat.isFile() && (uid === undefined || stat.uid === uid);
  };
  const temp = new RegExp(`^${basename(file).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.([0-9]+)\\.([0-9a-f]{8})\\.tmp$`);
  let handle: Dir;
  try { handle = opendirSync(dir); } catch { return 0; }
  let retired = 0, read = 0, inspected = 0;
  try {
    for (;;) {
      if (read >= entries || inspected >= limit) break;
      const entry = handle.readSync();
      if (!entry) break;
      read++;
      const match = temp.exec(entry.name);
      if (!match) continue;
      inspected++;
      const path = join(dir, entry.name);
      let stat: Stats;
      try { stat = lstatSync(path); } catch { continue; }
      if (!owned(stat)) continue;
      if (isLive(Number(match[1])) && now - stat.mtimeMs < maxAgeMs) continue;
      try { rmSync(path, { force: true }); retired++; } catch { /* another sweep retired it first */ }
    }
  } catch { /* an unreadable entry ends the sweep with what it retired so far */ }
  finally { try { handle.closeSync(); } catch { /* already closed */ } }
  return retired;
}

/** Random per `~/.agenthub`, with a person-given label; created on first use. */
export function machineId(dir: string): Machine {
  const file = join(dir, "machine.json");
  const read = (): Machine | undefined => {
    try {
      const m = JSON.parse(readFileSync(file, "utf8")) as Machine;
      if (/^[0-9a-f]{16}$/.test(m?.id)) return { id: m.id, label: typeof m.label === "string" ? m.label : m.id };
    } catch { /* none, or unreadable */ }
    return undefined;
  };
  const found = read();
  if (found) return found;
  // Hubs of several projects can start at once on a fresh home: each writes its own temp file and links it into place,
  // which fails if another got there first; then everyone reads the one identity that won.
  const id = randomBytes(8).toString("hex");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify({ id, label: id }) + "\n", { mode: 0o600 });
  try { linkSync(tmp, file); } catch { /* another process created it: its identity wins */ } finally { rmSync(tmp, { force: true }); }
  // A file that is there but holds no valid id is never overwritten (another process may be reading it): the store
  // fails to open, so the hub says hub memory is unavailable instead of filing notes under no machine.
  const won = read();
  if (!won) throw new Error(`${file} holds no valid machine id; remove it and a new one is made`);
  return won;
}

