import { afterEach, expect, test } from "bun:test";
import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { indexFileName } from "../src/memory/index-file.ts";
import { WAL_SIZE_LIMIT_BYTES, closeWal } from "../src/memory/sqlite-wal.ts";
import { MemoryStore, RecallBusyError } from "../src/memory/store.ts";

// #933: closing a store that wrote nothing must not fail another connection's running read with read_busy.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
function home(): string {
  const root = mkdtempSync(join(tmpdir(), "amem-933-")), base = join(root, "memory"), previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = base;
  cleanup.push(() => { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; rmSync(root, { recursive: true, force: true }); });
  return base;
}
const PROJECT = "github.com/fixture/close-933";
const open = (base: string) => new MemoryStore({ memoryDir: base, deferPromotions: true });
const write = (store: MemoryStore, text: string) => store.note({ op: "note", project: PROJECT, scope: "project", tier: "long", kind: "finding", text, peer: "person", source: "person", about: [] });
const walSize = (file: string) => lstatSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0;
/** A home with a few notes, every derived row settled, so idle stores open and close without writing. */
function seeded(): string {
  const base = home(), seed = open(base);
  try { for (let i = 0; i < 3; i++) write(seed, `seed note ${i}`); seed.list({ limit: 10 }); } finally { seed.close(); }
  return base;
}

test("#933 AC1a: an in-process store that wrote nothing closes while a read runs, and the read still succeeds", () => {
  const base = seeded(), reader = open(base), idle = open(base), last = open(base);
  try {
    idle.list({ limit: 1 }); last.list({ limit: 1 });
    const check = reader.beginRecallRead({ fenced: false });
    idle.close(); // what the MCP session's idle retirement calls
    expect(() => check()).not.toThrow();
    const next = reader.beginRecallRead({ fenced: false });
    last.close(); // the WAL is already empty: still no change for the reader
    expect(() => next()).not.toThrow();
  } finally { reader.close(); }
});

test("#933 AC1b: a second process opens and closes a store while the parent's read is open, and the read succeeds", () => {
  const base = seeded(), reader = open(base);
  try {
    const check = reader.beginRecallRead({ fenced: false });
    const child = Bun.spawnSync([process.execPath, "-e", `
      const { MemoryStore } = await import(${JSON.stringify(join(import.meta.dir, "../src/memory/store.ts"))});
      const store = new MemoryStore({ memoryDir: ${JSON.stringify(base)}, deferPromotions: true });
      store.list({ limit: 1 }); store.close();`], { env: { ...process.env, AMEM_HOME: base } });
    expect(child.exitCode).toBe(0);
    expect(() => check()).not.toThrow();
  } finally { reader.close(); }
});

test("#933 AC1c: a store that wrote earlier closes over a WAL another close already emptied, and a running read still succeeds", () => {
  const base = seeded(), reader = open(base), earlier = open(base);
  try {
    write(earlier, "an earlier write by the store that closes later"); earlier.list({ limit: 10 }); // total_changes() > 0 on its read connection
    const other = open(base); write(other, "another store's write"); other.list({ limit: 10 }); other.close(); // its close truncates the WAL
    reader.list({ limit: 10 });
    const check = reader.beginRecallRead({ fenced: false });
    earlier.close();
    expect(() => check()).not.toThrow();
  } finally { reader.close(); }
});

test("#933 AC2: a real write by another connection during the read is still refused with read_busy", () => {
  const base = seeded(), reader = open(base), writer = open(base);
  try {
    const check = reader.beginRecallRead({ fenced: false });
    write(writer, "a real change during the read");
    writer.close();
    let error: unknown;
    try { check(); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(RecallBusyError);
    expect((error as RecallBusyError).cause).toBe("read_busy");
  } finally { reader.close(); }
});

test("#933 AC3: after a full rebuild and close the index WAL is at most WAL_SIZE_LIMIT_BYTES", () => {
  const base = home(), index = join(base, indexFileName(false)), store = open(base);
  const text = "a durable contract about bounded write-ahead logs ".repeat(40);
  try { for (let i = 0; i < 1500; i++) write(store, `${i} ${text}`); store.rebuild(); } finally { store.close(); }
  expect(walSize(index)).toBeLessThanOrEqual(WAL_SIZE_LIMIT_BYTES);
}, 120_000);

test("#933: closeWal skips the checkpoint for a non-writer, truncates after a write or over the size limit, and never throws", () => {
  const root = mkdtempSync(join(tmpdir(), "amem-933-unit-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "x.db"), version = (db: Database) => (db.query("PRAGMA data_version").get() as { data_version: number }).data_version;
  const connect = () => { const db = new Database(file, { create: true }); db.run("PRAGMA journal_mode = WAL"); return db; };
  const sampler = connect(); sampler.run("CREATE TABLE t(v)"); sampler.run("INSERT INTO t VALUES (0)"); sampler.query("PRAGMA wal_checkpoint(TRUNCATE)").get();
  try {
    // A connection that wrote nothing: no checkpoint, so the other connection sees no change.
    let before = version(sampler), idle = connect(); idle.query("SELECT count(*) FROM t").get(); closeWal(idle); idle.close();
    expect(version(sampler)).toBe(before);
    // A connection that wrote: the WAL is checkpointed and truncated on close.
    const writer = connect(); writer.run("INSERT INTO t VALUES (1)"); expect(walSize(file)).toBeGreaterThan(0); closeWal(writer); writer.close();
    expect(walSize(file)).toBe(0);
    // The size bound wins: a WAL over the limit is truncated by a non-writer too, and that may change another reader's data_version.
    const bulk = connect(); bulk.run("PRAGMA wal_autocheckpoint = 0"); bulk.run("CREATE TABLE big(v)");
    bulk.transaction(() => { for (let i = 0; i < 1200; i++) bulk.run("INSERT INTO big VALUES (?)", ["x".repeat(4096)]); })(); bulk.close();
    expect(walSize(file)).toBeGreaterThan(WAL_SIZE_LIMIT_BYTES);
    before = version(sampler); idle = connect(); closeWal(idle); idle.close();
    expect(walSize(file)).toBeLessThanOrEqual(WAL_SIZE_LIMIT_BYTES);
    expect(version(sampler)).not.toBe(before);
    // In-memory databases have no WAL file: no checkpoint and no throw.
    const memory = new Database(":memory:"); expect(() => closeWal(memory)).not.toThrow(); memory.close();
  } finally { sampler.close(); }
});
