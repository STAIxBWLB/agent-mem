import { Database, constants } from "bun:sqlite";
import { lstatSync, opendirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { aliasLogPath, resolveAlias } from "./aliases.ts";
import { CAPTURE_MAX_EXCERPT, CAPTURE_MAX_PATHS, TRANSCRIPT_CAPTURE_EVENTS } from "./capture-input.ts";
import { MemoryConfigError, loadAmemConfig, machineConfigPath, repoConfigPath, repoConfigRoot } from "./config.ts";
import { assertFormatFloor, formatsPath } from "./formats.ts";
import { hashJSON, readProfileJSON } from "./generation.ts";
import { lifecyclePath, projectState } from "./lifecycle.ts";
import { realPath } from "./platform.ts";
import { createStandalonePolicy } from "./policy.ts";
import { memoryProjectKey } from "./project.ts";
import { stripPrivateDeep } from "./private-spans.ts";
import { assertNoPendingPurge } from "./purge-intent.ts";
import { MAX_CAPTURE_DATABASE_BYTES, SESSION_SNAPSHOT_ROWS } from "./settings-io-defaults.ts";
import { readShardDescriptor, shardKeyHash } from "./shard.ts";

const SCHEMA = "agent-mem.capture-read-only-export/v1";
const SESSION = /^[a-f0-9]{16}$/;
type SessionOpenCause = "finished-session-evidence-unavailable" | "activity-after-session-end";
type Reason = "absent" | "session-open" | "stale" | "pending-wal" | "bounds" | "unprovable";
interface CaptureExportOptions { base: string; cwd: string }
interface CaptureExportResult { incomplete: boolean; jsonl: string }
export interface CaptureExportRow {
  id: number; project: string; at: string; agent: string; event: string; tool: string | null; paths: string;
  status: string | null; excerpt: string; session: string; subagent: number | null;
}

/** Fixed, data-free configuration refusals can also be shown to marked CLI callers. */
export class CaptureExportRefusal extends Error {}

class IncompleteCapture extends Error {
  constructor(readonly reason: Reason, readonly detail?: SessionOpenCause) { super(reason); }
}
const incomplete = (reason: Reason, cause?: SessionOpenCause): never => { throw new IncompleteCapture(reason, cause); };

function stamp(path: string, identityOnly = false): string {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return "absent";
  if (stat.isSymbolicLink() || !stat.isDirectory() && !stat.isFile()) return incomplete("unprovable");
  return (identityOnly ? [stat.dev, stat.ino, stat.mode, stat.nlink] : [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs]).join(":");
}

function emptySpool(path: string, pin: (path: string) => void, allowed: ReadonlySet<string>): void {
  pin(path);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) return incomplete("unprovable");
  const reader = opendirSync(path);
  try {
    for (;;) {
      const entry = reader.readSync();
      if (!entry) return;
      if (!entry.isDirectory() || !allowed.has(entry.name)) return incomplete("stale");
    }
  } finally { reader.closeSync(); }
}

function checkedPaths(row: CaptureExportRow, project: string, session: string): string[] {
  const paths: unknown = JSON.parse(row.paths);
  if (!Number.isSafeInteger(row.id) || row.id < 1 || row.project !== project || row.session !== session
    || typeof row.at !== "string" || !Number.isFinite(Date.parse(row.at))
    || typeof row.agent !== "string" || !row.agent || typeof row.event !== "string" || !row.event
    || row.tool !== null && typeof row.tool !== "string" || row.status !== null && typeof row.status !== "string"
    || typeof row.excerpt !== "string" || Buffer.byteLength(row.excerpt) > CAPTURE_MAX_EXCERPT * 4
    || row.subagent !== null && row.subagent !== 0 && row.subagent !== 1
    || !Array.isArray(paths) || paths.length > CAPTURE_MAX_PATHS || !paths.every(path => typeof path === "string" && path.length <= 400))
    return incomplete("unprovable");
  return paths;
}

function result(rows: string[], withheld: number, reason?: Reason, cause?: SessionOpenCause): CaptureExportResult {
  const trailer = { schema: SCHEMA, type: "trailer", incomplete: reason !== undefined, exported: rows.length, withheld, ...(reason ? { reason } : {}), ...(cause ? { cause } : {}) };
  return { incomplete: reason !== undefined, jsonl: [...rows, JSON.stringify(trailer)].join("\n") };
}

function visitCaptureSession(base: string, key: string, session: string, pin: (path: string, identityOnly?: boolean) => void,
  visit: (row: CaptureExportRow, paths: string[], machineId: string) => void, maxRows: number, through?: number): number {
  const bounded = through !== undefined;
  pin(join(base, "machine.json"));
  const machine = readProfileJSON(join(base, "machine.json"), 4096) as { id?: string } | undefined;
  if (!machine) return incomplete("absent");
  if (typeof machine.id !== "string" || !SESSION.test(machine.id)) return incomplete("unprovable");
  const machineId = machine.id;
  const projects = join(base, "projects"), hash = shardKeyHash(key), shard = join(projects, hash);
  const machines = join(shard, "machine"), dir = join(machines, machineId);
  for (const path of [projects, shard, machines, dir]) {
    pin(path, bounded);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return incomplete("absent");
    if (!stat.isDirectory()) return incomplete("unprovable");
  }
  pin(join(shard, "project.json"));
  if (readShardDescriptor(base, hash)?.key !== key) return incomplete("unprovable");
  const file = join(dir, "capture.db");
  // A non-immutable SQLite open can create a WAL on Linux, even in read-only mode.
  const live = bounded && lstatSync(file + "-wal", { throwIfNoEntry: false }) !== undefined;
  pin(file, live);
  const dbStat = lstatSync(file, { throwIfNoEntry: false });
  if (!dbStat) return incomplete("absent");
  if (!dbStat.isFile() || dbStat.nlink !== 1) return incomplete("unprovable");
  if (dbStat.size > MAX_CAPTURE_DATABASE_BYTES) return incomplete("bounds");
  if (live) {
    // SQLite reads committed WAL frames as part of the snapshot. Its coordination sidecars can change while peers append.
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1)) return incomplete("unprovable");
      if (stat && (stat.size > MAX_CAPTURE_DATABASE_BYTES || suffix === "-wal" && dbStat.size + stat.size > MAX_CAPTURE_DATABASE_BYTES))
        return incomplete("bounds");
    }
  } else {
    for (const suffix of ["-wal", "-journal"]) {
      const sidecar = file + suffix;
      pin(sidecar);
      const stat = lstatSync(sidecar, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.size > 0 || suffix === "-journal")) return incomplete("pending-wal");
    }
  }
  if (!bounded) {
    // A pending capture can still supply activity after the last terminal row. The global queue is checked without opening any payload.
    const hookSpool = join(base, "hook-spool");
    emptySpool(hookSpool, pin, new Set([".writing", ".capacity", ".maintenance", ".quarantine"]));
    for (const path of [join(hookSpool, ".writing"), join(hookSpool, ".capacity"), join(dir, "spool")])
      emptySpool(path, pin, path === join(dir, "spool") ? new Set([".writing"]) : new Set());
    emptySpool(join(dir, "spool", ".writing"), pin, new Set());
    for (const name of ["spool.jsonl", "spool.jsonl.draining"]) {
      const path = join(dir, name);
      pin(path);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.size !== 0)) return incomplete("stale");
    }
  }

  // ponytail: older capture databases have no session index. Bound the native scan by database size and cap retained rows and output.
  const db = new Database(pathToFileURL(file).href + (live ? "?mode=ro" : "?immutable=1"),
    constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI | constants.SQLITE_OPEN_NOFOLLOW);
  try {
    const read = () => {
      let count = 0;
      const query = db.query(`SELECT id, project, at, agent, event, tool,
        CASE WHEN length(CAST(paths AS BLOB)) <= 80000 THEN paths END AS paths,
        status, excerpt, session, subagent FROM rows WHERE session = ? AND id <= ? ORDER BY id LIMIT ?`);
      for (const row of query.iterate(session, through ?? Number.MAX_SAFE_INTEGER, maxRows + 1) as Iterable<CaptureExportRow>) {
        if (++count > maxRows) return incomplete("bounds");
        visit(row, checkedPaths(row, key, session), machineId);
      }
      return count;
    };
    return live ? db.transaction(read)() : read();
  } finally { db.close(); }
}

/** Internal read port for a caller that already proved its project and privacy binding. */
export function readCaptureSessionSnapshot(base: string, project: string, session: string, through: number | undefined,
  visit: (row: CaptureExportRow, paths: string[]) => void): boolean {
  try {
    assertFormatFloor(base, "capture");
    if (!SESSION.test(session) || through !== undefined && (!Number.isSafeInteger(through) || through < 1)) return false;
    base = realPath(base);
    const pins = new Map<string, { before: string; identityOnly: boolean }>();
    const pin = (path: string, identityOnly = false): void => {
      if (!pins.has(path)) pins.set(path, { before: stamp(path, identityOnly), identityOnly });
    };
    for (const path of [formatsPath(base), aliasLogPath(base), lifecyclePath(base)]) pin(path);
    if (resolveAlias(base, project) !== project || projectState(base, project) !== "active") return false;
    let agent: string | undefined;
    const count = visitCaptureSession(base, project, session, pin, (row, paths) => {
      agent ??= row.agent;
      if (agent !== row.agent) return incomplete("unprovable");
      visit(row, paths);
    }, SESSION_SNAPSHOT_ROWS, through);
    assertNoPendingPurge(base);
    return count > 0 && [...pins].every(([path, { before, identityOnly }]) => stamp(path, identityOnly) === before);
  } catch { return false; }
}

/** Read the native capture rows directly. Neither their FTS index nor the writable CaptureStore participates. */
export function exportCaptureSession(project: string, session: string, options: CaptureExportOptions): CaptureExportResult {
  assertFormatFloor(options.base, "capture");
  if (!SESSION.test(session)) throw Error("Invalid capture session hash. Run amem capture export with --session and a 16-character lowercase hex hash.");
  const root = repoConfigRoot(options.cwd), config = loadAmemConfig(options.base, root).config;
  const key = resolveAlias(options.base, project);
  if (!config.captureExportProjects?.includes(key))
    throw new CaptureExportRefusal(/* refusal-by-design: human-authority only the person can grant capture export in local config. */ "Capture export is disabled for this project. Add its canonical key to captureExportProjects in the memory home's amem.config.json.");
  const currentProject = () => resolveAlias(options.base, memoryProjectKey(options.cwd, { repositoryIsolation: true, strictGitErrors: true }));
  if (currentProject() !== key)
    throw new CaptureExportRefusal("Capture export needs the requested project's policy. Run amem capture export from that project.");
  let settingsFile: string | undefined;
  try {
    const base = realPath(options.base), pins = new Map<string, string>();
    const pin = (path: string): void => { if (!pins.has(path)) pins.set(path, stamp(path)); };
    for (const path of [machineConfigPath(base), formatsPath(base), aliasLogPath(base), lifecyclePath(base), join(base, "machine.json"),
      ...(root ? [repoConfigPath(root)] : [])]) pin(path);
    // The internal handoff snapshot shares the scan, but never needs the command settings registry.
    const { resolveSettings, settingsPath } = require("./settings.ts") as typeof import("./settings.ts");
    settingsFile = settingsPath(base);
    pin(settingsFile);
    const limits = resolveSettings(["capture_export.max_rows", "capture_export.max_output_bytes"], { base });
    const maxOutputBytes = limits.get("capture_export.max_output_bytes")!.value!;
    const current = loadAmemConfig(base, root).config;
    if (JSON.stringify(current) !== JSON.stringify(config) || resolveAlias(base, project) !== key) return incomplete("stale");
    if (projectState(base, key) !== "active") return incomplete("unprovable");
    const policy = createStandalonePolicy({ denyPaths: config.denyPaths, piiPatterns: config.piiPatterns });
    const output: string[] = [];
    let bytes = 0, withheld = 0, sawMainEnd = false, agent: string | undefined, latest: CaptureExportRow | undefined;
    const count = visitCaptureSession(base, key, session, pin, (row, paths, machineId) => {
      agent ??= row.agent;
      if (agent !== row.agent) return incomplete("session-open", "finished-session-evidence-unavailable");
      if (row.event === "SessionEnd" && row.subagent !== 1) sawMainEnd = true;
      // Stop ends a turn. A trailing derived Record may have been indexed after the SessionEnd hook.
      if (!TRANSCRIPT_CAPTURE_EVENTS.includes(row.event)) latest = row;
      const body = { project: key, machineId: machineId, session, at: row.at, agent: row.agent, event: row.event,
        tool: row.tool, paths, status: row.status, excerpt: row.excerpt, ...(row.subagent === 1 ? { subagent: true } : {}), privacyTier: "private" };
      // Reject explicit private spans too, including in older fields outside the current capture shaper's excerpt.
      if (JSON.stringify(stripPrivateDeep(body)) !== JSON.stringify(body) || !policy.screenStandalone(body)) { withheld++; return; }
      const rowId = hashJSON([SCHEMA, machineId, key, session, row.id, row.at]);
      const line = JSON.stringify({ schema: SCHEMA, type: "capture", rowId, contentHash: hashJSON(body), ...body });
      bytes += Buffer.byteLength(line) + 1;
      if (bytes > maxOutputBytes) return incomplete("bounds");
      output.push(line);
    }, limits.get("capture_export.max_rows")!.value!);
    if (!count) return incomplete("absent");
    if (!sawMainEnd) return incomplete("session-open", "finished-session-evidence-unavailable");
    if (latest?.event !== "SessionEnd" || latest.subagent === 1) return incomplete("session-open", "activity-after-session-end");
    if ([...pins].some(([path, before]) => stamp(path) !== before) || repoConfigRoot(options.cwd) !== root || currentProject() !== key)
      return incomplete("stale");
    assertNoPendingPurge(base);
    return result(output, withheld);
  } catch (error) {
    if (error instanceof MemoryConfigError && error.file === settingsFile) throw error;
    return error instanceof IncompleteCapture ? result([], 0, error.reason, error.detail) : result([], 0, "unprovable");
  }
}
