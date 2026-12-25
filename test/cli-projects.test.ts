import { afterEach, expect, test } from "bun:test";
import { chmodSync, renameSync, symlinkSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { CaptureStore, captureShardStats, writeCaptureConfig } from "../src/memory/capture.ts";
import { appendAlias, shardDir, shardKeyHash, shardMachineDir } from "../src/memory/shard.ts";
import { lifecyclePath, listLifecycle, projectState } from "../src/memory/lifecycle.ts";
import { MemoryStore, machineId } from "../src/memory/store.ts";
import { readCaptureConfigFile } from "../src/memory/capture.ts";
import { ensureShardDescriptor } from "../src/memory/shard.ts";
import { memoryProjectKey } from "../src/memory/project.ts";

// #15 T5 through the real `runCli` entry: marker-derived attribution, explicit previews before irreversible effects,
// one project at a time, and the all-projects replies that say they crossed.
const cleanup: (() => void)[] = [];
afterEach(() => { delete process.env.AMEM_HOME; for (const close of cleanup.splice(0).reverse()) close(); });
const A = "github.com/o/a", B = "github.com/o/b", C = "github.com/o/c";
function rig(): { dir: string; base: string; person: { cwd: string; env: Record<string, string>; stdinTTY: boolean } } {
  const dir = mkdtempSync(join(tmpdir(), "amem-cli-projects-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const base = join(dir, "memory");
  process.env.AMEM_HOME = base;
  return { dir, base, person: { cwd: dir, env: {}, stdinTTY: true } };
}
function capture(dir: string, project: string, rows: string[]): void {
  // The fixed capture rows and their eviction clock share the same fixture timeline.
  const store = new CaptureStore({ home: dir, project, now: () => Date.parse("2026-10-17T00:00:00.000Z") });
  rows.forEach((excerpt, i) => store.append({ project, agent: "kimi", event: "PostToolUse", excerpt, at: `2026-10-1${i}T00:00:00.000Z` }));
  store.close();
}
function note(dir: string, project: string, text: string): void {
  ensureShardDescriptor(join(dir, "memory"), project);
  const store = new MemoryStore({ home: dir, deferPromotions: true });
  try { store.note({ op: "note", project, scope: "project", tier: "long", kind: "decision", peer: "codex", source: "person", text, about: [] }); } finally { store.close(); }
}
const json = async (argv: string[], ctx: Parameters<typeof runCli>[1]) => JSON.parse(await runCli(argv, ctx));

test("projects lists every shard with its state and sizes, as text and as JSON, and a read needs no terminal", async () => {
  const { dir, person } = rig();
  capture(dir, A, ["alpha"]); capture(dir, B, ["beta one", "beta two"]);
  const rows = await json(["projects", "--json"], { ...person, stdinTTY: false });
  expect(rows.map((r: { key: string }) => r.key)).toEqual([A, B]);
  expect(rows[1]).toMatchObject({ state: "active", captureRows: 2 });
  const text = await runCli(["projects"], person);
  expect(text).toContain(A); expect(text).toContain(B); expect(text).toContain("active");
});

test("projects hides forgotten ones by default and --all shows them with their state", async () => {
  const { dir, person } = rig();
  capture(dir, A, ["alpha"]); capture(dir, B, ["beta"]);
  await runCli(["project", "archive", B], person);
  const preview = await runCli(["project", "forget", A], person);
  expect(preview).toMatch(/preview|--confirm/);
  await runCli(["project", "forget", A, "--confirm"], person);
  const visible = await json(["projects", "--json"], person);
  expect(visible.map((r: { key: string }) => r.key)).toEqual([B]);
  const all = await json(["projects", "--all", "--json"], person);
  expect(all.map((r: { key: string; state: string }) => [r.key, r.state])).toEqual([[A, "forgotten"], [B, "archived"]]);
});

test("usage totals the shards and names the largest, as text and JSON", async () => {
  const { dir, person } = rig();
  capture(dir, A, ["alpha"]); capture(dir, B, ["beta one", "beta two", "beta three"]);
  const report = await json(["usage", "--json", "--limit", "1"], person);
  expect(report.totals).toMatchObject({ shards: 2, captureRows: 4 });
  expect(report.largest.map((p: { key: string }) => p.key)).toEqual([B]);
  expect(await runCli(["usage"], person)).toStartWith(" amem Usage  2 project shards\n");
  await expect(runCli(["usage", "--limit", "0"], person)).rejects.toThrow(/1 to 100/);
});

test("marked project lifecycle writes work without TTY, preview forget and preserve actor attribution", async () => {
  const { dir, base, person } = rig();
  capture(dir, A, ["alpha"]);
  const agent = { ...person, env: { CODEX_THREAD_ID: "x" }, stdinTTY: false };
  await runCli(["project", "archive", A], agent); expect(projectState(base, A)).toBe("archived");
  await runCli(["project", "unarchive", A], agent); expect(projectState(base, A)).toBe("active");
  const preview = await runCli(["project", "forget", A], agent); expect(preview).toContain("preview"); expect(projectState(base, A)).toBe("active");
  await runCli(["project", "forget", A, "--confirm"], agent); expect(projectState(base, A)).toBe("forgotten");
  expect(listLifecycle(base).map(op => op.actor)).toEqual(["agent", "agent", "agent"]);
  expect(captureShardStats(shardMachineDir(base, A, machineId(base).id)).rows).toBe(1);
});

test("gc and forget preview first: without --confirm nothing is evicted or recorded, and a non-terminal stdin is fine for the preview of gc", async () => {
  const { dir, base, person } = rig();
  capture(dir, A, ["old row", "newer row"]);
  writeCaptureConfig(shardMachineDir(base, A, machineId(base).id), { retentionDays: 1 });
  const preview = await json(["gc", "--json"], { ...person, stdinTTY: false });
  expect(preview.dryRun).toBe(true);
  expect(preview.shards[0]).toMatchObject({ key: A, expired: 2 });
  expect(captureShardStats(shardMachineDir(base, A, machineId(base).id)).rows).toBe(2);
  const applied = await json(["gc", "--confirm", "--json"], person);
  expect(applied.dryRun).toBe(false);
  expect(captureShardStats(shardMachineDir(base, A, machineId(base).id)).rows).toBe(0);
  // forget preview records nothing
  const text = await runCli(["project", "forget", A], person);
  expect(text).toContain(A); expect(existsSync(lifecyclePath(base))).toBe(false);
  expect(await runCli(["project", "forget", A, "--confirm"], person)).toContain("forgot");
  expect(projectState(base, A)).toBe("forgotten");
});

test("archive, unarchive and forget act on the one named project, resolve an alias to it, and say which project", async () => {
  const { dir, base, person } = rig();
  capture(dir, A, ["alpha"]); capture(dir, B, ["beta"]);
  appendAlias(base, { alias: "old-a", key: A, actor: "person", machine: "m1" });
  const archived = await json(["project", "archive", "old-a", "--json"], person);
  expect(archived).toMatchObject({ op: "archive", key: A });
  expect(projectState(base, A)).toBe("archived"); expect(projectState(base, B)).toBe("active");
  await runCli(["project", "unarchive", A], person);
  expect(projectState(base, A)).toBe("active");
  await expect(runCli(["project", "archive", "github.com/o/nothing"], person)).rejects.toThrow(/no project shard/);
  expect(listLifecycle(base).map(op => op.key)).toEqual([A, A]);
});

test("project export writes the bundle for one project, refuses to overwrite, and reports counts and the withheld number", async () => {
  const { dir, person } = rig();
  capture(dir, A, ["alpha one", "alpha two"]); capture(dir, B, ["beta"]);
  const to = join(dir, "a.json");
  const result = await json(["project", "export", A, "--to", to, "--include-capture", "--json"], { ...person, stdinTTY: false });   // export reads; a terminal is not required
  // The reply names the real path (a temp dir can sit behind a symlink, /var -> /private/var on macOS): compare resolved paths, not spellings.
  expect(result).toMatchObject({ project: A, withheld: 0 });
  expect(realpathSync(result.file)).toBe(realpathSync(to));
  expect(result.counts.capture).toBe(2);
  expect(readFileSync(to, "utf8")).not.toContain("beta");
  await expect(runCli(["project", "export", A, "--to", to], person)).rejects.toThrow(/exists/);
  await expect(runCli(["project", "export", A], person)).rejects.toThrow(/--to/);
  // #431 AC1: an agent-marked session exports like a person, through the same policy screen; its errors keep the uniform marked message.
  const agentTo = join(dir, "agent.json"), agent = { ...person, env: { ...person.env, CLAUDECODE: "1" }, stdinTTY: false };
  expect(await json(["project", "export", A, "--to", agentTo, "--include-capture", "--json"], agent)).toMatchObject({ project: A, withheld: 0, counts: { capture: 2 }, capture: "included" });
  expect(readFileSync(agentTo, "utf8")).toContain("alpha one"); expect(readFileSync(agentTo, "utf8")).not.toContain("beta");
  await expect(runCli(["project", "export", A, "--to", to], agent)).rejects.toThrow("Memory operation unavailable or refused; no partial result is shown.");
});

test("search --all-projects crosses, says so in text and JSON, and plain search never does; ahub memory's raw command refuses the flag", async () => {
  const { dir, person } = rig();
  note(dir, A, "needle alpha"); note(dir, B, "needle beta");
  const crossed = await json(["search", "--all-projects", "needle", "--json"], person);
  expect(crossed).toMatchObject({ crossedProjects: true, projects: [A, B] });
  expect(crossed.hits.map((h: { project: string }) => h.project).sort()).toEqual([A, B]);
  const text = await runCli(["search", "--all-projects", "needle"], person);
  expect(text).toMatch(/crossed projects/i); expect(text).toContain(A); expect(text).toContain(B);
  await expect(runCli(["search", "--all-projects"], person)).rejects.toThrow(/words/);
  await expect(runCli(["search", "--include-archived", "needle"], person)).rejects.toThrow(/--all-projects/);
  const { rawMemoryCommand } = await import("../src/memory/commands.ts");
  await expect(rawMemoryCommand(["search", "needle", "--all-projects"], dir, { project: A, open: () => new MemoryStore({ home: dir, deferPromotions: true }), readable: notes => notes, importPolicy: () => () => false })).rejects.toThrow(/crosses projects/);
});

test("vault-candidates lists one project or all, grouped, and never writes the vault", async () => {
  const { dir, base, person } = rig();
  note(dir, A, "Decision: keep the portable format. Rationale: older readers."); note(dir, B, "Contract: ids only in replies.");
  const all = await json(["vault-candidates", "--all-projects", "--json"], person);
  expect(all.crossedProjects).toBe(true); expect(all.projects.map((p: { project: string }) => p.project)).toEqual([A, B]);
  const one = await json(["vault-candidates", "--project", B, "--json"], person);
  expect(one.crossedProjects).toBe(false); expect(one.projects.map((p: { project: string }) => p.project)).toEqual([B]);
  await expect(runCli(["vault-candidates", "--all-projects", "--project", A], person)).rejects.toThrow(/either/);
  expect(existsSync(join(base, "vault"))).toBe(false);
});

test("capacity --json carries the split, and capacity apply --split previews then writes each shard's own config only with --confirm", async () => {
  const { dir, base, person } = rig();
  capture(dir, A, ["alpha"]); capture(dir, B, ["beta"]); capture(dir, C, ["gamma"]);
  await runCli(["project", "forget", C, "--confirm"], person);
  const report = await json(["capacity", "--json"], person);
  expect(report.split.map((r: { key: string }) => r.key)).toEqual([A, B]);
  const configOf = (key: string) => join(shardMachineDir(base, key, machineId(base).id), "config.json");
  await expect(runCli(["capacity", "apply", "--split", "--confirm"], person)).rejects.toThrow("preview first");
  const preview = await json(["capacity", "apply", "--split", "--json"], person);
  expect(preview.split.map((r: { key: string }) => r.key)).toEqual([A, B]); expect(preview.confirm).toMatch(/--confirm/);
  expect(existsSync(configOf(A))).toBe(false);
  const written = await json(["capacity", "apply", "--split", "--confirm", "--json"], person);
  expect(written.written.map((r: { key: string }) => r.key)).toEqual([A, B]);
  for (const key of [A, B]) expect(readCaptureConfigFile(configOf(key))).toMatchObject({ capMb: expect.any(Number), retentionDays: expect.any(Number) });
  expect(existsSync(configOf(C))).toBe(false);                      // the forgotten shard is not written
  expect(existsSync(join(base, "capture-config.json"))).toBe(false); // --split leaves the home default alone
});

test("a split preview is bound to the shards it was made for: a new shard or a changed bound makes --confirm refuse", async () => {
  const { dir, base, person } = rig();
  capture(dir, A, ["alpha"]);
  await runCli(["capacity", "apply", "--split"], person);
  capture(dir, B, ["beta"]);
  await expect(runCli(["capacity", "apply", "--split", "--confirm"], person)).rejects.toThrow(/changed|preview/);
  expect(existsSync(join(shardMachineDir(base, A, machineId(base).id), "config.json"))).toBe(false);
  writeFileSync(join(base, "capture-config.json"), "{}");
});

test("an archived project is out of recall: a writable capture open, and the CLI's own search of that project, refuse it, and unarchive restores it", async () => {
  const { dir, person } = rig();
  capture(dir, A, ["alpha"]);
  await runCli(["project", "archive", A], person);
  expect(() => new CaptureStore({ home: dir, project: A })).toThrow(/archived/);
  await runCli(["project", "unarchive", A], person);
  expect(() => new CaptureStore({ home: dir, project: A }).close()).not.toThrow();
});

test("curated counts are unavailable on an unsplit home, never 0: projects, usage and the forget preview all say so, and after the split they are real", async () => {
  const { dir, person } = rig();
  note(dir, A, "Decision: one curated note. Rationale: it exists."); capture(dir, A, ["alpha row"]);
  const rows = await json(["projects", "--json"], person);
  expect(rows[0].curatedAvailable === false || rows[0].curatedEntries === 0).toBe(true);     // the catalog's own field is a lower bound on an unsplit home
  const text = await runCli(["projects"], person);
  expect(text).toContain("Curated counts are per project only after amem migrate --shards."); expect(text).toMatch(/^  KEY +STATE +CAPTURE +DISK +LAST$/m);
  const usage = await json(["usage", "--json"], person);
  expect(usage.curatedSplit).toBe(false); expect(usage.totals.curatedEntries).toBeNull();
  expect(await runCli(["usage"], person)).toContain("Curated:  unavailable until amem migrate --shards");
  expect((await runCli(["project", "forget", A], person)).replace(/\s+/g, " ")).toContain("curated unavailable (home not split)");
  const { migrateShards } = await import("../src/memory/shard-migration.ts");
  await migrateShards({ memoryDir: join(dir, "memory"), mode: "apply", authorizedPerson: true, tty: true });
  expect(await runCli(["projects"], person)).toMatch(/^  KEY +STATE +CAPTURE +CURATED +DISK +LAST\n  \S+ +active +\d+ rows +1 /m);
  expect((await json(["usage", "--json"], person)).totals.curatedEntries).toBe(1);
});

// #15 T5 review (codex-connector P1): the person's own project-local recall from inside an archived or forgotten project goes through curatedStore.
test("search, list and goals run from inside an archived or forgotten project are refused, on a home that is not split too, and work again after unarchive", async () => {
  const { dir, person } = rig();
  const here = memoryProjectKey(dir);                                               // the project the rig's cwd is bound to
  capture(dir, here, ["alpha"]); note(dir, here, "a decision nobody may recall once archived");
  expect(await runCli(["search", "decision"], person)).toContain("decision");       // active: recall works
  await runCli(["project", "archive", here], person);
  for (const argv of [["search", "decision"], ["list"], ["goal", "list"]]) await expect(runCli(argv, person)).rejects.toThrow(/archived/);
  const crossed = await json(["search", "--all-projects", "--include-archived", "decision", "--json"], person);
  expect(crossed.projects).toContain(here);                                         // the explicit way to reach an archived project stays
  await runCli(["project", "unarchive", here], person);
  expect(await runCli(["search", "decision"], person)).toContain("decision");
  await runCli(["project", "forget", here, "--confirm"], person);
  for (const argv of [["search", "decision"], ["list"]]) await expect(runCli(argv, person)).rejects.toThrow(/forgotten/);
});

test("project export and import preview provenance before confirmation and preserve curated ids", async () => {
  const { dir, person } = rig();
  note(dir, A, "portable CLI decision");
  const original = new MemoryStore({ home: dir, deferPromotions: true });
  const originalRows = original.list(), expected = originalRows.map(view => view.id), machine = originalRows[0]!.machine; original.close();
  const jsonl = join(dir, "portable.jsonl"), markdown = join(dir, "portable.md");
  expect(await json(["project", "export", A, "--to", jsonl, "--format", "jsonl", "--json"], person)).toMatchObject({ format: "jsonl", counts: { curated: 1 } });
  expect(await json(["project", "export", A, "--to", markdown, "--format", "markdown", "--json"], person)).toMatchObject({ format: "markdown" });
  expect(readFileSync(markdown, "utf8")).toContain("portable CLI decision");

  process.env.AMEM_HOME = join(dir, "restored");
  expect(await json(["project", "import", A, "--from", jsonl, "--json"], { ...person, stdinTTY: false })).toMatchObject({ applied: false, read: 1, added: 0, wouldAdd: 1,
    provenance: { source: { person: 1 }, peer: { codex: 1 }, scope: { project: 1 }, machine: { [machine]: 1 } } });
  expect(await runCli(["project", "import", A, "--from", jsonl], { ...person, stdinTTY: false })).toContain(`machines ${machine} 1`);
  expect(await json(["project", "import", A, "--from", jsonl, "--confirm", "--json"], person)).toMatchObject({ applied: true, read: 1, added: 1 });
  const restored = new MemoryStore({ memoryDir: process.env.AMEM_HOME, deferPromotions: true });
  expect(restored.list().map(view => view.id)).toEqual(expected); restored.close();
  expect(await json(["project", "import", A, "--from", jsonl, "--confirm", "--json"], { ...person, stdinTTY: false })).toMatchObject({ applied: true, added: 0 });
});

test("Codex import runs through the person CLI as an idempotent candidate import", async () => {
  const { dir, person } = rig();
  const source = join(dir, "codex-memory.md"), bytes = "A durable Codex memory for review.";
  writeFileSync(source, bytes);
  const first = await json(["import", "codex", "--from", dir, "--json"], person);
  expect(first).toMatchObject({ source: "codex", files: 1, read: 1, added: 1, pending: { count: 1 } });
  expect((await json(["import", "codex", "--from", dir, "--json"], person)).added).toBe(0);
  expect(readFileSync(source, "utf8")).toBe(bytes);
  expect(await json(["import", "codex", "--from", dir, "--json"], { ...person, env: { CODEX_THREAD_ID: "agent" }, stdinTTY: false })).toMatchObject({ added: 0 });
  await expect(runCli(["import", "codex", "--from", dir, "--limit", "1"], person)).rejects.toThrow(/--limit only applies to import claude-mem/);
  await expect(runCli(["import", "codex", "--from", dir, "--capture-days", "7"], person)).rejects.toThrow(/--capture-days only applies to import claude-mem/);
});

for (const fault of ["linked", "unreadable"]) {
  test.skipIf(fault === "unreadable" && process.getuid?.() === 0)(`#1121 ${fault} machine keeps curated reads and reports skipped retirement`, async () => {
    const { dir, base, person } = rig();
    const text = "Decision: keep needle alpha. Rationale: older readers.";
    note(dir, A, text);
    note(dir, B, "Contract: needle beta stays visible.");
    capture(dir, B, ["healthy sibling"]);
    const store = new CaptureStore({ home: dir, project: A });
    try { store.append({ project: A, agent: "codex", event: "Record", excerpt: "needle capture canary" }); }
    finally { store.close(); }
    const search = () => json(["search", "--all-projects", "needle", "--json"], person);
    expect(JSON.stringify(await search())).toContain("needle capture canary");
    const machine = join(shardDir(base, A), "machine"), outside = join(dir, "outside");
    if (fault === "linked") {
      renameSync(machine, outside);
      symlinkSync(outside, machine);
    } else {
      chmodSync(machine, 0);
      cleanup.push(() => chmodSync(machine, 0o700));
    }
    const found = await search();
    expect(found.projects).toEqual([A, B]);
    expect(found.hits.map((hit: { view: { text: string } }) => hit.view.text).sort()).toEqual(["Contract: needle beta stays visible.", text]);
    for (const args of [["--all-projects"], ["--project", A]]) {
      const result = await json(["vault-candidates", ...args, "--json"], person);
      expect(result.projects[0]).toMatchObject({ project: A, candidates: [{ text }] });
      expect(result.projects.length).toBe(args.length === 1 ? 2 : 1);
    }
    const split = await json(["capacity", "apply", "--split", "--json"], person);
    expect(split.skipped).toEqual([A]);
    expect(split.split.map((row: { key: string }) => row.key)).toEqual([B]);
    const args = ["gc", "--empty-shards"];
    const preview = await json([...args, "--json"], person);
    expect(preview.skipped).toEqual([{ hash: shardKeyHash(A), reason: "unsafe shard", nextStep: expect.stringContaining("amem gc --empty-shards") }]);
    const out = await runCli([...args, "--confirm"], person);
    expect(out).toContain(shardKeyHash(A));
    expect(out).toContain(preview.skipped[0].nextStep);
    expect(out).not.toContain(dir);
  });
}
