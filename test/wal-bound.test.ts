import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexFileName } from "../src/memory/index-file.ts";
import { WAL_SIZE_LIMIT_BYTES, boundWal, truncateWal } from "../src/memory/sqlite-wal.ts";
import { MemoryStore } from "../src/memory/store.ts";

// #687: every writer bounds its WAL, and a full rebuild or close truncates it unless a reader holds it back.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
function home(): string {
  const root = mkdtempSync(join(tmpdir(), "amem-wal-bound-")), base = join(root, "memory"), previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = base;
  cleanup.push(() => { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; rmSync(root, { recursive: true, force: true }); });
  return base;
}
const walSize = (file: string) => lstatSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0;
/** Enough curated rows that a rebuild writes a WAL well past the limit. */
function filled(base: string): MemoryStore {
  const store = new MemoryStore({ memoryDir: base, deferPromotions: true });
  const text = "a durable contract about bounded write-ahead logs ".repeat(40);
  for (let i = 0; i < 1500; i++) store.note({ op: "note", project: "github.com/fixture/wal", scope: "project", tier: "long", kind: "contract", text: `${i} ${text}`, peer: "person", source: "person", about: [] });
  return store;
}

test("#687: after a full rebuild with no reader the index WAL is at most the limit, and close truncates it", () => {
  const base = home(), index = join(base, indexFileName(false));
  const store = filled(base);
  try {
    store.rebuild();
    expect(walSize(index)).toBeLessThanOrEqual(WAL_SIZE_LIMIT_BYTES);
    expect(store.list({ limit: 2 }).length).toBe(2);
  } finally { store.close(); }
  expect(walSize(index)).toBe(0);
}, 120_000);

test("#687: with a reader holding a snapshot the rebuild still succeeds, and the WAL shrinks once that reader closes", () => {
  const base = home(), index = join(base, indexFileName(false));
  const store = filled(base);
  const reader = new Database(index, { readonly: true });
  let readerOpen = true;
  try {
    reader.run("BEGIN"); reader.query("SELECT count(*) FROM entries").get(); // an open read transaction pins the WAL
    expect(() => store.rebuild()).not.toThrow();
    const pinned = walSize(index);
    expect(pinned).toBeGreaterThan(WAL_SIZE_LIMIT_BYTES); // held back: the checkpoint could not reset it
    expect(store.list({ limit: 2 }).length).toBe(2);
    reader.run("COMMIT"); reader.close(); readerOpen = false;
  } finally { if (readerOpen) reader.close(); store.close(); }
  expect(walSize(index)).toBeLessThanOrEqual(WAL_SIZE_LIMIT_BYTES);
}, 120_000);

test("#687: truncateWal never blocks or throws on a busy WAL and restores busy_timeout on a connection that stays open", () => {
  const root = mkdtempSync(join(tmpdir(), "amem-wal-unit-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "x.db"), db = new Database(file, { create: true });
  try {
    db.run("PRAGMA busy_timeout = 5000"); db.run("PRAGMA journal_mode = WAL"); boundWal(db);
    expect((db.query("PRAGMA journal_size_limit").get() as Record<string, number>).journal_size_limit).toBe(WAL_SIZE_LIMIT_BYTES);
    db.run("CREATE TABLE t (v TEXT)");
    const reader = new Database(file); reader.run("BEGIN"); reader.query("SELECT count(*) FROM t").get();
    db.transaction(() => { for (let i = 0; i < 2000; i++) db.query("INSERT INTO t VALUES (?)").run("x".repeat(4000)); })();
    const started = performance.now();
    expect(truncateWal(db)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
    expect((db.query("PRAGMA busy_timeout").get() as { timeout: number }).timeout).toBe(5000);
    reader.run("COMMIT"); reader.close();
    expect(truncateWal(db)).toBe(true);
    expect(walSize(file)).toBe(0);
  } finally { db.close(); }
});

test("#687: every writer bounds its WAL on open, and capture never checkpoints", () => {
  for (const file of ["store", "capture", "search-fts", "candidates", "work-lists"]) {
    const source = readFileSync(new URL(`../src/memory/${file}.ts`, import.meta.url), "utf8");
    if (file === "work-lists") {
      const walBound = source.indexOf("boundWal(this.db)");
      const setupLock = source.indexOf("if (needsSetup()) this.mutation.transaction(() => {");
      expect(walBound).toBeGreaterThanOrEqual(0);
      expect(walBound).toBeLessThan(setupLock);
      expect(source).toContain('if (mode?.toLowerCase() !== "wal") this.db.run("PRAGMA journal_mode = WAL");');
    } else {
      expect(source.match(/PRAGMA journal_mode = WAL"\)\)?;?\s*(\/\/[^\n]*\n\s*)*boundWal\((this\.)?db\)/g)?.length ?? 0).toBeGreaterThan(0);
    }
  }
  expect(readFileSync(new URL("../src/memory/capture.ts", import.meta.url), "utf8")).not.toContain("truncateWal");
});
