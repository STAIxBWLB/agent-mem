import { expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { memoryProjectKey } from "../../src/memory/project.ts";
import { MemoryStore, RECALL_BUSY_MESSAGE, READ_BUDGET_MS } from "../../src/memory/store.ts";
import { note } from "./sync-placement-inventory.ts";

export function legacy() {
  const cwd = mkdtempSync(join(tmpdir(), "amem-904-")), home = join(cwd, "memory"), project = memoryProjectKey(cwd);
  process.env.AMEM_HOME = home;
  const store = new MemoryStore({ memoryDir: home });
  try {
    store.note(note("inventory", project));
    const goal = store.goal({ project, scope: "project", title: "public goal", milestones: [], dependsOn: [], actor: "person" });
    return { cwd, home, project, goal, close: () => rmSync(cwd, { recursive: true, force: true }) };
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
      await boundedBusy(read);
    } finally { release(); }
  } finally { child.stdin.end(); if (child.exitCode === null) child.kill(); await child.exited; }
}

export async function boundedBusy(read: () => unknown) {
  const start = performance.now();
  const out = await Promise.resolve().then(read).then(() => "answered", (error: Error) => error.message);
  const elapsed = performance.now() - start;
  expect(out).toBe(RECALL_BUSY_MESSAGE);
  expect(elapsed).toBeLessThan(READ_BUDGET_MS + 225);
}
