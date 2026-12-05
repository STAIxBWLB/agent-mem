import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureStore } from "../src/memory/capture.ts";
import { retireEmptyShards } from "../src/memory/empty-shards.ts";
import { FORMATS_FILE } from "../src/memory/formats.ts";
import { PURGE_INTENT_FILE, PURGE_PENDING } from "../src/memory/purge-intent.ts";
import { processSignature, realPath } from "../src/memory/platform.ts";
import { shardDir, shardKeyHash } from "../src/memory/shard.ts";

// #778: retirement runs against a temporary memory home only.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const DAY = 86400_000;
function home() { const root = realPath(mkdtempSync(join(tmpdir(), "amem-empty-shards-"))); roots.push(root); return join(root, "memory"); }
function shard(base: string, key: string, rows = 0): string {
  const capture = new CaptureStore({ memoryDir: base, project: key });
  try { for (let i = 0; i < rows; i++) capture.append({ project: key, agent: "codex", event: "message", excerpt: `public ${i}`, paths: [] }); } finally { capture.close(); }
  return shardDir(base, key);
}
function age(dir: string, ms: number) {
  const when = new Date(Date.now() - ms);
  const visit = (path: string) => { for (const entry of readdirSync(path, { withFileTypes: true })) { const full = join(path, entry.name); if (entry.isDirectory()) visit(full); utimesSync(full, when, when); } utimesSync(path, when, when); };
  visit(dir);
}

test("#778: preview changes nothing; --confirm removes only empty idle local-key shards", () => {
  const base = home();
  const empty = shard(base, "launch@0000aaaa"), full = shard(base, "work@0000bbbb", 1), recent = shard(base, "fresh@0000cccc"), named = shard(base, "repo-github.com/o/r");
  const curated = shard(base, "notes@0000dddd"); writeFileSync(join(curated, "curated.jsonl"), "");
  const spooled = shard(base, "spool@0000eeee"); const machine = readdirSync(join(spooled, "machine"))[0]!; mkdirSync(join(spooled, "machine", machine, "spool"), { recursive: true }); writeFileSync(join(spooled, "machine", machine, "spool", "spool-1.jsonl"), "{}\n");
  for (const dir of [empty, full, named, curated, spooled]) age(dir, 2 * DAY);
  const preview = retireEmptyShards(base);
  expect(preview.dryRun).toBe(true);
  expect(preview.candidates.map(row => row.hash)).toEqual([shardKeyHash("launch@0000aaaa")]);
  expect(preview.skipped).toEqual([{ hash: shardKeyHash("spool@0000eeee"), reason: "pending spool" }]);
  expect(JSON.stringify(preview)).not.toContain("launch@");
  for (const dir of [empty, full, recent, named, curated, spooled]) expect(existsSync(dir)).toBe(true);
  const applied = retireEmptyShards(base, { confirm: true });
  expect(applied.retired.map(row => row.hash)).toEqual([shardKeyHash("launch@0000aaaa")]);
  expect(applied.removed).toEqual([]);
  expect(existsSync(empty)).toBe(false);
  for (const dir of [full, recent, named, curated, spooled]) expect(existsSync(dir)).toBe(true);
  expect(readdirSync(join(base, "projects")).every(name => /^[0-9a-f]{16}$/.test(name))).toBe(true);
  // Within the grace period the tombstone stays; past it, a still-empty tombstone is deleted.
  expect(retireEmptyShards(base, { confirm: true }).removed).toEqual([]);
  const later = retireEmptyShards(base, { confirm: true, now: () => Date.now() + 11 * 60_000 });
  expect(later.removed.map(row => row.hash)).toEqual([shardKeyHash("launch@0000aaaa")]);
  expect(readdirSync(join(base, "retired-shards"))).toEqual([]);
  // A new capture for the retired key creates a fresh, working shard.
  expect(existsSync(shard(base, "launch@0000aaaa", 1))).toBe(true);
});

test("#778: a shard whose capture database is write-locked is kept as busy", () => {
  const base = home();
  const dir = shard(base, "launch@0000ffff"); age(dir, 2 * DAY);
  const machine = readdirSync(join(dir, "machine"))[0]!;
  const writer = new Database(join(dir, "machine", machine, "capture.db"));
  try {
    writer.run("BEGIN IMMEDIATE");
    const result = retireEmptyShards(base, { confirm: true });
    expect(result.retired).toEqual([]);
    expect(result.skipped.map(row => row.reason)).toEqual(["busy"]);
    expect(existsSync(dir)).toBe(true);
  } finally { writer.run("ROLLBACK"); writer.close(); }
});

test("#778: a held ingest cursor lease keeps the shard as busy", () => {
  const base = home();
  const dir = shard(base, "launch@00001111");
  const machine = readdirSync(join(dir, "machine"))[0]!, ingest = join(dir, "machine", machine, "ingest"); mkdirSync(ingest);
  const cursor = new Database(join(ingest, `.rotation-codex.db`));
  cursor.run("CREATE TABLE cursor (id INTEGER PRIMARY KEY, identity TEXT, offset INTEGER, anchor TEXT, scope TEXT, protocol TEXT, cutoff TEXT, skipping INTEGER, token TEXT, pid INTEGER, signature TEXT)");
  cursor.query("INSERT INTO cursor VALUES (1,'',0,'','unknown','','',0,'t',?,?)").run(process.pid, processSignature(process.pid) ?? null);
  cursor.close();
  age(dir, 2 * DAY);
  const result = retireEmptyShards(base, { confirm: true });
  expect(result.retired).toEqual([]);
  expect(result.skipped).toEqual([{ hash: shardKeyHash("launch@00001111"), reason: "busy" }]);
  expect(existsSync(dir)).toBe(true);
});

test("#778: a spool segment acknowledged between the final check and the rename survives retirement", () => {
  const base = home();
  const dir = shard(base, "launch@00002222"); age(dir, 2 * DAY);
  const key = "launch@00002222";
  const result = retireEmptyShards(base, { confirm: true, beforeRename: () => {
    // A contended writer spools without the SQLite lock, exactly as CaptureStore.append does under contention.
    const machine = readdirSync(join(dir, "machine"))[0]!, spool = join(dir, "machine", machine, "spool"); mkdirSync(spool, { recursive: true });
    writeFileSync(join(spool, "spool-0000000000000-00000000-00000000-000000000000000000000000.jsonl"), JSON.stringify({ project: key, agent: "codex", event: "message", excerpt: "late public row", paths: [], at: new Date().toISOString() }) + "\n");
  } });
  expect(result.retired).toEqual([]);
  expect(result.skipped).toEqual([{ hash: shardKeyHash(key), reason: "busy" }]);
  expect(existsSync(join(dir, "project.json"))).toBe(true);
  const capture = new CaptureStore({ memoryDir: base, project: key });
  try { capture.drain(); expect(capture.rows({ limit: 5 }).map(row => row.excerpt)).toEqual(["late public row"]); } finally { capture.close(); }
});

test("#778: a tombstone that gained rows during the grace period is restored, not deleted", () => {
  const base = home();
  const key = "launch@00003333", dir = shard(base, key); age(dir, 2 * DAY);
  expect(retireEmptyShards(base, { confirm: true }).retired).toHaveLength(1);
  const tombstone = join(base, "retired-shards", readdirSync(join(base, "retired-shards"))[0]!);
  const machine = readdirSync(join(tombstone, "machine"))[0]!;
  const late = new Database(join(tombstone, "machine", machine, "capture.db"));
  late.query("INSERT INTO rows (at, project, agent, event, paths, excerpt, bytes) VALUES (?, ?, 'codex', 'message', '[]', 'late', 4)").run(new Date().toISOString(), key); late.close();
  const swept = retireEmptyShards(base, { confirm: true, now: () => Date.now() + 11 * 60_000 });
  expect(swept.removed).toEqual([]);
  expect(swept.skipped).toContainEqual({ hash: shardKeyHash(key), reason: "restored" });
  expect(existsSync(join(dir, "project.json"))).toBe(true);
});

test("#778: an unproved placement-v3 binding keeps every shard", () => {
  const base = home();
  const dir = shard(base, "launch@00004444"); age(dir, 2 * DAY);
  writeFileSync(join(base, "profile.json"), JSON.stringify({ schema: "agent-mem.profile/v3" }));
  const result = retireEmptyShards(base, { confirm: true });
  expect(result.candidates).toEqual([]);
  expect(existsSync(dir)).toBe(true);
});

test("#778: a non-capture file written at the final-check-to-rename seam keeps the shard", () => {
  const base = home();
  const key = "launch@00005555", dir = shard(base, key); age(dir, 2 * DAY);
  const result = retireEmptyShards(base, { confirm: true, beforeRename: () => writeFileSync(join(dir, "generation.json"), "{}\n") });
  expect(result.retired).toEqual([]);
  expect(result.skipped).toEqual([{ hash: shardKeyHash(key), reason: "busy" }]);
  expect(existsSync(join(dir, "generation.json"))).toBe(true);
});

test("#778: a tombstone that gained a non-capture file or lost its placement proof survives the sweep", () => {
  const base = home();
  const a = "launch@00006666", b = "launch@00007777", dirA = shard(base, a), dirB = shard(base, b); age(dirA, 2 * DAY); age(dirB, 2 * DAY);
  expect(retireEmptyShards(base, { confirm: true }).retired).toHaveLength(2);
  const tomb = (hash: string) => join(base, "retired-shards", readdirSync(join(base, "retired-shards")).find(name => name.startsWith(hash))!);
  writeFileSync(join(tomb(shardKeyHash(a)), "generation.json"), "{}\n");
  const later = () => Date.now() + 11 * 60_000;
  let swept = retireEmptyShards(base, { confirm: true, now: later });
  expect(swept.removed.map(row => row.hash)).toEqual([shardKeyHash(b)]);
  expect(swept.skipped).toContainEqual({ hash: shardKeyHash(a), reason: "restored" });
  expect(existsSync(join(dirA, "generation.json"))).toBe(true);
  // Unproved placement: a later tombstone is kept while the v3 binding cannot be verified.
  const c = "launch@00008888", dirC = shard(base, c); age(dirC, 2 * DAY);
  rmSync(join(dirA, "generation.json")); age(dirA, 2 * DAY);
  expect(retireEmptyShards(base, { confirm: true }).retired.map(row => row.hash).sort()).toEqual([shardKeyHash(a), shardKeyHash(c)].sort());
  writeFileSync(join(base, "profile.json"), JSON.stringify({ schema: "agent-mem.profile/v3" }));
  swept = retireEmptyShards(base, { confirm: true, now: later });
  expect(swept.removed).toEqual([]);
  expect(existsSync(join(dirC, "project.json"))).toBe(true);
});

test("#778: a pending purge or a too-new capture floor refuses preview, retirement and the tombstone sweep", () => {
  const base = home();
  const tombKey = "launch@0000aaab", tombDir = shard(base, tombKey); age(tombDir, 2 * DAY);
  expect(retireEmptyShards(base, { confirm: true }).retired.map(row => row.hash)).toEqual([shardKeyHash(tombKey)]);
  const live = "launch@00009999", dir = shard(base, live); age(dir, 2 * DAY);
  const tombstones = () => readdirSync(join(base, "retired-shards"));
  const before = tombstones(), later = () => Date.now() + 11 * 60_000;
  writeFileSync(join(base, PURGE_INTENT_FILE), "{}\n");
  expect(() => retireEmptyShards(base)).toThrow(PURGE_PENDING);
  expect(() => retireEmptyShards(base, { confirm: true, now: later })).toThrow(PURGE_PENDING);
  expect(existsSync(join(dir, "project.json"))).toBe(true);
  expect(tombstones()).toEqual(before);
  rmSync(join(base, PURGE_INTENT_FILE));
  writeFileSync(join(base, FORMATS_FILE), JSON.stringify([{ surface: "capture", minReader: "999.0.0", since: "2026-12-05" }]) + "\n");
  expect(() => retireEmptyShards(base)).toThrow("format floor");
  expect(() => retireEmptyShards(base, { confirm: true, now: later })).toThrow("format floor");
  expect(existsSync(join(dir, "project.json"))).toBe(true);
  expect(tombstones()).toEqual(before);
});

test("#778: a purge recorded at the final-check-to-rename seam keeps the shard in place", () => {
  const base = home();
  const key = "launch@0000bbbc", dir = shard(base, key); age(dir, 2 * DAY);
  const result = retireEmptyShards(base, { confirm: true, beforeRename: () => writeFileSync(join(base, PURGE_INTENT_FILE), "{}\n") });
  expect(result.retired).toEqual([]);
  expect(result.skipped).toEqual([{ hash: shardKeyHash(key), reason: "refused" }]);
  expect(existsSync(join(dir, "project.json"))).toBe(true);
  expect(existsSync(join(base, "retired-shards"))).toBe(false);
});
