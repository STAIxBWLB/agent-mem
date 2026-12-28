import { afterEach, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PLACEMENT_CHECKPOINT_DIR, PLACEMENT_CHECKPOINT_INTENT } from "../src/memory/sync-placement-checkpoint-format.ts";
import { canonicalJSON } from "../src/memory/generation.ts";
import { REALM_EXTENSION_LOG } from "../src/memory/sync-placement-realm-extension-storage.ts";
import * as history from "../src/memory/sync-placement-writer-history.ts";
import { closeInventoryFixtures, digest, inventoryFixture } from "./fakes/sync-placement-inventory.ts";

// #874 (B): a sealed-profile read that straddles a renewal phase change retries a bounded number of times, only on `changed`.
const real = { ...history };
let script: (InstanceType<typeof SharedWriterRevisionError>["code"] | (() => void) | undefined)[] = [];
let calls = 0;
mock.module("../src/memory/sync-placement-writer-history.ts", () => ({
  ...real,
  readProfileWriterAnchors: (...args: Parameters<typeof real.readProfileWriterAnchors>) => {
    const step = script[calls++];
    if (typeof step === "string") throw new SharedWriterRevisionError(step);
    const anchors = real.readProfileWriterAnchors(...args);
    step?.();
    return anchors;
  },
}));
// Bun 1.5 evaluates modules again per test file once a file mocks one. Take the error class from the same
// module instance the source under test loads, so its instanceof check sees the scripted `changed` (#1065).
const { SharedWriterRevisionError } = await import("../src/memory/sync-placement-writer-revision-format.ts");
const { acquireMutation } = await import("../src/memory/mutation.ts");
const { applyRealmAdmission } = await import("../src/memory/sync-placement-realm-admission.ts");
const storage = await import("../src/memory/sync-placement-journal-storage.ts");
const { createPlacementRecord } = await import("../src/memory/sync-placement-journal-format.ts");
const { PlacementRealmRefusal, resolveShardProfile, resolveStrictShardProfile, shardDir } = await import("../src/memory/shard.ts");
const { PROFILE_CHANGED_ATTEMPTS } = await import("../src/memory/sync-placement-realm-effective.ts");

afterEach(() => { script = []; calls = 0; closeInventoryFixtures(); });

async function admitted() {
  const { home, projects, epochHash } = await inventoryFixture(1, undefined, true);
  writeFileSync(join(home, "formats.json"), canonicalJSON([{ surface: "home", minReader: "0.22.0", since: "2026-11-06" }]) + "\n", { mode: 0o600 });
  const project = "example.test/placement/later";
  expect(await applyRealmAdmission(home, project, { mode: "apply" })).toMatchObject({ state: "admitted" });
  return { home, project: projects[0]!, epochHash, dir: join(home, "sync-placement", "epochs", epochHash) };
}

test("#874: a profile read retries `changed` up to the bound and then succeeds", async () => {
  const { home, project } = await admitted();
  const before = resolveShardProfile(home, { project });
  script = Array(PROFILE_CHANGED_ATTEMPTS - 1).fill("changed"); calls = 0;
  expect(resolveShardProfile(home, { project })).toEqual(before);
  expect(calls).toBe(PROFILE_CHANGED_ATTEMPTS);
}, 60_000);

test("#874: a moved extension at the final recheck retries once after a complete anchor read", async () => {
  const { home, project } = await admitted();
  const before = resolveShardProfile(home, { project });
  // Change the captured stamp once without changing the valid chain or relying on clock resolution.
  script = [() => utimesSync(join(home, REALM_EXTENSION_LOG), 1, 1)]; calls = 0;
  expect(resolveShardProfile(home, { project })).toEqual(before);
  expect(calls).toBe(2);
}, 60_000);

test("#874: `changed` past the bound, and every other cause on the first read, fail closed", async () => {
  const { home, project } = await admitted();
  script = Array(PROFILE_CHANGED_ATTEMPTS).fill("changed"); calls = 0;
  expect(() => resolveShardProfile(home, { project })).toThrow(/realm extension metadata is invalid/);
  expect(calls).toBe(PROFILE_CHANGED_ATTEMPTS);
  for (const code of ["invalid", "pending", "bound", "staging"] as const) {
    script = [code]; calls = 0;
    expect(() => resolveShardProfile(home, { project })).toThrow(/realm extension metadata is invalid/);
    expect(calls, code).toBe(1);
  }
}, 60_000);

// Advance actual on-disk evidence between the two inventory scans, even when the
// binding itself first opens active.json. No sleeps or injected journal errors.
function race(home: string, change: (attempt: number) => void) {
  storage.releasePlacementStorageCaches();
  const open = fs.openSync, fence = join(home, "sync-placement", "active.json");
  const decodes = () => storage.placementAnchorDecodes.cold + storage.placementStorageDecodes.snapshot;
  let last = decodes(), attempts = 0;
  const spy = spyOn(fs, "openSync").mockImplementation(((name: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    if (name === fence && last !== decodes()) {
      last = decodes();
      change(++attempts);
    }
    return open(name, flags, mode);
  }) as typeof fs.openSync);
  return { attempts: () => attempts, restore: () => spy.mockRestore() };
}

test("#1223: only the sealed profile tolerates a publication slot changing during journal verification", async () => {
  const { home, project, epochHash, dir } = await admitted();
  const expected = resolveShardProfile(home, { project });
  const file = join(dir, `publication-${"c".repeat(64)}-receipt.json`);
  for (const kind of ["create", "write", "strict", "full"] as const) {
    const read = race(home, attempt => appendFileSync(file, kind === "create" ? "" : String(attempt), { mode: 0o600 }));
    try {
      if (kind === "strict") expect(() => resolveStrictShardProfile(home, { project })).toThrow();
      else if (kind === "full") expect(() => storage.readPlacementJournal(home, epochHash)).toThrow(/changed/);
      else expect(resolveShardProfile(home, { project })).toEqual(expected);
      expect(read.attempts()).toBe(1);
    } finally { read.restore(); }
  }
}, 60_000);

function journalAppender(home: string, epochHash: string, dir: string) {
  const initial = storage.readPlacementJournal(home, epochHash);
  let previous = initial.headHash, sequence = initial.sequence;
  return () => {
    const rowHash = digest(`row ${++sequence}`);
    const row = createPlacementRecord(epochHash, sequence, previous, {
      kind: "hold", reason: "person-local", sourcePlacement: "synced", requestId: digest(`request ${sequence}`),
      effectHash: digest(`effect ${sequence}`), key: { realm: { scope: "user" }, id: rowHash.slice(0, 32), rowHash },
    });
    appendFileSync(join(dir, "records-00000.jsonl"), canonicalJSON(row) + "\n", { mode: 0o600 });
    previous = row.seal;
    return sequence;
  };
}

test("#1223: a journal append retries the sealed read, continuous appends exhaust the existing bound", async () => {
  const { home, project, epochHash, dir } = await admitted();
  const expected = resolveShardProfile(home, { project });
  const append = journalAppender(home, epochHash, dir);
  let sequence = 0;
  for (const continuous of [false, true]) {
    const read = race(home, attempt => { if (continuous || attempt === 1) sequence = append(); });
    try {
      if (continuous) expect(() => resolveShardProfile(home, { project })).toThrow(/realm extension metadata is invalid/);
      else expect(resolveShardProfile(home, { project })).toEqual(expected);
      expect(read.attempts()).toBe(continuous ? PROFILE_CHANGED_ATTEMPTS : 2);
    } finally { read.restore(); }
    expect(storage.readPlacementJournal(home, epochHash).sequence).toBe(sequence);
  }
}, 60_000);

// Append while assertCuratedShardLayout inspects the shard, after the anchor read.
test("#1263: a late journal append retries only the sealed read, within the same attempt budget", async () => {
  const { home, project, epochHash, dir } = await admitted();
  const expected = resolveShardProfile(home, { project });
  const append = journalAppender(home, epochHash, dir);
  const lstat = fs.lstatSync, target = join(shardDir(home, project), "legacy-main", "log");
  for (const [mode, expectedVisits] of [
    ["once", 2], ["strict", 1], ["mixed", PROFILE_CHANGED_ATTEMPTS - 1], ["fence", 1],
  ] as const) {
    script = mode === "mixed" ? ["changed"] : [];
    calls = 0;
    let visits = 0, sequence = 0;
    const probe = spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
      if (file === target) visits++;
      if (file === target && (visits === 1 || mode === "mixed")) {
        sequence = append();
        if (mode === "fence") utimesSync(join(home, "sync-placement", "active.json"), 1, 1);
      }
      return Reflect.apply(lstat, fs, [file, ...args]);
    }) as typeof fs.lstatSync);
    try {
      if (mode === "strict") expect(() => resolveStrictShardProfile(home, { project })).toThrow();
      else if (mode === "once") expect(resolveShardProfile(home, { project })).toEqual(expected);
      else expect(() => resolveShardProfile(home, { project })).toThrow(/realm extension metadata is invalid/);
    } finally { probe.mockRestore(); }
    expect(visits, mode).toBe(expectedVisits);
    if (mode === "mixed") expect(calls).toBe(PROFILE_CHANGED_ATTEMPTS);
    expect(storage.readPlacementJournal(home, epochHash).sequence).toBe(sequence);
    expect(resolveShardProfile(home, { project })).toEqual(expected);
  }
}, 60_000);

test("#1263: intent cleanup during either late token scan retries only a verified sealed read", async () => {
  const { home, project, epochHash, dir } = await admitted();
  const expected = resolveShardProfile(home, { project });
  const intent = join(dir, "append-intent.json"), layout = join(shardDir(home, project), "legacy-main", "log");
  for (const mode of ["before", "after", "strict", "fence"] as const) {
    // Pause a real append after the durable row and before the writer unlinks its intent.
    const initial = storage.readPlacementJournal(home, epochHash), rowHash = digest(mode);
    const mutation = acquireMutation(home, home);
    if (!mutation) throw Error("fixture lock unavailable");
    try {
      expect(() => storage.appendPlacementEvent(home, epochHash, {
        kind: "hold", reason: "person-local", sourcePlacement: "synced", requestId: digest("request " + mode),
        effectHash: digest("effect " + mode), key: { realm: { scope: "user" }, id: rowHash.slice(0, 32), rowHash },
      }, initial.headHash, { mutation, assertCurrent() {}, phase(at) {
        if (at === "chunk-fsync") throw Error("pause before cleanup");
      } })).toThrow();
    } finally { mutation(); }
    const sequence = initial.sequence + 1;
    expect(storage.readPlacementJournal(home, epochHash)).toMatchObject({ pending: true, sequence });

    const lstat = fs.lstatSync;
    let anchored = false, scans = 0, visits = 0, removed = false;
    calls = 0;
    script = [() => { anchored = true; }];
    const probe = spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
      if (file === layout) visits++;
      // The first token after writer anchors finishes the inventory itself. The next precedes layout.
      if (file === intent && !removed && (mode === "before" ? anchored && ++scans === 2 : visits > 0)) {
        fs.unlinkSync(intent);
        removed = true;
        if (mode === "fence") utimesSync(join(home, "sync-placement", "active.json"), 2, 2);
      }
      return Reflect.apply(lstat, fs, [file, ...args]);
    }) as typeof fs.lstatSync);
    try {
      if (mode === "strict") expect(() => resolveStrictShardProfile(home, { project })).toThrow();
      else if (mode === "fence") expect(() => resolveShardProfile(home, { project })).toThrow();
      else expect(resolveShardProfile(home, { project })).toEqual(expected);
    } finally { probe.mockRestore(); }
    expect(removed, mode).toBe(true);
    expect(visits, mode).toBe(mode === "after" ? 2 : 1);
    if (mode !== "strict") expect(calls, mode).toBe(mode === "fence" ? 1 : 2);
    expect(storage.readPlacementJournal(home, epochHash)).toMatchObject({ pending: false, sequence });
  }
}, 60_000);

test("#1263: membership and unsafe layout refusals keep their errors without retrying", async () => {
  const { home, project } = await admitted();
  calls = 0;
  expect(() => resolveShardProfile(home, { project: "example.test/placement/absent" })).toThrow(PlacementRealmRefusal);
  expect(calls).toBe(1);
  fs.symlinkSync("missing", join(shardDir(home, project), "mutation-lock.db-journal"));
  calls = 0;
  expect(() => resolveShardProfile(home, { project })).toThrow(/curated shard path is not a regular owned path/);
  expect(calls).toBe(1);
}, 60_000);

test("#1223: identity changes and foreign files do not take the journal retry", async () => {
  const { home, project, dir, epochHash } = await admitted();
  const checkpoint = join(home, PLACEMENT_CHECKPOINT_DIR, epochHash);
  fs.mkdirSync(checkpoint, { recursive: true, mode: 0o700 });
  const intent = join(checkpoint, PLACEMENT_CHECKPOINT_INTENT);
  writeFileSync(intent, "{", { mode: 0o600 });
  expect(() => resolveShardProfile(home, { project })).toThrow();
  fs.unlinkSync(intent);
  for (const file of [join(dir, "epoch.json"), join(dir, "activation.json"), join(home, "sync-placement", "active.json")]) {
    const read = race(home, attempt => utimesSync(file, attempt, attempt));
    try {
      expect(() => resolveShardProfile(home, { project })).toThrow();
      expect(read.attempts()).toBe(1);
    } finally { read.restore(); }
  }
  const slot = join(dir, `publication-${"d".repeat(64)}-artifact.json`);
  writeFileSync(slot, "", { mode: 0o600 });
  const missing = race(home, () => fs.unlinkSync(slot));
  try {
    expect(() => resolveShardProfile(home, { project })).toThrow();
    expect(missing.attempts()).toBe(1);
  } finally { missing.restore(); }
  const read = race(home, () => writeFileSync(join(dir, "publication-foreign.json"), "", { mode: 0o600 }));
  try {
    expect(() => resolveShardProfile(home, { project })).toThrow();
    expect(read.attempts()).toBe(1);
  } finally { read.restore(); }
}, 60_000);
