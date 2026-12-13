import { afterEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { acquireImportFence, acquireMutation, importFenceHeld } from "../src/memory/mutation.ts";
import { PURGE_INTENT_FILE, PURGE_PENDING } from "../src/memory/purge-intent.ts";
import { MemoryStore, openShardStore, RecallBusyError } from "../src/memory/store.ts";
import { migrate } from "../src/memory/migrate.ts";
import { CandidateStore } from "../src/memory/candidates.ts";
import { Database } from "bun:sqlite";
import { applyPrune, planPrune } from "../src/memory/prune.ts";
import { shardDir } from "../src/memory/shard.ts";
import { syncPlacementMemory } from "../src/memory/sync-placement-transport.ts";
import { closeInventoryFixtures, bareRemote, inventoryFixture, note } from "./fakes/sync-placement-inventory.ts";

// #866: a placement batch that holds the user overlay's mutation lock must not block safe reads of an unrelated project.
afterEach(closeInventoryFixtures);
// Separates the bounded wait (READ_BUDGET_MS plus overhead) from the 3000 ms default busy timeouts, with room for slow CI runners.
const BOUNDED_WAIT_LIMIT_MS = 2500;

async function timedSearch(mcp: ReturnType<typeof createMemoryMcp>, query: string) {
  const started = performance.now();
  try { const value = await mcp.tools.amem_search({ query, limit: 1 }); return { ok: !(value as { isError?: boolean }).isError, value, ms: performance.now() - started }; }
  catch (error) { return { ok: false, error: (error as Error).message, ms: performance.now() - started }; }
}

test("#866 a held user batch leaves an unrelated project's search available, and recovery needs no restart", async () => {
  const f = await inventoryFixture(2), project = f.projects[1]!;
  const mcp = createMemoryMcp({ cwd: f.root, base: f.home, project });
  try {
    const before = await timedSearch(mcp, "inventory");
    expect(before.ok).toBe(true);
    const held = acquireMutation(join(f.home, "user"), f.home); if (!held) throw Error("fixture user lock unavailable");
    let during: Awaited<ReturnType<typeof timedSearch>>;
    try { during = await timedSearch(mcp, "inventory"); } finally { held(); }
    console.log(`#866 search wait while the user batch is held: ${Math.round(during.ms)} ms (${during.ok ? "served" : "refused"})`);
    expect(during.ok).toBe(true);
    expect(during.ms).toBeLessThan(BOUNDED_WAIT_LIMIT_MS);
    const ids = (value: unknown) => ((value as { hits?: { view: { id: string } }[] }).hits ?? []).map(hit => hit.view.id);
    expect(ids(during.value)).toEqual(ids(before.value)); expect(ids(before.value)).toHaveLength(1);
    expect((await timedSearch(mcp, "inventory")).ok).toBe(true);
  } finally { mcp.close(); }
}, 120_000);

test("#866 control: a held project-only batch on another project leaves this project's search available", async () => {
  const f = await inventoryFixture(2), project = f.projects[1]!;
  const mcp = createMemoryMcp({ cwd: f.root, base: f.home, project });
  try {
    const other = acquireMutation(shardDir(f.home, f.projects[0]!), f.home); if (!other) throw Error("fixture project lock unavailable");
    let during: Awaited<ReturnType<typeof timedSearch>>;
    try { during = await timedSearch(mcp, "inventory"); } finally { other(); }
    console.log(`#866 control search wait while another project's batch is held: ${Math.round(during.ms)} ms`);
    expect(during.ok).toBe(true);
  } finally { mcp.close(); }
}, 120_000);

test("#866 an unfenced read refuses while an import fence or a purge intent exists, and serves again after", async () => {
  const f = await inventoryFixture(2), project = f.projects[1]!, store = f.entry();
  mkdirSync(join(f.home, "shard-sync-placement"), { recursive: true, mode: 0o700 });
  const projectStore = openShardStore({ memoryDir: f.home, project, deferPromotions: true });
  try {
    expect(() => projectStore.beginRecallRead({ fenced: false })()).not.toThrow();
    // Import fence taken before the read starts: refused at once, content-free and retryable.
    let release = acquireImportFence(join(f.home, "shard-sync-placement"))!;
    const started = performance.now();
    try { expect(() => projectStore.beginRecallRead({ fenced: false })).toThrow(RecallBusyError); } finally { release(); }
    expect(performance.now() - started).toBeLessThan(BOUNDED_WAIT_LIMIT_MS);
    // Import begins after the read was prepared: the closing check refuses the result.
    const current = projectStore.beginRecallRead({ fenced: false });
    release = acquireImportFence(join(f.home, "shard-sync-placement"))!;
    try { expect(current).toThrow(RecallBusyError); } finally { release(); }
    expect(() => projectStore.beginRecallRead({ fenced: false })()).not.toThrow();
    // Parallel reader probes never report each other as a held fence.
    expect(() => { const a = projectStore.beginRecallRead({ fenced: false }), b = store.beginRecallRead({ fenced: false }); a(); b(); }).not.toThrow();
    // A purge intent present at start, or appearing mid-read, refuses with the purge refusal.
    const intent = join(f.home, PURGE_INTENT_FILE), mid = projectStore.beginRecallRead({ fenced: false });
    writeFileSync(intent, "{}\n");
    try {
      expect(mid).toThrow(PURGE_PENDING);
      expect(() => projectStore.beginRecallRead({ fenced: false })).toThrow(PURGE_PENDING);
    } finally { rmSync(intent); }
    expect(() => projectStore.beginRecallRead({ fenced: false })()).not.toThrow();
  } finally { projectStore.close(); }
}, 120_000);

test("#866 a killed import-fence holder releases the fence", async () => {
  const f = await inventoryFixture(1), root = join(f.home, "shard-sync-placement");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const src = JSON.stringify(new URL("../src/memory/mutation.ts", import.meta.url).pathname), ready = join(f.root, "fence-held");
  const holder = Bun.spawn(["bun", "-e", `import { acquireImportFence } from ${src}; import { writeFileSync } from "node:fs"; const r = acquireImportFence(${JSON.stringify(root)}); if (!r) process.exit(3); writeFileSync(${JSON.stringify(ready)}, ""); setInterval(() => r, 1000);`], { stdout: "ignore", stderr: "pipe" });
  // The child is ended on every path (success, failure or timeout), so a failed run never leaves a fence holder behind.
  let killed = false;
  const end = async () => { if (killed) return; killed = true; holder.kill("SIGKILL"); await holder.exited; };
  try {
    for (let tries = 0; !existsSync(ready); tries++) { if (tries > 3000 || holder.exitCode !== null) throw Error("holder never took the fence"); await Bun.sleep(10); }
    expect(importFenceHeld(f.home)).toBe(true);
    await end();
    expect(importFenceHeld(f.home)).toBe(false);
  } finally { await end(); }
}, 60_000);

test("#866 a user index behind its segments is refreshed by an unfenced read while the user fence is held", async () => {
  const f = await inventoryFixture(2), project = f.projects[1]!;
  const writer = openShardStore({ memoryDir: f.home, user: true, deferPromotions: true });
  try { writer.note(note("a later shared fact for the user overlay", project, "shared")); } finally { writer.close(); }
  const mcp = createMemoryMcp({ cwd: f.root, base: f.home, project });
  try {
    const held = acquireMutation(join(f.home, "user"), f.home); if (!held) throw Error("fixture user lock unavailable");
    let during: Awaited<ReturnType<typeof timedSearch>>;
    try { during = await timedSearch(mcp, "later shared fact"); } finally { held(); }
    expect(during.ok).toBe(true);
    expect(JSON.stringify(during.value)).toContain("a later shared fact for the user overlay");
  } finally { mcp.close(); }
}, 120_000);

test("#866 a real placement sync holds the import fence across the import, refusing unfenced reads, and releases it after", async () => {
  const f = await inventoryFixture(2), project = f.projects[1]!, remote = bareRemote();
  const projectStore = openShardStore({ memoryDir: f.home, project, deferPromotions: true });
  const seen: Record<string, { held: boolean; read: string }> = {};
  const probe = (at: string) => {
    let read = "served";
    try { projectStore.beginRecallRead({ fenced: false })(); } catch (error) { read = error instanceof RecallBusyError ? "busy" : String(error); }
    seen[at] = { held: importFenceHeld(f.home), read };
  };
  try {
    const result = await syncPlacementMemory(f.entry(), f.opts(remote), async at => { if (at === "acknowledged" || at === "imported" || at === "before-receipt") probe(at); });
    expect(result.ok).toBe(true);
    expect(seen).toEqual({
      acknowledged: { held: false, read: "served" },
      imported: { held: true, read: "busy" },
      "before-receipt": { held: false, read: "served" },
    });
    expect(() => projectStore.beginRecallRead({ fenced: false })()).not.toThrow();
  } finally { projectStore.close(); }
}, 180_000);

/**
 * Replays one writer call line by line in this home: segments go back to their pre-call bytes and the derived index files
 * to their pre-call copies (same inodes), then each appended line returns in turn, in both file orders, with an unfenced
 * read after every line. Each state must read cleanly, show no id twice and show only ids visible before or after.
 */
async function prefixSafety(label: string, setup: (store: ReturnType<typeof openShardStore>, project: string) => string[], write: (store: ReturnType<typeof openShardStore>, ids: string[], project: string) => void, writeOptions: { screen?: () => "promote" } = {}) {
  const f = await inventoryFixture(2), project = f.projects[1]!;
  const files = (match: (name: string) => boolean) => {
    const out = new Map<string, Buffer>();
    const walk = (dir: string) => { for (const name of readdirSync(dir)) { const file = join(dir, name), stat = lstatSync(file); if (stat.isDirectory() && name !== "objects.git") walk(file); else if (stat.isFile() && match(name)) out.set(file, readFileSync(file)); } };
    walk(f.home); return out;
  };
  const isSegment = (name: string) => name.endsWith(".jsonl"), isIndex = (name: string) => /^index.*\.db(-wal|-shm|-journal)?$/.test(name);
  const visible = () => {
    const store = openShardStore({ memoryDir: f.home, project, deferPromotions: true });
    try { store.beginRecallRead({ fenced: false })(); return store.list({ limit: 10_000 } as never).map(view => view.id); } finally { store.close(); }
  };
  let ids: string[];
  { const store = openShardStore({ memoryDir: f.home, project, deferPromotions: true }); try { ids = setup(store, project); } finally { store.close(); } }
  const beforeIds = visible(), before = files(isSegment), indexes = files(isIndex);
  { const store = openShardStore({ memoryDir: f.home, project, deferPromotions: true, ...writeOptions } as never); try { write(store, ids, project); } finally { store.close(); } }
  const afterIds = visible(), after = files(isSegment);
  const appended = [...after].filter(([file, bytes]) => !bytes.equals(before.get(file) ?? Buffer.alloc(0))).map(([file, bytes]) => {
    const prior = before.get(file) ?? Buffer.alloc(0); expect(bytes.subarray(0, prior.length).equals(prior)).toBe(true);
    return { file, prior, lines: bytes.subarray(prior.length).toString("utf8").split("\n").filter(Boolean) };
  });
  const total = appended.reduce((sum, file) => sum + file.lines.length, 0), allowed = new Set([...beforeIds, ...afterIds]);
  expect(total).toBeGreaterThan(0);
  let states = 0;
  for (const order of [appended, [...appended].reverse()]) {
    for (const file of appended) writeFileSync(file.file, file.prior);
    for (const [file, bytes] of indexes) writeFileSync(file, bytes);
    for (const file of order) for (const line of file.lines) {
      appendFileSync(file.file, line + "\n");
      const seen = visible(); states++;
      expect(new Set(seen).size).toBe(seen.length);
      for (const id of seen) expect(allowed.has(id)).toBe(true);
    }
    expect(new Set(visible())).toEqual(new Set(afterIds));
  }
  console.log(`#866 prefix safety ${label}: ${total} appended line(s) in ${appended.length} file(s), ${states} prefix state(s) read cleanly`);
}

test("#866 prefix safety: promotion", async () => {
  await prefixSafety("promotion", (store, project) => [store.note({ ...note("short fact to promote", project), tier: "short" })], (store, [id], project) => { expect(store.promote(id!, "person", project)).toBeString(); });
}, 180_000);
test("#866 prefix safety: supersede", async () => {
  await prefixSafety("supersede", (store, project) => [store.note(note("old fact", project)), store.note(note("new fact", project))], (store, [a, b], project) => { expect(store.supersede(a!, b!, "person", project)).toBe(true); });
}, 180_000);
test("#866 prefix safety: settle releasing several promotions", async () => {
  await prefixSafety("settle", (store, project) => [1, 2, 3].map(n => store.note({ ...note(`settled decision ${n}`, project), kind: "decision", tier: "short", task: `${project}#7` } as never)), (store, _ids, project) => { store.settle(`${project}#7`, "person"); });
}, 180_000);
test("#866 prefix safety: durable prune of an expired short note", async () => {
  await prefixSafety("prune op", (store, project) => [store.note({ ...note("short fact that expires", project), tier: "short", expires: new Date(Date.now() + 300).toISOString() })], (store, [id], project) => {
    Bun.sleepSync(500);
    const auth = { project, actor: "person" as const, authorize: () => true }, plan = planPrune(store.prunePort(), { cutoff: new Date().toISOString(), targets: [id!] }, auth);
    expect(plan.rows).toHaveLength(1); applyPrune(store.prunePort(), plan, auth);
  });
}, 180_000);
test("#866 prefix safety: accepting a shared note into the user overlay", async () => {
  await prefixSafety("overlay acceptance", () => [], store => { expect(store.withAcceptedNote(note("accepted shared fact", "", "shared"), append => append())).toBeString(); }, { screen: () => "promote" });
}, 180_000);

test("#866 CLI search, person and agent-marked, is served while the user batch is held", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "amem-866-cli-")), project = memoryProjectKey(cwd), saved = process.env.AMEM_HOME;
  const f = await inventoryFixture(2, ["example.test/placement/inventory-other", project]);
  process.env.AMEM_HOME = f.home;
  try {
    const search = async (env: Record<string, string>) => {
      const started = performance.now(), out = await runCli(["search", "inventory note", "--json"], { cwd, env, stdinTTY: true });
      return { ms: performance.now() - started, out };
    };
    const before = await search({});
    const held = acquireMutation(join(f.home, "user"), f.home); if (!held) throw Error("fixture user lock unavailable");
    let person: Awaited<ReturnType<typeof search>>, agent: Awaited<ReturnType<typeof search>>;
    try { person = await search({}); agent = await search({ AGENTHUB_PEER_ID: "fixture" }); } finally { held(); }
    console.log(`#866 CLI search wait while the user batch is held: person ${Math.round(person.ms)} ms, agent ${Math.round(agent.ms)} ms`);
    expect(person.ms).toBeLessThan(BOUNDED_WAIT_LIMIT_MS); expect(agent.ms).toBeLessThan(BOUNDED_WAIT_LIMIT_MS);
    expect(person.out).toBe(before.out);
    expect(person.out).toContain(`inventory note for ${project}`); expect(agent.out).toContain(`inventory note for ${project}`);
  } finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; rmSync(cwd, { recursive: true, force: true }); }
}, 180_000);

test("#866 an unsharded generation home keeps the store fence: a held sync merge gives read_busy within the budget", async () => {
  const root = mkdtempSync(join(tmpdir(), "amem-866-gen-")), base = join(root, "memory");
  try {
    new MemoryStore({ memoryDir: base, deferPromotions: true }).close();
    await migrate({ memoryDir: base, generation: "c".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
    const store = new MemoryStore({ memoryDir: base, deferPromotions: true });
    try {
      store.note(note("generation home fact", "gen-project"));
      expect(() => store.beginRecallRead({ fenced: false })()).not.toThrow();
      const held = acquireMutation(store.dir, base); if (!held) throw Error("fixture generation lock unavailable");
      const started = performance.now();
      try { expect(() => store.beginRecallRead({ fenced: false })).toThrow(RecallBusyError); } finally { held(); }
      expect(performance.now() - started).toBeLessThan(BOUNDED_WAIT_LIMIT_MS);
      expect(() => store.beginRecallRead({ fenced: false })()).not.toThrow();
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 120_000);

test("#866 an index lock during unfenced preparation is read_busy within the budget, for search and the intent snapshot", async () => {
  const f = await inventoryFixture(2), project = f.projects[1]!;
  const reader = openShardStore({ memoryDir: f.home, project, deferPromotions: true });
  try {
    expect(() => reader.beginRecallRead({ fenced: false })()).not.toThrow();
    const writer = openShardStore({ memoryDir: f.home, project, deferPromotions: true });
    try { writer.note(note("a row another writer added", project)); } finally { writer.close(); }
    const index = new Database((reader as unknown as { db: Database }).db.filename);
    index.run("BEGIN IMMEDIATE");
    try {
      for (const read of [() => reader.beginRecallRead({ fenced: false }), () => reader.intentSnapshot(project)]) {
        const started = performance.now();
        expect(read).toThrow(RecallBusyError);
        expect(performance.now() - started).toBeLessThan(BOUNDED_WAIT_LIMIT_MS);
      }
    } finally { index.run("ROLLBACK"); index.close(); }
    expect(() => reader.beginRecallRead({ fenced: false })()).not.toThrow();
  } finally { reader.close(); }
}, 120_000);

test("#866 a held import fence shows the read_busy message through the MCP tool and a marked CLI read", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "amem-866-busy-")), project = memoryProjectKey(cwd), saved = process.env.AMEM_HOME;
  const f = await inventoryFixture(2, ["example.test/placement/inventory-other", project]);
  mkdirSync(join(f.home, "shard-sync-placement"), { recursive: true, mode: 0o700 });
  process.env.AMEM_HOME = f.home;
  const mcp = createMemoryMcp({ cwd, base: f.home, project });
  try {
    const release = acquireImportFence(join(f.home, "shard-sync-placement"))!;
    let tool: unknown, cli: string;
    try {
      tool = await (mcp.tools.amem_search({ query: "inventory note", limit: 1 }) as Promise<unknown>).catch((error: Error) => ({ thrown: error.message }));
      cli = await runCli(["search", "inventory note", "--json"], { cwd, env: { AGENTHUB_PEER_ID: "fixture" }, stdinTTY: true }).catch((error: Error) => error.message);
    } finally { release(); }
    expect(JSON.stringify(tool)).toContain("[cause: read_busy]");
    expect(JSON.stringify(tool)).not.toContain("inventory note for");
    expect(cli).toContain("[cause: read_busy]");
    expect(cli).not.toContain("inventory note for");
  } finally { mcp.close(); if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; rmSync(cwd, { recursive: true, force: true }); }
}, 180_000);

test("#866 a second writer committing before the closing check gives read_busy, and the next read succeeds; a marked review list shows read_busy", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "amem-866-close-")), project = memoryProjectKey(cwd), saved = process.env.AMEM_HOME;
  const f = await inventoryFixture(2, ["example.test/placement/inventory-other", project]);
  process.env.AMEM_HOME = f.home;
  const reader = openShardStore({ memoryDir: f.home, project, deferPromotions: true });
  try {
    const close = reader.beginRecallRead({ fenced: false });
    const writer = openShardStore({ memoryDir: f.home, project, deferPromotions: true });
    try { writer.note(note("a shared note from a second writer", project, "shared")); } finally { writer.close(); }
    expect(close).toThrow(RecallBusyError);
    expect(() => reader.beginRecallRead({ fenced: false })()).not.toThrow();
    // Caller-visible text: a marked review list, whose read is masked otherwise, shows the fixed read_busy message.
    { const sidecar = new CandidateStore({ memoryDir: f.home }); try { sidecar.put({ project, kind: "memory", text: "a pending candidate fact" }, "public"); } finally { sidecar.close(); } }
    const release = acquireImportFence((mkdirSync(join(f.home, "shard-sync-placement"), { recursive: true, mode: 0o700 }), join(f.home, "shard-sync-placement")))!;
    let review: string;
    try { review = await runCli(["review", "list", "--json"], { cwd, env: { AGENTHUB_PEER_ID: "fixture" }, stdinTTY: true }).catch((error: Error) => error.message); } finally { release(); }
    expect(review).toContain("[cause: read_busy]");
  } finally { reader.close(); if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; rmSync(cwd, { recursive: true, force: true }); }
}, 180_000);
