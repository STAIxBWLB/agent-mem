import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CaptureStore, writeCaptureConfigFile } from "../src/memory/capture.ts";
import { captureOffloadHooks, captureOffloadStatus, confirmCaptureOffload, previewCaptureOffload } from "../src/memory/capture-offload.ts";
import { planGc, runGc } from "../src/memory/gc.ts";
import { realPath } from "../src/memory/platform.ts";
import { PURGE_INTENT_FILE, PURGE_PENDING } from "../src/memory/purge-intent.ts";

const roots: string[] = [];
afterEach(() => {
  delete captureOffloadHooks.afterArchivePublished;
  delete captureOffloadHooks.link;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "amem-offload-"));
  roots.push(root);
  const base = join(root, "memory"), to = join(root, "archive");
  mkdirSync(to);
  function add(project: string, excerpt: string) {
    const store = new CaptureStore({ memoryDir: base, project });
    try {
      const row = store.append({ project, agent: "claude", event: "PostToolUse", excerpt });
      if (!("id" in row)) throw Error("synthetic offload row unexpectedly spooled");
      return { file: join(store.dir, "capture.db"), id: row.id };
    } finally { store.close(); }
  }
  return { root, base, to, add };
}

function captureSnapshot(file: string) {
  return [file, file + "-wal", file + "-shm"].map(path => existsSync(path) ? readFileSync(path).toString("base64") : null);
}

function archiveFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name)).sort();
}

test("offload preview leaves both shards and the target byte-identical, and confirm screens the archive", async () => {
  const { base, to, add } = fixture();
  const one = add("github.com/fixture/offload-one", "safe first fixture");
  const two = add("github.com/fixture/offload-two", "safe second fixture");
  const hidden = add("github.com/fixture/offload-two", "fixture placeholder");
  // Restored data can predate the capture screen. Write only a synthetic token to the fixture.
  const db = new Database(two.file);
  try { db.run("UPDATE rows SET excerpt=? WHERE id=?", ["-----BEGIN PRIVATE KEY-----", hidden.id]); }
  finally { db.close(); }
  const before = [one.file, two.file].map(captureSnapshot);
  const request = { to };
  const preview = await previewCaptureOffload(base, request);
  expect(preview.shards.map(({ rows, withheld }) => ({ rows, withheld })).sort((a, b) => a.rows - b.rows))
    .toEqual([{ rows: 1, withheld: 0 }, { rows: 2, withheld: 1 }]);
  expect([one.file, two.file].map(captureSnapshot)).toEqual(before);
  expect(archiveFiles(to)).toEqual([]);

  const result = await confirmCaptureOffload(base, request, preview.fingerprint);
  expect(result.shards.filter(shard => shard.rows)).toHaveLength(2);
  const files = archiveFiles(to);
  for (const file of files) expect(statSync(file).mode & 0o7777).toBe(0o600);
  const rows = files.filter(path => path.endsWith(".jsonl"));
  expect(rows).toHaveLength(2);
  const payload = rows.map(path => readFileSync(path, "utf8"));
  expect(payload.flatMap(text => text.trimEnd().split("\n")).map(line => JSON.parse(line).excerpt).sort())
    .toEqual(["safe first fixture", "safe second fixture"]);
  const manifests = files.filter(path => path.endsWith(".json")).map(path => readFileSync(path, "utf8")).join("\n");
  for (const text of payload) expect(manifests).toContain(createHash("sha256").update(text).digest("hex"));
  expect(manifests).not.toContain("PRIVATE KEY");

  const again = await previewCaptureOffload(base, request);
  expect(again.shards.every(shard => shard.rows === 0)).toBe(true);
  await confirmCaptureOffload(base, request, again.fingerprint);
  expect(archiveFiles(to)).toEqual(files);
});

test("offload rejects an in-home target and a stale preview before writing an archive", async () => {
  const { base, to, add } = fixture(), project = "github.com/fixture/offload-stale";
  add(project, "initial fixture");
  await expect(previewCaptureOffload(base, { to: base, project })).rejects.toThrow();
  const existing = join(to, "existing");
  writeFileSync(existing, "keep");
  await expect(previewCaptureOffload(base, { to: existing, project })).rejects.toThrow();
  const request = { to, project };
  const preview = await previewCaptureOffload(base, request);
  add(project, "added after preview");
  await expect(confirmCaptureOffload(base, request, preview.fingerprint)).rejects.toThrow();
  expect(archiveFiles(to)).toEqual([existing]);
  expect(readFileSync(existing, "utf8")).toBe("keep");
});

test("offload sees a committed append in an open writer's WAL after manifest publication", async () => {
  const { base, to, add } = fixture(), project = "github.com/fixture/offload-wal";
  const first = add(project, "first"), request = { to, project };
  const preview = await previewCaptureOffload(base, request);
  let store: CaptureStore | undefined;
  captureOffloadHooks.link = (temporary, destination) => {
    linkSync(temporary, destination);
    if (!String(destination).endsWith(".json")) return;
    store = new CaptureStore({ memoryDir: base, project });
    store.append({ project, agent: "claude", event: "PostToolUse", excerpt: "later" });
    expect(statSync(first.file + "-wal").size).toBeGreaterThan(0);
  };
  try { await confirmCaptureOffload(base, request, preview.fingerprint); }
  finally { store?.close(); }
  expect((await previewCaptureOffload(base, request)).shards[0]).toMatchObject({ first: first.id + 1, rows: 1 });
});

test.each(["append", "rewrite", "delete", "withheld rewrite"])("offload checks the published range after a concurrent %s", async change => {
  const { base, to, add } = fixture(), project = "github.com/fixture/offload-range";
  const first = add(project, "first"), last = add(project, "second");
  if (change === "withheld rewrite") {
    const db = new Database(first.file);
    try { db.run("UPDATE rows SET excerpt = ? WHERE id = ?", ["-----BEGIN PRIVATE KEY-----", first.id]); }
    finally { db.close(); }
  }
  const request = { to, project }, preview = await previewCaptureOffload(base, request);
  if (change === "withheld rewrite") expect(preview.shards[0]?.withheld).toBe(1);
  let suffix: number | undefined;
  captureOffloadHooks.link = (temporary, destination) => {
    linkSync(temporary, destination);
    if (!String(destination).endsWith(".json")) return;
    // Include a genuine append even in the negative cases: a larger max(id) alone proves nothing.
    suffix = add(project, "later").id;
    if (change === "append") return;
    const db = new Database(first.file);
    try {
      db.query(change === "delete" ? "DELETE FROM rows WHERE id = ?" : "UPDATE rows SET excerpt = 'other' WHERE id = ?").run(first.id);
    } finally { db.close(); }
  };
  const confirm = confirmCaptureOffload(base, request, preview.fingerprint);
  if (change === "append") {
    expect((await confirm).shards[0]).toMatchObject({ through: last.id, rows: 2 });
    expect((await previewCaptureOffload(base, request)).shards[0]).toMatchObject({ first: suffix, through: suffix, rows: 1 });
  } else await expect(confirm).rejects.toThrow("Capture or its destination changed");
  expect(suffix).toBeGreaterThan(last.id);
  const db = new Database(first.file, { readonly: true });
  try {
    expect(db.query("SELECT value FROM meta WHERE key = 'offload-through-id'").get())
      .toEqual(change === "append" ? { value: String(last.id) } : null);
  } finally { db.close(); }
});

test("offload reuses an exact durable file after interruption and refuses changed bytes", async () => {
  const { base, to, add } = fixture(), project = "github.com/fixture/offload-crash";
  const first = add(project, "first archived fixture");
  const request = { to, project };
  const preview = await previewCaptureOffload(base, request);
  captureOffloadHooks.afterArchivePublished = () => {
    expect(archiveFiles(to).some(path => path.includes(".amem-offload-"))).toBe(false);
    throw new Error("fixture interruption");
  };
  await expect(confirmCaptureOffload(base, request, preview.fingerprint)).rejects.toThrow("fixture interruption");
  delete captureOffloadHooks.afterArchivePublished;
  const [file] = archiveFiles(to).filter(path => path.endsWith(".jsonl"));
  expect(file).toBeDefined();
  const saved = readFileSync(file!, "utf8");
  const retry = await previewCaptureOffload(base, request);
  expect(retry.shards[0]!.first).toBe(first.id);
  writeFileSync(file!, saved.replace("first", "other"));
  await expect(confirmCaptureOffload(base, request, retry.fingerprint)).rejects.toThrow("does not match");
  expect((await previewCaptureOffload(base, request)).shards[0]!.first).toBe(first.id);
  writeFileSync(file!, saved);
  await confirmCaptureOffload(base, request, retry.fingerprint);
  const second = add(project, "new archived fixture");
  const next = await previewCaptureOffload(base, request);
  expect(next.shards[0]).toMatchObject({ rows: 1, first: second.id, through: second.id });
  await confirmCaptureOffload(base, request, next.fingerprint);
  expect(archiveFiles(to).filter(path => path.endsWith(".jsonl"))).toHaveLength(2);
  expect(readFileSync(file!, "utf8")).toBe(saved);
});

test.each(["EEXIST", "ENOTSUP"])("offload refuses a hard link failure (%s) without moving the watermark", async code => {
  const { base, to, add } = fixture(), project = "github.com/fixture/offload-link";
  const row = add(project, "pending archive fixture");
  const before = captureSnapshot(row.file);
  const request = { to, project };
  const preview = await previewCaptureOffload(base, request);
  const final = preview.shards[0]!.archiveFile!;
  captureOffloadHooks.link = (temporary, destination) => {
    if (destination !== final) return linkSync(temporary, destination);
    if (code === "EEXIST") {
      writeFileSync(final, "competing archive file\n", { flag: "wx" });
      return linkSync(temporary, destination);
    }
    throw Object.assign(new Error("fixture filesystem has no hard links"), { code });
  };
  await expect(confirmCaptureOffload(base, request, preview.fingerprint)).rejects.toThrow(
    code === "EEXIST" ? "does not match" : "supports hard links",
  );
  // The failed writer transaction can touch SQLite shared-memory lock bookkeeping.
  expect(captureSnapshot(row.file).slice(0, 2)).toEqual(before.slice(0, 2));
  expect((await previewCaptureOffload(base, request)).shards[0]).toMatchObject({ first: row.id, rows: 1 });
  expect(archiveFiles(to).some(path => path.includes(".amem-offload-"))).toBe(false);
  if (code === "EEXIST") expect(readFileSync(final, "utf8")).toBe("competing archive file\n");
  else expect(existsSync(final)).toBe(false);
});

test("a failed second shard leaves no manifest and retry reuses the first archive", async () => {
  const { base, to, add } = fixture();
  add("github.com/fixture/offload-first", "first fixture");
  add("github.com/fixture/offload-second", "second fixture");
  const request = { to };
  const preview = await previewCaptureOffload(base, request);
  let archives = 0;
  captureOffloadHooks.link = (temporary, destination) => {
    if (String(destination).endsWith(".jsonl") && ++archives === 2)
      throw Object.assign(new Error("fixture second link failed"), { code: "ENOTSUP" });
    linkSync(temporary, destination);
  };
  await expect(confirmCaptureOffload(base, request, preview.fingerprint)).rejects.toThrow("supports hard links");
  const files = archiveFiles(to);
  expect(files).toHaveLength(1);
  expect(files[0]).toEndWith(".jsonl");
  const saved = readFileSync(files[0]!, "utf8");
  const retry = await previewCaptureOffload(base, request);
  expect(retry.shards.map(shard => shard.rows)).toEqual([1, 1]);
  delete captureOffloadHooks.link;
  const result = await confirmCaptureOffload(base, request, retry.fingerprint);
  expect(archiveFiles(to)).toHaveLength(3);
  expect(readFileSync(files[0]!, "utf8")).toBe(saved);
  const manifest = JSON.parse(readFileSync(result.manifest!, "utf8"));
  expect(manifest.files).toHaveLength(2);
  for (const file of manifest.files) expect(existsSync(join(to, file.file))).toBe(true);
});

test("GC preview counts archived expiry and includes held rows in the cap estimate", async () => {
  const { base, to } = fixture(), project = "github.com/fixture/offload-gc";
  mkdirSync(base);
  const config = join(base, "capture-config.json");
  writeFileSync(config, '{"offload_hold":true,"retention_days":1}\n');
  const now = () => Date.parse("2026-12-20T00:00:00.000Z");
  function add(day: number, excerpt: string) {
    // Keep all rows until the explicitly timed GC pass.
    const store = new CaptureStore({ memoryDir: base, project, now, retentionDays: 100 });
    try { store.append({ project, agent: "claude", event: "PostToolUse", at: `2026-12-${day}T00:00:00.000Z`, excerpt }); }
    finally { store.close(); }
  }
  add(10, "archive before GC");
  const request = { to, project };
  await confirmCaptureOffload(base, request, (await previewCaptureOffload(base, request)).fingerprint);
  add(11, "held by age");
  add(20, "young capture");
  expect(planGc(base, { now })[0]).toMatchObject({ expiredRows: 1, trimRows: 0 });
  expect(runGc(base, { now }).shards[0]).toMatchObject({ expired: 1, trimmed: 0 });
  writeCaptureConfigFile(config, { capMb: 0.00001 });
  expect(planGc(base, { now })[0]).toMatchObject({ expiredRows: 0, trimRows: 2 });
  expect(runGc(base, { now }).shards[0]).toMatchObject({ expired: 0, trimmed: 2 });
});

test("hold protects unarchived rows from age and counts unarchived cap deletions", async () => {
  const { base, to } = fixture(), project = "github.com/fixture/offload-hold";
  mkdirSync(base);
  const config = join(base, "capture-config.json");
  writeFileSync(config, '{"offload_hold":true,"retention_days":1}\n');
  writeCaptureConfigFile(config, { capMb: 1 });
  expect(JSON.parse(readFileSync(config, "utf8")).offload_hold).toBe(true);
  const now = () => Date.parse("2026-12-20T00:00:00.000Z");
  const open = (capMb?: number) => new CaptureStore({ memoryDir: base, project, now, capMb });
  const append = (store: CaptureStore, day: number, excerpt: string) => store.append({
    project, agent: "claude", event: "PostToolUse", at: `2026-12-${day}T00:00:00.000Z`, excerpt,
  });
  let store = open();
  try { append(store, 10, "archive then expire"); } finally { store.close(); }
  expect(captureOffloadStatus(base, project, now())).toMatchObject({ rows: 1, oldestDays: 10, hold: true, capLoss: 0 });
  const request = { to, project };
  await confirmCaptureOffload(base, request, (await previewCaptureOffload(base, request)).fingerprint);
  store = open();
  try {
    append(store, 11, "keep until archived");
    expect(store.rows().map(row => row.excerpt)).toEqual(["keep until archived"]);
  } finally { store.close(); }
  store = open(0.00001);
  try { expect(store.evict()).toMatchObject({ expired: 0, trimmed: 1 }); } finally { store.close(); }
  expect(captureOffloadStatus(base, project, now())).toMatchObject({ rows: 0, hold: true, capLoss: 1 });

  store = open();
  try { writeFileSync(join(store.dir, "capture-config.json"), '{"offload_hold":false}\n'); } finally { store.close(); }
  store = open();
  try {
    append(store, 12, "expire without hold");
    expect(store.rows()).toEqual([]);
  } finally { store.close(); }
  expect(captureOffloadStatus(base, project, now())).toMatchObject({ rows: 0, hold: false, capLoss: 1 });
});

test("capture offload CLI accepts the preview fingerprint as the value of --confirm", () => {
  const { root, base, to, add } = fixture();
  add("github.com/fixture/cli-offload", "CLI fixture");
  const args = ["capture", "offload", "--all", "--to", to, "--json"];
  const invoke = (...flags: string[]) => Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "../bin/amem.js"), ...args, ...flags],
    { cwd: to, env: { HOME: root, AMEM_HOME: base, PATH: process.env.PATH }, stderr: "pipe" },
  );
  const preview = invoke();
  expect(preview.exitCode, preview.stderr.toString()).toBe(0);
  expect(archiveFiles(to)).toEqual([]);
  const { fingerprint, shards } = JSON.parse(preview.stdout.toString());
  const archive = shards[0].archiveFile;
  mkdirSync(dirname(archive), { recursive: true });
  writeFileSync(archive, "conflicting fixture archive");
  const refused = invoke("--confirm", fingerprint);
  expect(refused.exitCode).not.toBe(0);
  expect(JSON.parse(refused.stdout.toString())).toMatchObject({ reason: "conflict", file: archive });
  expect(readFileSync(archive, "utf8")).toBe("conflicting fixture archive");
  rmSync(archive);
  const applied = invoke("--confirm", fingerprint);
  expect(applied.exitCode, applied.stderr.toString()).toBe(0);
  expect(JSON.parse(applied.stdout.toString())).toMatchObject({ preview: false, target: realPath(to) });
  expect(archiveFiles(to).filter(file => file.endsWith(".jsonl"))).toHaveLength(1);
});

test("offload CLI reports a busy shard and the recovery step", () => {
  const { root, base, to, add } = fixture();
  const row = add("github.com/fixture/offload-busy", "pending fixture");
  writeFileSync(row.file + "-journal", "synthetic busy journal");
  const result = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "../bin/amem.js"), "capture", "offload", "--all", "--to", to, "--json"],
    { cwd: to, env: { HOME: root, AMEM_HOME: base, PATH: process.env.PATH }, stderr: "pipe" },
  );
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout.toString()).toContain("close capture readers and writers");
  expect(JSON.parse(result.stdout.toString())).toMatchObject({ reason: "busy" });
  expect(archiveFiles(to)).toEqual([]);
});

test("pending purge blocks offload preview, confirmation and status before touching either store", async () => {
  const { base, to, add } = fixture(), project = "github.com/fixture/offload-purge";
  const row = add(project, "capture pending purge");
  const request = { to, project };
  const { fingerprint } = await previewCaptureOffload(base, request);
  const before = captureSnapshot(row.file);
  writeFileSync(join(base, PURGE_INTENT_FILE), "malformed fixture still blocks access");
  await expect(previewCaptureOffload(base, request)).rejects.toThrow(PURGE_PENDING);
  await expect(confirmCaptureOffload(base, request, fingerprint)).rejects.toThrow(PURGE_PENDING);
  expect(captureOffloadStatus(base, project)).toEqual({ unavailable: true });
  expect(captureSnapshot(row.file)).toEqual(before);
  expect(archiveFiles(to)).toEqual([]);
});

test.each([".jsonl", ".json"])("offload rechecks purge when publishing %s", async extension => {
  const { base, to, add } = fixture(), project = "github.com/fixture/offload-purge-between";
  const row = add(project, "interrupted by purge");
  const before = captureSnapshot(row.file);
  const request = { to, project };
  const { fingerprint } = await previewCaptureOffload(base, request);
  captureOffloadHooks.link = (temporary, destination) => {
    linkSync(temporary, destination);
    if (String(destination).endsWith(extension)) writeFileSync(join(base, PURGE_INTENT_FILE), "{}");
  };
  await expect(confirmCaptureOffload(base, request, fingerprint)).rejects.toThrow(PURGE_PENDING);
  expect(captureSnapshot(row.file).slice(0, 2)).toEqual(before.slice(0, 2));
  expect(archiveFiles(to).map(file => file.endsWith(".jsonl") ? ".jsonl" : ".json").sort())
    .toEqual(extension === ".jsonl" ? [".jsonl"] : [".json", ".jsonl"]);
});

test.each([".jsonl", ".json"])("offload refuses recovery from a nonprivate %s", async extension => {
  const { base, to, add } = fixture(), project = "github.com/fixture/offload-permissions";
  const row = add(project, "archive permission fixture");
  const before = captureSnapshot(row.file);
  const request = { to, project };
  const { fingerprint } = await previewCaptureOffload(base, request);
  let final = "";
  captureOffloadHooks.link = (temporary, destination) => {
    linkSync(temporary, destination);
    if (!String(destination).endsWith(extension)) return;
    final = String(destination);
    throw new Error("interrupt after link");
  };
  await expect(confirmCaptureOffload(base, request, fingerprint)).rejects.toThrow("interrupt after link");
  delete captureOffloadHooks.link;
  const saved = readFileSync(final, "utf8");
  chmodSync(final, 0o644);
  await expect(confirmCaptureOffload(base, request, fingerprint)).rejects.toThrow("does not match");
  expect(statSync(final).mode & 0o7777).toBe(0o644);
  expect(readFileSync(final, "utf8")).toBe(saved);
  expect(captureSnapshot(row.file).slice(0, 2)).toEqual(before.slice(0, 2));
  chmodSync(final, 0o600);
  await confirmCaptureOffload(base, request, fingerprint);
  expect((await previewCaptureOffload(base, request)).shards[0]?.rows).toBe(0);
});
