import { afterEach, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { fstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MCP_RESULT_BYTES } from "../src/mcp-bounds.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { readMemoryUse } from "../src/memory/use-telemetry.ts";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { CandidateStore } from "../src/memory/candidates.ts";
import { CaptureStore, type CaptureSearchWindow } from "../src/memory/capture.ts";
import { ScreenedSearchIndex, setFts5AvailableForTest } from "../src/memory/search-fts.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "mcp-memory-")); roots.push(root);
  const base = join(root, "memory"), project = "project-a", store = new MemoryStore({ home: root, deferPromotions: true });
  const note = (text: string, p = project, about = ["path:public.ts"]) => store.note({ op: "note", project: p, scope: "project", tier: "long", kind: "decision", peer: "person", text, about, source: "person" });
  return { root, base, project, store, note };
}

test("#646: stdio search returns only a byte-bounded prefix and observes only emitted hits", async () => {
  const f = fixture(), project = memoryProjectKey(f.root);
  for (let i = 0; i < 100; i++) f.note(`rankneedle ${i} ${"가".repeat(3000)} ${'"'.repeat(400)}`, project, []);
  f.store.close();
  const request = { query: "rankneedle", limit: 100, ungrouped: true };
  const direct = createMemoryMcp({ cwd: f.root, base: f.base, project });
  type Search = { engine: string; hits: { view: { id: string }; score: number }[]; truncated?: true; hint?: string };
  let full: Search;
  try { full = await direct.tools.amem_search(request) as Search; } finally { direct.close(); }
  expect(full.hits).toHaveLength(100);
  expect(Buffer.byteLength(JSON.stringify(full))).toBeGreaterThan(MCP_RESULT_BYTES);
  const input = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {} } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "amem_search", arguments: request } },
  ].map(frame => JSON.stringify(frame)).join("\n") + "\n";
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: f.root, AMEM_HOME: f.base };
  delete env.CODEX_THREAD_ID;
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.AGENTHUB_PEER_ID;
  delete env.PI_SESSION_ID;
  let emitted: Search | undefined;
  for (const marker of [undefined, "fixture"]) {
    const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "../bin/amem.js"), "mcp"], {
      cwd: f.root, env: { ...env, CODEX_THREAD_ID: marker }, stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe", timeout: 15_000,
    });
    expect(child.stderr.toString()).toBe("");
    expect(child.exitCode).toBe(0);
    const reply = JSON.parse(child.stdout.toString().trim().split("\n")[1]!);
    expect(reply.result.isError).toBeUndefined();
    const payload = reply.result.content[0].text as string;
    expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(MCP_RESULT_BYTES);
    const result = JSON.parse(payload) as Search;
    expect(result.truncated).toBe(true);
    expect(result.hint).toContain("Narrow the query");
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.map(hit => hit.view)).toEqual(full.hits.slice(0, result.hits.length).map(hit => hit.view));
    const next = { ...result, hits: full.hits.slice(0, result.hits.length + 1) };
    expect(Buffer.byteLength(JSON.stringify(next))).toBeGreaterThan(MCP_RESULT_BYTES);
    if (emitted) expect(result.hits.map(hit => hit.view)).toEqual(emitted.hits.map(hit => hit.view));
    emitted = result;
  }
  const sidecar = new CandidateStore({ home: f.root });
  try {
    const visibleIds = new Set(emitted!.hits.map(hit => hit.view.id));
    for (const { view } of full.hits) {
      expect(readMemoryUse(sidecar, project, view.id).records).toBe(visibleIds.has(view.id) ? 2 : 0);
    }
  } finally { sidecar.close(); }
}, 45_000);

test("#583: compound candidates reach the screened ranker and withheld rows never appear", async () => {
  const f = fixture();
  const visible = f.note("도서 관리 시스템 사용 안내");
  f.note("도서 관리 시스템 내부 정보", f.project, ["path:hidden.ts"]);
  f.note("도서 관리 시스템 외부 프로젝트", "project-b");
  f.store.close();
  const mcp = createMemoryMcp({ cwd: f.root, base: f.base, project: f.project, policy: { denyPaths: ["hidden.ts"] } });
  try {
    const result = await mcp.tools.amem_search({ query: "도서관리시스템", includeCapture: false }) as { hits: { view: { id: string } }[] };
    expect(result.hits.map(hit => hit.view.id)).toEqual([visible]);
  } finally { mcp.close(); }
});

test("exactVersion is opt-in, screens full rows and keeps fallback and natural language order", async () => {
  const f = fixture();
  f.note("0 68 1");
  f.note("release 0.68.10");
  f.note("단기 메모리 검색");
  f.note("0.68.1", f.project, ["path:hidden.ts"]);
  f.store.close();
  const capture = new CaptureStore({ home: f.root, project: f.project });
  try {
    capture.append({ project: f.project, agent: "test", event: "Record", excerpt: "amem: decision | - | version 0.68.10", session: "a".repeat(16) });
    capture.append({ project: f.project, agent: "test", event: "Recap", excerpt: "published 0.68.1 " + "context ".repeat(40), session: "a".repeat(16) });
  } finally { capture.close(); }
  const mcp = createMemoryMcp({ cwd: f.root, base: f.base, project: f.project, policy: { denyPaths: ["hidden.ts"] } });
  try {
    const { MCP_TOOLS } = await import("../src/mcp.ts");
    expect(MCP_TOOLS.find(tool => tool.name === "amem_search")!.inputSchema.properties.exactVersion).toEqual({ type: "boolean" });
    const search = async (query: string, extra = {}) => {
      const result = await mcp.tools.amem_search({ query, ...extra }) as { hits: { source: string; capture?: { id: number }; view?: { id: string } }[] };
      return result.hits.map(hit => hit.capture?.id ?? hit.view!.id);
    };
    expect(await search("0.68.1", { exactVersion: true, limit: 1 })).toEqual([2]);
    expect(await search("0.68.1", { exactVersion: false })).toEqual(await search("0.68.1"));
    for (const query of ["0.68.99", "release 0.68.1", "단기메모리", "메모리는", "0.68", "1.2.3.4"]) {
      expect(await search(query, { exactVersion: true })).toEqual(await search(query));
    }
    await expect(mcp.tools.amem_search({ query: "0.68.1", exactVersion: "true" })).rejects.toThrow();
  } finally { mcp.close(); }
});

test("policy removes rows before limits, prefixes and graph construction; scope cannot escape", async () => {
  const f = fixture();
  const safe = f.note("public choice"); const denied = f.note("hidden choice", f.project, ["path:hidden.ts"]); f.note("public sibling", "project-b"); f.store.close();
  const mcp = createMemoryMcp({ cwd: f.root, base: f.base, project: f.project, policy: { denyPaths: ["hidden.ts"] } });
  try {
    const search = await mcp.tools.amem_search({ query: "choice", limit: 1 }) as { hits: { view: { id: string } }[] };
    expect(search.hits.map(hit => hit.view.id)).toEqual([safe]);
    expect(await mcp.tools.amem_show({ id: denied })).toBeNull();
    expect(JSON.stringify(await mcp.tools.amem_graph({ start: "path:hidden.ts" }))).not.toContain(denied);
    expect(JSON.stringify(await mcp.tools.amem_timeline({}))).not.toContain("sibling");
    await expect(mcp.tools.amem_search({ query: "public", project: "project-b" })).rejects.toThrow();
  } finally { mcp.close(); }
  await expect(mcp.tools.amem_show({ id: safe })).rejects.toThrow();
});

test("capture is labelled recall, never graph evidence; remember creates only a candidate", async () => {
  const f = fixture(); f.store.close();
  const capture = new CaptureStore({ home: f.root, project: f.project }); capture.append({ project: f.project, agent: "test", event: "tool", excerpt: "public capture choice" }); capture.close();
  const mcp = createMemoryMcp({ cwd: f.root, base: f.base, project: f.project });
  try {
    const found = await mcp.tools.amem_search({ query: "capture" }) as { hits: { source: string; evidence: boolean }[] };
    expect(found.hits).toHaveLength(1); expect(found.hits[0]).toMatchObject({ source: "capture", evidence: false });
    expect(await mcp.tools.amem_show({ id: "capture:1" })).toMatchObject({ source: "capture", evidence: false });
    expect(await mcp.tools.amem_timeline({ id: "capture:1" })).toMatchObject([{ source: "capture", evidence: false }]);
    expect(await mcp.tools.amem_graph({ start: "capture:1" })).toEqual({ nodes: [], edges: [] });
    const result = await mcp.tools.amem_remember({ text: "public candidate", kind: "finding" }) as { id: string };
    const candidates = new CandidateStore({ home: f.root });
    try { expect(candidates.get(result.id, f.project)?.input.kind).toBe("memory"); } finally { candidates.close(); }
    expect(await mcp.tools.amem_search({ query: "candidate" })).toMatchObject({ hits: [] });
    await expect(mcp.tools.amem_remember({ text: "contact person@example.com" })).rejects.toThrow();
  } finally { mcp.close(); }
});

test("host policy narrows defaults and work-state writes are screened", async () => {
  const f = fixture(); f.store.close();
  const mcp = createMemoryMcp({ cwd: f.root, base: f.base, project: f.project, policy: { host: { screen: async value => !JSON.stringify(value).includes("host-blocked") } } });
  try {
    await mcp.tools.amem_work_state_write({ list: "queue", fields: { task: "public work", status: "todo" } });
    await expect(mcp.tools.amem_work_state_write({ list: "queue", fields: { secret: "host-blocked" } })).rejects.toThrow();
    expect(JSON.stringify(await mcp.tools.amem_work_state_read({}))).toContain("public work");
    expect(JSON.stringify(await mcp.tools.amem_work_state_read({}))).not.toContain("host-blocked");
  } finally { mcp.close(); }
});

test("MCP EOF closes the facade and refuses subsequent access", async () => {
  const { Readable, Writable } = await import("node:stream");
  const { serveMcp } = await import("../src/mcp.ts");
  const f = fixture(); const id = f.note("public note"); f.store.close();
  const mcp = createMemoryMcp({ cwd: f.root, base: f.base, project: f.project });
  const frames = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "amem_show", arguments: { id } } },
  ];
  let output = "";
  await serveMcp({ input: Readable.from(frames.map(frame => JSON.stringify(frame) + "\n")), output: new Writable({ write(chunk, _encoding, done) { output += chunk; done(); } }), ...mcp });
  expect(output).toContain("public note");
  await expect(mcp.tools.amem_show({ id })).rejects.toThrow();
});

test("policy errors fail closed without returning partial results", async () => {
  const f = fixture(); const id = f.note("public choice"); f.store.close();
  const mcp = createMemoryMcp({ cwd: f.root, base: f.base, project: f.project, policy: { host: { screen: async () => { throw new Error("private failure"); } } } });
  try {
    expect(await mcp.tools.amem_show({ id })).toBeNull();
    await expect(mcp.tools.amem_search({ query: "choice" })).rejects.toThrow();
    expect(await mcp.tools.amem_graph({ start: "path:public.ts" })).toEqual({ nodes: [], edges: [] });
  } finally { mcp.close(); }
});

test("startup home remains pinned after environment changes", async () => {
  const f = fixture(); const id = f.note("public pinned home"); f.store.close();
  const mcp = createMemoryMcp({ cwd: f.root, base: f.base, project: f.project });
  const previous = process.env.AMEM_HOME;
  try {
    process.env.AMEM_HOME = join(f.root, "other-home");
    expect(await mcp.tools.amem_show({ id })).toMatchObject({ id, text: "public pinned home" });
    await mcp.tools.amem_work_state_write({ list: "pinned", fields: { status: "doing" } });
    expect(await mcp.tools.amem_work_state_read({ list: "pinned" })).toHaveLength(1);
  } finally { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; mcp.close(); }
});

test("work-state read screens materialized views before closed-item filtering", async () => {
  const f = fixture(); f.store.close();
  const mcp = createMemoryMcp({ cwd: f.root, base: f.base, project: f.project, policy: { host: { screen: async value => {
    const encoded = JSON.stringify(value);
    return !(encoded.includes("host-left") && encoded.includes("host-right"));
  } } } });
  try {
    await mcp.tools.amem_work_state_write({ list: "private-union", fields: { left: "host-left" } });
    await mcp.tools.amem_work_state_write({ list: "private-union", fields: { task: "closed item", status: "done", right: "host-right" } });
    await mcp.tools.amem_work_state_write({ list: "allowed", fields: { status: "doing" } });
    expect(await mcp.tools.amem_work_state_read({ list: "private-union", includeClosed: true })).toEqual([]);
    // Filtering the closed item first would hide the combination from policy and leak the surviving list.
    expect(await mcp.tools.amem_work_state_read({ list: "private-union" })).toEqual([]);
    expect(await mcp.tools.amem_work_state_read({ includeClosed: true })).toMatchObject([{ list: "allowed" }]);
  } finally { mcp.close(); }
});

for (const fallback of [false, true]) test(`search explanation keeps policy screening before selection (${fallback ? "substring" : "FTS"})`, async () => {
  const { MCP_TOOLS } = await import("../src/mcp.ts");
  setSystemTime(new Date());
  let mcp: ReturnType<typeof createMemoryMcp> | undefined;
  try {
    const f = fixture(), safe = f.note("needle safe curated"), denied = f.note("needle hidden needle needle", f.project, ["path:hidden.ts"]); f.store.close();
    const capture = new CaptureStore({ home: f.root, project: f.project });
    try { capture.append({ project: f.project, agent: "test", event: "tool", excerpt: "needle safe capture" }); } finally { capture.close(); }
    setFts5AvailableForTest(fallback ? false : undefined);
    mcp = createMemoryMcp({ cwd: f.root, base: f.base, project: f.project, policy: { denyPaths: ["hidden.ts"] } });
    const plain = await mcp.tools.amem_search({ query: "needle", limit: 10 }) as { engine: string; hits: any[] };
    const explained = await mcp.tools.amem_search({ query: "needle", limit: 10, explain: true }) as typeof plain;
    expect(plain.hits.every(hit => !("scoreDetails" in hit))).toBe(true);
    expect(JSON.stringify({ ...explained, hits: explained.hits.map(({ scoreDetails, ...hit }) => hit) })).toBe(JSON.stringify(plain));
    expect(plain.hits.some(hit => hit.view?.id === safe)).toBe(true);
    expect(JSON.stringify(explained)).not.toContain(denied);
    expect(JSON.stringify(explained)).not.toContain("hidden");
    for (const hit of explained.hits) expect(hit.scoreDetails).toMatchObject({ source: hit.source, finalScore: hit.score, matchMode: fallback ? "substring" : "fts5" });
    if (fallback) expect(explained.hits.every(hit => hit.scoreDetails.rawBm25Rank === null)).toBe(true);
    await expect(mcp.tools.amem_search({ query: "needle", explain: "true" })).rejects.toThrow();
    expect((MCP_TOOLS.find(tool => tool.name === "amem_search")!.inputSchema as any).properties.explain).toEqual({ type: "boolean" });
  } finally { mcp?.close(); setFts5AvailableForTest(undefined); setSystemTime(); }
});

// Synthetic rows use production FTS triggers. Access the actual connection to
// distinguish same-handle writes (total_changes) from external commits (data_version).
const captureDb = (capture: CaptureStore) => (capture as unknown as { db: Database }).db;
function seedRows(capture: CaptureStore, count: number, excerpt = "needle") {
  const db = captureDb(capture), instant = new Date().toISOString();
  const insert = db.query("INSERT INTO rows (at, project, agent, event, paths, excerpt, bytes) VALUES (?, ?, 'test', 'tool', '[]', ?, ?)");
  db.transaction(() => {
    for (let i = 0; i < count; i++) insert.run(instant, capture.key, excerpt, Buffer.byteLength(excerpt));
  })();
}

test("recent since seeks past older matches and keeps the inclusive, out-of-order id set", () => {
  const f = fixture(); f.store.close();
  const capture = new CaptureStore({ home: f.root, project: f.project });
  try {
    const since = new Date(Date.now() - 60_000).toISOString(), earlier = new Date(Date.parse(since) - 1).toISOString();
    seedRows(capture, 520);
    const db = captureDb(capture);
    db.query("UPDATE rows SET at=? WHERE id<=516 OR id=519").run(earlier);
    db.query("UPDATE rows SET at=? WHERE id=518").run(since);
    const request = { project: f.project, query: "needle", order: "id" as const, limit: 10, since };
    const reference = capture.readPage(request);
    expect(reference.rows.map(row => row.id)).toEqual([517, 518, 520]);
    const scoped = capture.readPage(request, {});
    expect(scoped).toEqual(reference);
    expect(capture.readPage({ ...request, since: undefined }, {}).rows.map(row => row.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const future = new Date(Date.now() + 60_000).toISOString();
    expect(capture.readPage({ ...request, since: future }, {})).toEqual(capture.readPage({ ...request, since: future }));
  } finally { capture.close(); }
});

test("an overfull time range falls back to all ids including an early id with the newest timestamp", () => {
  const f = fixture(); f.store.close();
  const capture = new CaptureStore({ home: f.root, project: f.project });
  try {
    seedRows(capture, 8194);
    captureDb(capture).query("UPDATE rows SET at=? WHERE id=1").run(new Date(Date.now() + 60_000).toISOString());
    const request = { project: f.project, query: "needle", order: "id" as const, since: new Date(Date.now() - 60_000).toISOString(), limit: 1 };
    expect(capture.readPage(request, {}).rows.map(row => row.id)).toEqual([1]);
  } finally { capture.close(); }
}, 20_000);

for (const external of [false, true]) test(`capture window resumes after a consumed slice on ${external ? "external" : "same-connection"} writes`, () => {
  const f = fixture(); f.store.close();
  const capture = new CaptureStore({ home: f.root, project: f.project });
  const writer = external ? new Database(join(capture.dir, "capture.db")) : captureDb(capture);
  try {
    seedRows(capture, 7);
    writer.run("UPDATE rows SET excerpt='unrelated' WHERE id=4");
    const request = { project: f.project, query: "needle", order: "id" as const, limit: 2 };
    const search: CaptureSearchWindow = {};
    const first = capture.readPage(request, search);
    expect(first.rows.map(row => row.id)).toEqual([1, 2]);
    expect(search.pending?.ids).toEqual([3, 5, 6, 7]);
    expect(captureDb(capture).inTransaction).toBe(false);
    writer.run("UPDATE rows SET excerpt='unrelated' WHERE id=3");
    writer.run("UPDATE rows SET excerpt='needle added' WHERE id=4");
    writer.run("DELETE FROM rows WHERE id=5");
    writer.run("UPDATE rows SET excerpt='needle changed' WHERE id=6");
    const second = capture.readPage({ ...request, after: first.next }, search);
    expect(second.rows.map(row => [row.id, row.excerpt])).toEqual([[4, "needle added"], [6, "needle changed"]]);
    const third = capture.readPage({ ...request, after: second.next }, search);
    expect(third.rows.map(row => row.id)).toEqual([7]);
    writer.run("INSERT INTO rows (at, project, agent, event, paths, excerpt, bytes) SELECT at, project, agent, event, paths, excerpt, bytes FROM rows WHERE id=7");
    const last = capture.readPage({ ...request, after: third.next }, search);
    expect(last.rows.map(row => row.id)).toEqual([8]);
    expect(capture.readPage({ ...request, after: last.next }, search).next).toBeUndefined();
  } finally { if (external) writer.close(); capture.close(); }
});

test("capture window belongs to one store and crosses a whole window of filtered pages", () => {
  const a = fixture(), b = fixture(); a.store.close(); b.store.close();
  const first = new CaptureStore({ home: a.root, project: a.project }), second = new CaptureStore({ home: b.root, project: b.project });
  try {
    seedRows(first, 8193); seedRows(second, 8193);
    captureDb(first).run("UPDATE rows SET excerpt='unrelated' WHERE id=257");
    captureDb(second).run("UPDATE rows SET excerpt='unrelated' WHERE id=258");
    const request = { project: a.project, query: "needle", order: "id" as const, limit: 256 };
    const search: CaptureSearchWindow = {};
    const page = first.readPage(request, search);
    expect(search.pending?.ids).toHaveLength(8192 - 256);
    const switched = second.readPage({ ...request, after: page.next }, search);
    expect(switched.rows.slice(0, 2).map(row => row.id)).toEqual([257, 259]);
    captureDb(second).run("UPDATE rows SET project='other', excerpt='needle' WHERE id<=4096");
    captureDb(second).run("UPDATE rows SET at='2000-01-01T00:00:00Z' WHERE id BETWEEN 4097 AND 8192");
    const filtered = { ...request, since: "2001-01-01T00:00:00Z" };
    const expected = second.readPage(filtered);
    expect(expected.rows.map(row => row.id)).toEqual([8193]);
    const fresh: CaptureSearchWindow = {};
    let slice = second.readPage(filtered, fresh);
    for (let i = 0; i < 32; i++) {
      expect(slice.rows).toHaveLength(0);
      expect(slice.next?.position).toBe((i + 1) * 256);
      slice = second.readPage({ ...filtered, after: slice.next }, fresh);
    }
    expect(slice).toEqual(expected);
  } finally { first.close(); second.close(); }
}, 20_000);

for (const fallback of [false, true]) test(`bounded screened search matches exhaustive pages with ties and late hits (${fallback ? "substring" : "FTS"})`, async () => {
  const f = fixture(), now = new Date();
  setSystemTime(now);
  const original = CaptureStore.prototype.readPage;
  const append = ScreenedSearchIndex.prototype.append;
  let mcp: ReturnType<typeof createMemoryMcp> | undefined;
  try {
    for (const word of ["one", "two"]) f.note("needle " + word, f.project, ["task:project-a#924"]);
    f.store.close();
    const capture = new CaptureStore({ home: f.root, project: f.project });
    try {
      seedRows(capture, 256, "needle old");
      seedRows(capture, 512, "needle needle needle denied");
      seedRows(capture, 300, "needle " + "public ".repeat(395));
      seedRows(capture, 1, "needle late");
      const db = captureDb(capture);
      db.run("UPDATE rows SET at='2000-01-01T00:00:00Z' WHERE id <= 256");
      db.run("UPDATE rows SET session='abcdefabcdefabcd' WHERE id IN (1000,1001)");
      db.run("UPDATE rows SET event='Recap' WHERE id=1069");
    } finally { capture.close(); }
    setFts5AvailableForTest(fallback ? false : undefined);
    let screened: number[] = [];
    mcp = createMemoryMcp({ cwd: f.root, base: f.base, project: f.project, boundSearchResults: true, policy: { host: { screen: async value => {
      const row = value as { id: number; excerpt?: string };
      if (row.excerpt) screened.push(row.id);
      return !row.excerpt?.includes("denied");
    } } } });
    const request = { query: "needle", since: "2001-01-01T00:00:00Z", explain: true, limit: 100 };
    // Reference: the original exhaustive query and one TEMP commit per page.
    CaptureStore.prototype.readPage = function(window) { return original.call(this, window); };
    ScreenedSearchIndex.prototype.append = function(rows) { append.call(this, rows); this.finish(); };
    const expected = await mcp.tools.amem_search(request);
    const ids = screened;
    expect(ids).toEqual(Array.from({ length: 813 }, (_, i) => i + 257));
    CaptureStore.prototype.readPage = original;
    ScreenedSearchIndex.prototype.append = append;
    screened = [];
    const actual = await mcp.tools.amem_search(request) as { engine: string; truncated?: true; hits: {
      capture?: { id: number; session?: string }; folded?: number; score: number; scoreDetails: { finalScore: number } }[] };
    expect(screened).toEqual(ids);
    expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
    expect(actual.engine).toBe(fallback ? "substring" : "fts5");
    expect(actual.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(actual))).toBeLessThanOrEqual(MCP_RESULT_BYTES);
    expect(actual.hits.some(hit => hit.folded === 1)).toBe(true);
    expect(actual.hits.some(hit => hit.capture?.id === 1069)).toBe(true);
    expect(actual.hits.filter(hit => hit.capture?.session)).toHaveLength(1);
    expect(actual.hits.every(hit => hit.scoreDetails.finalScore === hit.score && (!hit.capture || hit.capture.id > 768))).toBe(true);
    expect(new Set(actual.hits.map(hit => hit.score)).size).toBeLessThan(actual.hits.length);
  } finally {
    CaptureStore.prototype.readPage = original; ScreenedSearchIndex.prototype.append = append;
    mcp?.close(); setFts5AvailableForTest(undefined); setSystemTime();
  }
}, 20_000);

test("policy narrowing and withdrawal during a TEMP group cannot release an earlier result", async () => {
  const f = fixture(); f.store.close();
  const capture = new CaptureStore({ home: f.root, project: f.project });
  try { seedRows(capture, 514, "needle " + "public ".repeat(400)); } finally { capture.close(); }
  const unlinked = () => {
    const files = new Set<number>();
    for (let fd = 0; fd < 1024; fd++) try {
      const stat = fstatSync(fd);
      if (stat.isFile() && !stat.nlink) files.add(stat.ino);
    } catch { /* Unused descriptor. */ }
    return files;
  };
  let mode = "wide", allowed = true, revision = 0, open = false, calls = 0;
  let temp: Database | undefined, spilled: number[] = [];
  const append = ScreenedSearchIndex.prototype.append, best = ScreenedSearchIndex.prototype.best;
  let rankingInTransaction = false;
  const mcp = createMemoryMcp({ cwd: f.root, base: f.base, project: f.project, allowed: () => allowed,
    policyVersion: () => String(revision), policy: { host: { screen: async value => {
      const row = value as { id: number; excerpt?: string };
      if (!row.excerpt) return true;
      calls++;
      if (row.id === 513) {
        if (mode === "narrowing") revision++;
        if (mode === "withdraw") {
          open = temp!.inTransaction;
          spilled = [...unlinked()].filter(id => !before.has(id));
          allowed = false;
          throw Error("private policy failure");
        }
      }
      return mode !== "narrow" || row.id === 514;
    } } } });
  const request = { query: "needle", limit: 1 }, before = unlinked();
  try {
    ScreenedSearchIndex.prototype.append = function(rows) {
      temp = (this as unknown as { db: Database }).db;
      append.call(this, rows);
    };
    ScreenedSearchIndex.prototype.best = function(...args) {
      rankingInTransaction ||= temp!.inTransaction;
      return best.apply(this, args);
    };
    expect(await mcp.tools.amem_search(request)).toMatchObject({ hits: [{ capture: { id: 1 } }] });
    mode = "narrow"; revision++;
    expect(await mcp.tools.amem_search(request)).toMatchObject({ hits: [{ capture: { id: 514 } }] });
    expect(rankingInTransaction).toBe(false);
    mode = "narrowing";
    await expect(mcp.tools.amem_search(request)).rejects.toThrow();
    mode = "withdraw"; calls = 0;
    await expect(mcp.tools.amem_search(request)).rejects.toThrow();
    expect(calls).toBe(513);
    expect(open).toBe(true);
    expect(() => temp!.query("SELECT 1").get()).toThrow();
    if (process.platform === "linux" || process.platform === "darwin") expect(spilled.length).toBeGreaterThan(0);
    const after = unlinked();
    expect(spilled.some(id => after.has(id))).toBe(false);
  } finally {
    ScreenedSearchIndex.prototype.append = append; ScreenedSearchIndex.prototype.best = best;
    mcp.close();
  }
}, 20_000);
