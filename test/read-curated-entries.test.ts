import { afterEach, expect, test } from "bun:test";
import { appendFileSync, lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendLifecycle } from "../src/memory/lifecycle.ts";
import { memoryGitSync } from "../src/memory/platform.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { readCuratedEntries, setReadCuratedAfterReadHook } from "../src/memory/read-curated-entries.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { MemoryStore, openShardStore, type View } from "../src/memory/store.ts";
import { indexFileName } from "../src/memory/index-file.ts";
import { shardKeyHash } from "../src/memory/shard.ts";

// #680: a read-only curated lookup by id. Every test snapshots the whole home before and after, including -wal and -shm files.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const allow = { screen: async () => true };

/** Every path under the home with its type, size, mode, mtime and ctime (ns). */
function tree(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name), stat = lstatSync(path, { bigint: true }), rel = prefix + name;
    out.push(`${rel} ${stat.isDirectory() ? "d" : stat.isSymbolicLink() ? "l" : "f"} ${stat.size} ${stat.mode} ${stat.mtimeNs} ${stat.ctimeNs}`);
    if (stat.isDirectory()) out.push(...tree(path, rel + "/"));
  }
  return out;
}

interface Fixture { root: string; base: string; project: string; other: string; ids: Record<string, string> }
async function fixture(sharded: boolean): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), "amem-read-curated-")), base = join(root, "memory"), previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = base;
  cleanup.push(() => { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; rmSync(root, { recursive: true, force: true }); });
  expect(memoryGitSync(["init", "--quiet", root], { encoding: "utf8" }).status).toBe(0);
  const project = memoryProjectKey(root), other = "github.com/fixture/archived";
  const store = new MemoryStore({ memoryDir: base, deferPromotions: true });
  const note = (text: string, key = project) => store.note({ op: "note", project: key, scope: "project", tier: "long", kind: "contract", text, peer: "person", source: "person", about: [] });
  const ids: Record<string, string> = {
    live: note("live contract about durable witnesses"),
    forgotten: note("forgotten contract"),
    old: note("old contract replaced later"),
    secret: note("contract the host policy declines"),
    archived: note("contract of an archived project", other),
  };
  ids.replacement = note("replacement contract");
  store.supersede(ids.old!, ids.replacement, "person", project);
  store.forget(ids.forgotten!, "person", project);
  store.close();
  appendLifecycle(base, { op: "archive", key: other, actor: "person", machine: "fixture" });
  if (sharded) await migrateShards({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
  // Warm each store once so its index is current, as a person's own reads leave it.
  for (const key of sharded ? [project, other] : [undefined]) {
    const reader = key === undefined ? new MemoryStore({ memoryDir: base, deferPromotions: true }) : openShardStore({ memoryDir: base, project: key, deferPromotions: true, lifecycle: "ignore" });
    reader.list({ limit: 10 }); reader.close();
  }
  return { root, base, project, other, ids };
}
function storeView(f: Fixture, sharded: boolean, id: string | undefined, key = f.project): View | undefined {
  if (id === undefined) return undefined;
  const store = sharded ? openShardStore({ memoryDir: f.base, project: key, deferPromotions: true, lifecycle: "ignore" }) : new MemoryStore({ memoryDir: f.base, deferPromotions: true });
  try { return store.get(id, key); } finally { store.close(); }
}

for (const sharded of [false, true]) {
  const profile = sharded ? "a migrated split home" : "a shared-v1 home";

  test(`#680: lookups on ${profile} match MemoryStore and leave the home byte- and mtime-identical`, async () => {
    const f = await fixture(sharded);
    const expectedLive = storeView(f, sharded, f.ids.live!), expectedReplacement = storeView(f, sharded, f.ids.replacement!);
    const before = tree(f.base);
    const result = await readCuratedEntries(f.base, Object.values(f.ids), { policy: { screen: async (value) => (value as View).id !== f.ids.secret } });
    expect(tree(f.base)).toEqual(before);
    expect(result.incomplete).toBe(false);
    expect([...result.entries.keys()].sort()).toEqual([f.ids.live!, f.ids.replacement!].sort());
    expect(result.entries.get(f.ids.live!)).toEqual(expectedLive!);
    expect(result.entries.get(f.ids.replacement!)).toEqual(expectedReplacement!);
    // Forgotten, superseded and policy-declined ids are absent, and the archived project is skipped unless asked for.
    for (const gone of [f.ids.forgotten, f.ids.old, f.ids.secret, f.ids.archived]) expect(result.entries.has(gone!)).toBe(false);
    const archived = await readCuratedEntries(f.base, [f.ids.archived!], { policy: allow, includeArchived: true });
    expect(tree(f.base)).toEqual(before);
    expect(archived.entries.get(f.ids.archived!)?.text).toBe("contract of an archived project");
  }, 60_000);

  test(`#680: a stale index on ${profile} returns incomplete without being refreshed`, async () => {
    const f = await fixture(sharded);
    // Another writer appends a note; the index is now behind its log.
    const writer = sharded ? openShardStore({ memoryDir: f.base, project: f.project, deferPromotions: true }) : new MemoryStore({ memoryDir: f.base, deferPromotions: true });
    writer.close();
    // The store's own synced log: the shard's in a split home, the home's in shared-v1.
    const logDir = sharded ? join(f.base, "projects", shardKeyHash(f.project), "log") : join(f.base, "log");
    const segment = join(logDir, readdirSync(logDir).find(name => name.endsWith(".jsonl")) ?? "fixture.jsonl");
    appendFileSync(segment, "{\"op\":\"note\"}\n");
    const before = tree(f.base);
    const result = await readCuratedEntries(f.base, [f.ids.live!], { policy: allow });
    expect(result.incomplete).toBe(true);
    expect(tree(f.base)).toEqual(before);
  }, 60_000);
}

test("#680: a cold, never-opened home returns empty and creates nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "amem-read-curated-cold-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const base = join(root, "memory");
  expect(await readCuratedEntries(base, ["abc123"], { policy: allow })).toEqual({ entries: new Map(), incomplete: false });
  expect(readdirSync(root)).toEqual([]);
});

test("#680: an absent index or one of another version is incomplete, never rebuilt", async () => {
  const f = await fixture(false);
  const index = join(f.base, indexFileName(false));
  for (const suffix of ["", "-wal", "-shm"]) rmSync(index + suffix, { force: true });
  const before = tree(f.base);
  expect((await readCuratedEntries(f.base, [f.ids.live!], { policy: allow })).incomplete).toBe(true);
  expect(tree(f.base)).toEqual(before);
});

test("#680: pending WAL frames make the answer incomplete: even a readonly open would write -shm, and an immutable one would miss them", async () => {
  const f = await fixture(false);
  const index = join(f.base, indexFileName(false));
  // A writer that never checkpoints: its frames live only in the -wal file.
  const writer = new MemoryStore({ memoryDir: f.base, deferPromotions: true });
  const fresh = writer.note({ op: "note", project: f.project, scope: "project", tier: "long", kind: "decision", text: "decision held in the wal", peer: "person", source: "person", about: [] });
  writer.list({ limit: 5 });
  try {
    expect(lstatSync(`${index}-wal`, { throwIfNoEntry: false })?.size ?? 0).toBeGreaterThan(0);
    const before = tree(f.base);
    const result = await readCuratedEntries(f.base, [fresh], { policy: allow });
    expect(result).toEqual({ entries: new Map(), incomplete: true });
    expect(tree(f.base)).toEqual(before);
  } finally { writer.close(); }
});

test("#680: bounds, gates and refusals", async () => {
  const f = await fixture(false);
  await expect(readCuratedEntries(f.base, Array.from({ length: 257 }, (_, i) => `id${i}`), { policy: allow })).rejects.toThrow("at most 256 ids");
  await expect(readCuratedEntries(f.base, [f.ids.live!], { policy: allow, maxRows: 0 })).rejects.toThrow("maxRows");
  expect((await readCuratedEntries(f.base, [f.ids.live!, f.ids.replacement!], { policy: allow, maxRows: 1 })).entries.size).toBe(1);
  expect((await readCuratedEntries(f.base, [`mem:${f.ids.live!}`], { policy: allow })).entries.has(f.ids.live!)).toBe(true);
  writeFileSync(join(f.base, "purge-intent.json"), "{}");
  await expect(readCuratedEntries(f.base, [f.ids.live!], { policy: allow })).rejects.toThrow("purge is pending");
  rmSync(join(f.base, "purge-intent.json"));
  writeFileSync(join(f.base, "formats.json"), JSON.stringify([{ surface: "curated", minReader: "999.0.0", since: "2026-11-29" }]));
  await expect(readCuratedEntries(f.base, [f.ids.live!], { policy: allow })).rejects.toThrow("format floor");
});

test("#680 review: a write that lands between the immutable read and its recheck drops that read as incomplete", async () => {
  const f = await fixture(false);
  const writer = new MemoryStore({ memoryDir: f.base, deferPromotions: true });
  let wrote = false;
  setReadCuratedAfterReadHook(() => {
    if (wrote) return; wrote = true;
    // A writer starts during the read and indexes (and may checkpoint) into the main file.
    writer.note({ op: "note", project: f.project, scope: "project", tier: "long", kind: "contract", text: "written during the read", peer: "person", source: "person", about: [] });
    writer.list({ limit: 5 });
  });
  try {
    expect(await readCuratedEntries(f.base, [f.ids.live!], { policy: allow })).toEqual({ entries: new Map(), incomplete: true });
    expect(wrote).toBe(true);
  } finally { setReadCuratedAfterReadHook(undefined); writer.close(); }
  // Undisturbed, the same lookup is complete.
  expect((await readCuratedEntries(f.base, [f.ids.live!], { policy: allow })).incomplete).toBe(false);
});
