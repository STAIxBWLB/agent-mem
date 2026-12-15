import { expect, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { realPath } from "../../src/memory/platform.ts";
import { memoryProjectKey } from "../../src/memory/project.ts";
import { readDeadline } from "../../src/memory/read-deadline.ts";
import { MemoryStore, RECALL_BUSY_MESSAGE, READ_BUDGET_MS } from "../../src/memory/store.ts";
import { note } from "./sync-placement-inventory.ts";

export function legacy() {
  const cwd = mkdtempSync(join(tmpdir(), "amem-904-")), home = join(cwd, "memory"), project = memoryProjectKey(cwd);
  process.env.AMEM_HOME = home;
  const store = new MemoryStore({ memoryDir: home });
  try {
    const noteId = store.note(note("inventory", project));
    const goal = store.goal({ project, scope: "project", title: "public goal", milestones: [], dependsOn: [], actor: "person" });
    return { cwd, home, project, noteId, goal, close: () => rmSync(cwd, { recursive: true, force: true }) };
  } finally { store.close(); }
}

export function hold(file: string) {
  const db = new Database(file, { create: true });
  db.run("BEGIN IMMEDIATE");
  return () => { db.run("ROLLBACK"); db.close(); };
}

// The first writer releases its real lock during the synchronous read. The
// second stays locked. Only the read itself is timed, excluding child startup.
export async function consecutive(first: string, second: string, read: () => unknown) {
  const child = Bun.spawn([process.execPath, "-e", `
    import { Database } from "bun:sqlite";
    const db = new Database(${JSON.stringify(first)});
    db.run("BEGIN IMMEDIATE");
    console.log("ready");
    await new Promise(resolve => process.stdin.once("data", resolve));
    await Bun.sleep(310);
    db.run("ROLLBACK"); db.close();
    process.exit(0);
  `], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  try {
    const ready = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(ready.value).trim()).toBe("ready");
    const release = hold(second);
    try {
      child.stdin.write("go\n"); child.stdin.flush();
      return await boundedBusy(read, realPath(first));
    } finally { release(); }
  } finally { child.stdin.end(); if (child.exitCode === null) child.kill(); await child.exited; }
}

// Check what SQLite was allowed to wait, independently of filesystem work and
// scheduling. Observe the first writer before it releases and the failed BEGIN
// before its timeout is restored. Lease cleanup keeps its normal writer wait.
export async function boundedBusy(read: () => unknown, first?: string): Promise<number> {
  const transaction = Database.prototype.transaction, sleep = Atomics.wait;
  let deadline: number | undefined;
  const observe = (ms: number) => {
    const current = readDeadline();
    deadline ??= current;
    return { at: performance.now(), deadline: current, ms };
  };
  const waits: ReturnType<typeof observe>[] = [];
  let initial: ReturnType<typeof observe> | undefined;
  const transactions = spyOn(Database.prototype, "transaction").mockImplementation(function (this: Database, fn) {
    const tx = transaction.call(this, fn);
    deadline ??= readDeadline();
    const immediate = (...args: unknown[]) => {
      const sample = observe((this.query("PRAGMA busy_timeout").get() as { timeout: number }).timeout);
      if (first && !initial && realPath(this.filename) === first) initial = sample;
      try { return tx.immediate(...args); }
      catch (error) {
        if ((error as { code?: string }).code?.startsWith("SQLITE_BUSY")) waits.push(sample);
        throw error;
      }
    };
    return Object.assign(tx.bind(this), { deferred: tx.deferred, exclusive: tx.exclusive, immediate });
  } as typeof transaction);
  const sleeps = spyOn(Atomics, "wait").mockImplementation(((...args: Parameters<typeof sleep>) => {
    waits.push(observe(args[3] ?? Infinity));
    return Reflect.apply(sleep, Atomics, args);
  }) as typeof sleep);
  const start = performance.now();
  try {
    const out = await Promise.resolve().then(read).then(() => "answered", (error: Error) => error.message);
    expect(performance.now() - start).toBeLessThan(3000); // Catch long waits outside SQLite too.
    expect(out).toBe(RECALL_BUSY_MESSAGE);
    expect(deadline).toBeDefined();
    expect(waits.length).toBeGreaterThan(0);
    if (first) { expect(initial).toBeDefined(); waits.unshift(initial!); }
    for (const wait of waits) {
      expect(wait.deadline).toBe(deadline);
      expect(wait.ms).toBeLessThanOrEqual(READ_BUDGET_MS);
      // Allow a scheduling gap between setting the timeout and sampling it.
      expect(wait.ms).toBeLessThanOrEqual(Math.max(0, deadline! - wait.at) + 25);
    }
    return deadline!;
  } finally { transactions.mockRestore(); sleeps.mockRestore(); }
}
