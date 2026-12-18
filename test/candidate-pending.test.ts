import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CandidateStore } from "../src/memory/candidates.ts";
import * as pending from "../src/memory/candidate-pending.ts";
import { markShown, pendingSummary } from "../src/memory/candidate-pending.ts";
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

// #1026: status is a read. A closed (checkpointed) store keeps its full home byte-identical, a live WAL's committed rows stay
// visible, a WAL without its -shm or a writer mid-read is unavailable rather than an undercount.
function snapshot(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => { for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name), stat = lstatSync(path, { bigint: true });
    out.push(`${path.slice(root.length)} ${stat.isDirectory() ? "dir" : `${stat.size} ${stat.mtimeNs} ${stat.ino}`}`);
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
// A closed store may keep an empty -wal and its -shm (or SQLite may already have removed them); a copied or truncation-checkpointed home has neither.
function dropEmptySidecars(base: string) {
  const file = join(base, "candidates.db");
  expect(lstatSync(file + "-wal", { throwIfNoEntry: false })?.size ?? 0).toBe(0);
  rmSync(file + "-wal", { force: true }); rmSync(file + "-shm", { force: true });
}
const candidatesOf = (out: string) => (JSON.parse(out) as { candidates: unknown }).candidates;

for (const json of [false, true]) test(`#1026 amem status${json ? " --json" : ""} leaves a closed candidate store's home untouched`, async () => {
  const r = statusRig(), now = Date.now();
  seed(r.base, r.project, now);
  const second = new CandidateStore({ memoryDir: r.base, now: () => now - DAY });
  try { second.put({ project: r.project, kind: "memory", text: "Public second status fixture" }, "public"); } finally { second.close(); }
  const db = join(r.base, "candidates.db");
  // The closed writer's empty -wal and -shm are left as they are and read immutably.
  await status(r, json);
  let before = snapshot(r.root); await status(r, json); expect(snapshot(r.root)).toEqual(before);
  dropEmptySidecars(r.base);
  await status(r, json);   // the first status may create its own home files; the candidate sidecars must stay absent
  expect(existsSync(db + "-wal")).toBe(false); expect(existsSync(db + "-shm")).toBe(false);
  before = snapshot(r.root); const out = await status(r, json);
  expect(snapshot(r.root)).toEqual(before);
  if (json) expect(candidatesOf(out)).toMatchObject({ count: 2 });
  else expect(out).toContain("candidates:          2 pending");
});

test("#1026 a committed row in a live WAL is counted and the writer's files are untouched", () => {
  const base = home(), now = Date.now(), file = join(base, "candidates.db");
  seed(base, "p", now);
  const store = new CandidateStore({ memoryDir: base, now: () => now });
  try {
    store.put({ project: "p", kind: "memory", text: "Public live WAL fixture" }, "public");
    expect(lstatSync(file + "-wal").size).toBeGreaterThan(0); expect(existsSync(file + "-shm")).toBe(true);
    const before = snapshot(base);
    expect(pendingSummary(base, ["p"], now, true)?.count).toBe(2);
    expect(snapshot(base).filter(line => !line.startsWith("/candidates.db-shm"))).toEqual(before.filter(line => !line.startsWith("/candidates.db-shm")));
  } finally { store.close(); }
});

test("#1026 a WAL with frames but no -shm is unavailable, never an immutable undercount", async () => {
  const r = statusRig(), now = Date.now(), file = join(r.base, "candidates.db");
  seed(r.base, r.project, now);
  const store = new CandidateStore({ memoryDir: r.base, now: () => now });
  let wal: Buffer;
  try { store.put({ project: r.project, kind: "memory", text: "Public orphan WAL fixture" }, "public"); wal = readFileSync(file + "-wal"); }
  finally { store.close(); }
  dropEmptySidecars(r.base);
  writeFileSync(file + "-wal", wal);
  expect(existsSync(file + "-shm")).toBe(false);
  expect(pendingSummary(r.base, [r.project], now, true)).toBeNull();
  const before = snapshot(r.root);
  expect(candidatesOf(await status(r, true))).toEqual({ unavailable: "candidates.db exists but cannot be read" });
  expect(snapshot(r.root)).toEqual(before);
});

test("#1026 a writer that appears mid-read makes the immutable read unavailable", () => {
  // Namespace access so the rest of this file still runs against a base without readCandidates (Linux before/after).
  const { readCandidates } = pending as unknown as { readCandidates: typeof import("../src/memory/candidate-pending.ts").readCandidates };
  expect(typeof readCandidates).toBe("function");
  const base = home(), now = Date.now(), file = join(base, "candidates.db");
  seed(base, "p", now);
  expect(readCandidates(file, () => 1)).toEqual({ ok: true, value: 1 });
  expect(readCandidates(file, () => { writeFileSync(file + "-wal", ""); return 1; })).toEqual({ ok: false });
});

for (const json of [false, true]) test(`#1026 status${json ? " --json" : ""}: a missing store stays absent and a garbage one is unavailable`, async () => {
  const r = statusRig(), file = join(r.base, "candidates.db");
  const missing = await status(r, json);
  expect(existsSync(file)).toBe(false);
  if (json) expect(candidatesOf(missing)).toMatchObject({ count: 0 });
  writeFileSync(file, "not a database");
  await status(r, json);
  const before = snapshot(r.root), out = await status(r, json);
  expect(snapshot(r.root)).toEqual(before);
  if (json) expect(candidatesOf(out)).toEqual({ unavailable: "candidates.db exists but cannot be read" });
  else expect(out).toContain("candidates.db exists but cannot be read");
});
