import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { MemoryStore, openShardStore } from "../src/memory/store.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("MCP search keeps the curated FTS engine when a project has no capture database", async () => {
  const root = mkdtempSync(join(tmpdir(), "amem-search-no-capture-")); roots.push(root);
  const base = join(root, "memory"), project = "example.test/search/no-capture";
  const legacy = new MemoryStore({ memoryDir: base }); legacy.close();
  await migrateShards({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
  const writer = openShardStore({ memoryDir: base, project });
  const first = writer.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", peer: "person", source: "person", text: "The search index rebuild uses café rules", about: [] });
  const second = writer.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", peer: "person", source: "person", text: "search: the index, rebuilt; search search", about: [] });
  writer.close();
  const mcp = createMemoryMcp({ cwd: root, base, project });
  try {
    for (const [query, expected] of [["search-index", first], ["cafe", first], ["\"search index\"", second], ["search, index", second]] as const) {
      const result = await mcp.tools.amem_search({ query }) as { engine: string; hits: { view?: { id: string } }[] };
      expect(result.engine).toBe("fts5");
      expect(result.hits.some(hit => hit.view?.id === expected)).toBe(true);
    }
  } finally { mcp.close(); }
});
