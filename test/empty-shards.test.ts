import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureStore } from "../src/memory/capture.ts";
import { retireEmptyShards } from "../src/memory/empty-shards.ts";
import { FORMATS_FILE } from "../src/memory/formats.ts";
import { PURGE_INTENT_FILE, PURGE_PENDING } from "../src/memory/purge-intent.ts";
import { processSignature, realPath } from "../src/memory/platform.ts";
import { shardDir, shardKeyHash } from "../src/memory/shard.ts";
import { WorkListStore } from "../src/memory/work-lists.ts";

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
function treeBytes(dir: string): Array<[string, string]> {
  const files: Array<[string, string]> = [];
  const walk = (path: string, prefix = "") => {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name, full = join(path, entry.name);
      if (entry.isDirectory()) walk(full, relative);
      else if (!/(?:-wal|-shm)$/.test(entry.name)) files.push([relative, readFileSync(full).toString("base64")]);
    }
  };
  walk(dir); return files;
}

function work(base: string, project: string): WorkListStore {
  return new WorkListStore({ base, project, policy: () => true });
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
  expect(preview.skipped).toHaveLength(2);
  expect(preview.skipped).toEqual(expect.arrayContaining([
    { hash: shardKeyHash("notes@0000dddd"), reason: "unknown file" },
    { hash: shardKeyHash("spool@0000eeee"), reason: "pending spool" },
  ]));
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

test("#863: an expired tombstone with a live cursor lease is restored", () => {
  const base = home(), key = "lease@0000aaaa", dir = shard(base, key); age(dir, 2 * DAY);
  expect(retireEmptyShards(base, { confirm: true }).retired).toHaveLength(1);
  const retiredRoot = join(base, "retired-shards"), tombstone = join(retiredRoot, readdirSync(retiredRoot)[0]!);
  const machine = readdirSync(join(tombstone, "machine"))[0]!, ingest = join(tombstone, "machine", machine, "ingest");
  mkdirSync(ingest, { mode: 0o700 });
  const cursor = new Database(join(ingest, ".rotation-codex.db"));
  try {
    cursor.run("CREATE TABLE cursor (id INTEGER PRIMARY KEY, identity TEXT, offset INTEGER, anchor TEXT, scope TEXT, protocol TEXT, cutoff TEXT, skipping INTEGER, token TEXT, pid INTEGER, signature TEXT)");
    cursor.query("INSERT INTO cursor VALUES (1,'',0,'','unknown','','',0,'live',?,?)").run(process.pid, processSignature(process.pid) ?? null);
  } finally { cursor.close(); }
  const swept = retireEmptyShards(base, { confirm: true, now: () => Date.now() + 11 * 60_000 });
  expect(swept.skipped).toContainEqual({ hash: shardKeyHash(key), reason: "restored" });
  expect(existsSync(join(dir, "project.json"))).toBe(true);
  expect(readdirSync(retiredRoot)).toEqual([]);
});

test("#863: a busy capture claim keeps an expired tombstone in place", () => {
  const base = home(), key = "busy-tombstone@0000aaab", dir = shard(base, key); age(dir, 2 * DAY);
  expect(retireEmptyShards(base, { confirm: true }).retired).toHaveLength(1);
  const retiredRoot = join(base, "retired-shards"), tombstone = join(retiredRoot, readdirSync(retiredRoot)[0]!);
  const machine = readdirSync(join(tombstone, "machine"))[0]!, capture = new Database(join(tombstone, "machine", machine, "capture.db"));
  try {
    capture.run("BEGIN IMMEDIATE");
    const swept = retireEmptyShards(base, { confirm: true, now: () => Date.now() + 11 * 60_000 });
    expect(swept.skipped).toContainEqual({ hash: shardKeyHash(key), reason: "busy" });
    expect(existsSync(tombstone)).toBe(true);
    expect(existsSync(dir)).toBe(false);
  } finally { try { capture.run("ROLLBACK"); } catch { /* already closed */ } capture.close(); }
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

test("#863 S2: empty work-only shards retire without a machine directory; any work-log byte keeps them", async () => {
  const base = home(), key = "work@0000cccd", store = work(base, key), dir = store.dir;
  store.close();
  const segment = join(dir, "log", "0123456789abcdef.jsonl");
  writeFileSync(segment, "");
  age(shardDir(base, key), 2 * DAY);
  const preview = retireEmptyShards(base);
  expect(preview.candidates).toEqual([{ hash: shardKeyHash(key), bytes: expect.any(Number) }]);
  writeFileSync(segment, "{malformed\n"); age(shardDir(base, key), 2 * DAY);
  const refused = retireEmptyShards(base, { confirm: true });
  expect(refused.retired).toEqual([]);
  expect(refused.skipped).toContainEqual({ hash: shardKeyHash(key), reason: "work log data" });
  expect(existsSync(join(shardDir(base, key), "machine"))).toBe(false);
  expect(existsSync(segment)).toBe(true);
  rmSync(segment); age(shardDir(base, key), 2 * DAY);
  expect(retireEmptyShards(base, { confirm: true }).retired).toContainEqual({ hash: shardKeyHash(key), bytes: expect.any(Number) });
  const swept = retireEmptyShards(base, { confirm: true, now: () => Date.now() + 11 * 60_000 });
  expect(swept.removed).toContainEqual({ hash: shardKeyHash(key), bytes: expect.any(Number) });
  expect(swept.removed.find(row => row.hash === shardKeyHash(key))!.bytes).toBeGreaterThan(0);
  expect(existsSync(shardDir(base, key))).toBe(false);
});

test("#863 S2: an empty log cannot hide operations retained in the work index", async () => {
  const base = home(), key = "index@0000cdcd", store = work(base, key), dir = store.dir;
  await store.write("list", { status: "todo" });
  store.close();
  const segment = join(dir, "log", readdirSync(join(dir, "log"))[0]!);
  writeFileSync(segment, "");
  const machine = readdirSync(join(shardDir(base, key), "machine"))[0]!;
  rmSync(join(shardDir(base, key), "machine", machine, "brief-work.json"), { force: true });
  age(shardDir(base, key), 2 * DAY);
  const result = retireEmptyShards(base, { confirm: true });
  expect(result.retired).toEqual([]);
  expect(result.skipped).toContainEqual({ hash: shardKeyHash(key), reason: "not empty" });
  expect(existsSync(segment)).toBe(true);
});

test("#863 S2: work-log bytes added at the rename seam and during grace are restored", () => {
  const base = home(), key = "latework@0000dede", store = work(base, key), dir = shardDir(base, key), workDir = store.dir;
  store.close(); age(dir, 2 * DAY);
  const segment = join(workDir, "log", "0123456789abcdef.jsonl");
  const raced = retireEmptyShards(base, { confirm: true, beforeRename: () => writeFileSync(segment, "x") });
  expect(raced.retired).toEqual([]);
  expect(raced.skipped).toContainEqual({ hash: shardKeyHash(key), reason: "busy" });
  expect(existsSync(dir)).toBe(true);
  rmSync(segment); age(dir, 2 * DAY);
  expect(retireEmptyShards(base, { confirm: true }).retired).toHaveLength(1);
  const tombstone = join(base, "retired-shards", readdirSync(join(base, "retired-shards"))[0]!);
  writeFileSync(join(tombstone, "work", "log", "0123456789abcdef.jsonl"), "malformed\n");
  const swept = retireEmptyShards(base, { confirm: true, now: () => Date.now() + 11 * 60_000 });
  expect(swept.removed).toEqual([]);
  expect(swept.skipped).toContainEqual({ hash: shardKeyHash(key), reason: "restored" });
  expect(readFileSync(join(dir, "work", "log", "0123456789abcdef.jsonl"), "utf8")).toBe("malformed\n");
});

test("#863 S2: an idle WorkListStore in another process keeps the shard busy without changing durable bytes", async () => {
  const base = home(), key = "held@0000ddde", dir = shard(base, key), ready = join(base, "holder-ready");
  const moduleUrl = new URL("../src/memory/work-lists.ts", import.meta.url).href;
  const script = `import { writeFileSync } from "node:fs"; const { WorkListStore } = await import(${JSON.stringify(moduleUrl)}); const store = new WorkListStore({ base: ${JSON.stringify(base)}, project: ${JSON.stringify(key)}, policy: () => true }); writeFileSync(${JSON.stringify(ready)}, "ready"); await new Promise(resolve => process.stdin.once("data", resolve)); store.close();`;
  const child = Bun.spawn([process.execPath, "--eval", script], { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
  try {
    const deadline = Date.now() + 5_000;
    while (!existsSync(ready) && Date.now() < deadline) await Bun.sleep(10);
    expect(existsSync(ready)).toBe(true);
    age(dir, 2 * DAY);
    const before = treeBytes(dir);
    const held = retireEmptyShards(base, { confirm: true });
    expect(held.retired).toEqual([]);
    expect(held.skipped).toContainEqual({ hash: shardKeyHash(key), reason: "busy" });
    // SQLite transient WAL/shm lock metadata changes while the exclusive claim is attempted; durable files stay byte-identical.
    expect(treeBytes(dir)).toEqual(before);
    const index = new Database(join(dir, "work", "index.db"), { readonly: true });
    try { expect(index.query("SELECT 1 FROM work_ops LIMIT 1").get()).toBeNull(); } finally { index.close(); }
    child.stdin.write("close\n"); child.stdin.end();
    expect(await child.exited).toBe(0);
    age(dir, 2 * DAY);
    expect(retireEmptyShards(base, { confirm: true }).retired).toContainEqual({ hash: shardKeyHash(key), bytes: expect.any(Number) });
    expect(existsSync(dir)).toBe(false);
  } finally {
    if (child.exitCode === null) { child.kill("SIGKILL"); await child.exited; }
  }
});

test("#863 S2: a store surviving directory replacement reopens against the live shard before writing", async () => {
  const base = home(), key = "replace@0000eeef", old = work(base, key), oldDir = old.dir;
  const moved = `${oldDir}-moved`;
  renameSync(oldDir, moved);
  const replacement = work(base, key);
  try {
    const result = await old.write("live", { status: "todo", detail: "written after replacement" });
    expect(result.already).toBe(false);
    const liveLog = join(oldDir, "log", `${readdirSync(join(oldDir, "log"))[0]}`);
    expect(readFileSync(liveLog, "utf8")).toContain("written after replacement");
    expect(readdirSync(join(moved, "log"))).toEqual([]);
  } finally { old.close(); replacement.close(); }
});

test("#863 S2: supported WAL sidecars without an open holder do not keep an empty capture shard", () => {
  const base = home(), key = "wal@0000ffff", dir = shard(base, key), machine = readdirSync(join(dir, "machine"))[0]!;
  writeFileSync(join(dir, "machine", machine, "capture.db-wal"), "");
  writeFileSync(join(dir, "machine", machine, "capture.db-shm"), "");
  age(dir, 2 * DAY);
  const result = retireEmptyShards(base, { confirm: true });
  expect(result.retired).toContainEqual({ hash: shardKeyHash(key), bytes: expect.any(Number) });
  expect(existsSync(dir)).toBe(false);
});

test("#863: an unreadable work index is retained with a repair step, not called busy", () => {
  const base = home(), key = "corrupt-work@0000aabc", store = work(base, key), workDir = store.dir, dir = shardDir(base, key);
  store.close();
  writeFileSync(join(workDir, "index.db"), "not a sqlite database", { mode: 0o600 });
  age(dir, 2 * DAY);
  const result = retireEmptyShards(base);
  expect(result.candidates).toEqual([]);
  expect(result.skipped).toContainEqual({ hash: shardKeyHash(key), reason: "unreadable work index",
    nextStep: expect.stringContaining("rerun amem gc --empty-shards") });
  const confirmed = retireEmptyShards(base, { confirm: true });
  expect(confirmed.retired).toEqual([]);
  expect(confirmed.skipped).toContainEqual({ hash: shardKeyHash(key), reason: "unreadable work index",
    nextStep: expect.stringContaining("rerun amem gc --empty-shards") });
  expect(existsSync(dir)).toBe(true);
});

test("#863: a work index with no recognized tables is retained as unreadable", () => {
  const base = home(), key = "missing-work-schema@0000aabd", store = work(base, key), workDir = store.dir, dir = shardDir(base, key);
  store.close();
  const db = new Database(join(workDir, "index.db"), { readwrite: true, create: false });
  try { db.run("DROP TABLE work_ops"); db.run("DROP TABLE work_heads"); } finally { db.close(); }
  age(dir, 2 * DAY);
  const result = retireEmptyShards(base);
  expect(result.candidates).toEqual([]);
  expect(result.skipped).toContainEqual({ hash: shardKeyHash(key), reason: "unreadable work index",
    nextStep: expect.stringContaining("rerun amem gc --empty-shards") });
  expect(existsSync(dir)).toBe(true);
});

test("#863 S2: unsupported import state, brief captures and a shard-root lock are reported and kept", () => {
  const base = home(), keys = ["import@0000abab", "brief@0000baba", "rootlock@0000caca"];
  const dirs = keys.map(key => shard(base, key));
  writeFileSync(join(dirs[0]!, "import-state.json"), "{}\n");
  const machine = readdirSync(join(dirs[1]!, "machine"))[0]!;
  writeFileSync(join(dirs[1]!, "machine", machine, "brief-capture.json"), "{}\n");
  writeFileSync(join(dirs[2]!, "mutation-lock.db"), "");
  for (const dir of dirs) age(dir, 2 * DAY);
  const result = retireEmptyShards(base, { confirm: true });
  expect(result.retired).toEqual([]);
  expect(result.skipped.filter(row => keys.some(key => row.hash === shardKeyHash(key)))).toHaveLength(3);
  expect(result.skipped).toEqual(expect.arrayContaining(keys.map(key => ({ hash: shardKeyHash(key), reason: "unknown file" }))));
  for (const dir of dirs) expect(existsSync(dir)).toBe(true);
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

test("#905: a zero-byte work mutex does not make its own idle shard busy", () => {
  const base = home(), key = "launch@00000905", dir = shard(base, key);
  work(base, key).close();
  const mutex = join(dir, "work", "mutation-lock.db");
  writeFileSync(mutex, ""); // A store that opened without a work-list mutation.
  age(dir, 2 * DAY);
  const before = treeBytes(dir);
  expect(retireEmptyShards(base).candidates.map(row => row.hash)).toEqual([shardKeyHash(key)]);
  const result = retireEmptyShards(base, { confirm: true });
  expect(result.retired.map(row => row.hash)).toEqual([shardKeyHash(key)]);
  const retired = join(base, "retired-shards", readdirSync(join(base, "retired-shards"))[0]!);
  expect(treeBytes(retired)).toEqual(before);
  const swept = retireEmptyShards(base, { confirm: true, now: () => Date.now() + 11 * 60_000 });
  expect(swept.removed.map(row => row.hash)).toEqual([shardKeyHash(key)]);
});

test("#905: a pre-existing journal or a held work mutex still prevents retirement", () => {
  const base = home(), key = "launch@00010905", dir = shard(base, key);
  work(base, key).close();
  const mutex = join(dir, "work", "mutation-lock.db"), journal = mutex + "-journal";
  writeFileSync(mutex, "");
  writeFileSync(journal, "retained");
  age(dir, 2 * DAY);
  const blocked = () => {
    const result = retireEmptyShards(base, { confirm: true });
    expect(result.retired).toEqual([]);
    expect(result.skipped).toContainEqual({ hash: shardKeyHash(key), reason: "busy" });
  };
  blocked();
  expect(readFileSync(journal, "utf8")).toBe("retained");
  rmSync(journal);
  const held = new Database(mutex);
  try {
    held.run("PRAGMA journal_mode = MEMORY");
    held.run("BEGIN IMMEDIATE");
    expect(existsSync(journal)).toBe(false);
    blocked();
    expect(held.inTransaction).toBe(true);
  } finally { held.close(); }
  expect(existsSync(dir)).toBe(true);
});

test("#1121 empty-shard retirement excludes oversized descriptors", () => {
  const base = home(), dir = shard(base, "launch@0000aaaa"), file = join(dir, "project.json");
  writeFileSync(file, readFileSync(file, "utf8").padEnd(4097));
  age(dir, 7 * DAY);
  expect(retireEmptyShards(base, { confirm: true, idleMs: 1 }).retired).toEqual([]);
  expect(existsSync(dir)).toBe(true);
});
