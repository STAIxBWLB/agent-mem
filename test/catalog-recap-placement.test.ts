import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runCli } from "../src/cli.ts";
import { readCatalogFresh } from "../src/memory/catalog.ts";
import { openCuratedForRead } from "../src/memory/curated-read.ts";
import { withBriefSnapshot } from "../src/memory/doctor.ts";
import { ensureShardDescriptor, placementRealmGap, placementRealmView, shardDir } from "../src/memory/shard.ts";
import { applyRealmAdmission } from "../src/memory/sync-placement-realm-admission.ts";
import { openShardStore } from "../src/memory/store.ts";
import { sessionStartBrief } from "../src/session-brief.ts";
import { plugin } from "../src/ui/plugin.ts";
import { closeInventoryFixtures, installSyntheticRealm, inventoryFixture } from "./fakes/sync-placement-inventory.ts";
import { inspectionFilesystemSnapshot } from "./fakes/sync-placement-inspection.ts";

afterEach(closeInventoryFixtures);

test("legacy captured catalog keeps its diagnostic path when the profile is malformed", () => {
  const home = mkdtempSync(join(tmpdir(), "amem-catalog-legacy-"));
  try {
    writeFileSync(join(home, "profile.json"), "invalid json");
    writeFileSync(join(home, "shards.json"), JSON.stringify({ schema: "agent-mem.shards/v1", generation: "a".repeat(32), phase: "captured", selectorRevision: "legacy" }));
    expect(readCatalogFresh(home)).toEqual([]);
    writeFileSync(join(home, "shards.json"), JSON.stringify({ schema: "unknown" }));
    expect(() => readCatalogFresh(home)).toThrow("curated shard selection is unavailable or invalid");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("active placement catalog and Recap include an admitted realm without changing the source for its private snapshot", async () => {
  const initial = "example.test/catalog/initial", admitted = "example.test/catalog/admitted", captureOnly = "example.test/catalog/capture";
  const f = await inventoryFixture(1, [initial], true);
  expect(await applyRealmAdmission(f.home, admitted, { mode: "apply" })).toMatchObject({ state: "admitted" });
  const writer = openShardStore({ memoryDir: f.home, project: admitted, deferPromotions: true });
  try { writer.note({ op: "note", project: admitted, scope: "project", tier: "long", kind: "finding", peer: "person", source: "person", text: "admitted recap evidence", about: [] }); }
  finally { writer.close(); }
  ensureShardDescriptor(f.home, captureOnly);
  const rows = readCatalogFresh(f.home);
  expect(rows.map(row => row.key)).toEqual([admitted, captureOnly, initial].sort());
  expect(rows.find(row => row.key === captureOnly)?.curatedEntries).toBe(0);
  expect(existsSync(join(shardDir(f.home, captureOnly), "generation.json"))).toBe(false);
  expect(openCuratedForRead(f.home, captureOnly)).toBeUndefined();
  const saved = process.env.AMEM_HOME; process.env.AMEM_HOME = f.home;
  try {
    const marked = JSON.parse(await runCli(["projects", "--json"], { cwd: f.root, env: { AGENTHUB_PEER_ID: "test" } }));
    expect(marked.map((row: { key: string }) => row.key)).toContain(admitted);
    const crossProject = JSON.parse(await runCli(["search", "--all-projects", "admitted recap evidence", "--json"], { cwd: f.root, env: { AGENTHUB_PEER_ID: "test" } }));
    expect(crossProject.projects).toContain(captureOnly);
    expect(crossProject.hits.map((hit: { project: string }) => hit.project)).toContain(admitted);
    const before = inspectionFilesystemSnapshot(f.home);
    const brief = await withBriefSnapshot(f.home, admitted, measureOnly => sessionStartBrief({ cwd: f.root, base: f.home, project: admitted, repository: false, measureOnly }));
    expect(JSON.stringify(brief)).toContain("admitted recap evidence");
    expect(inspectionFilesystemSnapshot(f.home)).toEqual(before);
    const messages: string[] = [], provider = await plugin.open({ home: f.root, log: line => messages.push(line) });
    try {
      const recap = await provider.snapshot({ panel: "recap", after: 0, project: admitted });
      expect(JSON.stringify(recap)).toContain("admitted recap evidence");
      expect(messages.some(line => line.includes("project catalog unavailable"))).toBe(false);
    } finally { await provider.close(); }
  } finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; }
}, 120_000);

test("damaged placement activation refuses the catalog and Recap without modifying the damaged home", async () => {
  const project = "example.test/catalog/damaged", f = await inventoryFixture(1, [project], true);
  rmSync(join(f.home, "sync-placement", "active.json"));
  const before = inspectionFilesystemSnapshot(f.home);
  expect(() => readCatalogFresh(f.home)).toThrow();
  await expect(withBriefSnapshot(f.home, project, async () => null)).rejects.toThrow();
  expect(inspectionFilesystemSnapshot(f.home)).toEqual(before);
}, 120_000);

test("either v3 marker activates the narrow selector check without permitting a mixed pair", async () => {
  const project = "example.test/catalog/marker", f = await inventoryFixture(1, [project], true);
  const profileFile = join(f.home, "profile.json"), shardsFile = join(f.home, "shards.json");
  const profile = readFileSync(profileFile), shards = readFileSync(shardsFile);
  for (const side of ["profile", "shards"] as const) {
    const file = side === "profile" ? profileFile : shardsFile, original = side === "profile" ? profile : shards;
    const value = JSON.parse(original.toString()); value.schema = side === "profile" ? "agent-mem.profile/v2" : "agent-mem.shards/v2";
    writeFileSync(file, JSON.stringify(value) + "\n");
    const before = inspectionFilesystemSnapshot(f.home);
    expect(() => readCatalogFresh(f.home)).toThrow();
    expect(inspectionFilesystemSnapshot(f.home)).toEqual(before);
    writeFileSync(file, original);
  }
  writeFileSync(shardsFile, "invalid json");
  const before = inspectionFilesystemSnapshot(f.home);
  expect(() => readCatalogFresh(f.home)).toThrow("sync placement metadata is invalid");
  expect(inspectionFilesystemSnapshot(f.home)).toEqual(before);
}, 120_000);

test("catalog never uses its narrow selector probe to open an unadmitted curated shard", async () => {
  const initial = "example.test/catalog/inside", outside = "example.test/catalog/outside", f = await inventoryFixture(1, [initial], true);
  const generation = JSON.parse(readFileSync(join(f.home, "profile.json"), "utf8")).generation;
  installSyntheticRealm(f.home, generation, outside);
  const dir = shardDir(f.home, outside), before = inspectionFilesystemSnapshot(dir);
  expect(() => readCatalogFresh(f.home)).toThrow("admit");
  expect(inspectionFilesystemSnapshot(dir)).toEqual(before);
}, 120_000);

test("#525: a restored curated realm and an unreadable scaffold are each classified, and neither is opened", async () => {
  const inside = "example.test/catalog/inside", restored = "example.test/catalog/restored", shadow = "example.test/catalog/shadow";
  const f = await inventoryFixture(1, [inside], true);
  const generation = JSON.parse(readFileSync(join(f.home, "profile.json"), "utf8")).generation;
  // A curated realm this machine already holds but never admitted: the state a key form cannot tell from capture-only.
  installSyntheticRealm(f.home, generation, restored);
  // A scaffold whose only curated marker is a link: the class check must not follow it, and must not guess either.
  ensureShardDescriptor(f.home, shadow);
  const shadowDir = shardDir(f.home, shadow);
  symlinkSync(join(shadowDir, "project.json"), join(shadowDir, "generation.json"));
  const view = placementRealmView(f.home);
  expect(view?.kind).toBe("inventory");
  expect(placementRealmGap(f.home, inside, view)).toBeUndefined();
  expect(placementRealmGap(f.home, restored, view)).toBe("curated-unadmitted");
  expect(placementRealmGap(f.home, shadow, view)).toBe("unverified");
  const before = inspectionFilesystemSnapshot(f.home);
  // The refusal a console panel prints names the class, and neither the project key nor any path.
  let message = "";
  try { openShardStore({ memoryDir: f.home, project: restored, deferPromotions: true }); } catch (error) { message = (error as Error).message; }
  expect(message).toContain("class=curated-unadmitted");
  expect(message).not.toContain(restored);
  expect(message).not.toContain(f.home);
  // #448 keeps its shape: listing still refuses this home rather than opening either realm, and nothing is written.
  expect(() => readCatalogFresh(f.home)).toThrow("admit");
  expect(inspectionFilesystemSnapshot(f.home)).toEqual(before);
}, 120_000);

test("#1098: usage and projects stay inspectable when a local shard lacks placement admission", async () => {
  const inside = "example.test/catalog/inside", restored = "example.test/catalog/restored", local = "scratch@0123abcd";
  const f = await inventoryFixture(1, [inside], true);
  const generation = JSON.parse(readFileSync(join(f.home, "profile.json"), "utf8")).generation;
  installSyntheticRealm(f.home, generation, restored);
  ensureShardDescriptor(f.home, local);
  // AC2: refused shards stay byte-identical; elsewhere only reader leases and SQLite shared-memory files of admitted reads may appear.
  const refused = [restored, local].map(key => shardDir(f.home, key)), before = refused.map(dir => inspectionFilesystemSnapshot(dir)), files = homeFiles(f.home);
  const saved = process.env.AMEM_HOME; process.env.AMEM_HOME = f.home;
  try {
    const rows = JSON.parse(await runCli(["projects", "--json"], { cwd: f.root }));
    expect(rows.map((row: { key: string }) => row.key)).toEqual([inside, restored, local].sort((a, b) => a.localeCompare(b)));
    const byKey = (key: string) => rows.find((row: { key: string }) => row.key === key);
    expect(byKey(inside)).toMatchObject({ curatedAvailable: true });
    expect(byKey(inside).curatedUnavailable).toBeUndefined();
    expect(byKey(restored)).toMatchObject({ curatedEntries: null, curatedLastAt: null, curatedAvailable: false, curatedUnavailable: "placement-curated-unadmitted" });
    expect(byKey(local)).toMatchObject({ curatedEntries: null, curatedAvailable: false, curatedUnavailable: "placement-local-key" });
    expect(typeof byKey(restored).diskBytes).toBe("number");
    const usage = JSON.parse(await runCli(["usage", "--limit", "5", "--json"], { cwd: f.root }));
    expect(usage.totals).toMatchObject({ shards: 3, curatedEntries: null });
    expect(usage.incompleteCurated).toEqual([{ key: local, reason: "placement-local-key" }, { key: restored, reason: "placement-curated-unadmitted" }].sort((a, b) => a.key.localeCompare(b.key)));
    const text = await runCli(["usage", "--limit", "5"], { cwd: f.root });
    expect(text).toContain("curated count incomplete");
    expect(text).toContain("amem migrate --sync-placement --admit");
    // Marked callers get the same bounded facts; diagnostics name a reason code, never a path.
    for (const args of [["projects", "--json"], ["usage", "--json"], ["projects", "--all", "--json"], ["usage", "--all"]]) {
      const out = await runCli(args, { cwd: f.root, env: { AGENTHUB_PEER_ID: "test" } });
      expect(out).not.toContain(f.home);
      expect(out).not.toContain("keyHash");
    }
    const projectsText = await runCli(["projects"], { cwd: f.root });
    expect(projectsText).toContain(restored);
    // The default catalog scan (pickers, Recap, rebuild) keeps its strict refusal.
    expect(() => readCatalogFresh(f.home)).toThrow("admit");
  } finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; }
  expect(refused.map(dir => inspectionFilesystemSnapshot(dir))).toEqual(before);
  expect(homeFiles(f.home)).toEqual(files);
}, 120_000);

/** Regular files under the home with their bytes, leaving out reader leases and SQLite shared-memory/WAL files that admitted reads touch. */
function homeFiles(dir: string, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const rel = join(prefix, entry.name);
    if (/(^|\/)(readers|shard-readers|reader-leases|leases)$/.test(rel) || /-(shm|wal)$/.test(entry.name)) continue;
    if (entry.isDirectory()) Object.assign(out, homeFiles(dir, rel));
    else out[rel] = entry.isFile() ? createHash("sha256").update(readFileSync(join(dir, rel))).digest("hex") : "link";
  }
  return out;
}

test("#1098: inspection still refuses unverified shards and damaged selectors", async () => {
  const inside = "example.test/catalog/inside", shadow = "example.test/catalog/shadow";
  const f = await inventoryFixture(1, [inside], true);
  ensureShardDescriptor(f.home, shadow);
  const shadowDir = shardDir(f.home, shadow);
  symlinkSync(join(shadowDir, "project.json"), join(shadowDir, "generation.json"));
  const saved = process.env.AMEM_HOME; process.env.AMEM_HOME = f.home;
  try {
    const before = inspectionFilesystemSnapshot(f.home);
    await expect(runCli(["projects", "--json"], { cwd: f.root })).rejects.toThrow();
    await expect(runCli(["usage", "--json"], { cwd: f.root })).rejects.toThrow();
    rmSync(shadowDir, { recursive: true });
    rmSync(join(f.home, "sync-placement", "active.json"));
    await expect(runCli(["projects", "--json"], { cwd: f.root })).rejects.toThrow();
    await expect(runCli(["usage", "--json"], { cwd: f.root })).rejects.toThrow();
    expect(before).toBeDefined();
  } finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; }
}, 120_000);
