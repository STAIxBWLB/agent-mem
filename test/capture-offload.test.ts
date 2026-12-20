import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureStore, writeCaptureConfigFile } from "../src/memory/capture.ts";
import { captureOffloadHooks, captureOffloadStatus, confirmCaptureOffload, previewCaptureOffload } from "../src/memory/capture-offload.ts";
import { realPath } from "../src/memory/platform.ts";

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
  const applied = invoke("--confirm", JSON.parse(preview.stdout.toString()).fingerprint);
  expect(applied.exitCode, applied.stderr.toString()).toBe(0);
  expect(JSON.parse(applied.stdout.toString())).toMatchObject({ preview: false, target: realPath(to) });
  expect(archiveFiles(to).filter(file => file.endsWith(".jsonl"))).toHaveLength(1);
});
