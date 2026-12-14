import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import * as liveState from "../src/memory/live-state.ts";
import { appendAlias } from "../src/memory/aliases.ts";
import { migrate } from "../src/memory/migrate.ts";
import { realPath } from "../src/memory/platform.ts";
import { activatePublicPruneView } from "../src/memory/public-prune-activation.ts";
import { applyPrune, planPrune } from "../src/memory/prune.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { createSearchLifecycle, entryId, MEMORY_SCHEMA, MemoryStore, openShardStore, RecallBusyError, type NoteEntry, type NoteInput, type View } from "../src/memory/store.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const project = "github.com/example/lifecycle";
const page = { project, query: "needle", order: "id" as const, limit: 1 };
const note = (text: string, extra: Partial<NoteInput> = {}): NoteInput => ({
  op: "note", project, scope: "project", tier: "long", kind: "finding", peer: "person", source: "person", text, about: [], ...extra,
});
function fixture() {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-search-lifecycle-"))), memoryDir = join(root, "memory");
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const clock = { now: Date.parse("2026-11-01T12:00:00.000Z") };
  const options = { memoryDir, now: () => clock.now, deferPromotions: true, screen: () => "promote" as const };
  const scope = createSearchLifecycle();
  cleanup.push(() => scope.close());
  return { root, memoryDir, clock, options, scope };
}
function keep(store: MemoryStore) { cleanup.push(() => store.close()); return store; }
async function generation() {
  const f = fixture();
  new MemoryStore(f.options).close();
  await migrate({ memoryDir: f.memoryDir, generation: "c".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
  return { ...f, store: keep(new MemoryStore(f.options)) };
}

for (const writer of ["same store", "separate process"]) test(`next search page sees forget, supersede and insert from the ${writer}`, () => {
  const { root, options, scope } = fixture(), store = keep(new MemoryStore(options));
  const at = new Date(options.now()).toISOString();
  // Reserve the highest ID so the later insert is guaranteed to fall after the cursor.
  const items = Array.from({ length: 5 }, (_, i) => {
    const input = note(`needle row ${i}`);
    return { input, id: entryId({ schema: MEMORY_SCHEMA, at, machine: "claude-mem", ...input }) };
  }).sort((a, b) => a.id.localeCompare(b.id));
  const inserted = items.pop()!;
  for (const row of items) store.importNote(row.input, at, { expectedId: row.id });
  store.refresh();
  const first = scope.run(() => store.readPage(page));
  expect(first.rows.map(row => row.id)).toEqual([items[0]!.id]);
  const gone = items[1]!.id, old = items[2]!.id, replacement = items[3]!.id;
  if (writer === "same store") {
    expect(store.forget(gone, "person", project)?.id).toBe(gone);
    expect(store.supersede(old, replacement, "person", project)).toBe(true);
    expect(store.importNote(inserted.input, at).id).toBe(inserted.id);
    store.refresh();
  } else {
    const edit = `
      import { MemoryStore } from ${JSON.stringify(join(import.meta.dir, "../src/memory/store.ts"))};
      const { gone, old, replacement, inserted, at, project } = ${JSON.stringify({ gone, old, replacement, inserted, at, project })};
      const store = new MemoryStore({ memoryDir: process.env.AMEM_HOME, deferPromotions: true });
      try {
        if (!store.forget(gone, "person", project) || !store.supersede(old, replacement, "person", project)) throw Error("edit failed");
        store.importNote(inserted.input, at, { expectedId: inserted.id });
        store.refresh();
      } finally { store.close(); }
    `;
    const child = Bun.spawnSync([process.execPath, "-e", edit], { cwd: root, timeout: 15000, stdout: "pipe", stderr: "pipe",
      env: { ...process.env, HOME: root, AGENTHUB_HOME: root, AMEM_HOME: options.memoryDir } });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
  }
  const rest = { ...page, after: first.next!, limit: 8 };
  const next = scope.run(() => store.readPage(rest));
  expect(next).toEqual(store.readPage(rest));
  expect(next.rows.map(row => row.id)).toEqual([replacement, inserted.id]);
  expect(next.rows[0]!.supersedes).toEqual([old]);
});

test("expiry between search pages revives the original even when its replacement is outside the query", async () => {
  const { store, clock, scope } = await generation();
  const ids = [0, 1, 2].map(i => store.note(note(`needle expiry ${i}`))).sort();
  const old = ids[1]!, expiring = ids[2]!;
  const replacement = store.note(note("unmatched replacement", { project: "other", scope: "shared" }));
  expect(store.supersede(old, replacement, "person", project)).toBe(true);
  expect(store.demote(replacement, "person", project, new Date(clock.now + 1000).toISOString())?.id).toBe(replacement);
  expect(store.demote(expiring, "person", project, new Date(clock.now + 2000).toISOString())?.id).toBe(expiring);
  const first = scope.run(() => store.readPage(page));
  expect(first.next?.id).toBe(ids[0]!);
  const rest = { ...page, after: first.next!, limit: 8 };
  expect(store.readPage(rest).rows.map(row => row.id)).toEqual([expiring]);
  const revision = store.recallRevision();
  clock.now += 1000;
  const revived = scope.run(() => store.readPage(rest));
  expect(revived).toEqual(store.readPage(rest));
  expect(revived.rows.map(row => row.id)).toEqual([old, expiring]);
  clock.now += 1000;
  const next = scope.run(() => store.readPage(rest));
  expect(store.recallRevision()).toBe(revision);
  expect(next).toEqual(store.readPage(rest));
  expect(next.rows.map(row => row.id)).toEqual([old]);
  clock.now -= 2000;
  expect(scope.run(() => store.readPage(rest)).rows.map(row => row.id)).toEqual([expiring]);
});

test("a hidden deadline invalidates the fold, and full views neither read nor populate it", async () => {
  const { store, scope, clock } = await generation();
  const id = store.note(note("needle current"));
  const hidden = store.note(note("expired while hidden", { tier: "short", expires: new Date(clock.now + 1000).toISOString() }));
  expect(store.forget(hidden, "person")?.id).toBe(hidden);
  const full = () => (store as unknown as { views(): View[] }).views();
  const read = () => scope.run(() => store.readPage(page));
  const fold = spyOn(liveState, "foldLiveState");
  try {
    expect(scope.run(full).map(row => row.id)).toEqual([id]);
    read();
    expect(scope.run(full)[0]?.text).toBe("needle current");
    read();
    expect(fold).toHaveBeenCalledTimes(3);
    clock.now += 1000;
    expect(read().rows[0]?.id).toBe(id);
    expect(fold).toHaveBeenCalledTimes(4);
  } finally { fold.mockRestore(); }
});

test("a durable generation prune invalidates the page even before the reader's own deadline", async () => {
  const { store, options, clock, scope } = await generation();
  const expires = new Date(clock.now + 1000).toISOString();
  const ids = [0, 1].map(i => store.note(note(`needle prune ${i}`, { tier: "short", expires }))).sort();
  const writer = keep(new MemoryStore({ ...options, now: () => clock.now + 2000 }));
  const first = scope.run(() => store.readPage(page));
  expect(first.next?.id).toBe(ids[0]!);
  const rest = { ...page, after: first.next! }, revision = store.recallRevision();
  expect(store.readPage(rest).rows.map(row => row.id)).toEqual([ids[1]!]);
  const auth = { project, actor: "person" as const, authorize: () => true };
  const port = writer.prunePort();
  applyPrune(port, planPrune(port, { cutoff: expires, targets: [ids[1]!] }, auth), auth);
  const next = scope.run(() => store.readPage(rest));
  expect(store.recallRevision()).not.toBe(revision);
  expect(next).toEqual(store.readPage(rest));
  expect(next.rows).toEqual([]);
});

test("search pages match uncached reads across a user overlay, an alias and promoted copies", async () => {
  const { memoryDir, options, scope } = fixture(), alias = "lifecycle-old";
  const seed = new MemoryStore(options);
  let old: string, shared: string, copy: string;
  try {
    old = seed.note(note("needle original"));
    shared = seed.note(note("needle shared", { scope: "shared" }));
    expect(seed.supersede(old, shared, "person", project)).toBe(true);
    const short = seed.note(note("needle alias", { project: alias, tier: "short" }));
    copy = seed.promote(short, "person", alias)!;
    expect(copy).toBeDefined();
    expect(copy).not.toBe(short);
  } finally { seed.close(); }
  await migrateShards({ memoryDir, generation: "d".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
  appendAlias(memoryDir, { alias, key: project, actor: "person", machine: "fixture" });
  const store = keep(openShardStore({ ...options, project, reconcile: { canonical: project, aliases: [alias] } }));
  const scan = () => {
    const ids: string[] = [];
    let after: ReturnType<MemoryStore["readPage"]>["next"];
    do {
      const window = { ...page, after };
      const result = scope.run(() => store.readPage(window));
      expect(result).toEqual(store.readPage(window));
      for (const row of result.rows) { expect(row.project).toBe(project); ids.push(row.id); }
      after = result.next;
    } while (after);
    return ids;
  };
  expect(scan()).toEqual([copy, shared].sort());
  const user = keep(openShardStore({ ...options, user: true }));
  // Commit a change to the overlay after the revision check, before reading metadata and bodies.
  // The in-flight page still sees the shared replacement. The next page must see the forget.
  const fresh = createSearchLifecycle();
  const reader = store as unknown as { searchRevision(stores: readonly MemoryStore[]): string };
  const revision = reader.searchRevision.bind(reader);
  const check = spyOn(reader, "searchRevision").mockImplementationOnce(stores => {
    const token = revision(stores);
    expect(user.forget(shared, "person")?.id).toBe(shared);
    return token;
  });
  try {
    const during = fresh.run(() => store.readPage({ ...page, limit: 10 }));
    expect(during.rows.map(row => row.id)).toEqual([copy, shared].sort());
    expect(check).toHaveBeenCalledTimes(1);
  } finally { check.mockRestore(); fresh.close(); }
  expect(scan()).toEqual([copy, old].sort());
  const previous = keep(openShardStore({ ...options, project: alias }));
  expect(previous.forget(copy, "person", alias)?.id).toBe(copy);
  expect(scan()).toEqual([old]);
});

function pagedFixture() {
  const { root, memoryDir: base } = fixture();
  const writer = new MemoryStore({ memoryDir: base, deferPromotions: true });
  const rows = Array.from({ length: 290 }, (_, i) => {
    const body: Omit<NoteEntry, "id"> = { schema: MEMORY_SCHEMA, op: "note", at: "2026-01-01T00:00:00.000Z",
      machine: writer.machine.id, project, scope: "project", tier: "long", kind: "finding", peer: "person",
      text: i === 0 ? "foldneedle uniqueforgotten" : `foldneedle ordinary row ${i}`, about: [], source: "person" };
    return { ...body, id: entryId(body) };
  });
  writeFileSync(join(writer.dir, "log", writer.machine.id + ".jsonl"), rows.map(row => JSON.stringify(row)).join("\n") + "\n", { mode: 0o600 });
  writer.rebuild();
  return { root, base, project, writer, rows };
}

for (const sharded of [false, true]) test(`interleaved searches fold once each and screen every row (${sharded ? "sharded" : "shared-v1"})`, async () => {
  const f = pagedFixture();
  f.writer.close();
  if (sharded) {
    await migrateShards({ memoryDir: f.base, generation: "e".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
    await activatePublicPruneView({ memoryDir: f.base, mode: "apply", authorizedPerson: true, tty: true });
  }
  let enter!: () => void, release!: () => void, screened = 0;
  const entered = new Promise<void>(resolve => { enter = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const session = createMemoryMcp({ cwd: f.root, base: f.base, project: f.project, policy: { host: { screen: async value => {
    if ((value as { text?: string })?.text?.startsWith("foldneedle")) {
      if (++screened === 1) { enter(); await gate; }
    }
    return true;
  } } } });
  const fold = spyOn(liveState, "foldLiveState");
  const search = async () => (await session.tools.amem_search({ query: "foldneedle", includeCapture: false, limit: 20 }) as { hits: { view: View }[] }).hits.map(h => h.view.id);
  try {
    const first = search();
    await Promise.race([entered, first.then(() => { throw Error("search did not reach the row screen"); })]);
    expect(fold).toHaveBeenCalledTimes(1);
    const second = await search();
    expect(second).toHaveLength(20);
    expect(fold).toHaveBeenCalledTimes(2);
    release();
    expect(await first).toEqual(second);
    expect(screened).toBe(2 * f.rows.length);
    expect(fold).toHaveBeenCalledTimes(2);
    expect(await search()).toEqual(second);
    expect(fold).toHaveBeenCalledTimes(3);
  } finally { release(); fold.mockRestore(); session.close(); }
}, 30_000);

test("#870 nested search scopes restore after throws and reject async work without leaking into ordinary reads", () => {
  const f = pagedFixture(), outer = createSearchLifecycle(), inner = createSearchLifecycle();
  const read = () => f.writer.readPage({ project: f.project, limit: 1 });
  const fold = spyOn(liveState, "foldLiveState");
  try {
    outer.run(() => {
      read();
      expect(() => inner.run(() => { read(); throw Error("stop"); })).toThrow("stop");
      expect(() => inner.run(async () => read())).toThrow("synchronous");
      read();
    });
    expect(fold).toHaveBeenCalledTimes(2);
    read();
    expect(fold.mock.calls.length).toBeGreaterThan(2);
    outer.close();
    expect(() => outer.run(read)).toThrow("closed");
  } finally { fold.mockRestore(); outer.close(); inner.close(); f.writer.close(); }
});

test("#870 a write during screening still refuses the mixed MCP result and a new call reads fresh", async () => {
  const f = pagedFixture();
  let changed = false;
  const session = createMemoryMcp({ cwd: f.root, base: f.base, project: f.project, policy: { host: { screen: async value => {
    if (!changed && (value as { text?: string })?.text?.startsWith("foldneedle")) {
      changed = true;
      f.writer.forget(f.rows[0]!.id, "person");
    }
    return true;
  } } } });
  try {
    await expect(session.tools.amem_search({ query: "foldneedle", includeCapture: false })).rejects.toBeInstanceOf(RecallBusyError);
    expect(changed).toBe(true);
    expect(await session.tools.amem_search({ query: "uniqueforgotten", includeCapture: false })).toMatchObject({ hits: [] });
  } finally { session.close(); f.writer.close(); }
}, 30_000);
