import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureStore } from "../src/memory/capture.ts";
import { retireEmptyShards } from "../src/memory/empty-shards.ts";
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
  expect(applied.removed.map(row => row.hash)).toEqual([shardKeyHash("launch@0000aaaa")]);
  expect(existsSync(empty)).toBe(false);
  for (const dir of [full, recent, named, curated, spooled]) expect(existsSync(dir)).toBe(true);
  expect(readdirSync(join(base, "projects")).some(name => name.startsWith(".retired-"))).toBe(false);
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
    expect(result.removed).toEqual([]);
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
  expect(result.removed).toEqual([]);
  expect(result.skipped).toEqual([{ hash: shardKeyHash("launch@00001111"), reason: "busy" }]);
  expect(existsSync(dir)).toBe(true);
});
