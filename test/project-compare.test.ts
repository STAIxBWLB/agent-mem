import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { aliasLogPath, appendAlias } from "../src/memory/aliases.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { readCatalogFresh } from "../src/memory/catalog.ts";
import { indexFileName } from "../src/memory/index-file.ts";
import { appendLifecycle, lifecyclePath } from "../src/memory/lifecycle.ts";
import { compareProjectKeys, type ProjectKeyComparison } from "../src/memory/project-compare.ts";
import { shardDir } from "../src/memory/shard.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { MemoryStore, openShardStore } from "../src/memory/store.ts";
import { migrate } from "../src/memory/migrate.ts";
import { closeInventoryFixtures, inventoryFixture } from "./fakes/sync-placement-inventory.ts";

// #871: `amem alias compare` reads two operator-named keys and writes nothing.
const roots: string[] = [], saved = process.env.AMEM_HOME;
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved;
});

const BODY = "NOTE_BODY_CANARY_871";
async function home() {
  const root = mkdtempSync(join(tmpdir(), "amem-871-")); roots.push(root);
  const base = join(root, "memory");
  new MemoryStore({ memoryDir: base, deferPromotions: true }).close();
  await migrateShards({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
  process.env.AMEM_HOME = base;
  const curated = (project: string, n = 1) => {
    const store = openShardStore({ memoryDir: base, project, deferPromotions: true });
    try { for (let i = 0; i < n; i++) store.note({ op: "note", project, scope: "project", tier: "long", kind: "contract", peer: "person", source: "person", text: `${BODY} ${i}`, about: [] }); }
    finally { store.close(); }
  };
  const capture = (project: string, n = 1) => {
    const store = new CaptureStore({ memoryDir: base, project });
    try { for (let i = 0; i < n; i++) store.append({ project, agent: "fixture", event: "PostToolUse", excerpt: `${BODY} capture ${i}` }); } finally { store.close(); }
  };
  const tree = () => {
    const out: string[] = [];
    const walk = (dir: string) => { for (const name of readdirSync(dir).sort()) { const file = join(dir, name), st = lstatSync(file); out.push(`${file.slice(base.length)} ${st.isDirectory() ? "d" : st.size} ${st.mtimeMs}`); if (st.isDirectory()) walk(file); } };
    walk(base); return out.join("\n");
  };
  /** Every comparison must leave the home tree (names, sizes, mtimes) exactly as it was. */
  const compare = (a: string, b: string): ProjectKeyComparison => {
    const before = tree(), result = compareProjectKeys(base, a, b);
    expect(tree()).toBe(before);
    expect(JSON.stringify(result)).not.toContain(BODY);
    return result;
  };
  return { root, base, curated, capture, compare, tree };
}
const OLD = "github.com/acme/old-name", NEW = "github.com/acme/new-name", add = `amem alias add ${OLD} ${NEW}`;

test("two active keys: manual reconciliation, an alias joins recall only", async () => {
  const h = await home(); h.curated(OLD, 2); h.curated(NEW, 1); h.capture(NEW, 3);
  const c = h.compare(OLD, NEW);
  expect(c.outcome).toBe("both-active-realms");
  expect(c.old).toMatchObject({ curated: 2, capture: "absent", folder: true, state: "active", placement: "not-active" });
  expect(c.new).toMatchObject({ curated: 1, capture: 3 });
  expect(c.joined).toBe(false);
  expect(c.next.commands).toEqual([add]);
  expect(c.effect).toContain("keep syncing separately");
});

test("a capture-only successor gets the alias command", async () => {
  const h = await home(); h.curated(OLD, 3); h.capture(OLD, 2); h.capture(NEW, 4);
  const c = h.compare(OLD, NEW);
  expect(c.outcome).toBe("capture-only-successor");
  expect(c.new).toMatchObject({ curated: "absent", capture: 4 });
  expect(c.next.commands).toEqual([add]);
});

test("reused names and unrelated repositories are never joined by inference", async () => {
  const h = await home(); h.curated("github.com/alice/tool", 1); h.curated("github.com/bob/tool", 1); h.curated("github.com/zeta/other", 1);
  for (const [a, b] of [["github.com/alice/tool", "github.com/bob/tool"], ["github.com/alice/tool", "github.com/zeta/other"]] as const) {
    const c = h.compare(a, b);
    expect(c.joined).toBe(false);
    expect(c.outcome).toBe("both-active-realms");
  }
  // A key that only shares a basename with an existing one is reported as it is: no folder and no counts.
  const lonely = h.compare("github.com/alice/tool", "github.com/carol/tool");
  expect(lonely.new).toMatchObject({ folder: false, curated: "absent", capture: "absent" });
  expect(lstatSync(shardDir(h.base, "github.com/carol/tool"), { throwIfNoEntry: false })).toBeUndefined();
  expect(lonely.outcome).toBe("unknown-key"); expect(lonely.next.commands).toEqual([]); expect(lonely.effect).toContain("The new key github.com/carol/tool");
});

test("old key already has aliases: remove, join, then re-add each onto the new key", async () => {
  const h = await home(); h.curated(OLD, 1); h.capture(NEW, 1);
  appendAlias(h.base, { alias: "github.com/acme/older", key: OLD, actor: "person", machine: "m" });
  const c = h.compare(OLD, NEW);
  expect(c.outcome).toBe("old-has-aliases");
  expect(c.conflicts).toContain("old-is-alias-target");
  expect(c.next.commands).toEqual(["amem alias remove github.com/acme/older", add, `amem alias add github.com/acme/older ${NEW}`]);
});

test("old key already an alias of a third key is never alias-ready", async () => {
  const h = await home(); h.curated("github.com/acme/third", 1); h.capture(NEW, 1);
  appendAlias(h.base, { alias: OLD, key: "github.com/acme/third", actor: "person", machine: "m" });
  const c = h.compare(OLD, NEW);
  expect(c.outcome).toBe("old-is-alias");
  expect(c.next.commands).toEqual([`amem alias compare github.com/acme/third ${NEW}`]);
  const target = h.compare(NEW, OLD);
  expect(target.outcome).toBe("target-is-alias");
});

test("an archived side has its own outcome and shows own and alias-aware state", async () => {
  const h = await home(); h.curated(OLD, 1); h.capture(NEW, 1);
  appendLifecycle(h.base, { op: "archive", key: OLD, actor: "person", machine: "m" });
  const c = h.compare(OLD, NEW);
  expect(c.outcome).toBe("archived");
  expect(c.old).toMatchObject({ ownState: "archived", state: "archived" });
  expect(c.next.commands).toEqual([`amem project unarchive ${OLD}`]);
  appendAlias(h.base, { alias: "github.com/acme/side", key: OLD, actor: "person", machine: "m" });
  const aliased = h.compare("github.com/acme/side", NEW);
  expect(aliased.old).toMatchObject({ ownState: "active", state: "archived" });
});

test("forgotten, same, joined and unknown keys", async () => {
  const h = await home(); h.curated(OLD, 1); h.capture(NEW, 1);
  expect(h.compare(OLD, OLD).outcome).toBe("same-key");
  expect(h.compare("github.com/x/none", "github.com/y/none").outcome).toBe("unknown-key");
  appendAlias(h.base, { alias: OLD, key: NEW, actor: "person", machine: "m" });
  expect(h.compare(OLD, NEW).outcome).toBe("already-joined");
  h.curated("github.com/acme/gone", 1);
  appendLifecycle(h.base, { op: "forget", key: "github.com/acme/gone", actor: "person", machine: "m" });
  expect(h.compare("github.com/acme/gone", NEW).outcome).toBe("forgotten");
});

test("a locked index still reads its committed rows; a writer mid-change cannot decide; nothing in the home changes", async () => {
  const h = await home(); h.curated(OLD, 1); h.capture(NEW, 1);
  const file = join(shardDir(h.base, OLD), indexFileName(false));
  const lock = new Database(file);
  lock.run("BEGIN IMMEDIATE");
  try { expect(h.compare(OLD, NEW)).toMatchObject({ outcome: "capture-only-successor", old: { curated: 1 } }); }
  finally { lock.run("ROLLBACK"); }
  // A committed write that is not checkpointed yet leaves frames in the -wal: the count may be stale, so no advice.
  lock.run("PRAGMA wal_autocheckpoint = 0"); lock.run("CREATE TABLE committed_write_871(x)");
  try {
    const c = h.compare(OLD, NEW);
    expect(c.outcome).toBe("cannot-decide");
    expect(c.old.curated).toBe("unavailable");
    expect(c.next.commands).toEqual([`amem alias compare ${OLD} ${NEW}`]);
  } finally { lock.run("DROP TABLE committed_write_871"); lock.close(); }
  expect(h.compare(OLD, NEW).outcome).toBe("capture-only-successor");
});

test("CLI text and --json, person and agent-marked; a marked usage error keeps its text", async () => {
  const h = await home(); h.curated(OLD, 1); h.capture(NEW, 1);
  const context = (env: Record<string, string> = {}) => ({ cwd: h.root, env, stdinTTY: true });
  const before = h.tree();
  const json = JSON.parse(await runCli(["alias", "compare", OLD, NEW, "--json"], context())) as ProjectKeyComparison;
  expect(json.outcome).toBe("capture-only-successor");
  const text = await runCli(["alias", "compare", OLD, NEW], context({ AGENTHUB_PEER_ID: "fixture" }));
  expect(text).toContain("outcome: capture-only-successor"); expect(text).toContain(`  ${add}`);
  for (const out of [JSON.stringify(json), text]) expect(out).not.toContain(BODY);
  expect(h.tree()).toBe(before);
  const usage = await runCli(["alias", "compare", OLD], context({ AGENTHUB_PEER_ID: "fixture" })).catch((error: Error) => error.message);
  expect(usage).toContain("usage: amem alias compare <old-key> <new-key>");
});

test("placement membership comes from the active realm inventory, by key hash", async () => {
  const f = await inventoryFixture(2);
  try {
    const [a, b] = f.projects as [string, string], before = readdirSync(f.home).sort().join("\n");
    const c = compareProjectKeys(f.home, a, b);
    expect(c.old.placement).toBe("admitted"); expect(c.new.placement).toBe("admitted");
    expect(c.outcome).toBe("both-active-realms");
    expect(compareProjectKeys(f.home, a, "github.com/acme/not-admitted").new.placement).toBe("not-admitted");
    expect(readdirSync(f.home).sort().join("\n")).toBe(before);
  } finally { closeInventoryFixtures(); }
}, 120_000);

const retry = `amem alias compare ${OLD} ${NEW}`;
const removeIndexes = (dir: string) => { for (const name of readdirSync(dir)) if (/^index.*\.db(-wal|-shm|-journal)?$/.test(name)) rmSync(join(dir, name)); };

test("#1 a folder with curated notes but no current index cannot decide; an old index file never decides the count", async () => {
  const h = await home(); h.curated(OLD, 2); h.curated(NEW, 1); h.capture(NEW, 1);
  const dir = shardDir(h.base, NEW), current = join(dir, indexFileName(false));
  copyFileSync(current, join(h.root, "kept-index.db")); removeIndexes(dir);
  let c = h.compare(OLD, NEW);
  expect(c).toMatchObject({ outcome: "cannot-decide", new: { curated: "unavailable" } });
  expect(c.next.commands).toEqual([retry]); expect(c.next.reason).toContain("amem search --all-projects <words>");
  // #3: an index of another version or prune format left in the folder is not the active profile's index.
  copyFileSync(join(h.root, "kept-index.db"), join(dir, indexFileName(true))); copyFileSync(join(h.root, "kept-index.db"), join(dir, "index.db"));
  c = h.compare(OLD, NEW);
  expect(c).toMatchObject({ outcome: "cannot-decide", new: { curated: "unavailable" } });
});

test("#2 one unknown or mistyped key gets unknown-key and no alias add", async () => {
  const h = await home(); h.curated(OLD, 1);
  const c = h.compare(OLD, "github.com/acme/new-nmae");
  expect(c.outcome).toBe("unknown-key"); expect(c.next.commands).toEqual([]); expect(c.effect).toContain("The new key github.com/acme/new-nmae");
  const d = h.compare("github.com/acme/old-nmae", OLD);
  expect(d.outcome).toBe("unknown-key"); expect(d.effect).toContain("The old key github.com/acme/old-nmae");
});

test("#4 an unreadable alias log, lifecycle log or project folder cannot decide", async () => {
  const h = await home(); h.curated(OLD, 1); h.capture(NEW, 1);
  appendAlias(h.base, { alias: "github.com/acme/older", key: OLD, actor: "person", machine: "m" });
  h.curated("github.com/acme/elsewhere", 1); appendLifecycle(h.base, { op: "archive", key: "github.com/acme/elsewhere", actor: "person", machine: "m" });
  for (const [file, label] of [[aliasLogPath(h.base), "alias log"], [lifecyclePath(h.base), "lifecycle log"], [join(h.base, "projects"), "old folder"]] as const) {
    chmodSync(file, 0);
    try {
      const c = compareProjectKeys(h.base, OLD, NEW);
      expect(c.outcome).toBe("cannot-decide"); expect(c.effect).toContain(label); expect(c.next.commands).toEqual([retry]);
    } finally { chmodSync(file, lstatSync(file).isDirectory() ? 0o700 : 0o600); }
  }
  expect(h.compare(OLD, NEW).outcome).toBe("old-has-aliases");
});

test("#5 a leftover capture -wal never blocks the decision; it shows unavailable and stays present", async () => {
  const h = await home(); h.curated(OLD, 1); h.capture(NEW, 1);
  const machines = join(shardDir(h.base, NEW), "machine"), db = new Database(join(machines, readdirSync(machines)[0]!, "capture.db"));
  db.run("PRAGMA wal_autocheckpoint = 0"); db.run("CREATE TABLE leftover_871(x)");
  try {
    const c = h.compare(OLD, NEW);
    expect(c.new.capture).toBe("unavailable");
    expect(c.outcome).toBe("alias-ready"); expect(c.next.commands).toEqual([add]); expect(c.effect).toContain("capture count could not be read");
    expect(h.compare(OLD, "github.com/acme/absent").outcome).toBe("unknown-key");
  } finally { db.run("DROP TABLE leftover_871"); db.close(); }
});

test("nits: an archived side is reported before old-has-aliases; typed keys are trimmed", async () => {
  const h = await home(); h.curated(OLD, 1); h.capture(NEW, 1);
  appendAlias(h.base, { alias: "github.com/acme/older", key: OLD, actor: "person", machine: "m" });
  appendLifecycle(h.base, { op: "archive", key: OLD, actor: "person", machine: "m" });
  expect(h.compare(` ${OLD} `, `${NEW}\n`)).toMatchObject({ outcome: "archived", old: { key: OLD }, new: { key: NEW } });
});

async function plainHome(generation: boolean) {
  const root = mkdtempSync(join(tmpdir(), "amem-871-plain-")); roots.push(root);
  const base = join(root, "memory");
  new MemoryStore({ memoryDir: base, deferPromotions: true }).close();
  if (generation) await migrate({ memoryDir: base, generation: "c".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
  const store = new MemoryStore({ memoryDir: base, deferPromotions: true });
  try {
    for (const [project, n] of [[OLD, 2], [NEW, 1]] as const) for (let i = 0; i < n; i++)
      store.note({ op: "note", project, scope: "project", tier: "long", kind: "contract", peer: "person", source: "person", text: `${BODY} ${i}`, about: [] });
  } finally { store.close(); }
  const tree = () => readdirSync(base, { recursive: true }).map(String).sort().map(name => { const st = lstatSync(join(base, name)); return `${name} ${st.size} ${st.mtimeMs}`; }).join("\n");
  const compare = () => { const before = tree(), c = compareProjectKeys(base, OLD, NEW); expect(tree()).toBe(before); expect(JSON.stringify(c)).not.toContain(BODY); return c; };
  return { base, compare };
}

test("an unsharded home counts from its index, and without it cannot decide", async () => {
  const h = await plainHome(false);
  expect(h.compare()).toMatchObject({ outcome: "both-active-realms", old: { curated: 2 }, new: { curated: 1 } });
  removeIndexes(h.base);
  expect(h.compare()).toMatchObject({ outcome: "cannot-decide", old: { curated: "unavailable" }, new: { curated: "unavailable" } });
});

test("an unsharded generation home counts from its generation folder", async () => {
  const h = await plainHome(true);
  expect(h.compare()).toMatchObject({ outcome: "both-active-realms", old: { curated: 2 }, new: { curated: 1 } });
});

test("a sharded index behind its log cannot decide", async () => {
  const h = await home(); h.curated(OLD, 2); h.curated(NEW, 1);
  const index = join(shardDir(h.base, NEW), indexFileName(false)), kept = join(h.root, "behind.db");
  copyFileSync(index, kept); h.curated(NEW, 2); copyFileSync(kept, index);
  expect(h.compare(OLD, NEW)).toMatchObject({ outcome: "cannot-decide", new: { curated: "unavailable" } });
});

test("joined keys under an archived canonical project say so and print the unarchive command", async () => {
  const h = await home(); h.curated(OLD, 1); h.curated(NEW, 1);
  appendAlias(h.base, { alias: OLD, key: NEW, actor: "person", machine: "m" });
  appendLifecycle(h.base, { op: "archive", key: NEW, actor: "person", machine: "m" });
  const c = h.compare(OLD, NEW);
  expect(c.outcome).toBe("already-joined"); expect(c.effect).toContain("archived"); expect(c.next.commands).toEqual([`amem project unarchive ${NEW}`]);
});

test("archived direction: an archived new key archives both; an archived old key leaves the new key active", async () => {
  const h = await home(); h.curated(OLD, 1); h.capture(NEW, 1);
  appendLifecycle(h.base, { op: "archive", key: NEW, actor: "person", machine: "m" });
  let c = h.compare(OLD, NEW);
  expect(c.outcome).toBe("archived"); expect(c.effect).toContain("both keys resolve to an archived project"); expect(c.next.commands).toEqual([`amem project unarchive ${NEW}`]);
  appendLifecycle(h.base, { op: "unarchive", key: NEW, actor: "person", machine: "m" });
  appendLifecycle(h.base, { op: "archive", key: OLD, actor: "person", machine: "m" });
  c = h.compare(OLD, NEW);
  expect(c.outcome).toBe("archived"); expect(c.effect).toContain("the new key stays active"); expect(c.effect).not.toContain("both keys resolve");
});

test("cannot-decide for a curated index prints the by-key rebuild, and that read lets the comparison decide (archived too)", async () => {
  const h = await home(); h.curated(OLD, 2); h.curated(NEW, 1);
  for (const archived of [false, true]) {
    if (archived) appendLifecycle(h.base, { op: "archive", key: OLD, actor: "person", machine: "m" });
    removeIndexes(shardDir(h.base, OLD));
    const c = h.compare(OLD, NEW);
    expect(c.outcome).toBe("cannot-decide");
    expect(c.next.reason).toContain(`amem search --all-projects${archived ? " --include-archived" : ""} <words>`);
    expect(c.next.reason).not.toContain("no current readable index");
    // #1314: that read refuses without the alias log, so the log comes first.
    expect(c.next.reason).not.toContain("aliases.jsonl");
    mkdirSync(join(h.base, "aliases.jsonl"));
    expect(h.compare(OLD, NEW).next.reason).toMatch(/^First make aliases\.jsonl .*A curated index could not be proved current/);
    rmSync(join(h.base, "aliases.jsonl"), { recursive: true });
    await runCli(["search", "anything", "--all-projects", ...(archived ? ["--include-archived"] : []), "--json"], { cwd: h.root, env: {}, stdinTTY: true });
    expect(h.compare(OLD, NEW).outcome).toBe(archived ? "archived" : "both-active-realms");
  }
});

test("old-has-aliases leaves a forgotten alias key out of the re-add commands", async () => {
  const h = await home(); h.curated(OLD, 1); h.capture(NEW, 1); h.curated("github.com/acme/gone-alias", 1);
  appendAlias(h.base, { alias: "github.com/acme/older", key: OLD, actor: "person", machine: "m" });
  // A key forgotten before it became an alias (an older writer, or a synced log): appendAlias refuses this today.
  appendLifecycle(h.base, { op: "forget", key: "github.com/acme/gone-alias", actor: "person", machine: "m" });
  const op = appendAlias(h.base, { alias: "github.com/acme/placeholder", key: OLD, actor: "person", machine: "m" });
  appendFileSync(aliasLogPath(h.base), JSON.stringify({ ...op, alias: "github.com/acme/gone-alias" }) + "\n");
  const c = h.compare(OLD, NEW);
  expect(c.outcome).toBe("old-has-aliases");
  if (c.outcome === "old-has-aliases") {
    expect(c.next.commands.filter(cmd => cmd.startsWith("amem alias add github.com/acme/gone-alias"))).toEqual([]);
    expect(c.next.reason).toContain("forgotten key is left out");
  } else expect(c.outcome).toBe("forgotten");
});

// #889: the three follow-ups to PR #888.
test("#889 a forgotten key is forgotten whatever the state of its index", async () => {
  const h = await home(); h.curated(OLD, 1); h.curated(NEW, 1);
  appendLifecycle(h.base, { op: "forget", key: OLD, actor: "person", machine: "m" });
  removeIndexes(shardDir(h.base, OLD));
  const c = h.compare(OLD, NEW);
  expect(c.outcome).toBe("forgotten");
  expect(c.next.commands).toEqual([]);
});

test("#889 the archived effect says what happens to sync for an admitted realm", async () => {
  const f = await inventoryFixture(2);
  try {
    const [a, b] = f.projects as [string, string];
    appendLifecycle(f.home, { op: "archive", key: b, actor: "person", machine: "m" });
    const c = compareProjectKeys(f.home, a, b);
    expect(c.outcome).toBe("archived");
    expect(c.effect).toContain("Sync: amem sync reports the old and new key's admitted realm inactive and stops publishing it");
  } finally { closeInventoryFixtures(); }
  // Only the old key is archived and it has no realm; the new key's admitted realm stays active and published.
  const g = await inventoryFixture(1);
  try {
    const [admitted] = g.projects as [string];
    const store = new CaptureStore({ memoryDir: g.home, project: OLD });
    try { store.append({ project: OLD, agent: "fixture", event: "PostToolUse", excerpt: "capture" }); } finally { store.close(); }
    appendLifecycle(g.home, { op: "archive", key: OLD, actor: "person", machine: "m" });
    const c = compareProjectKeys(g.home, OLD, admitted);
    expect(c.new.placement).toBe("admitted");
    expect(c.outcome).toBe("archived");
    expect(c.effect).toContain("Sync: no admitted placement realm ends up archived, so publication is unchanged.");
    expect(c.effect).not.toContain("neither key");
  } finally { closeInventoryFixtures(); }
  const h = await home(); h.curated(OLD, 1); h.capture(NEW, 1);
  appendLifecycle(h.base, { op: "archive", key: NEW, actor: "person", machine: "m" });
  expect(h.compare(OLD, NEW).effect).toContain("publication is unchanged");
}, 120_000);

test("#889 logs over the freshness limit give their own reason and no futile rebuild", async () => {
  const h = await home(); h.curated(OLD, 2); h.curated(NEW, 1);
  const { countProjectCuratedNotes } = await import("../src/memory/read-curated-entries.ts");
  expect(countProjectCuratedNotes(h.base, OLD, 1)).toBe("limited");
  const before = h.tree(), c = compareProjectKeys(h.base, OLD, NEW, { curatedFreshnessBytes: 1 });
  expect(h.tree()).toBe(before);
  expect(c.outcome).toBe("cannot-decide");
  expect(c.old.curated).toBe("limited");
  expect(c.next.reason).toContain("freshness limit");
  expect(c.next.reason).not.toContain("amem search");
  expect(c.next.commands).toEqual([]);
});

// #1048: a shard's index is a generation index, which the store never prunes, so its count is the raw rows its catalog reports:
// the expired row stays counted here, and the comparison still writes nothing.
test("#1048 a shard's expired note stays in the curated count its catalog reports", async () => {
  const h = await home(); h.curated(OLD, 2); h.curated(NEW, 1);
  const store = openShardStore({ memoryDir: h.base, project: OLD, deferPromotions: true });
  try {
    store.note({ op: "note", project: OLD, scope: "project", tier: "short", kind: "contract", peer: "person", source: "person",
      text: `${BODY} expired`, about: [], expires: new Date(Date.now() - 60_000).toISOString() });
  } finally { store.close(); }
  const c = h.compare(OLD, NEW);
  expect(c.old.curated).toBe(3);
  expect(readCatalogFresh(h.base).find(project => project.key === OLD)?.curatedEntries).toBe(3);
});

/** #1057: pads a key's shard so its log and local folders hold `total` directory entries together, counted before name filtering. */
function padEntries(base: string, key: string, total: number) {
  const dir = shardDir(base, key), log = join(dir, "log"), local = join(dir, "local");
  const { mkdirSync, writeFileSync } = require("node:fs") as typeof import("node:fs");
  mkdirSync(log, { recursive: true }); mkdirSync(local, { recursive: true });
  const present = readdirSync(log).length + readdirSync(local).length;
  // Split across both folders: the ceiling is one reader shared by log and local, not one per folder.
  for (let i = 0; i < total - present; i++) writeFileSync(join(i % 2 ? local : log, `pad-${total}-${i}.txt`), "");
  expect(readdirSync(log).length + readdirSync(local).length).toBe(total);
}
const FUTILE = /refresh or rebuild can prove|amem search|wait for running|rebuild it/i;

test("#1057 the 4,096 directory-entry ceiling is shared by log and local: 4,096 entries count, 4,097 read bounded", async () => {
  const h = await home(); h.curated(OLD, 2); h.curated(NEW, 1);
  const { countProjectCuratedNotes } = await import("../src/memory/read-curated-entries.ts");
  padEntries(h.base, OLD, 4096);
  expect(countProjectCuratedNotes(h.base, OLD)).toBe(2);
  padEntries(h.base, OLD, 4097);
  expect(countProjectCuratedNotes(h.base, OLD)).toBe("bounded");
});

test("#1057 a key over the file ceiling gets no refresh, rebuild or wait and no command", async () => {
  const h = await home(); h.curated(OLD, 2); h.curated(NEW, 1);
  padEntries(h.base, OLD, 4097);
  const before = h.tree(), c = compareProjectKeys(h.base, OLD, NEW);
  expect(h.tree()).toBe(before);
  expect(c.outcome).toBe("cannot-decide");
  expect(c.old.curated).toBe("bounded"); expect(c.new.curated).toBe(1);
  expect(c.effect).toContain("old curated index (over a read ceiling)");
  expect(c.next.reason).toContain("past the reader's fixed ceiling of 4,096 (directory entries across its log and local folders, or the sealed legacy inputs it was migrated from)");
  expect(c.next.reason).toContain("No refresh, rebuild or wait can prove that count here");
  expect(c.next.reason).not.toContain("expiring rows");
  expect(c.next.reason).not.toContain("segment");
  expect(c.next.reason).not.toMatch(FUTILE);
  expect(c.next.commands).toEqual([]);
});

test("#1057 a key over both limits reads bounded and is offered nothing", async () => {
  const h = await home(); h.curated(OLD, 2); h.curated(NEW, 1);
  padEntries(h.base, OLD, 4097);
  const c = compareProjectKeys(h.base, OLD, NEW, { curatedFreshnessBytes: 1 });
  expect(c.old.curated).toBe("bounded"); expect(c.new.curated).toBe("limited");
  expect(c.next.reason).toContain("freshness limit");
  expect(c.next.reason).toContain("stopped the read before any byte limit could decide it");
  expect(c.next.reason).toContain("No refresh, rebuild or wait can prove those counts here and none is offered for them");
  expect(c.next.reason).not.toMatch(FUTILE);
  expect(c.next.commands).toEqual([]);
});

test("#1057 one key over the ceiling and the other with an ordinary index failure: advice is scoped to the recoverable key", async () => {
  const h = await home(); h.curated(OLD, 2); h.curated(NEW, 1);
  padEntries(h.base, OLD, 4097);
  rmSync(join(shardDir(h.base, NEW), indexFileName(false)), { force: true });
  const c = compareProjectKeys(h.base, OLD, NEW);
  expect(c.old.curated).toBe("bounded"); expect(c.new.curated).toBe("unavailable");
  expect(c.next.reason).toContain("No refresh, rebuild or wait can prove that count here");
  expect(c.next.reason).toContain("The new key's curated index could not be proved current");
  expect(c.next.reason).not.toContain("The old key's curated index could not");
  expect(c.next.commands).toHaveLength(1);
});

test("#1057 the byte limit alone keeps its #889 output exactly", async () => {
  const h = await home(); h.curated(OLD, 2); h.curated(NEW, 1);
  const c = compareProjectKeys(h.base, OLD, NEW, { curatedFreshnessBytes: 1 });
  expect(c.old.curated).toBe("limited");
  expect(c.effect).toBe("Evidence could not be read: old curated index (over the freshness limit), new curated index (over the freshness limit). No join advice is given until it can.");
  expect(c.next).toEqual({ commands: [], reason: "The old and new key's curated logs exceed the 256 MiB freshness limit, so no refresh or rebuild can prove the count here and none is offered. Recall of that key is unaffected. Decide from the other evidence shown; amem alias add refuses only the conflicts it lists." });
});

test("#1057 a limited key beside an ordinary index failure gets advice scoped to the recoverable key", async () => {
  const h = await home(); h.curated(OLD, 2); h.curated(NEW, 1);
  rmSync(join(shardDir(h.base, NEW), indexFileName(false)), { force: true });
  const c = compareProjectKeys(h.base, OLD, NEW, { curatedFreshnessBytes: 1 });
  expect(c.old.curated).toBe("limited"); expect(c.new.curated).toBe("unavailable");
  expect(c.next.reason).toContain("The old key's curated logs exceed the 256 MiB freshness limit.");
  expect(c.next.reason).toContain("No refresh, rebuild or wait can prove that count here");
  expect(c.next.reason).toContain("The new key's curated index could not be proved current");
  expect(c.next.reason).not.toContain("The old key's curated index could not");
  expect(c.next.commands).toHaveLength(1);
});

// #1063: the entry ceiling is read before the index, so a key past it reads bounded whatever state its index is in.
const IMMEDIATE = "No refresh, rebuild or wait can prove that count here";
for (const [state, spoil] of [
  ["missing", (file: string) => rmSync(file, { force: true })],
  ["beside a -journal", (file: string) => require("node:fs").writeFileSync(`${file}-journal`, "")],
  ["holding pending WAL frames", (file: string) => require("node:fs").writeFileSync(`${file}-wal`, "x".repeat(4096))],
  ["behind its logs", (file: string) => { const dir = join(file, ".."), log = join(dir, "log"); const seg = readdirSync(log).find(name => name.endsWith(".jsonl"))!; appendFileSync(join(log, seg), "\n"); }],
] as const) {
  test(`#1063 a key over the entry ceiling with its index ${state} reads bounded in one step`, async () => {
    const h = await home(); h.curated(OLD, 2); h.curated(NEW, 1);
    padEntries(h.base, OLD, 4097);
    spoil(join(shardDir(h.base, OLD), indexFileName(false)));
    const before = h.tree(), c = compareProjectKeys(h.base, OLD, NEW);
    expect(h.tree()).toBe(before);                                       // the read creates no index, -wal or -shm
    expect(c.old.curated).toBe("bounded");
    expect(c.next.reason).toContain(IMMEDIATE);
    expect(c.next.reason).not.toMatch(FUTILE);
    expect(c.next.commands).toEqual([]);
  });
}

test("#1063 a key under the entry ceiling with a missing index keeps today's unavailable advice", async () => {
  const h = await home(); h.curated(OLD, 2); h.curated(NEW, 1);
  padEntries(h.base, OLD, 4096);
  rmSync(join(shardDir(h.base, OLD), indexFileName(false)), { force: true });
  const before = h.tree(), c = compareProjectKeys(h.base, OLD, NEW);
  expect(h.tree()).toBe(before);
  expect(c.old.curated).toBe("unavailable");
  expect(c.next.reason).toContain("A curated index could not be proved current");
  expect(c.next.commands).toHaveLength(1);
});

test("#1067 a key whose store crosses the ceiling during the read keeps the wait-or-rebuild advice", async () => {
  const h = await home(); h.curated(OLD, 2); h.curated(NEW, 1);
  const { countProjectCuratedNotes, setReadCuratedFinalInventoryHook } = await import("../src/memory/read-curated-entries.ts");
  padEntries(h.base, OLD, 4096);
  expect(countProjectCuratedNotes(h.base, OLD)).toBe(2);
  // The 4,097th entry lands before the closing inventory walk: a changed inventory, so this side is unavailable rather than past a
  // ceiling no wait can lift, and the advice it keeps is the one offered to any unprovable curated index.
  const index = join(shardDir(h.base, OLD), indexFileName(false)), pad = join(shardDir(h.base, OLD), "log", "pad-closing-1067-late.txt");
  let changed: string | undefined;
  setReadCuratedFinalInventoryHook(file => {
    if (file !== index) return;
    writeFileSync(pad, "");
    changed = h.tree();
  });
  try {
    const c = compareProjectKeys(h.base, OLD, NEW);
    expect(changed).toBeDefined();
    expect(h.tree()).toBe(changed!);
    expect(c.outcome).toBe("cannot-decide");
    expect(c.old.curated).toBe("unavailable"); expect(c.new.curated).toBe(1);
    expect(c.effect).toContain("Evidence could not be read: old curated index.");
    expect(c.effect).not.toContain("over a read ceiling");
    expect(c.next.reason).toContain("A curated index could not be proved current");
    expect(c.next.reason).not.toContain("past the reader's fixed ceiling");
    expect(c.next.commands).toHaveLength(1);
  } finally {
    setReadCuratedFinalInventoryHook(undefined);
    rmSync(pad, { force: true });
  }
  // With the store holding still past the ceiling, the same side reads bounded and nothing is offered.
  padEntries(h.base, OLD, 4097);
  const stable = compareProjectKeys(h.base, OLD, NEW);
  expect(stable.old.curated).toBe("bounded");
  expect(stable.next.reason).toContain("past the reader's fixed ceiling");
  expect(stable.next.commands).toEqual([]);
}, 60000);
