import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GenerationIndex } from "../src/memory/generation-index.ts";
import { SegmentReader, SegmentReadBudgetError } from "../src/memory/bridge.ts";
import { activateSyncPlacement } from "../src/memory/sync-placement-activation.ts";
import { placementActivationFixture } from "./fakes/sync-placement-activation.ts";
import { INDEX_VERSION, indexFileName } from "../src/memory/index-file.ts";
import { buildPublicPruneIndex, entryId, machineId, MEMORY_SCHEMA, MemoryStore, openShardStore, type Entry, type NoteInput } from "../src/memory/store.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { activatePublicPruneView } from "../src/memory/public-prune-activation.ts";
import { advancePublicPruneView } from "../src/memory/public-prune-advance.ts";
import { canonicalJSON, readSelector } from "../src/memory/generation.ts";
import { aliasedKeys, appendAlias, resolveShardProfile } from "../src/memory/shard.ts";
import { acquireMutation, type MutationHandle } from "../src/memory/mutation.ts";
import { applyPrune, planPrune, pruneId, pruneRowHash, type PruneRow } from "../src/memory/prune.ts";
import { realPath } from "../src/memory/platform.ts";
import { persistPublicPruneInput, preparePublicPruneInput } from "../src/memory/public-prune-inputs.ts";
import type { PublicPruneViewV1 } from "../src/memory/public-prune-view.ts";
import { publicPruneGraph } from "./fixtures/public-prune-graph.ts";

const NOW = Date.parse("2026-10-01T12:00:00.000Z"), now = () => NOW;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const PROJECT = publicPruneGraph().note.project, TASK = `${PROJECT}#1@1`, ALIAS = "curated-466-alias";
const note = (text: string, scope: "project" | "shared" = "project"): NoteInput =>
  ({ op: "note", project: PROJECT, scope, tier: "short", kind: "decision", peer: "person", source: "person", task: TASK, text, about: [] });

/** A sharded generation home; `v2` adds the public prune view the same way activation does. */
async function home(v2: boolean, rows = 2) {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-gen-index-"))); roots.push(root);
  const memoryDir = join(root, "memory"), graph = publicPruneGraph();
  const legacy = new MemoryStore({ home: root, now, screen: () => "keep" });
  const { id, at, machine, schema: _schema, ...body } = graph.note;
  legacy.importNote(body as NoteInput, at, { machine, expectedId: id });
  for (let index = 0; index < rows; index++) legacy.note({ ...note(`fixture row ${index}`), tier: "long" });
  legacy.close();
  await migrateShards({ memoryDir, generation: "7".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
  if (v2) await activatePublicPruneView({ memoryDir, mode: "apply", authorizedPerson: true, tty: true });
  const profile = resolveShardProfile(memoryDir, { project: PROJECT });
  const prepare = (proof = graph, previous: string | null = null) => {
    const target = resolveShardProfile(memoryDir, { project: PROJECT }), selected = readSelector(memoryDir);
    const binding = { realm: proof.manifest.realm, receivingGeneration: target.generation!, selectorRevision: selected.revision, inputSetHash: previous };
    return persistPublicPruneInput(preparePublicPruneInput({ dir: target.dir, binding, current: () => binding, input: proof.input }));
  };
  const view = (realms: Record<string, string>): PublicPruneViewV1 => ({ schema: "agent-mem.public-prune-view/v1", receivingGeneration: profile.generation!, realms });
  const advance = async (value: PublicPruneViewV1) => {
    const handles: MutationHandle[] = [];
    try {
      for (const dir of [...new Set([memoryDir, profile.dir])].sort()) { const handle = acquireMutation(dir, dir); if (handle) handles.push(handle); }
      return await advancePublicPruneView({ memoryDir, view: value, expectedRevision: readSelector(memoryDir).revision, mutations: handles });
    } finally { for (const handle of handles.reverse()) handle(); }
  };
  let initial: string | null = null;
  if (v2) { const first = prepare(); initial = first.inputSetHash; await advance(view({ [`project:${PROJECT}`]: initial })); }
  return { root, memoryDir, profile, initial, view, prepare, advance };
}

const open = (memoryDir: string, extra: Record<string, unknown> = {}) =>
  openShardStore({ memoryDir, project: PROJECT, now, screen: () => "promote", deferPromotions: true, ttlMs: 1000, ...extra });

test("#466 AC1: settle() publishes curated briefs once and promotes through the user overlay and alias shards", async () => {
  const f = await home(false);
  const store = open(f.memoryDir);
  const published = spyOn(MemoryStore.prototype as unknown as { publishCurated: () => void }, "publishCurated");
  const opened = new Set<object>(), kinds = new WeakMap<object, { shardKey?: string; shardUser?: boolean }>();
  const refresh = GenerationIndex.prototype.refresh, rebuild = GenerationIndex.prototype.rebuild;
  const seen = function (this: object & { profile: { shardKey?: string; shardUser?: boolean } }) { opened.add(this); kinds.set(this, this.profile); };
  GenerationIndex.prototype.refresh = function (this: GenerationIndex, ...args: Parameters<typeof refresh>) { seen.call(this); return refresh.apply(this, args); };
  GenerationIndex.prototype.rebuild = function (this: GenerationIndex, ...args: Parameters<typeof rebuild>) { seen.call(this); return rebuild.apply(this, args); };
  try {
    expect(store.profile.shardKey).toBe(PROJECT);
    expect(store.openedSyncTargets()).toHaveLength(2); // this shard plus its user overlay
    const session = "0123456789abcdef";
    const sourceId = store.note(note("project held decision"), { session });
    store.note(note("shared held decision", "shared"));
    store.list({ project: PROJECT }); // registers the handles that already exist
    const existing = new Set(opened);
    published.mockClear(); opened.clear();
    expect(store.settle(TASK, "person")).toBe(2);
    expect(published).toHaveBeenCalledTimes(1);
    // The publication reused this handle, so it indexed no second copy of this shard.
    expect([...opened].filter((handle) => !existing.has(handle) && kinds.get(handle)?.shardKey === PROJECT && !kinds.get(handle)?.shardUser)).toEqual([]);
    expect(store.list({ project: PROJECT }).filter((row) => row.task === TASK).every((row) => row.tier === "long")).toBe(true);
    expect(store.portableNotes(PROJECT).find(row => row.promotedFrom === sourceId)?.session).toBe(session);
  } finally {
    GenerationIndex.prototype.refresh = refresh; GenerationIndex.prototype.rebuild = rebuild;
    published.mockRestore(); store.close();
  }
});

test("#466 AC1: a reconciled store still publishes once for a settlement across its alias shards", async () => {
  const f = await home(false), machine = machineId(f.memoryDir).id;
  appendAlias(f.memoryDir, { alias: ALIAS, key: PROJECT, actor: "person", machine });
  expect(aliasedKeys(f.memoryDir, PROJECT)).toEqual([ALIAS]);
  const store = open(f.memoryDir, { reconcile: { canonical: PROJECT, aliases: [ALIAS] }, createAliases: true });
  const published = spyOn(MemoryStore.prototype as unknown as { publishCurated: () => void }, "publishCurated");
  try {
    store.note(note("project held decision"));
    published.mockClear();
    // Multi-project publication still opens a store per project; the settlement itself runs one publication (#466 plan).
    expect(store.settle(TASK, "person")).toBe(1);
    expect(published).toHaveBeenCalledTimes(1);
    expect(store.list({ project: PROJECT }).find((row) => row.task === TASK)?.tier).toBe("long");
  } finally { published.mockRestore(); store.close(); }
});

test("#466 AC3: a reopened v2 shard proves its stored foreign stamp instead of rebuilding every table", async () => {
  const f = await home(true);
  const first = open(f.memoryDir);
  const file = join(f.profile.dir, indexFileName(true));
  const stampOf = (db: Database) => (db.query("SELECT value FROM generation_state WHERE key='foreignStamp'").get() as { value: string } | null)?.value;
  const before = new Database(file);
  const stored = stampOf(before); before.close();
  expect(stored).toBeString();
  first.close();

  const rebuilds: (string | undefined)[] = [], rebuild = GenerationIndex.prototype.rebuild;
  GenerationIndex.prototype.rebuild = function (this: GenerationIndex, ...args: Parameters<typeof rebuild>) { rebuilds.push(this.profile.shardKey); return rebuild.apply(this, args); };
  try {
    const reopened = open(f.memoryDir);
    try {
      expect(rebuilds.filter((key) => key === PROJECT)).toEqual([]); // this shard proved its stamp; its user overlay may open fresh
      expect(reopened.list({ project: PROJECT }).length).toBeGreaterThan(0);
      const after = new Database(file), stamped = stampOf(after); after.close();
      expect(stamped).toBe(stored);
    } finally { reopened.close(); }
  } finally { GenerationIndex.prototype.rebuild = rebuild; }
});

test("#466: opening a v2 shard builds the current index without changing the old i4 index", async () => {
  const f = await home(true), old = join(f.profile.dir, indexFileName(true, 4)), current = join(f.profile.dir, indexFileName(true));
  for (const suffix of ["", "-wal", "-shm"]) rmSync(current + suffix, { force: true });
  const legacy = new Database(old, { create: true });
  legacy.run("PRAGMA user_version = 4");
  legacy.run("CREATE TABLE generation_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  legacy.query("INSERT INTO generation_state VALUES (?, ?)").run("legacy-only", "unchanged");
  legacy.close();
  const before = readFileSync(old), store = open(f.memoryDir);
  try { expect(store.list({ project: PROJECT }).length).toBeGreaterThan(0); } finally { store.close(); }
  expect(readFileSync(old)).toEqual(before);
  const built = new Database(current, { readonly: true });
  try {
    expect((built.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(INDEX_VERSION);
    expect((built.query("SELECT value FROM generation_state WHERE key='foreignStamp'").get() as { value: string } | null)?.value).toBe(f.initial!);
  } finally { built.close(); }
});

test("#466 AC3: incremental indexing equals rebuild() on v2 and v3, generation_state included", async () => {
  for (const v2 of [true, false]) {
    const f = await home(v2);
    const store = open(f.memoryDir);
    try {
      store.note(note("incremental decision"));
      store.settle(TASK, "person");
      const incremental = store.derivedTables();
      if (v2) expect(incremental.generation_state?.length).toBeGreaterThan(0);
      store.rebuild();
      expect(store.derivedTables()).toEqual(incremental);
      if (v2) {
        const stamped = new Database(join(f.profile.dir, indexFileName(true)));
        const value = (stamped.query("SELECT value FROM generation_state WHERE key='foreignStamp'").get() as { value: string }).value;
        stamped.close();
        expect((incremental.generation_state as { key: string; value: string }[]).some((row) => row.key === "foreignStamp" && row.value === value)).toBe(true);
      }
    } finally { store.close(); }
  }
});

test("#466 AC3: a one-line append skips the target rewrite and the foreign replay, and still equals rebuild()", async () => {
  for (const v2 of [true, false]) {
    const f = await home(v2);
    const store = open(f.memoryDir);
    const probe = v2 ? new Database(join(f.profile.dir, indexFileName(true))) : undefined;
    try {
      store.list({ project: PROJECT });
      const sentinel = () => !!probe?.query("SELECT 1 FROM generation_foreign_inputs WHERE id='sentinel-299'").get();
      const targets = () => (probe ? (probe.query("SELECT id FROM generation_targets ORDER BY id").all() as { id: string }[]) : []);
      probe?.query("INSERT OR REPLACE INTO generation_foreign_inputs VALUES ('sentinel-299')").run();
      const targetsBefore = targets();
      store.note(note("one line appended after the seed"));
      store.list({ project: PROJECT });
      if (v2) {
        expect(sentinel()).toBe(true); // neither stamp nor foreign membership moved: the proof was not replayed
        expect(targets()).toEqual(targetsBefore); // and no prune row arrived, so the reduction did not move either
        probe?.query("DELETE FROM generation_foreign_inputs WHERE id='sentinel-299'").run(); // the probe's own row must not reach the comparison
      }
      const incremental = store.derivedTables();
      store.rebuild();
      expect(store.derivedTables()).toEqual(incremental);
    } finally { probe?.close(); store.close(); }
  }
});

test("#466 AC3: a prune-row append still recomputes the reduction, restores the proof's targets and equals rebuild()", async () => {
  const f = await home(true);
  const store = open(f.memoryDir);
  const probe = new Database(join(f.profile.dir, indexFileName(true)));
  try {
    const expiring = { ...note("row the person prunes"), expires: new Date(NOW - 1000).toISOString() };
    const id = store.note(expiring);
    store.list({ project: PROJECT });
    const port = store.prunePort(), auth = { project: PROJECT, actor: "person" as const, authorize: () => true };
    const plan = planPrune(port, { cutoff: new Date(NOW).toISOString() }, auth);
    expect(plan.rows.map(row => row.payload.targets.map(target => target.id)).flat()).toContain(id);
    probe.query("INSERT OR REPLACE INTO generation_foreign_inputs VALUES ('sentinel-299')").run();
    expect(applyPrune(port, plan, auth).completed).toEqual([plan.rows[0]!.payload.id]);
    store.list({ project: PROJECT });
    const targets = (probe.query("SELECT id FROM generation_targets ORDER BY id").all() as { id: string }[]).map(row => row.id);
    expect(targets).toContain(id); // the reduction ran and pruned the expired row
    expect(!!probe.query("SELECT 1 FROM generation_foreign_inputs WHERE id='sentinel-299'").get()).toBe(true); // the stamp did not move, so only the proof's target tail ran
    probe.query("DELETE FROM generation_foreign_inputs WHERE id='sentinel-299'").run(); // the probe's own row must not reach the comparison
    const incremental = store.derivedTables();
    store.rebuild();
    expect(store.derivedTables()).toEqual(incremental);
  } finally { probe.close(); store.close(); }
});

test("#466 AC3: a row the committed proof names is never skipped, while an unrelated one is", async () => {
  const f = await home(true), store = open(f.memoryDir);
  const probe = new Database(join(f.profile.dir, indexFileName(true)));
  try {
    store.list({ project: PROJECT });
    const foreign = (probe.query("SELECT id FROM generation_foreign_rows ORDER BY id LIMIT 1").get() as { id: string } | null)?.id;
    if (!foreign) throw new Error("the fixture committed no foreign row");
    const index = (store as unknown as { generationIndex: GenerationIndex }).generationIndex;
    const satisfied = (id: string) => (index as unknown as { foreignBatchSatisfied(touched: readonly string[], resolved: { set: string | undefined }): boolean }).foreignBatchSatisfied([id], { set: undefined });
    expect(satisfied(foreign)).toBe(false); // a re-proved hash of this row is still the only thing that can refuse it
    expect(satisfied("0".repeat(32))).toBe(true);
  } finally { probe.close(); store.close(); }
});

test("#466 AC3: an append that moves nothing still refuses a damaged committed proof", async () => {
  const f = await home(true), store = open(f.memoryDir), probe = new Database(join(f.profile.dir, indexFileName(true)));
  const objects = join(f.profile.dir, "public-prune-objects"), damaged = join(f.root, "damaged-prune-object");
  try {
    expect(store.list({ project: PROJECT }).length).toBeGreaterThan(0);
    const [object] = readdirSync(objects);
    if (!object) throw new Error("the fixture committed no prune object");
    // Written by hand rather than through note(): a write publishes curated briefs, and that path reads the proof
    // too, which would refuse before the index was ever asked to.
    const { line } = probe.query("SELECT line FROM generation_rows ORDER BY id LIMIT 1").get() as { line: string };
    const body = JSON.parse(line) as Record<string, unknown>;
    delete body.id; body.text = "one unrelated line written while the committed proof is damaged"; body.at = new Date(NOW - 500).toISOString();
    const appended = canonicalJSON({ ...body, id: entryId(body as Parameters<typeof entryId>[0]) }) + "\n";
    renameSync(join(objects, object), damaged);
    try {
      appendFileSync(join(f.profile.dir, "local", `${store.machine.id}.jsonl`), appended);
      // The stamp still matches and the line names nothing the proof does, so the reduction and the row hashes are
      // rightly skipped; the proof's own files are read anyway, and their loss refuses here as it does on an
      // unchanged refresh and in rebuild().
      expect(() => store.list({ project: PROJECT })).toThrow();
    } finally { renameSync(damaged, join(objects, object)); }
    expect(store.list({ project: PROJECT }).length).toBeGreaterThan(0); // the restored proof reads again
  } finally { probe.close(); store.close(); }
});

test("#466 AC3: a prune waiting for its target row is reduced once that row arrives", async () => {
  const f = await home(true), store = open(f.memoryDir), probe = new Database(join(f.profile.dir, indexFileName(true)));
  const log = join(f.profile.dir, "local", `${store.machine.id}.jsonl`);
  const targets = () => (probe.query("SELECT id FROM generation_targets ORDER BY id").all() as { id: string }[]).map(row => row.id);
  try {
    store.list({ project: PROJECT });
    const { line } = probe.query("SELECT line FROM generation_rows ORDER BY id LIMIT 1").get() as { line: string };
    const at = new Date(NOW).toISOString(), expiredAt = new Date(NOW - 1000).toISOString();
    const body = JSON.parse(line) as Record<string, unknown>;
    delete body.id; body.at = at; body.expires = expiredAt; body.text = "the row a prune waits for";
    const entry = { ...body, id: entryId(body as Parameters<typeof entryId>[0]) } as unknown as Entry;
    const rowHash = pruneRowHash(entry);
    const prune: Omit<PruneRow, "id"> = { schema: "agent-mem.prune/v1", op: "prune", generation: f.profile.generation!, at, machine: store.machine.id, actor: "person", placement: "local", cutoff: at, targets: [{ id: entry.id, rowHash, expiredAt, basis: { kind: "note", id: entry.id, rowHash } }] };
    appendFileSync(log, canonicalJSON({ ...prune, id: pruneId(prune) }) + "\n");
    store.list({ project: PROJECT });
    expect(targets()).not.toContain(entry.id); // the prune is pending: neither its target nor its basis is indexed yet
    appendFileSync(log, canonicalJSON(entry) + "\n");
    store.list({ project: PROJECT });
    expect(targets()).toContain(entry.id); // the arriving row moved the reduction, so it was recomputed
  } finally { probe.close(); store.close(); }
});

test("#466 AC3: an unchanged refresh does not replay the foreign tables, while a new stamp does", async () => {
  const f = await home(true);
  const store = open(f.memoryDir);
  const file = join(f.profile.dir, indexFileName(true));
  const probe = new Database(file);
  const sentinel = () => !!probe.query("SELECT 1 FROM generation_foreign_inputs WHERE id='sentinel-466'").get();
  try {
    probe.query("INSERT OR REPLACE INTO generation_foreign_inputs VALUES ('sentinel-466')").run();
    store.list({ project: PROJECT });
    expect(sentinel()).toBe(true); // neither prunes nor the foreign stamp changed: no full-table rewrite
    const registration = f.prepare(publicPruneGraph({ note: { text: "second public prune view row" } }), f.initial);
    await f.advance(f.view({ [`project:${PROJECT}`]: registration.inputSetHash }));
    store.list({ project: PROJECT });
    expect(sentinel()).toBe(false); // the stamp moved, so the membership was replayed
  } finally { probe.close(); store.close(); }
});

test("#466 AC3: an unchanged refresh still refuses a shard whose committed foreign proof was damaged", async () => {
  const f = await home(true), store = open(f.memoryDir);
  const sets = join(f.profile.dir, "public-prune-input-sets"), moved = join(f.root, "damaged-committed-set");
  try {
    expect(store.list({ project: PROJECT }).length).toBeGreaterThan(0);
    const [name] = readdirSync(sets);
    if (!name) throw new Error("the fixture committed no foreign input set");
    renameSync(join(sets, name), moved);
    try {
      // The stamp still matches, so nothing is rewritten; the committed proof is re-read anyway and its loss refuses the read.
      expect(() => store.list({ project: PROJECT })).toThrow();
    } finally { renameSync(moved, join(sets, name)); }
    expect(store.list({ project: PROJECT }).length).toBeGreaterThan(0); // the restored proof reads again
  } finally { store.close(); }
});

test("#466 AC3: the witness stamp never moves the activation source hash", async () => {
  const f = await home(false);
  const before = buildPublicPruneIndex(f.profile); // the shard before it carries a public prune view
  await activatePublicPruneView({ memoryDir: f.memoryDir, mode: "apply", authorizedPerson: true, tty: true });
  const registration = f.prepare();
  await f.advance(f.view({ [`project:${PROJECT}`]: registration.inputSetHash }));
  const stamped = resolveShardProfile(f.memoryDir, { project: PROJECT });
  expect(stamped.foreignPruneFormat).toBeString();
  const after = buildPublicPruneIndex(stamped); // activation and every later rebuild write the stamp
  expect(after.sourceHash).toBe(before.sourceHash); // witness state, not a source row: activation must not move it
  const probe = new Database(join(f.profile.dir, indexFileName(true)));
  try { expect((probe.query("SELECT value FROM generation_state WHERE key='foreignStamp'").get() as { value: string } | null)?.value).toBeString(); }
  finally { probe.close(); }
});

test("task discovery reports a stale user overlay and catches up after its index lock is released", async () => {
  const f = await home(false), store = open(f.memoryDir);
  try {
    const overlay = store.openedSyncTargets().find(target => target.profile.shardUser)!;
    const task = `${PROJECT}#2@1`;
    const row = { ...note("arrived during lock", "shared"), schema: MEMORY_SCHEMA, machine: overlay.machine.id,
      at: new Date(NOW).toISOString(), tier: "long", task } as const;
    const lock = new Database(join(overlay.dir, indexFileName(false)));
    try {
      lock.run("BEGIN IMMEDIATE");
      appendFileSync(join(overlay.dir, "log", overlay.machine.id + ".jsonl"), JSON.stringify({ ...row, id: entryId(row) }) + "\n");
      expect(() => store.unsettledTaskKeys(PROJECT)).toThrow("Task discovery could not refresh a readable store. Another process may hold its index lock, or a segment may be unreadable. Retry the sweep later. If this persists, run amem doctor.");
    } finally { lock.close(); }
    expect(store.unsettledTaskKeys(PROJECT).keys).toContain(task);
  } finally { store.close(); }
}, 20_000);

test("#466 AC2: a held writer does not fail or empty a read, and the read marks itself stale as the legacy path does", async () => {
  const f = await home(true);
  const diagnostics: string[] = [], store = open(f.memoryDir, { log: (line: string) => diagnostics.push(line) });
  const sourceLog = join(store.dir, "log", `${store.machine.id}.jsonl`);
  /** The flag `MemoryStore` sets on a read whose index update failed, and the shared-v1 path's own stale signal. */
  const stale = () => (store as unknown as { stale: boolean }).stale;
  const lock = new Database(join(f.profile.dir, indexFileName(true)));
  lock.run("PRAGMA busy_timeout = 3000");
  try {
    store.note({ ...note("row that opens this shard's synced log"), tier: "long" });
    const before = store.list({ project: PROJECT }).map((row) => row.id);
    expect(before.length).toBeGreaterThan(0);
    expect(stale()).toBe(false);
    lock.run("BEGIN IMMEDIATE");
    lock.query("INSERT INTO generation_targets VALUES ('probe-466-held')").run();
    // A durable row no index can take while the writer holds the lock, written out of band so one busy_timeout is spent.
    const { id: _id, ...rest } = JSON.parse(readFileSync(sourceLog, "utf8").trim().split("\n").find((line) => (JSON.parse(line) as { tier?: string }).tier === "long")!) as Record<string, unknown>;
    const added = entryId({ ...rest, text: "written while the writer held the lock" } as never);
    appendFileSync(sourceLog, `${JSON.stringify({ ...rest, text: "written while the writer held the lock", id: added })}\n`);
    diagnostics.length = 0;
    let seen: string[] = [];
    expect(() => { seen = store.list({ project: PROJECT }).map((row) => row.id); }).not.toThrow();
    expect(seen).toEqual(before); // stale rows, never empty and never an escalated lock error
    expect(stale()).toBe(true); // the refusal is recorded, not swallowed into a read that looks current
    expect(diagnostics.filter((line) => line.startsWith("hub memory index not updated yet:"))).toHaveLength(1);
    lock.run("ROLLBACK");
    expect(store.list({ project: PROJECT }).map((row) => row.id)).toContain(added); // the next read catches up
    expect(stale()).toBe(false); // and the flag clears only on a read that took the index
  } finally { lock.close(); store.close(); }
}, 20000);

test("#466 AC2b: two store handles race note(), settle() and refresh() on v2 and v3 without database is locked, and both equal rebuild()", async () => {
  const ROUNDS = 40;
  for (const v2 of [true, false]) {
    const f = await home(v2);
    const barrier = join(f.root, `race-${v2 ? "v2" : "v3"}`);
    // The second handle lives in its own process, so the two handles really contend on one home's index and logs.
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "fakes/two-handle-race.ts"), f.memoryDir, PROJECT, TASK, barrier, String(ROUNDS)],
      { env: { ...process.env, HOME: f.root, AMEM_HOME: join(f.root, "isolated-amem"), AGENTHUB_HOME: join(f.root, "isolated-hub") }, stdout: "pipe", stderr: "pipe" });
    const store = open(f.memoryDir), failures: string[] = [];
    try {
      const deadline = Date.now() + 10000;
      while (!existsSync(`${barrier}.ready`)) { if (Date.now() > deadline || child.exitCode !== null) throw Error(`race child not ready: ${await new Response(child.stderr).text()}`); await Bun.sleep(2); }
      writeFileSync(`${barrier}.go`, "go");
      for (let round = 0; round < ROUNDS; round++) {
        for (const step of [() => store.note(note(`parent row ${round}`)), () => store.settle(TASK, "person"), () => store.refresh()]) {
          try { step(); } catch (error) { failures.push(String((error as Error)?.stack ?? error)); }
        }
        await Bun.sleep(0);
      }
      expect(await child.exited).toBe(0);
      failures.push(...(JSON.parse(readFileSync(`${barrier}.done`, "utf8")) as { failures: string[] }).failures);
      expect(failures.filter((line) => /database is locked/.test(line))).toEqual([]);
      expect(failures).toEqual([]);
      // Both handles converge on the full rebuild once the race is over.
      store.refresh();
      const incremental = store.derivedTables();
      const other = open(f.memoryDir);
      try { other.refresh(); expect(other.derivedTables()).toEqual(incremental); } finally { other.close(); }
      store.rebuild();
      expect(store.derivedTables()).toEqual(incremental);
      expect(store.list({ project: PROJECT }).some((row) => row.text === `child row ${ROUNDS - 1}`)).toBe(true);
    } finally { if (child.exitCode === null) child.kill(); await child.exited; store.close(); }
  }
}, 60000);


/** #470: a v2 shard whose active view holds no realm for it (activated, never advanced). */
async function noRealmHome() {
  const f = await home(false);
  await activatePublicPruneView({ memoryDir: f.memoryDir, mode: "apply", authorizedPerson: true, tty: true });
  expect(resolveShardProfile(f.memoryDir, { project: PROJECT }).foreignPruneFormat).toBeString();
  return f;
}
const suffixMachine = "9230000000000001";
function suffixLine(project: string, text: string, machine = suffixMachine) {
  const body = { ...note(text), project, tier: "long", schema: MEMORY_SCHEMA, machine, at: new Date(NOW).toISOString() } as const;
  return canonicalJSON({ ...body, id: entryId(body) }) + "\n";
}

function compareSuffix(store: MemoryStore, project: string, count: number) {
  const search = () => store.search("suffixneedle", { project, groupTasks: false, limit: 300 });
  const tables = store.derivedTables(), result = search();
  expect(result.hits).toHaveLength(count);
  store.rebuild();
  expect(store.derivedTables()).toEqual(tables);
  expect(search()).toEqual(result);
}

for (const version of ["v2", "v3"] as const) test(`#923 ${version} large suffix, partial line, completion and no-op match rebuild`, async () => {
  const f = await placementActivationFixture();
  try {
    if (version === "v3") expect((await activateSyncPlacement(f.options("apply"))).active).toBe(true);
    expect(readSelector(f.base).selector?.schema).toBe(`agent-mem.profile/${version}` as const);
    const store = openShardStore({ memoryDir: f.base, project: f.project, now, deferPromotions: true });
    try {
      const file = join(store.dir, "log", suffixMachine + ".jsonl");
      const large = Array.from({ length: 160 }, (_, i) => suffixLine(f.project, "suffixneedle " + i + " " + "index row ".repeat(160))).join("");
      const last = Buffer.from(suffixLine(f.project, "suffixneedle 끝"));
      const split = last.indexOf("끝") + 1;
      expect(split).toBeGreaterThan(1);
      let expected = Buffer.alloc(0);
      const step = (part: Buffer, count: number) => {
        if (part.length) appendFileSync(file, part);
        expected = Buffer.concat([expected, part]);
        store.refresh();
        compareSuffix(store, f.project, count);
        expect(readFileSync(file).equals(expected)).toBe(true);
      };
      step(Buffer.from(large), 160);
      step(last.subarray(0, split), 160);
      step(last.subarray(split), 161);
      step(Buffer.alloc(0), 161);
    } finally { store.close(); }
  } finally { f.close(); }
}, 60_000);

test("#923 generation lines preserve lossy UTF-8 and reject whitespace on refresh and rebuild", async () => {
  const f = await noRealmHome(), store = open(f.memoryDir);
  try {
    const file = join(store.dir, "log", suffixMachine + ".jsonl");
    const invalid = Buffer.alloc(1, 255), replacement = invalid.toString("utf8");
    const line = Buffer.from("\n" + suffixLine(PROJECT, "suffixneedle " + replacement));
    const at = line.indexOf(replacement);
    expect(at).toBeGreaterThan(0);
    const input = Buffer.concat([line.subarray(0, at), invalid, line.subarray(at + Buffer.byteLength(replacement))]);
    writeFileSync(file, input);
    store.refresh();
    compareSuffix(store, PROJECT, 1);
    expect(readFileSync(file)).toEqual(input);
    const before = store.derivedTables();
    appendFileSync(file, "  \t\n");
    for (const read of [() => store.refresh(), () => store.rebuild()]) {
      expect(read).toThrow("generation input unavailable");
      expect(store.derivedTables()).toEqual(before);
    }
  } finally { store.close(); }
});

test("#923 a changed database frontier discards the captured suffix and takes a fresh checkpoint", async () => {
  const f = await noRealmHome(), store = open(f.memoryDir), other = open(f.memoryDir);
  try {
    const file = join(store.dir, "log", suffixMachine + ".jsonl");
    const first = suffixLine(PROJECT, "suffixneedle first"), second = suffixLine(PROJECT, "suffixneedle second");
    writeFileSync(file, first);
    let reads = 0;
    class RacingReader extends SegmentReader {
      override read(...args: Parameters<SegmentReader["read"]>) {
        const input = super.read(...args);
        if (args[0] === file && ++reads === 1) {
          appendFileSync(file, second);
          other.refresh();
        }
        return input;
      }
    }
    (store as unknown as { generationIndex: GenerationIndex }).generationIndex.refresh(0, new RacingReader());
    expect(reads).toBe(2);
    expect(store.derivedTables()).toEqual(other.derivedTables());
    compareSuffix(store, PROJECT, 2);
    expect(readFileSync(file, "utf8")).toBe(first + second);
  } finally { other.close(); store.close(); }
});

for (const partial of [false, true]) test(`#1172 ${partial ? "a partial line" : "a full line"} appended between stat and open is captured and matches rebuild`, async () => {
  const f = await noRealmHome(), store = open(f.memoryDir);
  const index = (store as unknown as { generationIndex: { retainedTail: boolean } }).generationIndex;
  const file = join(store.dir, "log", suffixMachine + ".jsonl"), openFile = fs.openSync;
  const first = suffixLine(PROJECT, "suffixneedle first"), second = suffixLine(PROJECT, "suffixneedle second");
  const split = partial ? 40 : second.length;
  let appended = false;
  const spy = spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof openFile>) => {
    if (args[0] === file && !appended) { appended = true; appendFileSync(file, second.slice(0, split)); }
    return openFile(...args);
  }) as typeof openFile);
  try {
    writeFileSync(file, first);
    store.refresh();
    expect(appended).toBe(true);
    expect(index.retainedTail).toBe(partial);
    compareSuffix(store, PROJECT, partial ? 1 : 2);
    if (partial) {
      appendFileSync(file, second.slice(split));
      store.refresh();
      expect(index.retainedTail).toBe(false);
      compareSuffix(store, PROJECT, 2);
    }
    expect(readFileSync(file, "utf8")).toBe(first + second);
  } finally { spy.mockRestore(); store.close(); }
});

test("#923 an interrupted refresh publishes no rows or offsets, then reopening matches rebuild", async () => {
  const f = await noRealmHome(), store = open(f.memoryDir), observer = open(f.memoryDir);
  const first = join(store.dir, "log", suffixMachine + ".jsonl"), nextMachine = "9230000000000002";
  const second = join(store.dir, "log", nextMachine + ".jsonl");
  const initial = suffixLine(PROJECT, "suffixneedle first");
  const rest = Array.from({ length: 100 }, (_, i) => suffixLine(PROJECT, "suffixneedle " + i, nextMachine)).join("");
  const target = store as unknown as { apply(line: string, path: string): void };
  const apply = target.apply.bind(store), before = observer.derivedTables();
  let applied = 0;
  const hook = spyOn(target, "apply").mockImplementation((line, path) => {
    apply(line, path);
    if (++applied === 75) {
      expect(observer.derivedTables()).toEqual(before);
      throw Error("interrupted during suffix");
    }
  });
  try {
    writeFileSync(first, initial);
    writeFileSync(second, rest);
    expect(() => store.refresh()).toThrow("interrupted during suffix");
    expect(applied).toBe(75);
    expect(observer.derivedTables()).toEqual(before);
    expect(store.derivedTables()).toEqual(before);
  } finally { hook.mockRestore(); observer.close(); store.close(); }
  const reopened = open(f.memoryDir);
  try {
    compareSuffix(reopened, PROJECT, 101);
    expect(readFileSync(first, "utf8")).toBe(initial);
    expect(readFileSync(second, "utf8")).toBe(rest);
  } finally { reopened.close(); }
});

test("#923 rewrite and truncation of a committed prefix refuse without moving any table", async () => {
  const f = await noRealmHome(), store = open(f.memoryDir);
  try {
    const file = join(store.dir, "log", suffixMachine + ".jsonl");
    const first = suffixLine(PROJECT, "prefix A"), last = suffixLine(PROJECT, "prefix B");
    writeFileSync(file, first + last);
    store.refresh();
    const before = store.derivedTables();
    for (const bytes of [suffixLine(PROJECT, "prefix C") + last, first]) {
      writeFileSync(file, bytes);
      expect(() => store.refresh()).toThrow("person inspection required");
      expect(store.derivedTables()).toEqual(before);
      expect(readFileSync(file, "utf8")).toBe(bytes);
    }
  } finally { store.close(); }
});

test("#923 reserve the whole comparison before reading and keep returned bytes independent of the prefix cache", () => {
  const dir = mkdtempSync(join(tmpdir(), "amem-prefix-")); roots.push(dir);
  const file = join(dir, "prefix"), complete = "a".repeat(2 * 65536 + 7) + "\n";
  writeFileSync(file, complete);
  const short = new SegmentReader(2 * complete.length - 1);
  expect(() => short.read(file)).toThrow(SegmentReadBudgetError);
  expect(short.metrics().bytesRead).toBe(complete.length);
  const reader = new SegmentReader(), prior = { ...reader.read(file), source: "generation", path: "log/prefix.jsonl" };
  expect(reader.metrics().bytesRead).toBe(2 * complete.length);
  prior.bytes.fill(0);
  appendFileSync(file, "new\ntail");
  reader.resetMetrics();
  expect(reader.read(file, prior)).toMatchObject({ start: complete.length, tailBytes: 4, bytes: Buffer.from("new\n") });
  expect(reader.metrics()).toEqual({ bytesRead: 2 * complete.length + 12, bytesHashed: 4, coldChanged: 0 });
});

function countRebuilds<T>(work: () => T): { result: T; rebuilds: (string | undefined)[] } {
  const rebuilds: (string | undefined)[] = [], rebuild = GenerationIndex.prototype.rebuild;
  GenerationIndex.prototype.rebuild = function (this: GenerationIndex, ...args: Parameters<typeof rebuild>) { rebuilds.push(this.profile.shardKey); return rebuild.apply(this, args); };
  try { return { result: work(), rebuilds }; } finally { GenerationIndex.prototype.rebuild = rebuild; }
}

test("#470: a no-realm v2 shard with empty foreign tables reopens incrementally and still equals rebuild()", async () => {
  const f = await noRealmHome();
  const first = open(f.memoryDir);
  try { first.note(note("written before reopen")); } finally { first.close(); }
  const probe = new Database(join(f.profile.dir, indexFileName(true)));
  try { expect(probe.query("SELECT value FROM generation_state WHERE key='foreignStamp'").get()).toBeNull(); } finally { probe.close(); }
  const { result: reopened, rebuilds } = countRebuilds(() => open(f.memoryDir));
  try {
    expect(rebuilds.filter(key => key === PROJECT)).toEqual([]);
    reopened.note(note("written after reopen"));
    const incremental = reopened.derivedTables();
    reopened.rebuild();
    expect(reopened.derivedTables()).toEqual(incremental);
  } finally { reopened.close(); }
});

test("#470: a no-realm v2 shard holding foreign rows still replays on open", async () => {
  const f = await noRealmHome();
  open(f.memoryDir).close();
  const db = new Database(join(f.profile.dir, indexFileName(true)));
  try { db.query("INSERT INTO generation_foreign_inputs VALUES (?)").run("stale-foreign-input"); } finally { db.close(); }
  const { result: reopened, rebuilds } = countRebuilds(() => open(f.memoryDir));
  try {
    expect(rebuilds.filter(key => key === PROJECT).length).toBe(1);
    const after = new Database(join(f.profile.dir, indexFileName(true)));
    try { expect((after.query("SELECT COUNT(*) AS n FROM generation_foreign_inputs").get() as { n: number }).n).toBe(0); } finally { after.close(); }
  } finally { reopened.close(); }
});

test("#470: an unstamped v2 shard whose view holds a realm still rebuilds once and then holds the stamp", async () => {
  const f = await home(true);
  open(f.memoryDir).close();
  const file = join(f.profile.dir, indexFileName(true));
  const db = new Database(file);
  try { db.run("DELETE FROM generation_state WHERE key='foreignStamp'"); } finally { db.close(); }
  const { result: reopened, rebuilds } = countRebuilds(() => open(f.memoryDir));
  reopened.close();
  expect(rebuilds.filter(key => key === PROJECT).length).toBe(1);
  const stamped = new Database(file);
  try { expect((stamped.query("SELECT value FROM generation_state WHERE key='foreignStamp'").get() as { value: string } | null)?.value).toBe(f.initial!); } finally { stamped.close(); }
  const { result: again, rebuilds: second } = countRebuilds(() => open(f.memoryDir));
  again.close();
  expect(second.filter(key => key === PROJECT)).toEqual([]);
});
