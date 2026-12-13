import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { appendAlias } from "../src/memory/aliases.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { indexFileName } from "../src/memory/index-file.ts";
import { appendLifecycle } from "../src/memory/lifecycle.ts";
import { compareProjectKeys, type ProjectKeyComparison } from "../src/memory/project-compare.ts";
import { shardDir } from "../src/memory/shard.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { MemoryStore, openShardStore } from "../src/memory/store.ts";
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
