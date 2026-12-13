import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { appendAlias, shardDir } from "../src/memory/shard.ts";
import { decayPreview } from "../src/memory/decay-review.ts";
import { openCuratedForRead } from "../src/memory/curated-read.ts";
import { MemoryStore, openShardStore } from "../src/memory/store.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { plugin } from "../src/ui/plugin.ts";

const roots: string[] = [], providers: Array<Awaited<ReturnType<typeof plugin.open>>> = [];
const savedAmem = process.env.AMEM_HOME;
afterEach(async () => {
  for (const provider of providers.splice(0)) await provider.close();
  if (savedAmem === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = savedAmem;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function aliasOnly() {
  const root = mkdtempSync(join(tmpdir(), "amem-alias-primary-")); roots.push(root);
  const family = join(root, "hub"), base = join(family, "memory"), project = memoryProjectKey(root), alias = "github.com/fixture/renamed-old";
  mkdirSync(base, { recursive: true }); process.env.AMEM_HOME = base;
  const legacy = new MemoryStore({ memoryDir: base, deferPromotions: true }); legacy.close();
  await migrateShards({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
  const oldAt = Date.now() - 30 * 86400_000, writer = openShardStore({ memoryDir: base, project: alias, deferPromotions: true, now: () => oldAt });
  const id = writer.note({ op: "note", project: alias, scope: "project", tier: "long", kind: "contract", peer: "person", source: "person",
    title: "Alias durable deployment rule", text: "The old-key alias intent marker preserves the durable deployment rule after a repository rename.", about: [] });
  const machine = writer.machine.id; writer.close();
  appendAlias(base, { alias, key: project, actor: "person", machine });
  const currentDir = shardDir(base, project);
  expect(existsSync(currentDir)).toBe(false);
  const context = (env: Record<string, string> = {}) => ({ cwd: root, env, stdinTTY: true });
  return { root, family, base, project, alias, id, machine, currentDir, context };
}

async function absentProject() {
  const root = mkdtempSync(join(tmpdir(), "amem-empty-preview-")); roots.push(root);
  const base = join(root, "memory"), project = memoryProjectKey(root);
  mkdirSync(base, { recursive: true }); process.env.AMEM_HOME = base;
  const legacy = new MemoryStore({ memoryDir: base, deferPromotions: true }); legacy.close();
  await migrateShards({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
  return { root, base, project, currentDir: shardDir(base, project), context: { cwd: root, env: {}, stdinTTY: true } };
}

test("an alias-primary reconciled store serves MCP, history and console reads without creating the canonical shard", async () => {
  const f = await aliasOnly();
  const assertCanonicalAbsent = () => expect(existsSync(f.currentDir)).toBe(false);
  const mcp = createMemoryMcp({ cwd: f.root, base: f.base, project: f.project });
  try {
    const brief = await mcp.tools.amem_brief({ intent: "alias intent marker" }) as { brief: string; state: string };
    expect(brief.state).toBe("known"); expect(brief.brief).toContain("Alias durable deployment rule"); assertCanonicalAbsent();

    const candidates = await mcp.tools.amem_vault_candidates({}) as { id: string; project: string }[];
    expect(candidates.map(row => row.id)).toContain(f.id); expect(candidates.find(row => row.id === f.id)?.project).toBe(f.project); assertCanonicalAbsent();

    const cliDecay = JSON.parse(await runCli(["decay", "--days", "1", "--json"], f.context())) as { entries: { target: { id: string } }[] };
    expect(cliDecay.entries.some(row => row.target.id === f.id)).toBe(true); assertCanonicalAbsent();

    const personHistory = JSON.parse(await runCli(["search", "alias intent marker", "--history", "--json"], f.context())) as { entries: { id: string; project: string }[] };
    expect(personHistory.entries.some(row => row.id === f.id && row.project === f.project)).toBe(true); assertCanonicalAbsent();
    const agentHistory = JSON.parse(await runCli(["search", "alias intent marker", "--history", "--json"], f.context({ AGENTHUB_PEER_ID: "fixture" }))) as { entries: { id: string }[] };
    expect(agentHistory.entries.some(row => row.id === f.id)).toBe(true); assertCanonicalAbsent();

    const agentVault = JSON.parse(await runCli(["vault-candidates", "--json"], f.context({ AGENTHUB_PEER_ID: "fixture" }))) as { id: string }[];
    expect(agentVault.map(row => row.id)).toContain(f.id); assertCanonicalAbsent();
    const personVault = JSON.parse(await runCli(["vault-candidates", "--json"], f.context())) as { id: string }[];
    expect(personVault.map(row => row.id)).toContain(f.id); assertCanonicalAbsent();

    const provider = await plugin.open({ home: f.family, log: () => {} }); providers.push(provider);
    const prune = await provider.action({ action: "prune", project: f.project, cutoff: new Date().toISOString() });
    expect(prune).toEqual({ ok: true, message: "No eligible notes" }); assertCanonicalAbsent();

    const decay = { action: "decay_apply", project: f.project, days: 1 };
    const preview = await provider.action(decay) as { needsConfirm: boolean; fingerprint: string; preview: string[] };
    expect(preview.needsConfirm).toBe(true); expect(preview.preview.join("\n")).toContain("Alias durable deployment rule"); assertCanonicalAbsent();
    expect(await provider.action({ ...decay, confirmed: true, fingerprint: preview.fingerprint })).toMatchObject({ ok: true, message: "demote: 1 notes" });
    assertCanonicalAbsent();
    const afterDemote = openShardStore({ memoryDir: f.base, project: f.alias, deferPromotions: true });
    try { expect(afterDemote.get(f.id, f.alias)?.tier).toBe("short"); } finally { afterDemote.close(); }

    const aliasWriter = openShardStore({ memoryDir: f.base, project: f.alias, deferPromotions: true, now: () => Date.now() - 30 * 86400_000 });
    const forgetId = aliasWriter.note({ op: "note", project: f.alias, scope: "project", tier: "long", kind: "contract", peer: "person", source: "person",
      title: "Alias forget witness", text: "A second durable rule is retained on the renamed key.", about: [] }); aliasWriter.close();
    const forget = { action: "decay_apply", project: f.project, days: 1, forget: true };
    const forgetPreview = await provider.action(forget) as { needsConfirm: boolean; fingerprint: string; preview: string[] };
    expect(forgetPreview.needsConfirm).toBe(true); expect(forgetPreview.preview.join("\n")).toContain("Alias forget witness"); assertCanonicalAbsent();
    expect(await provider.action({ ...forget, confirmed: true, fingerprint: forgetPreview.fingerprint })).toMatchObject({ ok: true, message: "forget: 1 notes" });
    assertCanonicalAbsent();
    const afterForget = openShardStore({ memoryDir: f.base, project: f.alias, deferPromotions: true });
    try { expect(afterForget.get(forgetId, f.alias)).toBeUndefined(); } finally { afterForget.close(); }
    const aliasLog = readFileSync(join(shardDir(f.base, f.alias), "log", `${f.machine}.jsonl`), "utf8");
    expect(aliasLog).toContain('"op":"demote"'); expect(aliasLog).toContain('"op":"forget"');
  } finally { mcp.close(); }
});

test("an alias-primary scope rejects an unrelated key and an exact raw-key store rejects the canonical key", async () => {
  const f = await aliasOnly(), reconciled = openCuratedForRead(f.base, f.project);
  expect(reconciled).toBeDefined(); expect(reconciled!.profile.shardKey).toBe(f.alias);
  expect(() => reconciled!.vaultEntries("github.com/fixture/unrelated")).toThrow("vault project does not match the bound store");
  expect(() => reconciled!.vaultLinks("github.com/fixture/unrelated")).toThrow("vault project does not match the bound store");
  expect(() => reconciled!.intentSnapshot("github.com/fixture/unrelated")).toThrow("invalid intent snapshot scope or limit");
  expect(() => reconciled!.recallState("github.com/fixture/unrelated")).toThrow("recall project does not match the bound store");
  expect(() => decayPreview(reconciled!, "github.com/fixture/unrelated")).toThrow("decay project does not match the bound store");
  reconciled!.close();

  const raw = openShardStore({ memoryDir: f.base, project: f.alias, deferPromotions: true });
  try { expect(() => raw.vaultEntries(f.project)).toThrow("vault project does not match the bound store"); } finally { raw.close(); }
  expect(existsSync(f.currentDir)).toBe(false);
});

test("decay, person vault candidates and prune dry-run leave an absent project folder absent", async () => {
  for (const args of [["decay", "--json"], ["vault-candidates", "--json"], ["prune", "--cutoff", new Date().toISOString(), "--dry-run", "--json"]]) {
    const f = await absentProject();
    const output = await runCli(args, f.context);
    if (args[0] === "decay") expect(JSON.parse(output).entries).toEqual([]);
    else if (args[0] === "vault-candidates") expect(JSON.parse(output)).toEqual([]);
    else expect(output).toContain("No eligible notes");
    expect(existsSync(f.currentDir)).toBe(false);
  }
});
