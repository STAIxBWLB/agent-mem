import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { shardDir, userShardDir } from "../src/memory/shard.ts";
import { MemoryStore, openShardStore, type NoteInput } from "../src/memory/store.ts";
const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0).reverse()) close(); });
const A = "example/author", B = "example/reader";
const note = (text: string): NoteInput => ({ op: "note", project: A, scope: "shared", tier: "long", kind: "finding", peer: "person", source: "person", text, about: ["path:shared.ts"] });
async function fixture() {
  const home = mkdtempSync(join(tmpdir(), "amem-overlay-author-"));
  closes.push(() => rmSync(home, { recursive: true, force: true }));
  const legacy = new MemoryStore({ home }); legacy.note({ ...note("private seed"), scope: "project" }); legacy.close();
  await migrateShards({ memoryDir: join(home, "memory"), mode: "apply", authorizedPerson: true, tty: true });
  const open = (project: string) => { const store = openShardStore({ home, project, screen: () => "promote" }); closes.push(() => store.close()); return store; };
  return { author: open(A), reader: open(B), home };
}

test("#15 project handles write shared notes and goals into the user overlay, preserving lifecycle and graph", async () => {
  const { author, reader, home } = await fixture();
  const id = author.note(note("shared author note"));
  expect(reader.get(id, B)?.text).toBe("shared author note");
  expect(reader.related(B, ["path:shared.ts"], 10).map(row => row.id)).toContain(id);
  const goal = author.goal({ project: A, scope: "shared", title: "shared goal", milestones: [], dependsOn: [], actor: "person" });
  author.goalState(goal, "active", "person"); author.goalLink(goal, `${A}#1@1`, "person");
  expect(reader.goalOf(goal, B)?.state).toBe("active");
  expect(reader.goalOf(goal, B)?.links.map(link => link.task)).toEqual([`${A}#1@1`]);
  const user = openShardStore({ home, user: true }); closes.push(() => user.close());
  expect(user.get(id)?.id).toBe(id); expect(user.goalOf(goal)?.state).toBe("active");
  expect(author.forget(id, "person", A)?.id).toBe(id); expect(reader.get(id, B)).toBeUndefined();
});

test("#15 shared task settlement and promotion remain visible through every project overlay", async () => {
  const { author, reader } = await fixture();
  const task = `${A}#9@1`;
  const id = author.note({ ...note("shared decision"), tier: "short", kind: "decision", task });
  expect(author.hasTask(task)).toBe(true);
  expect(author.settle(task, "person")).toBe(1);
  expect(author.settled(task)).toBe(true);
  expect(reader.get(id, B)?.tier).toBe("long");
  expect(reader.get(id.slice(0, 8), B)?.tier).toBe("long");
});

test.each(["project", "user"] as const)("#1106 the same %s lock error can leave different settlement evidence", async scope => {
  const { author, home } = await fixture();
  const task = `${A}#16@1`, classified = `${A}#17@1`;
  author.note({ ...note("project fixture"), scope: "project", tier: "short", task });
  author.note({ ...note("user fixture"), tier: "short", task });
  author.note({ ...note("project fixture"), scope: "project", tier: "short", task: classified });
  author.note({ ...note("user fixture"), tier: "short", task: classified });
  const base = join(home, "memory");
  const lock = new Database(join(scope === "project" ? shardDir(base, A) : userShardDir(base), "mutation-lock.db"));
  try {
    lock.run("BEGIN IMMEDIATE");
    expect(() => author.settle(task, "person")).toThrow("database is locked");
    expect(author.settleWithOutcome(classified, "person")).toEqual(scope === "project"
      ? { status: "not-written", stage: "primary-append" } : { status: "unresolved", stage: "overlay-append" });
  } finally { lock.close(); }
  const reopened = openShardStore({ home, project: A, deferPromotions: true });
  const user = openShardStore({ home, user: true, deferPromotions: true });
  try {
    expect(user.settled(task)).toBe(false);
    expect(reopened.settled(task)).toBe(scope === "user");
    expect(reopened.unsettledTaskKeys(A).keys).toEqual(scope === "project" ? [task, classified] : []);
    expect(reopened.settlementStatus(classified)).toEqual(scope === "project"
      ? { status: "none" } : { status: "unresolved", reason: "transition" });
    expect(reopened.unresolvedSettlementKeys(A)).toEqual({ keys: scope === "project" ? [] : [task, classified] });
    if (scope === "user") {
      expect(user.settle(classified, "different-actor")).toBe(0);
      expect(user.settled(classified)).toBe(true);
      expect(reopened.settlementStatus(classified)).toEqual({ status: "unresolved", reason: "transition" });
    }
  } finally { user.close(); reopened.close(); }
}, 25_000);

test("#1106 restart distinguishes completed promotion from an interrupted promotion", async () => {
  const { author, home } = await fixture();
  const complete = `${A}#20@1`, interrupted = `${A}#21@1`, otherIncarnation = `${A}#21@2`;
  for (const task of [complete, interrupted, otherIncarnation]) {
    author.note({ ...note("held project decision"), scope: "project", tier: "short", kind: "decision", task });
    author.note({ ...note("held overlay decision"), tier: "short", kind: "decision", task });
  }
  expect(author.settleWithOutcome(complete, "person")).toEqual({ status: "complete", promoted: 2 });
  const promote = author.promote.bind(author);
  author.promote = () => { throw Error("fixture interrupted promotion"); };
  try {
    expect(author.settleWithOutcome(interrupted, "person")).toEqual({ status: "unresolved", stage: "promotion" });
  } finally { author.promote = promote; }

  const reopened = openShardStore({ home, project: A, deferPromotions: true });
  const user = openShardStore({ home, user: true, deferPromotions: true });
  try {
    expect(user.settled(interrupted)).toBe(true);
    expect(reopened.settlementStatus(complete)).toEqual({ status: "complete" });
    expect(reopened.settlementStatus(interrupted)).toEqual({ status: "unresolved", reason: "promotion" });
    expect(reopened.settlementStatus(otherIncarnation)).toEqual({ status: "none" });
    expect(reopened.unsettledTaskKeys(A)).toEqual({ keys: [otherIncarnation] });
    expect(reopened.unresolvedSettlementKeys(A, { limit: 1 })).toEqual({ keys: [], next: complete });
    expect(reopened.unresolvedSettlementKeys(A, { after: complete, limit: 1 })).toEqual({ keys: [interrupted] });
    expect(reopened.unresolvedSettlementKeys(B)).toEqual({ keys: [] });
  } finally { user.close(); reopened.close(); }
});

test("#15 opening an unseen project refuses a symlinked curated destination before creating metadata", async () => {
  const { home } = await fixture();
  const { mkdirSync, readFileSync, symlinkSync } = await import("node:fs");
  const { shardDir } = await import("../src/memory/shard.ts");
  const memory = join(home, "memory"), target = join(memory, "log");
  const machine = JSON.parse(readFileSync(join(memory, "machine.json"), "utf8")).id;
  const before = readFileSync(join(target, machine + ".jsonl"));
  const destination = shardDir(memory, "example/symlink"); mkdirSync(join(memory, "projects"), { recursive: true });
  symlinkSync(target, destination, "dir");
  expect(() => { const store = openShardStore({ home, project: "example/symlink" }); store.close(); }).toThrow(/curated shard path/);
  expect(readFileSync(join(target, JSON.parse(readFileSync(join(memory, "machine.json"), "utf8")).id + ".jsonl"))).toEqual(before);
});

// Main 2b5d58e store.ts:783-788 includes shared rows in every project's single-store list.
test("#15 main single-store parity: a project list keeps its own and shared user facts", () => {
  const home = mkdtempSync(join(tmpdir(), "amem-main-parity-"));
  closes.push(() => rmSync(home, { recursive: true, force: true }));
  let now = Date.parse("2026-10-18T00:00:00.000Z");
  const store = new MemoryStore({ home, now: () => now }); closes.push(() => store.close());
  store.note(note("shared user fact")); now += 1000;
  store.note({ ...note("foreign private fact"), scope: "project" }); now += 1000;
  store.note({ ...note("gamma in a new shard"), project: B, scope: "project" });
  expect(store.list({ project: B }).map(row => row.text)).toEqual(["gamma in a new shard", "shared user fact"]);
});
