import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CandidateStore } from "../src/memory/candidates.ts";
import { EMPTY_PENDING, markShown, pendingSummary, readCandidates } from "../src/memory/candidate-pending.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { realPath } from "../src/memory/platform.ts";
import { runCli } from "../src/cli.ts";

const roots: string[] = [], DAY = 86400_000;
/** A WAL-index file is a 128-byte header (index header, checkpoint info whose five read-mark words sit at offsets 100-119, then locks) followed by index pages. */
const SHM_READ_MARKS = 100, SHM_READ_MARK_BYTES = 20;
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const home = () => { const root = mkdtempSync(join(tmpdir(), "amem-pending-day-")); roots.push(root); return root; };
function seed(base: string, project: string, at: number) {
  const store = new CandidateStore({ memoryDir: base, now: () => at });
  try { return store.put({ project, kind: "memory", text: `Public day-boundary fixture ${project}` }, "public"); }
  finally { store.close(); }
}
test("a scoped candidate day callback reaches the exact ceiling boundary hidden by the home summary", () => {
  const base = home(), now = Date.now();
  seed(base, "older", now - 40 * DAY); seed(base, "selected", now);
  const homeSummary = pendingSummary(base, undefined, now), bounds: number[] = [];
  expect(pendingSummary(base, ["selected"], now, true, at => bounds.push(at))?.oldestExpiresInDays).toBe(30);
  expect(bounds).toEqual([now + DAY]);
  expect(pendingSummary(base, ["selected"], now + DAY - 1).oldestExpiresInDays).toBe(30);
  expect(pendingSummary(base, ["selected"], now + DAY).oldestExpiresInDays).toBe(29);
  expect(pendingSummary(base, undefined, now + DAY)).toEqual(homeSummary);
});
test("an alias candidate bounds the same project's day ceiling", () => {
  const base = home(), now = Date.now(), bounds: number[] = [];
  seed(base, "alias", now - DAY / 2); seed(base, "selected", now);
  expect(pendingSummary(base, ["selected", "alias"], now, true, at => bounds.push(at))?.oldestExpiresInDays).toBe(30);
  expect(bounds).toEqual([now + DAY / 2]);
  expect(pendingSummary(base, ["selected", "alias"], bounds[0]!).oldestExpiresInDays).toBe(29);
});
test("day bounds preserve unshown protection and use the shown grace without stamping or pruning", () => {
  const base = home(), now = Date.now(), id = seed(base, "selected", now - 40 * DAY), bounds: number[] = [];
  expect(pendingSummary(base, ["selected"], now, true, at => bounds.push(at))?.oldestExpiresInDays).toBe(7);
  expect(bounds).toEqual([now + DAY]);
  expect(pendingSummary(base, ["selected"], now + DAY).oldestExpiresInDays).toBe(7);
  markShown(base, ["selected"], now, [id]); bounds.length = 0;
  expect(pendingSummary(base, ["selected"], now, true, at => bounds.push(at))?.oldestExpiresInDays).toBe(7);
  expect(bounds).toEqual([now + DAY]);
  expect(pendingSummary(base, ["selected"], now + DAY).oldestExpiresInDays).toBe(6);
  bounds.length = 0;
  expect(pendingSummary(base, ["selected"], now + 8 * DAY, true, at => bounds.push(at))?.oldestExpiresInDays).toBe(0);
  expect(bounds).toEqual([]);
});
test("empty and unavailable candidate sidecars publish no false day boundary", () => {
  const base = home(), bounds: number[] = [], now = Date.now();
  expect(pendingSummary(base, ["selected"], now, true, at => bounds.push(at))?.count).toBe(0);
  mkdirSync(join(base, "candidates.db"));
  expect(pendingSummary(base, ["selected"], now, true, at => bounds.push(at))).toBeNull();
  expect(bounds).toEqual([]);
});

// #1026: status is a read. Every candidate-store state keeps the full home byte-identical from the very first call, committed WAL
// rows stay visible, and a writer that changes the files mid-read makes the read unavailable rather than stale.
function snapshot(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, shown: string) => {
    const own = lstatSync(dir, { bigint: true });   // a create and unlink inside a directory leaves the files identical and moves these
    out.push(`${shown || "."} dir ${own.mtimeNs} ${own.ctimeNs}`);
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name), stat = lstatSync(path, { bigint: true });
      // A read of a home with no store of this process attached leaves an existing -shm byte-identical (the leftover cases digest it). Where
      // this process's own store already mapped that -shm, readonly_shm does not apply and the read updates read marks there as any WAL reader
      // does, so a home with a store attached may move this file's bytes and times during the read, and the live-store cases keep its presence,
      // mode, size and inode fixed instead, and pin that no index page past the header is rewritten.
      if (name.endsWith("-shm")) out.push(`${path.slice(root.length)} ${stat.mode} ${stat.size} ${stat.ino}`);
      else if (stat.isDirectory()) walk(path, path.slice(root.length));
      else out.push(`${path.slice(root.length)} ${stat.mode} ${stat.size} ${stat.mtimeNs} ${stat.ino}`);
    }
  };
  walk(root, ""); return out;
}
function statusRig() {
  const root = realPath(home()), base = join(root, "memory"), cwd = join(root, "repo");
  mkdirSync(base, { recursive: true }); mkdirSync(join(cwd, ".git"), { recursive: true });
  return { root, base, cwd, project: memoryProjectKey(cwd) };
}
async function status(r: { base: string; cwd: string }, json: boolean): Promise<string> {
  const saved = process.env.AMEM_HOME; process.env.AMEM_HOME = r.base;
  try { return await runCli(json ? ["status", "--json"] : ["status"], { cwd: r.cwd, env: {}, stdinTTY: false }); }
  finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; }
}
const candidatesOf = (out: string) => (JSON.parse(out) as { candidates: unknown }).candidates;
const UNAVAILABLE = "candidates.db exists but cannot be read";
function expectCount(out: string, json: boolean, count: number) {
  if (json) expect(candidatesOf(out)).toMatchObject({ count });
  else expect(out).toContain(count ? `candidates:          ${count} pending` : "candidates:          none pending");
}
function expectUnavailable(out: string, json: boolean) {
  if (json) expect(candidatesOf(out)).toEqual({ unavailable: UNAVAILABLE });
  else expect(out).toContain(UNAVAILABLE);
}
function put(base: string, project: string, text: string, at = Date.now()) {
  const store = new CandidateStore({ memoryDir: base, now: () => at });
  try { store.put({ project, kind: "memory", text }, "public"); } finally { store.close(); }
}
// A closed store may keep an empty -wal and its -shm (or SQLite may already have removed them); a copied or truncation-checkpointed home has neither.
function dropEmptySidecars(base: string) {
  const file = join(base, "candidates.db");
  expect(lstatSync(file + "-wal", { throwIfNoEntry: false })?.size ?? 0).toBe(0);
  rmSync(file + "-wal", { force: true }); rmSync(file + "-shm", { force: true });
}
/** A quiescent store whose last connection skipped the truncating checkpoint: db, a -wal with frames and, optionally, its -shm, with no process attached. */
function quiescentWal(r: { base: string; project: string }, shm: boolean) {
  const live = home(), file = join(live, "candidates.db");
  put(live, r.project, "Public quiescent first fixture");
  const store = new CandidateStore({ memoryDir: live });
  try {
    store.put({ project: r.project, kind: "memory", text: "Public quiescent second fixture" }, "public");
    expect(lstatSync(file + "-wal").size).toBeGreaterThan(0);
    for (const suffix of ["", "-wal", ...(shm ? ["-shm"] : [])]) writeFileSync(join(r.base, "candidates.db" + suffix), readFileSync(file + suffix));
  } finally { store.close(); }
}

const states = [
  ["a checkpointed store with no sidecars", (r: ReturnType<typeof statusRig>) => { put(r.base, r.project, "Public first status fixture"); put(r.base, r.project, "Public second status fixture", Date.now() - DAY); dropEmptySidecars(r.base); }],
  ["a closed store that kept its empty -wal and -shm", (r: ReturnType<typeof statusRig>) => { put(r.base, r.project, "Public first status fixture"); put(r.base, r.project, "Public second status fixture", Date.now() - DAY); }],
  ["a quiescent -wal with frames and its -shm", (r: ReturnType<typeof statusRig>) => quiescentWal(r, true)],
  ["a quiescent -wal with frames and no -shm", (r: ReturnType<typeof statusRig>) => quiescentWal(r, false)],
] as const;
for (const [name, make] of states) for (const json of [false, true]) test(`#1026 amem status${json ? " --json" : ""} counts ${name} and leaves the home untouched from the first call`, async () => {
  const r = statusRig(); make(r);
  for (let call = 0; call < 2; call++) {
    const before = snapshot(r.root), out = await status(r, json);
    expect(snapshot(r.root)).toEqual(before);
    expectCount(out, json, 2);
  }
});

test("#1026 a committed row in a live WAL is counted and the writer's files keep their identity and size", () => {
  const base = home(), now = Date.now(), file = join(base, "candidates.db");
  put(base, "p", "Public live first fixture", now);
  const store = new CandidateStore({ memoryDir: base, now: () => now });
  try {
    store.put({ project: "p", kind: "memory", text: "Public live WAL fixture" }, "public");
    expect(lstatSync(file + "-wal").size).toBeGreaterThan(0);
    const before = snapshot(base), shm = lstatSync(file + "-shm", { bigint: true }), shmBytes = readFileSync(file + "-shm");
    expect(pendingSummary(base, ["p"], now, true)?.count).toBe(2);
    expect(snapshot(base)).toEqual(before);   // the live -shm included: presence, mode, size and inode are all left alone
    // and its times too, which `snapshot` leaves out: a -shm a connection has attached needs no index recovery, so the marks it already holds are the ones read
    const after = lstatSync(file + "-shm", { bigint: true });
    expect(`${after.mtimeNs}/${after.ctimeNs}`).toBe(`${shm.mtimeNs}/${shm.ctimeNs}`);
    // #723: this store already mapped the -shm, and readonly_shm applies only to a node an open creates, so the read shares that connection's
    // writable mapping and updates read marks as any WAL reader does (measured on macOS: aReadMark[1] at offset 104 took the values 2, 3, 4 and
    // 5 over three commit-and-read rounds). Only the five read-mark words at offsets 100-119 may move, and no index page past the header is rewritten; a
    // difference anywhere else would be a rewrite this hand must not do.
    const shmAfter = readFileSync(file + "-shm");
    expect(shmAfter.length).toBe(shmBytes.length);
    expect(shmAfter.subarray(0, SHM_READ_MARKS).equals(shmBytes.subarray(0, SHM_READ_MARKS)), "a read on the store's own -shm rewrote the header before its read marks").toBe(true);
    expect(shmAfter.subarray(SHM_READ_MARKS + SHM_READ_MARK_BYTES).equals(shmBytes.subarray(SHM_READ_MARKS + SHM_READ_MARK_BYTES)), "a read on the store's own -shm rewrote its index or the header past its read marks").toBe(true);
  } finally { store.close(); }
});

test("#1026 the last writer closing mid-read never makes the reader recreate sidecars and is unavailable", () => {
  const base = home(), file = join(base, "candidates.db");
  put(base, "p", "Public race first fixture");
  const store = new CandidateStore({ memoryDir: base });
  store.put({ project: "p", kind: "memory", text: "Public race second fixture" }, "public");
  expect(lstatSync(file + "-wal").size).toBeGreaterThan(0);
  const result = readCandidates(file, db => { const n = (db.query("SELECT count(*) AS n FROM candidates").get() as { n: number }).n; store.close(); return n; });
  expect(result).toEqual({ ok: false });   // the writer's checkpoint changed the evidence during the read
  expect(lstatSync(file + "-wal", { throwIfNoEntry: false })?.size ?? 0).toBe(0);
  const after = snapshot(base);
  expect(readCandidates(file, () => 1)).toEqual({ ok: true, value: 1 });
  expect(snapshot(base)).toEqual(after);
});

test("#1026 a failing candidates.db lookup is the unavailable fallback, never a thrown status", async () => {
  if (process.getuid?.() === 0) return;   // root ignores directory permissions
  const r = statusRig(), now = Date.now();
  put(r.base, r.project, "Public lookup fixture");
  chmodSync(r.base, 0o000);
  try {
    expect(pendingSummary(r.base, [r.project], now, true)).toBeNull();
    expect(pendingSummary(r.base, [r.project], now)).toEqual(EMPTY_PENDING);
  } finally { chmodSync(r.base, 0o700); }
});

test("#1026 a writer that appears mid-read makes the immutable read unavailable", () => {
  const base = home(), file = join(base, "candidates.db");
  put(base, "p", "Public mid-read fixture"); dropEmptySidecars(base);
  expect(readCandidates(file, () => 1)).toEqual({ ok: true, value: 1 });
  expect(readCandidates(file, () => { writeFileSync(file + "-wal", ""); return 1; })).toEqual({ ok: false });
});

test("#1026 a linked memory home reads like its target, checkpointed and with WAL frames", () => {
  const target = home(), link = join(home(), "linked-memory"), now = Date.now();
  symlinkSync(target, link);
  put(target, "p", "Public linked first fixture", now); dropEmptySidecars(target);
  expect(pendingSummary(link, ["p"], now, true)?.count).toBe(1);
  const store = new CandidateStore({ memoryDir: target, now: () => now });
  try {
    store.put({ project: "p", kind: "memory", text: "Public linked WAL fixture" }, "public");
    expect(pendingSummary(link, ["p"], now, true)?.count).toBe(2);
  } finally { store.close(); }
});

// #723 step 1: one case per #1030 review finding, each aimed at the state that finding names rather than at a neighbouring one.
// #1 needs a log with a header and no committed frame, open in the reader, that a commit lands on before the reader closes - a
// killed writer with committed frames misses it. #2 probes the main database's POSIX lock range from another process, because a
// SQLite BEGIN EXCLUSIVE can stay busy on WAL coordination alone. #3 closes the last writer inside the read, before the first
// SELECT, and compares the directory. #4 drives the real status output. #8 runs past 64 MiB. #5 stays unverified: it needs root
// on Linux.
/** The 32-byte header a writer leaves when it wrote pages it never committed, copied from a real log so the checksum is genuine. */
function walHeader(): Buffer {
  const live = home(), file = join(live, "candidates.db");
  put(live, "p", "Public header source fixture");
  const store = new CandidateStore({ memoryDir: live });
  try {
    store.put({ project: "p", kind: "memory", text: "Public header source second fixture" }, "public");
    expect(lstatSync(file + "-wal").size).toBeGreaterThanOrEqual(32);
    return readFileSync(file + "-wal").subarray(0, 32);
  } finally { store.close(); }
}
/**
 * A log with frames but no commit frame, cut where a crash between the frames and the commit frame leaves it: the last frame the
 * writer committed is dropped, so every remaining frame carries no database size. The database file is the copy taken before the
 * transaction, so the rows a reader may see are the pre-transaction ones however large the log is.
 */
function logWithoutCommit(): { base: string; file: string; wal: string } {
  const live = home(), file = join(live, "candidates.db"), now = Date.now();
  put(live, "p", "Public no-commit first fixture", now);
  dropEmptySidecars(live);
  const dbBefore = readFileSync(file), writer = new Database(file);
  try {
    writer.run("PRAGMA journal_mode = WAL");
    writer.run("PRAGMA wal_autocheckpoint = 0");
    const insert = writer.query("INSERT INTO candidates (id, project, kind, payload, at, status) VALUES (?, ?, 'memory', ?, ?, 'pending')");
    writer.transaction(() => { for (let i = 0; i < 12; i++) insert.run(`no-commit-${i}`, "p", `Public no-commit row ${i}`, now); })();
    const bytes = readFileSync(file + "-wal"), pageSize = bytes.readUInt32BE(8) || 4096, step = 24 + pageSize;
    const frames = Math.floor((bytes.length - 32) / step);
    expect(frames).toBeGreaterThan(1);
    const base = home(), target = join(base, "candidates.db");
    writeFileSync(target, dbBefore);
    writeFileSync(target + "-wal", bytes.subarray(0, 32 + (frames - 1) * step));   // every remaining frame is a non-commit frame
    return { base, file: target, wal: target + "-wal" };
  } finally { writer.close(); }
}
/**
 * F_GETLK over SQLite's shared lock range (PENDING_BYTE + 2, 510 bytes) on the main database, in another process: `free`, or
 * `held <type> <pid>`. A SQLite transaction cannot answer this - it can report busy on WAL coordination without any POSIX lock
 * on the database being held. The two platforms order `struct flock` differently.
 *
 * Darwin calls the non-variadic `__fcntl(int, int, void *)` entry: its varargs ABI passes arguments on the stack, while bun:ffi
 * registers the declared ones, so a `fcntl` call through it reaches the kernel with a garbage third argument (EINVAL).
 */
function lockProbe(file: string): string {
  const code = `const { dlopen, FFIType, ptr } = await import("bun:ffi");const { openSync, closeSync } = await import("node:fs");
const darwin = process.platform === "darwin", name = darwin ? "__fcntl" : "fcntl";
const lib = dlopen(darwin ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", { [name]: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 } });
const lock = lib.symbols[name];
const F_GETLK = darwin ? 7 : 5, F_WRLCK = darwin ? 3 : 1, F_UNLCK = 2;
const buffer = new ArrayBuffer(darwin ? 24 : 32), view = new DataView(buffer);   // struct flock is 24 bytes on Darwin and 32 on Linux x86_64
if (darwin) { view.setBigInt64(0, 0x40000002n, true); view.setBigInt64(8, 510n, true); view.setInt32(16, 0, true); view.setInt16(20, F_WRLCK, true); view.setInt16(22, 0, true); }
else { view.setInt16(0, F_WRLCK, true); view.setInt16(2, 0, true); view.setBigInt64(8, 0x40000002n, true); view.setBigInt64(16, 510n, true); view.setInt32(24, 0, true); }
const fd = openSync(${JSON.stringify(file)}, "r");
try {
  const rc = lock(fd, F_GETLK, ptr(buffer));
  if (rc !== 0) console.log("probe-error rc=" + rc);
  else { const type = darwin ? view.getInt16(20, true) : view.getInt16(0, true), pid = darwin ? view.getInt32(16, true) : view.getInt32(24, true); console.log(type === F_UNLCK ? "free" : "held " + type + " " + pid); }
} finally { closeSync(fd); }`;
  const result = Bun.spawnSync([process.execPath, "--smol", "-e", code], { stdout: "pipe", stderr: "pipe", timeout: 10_000 });
  return result.stdout.toString().trim() || `probe-failed ${result.stderr.toString().trim()}`;
}

test("#723 #1: a log with a header and no committed frame keeps its inode when a commit lands mid-read, and that row is counted", () => {
  const base = home(), now = Date.now(), file = join(base, "candidates.db"), wal = file + "-wal";
  put(base, "p", "Public header-only first fixture", now); dropEmptySidecars(base);
  writeFileSync(wal, walHeader());
  const mark0 = lstatSync(wal, { bigint: true }), ino = mark0.ino;
  let writer: Database | undefined, committedDev = 0n, committedIno = 0n, committedSize = 0n;
  try {
    const result = readCandidates(file, db => {
      const before = (db.query("SELECT count(*) AS n FROM candidates").get() as { n: number }).n;   // the read establishes its snapshot on the header-only log
      expect(before).toBe(1);
      writer = new Database(file);
      writer.run("PRAGMA journal_mode = WAL");
      writer.query("INSERT INTO candidates (id, project, kind, payload, at, status) VALUES (?, ?, 'memory', ?, ?, 'pending')")
        .run("header-commit", "p", "Public header commit fixture", now);
      const mark = lstatSync(wal, { bigint: true });               // the log the commit left, before the reader closes
      committedDev = mark.dev; committedIno = mark.ino; committedSize = mark.size;
      return before;
    });
    expect(result).toEqual({ ok: false });                       // the log changed under the read: unavailable, never a stale count
    const after = lstatSync(wal, { bigint: true });
    expect(after.dev, "the read replaced the writer's log").toBe(committedDev);
    expect(after.dev).toBe(mark0.dev);
    expect(after.ino, "the read replaced the writer's log").toBe(ino);
    expect(after.ino, "the read replaced the log the commit left").toBe(committedIno);
    expect(after.size, "the read truncated the commit's frames").toBe(committedSize);
    expect(after.size).toBeGreaterThan(32n);                     // the commit's frame is still on disk
    expect(pendingSummary(base, ["p"], now, true)?.count).toBe(2);   // and the commit is visible to the next read
  } finally { writer?.close(); }
});

test("#723 #1: a log with frames but no commit frame is left alone, and the read reports the state before it", () => {
  const { base, file, wal } = logWithoutCommit(), now = Date.now();
  const mark0 = lstatSync(wal, { bigint: true });
  expect(mark0.size).toBeGreaterThan(32n);                       // frames, so this is not the header-only case
  expect(pendingSummary(base, ["p"], now, true)?.count).toBe(1);   // every frame is uncommitted: the pre-transaction row is the truth
  const after = lstatSync(wal, { throwIfNoEntry: false, bigint: true });
  expect(after ? `${after.dev}/${after.ino}/${after.size}` : "absent", "the read deleted the writer's uncommitted frames").toBe(`${mark0.dev}/${mark0.ino}/${mark0.size}`);
  expect(readCandidates(file, () => 1)).toEqual({ ok: true, value: 1 });
});

test("#723 #1: a log with only its header is left alone by a read", () => {
  const base = home(), now = Date.now(), file = join(base, "candidates.db"), wal = file + "-wal";
  put(base, "p", "Public header-only left-alone fixture", now); dropEmptySidecars(base);
  writeFileSync(wal, walHeader());
  const mark0 = lstatSync(wal, { bigint: true });
  expect(pendingSummary(base, ["p"], now, true)?.count).toBe(1);
  const after = lstatSync(wal, { throwIfNoEntry: false, bigint: true });
  expect(after ? `${after.dev}/${after.ino}/${after.size}` : "absent", "the read deleted the idle log").toBe(`${mark0.dev}/${mark0.ino}/${mark0.size}`);
});

test("#723 #2: the probe detects a held main-database lock and its release, in an isolated fixture", () => {
  const file = join(home(), "control.db"), db = new Database(file);
  try {
    db.run("PRAGMA journal_mode = DELETE");
    db.run("CREATE TABLE t (x INTEGER)");
    expect(lockProbe(file)).toBe("free");
    db.run("BEGIN EXCLUSIVE");
    const held = lockProbe(file);
    expect(held).toMatch(/^held \d+ \d+$/);
    expect(held.split(" ")[2], "the held lock belongs to this process").toBe(String(process.pid));
    db.run("ROLLBACK");
    expect(lockProbe(file)).toBe("free");
  } finally { db.close(); }
});

test("#723 #2: the store's own read lock survives both read paths and is released only by the store's close", () => {
  const base = home(), now = Date.now(), file = join(base, "candidates.db");
  put(base, "p", "Public lock first fixture", now);
  const store = new CandidateStore({ memoryDir: base, now: () => now });
  try {
    store.put({ project: "p", kind: "memory", text: "Public lock WAL fixture" }, "public");
    const wal0 = lstatSync(file + "-wal", { bigint: true }), shm0 = lstatSync(file + "-shm", { bigint: true }), files0 = snapshot(base);
    expect(wal0.size).toBeGreaterThan(0n);
    expect(shm0.size, "the live store's -shm is non-empty, so the reads meet the shared hand").toBeGreaterThan(0n);
    const idle = lockProbe(file), open: string[] = [];
    expect(idle, "the store's connection holds this process's lock on the database").toMatch(/^held \d+ \d+$/);
    expect(idle.split(" ")[2], "that lock is this process's own").toBe(String(process.pid));
    expect(readCandidates(file, db => { open.push(lockProbe(file)); return (db.query("SELECT count(*) AS n FROM candidates").get() as { n: number }).n; }))
      .toEqual({ ok: true, value: 2 });
    expect(open, "the open read added or changed a lock").toEqual([idle]);
    expect(lockProbe(file), "the read's close released the store's own lock").toBe(idle);
    expect(pendingSummary(base, ["p"], now, true)?.count).toBe(2);
    expect(lockProbe(file), "the status read's close released the store's own lock").toBe(idle);
    const wal1 = lstatSync(file + "-wal", { bigint: true }), shm1 = lstatSync(file + "-shm", { bigint: true });
    expect(`${shm1.dev}/${shm1.ino}/${shm1.size}`, "a read replaced or resized the shared -shm").toBe(`${shm0.dev}/${shm0.ino}/${shm0.size}`);
    expect(`${wal1.dev}/${wal1.ino}/${wal1.size}`, "a read touched the writer's -wal").toBe(`${wal0.dev}/${wal0.ino}/${wal0.size}`);
    expect(snapshot(base), "a read created, deleted or replaced a file in the memory home").toEqual(files0);
  } finally { store.close(); }
  expect(lockProbe(file), "the store's close released the lock its connection held").toBe("free");
  const other = home(), second = join(other, "candidates.db");
  put(other, "q", "Public lock immutable fixture"); dropEmptySidecars(other);
  const closed = lockProbe(second);
  expect(pendingSummary(other, ["q"], Date.now(), true)?.count).toBe(1);
  expect(lockProbe(second)).toBe(closed);
});

test("#723 #3: the last writer closing inside the read, before the first SELECT, leaves nothing for the reader to recreate", () => {
  const base = home(), now = Date.now(), file = join(base, "candidates.db");
  put(base, "p", "Public closer first fixture", now);
  const store = new CandidateStore({ memoryDir: base, now: () => now });
  try {
    store.put({ project: "p", kind: "memory", text: "Public closer second fixture" }, "public");
    expect(lstatSync(file + "-wal").size).toBeGreaterThan(0);
    let atClose: string[] = [];
    const result = readCandidates(file, db => {
      store.close();                                             // the last writer goes before the callback's first SELECT
      dropEmptySidecars(base);                                   // and its empty log goes with it, as a checkpoint-and-delete leaves it
      atClose = snapshot(base);
      return (db.query("SELECT count(*) AS n FROM candidates").get() as { n: number }).n;
    });
    expect(result).toEqual({ ok: false });                        // the log the reader selected was removed under it: unavailable, never a stale count
    expect(snapshot(base), "the read recreated or touched a file after the last writer removed it").toEqual(atClose);
    expect(readdirSync(base).sort(), "the read recreated the log the writer removed").toEqual(["candidates.db"]);
  } finally { try { store.close(); } catch { /* already closed inside the read */ } }
});

for (const json of [false, true]) test(`#723 #4 amem status${json ? " --json" : ""}: an empty candidates.db beside a residual -wal is unavailable and the log survives`, async () => {
  const r = statusRig(), file = join(r.base, "candidates.db"), wal = file + "-wal";
  quiescentWal(r, true);
  expect(lstatSync(wal).size).toBeGreaterThan(0);
  writeFileSync(file, "");
  const before = snapshot(r.root), out = await status(r, json);
  expectUnavailable(out, json);
  expect(lstatSync(wal, { throwIfNoEntry: false }), "the read removed the residual -wal").toBeDefined();
  expect(snapshot(r.root)).toEqual(before);
});

test("#723 #8: a home holding more than 64 MiB of WAL frames counts, with no copy and no cap", () => {
  const base = home(), now = Date.now(), file = join(base, "candidates.db");
  put(base, "p", "Public large first fixture", now);
  const rows = 4_200, payload = "x".repeat(16_000);
  const writer = new Database(file);
  try {
    writer.run("PRAGMA journal_mode = WAL");
    const insert = writer.query("INSERT INTO candidates (id, project, kind, payload, at, status) VALUES (?, ?, 'memory', ?, ?, 'pending')");
    writer.transaction(() => { for (let i = 0; i < rows; i++) insert.run(`large-${i}`, `large-${i % 8}`, payload, now); })();
    expect(lstatSync(file + "-wal").size).toBeGreaterThan(64 * 1024 * 1024);
    const before = snapshot(base);
    expect(pendingSummary(base, undefined, now, true)?.count).toBe(rows + 1);
    expect(pendingSummary(base, undefined, now)?.count).toBe(rows + 1);
    expect(snapshot(base)).toEqual(before);
  } finally { writer.close(); }
});

const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
/** Size, inode and bytes of the database and its two sidecars: what a read must leave exactly as it found it. */
function sidecarFacts(file: string): string[] {
  return ["", "-wal", "-shm"].map(suffix => {
    const stat = lstatSync(file + suffix, { bigint: true });
    return `${suffix || "db"} ${stat.size} ${stat.ino} ${digest(file + suffix)}`;
  });
}
const SHM_ONE = 32768, SHM_TWO = 65536;
/**
 * Two WAL-index regions and the leftovers a crash pairs with them. `CandidateStore.put` refuses past 500 unshown rows and
 * checkpoints near 1000 pages, so the second region is grown on a raw connection with autocheckpoint off into its own table:
 * measured, 65,536 bytes once the log passes 4,062 frames (1,346 rows of 4,000 B here). One restart checkpoint and one insert
 * then leave two regions of index over a log holding one row's frames - the crash copy #723 names. macOS truncates that log to
 * 32,768 bytes at the insert and Linux does not truncate a restarted log at all, leaving the grown file with the same restarted
 * content, so the copy is defined by the index outnumbering the log's frames and each platform keeps its own log size. Both
 * copies are taken while that writer is attached, because its close checkpoints the log away.
 */
function regionCopies(): { leftover: string; crash: string; shm: Buffer } {
  const live = home(), file = join(live, "candidates.db"), now = Date.now(), writer = new Database(file);
  try {
    put(live, "p", "Public two-region first fixture", now);
    put(live, "p", "Public two-region second fixture", now);
    writer.run("PRAGMA wal_autocheckpoint = 0");
    writer.exec("CREATE TABLE scratch (a INTEGER PRIMARY KEY, b BLOB)");
    const insert = writer.prepare("INSERT INTO scratch (b) VALUES (?)"), blob = Buffer.alloc(4000, 0x42);
    for (let grown = 0; grown < 20_000 && lstatSync(file + "-shm", { bigint: true }).size < BigInt(SHM_TWO); grown++) insert.run(blob);
    expect(lstatSync(file + "-shm", { bigint: true }).size).toBe(BigInt(SHM_TWO));
    const shm = readFileSync(file + "-shm"), leftover = home(), crash = home();
    for (const suffix of ["", "-wal", "-shm"]) writeFileSync(join(leftover, "candidates.db" + suffix), readFileSync(file + suffix));
    expect(writer.query("PRAGMA wal_checkpoint(RESTART)").get(), "the restart this copy is named for").toMatchObject({ busy: 0 });
    insert.run(blob);
    expect(lstatSync(file + "-shm", { bigint: true }).size, "the crash pairs the restarted log with index regions it no longer needs").toBe(BigInt(SHM_TWO));
    for (const suffix of ["", "-wal", "-shm"]) writeFileSync(join(crash, "candidates.db" + suffix), readFileSync(file + suffix));
    return { leftover, crash, shm };
  } finally { writer.close(); }
}

// #1026 / #723 ruling (2026-12-18): a non-empty -shm is read with readonly_shm=1, so no read rebuilds the WAL index in place.
// Every shape below was rewritten by the previous ?mode=ro hand: it grew a 1-byte or 16 KiB file to one region, grew a one-region
// file to two beside a two-region log, and shrank the two-region crash copy to one.
test("#723 / #1026: a leftover -shm is read as it stands at 1 B, 16 KiB, one region and two, and after a restart crash", () => {
  const { leftover, crash, shm } = regionCopies(), now = Date.now(), file = join(leftover, "candidates.db");
  expect(shm.length).toBe(SHM_TWO);
  for (const cut of [1, 16384, SHM_ONE, SHM_TWO]) {
    writeFileSync(file + "-shm", shm.subarray(0, cut));
    const before = sidecarFacts(file);
    expect(pendingSummary(leftover, ["p"], now, true)?.count, `a ${cut}-byte -shm beside a two-region log`).toBe(2);
    expect(sidecarFacts(file), `the read rewrote a ${cut}-byte -shm`).toEqual(before);
    expect(lstatSync(file + "-shm").size).toBe(cut);
  }
  const crashed = join(crash, "candidates.db");
  expect(lstatSync(crashed + "-shm").size).toBe(SHM_TWO);   // two index regions over a log that holds one row's frames
  const crashBefore = sidecarFacts(crashed);
  expect(pendingSummary(crash, ["p"], now, true)?.count).toBe(2);
  expect(sidecarFacts(crashed), "the read rewrote the crash copy's -shm").toEqual(crashBefore);
  // The index the two-region log left beside the log the restart left: regions outnumbering the log's frames, from two generations.
  const split = home(), splitFile = join(split, "candidates.db");
  for (const suffix of ["", "-wal"]) writeFileSync(splitFile + suffix, readFileSync(crashed + suffix));
  writeFileSync(splitFile + "-shm", shm);
  const splitBefore = sidecarFacts(splitFile);
  expect(pendingSummary(split, ["p"], now, true)?.count).toBe(2);
  expect(sidecarFacts(splitFile), "the read rewrote a stale oversized -shm").toEqual(splitBefore);
});

test("#723 / #1026: a -shm that vanishes under the read is unavailable, and the state it leaves reads without one", () => {
  const r = statusRig(), now = Date.now(), file = join(r.base, "candidates.db");
  quiescentWal(r, true);
  expect(lstatSync(file + "-shm").size).toBeGreaterThan(0);
  expect(readCandidates(file, () => { rmSync(file + "-shm"); return 1; })).toEqual({ ok: false });
  expect(pendingSummary(r.base, [r.project], now, true)?.count).toBe(2);
  expect(pendingSummary(r.base, [r.project], now)?.count).toBe(2);
});

test("#723 #3 / #1026: a writer's -wal removed under a read that has a -shm open is unavailable, and leaves no log to recreate", () => {
  const r = statusRig(), now = Date.now(), file = join(r.base, "candidates.db"), wal = file + "-wal";
  quiescentWal(r, true);
  expect(lstatSync(wal).size).toBeGreaterThan(0);
  expect(lstatSync(file + "-shm").size).toBeGreaterThan(0);   // the shared hand: a mapped -shm beside the log
  const result = readCandidates(file, db => { rmSync(wal); return (db.query("SELECT count(*) AS n FROM candidates").get() as { n: number }).n; });
  expect(result).toEqual({ ok: false });                       // the log the read selected was removed under it: unavailable, never a stale count
  expect(lstatSync(wal, { throwIfNoEntry: false }), "the read recreated the log the writer removed").toBeUndefined();
  expect(pendingSummary(r.base, [r.project], now, true)?.count).toBe(1);   // the log took its one committed frame with it: the database alone is the state
});

for (const json of [false, true]) test(`#1026 status${json ? " --json" : ""}: missing stays absent, garbage and a dangling link are unavailable`, async () => {
  const r = statusRig(), file = join(r.base, "candidates.db");
  expectCount(await status(r, json), json, 0);
  expect(lstatSync(file, { throwIfNoEntry: false })).toBeUndefined();
  for (const make of [() => writeFileSync(file, "not a database"), () => { rmSync(file); symlinkSync(join(r.root, "missing.db"), file); }]) {
    make();
    const before = snapshot(r.root), out = await status(r, json);
    expect(snapshot(r.root)).toEqual(before);
    expectUnavailable(out, json);
  }
});
