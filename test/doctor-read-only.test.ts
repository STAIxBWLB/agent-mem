import { afterEach, describe, expect, test } from "bun:test";
import { rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hookFixture } from "./fakes/hooks-fixture.ts";
import { homeSnapshot } from "./home-snapshot.ts";
import { runCli } from "../src/cli.ts";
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
type Shape = "closed" | "walFrames" | "fullShm" | "shortShm" | "liveWriter";
const note = (project: string, text: string) => ({ op: "note" as const, project, scope: "project" as const, tier: "long" as const, kind: "contract" as const, text, peer: "person" as const, source: "person" as const, about: [] });

async function shaped(layout: Layout, shape: Shape) {
  const f = hookFixture(); clean.push(f.close);
  process.env.HOME = f.env.HOME; process.env.AMEM_HOME = f.base;
  new MemoryStore({ memoryDir: f.base, deferPromotions: true }).close();
  if (layout === "split") await migrateShards({ memoryDir: f.base, mode: "apply", authorizedPerson: true, tty: true });
  const open = () => layout === "split" ? openShardStore({ memoryDir: f.base, project: f.project, deferPromotions: true }) : new MemoryStore({ memoryDir: f.base, deferPromotions: true });
  const store = open();
  try { store.note(note(f.project, "#1041 first curated note")); } finally { store.close(); }
  const file = join(layout === "split" ? shardDir(f.base, f.project) : f.base, indexFileName(false));
  // A store close checkpoints; "closed" also drops the leftover -wal (0 B) and -shm, as a clean SQLite close may.
  if (shape === "closed") for (const s of ["-wal", "-shm"]) rmSync(file + s, { force: true });
  if (shape === "shortShm") { rmSync(file + "-shm", { force: true }); writeFileSync(file + "-shm", "\0"); }
  if (shape === "walFrames" || shape === "liveWriter") {
    const writer = open();
    writer.note(note(f.project, "#1041 second note, still in the WAL"));
    if (shape === "liveWriter") clean.push(() => writer.close());
    else {
      // A leftover WAL with committed frames: copy the open store's files over the closed ones, as a crash would leave them.
      const kept = Object.fromEntries(["", "-wal", "-shm"].map(s => [s, require("node:fs").readFileSync(file + s)]));
      writer.close();
      for (const [s, bytes] of Object.entries(kept)) writeFileSync(file + s, bytes);
    }
    expect(statSync(file + "-wal").size).toBeGreaterThan(0);
  }
  return { f, file };
}

const reads: Record<string, (f: ReturnType<typeof hookFixture>) => Promise<string>> = {
  "amem doctor": f => runCli(["doctor"], { cwd: f.cwd, env: {}, stdinTTY: true }),
  "amem doctor --json": f => runCli(["doctor", "--json"], { cwd: f.cwd, env: {}, stdinTTY: true }),
};

describe("#1041: amem doctor leaves the memory home as it found it", () => {
  for (const layout of ["shared-v1", "split"] as const) for (const shape of ["closed", "walFrames", "fullShm", "shortShm", "liveWriter"] as const) {
    for (const [name, read] of Object.entries(reads)) test(`${layout} ${shape}: ${name}`, async () => {
      const { f } = await shaped(layout, shape);
      const was = homeSnapshot(f.base, { hash: true });
      await read(f);
      expect(homeSnapshot(f.base, { hash: true })).toEqual(was);
    });
  }
});
