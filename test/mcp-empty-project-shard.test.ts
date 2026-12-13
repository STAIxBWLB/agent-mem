import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { openCaptureStoreIfPresent } from "../src/memory/capture-open.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { appendAlias, SHARD_SCHEMA, shardDir } from "../src/memory/shard.ts";
import { machineId, MemoryStore, openExistingShardStore, openShardStore } from "../src/memory/store.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { WorkListStore } from "../src/memory/work-lists.ts";
import { processSignature } from "../src/memory/platform.ts";
import { sessionStartBrief } from "../src/session-brief.ts";
import { prepareWorkBriefCache } from "../src/work-brief-preparation.ts";
import { readWorkBrief } from "../src/brief-work.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "amem-empty-project-shard-")); roots.push(root);
  const base = join(root, "memory"), project = memoryProjectKey(root);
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

test("S1 real amem mcp initialize does not create an absent project shard", async () => {
  const f = await fixture();
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../bin/amem.js"), "mcp"], {
    cwd: f.root, env: { ...process.env, HOME: f.root, AMEM_HOME: f.base }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "empty-shard", version: "1" } } }) + "\n");
  child.stdin.end();
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exit).toBe(0); expect(stderr).toBe("");
  expect(JSON.parse(stdout.trim())).toMatchObject({ id: 1, result: { serverInfo: { name: "amem" } } });
  expect(existsSync(f.shard)).toBe(false);
});

test("S1 CLI search, list and graph reads do not materialize a new project realm", async () => {
  const f = await fixture(), bin = join(import.meta.dir, "../bin/amem.js"), env: Record<string, string | undefined> = { ...process.env, HOME: f.root, AMEM_HOME: f.base };
  delete env.AGENTHUB_PEER_ID;
  const search = Bun.spawnSync([process.execPath, bin, "search", "not present"], { cwd: f.root, env, stdout: "pipe", stderr: "pipe" });
  expect(search.exitCode).toBe(0); expect(Buffer.from(search.stderr).toString()).toBe("");
  expect(Buffer.from(search.stdout).toString()).toContain("No entries.");
  expect(existsSync(f.shard)).toBe(false);

  const list = Bun.spawnSync([process.execPath, bin, "list", "--json"], { cwd: f.root, env, stdout: "pipe", stderr: "pipe" });
  expect(list.exitCode).toBe(0); expect(Buffer.from(list.stderr).toString()).toBe("");
  expect(JSON.parse(Buffer.from(list.stdout).toString())).toEqual([]);
  expect(existsSync(f.shard)).toBe(false);

  const graph = Bun.spawnSync([process.execPath, bin, "graph", "a".repeat(32), "--json"], { cwd: f.root, env, stdout: "pipe", stderr: "pipe" });
  expect(graph.exitCode).toBe(1);
  expect(Buffer.from(graph.stdout).toString() + Buffer.from(graph.stderr).toString()).toContain("no memory entry");
  expect(existsSync(f.shard)).toBe(false);
});

test("S1 reads existing alias curated rows without creating the canonical shard", async () => {
  const f = await fixture(), alias = "local:historic-alias";
  const writer = openShardStore({ memoryDir: f.base, project: alias });
  const note = writer.note({ op: "note", project: alias, scope: "project", tier: "long", kind: "decision", peer: "person", source: "person", text: "historic alias curated marker", about: [] });
  writer.close();
  appendAlias(f.base, { alias, key: f.project, actor: "person", machine: "fixture" });
  expect(existsSync(f.shard)).toBe(false);

  const mcp = createMemoryMcp({ cwd: f.root, base: f.base, project: f.project });
  try {
    const search = await mcp.tools.amem_search({ query: "historic alias curated" }) as { hits: { view?: { id: string } }[] };
    expect(search.hits.some(hit => hit.view?.id === note)).toBe(true);
    expect(await mcp.tools.amem_show({ id: note })).toMatchObject({ id: note, text: "historic alias curated marker", project: f.project });
    expect(await mcp.tools.amem_timeline({ id: note })).toContainEqual(expect.objectContaining({ id: note }));
  } finally { mcp.close(); }

  const brief = await sessionStartBrief({ cwd: f.root, base: f.base, project: f.project });
  expect(brief.context).toContain("historic alias curated marker");
  expect(existsSync(f.shard)).toBe(false);
});

test("S1 refuses a curated shard with rows after its generation marker is removed", async () => {
  const f = await fixture(), writer = openShardStore({ memoryDir: f.base, project: f.project });
  writer.note({ op: "note", project: f.project, scope: "project", tier: "long", kind: "decision", peer: "person", source: "person", text: "damaged curated marker", about: [] });
  writer.close();
  rmSync(join(f.shard, "generation.json"));
  expect(() => openExistingShardStore({ memoryDir: f.base, project: f.project })).toThrow("curated shard data exists without generation metadata; run amem doctor --json");
});

test("S1 refuses capture data with an invalid project descriptor or machine identity", async () => {
  const first = await fixture(), capture = new CaptureStore({ memoryDir: first.base, project: first.project });
  capture.close();
  writeFileSync(join(first.shard, "project.json"), "invalid descriptor");
  expect(() => openCaptureStoreIfPresent({ memoryDir: first.base, project: first.project })).toThrow("holds no valid shard descriptor; restore a valid project.json before retrying");

  const second = await fixture(), capture2 = new CaptureStore({ memoryDir: second.base, project: second.project });
  capture2.close();
  writeFileSync(join(second.base, "machine.json"), JSON.stringify({ id: "bad" }));
  expect(() => openCaptureStoreIfPresent({ memoryDir: second.base, project: second.project })).toThrow("capture machine identity unavailable; run amem doctor --json");

  const identityMismatch = await fixture(), captureMismatch = new CaptureStore({ memoryDir: identityMismatch.base, project: identityMismatch.project });
  captureMismatch.close();
  writeFileSync(join(identityMismatch.shard, "project.json"), JSON.stringify({ schema: SHARD_SCHEMA, key: "other/project", local: false }));
  expect(() => openCaptureStoreIfPresent({ memoryDir: identityMismatch.base, project: identityMismatch.project })).toThrow("capture project identity mismatch; restore a project.json for the resolved project key and retry");

  const nullIdentity = await fixture(), capture3 = new CaptureStore({ memoryDir: nullIdentity.base, project: nullIdentity.project });
  capture3.close(); writeFileSync(join(nullIdentity.base, "machine.json"), "null");
  expect(() => openCaptureStoreIfPresent({ memoryDir: nullIdentity.base, project: nullIdentity.project })).toThrow("capture machine identity unavailable; run amem doctor --json");

  const badMachineDir = await fixture(), capture4 = new CaptureStore({ memoryDir: badMachineDir.base, project: badMachineDir.project });
  capture4.close(); rmSync(join(badMachineDir.shard, "machine"), { recursive: true, force: true });
  rmSync(join(badMachineDir.base, "machine.json")); writeFileSync(join(badMachineDir.shard, "machine"), "not a directory");
  expect(() => openCaptureStoreIfPresent({ memoryDir: badMachineDir.base, project: badMachineDir.project })).toThrow("capture machine directory unavailable; restore a regular machine directory");

  const badDb = await fixture(), capture5 = new CaptureStore({ memoryDir: badDb.base, project: badDb.project }), database = join(capture5.dir, "capture.db");
  capture5.close(); rmSync(database); mkdirSync(database);
  expect(() => openCaptureStoreIfPresent({ memoryDir: badDb.base, project: badDb.project })).toThrow("capture database unavailable; run amem doctor --json");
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
  await prepareWorkBriefCache(f.base, f.project, f.root);
  expect(existsSync(f.shard)).toBe(false);
  expect(readWorkBrief({ base: f.base, project: alias, machine: machineId(f.base).id })?.rows[0]?.source.items[0]?.task).toBe("aliased work");
  const mcp = createMemoryMcp({ cwd: f.root, base: f.base, project: f.project });
  try {
    expect(await mcp.tools.amem_work_state_read({})).toMatchObject([{ list: "queue", items: [{ task: "aliased work" }] }]);
    expect(existsSync(f.shard)).toBe(false);
  } finally { mcp.close(); }
  const brief = await sessionStartBrief({ cwd: f.root, base: f.base, project: f.project,
    nativeSession: { signature: processSignature(process.pid)! }, timeRemaining: () => 2000 });
  expect(brief.context).toContain("aliased work");
});

test("S1 concurrent first work writes from two processes both survive", async () => {
  const f = await fixture(), source = join(import.meta.dir, "../src/memory/work-lists.ts");
  const child = (task: string) => {
    const script = `import { WorkListStore } from ${JSON.stringify(source)}; const s = new WorkListStore({base:${JSON.stringify(f.base)},project:${JSON.stringify(f.project)},policy:()=>true}); await s.write("queue",{task:${JSON.stringify(task)},status:"todo"}); s.close();`;
    return Bun.spawn([process.execPath, "-e", script], { cwd: f.root, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  };
  const a = child("first process"), b = child("second process");
  const [codes, errors] = await Promise.all([Promise.all([a.exited, b.exited]), Promise.all([new Response(a.stderr).text(), new Response(b.stderr).text()])]);
  expect(errors).toEqual(["", ""]);
  expect(codes).toEqual([0, 0]);
  const reader = new WorkListStore({ base: f.base, project: f.project, policy: () => true });
  try { expect(await reader.read("queue", true)).toMatchObject([{ list: "queue", items: [{ task: "first process" }, { task: "second process" }] }]); }
  finally { reader.close(); }
});
