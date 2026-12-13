import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MemoryStore, openShardStore } from "../src/memory/store.ts";
import { realPath } from "../src/memory/platform.ts";
import { canonicalJSON, hashJSON, readSelector } from "../src/memory/generation.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { activatePublicPruneView } from "../src/memory/public-prune-activation.ts";
import { advancePublicPruneView, type PublicPruneAdvanceStage } from "../src/memory/public-prune-advance.ts";
import { readPublicPruneViewForActivation, publicPruneViewHash, PUBLIC_PRUNE_INTENT } from "../src/memory/public-prune-view.ts";
import { preparePublicPruneInput, persistPublicPruneInput } from "../src/memory/public-prune-inputs.ts";
import { ensureShardDescriptor, readShardedSelection, resolveShardProfile, shardDir, shardKeyHash } from "../src/memory/shard.ts";
import { acquireMutation } from "../src/memory/mutation.ts";
import { captureSyncPlacementContext, PlacementPendingSourceError, previewSyncPlacementSources } from "../src/memory/sync-placement-capture.ts";
import { planPlacementJournal, preparePlacementJournal, type PlacementJournalPort } from "../src/memory/sync-placement-journal.ts";
import { ensurePlacementFence } from "../src/memory/sync-placement-journal-storage.ts";
import { PLACEMENT_FORMAT, PLACEMENT_SHARDS_SCHEMA } from "../src/memory/sync-placement-format.ts";
import { applyRealmAdmission } from "../src/memory/sync-placement-realm-admission.ts";
import { previewRealmAdmission } from "../src/memory/sync-placement-realm-admission.ts";
import { REALM_INTENT_PREFIX } from "../src/memory/sync-placement-realm-pending.ts";
import { PLACEMENT_PROJECT_ENTRY_LIMIT, PLACEMENT_REALM_LIMIT } from "../src/memory/sync-placement-project-directories.ts";
import { closeInventoryFixtures, installSyntheticRealm, inventoryFixture } from "./fakes/sync-placement-inventory.ts";
import { runCli } from "../src/cli.ts";

const PROJECT = "placement-admission", G = "e".repeat(32), roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); closeInventoryFixtures(); });
function json(file: string) { return JSON.parse(readFileSync(file, "utf8")); }
function write(file: string, value: unknown) { writeFileSync(file, canonicalJSON(value) + "\n", { mode: 0o600 }); }
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (folder: string, prefix: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const relative = prefix + entry.name, file = join(folder, entry.name);
      if (entry.isDirectory()) { out[relative + "/"] = "directory"; walk(file, relative + "/"); }
      else out[relative] = hashJSON(readFileSync(file).toString("base64"));
    }
  };
  walk(dir, ""); return out;
}

function fillProjectEntries(home: string, count: number): void {
  const projects = join(home, "projects"), names = new Set(readdirSync(projects));
  for (let i = 0; names.size < count; i++) {
    const key = `capacity@${i.toString(16).padStart(8, "0")}`, name = shardKeyHash(key);
    if (names.has(name)) continue;
    ensureShardDescriptor(home, key); names.add(name);
  }
}

function addGenerationRealms(home: string, generation: string, count: number): void {
  for (let i = 0; i < count; i++) installSyntheticRealm(home, generation, `example.test/admission/bound-realm-${i}`);
}

function ageTree(dir: string, date: Date): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) ageTree(path, date);
    utimesSync(path, date, date);
  }
  utimesSync(dir, date, date);
}

test("#863/#618: local --admit preserves a typed source bound in preview and apply errors, with or without --json", async () => {
  const f = await inventoryFixture(1), projects = join(f.home, "projects"), names = new Set(readdirSync(projects));
  for (let i = 0; names.size <= PLACEMENT_PROJECT_ENTRY_LIMIT; i++) {
    const name = i.toString(16).padStart(16, "0");
    if (names.has(name)) continue;
    mkdirSync(join(projects, name), { mode: 0o700 }); names.add(name);
  }
  const saved = process.env.AMEM_HOME; process.env.AMEM_HOME = f.home;
  try {
    const before = tree(f.home);
    const target = "example.test/admission/realm-bound";
    const directError = await Promise.resolve().then(() => previewRealmAdmission(f.home, target)).then(() => undefined, caught => caught as Error & { causeClass?: string });
    expect(directError).toMatchObject({ causeClass: "bound" });
    for (const { env, marked } of [{ env: {}, marked: false }, { env: { CLAUDECODE: "1" }, marked: true }]) {
      for (const mode of ["--dry-run", "--apply"] as const) for (const jsonMode of [false, true]) {
        const args = ["migrate", "--sync-placement", "--admit", target, mode, ...(jsonMode ? ["--json"] : [])];
        if (jsonMode) {
          let exitCode = 0;
          const output = await runCli(args, { cwd: f.root, env, onExitCode: code => { exitCode = code; } });
          expect(exitCode).toBe(1);
          expect(JSON.parse(output)).toMatchObject({ state: "unavailable", sourceBlocker: { kind: "bound",
            bound: { kind: "source-files", observed: PLACEMENT_PROJECT_ENTRY_LIMIT + 1, limit: PLACEMENT_PROJECT_ENTRY_LIMIT },
            nextStep: expect.stringContaining("amem gc --empty-shards") } });
        } else {
          const error = await runCli(args, { cwd: f.root, env }).then(() => undefined,
            caught => caught as Error & { causeClass?: string; bound?: { kind?: string; observed?: number; limit?: number }; nextStep?: string });
          expect(error?.message).toContain(`observed ${PLACEMENT_PROJECT_ENTRY_LIMIT + 1}, limit ${PLACEMENT_PROJECT_ENTRY_LIMIT}`);
          expect(error?.message).toContain("amem gc --empty-shards");
          if (!marked) expect(error).toMatchObject({ causeClass: "bound", bound: { kind: "source-files", observed: PLACEMENT_PROJECT_ENTRY_LIMIT + 1, limit: PLACEMENT_PROJECT_ENTRY_LIMIT },
            nextStep: expect.stringContaining("amem gc --empty-shards") });
        }
      }
    }
    expect(tree(f.home)).toEqual(before);
  } finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; }
});

test("#618: a real metadata failure remains a metadata refusal for local --admit", async () => {
  const f = await inventoryFixture(1), shard = join(f.home, "projects", shardKeyHash(f.projects[0]!));
  const descriptor = join(shard, "project.json"); rmSync(descriptor); symlinkSync(join(f.home, "machine.json"), descriptor);
  const saved = process.env.AMEM_HOME; process.env.AMEM_HOME = f.home;
  try {
    const target = "example.test/admission/metadata";
    for (const env of [{}, { CLAUDECODE: "1" }]) for (const mode of ["--dry-run", "--apply"] as const) for (const jsonMode of [false, true]) {
      const error = await runCli(["migrate", "--sync-placement", "--admit", target, mode, ...(jsonMode ? ["--json"] : [])], { cwd: f.root, env })
        .then(() => undefined, caught => caught as Error & { causeClass?: string });
      if ("CLAUDECODE" in env) {
        expect(error?.message).toBe("Memory operation unavailable or refused; no partial result is shown.");
        expect(error?.message).not.toContain("metadata");
      } else {
        expect(error).toMatchObject({ causeClass: "metadata" });
        expect(error?.message).toContain("Sync placement realm admission is metadata");
        expect(error?.message).not.toContain("source bound");
      }
    }
  } finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; }
});

for (const capacity of ["project entries", "generation realms"] as const) {
  test(`#863: prospective ${capacity} capacity admits exactly at the limit`, async () => {
    const f = await inventoryFixture(1, [PROJECT], true), generation = json(join(f.home, "profile.json")).generation;
    const target = `example.test/admission/exact-${capacity.replaceAll(" ", "-")}`;
    if (capacity === "project entries") fillProjectEntries(f.home, PLACEMENT_PROJECT_ENTRY_LIMIT - 1);
    else addGenerationRealms(f.home, generation, PLACEMENT_REALM_LIMIT - 3);
    expect(previewRealmAdmission(f.home, target).state).toBe("not-local");
    await expect(applyRealmAdmission(f.home, target, { mode: "apply" })).resolves.toMatchObject({ state: "admitted" });
    const entries = readdirSync(join(f.home, "projects"));
    if (capacity === "project entries") expect(entries).toHaveLength(PLACEMENT_PROJECT_ENTRY_LIMIT);
    else expect(entries.filter(name => existsSync(join(f.home, "projects", name, "generation.json")))).toHaveLength(PLACEMENT_REALM_LIMIT - 1);
  }, 180_000);

  test(`#863: prospective ${capacity} capacity refuses limit plus one before writes`, async () => {
    const f = await inventoryFixture(1, [PROJECT], true), generation = json(join(f.home, "profile.json")).generation;
    const target = `example.test/admission/over-${capacity.replaceAll(" ", "-")}`;
    if (capacity === "project entries") fillProjectEntries(f.home, PLACEMENT_PROJECT_ENTRY_LIMIT);
    else addGenerationRealms(f.home, generation, PLACEMENT_REALM_LIMIT - 2);
    const before = tree(f.home);
    let error: unknown;
    try { previewRealmAdmission(f.home, target); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ causeClass: "bound", bound: { observed: capacity === "project entries" ? PLACEMENT_PROJECT_ENTRY_LIMIT + 1 : PLACEMENT_REALM_LIMIT + 1,
      limit: capacity === "project entries" ? PLACEMENT_PROJECT_ENTRY_LIMIT : PLACEMENT_REALM_LIMIT } });
    await expect(applyRealmAdmission(f.home, target, { mode: "apply" })).rejects.toMatchObject({ causeClass: "bound" });
    expect(tree(f.home)).toEqual(before);
    expect(existsSync(join(shardDir(f.home, target), "generation.json"))).toBe(false);
  }, 180_000);
}

for (const recovery of ["resume", "abandon"] as const)
  test(`#863: after-intent directory growth refuses before metadata; gc restores capacity for ${recovery}`, async () => {
    const f = await inventoryFixture(1, [PROJECT], true), target = `example.test/admission/race-${recovery}`;
    fillProjectEntries(f.home, PLACEMENT_PROJECT_ENTRY_LIMIT - 1);
    let injected = false;
    await expect(applyRealmAdmission(f.home, target, { mode: "apply", checkpoint(stage) {
      if (stage !== "after-intent") return;
      for (const [key, day] of [["admission-race@0000a001", 2], ["admission-race@0000a002", 2]] as const) {
        ensureShardDescriptor(f.home, key);
        ageTree(shardDir(f.home, key), new Date(Date.now() - day * 24 * 60 * 60_000));
      }
      injected = true;
    } })).rejects.toMatchObject({ causeClass: "bound", bound: { kind: "source-files", observed: PLACEMENT_PROJECT_ENTRY_LIMIT + 1, limit: PLACEMENT_PROJECT_ENTRY_LIMIT },
      nextStep: expect.stringContaining("amem gc --empty-shards") });
    expect(injected).toBe(true);
    expect(existsSync(join(shardDir(f.home, target), "generation.json"))).toBe(false);
    expect(readdirSync(f.home).some(name => name.startsWith(REALM_INTENT_PREFIX))).toBe(true);

    const prior = process.env.AMEM_HOME; process.env.AMEM_HOME = f.home;
    try {
      for (const mode of ["resume", "abandon"] as const) {
        const args = ["migrate", "--sync-placement", "--admit", target, ...(mode === "resume" ? ["--resume"] : ["--abandon", "--confirm"]), "--json"];
        const result = JSON.parse(await runCli(args, { cwd: f.root, env: { PATH: "" } })) as { sourceBlocker?: { kind?: string; nextStep?: string } };
        expect(result.sourceBlocker).toMatchObject({ kind: "bound", nextStep: expect.stringContaining("amem gc --empty-shards") });
      }
      const gc = JSON.parse(await runCli(["gc", "--empty-shards", "--confirm", "--json"], { cwd: f.root, env: { PATH: "" } })) as { retired?: unknown[] };
      expect(gc.retired).toHaveLength(2);
      if (recovery === "resume") {
        const result = JSON.parse(await runCli(["migrate", "--sync-placement", "--admit", target, "--resume", "--json"], { cwd: f.root, env: { PATH: "" } })) as { state?: string };
        expect(result.state).toBe("admitted");
      } else {
        const result = JSON.parse(await runCli(["migrate", "--sync-placement", "--admit", target, "--abandon", "--confirm", "--json"], { cwd: f.root, env: { PATH: "" } })) as { state?: string };
        expect(result.state).toBe("abandoned");
      }
    } finally { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; }
  }, 180_000);

for (const marker of ["public-intent", "recognized-profile-lock", "unrecognized-profile-lock"] as const)
  test(`#618: ${marker} remains a pending-intent blocker in person and marked renewal/admission output`, async () => {
    const f = await inventoryFixture(1, [PROJECT], true), profile = json(join(f.home, "profile.json"));
    const intent = { schema: "agent-mem.public-prune-activation/v1", home: realPath(f.home), generation: profile.generation };
    if (marker !== "unrecognized-profile-lock") write(join(f.home, PUBLIC_PRUNE_INTENT), intent);
    if (marker !== "public-intent") write(join(f.home, "profile.lock"), { pid: process.pid, signature: "a".repeat(64), token: "b".repeat(32) });
    const saved = process.env.AMEM_HOME; process.env.AMEM_HOME = f.home;
    try {
      const direct = await Promise.resolve().then(() => previewSyncPlacementSources(f.home)).then(() => undefined, error => error);
      expect(direct).toBeInstanceOf(PlacementPendingSourceError);
      expect(direct).toMatchObject({ code: "changed" });
      const target = "example.test/admission/pending-source";
      const expectedStep = marker === "recognized-profile-lock"
        ? "amem migrate --public-prune-view --resume"
        : marker === "unrecognized-profile-lock"
          ? "Wait for the operation holding the profile lock to finish"
          : "amem migrate --public-prune-view --resume";
      for (const env of [{ PATH: "" }, { PATH: "", CLAUDECODE: "1" }]) {
        for (const jsonMode of [false, true]) {
          const renewalArgs = ["migrate", "--sync-placement", "--dry-run", ...(jsonMode ? ["--json"] : [])];
          const renewal = await runCli(renewalArgs, { cwd: f.root, env });
          if (jsonMode) expect(JSON.parse(renewal)).toMatchObject({ sourceBlocker: { kind: "pending-intent", nextStep: expect.stringContaining(expectedStep) } });
          else {
            expect(renewal).toContain(`"kind": "pending-intent"`);
            expect(renewal).toContain(expectedStep);
          }

          for (const mode of ["--dry-run", "--apply"] as const) {
            const admissionArgs = ["migrate", "--sync-placement", "--admit", target, mode, ...(jsonMode ? ["--json"] : [])];
            if (jsonMode) {
              let exitCode = 0;
              const output = await runCli(admissionArgs, { cwd: f.root, env, onExitCode: code => { exitCode = code; } });
              expect(exitCode).toBe(1);
              expect(JSON.parse(output)).toMatchObject({ state: "unavailable", sourceBlocker: { kind: "pending-intent", nextStep: expect.stringContaining(expectedStep) } });
            } else {
              const error = await runCli(admissionArgs, { cwd: f.root, env }).then(() => undefined, caught => caught as Error);
              expect(error?.message).toContain("pending source operation");
              expect(error?.message).toContain(expectedStep);
            }
          }
        }
      }
    } finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; }
  });
async function fixture(active = true) {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-placement-admission-"))); roots.push(root);
  const home = join(root, "memory"), original = new MemoryStore({ memoryDir: home, deferPromotions: true });
  const note = { op: "note" as const, project: PROJECT, scope: "project" as const, tier: "long" as const, kind: "finding" as const,
    peer: "person", source: "person" as const, text: "synthetic admission original", about: [] };
  const id = original.note(note); original.close();
  await migrateShards({ memoryDir: home, generation: G, mode: "apply", authorizedPerson: true, tty: true });
  await activatePublicPruneView({ memoryDir: home, mode: "apply", authorizedPerson: true, tty: true });
  const port: PlacementJournalPort = { attest: () => ({ writers: [{ writerId: "1".repeat(64), version: "0.22.0", pin: "2".repeat(64), publicationFormat: PLACEMENT_FORMAT, compatible: true }], legacySyncQuiesced: true }),
    policyVersion: () => "synthetic-policy-v1", authorize: () => true };
  const before = captureSyncPlacementContext(home, port), oldProfile = readFileSync(join(home, "profile.json"), "utf8"), oldShards = readFileSync(join(home, "shards.json"), "utf8");
  const preview = planPlacementJournal(home, port), alternative = planPlacementJournal(home, port);
  const { epochHash } = preparePlacementJournal(home, preview, port);
  if (active) {
    const profile = preview.plan.targetProfile;
    write(join(home, "profile.json"), profile);
    write(join(home, "shards.json"), { ...JSON.parse(oldShards), schema: PLACEMENT_SHARDS_SCHEMA, selectorRevision: hashJSON(profile), publicationFormat: PLACEMENT_FORMAT, placementHead: epochHash });
    // Explicit test-only activation. The production prepare API never installs these markers or a fence.
    const proof = captureSyncPlacementContext(home, port), mutation = acquireMutation(home, home);
    if (!mutation) throw Error("synthetic mutation unavailable");
    try { ensurePlacementFence(home, epochHash, { mutation, assertCurrent: proof.assertCurrent }); } finally { mutation(); }
  }
  const epochDir = join(home, "sync-placement", "epochs", epochHash);
  return { home, root, note, id, before, epochHash, preview, alternative, oldProfile, oldShards,
    files: { epoch: join(epochDir, "epoch.json"), activation: join(epochDir, "activation.json"), fence: join(home, "sync-placement", "active.json") } };
}
function refusedWithoutEffects(home: string): void {
  const before = tree(home);
  expect(() => openShardStore({ memoryDir: home, project: PROJECT, deferPromotions: true })).toThrow();
  expect(tree(home)).toEqual(before);
}

for (const stage of ["after-intent", "after-metadata", "after-proof", "after-append"] as const)
  test(`#863 comment 2: selectors resolve an existing admitted project at ${stage}`, async () => {
    const f = await inventoryFixture(1, [PROJECT], true);
    const target = "example.test/placement/admission-target", existing = f.projects[0]!;
    installSyntheticRealm(f.home, json(join(f.home, "profile.json")).generation as string, target);
    let observed = false;
    await expect(applyRealmAdmission(f.home, target, { mode: "apply", checkpoint(current) {
      if (current !== stage) return;
      expect(readShardedSelection(f.home).schema).toBe(PLACEMENT_SHARDS_SCHEMA);
      expect(resolveShardProfile(f.home, { project: existing }).placementHead).toBe(f.epochHash);
      observed = true;
      throw new Error("stop at the requested admission stage");
    } })).rejects.toThrow();
    expect(observed).toBe(true);
  });

test("#863 comment 2: --admit preview warns that store opens are refused during admission", async () => {
  const f = await inventoryFixture(1, undefined, true);
  const target = "example.test/placement/admission-preview-note";
  installSyntheticRealm(f.home, json(join(f.home, "profile.json")).generation as string, target);
  const prior = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.home;
  try {
    const args = ["migrate", "--sync-placement", "--admit", target, "--dry-run"];
    const before = tree(f.home);
    const preview = await runCli([...args, "--json"], { cwd: f.root, env: { PATH: "" } });
    const jsonResult = JSON.parse(preview) as { state?: string; admissionNote?: string };
    expect(jsonResult).toMatchObject({ state: "admissible", admissionNote: "New store opens are refused while realm admission runs. A running hub using this memory home may need a restart after admission completes." });
    expect(await runCli(args, { cwd: f.root, env: { PATH: "" } })).toContain(jsonResult.admissionNote!);
    expect(tree(f.home)).toEqual(before);
  } finally {
    if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior;
  }
});

test("complete matching epoch, activation and active fence admit ordinary v3 reads/writes with unchanged original rows and indexes", async () => {
  const f = await fixture(), store = openShardStore({ memoryDir: f.home, project: PROJECT, deferPromotions: true });
  let added: string;
  try {
    expect(store.get(f.id, PROJECT)?.text).toBe(f.note.text);
    const original = store.prunePort().snapshot().rows.find(source => source.row.id === f.id)!.row;
    const captured = [...f.before.rows.values()].find(source => source.row.id === f.id)!.row;
    expect(original).toEqual(captured);
    added = store.note({ ...f.note, text: "synthetic admission new row" });
    expect(store.get(added, PROJECT)?.text).toBe("synthetic admission new row");
    expect(store.profile).toMatchObject({ publicationFormat: PLACEMENT_FORMAT, placementHead: f.epochHash });
  } finally { store.close(); }
  const reopened = openShardStore({ memoryDir: f.home, project: PROJECT, deferPromotions: true });
  try { expect(reopened.get(added!, PROJECT)?.text).toBe("synthetic admission new row"); expect(reopened.get(f.id, PROJECT)?.text).toBe(f.note.text); }
  finally { reopened.close(); }
});

for (const component of ["epoch", "activation", "fence"] as const) for (const fault of ["missing", "wrong", "altered"] as const)
  test(`${fault} ${component} refuses before any derived/index admission effect`, async () => {
    const f = await fixture(), file = f.files[component];
    if (fault === "missing") rmSync(file);
    if (fault === "altered") writeFileSync(file, readFileSync(file, "utf8") + " ");
    if (fault === "wrong") {
      if (component === "epoch") write(file, { ...json(file), nonce: "0".repeat(32) });
      else if (component === "activation") write(file, f.alternative.plan);
      else write(file, { ...json(file), homeHash: "0".repeat(64) });
    }
    refusedWithoutEffects(f.home);
  });

for (const fault of ["same-size activation rewrite", "missing shard marker", "dangling shard marker"] as const) {
  test(`warm placement bindings refuse a ${fault}`, async () => {
    const f = await fixture();
    const marker = join(f.home, "shards.json");
    const stampTime = new Date("2020-01-01T00:00:00.000Z");
    utimesSync(f.files.activation, stampTime, stampTime);
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(readShardedSelection(f.home).schema).toBe(PLACEMENT_SHARDS_SCHEMA);
      expect(resolveShardProfile(f.home, { project: PROJECT }).placementHead).toBe(f.epochHash);
    }
    if (fault === "same-size activation rewrite") {
      const before = lstatSync(f.files.activation, { bigint: true });
      const value = json(f.files.activation);
      write(f.files.activation, { ...value, seal: (value.seal[0] === "0" ? "1" : "0") + value.seal.slice(1) });
      utimesSync(f.files.activation, stampTime, stampTime);
      const after = lstatSync(f.files.activation, { bigint: true });
      expect([after.dev, after.ino, after.size, after.mtimeNs]).toEqual([before.dev, before.ino, before.size, before.mtimeNs]);
      expect(after.ctimeNs).not.toBe(before.ctimeNs);
    } else {
      rmSync(marker);
      if (fault === "dangling shard marker") symlinkSync("missing-shards.json", marker);
    }
    expect(() => readShardedSelection(f.home)).toThrow();
    expect(() => resolveShardProfile(f.home, { project: PROJECT })).toThrow();
  });
}

test("durable fence rejects selector rollback to the original valid v2 pair", async () => {
  const f = await fixture();
  writeFileSync(join(f.home, "profile.json"), f.oldProfile); writeFileSync(join(f.home, "shards.json"), f.oldShards);
  refusedWithoutEffects(f.home);
});

async function advanceEmptyUser(f: Awaited<ReturnType<typeof fixture>>, checkpoint?: (stage: PublicPruneAdvanceStage) => void | Promise<void>) {
  const selection = readSelector(f.home), user = resolveShardProfile(f.home, { user: true });
  const profile = json(join(f.home, "profile.json")), current = readPublicPruneViewForActivation(f.home, profile.pruneInputSetHash, G);
  const binding = { realm: { scope: "user" as const }, receivingGeneration: G, selectorRevision: selection.revision, inputSetHash: current.realms.user ?? null };
  const prepared = preparePublicPruneInput({ dir: user.dir, binding, current: () => binding, input: null });
  const registration = persistPublicPruneInput(prepared);
  const view = { ...current, realms: { ...current.realms, user: registration.inputSetHash } };
  const result = await advancePublicPruneView({ memoryDir: f.home, view, expectedRevision: selection.revision, ...(checkpoint ? { checkpoint } : {}) });
  return { result, view };
}

test("normal public-prune maintenance preserves v3 publication fields and admission facts while a live reader rebinds", async () => {
  const f = await fixture(), profile = json(join(f.home, "profile.json")), shards = json(join(f.home, "shards.json"));
  const facts = Object.fromEntries(Object.entries(f.files).map(([name, file]) => [name, readFileSync(file, "utf8")]));
  const store = openShardStore({ memoryDir: f.home, project: PROJECT, deferPromotions: true });
  try {
    const warm = readShardedSelection(f.home);
    expect(readShardedSelection(f.home)).toEqual(warm);
    expect(resolveShardProfile(f.home, { project: PROJECT }).selectorRevision).toBe(warm.selectorRevision);
    const { result, view } = await advanceEmptyUser(f), next = json(join(f.home, "profile.json")), nextShards = json(join(f.home, "shards.json"));
    expect(readShardedSelection(f.home).selectorRevision).toBe(result.revision);
    expect(resolveShardProfile(f.home, { project: PROJECT }).selectorRevision).toBe(result.revision);
    expect(result.viewHash).toBe(publicPruneViewHash(view));
    expect(next).toEqual({ ...profile, pruneInputSetHash: result.viewHash });
    expect(nextShards).toEqual({ ...shards, selectorRevision: hashJSON(next) });
    expect(next.publicationFormat).toBe(profile.publicationFormat); expect(next.placementHead).toBe(profile.placementHead);
    expect(store.get(f.id, PROJECT)?.text).toBe(f.note.text);
    expect(store.profile.pruneInputSetHash).toBe(result.viewHash);
    for (const [name, file] of Object.entries(f.files)) { expect(facts[name]).toBeDefined(); expect(readFileSync(file, "utf8")).toBe(facts[name]!); }
    const added = store.note({ ...f.note, text: "synthetic after v3 maintenance" });
    expect(store.get(added, PROJECT)?.text).toBe("synthetic after v3 maintenance");
  } finally { store.close(); }
  const reopened = openShardStore({ memoryDir: f.home, project: PROJECT, deferPromotions: true });
  try { expect(reopened.get(f.id, PROJECT)?.text).toBe(f.note.text); } finally { reopened.close(); }
});

test("the same public-prune maintenance writer leaves a v2 home explicitly v2", async () => {
  const f = await fixture(false), before = json(join(f.home, "profile.json")), shards = json(join(f.home, "shards.json"));
  const { result } = await advanceEmptyUser(f);
  const profile = json(join(f.home, "profile.json")), nextShards = json(join(f.home, "shards.json"));
  expect(profile).toEqual({ ...before, pruneInputSetHash: result.viewHash });
  expect(nextShards).toEqual({ ...shards, selectorRevision: hashJSON(profile) });
  expect(profile.schema).toBe("agent-mem.profile/v2"); expect(nextShards.schema).toBe("agent-mem.shards/v2");
  expect(profile.publicationFormat).toBeUndefined(); expect(profile.placementHead).toBeUndefined();
  expect(existsSync(f.files.fence)).toBe(false);
});

for (const field of ["publicationFormat", "placementHead"] as const) test(`maintenance refuses an intervening change of v3 ${field} without a further writer change`, async () => {
  const f = await fixture(); let checkpointBytes: Record<string, string> | undefined;
  const persisted = () => Object.fromEntries(["profile.json", "shards.json", PUBLIC_PRUNE_INTENT, ...Object.values(f.files)].map(name => {
    const file = name.startsWith(f.home + "/") ? name : join(f.home, name); return [name, readFileSync(file, "utf8")];
  }));
  await expect(advanceEmptyUser(f, stage => {
    if (stage !== "after-intent") return;
    const file = join(f.home, "profile.json"), profile = json(file);
    write(file, { ...profile, [field]: field === "placementHead" ? "0".repeat(64) : "future-placement-format" });
    checkpointBytes = persisted();
  })).rejects.toThrow();
  expect(checkpointBytes).toBeDefined(); expect(persisted()).toEqual(checkpointBytes!);
  refusedWithoutEffects(f.home);
});
