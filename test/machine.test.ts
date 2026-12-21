import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CaptureStore } from "../src/memory/capture.ts";
import { machineId, retireAbandonedTempFiles } from "../src/memory/machine.ts";
import { realPath } from "../src/memory/platform.ts";
import { captureShardDir, shardDir } from "../src/memory/shard.ts";
import { openWorkListStoreIfPresent, WorkListStore } from "../src/memory/work-lists.ts";

// #1085: both writers publish by linking a private `<file>.<pid>.<hex8>.tmp` into place and unlinking it, so a writer
// that dies in between leaves that file behind. The work-list writer open is the non-hook point that sweeps them.
const HEX8 = "0a1b2c3d", HOUR = 60 * 60 * 1000, PROJECT = "example/project";
const roots: string[] = [], stores: WorkListStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) { try { store.close(); } catch { /* already closed */ } }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function scratch(): string { const root = realPath(mkdtempSync(join(tmpdir(), "amem-temp-retire-"))); roots.push(root); return root; }
/** A work-list writer open: the first write-side open past the hooks, which is where the sweep runs. */
function writer(base: string, project = PROJECT): WorkListStore {
  const store = new WorkListStore({ base, project, policy: () => true });
  stores.push(store);
  return store;
}
const residue = (file: string, pid: number | string, hex = HEX8): string => `${file}.${pid}.${hex}.tmp`;
let gone: number | undefined;
/** A pid whose process has exited, so the default liveness probe answers "gone" for it. */
async function gonePid(): Promise<number> {
  if (gone === undefined) { const child = Bun.spawn([process.execPath, "-e", "0"], { stdout: "ignore", stderr: "ignore" }); await child.exited; gone = child.pid; }
  return gone;
}

test("a work-list writer open retires an interrupted writer's machine.json temp file and keeps the identity it found", async () => {
  const base = join(scratch(), "memory"), identity = machineId(base), file = join(base, "machine.json");
  const canonical = readFileSync(file, "utf8");
  writeFileSync(join(base, "shards.json"), "kept\n");
  const abandoned = residue(file, await gonePid()); writeFileSync(abandoned, "{}\n");
  // Every name below is outside the exact `<this file>.<pid>.<hex8>.tmp` pattern, so none of them is ours to remove.
  const unrelated = [residue(join(base, "shards.json"), 7), `${file}.7.tmp`, `${file}.bak`, residue(file, 7, "0A1B2C3D"),
    residue(file, 7, "zzzzzzzz"), `${file}.7.${HEX8}.tmp.moved`];
  for (const path of unrelated) writeFileSync(path, "x\n");
  writer(base);
  expect(machineId(base)).toEqual(identity);
  expect(readFileSync(file, "utf8")).toBe(canonical);
  expect(existsSync(abandoned)).toBe(false);
  expect(readFileSync(join(base, "shards.json"), "utf8")).toBe("kept\n");
  for (const path of unrelated) expect([path, existsSync(path)]).toEqual([path, true]);
});

test("a live writer's temp file stays until the age bound answers for a reused pid", async () => {
  const base = join(scratch(), "memory"), identity = machineId(base), file = join(base, "machine.json");
  const active = residue(file, process.pid); writeFileSync(active, "{}\n");
  writer(base);
  expect(machineId(base)).toEqual(identity);
  expect(existsSync(active)).toBe(true);                                    // a writer may still be linking it
  const stale = new Date(Date.now() - 25 * HOUR); utimesSync(active, stale, stale);
  writer(base);
  expect(machineId(base)).toEqual(identity);
  expect(existsSync(active)).toBe(false);                                   // 25 h is past the 24 h bound
});

test("a temp file whose writer cannot be asked stays, because unknown liveness is never gone", async () => {
  const base = join(scratch(), "memory"), identity = machineId(base), file = join(base, "machine.json");
  const canonical = readFileSync(file, "utf8");
  // Pid 1 is a writer this user may not probe, the sandbox and EPERM case: the default probe answers "unknown" for it.
  const unclear = residue(file, 1); writeFileSync(unclear, "{}\n");
  writer(base);
  expect(machineId(base)).toEqual(identity);
  expect(readFileSync(file, "utf8")).toBe(canonical);
  expect(existsSync(unclear)).toBe(true);
});

test("a fresh home retires the machine.json temp file of a writer that died before linking it", async () => {
  const base = join(scratch(), "memory"), file = join(base, "machine.json");
  mkdirSync(base);                                                          // the home exists, but no writer ever published an identity
  const abandoned = residue(file, await gonePid()); writeFileSync(abandoned, "{}\n");
  writer(base);                                                             // machineId makes the record, then the sweep runs
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ id: expect.any(String) });
  expect(existsSync(abandoned)).toBe(false);
});

test("a work-list writer open retires a project.json temp file and the capture after it lands exactly once", async () => {
  const base = join(scratch(), "memory");
  writer(base);
  const file = join(shardDir(base, PROJECT), "project.json"), canonical = readFileSync(file, "utf8");
  const abandoned = residue(file, await gonePid()), active = residue(file, process.pid);
  writeFileSync(abandoned, "{}\n"); writeFileSync(active, "{}\n");
  writer(base);
  expect(readFileSync(file, "utf8")).toBe(canonical);
  expect(existsSync(abandoned)).toBe(false);
  expect(existsSync(active)).toBe(true);
  // Recovery keeps the machine and shard identities, so normal publication still stores the capture once.
  const store = new CaptureStore({ memoryDir: base, project: PROJECT });
  try { expect(store.dir).toBe(captureShardDir(base, PROJECT, machineId(base).id)); store.append({ project: PROJECT, agent: "fixture", event: "UserPromptSubmit", excerpt: "after recovery" }); }
  finally { store.close(); }
  const reader = new CaptureStore({ memoryDir: base, project: PROJECT, readOnly: true });
  try { expect(reader.rows({ project: PROJECT }).map(row => row.excerpt)).toEqual(["after recovery"]); } finally { reader.close(); }
});

test("an existing-only open, the shape the hooks take, leaves both writers' temp files alone", async () => {
  const base = join(scratch(), "memory");
  writer(base);                                                            // a real log now exists, so the reader opens
  const machine = join(base, "machine.json"), project = join(shardDir(base, PROJECT), "project.json");
  const abandoned = [residue(machine, await gonePid()), residue(project, await gonePid())];
  for (const path of abandoned) writeFileSync(path, "{}\n");
  const reader = openWorkListStoreIfPresent({ base, project: PROJECT, policy: () => true });
  expect(reader).toBeDefined();
  if (reader) stores.push(reader);
  for (const path of abandoned) expect([path, existsSync(path)]).toEqual([path, true]);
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
  const base = join(scratch(), "memory"), script = join(scratch(), "writer.ts");
  writeFileSync(script, `import { WorkListStore } from ${JSON.stringify(resolve(import.meta.dir, "../src/memory/work-lists.ts"))};
import { machineId } from ${JSON.stringify(resolve(import.meta.dir, "../src/memory/machine.ts"))};
const base = process.argv[2]!;
const store = new WorkListStore({ base, project: ${JSON.stringify(PROJECT)}, policy: () => true });
try { process.stdout.write(JSON.stringify({ machine: machineId(base).id })); } finally { store.close(); }`);
  const children = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, script, base], { stdout: "pipe", stderr: "pipe" }));
  const answers: { machine: string }[] = [];
  for (const child of children) {
    const printed = await new Response(child.stdout).text(), errors = await new Response(child.stderr).text(), exit = await child.exited;
    expect([exit, errors]).toEqual([0, ""]); answers.push(JSON.parse(printed));
  }
  expect(new Set(answers.map(answer => answer.machine)).size).toBe(1);
  const identity = JSON.parse(readFileSync(join(base, "machine.json"), "utf8")) as { id: string };
  expect(identity.id).toBe(answers[0]!.machine);
  const descriptor = JSON.parse(readFileSync(join(shardDir(base, PROJECT), "project.json"), "utf8")) as { key: string };
  expect(descriptor.key).toBe(PROJECT);
  expect(readdirSync(base).filter(name => name.endsWith(".tmp"))).toEqual([]);
  expect(readdirSync(shardDir(base, PROJECT)).filter(name => name.endsWith(".tmp"))).toEqual([]);
});

/** A loader fault rewrites one writer's link anchor, so a real writer stops between its link and its unlink. */
function faultLoader(root: string, target: RegExp, injected: string): string {
  const file = join(root, `fault-${readdirSync(root).length}.ts`);
  writeFileSync(file, `import { existsSync, readFileSync, writeFileSync } from "node:fs";
(globalThis as any).__amemTempFault = (tmp: string) => { ${injected} };
Bun.plugin({ name: "temp-writer-fault", setup(build) {
  build.onLoad({ filter: ${target.toString()} }, ({ path }) => {
    const anchor = "try { linkSync(tmp, file);";
    const source = readFileSync(path, "utf8");
    if (source.split(anchor).length !== 2) throw Error("temp writer fault anchor changed");
    return { loader: "ts", contents: source.replace(anchor, anchor + " (globalThis as any).__amemTempFault?.(tmp);") };
  });
} });`);
  return file;
}
function spawnWriter(root: string, name: string, body: string, loader: string, args: string[]) {
  const script = join(root, name);
  writeFileSync(script, body);
  return Bun.spawn([process.execPath, "--preload", loader, script, ...args], { stdout: "pipe", stderr: "pipe" });
}

test("one write-side open retires a stale temp behind more than 64 names within the first 1024", async () => {
  const base = join(scratch(), "memory"), file = join(base, "machine.json");
  mkdirSync(base);
  writeFileSync(file, JSON.stringify({ id: "d".repeat(16) }) + "\n");
  writer(base).close();
  // APFS lists a directory in name-hash order, not in creation order, so padding cannot lift a temp whose hash sorts
  // among the first names (#797: one residue name stayed at 59 after 1000 pad files on hosted macOS). Each attempt
  // measures its own name, keeps the first one readdir lists past the 64-name window and otherwise removes it for
  // another hex8, which names the same exact temp shape and asks the liveness probe about the same gone pid.
  let abandoned = "", position = -1;
  for (let attempt = 0; attempt < 16; attempt++) {
    abandoned = residue(file, await gonePid(), (0x10000000 + attempt).toString(16));
    writeFileSync(abandoned, "{}\n");
    const name = abandoned.slice(base.length + 1);
    for (let pad = readdirSync(base).length; pad < 1000 && readdirSync(base).indexOf(name) <= 64; pad++) {
      writeFileSync(join(base, `pad-${pad}.json`), "x\n");
    }
    position = readdirSync(base).indexOf(name);
    if (position > 64) break;
    rmSync(abandoned);                                                     // this name sorts inside the first 64: try another
  }
  expect(position).toBeGreaterThan(64);
  expect(position).toBeLessThan(1024);
  expect(retireAbandonedTempFiles(file, { entries: 2 })).toBe(0);
  expect(existsSync(abandoned)).toBe(true);
  writer(base).close();
  expect(existsSync(abandoned)).toBe(false);
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ id: "d".repeat(16) });
});

test("a zero entry budget reads nothing, so the per-call read bound is its own option", () => {
  const dir = join(scratch(), "memory"); mkdirSync(dir);
  const file = join(dir, "machine.json"); writeFileSync(file, JSON.stringify({ id: "c".repeat(16) }) + "\n");
  const abandoned = residue(file, 60); writeFileSync(abandoned, "{}\n");
  expect(retireAbandonedTempFiles(file, { isLive: () => false, entries: 0 })).toBe(0);
  expect(existsSync(abandoned)).toBe(true);
  expect(retireAbandonedTempFiles(file, { isLive: () => false, entries: 1024 })).toBe(1);
  expect(existsSync(abandoned)).toBe(false);
});

test("a real machineId writer killed between its link and its unlink leaves residue the next write retires", async () => {
  const root = scratch(), base = join(root, "memory"), marker = join(root, "linked-machine-temp"), file = join(base, "machine.json");
  const loader = faultLoader(root, /[/]machine\.ts$/, `writeFileSync(${JSON.stringify(marker)}, tmp); process.kill(process.pid, "SIGKILL");`);
  const child = spawnWriter(root, "killed-machine-writer.ts", `import { machineId } from ${JSON.stringify(resolve(import.meta.dir, "../src/memory/machine.ts"))};
process.stdout.write(JSON.stringify(machineId(process.argv[2]!)));`, loader, [base]);
  const exit = await child.exited, errors = await new Response(child.stderr).text();
  expect([exit === 0, child.signalCode, errors]).toEqual([false, "SIGKILL", ""]);
  const abandoned = readFileSync(marker, "utf8"), canonical = readFileSync(file, "utf8");
  expect([abandoned.startsWith(`${file}.${child.pid}.`), abandoned.endsWith(".tmp"), existsSync(abandoned)]).toEqual([true, true, true]);
  writer(base);                                                              // the next write-side open sweeps it
  expect(existsSync(abandoned)).toBe(false);
  expect(readFileSync(file, "utf8")).toBe(canonical);
  expect(machineId(base).id).toBe((JSON.parse(canonical) as { id: string }).id);
});

test("a real ensureShardDescriptor writer killed between its link and its unlink leaves residue the next write retires", async () => {
  const root = scratch(), base = join(root, "memory"), marker = join(root, "linked-project-temp"), file = join(shardDir(base, PROJECT), "project.json");
  const loader = faultLoader(root, /[/]shard\.ts$/, `writeFileSync(${JSON.stringify(marker)}, tmp); process.kill(process.pid, "SIGKILL");`);
  const child = spawnWriter(root, "killed-shard-writer.ts", `import { ensureShardDescriptor } from ${JSON.stringify(resolve(import.meta.dir, "../src/memory/shard.ts"))};
process.stdout.write(JSON.stringify(ensureShardDescriptor(process.argv[2]!, process.argv[3]!)));`, loader, [base, PROJECT]);
  const exit = await child.exited, errors = await new Response(child.stderr).text();
  expect([exit === 0, child.signalCode, errors]).toEqual([false, "SIGKILL", ""]);
  const abandoned = readFileSync(marker, "utf8"), canonical = readFileSync(file, "utf8");
  expect([abandoned.startsWith(`${file}.${child.pid}.`), existsSync(abandoned)]).toEqual([true, true]);
  writer(base);
  expect(existsSync(abandoned)).toBe(false);
  expect(readFileSync(file, "utf8")).toBe(canonical);
});

test("a live writer's own temp file is never retired while its process runs", async () => {
  const root = scratch(), base = join(root, "memory"), marker = join(root, "held-machine-temp"), release = join(root, "release-writer"), file = join(base, "machine.json");
  const held = `writeFileSync(${JSON.stringify(marker)}, tmp); const end = Date.now() + 5000;
while (!existsSync(${JSON.stringify(release)}) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
if (!existsSync(${JSON.stringify(release)})) throw Error("release absent");`;
  const loader = faultLoader(root, /[/]machine\.ts$/, held);
  const child = spawnWriter(root, "held-machine-writer.ts", `import { machineId } from ${JSON.stringify(resolve(import.meta.dir, "../src/memory/machine.ts"))};
process.stdout.write(JSON.stringify(machineId(process.argv[2]!)));`, loader, [base]);
  try {
    const until = Date.now() + 3000;
    while (!existsSync(marker) && Date.now() < until) await Bun.sleep(5);
    expect(existsSync(marker), "the writer reached its link").toBe(true);
    const temporary = readFileSync(marker, "utf8"), canonical = readFileSync(file, "utf8");
    writer(base);                                                            // the sweep runs while that writer lives
    expect([temporary, existsSync(temporary)]).toEqual([temporary, true]);
    expect(readFileSync(file, "utf8")).toBe(canonical);
    writeFileSync(release, "go");
    expect(await child.exited).toBe(0);
    expect(existsSync(temporary)).toBe(false);                               // its own finally removes it after the release
    expect(readFileSync(file, "utf8")).toBe(canonical);
  } finally { try { child.kill("SIGKILL"); } catch { /* already exited */ } await child.exited; }
});
