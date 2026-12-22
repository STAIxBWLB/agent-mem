import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWorkBrief, workBriefFile, writeWorkBrief, type WorkBrief } from "../src/brief-work.ts";
import { buildHandoffBrief } from "../src/index.ts";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { searchAllProjects } from "../src/memory/cross-project.ts";
import { MemoryConfigError } from "../src/memory/config.ts";
import { machineId } from "../src/memory/machine.ts";
import { processSignature, realPath } from "../src/memory/platform.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { resolveSetting } from "../src/memory/settings.ts";
import { machineSettings } from "../src/memory/settings-file.ts";
import { MemoryStore, type NoteInput } from "../src/memory/store.ts";
import { WorkListStore } from "../src/memory/work-lists.ts";
import { sessionStartBrief } from "../src/session-brief.ts";

// #1129 T8: ranking weights (D5) and brief and recall sizes read the settings file. Temporary homes only.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const DAY = 86_400_000, NOW = Date.parse("2026-12-20T00:00:00.000Z");
function rig() {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-t8-"))), base = join(root, "memory"), project = memoryProjectKey(root);
  cleanup.push(() => rmSync(root, { recursive: true, force: true })); mkdirSync(base);
  const use = <T>(work: (store: MemoryStore) => T, at = Date.now()): T => { const store = new MemoryStore({ memoryDir: base, now: () => at, deferPromotions: true }); try { return work(store); } finally { store.close(); } };
  const note = (text: string, extra: Partial<NoteInput> = {}, at = Date.now()) => use(store => store.note({ op: "note", project, scope: "project", tier: "long", kind: "decision", peer: "person", source: "person", about: ["path:public.ts"], text, ...extra } as NoteInput), at)!;
  const set = (values: Record<string, unknown>) => writeFileSync(join(base, "settings.json"), JSON.stringify(values));
  const mcp = async (tool: "amem_search" | "amem_evidence" | "amem_brief", args: Record<string, unknown>) => { const session = createMemoryMcp({ cwd: root, base, project }); try { return await session.tools[tool]!(args) as any; } finally { session.close(); } };
  return { root, base, project, use, note, set, mcp };
}
function refused(key: string, value: number, range: string) {
  const f = rig(); f.set({ [key]: value });
  for (const read of [() => resolveSetting(key, { base: f.base }), () => machineSettings(f.base)]) {
    expect(read, key).toThrow(MemoryConfigError); expect(read, key).toThrow(`${key} is ${value}; allowed: ${range}`);
  }
}

test("ranking: configured weights reorder the library and MCP searches, and an invalid file refuses the search", async () => {
  const f = rig(), now = Date.now();
  const old = f.note("ranking canary words", { tier: "long" }, now - 60 * DAY), fresh = f.note("ranking canary words", { tier: "short" }, now - DAY);
  const library = () => f.use(store => store.search("ranking canary", { project: f.project }).hits.map(hit => hit.view!.id));
  const served = async () => (await f.mcp("amem_search", { query: "ranking canary" })).hits.map((hit: any) => hit.view.id);
  const evidence = async () => (await f.mcp("amem_evidence", { question: "ranking canary" })).entries.map((row: any) => row.citation.slice(4));
  expect(library()).toHaveLength(2);
  expect(library()).toEqual([fresh, old]); expect(await served()).toEqual([fresh, old]); expect(await evidence()).toEqual([fresh, old]);
  f.set({ "ranking.tier_long_weight": 10 });
  expect(library()).toEqual([old, fresh]); expect(await served()).toEqual([old, fresh]); expect(await evidence()).toEqual([old, fresh]);
  f.set({ "ranking.tier_long_weight": 11 });
  expect(library).toThrow("ranking.tier_long_weight is 11; allowed: a number from 0.1 to 10");
  await expect(served()).rejects.toThrow("ranking.tier_long_weight");
  refused("ranking.month_days", 0, "a whole number from 1 to 365"); refused("ranking.record_weight", 0, "a number from 0.1 to 10");
});

test("ranking: event and capture-tier weights reach the capture searches", () => {
  const f = rig(), capture = new CaptureStore({ memoryDir: f.base, project: f.project });
  try {
    capture.append({ project: f.project, agent: "codex", event: "Record", excerpt: "capture canary", paths: [], session: "a".repeat(16) });
    capture.append({ project: f.project, agent: "codex", event: "Stop", excerpt: "capture canary", paths: [], session: "b".repeat(16) });
  } finally { capture.close(); }
  const first = () => f.use(store => store.search("capture canary", { project: f.project }).hits[0]!.capture!.event);
  const cross = () => searchAllProjects(f.base, "capture canary").hits[0]!.score;
  const plain = cross();
  expect(first()).toBe("Record");
  f.set({ "ranking.conversation_weight": 5, "ranking.tier_capture_weight": 1 });
  expect(first()).toBe("Stop"); expect(cross()).toBeCloseTo(plain * 2, 12);
});

test("recall: MCP and library default limits, the MCP maximum and their relation", async () => {
  const f = rig(); for (let n = 0; n < 5; n++) f.note(`limit canary ${n}`);
  const hits = async (args = {}) => (await f.mcp("amem_search", { query: "limit canary", ...args })).hits.length;
  expect(await hits()).toBe(5); expect(f.use(store => store.list({ project: f.project })).length).toBe(5);
  f.set({ "recall.default_limit": 2, "recall.max_limit": 3, "store.list_limit": 4, "evidence.default_limit": 1 });
  expect(await hits()).toBe(2); expect(await hits({ limit: 3 })).toBe(3); expect(await hits({ limit: 4 })).toBe(3); expect(await hits({ limit: 100 })).toBe(3); await expect(hits({ limit: 101 })).rejects.toThrow();
  expect(f.use(store => store.list({ project: f.project })).length).toBe(4);
  expect(f.use(store => store.search("limit canary", { project: f.project })).hits.length).toBe(4);
  expect(f.use(store => store.list({ project: f.project, limit: 5 })).length).toBe(5); // an explicit limit still wins
  expect((await f.mcp("amem_evidence", { question: "limit canary" })).entries).toHaveLength(1);
  // The evidence tool obeys the MCP maximum too: its default and an explicit limit are lowered, never refused.
  f.set({ "recall.default_limit": 2, "recall.max_limit": 3 });
  for (const args of [{}, { limit: 5 }]) expect((await f.mcp("amem_evidence", { question: "limit canary", ...args })).entries).toHaveLength(3);
  f.set({ "recall.max_limit": 10 });
  expect(() => machineSettings(f.base)).toThrow("recall.default_limit (20) must be at most recall.max_limit (10)");
  refused("recall.max_limit", 101, "a whole number from 1 to 100"); refused("store.list_limit", 0, "a whole number from 1 to 5000");
  refused("evidence.default_limit", 21, "a whole number from 1 to 20"); refused("recall.default_limit", 0, "a whole number from 1 to 100");
});

test("briefs: intent and evidence default bytes are configurable; an explicit size still wins", async () => {
  const f = rig(); for (let n = 0; n < 3; n++) f.note(`intent canary ${n} ` + "x".repeat(1500), { kind: "fail" });
  const brief = async (args = {}) => (await f.mcp("amem_brief", { intent: "intent canary", ...args })).bytes as number;
  const evidence = async () => Buffer.byteLength(JSON.stringify(await f.mcp("amem_evidence", { question: "intent canary" })));
  expect(await brief()).toBeGreaterThan(1000); expect(await evidence()).toBeGreaterThan(1500);
  f.set({ "brief.intent_bytes": 512, "evidence.default_bytes": 700 });
  expect(await brief()).toBeLessThanOrEqual(512); expect(await brief({ maxBytes: 2048 })).toBeGreaterThan(1000); expect(await evidence()).toBeLessThanOrEqual(700);
  refused("brief.intent_bytes", 1, "a whole number from 256 to 8192"); refused("evidence.default_bytes", 1, "a whole number from 256 to 8192");
});

test("briefs: SessionStart tokens and pages, with the built-ins when the file is invalid", async () => {
  const f = rig();
  // Four visible notes behind one page of superseding-free findings that the policy withholds: page one yields nothing.
  for (let n = 0; n < 4; n++) f.note(`visible ${n} ${"y".repeat(150)}`);
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["withheld"] }));
  for (let n = 0; n < 40; n++) f.note(`withheld ${n}`);
  const brief = (maxTokens?: number) => sessionStartBrief({ cwd: f.root, base: f.base, project: f.project, ...(maxTokens ? { maxTokens } : {}) });
  const plain = await brief();
  expect(plain.context).toContain("visible 3"); expect(plain.tokens).toBeGreaterThan(600);
  f.set({ "brief.session_tokens": 500 });
  expect((await brief()).tokens).toBeLessThanOrEqual(500); expect((await brief(1200)).tokens).toBe(plain.tokens);
  f.set({ "brief.session_pages": 1 });
  expect((await brief()).context).not.toContain("visible");
  f.set({ "brief.session_pages": 0 });
  expect((await brief()).context).toBe(plain.context); // hooks never fail on an invalid file
  refused("brief.session_pages", 0, "a whole number from 1 to 32"); refused("brief.session_tokens", 1, "a whole number from 256 to 8192");
});

test("briefs: brief.session_tokens lowers a native SessionStart brief below its caller's budget", async () => {
  const f = rig(), project = f.project, store = new WorkListStore({ base: f.base, project, policy: () => true });
  try { for (let n = 0; n < 12; n++) await store.write(`list-${n}`, { task: `task-${n}`, status: "doing", note: "w".repeat(60) }); } finally { store.close(); }
  const brief = () => sessionStartBrief({ cwd: f.root, base: f.base, project, maxTokens: 1200, nativeSession: { signature: processSignature(process.pid)! }, timeRemaining: () => 2000 });
  const plain = await brief(); expect(plain.tokens).toBeGreaterThan(500); expect(plain.tokens).toBeLessThanOrEqual(1200);
  f.set({ "brief.session_tokens": 400 });
  const lowered = await brief(); expect(lowered.tokens).toBeLessThanOrEqual(400); expect(lowered.context).not.toBe("");
});

test("briefs: a raised work bound publishes on the next write", async () => {
  const f = rig(), binding = { base: f.base, project: f.project, machine: machineId(f.base).id };
  const store = new WorkListStore({ base: f.base, project: f.project, policy: () => true });
  const write = (n: number) => store.write(`list-${n}`, { task: `task-${n}`, status: "doing", note: "w".repeat(700) });
  try {
    f.set({ "brief.work_bytes": 4096 });
    for (let n = 0; n < 8; n++) await write(n);
    const held = readWorkBrief(binding)?.rows.length ?? 0; expect(held).toBeLessThan(8);
    await write(8); expect(readWorkBrief(binding)?.rows.length ?? 0).toBe(held); // still backing off under the same bound
    f.set({ "brief.work_bytes": 65536 });
    await write(9); expect(readWorkBrief(binding)!.rows).toHaveLength(10);
  } finally { store.close(); }
});

test("ranking: one cross-project search uses one settings read for every shard", () => {
  const f = rig(); f.note("snapshot canary one");
  const plain = searchAllProjects(f.base, "snapshot canary").hits[0]!.score;
  f.set({ "ranking.tier_long_weight": 2 });
  const search = MemoryStore.prototype.search; let edited = false;
  MemoryStore.prototype.search = function (...args) { f.set({ "ranking.tier_long_weight": 8 }); edited = true; return search.apply(this, args); };
  try { expect(searchAllProjects(f.base, "snapshot canary").hits[0]!.score / plain).toBeCloseTo(2, 3); } finally { MemoryStore.prototype.search = search; }
  expect(edited).toBe(true);
});

test("briefs: the work snapshot bound applies to writing and reading", () => {
  const f = rig(), binding = { base: f.base, project: f.project, machine: "0000000000000000" };
  const brief: WorkBrief = { schema: "agent-mem.brief-work/v1", project: f.project, segments: [], policy: "p".repeat(6000), rows: [], truncated: false };
  expect(writeWorkBrief(binding, brief)).toBe(true); expect(readWorkBrief(binding)).toEqual(brief);
  f.set({ "brief.work_bytes": 4096 });
  expect(writeWorkBrief(binding, brief)).toBe(false); expect(readWorkBrief(binding)).toBeUndefined();
  expect(workBriefFile(binding)).toContain("brief-work.json");
  refused("brief.work_bytes", 1, "a whole number from 4096 to 65536");
});

test("briefs: the handoff brief stays inside its configured size", () => {
  const f = rig(), session = "a0123456789abcde", store = new CaptureStore({ memoryDir: f.base, project: f.project, now: () => NOW });
  try {
    store.append({ project: f.project, agent: "claude", session, event: "Record", excerpt: "amem: decision | - | keep the cursor", paths: [], at: new Date(NOW).toISOString() });
    const build = () => buildHandoffBrief({ base: f.base, project: f.project, cwd: f.root, session, captureThrough: store.briefCommitId, allowed: () => true,
      checkpoint: { task: { id: "T-1", title: "Title", acceptanceCriteria: Array.from({ length: 12 }, (_, n) => `criterion ${n} ${"z".repeat(80)}`) }, files: [], decisions: [], openQuestions: [], nextStep: "Continue" } } as Parameters<typeof buildHandoffBrief>[0]);
    const plain = build(); expect(plain.tokens).toBeGreaterThan(900);
    f.set({ "brief.handoff_bytes": 800 });
    const small = build(); expect(small.tokens).toBeLessThanOrEqual(800); expect(small.context).not.toBe(plain.context);
  } finally { store.close(); }
  refused("brief.handoff_bytes", 1, "a whole number from 512 to 16384");
});
