import { afterEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { checkedEntry } from "../src/memory/bridge.ts";
import { PREFERENCE_MIN_READER } from "../src/memory/formats.ts";
import { migrate } from "../src/memory/migrate.ts";
import { decodeShardPack, encodeShardPacks } from "../src/memory/shard-sync-format.ts";
import { captureSessionKey } from "../src/memory/capture-input.ts";
import { syncOutboundContent } from "../src/memory/sync-screen.ts";
import { exportProject } from "../src/memory/project-export.ts";
import { importProject } from "../src/memory/project-import.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { appendAlias, ensureShardDescriptor, shardDir } from "../src/memory/shard.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { entryId, MEMORY_SCHEMA, MemoryStore, openShardStore, type NoteEntry, type NoteInput } from "../src/memory/store.ts";
import { authoredLogs } from "./contract/replay.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
function home(name: string): { dir: string; base: string } {
  const dir = mkdtempSync(join(tmpdir(), `amem-${name}-`));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, base: join(dir, "memory") };
}
const project = "github.com/o/portable";
function populate(dir: string, base: string): MemoryStore {
  ensureShardDescriptor(base, project);
  const store = new MemoryStore({ home: dir, deferPromotions: true });
  cleanup.push(() => store.close());
  store.note({ op: "note", project, scope: "project", tier: "long", kind: "decision", peer: "kimi", source: "person", title: "Portable decision", text: "Keep the original entry identity.", about: ["path:src/memory/store.ts"] });
  return store;
}

type Storage = "legacy" | "generation";
async function portableHome(storage: Storage) {
  const { dir, base } = home("portable-relations");
  ensureShardDescriptor(base, project);
  if (storage === "generation") {
    new MemoryStore({ memoryDir: base, deferPromotions: true }).close();
    await migrate({ memoryDir: base, mode: "apply", generation: "a".repeat(32), authorizedPerson: true, tty: true });
  }
  let now = Date.parse("2025-01-01T00:00:00.000Z");
  const store = new MemoryStore({ memoryDir: base, deferPromotions: true, now: () => now });
  cleanup.push(() => store.close());
  expect(store.profile.kind).toBe(storage === "legacy" ? "shared-v1" : "generation");
  const note = (text: string, extra: Partial<NoteInput> = {}) => store.note({ op: "note", project, scope: "project",
    tier: "short", kind: "decision", peer: "person", source: "person", text, about: [], ...extra });
  const file = join(dir, "portable.jsonl");
  return { store, note, file, dir, base, advance() { now += 2000; } };
}

function seedStored(store: MemoryStore, row: NoteEntry) {
  const { schema: _schema, id, at, machine, ...note } = row;
  expect(store.importNote(note, at, { machine, expectedId: id })).toEqual({ id, added: true });
  store.refresh();
}

const raisePreference = `amem formats raise curated ${PREFERENCE_MIN_READER}`;
const preferenceRefusal = `a preference note needs a curated or home format floor of at least ${PREFERENCE_MIN_READER}`;
function preferenceFloor(base: string, surface: "curated" | "home") {
  writeFileSync(join(base, "formats.json"), JSON.stringify([{ surface, minReader: PREFERENCE_MIN_READER, since: "2026-11-11" }]));
}

for (const storage of ["legacy", "generation"] as const) {
  test(`#1291 ${storage} a late preference refuses the whole batch before the first append`, async () => {
    const { store, dir, base } = await portableHome(storage);
    const at = "2024-12-31T00:00:00.000Z";
    const rows = [noteBody({ at, kind: "decision", text: "Ordinary first" }),
      noteBody({ at, kind: "preference", peer: "person", text: "Prefer short answers" })];
    const opts = { project, from: await craftedFile(dir, "ordered.jsonl", rows), policy: () => true };
    const before = authoredLogs(store.dir);
    const preview = await importProject(store, opts);
    expect(preview).toMatchObject({ wouldAdd: 2, added: 0 });
    expect(authoredLogs(store.dir)).toEqual(before);
    await expect(importProject(store, { ...opts, confirm: true })).rejects.toThrow(preferenceRefusal);
    expect(authoredLogs(store.dir)).toEqual(before);
    expect(preview.warnings).toContainEqual(expect.stringContaining(raisePreference + " --confirm"));
    expect(preview.warnings.join(" ")).not.toContain(base);
    expect(existsSync(join(base, "formats.json"))).toBe(false);

    preferenceFloor(base, storage === "legacy" ? "curated" : "home");
    expect((await importProject(store, opts)).warnings.join(" ")).not.toContain(raisePreference);
    expect(await importProject(store, { ...opts, confirm: true })).toMatchObject({ added: 2, wouldAdd: 2 });
    expect(store.portableNotes(project).map(row => row.id).sort()).toEqual(rows.map(craftedId).sort());
  });

  test(`#1291 ${storage} a stored preference does not require a floor to import a new decision`, async () => {
    const { store, dir } = await portableHome(storage);
    const at = "2024-12-31T00:00:00.000Z";
    const existing = noteBody({ at, kind: "preference", peer: "person", text: "Already stored" });
    // Model a restored authored segment on a home that has never recorded a floor.
    const file = join(store.dir, "log", "crafted.jsonl");
    const bytes = JSON.stringify({ ...existing, id: craftedId(existing) }) + "\n";
    appendFileSync(file, bytes, { mode: 0o600 });
    store.refresh();
    const decision = noteBody({ at, kind: "decision", text: "New decision" });
    const opts = { project, from: await craftedFile(dir, "stored.jsonl", [existing, decision]), policy: () => true };
    const preview = await importProject(store, opts);
    expect(preview.wouldAdd).toBe(1);
    expect(preview.warnings.join(" ")).not.toContain(raisePreference);
    expect(await importProject(store, { ...opts, confirm: true })).toMatchObject({ added: 1, wouldAdd: 1 });
    expect(readFileSync(file, "utf8")).toBe(bytes);
    expect(store.portableNotes(project).map(row => row.id).sort()).toEqual([existing, decision].map(craftedId).sort());
  });

  test(`#1286 ${storage} preview counts only missing authored notes`, async () => {
    const source = await portableHome(storage);
    for (let i = 0; i < 4; i++) source.note(`Original ${i}`);
    const originals = source.store.portableNotes(project);
    for (const row of originals.slice(0, 3)) source.store.promote(row.id, "person", project);
    const copies = source.store.portableNotes(project).filter(row => row.promotedFrom);
    const rows = [...originals, ...copies];
    expect(rows).toHaveLength(7);
    const from = await craftedFile(source.dir, "all.jsonl", rows.map(({ id, ...body }) => body));
    const opts = { project, from, policy: () => true };
    const copy = copies[0]!;
    const counts = [];
    for (const omitted of [[], [copy.id], [copy.id, copy.promotedFrom!]]) {
      const { store } = omitted.length ? await portableHome(storage) : source;
      if (omitted.length) for (const row of rows) if (!omitted.includes(row.id)) seedStored(store, row);
      const before = authoredLogs(store.dir);
      const preview = await importProject(store, opts);
      expect(preview).toMatchObject({ applied: false, read: 7, added: 0, skipped: { invalid: 0, policy: 0 } });
      expect(authoredLogs(store.dir)).toEqual(before);
      let screened = 0;
      const confirmed = await importProject(store, { ...opts, confirm: true, policy: () => { screened++; return true; } });
      expect(screened).toBe(7);
      expect(confirmed).toMatchObject({ provenance: { source: { person: 7 } }, skipped: preview.skipped });
      counts.push([preview.wouldAdd, confirmed.wouldAdd, confirmed.added]);
      expect((await importProject(store, opts)).wouldAdd).toBe(0);
    }
    expect(counts).toEqual([[0, 0, 0], [1, 1, 1], [2, 2, 2]]);
  }, 30_000);

  test(`#1286 ${storage} an expired note still in the log is not appended again`, async () => {
    const target = await portableHome(storage);
    target.note("Expired original", { expires: "2025-01-01T00:00:01.000Z" });
    const { id, ...body } = target.store.portableNotes(project)[0]!;
    const from = await craftedFile(target.dir, "expired.jsonl", [body]);
    target.advance();
    expect(target.store.get(id, project)).toBeUndefined();
    const before = authoredLogs(target.store.dir);
    const opts = { project, from, policy: () => true };
    const preview = await importProject(target.store, opts);
    expect(authoredLogs(target.store.dir)).toEqual(before);
    const confirmed = await importProject(target.store, { ...opts, confirm: true });
    expect([preview.wouldAdd, confirmed.added]).toEqual([0, 0]);
    expect(authoredLogs(target.store.dir)).toEqual(before);
  });

  test(`#1286 ${storage} an expired promotion keeps its original hidden on re-import`, async () => {
    const target = await portableHome(storage), { store } = target;
    const id = target.note("Original without expiry", { task: `${project}#2@1` });
    const { id: original, ...body } = store.portableNotes(project)[0]!;
    expect(original).toBe(id);
    expect(body.expires).toBeUndefined();
    const copy = store.promote(id, "person", project)!;
    expect(store.demote(copy, "person", project, "2025-01-01T00:00:01.000Z")?.id).toBe(copy);
    target.advance();
    expect(store.list()).toEqual([]);
    if (storage === "legacy") expect(store.derivedTables().entries).toEqual([]);
    const before = authoredLogs(store.dir);
    const from = await craftedFile(target.dir, "original.jsonl", [body]);
    const opts = { project, from, policy: () => true };
    expect((await importProject(store, opts)).wouldAdd).toBe(0);
    expect(authoredLogs(store.dir)).toEqual(before);
    expect((await importProject(store, { ...opts, confirm: true })).added).toBe(0);
    expect(authoredLogs(store.dir)).toEqual(before);
    expect(store.list()).toEqual([]);
  });

  test(`#1286 ${storage} preview respects a legacy source match with a different ID`, async () => {
    const target = await portableHome(storage);
    target.note("Same observation", { source: "claude-mem", tier: "long" });
    const { id, ...body } = target.store.portableNotes(project)[0]!;
    const changed = { ...body, about: ["path:new.ts"] };
    expect(craftedId(changed)).not.toBe(id);
    const from = await craftedFile(target.dir, "legacy.jsonl", [changed]);
    const opts = { project, from, policy: () => true };
    const preview = await importProject(target.store, opts);
    const confirmed = await importProject(target.store, { ...opts, confirm: true });
    const empty = await portableHome(storage);
    const both = { ...opts, from: await craftedFile(target.dir, "both.jsonl", [body, changed]) };
    const first = await importProject(empty.store, both);
    const applied = await importProject(empty.store, { ...both, confirm: true });
    expect([preview.wouldAdd, confirmed.added, first.wouldAdd, applied.added]).toEqual([0, 0, 1, 1]);
  });

  test(`#1286 ${storage} CLI preview and confirmation leave a held note for later promotion`, async () => {
    const target = await portableHome(storage), previous = process.env.AMEM_HOME;
    const task = `${project}#1@1`;
    const held = target.note("Awaiting promotion", { task });
    expect(target.store.settle(task, "person")).toBe(0);
    const other = target.note("Explicit promotion", { project: memoryProjectKey(target.dir), expires: "2099-01-01T00:00:00.000Z" });
    const body = noteBody(), from = await craftedFile(target.dir, "independent.jsonl", [body]);
    const before = authoredLogs(target.store.dir);
    try {
      process.env.AMEM_HOME = target.base;
      const args = ["project", "import", project, "--from", from, "--json"];
      const ctx = { cwd: target.dir, env: {}, stdinTTY: false };
      expect(JSON.parse(await runCli(args, ctx))).toMatchObject({ applied: false, wouldAdd: 1 });
      expect(authoredLogs(target.store.dir)).toEqual(before);
      expect(JSON.parse(await runCli([...args, "--confirm"], ctx))).toMatchObject({ applied: true, added: 1 });
      const after = authoredLogs(target.store.dir), log = `log/${target.store.machine.id}.jsonl`;
      expect(Object.keys(after).sort()).toEqual([...Object.keys(before), log].sort());
      expect(after).toMatchObject(before);
      expect(JSON.parse(after[log]!)).toEqual({ ...body, id: craftedId(body) });
      // Promoting a different note runs normal reconciliation for the held decision.
      await runCli(["promote", other], ctx);
      const rows = authoredLogs(target.store.dir)[log]!.trim().split("\n").map(line => JSON.parse(line));
      expect(rows.filter(row => row.promotedFrom === held)).toHaveLength(1);
    } finally { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; }
  });

  test(`#1285 ${storage} preserves a forgotten origin across two promotions`, async () => {
    const source = await portableHome(storage);
    const a = source.note("Twice promoted");
    const original = source.store.portableNotes(project)[0]!;
    const b = source.store.promote(a, "person", project)!;
    const middle = source.store.portableNotes(project)[0]!;
    source.store.demote(b, "person", project);
    const c = source.store.promote(b, "person", project)!;
    const last = source.store.portableNotes(project)[0]!;
    const identity = { at: original.at, machine: original.machine, text: original.text };
    expect(original.id).toBe(a);
    expect(middle).toMatchObject({ id: b, promotedFrom: a, ...identity });
    expect(last).toMatchObject({ id: c, promotedFrom: b, ...identity });
    expect(new Set([a, b, c]).size).toBe(3);
    expect((await exportProject(source.base, project, { to: source.file, format: "jsonl" })).counts.curated).toBe(1);
    const { id: _b, ...bBody } = middle, { id: _c, ...cBody } = last;
    const withMiddle = await craftedFile(source.dir, "with-middle.jsonl", [cBody, bBody]);
    const options = { project, policy: () => true, confirm: true };
    const outcomes = [];
    for (const where of ["absent", "stored", "file"] as const) {
      const { store } = await portableHome(storage);
      seedStored(store, original);
      expect(store.forget(a, "person", project)?.id).toBe(a);
      if (where === "stored") seedStored(store, middle);
      expect(store.list()).toEqual([]);
      const result = await importProject(store, { ...options, from: where === "file" ? withMiddle : source.file });
      expect(store.list({ includeSuperseded: true }), where).toEqual([]);
      store.rebuild();
      expect(store.get(c, project), where).toBeUndefined();
      outcomes.push([where, result.added, result.skipped.invalid, result.unresolvedTargets]);
    }
    // The direct copy B can be stored because the existing forget already hides it.
    expect(outcomes).toEqual([["absent", 0, 1, 0], ["stored", 0, 1, 0], ["file", 1, 1, 0]]);
    const empty = await portableHome(storage);
    expect(await importProject(empty.store, { ...options, from: source.file })).toMatchObject({ added: 1, unresolvedTargets: 1 });
    expect(empty.store.portableNotes(project)).toEqual([last]);
  }, 30_000);

  test(`#1285 ${storage} screens the stored original of a promoted JSONL copy`, async () => {
    const source = await portableHome(storage);
    const hidden = source.note("A denied original"), allowed = source.note("An allowed original");
    const deniedCopy = source.store.promote(hidden, "person")!, allowedCopy = source.store.promote(allowed, "person")!;
    const policy = { screen: async (value: unknown) => (value as { id?: string }).id !== hidden };
    expect(await exportProject(source.base, project, { to: source.file, format: "jsonl", policy }))
      .toMatchObject({ counts: { curated: 1 }, withheld: 1 });
    const rows = readFileSync(source.file, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(rows.filter(row => row.type === "curated").map(row => row.value.id)).toEqual([allowedCopy]);
    expect(rows.at(-1)).toMatchObject({ type: "counts", withheld: 1 });
    expect(JSON.stringify(rows)).not.toContain(deniedCopy);
    expect(JSON.stringify(rows)).not.toContain("A denied original");
  });

  test(`#1285 ${storage} round-trips all five live notes without their hidden or expired originals`, async () => {
    const source = await portableHome(storage), target = await portableHome(storage);
    const expires = "2025-01-01T00:00:01.000Z";
    const hidden = source.note("Promoted"), expiring = source.note("Promoted before expiry", { expires });
    const replaced = source.note("Promoted and superseded"), expired = source.note("Expired", { expires });
    const first = source.store.promote(hidden, "person")!, second = source.store.promote(expiring, "person")!;
    const third = source.store.promote(replaced, "person")!;
    const fourth = source.note("Replaces a copy", { tier: "long", supersedes: third });
    const fifth = source.note("Replaces an expired note", { tier: "long", supersedes: expired });
    const forgotten = source.store.promote(source.note("Forgotten copy"), "person")!;
    expect(source.store.forget(forgotten, "person")?.id).toBe(forgotten);
    source.advance();
    const expected = source.store.portableNotes(project);
    expect(expected.map(row => row.id).sort()).toEqual([first, second, third, fourth, fifth].sort());
    expect(source.store.get(third, project)?.supersededBy).toBe(fourth);
    expect(await exportProject(source.base, project, { to: source.file, format: "jsonl" })).toMatchObject({ counts: { curated: 5 }, withheld: 0 });
    expect(readFileSync(source.file, "utf8")).not.toContain("Forgotten copy");
    const options = { project, from: source.file, policy: () => true, confirm: true };
    // The original home still stores all four targets, including the expired row outside the live index.
    expect(await importProject(source.store, { ...options, confirm: false })).toMatchObject({ unresolvedTargets: 0 });
    expect(await importProject(target.store, options)).toMatchObject({ read: 5, added: 5, skipped: { invalid: 0 }, unresolvedTargets: 4 });
    target.store.rebuild();
    expect(target.store.portableNotes(project)).toEqual(expected);
    expect(target.store.get(forgotten, project)).toBeUndefined();
    const packs = encodeShardPacks(expected);
    const decoded = [...packs].flatMap(([name, bytes]) => decodeShardPack(name, bytes, { scope: "project", key: project }, "a".repeat(32)));
    expect(decoded).toHaveLength(5);
    expect(decoded).toEqual(expect.arrayContaining(expected));
    expect(await importProject(target.store, options)).toMatchObject({ added: 0, unresolvedTargets: 4 });
  }, 30_000);
}

test("JSONL export re-imports curated notes with the same entry ids and is idempotent", async () => {
  const source = home("portable-source"), target = home("portable-target");
  const original = populate(source.dir, source.base);
  const expected = original.list().map(view => view.id);
  const file = join(source.dir, "project.jsonl");
  const exported = await exportProject(source.base, project, { to: file, format: "jsonl" });
  expect(exported.format).toBe("jsonl");
  const lines = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(lines[0]).toMatchObject({ type: "header", project });
  expect(lines.some(row => row.type === "curated")).toBe(true);

  const restored = new MemoryStore({ home: target.dir, deferPromotions: true });
  cleanup.push(() => restored.close());
  const first = await importProject(restored, { from: file, project, policy: () => true, confirm: true });
  expect(first).toMatchObject({ read: 1, added: 1, skipped: { invalid: 0, policy: 0 } });
  expect(restored.list().map(view => view.id)).toEqual(expected);
  expect(restored.list()[0]).toMatchObject({ title: "Portable decision", machine: original.list()[0]!.machine, at: original.list()[0]!.at });
  expect((await importProject(restored, { from: file, project, policy: () => true, confirm: true })).added).toBe(0);
});

test("portable notes preserve writer session attribution and legacy absence", async () => {
  const source = home("session-source"), target = home("session-target");
  const original = populate(source.dir, source.base);
  const session = captureSessionKey("fixture writer session")!;
  const note = { op: "note", project, scope: "project", tier: "long", kind: "decision", peer: "hub-agent", source: "hub",
    text: "Session provenance fixture.", about: [] } as const;
  const input = { ...note, about: [] };
  expect(() => original.note(input, { session: "" })).toThrow("Invalid note session key");
  const id = original.note(input, { session });
  original.rebuild();
  expect(original.search("provenance", { project }).hits.some(row => row.view?.id === id)).toBe(true);
  const authored = original.portableNotes(project);
  const attributed = authored.find(row => row.id === id)!;
  expect(attributed.session).toBe(session);
  expect(authored.find(row => row.id !== id)).not.toHaveProperty("session");
  expect(authored.map(checkedEntry)).toEqual(authored);
  expect(() => checkedEntry({ ...attributed, session: "0123456789abcdef" })).toThrow();
  expect(syncOutboundContent(attributed)).not.toHaveProperty("session");
  expect(syncOutboundContent({ op: "note", session: "untrusted session" }).session).toBe("untrusted session");
  const file = join(source.dir, "session.jsonl");
  await exportProject(source.base, project, { to: file, format: "jsonl" });
  const restored = new MemoryStore({ home: target.dir, deferPromotions: true });
  cleanup.push(() => restored.close());
  expect(await importProject(restored, { from: file, project, policy: () => true, confirm: true })).toMatchObject({ added: 2 });
  expect(restored.portableNotes(project)).toEqual(authored);
});

test("JSONL uses authored rows so task, demotion, supersession and alias state cannot change entry ids", async () => {
  const source = home("authored-source"), target = home("authored-target"), alias = "old-portable";
  const original = populate(source.dir, source.base);
  const task = original.note({ op: "note", project, scope: "project", tier: "short", kind: "decision", peer: "kimi", source: "hub", text: "Open-task short note", task: `${project}#1@1`, about: [] });
  const old = original.note({ op: "note", project, scope: "project", tier: "long", kind: "decision", peer: "kimi", source: "person", text: "Superseded note", about: [] });
  const replacement = original.note({ op: "note", project, scope: "project", tier: "long", kind: "decision", peer: "kimi", source: "person", text: "Replacement note", about: [] });
  expect(original.supersede(old, replacement, "person", project)).toBe(true);
  const demoted = original.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", peer: "kimi", source: "person", text: "Demoted note", about: [] });
  original.demote(demoted, "person", project);
  const aliased = original.note({ op: "note", project: alias, scope: "project", tier: "long", kind: "decision", peer: "kimi", source: "person", text: "Aliased note", about: [] });
  appendAlias(source.base, { alias, key: project, actor: "person", machine: "fixture" });
  appendAlias(target.base, { alias, key: project, actor: "person", machine: "fixture" });
  const file = join(source.dir, "authored.jsonl");
  await exportProject(source.base, project, { to: file, format: "jsonl" });
  const rows = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.type === "curated");
  expect(rows.every(row => row.value.schema === "agent-hub.memory/v1" && row.value.op === "note")).toBe(true);
  expect(rows.find(row => row.value.id === task)?.value.expires).toBeUndefined();
  expect(rows.find(row => row.value.id === demoted)?.value.tier).toBe("long");
  expect(rows.find(row => row.value.id === replacement)?.value.supersedes).toBeUndefined();
  expect(rows.find(row => row.value.id === aliased)?.value.project).toBe(alias);

  const restored = new MemoryStore({ home: target.dir, deferPromotions: true, reconcile: { canonical: project, aliases: [alias] } });
  cleanup.push(() => restored.close());
  const result = await importProject(restored, { from: file, project, policy: () => true, confirm: true });
  expect(result).toMatchObject({ read: 6, added: 6, skipped: { invalid: 0, policy: 0 } });
  expect(restored.portableNotes(project).map(note => note.id).sort()).toEqual([task, old, replacement, demoted, aliased, original.list({ includeSuperseded: true }).find(view => view.title === "Portable decision")!.id].sort());
});

test("#1291 a preference matching an earlier legacy import does not require a floor", async () => {
  const { dir, store } = await portableHome("legacy");
  const first = noteBody({ at: "2024-12-31T00:00:00.000Z", source: "claude-mem", kind: "decision" });
  const preference = { ...first, kind: "preference", peer: "person" };
  const opts = { project, from: await craftedFile(dir, "matched.jsonl", [first, preference]), policy: () => true };
  const preview = await importProject(store, opts);
  expect(preview).toMatchObject({ read: 2, wouldAdd: 1, skipped: { invalid: 0 } });
  expect(preview.warnings.join(" ")).not.toContain(raisePreference);
  expect((await importProject(store, { ...opts, confirm: true })).added).toBe(1);
  expect(store.portableNotes(project).map(row => row.id)).toEqual([craftedId(first)]);
  expect((await importProject(store, opts)).warnings.join(" ")).not.toContain(raisePreference);
});

test("#1291 split CLI checks shared preferences before writing to either store", async () => {
  const { dir, base } = home("split-preference"), previous = process.env.AMEM_HOME;
  new MemoryStore({ memoryDir: base, deferPromotions: true }).close();
  ensureShardDescriptor(base, project);
  await migrateShards({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
  openShardStore({ memoryDir: base, project, deferPromotions: true }).close();
  const rows = [noteBody({ kind: "decision" }), noteBody({ scope: "shared", kind: "preference", peer: "person", text: "Shared preference" })];
  const from = await craftedFile(dir, "shared.jsonl", rows);
  const args = ["project", "import", project, "--from", from], ctx = { cwd: dir, env: {}, stdinTTY: false };
  const logs = () => [authoredLogs(shardDir(base, project)), authoredLogs(join(base, "user"))];
  try {
    process.env.AMEM_HOME = base;
    const before = logs();
    const filtered = JSON.parse(await runCli([...args, "--json"], ctx));
    expect(filtered.wouldAdd).toBe(1);
    expect(filtered.warnings.join(" ")).not.toContain(raisePreference);
    args.push("--allow-shared");
    expect((await runCli(args, ctx)).replace(/\s+/g, " ")).toContain(raisePreference);
    const preview = JSON.parse(await runCli([...args, "--json"], ctx));
    expect(preview.wouldAdd).toBe(2);
    expect(preview.warnings).toContainEqual(expect.stringContaining(raisePreference + " --confirm"));
    await expect(runCli([...args, "--confirm"], ctx)).rejects.toThrow(preferenceRefusal);
    expect(logs()).toEqual(before);
    preferenceFloor(base, "curated");
    expect(JSON.parse(await runCli([...args, "--confirm", "--json"], ctx)).added).toBe(2);
    expect(logs().map(files => JSON.parse(Object.values(files).join("")).id)).toEqual(rows.map(craftedId));
  } finally { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; }
});

test("a split target routes an imported alias note to its existing alias shard", async () => {
  const source = home("split-source"), target = home("split-target"), alias = "old-split";
  const original = populate(source.dir, source.base);
  const aliased = original.note({ op: "note", project: alias, scope: "project", tier: "long", kind: "decision", peer: "kimi", source: "person", text: "Split alias note", about: [] });
  appendAlias(source.base, { alias, key: project, actor: "person", machine: "fixture" });
  const file = join(source.dir, "split.jsonl");
  await exportProject(source.base, project, { to: file, format: "jsonl" });

  const seed = new MemoryStore({ home: target.dir, deferPromotions: true }); seed.close();
  ensureShardDescriptor(target.base, project); ensureShardDescriptor(target.base, alias);
  appendAlias(target.base, { alias, key: project, actor: "person", machine: "fixture" });
  await migrateShards({ memoryDir: target.base, mode: "apply", authorizedPerson: true, tty: true });
  const restored = openShardStore({ memoryDir: target.base, project, deferPromotions: true, createAliases: true, reconcile: { canonical: project, aliases: [alias] } });
  cleanup.push(() => restored.close());
  expect(await importProject(restored, { from: file, project, policy: () => true, confirm: true })).toMatchObject({ read: 2, added: 2, skipped: { invalid: 0 } });
  expect(restored.portableNotes(project).find(note => note.id === aliased)?.project).toBe(alias);
  expect((await importProject(restored, { from: file, project, policy: () => true })).wouldAdd).toBe(0);
});

test("a split import refuses an unopened alias owner before appending its canonical row", async () => {
  const source = home("unopened-alias-source"), target = home("unopened-alias-target"), alias = "unopened-portable";
  const original = populate(source.dir, source.base);
  original.note({ op: "note", project: alias, scope: "project", tier: "long", kind: "decision", peer: "kimi", source: "person", text: "Alias row follows canonical row", about: [] });
  appendAlias(source.base, { alias, key: project, actor: "person", machine: "fixture" });
  const file = join(source.dir, "unopened-alias.jsonl");
  await exportProject(source.base, project, { to: file, format: "jsonl" });

  const seed = new MemoryStore({ home: target.dir, deferPromotions: true }); seed.close();
  ensureShardDescriptor(target.base, project);
  await migrateShards({ memoryDir: target.base, mode: "apply", authorizedPerson: true, tty: true });
  appendAlias(target.base, { alias, key: project, actor: "person", machine: "fixture" });
  ensureShardDescriptor(target.base, alias);
  expect(existsSync(join(shardDir(target.base, alias), "generation.json"))).toBe(false);
  const restored = openShardStore({ memoryDir: target.base, project, deferPromotions: true, reconcile: { canonical: project, aliases: [alias] } });
  cleanup.push(() => restored.close());
  const log = join(restored.dir, "log", `${restored.machine.id}.jsonl`), before = existsSync(log) ? readFileSync(log, "utf8") : "";
  await expect(importProject(restored, { from: file, project, policy: () => true, confirm: true })).rejects.toThrow("entry does not belong to this curated shard");
  expect(existsSync(log) ? readFileSync(log, "utf8") : "").toBe(before);
  expect(restored.portableNotes(project)).toEqual([]);
  expect(existsSync(join(shardDir(target.base, alias), "generation.json"))).toBe(false);
});

test("legacy absent source, null optional fields and empty text survive the id round trip", async () => {
  const source = home("legacy-source"), target = home("legacy-target");
  ensureShardDescriptor(source.base, project);
  const legacy = new MemoryStore({ home: source.dir, deferPromotions: true }); cleanup.push(() => legacy.close());
  const body = { schema: MEMORY_SCHEMA, at: "2026-01-01T00:00:00.000Z", machine: "legacy-fixture", op: "note", project,
    scope: "project", tier: "long", kind: "finding", peer: "legacy", title: null, text: "Legacy optional fields", about: [], supersedes: null, promotedFrom: null } as unknown as Omit<NoteEntry, "id">;
  const id = entryId(body);
  appendFileSync(join(legacy.dir, "log", `${legacy.machine.id}.jsonl`), `${JSON.stringify({ ...body, id })}\n`, { mode: 0o600 });
  legacy.refresh();
  const empty = legacy.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", peer: "legacy", source: "person", text: "", about: [] });
  const file = join(source.dir, "legacy.jsonl");
  await exportProject(source.base, project, { to: file, format: "jsonl" });
  const restored = new MemoryStore({ home: target.dir, deferPromotions: true }); cleanup.push(() => restored.close());
  expect(await importProject(restored, { from: file, project, policy: () => true, confirm: true })).toMatchObject({ read: 2, added: 2, skipped: { invalid: 0 } });
  expect(restored.list().map(view => view.id).sort()).toEqual([id, empty].sort());
});

test("a correctly hashed malformed note is rejected before any append", async () => {
  const target = home("malformed-target");
  const body = { schema: MEMORY_SCHEMA, at: "2026-01-01T00:00:00.000Z", machine: "legacy-fixture", op: "note", project,
    scope: "project", tier: "long", kind: "finding", peer: "legacy", source: "person", text: "Malformed expiry", about: [], expires: "not-a-date" } as unknown as Omit<NoteEntry, "id">;
  const value = { ...body, id: entryId(body) }, file = join(target.dir, "malformed.jsonl");
  await Bun.write(file, `${JSON.stringify({ schema: "agent-mem.project-export/v1", project, type: "header", aliases: [] })}\n${JSON.stringify({ schema: "agent-mem.project-export/v1", project, type: "curated", value })}\n`);
  const restored = new MemoryStore({ home: target.dir, deferPromotions: true }); cleanup.push(() => restored.close());
  expect(await importProject(restored, { from: file, project, policy: () => true, confirm: true })).toMatchObject({ read: 1, added: 0, skipped: { invalid: 1 } });
  expect(restored.list()).toEqual([]);
});

test("Markdown export keeps metadata in code blocks and preserves lone carriage returns as line breaks", async () => {
  const source = home("markdown-source");
  const original = populate(source.dir, source.base), view = original.list()[0]!;
  original.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", peer: "kimi", source: "hub", title: "<img src=x onerror=alert(1)>", text: "first\rsecond", about: [] });
  const file = join(source.dir, "project.md");
  await exportProject(source.base, project, { to: file, format: "markdown" });
  const markdown = readFileSync(file, "utf8");
  expect(markdown).toStartWith(`# Project export "${project}"`);
  expect(markdown).toContain("## Curated notes");
  expect(markdown).toContain(view.id);
  expect(markdown).toContain("    Keep the original entry identity.");
  expect(markdown).toContain("    first\n    second");
  expect(markdown).toContain(`\n    {"id":"${view.id}"`);
  expect(markdown).not.toContain(`\n{"id":"${view.id}"`);
  expect(markdown).not.toContain("\r");
});

test("Markdown escapes the project name in its heading", async () => {
  const source = home("markdown-heading"), hostile = "github.com/o/<img>";
  ensureShardDescriptor(source.base, hostile);
  const original = new MemoryStore({ home: source.dir, deferPromotions: true }); cleanup.push(() => original.close());
  original.note({ op: "note", project: hostile, scope: "project", tier: "long", kind: "finding", peer: "kimi", source: "person", text: "safe", about: [] });
  const file = join(source.dir, "heading.md");
  await exportProject(source.base, hostile, { to: file, format: "markdown" });
  const markdown = readFileSync(file, "utf8");
  expect(markdown.split("\n")[0]).toContain('github.com/o/&lt;img&gt;');
  expect(markdown.split("\n")[0]).not.toContain('github.com/o/<img>');
});

test("project re-import applies policy and refuses a different project or a missing header", async () => {
  const source = home("policy-source"), target = home("policy-target");
  const original = populate(source.dir, source.base);
  original.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", peer: "kimi", source: "person", text: "PRIVATE-MARKER", about: [] });
  const file = join(source.dir, "project.jsonl");
  await exportProject(source.base, project, { to: file, format: "jsonl" });
  const restored = new MemoryStore({ home: target.dir, deferPromotions: true });
  cleanup.push(() => restored.close());
  const result = await importProject(restored, { from: file, project, policy: note => !note.text.includes("PRIVATE-MARKER"), confirm: true });
  expect(result).toMatchObject({ read: 2, added: 1, skipped: { policy: 1 } });
  expect(restored.list().some(view => view.text.includes("PRIVATE-MARKER"))).toBe(false);
  await expect(importProject(restored, { from: file, project: "github.com/o/other", policy: () => true, confirm: true })).rejects.toThrow(/project mismatch/);
  const invalid = join(source.dir, "invalid.jsonl");
  await Bun.write(invalid, `${JSON.stringify({ schema: "agent-mem.project-export/v1", project, type: "curated", value: {} })}\n`);
  await expect(importProject(restored, { from: invalid, project, policy: () => true, confirm: true })).rejects.toThrow(/header first/);
  const link = join(source.dir, "linked.jsonl"); symlinkSync(file, link);
  await expect(importProject(restored, { from: link, project, policy: () => true, confirm: true })).rejects.toThrow();
});

function noteBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { schema: MEMORY_SCHEMA, at: "2026-01-01T00:00:00.000Z", machine: "crafted", op: "note", project,
    scope: "project", tier: "long", kind: "finding", peer: "legacy", source: "person", text: "Crafted note", about: [], ...overrides };
}

async function craftedFile(dir: string, name: string, bodies: Record<string, unknown>[]): Promise<string> {
  const file = join(dir, name), header = { schema: "agent-mem.project-export/v1", project, type: "header", aliases: [] };
  const rows = bodies.map(body => ({ schema: "agent-mem.project-export/v1", project, type: "curated", value: { ...body, id: entryId(body as unknown as Omit<NoteEntry, "id">) } }));
  await Bun.write(file, `${[header, ...rows].map(row => JSON.stringify(row)).join("\n")}\n`);
  return file;
}

test("preview accepts a stored external target and refuses future rows, unknown fields and normalized identities before any append", async () => {
  const target = home("security-target"), restored = new MemoryStore({ home: target.dir, deferPromotions: true });
  cleanup.push(() => restored.close());
  const existing = restored.note({ op: "note", project, scope: "project", tier: "long", kind: "decision", peer: "person", source: "person", text: "Existing person note", about: [] });
  const file = await craftedFile(target.dir, "security.jsonl", [
    noteBody({ text: "Valid person row" }),
    noteBody({ text: "Valid hub row", source: "hub", peer: "agent" }),
    noteBody({ text: "External relation", supersedes: existing }),
    noteBody({ text: "Future row", at: "9999-01-01T00:00:00.000Z" }),
    noteBody({ text: "Shared row", scope: "shared" }),
    noteBody({ text: "Unknown field", unexpected: "must not persist" }),
    noteBody({ text: "Private <private>secret</private>" }),
    noteBody({ text: "x".repeat(5000) }),
  ]);
  const preview = await importProject(restored, { from: file, project, policy: () => true });
  expect(preview).toMatchObject({ applied: false, read: 8, added: 0, wouldAdd: 3, unresolvedTargets: 0, skipped: { invalid: 5 },
    provenance: { source: { person: 2, hub: 1 }, peer: { legacy: 2, agent: 1 }, scope: { project: 3 }, machine: { crafted: 3 } } });
  expect(restored.list({ includeSuperseded: true }).map(note => note.id)).toEqual([existing]);
  expect(restored.get(existing, project)?.text).toBe("Existing person note");
  const applied = await importProject(restored, { from: file, project, policy: () => true, confirm: true });
  expect(applied).toMatchObject({ applied: true, added: 3, wouldAdd: 3, unresolvedTargets: 0, skipped: { invalid: 5 } });
  expect(restored.list({ includeSuperseded: true })).toHaveLength(4);
  expect(restored.list({ includeSuperseded: true }).some(note => note.text.includes("Private"))).toBe(false);
  expect(applied.warnings.join(" ")).toMatch(/Supersede, demote, settle and forget operations are not exported/);
});

test("relationships may target another row in the same file", async () => {
  const target = home("relations-target"), old = noteBody({ text: "Old row" }), oldId = entryId(old as unknown as Omit<NoteEntry, "id">);
  const file = await craftedFile(target.dir, "relations.jsonl", [old, noteBody({ text: "Replacement row", supersedes: oldId })]);
  const restored = new MemoryStore({ home: target.dir, deferPromotions: true }); cleanup.push(() => restored.close());
  expect(await importProject(restored, { from: file, project, policy: () => true, confirm: true })).toMatchObject({ read: 2, added: 2, skipped: { invalid: 0 } });
});

for (const reversed of [false, true]) test(`policy-refused relation targets invalidate dependent rows before import, reversed=${reversed}`, async () => {
  const target = home("policy-relations"), refused = noteBody({ text: "PRIVATE-MARKER", machine: "refused-machine" });
  const refusedId = entryId(refused as unknown as Omit<NoteEntry, "id">);
  const child = noteBody({ text: "Supersedes a refused row", supersedes: refusedId });
  const childId = entryId(child as unknown as Omit<NoteEntry, "id">);
  const grandchild = noteBody({ text: "Promoted from an invalidated relation", promotedFrom: childId });
  const independent = noteBody({ text: "Independent accepted row", machine: "accepted-machine" });
  const bodies = [refused, child, grandchild, independent];
  const file = await craftedFile(target.dir, "policy-relations.jsonl", reversed ? bodies.reverse() : bodies);
  const restored = new MemoryStore({ home: target.dir, deferPromotions: true }); cleanup.push(() => restored.close());
  const policy = (note: { text: string }) => !note.text.includes("PRIVATE-MARKER");
  const preview = await importProject(restored, { from: file, project, policy });
  expect(preview).toMatchObject({ read: 4, added: 0, wouldAdd: 1, skipped: { invalid: 2, policy: 1 }, provenance: { machine: { "accepted-machine": 1 } } });
  expect(restored.portableNotes(project)).toEqual([]);
  expect(await importProject(restored, { from: file, project, policy, confirm: true })).toMatchObject({ added: 1, skipped: { invalid: 2, policy: 1 } });
  expect(restored.portableNotes(project).map(note => note.text)).toEqual(["Independent accepted row"]);
});

const craftedId = (body: Record<string, unknown>) => entryId(body as unknown as Omit<NoteEntry, "id">);

test("#1285 a missing parent needs an exact forgotten match and blocks dependents in either order", async () => {
  const target = home("forgotten-match"), store = new MemoryStore({ home: target.dir, deferPromotions: true });
  cleanup.push(() => store.close());
  const original = noteBody(), id = craftedId(original), missing = "f".repeat(32);
  seedStored(store, { ...original, id } as NoteEntry);
  expect(store.forget(id, "person", project)?.id).toBe(id);
  const copy = noteBody({ promotedFrom: missing }), dependent = noteBody({ supersedes: craftedId(copy) });
  const others = [{ machine: "different" }, { at: "2026-01-01T00:00:01.000Z" }, { text: "Different" }]
    .map(change => ({ ...copy, ...change }));
  for (const reversed of [false, true]) {
    const rows = [copy, dependent, ...others], from = await craftedFile(target.dir, "matching.jsonl", reversed ? rows.reverse() : rows);
    expect(await importProject(store, { project, from, policy: () => true, confirm: reversed })).toMatchObject({
      skipped: { invalid: 2 }, added: reversed ? 3 : 0, unresolvedTargets: 3,
    });
  }
  expect(store.portableNotes(project).map(row => row.id).sort()).toEqual(others.map(craftedId).sort());
});

for (const reversed of [false, true]) test(`#1285 read and secret refusals propagate across both links, reversed=${reversed}`, async () => {
  const target = home("read-refused"), store = new MemoryStore({ home: target.dir, deferPromotions: true });
  cleanup.push(() => store.close());
  const rows = [noteBody({ expires: "bad" }), noteBody({ scope: "shared" }), noteBody({ text: "password=synthetic-example" })]
    .flatMap(parent => {
      const child = noteBody({ promotedFrom: craftedId(parent) });
      return [parent, child, noteBody({ supersedes: craftedId(child) })];
    });
  rows.push(noteBody({ text: "Independent" }));
  const from = await craftedFile(target.dir, "read-refused.jsonl", reversed ? rows.reverse() : rows);
  const opts = { from, project, policy: () => true };
  expect(await importProject(store, opts)).toMatchObject({ wouldAdd: 1, skipped: { invalid: 8, policy: 1 } });
  expect(await importProject(store, { ...opts, confirm: true })).toMatchObject({ added: 1, skipped: { invalid: 8, policy: 1 } });
  expect(store.portableNotes(project).map(row => row.text)).toEqual(["Independent"]);
});

test("#1285 unreadable lines block external links and dependents with a content-free warning", async () => {
  for (const bad of ["{private-marker", JSON.stringify({ private: "x".repeat(65536) })]) {
    const target = home("unreadable"), store = new MemoryStore({ home: target.dir, deferPromotions: true });
    cleanup.push(() => store.close());
    const external = noteBody({ promotedFrom: "e".repeat(32) }), independent = noteBody({ text: "Independent" });
    const from = await craftedFile(target.dir, "unreadable.jsonl", [noteBody({ supersedes: craftedId(external) }), external,
      independent, noteBody({ text: "Internal", supersedes: craftedId(independent) })]);
    appendFileSync(from, bad + "\n");
    const result = await importProject(store, { from, project, confirm: true, policy: () => true });
    expect(result).toMatchObject({ added: 2, skipped: { invalid: 3 }, unresolvedTargets: 0 });
    expect(result.warnings).toContain("Unreadable or oversized lines may hide a target. Notes with links outside this file and their dependents were skipped.");
    expect(result.warnings.join(" ")).not.toMatch(/private-marker|e{32}|x{100}/);
    expect(store.portableNotes(project).map(row => row.text).sort()).toEqual(["Independent", "Internal"]);
  }
});

test("#1285 CLI counts accepted notes with an unresolved target once each", async () => {
  const target = home("unresolved"), before = process.env.AMEM_HOME;
  const from = await craftedFile(target.dir, "unresolved.jsonl", [noteBody({ promotedFrom: "1".repeat(32), supersedes: "2".repeat(32) })]);
  // A JSON null is an invalid record, but cannot hide an unknown curated ID.
  appendFileSync(from, "null\n");
  try {
    process.env.AMEM_HOME = target.base;
    const args = ["project", "import", project, "--from", from], ctx = { cwd: target.dir, env: {}, stdinTTY: false };
    expect((await runCli(args, ctx)).replace(/\s+/g, " ")).toContain("1 accepted note with an unresolved target");
    expect(JSON.parse(await runCli([...args, "--confirm", "--json"], ctx))).toMatchObject({
      added: 1, unresolvedTargets: 1, skipped: { invalid: 1 }, warnings: [expect.stringContaining("not exported")],
    });
  } finally { if (before === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = before; }
});

test("shared scope requires an explicit person opt-in", async () => {
  const target = home("shared-target"), file = await craftedFile(target.dir, "shared.jsonl", [noteBody({ scope: "shared", text: "Shared imported note" })]);
  const restored = new MemoryStore({ home: target.dir, deferPromotions: true }); cleanup.push(() => restored.close());
  expect(await importProject(restored, { from: file, project, policy: () => true, confirm: true })).toMatchObject({ added: 0, skipped: { invalid: 1 } });
  expect(await importProject(restored, { from: file, project, policy: () => true, confirm: true, allowShared: true })).toMatchObject({ added: 1, skipped: { invalid: 0 } });
});
