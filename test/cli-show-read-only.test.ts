import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { candidateTargetRevision } from "../src/memory/candidates.ts";
import { indexFileName } from "../src/memory/index-file.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { MemoryStore, openShardStore, type NoteInput, type View } from "../src/memory/store.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";

const unknown = "f".repeat(32);
const missing = (id: string) => ({ id, found: false, cause: "absent-or-withheld" });
function snapshot(home: string): unknown[] {
  return readdirSync(home).sort().map(name => {
    const file = join(home, name), stat = lstatSync(file, { bigint: true });
    return [name, stat.mode, stat.mtimeNs, stat.ctimeNs, stat.isDirectory() ? snapshot(file) : readFileSync(file)];
  });
}
const input = (project: string, text: string, extra: Partial<NoteInput> = {}): NoteInput =>
  ({ op: "note", project, text, kind: "contract", scope: "project", tier: "long", peer: "person", source: "person", about: [], ...extra });
function fixture() {
  const f = hookFixture(), previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.base;
  const run = (args: string[], env = {}, stdin?: () => string) => runCli(args, { cwd: f.cwd, env, stdin, processTable: () => "" });
  const read = (ids: string[], env = {}) => run(["show", ...ids, "--json", "--read-only"], env).then(value => JSON.parse(value));
  return { ...f, run, read, close() {
    if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous;
    f.close();
  } };
}

for (const split of [false, true]) test(`#791: ${split ? "split" : "shared"} read-only revisions pass intake without changing the home`, async () => {
  const f = fixture();
  try {
    const other = "github.com/fixture/other", fresh = new MemoryStore({ memoryDir: f.base, deferPromotions: true });
    const id = fresh.note(input(f.project, "Ordinary current contract"));
    const hidden = fresh.note(input(f.project, "Local policy canary", { tier: "short" }));
    const foreign = fresh.note(input(other, "Other project local note", { tier: "short" }));
    fresh.close();
    if (split) await migrateShards({ memoryDir: f.base, mode: "apply", authorizedPerson: true, tty: true });
    const seed = split ? openShardStore({ memoryDir: f.base, project: f.project, deferPromotions: true, screen: () => "skip" })
      : new MemoryStore({ memoryDir: f.base, deferPromotions: true, screen: () => "skip" });
    const task = `${f.project}#123@456`;
    const held = seed.note(input(f.project, "Held contract", { task, tier: "short" }));
    expect(seed.settle(task, "person")).toBe(0);
    const expired = seed.note(input(f.project, "Expired short note", { tier: "short", expires: "2020-01-01T00:00:00.000Z" }));
    seed.close();

    writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["policy canary"] }));
    const before = snapshot(f.base);
    const ids = [`mem:${id}`, held, expired, foreign, unknown, hidden];
    const [hit, ...rest] = await f.read(ids, { CODEX_THREAD_ID: "fixture" });
    expect(hit).toMatchObject({ id, found: true, view: { id, project: f.project, text: "Ordinary current contract" } });
    expect(hit.view).not.toHaveProperty("topic");
    expect(hit.revision).toBe(candidateTargetRevision(hit.view as View));
    expect(rest).toEqual([held, expired, foreign, unknown, hidden].map(missing));
    expect(snapshot(f.base)).toEqual(before);

    const ordinary = JSON.parse(await f.run(["show", id, "--json"]));
    delete ordinary.topic;
    expect(hit.view).toEqual(ordinary);
    await f.run(["formats", "raise", "candidates", "0.51.0", "--confirm"]);
    const proposal = { proposalId: "read-only-revision-fixture", kind: "supersedes", text: "Replacement proposal", origin: "model-derived",
      targets: [{ id, revision: hit.revision }], privacyTier: "public",
      producer: { provider: "fixture", model: "fixture", version: "1", promptSha256: "a".repeat(64), createdAt: "2026-01-01T00:00:00.000Z" },
      sourceRefs: [] };
    const receipt = JSON.parse(await f.run(["review", "import", "-", "--json"], {}, () => JSON.stringify(proposal)));
    expect(receipt.imported).toBe(1);
    expect(receipt.refused["target-stale"]).toBe(0);
  } finally { f.close(); }
}, 20000);

test("#791: usage, pending WAL and the purge barrier refuse without writing or printing partial rows", async () => {
  const f = fixture();
  try {
    await expect(f.run(["show", unknown, "--read-only"])).rejects.toThrow("usage:");
    await expect(f.run(["show", ...Array(129).fill(unknown), "--json", "--read-only"])).rejects.toThrow("128 IDs");
    await expect(f.run(["show", unknown, "--json", "--read-only", "--history"])).rejects.toThrow("without history flags");
    await expect(f.run(["show", unknown, unknown, "--json"])).rejects.toThrow("too many arguments");
    expect(existsSync(f.base)).toBe(false);
    const store = new MemoryStore({ memoryDir: f.base });
    const id = store.note(input(f.project, "Visible before WAL"));
    store.close();
    const db = new Database(join(f.base, indexFileName(false)));
    try {
      db.run("CREATE TABLE fixture_wal (value TEXT)");
      const before = snapshot(f.base);
      await expect(f.read([id, unknown], { CODEX_THREAD_ID: "fixture" })).rejects.toThrow(/pending-wal.*amem show/);
      expect(snapshot(f.base)).toEqual(before);
    } finally { db.close(); }
    const intent = join(f.base, "purge-intent.json");
    writeFileSync(intent, "{}");
    const before = snapshot(f.base);
    await expect(f.read([id])).rejects.toThrow(/pending-purge.*amem purge --resume/);
    expect(snapshot(f.base)).toEqual(before);
    rmSync(intent);
  } finally { f.close(); }
});
