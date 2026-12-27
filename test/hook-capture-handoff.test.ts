import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveHookProjectAsync, type HookProjectReceipt } from "../src/hook-project.ts";
import { planHookSpoolReplay } from "../src/hook-spool-replay.ts";
import { hookCaptureScope, readHookSpoolStatus, stageHookCapture } from "../src/hook-spool.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { machineId } from "../src/memory/machine.ts";
import { captureShardDir, ensureShardDescriptor } from "../src/memory/shard.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";

type Fixture = ReturnType<typeof hookFixture>;
const event = "UserPromptSubmit";
const entry = join(import.meta.dir, "../src/session-brief-worker.ts");

function busySchema(f: Fixture, dir: string, partial: boolean) {
  // Simulate interruption before CREATE TABLE or before the unique receipt index.
  // No row can have been inserted. A write lock alone on a complete schema
  // would exercise insert contention instead of the constructor's busy arm.
  if (partial) new CaptureStore({ memoryDir: f.base, project: f.project, cwd: f.cwd }).close();
  const db = new Database(join(dir, "capture.db"), { create: true });
  try {
    db.run("PRAGMA journal_mode = WAL");
    if (partial) db.run("DROP INDEX rows_spool");
    db.run("BEGIN IMMEDIATE");
    return db;
  } catch (error) { db.close(); throw error; }
}

async function runCaptureWorker(f: Fixture, command: string[], current: string, count: number, stopReason?: "failed") {
  const { cwd, base } = f;
  let identity: HookProjectReceipt | undefined;
  const project = await resolveHookProjectAsync({ cwd, base, scope: hookCaptureScope(cwd, base),
    timeRemaining: () => 3000, onResolved: value => { identity = value; } }, { rssKB: 0, rawRssKB: 0 });
  expect(project).toBe(f.project);
  expect(identity).toBeDefined();
  // Exercise the worker protocol directly. Lock ownership spans the entire
  // invocation, independently of process startup and the hook latency gate.
  const request = { cwd, base, current, identity, event, ownedGroup: true, deadlineAt: Date.now() + 3000 };
  const child = Bun.spawnSync(command, { cwd, env: f.env, detached: true, timeout: 5000,
    stdin: Buffer.from(JSON.stringify(request) + "\n"), stdout: "pipe", stderr: "pipe" });
  // This is the detached worker, whose stop() emits final RSS and kills its
  // own group. A timeout can also produce SIGKILL after a complete frame.
  expect(child.exitedDueToTimeout).not.toBe(true);
  expect(child.exitedDueToMaxBuffer).not.toBe(true);
  expect(child.exitCode).toBeNull();
  expect(child.signalCode).toBe("SIGKILL");
  expect(child.stderr.toString()).toBe("");
  const frames = child.stdout.toString().trim().split("\n").map(line => JSON.parse(line));
  expect(frames.at(-1)?.rss?.[0]).toBe(3);
  expect(frames.find(frame => frame.complete)).toMatchObject({ complete: true, valid: true, captured: true });
  // A spooled append acknowledges the capture before reporting the storage failure.
  expect(frames.findLast(frame => frame.drain?.drained !== undefined)?.drain.drained).toBe(count);
  expect(frames.filter(frame => frame.drain?.stopReason !== undefined).map(frame => frame.drain.stopReason))
    .toEqual(stopReason ? [stopReason] : []);
}

async function checkHandoff(command: string[], partial: boolean, later: boolean) {
  const f = hookFixture(), previous = process.env.HOME;
  process.env.HOME = f.env.HOME;
  try {
    const { base, cwd, project } = f;
    const dir = captureShardDir(base, project, machineId(base).id);
    ensureShardDescriptor(base, project);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const hookFiles = () => {
      const status = readHookSpoolStatus(base);
      expect(status.complete).toBeTrue();
      return status.active.files + status.reserve.files;
    };
    const queued = () => {
      const folder = join(dir, "spool");
      return existsSync(folder) ? readdirSync(folder).filter(name => name.startsWith("spool-")).map(name => {
        const row = JSON.parse(readFileSync(join(folder, name), "utf8"));
        return [row.excerpt, row.nonce];
      }).sort() : [];
    };
    const options = { memoryDir: base, cwd, project };
    const read = () => {
      const reader = new CaptureStore({ ...options, readOnly: true });
      try { return reader.readPage({ project, limit: 8 }).rows.map(row => row.excerpt).sort(); }
      finally { reader.close(); }
    };
    const publish = async (prompt: string) => {
      const pending = await stageHookCapture(event, { cwd, prompt }, { cwd, base });
      expect(pending).toBeDefined();
      return pending!;
    };
    const first = await publish("first sample"), second = await publish("second sample");
    expect(hookFiles()).toBe(2);
    const lock = busySchema(f, dir, partial);
    try {
      await runCaptureWorker(f, command, second.name, 2, "failed");
      expect(hookFiles()).toBe(0);
      expect(lock.query("SELECT name FROM sqlite_schema WHERE name = ?").get(partial ? "rows_spool" : "rows")).toBeNull();
    } finally { lock.close(); }

    const receipts = [["first sample", first.receipt], ["second sample", second.receipt]];
    expect(queued()).toEqual(receipts);
    expect((await planHookSpoolReplay({ base })).records).toEqual([]);
    if (partial) expect(read()).toEqual([]);
    else expect(read).toThrow(/no such table: rows/);
    expect(queued()).toEqual(receipts);

    const expected = ["first sample", "second sample"];
    if (later) {
      await runCaptureWorker(f, command, (await publish("third sample")).name, 1);
      expect(hookFiles()).toBe(0);
      expected.push("third sample");
      // Before any explicit maintenance, account for every event once across
      // the committed rows and any tail left by the bounded append-time drain.
      const rows = read();
      expect(rows).toContain("third sample");
      expect([...rows, ...queued().map(([excerpt]) => excerpt)].sort()).toEqual(expected);
    }
    const remaining = queued().length;
    const writer = new CaptureStore(options);
    try {
      // Each call has a time bound. Sum explicit replay across calls.
      let drained = 0;
      for (let i = 0; i < 3 && queued().length; i++) {
        const result = writer.drain();
        expect(result.skipped).toBe(0);
        drained += result.drained;
      }
      expect(drained).toBe(remaining);
      expect(writer.drain()).toEqual({ drained: 0, skipped: 0 });
    } finally { writer.close(); }
    expect(queued()).toEqual([]);
    expect(read()).toEqual(expected);
  } finally {
    if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
    f.close();
  }
}

for (const mode of ["jit", "compiled"]) test(`#1076 ${mode} worker preserves both busy-schema captures through shard replay`, async () => {
  const temp = mkdtempSync(join(tmpdir(), "amem-handoff-"));
  try {
    const image = join(temp, "worker");
    if (mode === "compiled") {
      const build = Bun.spawnSync([process.execPath, "--no-install", "build", "--compile", "--aot",
        "--compile-executable-path=" + process.execPath, "--outfile", image, entry],
        { cwd: import.meta.dir, env: { HOME: temp, PATH: process.env.PATH }, stdout: "pipe", stderr: "pipe", timeout: 15000 });
      expect(build.exitCode, build.stderr.toString()).toBe(0);
    }
    const command = mode === "compiled" ? [image] : [process.execPath, "--smol", entry];
    for (const partial of [false, true]) for (const later of [false, true]) await checkHandoff(command, partial, later);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}, 20000);
