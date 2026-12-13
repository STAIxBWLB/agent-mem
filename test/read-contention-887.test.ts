import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { CandidateStore } from "../src/memory/candidates.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { activatePublicPruneView } from "../src/memory/public-prune-activation.ts";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { failureText, MCP_WRITE_BUSY_MESSAGE } from "../src/mcp-session.ts";
import { indexFileName } from "../src/memory/index-file.ts";
import { acquireImportFence, acquireMutation } from "../src/memory/mutation.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { PURGE_INTENT_FILE, PURGE_PENDING } from "../src/memory/purge-intent.ts";
import { resolveShardProfile, shardDir } from "../src/memory/shard.ts";
import { MemoryStore, openExistingShardStore, openShardStore, readContention, RECALL_BUSY_MESSAGE, RecallBusyError } from "../src/memory/store.ts";
import { closeInventoryFixtures, inventoryFixture, note } from "./fakes/sync-placement-inventory.ts";

// #887: contention is decided in one place per surface (MCP failureText, the CLI catch) from positive evidence only.
const BOUNDED_WAIT_LIMIT_MS = 2500; // separates the bounded wait (READ_BUDGET_MS plus overhead) from the 3000 ms default busy timeouts
/** A migrated home in which the project has only a shared note: its reads open the user shard (the fallback). */
async function withoutOwnShard(cwd: string, project: string) {
  const home = join(cwd, "memory"), seed = new MemoryStore({ memoryDir: home, deferPromotions: true });
  try { seed.note(note("inventory note for another project", "example.test/placement/inventory-other")); seed.note(note("inventory shared note of a project without a shard", project, "shared")); } finally { seed.close(); }
  await migrateShards({ memoryDir: home, generation: "9".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
  await activatePublicPruneView({ memoryDir: home, mode: "apply", authorizedPerson: true, tty: true });
  expect(openExistingShardStore({ memoryDir: home, project })).toBeUndefined();
  return { home };
}
const saved = process.env.AMEM_HOME, dirs: string[] = [];
afterEach(() => { closeInventoryFixtures(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; });

async function home(ownShard = true) {
  const cwd = mkdtempSync(join(tmpdir(), "amem-887-")), project = memoryProjectKey(cwd); dirs.push(cwd);
  const f = ownShard ? await inventoryFixture(2, ["example.test/placement/inventory-other", project]) : await withoutOwnShard(cwd, project); process.env.AMEM_HOME = f.home;
  const index = ownShard ? join(shardDir(f.home, project), indexFileName(true)) : join(resolveShardProfile(f.home, { user: true }).dir, indexFileName(true));
  /** The read's active index, put behind its log (as a raw writer would leave it), with BEGIN IMMEDIATE held by another connection. */
  const lockBehindIndex = () => {
    const kept = join(cwd, "kept.db"); copyFileSync(index, kept);
    const w = openShardStore({ memoryDir: f.home, ...(ownShard ? { project } : { user: true }), deferPromotions: true }); try { w.note(note("a later note for the index", project, ownShard ? undefined : "shared")); } finally { w.close(); }
    copyFileSync(kept, index);
    const db = new Database(index); db.run("BEGIN IMMEDIATE");
    return () => { db.run("ROLLBACK"); db.close(); };
  };
  const cli = async (argv: string[], marked: boolean) => {
    const started = performance.now();
    try { return { ok: true, out: await runCli(argv, { cwd, env: marked ? { AGENTHUB_PEER_ID: "fixture" } : {}, stdinTTY: true }), ms: performance.now() - started }; }
    catch (error) { return { ok: false, out: (error as Error).message, ms: performance.now() - started }; }
  };
  const mcpCall = async (call: (mcp: ReturnType<typeof createMemoryMcp>) => Promise<unknown>) => {
    const started = performance.now();
    try { const mcp = createMemoryMcp({ cwd, base: f.home, project }); try { return { ok: true, out: JSON.stringify(await call(mcp)), ms: performance.now() - started }; } finally { mcp.close(); } }
    catch (error) { return { ok: false, out: failureText(error) ?? (error as Error).message, ms: performance.now() - started }; }
  };
  return { f, cwd, project, index, lockBehindIndex, cli, mcpCall };
}

test("#887 path 2: search while another process holds the index write lock is read_busy within the budget, marked, person and MCP", async () => {
  const h = await home(), unlock = h.lockBehindIndex();
  try {
    for (const marked of [true, false]) {
      const r = await h.cli(["search", "inventory", "--json"], marked);
      expect(r).toMatchObject({ ok: false, out: RECALL_BUSY_MESSAGE }); expect(r.ms).toBeLessThan(BOUNDED_WAIT_LIMIT_MS);
    }
    const m = await h.mcpCall(mcp => mcp.tools.amem_search({ query: "inventory", limit: 1 }) as Promise<unknown>);
    expect(m).toMatchObject({ ok: false, out: RECALL_BUSY_MESSAGE }); expect(m.ms).toBeLessThan(BOUNDED_WAIT_LIMIT_MS);
  } finally { unlock(); }
  expect((await h.cli(["search", "inventory", "--json"], true)).ok).toBe(true);
}, 120_000);

test("#887 path 3: brief --for answers within the budget while the user lock or the index lock is held, and stays fail-open", async () => {
  const h = await home();
  const held = acquireMutation(join(h.f.home, "user"), h.f.home)!;
  try {
    const r = await h.cli(["brief", "--for", "inventory", "--json"], true);
    expect(r.ok).toBe(true); expect(r.ms).toBeLessThan(BOUNDED_WAIT_LIMIT_MS);
  } finally { held(); }
  const unlock = h.lockBehindIndex();
  try {
    const r = await h.cli(["brief", "--for", "inventory", "--json"], true);
    expect(r.ok).toBe(true); expect(r.ms).toBeLessThan(BOUNDED_WAIT_LIMIT_MS);
    expect(JSON.parse(r.out)).toMatchObject({ brief: "", state: "unknown" });
  } finally { unlock(); }
}, 120_000);

test("#887 path 4: reading a note body over MCP while the import fence is held is read_busy", async () => {
  const h = await home();
  const s = openShardStore({ memoryDir: h.f.home, project: h.project, deferPromotions: true }); let id: string;
  try { id = s.note(note("a body to show", h.project)); } finally { s.close(); }
  mkdirSync(join(h.f.home, "shard-sync-placement"), { recursive: true, mode: 0o700 });
  const release = acquireImportFence(join(h.f.home, "shard-sync-placement"))!;
  try {
    const m = await h.mcpCall(mcp => mcp.tools.amem_show({ id }) as Promise<unknown>);
    expect(m).toMatchObject({ ok: false, out: RECALL_BUSY_MESSAGE });
  } finally { release(); }
  expect((await h.mcpCall(mcp => mcp.tools.amem_show({ id }) as Promise<unknown>)).ok).toBe(true);
}, 120_000);

test("#887 controls: a corrupt index and a pending purge keep their own refusals; the classifier wants positive evidence", async () => {
  const h = await home();
  writeFileSync(join(h.f.home, PURGE_INTENT_FILE), "{}\n");
  try {
    for (const r of [await h.cli(["search", "inventory", "--json"], true), await h.mcpCall(mcp => mcp.tools.amem_search({ query: "inventory", limit: 1 }) as Promise<unknown>)]) {
      expect(r.ok).toBe(false); expect(r.out).not.toBe(RECALL_BUSY_MESSAGE);
    }
    expect((await h.cli(["search", "inventory", "--json"], false)).out).toContain(PURGE_PENDING);
  } finally { rmSync(join(h.f.home, PURGE_INTENT_FILE)); }
  for (const suffix of ["-wal", "-shm"]) rmSync(h.index + suffix, { force: true });
  writeFileSync(h.index, "this is not an sqlite database, it is corrupt on purpose".repeat(200));
  for (const r of [await h.cli(["search", "inventory", "--json"], true), await h.cli(["search", "inventory", "--json"], false), await h.mcpCall(mcp => mcp.tools.amem_search({ query: "inventory", limit: 1 }) as Promise<unknown>)])
    expect(r.out).not.toBe(RECALL_BUSY_MESSAGE);
  expect(readContention(new Error("file is not a database"))).toBeUndefined();
  expect(readContention(new Error("memory operation unavailable"))).toBeUndefined();
  expect(readContention(Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }))).toBeInstanceOf(RecallBusyError);
  expect(readContention(new Error("wrapped", { cause: Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }) }))).toBeInstanceOf(RecallBusyError);
  expect(new RecallBusyError("x").cause).toBe("read_busy");
}, 120_000);

test("#887: readers honour a shard-sync import fence as read_busy and answer once it is released", async () => {
  const h = await home();
  mkdirSync(join(h.f.home, "shard-sync"), { recursive: true, mode: 0o700 });
  const release = acquireImportFence(join(h.f.home, "shard-sync"))!;
  try {
    expect(await h.cli(["search", "inventory", "--json"], true)).toMatchObject({ ok: false, out: RECALL_BUSY_MESSAGE });
    expect(await h.mcpCall(mcp => mcp.tools.amem_search({ query: "inventory", limit: 1 }) as Promise<unknown>)).toMatchObject({ ok: false, out: RECALL_BUSY_MESSAGE });
  } finally { release(); }
  expect((await h.cli(["search", "inventory", "--json"], true)).ok).toBe(true);
}, 120_000);

test("#887: a project without its own shard reads the user shard within the budget: MCP and person CLI give read_busy under its index lock", async () => {
  const h = await home(false);
  expect(await h.cli(["search", "inventory", "--json"], false)).toMatchObject({ ok: true });
  const unlock = h.lockBehindIndex();
  try {
    for (const r of [await h.cli(["search", "inventory", "--json"], false), await h.cli(["search", "inventory", "--json"], true),
      await h.mcpCall(mcp => mcp.tools.amem_search({ query: "inventory", limit: 1 }) as Promise<unknown>)]) {
      expect(r).toMatchObject({ ok: false, out: RECALL_BUSY_MESSAGE }); expect(r.ms).toBeLessThan(BOUNDED_WAIT_LIMIT_MS);
    }
  } finally { unlock(); }
}, 120_000);

test("#887: review list --json opens its overlap store within the budget and answers read_busy under the index lock", async () => {
  const h = await home();
  { const sidecar = new CandidateStore({ memoryDir: h.f.home }); try { sidecar.put({ project: h.project, kind: "memory", text: "a pending inventory candidate" }, "public"); } finally { sidecar.close(); } }
  expect((await h.cli(["review", "list", "--json"], false)).ok).toBe(true);
  const unlock = h.lockBehindIndex();
  try {
    const r = await h.cli(["review", "list", "--json"], false);
    expect(r).toMatchObject({ ok: false, out: RECALL_BUSY_MESSAGE }); expect(r.ms).toBeLessThan(BOUNDED_WAIT_LIMIT_MS);
  } finally { unlock(); }
}, 120_000);

test("#887: an MCP write that hits a locked candidates.db gets the call-busy text, never the read_busy text", async () => {
  const h = await home();
  { const sidecar = new CandidateStore({ memoryDir: h.f.home }); sidecar.close(); }
  // The session is open first; the write tool then meets the lock (a lock while the session opens is a read's, read_busy).
  const mcp = createMemoryMcp({ cwd: h.cwd, base: h.f.home, project: h.project });
  const db = new Database(join(h.f.home, "candidates.db")); db.run("BEGIN IMMEDIATE");
  let text: string | undefined;
  try { await mcp.tools.amem_remember({ text: "a finding written while the candidate store is locked" }); }
  catch (error) { text = failureText(error) ?? (error as Error).message; }
  finally { db.run("ROLLBACK"); db.close(); mcp.close(); }
  expect(text).not.toBe(RECALL_BUSY_MESSAGE);
  expect(text).toBe(MCP_WRITE_BUSY_MESSAGE);
}, 120_000);

const holdImportFence = (home: string) => { mkdirSync(join(home, "shard-sync-placement"), { recursive: true, mode: 0o700 }); return acquireImportFence(join(home, "shard-sync-placement"))!; };

test("#887: a marked consolidate whose fenced read raises RecallBusyError keeps its read_busy refusal", async () => {
  const h = await home();
  // consolidate's fenced source read (beginRecallRead) raises RecallBusyError when its revision moved; consolidate is a
  // mutating command, so only the rethrow of an existing RecallBusyError, not the raw-lock conversion, reaches it.
  const busy = spyOn(MemoryStore.prototype, "beginRecallRead").mockImplementation(() => { throw new RecallBusyError("source changed"); });
  let r: Awaited<ReturnType<typeof h.cli>>;
  try { r = await h.cli(["consolidate", "--json"], true); } finally { busy.mockRestore(); }
  expect(r).toMatchObject({ ok: false }); expect(r.out).toContain("[cause: read_busy]");
  expect((await h.cli(["consolidate", "--json"], true)).ok).toBe(true);
}, 120_000);

test("#887: amem_remember whose overlap read is busy answers with the call text, not the read text", async () => {
  const h = await home();
  const mcp = createMemoryMcp({ cwd: h.cwd, base: h.f.home, project: h.project }), release = holdImportFence(h.f.home);
  let text: string | undefined;
  try { await mcp.tools.amem_remember({ text: "inventory finding proposed during an import" }); }
  catch (error) { text = failureText(error) ?? (error as Error).message; }
  finally { release(); mcp.close(); }
  expect(text).toBe(MCP_WRITE_BUSY_MESSAGE);
}, 120_000);
