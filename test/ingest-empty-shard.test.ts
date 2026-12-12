import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ingestTranscript } from "../src/ingest.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { processSignature } from "../src/memory/platform.ts";
import { shardDir, shardKeyHash } from "../src/memory/shard.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";

// #778: SessionEnd-style ingest (discovery bounded by explicit files) in a temporary home only.
const clean: (() => void)[] = [];
afterEach(() => { for (const close of clean.splice(0)) close(); });
const at = new Date(Date.now() - 3600000).toISOString();
const line = (value: unknown) => JSON.stringify(value) + "\n";
function codexFile(dir: string, cwd: string, text: string, name = `${randomUUID()}.jsonl`) {
  const file = join(dir, name);
  writeFileSync(file, line({ type: "session_meta", timestamp: at, payload: { id: randomUUID(), cwd, source: "cli" } })
    + line({ type: "response_item", timestamp: at, payload: { type: "message", id: randomUUID(), role: "user", content: [{ type: "input_text", text }] } }));
  return file;
}
const shards = (base: string) => existsSync(join(base, "projects")) ? readdirSync(join(base, "projects")).filter(name => /^[0-9a-f]{16}$/.test(name)) : [];

test("#778: ingest in a fresh cwd that admits no row creates no shard, also when repeated, and does bounded work", async () => {
  const f = hookFixture(); clean.push(f.close);
  const launch = join(f.root, "launch"); mkdirSync(launch);
  const sources = join(f.root, "sources"); mkdirSync(sources);
  const files = Array.from({ length: 6 }, (_, index) => codexFile(sources, f.cwd, `public note ${index}`));
  const before = shards(f.base);
  for (let run = 0; run < 3; run++) {
    const result = await ingestTranscript("codex", { cwd: launch, base: f.base, files, maxFiles: 4 });
    expect(result.imported).toBe(0);
    expect(result.files).toBeLessThanOrEqual(4); // the existing per-call source bound, also on every repeat
  }
  expect(shards(f.base)).toEqual(before);
  expect(existsSync(shardDir(f.base, memoryProjectKey(launch, { repositoryIsolation: true })))).toBe(false);
});

test("#778: a shardless cwd reads the newest source first, admits its rows within the window and then keeps cursors", async () => {
  const f = hookFixture(); clean.push(f.close);
  const sources = join(f.root, "sources"); mkdirSync(sources);
  const old = Array.from({ length: 5 }, (_, index) => codexFile(sources, join(f.root, "elsewhere"), `foreign ${index}`));
  for (const file of old) utimesSync(file, new Date(Date.now() - 7200_000), new Date(Date.now() - 7200_000));
  const own = codexFile(sources, f.cwd, "own public note");
  const result = await ingestTranscript("codex", { cwd: f.cwd, base: f.base, files: [...old, own], maxFiles: 1 });
  expect(result.imported).toBeGreaterThan(0);
  const key = memoryProjectKey(f.cwd, { repositoryIsolation: true });
  expect(existsSync(join(shardDir(f.base, key), "project.json"))).toBe(true);
  const capture = new CaptureStore({ memoryDir: f.base, project: key });
  try {
    expect(capture.rows({ limit: 10 }).map(row => row.excerpt)).toContain("own public note");
    expect(readdirSync(join(capture.dir, "ingest")).some(name => name.endsWith(".db"))).toBe(true);
  } finally { capture.close(); }
  // The cursor persisted: a second call imports nothing new.
  expect((await ingestTranscript("codex", { cwd: f.cwd, base: f.base, files: [...old, own], maxFiles: 6 })).imported).toBe(0);
});

test("#778: a same-project source whose only message is before the cutoff admits nothing and creates no shard; its cursor waits outside", async () => {
  const f = hookFixture(); clean.push(f.close);
  const sources = join(f.root, "sources"); mkdirSync(sources);
  const file = codexFile(sources, f.cwd, "old public note");
  const result = await ingestTranscript("codex", { cwd: f.cwd, base: f.base, files: [file], since: new Date().toISOString() });
  expect(result.imported).toBe(0);
  const key = memoryProjectKey(f.cwd, { repositoryIsolation: true });
  expect(existsSync(shardDir(f.base, key))).toBe(false);
  expect(readdirSync(join(f.base, "ingest-pending", shardKeyHash(key))).some(name => name.endsWith(".db"))).toBe(true);
  // A later admitted row creates the shard and moves the cursors into it.
  writeFileSync(file, readFileSync(file, "utf8") + line({ type: "response_item", timestamp: new Date().toISOString(), payload: { type: "message", id: randomUUID(), role: "user", content: [{ type: "input_text", text: "new public note" }] } }));
  expect((await ingestTranscript("codex", { cwd: f.cwd, base: f.base, files: [file] })).imported).toBeGreaterThan(0);
  expect(existsSync(join(f.base, "ingest-pending", shardKeyHash(key)))).toBe(false);
  const capture = new CaptureStore({ memoryDir: f.base, project: key });
  try { expect(readdirSync(join(capture.dir, "ingest")).some(name => name.endsWith(".db"))).toBe(true); } finally { capture.close(); }
});

test("#778: a pending cursor leased by another ingest is not moved, and a later call migrates it", async () => {
  const f = hookFixture(); clean.push(f.close);
  const sources = join(f.root, "sources"); mkdirSync(sources);
  const key = memoryProjectKey(f.cwd, { repositoryIsolation: true }), pending = join(f.base, "ingest-pending", shardKeyHash(key));
  const early = codexFile(sources, f.cwd, "early public note");
  expect((await ingestTranscript("codex", { cwd: f.cwd, base: f.base, files: [early], since: new Date().toISOString() })).imported).toBe(0);
  const leased = readdirSync(pending).find(name => name.endsWith(".db") && !name.startsWith(".rotation"))!;
  // Another ingest holds this cursor's lease while it awaits outside SQL: a live token from a live process.
  const holder = new Database(join(pending, leased));
  holder.query("UPDATE cursor SET token='other', pid=?, signature=? WHERE id=1").run(process.pid, processSignature(process.pid) ?? null); holder.close();
  const second = codexFile(sources, f.cwd, "second public note");
  expect((await ingestTranscript("codex", { cwd: f.cwd, base: f.base, files: [second] })).imported).toBeGreaterThan(0);
  expect(existsSync(join(pending, leased))).toBe(true);
  const capture = new CaptureStore({ memoryDir: f.base, project: key }), ingestDir = join(capture.dir, "ingest"); capture.close();
  expect(existsSync(join(ingestDir, leased))).toBe(false);
  // The holder releases its lease; the next call moves the cursor and removes the pending directory.
  const release = new Database(join(pending, leased)); release.run("UPDATE cursor SET token=NULL, pid=NULL, signature=NULL WHERE id=1"); release.close();
  await ingestTranscript("codex", { cwd: f.cwd, base: f.base, files: [second] });
  expect(existsSync(join(ingestDir, leased))).toBe(true);
  expect(existsSync(pending)).toBe(false);
});

// #839 B2 review: the Kimi title marker is capture-only state, so an otherwise empty shard is still retired.
import { retireEmptyShards } from "../src/memory/empty-shards.ts";
for (const titleKind of ["custom", "replaceable"]) test(`#839 B2: a shard whose expired rows include a Kimi title (${titleKind}) is retired by gc --empty-shards`, async () => {
  const f = hookFixture(); clean.push(f.close);
  const old = Date.now() - 120 * 86400000, session = join(f.root, "kimi-old"), main = join(session, "agents", "main"); mkdirSync(main, { recursive: true });
  writeFileSync(join(session, "state.json"), JSON.stringify({ id: "session_old", cwd: f.cwd, title: "Invented old title", titleKind, createdAt: old, updatedAt: old }));
  const file = join(main, "wire.jsonl");
  writeFileSync(file, line({ type: "metadata", protocol_version: "1.5" }) + line({ type: "context.append_message", time: old, message: { role: "assistant", content: "invented old answer" } }));
  await ingestTranscript("kimi", { cwd: f.cwd, base: f.base, files: [file] });
  const hash = shardKeyHash(memoryProjectKey(f.cwd, { repositoryIsolation: true }));
  if (titleKind === "custom") expect(readdirSync(join(shardDir(f.base, memoryProjectKey(f.cwd, { repositoryIsolation: true })), "machine"), { recursive: true }).some(name => String(name).endsWith(".title"))).toBe(true);
  const later = () => Date.now() + 400 * 86400000;
  expect(retireEmptyShards(f.base, { now: later }).candidates.map(item => item.hash)).toContain(hash);
  const applied = retireEmptyShards(f.base, { now: later, confirm: true });
  expect(applied.retired.map(item => item.hash)).toContain(hash);
});
