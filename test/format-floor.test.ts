import { afterEach, expect, test } from "bun:test";
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runCli } from "../src/cli.ts";
import { drainHookCaptures, stageHookCapture } from "../src/hook-spool.ts";
import { CandidateStore } from "../src/memory/candidates.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { assertFormatFloor, FORMAT_SURFACES, FORMATS_FILE, PREFERENCE_MIN_READER, readFormatFloors } from "../src/memory/formats.ts";
import { MemoryStore, openShardStore } from "../src/memory/store.ts";
import { syncMemory } from "../src/memory/sync.ts";
import { WorkListStore } from "../src/memory/work-lists.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";

// #199 AC5: a reader below a floor recorded in the home refuses with a named reason and writes nothing.
const fixtures: ReturnType<typeof hookFixture>[] = [], originalHome = process.env.HOME;
afterEach(() => { if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome; for (const f of fixtures.splice(0)) f.close(); });
function fixture() { const f = hookFixture(); fixtures.push(f); process.env.HOME = f.env.HOME; mkdirSync(f.base, { recursive: true }); return f; }
function snapshot(dir: string): string[] {
  const rows: string[] = [];
  const walk = (at: string) => { for (const name of readdirSync(at).sort()) { const file = join(at, name), stat = lstatSync(file);
    rows.push(`${file} ${stat.mode} ${stat.isDirectory() ? "dir" : `${stat.size} ${stat.mtimeMs} ${readFileSync(file).toString("base64")}`}`); if (stat.isDirectory()) walk(file); } };
  walk(dir); return rows;
}
const floor = (base: string, records: unknown) => writeFileSync(join(base, FORMATS_FILE), JSON.stringify(records));
const note = (project: string) => ({ op: "note" as const, project, scope: "project" as const, tier: "long" as const, kind: "finding" as const, peer: "person", text: "floor fixture", about: [], source: "person" as const });
const input = (cwd: string) => ({ cwd, hook_event_name: "PostToolUse", prompt: "floor", tool_name: "Read", tool_input: { file_path: "a.ts" } });

test("every surface below its floor refuses with format_floor and leaves the home byte for byte as it was", async () => {
  const f = fixture(), project = memoryProjectKey(f.cwd);
  const seed = new MemoryStore({ memoryDir: f.base, screen: () => "keep" }); seed.note(note(project));
  const open = seed; // a handle opened before the floor existed: sync still checks at its own start
  expect(await stageHookCapture("PostToolUse", input(f.cwd), { cwd: f.cwd, base: f.base })).toBeDefined();
  floor(f.base, [{ surface: "home", minReader: "99.0.0", since: "2026-11-01" }]);
  const before = snapshot(f.base);
  const refusals: [string, () => unknown][] = [
    ["curated", () => new MemoryStore({ memoryDir: f.base })],
    ["curated", () => openShardStore({ memoryDir: f.base, project })],
    ["capture", () => new CaptureStore({ memoryDir: f.base, project })],
    ["candidates", () => new CandidateStore({ memoryDir: f.base })],
    ["work-lists", () => new WorkListStore({ base: f.base, project, policy: () => true })],
  ];
  for (const [surface, run] of refusals) {
    let error: unknown; try { run(); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ code: "format_floor", floor: { surface: "home", minReader: "99.0.0", since: "2026-11-01" } });
    expect((error as Error).message).toContain(`below the ${surface} format floor 99.0.0 (since 2026-11-01)`);
  }
  await expect(syncMemory(open, { remote: join(f.base, "no-remote") })).rejects.toMatchObject({ code: "format_floor" });
  // Hooks never deny: below the floor they stage, drain and maintain nothing.
  expect(await stageHookCapture("PostToolUse", input(f.cwd), { cwd: f.cwd, base: f.base })).toBeUndefined();
  expect(await drainHookCaptures({ cwd: f.cwd, base: f.base, project }, () => { throw Error("nothing is drained below the floor"); })).toEqual({ captured: [], blocked: 1 });
  expect(snapshot(f.base)).toEqual(before);
  open.close();
});

test("#584: the preference floor refusal names a command that records the required floor", async () => {
  const f = fixture(), project = memoryProjectKey(f.cwd);
  const store = new MemoryStore({ memoryDir: f.base });
  let refusal = "";
  try {
    store.note({ ...note(project), kind: "preference" });
  } catch (error) {
    refusal = (error as Error).message;
  } finally { store.close(); }
  const command = refusal.match(/amem formats raise curated [0-9.]+ --confirm/)?.[0];
  expect(command).toBe(`amem formats raise curated ${PREFERENCE_MIN_READER} --confirm`);
  const prior = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.base;
  try {
    await runCli(command!.split(" ").slice(1), { cwd: f.cwd, env: {}, processTable: () => "" });
    expect(readFormatFloors(f.base)).toEqual([expect.objectContaining({ surface: "curated", minReader: PREFERENCE_MIN_READER })]);
  } finally {
    if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior;
  }
});

test("a floor names one surface; at or below this version, or for another surface, it does not refuse", () => {
  const f = fixture(), version = (JSON.parse(readFileSync(resolve(import.meta.dir, "../package.json"), "utf8")) as { version: string }).version;
  floor(f.base, [{ surface: "candidates", minReader: "99.0.0", since: "2026-11-01" }, { surface: "curated", minReader: version, since: "2026-11-01" }, { surface: "a-future-surface", minReader: "99.0.0", since: "2026-11-01" }]);
  expect(() => assertFormatFloor(f.base, "candidates")).toThrow("below the candidates format floor 99.0.0");
  for (const surface of FORMAT_SURFACES.filter(name => name !== "candidates")) expect(() => assertFormatFloor(f.base, surface)).not.toThrow();
  new MemoryStore({ memoryDir: f.base }).close();
  expect(readFormatFloors(f.base)).toHaveLength(3); // this package reads the file and never rewrites it
});

test("a floor file this version cannot read refuses as format_floor_unreadable", () => {
  const f = fixture();
  for (const text of ["not json", "{}", JSON.stringify([{ surface: "curated", minReader: "next", since: "x" }]), JSON.stringify([{ surface: "curated" }])]) {
    writeFileSync(join(f.base, FORMATS_FILE), text);
    expect(() => assertFormatFloor(f.base, "curated")).toThrow(expect.objectContaining({ code: "format_floor_unreadable" }));
  }
});

test("only amem formats raise writes formats.json; every other reference only reads it (#431)", () => {
  const src = resolve(import.meta.dir, "../src"), offenders: string[] = [];
  const walk = (dir: string) => { for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) walk(file); else if (/\.ts$/.test(entry.name) && entry.name !== "formats.ts" && /formats\.json|FORMATS_FILE/.test(readFileSync(file, "utf8"))) offenders.push(file);
  } };
  walk(src);
  // These readers watch or require the person-authored floor; none raises it.
  const readers = [join(src, "memory", "profile-revision.ts"), join(src, "ui", "inbox.ts"), join(src, "sync-placement-writer-context.ts"), join(src, "memory", "sync-placement-prerequisites.ts"), join(src, "memory", "sync-placement-checkpoint-person.ts"), join(src, "commands-table.ts")];
  expect(offenders.sort()).toEqual([...readers, join(src, "memory", "formats-raise.ts")].sort());
  for (const reader of readers) expect(readFileSync(reader, "utf8")).not.toMatch(/writeFile|writeSync|appendFile|renameSync|linkSync|truncate|chmod|mkdir|unlink|rmSync/);
  expect(readFileSync(join(src, "memory", "formats.ts"), "utf8")).not.toMatch(/writeFileSync|writeSync|appendFileSync|renameSync|linkSync/);
});

test("doctor refuses as a whole when any surface it reads has a floor above this release", async () => {
  for (const surface of ["capture", "candidates", "work-lists", "curated", "home"]) {
    const f = fixture(), project = memoryProjectKey(f.cwd);
    const seed = new MemoryStore({ memoryDir: f.base, screen: () => "keep" }); seed.note(note(project)); seed.close();
    new CandidateStore({ memoryDir: f.base }).close?.();
    floor(f.base, [{ surface, minReader: "99.0.0", since: "2026-11-01" }]);
    const before = snapshot(f.base);
    const prior = process.env.AMEM_HOME; process.env.AMEM_HOME = f.base;
    try { await expect(runCli(["doctor", "--json"], { cwd: f.cwd, env: { ...process.env, CLAUDECODE: undefined } })).rejects.toThrow("format floor 99.0.0"); }
    finally { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; }
    expect(snapshot(f.base)).toEqual(before);
  }
});

test("a running release compares its own version even after its package.json is replaced in place", () => {
  const f = fixture(), root = join(f.root, "release"); mkdirSync(join(root, "src", "memory"), { recursive: true });
  copyFileSync(resolve(import.meta.dir, "../src/memory/formats.ts"), join(root, "src", "memory", "formats.ts"));
  copyFileSync(resolve(import.meta.dir, "../src/memory/purge-intent.ts"), join(root, "src", "memory", "purge-intent.ts"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@staix/agent-mem", version: "0.17.0" }));
  const code = `const m = await import(${JSON.stringify(join(root, "src", "memory", "formats.ts"))});
    require("node:fs").writeFileSync(${JSON.stringify(join(root, "package.json"))}, JSON.stringify({ name: "@staix/agent-mem", version: "99.0.0" }));
    require("node:fs").writeFileSync(${JSON.stringify(join(f.base, FORMATS_FILE))}, JSON.stringify([{ surface: "curated", minReader: "99.0.0", since: "2026-11-01" }]));
    try { m.assertFormatFloor(${JSON.stringify(f.base)}, "curated"); console.log("allowed"); } catch (e) { console.log(e.code, e.floor.reader); }`;
  const result = Bun.spawnSync([process.execPath, "-e", code], { stdout: "pipe", stderr: "pipe" });
  expect(result.stderr.toString()).toBe("");
  expect(result.stdout.toString().trim()).toBe("format_floor 0.17.0");
});


test("placement home-floor refusal names preview, confirmation and approval without actor gating", async () => {
  const { PlacementHomeFloorError } = await import("../src/memory/sync-placement-prerequisites.ts");
  const text = new PlacementHomeFloorError("0.22.0").message;
  expect(text).toContain("amem formats raise home 0.22.0"); expect(text).toContain("--confirm");
  expect(text).toContain("exact command is approved"); expect(text).toContain("amem migrate --sync-placement --dry-run");
  expect(text).not.toMatch(/have the person|person-authored/i);
});

// #656: the floor memo is keyed by the file path and its stat stamp; any change is read again, and a parsed copy never aliases the cache.
test("#656: readFormatFloors reuses a parse only while the file is unchanged", () => {
  const f = fixture(), other = fixture();
  expect(readFormatFloors(f.base)).toBeUndefined();
  floor(f.base, [{ surface: "sync", minReader: "0.1.0", since: "2026-11-01" }]);
  const first = readFormatFloors(f.base)!; expect(first).toEqual([{ surface: "sync", minReader: "0.1.0", since: "2026-11-01" }]);
  first[0]!.minReader = "9.9.9"; expect(readFormatFloors(f.base)![0]!.minReader).toBe("0.1.0");
  floor(f.base, [{ surface: "sync", minReader: "0.1.0", since: "2026-11-01" }, { surface: "home", minReader: "99.0.0", since: "2026-11-02" }]);
  expect(readFormatFloors(f.base)).toHaveLength(2);
  expect(() => assertFormatFloor(f.base, "sync")).toThrow();
  expect(readFormatFloors(other.base)).toBeUndefined(); // another home never sees this entry
  writeFileSync(join(f.base, FORMATS_FILE), "not json");
  expect(() => readFormatFloors(f.base)).toThrow();
});
