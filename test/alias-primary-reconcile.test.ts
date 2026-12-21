import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentMarked, runCli } from "../src/cli.ts";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { appendAlias, shardDir } from "../src/memory/shard.ts";
import { decayPreview } from "../src/memory/decay-review.ts";
import { openCuratedForRead } from "../src/memory/curated-read.ts";
import { MemoryStore, openShardStore } from "../src/memory/store.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { appendLifecycle, assertProjectActive, projectState } from "../src/memory/lifecycle.ts";
import { memoryHome } from "../src/memory/home.ts";
import { plugin } from "../src/ui/plugin.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { openCuratedForReadWithUserFallback } from "../src/memory/curated-read.ts";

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

async function absentProjectWithSharedNote() {
  const f = await absentProject(), oldAt = Date.now() - 400 * 86400_000;
  const user = openShardStore({ memoryDir: f.base, user: true, deferPromotions: true, now: () => oldAt });
  const id = user.note({ op: "note", project: f.project, scope: "shared", tier: "long", kind: "contract", peer: "person", source: "person",
    title: "Shared deployment retention rule", text: "Keep the shared deployment retention rule available to this project.", about: [] });
  user.close();
  expect(existsSync(f.currentDir)).toBe(false);
  return { ...f, id };
}

async function absentProjectWithCanonicalAndAliasSharedNotes() {
  const f = await absentProject(), alias = "github.com/fixture/renamed-shared-project", oldAt = Date.now() - 400 * 86400_000;
  appendAlias(f.base, { alias, key: f.project, actor: "person", machine: "fixture" });
  const user = openShardStore({ memoryDir: f.base, user: true, deferPromotions: true, now: () => oldAt });
  const canonicalId = user.note({ op: "note", project: f.project, scope: "shared", tier: "long", kind: "contract", peer: "person", source: "person",
    title: "Canonical shared deployment marker", text: "The canonical shared deployment marker stays visible after the project shard is omitted.", about: [] });
  const aliasId = user.note({ op: "note", project: alias, scope: "shared", tier: "long", kind: "contract", peer: "person", source: "person",
    title: "Alias shared deployment marker", text: "The alias shared deployment marker keeps its content under the canonical project key.", about: [] });
  user.close();
  const captureOnlyProject = "github.com/fixture/capture-only-row";
  const capture = new CaptureStore({ memoryDir: f.base, project: captureOnlyProject }); capture.close();
  return { ...f, alias, canonicalId, aliasId, captureOnlyProject };
}

function cliProcess(root: string, base: string, args: string[], actor: "person" | "agent" = "person") {
  const env: Record<string, string | undefined> = { ...process.env, HOME: root, AMEM_HOME: base };
  delete env.AGENTHUB_PEER_ID;
  if (actor === "agent") env.AGENTHUB_PEER_ID = "fixture";
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../bin/amem.js"), ...args], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
  return { exitCode: result.exitCode, stdout: Buffer.from(result.stdout).toString(), stderr: Buffer.from(result.stderr).toString() };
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
    if (args[0] === "decay") {
      const plan = JSON.parse(output) as Record<string, unknown>;
      expect(Object.keys(plan).sort()).toEqual(["at", "citationHistory", "citedExemptions", "cutoff", "days", "demoteExpiresAt", "entries", "profile", "project", "truncated", "withheld"]);
      expect(plan.project).toBe(f.project); expect(plan.days).toBe(90); expect(plan.entries).toEqual([]);
      expect(typeof plan.profile).toBe("string"); expect(plan.citationHistory).toBe("unknown");
    }
    else if (args[0] === "vault-candidates") expect(JSON.parse(output)).toEqual([]);
    else {
      const plan = JSON.parse(output) as { schema: string; project: string; rows: unknown[]; counts: { eligible: number; selected: number }; seal: string };
      expect(plan.schema).toBe("agent-mem.prune-plan/v1"); expect(plan.project).toBe(f.project);
      expect(plan.rows).toEqual([]); expect(plan.counts).toMatchObject({ eligible: 0, selected: 0 }); expect(plan.seal).toMatch(/^[a-f0-9]{64}$/);
      writeFileSync(join(f.root, "empty-prune-plan.json"), output);
      const applied = JSON.parse(await runCli(["prune", "--apply", "--plan", join(f.root, "empty-prune-plan.json"), "--json"], f.context)) as { completed: string[] };
      expect(applied).toEqual({ completed: [] });
    }
    expect(existsSync(f.currentDir)).toBe(false);
  }

  const f = await absentProject();
  let decayError = "";
  try { await runCli(["decay", "--days", "abc", "--json"], f.context); } catch (error) { decayError = String(error); }
  expect(decayError).toContain("decay days must be a positive decimal integer");
  let decayRangeError = "";
  try { await runCli(["decay", "--days", "999999999", "--json"], f.context); } catch (error) { decayRangeError = String(error); }
  expect(decayRangeError).toContain("amem decay days are outside the supported range");
  let decayIdsError = "";
  try { await runCli(["decay", "mem:not-an-entry-id", "--json"], f.context); } catch (error) { decayIdsError = String(error); }
  expect(decayIdsError).toContain("amem decay accepts at most 64 distinct exact entry IDs");
  let pruneError = "";
  try { await runCli(["prune", "--cutoff", "nonsense", "--dry-run", "--json"], f.context); } catch (error) { pruneError = String(error); }
  expect(pruneError).toContain("amem prune cutoff must be canonical UTC and no later than now");
  let futurePruneError = "";
  try { await runCli(["prune", "--cutoff", "2999-01-01T00:00:00.000Z", "--dry-run", "--json"], f.context); } catch (error) { futurePruneError = String(error); }
  expect(futurePruneError).toContain("amem prune cutoff must be canonical UTC and no later than now");
  expect(existsSync(f.currentDir)).toBe(false);
});

test("console decay uses the configured window unless days are explicit", async () => {
  const f = await absentProjectWithSharedNote();
  writeFileSync(join(f.base, "settings.json"), JSON.stringify({ "decay.days": 12 }));
  const provider = await plugin.open({ home: f.root, log: () => {} }); providers.push(provider);
  const action = { action: "decay_apply", project: f.project };
  const preview = await provider.action(action) as { preview: string[]; fingerprint: string };
  expect(preview.preview[0]).toContain("older than 12 days");
  const explicit = await provider.action({ ...action, days: 3 }) as { preview: string[] };
  expect(explicit.preview[0]).toContain("older than 3 days");
  writeFileSync(join(f.base, "settings.json"), JSON.stringify({ "decay.days": 13 }));
  const refreshed = await provider.action({ ...action, confirmed: true, fingerprint: preview.fingerprint }) as typeof preview;
  expect(refreshed.preview[0]).toContain("older than 13 days");
  expect(await provider.action({ ...action, confirmed: true, fingerprint: refreshed.fingerprint })).toMatchObject({ ok: true, message: "demote: 1 notes" });
});

test("decay previews, vault candidates and console decay read shared user-shard notes without creating a project shard", async () => {
  const f = await absentProjectWithSharedNote(), absent = () => expect(existsSync(f.currentDir)).toBe(false);
  for (const args of [["decay", "--days", "1", "--json"], ["decay", "--days", "1", "--forget", "--json"]]) {
    const plan = JSON.parse(await runCli(args, f.context)) as { entries: { target: { id: string } }[] };
    expect(plan.entries.map(entry => entry.target.id)).toContain(f.id); absent();
  }
  const candidates = JSON.parse(await runCli(["vault-candidates", "--json"], f.context)) as { id: string }[];
  expect(candidates.map(row => row.id)).toContain(f.id); absent();

  const provider = await plugin.open({ home: f.root, log: () => {} }); providers.push(provider);
  const preview = await provider.action({ action: "decay_apply", project: f.project, days: 1 }) as { needsConfirm: boolean; preview: string[] };
  expect(preview.needsConfirm).toBe(true); expect(preview.preview.join("\n")).toContain("Shared deployment retention rule"); absent();
});

test("one reconciled user-shard opener serves every project read when the project generation is absent", async () => {
  const f = await absentProjectWithCanonicalAndAliasSharedNotes();
  const projectGeneration = join(f.currentDir, "generation.json"), captureGeneration = join(shardDir(f.base, f.captureOnlyProject), "generation.json");
  const ids = [f.canonicalId, f.aliasId], texts = ["Canonical shared deployment marker", "Alias shared deployment marker"];
  const assertNoGeneration = () => { expect(existsSync(projectGeneration)).toBe(false); expect(existsSync(captureGeneration)).toBe(false); };
  const cliCases: Array<{ args: string[]; actor?: "person" | "agent"; ids: string[]; texts: string[] }> = [
    { args: ["list", "--json"], ids, texts }, { args: ["list", "--json"], actor: "agent", ids, texts },
    { args: ["search", "shared deployment marker", "--json"], ids, texts }, { args: ["search", "shared deployment marker", "--json"], actor: "agent", ids, texts },
    { args: ["show", f.canonicalId, "--json"], ids: [f.canonicalId], texts: [texts[0]!] },
    { args: ["show", f.canonicalId, "--json"], actor: "agent", ids: [f.canonicalId], texts: [texts[0]!] },
    { args: ["show", f.aliasId, "--json"], ids: [f.aliasId], texts: [texts[1]!] },
    { args: ["show", f.aliasId, "--json"], actor: "agent", ids: [f.aliasId], texts: [texts[1]!] },
  ];
  for (const { args, actor, ids: expectedIds, texts: expectedTexts } of cliCases) {
    const result = cliProcess(f.root, f.base, args, actor);
    expect(result.exitCode, `${actor ?? "person"} amem ${args[0]} stderr: ${result.stderr}`).toBe(0);
    const value = JSON.parse(result.stdout) as unknown;
    const encoded = JSON.stringify(value);
    expect(encoded).toContain(f.project);
    for (const id of expectedIds) expect(encoded).toContain(id);
    for (const text of expectedTexts) expect(encoded).toContain(text);
    assertNoGeneration();
  }

  for (const args of [["decay", "--days", "1", "--json"], ["decay", "--days", "1", "--forget", "--json"]]) {
    const result = cliProcess(f.root, f.base, args);
    expect(result.exitCode).toBe(0);
    const value = JSON.parse(result.stdout) as { project: string; entries: { target: { id: string }; view: { project: string } }[] };
    expect(value.project).toBe(f.project);
    expect(value.entries.map(entry => entry.target.id)).toEqual(expect.arrayContaining(ids));
    expect(value.entries.every(entry => entry.view.project === f.project)).toBe(true);
    assertNoGeneration();
  }
  for (const actor of ["person", "agent"] as const) {
    const result = cliProcess(f.root, f.base, ["vault-candidates", "--json"], actor);
    expect(result.exitCode).toBe(0);
    const rows = JSON.parse(result.stdout) as { id: string; project: string }[];
    expect(rows.filter(row => ids.includes(row.id)).map(row => row.project)).toEqual([f.project, f.project]);
    assertNoGeneration();
  }

  const mcp = createMemoryMcp({ cwd: f.root, base: f.base, project: f.project });
  try {
    const search = await mcp.tools.amem_search({ query: "shared deployment marker" });
    const show = await mcp.tools.amem_show({ id: f.aliasId });
    const encoded = JSON.stringify({ search, show });
    expect(encoded).toContain(f.project);
    for (const id of ids) expect(encoded).toContain(id);
    for (const text of texts) expect(encoded).toContain(text);
    assertNoGeneration();
  } finally { mcp.close(); }

  const brief = await (await import("../src/session-brief.ts")).sessionStartBrief({ cwd: f.root, base: f.base, project: f.project });
  for (const text of texts) expect(brief.context).toContain(text);
  assertNoGeneration();

  const appliedResult = cliProcess(f.root, f.base, ["decay", "--days", "1", "--apply", "--confirm", "--json"]);
  expect(appliedResult.exitCode).toBe(0);
  const applied = JSON.parse(appliedResult.stdout) as { ids: string[] };
  expect(applied.ids).toEqual(expect.arrayContaining(ids));
  assertNoGeneration();

  const oldAt = Date.now() - 400 * 86400_000, user = openShardStore({ memoryDir: f.base, user: true, deferPromotions: true, now: () => oldAt });
  const consoleId = user.note({ op: "note", project: f.alias, scope: "shared", tier: "long", kind: "contract", peer: "person", source: "person",
    title: "Console alias shared marker", text: "The console can demote a shared row under its aliased project key.", about: [] }); user.close();
  const provider = await plugin.open({ home: f.root, log: () => {} }); providers.push(provider);
  const action = { action: "decay_apply", project: f.project, days: 1 };
  const preview = await provider.action(action) as { needsConfirm: boolean; fingerprint: string; preview: string[] };
  expect(preview.needsConfirm).toBe(true); expect(preview.preview.join("\n")).toContain("Console alias shared marker"); assertNoGeneration();
  expect(await provider.action({ ...action, confirmed: true, fingerprint: preview.fingerprint })).toMatchObject({ ok: true, message: "demote: 1 notes" });
  const userRead = openShardStore({ memoryDir: f.base, user: true, deferPromotions: true, reconcile: { canonical: f.project, aliases: [f.alias] } });
  try { expect(userRead.get(consoleId, f.project)?.project).toBe(f.project); expect(userRead.get(consoleId, f.project)?.tier).toBe("short"); }
  finally { userRead.close(); }
  assertNoGeneration();
});

test("onlyWithProjectRows counts reconciled alias rows in the shared user shard", async () => {
  const f = await absentProject(), alias = "github.com/fixture/only-alias-shared";
  appendAlias(f.base, { alias, key: f.project, actor: "person", machine: "fixture" });
  const user = openShardStore({ memoryDir: f.base, user: true, deferPromotions: true });
  const id = user.note({ op: "note", project: alias, scope: "shared", tier: "long", kind: "contract", peer: "person", source: "person", text: "alias-only shared row", about: [] }); user.close();
  const read = openCuratedForReadWithUserFallback(f.base, f.project, { onlyWithProjectRows: true });
  expect(read).toBeDefined();
  try { expect(read!.list({ project: f.project }).map(row => row.id)).toContain(id); expect(read!.get(id, f.project)?.project).toBe(f.project); }
  finally { read?.close(); }
  expect(existsSync(f.currentDir)).toBe(false);
});

test("decay uses the fixed deadline and can apply against the shared store without creating a project shard", async () => {
  const empty = await absentProject();
  const preview = JSON.parse(await runCli(["decay", "--json"], empty.context));
  expect(preview.entries).toEqual([]);
  expect(Date.parse(preview.demoteExpiresAt) - Date.parse(preview.at)).toBe(14 * 86_400_000);
  expect(JSON.parse(await runCli(["decay", "--days", "1", "--apply", "--confirm", "--json"], empty.context)))
    .toEqual({ action: "demote", ids: [] });
  expect(existsSync(empty.currentDir)).toBe(false);

  const f = await absentProjectWithSharedNote();
  const applied = JSON.parse(await runCli(["decay", "--days", "1", "--apply", "--confirm", "--json"], f.context)) as { action: string; ids: string[] };
  expect(applied).toMatchObject({ action: "demote", ids: [f.id] });
  expect(existsSync(f.currentDir)).toBe(false);
  const user = openShardStore({ memoryDir: f.base, user: true, deferPromotions: true });
  try { expect(user.get(f.id, f.project)?.tier).toBe("short"); } finally { user.close(); }
});

test("CLI decay, vault-candidates and prune restore archive and forget refusals for people and agents", async () => {
  for (const state of ["archive", "forget"] as const) {
    const f = await absentProject(), writer = openShardStore({ memoryDir: f.base, project: f.project, deferPromotions: true });
    writer.note({ op: "note", project: f.project, scope: "project", tier: "long", kind: "contract", peer: "person", source: "person",
      title: `Lifecycle ${state} fixture`, text: "A note for lifecycle preview refusal coverage.", about: [] });
    const machine = writer.machine.id; writer.close();
    appendLifecycle(f.base, { op: state, key: f.project, actor: "person", machine });
    expect(projectState(f.base, f.project)).toBe(state === "archive" ? "archived" : "forgotten");
    expect(projectState(memoryHome(), f.project)).toBe(state === "archive" ? "archived" : "forgotten");
    expect(() => assertProjectActive(memoryHome(), f.project)).toThrow(state === "archive" ? /is archived/ : /is forgotten/);
    const commands: Array<{ args: string[]; env: Record<string, string> }> = [
      { args: ["prune", "--cutoff", "2026-12-12T00:00:00.000Z", "--dry-run", "--json"], env: {} },
      { args: ["prune", "--cutoff", "2026-12-12T00:00:00.000Z", "--dry-run", "--json"], env: { AGENTHUB_PEER_ID: "fixture" } },
      { args: ["decay", "--json"], env: {} },
      { args: ["vault-candidates", "--json"], env: {} },
    ];
    for (const { args, env } of commands) {
      expect(agentMarked(env)).toBe(Object.hasOwn(env, "AGENTHUB_PEER_ID"));
      let message = "";
      try { await runCli(args, { ...f.context, env }); } catch (error) { message = String(error); }
      expect(message, `${args[0]} ${state}`).not.toBe("");
      expect(message).toContain(env.AGENTHUB_PEER_ID !== undefined ? "Memory operation unavailable or refused"
        : state === "archive" ? "is archived: amem project unarchive brings it back" : "is forgotten: it is out of recall for good");
    }
    const userPrune = JSON.parse(await runCli(["prune", "--user", "--cutoff", "2026-12-12T00:00:00.000Z", "--dry-run", "--json"], f.context)) as { rows: unknown[] };
    expect(userPrune.rows).toEqual([]);
  }
});

test("console no-store decay and prune validate days and cutoffs before returning an empty result", async () => {
  const f = await absentProject(), provider = await plugin.open({ home: f.root, log: () => {} }); providers.push(provider);
  const folder = () => expect(existsSync(f.currentDir)).toBe(false);
  for (const days of ["not-a-number", 999999999]) {
    const result = await provider.action({ action: "decay_apply", project: f.project, days });
    expect(result).toMatchObject({ ok: false, error: "amem decay days are outside the supported range; use a smaller positive whole number and retry" });
    folder();
  }
  for (const cutoff of ["nonsense", "2999-01-01T00:00:00.000Z"]) {
    const result = await provider.action({ action: "prune", project: f.project, cutoff });
    expect(result).toMatchObject({ ok: false, error: "amem prune cutoff must be canonical UTC and no later than now; provide a valid cutoff and retry" });
    folder();
  }
  expect(await provider.action({ action: "decay_apply", project: f.project, days: 1 })).toEqual({ ok: true, message: "No eligible notes" });
  expect(await provider.action({ action: "prune", project: f.project, cutoff: "2026-12-12T00:00:00.000Z" })).toEqual({ ok: true, message: "No eligible notes" });
  folder();
});
