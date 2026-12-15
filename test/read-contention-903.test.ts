import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { READ_FAILURE } from "../src/cli-agent-reads.ts";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { failureText } from "../src/mcp-session.ts";
import { SelectorMoving } from "../src/memory/public-prune-view.ts";
import { DISPLAY_TOOLS } from "../src/memory/read-deadline.ts";
import { MemoryStore, rawStoreLock, readContention, RecallBusyError, RECALL_BUSY_MESSAGE } from "../src/memory/store.ts";
import { legacy } from "./fakes/read-deadline-904.ts";

const saved = process.env.AMEM_HOME;
afterEach(() => { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; });

const lock = (code: string) => Object.assign(new Error("database table is locked"), { name: "SQLiteError", code });
const wrapped = (cause: Error) => new Error("store unavailable", { cause });
const missing = Object.assign(new Error("ENOENT: cannot open /project/SQLITE_BUSY.json"), { code: "ENOENT" });
const project = new Error("unknown project: database is locked");
const codes = ["SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT", "SQLITE_LOCKED", "SQLITE_LOCKED_SHAREDCACHE"];

test("#903 read and raw lock decisions use SQLite codes, keeping typed refusals and the cause bound", () => {
  for (const error of [missing, project, wrapped(missing), Object.assign(new Error("SQLITE_BUSY"), { code: "SQLITE_CORRUPT" })]) {
    expect(readContention(error)).toBeUndefined();
    expect(rawStoreLock(error)).toBe(false);
  }
  for (const code of codes) for (const error of [lock(code), wrapped(lock(code))]) {
    expect(readContention(error)).toBeInstanceOf(RecallBusyError);
    expect(rawStoreLock(error)).toBe(true);
  }
  const busy = new RecallBusyError("input moved");
  expect(readContention(wrapped(busy))).toBe(busy);
  expect(readContention(wrapped(new SelectorMoving()))?.reason).toBe("selector-moving");
  expect(rawStoreLock(busy)).toBe(false);
  class NamedRefusal extends Error {}
  expect(rawStoreLock(new NamedRefusal("fixed refusal", { cause: lock("SQLITE_BUSY") }))).toBe(false);
  const cycle = new Error("database is locked");
  cycle.cause = cycle;
  expect(readContention(cycle)).toBeUndefined();
  expect(rawStoreLock(cycle)).toBe(false);
});

test("#903 a second bun:sqlite writer supplies a real busy code", () => {
  const h = legacy(), file = join(h.home, "busy.db"), writer = new Database(file), reader = new Database(file);
  try {
    writer.run("BEGIN IMMEDIATE");
    reader.run("PRAGMA busy_timeout = 0");
    let refusal: unknown;
    try { reader.run("BEGIN IMMEDIATE"); } catch (error) { refusal = error; }
    expect(refusal).toMatchObject({ code: "SQLITE_BUSY" });
    expect(rawStoreLock(refusal)).toBe(true);
    expect(readContention(refusal)).toBeInstanceOf(RecallBusyError);
  } finally { reader.close(); writer.close(); h.close(); }
});

test("#903 preparation and the legacy mutation fence preserve unrelated failures and recognize locked tables", () => {
  const h = legacy(), store = new MemoryStore({ memoryDir: h.home });
  try {
    const read = () => store.beginRecallRead({ fenced: false });
    for (const stage of ["index", "fence"]) {
      let refusal = project;
      const fail = (): never => { throw refusal; };
      const spy = stage === "index" ? spyOn(store, "prune").mockImplementation(fail)
        : spyOn(Database.prototype, "transaction").mockImplementation(fail);
      try {
        expect(read).toThrow(project);
        refusal = lock("SQLITE_LOCKED");
        let caught: unknown;
        try { read(); } catch (error) { caught = error; }
        expect(caught).toBeInstanceOf(RecallBusyError);
        expect(caught).toMatchObject({ reason: stage === "index" ? "index busy" : "store busy" });
      } finally { spy.mockRestore(); }
    }
  } finally { store.close(); h.close(); }
});

test("#903 person CLI, marked CLI and MCP keep the original refusal for lock wording alone", async () => {
  const h = legacy(), mcp = createMemoryMcp({ cwd: h.cwd, base: h.home, project: h.project });
  const cli = (marked: boolean) => runCli(["search", "inventory", "--json"], { cwd: h.cwd, env: marked ? { CLAUDECODE: "1" } : {} });
  try {
    for (const error of [missing, project]) {
      const spy = spyOn(MemoryStore.prototype, "beginRecallRead").mockImplementation(() => { throw error; });
      try {
        await expect(cli(false)).rejects.toBe(error);
        await expect(cli(true)).rejects.toThrow(READ_FAILURE);
        await expect(mcp.tools.amem_search({ query: "inventory" })).rejects.toBe(error);
        expect(failureText(error)).toBeUndefined();
      } finally { spy.mockRestore(); }
    }
  } finally { mcp.close(); h.close(); }
}, 30_000);

test("#903 direct and wrapped busy and locked codes reach both CLI paths and every MCP display tool", async () => {
  const h = legacy(), mcp = createMemoryMcp({ cwd: h.cwd, base: h.home, project: h.project });
  try {
    for (const code of codes) for (const error of [lock(code), wrapped(lock(code))]) {
      const spy = spyOn(MemoryStore.prototype, "beginRecallRead").mockImplementation(() => { throw error; });
      try {
        for (const env of [{}, { CLAUDECODE: "1" }])
          await expect(runCli(["search", "inventory", "--json"], { cwd: h.cwd, env })).rejects.toThrow(RECALL_BUSY_MESSAGE);
        for (const name of DISPLAY_TOOLS) await expect(mcp.tools[name]({})).rejects.toThrow(RecallBusyError);
        expect(failureText(error)).toBe(RECALL_BUSY_MESSAGE);
      } finally { spy.mockRestore(); }
    }
  } finally { mcp.close(); h.close(); }
}, 60_000);
