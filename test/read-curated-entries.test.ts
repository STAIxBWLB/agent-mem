import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRevisionHelper, growCuratedSegment } from "./fakes/curated-revision.ts";
import { homeSnapshot } from "./home-snapshot.ts";
import { runCli } from "../src/cli.ts";
import { canonicalJSON, hashJSON, readSelector, writeProfileJSON } from "../src/memory/generation.ts";
import { appendLifecycle } from "../src/memory/lifecycle.ts";
import { migrate } from "../src/memory/migrate.ts";
import { memoryGitSync } from "../src/memory/platform.ts";
import { exportReadOnlyProjectJsonl } from "../src/memory/project-export.ts";
import { createStandalonePolicy } from "../src/memory/policy.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { READ_CURATED_COPY_MAX_BYTES, countProjectCuratedNotes, estimateCuratedFreshness, readCuratedEntries, setReadCuratedAfterCopyHook, setReadCuratedAfterReadHook, setReadCuratedFinalInventoryHook, setReadCuratedFreshnessHook, setReadCuratedPreflightHook } from "../src/memory/read-curated-entries.ts";
import { readCatalogFresh } from "../src/memory/catalog.ts";
import { curatedCount } from "../src/memory/roots.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { activatePublicPruneView } from "../src/memory/public-prune-activation.ts";
import { publicPruneViewHash, readPublicPruneView } from "../src/memory/public-prune-view.ts";
import { entryId, MEMORY_SCHEMA, MemoryStore, openShardStore, summarizeRawExpiry, type Entry, type View } from "../src/memory/store.ts";
import { indexFileName } from "../src/memory/index-file.ts";
import { shardKeyHash, resolveShardProfile } from "../src/memory/shard.ts";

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

// #1048: seed shared rows on an earlier clock, then read them before and after an ordinary refresh.
const DAY_1048 = 24 * 3600_000;
const live1048 = () => new Date(Date.now() + 7 * DAY_1048).toISOString();
function short1048(store: MemoryStore, project: string, text: string, extra: { task?: string; expires?: string } = {}) {
  return store.note({ op: "note", project, scope: "project", tier: "short", kind: "contract", text, peer: "person", source: "person", about: [], ...extra });
}
async function expiryHome(build: (store: MemoryStore, project: string, at: number) => void, sharded = false, daysAgo = 30) {
  const root = mkdtempSync(join(tmpdir(), "amem-count-1048-")), base = join(root, "memory"), previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = base;
  cleanup.push(() => { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; rmSync(root, { recursive: true, force: true }); });
  expect(memoryGitSync(["init", "--quiet", root], { encoding: "utf8" }).status).toBe(0);
  const project = memoryProjectKey(root), at = Date.now() - daysAgo * DAY_1048;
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
function expectSharedCount(base: string, project: string, expected: number | "unavailable"): void {
  const before = homeSnapshot(base, { hash: true });
  expect(countProjectCuratedNotes(base, project)).toBe(expected);
  expect(curatedCount(base, project)).toBe(expected === "unavailable" ? null : expected);
  expect(homeSnapshot(base, { hash: true })).toEqual(before);
}

function afterCleanup(base: string, project: string, remaining: number): void {
  expectSharedCount(base, project, "unavailable");
  expect(catalogCount(base, project)).toBe(remaining);
  expectSharedCount(base, project, remaining);
}

test("#1048: an expired short note withholds only its own key's count until refresh", async () => {
  const f = await expiryHome((store, project) => {
    short1048(store, project, "#1048 past its deadline");
    short1048(store, project, "#1048 surviving note", { expires: live1048() });
    short1048(store, "other", "#1048 unrelated key", { expires: live1048() });
  });
  expectSharedCount(f.base, "other", 1);
  afterCleanup(f.base, f.project, 1);
  expect(catalogCount(f.base, "other")).toBe(1);
});

for (const expired of [false, true]) {
  test(`#1048: a demoted note ${expired ? "withholds the count until refresh" : "still counts before its deadline"}`, async () => {
    const f = await expiryHome((store, project, at) => {
      const id = store.note({ op: "note", project, scope: "project", tier: "long", kind: "contract", text: "#1048 demotion", peer: "person", source: "person", about: [] });
      expect(store.demote(id, "person", project, expired ? new Date(at + 3600_000).toISOString() : live1048())).toBeDefined();
    }, false, 2);
    if (expired) afterCleanup(f.base, f.project, 0);
    else {
      expectSharedCount(f.base, f.project, 1);
      expect(catalogCount(f.base, f.project)).toBe(1);
    }
  });
}

test("#1048: superseded and forgotten catalog rows with no expired deadline still count", async () => {
  const f = await expiryHome((store, project) => {
    const note = (text: string) => store.note({ op: "note", project, scope: "project", tier: "long", kind: "contract", text, peer: "person", source: "person", about: [] });
    expect(store.supersede(note("older"), note("newer"), "person", project)).toBe(true);
    expect(store.forget(note("forgotten"), "person", project)).toBeDefined();
  });
  expectSharedCount(f.base, f.project, 3);
  expect(catalogCount(f.base, f.project)).toBe(3);
});

test("#1048: an expired row retained by refresh keeps the count unavailable", async () => {
  const f = await expiryHome((store, project) => {
    const id = short1048(store, project, "#1048 forgotten short note");
    expect(store.forget(id, "person", project)).toBeDefined();
  });
  expectSharedCount(f.base, f.project, "unavailable");
  expect(catalogCount(f.base, f.project)).toBe(1);
  expectSharedCount(f.base, f.project, "unavailable");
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
test("#1129: curated readers and raw expiry agree at both implicit note deadlines", async () => {
  const f = await expiryHome(() => {}, false, 0), portable = await expiryHome(() => {}, false, 0);
  const seed = ({ base, project }: Pick<typeof f, "base" | "project">) => {
    const note = { at: new Date(f.at).toISOString(), op: "note", project, scope: "project", tier: "short",
      kind: "finding", peer: "person", source: "person", about: [] };
    appendWithoutPromotion(base, [
      { ...note, text: "implicit short deadline" },
      { ...note, text: "implicit unsettled deadline", task: `${project}#1@1` },
    ]);
    const raw = readFileSync(segmentOf(base), "utf8").trim().split("\n");
    const ids = raw.map(line => (JSON.parse(line) as { id: string }).id);
    expect(ids).toHaveLength(2);
    return { raw, ids };
  };
  const { raw, ids } = seed(f);
  const exportIds = seed(portable).ids;
  await migrate({ memoryDir: portable.base, generation: "a".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
  let now = f.at;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    for (const [elapsed, expired] of [[14 * DAY_1048 - 1, 0], [14 * DAY_1048, 1], [180 * DAY_1048 - 1, 1], [180 * DAY_1048, 2]] as const) {
      now = f.at + elapsed;
      const live = ids.slice(expired).sort();
      const lookup = await readCuratedEntries(f.base, ids, { policy: allow });
      expect(lookup.incomplete).toBe(false);
      expect([...lookup.entries.keys()].sort()).toEqual(live);
      const exported = (await exportReadOnlyProjectJsonl(portable.base, portable.project, allow)).trim().split("\n")
        .map(line => JSON.parse(line) as { type?: string; entryId?: string });
      expect(exported.pop()).toMatchObject({ type: "trailer", incomplete: false, exported: live.length });
      expect(exported.map(row => row.entryId).sort()).toEqual(exportIds.slice(expired).sort());
      expect(summarizeRawExpiry(raw, now, 0)).toMatchObject({ validRows: 2, expiredRows: expired, eligibleRows: 0 });
      // Shared counts withhold an expired index until an ordinary store refresh removes the expired rows.
      expect(countProjectCuratedNotes(f.base, f.project)).toBe(elapsed % DAY_1048 === 0 ? "unavailable" : live.length);
      expect(catalogCount(f.base, f.project)).toBe(live.length);
      expect(countProjectCuratedNotes(f.base, f.project)).toBe(live.length);
    }
  } finally { clock.mockRestore(); }
});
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
  expectSharedCount(f.base, f.project, 1);
  expect(catalogCount(f.base, f.project)).toBe(1);
});

test("#1048: an explicit expiry withholds the count until refresh", async () => {
  const f = await expiryHome((store, project, at) => { short1048(store, project, "#1048 short note with a passed expires", { expires: new Date(at + 1000).toISOString() }); });
  afterCleanup(f.base, f.project, 0);
});

test("#1048: a short note inside its deadline is counted unchanged", async () => {
  const f = await expiryHome((store, project) => { short1048(store, project, "#1048 short note inside its deadline", { expires: live1048() }); });
  expectSharedCount(f.base, f.project, 1);
  expect(catalogCount(f.base, f.project)).toBe(1);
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

// Run the synthetic writer at a known point. A refused read alone is insufficient evidence:
// the callback must complete and the count must leave the writer's entire home intact.
function changedDuringCount(f: { base: string; project: string }, hook: typeof setReadCuratedAfterReadHook, change: (file: string) => void) {
  let changed: ReturnType<typeof homeSnapshot> | undefined;
  hook(file => {
    change(file);
    changed = homeSnapshot(f.base, { hash: true });
  });
  try {
    expect(curatedCount(f.base, f.project)).toBeNull();
    expect(changed).toBeDefined();
    expect(homeSnapshot(f.base, { hash: true })).toEqual(changed!);
  } finally { hook(undefined); }
}

for (const change of ["append", "new segment", "journal", "empty WAL", "index", "profile.json", "shards.json"] as const) {
  test(`#1048: omit the transition count on a concurrent ${change}`, async () => {
    const f = await expiryHome((store, project) => { short1048(store, project, "#1048 live count", { expires: live1048() }); });
    const before = homeSnapshot(f.base, { hash: true });
    expect(curatedCount(f.base, f.project)).toBe(1);
    expect(homeSnapshot(f.base, { hash: true })).toEqual(before);
    expect(catalogCount(f.base, f.project)).toBe(1);

    // The last five changes land at the closing walk. They do not affect log membership.
    const hook = change === "append" || change === "new segment" ? setReadCuratedAfterReadHook : setReadCuratedFinalInventoryHook;
    changedDuringCount(f, hook, file => {
      switch (change) {
        case "append": {
          const file = segmentOf(f.base);
          const { id, ...body } = JSON.parse(readFileSync(file, "utf8").trim());
          body.text = "concurrent entry";
          appendFileSync(file, canonicalJSON({ ...body, id: entryId(body) }) + "\n");
          break;
        }
        case "new segment": writeFileSync(join(f.base, "log", "segment-1048.jsonl"), ""); break;
        case "journal": writeFileSync(`${file}-journal`, ""); break;
        case "empty WAL": {
          const wal = `${file}-wal`;
          if (existsSync(wal)) rmSync(wal);
          else writeFileSync(wal, "");
          break;
        }
        case "index": renameSync(file, `${file}.old`); break;
        default: writeFileSync(join(f.base, change), "not json");
      }
    });
    if (change === "append") expect(catalogCount(f.base, f.project)).toBe(2);
  }, 30000);
}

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
  const before = homeSnapshot(f.base, { hash: true });
  expect(countProjectCuratedNotes(f.base, f.project, undefined, { selector: "shared" })).toBe("unavailable");
  expect(homeSnapshot(f.base, { hash: true })).toEqual(before);
}, 30000);

/** The catalog's own figure for the key, from a fresh scan of the shards (`amem projects` reads the same rows). */
function catalogEntries(base: string, project: string): number | null {
  return readCatalogFresh(base).find(project_ => project_.key === project)?.curatedEntries ?? null;
}
/** The catalog's own figure for the key, refusing a home its scan lists no count for. */
function catalogFigure(base: string, project: string): number {
  const entries = catalogEntries(base, project);
  if (entries === null) throw new Error(`the catalog lists no curated count for ${project}`);
  return entries;
}
/**
 * The catalog's own count for a key on a migrated (non-shard) generation home, taken afterwards: a writable open refreshes, and a generation
 * index is never pruned, so the rows it leaves are the raw total the catalog reports for that key. `catalogEntries` cannot serve here: its
 * scan opens a store only under `shards.json` or a `projects/<hash>` generation marker, and a migrated home writes neither.
 */
function generationCount(base: string, project: string): number {
  const store = new MemoryStore({ memoryDir: base, deferPromotions: true });
  try { store.refresh(); } finally { store.close(); }
  const generation = readSelector(base).selector?.generation;
  if (typeof generation !== "string") throw new Error("the fixture migrated to no generation");
  const db = new Database(join(base, "generations", generation, indexFileName(false)), { readonly: true });
  try { return (db.query("SELECT COUNT(*) AS n FROM entries WHERE scope = 'project' AND project = ?").get(project) as { n: number }).n; }
  finally { db.close(); }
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

test("#1048: a generation home's selector replaced by a shared-v1 one omits the count", async () => {
  // Deactivation writes a shared-v1 selector over the same `profile.json`, so which marker exists reads the same before and after: only the
  // revision of what names the home tells the two apart.
  const f = await expiryHome((store, project) => { short1048(store, project, "#1048 counted over a deactivating home", { expires: live1048() }); });
  await migrate({ memoryDir: f.base, generation: "e".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
  const profile = join(f.base, "profile.json"), original = readFileSync(profile);
  expect(countProjectCuratedNotes(f.base, f.project)).toBe(1);
  const shared = { schema: "agent-mem.profile/v1", kind: "shared-v1" } as const;
  setReadCuratedFinalInventoryHook(() => writeProfileJSON(profile, shared));
  try {
    expect(countProjectCuratedNotes(f.base, f.project)).toBe("unavailable");
    // A malformed profile would produce the same refusal without exercising the revision check.
    expect(readSelector(f.base).selector).toEqual(shared);
  } finally { setReadCuratedFinalInventoryHook(undefined); writeFileSync(profile, original); }
  expect(countProjectCuratedNotes(f.base, f.project)).toBe(1);
}, 60000);

test("#1048: replacing the split marker with the same content invalidates a count", async () => {
  const f = await expiryHome((store, project) => { short1048(store, project, "#1048 split selector replacement", { expires: live1048() }); }, true);
  const marker = join(f.base, "shards.json"), data = JSON.parse(readFileSync(marker, "utf8"));
  const initial = lstatSync(marker, { bigint: true });
  expect(countProjectCuratedNotes(f.base, f.project)).toBe(1);
  setReadCuratedFinalInventoryHook(() => writeProfileJSON(marker, data));
  try {
    expect(countProjectCuratedNotes(f.base, f.project)).toBe("unavailable");
    expect(lstatSync(marker, { bigint: true }).ino).not.toBe(initial.ino);
    expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual(data);
  } finally { setReadCuratedFinalInventoryHook(undefined); }
  expect(countProjectCuratedNotes(f.base, f.project)).toBe(1);
  expect(catalogEntries(f.base, f.project)).toBe(1);
}, 30000);

test("#1048: a marker published during preflight omits the count", async () => {
  const f = await expiryHome((store, project) => { short1048(store, project, "#1048 counted over a late activation", { expires: live1048() }); });
  for (const name of ["profile.json", "shards.json"]) {
    const marker = join(f.base, name);
    // Withdraw the marker at the start of the closing walk. Only the post-selection check can see it.
    let published = false, withdrawn = false;
    setReadCuratedPreflightHook(() => {
      writeProfileJSON(marker, { schema: "agent-mem.profile/v1", kind: "shared-v1" });
      published = true;
    });
    setReadCuratedFinalInventoryHook(() => { rmSync(marker); withdrawn = true; });
    try {
      expect(curatedCount(f.base, f.project)).toBeNull();
      expect(published).toBe(true);
      expect(withdrawn).toBe(false);
    } finally {
      setReadCuratedPreflightHook(undefined);
      setReadCuratedFinalInventoryHook(undefined);
      rmSync(marker, { force: true });
    }
  }
  expect(curatedCount(f.base, f.project)).toBe(1);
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

/** A git home whose one project becomes a shard, optionally carrying an activated public prune view. */
async function shardHome(build: (store: MemoryStore, project: string) => void, activation = false) {
  const root = mkdtempSync(join(tmpdir(), "amem-count-1058-")), base = join(root, "memory"), previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = base;
  cleanup.push(() => { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; rmSync(root, { recursive: true, force: true }); });
  expect(memoryGitSync(["init", "--quiet", root], { encoding: "utf8" }).status).toBe(0);
  const project = memoryProjectKey(root), store = new MemoryStore({ home: root, deferPromotions: true });
  try { build(store, project); } finally { store.close(); }
  await migrateShards({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
  if (activation) await activatePublicPruneView({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
  return { root, base, project };
}
/** The segment a sealed migration input names, and the bytes it held before a test touched it. */
function sealedInput(base: string, file: string) {
  const inputs = (JSON.parse(readFileSync(file, "utf8")) as { sources: { path: string }[] }).sources;
  expect(inputs.length > 0).toBe(true);
  const path = join(base, inputs[0]!.path), original = readFileSync(path);
  return { path, original, lastLine: original.toString().trimEnd().split("\n").at(-1)! };
}

/** Bullet 3 of #1058: a read returns its answer, a refusal included, without touching the home. */
function readUnchanged<T>(base: string, read: () => T): T {
  const before = homeSnapshot(base, { hash: true });
  const value = read();
  expect(homeSnapshot(base, { hash: true })).toEqual(before);
  return value;
}

test("#1058: a legacy append after the migration omits a generation home's count", async () => {
  // The migration seals each shared segment's checkpoint and imports the rows it read. A legacy client keeps appending to that same file, and
  // no recorded offset moves to show it, so the index stays fresh over rows the catalog would apply on its next refresh.
  const f = await expiryHome((store, project) => { short1048(store, project, "#1058 counted over an appended legacy segment", { expires: live1048() }); });
  const { profile } = await migrate({ memoryDir: f.base, generation: "e".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
  const { path, original, lastLine } = sealedInput(f.base, join(f.base, "generations", profile.generation!, "migration-sources.json"));
  // Acceptance: the number is the catalog's own figure for the key, taken after the read, never a literal this fixture assumes.
  const value = readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project)), catalog = generationCount(f.base, f.project);
  expect(value).toBe(catalog);
  expect(catalog).toBeGreaterThan(0);
  appendFileSync(path, `${lastLine}\n`);
  try {
    expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe("unavailable");
    expect(readUnchanged(f.base, () => curatedCount(f.base, f.project))).toBeNull();
  } finally { writeFileSync(path, original); }
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe(generationCount(f.base, f.project));
}, 60000);

test("#1058: a legacy append after a shard migration omits a split home's count", async () => {
  // A shard seals its own copy of the shared segments as `legacy/` and records checkpoints against it. Appending there leaves the shard's
  // generation segments untouched, so only the bridge proof can see the rows the catalog is about to import.
  const f = await shardHome((store, project) => {
    store.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", text: "#1058 counted over an appended shard input", peer: "person", source: "person", about: [] });
  });
  const shard = resolveShardProfile(f.base, { project: f.project });
  const { path, original, lastLine } = sealedInput(shard.legacyHome!, join(shard.dir, "migration-sources.json"));
  // The catalog's figure is taken after each number, because its scan opens a curated store that can refresh a shard index; it therefore sits
  // outside the unchanged-home control that wraps the count alone.
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe(catalogFigure(f.base, f.project));
  appendFileSync(path, `${lastLine}\n`);
  try {
    expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe("unavailable");
    expect(readUnchanged(f.base, () => curatedCount(f.base, f.project))).toBeNull();
  } finally { writeFileSync(path, original); }
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe(catalogFigure(f.base, f.project));
}, 60000);

test("#1058: a public prune advance the shard index has not applied omits its count", async () => {
  // Activation names no realm, so this key's first mask arrives with an advance. An advance republishes the input set and the selectors naming
  // it without touching a shard segment: the index stays fresh while its `generation_state` stamp still names the previous set, and a count
  // taken over that mask names rows the published view no longer does, until a writable refresh.
  const f = await shardHome((store, project) => {
    store.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", text: "#1058 counted over an advanced public prune view", peer: "person", source: "person", about: [] });
  }, true);
  const shard = resolveShardProfile(f.base, { project: f.project });
  expect(shard.foreignPruneFormat).toBe("agent-mem.public-prune-witness/v1");
  const selector = JSON.parse(readFileSync(join(f.base, "profile.json"), "utf8")) as { generation: string; pruneInputSetHash: string };
  const view = readPublicPruneView(f.base, selector.pruneInputSetHash, selector.generation), realm = `project:${shard.shardKey}`;
  expect(Object.hasOwn(view.realms, realm)).toBe(false);
  // The catalog's figure is taken after the count: its scan opens a curated store, which can refresh a shard index, so it stays outside the
  // unchanged-home control that wraps the count alone.
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe(catalogFigure(f.base, f.project));
  const next = { ...view, realms: { ...view.realms, [realm]: "b".repeat(64) } }, hash = publicPruneViewHash(next), advance = { ...selector, pruneInputSetHash: hash };
  // The three writes below mirror `advancePublicPruneView` (src/memory/public-prune-advance.ts): it writes
  // `public-prune-input-sets/<hash>.json` as `canonicalJSON(view)` plus a newline, then `profile.json` as `{...profile, pruneInputSetHash}`
  // and `shards.json` with `selectorRevision: hashJSON(finalProfile)`, both canonical. The real writer is not used here because it proves
  // every changed realm against a replayable input chain (`createPublicPruneReplayCache` commitments), which this fixture does not carry,
  // while the count reads only the published hash and the applied stamp.
  const viewFile = join(f.base, "public-prune-input-sets", `${hash}.json`), profile = join(f.base, "profile.json"), shards = join(f.base, "shards.json");
  const original = { profile: readFileSync(profile, "utf8"), shards: readFileSync(shards, "utf8") };
  writeFileSync(viewFile, canonicalJSON(next), { mode: 0o600 });
  writeFileSync(profile, `${canonicalJSON(advance)}\n`, { mode: 0o600 });
  writeFileSync(shards, `${canonicalJSON({ ...JSON.parse(original.shards), selectorRevision: hashJSON(advance) })}\n`);
  try {
    expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe("unavailable");
    expect(readUnchanged(f.base, () => curatedCount(f.base, f.project))).toBeNull();
  } finally { rmSync(viewFile, { force: true }); writeFileSync(profile, original.profile); writeFileSync(shards, original.shards); }
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe(catalogFigure(f.base, f.project));
}, 60000);

test("#1058: a legacy append inside the count's closing walk omits its count", async () => {
  // A proof taken once proves the sealed inputs at that instant only. This append lands after the legacy proof and before the return, and it
  // moves no generation segment, no journal and no selector, so the walk the count already finished cannot see the rows the catalog holds.
  const f = await expiryHome((store, project) => { short1048(store, project, "#1058 counted over a legacy append inside the walk", { expires: live1048() }); });
  const { profile } = await migrate({ memoryDir: f.base, generation: "d".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
  const generation = profile.generation!;
  const { path, original, lastLine } = sealedInput(f.base, join(f.base, "generations", generation, "migration-sources.json"));
  const value = readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project)), catalog = generationCount(f.base, f.project);
  expect(value).toBe(catalog);
  expect(catalog).toBeGreaterThan(0);
  // The hook's append is the change under test, so the reference snapshot is taken here, right after it, not before the walk starts.
  let changed: ReturnType<typeof homeSnapshot> | undefined;
  setReadCuratedAfterReadHook((file) => {
    if (file !== join(f.base, "generations", generation, indexFileName(false))) return;
    appendFileSync(path, `${lastLine}\n`);
    changed = homeSnapshot(f.base, { hash: true });
  });
  try {
    expect(countProjectCuratedNotes(f.base, f.project)).toBe("unavailable");
    expect(homeSnapshot(f.base, { hash: true })).toEqual(changed!);
    expect(curatedCount(f.base, f.project)).toBeNull();
    expect(homeSnapshot(f.base, { hash: true })).toEqual(changed!);
  } finally { setReadCuratedAfterReadHook(undefined); writeFileSync(path, original); }
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe(generationCount(f.base, f.project));
}, 60000);

/**
 * The last two writes `captureLegacyMain` makes: the immutable archive, then the active marker that names it. An empty frontier is a
 * legitimate legacy main with no `log` segments, and it keeps the case about the marker rather than about imported rows.
 */
function publishLegacyMain(base: string, generation: string, commit: string): void {
  const archive = join(base, "generations", generation, "bridge-snapshots", commit);
  mkdirSync(join(archive, "log"), { recursive: true });
  writeFileSync(join(archive, "snapshot.json"), `${canonicalJSON({ schema: "agent-mem.legacy-snapshot/v1", generation, commit, segments: [] })}\n`, { mode: 0o600 });
  writeProfileJSON(join(base, "generations", generation, "bridge-snapshot.json"), { schema: "agent-mem.legacy-head/v1", generation, commit });
}

test("#1058: an active bridge snapshot advancing inside the count's closing walk omits its count", async () => {
  // A generation sync publishes `bridge-snapshots/<commit>/` and then the active marker, last. The proof reads that marker once; a later
  // publication moves no served segment, no journal and no selector, so only a re-read of the marker can see the frontier the catalog's
  // next refresh would import from.
  const f = await expiryHome((store, project) => { short1048(store, project, "#1058 counted over an advancing bridge snapshot", { expires: live1048() }); });
  const { profile } = await migrate({ memoryDir: f.base, generation: "c".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
  const generation = profile.generation!;
  const active = "a".repeat(40), next = "b".repeat(40);
  publishLegacyMain(f.base, generation, active);
  // A writable open records the frontier it captured, as every refresh does.
  const store = new MemoryStore({ memoryDir: f.base, deferPromotions: true });
  try { store.refresh(); } finally { store.close(); }
  const value = readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project)), catalog = generationCount(f.base, f.project);
  expect(value).toBe(catalog);
  expect(catalog).toBeGreaterThan(0);
  // The hook's publication is the change under test, so the reference snapshot is taken here, right after it, not before the walk starts.
  let changed: ReturnType<typeof homeSnapshot> | undefined;
  setReadCuratedAfterReadHook((file) => {
    if (file !== join(f.base, "generations", generation, indexFileName(false))) return;
    publishLegacyMain(f.base, generation, next);
    changed = homeSnapshot(f.base, { hash: true });
  });
  try {
    expect(countProjectCuratedNotes(f.base, f.project)).toBe("unavailable");
    expect(homeSnapshot(f.base, { hash: true })).toEqual(changed!);
    expect(curatedCount(f.base, f.project)).toBeNull();
    expect(homeSnapshot(f.base, { hash: true })).toEqual(changed!);
  } finally {
    setReadCuratedAfterReadHook(undefined);
    writeProfileJSON(join(f.base, "generations", generation, "bridge-snapshot.json"), { schema: "agent-mem.legacy-head/v1", generation, commit: active });
    rmSync(join(f.base, "generations", generation, "bridge-snapshots", next), { recursive: true, force: true });
  }
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe(generationCount(f.base, f.project));
}, 60000);

test("#1058: a budget that proves a shard's own segments but not its sealed inputs reads limited", async () => {
  // The walk charges each own segment twice, its complete length and its prefix hash, so `2 * own` bytes prove those logs. One byte short of
  // the sealed inputs' two reads leaves the legacy prefix out of budget, and no refresh can prove more than the caller allowed, so the count
  // reads `limited` rather than `unavailable`.
  const f = await shardHome((store, project) => {
    store.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", text: "#1058 counted on a budget short of its legacy proof", peer: "person", source: "person", about: [] });
  });
  const shard = resolveShardProfile(f.base, { project: f.project });
  const sealed = (JSON.parse(readFileSync(join(shard.dir, "migration-sources.json"), "utf8")) as { sources: { path: string }[] }).sources
    .map(input => join(shard.legacyHome!, input.path));
  expect(sealed.length > 0).toBe(true);
  const bytes = (files: string[]) => files.reduce((total, file) => total + lstatSync(file).size, 0);
  const own = ["log", "local"].flatMap(folder => {
    try { return readdirSync(join(shard.dir, folder)).filter(name => name.endsWith(".jsonl")).map(name => join(shard.dir, folder, name)); }
    catch { return []; }
  });
  // The catalog's figure is taken after each number, because its scan opens a curated store that can refresh a shard index; it therefore
  // sits outside the unchanged-home control that wraps each count.
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe(catalogFigure(f.base, f.project));
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project, 2 * bytes(own) + 2 * bytes(sealed) - 1))).toBe("limited");
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe(catalogFigure(f.base, f.project));
}, 60000);

test("#1058: a foreign shard profile publishing no input set omits its count", async () => {
  // A witness index is provable only against the input set its profile published. Without that hash the profile cannot even be resolved, as
  // `readProjectSnapshot` refuses a foreign profile missing one, so the count is unavailable rather than a number over an unpinned mask.
  const f = await shardHome((store, project) => {
    store.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", text: "#1058 counted for a foreign profile without an input set", peer: "person", source: "person", about: [] });
  }, true);
  const shard = resolveShardProfile(f.base, { project: f.project });
  expect(shard.foreignPruneFormat).toBe("agent-mem.public-prune-witness/v1");
  const profileFile = join(f.base, "profile.json"), shardsFile = join(f.base, "shards.json");
  const original = { profile: readFileSync(profileFile, "utf8"), shards: readFileSync(shardsFile, "utf8") };
  const { pruneInputSetHash: _published, ...unpublished } = JSON.parse(original.profile) as Record<string, unknown>;
  try {
    writeFileSync(profileFile, `${canonicalJSON(unpublished)}\n`, { mode: 0o600 });
    writeFileSync(shardsFile, `${canonicalJSON({ ...JSON.parse(original.shards), selectorRevision: hashJSON(unpublished) })}\n`);
    expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe("unavailable");
    expect(readUnchanged(f.base, () => curatedCount(f.base, f.project))).toBeNull();
  } finally { writeFileSync(profileFile, original.profile); writeFileSync(shardsFile, original.shards); }
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe(catalogFigure(f.base, f.project));
}, 60000);

/** #1063: pads `dirs` (round robin) until they hold `total` directory entries together. */
function pad1063(dirs: string[], total: number, tag: string): string[] {
  for (const dir of dirs) mkdirSync(dir, { recursive: true });
  const present = dirs.reduce((n, dir) => n + readdirSync(dir).length, 0), pads: string[] = [];
  for (let i = 0; i < total - present; i++) { const pad = join(dirs[i % dirs.length]!, `pad-${tag}-${i}.txt`); writeFileSync(pad, ""); pads.push(pad); }
  return pads;
}

test("#1063: a shard whose sealed legacy inputs pass the 4,096-entry ceiling reads bounded, a byte overrun alone still reads limited, and 4,096 count", async () => {
  const f = await shardHome((store, project) => {
    store.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", text: "#1063 counted under a legacy ceiling", peer: "person", source: "person", about: [] });
  });
  const shard = resolveShardProfile(f.base, { project: f.project });
  const legacyLog = join(shard.legacyHome!, "log");
  const present = readdirSync(legacyLog).length + (existsSync(join(shard.legacyHome!, "local")) ? readdirSync(join(shard.legacyHome!, "local")).length : 0);
  // A byte overrun of the same proof reads limited, never bounded: checked before the ceiling is reached.
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project, 1))).toBe("limited");
  const pads = Array.from({ length: 4097 - present }, (_, i) => join(legacyLog, `pad-1063-${i}.txt`));
  for (const pad of pads) writeFileSync(pad, "");
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe("bounded");
  // Over both, here the proof lists these folders before it reads a byte, so the ceiling is met first. Whichever limit the proof
  // meets first is the answer: with the pads in a folder it lists after a byte overrun, the same home would read limited.
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project, 1))).toBe("bounded");
  for (const pad of pads.slice(0, 1)) rmSync(pad);
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe(catalogFigure(f.base, f.project));
}, 60000);

test("#1063: the sealed legacy inputs' ceiling is reported only once the index opens: a missing index reads unavailable", async () => {
  const f = await shardHome((store, project) => {
    store.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", text: "#1063 legacy ceiling behind a missing index", peer: "person", source: "person", about: [] });
  });
  const shard = resolveShardProfile(f.base, { project: f.project });
  pad1063([join(shard.legacyHome!, "log")], 4097, "legacy-missing");
  const index = join(shard.dir, indexFileName(false)), saved = readFileSync(index);
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe("bounded");
  rmSync(index);
  try { expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe("unavailable"); }
  finally { writeFileSync(index, saved); }
}, 60000);

// Allocate the new inode while the old one still exists. Unlinking first lets Linux reuse the same stamp.
function replace1063(file: string, bytes: Buffer) {
  const next = file + ".next";
  writeFileSync(next, bytes, { flag: "wx" });
  renameSync(next, file);
}

test("#1063: legacy overflow still checks the selected source after closing the index", async () => {
  const f = await shardHome((store, project) => {
    store.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", text: "#1063 selection change in the legacy listing", peer: "person", source: "person", about: [] });
  });
  const shard = resolveShardProfile(f.base, { project: f.project });
  pad1063([join(shard.legacyHome!, "log")], 4097, "selection");
  const { compareProjectKeys } = await import("../src/memory/project-compare.ts");
  const bridge = await import("../src/memory/shard-bridge.ts"), original = bridge.readShardLegacySnapshot;
  const index = join(shard.dir, indexFileName(false)), marker = join(f.base, "shards.json");
  const log = join(shard.dir, "log"), segment = join(log, "concurrent.jsonl");
  const compare = () => compareProjectKeys(f.base, f.project, "other");
  for (const file of [index + "-wal", index + "-journal", index, marker, segment]) {
    const replace = file === index || file === marker, bytes = replace ? readFileSync(file) : Buffer.alloc(0);
    if (!replace) rmSync(file, { force: true });
    const was = stamp1063(file);
    let changed: ReturnType<typeof homeSnapshot> | undefined, closing = false;
    const spy = spyOn(bridge, "readShardLegacySnapshot").mockImplementation((...args: Parameters<typeof original>) => {
      replace1063(file, bytes);
      changed = homeSnapshot(f.base, { hash: true });
      return original(...args);
    });
    setReadCuratedFinalInventoryHook(path => { if (path === index) closing = true; });
    try {
      const result = compare();
      expect(changed).toBeDefined();
      expect(stamp1063(file)).not.toBe(was);
      expect(readFileSync(file)).toEqual(bytes);
      expect(homeSnapshot(f.base, { hash: true })).toEqual(changed!);
      expect(result.old.curated).toBe("unavailable");
      expect(result.next.commands).toHaveLength(1);
      expect(closing).toBe(true);
    } finally {
      spy.mockRestore();
      setReadCuratedFinalInventoryHook(undefined);
      if (!replace) rmSync(file, { force: true });
    }
  }
  const stable = readUnchanged(f.base, compare);
  expect(stable.old.curated).toBe("bounded");
  expect(stable.next.commands).toEqual([]);

  // A legacy ceiling is pending when the closing inventory of the shard itself crosses the ceiling.
  pad1063([log, join(shard.dir, "local")], 4096, "own");
  let changed: ReturnType<typeof homeSnapshot> | undefined;
  setReadCuratedFinalInventoryHook(() => {
    writeFileSync(segment, "");
    changed = homeSnapshot(f.base, { hash: true });
  });
  try {
    const result = countProjectCuratedNotes(f.base, f.project);
    expect(changed).toBeDefined();
    expect(homeSnapshot(f.base, { hash: true })).toEqual(changed!);
    expect(result).toBe("unavailable");
  } finally { setReadCuratedFinalInventoryHook(undefined); }
}, 60000);

test("#1063: a legacy byte limit still checks the journal at the closing walk", async () => {
  const f = await shardHome((store, project) => {
    store.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", text: "#1063 limited", peer: "person", source: "person", about: [] });
  });
  const count = () => countProjectCuratedNotes(f.base, f.project, 1);
  expect(readUnchanged(f.base, count)).toBe("limited");
  let changed: ReturnType<typeof homeSnapshot> | undefined;
  setReadCuratedFinalInventoryHook(file => {
    writeFileSync(file + "-journal", "");
    changed = homeSnapshot(f.base, { hash: true });
  });
  try {
    const result = count();
    expect(changed).toBeDefined();
    expect(homeSnapshot(f.base, { hash: true })).toEqual(changed!);
    expect(result).toBe("unavailable");
  } finally { setReadCuratedFinalInventoryHook(undefined); }
}, 60000);

test("#1063: 4,097 legacy checkpoints hit the row ceiling before listing any legacy folder", async () => {
  const f = await shardHome((store, project) => {
    store.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", text: "#1063 checkpoints", peer: "person", source: "person", about: [] });
  });
  const shard = resolveShardProfile(f.base, { project: f.project });
  const db = new Database(join(shard.dir, indexFileName(false)));
  try {
    const rows = () => (db.query("SELECT count(*) AS n FROM generation_segments WHERE source != 'generation'").get() as { n: number }).n;
    const insert = db.query("INSERT INTO generation_segments(source,path,offset,hash) VALUES ('legacy-local',?,0,?)");
    db.transaction(() => {
      for (let i = rows(); i < 4097; i++) insert.run("log/checkpoint-" + i + ".jsonl", "0".repeat(64));
    })();
    expect(rows()).toBe(4097);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally { db.close(); }
  const bridge = await import("../src/memory/shard-bridge.ts");
  const spy = spyOn(bridge, "readShardLegacySnapshot");
  try {
    expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe("bounded");
    expect(spy).not.toHaveBeenCalled();
  } finally { spy.mockRestore(); }
}, 60000);

test("#1063: a missing index with an entry added during the opening walk is unavailable until stable", async () => {
  const f = await expiryHome((store, project) => { short1048(store, project, "#1063 opening race", { expires: live1048() }); });
  const log = join(f.base, "log"), local = join(f.base, "local");
  pad1063([log, local], 4096, "opening");
  rmSync(join(f.base, indexFileName(false)));
  const count = () => countProjectCuratedNotes(f.base, f.project);
  expect(readUnchanged(f.base, count)).toBe("unavailable");
  let changed: ReturnType<typeof homeSnapshot> | undefined;
  setReadCuratedPreflightHook(() => {
    writeFileSync(join(local, "late.txt"), "");
    changed = homeSnapshot(f.base, { hash: true });
  });
  try {
    const result = count();
    expect(changed).toBeDefined();
    expect(readdirSync(log).length + readdirSync(local).length).toBe(4097);
    expect(homeSnapshot(f.base, { hash: true })).toEqual(changed!);
    expect(result).toBe("unavailable");
  } finally { setReadCuratedPreflightHook(undefined); }
  expect(readUnchanged(f.base, count)).toBe("bounded");
}, 60000);

/** #1063: the identity of a file as the count's stamps read it, or "absent". */
const stamp1063 = (path: string) => { const st = lstatSync(path, { bigint: true, throwIfNoEntry: false }); return st ? [st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":") : "absent"; };

test("#1063: an index or WAL changed during the opening walk withholds the count", async () => {
  const f = await expiryHome((store, project) => { short1048(store, project, "#1063 counted over an opening-walk change", { expires: live1048() }); });
  const index = join(f.base, indexFileName(false)), wal = `${index}-wal`;
  const cases = [
    { name: "index replaced", path: index, change: () => replace1063(index, readFileSync(index)), undo: () => {} },
    { name: "empty WAL created", path: wal, change: () => writeFileSync(wal, ""), undo: () => rmSync(wal, { force: true }) },
  ];
  for (const { name, path, change, undo } of cases) {
    for (const [read, expected] of [[() => countProjectCuratedNotes(f.base, f.project), "unavailable"], [() => curatedCount(f.base, f.project), null]] as const) {
      // Each read starts from the restored fixture, and the writer's effect is checked outside the reader, which swallows errors.
      undo();
      const was = stamp1063(path);
      let ran = false;
      setReadCuratedPreflightHook(() => { change(); ran = true; });
      let value: unknown;
      try { value = read(); } finally { setReadCuratedPreflightHook(undefined); }
      expect([name, ran, stamp1063(path) !== was]).toEqual([name, true, true]);
      expect([name, value]).toEqual([name, expected]);
      undo();
    }
  }
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe(1);
}, 60000);

test("#1063: an index, WAL or journal changed during the opening walk of a key past its own ceiling reads unavailable; a stable one reads bounded", async () => {
  const f = await shardHome((store, project) => {
    store.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", text: "#1063 own ceiling with an index change", peer: "person", source: "person", about: [] });
  });
  const shard = resolveShardProfile(f.base, { project: f.project });
  pad1063([join(shard.dir, "log")], 4097, "own-index");
  const index = join(shard.dir, indexFileName(false)), saved = readFileSync(index);
  const reset = () => { for (const s of ["-wal", "-journal"]) rmSync(`${index}${s}`, { force: true }); writeFileSync(index, saved); };
  const cases: [string, string, () => void, () => void][] = [
    ["index created", index, () => rmSync(index), () => writeFileSync(index, saved)],
    ["index replaced", index, () => {}, () => replace1063(index, saved)],
    ["empty WAL created", `${index}-wal`, () => {}, () => writeFileSync(`${index}-wal`, "")],
    ["journal created", `${index}-journal`, () => {}, () => writeFileSync(`${index}-journal`, "")],
  ];
  for (const [name, path, setup, change] of cases) {
    reset(); setup();
    const was = stamp1063(path);
    let ran = false;
    setReadCuratedPreflightHook(() => { change(); ran = true; });
    let value: unknown;
    try { value = countProjectCuratedNotes(f.base, f.project); } finally { setReadCuratedPreflightHook(undefined); }
    expect([name, ran, stamp1063(path) !== was, value]).toEqual([name, true, true, "unavailable"]);
  }
  // Stable states still permit bounded: missing, journaled and WAL-holding.
  for (const [name, spoil] of [["missing", () => rmSync(index)], ["journaled", () => writeFileSync(`${index}-journal`, "")], ["WAL-holding", () => writeFileSync(`${index}-wal`, "x".repeat(4096))]] as const) {
    reset(); spoil();
    expect([name, readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))]).toEqual([name, "bounded"]);
  }
  reset();
}, 60000);

test("#1063: a legacy input that moves as the proof meets its ceiling reads unavailable, not bounded", async () => {
  const f = await shardHome((store, project) => {
    store.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", text: "#1063 legacy input moving at the ceiling", peer: "person", source: "person", about: [] });
  });
  const shard = resolveShardProfile(f.base, { project: f.project });
  const log = join(shard.legacyHome!, "log");
  pad1063([log], 4096, "moving");
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe(catalogFigure(f.base, f.project));
  const bridge = await import("../src/memory/shard-bridge.ts"), original = bridge.readShardLegacySnapshot;
  const was = stamp1063(log);
  let ran = false;
  // The 4,097th entry lands after the proof pinned the folder and before it lists it, as a publication during the read would.
  const spy = spyOn(bridge, "readShardLegacySnapshot").mockImplementation((...args: Parameters<typeof original>) => {
    writeFileSync(join(log, "pad-moving-late.txt"), ""); ran = true;
    return original(...args);
  });
  try { expect(countProjectCuratedNotes(f.base, f.project)).toBe("unavailable"); }
  finally { spy.mockRestore(); }
  expect(ran).toBe(true); expect(stamp1063(log)).not.toBe(was);
  // Once the folder holds still past the ceiling, the answer is bounded.
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe("bounded");
}, 60000);

test("#1063: an archive published past the ceiling between the marker's pin and its read reads unavailable, not bounded", async () => {
  const f = await expiryHome((store, project) => { short1048(store, project, "#1063 counted over an archive published at the ceiling", { expires: live1048() }); });
  const { profile } = await migrate({ memoryDir: f.base, generation: "d".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
  const generation = profile.generation!, active = "a".repeat(40);
  publishLegacyMain(f.base, generation, active);
  const store = new MemoryStore({ memoryDir: f.base, deferPromotions: true });
  try { store.refresh(); } finally { store.close(); }
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe(generationCount(f.base, f.project));
  const marker = join(f.base, "generations", generation, "bridge-snapshot.json");
  // The next archive lists `segments` entries; the marker moves to it last, as a generation sync publishes.
  const publish = (commit: string, segments: number) => {
    const archive = join(f.base, "generations", generation, "bridge-snapshots", commit);
    mkdirSync(join(archive, "log"), { recursive: true });
    const list = Array.from({ length: segments }, (_, i) => ({ path: `log/${String(i).padStart(16, "0")}.jsonl`, offset: 0, hash: "0".repeat(64), tailBytes: 0 }));
    writeFileSync(join(archive, "snapshot.json"), `${canonicalJSON({ schema: "agent-mem.legacy-snapshot/v1", generation, commit, segments: list })}\n`, { mode: 0o600 });
    writeProfileJSON(marker, { schema: "agent-mem.legacy-head/v1", generation, commit });
  };
  const bridge = await import("../src/memory/bridge.ts"), original = bridge.legacyHead;
  for (const [segments, commit] of [[4096, "b".repeat(40)], [4097, "c".repeat(40)]] as const) {
    const was = stamp1063(marker);
    let ran = false;
    const spy = spyOn(bridge, "legacyHead").mockImplementation((...args: Parameters<typeof original>) => {
      if (!ran) { publish(commit, segments); ran = true; }
      return original(...args);
    });
    let value: unknown;
    try { value = countProjectCuratedNotes(f.base, f.project); } finally { spy.mockRestore(); }
    expect([segments, ran, stamp1063(marker) !== was, value]).toEqual([segments, true, true, "unavailable"]);
    writeProfileJSON(marker, { schema: "agent-mem.legacy-head/v1", generation, commit: active });
    rmSync(join(f.base, "generations", generation, "bridge-snapshots", commit), { recursive: true, force: true });
  }
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe(generationCount(f.base, f.project));
}, 60000);

test("#1067: an entry that lands before the closing walk crosses the ceiling and the count reads unavailable", async () => {
  const f = await fixture(false);
  const log = join(f.base, "log"), local = join(f.base, "local");
  pad1063([log, local], 4096, "closing-1067");
  const count = () => countProjectCuratedNotes(f.base, f.project);
  const value = readUnchanged(f.base, count);
  expect(typeof value).toBe("number");
  // The 4,097th entry lands after the count's own read and before its closing inventory walk, as a writer's append would. The
  // opening walk proved the store under the ceiling, so this is a changed inventory, not the ceiling that bounded answer names.
  const index = join(f.base, indexFileName(false)), pad = join(log, "pad-closing-1067-late.txt");
  let changed: ReturnType<typeof homeSnapshot> | undefined;
  setReadCuratedFinalInventoryHook(file => {
    if (file !== index) return;
    writeFileSync(pad, "");
    changed = homeSnapshot(f.base, { hash: true });
  });
  try {
    expect(count()).toBe("unavailable");
    expect(changed).toBeDefined();
    expect(homeSnapshot(f.base, { hash: true })).toEqual(changed!);
    // The same store is over its ceiling from the opening walk on, which reads bounded and so omits the count.
    expect(curatedCount(f.base, f.project)).toBeNull();
    expect(homeSnapshot(f.base, { hash: true })).toEqual(changed!);
  } finally {
    setReadCuratedFinalInventoryHook(undefined);
    rmSync(pad, { force: true });
  }
  expect(readUnchanged(f.base, count)).toBe(value);
}, 60000);

test("#1067: a store past the ceiling when the read starts keeps reading bounded, the opening arm unchanged", async () => {
  const f = await fixture(false);
  pad1063([join(f.base, "log"), join(f.base, "local")], 4097, "opening-1067");
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe("bounded");
  expect(readUnchanged(f.base, () => curatedCount(f.base, f.project))).toBeNull();
}, 60000);

/**
 * #1069: the count answers from one bounded read of the imported legacy checkpoints. Eight thousand rows are recorded so an
 * unbounded read is twice the 4,096-row ceiling: the count reads bounded either way, so the case pins what that answer cost,
 * the rows the reader's own selects handed back, never a duration.
 */
test("#1069: the count loads the legacy checkpoints once, 4,097 rows and no more", async () => {
  const f = await shardHome((store, project) => {
    store.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", text: "#1069 checkpoints", peer: "person", source: "person", about: [] });
  });
  const shard = resolveShardProfile(f.base, { project: f.project });
  const db = new Database(join(shard.dir, indexFileName(false)));
  try {
    const insert = db.query("INSERT INTO generation_segments(source,path,offset,hash) VALUES ('legacy-local',?,0,?)");
    db.transaction(() => {
      const recorded = (db.query("SELECT count(*) AS n FROM generation_segments WHERE source != 'generation'").get() as { n: number }).n;
      for (let i = recorded; i < 8192; i++) insert.run("log/checkpoint-" + i + ".jsonl", "0".repeat(64));
    })();
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally { db.close(); }
  // Count what the reader's imported-checkpoint selects return, so a check that loads the whole table and a proof re-reading the
  // ceiling cannot pass for the one bounded read. Only those selects are wrapped; every other statement is handed back untouched.
  const realQuery = Database.prototype.query;
  let loaded = 0, selects = 0;
  const spy = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string, ...params: unknown[]) {
    const statement = (realQuery as (this: Database, ...args: unknown[]) => { all: (...args: unknown[]) => unknown[] }).call(this, sql, ...params);
    if (sql.startsWith("SELECT source") && /FROM generation_segments/.test(sql)) {
      const all = statement.all;
      statement.all = (...args: unknown[]) => { const rows = all.call(statement, ...args); loaded += rows.length; selects++; return rows; };
    }
    return statement;
  } as unknown as typeof realQuery);
  try {
    expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe("bounded");
  } finally { spy.mockRestore(); }
  expect(loaded).toBe(4097);
  expect(selects).toBe(1);
}, 60000);

/**
 * #1069 review: the ceiling answers before the sealed inputs. An input `migration-sources.json` names and the index records no
 * checkpoint for fails `indexFresh`'s sealed loop, so under the ceiling the count reads unavailable. Past 4,096 imported checkpoints
 * a rebuild cannot lift the bound, so the count names the ceiling (`bounded`) and the uncovered input no longer omits it.
 */
test("#1069: a sealed input the index records no checkpoint for past the ceiling reads bounded, not unavailable", async () => {
  const f = await shardHome((store, project) => {
    store.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", text: "#1069 uncovered input over the checkpoint ceiling", peer: "person", source: "person", about: [] });
  });
  const shard = resolveShardProfile(f.base, { project: f.project });
  const sealed = JSON.parse(readFileSync(join(shard.dir, "migration-sources.json"), "utf8")) as { sources: { source: string; path: string }[] };
  const input = sealed.sources[0]!;
  const db = new Database(join(shard.dir, indexFileName(false)));
  try {
    db.query("DELETE FROM generation_segments WHERE source = ? AND path = ?").run(input.source, input.path);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally { db.close(); }
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe("unavailable");
  const padded = new Database(join(shard.dir, indexFileName(false)));
  try {
    padded.transaction(() => {
      const insert = padded.query("INSERT INTO generation_segments(source,path,offset,hash) VALUES ('legacy-local',?,0,?)");
      const recorded = (padded.query("SELECT count(*) AS n FROM generation_segments WHERE source != 'generation'").get() as { n: number }).n;
      for (let i = recorded; i < 8192; i++) insert.run("log/ceiling-" + i + ".jsonl", "0".repeat(64));
    })();
    padded.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally { padded.close(); }
  // The full window leaves the sealed loop out and the row ceiling answers, with no advice a rebuild could not already meet.
  expect(readUnchanged(f.base, () => countProjectCuratedNotes(f.base, f.project))).toBe("bounded");
}, 60000);
