import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { failureText } from "../src/mcp-session.ts";
import { CandidateStore } from "../src/memory/candidates.ts";
import { acquireMutation } from "../src/memory/mutation.ts";
import { CALL_BUSY_MESSAGE, RECALL_BUSY_MESSAGE } from "../src/memory/store.ts";
import { processSignature } from "../src/memory/platform.ts";
import { registerReaderLease } from "../src/memory/reader-lease.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { shardDir } from "../src/memory/shard.ts";
import { closeInventoryFixtures, inventoryFixture } from "./fakes/sync-placement-inventory.ts";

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
