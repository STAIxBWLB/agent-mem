import { expect, test } from "bun:test";
import { appendFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { hashJSON } from "../src/memory/generation.ts";
import { indexFileName } from "../src/memory/index-file.ts";
import { exportReadOnlyProjectJsonl, READ_ONLY_PROJECT_EXPORT_SCHEMA } from "../src/memory/project-export.ts";
import { applyPrune, planPrune } from "../src/memory/prune.ts";
import { realPath } from "../src/memory/platform.ts";
import { appendAlias, shardDir } from "../src/memory/shard.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { activateSyncPlacement } from "../src/memory/sync-placement-activation.ts";
import { placementActivationFixture } from "./fakes/sync-placement-activation.ts";
import { MemoryStore, openShardStore, type NoteEntry, type NoteInput } from "../src/memory/store.ts";

const project = "github.com/fixture/readonly-export", alias = "github.com/fixture/alias", other = "github.com/fixture/other";
const session = "07654321abcdef00";
const allow = { screen: async () => true };
const args = ["project", "export", project, "--format", "jsonl", "--read-only"];
const note = (text: string, extras: Partial<NoteInput> = {}): NoteInput => ({
  op: "note", project, scope: "project", tier: "long", kind: "contract", text, peer: "person", source: "person", about: [], ...extras,
});

function tree(dir: string, prefix = ""): unknown[] {
  return readdirSync(dir).sort().flatMap(name => {
    const path = join(dir, name), relative = prefix + name, stat = lstatSync(path, { bigint: true });
    const shape = [relative, String(stat.mode), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)];
    return stat.isDirectory() ? [shape, ...tree(path, relative + "/")] : [[...shape, readFileSync(path).toString("base64")]];
  });
}
type Exported = NoteEntry & { entryId: string; contentHash: string; machineId: string };
function decode(output: string) {
  const frames = output.trim().split("\n").map(line => JSON.parse(line));
  const trailer = frames.pop();
  expect(trailer).toMatchObject({ schema: READ_ONLY_PROJECT_EXPORT_SCHEMA, type: "trailer", exported: frames.length });
  for (const { entryId, contentHash, machineId, ...row } of frames) {
    expect(entryId).toBe(row.id);
    expect(machineId).toBe(row.machine);
    expect(contentHash).toBe(hashJSON(row));
  }
  return { rows: frames as Exported[], trailer };
}

test("read-only stdout export preserves authored sessions, projects promotions and leaves the full home identical", async () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-read-only-project-")));
  const base = join(root, "memory"), previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = base;
  try {
    const seed = new MemoryStore({ memoryDir: base, deferPromotions: true });
    let live: string, aliased: string, shared: string, hidden: string;
    try {
      live = seed.note(note("portable contract"), { session });
      aliased = seed.note(note("aliased contract", { project: alias }));
      shared = seed.note(note("project shared contract", { scope: "shared" }));
      seed.note(note("unrelated shared contract", { project: other, scope: "shared" }));
      hidden = seed.note(note("excluded by fixture policy"));
      const gone = seed.note(note("forgotten contract"));
      seed.forget(gone, "person", project);
      const old = seed.note(note("old superseded contract"));
      seed.supersede(old, live, "person", project);
    } finally { seed.close(); }
    await migrateShards({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
    appendAlias(base, { alias, key: project, machine: "fixture", actor: "person" });

    const writer = openShardStore({ memoryDir: base, project, deferPromotions: true });
    let held: string;
    try {
      const task = project + "#761@1780000000000";
      held = writer.note(note("held durable decision", { kind: "decision", tier: "short", task }), { session });
      writer.note(note("expired fixture", { tier: "short", expires: "2000-01-01T00:00:00.000Z" }));
      const pruneId = writer.note(note("pruned fixture", { tier: "short", expires: "2000-01-01T00:00:00.000Z" }));
      const port = writer.prunePort(), auth = { project, actor: "person" as const, authorize: () => true };
      const prune = planPrune(port, { cutoff: new Date().toISOString(), targets: [pruneId] }, auth);
      expect(applyPrune(port, prune, auth).completed).toHaveLength(1);
      expect(writer.settle(task, "person")).toBe(0);
    } finally { writer.close(); }

    const before = tree(base);
    const result = decode(await exportReadOnlyProjectJsonl(base, project, { screen: async value => (value as NoteEntry).id !== hidden }));
    expect(tree(base)).toEqual(before);
    expect(result.trailer).toMatchObject({ incomplete: false, exported: 4, withheld: 1 });
    expect(result.trailer).not.toHaveProperty("reason");
    expect(JSON.stringify(result.trailer)).not.toContain(hidden);
    expect(result.rows.find(row => row.id === live)?.session).toBe(session);
    expect(result.rows.find(row => row.id === aliased)).toMatchObject({ project: alias });
    expect(result.rows.find(row => row.id === aliased)).not.toHaveProperty("session");
    expect(result.rows.some(row => row.id === shared)).toBe(true);
    expect(result.rows.map(row => row.text).sort()).toEqual(["aliased contract", "held durable decision", "portable contract", "project shared contract"]);
    const projected = result.rows.find(row => row.promotedFrom === held)!;
    expect(projected).toMatchObject({ session, tier: "long" });
    const output = await runCli(args, { cwd: root, env: { ...process.env, AGENTHUB_PEER_ID: "fixture" } });
    expect(decode(output).trailer).toMatchObject({ incomplete: false });
    expect(tree(base)).toEqual(before);

    const check = openShardStore({ memoryDir: base, project, deferPromotions: true });
    try {
      const actual = check.promote(held, "person", project);
      expect(actual).toBe(projected.entryId);
      const { entryId, machineId, contentHash, ...body } = projected;
      expect(check.portableNotes(project).find(note => note.id === actual)).toEqual(body);
    } finally { check.close(); }
  } finally {
    if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("cold, pending WAL and stale inputs emit only an incomplete trailer without writes", async () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-read-only-incomplete-")));
  const base = join(root, "memory");
  try {
    const cold = decode(await exportReadOnlyProjectJsonl(base, project, allow));
    expect(cold).toMatchObject({ rows: [], trailer: { incomplete: true, reason: "cold" } });
    expect(readdirSync(root)).toEqual([]);
    const seed = new MemoryStore({ memoryDir: base });
    try { seed.note(note("checked project state")); } finally { seed.close(); }
    await migrateShards({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
    expect(decode(await exportReadOnlyProjectJsonl(base, project, allow)).trailer.incomplete).toBe(false);
    const dir = shardDir(base, project), wal = join(dir, indexFileName(false) + "-wal");
    writeFileSync(wal, "uncheckpointed test frames", { mode: 0o600 });
    const beforeWal = tree(base);
    expect(decode(await exportReadOnlyProjectJsonl(base, project, allow))).toMatchObject({ rows: [], trailer: { incomplete: true, reason: "pending-wal" } });
    expect(tree(base)).toEqual(beforeWal);
    rmSync(wal);
    const pending = join(dir, "prune-plans", "pending-local-fixture.json");
    mkdirSync(join(dir, "prune-plans"), { recursive: true });
    writeFileSync(pending, "{}");
    const beforePrune = tree(base);
    expect(decode(await exportReadOnlyProjectJsonl(base, project, allow))).toMatchObject({ rows: [], trailer: { incomplete: true, reason: "pending-prune" } });
    expect(tree(base)).toEqual(beforePrune);
    rmSync(pending);

    const segment = join(dir, "log", "fixture.jsonl");
    appendFileSync(segment, "{}\n");
    const beforeStale = tree(base);
    expect(decode(await exportReadOnlyProjectJsonl(base, project, allow))).toMatchObject({ rows: [], trailer: { incomplete: true, reason: "stale" } });
    expect(tree(base)).toEqual(beforeStale);
    truncateSync(segment, 17 * 1024 * 1024);
    const beforeBound = tree(base);
    expect(decode(await exportReadOnlyProjectJsonl(base, project, allow))).toMatchObject({ rows: [], trailer: { incomplete: true, reason: "bounds" } });
    expect(tree(base)).toEqual(beforeBound);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30_000);


test("a placement home exports only verified current indexes, including its user overlay", async () => {
  const f = await placementActivationFixture();
  try {
    await activateSyncPlacement(f.options("apply"));
    const before = tree(f.base);
    const result = decode(await exportReadOnlyProjectJsonl(f.base, f.project, allow));
    expect(result.trailer.incomplete).toBe(false);
    expect(result.rows.some(row => row.id === f.allowed)).toBe(true);
    expect(tree(f.base)).toEqual(before);

    // The existing overlay must not hide a missing project generation marker.
    const dir = shardDir(f.base, f.project);
    rmSync(join(dir, "generation.json"));
    const broken = tree(f.base);
    expect(decode(await exportReadOnlyProjectJsonl(f.base, f.project, allow))).toMatchObject({ rows: [], trailer: { incomplete: true, reason: "unprovable" } });
    expect(tree(f.base)).toEqual(broken);
  } finally { f.close(); }
}, 30_000);
