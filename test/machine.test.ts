import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CaptureStore } from "../src/memory/capture.ts";
import { machineId, retireAbandonedTempFiles } from "../src/memory/machine.ts";
import { realPath } from "../src/memory/platform.ts";
import { captureShardDir, ensureShardDescriptor, shardDir } from "../src/memory/shard.ts";

// #1085: both writers publish by linking a private `<file>.<pid>.<hex8>.tmp` into place and unlinking it, so a
// writer that dies in between leaves that file, and the next writer that finds the canonical record used to ignore it.
const HEX8 = "0a1b2c3d", HOUR = 60 * 60 * 1000;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function scratch(): string { const root = realPath(mkdtempSync(join(tmpdir(), "amem-temp-retire-"))); roots.push(root); return root; }
const residue = (file: string, pid: number | string, hex = HEX8): string => `${file}.${pid}.${hex}.tmp`;
let gone: number | undefined;
/** A pid whose process has exited, so the default liveness probe answers "gone" for it. */
async function gonePid(): Promise<number> {
  if (gone === undefined) { const child = Bun.spawn([process.execPath, "-e", "0"], { stdout: "ignore", stderr: "ignore" }); await child.exited; gone = child.pid; }
  return gone;
}

test("machineId retires an interrupted writer's temp file and keeps the identity it found", async () => {
  const root = scratch(), dir = join(root, "memory"); mkdirSync(dir);
  const identity = machineId(dir), file = join(dir, "machine.json"), canonical = readFileSync(file, "utf8");
  writeFileSync(join(dir, "shards.json"), "kept\n");
  const abandoned = residue(file, await gonePid()); writeFileSync(abandoned, "{}\n");
  // Every name below is outside the exact `<this file>.<pid>.<hex8>.tmp` pattern, so none of them is ours to remove.
  const unrelated = [residue(join(dir, "shards.json"), 7), `${file}.7.tmp`, `${file}.bak`, residue(file, 7, "0A1B2C3D"),
    residue(file, 7, "zzzzzzzz"), `${file}.7.${HEX8}.tmp.moved`];
  for (const path of unrelated) writeFileSync(path, "x\n");
  expect(machineId(dir)).toEqual(identity);
  expect(readFileSync(file, "utf8")).toBe(canonical);
  expect(existsSync(abandoned)).toBe(false);
  expect(readFileSync(join(dir, "shards.json"), "utf8")).toBe("kept\n");
  for (const path of unrelated) expect([path, existsSync(path)]).toEqual([path, true]);
});

test("a live writer's temp file stays until the age bound answers for a reused pid", async () => {
  const root = scratch(), dir = join(root, "memory"); mkdirSync(dir);
  const identity = machineId(dir), file = join(dir, "machine.json"), active = residue(file, process.pid);
  writeFileSync(active, "{}\n");
  expect(machineId(dir)).toEqual(identity);
  expect(existsSync(active)).toBe(true);                                    // a writer may still be linking it
  const stale = new Date(Date.now() - 25 * HOUR); utimesSync(active, stale, stale);
  expect(machineId(dir)).toEqual(identity);
  expect(existsSync(active)).toBe(false);                                   // 25 h is past the 24 h bound
});

test("ensureShardDescriptor retires a project.json temp file and the capture after it lands exactly once", async () => {
  const root = scratch(), base = join(root, "memory"), project = "example/project";
  const descriptor = ensureShardDescriptor(base, project), file = join(shardDir(base, project), "project.json");
  const canonical = readFileSync(file, "utf8"), abandoned = residue(file, await gonePid()), active = residue(file, process.pid);
  writeFileSync(abandoned, "{}\n"); writeFileSync(active, "{}\n");
  expect(ensureShardDescriptor(base, project)).toEqual(descriptor);
  expect(readFileSync(file, "utf8")).toBe(canonical);
  expect(existsSync(abandoned)).toBe(false);
  expect(existsSync(active)).toBe(true);
  // Recovery keeps the machine and shard identities, so normal publication still stores the capture once.
  const store = new CaptureStore({ memoryDir: base, project });
  try { expect(store.dir).toBe(captureShardDir(base, project, machineId(base).id)); store.append({ project, agent: "fixture", event: "UserPromptSubmit", excerpt: "after recovery" }); }
  finally { store.close(); }
  const reader = new CaptureStore({ memoryDir: base, project, readOnly: true });
  try { expect(reader.rows({ project }).map(row => row.excerpt)).toEqual(["after recovery"]); } finally { reader.close(); }
});

test("the sweep removes only exact names of a gone writer beside the file it was given", () => {
  const root = scratch(), dir = join(root, "memory"); mkdirSync(dir);
  const file = join(dir, "machine.json"), other = join(dir, "project.json");
  expect(retireAbandonedTempFiles(file)).toBe(0);                            // no canonical record: nothing to clean
  writeFileSync(other, "x\n");
  expect(retireAbandonedTempFiles(file)).toBe(0);                            // still none, and the sibling is untouched
  writeFileSync(file, JSON.stringify({ id: "a".repeat(16), label: "fixture" }) + "\n");
  const canonical = readFileSync(file, "utf8"), deadA = residue(file, 41), deadB = residue(file, 42, "ffffffff");
  for (const path of [deadA, deadB, residue(file, 43), residue(other, 44), `${file}.44.${HEX8}.tmp.bak`]) writeFileSync(path, "{}\n");
  const asked: number[] = [];
  expect(retireAbandonedTempFiles(file, { isLive: pid => { asked.push(pid); return pid === 43; } })).toBe(2);
  expect(asked.sort()).toEqual([41, 42, 43]);                                // the live writer was asked about, then kept
  expect([existsSync(deadA), existsSync(deadB)]).toEqual([false, false]);
  expect(readFileSync(file, "utf8")).toBe(canonical);
  expect(readFileSync(other, "utf8")).toBe("x\n");
  for (const path of [residue(file, 43), residue(other, 44), `${file}.44.${HEX8}.tmp.bak`]) expect([path, existsSync(path)]).toEqual([path, true]);
  const target = join(dir, "target.json"), link = residue(file, 45);
  writeFileSync(target, "{}\n"); symlinkSync(target, link); mkdirSync(residue(file, 46));
  expect(retireAbandonedTempFiles(file, { isLive: () => false })).toBe(1);    // the live writer's own file, now gone
  for (const path of [link, target, residue(file, 46)]) expect([path, existsSync(path)]).toEqual([path, true]);
});

test("the sweep reads at most its entry bound, and an injected clock answers the age bound", () => {
  const root = scratch(), dir = join(root, "memory"); mkdirSync(dir);
  const file = join(dir, "machine.json"); writeFileSync(file, JSON.stringify({ id: "b".repeat(16) }) + "\n");
  const names = Array.from({ length: 5 }, (_, index) => residue(file, 50 + index));
  for (const path of names) writeFileSync(path, "{}\n");
  expect(retireAbandonedTempFiles(file, { isLive: () => false, limit: 2 })).toBe(2);
  expect(readdirSync(dir).filter(name => name.endsWith(".tmp")).length).toBe(3);
  expect(retireAbandonedTempFiles(file, { isLive: () => false, limit: 0 })).toBe(0);
  expect(readdirSync(dir).filter(name => name.endsWith(".tmp")).length).toBe(3);
  // A live pid is still retired once its file is past the bound, and the default bound is 24 h.
  const live = names.filter(path => existsSync(path)).sort()[0]!;
  expect(retireAbandonedTempFiles(file, { isLive: () => true, maxAgeMs: HOUR, now: Date.now() })).toBe(0);
  expect(existsSync(live)).toBe(true);
  expect(retireAbandonedTempFiles(file, { isLive: () => true, maxAgeMs: HOUR, now: Date.now() + 2 * HOUR })).toBe(3);
});

test("concurrent writers on a fresh home agree on one identity and leave no temp file", async () => {
  const root = scratch(), base = join(root, "memory"), project = "example/project";
  const script = join(root, "writer.ts");
  writeFileSync(script, `import { machineId } from ${JSON.stringify(resolve(import.meta.dir, "../src/memory/machine.ts"))};
import { ensureShardDescriptor } from ${JSON.stringify(resolve(import.meta.dir, "../src/memory/shard.ts"))};
const base = process.argv[2]!;
process.stdout.write(JSON.stringify({ machine: machineId(base).id, key: ensureShardDescriptor(base, ${JSON.stringify(project)}).key }));`);
  const children = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, script, base], { stdout: "pipe", stderr: "pipe" }));
  const answers: { machine: string; key: string }[] = [];
  for (const child of children) {
    const printed = await new Response(child.stdout).text(), errors = await new Response(child.stderr).text(), exit = await child.exited;
    expect([exit, errors]).toEqual([0, ""]); answers.push(JSON.parse(printed));
  }
  expect(new Set(answers.map(answer => answer.machine)).size).toBe(1);
  expect(answers.every(answer => answer.key === project)).toBe(true);
  const identity = JSON.parse(readFileSync(join(base, "machine.json"), "utf8")) as { id: string };
  expect(identity.id).toBe(answers[0]!.machine);
  expect(readdirSync(base).filter(name => name.endsWith(".tmp"))).toEqual([]);
  expect(readdirSync(shardDir(base, project)).filter(name => name.endsWith(".tmp"))).toEqual([]);
});
