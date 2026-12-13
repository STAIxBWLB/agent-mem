import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { acquireMutation } from "../src/memory/mutation.ts";
import { shardDir } from "../src/memory/shard.ts";
import { closeInventoryFixtures, inventoryFixture } from "./fakes/sync-placement-inventory.ts";

// #866: a placement batch that holds the user overlay's mutation lock must not block safe reads of an unrelated project.
afterEach(closeInventoryFixtures);

async function timedSearch(mcp: ReturnType<typeof createMemoryMcp>, query: string) {
  const started = performance.now();
  try { const value = await mcp.tools.amem_search({ query, limit: 1 }); return { ok: !(value as { isError?: boolean }).isError, value, ms: performance.now() - started }; }
  catch (error) { return { ok: false, error: (error as Error).message, ms: performance.now() - started }; }
}

test("#866 a held user batch leaves an unrelated project's search available, and recovery needs no restart", async () => {
  const f = await inventoryFixture(2), project = f.projects[1]!;
  const mcp = createMemoryMcp({ cwd: f.root, base: f.home, project });
  try {
    const before = await timedSearch(mcp, "inventory");
    expect(before.ok).toBe(true);
    const held = acquireMutation(join(f.home, "user"), f.home); if (!held) throw Error("fixture user lock unavailable");
    let during: Awaited<ReturnType<typeof timedSearch>>;
    try { during = await timedSearch(mcp, "inventory"); } finally { held(); }
    console.log(`#866 search wait while the user batch is held: ${Math.round(during.ms)} ms (${during.ok ? "served" : "refused"})`);
    expect(during.ok).toBe(true);
    expect(during.ms).toBeLessThan(1000);
    const ids = (value: unknown) => ((value as { hits?: { view: { id: string } }[] }).hits ?? []).map(hit => hit.view.id);
    expect(ids(during.value)).toEqual(ids(before.value)); expect(ids(before.value)).toHaveLength(1);
    expect((await timedSearch(mcp, "inventory")).ok).toBe(true);
  } finally { mcp.close(); }
}, 120_000);

test("#866 control: a held project-only batch on another project leaves this project's search available", async () => {
  const f = await inventoryFixture(2), project = f.projects[1]!;
  const mcp = createMemoryMcp({ cwd: f.root, base: f.home, project });
  try {
    const other = acquireMutation(shardDir(f.home, f.projects[0]!), f.home); if (!other) throw Error("fixture project lock unavailable");
    let during: Awaited<ReturnType<typeof timedSearch>>;
    try { during = await timedSearch(mcp, "inventory"); } finally { other(); }
    console.log(`#866 control search wait while another project's batch is held: ${Math.round(during.ms)} ms`);
    expect(during.ok).toBe(true);
  } finally { mcp.close(); }
}, 120_000);
