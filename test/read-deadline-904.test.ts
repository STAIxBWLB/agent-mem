import { afterEach, expect, spyOn, test } from "bun:test";
import type { SessionContext } from "@staix/mcp-stdio";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { mcpSessionOptions } from "../src/mcp-session.ts";
import { readDeadline, withReadDeadline, withReadWait } from "../src/memory/read-deadline.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { indexFileName } from "../src/memory/index-file.ts";
import { shardDir, userShardDir } from "../src/memory/shard.ts";
import { closeInventoryFixtures, inventoryFixture } from "./fakes/sync-placement-inventory.ts";
import { boundedBusy, consecutive, hold, legacy } from "./fakes/read-deadline-904.ts";

const saved = process.env.AMEM_HOME;
afterEach(() => {
  closeInventoryFixtures();
  if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved;
});
for (const marked of [false, true]) test("#904.5 admission and unsharded preparation share a budget, marked=" + marked, async () => {
  const h = legacy();
  try {
    await consecutive(join(h.home, "reader-admission.db"), join(h.home, "mutation-lock.db"), () =>
      runCli(["search", "inventory", "--json"], { cwd: h.cwd, env: marked ? { CLAUDECODE: "1" } : {} }));
  } finally { h.close(); }
}, 15_000);

test("#904 fenced history and as-of recall keep their own waits", async () => {
  const h = legacy(), recall = MemoryStore.prototype.recallState, seen: (number | undefined)[] = [];
  const spy = spyOn(MemoryStore.prototype, "recallState").mockImplementation(function (this: MemoryStore, ...args) {
    seen.push(readDeadline());
    return recall.apply(this, args);
  });
  try {
    for (const command of [["search", "inventory"], ["list"], ["show", h.noteId]]) {
      for (const flags of [["--history"], ["--as-of", new Date().toISOString()]]) {
        expect(await runCli([...command, ...flags, "--json"], { cwd: h.cwd, env: {} })).toContain("inventory");
      }
    }
    expect(seen).toEqual(Array(6).fill(undefined));
  } finally { spy.mockRestore(); h.close(); }
}, 15_000);

test("#904.5 marked goal show checks and displays from one open", async () => {
  const h = legacy(), closed = spyOn(MemoryStore.prototype, "close");
  try {
    expect(await runCli(["goal", "show", h.goal, "--json"], { cwd: h.cwd, env: { CLAUDECODE: "1" } })).toContain("public goal");
    expect(closed).toHaveBeenCalledTimes(1);
  } finally { closed.mockRestore(); h.close(); }
});

test("#904.5 a lazy shared MCP open and first read have one deadline, the next call gets its own", async () => {
  const h = legacy();
  const shared = mcpSessionOptions({ version: "test", skills: false, preload: async () => {} });
  const context: SessionContext = { sessionId: "deadline", cwd: h.cwd, env: { AMEM_HOME: h.home } };
  const search = () => shared.tools.amem_search!({ query: "inventory" }, context);
  try {
    const first = await consecutive(join(h.home, "reader-admission.db"), join(h.home, "mutation-lock.db"), search);
    const release = hold(join(h.home, "mutation-lock.db"));
    try { expect(await boundedBusy(search)).toBeGreaterThan(first); } finally { release(); }
    expect(JSON.stringify(await search())).toContain("inventory");
  } finally { await shared.close?.(); h.close(); }
}, 15_000);

test("#904.5 cross-project preparation inherits the shard open's deadline", async () => {
  const f = await inventoryFixture(1), project = f.projects[0]!;
  process.env.AMEM_HOME = f.home;
  const begin = MemoryStore.prototype.beginRecallRead;
  let release: (() => void) | undefined;
  const spy = spyOn(MemoryStore.prototype, "beginRecallRead").mockImplementation(function (this: MemoryStore, options) {
    if (!release) {
      Bun.sleepSync(300);
      release = hold(join(shardDir(f.home, project), indexFileName(true)));
    }
    return begin.call(this, options);
  });
  try {
    for (const argv of [["search", "inventory", "--all-projects"], ["vault-candidates", "--project", project]]) {
      await boundedBusy(() => runCli(argv, { cwd: f.root, env: {} }));
      expect(release).toBeDefined();
      release?.(); release = undefined;
    }
  } finally { spy.mockRestore(); release?.(); }
}, 60_000);

test("#904.5 overlapping reads keep separate deadlines and restore the connection before awaiting", async () => {
  const db = new Database(":memory:");
  const timeout = () => (db.query("PRAGMA busy_timeout").get() as { timeout: number }).timeout;
  db.run("PRAGMA busy_timeout = 3000");
  try {
    const check = (until: number) => withReadDeadline(async () => {
      expect(readDeadline()).toBe(until);
      expect(() => withReadWait(db, () => {
        expect(timeout()).toBeLessThanOrEqual(500);
        throw new Error("interrupted");
      })).toThrow("interrupted");
      await Bun.sleep(5);
      expect(timeout()).toBe(3000);
      expect(withReadDeadline(() => readDeadline())).toBe(until);
    }, until);
    await Promise.all([check(0), check(performance.now() + 500)]);
    expect(readDeadline()).toBeUndefined();
    expect(timeout()).toBe(3000);
  } finally { db.close(); }
});

test("#904.9 consecutive project and overlay refresh locks charge one MCP call", async () => {
  const f = await inventoryFixture(1), project = f.projects[0]!;
  process.env.AMEM_HOME = f.home;
  const mcp = createMemoryMcp({ cwd: f.root, base: f.home, project });
  const search = () => mcp.tools.amem_search({ query: "inventory" });
  try {
    await consecutive(join(shardDir(f.home, project), indexFileName(true)), join(userShardDir(f.home), indexFileName(true)), search);
    expect(JSON.stringify(await search())).toContain("inventory");
  } finally { mcp.close(); }
}, 60_000);

test("#904.10 a lock after preparation while awaiting query policy cannot restore a writer wait", async () => {
  const f = await inventoryFixture(1), project = f.projects[0]!;
  process.env.AMEM_HOME = f.home;
  let release: (() => void) | undefined;
  const mcp = createMemoryMcp({ cwd: f.root, base: f.home, project, policy: { host: { screen: async value => {
    if (!release && (value as { query?: unknown })?.query === "inventory") {
      await Bun.sleep(200);
      release = hold(join(shardDir(f.home, project), indexFileName(true)));
    }
    return true;
  } } } });
  try {
    await boundedBusy(() => mcp.tools.amem_search({ query: "inventory", includeCapture: false }));
    expect(release).toBeDefined();
  } finally { release?.(); mcp.close(); }
}, 60_000);
