// #887 paths 1 and 5: an MCP session follows a proven public-prune advance; while the import holds its fence the read is read_busy.
import { afterEach, expect, spyOn, test } from "bun:test";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { failureText } from "../src/mcp-session.ts";
import { acquireImportFence } from "../src/memory/mutation.ts";
import { appendAlias } from "../src/memory/aliases.ts";
import { appendLifecycle } from "../src/memory/lifecycle.ts";
import { RECALL_BUSY_MESSAGE } from "../src/memory/store.ts";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as raceFs from "node:fs";
import { tmpdir } from "node:os";
import { MemoryStore, type NoteInput } from "../src/memory/store.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { activatePublicPruneView } from "../src/memory/public-prune-activation.ts";
import { advancePublicPruneView } from "../src/memory/public-prune-advance.ts";
import { canonicalJSON, hashJSON, readSelector, writeProfileJSON } from "../src/memory/generation.ts";
import { resolveShardProfile } from "../src/memory/shard.ts";
import { acquireMutation, type MutationHandle } from "../src/memory/mutation.ts";
import { realPath } from "../src/memory/platform.ts";
import { persistPublicPruneInput, preparePublicPruneInput } from "../src/memory/public-prune-inputs.ts";
import { publicPruneViewHash, type PublicPruneViewV1 } from "../src/memory/public-prune-view.ts";
import { publicPruneGraph } from "./fixtures/public-prune-graph.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const now = () => Date.parse("2026-10-01T12:00:00.000Z"), B = "github.com/fixture/unopened";
async function fixture() {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-live-prune-"))); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const memoryDir = join(root, "memory"), graph = publicPruneGraph(), project = graph.note.project;
  const old = new MemoryStore({ home: root, now, screen: () => "keep" });
  const { id, at, machine, schema: _schema, ...input } = graph.note;
  old.importNote(input as NoteInput, at, { machine, expectedId: id });
  old.note({ ...input, project: B, text: "UNOPENED-PROJECT-CANARY" } as NoteInput); old.close();
  await migrateShards({ memoryDir, generation: "7".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
  await activatePublicPruneView({ memoryDir, mode: "apply", authorizedPerson: true, tty: true });
  const profile = resolveShardProfile(memoryDir, { project });
  const prepare = (proof = graph, key = project, previous: string | null = null) => {
    const target = resolveShardProfile(memoryDir, { project: key }), selected = readSelector(memoryDir);
    const binding = { realm: proof.manifest.realm, receivingGeneration: target.generation!, selectorRevision: selected.revision, inputSetHash: previous };
    return persistPublicPruneInput(preparePublicPruneInput({ dir: target.dir, binding, current: () => binding, input: proof.input }));
  };
  const advance = async (view: PublicPruneViewV1, dirs = [profile.dir]) => {
    const handles: MutationHandle[] = [];
    try {
      for (const dir of [...new Set([memoryDir, ...dirs])].sort()) { const handle = acquireMutation(dir, dir); expect(handle).toBeDefined(); handles.push(handle!); }
      return await advancePublicPruneView({ memoryDir, view, expectedRevision: readSelector(memoryDir).revision, mutations: handles });
    } finally { for (const handle of handles.reverse()) handle(); }
  };
  const view = (realms: Record<string, string>): PublicPruneViewV1 => ({ schema: "agent-mem.public-prune-view/v1", receivingGeneration: profile.generation!, realms });
  return { root, memoryDir, graph, project, profile, prepare, advance, view };
}
const call = async (mcp: ReturnType<typeof createMemoryMcp>) => {
  try { return { ok: true as const, value: await mcp.tools.amem_search({ query: "Independent", limit: 1 }) }; }
  catch (error) { return { ok: false as const, text: failureText(error) ?? (error as Error).message }; }
};

test("#887 path 1/5: an advance under the import fence is read_busy, and the same session answers once the fence is released", async () => {
  const f = await fixture(); process.env.AMEM_HOME = f.memoryDir;
  const mcp = createMemoryMcp({ cwd: f.root, base: f.memoryDir, project: f.project });
  try {
    expect((await call(mcp)).ok).toBe(true);
    mkdirSync(join(f.memoryDir, "shard-sync-placement"), { recursive: true, mode: 0o700 });
    const release = acquireImportFence(join(f.memoryDir, "shard-sync-placement"))!;
    try {
      const registration = f.prepare(); await f.advance(f.view({ [`project:${f.project}`]: registration.inputSetHash }));
      const during = await call(mcp);
      expect(during).toEqual({ ok: false, text: RECALL_BUSY_MESSAGE });
    } finally { release(); }
    const after = await call(mcp), again = await call(mcp);
    expect(after.ok).toBe(true); expect(again.ok).toBe(true);
    // The advance pruned the graph note: the same session now reads the new view.
    expect(JSON.stringify(after)).not.toContain(f.graph.note.id);
  } finally { mcp.close(); }
});

test("#887 path 5 control: an alias change still refuses the session after an advance", async () => {
  const f = await fixture(); process.env.AMEM_HOME = f.memoryDir;
  const mcp = createMemoryMcp({ cwd: f.root, base: f.memoryDir, project: f.project });
  try {
    const registration = f.prepare(); await f.advance(f.view({ [`project:${f.project}`]: registration.inputSetHash }));
    expect((await call(mcp)).ok).toBe(true);
    appendAlias(f.memoryDir, { alias: "github.com/fixture/older-name", key: f.project, actor: "person", machine: "m" });
    const refused = await call(mcp);
    expect(refused.ok).toBe(false); expect(refused).not.toEqual({ ok: false, text: RECALL_BUSY_MESSAGE });
  } finally { mcp.close(); }
});

/** Publish a valid chained public-prune advance synchronously, as a completed writer leaves it. */
const publishChained = (f: Awaited<ReturnType<typeof fixture>>, previous: string) => {
  const next = f.prepare(f.graph, f.project, previous), view = f.view({ [`project:${f.project}`]: next.inputSetHash }), hash = publicPruneViewHash(view);
  writeFileSync(join(f.memoryDir, "public-prune-input-sets", hash + ".json"), canonicalJSON(view) + "\n", { mode: 0o600 });
  const profile = { ...readSelector(f.memoryDir).selector!, pruneInputSetHash: hash }, shards = JSON.parse(readFileSync(join(f.memoryDir, "shards.json"), "utf8"));
  writeProfileJSON(join(f.memoryDir, "shards.json"), { ...shards, selectorRevision: hashJSON(profile) }); writeProfileJSON(join(f.memoryDir, "profile.json"), profile);
  return hashJSON(profile);
};

test("#887 path 5: two close advances, with the first selector read stale once, leave the session bound to the newest and answering", async () => {
  const f = await fixture(); process.env.AMEM_HOME = f.memoryDir;
  const mcp = createMemoryMcp({ cwd: f.root, base: f.memoryDir, project: f.project });
  try {
    expect((await call(mcp)).ok).toBe(true);
    const first = f.prepare(); await f.advance(f.view({ [`project:${f.project}`]: first.inputSetHash }));
    const stale = { profile: readFileSync(join(f.memoryDir, "profile.json")), shards: readFileSync(join(f.memoryDir, "shards.json")) };
    const newest = publishChained(f, first.inputSetHash);
    // The session's first selector read sees the first advance; the second has already landed when it rebinds.
    const original = raceFs.readFileSync; let profileReads = 0;
    const reader = spyOn(raceFs, "readFileSync").mockImplementation(((...args: Parameters<typeof original>) => {
      const file = args[0];
      if (profileReads < 2 && file === join(f.memoryDir, "profile.json")) { profileReads++; return args[1] ? stale.profile.toString("utf8") : stale.profile; }
      if (profileReads < 2 && file === join(f.memoryDir, "shards.json")) return args[1] ? stale.shards.toString("utf8") : stale.shards;
      return Reflect.apply(original, raceFs, args);
    }) as typeof original);
    let during: Awaited<ReturnType<typeof call>>;
    try { during = await call(mcp); } finally { reader.mockRestore(); }
    expect(profileReads).toBe(2);
    expect(during.ok).toBe(true);
    expect(readSelector(f.memoryDir).revision).toBe(newest);
    expect((await call(mcp)).ok).toBe(true); expect((await call(mcp)).ok).toBe(true);
  } finally { mcp.close(); }
});

test("#887 path 1: an advance landing while a search is in flight is read_busy at the closing guard, and the session answers next", async () => {
  const f = await fixture(); process.env.AMEM_HOME = f.memoryDir;
  const first = f.prepare(); await f.advance(f.view({ [`project:${f.project}`]: first.inputSetHash }));
  let armed = false, versions = 0;
  // The host policy revision is read at the call's start, before the tool runs and at its end: the second read moves the selector mid-call.
  const mcp = createMemoryMcp({ cwd: f.root, base: f.memoryDir, project: f.project, policyVersion: () => { if (armed && ++versions === 2) publishChained(f, first.inputSetHash); return "host-policy"; } });
  try {
    expect((await call(mcp)).ok).toBe(true);
    armed = true;
    expect(await call(mcp)).toEqual({ ok: false, text: RECALL_BUSY_MESSAGE });
    expect(versions).toBeGreaterThanOrEqual(2); armed = false;
    expect((await call(mcp)).ok).toBe(true);
  } finally { mcp.close(); }
});

test("#893 item 6: an advance between the session's binding reads leaves later calls answering", async () => {
  const f = await fixture(); process.env.AMEM_HOME = f.memoryDir;
  const first = f.prepare(); await f.advance(f.view({ [`project:${f.project}`]: first.inputSetHash }));
  // The advance lands after the selector revision is read and before the sharded selection and the profile to follow.
  const original = raceFs.readFileSync; let profileReads = 0, fired = false, busy = false;
  const reader = spyOn(raceFs, "readFileSync").mockImplementation(((...args: Parameters<typeof original>) => {
    const file = args[0];
    if (!busy && !fired && file === join(f.memoryDir, "profile.json")) profileReads++;
    if (!busy && !fired && profileReads >= 2 && file === join(f.memoryDir, "shards.json")) { busy = true; try { publishChained(f, first.inputSetHash); } finally { busy = false; } fired = true; }
    return Reflect.apply(original, raceFs, args);
  }) as typeof original);
  let mcp: ReturnType<typeof createMemoryMcp>;
  try { mcp = createMemoryMcp({ cwd: f.root, base: f.memoryDir, project: f.project }); } finally { reader.mockRestore(); }
  try {
    expect(fired).toBe(true);
    expect((await call(mcp)).ok).toBe(true); expect((await call(mcp)).ok).toBe(true);
  } finally { mcp.close(); }
});

test("#893 item 6: an advance between followSelector and the guard's later checks does not give the generic refusal", async () => {
  const f = await fixture(); process.env.AMEM_HOME = f.memoryDir;
  const first = f.prepare(); await f.advance(f.view({ [`project:${f.project}`]: first.inputSetHash }));
  const mcp = createMemoryMcp({ cwd: f.root, base: f.memoryDir, project: f.project });
  try {
    expect((await call(mcp)).ok).toBe(true);
    // fullGuard reads the alias log after followSelector settles; the advance lands there.
    const original = raceFs.readFileSync; let fired = false, busy = false;
    const reader = spyOn(raceFs, "readFileSync").mockImplementation(((...args: Parameters<typeof original>) => {
      if (!busy && !fired && typeof args[0] === "string" && args[0] === join(f.memoryDir, "aliases.jsonl")) { busy = true; try { publishChained(f, first.inputSetHash); } finally { busy = false; } fired = true; }
      return Reflect.apply(original, raceFs, args);
    }) as typeof original);
    let during: Awaited<ReturnType<typeof call>>;
    try { during = await call(mcp); } finally { reader.mockRestore(); }
    expect(fired).toBe(true);
    expect(during).not.toEqual({ ok: false, text: "memory operation unavailable" });
    expect((await call(mcp)).ok).toBe(true);
  } finally { mcp.close(); }
});

// #893 item 6 controls: reordering the guard keeps each of these a refusal, never followed and never read_busy.
for (const [name, change] of [
  ["an archive", (f: Awaited<ReturnType<typeof fixture>>) => { appendLifecycle(f.memoryDir, { op: "archive", key: f.project, actor: "person", machine: "m" }); }],
  ["a generation change", (f: Awaited<ReturnType<typeof fixture>>) => { const s = JSON.parse(readFileSync(join(f.memoryDir, "shards.json"), "utf8")); writeProfileJSON(join(f.memoryDir, "shards.json"), { ...s, generation: "8".repeat(32) }); }],
  ["a format change", (f: Awaited<ReturnType<typeof fixture>>) => { const s = JSON.parse(readFileSync(join(f.memoryDir, "shards.json"), "utf8")); writeProfileJSON(join(f.memoryDir, "shards.json"), { ...s, schema: s.schema === "agent-mem.shards/v3" ? "agent-mem.shards/v2" : "agent-mem.shards/v3" }); }],
  ["a phase change", (f: Awaited<ReturnType<typeof fixture>>) => { const s = JSON.parse(readFileSync(join(f.memoryDir, "shards.json"), "utf8")); writeProfileJSON(join(f.memoryDir, "shards.json"), { ...s, phase: "migrating" }); }],
] as const) test(`#893 item 6 control: ${name} after an advance still refuses the session`, async () => {
  const f = await fixture(); process.env.AMEM_HOME = f.memoryDir;
  const mcp = createMemoryMcp({ cwd: f.root, base: f.memoryDir, project: f.project });
  try {
    const registration = f.prepare(); await f.advance(f.view({ [`project:${f.project}`]: registration.inputSetHash }));
    expect((await call(mcp)).ok).toBe(true);
    change(f);
    const refused = await call(mcp);
    expect(refused.ok).toBe(false); expect(refused).not.toEqual({ ok: false, text: RECALL_BUSY_MESSAGE });
  } finally { mcp.close(); }
});

test("#893 review 4: a selector pair read torn by a finished advance is read again, not refused", async () => {
  const f = await fixture(); process.env.AMEM_HOME = f.memoryDir;
  const first = f.prepare(); await f.advance(f.view({ [`project:${f.project}`]: first.inputSetHash }));
  // The advance lands after profile.json is read and before shards.json, and leaves no intent or lock behind.
  const original = raceFs.readFileSync; let profileRead = false, fired = false, busy = false, next = "";
  const reader = spyOn(raceFs, "readFileSync").mockImplementation(((...args: Parameters<typeof original>) => {
    const file = args[0];
    if (!busy && !fired && file === join(f.memoryDir, "profile.json")) profileRead = true;
    else if (!busy && !fired && profileRead && file === join(f.memoryDir, "shards.json")) { busy = true; try { next = publishChained(f, first.inputSetHash); } finally { busy = false; } fired = true; }
    return Reflect.apply(original, raceFs, args);
  }) as typeof original);
  let revision: string;
  try { revision = readSelector(f.memoryDir).revision; } finally { reader.mockRestore(); }
  expect(fired).toBe(true); expect(revision).toBe(next);
});

test("#893 review 4 control: stable invalid selector metadata still refuses", async () => {
  const f = await fixture(); process.env.AMEM_HOME = f.memoryDir;
  const shards = JSON.parse(readFileSync(join(f.memoryDir, "shards.json"), "utf8"));
  writeProfileJSON(join(f.memoryDir, "shards.json"), { ...shards, selectorRevision: "0".repeat(64) });
  expect(() => readSelector(f.memoryDir)).toThrow();
});
