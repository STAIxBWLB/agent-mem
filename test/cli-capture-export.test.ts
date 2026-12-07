import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { hashJSON } from "../src/memory/generation.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";

const session = "1234567890abcdef";
const other = "234567890abcdef1";

function fixture() {
  const f = hookFixture(), previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.base;
  const args = ["capture", "export", f.project, "--session", session, "--format", "jsonl", "--read-only"];
  const cli = (env = {}) => {
    let exitCode = 0;
    return runCli(args, { cwd: f.cwd, env, onExitCode: code => { exitCode = code; } }).then(text => ({
      exitCode, rows: text.split("\n").map(line => JSON.parse(line)),
    }));
  };
  return { ...f, args, cli, close() {
    if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous;
    f.close();
  } };
}

function tree(root: string): unknown[] {
  return readdirSync(root).sort().map(name => {
    const path = join(root, name), stat = lstatSync(path, { bigint: true });
    return [name, stat.mode, stat.mtimeNs, stat.ctimeNs, stat.isDirectory() ? tree(path) : readFileSync(path)];
  });
}

function row(store: CaptureStore, project: string, event: string, extra: object = {}) {
  store.append({ project, session, event, agent: "claude", excerpt: "portable fixture", paths: [], ...extra });
}

test("capture export requires a machine opt-in and leaves a cold home absent", async () => {
  const f = fixture();
  try {
    await expect(f.cli()).rejects.toThrow("captureExportProjects");
    await expect(f.cli({ CODEX_THREAD_ID: "fixture" })).rejects.toThrow("captureExportProjects");
    expect(existsSync(f.base)).toBe(false);
    mkdirSync(join(f.cwd, ".amem"));
    writeFileSync(join(f.cwd, ".amem", "config"), JSON.stringify({ captureExportProjects: [f.project] }));
    await expect(f.cli()).rejects.toThrow("captureExportProjects");
    expect(existsSync(f.base)).toBe(false);
  } finally { f.close(); }
});

test("finished-session export is stable, screened per row and byte-for-byte read-only", async () => {
  const f = fixture();
  try {
    const store = new CaptureStore({ memoryDir: f.base, project: f.project });
    try {
      row(store, f.project, "UserPromptSubmit", { excerpt: "allowed synthetic prompt" });
      row(store, f.project, "PostToolUse", { excerpt: "withheld by fixture pattern" });
      row(store, f.project, "PostToolUse", { paths: ["restricted/source.txt"] });
      row(store, f.project, "UserPromptSubmit", { session: other, excerpt: "other session's text" });
      row(store, f.project, "SessionEnd");
      row(store, f.project, "Recap", { excerpt: "derived row after the end" });
    } finally { store.close(); }
    writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ captureExportProjects: [f.project], piiPatterns: ["withheld by fixture pattern"] }));
    mkdirSync(join(f.cwd, ".amem"));
    writeFileSync(join(f.cwd, ".amem", "config"), JSON.stringify({ denyPaths: ["restricted"] }));
    const before = tree(f.base), first = await f.cli(), second = await f.cli({ CODEX_THREAD_ID: "fixture" });
    expect(first).toEqual(second);
    expect(first.exitCode).toBe(0);
    expect(first.rows.at(-1)).toEqual({ schema: "agent-mem.capture-read-only-export/v1", type: "trailer", incomplete: false, exported: 3, withheld: 2 });
    for (const row of first.rows.slice(0, -1)) {
      const { schema, type, rowId, contentHash, ...body } = row;
      expect(rowId).toMatch(/^[0-9a-f]{64}$/);
      expect(contentHash).toBe(hashJSON(body));
      expect(body).toMatchObject({ project: f.project, machineId: expect.stringMatching(/^[0-9a-f]{16}$/), privacyTier: "private", session });
    }
    expect(JSON.stringify(first)).not.toContain("withheld by fixture pattern");
    expect(JSON.stringify(first)).not.toContain("restricted");
    expect(JSON.stringify(first)).not.toContain("other session");
    expect(tree(f.base)).toEqual(before);
  } finally { f.close(); }
});

test("Stop, reopened sessions, pending capture and WAL refuse without partial rows or writes", async () => {
  const f = fixture();
  try {
    const store = new CaptureStore({ memoryDir: f.base, project: f.project }), dir = store.dir;
    row(store, f.project, "Stop");
    store.close();
    writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ captureExportProjects: [f.project] }));
    const check = async (reason: string, cause?: string) => {
      const before = tree(f.base), run = await f.cli();
      expect(run.exitCode).toBe(1);
      expect(run.rows).toEqual([{ schema: "agent-mem.capture-read-only-export/v1", type: "trailer", incomplete: true, exported: 0, withheld: 0, reason, ...(cause ? { cause } : {}) }]);
      expect(tree(f.base)).toEqual(before);
    };
    await check("session-open", "finished-session-evidence-unavailable");
    const next = new CaptureStore({ memoryDir: f.base, project: f.project });
    row(next, f.project, "SessionEnd", { subagent: true });
    next.close();
    await check("session-open", "finished-session-evidence-unavailable");
    const reopened = new CaptureStore({ memoryDir: f.base, project: f.project });
    row(reopened, f.project, "SessionEnd");
    row(reopened, f.project, "UserPromptSubmit");
    reopened.close();
    await check("session-open", "activity-after-session-end");
    const stopped = new CaptureStore({ memoryDir: f.base, project: f.project });
    row(stopped, f.project, "SessionEnd");
    row(stopped, f.project, "Stop");
    stopped.close();
    await check("session-open", "activity-after-session-end");
    const finished = new CaptureStore({ memoryDir: f.base, project: f.project });
    row(finished, f.project, "SessionEnd");
    finished.close();
    const spool = join(dir, "spool");
    mkdirSync(spool, { recursive: true });
    writeFileSync(join(spool, "spool-race.jsonl"), "pending");
    await check("stale");
    rmSync(join(spool, "spool-race.jsonl"));
    const db = new Database(join(dir, "capture.db"));
    try {
      db.run("UPDATE meta SET value = value || ' ' WHERE key = 'bytes'");
      await check("pending-wal");
    } finally { db.close(); }
    expect((await f.cli()).exitCode).toBe(0);
  } finally { f.close(); }
});

test("ingest-only activity and an end marker from another agent have no finished-session evidence", async () => {
  const f = fixture();
  try {
    const store = new CaptureStore({ memoryDir: f.base, project: f.project });
    row(store, f.project, "message", { agent: "opencode", excerpt: "a final transcript response" });
    store.close();
    writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ captureExportProjects: [f.project] }));
    const refused = { exitCode: 1, rows: [{ schema: "agent-mem.capture-read-only-export/v1", type: "trailer", incomplete: true,
      exported: 0, withheld: 0, reason: "session-open", cause: "finished-session-evidence-unavailable" }] };
    expect(await f.cli()).toEqual(refused);
    const foreign = new CaptureStore({ memoryDir: f.base, project: f.project });
    row(foreign, f.project, "SessionEnd", { agent: "claude" });
    foreign.close();
    expect(await f.cli()).toEqual(refused);
  } finally { f.close(); }
});
