import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vaultCandidatesAll } from "../src/memory/cross-project.ts";
import { openCuratedForReadWithUserFallback } from "../src/memory/curated-read.ts";
import { appendAlias, shardDir, userShardDir } from "../src/memory/shard.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { MemoryStore, openShardStore, type NoteInput } from "../src/memory/store.ts";
import { vaultCandidates } from "../src/memory/vault.ts";

// #1307: a shared entry lives in the user shard under the key it was written with, and so does its vault link.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const OLD = "github.com/fixture/old", NEW = "github.com/fixture/new", policy = { screen: async () => true };
const note = (project: string, scope: "shared" | "project", text: string): NoteInput =>
  ({ op: "note", project, scope, tier: "long", kind: "contract", peer: "person", source: "person", text, about: [] });

async function home() {
  const root = mkdtempSync(join(tmpdir(), "amem-alias-links-")), base = join(root, "memory"); roots.push(root);
  mkdirSync(base, { recursive: true });
  new MemoryStore({ memoryDir: base, deferPromotions: true }).close();
  await migrateShards({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
  const user = openShardStore({ memoryDir: base, user: true, deferPromotions: true });
  let shared: string, other: string;
  try { shared = user.note(note(OLD, "shared", "Shared contract written under the old key")); other = user.note(note(OLD, "shared", "Second shared contract under the old key")); } finally { user.close(); }
  return { base, shared, other };
}
function withStore<T>(base: string, project: string, work: (store: MemoryStore) => T): T {
  const store = openCuratedForReadWithUserFallback(base, project, { onlyWithProjectRows: true })!;
  try { return work(store); } finally { store.close(); }
}
const link = (base: string, project: string, id: string) => withStore(base, project, store =>
  store.recordVaultLink(id, "notes/shared.md", project, store.vaultEntries(project).find(row => row.view.id === id)!.rowHash));
/** Every authored link row with the shard that holds it. */
function rows(base: string) {
  return [["user", userShardDir(base)], ["old", shardDir(base, OLD)], ["new", shardDir(base, NEW)]].flatMap(([name, dir]) => {
    const local = join(dir!, "local");
    return !existsSync(local) ? [] : readdirSync(local).flatMap(file => readFileSync(join(local, file), "utf8").split("\n").filter(line => line.includes('"op":"vault_link"')))
      .map(line => ({ shard: name, line, project: (JSON.parse(line) as { project: string }).project }));
  });
}

for (const when of ["before", "after"] as const) for (const shard of ["current", "old", "user only"] as const) {
  test(`#1307: a shared entry linked ${when} the alias is not offered under the current key (${shard} shard)`, async () => {
    const f = await home();
    if (shard !== "user only") {
      const project = shard === "current" ? NEW : OLD, store = openShardStore({ memoryDir: f.base, project, deferPromotions: true });
      try { store.note(note(project, "project", `Private contract of ${project}`)); } finally { store.close(); }
    }
    let id = when === "before" ? link(f.base, OLD, f.shared) : "";
    appendAlias(f.base, { alias: OLD, key: NEW, actor: "person", machine: "fixture" });
    if (when === "after") id = link(f.base, NEW, f.shared);
    const written = rows(f.base);
    expect(written.map(({ shard, project }) => [shard, project])).toEqual([["user", OLD]]);
    withStore(f.base, NEW, store => expect(store.vaultLinks(NEW)).toEqual([expect.objectContaining({ id, target: f.shared, project: OLD, path: "notes/shared.md" })]));
    if (shard === "current") {
      // Project import opens its store this way; the alias store then reads the user shard as well. It would create a missing shard.
      const importing = openShardStore({ memoryDir: f.base, project: NEW, deferPromotions: true, createAliases: true, reconcile: { canonical: NEW, aliases: [OLD] } });
      try { expect(importing.vaultLinks(NEW).map(row => row.id)).toEqual([id]); } finally { importing.close(); }
    }
    expect(link(f.base, NEW, f.shared)).toBe(id);
    expect(rows(f.base)).toEqual(written);
    const offered = async () => {
      // The cross-project listing needs a shard of the named key. Without one, the promote commands read through this store.
      if (shard === "current") return (await vaultCandidatesAll(f.base, { policy, project: NEW })).projects.flatMap(group => group.candidates);
      const store = openCuratedForReadWithUserFallback(f.base, NEW, { onlyWithProjectRows: true })!;
      try { return await vaultCandidates(store, { project: NEW, policy }); } finally { store.close(); }
    };
    const ids = (await offered()).map(view => view.id);
    expect(ids).not.toContain(f.shared);
    expect(ids).toContain(f.other);
    expect(existsSync(shardDir(f.base, NEW))).toBe(shard === "current");
  });
}
