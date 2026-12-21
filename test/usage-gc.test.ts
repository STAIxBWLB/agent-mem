import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { CAPTURE_EVICT_BATCH_ROWS, CAPTURE_EVICT_MAX_BATCHES, CaptureStore, captureShardStats, writeCaptureConfig } from "../src/memory/capture.ts";
import { appendLifecycle } from "../src/memory/lifecycle.ts";
import { readCatalog, rebuildCatalog, scanCatalog } from "../src/memory/catalog.ts";
import { ensureShardDescriptor, shardDir, shardMachineDir } from "../src/memory/shard.ts";
import { machineId } from "../src/memory/store.ts";
import { formatsPath } from "../src/memory/formats.ts";
import { indexFileName } from "../src/memory/index-file.ts";
import { PURGE_INTENT_FILE } from "../src/memory/purge-intent.ts";
import { collectRetiredIndexes, planRetiredIndexes, retiredIndexEligible } from "../src/memory/retired-indexes.ts";
import { gcText } from "../src/memory/gc-text.ts";
import { planGc, runGc } from "../src/memory/gc.ts";
import { writeToolRetentionFile } from "../src/memory/capture-windows.ts";
import { usageReport, usageText } from "../src/memory/usage.ts";
import { WorkListStore } from "../src/memory/work-lists.ts";
import { runCli } from "../src/cli.ts";

// #15 T5 / D3: `amem usage` and `amem gc`. gc applies each shard's own retention and cap through the capture store's bounded evict(); it never opens a
// curated store or a work list, so those can neither be evicted nor rewritten (AC5 of #13, D7 of #15).
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const DAY = 24 * 3600_000, NOW = Date.parse("2026-10-23T00:00:00.000Z");
function home(): { dir: string; base: string } {
  const dir = mkdtempSync(join(tmpdir(), "amem-gc-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, base: join(dir, "memory") };
}
function fill(dir: string, project: string, rows: { daysAgo: number; excerpt?: string }[], config?: { capMb?: number; retentionDays?: number }): void {
  writeToolRetentionFile(join(dir, "memory", "capture-config.json"), 100_000); // #1104: appends keep every row; gc applies the windows under test
  const store = new CaptureStore({ home: dir, project, now: () => NOW, retentionDays: 100_000, capMb: 100_000 });
  for (const [i, r] of rows.entries()) store.append({ project, agent: "kimi", event: "PostToolUse", excerpt: r.excerpt ?? `row ${i} ${"x".repeat(200)}`, at: new Date(NOW - r.daysAgo * DAY).toISOString() });
  const machineDir = store.dir; store.close();
  if (config) writeCaptureConfig(machineDir, config);
  // These fixtures test one window per shard (#1104 AC2: an explicit single window keeps every row class on it).
  if (config?.retentionDays !== undefined) writeToolRetentionFile(join(machineDir, "config.json"), config.retentionDays);
}
const machineDirOf = (base: string, key: string) => shardMachineDir(base, key, machineId(base).id);
const rowsOf = (base: string, key: string) => captureShardStats(machineDirOf(base, key)).rows;

test("planGc reports each shard's expired rows and over-cap bytes without writing anything", () => {
  const { dir, base } = home();
  fill(dir, "github.com/o/a", [{ daysAgo: 1 }, { daysAgo: 5 }, { daysAgo: 40 }, { daysAgo: 60 }], { retentionDays: 30 });
  fill(dir, "github.com/o/b", [{ daysAgo: 1 }, { daysAgo: 2 }], { retentionDays: 30 });
  const before = rowsOf(base, "github.com/o/a");
  const plan = planGc(base, { now: () => NOW });
  expect(plan.map(p => [p.key, p.expiredRows, p.overCap])).toEqual([["github.com/o/a", 2, false], ["github.com/o/b", 0, false]]);
  expect(rowsOf(base, "github.com/o/a")).toBe(before);
});

test("runGc evicts expired rows in every shard by that shard's own retention, and a shard with nothing to do is left alone", () => {
  const { dir, base } = home();
  fill(dir, "github.com/o/a", [{ daysAgo: 1 }, { daysAgo: 40 }, { daysAgo: 60 }], { retentionDays: 30 });
  fill(dir, "github.com/o/b", [{ daysAgo: 40 }, { daysAgo: 60 }], { retentionDays: 90 });   // its own, longer window
  const result = runGc(base, { now: () => NOW });
  expect(rowsOf(base, "github.com/o/a")).toBe(1);
  expect(rowsOf(base, "github.com/o/b")).toBe(2);
  expect(result.shards.find(s => s.key === "github.com/o/a")).toMatchObject({ expired: 2, trimmed: 0, remainingOverCap: false });
  expect(result.shards.find(s => s.key === "github.com/o/b")).toMatchObject({ expired: 0 });
});

test("a cap shrink trims oldest rows first, in bounded batches, and the report says when a shard is still over its cap", () => {
  const { dir, base } = home();
  // 6000 rows of about 1.5 KB (9 MB), ordered oldest first, against a 1 MB cap: more than one evict() window (4 batches of 256 rows) must remove.
  const rows = Array.from({ length: 6000 }, (_, i) => ({ daysAgo: 6000 - i, excerpt: `row ${i} ${"y".repeat(1500)}` }));
  fill(dir, "github.com/o/big", rows, { capMb: 1 });
  expect(captureShardStats(machineDirOf(base, "github.com/o/big")).bytes).toBeGreaterThan(8_000_000);
  const rowsBefore = rowsOf(base, "github.com/o/big");
  const first = runGc(base, { now: () => NOW, maxBatchesPerShard: 1 });
  const row = first.shards[0]!;
  expect(row.batches).toBe(1);
  // One evict() call has a 25 ms wall window, and it spends it on expired rows (the fill leaves the default 90-day retention) before it trims for the cap.
  // A slow runner can therefore trim nothing in one call (Ubuntu CI did), so one call proves only the bounds: whole batches, never the whole shard.
  expect(row.trimmed % CAPTURE_EVICT_BATCH_ROWS).toBe(0);
  expect(row.trimmed).toBeLessThan(6000);
  expect(row.remainingOverCap).toBe(true);                             // 9 MB against a 1 MB cap cannot be finished in one window
  // Progress is rows removed by expiry or trim together, and repeated calls keep making it (bounded by rows left, not by a call count).
  let spins = 0;
  while (rowsOf(base, "github.com/o/big") === rowsBefore && spins++ < 2000) runGc(base, { now: () => NOW, maxBatchesPerShard: 1 });
  expect(rowsOf(base, "github.com/o/big")).toBeLessThan(rowsBefore);
  // the oldest went first: the newest row is still there
  const store = new CaptureStore({ home: dir, project: "github.com/o/big", lifecycle: "ignore" });
  cleanup.push(() => store.close());
  expect(store.rows({ limit: 9000 }).at(-1)!.excerpt.startsWith("row 5999 ")).toBe(true);
  expect(store.rows({ limit: 9000 })[0]!.excerpt.startsWith("row 0 ")).toBe(false);
  // repeated runs converge under the cap, and the last one reports it. Each evict() window is also bounded by 25 ms of wall time, so a loaded machine trims
  // fewer rows per call: the loop is bounded by progress (rows left), never by a fixed number of calls that speed could exhaust.
  let last = row, guard = 0, rowsLeft = rowsOf(base, "github.com/o/big");
  while (last.remainingOverCap && guard++ < 2000) {
    last = runGc(base, { now: () => NOW, maxBatchesPerShard: 1 }).shards[0]!;
    const now = rowsOf(base, "github.com/o/big");
    if (last.remainingOverCap) expect(now).toBeLessThan(rowsLeft);        // every call that leaves the shard over its cap still removed something
    rowsLeft = now;
  }
  expect(last.remainingOverCap).toBe(false);
  expect(captureShardStats(machineDirOf(base, "github.com/o/big")).bytes).toBeLessThanOrEqual(1024 * 1024);
});

test("gc never touches curated logs or work lists: their files are byte-identical before and after", async () => {
  const { dir, base } = home();
  fill(dir, "github.com/o/a", [{ daysAgo: 400 }, { daysAgo: 300 }, { daysAgo: 1 }], { retentionDays: 30 });
  const work = new WorkListStore({ base, project: "github.com/o/a", policy: () => true, now: () => NOW });
  await work.write("checklist", { title: "keep me", state: "open" }); work.close();
  // a curated-looking file in the shard, as a split home would have
  const logDir = join(shardDir(base, "github.com/o/a"), "log"); mkdirSync(logDir, { recursive: true });
  writeFileSync(join(logDir, "m1.jsonl"), '{"schema":"agent-hub.memory/v1","kind":"decision","text":"keep"}\n');
  const snapshot = () => Object.fromEntries([...walk(join(shardDir(base, "github.com/o/a")))].filter(([p]) => !p.includes("/machine/")));
  const before = snapshot();
  runGc(base, { now: () => NOW });
  expect(snapshot()).toEqual(before);
  expect(Object.keys(before).some(p => p.includes("/work/"))).toBe(true);
  expect(Object.keys(before).some(p => p.endsWith("/log/m1.jsonl"))).toBe(true);
});
function* walk(root: string): Generator<[string, string]> {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else yield [path, `${statSync(path).size}:${readFileSync(path).toString("base64")}`];
  }
}

test("gc leaves other shards' rows and bytes alone when only one is over its bound, and it reaches an archived shard (cold shards shrink too)", () => {
  const { dir, base } = home();
  fill(dir, "github.com/o/a", [{ daysAgo: 100 }, { daysAgo: 1 }], { retentionDays: 30 });
  fill(dir, "github.com/o/b", [{ daysAgo: 100 }, { daysAgo: 1 }], { retentionDays: 365 });
  appendLifecycle(base, { op: "archive", key: "github.com/o/a", actor: "person", machine: "m1" });
  const result = runGc(base, { now: () => NOW });
  expect(rowsOf(base, "github.com/o/a")).toBe(1);   // archived but still bounded by its retention
  expect(rowsOf(base, "github.com/o/b")).toBe(2);
  expect(result.shards.map(s => s.key)).toEqual(["github.com/o/a", "github.com/o/b"]);
});

test("a forgotten project is skipped by gc and listed as skipped, never opened", () => {
  const { dir, base } = home();
  fill(dir, "github.com/o/a", [{ daysAgo: 100 }], { retentionDays: 30 });
  appendLifecycle(base, { op: "forget", key: "github.com/o/a", actor: "person", machine: "m1" });
  const result = runGc(base, { now: () => NOW });
  expect(result.shards).toEqual([]);
  expect(result.skipped).toEqual([{ key: "github.com/o/a", reason: "forgotten" }]);
  expect(rowsOf(base, "github.com/o/a")).toBe(1);
});

test("--dry-run style: runGc with dryRun writes nothing and returns the plan's numbers", () => {
  const { dir, base } = home();
  fill(dir, "github.com/o/a", [{ daysAgo: 100 }, { daysAgo: 1 }], { retentionDays: 30 });
  const result = runGc(base, { now: () => NOW, dryRun: true });
  expect(result.dryRun).toBe(true);
  expect(result.shards[0]).toMatchObject({ expired: 1, trimmed: 0 });
  expect(rowsOf(base, "github.com/o/a")).toBe(2);
});

test("an unreadable or locked shard is reported as skipped and never stops the other shards", () => {
  const { dir, base } = home();
  fill(dir, "github.com/o/a", [{ daysAgo: 100 }], { retentionDays: 30 });
  fill(dir, "github.com/o/b", [{ daysAgo: 100 }], { retentionDays: 30 });
  writeFileSync(join(machineDirOf(base, "github.com/o/a"), "capture.db"), "not a database");
  const result = runGc(base, { now: () => NOW });
  expect(result.skipped.map(s => s.key)).toEqual(["github.com/o/a"]);
  expect(result.skipped[0]!.reason).toMatch(/unreadable|locked/);
  expect(rowsOf(base, "github.com/o/b")).toBe(0);
});

test("usageReport totals the shards, ranks the largest, and is honest about an unavailable curated count", () => {
  const { dir, base } = home();
  fill(dir, "github.com/o/small", [{ daysAgo: 1 }]);
  fill(dir, "github.com/o/large", Array.from({ length: 50 }, (_, i) => ({ daysAgo: i })));
  fill(dir, "github.com/o/medium", Array.from({ length: 10 }, (_, i) => ({ daysAgo: i })));
  const report = usageReport(base, { limit: 2 });
  expect(report.totals).toMatchObject({ shards: 3, captureRows: 61 });
  expect(report.totals.captureBytes).toBeGreaterThan(0);
  expect(report.totals.diskBytes).toBeGreaterThanOrEqual(report.totals.captureBytes);
  expect(report.largest.map(p => p.key)).toEqual(["github.com/o/large", "github.com/o/medium"]);
  expect(report.projects).toHaveLength(3);
  expect(report.curatedSplit).toBe(false);
  expect(report.totals.curatedEntries).toBeNull();            // an unsplit home has no per-project curated count: unavailable, never 0
  expect(usageText(report)).toContain("home not split into shards");
});

test("the catalog carries each project's state, lists archived ones, and leaves forgotten ones out of the default listing and usage totals", () => {
  const { dir, base } = home();
  fill(dir, "github.com/o/a", [{ daysAgo: 1 }]); fill(dir, "github.com/o/b", [{ daysAgo: 1 }]); fill(dir, "github.com/o/c", [{ daysAgo: 1 }]);
  appendLifecycle(base, { op: "archive", key: "github.com/o/b", actor: "person", machine: "m1" });
  appendLifecycle(base, { op: "forget", key: "github.com/o/c", actor: "person", machine: "m1" });
  const all = scanCatalog(base);
  expect(all.map(p => [p.key, p.state])).toEqual([["github.com/o/a", "active"], ["github.com/o/b", "archived"], ["github.com/o/c", "forgotten"]]);
  expect(usageReport(base).projects.map(p => p.key)).toEqual(["github.com/o/a", "github.com/o/b"]);
  expect(usageReport(base, { includeForgotten: true }).projects.map(p => p.key)).toEqual(["github.com/o/a", "github.com/o/b", "github.com/o/c"]);
  // catalog.db stays derived: deleting it and rebuilding reproduces the same rows, state included (#15 AC5)
  const built = rebuildCatalog({ home: dir });
  expect(readCatalog({ home: dir })).toEqual(built);
  rmSync(join(base, "catalog.db"));
  expect(rebuildCatalog({ home: dir })).toEqual(built);
  expect(existsSync(join(base, "catalog.db"))).toBe(true);
});

test("a catalog.db from before the state column is rebuilt, never read as all-active", () => {
  const { dir, base } = home();
  fill(dir, "github.com/o/a", [{ daysAgo: 1 }]);
  appendLifecycle(base, { op: "archive", key: "github.com/o/a", actor: "person", machine: "m1" });
  rebuildCatalog({ home: dir });
  const { Database } = require("bun:sqlite");
  const db = new Database(join(base, "catalog.db")); db.run("ALTER TABLE projects DROP COLUMN state"); db.close();
  expect(readCatalog({ home: dir }).map(p => p.state)).toEqual(["archived"]);
});

test("readCatalog reports the live lifecycle state: an op after the catalog was built shows without a rebuild", () => {
  const { dir, base } = home();
  fill(dir, "github.com/o/a", [{ daysAgo: 1 }]);
  rebuildCatalog({ home: dir });
  expect(readCatalog({ home: dir }).find(p => p.key === "github.com/o/a")!.state).toBe("active");
  appendLifecycle(base, { op: "archive", key: "github.com/o/a", actor: "person", machine: "m1" });
  expect(readCatalog({ home: dir }).find(p => p.key === "github.com/o/a")!.state).toBe("archived");   // the cached row said active
  appendLifecycle(base, { op: "forget", key: "github.com/o/a", actor: "person", machine: "m1" });
  expect(readCatalog({ home: dir }).find(p => p.key === "github.com/o/a")!.state).toBe("forgotten");
});

function floor(base: string, minReader: string): void {
  writeFileSync(formatsPath(base), JSON.stringify([{ surface: "curated", minReader, since: "2026-12-01" }]));
}

test("gc previews retired derived indexes by filename and bytes and removes only eligible families on confirm", () => {
  const { base } = home(), key = "github.com/fixture/project";
  ensureShardDescriptor(base, key);
  const shard = shardDir(base, key);
  floor(base, "0.30.0");
  const retired = [join(base, indexFileName(false, 3)), join(shard, indexFileName(true, 3)),
    join(shard, indexFileName(false, 4)), join(shard, indexFileName(true, 4) + "-wal"),
    join(shard, indexFileName(true, 4) + "-shm"), join(shard, indexFileName(true, 4) + "-journal")];
  const kept = [join(base, "search.db"), join(base, indexFileName(true, 5)), join(shard, indexFileName(false)),
    join(shard, indexFileName(false, 7)), join(base, "sync.lock"), join(base, "machine.json")];
  for (const path of [...retired, ...kept]) writeFileSync(path, "fixture");
  const log = join(shard, "log"); mkdirSync(log); writeFileSync(join(log, "entry.jsonl"), "unchanged");
  const snapshot = () => [...walk(base)].sort().map(([path, bytes]) => [path, bytes, lstatSync(path, { bigint: true }).mtimeNs]);
  const before = snapshot();
  const gc = runGc(base, { dryRun: true, retiredIndexes: true });
  const paths = retired.map(path => relative(base, path)).sort();
  expect(gc.retiredIndexes?.paths.slice().sort()).toEqual(paths);
  expect(gc.retiredIndexes?.bytes).toBe(42);
  expect(gcText(gc)).toContain("42 bytes");
  expect(usageReport(base).retiredIndexes).toMatchObject({ files: 6, bytes: 42, notices: [] });
  expect(usageText(usageReport(base))).toContain("amem gc");
  expect(snapshot()).toEqual(before);
  expect(runGc(base, { retiredIndexes: true }).retiredIndexes?.paths.slice().sort()).toEqual(paths);
  expect(retired.some(existsSync)).toBe(false);
  for (const path of kept) expect(readFileSync(path, "utf8")).toBe("fixture");
  expect(readFileSync(join(log, "entry.jsonl"), "utf8")).toBe("unchanged");
  expect(JSON.parse(readFileSync(formatsPath(base), "utf8"))[0].minReader).toBe("0.30.0");
  floor(base, "0.42.0");
  expect(runGc(base, { retiredIndexes: true }).retiredIndexes?.paths.sort()).toEqual([indexFileName(true, 5), "search.db"].sort());
});

test("index cleanup refuses an unproved floor, pending purge, changed files or unexpected sidecars", () => {
  const { base } = home();
  mkdirSync(base);
  const name = indexFileName(false, 3), retired = join(base, name);
  writeFileSync(retired, "index");
  expect(runGc(base, { retiredIndexes: true }).retiredIndexes?.notices[0]?.cause).toBe("missing-floor");
  writeFileSync(formatsPath(base), "invalid");
  expect(runGc(base, { retiredIndexes: true }).retiredIndexes?.notices[0]?.cause).toBe("unproved-floor");
  floor(base, "999.0.0");
  expect(runGc(base, { retiredIndexes: true }).retiredIndexes?.notices[0]?.cause).toBe("unproved-floor");
  floor(base, "0.30.0");
  const plan = planRetiredIndexes(base);
  const barrier = join(base, PURGE_INTENT_FILE);
  writeFileSync(barrier, "{}");
  expect(collectRetiredIndexes(plan, true).notices[0]?.cause).toBe("pending-purge");
  rmSync(barrier);
  const sidecar = retired + "-other"; writeFileSync(sidecar, "unsupported");
  expect(runGc(base, { retiredIndexes: true }).retiredIndexes?.notices[0]?.cause).toBe("unexpected-sidecar");
  expect(existsSync(sidecar)).toBe(true);
  rmSync(sidecar);
  writeFileSync(retired, "changed");
  expect(collectRetiredIndexes(plan, true).notices[0]?.cause).toBe("changed-or-unreadable");
  expect(readFileSync(retired, "utf8")).toBe("changed");
  rmSync(retired);
  const current = join(base, indexFileName(false)); writeFileSync(current, "current");
  symlinkSync(current, retired);
  expect(runGc(base, { retiredIndexes: true }).retiredIndexes?.notices[0]?.cause).toBe("path-unavailable");
  expect(lstatSync(retired).isSymbolicLink()).toBe(true);
  expect(readFileSync(current, "utf8")).toBe("current");
});


test("the N-1 guard keeps files retired in the current minor even after a format floor raise", () => {
  expect(retiredIndexEligible("0.42.0", { floor: "0.42.3", currentMinor: "0.42.0" })).toBe(false);
  expect(retiredIndexEligible("0.42.0", { floor: "0.41.9", currentMinor: "0.43.0" })).toBe(false);
  expect(retiredIndexEligible("0.42.0", { floor: "0.42.0", currentMinor: "0.43.0" })).toBe(true);
});

test("CLI gc previews by default, usage and doctor tally bytes, and --confirm reclaims the index", async () => {
  const { dir, base } = home();
  mkdirSync(base);
  floor(base, "0.30.0");
  const name = indexFileName(false, 3), path = join(base, name);
  writeFileSync(path, "retired cache");
  const old = process.env.AMEM_HOME;
  process.env.AMEM_HOME = base;
  const cli = (args: string[]) => runCli(args, { cwd: dir, env: {}, stdinTTY: false });
  try {
    expect(JSON.parse(await cli(["gc", "--json"])).retiredIndexes).toMatchObject({ paths: [name], bytes: 13 });
    expect(existsSync(path)).toBe(true);
    expect(JSON.parse(await cli(["usage", "--json"])).retiredIndexes).toMatchObject({ files: 1, bytes: 13 });
    expect(JSON.parse(await cli(["doctor", "--json"])).sections.retiredIndexes).toMatchObject({ files: 1, bytes: 13 });
    expect(await cli(["doctor"])).toContain("13 bytes");
    expect(JSON.parse(await cli(["gc", "--confirm", "--json"])).retiredIndexes).toMatchObject({ paths: [name], bytes: 13 });
    expect(existsSync(path)).toBe(false);
  } finally {
    if (old === undefined) delete process.env.AMEM_HOME;
    else process.env.AMEM_HOME = old;
  }
});
