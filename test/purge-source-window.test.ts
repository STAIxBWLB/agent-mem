import { expect, test } from "bun:test";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJSON, hashJSON } from "../src/memory/generation.ts";
import { planPeerLocalPurge, planPurge, revalidatePurgePlan } from "../src/memory/purge-plan.ts";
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

test("#1277 purge replays 20,000 physical rows across five projects and refuses the next row", async () => {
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

    // Step 5 of #1277 is expected to replace this home-wide refusal with per-realm admission.
    const dir = shardDir(f.base, target.project);
    appendFileSync(join(dir, "log", target.machine + ".jsonl"), canonicalJSON(target) + "\n");
    expect(segments(dir).rows).toBe(4_001);
    expectRowRefusal(f.base, () => planPurge(f.base, input));
    expectRowRefusal(f.base, () => planPeerLocalPurge(f.base, plan.remove));
    await withPlacementActivationFences(f.base, seed.directories, async (_mutation, owner) => {
      // Snapshot inside the fences so acquisition and release of the locks are outside the comparison.
      expectRowRefusal(f.base, () => revalidatePurgePlan(f.base, plan, owner));
    });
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
  } finally { f.close(); }
}, 30_000);
