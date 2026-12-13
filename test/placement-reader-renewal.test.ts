import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJSON } from "../src/memory/generation.ts";
import { assertCuratedShardPaths, resolveShardProfile } from "../src/memory/shard.ts";
import { activateSyncPlacement } from "../src/memory/sync-placement-activation.ts";
import { readEffectiveSyncPlacementWriters } from "../src/memory/sync-placement-effective-writers.ts";
import { applyRealmAdmission } from "../src/memory/sync-placement-realm-admission.ts";
import { createRealmExtension } from "../src/memory/sync-placement-realm-extension-format.ts";
import { REALM_EXTENSION_LOG } from "../src/memory/sync-placement-realm-extension-storage.ts";
import { placementInventory } from "../src/memory/sync-placement-inventory.ts";
import { WRITER_RENEWAL_INTENT_FILE } from "../src/memory/sync-placement-writer-revision-format.ts";
import { activationOwnRoot } from "./fakes/sync-placement-activation.ts";
import { closeInventoryFixtures, inventoryFixture } from "./fakes/sync-placement-inventory.ts";

afterEach(closeInventoryFixtures);

async function setup(extended: boolean, priorRevision = false) {
  const { home, projects, extraWriterRoot } = await inventoryFixture(1, undefined, true);
  // Synthetic home only, with the same renewal prerequisite as the writer tests.
  writeFileSync(join(home, "formats.json"), canonicalJSON([{ surface: "home", minReader: "0.22.0", since: "2026-11-06" }]) + "\n", { mode: 0o600 });
  const options = { mode: "apply" as const, memoryDir: home, ownRoot: activationOwnRoot, writerRoots: [activationOwnRoot], authorize: () => true };
  if (priorRevision) {
    expect(await activateSyncPlacement(options)).toMatchObject({ renewed: true, sequence: 1 });
    options.writerRoots.push(extraWriterRoot!);
  }
  if (extended) {
    const project = "example.test/placement/later";
    expect(await applyRealmAdmission(home, project, { mode: "apply" })).toMatchObject({ state: "admitted" });
    projects.push(project);
  }
  const read = () => [
    resolveShardProfile(home, { user: true }),
    ...projects.map(project => resolveShardProfile(home, { project })),
  ];
  return { home, read, projects, options };
}

function observe(fn: () => unknown) {
  try { return fn(); } catch (error) { return error; }
}

const phases = ["intent-started", "intent-published", "commit-started", "commit-fsync", "intent-cleared"];
for (const scenario of ["initial realms", "admitted at genesis", "admitted after a renewal"]) {
  test(`#874: sealed profiles survive a writer renewal with ${scenario}`, async () => {
    const extended = scenario !== "initial realms", prior = scenario === "admitted after a renewal";
    const { home, read, projects, options } = await setup(extended, prior);
    const before = read();
    const visited = new Map<string, { profiles: unknown[]; authority: unknown; inventory: unknown; paths: unknown }>();
    const result = await activateSyncPlacement({ ...options, renewalCheckpoint(phase) {
      if (!phases.includes(phase)) return;
      // Observe all realms independently. A thrown assertion inside this callback gets remapped to a renewal error.
      visited.set(phase, {
        profiles: [
          observe(() => resolveShardProfile(home, { user: true })),
          ...projects.map(project => observe(() => resolveShardProfile(home, { project }))),
        ],
        authority: observe(() => readEffectiveSyncPlacementWriters(home)),
        inventory: observe(() => placementInventory(home)),
        paths: observe(() => assertCuratedShardPaths(home, { project: projects[0]! })),
      });
    } });
    expect(result).toMatchObject({ active: true, renewed: true, sequence: prior ? 2 : 1 });
    expect([...visited.keys()]).toEqual(phases);
    for (const [phase, observed] of visited) {
      expect(observed.profiles, phase).toEqual(before);
      if (phase === "intent-cleared") {
        expect(observed.authority).not.toBeInstanceOf(Error);
        expect(observed.inventory).not.toBeInstanceOf(Error);
        expect(observed.paths).toBeUndefined();
      } else {
        expect(observed.authority).toBeInstanceOf(Error);
        if (extended) {
          expect(observed.inventory).toBeInstanceOf(Error);
          expect(observed.paths).toBeInstanceOf(Error);
        }
      }
    }
    expect(read()).toEqual(before);
    expect(readEffectiveSyncPlacementWriters(home).roots).toHaveLength(options.writerRoots.length);
  }, 60_000);
}

test("#874: a corrupted pending intent cannot authorize a profile read through an extension", async () => {
  const { home, read, options } = await setup(true);
  await expect(activateSyncPlacement({ ...options, renewalCheckpoint(phase) {
    if (phase === "intent-published") throw Error("fixture interruption");
  } })).rejects.toThrow();
  const file = join(home, WRITER_RENEWAL_INTENT_FILE);
  const intent = JSON.parse(readFileSync(file, "utf8"));
  intent.previousLogBytes++;
  writeFileSync(file, canonicalJSON(intent) + "\n");
  expect(read).toThrow();
  expect(() => readEffectiveSyncPlacementWriters(home)).toThrow();
}, 60_000);

test("#874: a complete pending commit cannot serve as an extension anchor", async () => {
  const { home, read, options } = await setup(true);
  const before = read();
  await expect(activateSyncPlacement({ ...options, renewalCheckpoint(phase) {
    if (phase === "commit-fsync") throw Error("fixture interruption");
  } })).rejects.toThrow();
  expect(read()).toEqual(before);
  const intent = JSON.parse(readFileSync(join(home, WRITER_RENEWAL_INTENT_FILE), "utf8"));
  const file = join(home, REALM_EXTENSION_LOG);
  const { seal, ...body } = JSON.parse(readFileSync(file, "utf8"));
  const forged = createRealmExtension({ ...body, writerHash: intent.commit.seal });
  expect(forged.seal).not.toBe(seal);
  writeFileSync(file, canonicalJSON(forged) + "\n");
  expect(read).toThrow();
}, 60_000);
