import { afterEach, expect, spyOn, test } from "bun:test";
import * as purge from "../src/memory/purge-generation.ts";
import { PURGE_INTENT_FILE, PURGE_PENDING } from "../src/memory/purge-intent.ts";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { CandidateStore } from "../src/memory/candidates.ts";
import { indexFileName } from "../src/memory/index-file.ts";
import { acquireImportFence } from "../src/memory/mutation.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { shardDir } from "../src/memory/shard.ts";
import { openShardStore, RECALL_BUSY_MESSAGE } from "../src/memory/store.ts";
import { closeInventoryFixtures, inventoryFixture, note } from "./fakes/sync-placement-inventory.ts";

// #893: the remaining display reads under the read_busy contract (PR 1: person reads, cross-project reads, confirm previews).
const BOUNDED_WAIT_LIMIT_MS = 2500; // separates the bounded wait (READ_BUDGET_MS plus overhead) from the 3000 ms default busy timeouts
const saved = process.env.AMEM_HOME, dirs: string[] = [];
afterEach(() => { closeInventoryFixtures(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; });

async function home() {
  const cwd = mkdtempSync(join(tmpdir(), "amem-893-")), project = memoryProjectKey(cwd); dirs.push(cwd);
  const f = await inventoryFixture(2, ["0-earlier.test/placement/inventory-other", project]); process.env.AMEM_HOME = f.home;
  const index = join(shardDir(f.home, project), indexFileName(true));
  /** The read's active index, put behind its log (as a raw writer would leave it), with BEGIN IMMEDIATE held by another connection. */
  const lockBehindIndex = () => {
    const kept = join(cwd, "kept.db"); copyFileSync(index, kept);
    const w = openShardStore({ memoryDir: f.home, project, deferPromotions: true }); try { w.note(note("a later note for the index", project)); } finally { w.close(); }
    copyFileSync(kept, index);
    const db = new Database(index); db.run("BEGIN IMMEDIATE");
    return () => { db.run("ROLLBACK"); db.close(); };
  };
  const cli = async (argv: string[], marked: boolean) => {
    const started = performance.now();
    try { return { ok: true, out: await runCli(argv, { cwd, env: marked ? { AGENTHUB_PEER_ID: "fixture" } : {}, stdinTTY: true }), ms: performance.now() - started }; }
    catch (error) { return { ok: false, out: (error as Error).message, ms: performance.now() - started }; }
  };
  return { f, cwd, project, index, lockBehindIndex, cli };
}


const holdImportFence = (home: string) => { mkdirSync(join(home, "shard-sync-placement"), { recursive: true, mode: 0o700 }); return acquireImportFence(join(home, "shard-sync-placement"))!; };
const firstId = (out: string) => { const rows = JSON.parse(out) as { id: string }[]; return rows[0]!.id; };

test("#893 item 1: a person's search, list, show and graph give read_busy while an import holds its fence, and answer after it", async () => {
  const h = await home();
  const listed = await h.cli(["list", "--json"], false); expect(listed.ok).toBe(true);
  const id = firstId(listed.out);
  const reads = [["search", "inventory", "--json"], ["list", "--json"], ["show", id, "--json"], ["graph", id, "--json"]];
  const before: string[] = [];
  for (const argv of reads) { const r = await h.cli(argv, false); expect(r).toMatchObject({ ok: true }); before.push(r.out); }
  const release = holdImportFence(h.f.home);
  try {
    for (const argv of reads) expect({ argv, ...(await h.cli(argv, false)) }).toMatchObject({ argv, ok: false, out: RECALL_BUSY_MESSAGE });
  } finally { release(); }
  // No contention: the output is the same as before.
  for (const [index, argv] of reads.entries()) expect((await h.cli(argv, false)).out).toBe(before[index]!);
}, 180_000);

test("#893 item 2: with one project's index locked, search --all-projects and vault-candidates --all-projects refuse as a whole within the budget", async () => {
  const h = await home();
  // The locked project is read after another one: nothing from the earlier shard may come back.
  expect(h.project.localeCompare("0-earlier.test/placement/inventory-other")).toBeGreaterThan(0);
  const unlock = h.lockBehindIndex();
  try {
    for (const argv of [["search", "--all-projects", "inventory", "--json"], ["vault-candidates", "--all-projects", "--json"]]) {
      const r = await h.cli(argv, false);
      expect({ argv, ...r }).toMatchObject({ argv, ok: false, out: RECALL_BUSY_MESSAGE }); expect(r.ms).toBeLessThan(BOUNDED_WAIT_LIMIT_MS);
    }
  } finally { unlock(); }
  expect((await h.cli(["search", "--all-projects", "inventory", "--json"], false)).ok).toBe(true);
}, 180_000);

test("#893 item 2: with an import fence held, search --all-projects refuses; a home with many projects and no lock answers fully", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "amem-893-many-")); dirs.push(cwd);
  const names = Array.from({ length: 60 }, (_, index) => `example.test/placement/many-${String(index).padStart(2, "0")}`);
  const f = await inventoryFixture(names.length, names); process.env.AMEM_HOME = f.home;
  const run = async (argv: string[]) => { try { return { ok: true, out: await runCli(argv, { cwd, env: {}, stdinTTY: true }) }; } catch (error) { return { ok: false, out: (error as Error).message }; } };
  const started = performance.now(), all = await run(["search", "--all-projects", "inventory", "--limit", "500", "--json"]);
  expect(all.ok).toBe(true);
  const result = JSON.parse(all.out) as { projects: string[]; hits: { project: string }[] };
  expect(result.projects).toEqual([...names].sort());
  expect(new Set(result.hits.filter(hit => hit.project).map(hit => hit.project)).size).toBe(names.length);
  expect(performance.now() - started).toBeLessThan(30_000);
  const release = holdImportFence(f.home);
  try { expect(await run(["search", "--all-projects", "inventory", "--json"])).toEqual({ ok: false, out: RECALL_BUSY_MESSAGE }); } finally { release(); }
}, 300_000);

test("#893 item 2: a real read failure keeps curated-unavailable in vault-candidates --all-projects", async () => {
  const h = await home();
  for (const suffix of ["-wal", "-shm"]) rmSync(h.index + suffix, { force: true });
  writeFileSync(h.index, "this is not an sqlite database, it is corrupt on purpose".repeat(200));
  const r = await h.cli(["vault-candidates", "--all-projects", "--json"], false);
  expect(r).toMatchObject({ ok: true });
  const result = JSON.parse(r.out) as { projects: { project: string; candidates: unknown[] }[]; skipped?: { project: string; cause: string }[] };
  expect(result.skipped).toEqual([expect.objectContaining({ project: h.project, cause: "curated-unavailable" })]);
  // The readable second project is still answered.
  expect(result.projects.map(row => row.project)).toEqual(["0-earlier.test/placement/inventory-other"]);
  expect(result.projects[0]!.candidates.length).toBeGreaterThan(0);
}, 180_000);

test("#893 item 3: review decide without --confirm gives read_busy under the index lock, for a person and a marked session", async () => {
  const h = await home();
  let id: string;
  { const sidecar = new CandidateStore({ memoryDir: h.f.home }); try { id = sidecar.put({ project: h.project, kind: "memory", text: "a pending inventory candidate" }, "public"); } finally { sidecar.close(); } }
  const preview = await h.cli(["review", "decide", id, "defer", "--json"], false); expect(preview).toMatchObject({ ok: true });
  const unlock = h.lockBehindIndex();
  try {
    for (const marked of [false, true]) {
      const r = await h.cli(["review", "decide", id, "accept", "--json"], marked);
      expect({ marked, ...r }).toMatchObject({ marked, ok: false }); expect(r.out).toContain("[cause: read_busy]");
    }
  } finally { unlock(); }
}, 180_000);

test("#893 item 2: vault-candidates --all-projects and --project refuse while an import holds its fence", async () => {
  const h = await home();
  for (const argv of [["vault-candidates", "--all-projects", "--json"], ["vault-candidates", "--project", h.project, "--json"]]) expect((await h.cli(argv, false)).ok).toBe(true);
  const release = holdImportFence(h.f.home);
  try {
    for (const argv of [["vault-candidates", "--all-projects", "--json"], ["vault-candidates", "--project", h.project, "--json"]])
      expect({ argv, ...(await h.cli(argv, false)) }).toMatchObject({ argv, ok: false, out: RECALL_BUSY_MESSAGE });
  } finally { release(); }
}, 180_000);

test("#893 item 3: purge --resume writes without --confirm, so a lock there is never reported as read_busy", async () => {
  const h = await home();
  const locked = () => { throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }); };
  const resume = spyOn(purge, "resumePurge").mockImplementation(locked as never);
  let r: Awaited<ReturnType<typeof h.cli>>;
  try { r = await h.cli(["purge", "--resume", "--json"], false); } finally { resume.mockRestore(); }
  expect(r.ok).toBe(false); expect(r.out).not.toBe(RECALL_BUSY_MESSAGE); expect(r.out).not.toContain("read_busy");
}, 120_000);

test("#893 item 1: --explain, --filter and --history reads take the same check and keep their output", async () => {
  const h = await home();
  const id = firstId((await h.cli(["list", "--json"], false)).out);
  const reads = [["search", "inventory", "--explain", "--json"], ["search", "inventory", "--filter", "--json"], ["list", "--history", "--json"], ["show", id, "--history", "--json"]];
  const before: string[] = [];
  for (const argv of reads) { const r = await h.cli(argv, false); expect({ argv, ...r }).toMatchObject({ argv, ok: true }); before.push(r.out); }
  const release = holdImportFence(h.f.home);
  try { for (const argv of reads) expect({ argv, ...(await h.cli(argv, false)) }).toMatchObject({ argv, ok: false, out: RECALL_BUSY_MESSAGE }); } finally { release(); }
  // --explain scores carry a recency factor that moves with the clock, and a --history answer starts with its read time.
  const stable = (out: string) => out.replace(/"(recencyFactor|finalScore)": [-0-9.e]+/g, '"$1": 0').replace(/^\{\n  "at": "[^"]+"/, '{\n  "at": ""');
  for (const [index, argv] of reads.entries()) expect(stable((await h.cli(argv, false)).out)).toBe(stable(before[index]!));
}, 180_000);

test("#893 controls: a corrupt index and a pending purge keep their own refusals on person and cross-project reads", async () => {
  const h = await home();
  writeFileSync(join(h.f.home, PURGE_INTENT_FILE), "{}\n");
  try {
    for (const argv of [["search", "inventory", "--json"], ["search", "--all-projects", "inventory", "--json"], ["vault-candidates", "--all-projects", "--json"]]) {
      const r = await h.cli(argv, false);
      expect({ argv, ok: r.ok }).toEqual({ argv, ok: false }); expect(r.out).toContain(PURGE_PENDING);
    }
  } finally { rmSync(join(h.f.home, PURGE_INTENT_FILE)); }
  for (const suffix of ["-wal", "-shm"]) rmSync(h.index + suffix, { force: true });
  writeFileSync(h.index, "this is not an sqlite database, it is corrupt on purpose".repeat(200));
  // A corrupt index refuses with SQLite's own text, never read_busy; --all-projects refuses as a whole the same way.
  for (const argv of [["search", "inventory", "--json"], ["list", "--json"], ["search", "--all-projects", "inventory", "--json"]])
    expect({ argv, ...(await h.cli(argv, false)) }).toMatchObject({ argv, ok: false, out: "file is not a database" });
}, 180_000);
