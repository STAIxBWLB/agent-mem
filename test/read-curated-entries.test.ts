import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRevisionHelper, growCuratedSegment } from "./fakes/curated-revision.ts";
import { runCli } from "../src/cli.ts";
import { canonicalJSON, hashJSON } from "../src/memory/generation.ts";
import { appendLifecycle } from "../src/memory/lifecycle.ts";
import { migrate } from "../src/memory/migrate.ts";
import { memoryGitSync } from "../src/memory/platform.ts";
import { exportReadOnlyProjectJsonl } from "../src/memory/project-export.ts";
import { createStandalonePolicy } from "../src/memory/policy.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { activatePublicPruneView } from "../src/memory/public-prune-activation.ts";
import { publicPruneViewHash, readPublicPruneView } from "../src/memory/public-prune-view.ts";
import { READ_CURATED_COPY_MAX_BYTES, countProjectCuratedNotes, estimateCuratedFreshness, readCuratedEntries, setReadCuratedAfterCopyHook, setReadCuratedAfterReadHook, setReadCuratedFinalInventoryHook, setReadCuratedFreshnessHook, setReadCuratedPreflightHook } from "../src/memory/read-curated-entries.ts";
import { readCatalogFresh } from "../src/memory/catalog.ts";
import { curatedCount } from "../src/memory/roots.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { entryId, MEMORY_SCHEMA, MemoryStore, openShardStore, type Entry, type View } from "../src/memory/store.ts";
import { indexFileName } from "../src/memory/index-file.ts";
import { resolveShardProfile, shardKeyHash } from "../src/memory/shard.ts";

// #680: a read-only curated lookup by id. Every test snapshots the whole home before and after, including -wal and -shm files.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const allow = { screen: async () => true };

/** Every path under the home with its type, size, mode, mtime and ctime (ns). */
function tree(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name), stat = lstatSync(path, { bigint: true }), rel = prefix + name;
    out.push(`${rel} ${stat.isDirectory() ? "d" : stat.isSymbolicLink() ? "l" : "f"} ${stat.size} ${stat.mode} ${stat.mtimeNs} ${stat.ctimeNs}`);
    if (stat.isDirectory()) out.push(...tree(path, rel + "/"));
  }
  return out;
}

interface Fixture { root: string; base: string; project: string; other: string; ids: Record<string, string> }
async function fixture(sharded: boolean): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), "amem-read-curated-")), base = join(root, "memory"), previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = base;
  cleanup.push(() => { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; rmSync(root, { recursive: true, force: true }); });
  expect(memoryGitSync(["init", "--quiet", root], { encoding: "utf8" }).status).toBe(0);
  const project = memoryProjectKey(root), other = "github.com/fixture/archived";
  const store = new MemoryStore({ memoryDir: base, deferPromotions: true });
  const note = (text: string, key = project) => store.note({ op: "note", project: key, scope: "project", tier: "long", kind: "contract", text, peer: "person", source: "person", about: [] });
  const ids: Record<string, string> = {
    live: note("live contract about durable witnesses"),
    forgotten: note("forgotten contract"),
    old: note("old contract replaced later"),
    secret: note("contract the host policy declines"),
    archived: note("contract of an archived project", other),
  };
  ids.replacement = note("replacement contract");
  store.supersede(ids.old!, ids.replacement, "person", project);
  store.forget(ids.forgotten!, "person", project);
  store.close();
  appendLifecycle(base, { op: "archive", key: other, actor: "person", machine: "fixture" });
  if (sharded) await migrateShards({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
  // Warm each store once so its index is current, as a person's own reads leave it.
  for (const key of sharded ? [project, other] : [undefined]) {
    const reader = key === undefined ? new MemoryStore({ memoryDir: base, deferPromotions: true }) : openShardStore({ memoryDir: base, project: key, deferPromotions: true, lifecycle: "ignore" });
    reader.list({ limit: 10 }); reader.close();
  }
  return { root, base, project, other, ids };
}
function storeView(f: Fixture, sharded: boolean, id: string | undefined, key = f.project): View | undefined {
  if (id === undefined) return undefined;
  const store = sharded ? openShardStore({ memoryDir: f.base, project: key, deferPromotions: true, lifecycle: "ignore" }) : new MemoryStore({ memoryDir: f.base, deferPromotions: true });
  try { return store.get(id, key); } finally { store.close(); }
}

for (const sharded of [false, true]) {
  const profile = sharded ? "a migrated split home" : "a shared-v1 home";

  test(`#680: lookups on ${profile} match MemoryStore and leave the home byte- and mtime-identical`, async () => {
    const f = await fixture(sharded);
    const expectedLive = storeView(f, sharded, f.ids.live!), expectedReplacement = storeView(f, sharded, f.ids.replacement!);
    const before = tree(f.base);
    const result = await readCuratedEntries(f.base, Object.values(f.ids), { policy: { screen: async (value) => (value as View).id !== f.ids.secret } });
    expect(tree(f.base)).toEqual(before);
    expect(result.incomplete).toBe(false);
    expect([...result.entries.keys()].sort()).toEqual([f.ids.live!, f.ids.replacement!].sort());
    expect(result.entries.get(f.ids.live!)).toEqual(expectedLive!);
    expect(result.entries.get(f.ids.replacement!)).toEqual(expectedReplacement!);
    // Forgotten, superseded and policy-declined ids are absent, and the archived project is skipped unless asked for.
    for (const gone of [f.ids.forgotten, f.ids.old, f.ids.secret, f.ids.archived]) expect(result.entries.has(gone!)).toBe(false);
    const archived = await readCuratedEntries(f.base, [f.ids.archived!], { policy: allow, includeArchived: true });
    expect(tree(f.base)).toEqual(before);
    expect(archived.entries.get(f.ids.archived!)?.text).toBe("contract of an archived project");
  }, 60_000);

  test(`#680: a stale index on ${profile} returns incomplete without being refreshed`, async () => {
    const f = await fixture(sharded);
    // Another writer appends a note; the index is now behind its log.
    const writer = sharded ? openShardStore({ memoryDir: f.base, project: f.project, deferPromotions: true }) : new MemoryStore({ memoryDir: f.base, deferPromotions: true });
    writer.close();
    // The store's own synced log: the shard's in a split home, the home's in shared-v1.
    const logDir = sharded ? join(f.base, "projects", shardKeyHash(f.project), "log") : join(f.base, "log");
    const segment = join(logDir, readdirSync(logDir).find(name => name.endsWith(".jsonl")) ?? "fixture.jsonl");
    appendFileSync(segment, "{\"op\":\"note\"}\n");
    const before = tree(f.base);
    const result = await readCuratedEntries(f.base, [f.ids.live!], { policy: allow });
    expect(result.incomplete).toBe(true);
    expect(tree(f.base)).toEqual(before);
  }, 60_000);
}

test("#680: a cold, never-opened home returns empty and creates nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "amem-read-curated-cold-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const base = join(root, "memory");
  expect(await readCuratedEntries(base, ["abc123"], { policy: allow })).toEqual({ entries: new Map(), incomplete: false });
  expect(readdirSync(root)).toEqual([]);
});

test("#680: an absent index or one of another version is incomplete, never rebuilt", async () => {
  const f = await fixture(false);
  const index = join(f.base, indexFileName(false));
  for (const suffix of ["", "-wal", "-shm"]) rmSync(index + suffix, { force: true });
  const before = tree(f.base);
  expect((await readCuratedEntries(f.base, [f.ids.live!], { policy: allow })).incomplete).toBe(true);
  expect(tree(f.base)).toEqual(before);
});

const amemReadDirs = () => readdirSync(tmpdir()).filter(name => name.startsWith("amem-read-") && !name.startsWith("amem-read-curated-")).sort();
/** Starts a writer that keeps its connection open, so its frames stay in the -wal file. */
function heldWriter(f: Fixture, text = "decision held in the wal"): { writer: MemoryStore; id: string; index: string } {
  const index = join(f.base, indexFileName(false));
  const writer = new MemoryStore({ memoryDir: f.base, deferPromotions: true });
  const id = writer.note({ op: "note", project: f.project, scope: "project", tier: "long", kind: "decision", text, peer: "person", source: "person", about: [] });
  writer.list({ limit: 5 });
  return { writer, id, index };
}

test("#684: pending WAL frames are read through a private copy: the home stays byte- and mtime-identical, and no copy or -shm is left behind", async () => {
  const f = await fixture(false);
  const { writer, id, index } = heldWriter(f);
  try {
    expect(lstatSync(`${index}-wal`, { throwIfNoEntry: false })?.size ?? 0).toBeGreaterThan(0);
    const expected = writer.get(id, f.project);
    const dirsBefore = amemReadDirs(), before = tree(f.base);
    const shmBefore = before.filter(line => /(^|\/)index[^/ ]*\.db-shm /.test(line));
    let copied: string[] = [];
    setReadCuratedAfterCopyHook((_file, dir) => { copied = readdirSync(dir).sort(); });
    const result = await readCuratedEntries(f.base, [id, f.ids.live!], { policy: allow });
    expect(copied).toEqual(["index.db", "index.db-wal"]);
    expect(result.incomplete).toBe(false);
    expect(result.entries.get(id)).toEqual(expected!);
    expect(result.entries.has(f.ids.live!)).toBe(true);
    const after = tree(f.base);
    expect(after).toEqual(before);
    expect(after.filter(line => /(^|\/)index[^/ ]*\.db-shm /.test(line))).toEqual(shmBefore);
    expect(amemReadDirs()).toEqual(dirsBefore);
  } finally { setReadCuratedAfterCopyHook(undefined); writer.close(); }
});

test("#684: a source that changes during the copy drops the copy as incomplete and removes it", async () => {
  const f = await fixture(false);
  const { writer, id } = heldWriter(f);
  let dir = "";
  setReadCuratedAfterCopyHook((_file, copyDir) => {
    dir = copyDir;
    writer.note({ op: "note", project: f.project, scope: "project", tier: "long", kind: "contract", text: "written during the copy", peer: "person", source: "person", about: [] });
    writer.list({ limit: 5 });
  });
  try {
    expect(await readCuratedEntries(f.base, [id], { policy: allow })).toEqual({ entries: new Map(), incomplete: true });
    expect(dir).not.toBe("");
    expect(existsSync(dir)).toBe(false);
  } finally { setReadCuratedAfterCopyHook(undefined); writer.close(); }
});

test("#684: a WAL that is not a private single-link regular file, or sits beside a -journal, is incomplete without a copy", async () => {
  const f = await fixture(false);
  const { writer, id, index } = heldWriter(f);
  const attempt = async (expectCopy = false) => {
    let copied = false; setReadCuratedAfterCopyHook(() => { copied = true; });
    try { const before = tree(f.base); const result = await readCuratedEntries(f.base, [id], { policy: allow }); expect(tree(f.base)).toEqual(before); expect(copied).toBe(expectCopy); return result; }
    finally { setReadCuratedAfterCopyHook(undefined); }
  };
  try {
    chmodSync(`${index}-wal`, 0o644);
    expect(await attempt()).toEqual({ entries: new Map(), incomplete: true });
    chmodSync(`${index}-wal`, 0o600);
    const link = join(f.root, "wal-link"); linkSync(`${index}-wal`, link);
    expect(await attempt()).toEqual({ entries: new Map(), incomplete: true });
    rmSync(link);
    writeFileSync(`${index}-journal`, "");
    expect(await attempt()).toEqual({ entries: new Map(), incomplete: true });
    rmSync(`${index}-journal`);
    expect((await attempt(true)).incomplete).toBe(false);
  } finally { writer.close(); }
});

test("#684: a symlinked WAL is never followed", async () => {
  const f = await fixture(false);
  const { writer, id, index } = heldWriter(f);
  writer.close();
  const outside = join(f.root, "outside-wal");
  writeFileSync(outside, "x".repeat(64), { mode: 0o600 });
  rmSync(`${index}-wal`, { force: true }); symlinkSync(outside, `${index}-wal`);
  const before = tree(f.base);
  expect((await readCuratedEntries(f.base, [id], { policy: allow })).incomplete).toBe(true);
  expect(tree(f.base)).toEqual(before);
});

test("#684: an index over the per-index copy bound is incomplete without a copy", async () => {
  const f = await fixture(false);
  const { writer, id, index } = heldWriter(f);
  try {
    // A sparse main file larger than the bound: nothing is read from it.
    const big = join(f.root, "big.db"); writeFileSync(big, "", { mode: 0o600 }); truncateSync(big, READ_CURATED_COPY_MAX_BYTES + 1);
    writer.close();
    // Closing the last connection may checkpoint and delete the WAL (Linux does): write a fixed non-empty private one instead.
    rmSync(index); renameSync(big, index);
    writeFileSync(`${index}-wal`, Buffer.alloc(32, 1), { mode: 0o600 });
    let copied = false; setReadCuratedAfterCopyHook(() => { copied = true; });
    const dirsBefore = amemReadDirs();
    expect((await readCuratedEntries(f.base, [id], { policy: allow })).incomplete).toBe(true);
    expect(copied).toBe(false);
    expect(amemReadDirs()).toEqual(dirsBefore);
  } finally { setReadCuratedAfterCopyHook(undefined); }
});

test("#684: a throw while the copy is read still removes the private directory", async () => {
  const f = await fixture(false);
  const { writer, id } = heldWriter(f);
  let dir = "";
  setReadCuratedAfterCopyHook((_file, copyDir) => { dir = copyDir; });
  setReadCuratedAfterReadHook(() => { throw new Error("fixture failure after the read"); });
  try {
    expect((await readCuratedEntries(f.base, [id], { policy: allow })).incomplete).toBe(true);
    expect(dir).not.toBe("");
    expect(existsSync(dir)).toBe(false);
  } finally { setReadCuratedAfterCopyHook(undefined); setReadCuratedAfterReadHook(undefined); writer.close(); }
});

const proofLimit = 32 * 1024 * 1024;

test("#692: a segment tail with no newline beyond the budget is incomplete, and the scan reads at most the per-source cap", async () => {
  const f = await fixture(false);
  const logDir = join(f.base, "log"), segment = join(logDir, readdirSync(logDir).find(name => name.endsWith(".jsonl"))!);
  appendFileSync(segment, "x".repeat(proofLimit + 1));
  let left = -1; setReadCuratedFreshnessHook(bytes => { left = bytes; });
  try {
    const before = tree(f.base);
    expect(await readCuratedEntries(f.base, [f.ids.live!], { policy: allow })).toEqual({ entries: new Map(), incomplete: true });
    expect(tree(f.base)).toEqual(before);
    expect(left).toBeGreaterThanOrEqual(0); // never more than the cap was read
  } finally { setReadCuratedFreshnessHook(undefined); }
}, 60_000);

test("#692: a normal store stays fresh with one backward step per segment", async () => {
  const f = await fixture(false);
  const segments = ["log", "local"].flatMap(folder => { try { return readdirSync(join(f.base, folder)).filter(name => name.endsWith(".jsonl")).map(name => join(f.base, folder, name)); } catch { return []; } });
  const hashed = segments.reduce((sum, file) => sum + lstatSync(file).size, 0);
  let left = -1; setReadCuratedFreshnessHook(bytes => { left = bytes; });
  try {
    expect((await readCuratedEntries(f.base, [f.ids.live!], { policy: allow })).incomplete).toBe(false);
    const used = proofLimit - left;
    expect(used).toBeGreaterThan(hashed);
    expect(used).toBeLessThanOrEqual(hashed + segments.length * 65536);
  } finally { setReadCuratedFreshnessHook(undefined); }
});

function extendShard(f: Fixture, target: { project: string } | { user: true }, start = 0): string {
  const store = openShardStore({ memoryDir: f.base, ...target, deferPromotions: true, lifecycle: "ignore" });
  const machine = store.machine.id, segment = join(store.dir, "local", `${machine}.jsonl`);
  const at = new Date().toISOString(), expires = new Date(Date.now() + 86400_000).toISOString();
  try {
    const lines = Array.from({ length: 4500 }, (_, i) => {
      const body = { schema: MEMORY_SCHEMA, op: "note", project: "project" in target ? target.project : f.project,
        scope: "project" in target ? "project" : "shared", tier: "short", kind: "finding", machine, at, expires,
        peer: "person", source: "person", about: [], text: `Fixture ${start + i} ${"x".repeat(3800)}` } as const;
      return canonicalJSON({ ...body, id: entryId(body) });
    });
    appendFileSync(segment, lines.join("\n") + "\n");
    store.refresh();
    return segment;
  } finally { store.close(); }
}

test("#776/#921: fresh shards have independent proof budgets and a large source does not hide the next one", async () => {
  const f = await fixture(true), keys = [f.project, f.other].sort((a, b) => shardKeyHash(a).localeCompare(shardKeyHash(b)));
  const sizes = keys.map(project => lstatSync(extendShard(f, { project })).size);
  for (const size of sizes) {
    expect(size).toBeGreaterThan(16 * 1024 * 1024);
    expect(size).toBeLessThan(proofLimit);
  }
  expect(sizes[0]! + sizes[1]!).toBeGreaterThan(proofLimit);
  const first = keys[0] === f.project ? f.ids.live! : f.ids.archived!;
  const second = keys[1] === f.project ? f.ids.live! : f.ids.archived!;
  const before = tree(f.base), options = { policy: allow, includeArchived: true };
  const hit = await readCuratedEntries(f.base, [first, second], options);
  expect(hit.incomplete).toBe(false);
  expect([...hit.entries.keys()]).toEqual([first, second]);
  expect(await readCuratedEntries(f.base, ["f".repeat(32)], options)).toEqual({ entries: new Map(), incomplete: false });
  expect(tree(f.base)).toEqual(before);
  expect(lstatSync(extendShard(f, { project: keys[0]! }, 4500)).size).toBeGreaterThan(proofLimit);
  const oversized = tree(f.base);
  const partial = await readCuratedEntries(f.base, [first, second], options);
  expect(partial.incomplete).toBe(true);
  expect([...partial.entries.keys()]).toEqual([second]);
  expect(tree(f.base)).toEqual(oversized);
}, 60000);

test("#921: read-only show proves a large project and user shard independently, then refuses an oversized source", async () => {
  const f = await fixture(true), project = extendShard(f, { project: f.project }), user = extendShard(f, { user: true });
  expect(lstatSync(project).size + lstatSync(user).size).toBeGreaterThan(proofLimit);
  const show = () => runCli(["show", f.ids.live!, "--json", "--read-only"], { cwd: f.root, env: {} });
  const before = tree(f.base);
  expect(JSON.parse(await show())[0]).toMatchObject({ id: f.ids.live, found: true });
  expect(tree(f.base)).toEqual(before);
  appendFileSync(project, "x".repeat(16 * 1024 * 1024));
  const oversized = tree(f.base);
  await expect(show()).rejects.toThrow("cause: bounds");
  expect(tree(f.base)).toEqual(oversized);
}, 60000);

test("#921: a fresh tail cannot vouch for edited, reordered or truncated earlier rows", async () => {
  const f = await fixture(true), segment = extendShard(f, { project: f.project });
  const read = () => readCuratedEntries(f.base, [f.ids.live!], { policy: allow });
  expect((await read()).incomplete).toBe(false);
  const expectStale = async () => {
    const before = tree(f.base);
    expect(await read()).toEqual({ entries: new Map(), incomplete: true });
    expect(tree(f.base)).toEqual(before);
  };
  // Corrupt only the first two synthetic rows, far outside the last 64 KiB.
  const fd = openSync(segment, "r+"), prefix = Buffer.alloc(16384), size = lstatSync(segment).size;
  try {
    expect(readSync(fd, prefix, 0, prefix.length, 0)).toBe(prefix.length);
    const end = prefix.indexOf(10) + 1, next = prefix.indexOf(10, end) + 1;
    expect(next).toBeGreaterThan(end);
    expect(size - next).toBeGreaterThan(65536);
    const marker = prefix.indexOf("Fixture 0");
    expect(marker).toBeGreaterThan(0);
    writeSync(fd, "fixture 0", marker);
    await expectStale();
    const reordered = Buffer.concat([prefix.subarray(end, next), prefix.subarray(0, end)]);
    writeSync(fd, reordered, 0, next, 0);
    await expectStale();
    writeSync(fd, prefix, 0, next, 0);
  } finally { closeSync(fd); }
  expect((await read()).incomplete).toBe(false);
  truncateSync(segment, size - 1);
  await expectStale();
}, 60000);

function proofBytes(dir: string): number {
  const files = ["log", "local"].flatMap(folder => readdirSync(join(dir, folder)).filter(name => name.endsWith(".jsonl")).map(name => join(dir, folder, name)));
  return files.reduce((sum, file) => {
    const { size } = lstatSync(file);
    return sum + size + Math.min(size, 65536);
  }, 0);
}

test("#776: doctor reports largest proof upper bound and limit without reading segment content", async () => {
  const f = await fixture(false), before = tree(f.base), limitBytes = proofLimit;
  const requiredBytes = proofBytes(f.base), target = { status: "ok", requiredBytes, limitBytes } as const;
  expect(estimateCuratedFreshness(f.base)).toEqual(target);
  expect(tree(f.base)).toEqual(before);
  const context = { cwd: f.root, env: {} };
  const json = JSON.parse(await runCli(["doctor", "--json"], context));
  expect(json.sections.curatedLookup).toEqual(target);
  expect(await runCli(["doctor", "--color=never"], context)).toContain(`largest source may need up to ${requiredBytes} bytes, limit ${limitBytes} bytes`);
  symlinkSync(join(f.base, "machine.json"), join(f.base, "log", "unproved.jsonl"));
  const unavailable = { status: "unavailable", limitBytes } as const, unproved = tree(f.base);
  expect(estimateCuratedFreshness(f.base)).toEqual(unavailable);
  expect(tree(f.base)).toEqual(unproved);
  expect(JSON.parse(await runCli(["doctor", "--json"], context)).sections.curatedLookup).toEqual(unavailable);
}, 20000);

test("#921: doctor distinguishes a near-limit proof estimate from one over the limit", async () => {
  const f = await fixture(false), context = { cwd: f.root, env: {} };
  const initial = estimateCuratedFreshness(f.base);
  if (initial.status !== "ok") throw Error("expected a small measurable fixture");
  const extra = join(f.base, "local", "sizing.jsonl"), threshold = Math.ceil(proofLimit * 0.8);
  writeFileSync(extra, "");
  const sizeTo = (required: number) => truncateSync(extra, required - initial.requiredBytes - 65536);
  sizeTo(threshold - 1);
  expect(estimateCuratedFreshness(f.base).status).toBe("ok");
  for (const requiredBytes of [threshold, proofLimit, proofLimit + 1]) {
    sizeTo(requiredBytes);
    const before = tree(f.base), estimate = estimateCuratedFreshness(f.base);
    expect(estimate).toMatchObject({ status: "attention", requiredBytes, limitBytes: proofLimit });
    expect(tree(f.base)).toEqual(before);
    const report = JSON.parse(await runCli(["doctor", "--json"], context));
    expect(report.status).toBe("attention");
    expect(report.sections.curatedLookup).toEqual(estimate);
    const hint = report.sections.curatedLookup.hint;
    expect(hint).toContain(requiredBytes > proofLimit ? "exceeds" : "near");
    expect(hint).toContain("incomplete");
    expect(hint).not.toContain(f.base);
    expect((await runCli(["doctor", "--color=never"], context)).replace(/\s+/g, " ")).toContain(hint);
  }
}, 60000);

test("#921: doctor counts both legacy roots of one shard at 80% and above 100%", async () => {
  const f = await fixture(true), dir = join(f.base, "projects", shardKeyHash(f.project));
  const migrated = proofBytes(join(dir, "legacy")), extra = join(dir, "legacy-main", "log", "sizing.jsonl");
  expect(migrated).toBeGreaterThan(0);
  expect(proofBytes(dir)).toBe(0);
  writeFileSync(extra, "");
  const threshold = Math.ceil(proofLimit * 0.8);
  for (const requiredBytes of [threshold - 1, threshold, migrated + 65536 + proofLimit + 1]) {
    truncateSync(extra, requiredBytes - migrated - 65536);
    const before = tree(f.base), estimate = estimateCuratedFreshness(f.base);
    expect(estimate).toMatchObject({ status: requiredBytes < threshold ? "ok" : "attention", requiredBytes, limitBytes: proofLimit });
    if (estimate.status === "attention") expect(estimate.hint).toContain(requiredBytes > proofLimit ? "exceeds" : "near");
    expect(tree(f.base)).toEqual(before);
  }
  await expect(runCli(["show", f.ids.live!, "--json", "--read-only"], { cwd: f.root, env: {} })).rejects.toThrow("cause: bounds");
  symlinkSync(extra, join(dir, "legacy", "log", "unsafe.jsonl"));
  expect(estimateCuratedFreshness(f.base)).toEqual({ status: "unavailable", limitBytes: proofLimit });
});

test("#921: doctor adds legacy bytes to a near-limit shard when only show exceeds the budget", async () => {
  const f = await fixture(true), dir = join(f.base, "projects", shardKeyHash(f.project));
  const own = join(dir, "local", "sizing.jsonl"), legacy = join(dir, "legacy", "log", "sizing.jsonl");
  const show = () => runCli(["show", f.ids.live!, "--json", "--read-only"], { cwd: f.root, env: {} });
  // Sparse unfinished tails cost the full scan without changing any indexed line.
  writeFileSync(own, "");
  truncateSync(own, proofLimit - 2 * 65536);
  expect(proofBytes(dir)).toBeLessThan(proofLimit);
  expect(JSON.parse(await show())[0]).toMatchObject({ id: f.ids.live, found: true });
  writeFileSync(legacy, "");
  truncateSync(legacy, 2 * 65536);
  const before = tree(f.base), requiredBytes = proofBytes(dir) + proofBytes(join(dir, "legacy"));
  expect(requiredBytes).toBeGreaterThan(proofLimit);
  await expect(show()).rejects.toThrow("cause: bounds");
  expect((await readCuratedEntries(f.base, [f.ids.live!], { policy: allow })).incomplete).toBe(false);
  const report = JSON.parse(await runCli(["doctor", "--json"], { cwd: f.root, env: {} }));
  expect(report.sections.curatedLookup).toMatchObject({ status: "attention", requiredBytes, limitBytes: proofLimit });
  expect(report.sections.curatedLookup.hint).toContain("exceeds");
  expect(tree(f.base)).toEqual(before);
}, 20000);

test("#921: doctor counts a generation's original home and the active legacy archive from metadata", async () => {
  const f = await fixture(false), generation = "a".repeat(32), commit = "b".repeat(40);
  const { profile } = await migrate({ memoryDir: f.base, generation, mode: "apply", authorizedPerson: true, tty: true });
  const archive = join(profile.dir, "bridge-snapshots", commit), path = "log/peer.jsonl";
  const bytes = readFileSync(join(f.base, "log", readdirSync(join(f.base, "log")).find(name => name.endsWith(".jsonl"))!));
  const hash = createHash("sha256").update(bytes).digest("hex");
  mkdirSync(join(archive, "log"), { recursive: true });
  writeFileSync(join(archive, path), bytes, { mode: 0o000 });
  writeFileSync(join(archive, "snapshot.json"), JSON.stringify({ schema: "agent-mem.legacy-snapshot/v1", generation, commit,
    segments: [{ path, offset: bytes.length, hash, tailBytes: 0 }] }));
  const original = proofBytes(f.base) + proofBytes(profile.dir);
  expect(estimateCuratedFreshness(f.base)).toMatchObject({ status: "ok", requiredBytes: original });
  writeFileSync(join(profile.dir, "bridge-snapshot.json"), JSON.stringify({ schema: "agent-mem.legacy-head/v1", generation, commit }));
  const before = tree(f.base);
  expect(estimateCuratedFreshness(f.base)).toMatchObject({ status: "ok", requiredBytes: original + 2 * bytes.length });
  expect(tree(f.base)).toEqual(before);
  rmSync(join(archive, path));
  expect(estimateCuratedFreshness(f.base)).toEqual({ status: "unavailable", limitBytes: proofLimit });
});

test("#680: bounds, gates and refusals", async () => {
  const f = await fixture(false);
  await expect(readCuratedEntries(f.base, Array.from({ length: 257 }, (_, i) => `id${i}`), { policy: allow })).rejects.toThrow("at most 256 ids");
  await expect(readCuratedEntries(f.base, [f.ids.live!], { policy: allow, maxRows: 0 })).rejects.toThrow("maxRows");
  expect((await readCuratedEntries(f.base, [f.ids.live!, f.ids.replacement!], { policy: allow, maxRows: 1 })).entries.size).toBe(1);
  expect((await readCuratedEntries(f.base, [`mem:${f.ids.live!}`], { policy: allow })).entries.has(f.ids.live!)).toBe(true);
  writeFileSync(join(f.base, "purge-intent.json"), "{}");
  await expect(readCuratedEntries(f.base, [f.ids.live!], { policy: allow })).rejects.toThrow("purge is pending");
  rmSync(join(f.base, "purge-intent.json"));
  writeFileSync(join(f.base, "formats.json"), JSON.stringify([{ surface: "curated", minReader: "999.0.0", since: "2026-11-29" }]));
  await expect(readCuratedEntries(f.base, [f.ids.live!], { policy: allow })).rejects.toThrow("format floor");
});

test("#680 review: a write that lands between the immutable read and its recheck drops that read as incomplete", async () => {
  const f = await fixture(false);
  const writer = new MemoryStore({ memoryDir: f.base, deferPromotions: true });
  let wrote = false;
  setReadCuratedAfterReadHook(() => {
    if (wrote) return; wrote = true;
    // A writer starts during the read and indexes (and may checkpoint) into the main file.
    writer.note({ op: "note", project: f.project, scope: "project", tier: "long", kind: "contract", text: "written during the read", peer: "person", source: "person", about: [] });
    writer.list({ limit: 5 });
  });
  try {
    expect(await readCuratedEntries(f.base, [f.ids.live!], { policy: allow })).toEqual({ entries: new Map(), incomplete: true });
    expect(wrote).toBe(true);
  } finally { setReadCuratedAfterReadHook(undefined); writer.close(); }
  // Undisturbed, the same lookup is complete.
  expect((await readCuratedEntries(f.base, [f.ids.live!], { policy: allow })).incomplete).toBe(false);
});


test("#780: lookup and stdout export apply the configured floor before the caller", async () => {
  const f = await fixture(true), store = openShardStore({ memoryDir: f.base, project: f.project, deferPromotions: true });
  const denied = store.note({ op: "note", project: f.project, scope: "project", tier: "long", kind: "contract", peer: "person",
    source: "person", about: ["path:restricted/fixture.ts"], text: "Unexportable fixture content" });
  store.close();
  const config = join(f.base, "amem.config.json"), ids = [denied, f.ids.live!];
  writeFileSync(config, JSON.stringify({ denyPaths: ["restricted"] }));
  const before = tree(f.base), bare = createStandalonePolicy();
  const point = await readCuratedEntries(f.base, ids, { policy: bare });
  expect(point.incomplete).toBe(false);
  expect([...point.entries.keys()]).toEqual([f.ids.live!]);
  const exported = await exportReadOnlyProjectJsonl(f.base, f.project, bare);
  expect(exported).not.toContain(denied);
  expect(exported).not.toContain("Unexportable fixture content");
  expect(exported).toContain(f.ids.live!);
  const seen: string[] = [], narrow = { async screen(row: unknown) {
    const id = (row as { id: string }).id;
    seen.push(id);
    return id !== f.ids.live!;
  } };
  expect((await readCuratedEntries(f.base, ids, { policy: narrow })).entries.size).toBe(0);
  expect(await exportReadOnlyProjectJsonl(f.base, f.project, narrow)).not.toContain(f.ids.live!);
  expect(seen).toContain(f.ids.live!);
  expect(seen).not.toContain(denied);
  expect(tree(f.base)).toEqual(before);
  writeFileSync(config, "not JSON");
  await expect(readCuratedEntries(f.base, ids, { policy: bare })).rejects.toThrow(/home-policy-unavailable.*amem doctor/);
  await expect(exportReadOnlyProjectJsonl(f.base, f.project, bare)).rejects.toThrow(/home-policy-unavailable.*amem doctor/);
});

const onApfs = test.skipIf(process.platform !== "darwin");

for (const split of [false, true]) onApfs(`#921: verified ${split ? "shard" : "shared"} prefix over 32 MiB survives reopen, append and rebuild`, async () => {
  const f = await fixture(split);
  const open = () => split ? openShardStore({ memoryDir: f.base, project: f.project, deferPromotions: true })
    : new MemoryStore({ memoryDir: f.base, deferPromotions: true });
  const seed = open();
  const id = seed.note({ op: "note", project: f.project, scope: "project", tier: "long", kind: "contract",
    text: "large source", peer: "person", source: "person", about: [] });
  const segment = growCuratedSegment(seed.dir, seed.machine.id);
  seed.refresh();
  seed.close();
  const lookup = async (ok: boolean) => {
    const before = tree(f.base);
    const result = await readCuratedEntries(f.base, [id, "f".repeat(32)], { policy: allow });
    expect(result.incomplete).toBe(!ok);
    expect([...result.entries.keys()]).toEqual(ok ? [id] : []);
    expect(tree(f.base)).toEqual(before);
  };
  const show = () => runCli(["show", id, "--json", "--read-only"], { cwd: f.root, env: {} });
  await lookup(false);
  await expect(show()).rejects.toThrow("cause: bounds");
  const helper = buildRevisionHelper(f.base);
  await lookup(false); // A read must never seed a receipt.
  const writer = open();
  try {
    await lookup(true);
    const tables = writer.derivedTables();
    writer.rebuild();
    expect(writer.derivedTables()).toEqual(tables);
    await lookup(true);
  } finally { writer.close(); }
  const snapshot = tree(f.base);
  expect(JSON.parse(await show())[0]).toMatchObject({ id, found: true });
  expect(tree(f.base)).toEqual(snapshot);
  expect(estimateCuratedFreshness(f.base)).toMatchObject({ status: "attention", limitBytes: proofLimit });
  await lookup(true);
  const receipts = join(f.base, "curated-proof-v1");
  const receipt = join(receipts, readdirSync(receipts).find(name => name.endsWith(".json"))!);
  const previous = readFileSync(receipt);
  const fresh = open();
  try {
    fresh.note({ op: "note", project: f.project, scope: "project", tier: "long", kind: "contract",
      text: "a later append", peer: "person", source: "person", about: [] });
    let copied = false;
    setReadCuratedAfterCopyHook(() => { copied = true; });
    try { await lookup(true); } finally { setReadCuratedAfterCopyHook(undefined); }
    expect(copied).toBe(true);
  } finally { fresh.close(); }
  const saved = readFileSync(receipt);
  expect(lstatSync(receipts).mode & 0o777).toBe(0o700);
  expect(lstatSync(receipt).mode & 0o777).toBe(0o600);
  expect(saved.toString()).not.toContain(f.base);
  expect(saved.toString()).not.toContain("large source");
  writeFileSync(receipt, previous); // A receipt from before the append cannot vouch for the new prefix.
  await lookup(false);
  writeFileSync(receipt, saved.subarray(0, 20));
  await lookup(false);
  writeFileSync(receipt, saved);
  linkSync(receipt, receipt + ".other");
  await lookup(false);
  rmSync(receipt + ".other");
  await lookup(true);
  chmodSync(receipt, 0o644);
  await lookup(false);
  chmodSync(receipt, 0o600);
  for (const mode of [0o755, 0o700, 0o722, 0o4500, 0o2500]) {
    chmodSync(helper, mode);
    await lookup(false);
  }
  chmodSync(helper, 0o500);
  linkSync(helper, helper + ".other");
  await lookup(false);
  rmSync(helper + ".other");
  renameSync(helper, helper + ".real");
  symlinkSync(helper + ".real", helper);
  await lookup(false);
  rmSync(helper);
  await lookup(false);
  renameSync(helper + ".real", helper);
  await lookup(true);
  // Late writes must invalidate a fast read even if SQLite and its WAL did not move.
  const added = join(segment, "..", "1234567890abcdef.jsonl");
  setReadCuratedAfterReadHook(file => {
    if (file.startsWith(join(segment, "..", "..") + "/")) writeFileSync(added, "{}\n", { flag: "wx" });
  });
  try {
    expect(await readCuratedEntries(f.base, [id], { policy: allow })).toEqual({ entries: new Map(), incomplete: true });
    expect(existsSync(added)).toBe(true);
  } finally { setReadCuratedAfterReadHook(undefined); rmSync(added, { force: true }); }
  await lookup(true);
  setReadCuratedAfterReadHook(file => {
    if (file.startsWith(join(segment, "..", "..") + "/")) appendFileSync(segment, "{}\n");
  });
  try {
    const result = await readCuratedEntries(f.base, [id], { policy: allow });
    expect(result).toEqual({ entries: new Map(), incomplete: true });
  } finally { setReadCuratedAfterReadHook(undefined); }
  await lookup(false);
  await expect(show()).rejects.toThrow();
}, 60000);

onApfs("#921: a current large receipt never permits an earlier rewrite, reorder, truncate or rewrite with growth", async () => {
  const f = await fixture(false), helper = buildRevisionHelper(f.base);
  const store = new MemoryStore({ memoryDir: f.base, deferPromotions: true });
  const segment = growCuratedSegment(store.dir, store.machine.id);
  store.refresh();
  store.close();
  const read = () => readCuratedEntries(f.base, [f.ids.live!], { policy: allow });
  let left = 0;
  setReadCuratedFreshnessHook(value => { left = value; });
  try {
    expect((await read()).incomplete).toBe(false);
    expect(proofLimit - left).toBeLessThanOrEqual(2 * 65536);
  } finally { setReadCuratedFreshnessHook(undefined); }
  const change = (sql: string) => {
    const db = new Database(join(f.base, indexFileName(false)));
    try { db.run(sql); } finally { db.close(); }
  };
  const previous = createHash("sha256").update(readFileSync(segment)).digest("hex");
  change("UPDATE heads SET hash='" + "0".repeat(64) + "' WHERE file LIKE 'log/%'");
  expect((await read()).incomplete).toBe(true);
  change("UPDATE heads SET hash='" + previous + "' WHERE file LIKE 'log/%'");
  change("UPDATE segments SET offset = offset - 1 WHERE file LIKE 'log/%'");
  expect((await read()).incomplete).toBe(true);
  change("UPDATE segments SET offset = offset + 1 WHERE file LIKE 'log/%'");
  expect((await read()).incomplete).toBe(false);
  const fd = openSync(segment, "r+"), bytes = Buffer.alloc(8192), size = lstatSync(segment).size;
  try {
    expect(readSync(fd, bytes, 0, bytes.length, 0)).toBe(bytes.length);
    const end = bytes.indexOf(10) + 1, next = bytes.indexOf(10, end) + 1;
    expect(next).toBeGreaterThan(end);
    const changed = Buffer.from(bytes);
    changed[10] = changed[10]! ^ 1;
    for (const overwrite of [changed, Buffer.concat([bytes.subarray(end, next), bytes.subarray(0, end)])]) {
      writeSync(fd, overwrite, 0, overwrite.length, 0);
      expect(await read()).toEqual({ entries: new Map(), incomplete: true });
      writeSync(fd, bytes, 0, bytes.length, 0);
      expect((await read()).incomplete).toBe(true); // Identical bytes still need a new attestation.
      new MemoryStore({ memoryDir: f.base, deferPromotions: true }).close();
      expect((await read()).incomplete).toBe(false);
    }
    writeSync(fd, changed, 0, changed.length, 0);
    appendFileSync(segment, "x");
    expect((await read()).incomplete).toBe(true);
    truncateSync(segment, size - 1);
    expect((await read()).incomplete).toBe(true);
  } finally { closeSync(fd); }
  expect(existsSync(helper)).toBe(true);
}, 60000);

onApfs("#921: legacy inputs share the read-only show budget and keep their own proofs", async () => {
  const f = await fixture(false);
  const { profile } = await migrate({ memoryDir: f.base, generation: "b".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
  const machine = JSON.parse(readFileSync(join(f.base, "machine.json"), "utf8")).id;
  const segment = growCuratedSegment(f.base, machine);
  buildRevisionHelper(f.base);
  new MemoryStore({ memoryDir: f.base, profile: { generation: profile.generation! }, deferPromotions: true }).close();
  const show = () => runCli(["show", f.ids.live!, "--json", "--read-only"], { cwd: f.root, env: {} });
  const snapshot = tree(f.base);
  expect(JSON.parse(await show())[0]).toMatchObject({ id: f.ids.live, found: true });
  expect(tree(f.base)).toEqual(snapshot);
  const fd = openSync(segment, "r+");
  try { writeSync(fd, "!", 10); } finally { closeSync(fd); }
  await expect(show()).rejects.toThrow();
}, 60000);

onApfs("#921: a stale user proof drops only that source, and an attested torn tail still consumes the budget", async () => {
  const f = await fixture(true);
  buildRevisionHelper(f.base);
  const open = () => openShardStore({ memoryDir: f.base, user: true, deferPromotions: true });
  const user = open();
  const id = user.note({ op: "note", project: f.project, scope: "shared", tier: "long", kind: "contract",
    text: "user shard", peer: "person", source: "person", about: [] });
  const segment = growCuratedSegment(user.dir, user.machine.id);
  user.refresh();
  user.close();
  const read = async (complete: boolean) => {
    const before = tree(f.base);
    const result = await readCuratedEntries(f.base, [id, f.ids.live!], { policy: allow });
    expect(result.incomplete).toBe(!complete);
    expect([...result.entries.keys()]).toEqual(complete ? [id, f.ids.live!] : [f.ids.live!]);
    expect(tree(f.base)).toEqual(before);
  };
  await read(true);
  appendFileSync(segment, "x");
  await read(false);
  open().close();
  await read(true);
  const receipts = join(f.base, "curated-proof-v1"), receipt = join(receipts, readdirSync(receipts)[0]!);
  const old = readFileSync(receipt);
  truncateSync(segment, lstatSync(segment).size + proofLimit);
  open().close();
  expect(readFileSync(receipt)).not.toEqual(old); // A new proof cannot waive the tail scan.
  await read(false);
}, 60000);

// #1048: the count is the catalog's. It removes exactly the rows the catalog's own refresh prunes (a short note past its
// deadline, a long note demoted past its demotion deadline, a short note whose own `expires` passed, and the promotion
// ancestry an expired copy takes with it) and keeps a settled task's short decision the promotion has not taken. A
// generation index is never pruned, so there the count is the raw total the shard catalog reports. Every number in a
// shared-v1 home is compared with the catalog's count for the same key, taken afterwards, and counting leaves every file
// in the home as it was.
const DAY_1048 = 24 * 3600_000;
const live1048 = () => new Date(Date.now() + 7 * DAY_1048).toISOString();
function short1048(store: MemoryStore, project: string, text: string, extra: { task?: string; expires?: string } = {}) {
  return store.note({ op: "note", project, scope: "project", tier: "short", kind: "contract", text, peer: "person", source: "person", about: [], ...extra });
}
async function expiryHome(build: (store: MemoryStore, project: string, at: number) => void, sharded = false) {
  const root = mkdtempSync(join(tmpdir(), "amem-count-1048-")), base = join(root, "memory"), previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = base;
  cleanup.push(() => { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; rmSync(root, { recursive: true, force: true }); });
  expect(memoryGitSync(["init", "--quiet", root], { encoding: "utf8" }).status).toBe(0);
  const project = memoryProjectKey(root), at = Date.now() - 30 * DAY_1048;
  const store = new MemoryStore({ memoryDir: base, deferPromotions: true, now: () => at });
  try { build(store, project, at); } finally { store.close(); }
  if (sharded) await migrateShards({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
  return { root, base, project, at };
}
/**
 * The catalog's own count for the key, taken afterwards: a writable open refreshes and prunes, and the rows it leaves are what the catalog's
 * query counts. Rows, never views: `MemoryStore.counts` is the store's read view, and the catalog opens the index and runs `COUNT(*)`.
 */
function catalogCount(base: string, project: string): number {
  const store = new MemoryStore({ memoryDir: base, deferPromotions: true });
  try { store.refresh(); } finally { store.close(); }
  const db = new Database(join(base, indexFileName(false)));
  try { return (db.query("SELECT COUNT(*) AS n FROM entries WHERE scope = 'project' AND project = ?").get(project) as { n: number }).n; }
  finally { db.close(); }
}
function counted(base: string, project: string, expected: number): void {
  const before = tree(base);
  expect(countProjectCuratedNotes(base, project)).toBe(expected);
  expect(tree(base)).toEqual(before);
  expect(catalogCount(base, project)).toBe(expected);
  expect(countProjectCuratedNotes(base, project)).toBe(expected);
}

test("#1048: a short note past its deadline is not counted", async () => {
  const f = await expiryHome((store, project) => { short1048(store, project, "#1048 short note past its deadline"); });
  counted(f.base, f.project, 0);
});

test("#1048: a long note demoted past its demotion deadline is not counted", async () => {
  const f = await expiryHome((store, project, at) => {
    const id = store.note({ op: "note", project, scope: "project", tier: "long", kind: "contract", text: "#1048 long note demoted past its deadline", peer: "person", source: "person", about: [] });
    store.demote(id, "person", project, new Date(at + 3600_000).toISOString());
  });
  counted(f.base, f.project, 0);
});

test("#1048: an expired copy takes its promotion ancestry out of the count", async () => {
  // An open task's short note promoted to a copy; the copy is demoted and its deadline passes. The prune deletes the copy and the
  // original it was promoted from, or the original reappears, so the count drops by both and not by the copy alone.
  let source = "";
  const f = await expiryHome((store, project, at) => {
    source = short1048(store, project, "#1048 open task's note whose copy expires", { expires: live1048() });
    const copy = store.promote(source, "person", project);
    expect(copy).toBeDefined();
    expect(copy!.length > 0 && copy !== source).toBe(true);
    store.demote(copy!, "person", project, new Date(at + 14 * DAY_1048).toISOString());
  });
  counted(f.base, f.project, 0);
});

/** Rows appended to the log without the write path's side effects: the state a crash partway through leaves behind. */
function appendWithoutPromotion(base: string, bodies: Record<string, unknown>[]): void {
  const { id: machine } = JSON.parse(readFileSync(join(base, "machine.json"), "utf8")) as { id: string };
  const segment = join(base, "local", `${machine}.jsonl`);
  for (const body of bodies) {
    const line = { schema: MEMORY_SCHEMA, machine, ...body } as unknown as Omit<Entry, "id">;
    appendFileSync(segment, `${JSON.stringify({ ...line, id: entryId(line) })}\n`, { mode: 0o600 });
  }
  // One refresh after every row: an expired row alone would be pruned on open, before its settlement could hold it.
  const store = new MemoryStore({ memoryDir: base, deferPromotions: true });
  try { store.refresh(); } finally { store.close(); }
}
test("#1048: a settled task's short decision the promotion has not taken is still counted", async () => {
  // The note's own unsettled horizon (90 days from its write) passed 100 days ago: only the settlement holds it, so a count that
  // misses the settle row reads 0 here.
  const task = `expiry-1048@held-${Date.now()}`;
  const f = await expiryHome(() => {});
  appendWithoutPromotion(f.base, [
    { at: new Date(f.at - 160 * DAY_1048).toISOString(), op: "note", project: f.project, scope: "project", tier: "short", kind: "contract",
      peer: "person", source: "person", text: "#1048 decision held for a settled task", about: [], task },
    { at: new Date(f.at).toISOString(), op: "settle", target: task, actor: "person", by: new Date(f.at + 14 * DAY_1048).toISOString() },
  ]);
  counted(f.base, f.project, 1);
});

test("#1048: a short note whose own expires passed is not counted", async () => {
  const f = await expiryHome((store, project, at) => { short1048(store, project, "#1048 short note with a passed expires", { expires: new Date(at + 1000).toISOString() }); });
  counted(f.base, f.project, 0);
});

test("#1048: a short note inside its deadline is counted unchanged", async () => {
  const f = await expiryHome((store, project) => { short1048(store, project, "#1048 short note inside its deadline", { expires: live1048() }); });
  counted(f.base, f.project, 1);
});

/** The segment this home's entries land in: a short note is local, a promoted one is a log segment. */
function segmentOf(base: string): string {
  const { id: machine } = JSON.parse(readFileSync(join(base, "machine.json"), "utf8")) as { id: string };
  for (const dir of ["local", "log"]) {
    const file = join(base, dir, `${machine}.jsonl`);
    if (existsSync(file)) return file;
  }
  throw new Error("fixture has no segment");
}

test("#1048: a segment appended during the count omits it", async () => {
  const f = await expiryHome((store, project) => { short1048(store, project, "#1048 counted before a segment grows", { expires: live1048() }); });
  const file = segmentOf(f.base), original = readFileSync(file);
  let seen = 0;
  setReadCuratedAfterReadHook(() => { seen++; appendFileSync(file, "x"); });
  try { expect(countProjectCuratedNotes(f.base, f.project)).toBe("unavailable"); } finally { setReadCuratedAfterReadHook(undefined); writeFileSync(file, original); }
  expect(seen).toBe(1);
  expect(countProjectCuratedNotes(f.base, f.project)).toBe(1);
}, 30000);

test("#1048: a segment created during the count omits it", async () => {
  const f = await expiryHome((store, project) => { short1048(store, project, "#1048 counted before a segment appears", { expires: live1048() }); });
  const added = join(f.base, "log", "segment-1048.jsonl");
  setReadCuratedAfterReadHook(() => { writeFileSync(added, ""); });
  try { expect(countProjectCuratedNotes(f.base, f.project)).toBe("unavailable"); } finally { setReadCuratedAfterReadHook(undefined); rmSync(added, { force: true }); }
  expect(countProjectCuratedNotes(f.base, f.project)).toBe(1);
}, 30000);

test("#1048: a -journal created during the count omits it", async () => {
  const f = await expiryHome((store, project) => { short1048(store, project, "#1048 counted before a journal appears", { expires: live1048() }); });
  const journal = `${join(f.base, indexFileName(false))}-journal`;
  setReadCuratedAfterReadHook(() => { writeFileSync(journal, ""); });
  try { expect(countProjectCuratedNotes(f.base, f.project)).toBe("unavailable"); } finally { setReadCuratedAfterReadHook(undefined); rmSync(journal, { force: true }); }
  expect(countProjectCuratedNotes(f.base, f.project)).toBe(1);
}, 30000);

test("#1048: a selector appearing during a transition's count omits it", async () => {
  const f = await expiryHome((store, project) => { short1048(store, project, "#1048 counted before a selector appears", { expires: live1048() }); });
  for (const name of ["profile.json", "shards.json"]) {
    // Presence alone decides: the file is never parsed, and a transition counts only a shared-v1 home.
    setReadCuratedAfterReadHook(() => { writeFileSync(join(f.base, name), "not json"); });
    try { expect(curatedCount(f.base, f.project)).toBeNull(); } finally { setReadCuratedAfterReadHook(undefined); rmSync(join(f.base, name), { force: true }); }
  }
  expect(curatedCount(f.base, f.project)).toBe(1);
}, 30000);

test("#1048: a selector published during the closing inventory omits the count", async () => {
  const f = await expiryHome((store, project) => { short1048(store, project, "#1048 counted before a late selector appears", { expires: live1048() }); });
  for (const name of ["profile.json", "shards.json"]) {
    setReadCuratedFinalInventoryHook(() => { writeFileSync(join(f.base, name), "not json"); });
    try { expect(countProjectCuratedNotes(f.base, f.project)).toBe("unavailable"); } finally { setReadCuratedFinalInventoryHook(undefined); rmSync(join(f.base, name), { force: true }); }
  }
  expect(countProjectCuratedNotes(f.base, f.project)).toBe(1);
}, 30000);

test("#1048: a journal published during the closing inventory omits the count", async () => {
  const f = await expiryHome((store, project) => { short1048(store, project, "#1048 counted before a late journal appears", { expires: live1048() }); });
  const journal = `${join(f.base, indexFileName(false))}-journal`;
  setReadCuratedFinalInventoryHook(() => { writeFileSync(journal, ""); });
  try { expect(curatedCount(f.base, f.project)).toBeNull(); } finally { setReadCuratedFinalInventoryHook(undefined); rmSync(journal, { force: true }); }
  expect(curatedCount(f.base, f.project)).toBe(1);
}, 30000);

test("#1048: a shared-v1 home whose placement activation is pending omits the count", async () => {
  const f = await expiryHome((store, project) => { short1048(store, project, "#1048 counted over a pending activation", { expires: live1048() }); });
  // The catalog refuses this home (`placementSelectorRefusal`), so a number here would name rows no listing shows.
  const intent = join(f.base, "sync-placement-activation.json");
  writeFileSync(intent, "{}");
  try {
    expect(countProjectCuratedNotes(f.base, f.project)).toBe("unavailable");
    expect(curatedCount(f.base, f.project)).toBeNull();
  } finally { rmSync(intent, { force: true }); }
  expect(countProjectCuratedNotes(f.base, f.project)).toBe(1);
}, 30000);

test("#1048: a split home asked for the shared-v1 count omits it", async () => {
  const f = await expiryHome((store, project) => { short1048(store, project, "#1048 a split home's live note", { expires: live1048() }); }, true);
  expect(existsSync(join(f.base, "shards.json"))).toBe(true);
  const before = tree(f.base);
  expect(countProjectCuratedNotes(f.base, f.project, undefined, { selector: "shared" })).toBe("unavailable");
  expect(tree(f.base)).toEqual(before);
}, 30000);

/** The catalog's own figure for the key, from a fresh scan of the shards (`amem projects` reads the same rows). */
function catalogEntries(base: string, project: string): number | null {
  return readCatalogFresh(base).find(project_ => project_.key === project)?.curatedEntries ?? null;
}

test("#1048: a split home counts the raw rows its shard catalog reports", async () => {
  const f = await expiryHome((store, project) => {
    short1048(store, project, "#1048 split home's expired note");
    short1048(store, project, "#1048 split home's live note", { expires: live1048() });
  }, true);
  const before = tree(f.base);
  expect(countProjectCuratedNotes(f.base, f.project)).toBe(2);
  expect(tree(f.base)).toEqual(before);
  // The shard's index is a generation index, which `MemoryStore.prune` never prunes: the catalog counts both rows, expired included.
  expect(catalogEntries(f.base, f.project)).toBe(2);
  expect(countProjectCuratedNotes(f.base, f.project)).toBe(2);
}, 30000);

test("#1048: a generation home counts the raw rows its index holds", async () => {
  const f = await expiryHome((store, project) => {
    short1048(store, project, "#1048 generation home's expired note");
    short1048(store, project, "#1048 generation home's live note", { expires: live1048() });
  });
  const { profile } = await migrate({ memoryDir: f.base, generation: "e".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
  const before = tree(f.base);
  expect(countProjectCuratedNotes(f.base, f.project)).toBe(2);
  expect(tree(f.base)).toEqual(before);
  // The catalog's own query over the generation index, unmasked: both rows. The store serves one, because its reads hide the expired one.
  const db = new Database(join(f.base, "generations", profile.generation!, indexFileName(false)));
  try { expect((db.query("SELECT COUNT(*) AS n FROM entries WHERE scope = 'project' AND project = ?").get(f.project) as { n: number }).n).toBe(2); }
  finally { db.close(); }
  const store = new MemoryStore({ memoryDir: f.base, profile: { generation: profile.generation! }, deferPromotions: true });
  try { const { short, long } = store.counts(f.project); expect(short + long).toBe(1); } finally { store.close(); }
}, 60000);

test("#1048: an expired copy whose original never arrived does not subtract a row", async () => {
  // A sync carried the copy and not its original, so `promoted_from` names an id this machine never held. The copy is a source its own live
  // copy stands in for, which the prune keeps: subtracting its absent ancestry would take rows out of a count that never held them.
  const f = await expiryHome(() => {});
  const { id: machine } = JSON.parse(readFileSync(join(f.base, "machine.json"), "utf8")) as { id: string };
  const body = { at: new Date().toISOString(), op: "note", project: f.project, scope: "project", tier: "short", kind: "contract",
    peer: "person", source: "person", text: "#1048 copy without its original", about: [], promotedFrom: "f".repeat(32),
    expires: new Date(Date.now() + 1500).toISOString() };
  const line = { schema: MEMORY_SCHEMA, machine, ...body } as unknown as Omit<Entry, "id">;
  const copyId = entryId(line);
  appendFileSync(join(f.base, "local", `${machine}.jsonl`), `${JSON.stringify({ ...line, id: copyId })}\n`, { mode: 0o600 });
  const index = new MemoryStore({ memoryDir: f.base, deferPromotions: true });
  try { index.refresh(); expect(index.promote(copyId, "person", f.project)).toBeDefined(); } finally { index.close(); }
  Bun.sleepSync(1700);
  counted(f.base, f.project, 2);
}, 30000);

test("#1048: a live copy keeps its expired source counted", async () => {
  // The prune starts from the rows its reads show, and the copy hides the source: no delete ever reaches it, so the row the catalog counts
  // stays a row the catalog counts.
  const f = await expiryHome(() => {});
  const store = new MemoryStore({ memoryDir: f.base, deferPromotions: true });
  try {
    const source = short1048(store, f.project, "#1048 live copy over an expired source", { expires: new Date(Date.now() + 1500).toISOString() });
    expect(store.promote(source, "person", f.project)).toBeDefined();
  } finally { store.close(); }
  Bun.sleepSync(1700);
  counted(f.base, f.project, 2);
}, 30000);

test("#1048: a generation home's selector replaced by a shared-v1 one omits the count", async () => {
  // Deactivation writes a shared-v1 selector over the same `profile.json`, so which marker exists reads the same before and after: only the
  // revision of what names the home tells the two apart.
  const f = await expiryHome((store, project) => { short1048(store, project, "#1048 counted over a deactivating home", { expires: live1048() }); });
  await migrate({ memoryDir: f.base, generation: "e".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
  const profile = join(f.base, "profile.json"), original = readFileSync(profile);
  expect(countProjectCuratedNotes(f.base, f.project)).toBe(1);
  setReadCuratedFinalInventoryHook(() => { writeFileSync(profile, JSON.stringify({ schema: "agent-mem.selector/v1", home: "shared-v1" })); });
  try { expect(countProjectCuratedNotes(f.base, f.project)).toBe("unavailable"); }
  finally { setReadCuratedFinalInventoryHook(undefined); writeFileSync(profile, original); }
  expect(countProjectCuratedNotes(f.base, f.project)).toBe(1);
}, 60000);

test("#1048: a marker published during preflight omits the count", async () => {
  // The shared branch's end proof owes both markers absent however the read began, so a marker appearing after the source was chosen must
  // refuse rather than sit under a baseline taken later. Withdrawn again before the closing sample it leaves that sample agreeing with the
  // baseline, so the sample taken at preflight is the only one that sees it.
  const f = await expiryHome((store, project) => { short1048(store, project, "#1048 counted over a late activation", { expires: live1048() }); });
  const profile = join(f.base, "profile.json"), activation = JSON.stringify({ schema: "agent-mem.profile/v1", kind: "generation", generation: "d".repeat(32) });
  setReadCuratedPreflightHook(() => { writeFileSync(profile, activation); });
  setReadCuratedFinalInventoryHook(() => { rmSync(profile, { force: true }); });
  try { expect(countProjectCuratedNotes(f.base, f.project)).toBe("unavailable"); }
  finally { setReadCuratedPreflightHook(undefined); setReadCuratedFinalInventoryHook(undefined); rmSync(profile, { force: true }); }
  expect(countProjectCuratedNotes(f.base, f.project)).toBe(1);
  // Left published, the same marker is refused by the closing sample, so that arm cannot tell the two samples apart on its own.
  for (const name of ["profile.json", "shards.json"]) {
    setReadCuratedPreflightHook(() => { writeFileSync(join(f.base, name), "not json"); });
    try { expect(countProjectCuratedNotes(f.base, f.project)).toBe("unavailable"); }
    finally { setReadCuratedPreflightHook(undefined); rmSync(join(f.base, name), { force: true }); }
  }
  expect(countProjectCuratedNotes(f.base, f.project)).toBe(1);
}, 30000);

test("#1048: an unresolved public prune intent in a shared-v1 home omits the count", async () => {
  // Every reader of a profile-less home refuses while the intent exists, so a number here would name rows the default reader denies.
  const f = await expiryHome((store, project) => { short1048(store, project, "#1048 counted over a public prune intent", { expires: live1048() }); });
  const intent = join(f.base, "public-prune-view.intent.json");
  writeFileSync(intent, "{}\n");
  try {
    expect(countProjectCuratedNotes(f.base, f.project)).toBe("unavailable");
    expect(countProjectCuratedNotes(f.base, f.project, undefined, { selector: "shared" })).toBe("unavailable");
    expect(curatedCount(f.base, f.project)).toBeNull();
  } finally { rmSync(intent, { force: true }); }
  expect(countProjectCuratedNotes(f.base, f.project)).toBe(1);
}, 30000);

test("#1048: a legacy append after the migration omits a generation home's count", async () => {
  // The migration seals the shared segments' checkpoints and imports the rows it read. A legacy client keeps appending to those same files,
  // and no recorded offset ever moves to show it, so without the bridge proof the index stays "fresh" over rows the catalog applies.
  const f = await expiryHome((store, project) => { short1048(store, project, "#1048 counted over an appended legacy segment", { expires: live1048() }); });
  const { profile } = await migrate({ memoryDir: f.base, generation: "e".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
  expect(countProjectCuratedNotes(f.base, f.project)).toBe(1);
  const inputs = (JSON.parse(readFileSync(join(f.base, "generations", profile.generation!, "migration-sources.json"), "utf8")) as { sources: { path: string }[] }).sources;
  expect(inputs.length > 0).toBe(true);
  const file = join(f.base, inputs[0]!.path), original = readFileSync(file), lines = original.toString().trimEnd().split("\n");
  appendFileSync(file, `${lines[lines.length - 1]}\n`);
  try { expect(countProjectCuratedNotes(f.base, f.project)).toBe("unavailable"); }
  finally { writeFileSync(file, original); }
  expect(countProjectCuratedNotes(f.base, f.project)).toBe(1);
}, 60000);

test("#1048: a public prune advance the shard index has not applied omits its count", async () => {
  // The mask the catalog applies is the shard index's `generation_state`, written when that index was last refreshed. An advance republishes
  // the input set and the selector naming it without touching a shard segment, so the index stays fresh while its stamp names the previous
  // set, and a realm masked since then would be counted here until a writable refresh. The advance's three artifacts are written directly:
  // `public-prune-advance` publishes them, and this is a test of the reader.
  const root = mkdtempSync(join(tmpdir(), "amem-count-1048-v2-")), base = join(root, "memory"), previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = base;
  cleanup.push(() => { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; rmSync(root, { recursive: true, force: true }); });
  expect(memoryGitSync(["init", "--quiet", root], { encoding: "utf8" }).status).toBe(0);
  const project = memoryProjectKey(root), store = new MemoryStore({ home: root, deferPromotions: true });
  try { store.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", text: "#1048 counted over an advanced public prune view", peer: "person", source: "person", about: [] }); }
  finally { store.close(); }
  await migrateShards({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
  await activatePublicPruneView({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
  const shard = resolveShardProfile(base, { project });
  expect(shard.foreignPruneFormat).toBe("agent-mem.public-prune-witness/v1");
  expect(countProjectCuratedNotes(base, project)).toBe(1);
  const selector = JSON.parse(readFileSync(join(base, "profile.json"), "utf8")) as { generation: string; pruneInputSetHash: string };
  const view = readPublicPruneView(base, selector.pruneInputSetHash, selector.generation), realmKey = `project:${shard.shardKey}`;
  expect(Object.hasOwn(view.realms, realmKey)).toBe(false); // activation publishes no masked set: this realm first appears with the advance
  const next = { ...view, realms: { ...view.realms, [realmKey]: "b".repeat(64) } }, hash = publicPruneViewHash(next), advance = { ...selector, pruneInputSetHash: hash };
  const viewFile = join(base, "public-prune-input-sets", `${hash}.json`), profile = join(base, "profile.json"), shards = join(base, "shards.json");
  const original = { profile: readFileSync(profile, "utf8"), shards: readFileSync(shards, "utf8") };
  writeFileSync(viewFile, canonicalJSON(next), { mode: 0o600 });
  writeFileSync(profile, `${canonicalJSON(advance)}\n`, { mode: 0o600 });
  writeFileSync(shards, `${canonicalJSON({ ...JSON.parse(original.shards), selectorRevision: hashJSON(advance) })}\n`);
  try { expect(countProjectCuratedNotes(base, project)).toBe("unavailable"); }
  finally { rmSync(viewFile, { force: true }); writeFileSync(profile, original.profile); writeFileSync(shards, original.shards); }
  expect(countProjectCuratedNotes(base, project)).toBe(1);
}, 60000);

test("#1048: a segment rewritten in place at the closing sample omits the count", async () => {
  // Same length, so the index stamp and the shape are unchanged and no journal appears: only the closing inventory can see the segment the
  // first walk already stamped.
  const f = await expiryHome((store, project) => { short1048(store, project, "#1048 counted before a segment is rewritten", { expires: live1048() }); });
  const file = segmentOf(f.base), original = readFileSync(file), text = original.toString();
  expect(text.includes("rewritten")).toBe(true);
  setReadCuratedFinalInventoryHook(() => { writeFileSync(file, text.replace("rewritten", "rewritteN")); });
  try { expect(countProjectCuratedNotes(f.base, f.project)).toBe("unavailable"); }
  finally { setReadCuratedFinalInventoryHook(undefined); writeFileSync(file, original); }
  expect(countProjectCuratedNotes(f.base, f.project)).toBe(1);
}, 30000);
