import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { failureText } from "../src/mcp-session.ts";
import { realPath } from "../src/memory/platform.ts";

// #1129: what an MCP client and an agent-marked read are told about a refused settings file. Temporary homes only.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function rig() {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-refusal-"))), base = join(root, "memory"); roots.push(root); mkdirSync(base);
  const mcp = async () => {
    try { const session = createMemoryMcp({ cwd: root, base }); try { return JSON.stringify(await session.tools.amem_search!({ query: "canary" })); } finally { session.close(); } }
    catch (error) { return failureText(error) ?? "no client text"; }
  };
  const marked = async () => {
    try { await runCli(["search", "canary"], { cwd: root, env: { AMEM_HOME: base, AGENTHUB_PEER_ID: "fixture" } }); } catch (error) { return (error as Error).message; }
    return "served";
  };
  return { base, file: join(base, "settings.json"), mcp, marked };
}

test("D14 MCP search serves a file with future settings without exposing their names or values", async () => {
  const f = rig();
  writeFileSync(f.file, JSON.stringify({ "private-key": "private-value", "search.limit": 1 }));
  const result = await f.mcp();
  expect(result).not.toContain("private-key");
  expect(result).not.toContain("private-value");
  expect(result).not.toContain("settings.json");
  expect(result).not.toBe("no client text");
});

test("a refused settings file names the file, the key and its range, and never a stored value or an unknown key", async () => {
  const f = rig();
  const cases: [string, string[], string[]][] = [
    [JSON.stringify({ "ranking.tier_long_weight": "hunter2-canary" }), ["ranking.tier_long_weight", "a number from 0.1 to 10"], ["hunter2-canary"]],
    [JSON.stringify({ "secret-canary-key": 1, "decay.days": 0 }), ["decay.days"], ["secret-canary-key"]],
    [JSON.stringify({ "recall.default_limit": 73, "recall.max_limit": 41 }), ["recall.default_limit must be at most recall.max_limit"], ["73", "41"]],
    ["{ broken-canary", ["cannot be read"], ["broken-canary"]],
  ];
  for (const [body, shown, hidden] of cases) {
    writeFileSync(f.file, body);
    // The configured default limit is read from the process home, before the marked read itself (#1156 review).
    const saved = process.env.AMEM_HOME; let bound: string;
    process.env.AMEM_HOME = f.base;
    try { bound = await f.marked(); } finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; }
    for (const text of [await f.mcp(), await f.marked(), bound]) {
      const own = text.replace(JSON.stringify(f.file), "FILE"); // the random directory name may hold any digits
      expect(own).toContain("FILE"); expect(text).toContain("amem config show");
      for (const part of shown) expect(own).toContain(part);
      for (const part of hidden) expect(own).not.toContain(part);
    }
  }
});

test("a refused policy file keeps its own client text", async () => {
  const f = rig(); writeFileSync(join(f.base, "amem.config.json"), "{ broken");
  expect(await f.mcp()).toContain("Cannot load MCP policy at");
});
