import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CandidateStore } from "../src/memory/candidates.ts";
import { EMPTY_PENDING, markShown, pendingSummary, readCandidates } from "../src/memory/candidate-pending.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { realPath } from "../src/memory/platform.ts";
import { runCli } from "../src/cli.ts";

const roots: string[] = [], DAY = 86400_000;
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
  const walk = (dir: string) => { for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name), stat = lstatSync(path, { bigint: true });
    out.push(`${path.slice(root.length)} ${stat.isDirectory() ? "dir" : `${stat.mode} ${stat.size} ${stat.mtimeNs} ${stat.ino}`}`);
    if (stat.isDirectory()) walk(path);
  } };
  walk(root); return out;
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
    const before = snapshot(base);
    expect(pendingSummary(base, ["p"], now, true)?.count).toBe(2);
    expect(snapshot(base)).toEqual(before);   // the -shm included: the read never attaches to it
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

// #723 step 1: one case per #1030 review finding. A case passes on main exactly when that finding is refuted; the crash and the
// lock holder are separate processes because both claims are about another process's file and lock state.
function crashWriter(base: string, project: string) {
  const store = new URL("../src/memory/candidates.ts", import.meta.url).href;
  const code = `const {CandidateStore}=await import(${JSON.stringify(store)});const s=new CandidateStore({memoryDir:${JSON.stringify(base)}});s.put({project:${JSON.stringify(project)},kind:"memory",text:"Public crashed writer fixture"},"public");process.kill(process.pid,"SIGKILL");`;
  const result = Bun.spawnSync([process.execPath, "--smol", "-e", code], { stdout: "pipe", stderr: "pipe", timeout: 10_000 });
  expect(result.signalCode, result.stderr.toString()).toBe("SIGKILL");
}
function lockProbe(file: string): string {
  const code = `const {Database}=await import("bun:sqlite");const db=new Database(${JSON.stringify(file)});try{db.run("PRAGMA busy_timeout = 0");db.run("BEGIN EXCLUSIVE");console.log("acquired");}catch(error){console.log(/locked|busy/i.test(String(error?.message ?? error))?"busy":"error "+String(error?.message ?? error));}finally{try{db.close();}catch{}}`;
  return Bun.spawnSync([process.execPath, "--smol", "-e", code], { stdout: "pipe", stderr: "pipe", timeout: 10_000 }).stdout.toString().trim();
}

test("#723 #1: a crashed writer's committed WAL frames are counted and its log is kept, not unlinked", () => {
  const base = home(), now = Date.now(), file = join(base, "candidates.db");
  put(base, "p", "Public crashed first fixture", now);
  crashWriter(base, "p");
  expect(lstatSync(file + "-wal").size).toBeGreaterThan(0);
  const before = snapshot(base);
  expect(pendingSummary(base, ["p"], now, true)?.count).toBe(2);
  expect(pendingSummary(base, ["p"], now)?.count).toBe(2);
  expect(snapshot(base)).toEqual(before);
  put(base, "p", "Public after the read fixture", now);
  expect(pendingSummary(base, ["p"], now)?.count).toBe(3);
});

test("#723 #2: a write lock held over an uncheckpointed candidates.db is still held after the read", () => {
  const base = home(), now = Date.now(), file = join(base, "candidates.db");
  put(base, "p", "Public lock fixture", now);
  crashWriter(base, "p");
  const db = new Database(file);
  try {
    db.run("PRAGMA busy_timeout = 3000"); db.run("BEGIN IMMEDIATE");
    expect(lstatSync(file + "-wal").size).toBeGreaterThan(0);
    expect(lockProbe(file)).toBe("busy");
    expect(pendingSummary(base, ["p"], now, true)?.count).toBe(2);
    expect(lockProbe(file)).toBe("busy");
  } finally { db.close(); }
});

test("#723 #3: a WAL-mode database whose sidecars were removed is read without creating any", () => {
  const r = statusRig();
  quiescentWal(r, true);
  const file = join(r.base, "candidates.db");
  rmSync(file + "-wal"); rmSync(file + "-shm");
  const before = snapshot(r.root);
  expect(pendingSummary(r.base, [r.project])?.count).toBe(1);   // the checkpointed row; the deleted frames are not invented back
  expect(pendingSummary(r.base, [r.project], Date.now(), true)?.count).toBe(1);
  expect(snapshot(r.root)).toEqual(before);
});

test("#723 #4: an empty candidates.db beside a residual -wal is unavailable and the log survives both modes", () => {
  const r = statusRig(), file = join(r.base, "candidates.db"), wal = file + "-wal";
  quiescentWal(r, true);
  expect(lstatSync(wal).size).toBeGreaterThan(0);
  writeFileSync(file, "");
  const before = snapshot(r.root);
  expect(pendingSummary(r.base, [r.project], Date.now(), true)).toBeNull();
  expect(pendingSummary(r.base, [r.project])).toEqual(EMPTY_PENDING);
  expect(lstatSync(wal, { throwIfNoEntry: false }), "the read removed the residual -wal").toBeDefined();
  expect(snapshot(r.root)).toEqual(before);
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
