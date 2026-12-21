import { expect, test } from "bun:test";
import { appendFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { canonicalJSON, hashJSON } from "../src/memory/generation.ts";
import { indexFileName } from "../src/memory/index-file.ts";
import { exportReadOnlyProjectJsonl, READ_ONLY_PROJECT_EXPORT_SCHEMA } from "../src/memory/project-export.ts";
import { applyPrune, planPrune } from "../src/memory/prune.ts";
import { realPath } from "../src/memory/platform.ts";
import { appendAlias, shardDir } from "../src/memory/shard.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { activateSyncPlacement } from "../src/memory/sync-placement-activation.ts";
import { placementActivationFixture } from "./fakes/sync-placement-activation.ts";
import { entryId, MEMORY_SCHEMA, MemoryStore, openShardStore, type NoteEntry, type NoteInput } from "../src/memory/store.ts";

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
    const largeStale = tree(base);
    // A large incomplete source is stale for the same reason as its smaller form.
    expect(decode(await exportReadOnlyProjectJsonl(base, project, allow))).toMatchObject({ rows: [], trailer: { incomplete: true, reason: "stale" } });
    expect(tree(base)).toEqual(largeStale);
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


test("#779: expired history above the old source and row limits does not consume export bounds", async () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-export-large-history-"))), base = join(root, "memory");
  try {
    const legacy = new MemoryStore({ memoryDir: base, deferPromotions: true });
    const live = legacy.note(note("Current decision after historical retention"));
    legacy.close();
    await migrateShards({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
    const store = openShardStore({ memoryDir: base, project, deferPromotions: true });
    const machine = store.machine.id, file = join(store.dir, "local", `${machine}.jsonl`);
    try {
      for (let start = 0; start <= 20_000; start += 1000) {
        const rows = Array.from({ length: Math.min(1000, 20_001 - start) }, (_, index) => {
          const body = { ...note(`Synthetic expired note ${start + index} ${"x".repeat(640)}`, { tier: "short", expires: "2020-02-01T00:00:00.000Z" }),
            schema: MEMORY_SCHEMA, machine, at: "2020-01-01T00:00:00.000Z" } as const;
          return canonicalJSON({ ...body, id: entryId(body) });
        });
        appendFileSync(file, rows.join("\n") + "\n");
      }
      store.refresh();
    } finally { store.close(); }
    expect(lstatSync(file).size).toBeGreaterThan(16 * 1024 * 1024);
    const before = tree(base), result = decode(await exportReadOnlyProjectJsonl(base, project, allow));
    expect(result.trailer).toMatchObject({ incomplete: false, exported: 1, withheld: 0 });
    expect(result.rows.map(row => row.id)).toEqual([live]);
    expect(tree(base)).toEqual(before);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 60000);

test("#779: after pages join to legacy output and since has an inclusive authored-time boundary", async () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-export-pages-"))), base = join(root, "memory");
  const prior = process.env.AMEM_HOME; process.env.AMEM_HOME = base;
  const since = "2026-01-02T00:00:00.000Z";
  try {
    const add = (at: string, text: string) => {
      const store = new MemoryStore({ memoryDir: base, now: () => Date.parse(at), deferPromotions: true });
      try { return store.note(note(text)); } finally { store.close(); }
    };
    add("2026-01-01T00:00:00.000Z", "Older public fixture");
    const boundary = add(since, "At the authored boundary");
    const later = add("2026-01-03T00:00:00.000Z", "After the authored boundary");
    const denied = add(since, "Machine-only policy fixture");
    writeFileSync(join(base, "amem.config.json"), JSON.stringify({ piiPatterns: ["Machine-only policy fixture"] }));
    await migrateShards({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
    const ctx = { cwd: root, env: {} }, before = tree(base);
    const single = decode(await exportReadOnlyProjectJsonl(base, project, allow));
    expect(single.trailer.next).toBeUndefined();
    expect(single.trailer.withheld).toBe(1);
    expect(single.rows.some(row => row.id === denied)).toBe(false);
    const all: string[] = [];
    let after: string | undefined, withheld = 0;
    do {
      const output = await runCli([...args, "--limit", "1", ...(after ? ["--after", after] : [])], ctx);
      const page = decode(output);
      expect(page.trailer.incomplete).toBe(false);
      expect(page.rows).toHaveLength(1);
      all.push(page.rows[0]!.id);
      withheld += page.trailer.withheld;
      after = page.trailer.next;
      if (after) expect(after).toBe(page.rows[0]!.id);
    } while (after && all.length < 5);
    expect(all).toEqual(single.rows.map(row => row.id).sort());
    expect(withheld).toBe(1);
    const high = decode(await runCli([...args, "--since", since, "--after", "0".repeat(32)], ctx));
    expect(high.rows.map(row => row.id)).toEqual([boundary, later].sort());
    expect(high.trailer.next).toBeUndefined();
    const afterPrivate = decode(await runCli([...args, "--after", denied, "--since", since], ctx));
    expect(afterPrivate.rows.map(row => row.id)).toEqual([boundary, later].sort().filter(id => id > denied));
    const stream: string[] = [];
    expect(await runCli([...args, "--limit", "2"], { ...ctx, async writeProjectExportLine(line) { stream.push(line); } })).toBe("");
    expect(decode(stream.join("")).rows.map(row => row.id)).toEqual(all.slice(0, 2));
    expect(tree(base)).toEqual(before);
    writeFileSync(join(base, "settings.json"), JSON.stringify({ "project.export_page_limit": 1 }));
    const configured = decode(await runCli([...args, "--since", since], ctx));
    expect(configured.rows).toHaveLength(1);
    expect(configured.trailer.next).toBe(configured.rows[0]!.id);
    expect(decode(await runCli([...args, "--since", since, "--limit", "2"], ctx)).rows).toHaveLength(2);
    expect(decode(await runCli(args, ctx)).rows.map(row => row.id)).toEqual(all);
    rmSync(join(base, "settings.json"));
    const writer = openShardStore({ memoryDir: base, project, deferPromotions: true });
    try { writer.forget(all[0]!, "person", project); } finally { writer.close(); }
    const resumed = decode(await runCli([...args, "--after", all[0]!], ctx));
    expect(resumed.rows.map(row => row.id)).toEqual(all.slice(1));
    await expect(runCli([...args, "--after", "bad"], ctx)).rejects.toThrow("full lowercase entry ID");
  } finally {
    if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior;
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
