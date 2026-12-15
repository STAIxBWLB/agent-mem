import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { failureText } from "../src/mcp-session.ts";
import { canonicalJSON, hashJSON, readSelector, writeProfileJSON } from "../src/memory/generation.ts";
import * as platform from "../src/memory/platform.ts";
import * as diagnostic from "../src/memory/profile-lock-diagnostic.ts";
import { activatePublicPruneView } from "../src/memory/public-prune-activation.ts";
import * as advance from "../src/memory/public-prune-advance.ts";
import { persistPublicPruneInput, preparePublicPruneInput } from "../src/memory/public-prune-inputs.ts";
import { PUBLIC_PRUNE_INTENT, publicPruneViewHash, readPublicPruneViewForActivation } from "../src/memory/public-prune-view.ts";
import { resolveShardProfile } from "../src/memory/shard.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { MemoryStore, openExistingShardStore, RECALL_BUSY_MESSAGE } from "../src/memory/store.ts";
import * as placement from "../src/memory/sync-placement-guard.ts";
import { closeInventoryFixtures, inventoryFixture, note } from "./fakes/sync-placement-inventory.ts";

const saved = process.env.AMEM_HOME, cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  closeInventoryFixtures();
  if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved;
});

async function fixture(version: 2 | 3) {
  const project = "example.test/selector/advance";
  const root = platform.realPath(fs.mkdtempSync(join(tmpdir(), "selector-904-")));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = version === 3 ? (await inventoryFixture(1, [project])).home : join(root, "memory");
  if (version === 2) {
    const seed = new MemoryStore({ memoryDir: home });
    try { seed.note(note("inventory", project)); } finally { seed.close(); }
    await migrateShards({ memoryDir: home, generation: "7".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
    await activatePublicPruneView({ memoryDir: home, mode: "apply", authorizedPerson: true, tty: true });
  }
  process.env.AMEM_HOME = home;
  const user = resolveShardProfile(home, { user: true }), generation = user.generation!;
  const current = readPublicPruneViewForActivation(home, user.pruneInputSetHash!, generation);
  const binding = { realm: { scope: "user" as const }, receivingGeneration: generation, selectorRevision: user.selectorRevision, inputSetHash: current.realms.user ?? null };
  const next = persistPublicPruneInput(preparePublicPruneInput({ dir: user.dir, binding, current: () => binding, input: null }));
  const view = { ...current, realms: { ...current.realms, user: next.inputSetHash } }, hash = publicPruneViewHash(view);
  const profile = join(home, "profile.json"), shards = join(home, "shards.json"), intent = join(home, PUBLIC_PRUNE_INTENT);
  const target = { ...JSON.parse(fs.readFileSync(profile, "utf8")), pruneInputSetHash: hash };
  const split = { ...JSON.parse(fs.readFileSync(shards, "utf8")), selectorRevision: hashJSON(target) };
  const publish = () => {
    writeProfileJSON(join(home, "public-prune-input-sets", hash + ".json"), view);
    writeProfileJSON(shards, split);
    writeProfileJSON(profile, target);
  };
  const start = () => {
    const mcp = createMemoryMcp({ cwd: root, base: home, project });
    cleanup.push(mcp.close);
    return mcp;
  };
  return { home, project, profile, shards, intent, publish, start, view, expectedRevision: user.selectorRevision, generation };
}
const search = (mcp: ReturnType<typeof createMemoryMcp>) => mcp.tools.amem_search({ query: "inventory", limit: 1 });
async function outcome(run: () => unknown) {
  try { await run(); return "ok"; }
  catch (error) { return failureText(error) ?? (error as Error).message; }
}

for (const point of ["start", "admission", "call"]) test("#904.1 v3 pair moves between marker reads at " + point, async () => {
  const f = await fixture(3), session = point === "call" ? f.start() : undefined;
  const read = placement.readPlacementV3Marker;
  let moved = false;
  const spy = spyOn(placement, "readPlacementV3Marker").mockImplementation(file => {
    const value = read(file);
    if (!moved && file === (point === "admission" ? f.profile : f.shards)) { moved = true; f.publish(); }
    return value;
  });
  let answer: string;
  try {
    answer = await outcome(() => point === "admission"
      ? openExistingShardStore({ memoryDir: f.home, project: f.project })!.close() : session ? search(session) : f.start());
  } finally { spy.mockRestore(); }
  expect(moved).toBe(true);
  expect(["ok", RECALL_BUSY_MESSAGE]).toContain(answer);
  expect(await outcome(() => search(session ?? f.start()))).toBe("ok");
}, 60_000);

test("#904.1 a stable invalid pair is not contention at startup or on a later read", async () => {
  const f = await fixture(3), mcp = f.start();
  writeProfileJSON(f.shards, { ...JSON.parse(fs.readFileSync(f.shards, "utf8")), selectorRevision: "0".repeat(64) });
  for (const run of [f.start, () => search(mcp)]) expect(["ok", RECALL_BUSY_MESSAGE]).not.toContain(await outcome(run));
}, 60_000);

test("#904.3 only a verified live v3 public-prune advance is read_busy", async () => {
  const f = await fixture(3), mcp = f.start(), seen: string[] = [];
  let retained = "";
  await advance.advancePublicPruneView({ memoryDir: f.home, view: f.view, expectedRevision: f.expectedRevision, checkpoint: async phase => {
    if (phase !== "after-remove") retained = fs.readFileSync(f.intent, "utf8");
    else expect(fs.existsSync(f.intent)).toBe(false);
    seen.push(await outcome(() => f.start()), await outcome(() => search(mcp)));
    if (phase === "after-intent") {
      const intent = JSON.parse(retained);
      for (const change of [{ home: tmpdir() }, { generation: "0".repeat(32) }, { finalProfileHash: "0".repeat(64) },
        { root: { ...intent.root, ino: 0 } }]) {
        const bytes = canonicalJSON({ ...intent, ...change }) + "\n";
        fs.writeFileSync(f.intent, bytes);
        try {
          expect(["ok", RECALL_BUSY_MESSAGE]).not.toContain(await outcome(() => search(mcp)));
          expect(fs.readFileSync(f.intent, "utf8")).toBe(bytes);
        } finally { fs.writeFileSync(f.intent, retained); }
      }
    }
  } });
  expect(await outcome(() => search(mcp))).toBe("ok");
  for (const evidence of [retained, "{", JSON.stringify({ ...JSON.parse(retained), home: tmpdir() })]) {
    fs.writeFileSync(f.intent, evidence, { mode: 0o600 });
    const refused = await outcome(() => search(mcp));
    expect(["ok", RECALL_BUSY_MESSAGE]).not.toContain(refused);
    expect(fs.readFileSync(f.intent, "utf8")).toBe(evidence);
    fs.unlinkSync(f.intent);
  }
  expect(seen).toEqual(Array(8).fill(RECALL_BUSY_MESSAGE));
}, 60_000);

test("#904.3 no intent and a dead or stale lock owner keep the admission refusal", async () => {
  const f = await fixture(3), mcp = f.start(), lock = join(f.home, "profile.lock");
  const child = Bun.spawn([process.execPath, "-e", "process.exit(0)"]);
  expect(await child.exited).toBe(0);
  expect(fs.existsSync(f.intent)).toBe(false);
  for (const pid of [child.pid, process.pid]) {
    const bytes = canonicalJSON({ pid, signature: "0".repeat(64), token: "4".repeat(32) });
    fs.writeFileSync(lock, bytes, { mode: 0o600 });
    for (const run of [f.start, () => search(mcp)]) expect(await outcome(run)).toContain("profile lock prevents reader admission");
    expect(fs.readFileSync(lock, "utf8")).toBe(bytes);
  }
}, 60_000);

test("#904.3 no intent requires the same live lock across the check and a coherent v3 pair", async () => {
  const f = await fixture(3), mcp = f.start(), lock = join(f.home, "profile.lock");
  const bytes = canonicalJSON({ pid: process.pid, signature: platform.processSignature(process.pid), token: "5".repeat(32) });
  fs.writeFileSync(lock, bytes, { mode: 0o600 });
  const live = platform.processLiveness;
  const spy = spyOn(platform, "processLiveness").mockImplementation((...args) => {
    const result = live(...args);
    // A replacement with identical contents still invalidates the admission observation.
    fs.writeFileSync(lock + ".replacement", bytes, { mode: 0o600 });
    fs.renameSync(lock + ".replacement", lock);
    return result;
  });
  try {
    for (const run of [f.start, () => search(mcp)]) expect(await outcome(run)).toContain("profile lock prevents reader admission");
    expect(spy).toHaveBeenCalledTimes(2);
  } finally { spy.mockRestore(); }
  writeProfileJSON(f.shards, { ...JSON.parse(fs.readFileSync(f.shards, "utf8")), selectorRevision: "0".repeat(64) });
  for (const run of [f.start, () => search(mcp)]) expect(await outcome(run)).toContain("profile lock prevents reader admission");
}, 60_000);

for (const point of ["diagnostic", "classification"]) test("#904.3 a v3 writer finishes before " + point, async () => {
  const f = await fixture(3), mcp = f.start(), lock = join(f.home, "profile.lock");
  const seen: string[] = [];
  await advance.advancePublicPruneView({ memoryDir: f.home, view: f.view, expectedRevision: f.expectedRevision, checkpoint: async phase => {
    if (phase !== "after-profile") return;
    for (const hide of [[f.intent, lock], [f.intent], [lock]]) for (const run of [f.start, () => search(mcp)]) {
      const classify = advance.livePlacementAdvance, recovery = diagnostic.profileLockRecoveryError;
      const hidden: string[] = [];
      const finish = () => {
        expect(fs.lstatSync(f.intent).nlink).toBe(1);
        // The writer removes intent first. Lock-only disappearance leaves an orphan.
        for (const file of hide) { fs.renameSync(file, file + ".held"); hidden.push(file); }
      };
      const spy = point === "diagnostic"
        ? spyOn(diagnostic, "profileLockRecoveryError").mockImplementation(home => { finish(); return recovery(home); })
        : spyOn(advance, "livePlacementAdvance").mockImplementation(home => { finish(); return classify(home); });
      try {
        const result = await outcome(run);
        expect(spy).toHaveBeenCalledTimes(1);
        if (hide.includes(f.intent)) seen.push(result);
        else expect(["ok", RECALL_BUSY_MESSAGE]).not.toContain(result);
      } finally {
        spy.mockRestore();
        for (const file of hidden.reverse()) fs.renameSync(file + ".held", file);
      }
    }
  } });
  expect(seen).toEqual(Array(4).fill(RECALL_BUSY_MESSAGE));
  expect(await outcome(() => search(mcp))).toBe("ok");
}, 60_000);

test("#904.3 only the writer's matching two-link v3 staging inode gives read_busy", async () => {
  const f = await fixture(3), mcp = f.start(), seen: string[] = [];
  await advance.advancePublicPruneView({ memoryDir: f.home, view: f.view, expectedRevision: f.expectedRevision, checkpoint: async phase => {
    if (phase !== "after-intent") return;
    const bytes = fs.readFileSync(f.intent);
    const pending = f.intent + ".pending-" + createHash("sha256").update(bytes).digest("hex");
    const other = f.intent + ".unrelated";
    fs.linkSync(f.intent, other);
    try {
      // Neither an unrelated hardlink nor a separate staging file with identical bytes suffices.
      expect(["ok", RECALL_BUSY_MESSAGE]).not.toContain(await outcome(() => search(mcp)));
      fs.writeFileSync(pending, bytes, { mode: 0o600 });
      try { expect(["ok", RECALL_BUSY_MESSAGE]).not.toContain(await outcome(f.start)); }
      finally { fs.unlinkSync(pending); }
    } finally { fs.unlinkSync(other); }
    fs.linkSync(f.intent, pending);
    try {
      seen.push(await outcome(f.start), await outcome(() => search(mcp)));
      expect(fs.lstatSync(f.intent).nlink).toBe(2);
      expect(fs.readFileSync(pending)).toEqual(bytes);
    } finally { fs.unlinkSync(pending); }
  } });
  expect(seen).toEqual([RECALL_BUSY_MESSAGE, RECALL_BUSY_MESSAGE]);
  expect(await outcome(() => search(mcp))).toBe("ok");
}, 60_000);

for (const point of ["start", "call", "selector"]) test("#904.7 v2 profile replaced after open before fstat at " + point, async () => {
  const f = await fixture(2), session = point === "call" ? f.start() : undefined;
  writeProfileJSON(f.intent, { schema: "agent-mem.public-prune-advance/v1", home: f.home, generation: f.generation });
  const open = fs.openSync;
  let moved = false;
  const spy = spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof open>) => {
    const fd = Reflect.apply(open, fs, args);
    if (!moved && args[0] === f.profile && args[1] === (fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)) {
      moved = true; f.publish(); fs.unlinkSync(f.intent);
    }
    return fd;
  }) as typeof open);
  let answer: string;
  try { answer = await outcome(() => point === "selector" ? readSelector(f.home) : session ? search(session) : f.start()); } finally { spy.mockRestore(); }
  expect(moved).toBe(true);
  expect(["ok", RECALL_BUSY_MESSAGE]).toContain(answer);
  expect(await outcome(() => search(session ?? f.start()))).toBe("ok");
}, 60_000);

for (const point of ["start", "call"]) test("#904.11 v2 intent appears after the writer wait and settles at " + point, async () => {
  const f = await fixture(2), session = point === "call" ? f.start() : undefined;
  const stat = fs.lstatSync, lock = join(f.home, "profile.lock");
  let prior: unknown, moved = false;
  const spy = spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof stat>) => {
    const late = !moved && args[0] === f.intent && prior === lock;
    prior = args[0];
    if (late) {
      moved = true;
      writeProfileJSON(f.intent, { schema: "agent-mem.public-prune-advance/v1", home: f.home, generation: f.generation });
    }
    const observed = Reflect.apply(stat, fs, args);
    if (late) { f.publish(); fs.unlinkSync(f.intent); }
    return observed;
  }) as typeof stat);
  let answer: string;
  try { answer = await outcome(() => session ? search(session) : f.start()); } finally { spy.mockRestore(); }
  expect(moved).toBe(true);
  expect(["ok", RECALL_BUSY_MESSAGE]).toContain(answer);
  expect(await outcome(() => search(session ?? f.start()))).toBe("ok");
}, 60_000);
