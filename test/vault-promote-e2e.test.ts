import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { appendLifecycle } from "../src/memory/lifecycle.ts";
import { appendAlias, shardDir } from "../src/memory/shard.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { MemoryStore, openExistingShardStore, openShardStore } from "../src/memory/store.ts";
import type { VaultResultReport } from "../src/memory/vault-confirm.ts";
import type { FakeState, FakeVmem } from "./fixtures/fake-vmem.ts";

const homes: string[] = [], previous = process.env.AMEM_HOME;
afterEach(() => {
  if (previous === undefined) delete process.env.AMEM_HOME;
  else process.env.AMEM_HOME = previous;
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

// Only the child executable is a stand-in. Each CLI call reopens the actual shard and plan files.
/** `shared`: write the entries as shared ones under an older key, then alias it to the project (#1307). Only vmem 0.26.7 and later read them. */
async function fixture(shared?: "with shard" | "without shard" | "archived") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amem-preserve-")));
  homes.push(root);
  const cwd = join(root, "repo"), vault = join(root, "vault"), bin = join(root, "bin"), base = join(root, "memory");
  for (const dir of [cwd, vault, bin]) mkdirSync(dir);
  const env = { AMEM_HOME: base, HOME: root, VMEM_HOME: vault, PATH: `${bin}:/usr/bin:/bin` };
  process.env.AMEM_HOME = base;
  const project = memoryProjectKey(cwd);
  new MemoryStore({ home: root, screen: () => "keep" }).close();
  await migrateShards({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
  const older = "github.com/fixture/older-key", merged = { memoryDir: base, screen: () => "promote" as const, reconcile: { canonical: project, aliases: shared ? [older] : [] } };
  const open = () => shared === "without shard" ? openExistingShardStore({ ...merged, user: true })! : openShardStore({ ...merged, project });
  const titles: Record<string, string> = {}, writer = shared ? openShardStore({ memoryDir: base, user: true, deferPromotions: true }) : open();
  try {
    for (const title of ["Save a resume cursor", "Keep a single writer", "Check each receipt"]) {
      const id = writer.note({ op: "note", kind: "decision", tier: "long", scope: shared ? "shared" : "project", project: shared ? older : project, peer: "person", source: "person", title, text: title + ".", about: [] });
      titles[id] = title;
    }
  } finally { writer.close(); }
  if (shared) {
    open().close();
    if (shared === "archived") { openShardStore({ memoryDir: base, project: older, deferPromotions: true }).close(); appendLifecycle(base, { op: "archive", key: older, actor: "person", machine: "fixture" }); }
    appendAlias(base, { alias: older, key: project, actor: "person", machine: "fixture" });
  }
  const executable = join(bin, "vmem");
  writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fixtures/fake-vmem.ts")}" "$@"\n`, { mode: 0o755 });
  function configure(options: FakeVmem = {}) {
    const personal = { id: "personal", path: vault, kind: "personal", write: "cli", domains: ["research"], registry: join(vault, "registry.yaml"), pii: "allow", piiPolicy: {} };
    writeFileSync(join(vault, "fake.json"), JSON.stringify({ live: true, vaults: [personal], titles, ...(shared ? { version: "0.26.7" } : {}), ...options }));
  }
  configure();
  async function command(args: string[], path = env.PATH) {
    let exit = 0;
    const text = await runCli(args, { cwd, env: { ...env, PATH: path }, stdinTTY: false, now: () => new Date(2026, 11, 23, 12).getTime(), onExitCode: code => { exit = code; } });
    return { text, exit };
  }
  function evidence() {
    const file = join(vault, "state.json"), state: FakeState = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { notes: {}, log: [] };
    const reader = open();
    try { return { ...state, links: reader.vaultLinks(project).map(({ target, path }) => ({ target, path })) }; }
    finally { reader.close(); }
  }
  async function preview(count: number) {
    const { candidates } = JSON.parse((await command(["vault-promote", "--json"])).text) as { candidates: { prefix: string; id: string }[] };
    expect(candidates).toHaveLength(3);
    const selection = candidates.slice(0, count);
    for (const row of selection) {
      expect(row.id.startsWith(row.prefix)).toBe(true);
      expect(row.prefix.length).toBeLessThan(row.id.length);
    }
    const chosen = selection.map(row => row.prefix).join(",");
    const plan = await command(["vault-promote", "--select", chosen, "--vault", "personal", "--domain", "research", "--topics", "pipelines", "--log-project", "data-tools", "--json"]);
    expect(plan.exit, plan.text).toBe(0);
    const { planId, state } = JSON.parse(plan.text);
    expect(state).toBe("ready");
    expect(evidence()).toEqual({ notes: {}, log: [], links: [] });
    return { id: planId as string, entries: selection.map(row => row.id) };
  }
  async function confirm(id: string, expected: number) {
    const run = await command(["vault-promote", "--confirm", id, "--json"]);
    expect(run.exit).toBe(expected);
    return JSON.parse(run.text) as VaultResultReport;
  }
  async function checkResult(id: string): Promise<VaultResultReport> {
    const before = evidence();
    const json = await command(["vault-promote", "--result", id, "--json"]);
    const plain = await command(["vault-promote", "--result", id]);
    const report = JSON.parse(json.text) as VaultResultReport;
    expect(report.checkedOnly).toBe(true);
    expect(plain.exit).toBe(json.exit);
    expect(plain.text).toContain("Capture retention does not");
    for (const [index, item] of report.items.entries()) {
      const section = plain.text.split(item.prefix + " " + item.state + ":")[1]!;
      const next = report.items[index + 1];
      const block = next ? section.split(next.prefix + " ")[0]! : section;
      for (const [label, value] of [["Note", item.note], ["Link", item.link], ["Log", item.log]] as const)
        expect(block).toMatch(new RegExp(label + "[ :·\\s]+" + value.replace("-", " ")));
    }
    expect(evidence()).toEqual(before);
    return report;
  }
  return { base, project, vault, bin, command, configure, preview, confirm, checkResult, evidence, titles };
}

test("AC1, AC2, AC10, AC11: three displayed prefixes, one confirmation and read-only verification", async () => {
  const f = await fixture(), { id, entries } = await f.preview(3);
  const confirmed = await f.confirm(id, 0);
  expect(confirmed.state).toBe("complete");
  const result = await f.checkResult(id);
  expect(result.items.map(item => [item.id, item.state, item.note, item.link, item.log])).toEqual(entries.map(entry => [entry, "done", "ok", "ok", "ok"]));
  const { notes, links, log } = f.evidence();
  expect([Object.keys(notes).length, links.length, log.length]).toEqual([3, 3, 3]);
  for (const entry of entries) {
    const path = links.find(link => link.target === entry)!.path;
    expect(notes[path]).toContain("mem:" + entry);
    expect(log.filter(line => line.includes("mem:" + entry) && line.includes(path))).toHaveLength(1);
    expect((await f.command(["show", entry])).text).toContain(f.titles[entry]!);
  }
}, 120_000);

for (const shared of ["with shard", "without shard"] as const) test(`#1307: promoting a shared entry of an aliased older key reports done, and a repeat reports already linked (project ${shared})`, async () => {
  const f = await fixture(shared), { id, entries } = await f.preview(1), { id: repeat } = await f.preview(1);
  expect(repeat).not.toBe(id);
  for (const report of [await f.confirm(id, 0), await f.checkResult(id), await f.confirm(id, 0)])
    expect(report.items.map(item => [item.id, item.state, item.note, item.link, item.log])).toEqual([[entries[0]!, "done", "ok", "ok", "ok"]]);
  expect((await f.confirm(repeat, 0)).items.map(item => [item.id, item.state, item.link])).toEqual([[entries[0]!, "already-linked", "ok"]]);
  const { notes, links, log } = f.evidence();
  expect([Object.keys(notes).length, links.map(link => link.target), log.length]).toEqual([1, [entries[0]!], 1]);
  const { candidates } = JSON.parse((await f.command(["vault-promote", "--json"])).text) as { candidates: { id: string }[] };
  expect(candidates.map(row => row.id)).not.toContain(entries[0]!);
  expect(candidates).toHaveLength(2);
  expect(existsSync(shardDir(f.base, f.project))).toBe(shared === "with shard");
}, 120_000);

test("#1307: a refused entry names the vmem release that reads older keys, unless that release would refuse it too", async () => {
  const refused = async (f: Awaited<ReturnType<typeof fixture>>) => {
    const [row] = (JSON.parse((await f.command(["vault-promote", "--json"])).text) as { candidates: { prefix: string }[] }).candidates;
    const { text, exit } = await f.command(["vault-promote", "--select", row!.prefix, "--vault", "personal", "--domain", "research", "--topics", "pipelines", "--log-project", "data-tools", "--json"]);
    const plan = JSON.parse(text) as { state: string; planId: string | null; items: { state: string; issues: { code: string; message: string }[] }[] };
    expect([exit, plan.state, plan.planId, plan.items.map(item => item.state)]).toEqual([1, "not-ready", null, ["refused"]]);
    return plan.items[0]!.issues.filter(issue => issue.code === "amem").map(issue => issue.message);
  };
  const active = await fixture("with shard");
  active.configure({ version: "0.26.6" });
  expect(await refused(active)).toEqual([expect.stringContaining("vmem 0.26.6 reads only the current one. If the entry was saved under an older key, install vault-mem 0.26.7 or a later release")]);
  const archived = await fixture("archived");
  expect(await refused(archived)).toEqual([]);
  archived.configure({ version: "0.26.6" });
  expect(await refused(archived)).toEqual([]);
}, 120_000);

test("AC5, AC11: a refused middle item leaves two complete receipts", async () => {
  const f = await fixture(), { id, entries } = await f.preview(3);
  f.configure({ refuse: { [entries[1]!]: { code: "L09", message: "log event refused, nothing written: project is absent from the configured registry" } } });
  const run = await f.confirm(id, 1);
  expect(run.state).toBe("partial");
  const result = await f.checkResult(id);
  for (const report of [run, result]) {
    expect(report.items.map(item => [item.state, item.note, item.link, item.log])).toEqual([
      ["done", "ok", "ok", "ok"], ["refused", "not-expected", "not-expected", "not-expected"], ["done", "ok", "ok", "ok"],
    ]);
  }
  const { notes, log, links } = f.evidence();
  expect([Object.keys(notes).length, log.length, links.length]).toEqual([2, 2, 2]);
  expect(links.map(row => row.target)).not.toContain(entries[1]!);
}, 120_000);

test.each(["note", "log", "link"] as const)("AC6: recovery at the %s fault never duplicates a note or event", async point => {
  const f = await fixture(), { id } = await f.preview(1);
  f.configure(point === "link" ? { failAt: "link" } : { die: point });
  const first = (await f.confirm(id, 1)).items[0]!;
  expect(first.state).toBe("partial");
  if (point === "link") expect(first.issues[0]?.code).toBe("LINK");
  const before = f.evidence();
  expect([Object.keys(before.notes).length, before.log.length, before.links.length]).toEqual([1, point === "note" ? 0 : 1, 0]);
  f.configure();
  // Only the killed fixture child leaves this synthetic lock. Simulate its owner's cleanup.
  if (point !== "link") rmSync(join(f.vault, "mutation.lock"));
  const retry = await f.confirm(id, point === "note" ? 1 : 0);
  const item = retry.items[0]!;
  expect(item.state).toBe(point === "note" ? "partial" : "done");
  expect([item.note, item.link, item.log]).toEqual(["ok", "ok", point === "note" ? "failed" : "ok"]);
  if (point === "note") expect(item.next?.some(line => line.startsWith("vmem log append "))).toBe(true);
  const after = f.evidence();
  expect(after.notes).toEqual(before.notes);
  expect(after.log).toEqual(before.log);
  expect(after.links).toHaveLength(1);
}, 120_000);

test("AC8: old or absent vmem leaves candidate listing available", async () => {
  const f = await fixture();
  f.configure({ version: "0.26.1" });
  await expect(f.command(["vault-promote"])).rejects.toThrow(/Install vault-mem 0\.26\.2/);
  rmSync(join(f.bin, "vmem"));
  await expect(f.command(["vault-promote"], f.bin)).rejects.toThrow(/not installed or not on PATH/);
  expect(JSON.parse((await f.command(["vault-candidates", "--json"], f.bin)).text)).toHaveLength(3);
  expect(f.evidence()).toEqual({ notes: {}, log: [], links: [] });
}, 30_000);
