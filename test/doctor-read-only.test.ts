import { afterEach, describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hookFixture } from "./fakes/hooks-fixture.ts";
import { homeSnapshot } from "./home-snapshot.ts";
import { runCli } from "../src/cli.ts";
import { INDEX_SNAPSHOT_UNAVAILABLE } from "../src/memory/doctor.ts";
import { indexFileName } from "../src/memory/index-file.ts";
import { shardDir } from "../src/memory/shard.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { MemoryStore, openShardStore } from "../src/memory/store.ts";

// #1041: `amem doctor` is a read of the memory home. It creates, removes, resizes and replaces no file there; an existing full
// -shm may have its WAL-index contents rewritten. Each case runs in its own fresh home with its own whole-home snapshot.
const clean: (() => void)[] = [];
const oldHome = process.env.HOME, oldAmem = process.env.AMEM_HOME;
afterEach(() => {
  process.env.HOME = oldHome;
  if (oldAmem === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = oldAmem;
  for (const close of clean.splice(0).reverse()) close();
});

type Layout = "shared-v1" | "split";
type Shape = "closed" | "walFrames" | "walFramesShortShm" | "fullShm" | "shortShm" | "liveWriter";
const note = (project: string, text: string) => ({ op: "note" as const, project, scope: "project" as const, tier: "long" as const, kind: "contract" as const, text, peer: "person" as const, source: "person" as const, about: [] });

/** A writer of this home in its own process (see fakes/index-writer-child.ts); resolves once its work is committed. */
async function child(f: ReturnType<typeof hookFixture>, layout: Layout, mode: "note" | "shm" | "delete", arg: string) {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "fakes", "index-writer-child.ts"), layout, f.project, mode, arg],
    { env: { ...f.env, AMEM_HOME: f.base }, stdout: "pipe", stderr: "inherit" });
  clean.push(() => proc.kill(9));
  const reader = proc.stdout.getReader();
  let out = "";
  while (!out.includes("ready")) { const { value, done } = await reader.read(); if (done) throw new Error("index writer child exited early"); out += new TextDecoder().decode(value); }
  // The child's store finishes its own deferred index work after "ready": wait until the home holds still before measuring.
  for (let prev = homeSnapshot(f.base, { hash: true }), quiet = 0; quiet < 3;) {
    await Bun.sleep(100);
    const now = homeSnapshot(f.base, { hash: true });
    quiet = Bun.deepEquals(prev, now) ? quiet + 1 : 0; prev = now;
  }
  return { kill: async () => { proc.kill(9); await proc.exited; } };
}

async function shaped(layout: Layout, shape: Shape) {
  const f = hookFixture(); clean.push(f.close);
  process.env.HOME = f.env.HOME; process.env.AMEM_HOME = f.base;
  new MemoryStore({ memoryDir: f.base, deferPromotions: true }).close();
  if (layout === "split") await migrateShards({ memoryDir: f.base, mode: "apply", authorizedPerson: true, tty: true });
  const open = () => layout === "split" ? openShardStore({ memoryDir: f.base, project: f.project, deferPromotions: true }) : new MemoryStore({ memoryDir: f.base, deferPromotions: true });
  const store = open();
  try { store.note(note(f.project, "#1041 first curated note")); } finally { store.close(); }
  const file = join(layout === "split" ? shardDir(f.base, f.project) : f.base, indexFileName(false));
  const size = (s: string) => lstatSync(file + s, { throwIfNoEntry: false })?.size;
  // A store close checkpoints, and on Linux the last close removes -wal and -shm: "closed" removes them on every platform.
  if (shape === "closed") for (const s of ["-wal", "-shm"]) rmSync(file + s, { force: true });
  if (shape === "fullShm") {                              // staged explicitly: a killed reader leaves -wal at 0 B beside a full -shm
    await (await child(f, layout, "shm", file)).kill();
    expect([size("-wal"), size("-shm")]).toEqual([0, 32768]);
  }
  if (shape === "shortShm") { rmSync(file + "-shm", { force: true }); writeFileSync(file + "-shm", "\0"); }
  if (shape === "walFrames" || shape === "walFramesShortShm" || shape === "liveWriter") {
    // The writer is another process: hashing the home opens and closes plain descriptors here, which would drop an in-process
    // writer's POSIX locks. A killed writer leaves its committed frames behind as a crash would; a live one stays attached.
    const writer = await child(f, layout, "note", file);
    if (shape !== "liveWriter") await writer.kill();
    if (shape === "walFramesShortShm") { rmSync(file + "-shm", { force: true }); writeFileSync(file + "-shm", "\0"); }
    expect(size("-wal")).toBeGreaterThan(0);
  }
  return { f, file };
}

const reads: Record<string, (f: ReturnType<typeof hookFixture>) => Promise<string>> = {
  "amem doctor": f => runCli(["doctor"], { cwd: f.cwd, env: {}, stdinTTY: true }),
  "amem doctor --json": f => runCli(["doctor", "--json"], { cwd: f.cwd, env: {}, stdinTTY: true }),
};

describe("#1041: amem doctor leaves the memory home as it found it", () => {
  for (const layout of ["shared-v1", "split"] as const) for (const shape of ["closed", "walFrames", "walFramesShortShm", "fullShm", "shortShm", "liveWriter"] as const) {
    for (const [name, read] of Object.entries(reads)) test(`${layout} ${shape}: ${name}`, async () => {
      const { f } = await shaped(layout, shape);
      const was = homeSnapshot(f.base, { hash: true });
      const out = await read(f);
      expect(homeSnapshot(f.base, { hash: true })).toEqual(was);
      if (name.endsWith("--json")) {
        const sections = JSON.parse(out).sections;
        // Every measured shape still snapshots the live index (a shared-v1 home) and proves it as on main; split homes skip it.
        expect(sections.index).toEqual(layout === "shared-v1" ? { status: "ok", liveIndex: "snapshotted" } : expect.objectContaining({ status: "skipped" }));
        for (const section of ["duplicates", "stale"]) expect(sections[section].status).not.toBe("unavailable");
      }
    });
  }
  test("a divergence held only in WAL frames of a quiescent writer is still found", async () => {
    const { f, file } = await shaped("shared-v1", "closed");
    await child(f, "shared-v1", "delete", file);              // committed, left in the WAL only, writer still attached
    expect(statSync(file + "-wal").size).toBeGreaterThan(0);
    const was = homeSnapshot(f.base, { hash: true });
    const sections = JSON.parse(await reads["amem doctor --json"]!(f)).sections;
    expect(homeSnapshot(f.base, { hash: true })).toEqual(was);
    expect(sections.index).toMatchObject({ status: "attention", liveIndex: "snapshotted", hint: expect.stringContaining("amem rebuild") });
  });
  test("a live index that is a symlink is not followed: the index section reads unavailable and the link stays", async () => {
    const { f, file } = await shaped("shared-v1", "closed");
    const elsewhere = join(f.root, "elsewhere-index.db");
    renameSync(file, elsewhere); symlinkSync(elsewhere, file);
    const was = homeSnapshot(f.base, { hash: true }), target = homeSnapshot(f.root, { hash: true })["elsewhere-index.db"];
    const sections = JSON.parse(await reads["amem doctor --json"]!(f)).sections;
    expect(homeSnapshot(f.base, { hash: true })).toEqual(was);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(homeSnapshot(f.root, { hash: true })["elsewhere-index.db"]).toEqual(target);
    expect(sections.index).toEqual({ status: "unavailable", reason: INDEX_SNAPSHOT_UNAVAILABLE });
  });
  test("a scratch directory reached through a symlinked TMPDIR (macOS /var, /tmp) still snapshots the live index", async () => {
    const { f } = await shaped("shared-v1", "closed");
    const real = join(f.root, "real-tmp"), alias = join(f.root, "alias-tmp");
    mkdirSync(real); symlinkSync(real, alias);
    const was = homeSnapshot(f.base, { hash: true }), tmp = process.env.TMPDIR;
    process.env.TMPDIR = alias;
    try {
      const sections = JSON.parse(await reads["amem doctor --json"]!(f)).sections;
      expect(sections.index).toEqual({ status: "ok", liveIndex: "snapshotted" });
    } finally { if (tmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = tmp; }
    expect(homeSnapshot(f.base, { hash: true })).toEqual(was);
  });
  test("a genuinely absent live index is reported absent and proved from the logs", async () => {
    const { f, file } = await shaped("shared-v1", "closed");
    rmSync(file);
    const was = homeSnapshot(f.base, { hash: true });
    const sections = JSON.parse(await reads["amem doctor --json"]!(f)).sections;
    expect(homeSnapshot(f.base, { hash: true })).toEqual(was);
    expect(sections.index).toEqual({ status: "ok", liveIndex: "absent" });
  });
  test("an index that cannot be read without change reads unavailable in the index section only", async () => {
    const { f, file } = await shaped("shared-v1", "closed");
    writeFileSync(file + "-journal", "");                   // a rollback journal: the file-evidence reader refuses
    const was = homeSnapshot(f.base, { hash: true });
    const sections = JSON.parse(await reads["amem doctor --json"]!(f)).sections;
    expect(homeSnapshot(f.base, { hash: true })).toEqual(was);
    expect(sections.index).toEqual({ status: "unavailable", reason: INDEX_SNAPSHOT_UNAVAILABLE });
    for (const section of ["duplicates", "stale", "brief"]) expect(sections[section].status).not.toBe("unavailable");
    const text = await reads["amem doctor"]!(f);
    expect(text).toContain("run amem doctor again when no amem process is writing");
    expect(homeSnapshot(f.base, { hash: true })).toEqual(was);
  });
});
