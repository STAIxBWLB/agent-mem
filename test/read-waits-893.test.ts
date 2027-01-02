import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import * as raceFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { failureText } from "../src/mcp-session.ts";
import { CANDIDATE_DB_BUSY_TIMEOUT_MS, CandidateStore } from "../src/memory/candidates.ts";
import { acquireMutation } from "../src/memory/mutation.ts";
import { CALL_BUSY_MESSAGE, READ_BUDGET_MS, RECALL_BUSY_MESSAGE, openShardStore } from "../src/memory/store.ts";
import { indexFileName } from "../src/memory/index-file.ts";
import { processSignature } from "../src/memory/platform.ts";
import { registerReaderLease } from "../src/memory/reader-lease.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { shardDir } from "../src/memory/shard.ts";
import { closeInventoryFixtures, inventoryFixture, note } from "./fakes/sync-placement-inventory.ts";

// #893 PR 2 (items 4, 5, 7): waits and refusals around a read. Reproductions first.
const BOUNDED_WAIT_LIMIT_MS = 2500;
const saved = process.env.AMEM_HOME, dirs: string[] = [];
afterEach(() => { closeInventoryFixtures(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; });

async function home() {
  const cwd = mkdtempSync(join(tmpdir(), "amem-893w-")), project = memoryProjectKey(cwd); dirs.push(cwd);
  const f = await inventoryFixture(2, ["0-earlier.test/placement/inventory-other", project]); process.env.AMEM_HOME = f.home;
  const cli = async (argv: string[], marked: boolean) => {
    const started = performance.now();
    try { return { ok: true, out: await runCli(argv, { cwd, env: marked ? { AGENTHUB_PEER_ID: "fixture" } : {}, stdinTTY: true }), ms: performance.now() - started }; }
    catch (error) { return { ok: false, out: (error as Error).message, ms: performance.now() - started }; }
  };
  const mcpSearch = async () => {
    const started = performance.now();
    try { const mcp = createMemoryMcp({ cwd, base: f.home, project }); try { return { ok: true, out: JSON.stringify(await mcp.tools.amem_search({ query: "inventory", limit: 1 })), ms: performance.now() - started }; } finally { mcp.close(); } }
    catch (error) { return { ok: false, out: failureText(error) ?? (error as Error).message, ms: performance.now() - started }; }
  };
  const hold = (file: string) => { const db = new Database(file, { create: true }); db.run("PRAGMA busy_timeout = 0"); db.run("BEGIN IMMEDIATE"); return () => { db.run("ROLLBACK"); db.close(); }; };
  return { f, cwd, project, cli, mcpSearch, hold };
}

test("#893 item 4: a held write lock on candidates.db does not delay an MCP search past the read budget", async () => {
  const h = await home();
  { const c = new CandidateStore({ memoryDir: h.f.home }); c.close(); }
  const release = h.hold(join(h.f.home, "candidates.db"));
  let r: Awaited<ReturnType<typeof h.mcpSearch>>;
  try { r = await h.mcpSearch(); } finally { release(); }
  expect(r.ms).toBeLessThan(BOUNDED_WAIT_LIMIT_MS);
  expect(r.ok).toBe(true);
}, 120_000);

test("#893 item 4: a held reader admission fence does not delay an MCP search past the read budget", async () => {
  const h = await home(), release = h.hold(join(h.f.home, "reader-admission.db"));
  let r: Awaited<ReturnType<typeof h.mcpSearch>>;
  try { r = await h.mcpSearch(); } finally { release(); }
  expect(r.ms).toBeLessThan(BOUNDED_WAIT_LIMIT_MS);
  // Either an answer or exactly the read_busy text, never another refusal.
  if (!r.ok) expect(r.out).toBe(RECALL_BUSY_MESSAGE);
}, 120_000);

test("#893 item 5: brief --for answers within the read budget while the work-list store is locked", async () => {
  const h = await home();
  { const mcp = createMemoryMcp({ cwd: h.cwd, base: h.f.home, project: h.project }); try { await mcp.tools.amem_work_state_write!({ list: "queue", fields: { task: "inventory task", status: "doing" } }); } finally { mcp.close(); } }
  // A policy change makes the published work brief stale, so brief --for publishes it again.
  writeFileSync(join(h.f.home, "amem.config.json"), JSON.stringify({ piiPatterns: ["NEVER_PUBLIC_", "ANOTHER_PATTERN_"] }) + "\n", { mode: 0o600 });
  const work = join(shardDir(h.f.home, h.project), "work"), release1 = h.hold(join(work, "mutation-lock.db")), release2 = h.hold(join(work, "index.db")), release = () => { release1(); release2(); };
  let r: Awaited<ReturnType<typeof h.cli>>;
  try { r = await h.cli(["brief", "--for", "inventory", "--json"], true); } finally { release(); }
  expect(r.ok).toBe(true); expect(r.ms).toBeLessThan(BOUNDED_WAIT_LIMIT_MS);
  expect(r.out).not.toMatch(/unavailable/i);
  expect(JSON.parse(r.out).state).not.toBe("unknown");
}, 120_000);

test("#893 item 7: a consolidate that meets a raw store lock names the contention, as a person and marked", async () => {
  const h = await home();
  for (const env of [{}, { AGENTHUB_PEER_ID: "fixture" }, { CLAUDECODE: "1" }] as Record<string, string>[]) {
    const release = acquireMutation(shardDir(h.f.home, h.project), h.f.home)!;
    let out: string;
    try { out = await runCli(["consolidate", "--json"], { cwd: h.cwd, env, stdinTTY: true }).then(() => "answered", (error: Error) => error.message); }
    finally { release(); }
    expect(out).toBe(CALL_BUSY_MESSAGE);
    // It never claims nothing was saved, and names no path.
    expect(out).toContain("part of it may have been saved"); expect(out).not.toContain(h.f.home);
  }
}, 120_000);

test("#893 item 4: a CLI search of a sharded home waits for reader admission only within its read deadline", async () => {
  const h = await home(), release = h.hold(join(h.f.home, "reader-admission.db"));
  try {
    for (const marked of [false, true]) {
      const r = await h.cli(["search", "inventory", "--json"], marked);
      expect(r.ms).toBeLessThan(BOUNDED_WAIT_LIMIT_MS);
      if (!r.ok) expect(r.out).toContain("[cause: read_busy]");
    }
  } finally { release(); }
}, 120_000);

test("#893 item 4: an admission wait bounds only that registration; a nested one takes its own", async () => {
  const h = await home(), signature = processSignature(process.pid)!;
  const root = registerReaderLease(h.f.home, { signature, admissionTimeoutMs: 0 });
  const release = h.hold(join(h.f.home, "reader-admission.db"));
  try {
    const started = performance.now();
    expect(() => registerReaderLease(h.f.home, { signature, admissionTimeoutMs: 0 })).toThrow();
    expect(performance.now() - started).toBeLessThan(BOUNDED_WAIT_LIMIT_MS);
    expect(() => registerReaderLease(h.f.home, { admissionTimeoutMs: 3001 })).toThrow("busy timeout");
  } finally { release(); }
  root();
  // Release kept the lease's default wait and removed its file.
  expect(readdirSync(join(h.f.home, "readers")).filter(name => name.includes(String(process.pid)))).toEqual([]);
}, 120_000);

test("#893 review 2: a held candidates.db does not delay a CLI search with a hit, its usage receipt or review list", async () => {
  const h = await home();
  { const c = new CandidateStore({ memoryDir: h.f.home }); c.close(); }
  const release = h.hold(join(h.f.home, "candidates.db"));
  try {
    let rendered: (() => boolean) | undefined, ids: readonly string[] = [];
    const started = performance.now();
    const out = await runCli(["search", "inventory", "--json"], { cwd: h.cwd, env: {}, stdinTTY: true, onOutputReady: receipt => { rendered = receipt.rendered; ids = receipt.ids; } });
    expect(ids.length).toBeGreaterThan(0); expect(out.length).toBeGreaterThan(0);
    // The real receipt callback: no wait, and a lost receipt is reported as not recorded.
    expect(rendered!()).toBe(false);
    expect(performance.now() - started).toBeLessThan(BOUNDED_WAIT_LIMIT_MS);
    for (const marked of [false, true]) {
      const r = await h.cli(["review", "list", "--json"], marked);
      expect(r.ms).toBeLessThan(BOUNDED_WAIT_LIMIT_MS);
      if (!r.ok) expect(r.out).toContain("[cause: read_busy]");
    }
  } finally { release(); }
}, 120_000);

test("#893 review 3: usage after an answer is dropped, without opening candidates.db, once the host withdraws access", async () => {
  const h = await home(); let allowed = true;
  rmSync(join(h.f.home, "candidates.db"), { force: true });
  const mcp = createMemoryMcp({ cwd: h.cwd, base: h.f.home, project: h.project, allowed: () => allowed });
  try {
    const value = await mcp.tools.amem_search({ query: "inventory", limit: 1 });
    expect(JSON.stringify(value)).toContain("inventory");
    allowed = false;
    mcp.onEmitted("amem_search", 1, value);
    expect(existsSync(join(h.f.home, "candidates.db"))).toBe(false);
  } finally { mcp.close(); }
}, 120_000);

test("#893 review 5: a plan file named like a lock error keeps its own refusal, as a person and marked", async () => {
  const h = await home();
  for (const env of [{}, { CLAUDECODE: "1" }] as Record<string, string>[]) {
    const out = await runCli(["spool", "replay", "--apply", "--plan", "SQLITE_BUSY.json"], { cwd: h.cwd, env, stdinTTY: true }).then(() => "answered", (error: Error) => error.message);
    expect(out).not.toBe(CALL_BUSY_MESSAGE); expect(out).not.toContain("part of it may have been saved");
  }
}, 120_000);

const SLOW_ADMISSION_MS = 700;
// A second budget adds READ_BUDGET_MS (500 ms) to the slow step. Just below that, the limit still catches it and leaves slow CI runners 450 ms for the rest (#1310).
const ONE_BUDGET_LIMIT_MS = SLOW_ADMISSION_MS + READ_BUDGET_MS - 50;
test("#893 review 6: a session start spends one read budget across admission and its first store open", async () => {
  const h = await home();
  // The project's index put behind its log, as a raw writer leaves it, with BEGIN IMMEDIATE held: the open must wait.
  const index = join(shardDir(h.f.home, h.project), indexFileName(true)), kept = join(h.cwd, "kept.db"); copyFileSync(index, kept);
  { const w = openShardStore({ memoryDir: h.f.home, project: h.project, deferPromotions: true }); try { w.note(note("a later inventory note for the index", h.project)); } finally { w.close(); } }
  copyFileSync(kept, index);
  const release = h.hold(index);
  const original = raceFs.mkdirSync; let slowed = false;
  const spy = spyOn(raceFs, "mkdirSync").mockImplementation(((...args: Parameters<typeof original>) => {
    if (!slowed && args[0] === h.f.home) { slowed = true; const until = performance.now() + SLOW_ADMISSION_MS; while (performance.now() < until) { /* admission spends more than the whole budget */ } }
    return Reflect.apply(original, raceFs, args);
  }) as typeof original);
  const started = performance.now();
  try {
    try { createMemoryMcp({ cwd: h.cwd, base: h.f.home, project: h.project }).close(); } catch (error) { expect(failureText(error)).toBe(RECALL_BUSY_MESSAGE); }
  } finally { spy.mockRestore(); release(); }
  expect(slowed).toBe(true);
  // The admission spent the whole start budget, so the open's remaining wait is 0.
  expect(performance.now() - started).toBeLessThan(ONE_BUDGET_LIMIT_MS);
}, 120_000);

test("#893 review: an allowed usage receipt meets a locked candidates.db without waiting, and the session proposes after unlock", async () => {
  const h = await home();
  { const c = new CandidateStore({ memoryDir: h.f.home }); c.close(); }
  const mcp = createMemoryMcp({ cwd: h.cwd, base: h.f.home, project: h.project });
  try {
    const value = await mcp.tools.amem_search({ query: "inventory", limit: 1 });
    expect(JSON.stringify(value)).toContain("inventory");
    const release = h.hold(join(h.f.home, "candidates.db"));
    const started = performance.now();
    try { mcp.onEmitted("amem_search", 1, value); } finally { release(); }
    expect(performance.now() - started).toBeLessThan(250);
    const proposed = await mcp.tools.amem_remember!({ text: "a proposal after the lock was released" }) as { id: string };
    expect(proposed.id).toMatch(/^[a-f0-9]{64}$/);
  } finally { mcp.close(); }
}, 120_000);

async function pendingCandidate(h: Awaited<ReturnType<typeof home>>): Promise<string> {
  const mcp = createMemoryMcp({ cwd: h.cwd, base: h.f.home, project: h.project });
  try { return (await mcp.tools.amem_remember!({ text: "a pending inventory candidate for review" }) as { id: string }).id; } finally { mcp.close(); }
}
function staleLockedIndex(h: Awaited<ReturnType<typeof home>>): () => void {
  const index = join(shardDir(h.f.home, h.project), indexFileName(true)), kept = join(h.cwd, "kept-review.db"); copyFileSync(index, kept);
  { const w = openShardStore({ memoryDir: h.f.home, project: h.project, deferPromotions: true }); try { w.note(note("another inventory note behind the index", h.project)); } finally { w.close(); } }
  copyFileSync(kept, index);
  return h.hold(index);
}

test("#893 review round 2: review decide --confirm keeps the call-busy text from its delegated accept, as a person and marked", async () => {
  const h = await home(), id = await pendingCandidate(h);
  for (const env of [{}, { CLAUDECODE: "1" }] as Record<string, string>[]) {
    const release = acquireMutation(shardDir(h.f.home, h.project), h.f.home)!;
    let out: string;
    try { out = await runCli(["review", "decide", id, "accept", "--confirm"], { cwd: h.cwd, env, stdinTTY: true }).then(() => "answered", (error: Error) => error.message); }
    finally { release(); }
    expect(out).toBe(CALL_BUSY_MESSAGE);
  }
}, 120_000);

test("#893 review round 2: review list --json spends one read budget across the candidate store and the overlap open", async () => {
  const h = await home(); await pendingCandidate(h);
  const release = staleLockedIndex(h);
  const original = raceFs.mkdirSync; let slowed = false;
  const spy = spyOn(raceFs, "mkdirSync").mockImplementation(((...args: Parameters<typeof original>) => {
    if (!slowed && args[0] === h.f.home) { slowed = true; const until = performance.now() + SLOW_ADMISSION_MS; while (performance.now() < until) { /* the candidate step spends the whole budget */ } }
    return Reflect.apply(original, raceFs, args);
  }) as typeof original);
  let r: Awaited<ReturnType<typeof h.cli>>;
  try { r = await h.cli(["review", "list", "--json"], false); } finally { spy.mockRestore(); release(); }
  expect(slowed).toBe(true);
  expect(r.ms).toBeLessThan(ONE_BUDGET_LIMIT_MS);
  if (!r.ok) expect(r.out).toContain("[cause: read_busy]");
}, 120_000);

test("#893 review round 3: once the session has opened candidates.db, an allowed receipt under a lock still does not wait", async () => {
  const h = await home();
  const mcp = createMemoryMcp({ cwd: h.cwd, base: h.f.home, project: h.project });
  try {
    // One proposal opens the session's candidate store with the default wait.
    await mcp.tools.amem_remember!({ text: "a first proposal that opens the candidate store" });
    const value = await mcp.tools.amem_search({ query: "inventory", limit: 1 });
    expect(JSON.stringify(value)).toContain("inventory");
    const release = h.hold(join(h.f.home, "candidates.db"));
    const started = performance.now();
    try { mcp.onEmitted("amem_search", 1, value); } finally { release(); }
    expect(performance.now() - started).toBeLessThan(250);
    const c = new CandidateStore({ memoryDir: h.f.home });
    try { expect(c.counters(h.project)).toEqual([]); } finally { c.close(); }
    // The reused connection must have its proposal wait restored when the second proposal writes.
    const waits: number[] = [];
    const originalPut = CandidateStore.prototype.put;
    const put = spyOn(CandidateStore.prototype, "put").mockImplementation(function (this: CandidateStore, ...args: Parameters<CandidateStore["put"]>) {
      const db = (this as unknown as { db: Database }).db;
      waits.push((db.query("PRAGMA busy_timeout").get() as { timeout: number }).timeout);
      return originalPut.apply(this, args);
    });
    let proposed: { id: string };
    try { proposed = await mcp.tools.amem_remember!({ text: "a proposal after the lock was released" }) as { id: string }; } finally { put.mockRestore(); }
    expect(waits).toEqual([CANDIDATE_DB_BUSY_TIMEOUT_MS]);
    expect(proposed.id).toMatch(/^[a-f0-9]{64}$/);
  } finally { mcp.close(); }
}, 120_000);
