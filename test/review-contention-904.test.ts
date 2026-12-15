import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { CandidateStore } from "../src/memory/candidates.ts";
import { hashJSON } from "../src/memory/generation.ts";
import { createModelReviewSchema } from "../src/memory/model-review-schema.ts";
import { CALL_BUSY_MESSAGE, MemoryStore } from "../src/memory/store.ts";
import { boundedBusy, consecutive, hold, legacy } from "./fakes/read-deadline-904.ts";

const saved = process.env.AMEM_HOME;
afterEach(() => { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; });

function fixture(host = false) {
  const h = legacy(), file = join(h.home, "candidates.db"), store = new CandidateStore({ memoryDir: h.home });
  let id: string;
  try {
    if (host) {
      const input = { proposalId: "fixture", kind: "note", text: "host proposal", origin: "model-derived", privacyTier: "public",
        producer: { provider: "fixture", model: "fixture", version: "1", promptSha256: "a".repeat(64), createdAt: new Date().toISOString() },
        sourceRefs: [], targets: [] };
      id = hashJSON(["agent-mem.model-review/v1", h.project, input.proposalId]);
      const db = new Database(file);
      try {
        createModelReviewSchema(db);
        db.run("INSERT INTO model_review_candidates VALUES (?, ?, ?, ?, 'pending', NULL)", [id, h.project, JSON.stringify(input), Date.now()]);
      } finally { db.close(); }
    } else id = store.put({ kind: "memory", project: h.project, text: "pending inventory candidate" }, "public");
  } finally { store.close(); }
  return { ...h, id, file };
}

test("#904.2 review list shares its candidate wait with the overlap fences", async () => {
  const h = fixture();
  try {
    await consecutive(h.file, join(h.home, "mutation-lock.db"), () => runCli(["review", "list", "--json"], { cwd: h.cwd, env: {} }));
  } finally { h.close(); }
}, 15_000);

test("#904.4 review show bounds the candidate open", async () => {
  const h = fixture(), release = hold(h.file);
  try { await boundedBusy(() => runCli(["review", "show", h.id, "--json"], { cwd: h.cwd, env: {} })); }
  finally { release(); h.close(); }
}, 15_000);

for (const held of [1, 2]) test("#904.2 the overlap fence at preparation " + held + " spends only what remains", async () => {
  const h = fixture(), begin = MemoryStore.prototype.beginRecallRead;
  let calls = 0, release: (() => void) | undefined;
  const spy = spyOn(MemoryStore.prototype, "beginRecallRead").mockImplementation(function (this: MemoryStore, options) {
    if (++calls === held) {
      Bun.sleepSync(300);
      release = hold(join(h.home, "mutation-lock.db"));
    }
    return begin.call(this, options);
  });
  try {
    await boundedBusy(() => runCli(["review", "list", "--json"], { cwd: h.cwd, env: {} }));
    expect(calls).toBe(held);
  } finally { spy.mockRestore(); release?.(); h.close(); }
}, 15_000);

test("#904.6 a repeatedly refused WAL switch cannot sleep or try again past its allowance", async () => {
  const h = fixture(), run = Database.prototype.run;
  let attempts = 0;
  const spy = spyOn(Database.prototype, "run").mockImplementation(function (this: Database, ...args: Parameters<typeof run>) {
    if (args[0] === "PRAGMA journal_mode = WAL") {
      attempts++;
      throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    }
    return Reflect.apply(run, this, args);
  });
  try {
    const open = (busyTimeoutMs: number) => new CandidateStore({ memoryDir: h.home, busyTimeoutMs });
    expect(() => open(0)).toThrow("database is locked");
    expect(attempts).toBe(1);
    attempts = 0;
    expect(() => open(100)).toThrow("database is locked");
    // Initial attempt plus waits of 5, 10, 20 and 40 ms. The next sleep is capped.
    expect(attempts).toBeLessThanOrEqual(5);
    await boundedBusy(() => runCli(["review", "list", "--json"], { cwd: h.cwd, env: {} }));
  } finally { spy.mockRestore(); h.close(); }
});

test("#904.6 candidate pruning after a slow WAL switch does not get a second full wait", async () => {
  const h = fixture(), run = Database.prototype.run;
  let release: (() => void) | undefined;
  const spy = spyOn(Database.prototype, "run").mockImplementation(function (this: Database, ...args: Parameters<typeof run>) {
    const value = Reflect.apply(run, this, args);
    if (!release && args[0] === "PRAGMA journal_mode = WAL") {
      Bun.sleepSync(300);
      release = hold(h.file);
    }
    return value;
  });
  try {
    await boundedBusy(() => runCli(["review", "list", "--json"], { cwd: h.cwd, env: {} }));
    expect(release).toBeDefined();
  } finally { spy.mockRestore(); release?.(); h.close(); }
}, 15_000);

const actions = [["a", true], ["r", true], ["a", false], ["r", false], ["e", false]] as const;
for (const marked of [false, true]) for (const [action, host] of actions) test(`#904.8 walk warns of partial saves for ${action}, host=${host}, marked=${marked}`, async () => {
  const h = fixture(host), printed: string[] = [];
  let release: (() => void) | undefined;
  try {
    const result = await runCli(["review", "walk"], { cwd: h.cwd, env: marked ? { CLAUDECODE: "1" } : {},
      stdinTTY: true, write: line => printed.push(line), edit: () => "edited before rejection",
      prompt: () => { release = hold(h.file); return action; } });
    release?.(); release = undefined;
    expect(result).toContain("failed 1");
    if (action === "e") {
      const store = new MemoryStore({ memoryDir: h.home });
      try { expect(JSON.stringify(store.list({ project: h.project }))).toContain("edited before rejection"); }
      finally { store.close(); }
    }
    expect(printed.join("\n")).toContain(CALL_BUSY_MESSAGE);
    expect(printed.join("\n")).not.toContain("database is locked");
  } finally { release?.(); h.close(); }
}, 15_000);
