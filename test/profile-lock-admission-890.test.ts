import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as api from "../src/index.ts";
import { runCli } from "../src/cli.ts";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { canonicalJSON, withProfileLock } from "../src/memory/generation.ts";
import * as platform from "../src/memory/platform.ts";
import { safeProfileLockMessage } from "../src/memory/profile-lock-diagnostic.ts";
import { PendingPruneIntent, PUBLIC_PRUNE_INTENT } from "../src/memory/public-prune-view.ts";
import { registerReaderLease } from "../src/memory/reader-lease.ts";
import { shardKeyHash } from "../src/memory/shard.ts";
import { withPlacementMutationFences } from "../src/memory/sync-placement-activation-locks.ts";
import { createPlacementActivationOwner } from "../src/memory/sync-placement-activation-proof.ts";
import { activateSyncPlacement } from "../src/memory/sync-placement-activation.ts";
import { readEffectiveSyncPlacementWriters } from "../src/memory/sync-placement-effective-writers.ts";
import { applyRealmAdmission } from "../src/memory/sync-placement-realm-admission.ts";
import { activationOwnRoot } from "./fakes/sync-placement-activation.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";
import { closeInventoryFixtures, digest, inventoryFixture } from "./fakes/sync-placement-inventory.ts";

afterEach(closeInventoryFixtures);
const project = "github.com/exampleorg/private-realm";
type Fixture = Awaited<ReturnType<typeof inventoryFixture>>;
function checkout(f: Fixture) {
  for (const args of [["init", "-q"], ["remote", "add", "origin", "git@github.com:ExampleOrg/Private-Realm.git"]])
    expect(platform.memoryGitSync(["-C", f.root, ...args], { encoding: "utf8" }).status).toBe(0);
}
const lock = (f: Fixture) => join(f.home, "profile.lock");
const open = (f: Fixture) => api.openShardStore({ memoryDir: f.home, user: true, deferPromotions: true }).close();
function refused(run: () => void) {
  try { run(); } catch (error) { return error as Error; }
  throw Error("unexpected reader admission");
}
function check(f: Fixture, operation: string, ownerState: string) {
  const before = readFileSync(lock(f)), stat = lstatSync(lock(f), { bigint: true });
  const error = refused(() => open(f));
  expect(error).toMatchObject({ cause: "profile_lock", operation, ownerState, retryable: ownerState === "live" });
  expect(error).toBeInstanceOf(api.ProfileLockError);
  expect(safeProfileLockMessage(error)).toBe(error.message);
  const bytes = error.message + JSON.stringify(error);
  for (const value of [f.home, project, digest(project), "PRIVATE_CANARY", "inventory shared fact", "signature", "token", "pid"])
    expect(bytes).not.toContain(value);
  expect(readFileSync(lock(f))).toEqual(before);
  expect(lstatSync(lock(f), { bigint: true })).toMatchObject({ ino: stat.ino, ctimeNs: stat.ctimeNs });
  return error.message;
}
async function cli(f: Pick<Fixture, "home" | "root">, args: string[], marked = false) {
  const previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.home;
  try { return await runCli(args, { cwd: f.root, env: marked ? { AGENTHUB_PEER_ID: "test" } : {}, stdinTTY: false }); }
  finally { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; }
}

test("#890: each held admission stage refuses a store open and the same reader succeeds after release", async () => {
  const f = await inventoryFixture(1, undefined, true);
  const messages = new Map<string, Error>();
  await applyRealmAdmission(f.home, project, { mode: "apply", checkpoint(stage) {
    messages.set(stage, refused(() => open(f)));
  } });
  expect([...messages.keys()]).toEqual(["after-intent", "after-metadata", "after-proof", "after-append"]);
  for (const error of messages.values()) {
    expect(error).toMatchObject({ cause: "profile_lock", operation: "admit", ownerState: "live", retryable: true });
    expect(error).toBeInstanceOf(api.ProfileLockError);
    expect(error.message).toMatch(/realm admission.*retry/i);
    expect(error.message).not.toContain("migrate");
  }
  expect(existsSync(lock(f))).toBe(false);
  open(f);
}, 60_000);

test("#890: a tagged lock alone identifies the real fence for the API, CLI and MCP", async () => {
  const f = await inventoryFixture(1, [project], true);
  checkout(f);
  for (const surface of ["admit", "checkpoint", "renewal"] as const) {
    await withPlacementMutationFences(f.home, [], async mutation => {
      expect(() => createPlacementActivationOwner(f.home, mutation)).toThrow("ownership");
      expect(() => createPlacementActivationOwner(f.home, mutation, surface === "admit" ? "renewal" : "admit")).toThrow("ownership");
      const message = check(f, surface, "live");
      expect(message).toContain(surface === "admit" ? "realm admission" : surface);
      expect(message).toContain("retry");
      expect(refused(() => createMemoryMcp({ cwd: f.root, base: f.home, project: f.projects[0]! }).close()).message).toBe(message);
      for (const marked of [false, true]) await expect(cli(f, ["search", "PRIVATE_CANARY"], marked)).rejects.toThrow(message);
    }, { surface });
    open(f);
  }
}, 60_000);

test("#890: a live writer renewal with published intent asks for retry", async () => {
  const f = await inventoryFixture(1, undefined, true);
  writeFileSync(join(f.home, "formats.json"), JSON.stringify([{ surface: "home", minReader: "0.22.0", since: "2026-11-06" }]) + "\n");
  let observed: Error | undefined;
  await activateSyncPlacement({ memoryDir: f.home, mode: "apply", ownRoot: activationOwnRoot, writerRoots: [activationOwnRoot],
    authorize: () => true, renewalCheckpoint(phase) { if (phase === "intent-published") observed = refused(() => open(f)); } });
  expect(observed).toMatchObject({ cause: "profile_lock", operation: "renewal", ownerState: "live", retryable: true });
  expect(observed?.message).toMatch(/renewal.*retry/);
  open(f);
}, 60_000);

// Compare every file name, content and modification time, including the empty SQLite fences.
function image(home: string) {
  const files: Record<string, string> = {};
  for (const name of readdirSync(home, { recursive: true, encoding: "utf8" })) {
    const file = join(home, name), stat = lstatSync(file, { bigint: true });
    if (name !== "profile.lock") files[name] = stat.isDirectory() ? "dir" : String(stat.mtimeNs) + ":" + readFileSync(file).toString("base64");
  }
  return files;
}
const crashes = [["before-intent"], ["after-intent"], ["after-cleanup"], ["after-cleanup", true]] as const;
for (const [point, existing] of crashes) test(`#890: the named command reclaims a terminated admission at ${point}${existing ? " with an existing fence" : ""}`, async () => {
  const f = await inventoryFixture(1, undefined, true);
  checkout(f);
  const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "fakes/profile-admission-crash-890.ts"), f.home, project, point],
    { cwd: f.root, env: { ...process.env, AMEM_HOME: f.home, HOME: f.root }, timeout: 40_000 });
  expect(child.signalCode, child.stderr.toString()).toBe("SIGKILL");
  expect(child.stdout.toString().trim()).toBe(point);
  expect(Object.keys(JSON.parse(readFileSync(lock(f), "utf8"))).sort()).toEqual(["operation", "pid", "signature", "token"]);
  const message = check(f, "admit", "gone"), retained = point === "after-intent";
  const command = retained ? "amem migrate --sync-placement --admit . --resume" : "amem migrate --sync-placement --checkpoint --resume";
  expect(message).toContain(command);
  const fence = join("projects", shardKeyHash(project), "mutation-lock.db");
  if (existing) writeFileSync(join(f.home, fence), "", { flag: "wx", mode: 0o600 });
  const before = image(f.home);
  const result = await cli(f, command.split(" ").slice(1));
  expect(result).toContain(retained ? "admitted" : "nothing pending");
  expect(existsSync(lock(f))).toBe(false);
  if (point === "after-cleanup" && !existing) {
    // The first mutation in this newly admitted realm creates just its empty SQLite fence.
    expect(before[fence]).toBeUndefined();
    const stat = lstatSync(join(f.home, fence), { bigint: true });
    expect(stat.isFile()).toBe(true);
    expect(stat.nlink).toBe(1n);
    expect(stat.mode & 0o777n).toBe(0o600n);
    expect(stat.size).toBe(0n);
    before[fence] = String(stat.mtimeNs) + ":";
  }
  if (!retained) expect(image(f.home)).toEqual(before);
  open(f);
}, 90_000);

test("#890: the named command recovers a first renewal interrupted before intent with MCP still open", async () => {
  const f = await inventoryFixture(1, [project], true);
  checkout(f);
  writeFileSync(join(f.home, "formats.json"), JSON.stringify([{ surface: "home", minReader: "0.22.0", since: "2026-11-06" }]) + "\n");
  expect(readEffectiveSyncPlacementWriters(f.home).revisionSequence).toBe(0);
  const mcp = createMemoryMcp({ cwd: f.root, base: f.home, project });
  try {
    const leases = () => readdirSync(join(f.home, "readers")).filter(name => name.endsWith(".json"));
    const held = leases();
    expect(held).toHaveLength(1);
    // Compare with the pre-crash home. The killed child leaves temporary SQLite journals
    // and a sync lock which the normal mutation fences must clear during recovery.
    const before = image(f.home);
    const point = "first-renewal-before-intent";
    const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "fakes/profile-admission-crash-890.ts"), f.home, project, point],
      { cwd: f.root, env: { ...process.env, AMEM_HOME: f.home, HOME: f.root }, timeout: 40_000 });
    expect(child.signalCode, child.stderr.toString()).toBe("SIGKILL");
    expect(child.stdout.toString().trim()).toBe(point);
    expect(readdirSync(f.home).some(name => name.startsWith("sync-placement-writer-renewal.json"))).toBe(false);
    const message = check(f, "renewal", "gone");
    const command = "amem migrate --sync-placement --checkpoint --resume";
    expect(message).toContain("If no checkpoint is pending");
    expect(message).toContain(command);
    const result = await cli(f, command.split(" ").slice(1));
    expect(existsSync(lock(f))).toBe(false);
    expect(leases()).toEqual(held);
    expect(result).toContain("nothing pending");
    expect(image(f.home)).toEqual(before);
    expect(readEffectiveSyncPlacementWriters(f.home).revisionSequence).toBe(0);
    const reply = await mcp.tools.amem_search({ query: "inventory", limit: 1 }) as { hits: unknown[] };
    expect(reply.hits).toHaveLength(1);
    open(f);
  } finally { mcp.close(); }
}, 90_000);

function goneAdmission(f: Fixture) {
  const child = Bun.spawnSync([process.execPath, "-e", "process.exit(0)"]);
  expect(child.exitCode).toBe(0);
  writeFileSync(lock(f), canonicalJSON({ pid: child.pid, signature: "a".repeat(64), token: "b".repeat(32), operation: "admit" }), { mode: 0o600 });
}

test("#890: an old-style lock holder reclaims a four-key lock of a proven gone owner", async () => {
  const f = await inventoryFixture(1);
  goneAdmission(f);
  await withProfileLock(f.home, () => {
    expect(Object.keys(JSON.parse(readFileSync(lock(f), "utf8"))).sort()).toEqual(["pid", "signature", "token"]);
  });
  expect(existsSync(lock(f))).toBe(false);
}, 30_000);

test("#890: neither noncanonical intent bytes nor an orphan remote stage selects a recovery command", async () => {
  const f = await inventoryFixture(1, undefined, true);
  await expect(applyRealmAdmission(f.home, project, { mode: "apply", checkpoint(stage) {
    if (stage === "after-intent") throw Error("fixture interruption");
  } })).rejects.toThrow();
  const key = digest(project), intent = join(f.home, `placement-realm-intent-${key}.json`);
  const bytes = readFileSync(intent, "utf8");
  goneAdmission(f);
  expect(check(f, "admit", "gone")).toContain("--admit . --resume");
  writeFileSync(intent, " " + bytes);
  expect(check(f, "unknown", "unknown")).not.toContain("resume");
  rmSync(intent);
  mkdirSync(join(f.home, `.placement-remote-adoption-${key}-${"a".repeat(64)}.stage`), { mode: 0o700 });
  expect(check(f, "unknown", "unknown")).not.toContain("resume");
}, 60_000);

test("#890: status reports an interrupted shard migration without taking over an unknown lock", async () => {
  const f = hookFixture();
  try {
    const store = new api.MemoryStore({ memoryDir: f.base, deferPromotions: true });
    try { store.note({ op: "note", project: f.project, scope: "project", tier: "long", kind: "finding",
      peer: "fixture", source: "person", text: "synthetic shard", about: [] }); } finally { store.close(); }
    const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "fakes/profile-migration-crash.ts"),
      f.base, activationOwnRoot, "shards", "after-shard"], { cwd: f.cwd, env: f.env, timeout: 40_000 });
    expect(child.signalCode, child.stderr.toString()).toBe("SIGKILL");
    const file = join(f.base, "profile.lock");
    writeFileSync(file, "{}");
    const error = refused(() => registerReaderLease(f.base)());
    expect(error).toMatchObject({ operation: "unknown", ownerState: "unknown", retryable: false });
    expect(error.message).toContain("amem status");
    const report = await cli({ home: f.base, root: f.cwd }, ["status"]);
    expect(report).toContain("shard migration stopped");
    expect(readFileSync(file, "utf8")).toBe("{}");
  } finally { f.close(); }
}, 60_000);

test("#890: no operation inference from an untagged, invalid, unsafe or moving lock", async () => {
  const f = await inventoryFixture(1), file = lock(f);
  const owner = { pid: process.pid, signature: platform.processSignature(process.pid), token: "a".repeat(32) };
  for (const record of [owner, { ...owner, operation: "PRIVATE_CANARY" }, { ...owner, operation: "admit", extra: true }, { operation: "admit" }]) {
    writeFileSync(file, canonicalJSON(record), { mode: 0o600 });
    const message = check(f, "unknown", "unknown");
    expect(message).toMatch(/unknown.*retry.*amem status/i);
    expect(message).not.toContain("migrate");
  }
  const held = readFileSync(file);
  expect(await cli(f, ["status"])).toContain("shards active");
  expect(readFileSync(file)).toEqual(held);
  const prune = join(f.home, PUBLIC_PRUNE_INTENT);
  writeFileSync(prune, "PRIVATE_CANARY", { mode: 0o600 });
  const pending = refused(() => registerReaderLease(f.home)());
  expect(pending).toBeInstanceOf(PendingPruneIntent);
  expect(pending.message).toMatch(/unknown.*retry.*amem status/i);
  expect(pending.message).not.toContain("PRIVATE_CANARY");
  rmSync(prune);
  const tagged = canonicalJSON({ ...owner, operation: "admit" });
  rmSync(file);
  writeFileSync(file, tagged, { mode: 0o600 });
  chmodSync(file, 0o644);
  expect(check(f, "unknown", "unknown")).not.toContain("resume");
  rmSync(file);
  writeFileSync(file, tagged, { mode: 0o600 });
  const spy = spyOn(platform, "processLiveness").mockReturnValue("unknown");
  try {
    expect(check(f, "admit", "unknown")).toMatch(/unknown.*retry.*amem status/i);
    spy.mockReturnValue("gone");
    const intent = join(f.home, `placement-realm-intent-${digest(project)}.json`);
    writeFileSync(intent, "PRIVATE_CANARY", { mode: 0o600 });
    expect(check(f, "unknown", "unknown")).not.toContain("resume");
    rmSync(intent);
    spy.mockImplementation(() => {
      writeFileSync(file + ".new", tagged, { mode: 0o600 });
      renameSync(file + ".new", file);
      return "live";
    });
    expect(refused(() => open(f))).toMatchObject({ operation: "unknown", ownerState: "unknown", retryable: false });
  } finally { spy.mockRestore(); }
}, 30_000);
