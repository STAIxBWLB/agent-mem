import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { activatePublicPruneView } from "../src/memory/public-prune-activation.ts";
import { readSelector } from "../src/memory/generation.ts";
import { preparePublicPruneInput, persistPublicPruneInput } from "../src/memory/public-prune-inputs.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { appendAlias, resolveShardProfile, shardDir, userShardDir } from "../src/memory/shard.ts";
import { entryId, MemoryStore, openExistingShardStore, type NoteInput } from "../src/memory/store.ts";
import { closeInventoryFixtures, inventoryFixture } from "./fakes/sync-placement-inventory.ts";
import { publicPruneGraph } from "./fixtures/public-prune-graph.ts";

test("an admitted v3 project realm missing its generation marker fails closed", async () => {
  const project = "example.test/missing-admitted/v3", f = await inventoryFixture(1, [project], true);
  try {
    rmSync(shardDir(f.home, project), { recursive: true, force: true });
    expect(() => createMemoryMcp({ cwd: f.root, base: f.home, project })).toThrow("sync placement realm was not activated");
  } finally { closeInventoryFixtures(); }
});

test("an admitted v2 project realm missing its generation marker fails closed, while an absent realm stays empty", async () => {
  const root = mkdtempSync(join(tmpdir(), "amem-missing-admitted-v2-"));
  const home = join(root, "memory"), graph = publicPruneGraph(), admitted = graph.note.project, absent = "example.test/missing-admitted/absent";
  try {
    const seed = new MemoryStore({ home: root, now: () => Date.parse("2026-10-01T12:00:00.000Z"), screen: () => "keep" });
    const { id, at, machine, schema: _schema, ...input } = graph.note;
    seed.importNote(input as NoteInput, at, { machine, expectedId: id });
    const { id: _old, ...body } = { ...graph.note, at: "2026-10-01T01:00:00.000Z" }, equal = { ...body, id: entryId(body) };
    const { id: equalId, at: equalAt, machine: equalMachine, schema: _equalSchema, ...equalInput } = equal;
    seed.importNote(equalInput as NoteInput, equalAt, { machine: equalMachine, expectedId: equalId });
    seed.close();
    await migrateShards({ memoryDir: home, generation: "7".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
    const initial = openExistingShardStore({ memoryDir: home, project: admitted });
    expect(initial).toBeDefined();
    try { expect(initial!.get(id, admitted)?.id).toBe(id); initial!.search("Independent", { project: admitted, includeCapture: false }); }
    finally { initial?.close(); }
    const profile = resolveShardProfile(home, { project: admitted });
    const binding = { realm: graph.manifest.realm, receivingGeneration: profile.generation!, selectorRevision: readSelector(home).revision, inputSetHash: null };
    const registration = persistPublicPruneInput(preparePublicPruneInput({ dir: profile.dir, binding, current: () => binding, input: graph.input }));
    const view = { schema: "agent-mem.public-prune-view/v1" as const, receivingGeneration: profile.generation!, realms: { [`project:${admitted}`]: registration.inputSetHash } };
    await activatePublicPruneView({ memoryDir: home, mode: "apply", authorizedPerson: true, tty: true, view });
    expect(readSelector(home).selector?.schema).toBe("agent-mem.profile/v2");
    rmSync(shardDir(home, admitted), { recursive: true, force: true });
    expect(() => openExistingShardStore({ memoryDir: home, project: admitted })).toThrow("v2 generation input unavailable");
    expect(openExistingShardStore({ memoryDir: home, project: absent })).toBeUndefined();
    const mcp = createMemoryMcp({ cwd: root, base: home, project: absent });
    try {
      expect(await mcp.tools.amem_search({ query: "missing realm" })).toMatchObject({ hits: [] });
      expect(await mcp.tools.amem_brief({ intent: "missing realm" })).toMatchObject({ state: "known", brief: "" });
      expect(existsSync(shardDir(home, absent))).toBe(false);
    } finally { mcp.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a missing admitted user overlay fails closed before a project read", async () => {
  const project = "example.test/missing-admitted/user-overlay", userFixture = await inventoryFixture(1, [project], true);
  try {
    rmSync(userShardDir(userFixture.home), { recursive: true, force: true });
    expect(() => openExistingShardStore({ memoryDir: userFixture.home, project })).toThrow("sync placement realm was not activated");
  } finally { closeInventoryFixtures(); }
});

test("a missing admitted alias shard fails closed before a project read", async () => {
  const canonical = "example.test/missing-admitted/alias-target", alias = "alias@0000a11a";
  const aliasFixture = await inventoryFixture(2, [canonical, alias], true);
  try {
    appendAlias(aliasFixture.home, { alias, key: canonical, actor: "person", machine: "fixture" });
    rmSync(shardDir(aliasFixture.home, alias), { recursive: true, force: true });
    expect(() => openExistingShardStore({ memoryDir: aliasFixture.home, project: canonical })).toThrow("sync placement realm was not activated");
  } finally { closeInventoryFixtures(); }
});
