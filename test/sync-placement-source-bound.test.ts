import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
// The fixture is imported before the capture module so the journal error base class initializes first.
import { createPlacementInspectionFixture, type PlacementInspectionFixture } from "./fakes/sync-placement-inspection.ts";
import { PlacementSourceBoundError, previewSelectedSyncPlacementSources, previewSyncPlacementSources } from "../src/memory/sync-placement-capture.ts";
import { projectDirectorySnapshot, projectDirectorySourceFacts, PLACEMENT_PROJECT_ENTRY_LIMIT, PLACEMENT_PROJECT_ENTRY_WARNING_AT, PLACEMENT_REALM_WARNING_AT, placementProjectInventoryNearBound } from "../src/memory/sync-placement-project-directories.ts";
import { shardKeyHash } from "../src/memory/shard.ts";
import { hashJSON } from "../src/memory/generation.ts";

const fixtures: PlacementInspectionFixture[] = [];
afterEach(() => { for (const fixture of fixtures.splice(0).reverse()) fixture.close(); });

/** Clones the fixture's activated project realm under new keys, then adds project.json-only scaffolds. */
function grow(home: string, realms: number, scaffolds: number): void {
  const projects = join(home, "projects"), source = readdirSync(projects)[0]!;
  const rekey = (dir: string, key: string) => {
    const descriptor = JSON.parse(readFileSync(join(dir, "project.json"), "utf8"));
    writeFileSync(join(dir, "project.json"), JSON.stringify({ ...descriptor, key }), { mode: 0o600 });
  };
  for (let i = 0; i < realms; i++) {
    const key = `example.test/placement/bound/realm-${i}`, dir = join(projects, shardKeyHash(key));
    cpSync(join(projects, source), dir, { recursive: true }); rekey(dir, key);
  }
  const descriptor = readFileSync(join(projects, source, "project.json"), "utf8");
  for (let i = 0; i < scaffolds; i++) {
    const key = `example.test/placement/bound/scaffold-${i}`, dir = join(projects, shardKeyHash(key));
    mkdirSync(dir, { mode: 0o700 }); writeFileSync(join(dir, "project.json"), descriptor, { mode: 0o600 }); rekey(dir, key);
  }
}

test("#550: a home past 256 metadata objects captures when each scope stays within its bound", async () => {
  const f = await createPlacementInspectionFixture(); fixtures.push(f);
  // 31 activated project realms (8 or 9 objects each), 62 scaffolds (1 each), the user realm and the home markers.
  grow(f.home, 30, 62);
  const preview = previewSyncPlacementSources(f.home), captured = f.capture();
  expect(preview.base.realms.length).toBe(32);
  expect(preview.base.sourceHash).toBe(captured.context.sourceHash);
  expect([...preview.rows.keys()]).toEqual([...captured.rows.keys()]);
  preview.assertSourcesUnchanged();
});

test("#550: per-scope attribution leaves the sealed source hash of a small home unchanged", async () => {
  const f = await createPlacementInspectionFixture(); fixtures.push(f);
  const first = previewSyncPlacementSources(f.home).base.sourceHash;
  expect(previewSyncPlacementSources(f.home).base.sourceHash).toBe(first);
  expect(f.capture().context.sourceHash).toBe(first);
});

test("#863: the existing projects listing contribution to sourceHash stays pinned", () => {
  const facts = projectDirectorySourceFacts({ path: "/memory/projects", present: true,
    names: ["0000000000000001", "0000000000000002"], stat: { dev: 1n, ino: 2n, uid: 501n } as never });
  expect(hashJSON(facts)).toBe("6e758875628152cea3904e05da64778144d09dc39e84f601a0e5e63604f16e7e");
});

test("#863: doctor warns before either placement source bound is reached", () => {
  expect(placementProjectInventoryNearBound(PLACEMENT_PROJECT_ENTRY_WARNING_AT - 1, 0)).toBe(false);
  expect(placementProjectInventoryNearBound(PLACEMENT_PROJECT_ENTRY_WARNING_AT, 0)).toBe(true);
  expect(placementProjectInventoryNearBound(0, PLACEMENT_REALM_WARNING_AT - 1)).toBe(false);
  expect(placementProjectInventoryNearBound(0, PLACEMENT_REALM_WARNING_AT)).toBe(true);
});

test("#863: a projects directory past its separate enumeration bound refuses with the observed source-files bound", async () => {
  const f = await createPlacementInspectionFixture(); fixtures.push(f);
  grow(f.home, 0, PLACEMENT_PROJECT_ENTRY_LIMIT);
  const before = f.snapshot();
  let error: unknown; try { previewSyncPlacementSources(f.home); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(PlacementSourceBoundError);
  expect((error as PlacementSourceBoundError).bound).toEqual({ kind: "source-files", limit: PLACEMENT_PROJECT_ENTRY_LIMIT, observed: PLACEMENT_PROJECT_ENTRY_LIMIT + 1 });
  expect((error as PlacementSourceBoundError).nextStep).toContain("amem gc --empty-shards");
  expect((error as Error).message).toContain("project-directory enumeration cap is 2048");
  expect(f.snapshot()).toEqual(before);
});

test("#550: a selection past 256 realms keeps its separate source-files refusal", async () => {
  const f = await createPlacementInspectionFixture(); fixtures.push(f);
  const selected = Array.from({ length: 257 }, (_, i) => ({ scope: "project" as const, keyHash: i.toString(16).padStart(64, "0") }));
  expect(() => previewSelectedSyncPlacementSources(f.home, selected)).toThrow(PlacementSourceBoundError);
});

test("#863: the captured realm bound remains 256 after the project-entry cap is raised", async () => {
  const f = await createPlacementInspectionFixture(); fixtures.push(f);
  grow(f.home, 255, 0);
  let error: unknown; try { previewSyncPlacementSources(f.home); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(PlacementSourceBoundError);
  expect((error as PlacementSourceBoundError).bound).toEqual({ kind: "source-files", limit: 256, observed: 257 });
});

test("#863 AC3: selected capture still counts every activated project realm and the user realm", async () => {
  const f = await createPlacementInspectionFixture(); fixtures.push(f);
  grow(f.home, 255, 0);
  const selection = [{ scope: "project" as const, keyHash: createHash("sha256").update(f.project).digest("hex") }];
  let error: unknown; try { previewSelectedSyncPlacementSources(f.home, selection); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(PlacementSourceBoundError);
  expect((error as PlacementSourceBoundError).bound).toEqual({ kind: "source-files", limit: 256, observed: 257 });
});

test("#863: an absent realm marker appearing after capture invalidates the source snapshot", async () => {
  const f = await createPlacementInspectionFixture(); fixtures.push(f);
  grow(f.home, 0, 1);
  const key = "example.test/placement/bound/scaffold-0", dir = join(f.home, "projects", shardKeyHash(key));
  const preview = previewSyncPlacementSources(f.home);
  writeFileSync(join(dir, "generation.json"), "{}\n", { mode: 0o600 });
  expect(() => preview.assertSourcesUnchanged()).toThrow();
});

test("#863: project entry symlinks and entries that change kind fail closed", async () => {
  const linked = await createPlacementInspectionFixture(); fixtures.push(linked);
  const projects = join(linked.home, "projects"), target = readdirSync(projects)[0]!;
  symlinkSync(join(projects, target), join(projects, shardKeyHash("example.test/placement/bound/link")));
  expect(() => previewSyncPlacementSources(linked.home)).toThrow();

  const changed = await createPlacementInspectionFixture(); fixtures.push(changed);
  grow(changed.home, 0, 1);
  const snapshot = projectDirectorySnapshot(join(changed.home, "projects"));
  const dir = join(changed.home, "projects", shardKeyHash("example.test/placement/bound/scaffold-0"));
  renameSync(dir, `${dir}.moved`); writeFileSync(dir, "changed kind", { mode: 0o600 });
  expect(() => snapshot.assertUnchanged()).toThrow();
});
