import { expect, spyOn, test } from "bun:test";
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { amemReaderVersion } from "../src/memory/formats.ts";
import { canonicalJSON, hashJSON } from "../src/memory/generation.ts";
import { applyPurge, readFinishedRemotePurge } from "../src/memory/purge-generation.ts";
import * as purgePlan from "../src/memory/purge-plan.ts";
import { planPeerLocalPurge, planPurge, revalidatePurgePlan, type PurgePreview } from "../src/memory/purge-plan.ts";
import { shardDir } from "../src/memory/shard.ts";
import { entryId } from "../src/memory/store.ts";
import { activateSyncPlacement } from "../src/memory/sync-placement-activation.ts";
import { withPlacementActivationFences } from "../src/memory/sync-placement-activation-locks.ts";
import { PlacementSourceBoundError, previewSyncPlacementSources } from "../src/memory/sync-placement-capture.ts";
import { placementActivationFixture } from "./fakes/sync-placement-activation.ts";
import { createPlacementInspectionFixture, inspectionFilesystemSnapshot, inspectionNote } from "./fakes/sync-placement-inspection.ts";

// Count physical rows independently of the source reader, before duplicate IDs are coalesced.
function segments(dir: string) {
  const files = new Map<string, string[]>();
  let rows = 0;
  for (const root of ["legacy", "legacy-main", ""]) for (const folder of ["log", "local"]) {
    const directory = join(dir, root, folder);
    for (const name of readdirSync(directory)) {
      if (!name.endsWith(".jsonl")) continue;
      const file = join(directory, name), lines = readFileSync(file, "utf8").split("\n");
      rows += lines.filter(line => line.trim()).length;
      files.set(file, lines);
    }
  }
  return { rows, files };
}

function expectRowRefusal(home: string, run: () => unknown) {
  const before = inspectionFilesystemSnapshot(home);
  let failure: unknown;
  try { run(); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(PlacementSourceBoundError);
  expect(failure).toMatchObject({ bound: { kind: "rows", observed: 20_001, limit: 20_000 } });
  expect(inspectionFilesystemSnapshot(home)).toEqual(before);
}

async function expectPurgeRowRefusal(home: string, entryId: string, scope: "user" | "project") {
  const previous = process.env.AMEM_HOME, before = inspectionFilesystemSnapshot(home);
  const nextStep = 'Keep the home intact and see "Size limits and recovery" in docs/purge.md.';
  const realm = scope === "user" ? "the user" : "a project";
  const message = `Purge stopped in ${realm} realm after reading 20001 rows. The limit is 20000 rows for the user realm and each project realm. No journal, marker or source was changed. ${nextStep}`;
  try {
    process.env.AMEM_HOME = home;
    for (const env of [{ PATH: "" }, { PATH: "", CLAUDECODE: "1" }]) {
      const error = await runCli(["purge", entryId], { cwd: home, env }).then(() => undefined, caught => caught as Error);
      expect(error?.message).toBe(message);
      if (!env.CLAUDECODE) {
        expect(error).toMatchObject({ code: "bound", purgeRealm: scope, nextStep });
        expect((error as PlacementSourceBoundError).bound).toEqual({ kind: "rows", observed: 20_001, limit: 20_000 });
      }
      expect(inspectionFilesystemSnapshot(home)).toEqual(before);
    }
  } finally { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; }
}

test("#1294 marked purge masks an invalid realm even when the ordinary bound text matches", async () => {
  const plan = spyOn(purgePlan, "planPurge");
  try {
    for (const descriptor of [{ value: "PRIVATE_PROJECT" }, { get() { throw Error("must not read a realm getter"); } }]) {
      const error = new PlacementSourceBoundError({ kind: "rows", observed: 20_001, limit: 20_000 });
      Object.defineProperty(error, "purgeRealm", descriptor);
      plan.mockImplementation(() => { throw error; });
      await expect(runCli(["purge", "a".repeat(32)], { env: { CLAUDECODE: "1" } }))
        .rejects.toThrow("Memory operation unavailable or refused; no partial result is shown.");
    }
  } finally { plan.mockRestore(); }
});

async function expectNoCut(home: string, approved: PurgePreview, bound: { kind: "rows" | "bytes"; limit: number; observed?: number }) {
  const before = inspectionFilesystemSnapshot(home), points: string[] = [];
  await expect(applyPurge(home, approved, { checkpoint(at) { points.push(at); } })).rejects.toMatchObject({ bound });
  expect(points).toEqual([]);
  expect(readdirSync(home).some(name => name === "purge-intent.json" || name.startsWith("purge-stage-"))).toBe(false);
  expect(inspectionFilesystemSnapshot(home)).toEqual(before);
}

test("#1277 purge preserves the five-project plan and refuses row 20,001 within a project", async () => {
  const f = await placementActivationFixture(4, 0);
  try {
    await activateSyncPlacement(f.options("apply"));
    const seed = previewSyncPlacementSources(f.base);
    const notes = [...seed.rows.values()].map(item => item.row).filter(row => row.op === "note");
    const target = notes.find(row => row.id === f.allowed)!;
    const projects = new Map(notes.map(note => [note.project, note]));
    projects.set(target.project, target);
    expect(projects.size).toBe(5);
    expect(segments(join(f.base, "user")).rows).toBe(0);

    const expected = new Map<string, Buffer>();
    for (const note of projects.values()) {
      const dir = shardDir(f.base, note.project), log = join("log", note.machine + ".jsonl");
      const copy = canonicalJSON(note) + "\n";
      for (const root of ["legacy", "legacy-main"]) appendFileSync(join(dir, root, log), copy, { mode: 0o600 });
      // Keep duplicates, empty lines and noncanonical whitespace observable in the replay.
      const { id: _id, ...template } = note;
      let text = copy + "\n";
      for (let i = segments(dir).rows + 1; i < 4_000; i++) {
        const body = { ...template, text: "synthetic purge row " + i };
        text += " " + canonicalJSON({ ...body, id: entryId(body) }) + "\r\n";
      }
      appendFileSync(join(dir, log), text, { mode: 0o600 });
      const input = segments(dir);
      expect(input.rows).toBe(4_000);
      for (const [file, lines] of input.files) {
        const retained = lines.filter(line => !line || JSON.parse(line).id !== f.allowed);
        expected.set(file, Buffer.from(retained.join("\n")));
      }
    }

    const input = { entryId: f.allowed }, plan = planPurge(f.base, input);
    expect(plan.remove).toEqual([{ id: f.allowed, rowHash: hashJSON(target) }]);
    await withPlacementActivationFences(f.base, seed.directories, async (_mutation, owner) => {
      const locked = revalidatePurgePlan(f.base, plan, owner);
      expect(locked.plan.source).toEqual(plan.source);
      expect(locked.plan.remove).toEqual(plan.remove);
      for (const { realm, source, path, bytes } of locked.survivors) {
        if (realm.scope !== "project") throw Error("unexpected user segment");
        const root = source === "generation" ? "" : source === "legacy-local" ? "legacy" : "legacy-main";
        const file = join(f.base, "projects", realm.keyHash.slice(0, 16), root, path);
        const retained = expected.get(file);
        expect(retained && bytes.equals(retained), file).toBe(true);
        expected.delete(file);
      }
      expect(expected.size).toBe(0);
    });

    // Ordinary capture still counts the whole home. Purge counts both legacy folders and the current log together.
    const dir = shardDir(f.base, target.project);
    const file = join(dir, "log", target.machine + ".jsonl"), line = canonicalJSON(target) + "\n";
    appendFileSync(file, line);
    expectRowRefusal(f.base, () => previewSyncPlacementSources(f.base));
    expect(planPurge(f.base, input).remove).toEqual(plan.remove);
    appendFileSync(file, line.repeat(16_000));
    expect(segments(dir).rows).toBe(20_001);
    expectRowRefusal(f.base, () => planPurge(f.base, input));
    expectRowRefusal(f.base, () => planPeerLocalPurge(f.base, plan.remove));
    await withPlacementActivationFences(f.base, seed.directories, async (_mutation, owner) => {
      // Snapshot inside the fences so acquisition and release of the locks are outside the comparison.
      expectRowRefusal(f.base, () => revalidatePurgePlan(f.base, plan, owner));
    });
    await expectNoCut(f.base, plan, { kind: "rows", observed: 20_001, limit: 20_000 });
    // The current generation takes the project's combined count to 20,001.
    await expectPurgeRowRefusal(f.base, f.allowed, "project");
  } finally { f.close(); }
}, 120_000);

test("#1277 a confirmed cut keeps 20,001 survivors in order and the source byte limit spans realms", async () => {
  const f = await placementActivationFixture();
  try {
    const home = f.base, user = join(home, "user"), project = shardDir(home, f.project);
    await activateSyncPlacement(f.options("apply"));
    writeFileSync(join(home, "formats.json"), JSON.stringify([{ surface: "home", minReader: amemReaderVersion(), since: "2026-12-04" }]), { mode: 0o600 });
    const notes = [...previewSyncPlacementSources(home).rows.values()].map(item => item.row).filter(row => row.op === "note");
    const target = notes.find(row => row.id === f.allowed)!;
    const { id, ...original } = notes.find(row => row.id === f.declined)!;
    const shared = { ...original, scope: "shared" as const }, copy = { ...shared, promotedFrom: target.id };
    const promoted = { ...copy, id: entryId(copy) };
    const line = " " + canonicalJSON({ ...shared, id: entryId(shared) }) + "\r\n";
    const log = join("log", original.machine + ".jsonl");
    // Physical duplicates keep index construction cheap. The dependent is in a realm read before its original.
    for (const root of ["legacy", "legacy-main"]) appendFileSync(join(user, root, log), line, { mode: 0o600 });
    appendFileSync(join(user, log), line.repeat(9_999) + canonicalJSON(promoted) + "\n\n" + line.repeat(9_998), { mode: 0o600 });
    const survivor = canonicalJSON({ ...original, id });
    appendFileSync(join(project, log), survivor + "\n", { mode: 0o600 });
    const expected = new Map<string, Buffer>();
    for (const [dir, count] of [[user, 20_000], [project, 3]] as const) {
      const input = segments(dir);
      expect(input.rows).toBe(count);
      for (const [file, lines] of input.files) {
        const kept = lines.filter(row => !row || ![target.id, promoted.id].includes(JSON.parse(row).id));
        expected.set(file, Buffer.from(kept.join("\n")));
      }
    }
    const plan = planPurge(home, { entryId: target.id });
    expect(plan.remove).toEqual([target, promoted].map(row => ({ id: row.id, rowHash: hashJSON(row) })).sort((a, b) => a.id.localeCompare(b.id)));
    expect(planPeerLocalPurge(home, plan.remove).remove).toEqual(plan.remove);
    expect(await applyPurge(home, plan)).toMatchObject({ removed: plan.remove });
    expect(readFinishedRemotePurge(home).removed).toEqual(plan.remove);
    let rows = 0;
    for (const dir of [user, project]) {
      const output = segments(dir);
      rows += output.rows;
      for (const [file, lines] of output.files) {
        expect(expected.get(file)?.equals(Buffer.from(lines.join("\n"))), file).toBe(true);
        expected.delete(file);
      }
    }
    expect(rows).toBe(20_001);
    expect(expected.size).toBe(0);

    // Each realm still fits separately. The project alone adds 60 MiB in 15,360 nonblank rows.
    const next = planPurge(home, { entryId: id });
    writeFileSync(join(project, "log", "bulk.jsonl"), (survivor.padStart(4095) + "\n").repeat(15_360), { mode: 0o600 });
    expect(() => planPurge(home, { entryId: id })).toThrow(PlacementSourceBoundError);
    await expectNoCut(home, next, { kind: "bytes", limit: 64 * 1024 * 1024 });
  } finally { f.close(); }
}, 120_000);

test("purge follows cross-realm promotions once and checks peer hashes before missing dependents", async () => {
  const f = await createPlacementInspectionFixture({ seed(store, project) {
    const target = store.note(inspectionNote("project target", project));
    const shared = store.note({ ...inspectionNote("shared promotion", project, "shared"), promotedFrom: target });
    const child = store.note({ ...inspectionNote("project descendant", project), promotedFrom: shared });
    const suggestion = store.suggest(child, shared, "same_topic")!;
    return { target, shared, child, suggestion };
  } });
  try {
    const { target, shared, child, suggestion } = f.ids;
    if (!target || !shared || !child || !suggestion) throw Error("missing cross-realm fixture ID");
    const { base, markerHash, rows } = previewSyncPlacementSources(f.home);
    // Migration copies the suggestion into both realms. The global closure removes it once.
    const copies = [...rows.values()].filter(item => item.row.id === suggestion);
    expect(copies.map(item => item.key.realm.scope).sort()).toEqual(["project", "user"]);
    const plan = planPurge(f.home, { entryId: target });
    expect(plan.source.binding).toBe(hashJSON([markerHash, base.sourceHash, base.aliasesHash, base.homeHash, base.policyHash]));
    expect(plan.remove.map(row => row.id)).toEqual([target, shared, child, suggestion].sort());
    const parent = plan.remove.find(row => row.id === target)!;
    const promotion = plan.remove.find(row => row.id === shared)!;
    expect(() => planPeerLocalPurge(f.home, [parent])).toThrow("amem purge " + shared);
    // The user copy of the suggestion precedes the project child. A conflicting hash takes priority over both.
    expect(() => planPeerLocalPurge(f.home, [parent, promotion])).toThrow("amem purge " + suggestion);
    const conflict = { ...promotion, rowHash: parent.rowHash };
    expect(() => planPeerLocalPurge(f.home, [parent, promotion, conflict])).toThrow("local row hash differs");
    // Cross the user limit inside the legacy snapshot, before the current generation is read.
    const row = [...rows.values()].find(item => item.row.id === shared)!.row;
    appendFileSync(join(f.home, "user", "legacy-main", "log", row.machine + ".jsonl"), (canonicalJSON(row) + "\n").repeat(20_001), { mode: 0o600 });
    await expectPurgeRowRefusal(f.home, target, "user");
  } finally { f.close(); }
}, 30_000);
