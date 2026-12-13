import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { appendAlias, shardDir } from "../src/memory/shard.ts";
import { MemoryStore, openExistingShardStore } from "../src/memory/store.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { WorkListStore } from "../src/memory/work-lists.ts";
import { processSignature } from "../src/memory/platform.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "amem-empty-project-shard-")); roots.push(root);
  const base = join(root, "memory"), project = "github.com/fixture/empty-project";
  const legacy = new MemoryStore({ memoryDir: base }); legacy.close();
  await migrateShards({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
  return { root, base, project, shard: shardDir(base, project) };
}

test("S1 opening and reading an absent sharded project creates no project directory, including SessionStart", async () => {
  const f = await fixture();
  expect(openExistingShardStore({ memoryDir: f.base, project: f.project })).toBeUndefined();
  expect(existsSync(f.shard)).toBe(false);
  const mcp = createMemoryMcp({ cwd: f.root, base: f.base, project: f.project });
  try {
    expect(existsSync(f.shard)).toBe(false);
    const search = await mcp.tools.amem_search({ query: "missing" });
    expect(search).toMatchObject({ hits: [] });
    mcp.onEmitted("amem_search", "empty-read", search);
    expect(await mcp.tools.amem_show({ id: "00000000000000000000000000000000" })).toBeNull();
    expect(await mcp.tools.amem_timeline({})).toEqual([]);
    expect(await mcp.tools.amem_work_state_read({})).toEqual([]);
    expect(await mcp.tools.amem_brief({ intent: "missing project" })).toMatchObject({ brief: "", state: "known" });
    expect(existsSync(f.shard)).toBe(false);
  } finally { mcp.close(); }
  const { sessionStartBrief } = await import("../src/session-brief.ts");
  await sessionStartBrief({ cwd: f.root, base: f.base, project: f.project, nativeSession: { signature: processSignature(process.pid)! }, timeRemaining: () => 2000 });
  expect(existsSync(f.shard)).toBe(false);
});

test("S1 a later work write in this MCP process is visible, while an external first write is discovered on the next read", async () => {
  const f = await fixture(), mcp = createMemoryMcp({ cwd: f.root, base: f.base, project: f.project });
  try {
    expect(await mcp.tools.amem_work_state_read({})).toEqual([]);
    expect(existsSync(f.shard)).toBe(false);
    await mcp.tools.amem_work_state_write({ list: "queue", fields: { task: "same process", status: "todo" } });
    expect(await mcp.tools.amem_work_state_read({})).toMatchObject([{ list: "queue", items: [{ task: "same process" }] }]);
  } finally { mcp.close(); }

  const next = await fixture(), reader = createMemoryMcp({ cwd: next.root, base: next.base, project: next.project });
  try {
    expect(await reader.tools.amem_work_state_read({})).toEqual([]);
    const source = join(import.meta.dir, "../src/memory/work-lists.ts");
    const script = `import { WorkListStore } from ${JSON.stringify(source)}; const s = new WorkListStore({base:${JSON.stringify(next.base)},project:${JSON.stringify(next.project)},policy:()=>true}); await s.write("queue",{task:"external process",status:"todo"}); s.close();`;
    const child = Bun.spawn([process.execPath, "-e", script], { cwd: next.root, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stderr).text()).toBe("");
    expect(await reader.tools.amem_work_state_read({})).toMatchObject([{ list: "queue", items: [{ task: "external process" }] }]);
  } finally { reader.close(); }
});

test("S1 aliased work logs remain readable when the canonical project's folder is absent", async () => {
  const f = await fixture(), alias = "github.com/fixture/old-project";
  const writer = new WorkListStore({ base: f.base, project: alias, policy: () => true });
  try { await writer.write("queue", { task: "aliased work", status: "todo" }); } finally { writer.close(); }
  appendAlias(f.base, { alias, key: f.project, actor: "person", machine: "fixture" });
  expect(existsSync(f.shard)).toBe(false);
  const mcp = createMemoryMcp({ cwd: f.root, base: f.base, project: f.project });
  try {
    expect(await mcp.tools.amem_work_state_read({})).toMatchObject([{ list: "queue", items: [{ task: "aliased work" }] }]);
    expect(existsSync(f.shard)).toBe(false);
  } finally { mcp.close(); }
});

test("S1 concurrent first work writes from two processes both survive", async () => {
  const f = await fixture(), source = join(import.meta.dir, "../src/memory/work-lists.ts");
  const child = (task: string) => {
    const script = `import { WorkListStore } from ${JSON.stringify(source)}; const s = new WorkListStore({base:${JSON.stringify(f.base)},project:${JSON.stringify(f.project)},policy:()=>true}); await s.write("queue",{task:${JSON.stringify(task)},status:"todo"}); s.close();`;
    return Bun.spawn([process.execPath, "-e", script], { cwd: f.root, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  };
  const a = child("first process"), b = child("second process");
  expect(await Promise.all([a.exited, b.exited])).toEqual([0, 0]);
  expect(await Promise.all([new Response(a.stderr).text(), new Response(b.stderr).text()])).toEqual(["", ""]);
  const reader = new WorkListStore({ base: f.base, project: f.project, policy: () => true });
  try { expect(await reader.read("queue", true)).toMatchObject([{ list: "queue", items: [{ task: "first process" }, { task: "second process" }] }]); }
  finally { reader.close(); }
});
