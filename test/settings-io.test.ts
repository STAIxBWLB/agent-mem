import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ingestTranscript } from "../src/ingest.ts";
import { exportCaptureSession, readCaptureSessionSnapshot } from "../src/memory/capture-export.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { importExternalMemory } from "../src/memory/external-import.ts";
import { resolveSettings, settingsPath } from "../src/memory/settings.ts";
import { hookBin, hookFixture } from "./fakes/hooks-fixture.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

function fixture() {
  const f = hookFixture();
  cleanup.push(f.close);
  mkdirSync(f.base);
  const configure = (values: Record<string, number>) => writeFileSync(settingsPath(f.base), JSON.stringify(values));
  const transcript = (file: string, id: string) => {
    const timestamp = new Date().toISOString();
    const rows = [{ timestamp, type: "session_meta", payload: { id, cwd: f.cwd } },
      ...["first", "second"].map(text => ({ timestamp, type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: id + " " + text }] } }))];
    writeFileSync(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    return file;
  };
  return { ...f, configure, transcript };
}

test("external import shares a file ceiling across roots and takes one snapshot per run", async () => {
  const f = fixture(), env = { CODEX_HOME: f.root };
  for (const name of ["memories", "memories_v2"]) {
    const dir = join(f.root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "note.md"), "Synthetic import from " + name);
  }
  const run = () => importExternalMemory({ base: f.base, project: f.project, source: "codex", env, policy: () => true });
  f.configure({ "import.max_files": 1 });
  expect(await run()).toMatchObject({ files: 1, added: 1 });
  f.configure({});
  expect(await run()).toMatchObject({ files: 2, added: 1 });
  f.configure({ "import.max_files": 0 });
  await expect(run()).rejects.toThrow("import.max_files");
});

test("external import bounds depth, bytes and new candidates independently", async () => {
  const f = fixture(), from = join(f.root, "input");
  mkdirSync(join(from, "one", "two"), { recursive: true });
  writeFileSync(join(from, "large.md"), "bounded ".repeat(160));
  writeFileSync(join(from, "one", "note.md"), "another public fixture");
  writeFileSync(join(from, "one", "two", "deep.md"), "deep public fixture");
  f.configure({ "import.max_depth": 1, "import.max_file_bytes": 1024, "import.max_candidates_per_run": 1 });
  const result = await importExternalMemory({ base: f.base, project: f.project, source: "codex", from,
    policy: () => { f.configure({}); return true; } });
  expect(result).toMatchObject({ added: 1, limitReached: true, files: 2, skipped: { truncated: 1 } });
  f.configure({ "import.max_depth": 1 });
  expect((await importExternalMemory({ base: f.base, project: f.project, source: "codex", from, policy: () => true })).files).toBe(2);
});

test("ingest resumes after each physical record and rotates a limited file set", async () => {
  const f = fixture(), file = f.transcript(join(f.root, "a.jsonl"), "session-a");
  const run = (files = [file]) => ingestTranscript("codex", { base: f.base, cwd: f.cwd, files });
  f.configure({ "ingest.max_records": 1 });
  expect(await run()).toMatchObject({ read: 1, imported: 0, remaining: true });
  expect(await run()).toMatchObject({ read: 1, imported: 1, remaining: true });
  expect(await run()).toMatchObject({ read: 1, imported: 1, remaining: false });
  expect((await run()).imported).toBe(0);
  const files = [file, f.transcript(join(f.root, "b.jsonl"), "session-b")];
  f.configure({ "ingest.max_files": 1 });
  const first = await run(files), next = await run(files);
  expect(first).toMatchObject({ files: 1, remaining: true });
  expect(next.files).toBe(1);
  expect(first.imported + next.imported).toBe(2);
});

test("ingest discovery observes a lower depth without advancing an unseen file", async () => {
  const f = fixture(), dir = join(f.root, "sessions", "one", "two"), previous = process.env.CODEX_HOME;
  mkdirSync(dir, { recursive: true });
  f.transcript(join(dir, "deep.jsonl"), "deep-session");
  process.env.CODEX_HOME = f.root;
  try {
    f.configure({ "ingest.max_depth": 1 });
    expect(await ingestTranscript("codex", f)).toMatchObject({ files: 0, remaining: true, reason: "source_bound" });
    f.configure({});
    expect((await ingestTranscript("codex", f)).imported).toBe(2);
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
  }
});

for (const [reason, contents] of [
  ["malformed JSON", "{"],
  ["unknown key", '{"ingest.max_records":1,"future.setting":1}'],
  ["invalid relation", '{"ingest.max_records":1,"capture.tool_retention_days":50,"capture.retention_days":45}'],
] as const) test(`SessionEnd ingest ignores the whole file on ${reason} while config show refuses it`, () => {
  const f = fixture(), dir = join(f.env.CODEX_HOME!, "sessions", "fixture");
  mkdirSync(dir, { recursive: true });
  f.transcript(join(dir, "rollout-fixture.jsonl"), "session-a");
  writeFileSync(settingsPath(f.base), contents);
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, "--smol", hookBin, ...args],
    { cwd: f.cwd, env: f.env, stdout: "pipe", stderr: "pipe", timeout: 5000 });
  const ingest = run("ingest", "codex", "--json");
  expect(ingest.exitCode, ingest.stderr.toString()).toBe(0);
  expect(JSON.parse(ingest.stdout.toString())).toMatchObject({ read: 3, imported: 2, errors: 0, remaining: false });
  delete f.env.CLAUDECODE;
  const manual = run("ingest", "codex");
  expect(manual.exitCode, manual.stderr.toString()).toBe(0);
  const show = run("config", "show");
  expect(show.exitCode).not.toBe(0);
  expect(show.stderr.toString()).toContain("settings.json");
});

test("strict validation rejects raised ingest limits but ingest uses defaults", async () => {
  for (const [key, max] of Object.entries({ "ingest.max_files": 128, "ingest.max_depth": 8, "ingest.max_records": 4096 })) {
    const f = fixture(), files = [f.transcript(join(f.root, "input.jsonl"), "fixture")];
    f.configure({ [key]: max + 1 });
    expect(() => resolveSettings(["ingest.max_files"], f)).toThrow(key);
    expect(existsSync(join(f.base, "projects"))).toBeFalse();
    expect((await ingestTranscript("codex", { ...f, files })).imported).toBe(2);
  }
});

test("export refuses the whole session at either limit and leaves handoff unaffected", () => {
  const f = fixture(), session = "1234567890abcdef";
  const store = new CaptureStore({ memoryDir: f.base, project: f.project });
  try {
    for (const event of ["UserPromptSubmit", "PostToolUse", "SessionEnd"])
      store.append({ project: f.project, agent: "claude", session, event, excerpt: "synthetic note", paths: [] });
  } finally { store.close(); }
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ captureExportProjects: [f.project] }));
  const run = () => exportCaptureSession(f.project, session, f);
  expect(run().incomplete).toBeFalse();
  for (const [key, lower, max] of [["capture_export.max_rows", 2, 1000], ["capture_export.max_output_bytes", 1024, 4194304]] as const) {
    f.configure({ [key]: lower });
    expect(JSON.parse(run().jsonl)).toMatchObject({ type: "trailer", incomplete: true, exported: 0, reason: "bounds" });
    expect(readCaptureSessionSnapshot(f.base, f.project, session, 3, () => {})).toBeTrue();
    f.configure({ [key]: max + 1 });
    expect(run).toThrow(key);
  }
});

test("fixed input and cursor bounds cannot be configured", () => {
  const f = fixture();
  for (const key of ["ingest.max_record_bytes", "ingest.anchor_bytes", "capture_export.max_database_bytes", "import.max_directories"]) {
    f.configure({ [key]: 1 });
    expect(() => resolveSettings(["ingest.max_files"], f)).toThrow(key);
  }
});
