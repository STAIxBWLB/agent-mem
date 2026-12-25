import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureStore } from "../src/memory/capture.ts";
import { TOOL_INDEX_SQL } from "../src/memory/capture-internal.ts";
import { fts5Available } from "../src/memory/search-fts.ts";
import { captureShardDir } from "../src/memory/shard.ts";

const project = "fixture", machine = "0123456789abcdef";
const clean: (() => void)[] = [];
afterEach(() => { for (const close of clean.splice(0).reverse()) close(); });
function fixture() {
  const memoryDir = mkdtempSync(join(tmpdir(), "amem-first-capture-"));
  clean.push(() => rmSync(memoryDir, { recursive: true, force: true }));
  const file = join(captureShardDir(memoryDir, project, machine), "capture.db");
  function open() {
    const store = new CaptureStore({ memoryDir, project, machine, busyTimeoutMs: 0 });
    clean.push(() => store.close());
    return store;
  }
  return { file, open };
}
const input = (excerpt: string) => ({ project, agent: "fixture", event: "PreToolUse", excerpt });

// A brand new WAL with one writer and no checkpoint or recycled tail.
// Only the last frame of a transaction has a nonzero database size.
function commits(file: string) {
  const wal = readFileSync(file + "-wal"), frame = 24 + wal.readUInt32BE(8);
  expect((wal.length - 32) % frame).toBe(0);
  let count = 0;
  for (let offset = 32; offset < wal.length; offset += frame) if (wal.readUInt32BE(offset + 4)) count++;
  return count;
}

// Interleave a second connection or inject a failure at a specific DDL statement.
function duringOpen(open: () => CaptureStore, observe: (db: Database, sql: string) => void) {
  const run = Database.prototype.run;
  const spy = spyOn(Database.prototype, "run").mockImplementation(function (this: Database, ...args: Parameters<typeof run>) {
    observe(this, args[0]);
    return Reflect.apply(run, this, args);
  });
  try { return open(); } finally { spy.mockRestore(); }
}

test("#1076 the fresh schema commits once and differs from interrupted CREATE TABLE only by rows_tool_at", () => {
  // Recover the exact first statement from the fresh path. Publishing just that
  // table before the presence check exercises the old statement-by-statement
  // path, including both ALTERs. No duplicate schema definition in the fixture.
  let createRows = "";
  function measure(partial: boolean) {
    const { file, open } = fixture();
    let start = 0;
    const store = duringOpen(open, (db, sql) => {
      if (sql.startsWith("PRAGMA journal_size_limit")) {
        start = performance.now();
        if (partial) db.run(createRows);
      }
      if (sql.startsWith("CREATE TABLE IF NOT EXISTS rows ")) createRows = sql;
    });
    const schemaMs = performance.now() - start;
    expect(start).toBeGreaterThan(0);
    const schemaCommits = commits(file);
    const append = performance.now();
    const result = store.append(input("first"));
    const appendMs = performance.now() - append;
    expect(result).toHaveProperty("id");
    const total = commits(file);
    expect(total).toBe(schemaCommits + 1);
    if (process.env.CI) console.log(JSON.stringify({ partial, schemaCommits, schemaMs, appendMs, total }));
    const reader = new Database(file, { readonly: true });
    try {
      const schema = reader.query<{ type: string; name: string; sql: string | null }, []>(
        "SELECT type, name, sql FROM sqlite_master ORDER BY type, name",
      ).all();
      return { schemaCommits, schema };
    } finally { reader.close(); }
  }
  const fresh = measure(false);
  expect(createRows).not.toBe("");
  const partial = measure(true);
  expect(fresh.schemaCommits).toBe(1);
  expect(partial.schemaCommits).toBeGreaterThan(1);
  // #1117: an existing rows table gets the tool index only through confirmed compact.
  const toolIndex = { type: "index", name: "rows_tool_at", sql: TOOL_INDEX_SQL };
  expect(fresh.schema.filter(row => row.name === toolIndex.name)).toEqual([toolIndex]);
  expect(partial.schema.some(row => row.name === toolIndex.name)).toBeFalse();
  expect(fresh.schema.filter(row => row.name !== toolIndex.name)).toEqual(partial.schema);
});

test("#1076 a late failure rolls back both nested brief index builds and the next open recovers", () => {
  const { file, open } = fixture();
  const stop = fts5Available() ? "CREATE TRIGGER IF NOT EXISTS rows_au " : "CREATE INDEX IF NOT EXISTS rows_brief_records_v1 ";
  expect(() => duringOpen(open, (_, sql) => {
    if (sql.startsWith(stop)) throw new Error("interrupt schema");
  })).toThrow("interrupt schema");
  const check = new Database(file, { readonly: true });
  try { expect(check.query("SELECT name FROM sqlite_master").all()).toEqual([]); }
  finally { check.close(); }
  const store = open();
  expect(store.append(input("recovered"))).toHaveProperty("id");
  expect(store.readBriefSummaries().partial).toBeFalse();
  expect(store.readBriefRecords().partial).toBeFalse();
  if (fts5Available()) {
    const reader = new Database(file, { readonly: true });
    try { expect(reader.query("SELECT rowid FROM fts WHERE fts MATCH 'recovered'").all()).toHaveLength(1); }
    finally { reader.close(); }
  }
});

test("#1076 two first opens share one schema and preserve both events exactly once", () => {
  const { file, open } = fixture();
  let concurrent: ReturnType<CaptureStore["append"]> | undefined;
  // The first connection has created rows but has not published its schema.
  // Open an independent writer at this exact point without relying on sleeps.
  let started = false;
  const first = duringOpen(open, (_, sql) => {
    if (!started && sql.startsWith("CREATE UNIQUE INDEX IF NOT EXISTS rows_spool ")) {
      started = true;
      concurrent = open().append(input("queued"));
    }
  });
  expect(concurrent).toEqual({ spooled: true });
  expect(commits(file)).toBe(1);
  expect(first.append(input("owner"))).toHaveProperty("id");
  const later = open();
  later.drain();
  expect(later.rows().map(row => row.excerpt).sort()).toEqual(["owner", "queued"]);
  expect(later.drain()).toEqual({ drained: 0, skipped: 0 });
});

test("#1076 reopening a complete shard needs no writer lock during construction", () => {
  const { file, open } = fixture();
  const first = open();
  first.append(input("existing"));
  const lock = new Database(file);
  let next: CaptureStore;
  try {
    lock.run("BEGIN IMMEDIATE");
    next = open();
  } finally { lock.close(); }
  // A constructor that tried to take the lock would still spool after its release.
  expect(next.append(input("next"))).toHaveProperty("id");
  expect(next.rows().map(row => row.excerpt)).toEqual(["existing", "next"]);
});
