import { readDecayCounters } from "../src/memory/decay-review.ts";
import { reviewSettings } from "../src/memory/settings-file.ts";
import { readReviewSnapshot } from "../src/memory/review-targets.ts";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markShown, pendingSummary } from "../src/memory/candidate-pending.ts";
import { CandidateQueueFull, CandidateStore, withPendingCandidates } from "../src/memory/candidates.ts";
import { shardWindowDays } from "../src/memory/capture-windows.ts";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { applySettingUpdate, loadSettings, previewSettingUpdate, resolveSetting } from "../src/memory/settings.ts";

const DAY = 86400_000, project = "candidate-fixture";
const clean: (() => void)[] = [];
afterEach(() => { for (const close of clean.splice(0).reverse()) close(); });
function fixture() {
  const base = mkdtempSync(join(tmpdir(), "amem-t6-")), now = { at: Date.now() };
  clean.push(() => rmSync(base, { recursive: true, force: true }));
  const configure = (values: Record<string, number>) => writeFileSync(join(base, "settings.json"), JSON.stringify(values));
  const open = () => new CandidateStore({ memoryDir: base, now: () => now.at });
  return { base, now, configure, open };
}

test("D3 uses age plus shown grace independently of the warning window and leaves legacy windows alone", () => {
  const { base, configure } = fixture(), shard = join(base, "shard");
  mkdirSync(shard);
  const file = join(shard, "config.json");
  writeFileSync(file, JSON.stringify({ retention_days: 5, tool_retention_days: 3 }));
  expect(shardWindowDays(shard, base)).toEqual({ tool: 3, authored: 37 });
  configure({ "candidates.age_days": 35, "candidates.shown_grace_days": 9, "candidates.due_days": 2 });
  expect(shardWindowDays(shard, base)).toEqual({ tool: 3, authored: 44 });
  expect(resolveSetting("capture.retention_days", { base, shardDir: shard }).value).toBe(44);
  writeFileSync(file, JSON.stringify({ retention_days: 5 }));
  expect(shardWindowDays(shard, base)).toEqual({ tool: 5, authored: 5 });
  configure({ "candidates.age_days": 35, "candidates.shown_grace_days": 11, "candidates.due_days": 1 });
  expect(() => loadSettings(base)).toThrow("candidates.shown_grace_days (46)");
});

test("pending summary, expiry and decided retention use distinct windows", () => {
  const { base, configure, open, now } = fixture();
  configure({ "candidates.age_days": 5, "candidates.shown_grace_days": 3, "candidates.due_days": 1, "candidates.retention_days": 2 });
  const store = open();
  try {
    const id = store.put({ project, kind: "memory", text: "pending" }, "public");
    const rejected = store.put({ project, kind: "memory", text: "decided" }, "public");
    store.reject(rejected, { project, actor: "person", verdict: "public" });
    now.at += 2 * DAY;
    expect(store.get(rejected, project)).toBeUndefined();
    expect(pendingSummary(base, [project], now.at)).toMatchObject({ count: 1, dueWithin7Days: 0, oldestExpiresInDays: 3 });
    now.at += 2 * DAY;
    expect(pendingSummary(base, [project], now.at).dueWithin7Days).toBe(1);
    expect(markShown(base, [project], now.at, [id])).toBe(1);
    expect(withPendingCandidates(base, reader => reader.nextExpiry())).toBe(now.at + 3 * DAY);
    now.at += 3 * DAY - 1;
    expect(store.get(id, project)).toBeDefined();
    now.at++;
    expect(store.get(id, project)).toBeUndefined();
  } finally { store.close(); }
});

test("AC4 protects old unshown pending and accepting rows across a cap reduction", () => {
  const { base, configure, open, now } = fixture();
  const initial = open();
  const ids = ["a", "b", "c"].map(text => initial.put({ project, kind: "memory", text }, "public"));
  initial.close();
  const db = new Database(join(base, "candidates.db"));
  try { db.run("UPDATE candidates SET status = 'accepting' WHERE id = ?", [ids[0]!]); } finally { db.close(); }
  configure({ "candidates.retention_count": 1, "candidates.age_days": 2, "candidates.due_days": 1, "candidates.shown_grace_days": 1 });
  now.at += 100 * DAY;
  expect(withPendingCandidates(base, reader => reader.list([project]))).toHaveLength(2);
  const store = open();
  try {
    expect(store.list({ project })).toHaveLength(3);
    expect(() => store.put({ project, kind: "memory", text: "new" }, "public")).toThrow(CandidateQueueFull);
    expect(pendingSummary(base, [project], now.at)).toMatchObject({ count: 3, unshown: 3 });
    expect(store.list({ project }).map(row => row.id).sort()).toEqual(ids.sort());
  } finally { store.close(); }
});

test("counter retention applies both count and age", () => {
  const { configure, open, now } = fixture();
  configure({ "counters.retention_count": 1, "counters.retention_days": 2 });
  const store = open();
  try {
    for (const deliveryId of ["first", "second"]) store.recordCounter({ project, entryId: "a".repeat(32), deliveryId }, { rendered: 1 }, "public");
    expect(store.counters(project).map(row => row.key.deliveryId)).toEqual(["second"]);
    now.at += 2 * DAY;
    expect(store.counters(project)).toEqual([]);
  } finally { store.close(); }
});

test("review overrides apply field by field and preserve legacy precedence", () => {
  const { base, configure } = fixture();
  configure({ "review.recheck_days": 8, "review.unused_rendered": 5, "review.unused_days": 12 });
  const review = { recheck_days: 14 };
  writeFileSync(join(base, "amem.config.json"), JSON.stringify({ review }));
  expect(reviewSettings(base, review)).toEqual({ recheck_days: 14, unused_rendered: 5, unused_days: 12 });
  expect(resolveSetting("review.recheck_days", { base }).value).toBe(14);
  expect(resolveSetting("review.unused_rendered", { base }).value).toBe(5);
});

test("refuse unsafe admission counts and warning windows before opening the writer", () => {
  const { base, configure, open } = fixture();
  for (const count of [0, 501, 100000]) {
    configure({ "candidates.retention_count": count });
    expect(open).toThrow(/candidates.retention_count.*1 to 500/);
  }
  for (const due of [7, 8]) {
    configure({ "candidates.age_days": 7, "candidates.due_days": due });
    expect(open).toThrow("must be shorter than candidates.age_days");
  }
  configure({ "candidates.age_days": 7 });
  expect(() => loadSettings(base)).toThrow("must be shorter");
  configure({ "candidates.age_days": 7, "candidates.due_days": 6, "candidates.retention_count": 500 });
  expect(() => loadSettings(base)).not.toThrow();
});

test("readonly snapshots apply age and per-project caps before filtering citations and decisions", () => {
  const { base, configure, open, now } = fixture(), scope = [project, "alias"];
  const store = open();
  const add = (key: string, text: string, cited: number) => {
    store.recordCounter({ project: key, entryId: "a".repeat(32), deliveryId: text }, { rendered: 1, cited }, "public");
    const id = store.put({ project: key, kind: "memory", text }, "public");
    store.reject(id, { project: key, actor: "person", verdict: "public" });
  };
  try {
    now.at -= 3 * DAY;
    add(project, "old", 1);
    now.at += 3 * DAY;
    add(project, "cited", 1);
    add(project, "uncited", 0);
    add("alias", "other", 1);
    store.put({ project, kind: "memory", text: "unshown" }, "public");
  } finally { store.close(); }
  const snapshot = () => readReviewSnapshot(base, scope);
  expect(snapshot().decided).toHaveLength(4);
  configure({ "counters.retention_days": 2, "candidates.retention_days": 2 });
  expect(snapshot().decided).toHaveLength(3);
  expect(snapshot().counters).toHaveLength(3);
  expect(readDecayCounters(base, scope)).toHaveLength(2);
  configure({ "counters.retention_count": 1, "candidates.retention_count": 1 });
  const retained = snapshot();
  expect(retained.decided).toHaveLength(1);
  expect(retained.counters.map(c => c.key.deliveryId).sort()).toEqual(["other", "uncited"]);
  expect(readDecayCounters(base, scope)?.map(c => c.key.deliveryId)).toEqual(["other"]);
  configure({});
  expect(snapshot().decided).toHaveLength(4);
  expect(snapshot().counters).toHaveLength(4);
});

test("an open candidate store reloads admission and retention before the next operation", () => {
  const { configure, open, now } = fixture();
  const store = open();
  try {
    const put = (text: string) => store.put({ project, kind: "memory", text }, "public");
    const id = put("first");
    configure({ "candidates.retention_count": 1 });
    expect(() => put("second")).toThrow(CandidateQueueFull);
    configure({ "candidates.retention_count": 2 });
    put("second");
    store.reject(id, { project, actor: "person", verdict: "public" });
    store.recordCounter({ project, entryId: "a".repeat(32), deliveryId: "delivery" }, { rendered: 1 }, "public");
    now.at += 100 * DAY;
    configure({ "candidates.retention_days": 120, "counters.retention_days": 120 });
    expect(store.get(id, project)?.status).toBe("rejected");
    expect(store.counters(project)).toHaveLength(1);
    configure({ "candidates.retention_count": 501 });
    expect(() => store.list({ project })).toThrow("candidates.retention_count");
    configure({});
    expect(store.get(id, project)).toBeUndefined();
    expect(store.counters(project)).toHaveLength(0);
  } finally { store.close(); }
});

test("MCP admission follows confirmed changes without reopening the session", async () => {
  const { base } = fixture(), key = "candidates.retention_count";
  const mcp = createMemoryMcp({ base, project, cwd: base });
  const setLimit = async (limit: string) => {
    const { fingerprint } = previewSettingUpdate({ base }, key, limit);
    await applySettingUpdate({ base }, key, limit, fingerprint, () => {});
  };
  try {
    await mcp.tools.amem_remember({ text: "First synthetic proposal" });
    await setLimit("1");
    await expect(mcp.tools.amem_remember({ text: "Second synthetic proposal" })).rejects.toThrow(CandidateQueueFull);
    await setLimit("2");
    expect(await mcp.tools.amem_remember({ text: "Second synthetic proposal" })).toHaveProperty("id");
  } finally { mcp.close(); }
});
