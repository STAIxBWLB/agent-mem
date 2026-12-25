import { afterEach, expect, test } from "bun:test";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { acquireMutation } from "../src/memory/mutation.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { MemoryStore, openShardStore } from "../src/memory/store.ts";
import type { VaultItemAccess, VaultResultReport } from "../src/memory/vault-confirm.ts";
import { expireVaultPlans } from "../src/memory/vault-plan-store.ts";
import type { VaultResultRecord } from "../src/memory/vault-result-store.ts";
import type { FakeState, FakeVmem } from "./fixtures/fake-vmem.ts";

// #1165 T3/T4. The stand-in keeps notes and log lines in a file and records real vault links in the isolated memory home.
const cleanup: (() => void)[] = [], prior = process.env.AMEM_HOME;
afterEach(() => { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; for (const fn of cleanup.splice(0).reverse()) fn(); });
const GOOD = ["--vault", "example", "--domain", "research", "--topics", "pipelines", "--log-project", "data-tools"];
const NOON = new Date(2026, 11, 23, 12).getTime(), HOUR = 3600_000;
const NAMES = ["Exports resume from a fresh cursor", "Queues keep a single writer", "Receipts are kept in order"];

async function rig(count = 3) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amem-vault-confirm-"))); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const base = join(root, "memory"), cwd = join(root, "repo"), bin = join(root, "bin"), vmemHome = join(root, "vmem");
  for (const dir of [cwd, bin, vmemHome]) mkdirSync(dir);
  const project = memoryProjectKey(cwd);
  new MemoryStore({ home: root, screen: () => "keep" }).close();
  await migrateShards({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
  const write = <T>(work: (store: MemoryStore) => T): T => { const store = openShardStore({ memoryDir: base, project, screen: () => "promote" }); try { return work(store); } finally { store.close(); } };
  const names = Array.from({ length: count }, (_, i) => NAMES[i] ?? `Extra note number ${i}`);
  const ids = write(store => names.map(text => store.note({ op: "note", project, scope: "project", tier: "long", kind: "decision", peer: "person", source: "person", title: text, text: `${text}.`, about: [] })));
  writeFileSync(join(bin, "vmem"), `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fixtures/fake-vmem.ts")}" "$@"\n`); chmodSync(join(bin, "vmem"), 0o755);
  const configure = (next: FakeVmem = {}) => writeFileSync(join(vmemHome, "fake.json"), JSON.stringify({ live: true, vaults: [{ id: "example", path: vmemHome, kind: "personal", write: "cli", registry: "/fixture/registry.yaml", domains: ["research", "projects"], pii: "allow", piiPolicy: {} }], titles: Object.fromEntries(ids.map((id, i) => [id, names[i]!])), ...next }));
  configure(); process.env.AMEM_HOME = base;
  const env: Record<string, string> = { PATH: `${bin}:/usr/bin:/bin`, VMEM_HOME: vmemHome, HOME: root };
  let exit = 0;
  const run = async (args: string[], options: { marked?: boolean; now?: number } = {}) => { exit = 0; return runCli(["vault-promote", ...args], { cwd, env: options.marked ? { ...env, CODEX_THREAD_ID: "fixture" } : env, stdinTTY: false, now: () => options.now ?? NOON, onExitCode: code => { exit = code; } }); };
  const plan = async (args: string[] = [], select = ids) => { const made = JSON.parse(await run(["--select", select.join(","), ...GOOD, ...args, "--json"])); if (!made.planId) throw new Error(JSON.stringify(made)); return made.planId as string; };
  const confirm = async (id: string, options: { marked?: boolean; now?: number } = {}) => JSON.parse(await run(["--confirm", id, "--json"], options)) as VaultResultReport;
  const result = async (id: string, options: { marked?: boolean; now?: number } = {}) => JSON.parse(await run(["--result", id, "--json"], options)) as VaultResultReport;
  const state = (): FakeState => existsSync(join(vmemHome, "state.json")) ? JSON.parse(readFileSync(join(vmemHome, "state.json"), "utf8")) as FakeState : { notes: {}, log: [] };
  const setState = (change: (state: FakeState) => void) => { const next = state(); change(next); writeFileSync(join(vmemHome, "state.json"), JSON.stringify(next)); };
  const links = () => write(store => store.vaultLinks(project).map(row => [row.target, row.path]));
  const calls = () => readFileSync(join(vmemHome, "calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line) as { args: string[]; env: Record<string, string> });
  const writesSent = () => calls().filter(call => call.args.includes("--confirm")).length;
  const record = (id: string) => JSON.parse(readFileSync(join(base, "vault-plans", `${id}.result.json`), "utf8")) as VaultResultRecord;
  const unlock = () => rmSync(join(vmemHome, "mutation.lock"), { force: true });
  /** Until the stand-in waits at this point. Its lock alone does not show that: it is taken before anything is written. */
  const waiting = async (point: NonNullable<FakeVmem["waitAt"]>, ended = () => false) => {
    const there = () => existsSync(join(vmemHome, `waiting.${point}`)) && (point === "lock" || existsSync(join(vmemHome, "mutation.lock"))), until = Date.now() + 20_000;
    while (!there()) { if (Date.now() > until || ended()) throw new Error(`the stand-in never reached ${point}`); await Bun.sleep(20); }
  };
  /** One note, one log line and one link per entry, whatever happened on the way. */
  const single = (count: number) => { expect(Object.keys(state().notes)).toHaveLength(count); expect(state().log).toHaveLength(count); expect(links()).toHaveLength(count); };
  return { root, base, cwd, project, ids, env, vmemHome, configure, run, plan, confirm, result, state, setState, links, calls, writesSent, record, unlock, waiting, single, write, exit: () => exit };
}
const states = (report: VaultResultReport) => report.items.map(item => item.state);
const fields = (report: VaultResultReport, index = 0) => { const item = report.items[index]!; return [item.note, item.link, item.log]; };

test("AC1, AC10, AC11: one confirm writes, links, logs and verifies every note of the plan", async () => {
  const f = await rig(), id = await f.plan(), report = await f.confirm(id);
  expect(f.exit()).toBe(0); expect(report.state).toBe("complete"); expect(states(report)).toEqual(["done", "done", "done"]);
  for (const i of [0, 1, 2]) expect(fields(report, i)).toEqual(["ok", "ok", "ok"]);
  f.single(3);
  for (const call of f.calls().filter(call => call.args.includes("--confirm"))) expect(call.args[call.args.indexOf("--expected-root") + 1]).toBe(f.vmemHome);
  const raw = readFileSync(join(f.base, "vault-plans", `${id}.result.json`), "utf8");
  expect(statSync(join(f.base, "vault-plans", `${id}.result.json`)).mode & 0o777).toBe(0o600);
  expect(raw).not.toMatch(/notes\/|cursor|writer|receipts/i);
  const text = await f.run(["--result", id]);
  for (const item of report.items) expect(text).toContain(`${item.prefix} done`);
  expect(text).toContain("3 of 3 notes complete"); expect(text).toContain("Capture retention does not");
  // The original is still readable, and confirming again writes nothing.
  expect(await runCli(["show", f.ids[0]!], { cwd: f.cwd, env: f.env })).toContain(NAMES[0]!);
  const sent = f.writesSent(), again = await f.confirm(id, { now: NOON + 5 * HOUR });
  expect(states(again)).toEqual(["done", "done", "done"]); expect(f.writesSent()).toBe(sent); f.single(3);
}, 120_000);

test("AC5: one refused note leaves the other two done, and the run is partial with exit 1", async () => {
  const f = await rig(), id = await f.plan();
  f.configure({ refuse: { [f.ids[1]!]: { code: "L09", message: "log event refused, nothing written: project is absent from the configured registry" } } });
  const report = await f.confirm(id);
  expect(f.exit()).toBe(1); expect(report.state).toBe("partial"); expect(states(report)).toEqual(["done", "refused", "done"]);
  expect(report.items[1]!.issues[0]!.code).toBe("L09"); expect(fields(report, 1)).toEqual(["not-expected", "not-expected", "not-expected"]); f.single(2);
  // A refusal is not an unknown write: the same plan can be confirmed again once the cause is gone.
  f.configure(); expect(states(await f.confirm(id))).toEqual(["done", "done", "done"]); f.single(3);
}, 120_000);

test("AC6: a vmem that dies at any point is read back, and a second run completes the note without repeating a step", async () => {
  for (const [die, first] of [["start", "failed"], ["note", "partial"], ["log", "partial"], ["link", "done"]] as const) {
    const f = await rig(1), id = await f.plan();
    f.configure({ die }); const report = await f.confirm(id);
    expect([die, report.items[0]!.state]).toEqual([die, first]); expect(f.exit()).toBe(first === "done" ? 0 : 1);
    if (first === "done") expect(report.items[0]!.hashCompared).toBe(false);
    f.configure(); f.unlock();
    const second = await f.confirm(id, { now: die === "start" ? NOON : NOON + 5 * HOUR });
    if (die !== "note") { expect([die, states(second)[0]]).toEqual([die, "done"]); f.single(1); continue; }
    // vmem cannot add only the event, so it stays partial with a command for the person, however often it is confirmed.
    expect(fields(second)).toEqual(["ok", "ok", "failed"]); expect(states(await f.confirm(id))).toEqual(["partial"]);
    expect(f.state().log).toEqual([]); expect(Object.keys(f.state().notes)).toHaveLength(1);
    const append = second.items[0]!.next!.find(line => line.startsWith("vmem log append"))!;
    expect(append).toBe(`vmem log append example LEARN data-tools mem:${f.ids[0]} 'promoted: decision' --dest ${second.items[0]!.path}`);
    f.setState(state => { state.log.push(`2026-12-23 13:00  LEARN  data-tools  mem:${f.ids[0]} → ${second.items[0]!.path}  — promoted: decision`); });
    expect(states(await f.result(id))).toEqual(["done"]); expect(states(await f.confirm(id))).toEqual(["done"]); f.single(1);
  }
}, 240_000);

test("AC6: a failed log or link step is partial, and only the link can be completed by a second run", async () => {
  const f = await rig(2), id = await f.plan();
  f.configure({ failAt: "link", only: f.ids[0]! }); const report = await f.confirm(id);
  expect(states(report)).toEqual(["partial", "done"]); expect(fields(report)).toEqual(["ok", "failed", "ok"]); expect(report.items[0]!.issues[0]!.code).toBe("LINK");
  f.configure(); expect(states(await f.confirm(id, { now: NOON + 24 * HOUR }))).toEqual(["done", "done"]); f.single(2);
  const g = await rig(1), other = await g.plan();
  g.configure({ failAt: "log" }); expect(fields(await g.confirm(other))).toEqual(["ok", "ok", "failed"]);
  // Two events for one entry are reported and never removed.
  g.setState(state => { const line = `2026-12-23 13:00  LEARN  data-tools  mem:${g.ids[0]} → ${Object.keys(state.notes)[0]}  — promoted: decision`; state.log.push(line, line); });
  const twice = await g.result(other); expect(states(twice)).toEqual(["partial"]); expect(twice.items[0]!.reason).toContain("2 events"); expect(twice.items[0]!.next!.join()).not.toContain("append");
}, 120_000);

test("a killed amem leaves vmem running: the next run waits for it, then finds one note, one event and one link", async () => {
  for (const waitAt of ["start", "note", "link"] as const) {
    const f = await rig(1), id = await f.plan();
    f.configure({ waitAt });
    // A separate amem process at the plan's own time.
    const script = `import { runCli } from ${JSON.stringify(join(import.meta.dir, "../src/cli.ts"))}; await runCli(["vault-promote", "--confirm", "${id}"], { cwd: process.cwd(), env: {}, stdinTTY: false, now: () => ${NOON}, onExitCode: () => {} });`;
    const amem = Bun.spawn([process.execPath, "-e", script], { cwd: f.cwd, env: { ...f.env, AMEM_HOME: f.base }, stdout: "ignore", stderr: "ignore" });
    await f.waiting(waitAt, () => amem.exitCode !== null);
    expect(f.record(id).items[0]!.phase).toBe("confirming");
    amem.kill("SIGKILL"); await amem.exited;
    // The lock of the dead run is free, but the first vmem still works: nothing is written twice.
    const during = await f.confirm(id); expect([waitAt as string, states(during)[0]!]).toEqual([waitAt, waitAt === "link" ? "done" : "unknown"]);
    writeFileSync(join(f.vmemHome, "go"), ""); const deadline = Date.now() + 20_000;
    while (existsSync(join(f.vmemHome, "mutation.lock")) && Date.now() < deadline) await Bun.sleep(20);
    expect([waitAt, states(await f.confirm(id))[0]!]).toEqual([waitAt, "done"]); f.single(1);
  }
}, 240_000);

/** amem's side as the CLI builds it, without the policy, for tests that call the module directly. */
function accessOf(f: Awaited<ReturnType<typeof rig>>): VaultItemAccess {
  const views = f.write(store => store.vaultEntries(f.project));
  return { allowed: () => true, candidate: async entry => views.find(row => row.view.id === entry)?.view, recordable: async () => true,
    entry: async entry => { const row = views.find(found => found.view.id === entry)!; return { title: row.view.title, kind: row.view.kind, rowHash: row.rowHash, links: f.links().filter(link => link[0] === entry).map(link => link[1]!) }; } };
}

test("a vmem that does not answer is not stopped, and no further note is started", async () => {
  const f = await rig(2), id = await f.plan(); f.configure({ waitAt: "note", only: f.ids[0]! });
  const { confirmVaultPlan } = await import("../src/memory/vault-confirm.ts"), { openVmem } = await import("../src/memory/vmem-client.ts");
  const report = await confirmVaultPlan(f.base, id, openVmem(f.base, { env: f.env, confirmWaitMs: 1500 }), accessOf(f), { now: () => NOON, remaining: () => 60_000 });
  await f.waiting("note");
  expect(states(report)).toEqual(["unknown", "not-started"]); expect(report.state).toBe("unknown"); expect(f.writesSent()).toBe(1);
  writeFileSync(join(f.vmemHome, "go"), ""); const deadline = Date.now() + 10_000;
  while (existsSync(join(f.vmemHome, "mutation.lock")) && Date.now() < deadline) await Bun.sleep(20);
  f.single(1); expect(states(await f.confirm(id))).toEqual(["done", "done"]); f.single(2);
}, 60_000);

test("a policy check that throws stops only its own note, and the report is still returned", async () => {
  const f = await rig(), id = await f.plan();
  const { confirmVaultPlan } = await import("../src/memory/vault-confirm.ts"), { openVmem } = await import("../src/memory/vmem-client.ts"), { HostPolicyFloorError } = await import("../src/memory/host-policy-floor.ts");
  const access = { ...accessOf(f), recordable: async (view: { id: string }) => { if (view.id === f.ids[1]) throw new HostPolicyFloorError("home-policy-changed"); return true; } };
  const run = () => confirmVaultPlan(f.base, id, openVmem(f.base, { env: f.env }), access, { now: () => NOON, remaining: () => 60_000 });
  const report = await run(), item = report.items[1]!;
  expect(states(report)).toEqual(["done", "failed", "done"]); expect(report.state).toBe("partial");
  expect(item.issues.map(issue => issue.code)).toEqual(["amem"]); expect(item.reason).toContain("policy"); expect(item.next).toEqual([`amem vault-promote --confirm ${id}`]);
  expect(f.writesSent()).toBe(2); f.single(2); expect(f.record(id).items[1]).toMatchObject({ phase: "pending", state: "failed" });
  // A note that lost its link is not repaired either while the check throws.
  f.configure({ failAt: "link", only: f.ids[1]! }); expect(states(await f.confirm(id))).toEqual(["done", "partial", "done"]);
  f.configure(); const sent = f.writesSent(); expect(states(await run())).toEqual(["done", "unknown", "done"]); expect(f.writesSent()).toBe(sent);
  expect(states(await f.confirm(id))).toEqual(["done", "done", "done"]); f.single(3);
}, 120_000);

test("--result during a running vmem: missing parts are unknown and no log command is printed", async () => {
  for (const [waitAt, seen] of [["lock", ["unknown", "unknown", "unknown"]], ["start", ["unknown", "unknown", "unknown"]], ["note", ["ok", "unknown", "unknown"]]] as const) {
    const f = await rig(1), id = await f.plan(); f.configure({ waitAt });
    const { confirmVaultPlan } = await import("../src/memory/vault-confirm.ts"), { openVmem } = await import("../src/memory/vmem-client.ts");
    const sent = await confirmVaultPlan(f.base, id, openVmem(f.base, { env: f.env, confirmWaitMs: 1500 }), accessOf(f), { now: () => NOON, remaining: () => 60_000 });
    await f.waiting(waitAt);
    expect(states(sent)).toEqual(["unknown"]); expect(existsSync(join(f.vmemHome, "mutation.lock"))).toBe(waitAt !== "lock");
    const during = await f.result(id), item = during.items[0]!, text = await f.run(["--result", id]);
    expect([waitAt, during.state, ...fields(during)]).toEqual([waitAt, "unknown", ...seen]); expect(f.exit()).toBe(1);
    expect(item.reason).toContain(waitAt === "lock" ? "may still be working" : "mutation.lock is held"); expect(item.next!.join()).not.toContain("log append");
    expect(text).not.toContain("log append"); expect(text.toLowerCase()).not.toContain("nothing was written");
    // An expired plan does not make it certain either.
    if (waitAt === "lock") { const late = await f.result(id, { now: NOON + 5 * HOUR }); expect(states(late)).toEqual(["unknown"]); }
    writeFileSync(join(f.vmemHome, "go"), ""); const deadline = Date.now() + 10_000;
    while (f.links().length === 0 && Date.now() < deadline) await Bun.sleep(20);
    while (existsSync(join(f.vmemHome, "mutation.lock")) && Date.now() < deadline) await Bun.sleep(20);
    expect(states(await f.result(id))).toEqual(["done"]); f.single(1);
  }
}, 240_000);

test("a missing log event is offered for repair only once the note is there and vmem's lock is gone", async () => {
  const f = await rig(1), id = await f.plan(); f.configure({ waitAt: "note" });
  const { confirmVaultPlan } = await import("../src/memory/vault-confirm.ts"), { openVmem } = await import("../src/memory/vmem-client.ts");
  await confirmVaultPlan(f.base, id, openVmem(f.base, { env: f.env, confirmWaitMs: 1500 }), accessOf(f), { now: () => NOON, remaining: () => 60_000 });
  // The unanswered vmem dies between note and log, and its lock stays behind.
  await f.waiting("note");
  Bun.spawnSync(["pkill", "-9", "-f", `${f.vmemHome}`]); f.configure({ die: "start" }); expect(f.state().log).toEqual([]);
  const held = await f.result(id); expect(fields(held)).toEqual(["ok", "unknown", "unknown"]); expect(held.items[0]!.reason).toContain("mutation.lock is held");
  f.unlock(); f.configure(); expect(fields(await f.result(id))).toEqual(["ok", "unknown", "failed"]);
  const finished = await f.confirm(id); expect(states(finished)).toEqual(["partial"]); expect(fields(finished)).toEqual(["ok", "ok", "failed"]); expect(finished.items[0]!.next!.some(line => line.startsWith("vmem log append"))).toBe(true);
}, 120_000);

test("a link-only item accepts the one earlier event under the note's old path", async () => {
  for (const events of [1, 0, 2]) {
    const f = await rig(1), old = await f.plan(); f.configure({ failAt: "link" }); await f.confirm(old); f.configure();
    f.setState(state => { const [path, body] = Object.entries(state.notes)[0]!; state.notes = { "notes/renamed.md": body }; state.log = Array.from({ length: events }, () => state.log[0]!); expect(state.log.every(line => line.includes(path))).toBe(true); });
    const id = await f.plan(), report = await f.confirm(id);
    expect([events, report.items[0]!.action, report.items[0]!.path, report.items[0]!.state, ...fields(report)]).toEqual([events, "link", "notes/renamed.md", events === 1 ? "done" : "partial", "ok", "ok", events === 1 ? "ok" : "failed"]);
  }
}, 240_000);

test("two confirms at once: the second is refused and writes nothing", async () => {
  const f = await rig(1), id = await f.plan(), release = acquireMutation(join(f.base, "vault-plans"), f.base, undefined, 0)!;
  await expect(f.run(["--confirm", id])).rejects.toThrow(/Another vault-promote confirm is running/); expect(f.writesSent()).toBe(0);
  const never = await f.result(id); expect(states(never)).toEqual(["not-started"]); expect(never.items[0]!.reason).toBe("This note was not confirmed yet."); expect(never.items[0]!.issues).toEqual([]); release();
  const both = await Promise.allSettled([f.confirm(id), f.confirm(id)]);
  expect(both.map(row => row.status).sort()).toEqual(["fulfilled", "rejected"]); f.single(1);
}, 60_000);

test("AC4: a changed entry, preview, target, policy, root or vmem version writes nothing and asks for a new plan", async () => {
  const vault = { id: "example", path: "/fixture/vault", kind: "personal", write: "cli", registry: "/fixture/registry.yaml", domains: ["research", "projects"], pii: "allow", piiPolicy: {} };
  const cases: [string, FakeVmem, string, string][] = [["preview", { previews: {} }, "changed", "differs from the plan"], ["policy", { vaults: [{ ...vault, write: "mcp" }] }, "changed", "write policy"],
    ["root", { vaults: [{ ...vault, path: "/fixture/other" }] }, "changed", "moved, replaced or removed"], ["gone", { vaults: [] }, "changed", "moved, replaced or removed"], ["version", { version: "0.27.0" }, "not-started", "0.27.0 is installed"]];
  for (const [name, config, state, reason] of cases) {
    const f = await rig(1), id = await f.plan();
    f.configure(name === "preview" ? { previews: { [f.ids[0]!]: { possibleDuplicates: ["notes/new.md"], issues: [{ code: "V08", severity: "warning", path: "notes/new.md", message: "possible duplicate" }] } } } : name === "policy" ? { vaults: [{ ...vault, path: f.vmemHome, write: "mcp" }] } : config);
    const report = await f.confirm(id);
    expect([name, ...states(report)]).toEqual([name, state as "changed"]); expect(report.items[0]!.reason).toContain(reason); expect(f.exit()).toBe(1); expect(report.state).toBe("not-written"); expect(f.writesSent()).toBe(0);
    expect(f.state().notes).toEqual({});
  }
  const f = await rig(1), id = await f.plan();
  f.write(store => store.note({ op: "note", project: f.project, scope: "project", tier: "long", kind: "decision", peer: "person", source: "person", title: "Newer", text: "Newer decision.", about: [], supersedes: f.ids[0]! } as never));
  const entry = await f.confirm(id); expect(states(entry)).toEqual(["changed"]); expect(f.writesSent()).toBe(0);
  // A linked note that was edited after the preview.
  const g = await rig(1); g.setState(state => { state.notes["notes/old.md"] = "# Old\n"; });
  const link = await g.plan(["--item", `${g.ids[0]}:action=link:old`]); g.setState(state => { state.notes["notes/old.md"] = "# Old, edited\n"; });
  expect(states(await g.confirm(link))).toEqual(["changed"]); expect(g.links()).toEqual([]);
}, 240_000);

test("an expired plan creates nothing, and a vanished note is never written again", async () => {
  const f = await rig(1), id = await f.plan();
  await expect(f.run(["--confirm", id], { now: NOON + 2 * HOUR })).rejects.toThrow(/expired/);
  f.configure({ die: "start" }); await f.confirm(id); f.configure(); f.unlock();
  const late = await f.confirm(id, { now: NOON + 2 * HOUR }); expect(states(late)).toEqual(["unknown"]); expect(late.items[0]!.reason).toContain("expired"); expect(late.items[0]!.reason).toContain("no vmem is running"); expect(f.state().notes).toEqual({});
  // An event without a note proves an earlier write, so the create is not repeated.
  f.setState(state => { state.log.push(`2026-12-23 12:00  LEARN  data-tools  mem:${f.ids[0]} → notes/exports-resume-from-a-fresh-cursor.md  — promoted: decision`); });
  const sent = f.writesSent(), traced = await f.confirm(id); expect(states(traced)).toEqual(["unknown"]); expect(fields(traced)).toEqual(["unknown", "unknown", "ok"]); expect(f.writesSent()).toBe(sent);
  f.configure({ warnings: ["incomplete final log line omitted"] }); f.setState(state => { state.log = []; });
  expect(states(await f.confirm(id))).toEqual(["unknown"]); expect(f.writesSent()).toBe(sent);
  const g = await rig(1), done = await g.plan(); expect(states(await g.confirm(done))).toEqual(["done"]);
  g.setState(state => { for (const path of Object.keys(state.notes)) state.notes[path] += "Edited.\n"; });
  const edited = await g.confirm(done); expect(states(edited)).toEqual(["done"]); expect(edited.items[0]!.edited).toBe(true);
  g.setState(state => { state.notes = {}; }); const count = g.writesSent(), gone = await g.confirm(done);
  expect(states(gone)).toEqual(["partial"]); expect(fields(gone)).toEqual(["failed", "ok", "ok"]); expect(g.writesSent()).toBe(count); expect(g.state().notes).toEqual({});
}, 120_000);

test("links: an existing note needs no log event, and a path amem cannot record is refused before vmem writes", async () => {
  const f = await rig(2); f.setState(state => { state.notes["notes/old.md"] = "# Old\n"; state.notes["notes/2025: Review.md"] = "# Review\n"; });
  const id = await f.plan(["--item", `${f.ids[0]}:action=link:old`], [f.ids[0]!]), report = await f.confirm(id);
  expect(states(report)).toEqual(["done"]); expect(fields(report)).toEqual(["ok", "ok", "not-expected"]); expect(f.state().log).toEqual([]);
  const legacy = JSON.parse(await f.run(["--select", f.ids[1]!, "--vault", "example", "--item", `${f.ids[1]}:action=link:2025: Review`, "--json"]));
  expect(legacy.planId).toBeNull(); expect(legacy.items[0]).toMatchObject({ state: "refused", issues: [{ code: "amem" }] }); expect(legacy.items[0].issues[0].message).toContain("Rename the note");
  // The policy can change after the plan; then the confirm refuses before vmem is asked.
  const next = await f.plan([], [f.ids[1]!]), sent = f.writesSent();
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["queues-keep"] }), { mode: 0o600 });
  const withheld = await f.confirm(next); expect(states(withheld)).toEqual(["refused"]); expect(withheld.items[0]!.issues[0]!.code).toBe("amem"); expect(f.writesSent()).toBe(sent);
}, 120_000);

test("--result writes nothing, and its exit code follows what it finds", async () => {
  const f = await rig(1), id = await f.plan(); await f.confirm(id);
  const file = join(f.base, "vault-plans", `${id}.result.json`), before = [readFileSync(file, "utf8"), statSync(file).mtimeMs, JSON.stringify(f.state()), f.writesSent()];
  expect(states(await f.result(id, { now: NOON + 48 * HOUR }))).toEqual(["done"]); expect(f.exit()).toBe(0);
  f.setState(state => { state.log = []; }); const missing = await f.result(id); expect(states(missing)).toEqual(["partial"]); expect(f.exit()).toBe(1);
  expect([readFileSync(file, "utf8"), statSync(file).mtimeMs, f.writesSent()]).toEqual([before[0]!, before[1]!, before[3]!]);
  for (const args of [["--confirm", id, "--vault", "example"], ["--confirm", id, "--result", id], ["--result", id, "--select", f.ids[0]!]]) await expect(f.run(args)).rejects.toThrow(/take one plan ID/);
  writeFileSync(file, "{}"); await expect(f.run(["--confirm", id])).rejects.toThrow(/It is unknown whether an earlier run wrote notes\. Cause: The saved result of vp-[a-f0-9]{12} cannot be read\. Run amem vault-promote --result/);
}, 60_000);

test("--result reads a note back that was linked between the preview and the confirm", async () => {
  const f = await rig(2), first = await f.plan(), second = await f.plan();
  await f.confirm(first); const sent = f.writesSent(), confirmed = await f.confirm(second);
  expect(states(confirmed)).toEqual(["already-linked", "already-linked"]); expect(f.writesSent()).toBe(sent);
  expect(f.record(second).items.map(item => item.phase)).toEqual(["pending", "pending"]);
  const checked = await f.result(second); expect(f.exit()).toBe(0);
  expect(checked.items.map(item => [item.state, item.path, item.note, item.link, item.log])).toEqual(confirmed.items.map(item => [item.state, item.path, item.note, item.link, item.log]));
  expect(fields(checked)).toEqual(["ok", "ok", "not-expected"]);
  // One note is deleted: --result says so, and confirm agrees.
  const removed = confirmed.items[0]!.path!, body = f.state().notes[removed]!; f.setState(state => { delete state.notes[removed]; });
  const gone = await f.result(second); expect(f.exit()).toBe(1); expect(gone.state).toBe("partial");
  expect(states(gone)).toEqual(["partial", "already-linked"]); expect(fields(gone)).toEqual(["failed", "ok", "not-expected"]);
  // Both commands say the same about the same state, and neither writes.
  const again = await f.confirm(second); expect(again.items).toEqual(gone.items); expect(again.items[0]!.reason).toContain("Restore it in the vault"); expect(f.writesSent()).toBe(sent); expect((await f.result(second)).items).toEqual(gone.items);
  f.setState(state => { state.notes[removed] = body; });
  expect(states(await f.confirm(second))).toEqual(["already-linked", "already-linked"]); expect(states(await f.result(second))).toEqual(["already-linked", "already-linked"]); expect(f.writesSent()).toBe(sent);
}, 120_000);

test("a missing link leaves the note unchecked instead of reporting it missing", async () => {
  const f = await rig(2), first = await f.plan(), second = await f.plan(); await f.confirm(first); await f.confirm(second);
  const { readVaultPlanResult } = await import("../src/memory/vault-confirm.ts"), { openVmem } = await import("../src/memory/vmem-client.ts");
  const access = accessOf(f), options = { now: () => NOON, remaining: () => 60_000 }, client = openVmem(f.base, { env: f.env });
  const unlinked = { ...access, entry: async (id: string, project: string) => { const entry = await access.entry(id, project); return entry && { ...entry, links: [] }; } };
  const report = await readVaultPlanResult(f.base, first, client, unlinked, options);
  expect(states(report)).toEqual(["unknown", "unknown"]); expect(fields(report)).toEqual(["unknown", "failed", "ok"]);
  expect(report.items[0]!.reason).toContain("was not checked"); expect(report.items[0]!.reason).not.toContain("no longer at its path");
  const other = await readVaultPlanResult(f.base, second, client, unlinked, options);
  expect(states(other)).toEqual(["changed", "changed"]); expect(fields(other)).toEqual(["unknown", "failed", "not-expected"]); expect(other.state).toBe("not-written");
  // An entry that cannot be read is unknown, never a missing link.
  const broken = { ...access, entry: async () => { throw new Error("busy"); } };
  for (const id of [first, second]) { const unread = await readVaultPlanResult(f.base, id, client, broken, options); expect(states(unread)).toEqual(["unknown", "unknown"]); expect(unread.items[0]!.link).toBe("unknown"); }
}, 120_000);

test("a note edited before every part was verified stays partial, named as changed and never written over", async () => {
  const f = await rig(1), id = await f.plan(); f.configure({ failAt: "log" }); expect(fields(await f.confirm(id))).toEqual(["ok", "ok", "failed"]); f.configure();
  const path = Object.keys(f.state().notes)[0]!, sent = f.writesSent(); f.setState(state => { state.notes[path] += "Edited.\n"; });
  const partial = await f.result(id), item = partial.items[0]!; expect(states(partial)).toEqual(["partial"]); expect(fields(partial)).toEqual(["failed", "ok", "failed"]);
  expect(item.edited).toBe(true); expect(item.reason).toContain("changed after vmem wrote it"); expect(item.reason).not.toContain("no longer at its path"); expect(item.next!.some(line => line.startsWith("vmem log append"))).toBe(true); expect(item.next).not.toContain("amem vault-promote");
  f.setState(state => { state.log.push(`2026-12-23 13:00  LEARN  data-tools  mem:${f.ids[0]} → ${path}  — promoted: decision`); });
  const kept = await f.confirm(id); expect(states(kept)).toEqual(["partial"]); expect(fields(kept)).toEqual(["failed", "ok", "ok"]); expect(kept.items[0]!.next).toEqual([`amem vault-promote --result ${id}`]);
  expect(f.writesSent()).toBe(sent); expect(f.state().notes[path]).toContain("Edited."); f.single(1);
  // A note that names another entry is not an edit.
  const g = await rig(1), other = await g.plan(); g.configure({ failAt: "log" }); await g.confirm(other); g.configure();
  g.setState(state => { for (const key of Object.keys(state.notes)) state.notes[key] = state.notes[key]!.replace(g.ids[0]!, "0".repeat(32)); });
  const replaced = await g.result(other); expect(fields(replaced)).toEqual(["failed", "ok", "failed"]); expect(replaced.items[0]!.edited).toBeUndefined(); expect(replaced.items[0]!.reason).toContain("not made from this entry");
}, 120_000);

test("an item that was sent never reports a part it did not read", async () => {
  const f = await rig(1), id = await f.plan(); f.configure({ failAt: "link" }); expect(fields(await f.confirm(id))).toEqual(["ok", "failed", "ok"]); f.configure();
  const { confirmVaultPlan } = await import("../src/memory/vault-confirm.ts"), { openVmem } = await import("../src/memory/vmem-client.ts");
  const access = accessOf(f), sent = f.writesSent(), run = (own: VaultItemAccess) => confirmVaultPlan(f.base, id, openVmem(f.base, { env: f.env }), own, { now: () => NOON, remaining: () => 60_000 });
  const busy = async () => { throw new Error("busy"); };
  for (const own of [{ ...access, candidate: busy }, { ...access, recordable: busy }]) { const report = await run(own); expect(states(report)).toEqual(["unknown"]); expect(fields(report)).toEqual(["unknown", "failed", "unknown"]); }
  const unread = await run({ ...access, entry: busy }); expect(states(unread)).toEqual(["unknown"]); expect(fields(unread)).toEqual(["unknown", "unknown", "unknown"]); expect(unread.items[0]!.reason).toContain("could not be read");
  expect(f.writesSent()).toBe(sent); expect(states(await f.confirm(id))).toEqual(["done"]); f.single(1);
}, 120_000);

test("agent sessions: markers and TZ reach every vmem call, and a foreign plan or withheld output is refused", async () => {
  const f = await rig(1); f.env.TZ = "Asia/Seoul";
  const plan = JSON.parse(await f.run(["--select", f.ids[0]!, ...GOOD, "--json"], { marked: true })).planId as string;
  expect(states(await f.confirm(plan, { marked: true }))).toEqual(["done"]);
  for (const { env } of f.calls()) expect([env.CODEX_THREAD_ID, env.TZ]).toEqual(["fixture", "Asia/Seoul"]);
  const g = await rig(1), own = await g.plan(); await g.confirm(own);
  expect(g.calls().every(call => call.env.CODEX_THREAD_ID === undefined)).toBe(true);
  const elsewhere = join(g.root, "elsewhere"); mkdirSync(elsewhere);
  await expect(runCli(["vault-promote", "--result", own], { cwd: elsewhere, env: { ...g.env, CODEX_THREAD_ID: "fixture" }, stdinTTY: false, now: () => NOON })).rejects.toThrow(/another project/);
  writeFileSync(join(g.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["vp-"] }), { mode: 0o600 });
  await expect(g.run(["--result", own], { marked: true })).rejects.toThrow(/policy_withheld/);
  // A withheld confirm must say that notes may exist, and show nothing of the report.
  for (const args of [["--confirm", own], ["--confirm", own, "--json"]]) await expect(g.run(args, { marked: true })).rejects.toThrow("The confirm ran, and notes may have been written, but its report is withheld [cause: policy_withheld]. Ask the person to check the configured policy, then run amem vault-promote --result <plan-id>.");
}, 120_000);

test("agent sessions: a confirm report that is too large says that notes may have been written", async () => {
  const f = await rig(6), id = await f.plan(); f.configure({ refuse: Object.fromEntries(f.ids.map(entry => [entry, { code: "L09", message: "refused ".repeat(490).trim() }])) });
  await expect(f.run(["--confirm", id], { marked: true })).rejects.toThrow(`too large to show in an agent-marked session. The confirm ran, and notes may have been written. Run amem vault-promote --result ${id} --json.`);
}, 120_000);

test("cleanup keeps a started plan and its result for 30 days, then removes both", async () => {
  const f = await rig(2), started = await f.plan([], [f.ids[0]!]), idle = await f.plan([], [f.ids[1]!]), dir = join(f.base, "vault-plans");
  f.configure({ die: "note" }); await f.confirm(started); writeFileSync(join(dir, "keep.result.json"), "{}");
  const file = join(dir, `${started}.result.json`), day = 24 * HOUR, stamp = statSync(file).mtimeMs, names = () => readdirSync(dir).filter(name => name.endsWith(".json")).sort();
  expireVaultPlans(f.base, stamp + 29 * day); expect(names()).toEqual(["keep.result.json", `${started}.json`, `${started}.result.json`].sort()); expect(names()).not.toContain(`${idle}.json`);
  const old = new Date(stamp - 31 * day); utimesSync(file, old, old);
  expireVaultPlans(f.base, stamp); expect(names()).toEqual(["keep.result.json"]); unlinkSync(join(dir, "keep.result.json"));
}, 60_000);

test("a wrong, unknown, expired or foreign plan ID is refused before vmem is started", async () => {
  const f = await rig(1), id = await f.plan(), calls = f.calls().length; f.env.PATH = "/usr/bin:/bin";
  for (const option of ["--confirm", "--result"]) for (const marked of [false, true]) {
    for (const wrong of ["nope", f.ids[0]!, `${id}x`, `../${id}`]) await expect(f.run([option, wrong], { marked })).rejects.toMatchObject({ exitCode: 2, message: expect.stringContaining("takes a plan ID") });
    await expect(f.run([option, "vp-000000000000"], { marked })).rejects.toThrow(/No such vault plan/);
    await expect(f.run([option, id], { marked, now: NOON + 2 * HOUR })).rejects.toThrow(/expired/);
    await expect(f.run([option, id], { marked })).rejects.toThrow(/nstall/);
  }
  const elsewhere = join(f.root, "elsewhere"); mkdirSync(elsewhere);
  await expect(runCli(["vault-promote", "--confirm", id], { cwd: elsewhere, env: { ...f.env, CODEX_THREAD_ID: "fixture" }, stdinTTY: false, now: () => NOON })).rejects.toThrow(/another project/);
  expect(f.calls()).toHaveLength(calls); expect(existsSync(join(f.base, "vault-plans", `${id}.result.json`))).toBe(false);
}, 60_000);

const STARTED = (id: string) => `after it had started, so notes may have been written. Run amem vault-promote --result ${id} to check them before you do anything else.`;
const failure = async (work: Promise<unknown>): Promise<Error> => { try { await work; } catch (error) { return error as Error; } throw new Error("expected a failure"); };
/** A test user that ignores file modes cannot see this fault, so the test must fail instead of passing. */
const readOnly = (dir: string) => { try { accessSync(dir, constants.W_OK); } catch { return; } throw new Error("the plan directory is still writable: this test needs a user bound by file modes, not root"); };

test("a result that cannot be saved after a write says that notes may exist, in a marked session too", async () => {
  for (const marked of [false, true]) for (const json of [[], ["--json"]]) {
    const f = await rig(2), id = await f.plan(), dir = join(f.base, "vault-plans");
    f.configure({ afterWrite: `chmod 500 '${dir}'`, only: f.ids[0]! });
    try {
      const error = await failure(f.run(["--confirm", id, ...json], { marked }));
      readOnly(dir);
      expect(error.message).toBe(`The confirm of ${id} stopped with an error (EACCES) ${STARTED(id)}`);
      expect((error as { exitCode?: number }).exitCode ?? 1).toBe(1); expect(f.writesSent()).toBe(1); f.single(1);
    } finally { chmodSync(dir, 0o700); }
    // The advice works: --result finds the first note, and the same confirm finishes the rest without a second copy.
    f.configure(); expect(states(await f.result(id, { marked }))).toEqual(["done", "not-started"]);
    expect(states(await f.confirm(id, { marked }))).toEqual(["done", "done"]); f.single(2);
  }
}, 240_000);

test("a result that cannot be saved before any write keeps its own error", async () => {
  for (const marked of [false, true]) {
    const f = await rig(1), id = await f.plan(), dir = join(f.base, "vault-plans");
    chmodSync(dir, 0o500);
    try {
      readOnly(dir);
      const error = await failure(f.run(["--confirm", id], { marked }));
      expect(error.message).not.toContain("may have been written"); expect(f.writesSent()).toBe(0); expect(f.state().notes).toEqual({});
    } finally { chmodSync(dir, 0o700); }
  }
}, 120_000);

test("a policy that cannot be read after the writes does not hide that notes may exist", async () => {
  for (const marked of [false, true]) {
    const f = await rig(1), id = await f.plan(), file = join(f.base, "amem.config.json");
    f.configure({ afterWrite: `printf '{ private-broken' > '${file}'; chmod 600 '${file}'` });
    const error = await failure(f.run(["--confirm", id], { marked }));
    expect(error.message).toContain(STARTED(id)); expect(error.message).not.toContain("private-broken"); f.single(1);
    rmSync(file); expect(states(await f.result(id, { marked }))).toEqual(["done"]);
  }
}, 120_000);

test("a vault that changed just before the write offers the same confirm, and a new plan only when the preview differs", async () => {
  for (const code of ["V09", "VAULT_DRIFT"]) {
    const f = await rig(1), id = await f.plan(), again = [`amem vault-promote --confirm ${id}`];
    f.configure({ refuse: { [f.ids[0]!]: { code, message: "stale or missing preview fingerprint" } } });
    const report = await f.confirm(id), item = report.items[0]!;
    expect(states(report)).toEqual(["not-started"]); expect(item.next).toEqual(again); expect(item.reason).toContain("Nothing was written"); expect(item.issues[0]!.code).toBe(code);
    expect(report.state).toBe("not-written"); expect(f.exit()).toBe(1); expect(f.state().notes).toEqual({});
    const seen = await f.result(id); expect(states(seen)).toEqual(["not-started"]); expect(seen.items[0]!.next).toEqual(again); expect(f.exit()).toBe(1);
    expect(seen.items[0]!.issues).toEqual([{ code, severity: "error", message: "reported by the last confirm" }]); expect(seen.items[0]!.reason).toBe("The last confirm wrote nothing for this note.");
    expect(await f.run(["--result", id])).toContain(`${code}: reported by the last confirm`);
    const late = (await f.result(id, { now: NOON + 2 * HOUR })).items[0]!; expect(late.reason).toBe("The last confirm wrote nothing for this note. The plan expired before this note was written."); expect(late.issues).toHaveLength(1);
    if (code === "V09") { f.configure(); expect(states(await f.confirm(id))).toEqual(["done"]); f.single(1); continue; }
    f.configure({ previews: { [f.ids[0]!]: { possibleDuplicates: ["notes/new.md"], issues: [{ code: "V08", severity: "warning", path: "notes/new.md", message: "possible duplicate" }] } } });
    const other = await f.confirm(id); expect(states(other)).toEqual(["changed"]); expect(other.items[0]!.next).toEqual(["amem vault-promote"]); expect(f.state().notes).toEqual({});
  }
}, 120_000);

test("--result asks for a new plan when a note that was not started can no longer be created, but not for a link", async () => {
  const f = await rig(2); f.setState(state => { state.notes["notes/old.md"] = "# Old\n"; });
  const id = await f.plan(["--item", `${f.ids[1]}:action=link:old`]), stale = { code: "V09", message: "stale or missing preview fingerprint" };
  f.configure({ refuse: { [f.ids[0]!]: stale, [f.ids[1]!]: stale } }); expect(states(await f.confirm(id))).toEqual(["not-started", "not-started"]); f.configure();
  const again = [`amem vault-promote --confirm ${id}`], next = async (now?: number) => (await f.result(id, now === undefined ? {} : { now })).items.map(item => [item.state, item.next]);
  expect(await next()).toEqual([["not-started", again], ["not-started", again]]);
  const expired = await f.result(id, { now: NOON + 2 * HOUR }); expect(expired.items[0]!.reason).toContain("expired");
  expect(expired.items.map(item => item.next)).toEqual([["amem vault-promote"], again]);
  f.configure({ version: "0.27.0" }); const upgraded = await f.result(id); expect(upgraded.items[0]!.reason).toContain("0.27.0 is installed");
  expect(upgraded.items.map(item => item.next)).toEqual([["amem vault-promote"], again]);
  // The advice is right: the expired plan still completes the link, and creates no note.
  f.configure(); expect(states(await f.confirm(id, { now: NOON + 2 * HOUR }))).toEqual(["not-started", "done"]); expect(Object.keys(f.state().notes)).toEqual(["notes/old.md"]);
}, 120_000);

test("a second run that is refused before it sends anything gives the cause, then --result as the only thing to run", async () => {
  for (const marked of [false, true]) {
    const f = await rig(2), id = await f.plan(), dir = join(f.base, "vault-plans"), check = `run amem vault-promote --result ${id} to check them before you do anything else.`;
    f.configure({ refuse: { [f.ids[1]!]: { code: "L09", message: "refused" } } }); expect(states(await f.confirm(id))).toEqual(["done", "refused"]);
    const sent = f.writesSent(), refused = async (): Promise<string> => {
      const { message } = await failure(f.run(["--confirm", id], { marked }));
      expect(message).toStartWith(`The confirm of ${id} was refused before this run sent anything, but an earlier run may have written notes. Cause: `);
      // The refusal's own advice would start a new plan, and "nothing was saved" is not about the notes.
      expect(message).toEndWith(check); expect(message).not.toMatch(/nothing was saved|vault-promote again|--select|--confirm/i);
      expect(message.indexOf("Cause: ")).toBeLessThan(message.indexOf(check)); expect(f.writesSent()).toBe(sent); f.single(1);
      return message;
    };
    f.configure({ fail: "vaults list" }); const vmem = await refused();
    // A refusal by amem itself: the plan directory can be read by others.
    f.configure(); chmodSync(dir, 0o755); let own: string;
    try { own = (await failure(f.run(["--confirm", id], { marked }))).message; } finally { chmodSync(dir, 0o700); }
    expect(own).toContain("not a private directory"); // refused before the confirm starts, with its own message
    if (marked) {
      expect(vmem).toContain("vmem or amem refused a step [cause: vault_step_refused]"); expect(vmem).toContain("vmem vaults list"); expect(vmem).not.toContain("fixture failure");
    } else expect(vmem).toContain("Cause: vmem refused the vault list: fixture failure. ");
    f.configure({ fail: undefined, afterWrite: `chmod 755 '${dir}'` });
    // The same directory, changed while this run writes: now this run may have written notes, and the cause is amem's.
    let during: string;
    try { during = (await failure(f.run(["--confirm", id], { marked }))).message; } finally { chmodSync(dir, 0o700); }
    expect(during).toStartWith(`The confirm of ${id} stopped with an error after it had started, so notes may have been written. Cause: `); expect(during).toEndWith(check);
    expect(during).toContain(marked ? "vmem or amem refused a step [cause: vault_step_refused]" : "Cause: The vault-plans directory in the memory home is not a private directory of this user. "); expect(during).not.toContain("vault-promote again");
    f.configure(); expect(states(await f.confirm(id, { marked }))).toEqual(["done", "done"]); f.single(2);
  }
}, 240_000);

const HOW = "to check them before you do anything else.", MANUAL = "Check the notes with vmem log grep and amem vault-candidates, then make a new plan for those that are still listed.";
/** Every file under vault-plans with its bytes: a refusal must change none of them. */
const planFiles = (dir: string) => Object.fromEntries(readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name), "utf8")]));
const SENT = { confirm: (id: string) => `The confirm of ${id} was refused before this run sent anything, but an earlier run may have written notes. Cause: `, result: (id: string) => `The saved result of ${id} was not checked, but an earlier run may have written notes. Cause: ` };
const UNKNOWN = { confirm: (id: string) => `The confirm of ${id} was refused before this run sent anything. It is unknown whether an earlier run wrote notes. Cause: `, result: (id: string) => `The saved result of ${id} was not checked. It is unknown whether an earlier run wrote notes. Cause: ` };

test("#1198 AC1, AC4b: after a write, a changed or missing plan names --result, and --result names the manual check", async () => {
  for (const marked of [false, true]) for (const gone of [false, true]) {
    const f = await rig(1), id = await f.plan(), dir = join(f.base, "vault-plans"), file = join(dir, `${id}.json`);
    expect(states(await f.confirm(id))).toEqual(["done"]);
    if (gone) unlinkSync(file); else writeFileSync(file, readFileSync(file, "utf8").replace("data-tools", "data-toolz"));
    const before = planFiles(dir), calls = f.calls().length;
    expect((await failure(f.run(["--confirm", id], { marked }))).message).toBe(`${SENT.confirm(id)}No such vault plan, or it was changed. Run amem vault-promote --result ${id} ${HOW}`);
    expect((await failure(f.run(["--result", id], { marked }))).message).toBe(`${SENT.result(id)}No such vault plan, or it was changed. ${MANUAL}`);
    expect(planFiles(dir)).toEqual(before); expect(f.calls()).toHaveLength(calls); f.single(1);
  }
}, 120_000);

test("#1198 AC1, AC2: after a write, a vmem that cannot be used names --result, on an expired plan too", async () => {
  const f = await rig(1), id = await f.plan(), dir = join(f.base, "vault-plans"), path = f.env.PATH!;
  expect(states(await f.confirm(id))).toEqual(["done"]);
  const hang = join(f.root, "hang"); mkdirSync(hang); writeFileSync(join(hang, "vmem"), "#!/bin/sh\nexec sleep 60\n"); chmodSync(join(hang, "vmem"), 0o755);
  const before = planFiles(dir), sent = f.writesSent();
  const cases: [string, () => void][] = [
    ["vmem is not installed or not on PATH. Install vault-mem 0.26.2 or later", () => { f.env.PATH = "/usr/bin:/bin"; }],
    ["vmem 0.26.1 is not supported. Install vault-mem 0.26.2 or a later release", () => { f.env.PATH = path; f.configure({ version: "0.26.1" }); }],
  ];
  for (const [cause, arrange] of cases) {
    arrange();
    for (const marked of [false, true]) for (const now of [NOON, NOON + 2 * HOUR]) for (const mode of ["confirm", "result"] as const)
      expect((await failure(f.run([`--${mode}`, id], { marked, now }))).message).toBe(`${SENT[mode](id)}${cause}. Once this is solved, run amem vault-promote --result ${id} ${HOW}`);
  }
  // The version check timeout, with a short limit instead of the 30 seconds of the command.
  const { startVaultPlan } = await import("../src/memory/vault-confirm.ts"), { openVmem } = await import("../src/memory/vmem-client.ts");
  for (const mode of ["confirm", "result"] as const)
    expect(() => startVaultPlan(f.base, id, accessOf(f), NOON, () => openVmem(f.base, { env: { ...f.env, PATH: `${hang}:/usr/bin:/bin` }, remaining: () => 200 }), mode === "result"))
      .toThrow(`${SENT[mode](id)}vmem did not answer in time. Once this is solved, run amem vault-promote --result ${id} ${HOW}`);
  // vmem starts, but cannot list the vaults.
  f.configure({ fail: "vaults list" });
  expect((await failure(f.run(["--result", id]))).message).toBe(`${SENT.result(id)}vmem refused the vault list: fixture failure. Once this is solved, run amem vault-promote --result ${id} ${HOW}`);
  expect(planFiles(dir)).toEqual(before); expect(f.writesSent()).toBe(sent); f.single(1);
  // Expiry alone never refuses a started plan.
  f.configure(); expect(states(await f.confirm(id, { now: NOON + 2 * HOUR }))).toEqual(["done"]);
}, 120_000);

test("#1198 AC3: without an earlier write attempt every refusal keeps its text", async () => {
  const NEW = "Make a new one with amem vault-promote --select.";
  for (const started of [false, true]) {
    const f = await rig(1), id = await f.plan(), dir = join(f.base, "vault-plans"), file = join(dir, `${id}.json`), path = f.env.PATH!, plan = readFileSync(file, "utf8");
    if (started) { f.configure({ refuse: { [f.ids[0]!]: { code: "L09", message: "refused" } } }); expect(states(await f.confirm(id))).toEqual(["refused"]); expect(f.record(id).items[0]!.phase).toBe("pending"); }
    for (const option of ["--confirm", "--result"]) for (const marked of [false, true]) {
      const refused = async (now = NOON) => (await failure(f.run([option, id], { marked, now }))).message;
      f.env.PATH = "/usr/bin:/bin"; expect(await refused()).toBe("vmem is not installed or not on PATH. Install vault-mem 0.26.2 or later, then run amem vault-promote again. Other amem commands do not need it.");
      f.env.PATH = path; f.configure({ version: "0.26.1" }); expect(await refused()).toBe("vmem 0.26.1 is not supported. Install vault-mem 0.26.2 or a later release, then run amem vault-promote again.");
      f.configure(); if (!started) expect(await refused(NOON + 2 * HOUR)).toBe(`This vault plan has expired. ${NEW}`);
      writeFileSync(file, plan.replace("data-tools", "data-toolz")); expect(await refused()).toBe(`No such vault plan, or it was changed. ${NEW}`);
      unlinkSync(file); expect(await refused()).toBe(`No such vault plan, or it was changed. ${NEW}`); writeFileSync(file, plan, { mode: 0o600 });
    }
  }
}, 120_000);

test("#1198 AC4, AC4b: a result that cannot be used is unknown, never nothing written", async () => {
  for (const marked of [false, true]) {
    const f = await rig(2), id = await f.plan([], [f.ids[0]!]), dir = join(f.base, "vault-plans"), file = join(dir, `${id}.result.json`);
    const both = async (cause: string, solvable: boolean) => {
      for (const mode of ["confirm", "result"] as const) {
        const { message } = await failure(f.run([`--${mode}`, id], { marked })), check = `un amem vault-promote --result ${id} ${HOW}`;
        expect(message).toBe(`${UNKNOWN[mode](id)}${cause}. ${solvable ? `Once this is solved, r${check}` : mode === "result" ? MANUAL : `R${check}`}`);
        expect(message).not.toMatch(/nothing was/i); expect(message).not.toContain(f.root);
      }
    };
    // Never confirmed: amem still reads no result in a directory that others can open.
    chmodSync(dir, 0o755); try { await both("The vault-plans directory in the memory home is not a private directory of this user", true); } finally { chmodSync(dir, 0o700); }
    // A system error names its code only.
    chmodSync(dir, 0o000);
    try { accessSync(dir, constants.X_OK); throw new Error("this test needs a user bound by file modes, not root"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error; }
    try { await both("the saved plan or its result could not be read (EACCES)", true); } finally { chmodSync(dir, 0o700); }
    expect(states(await f.confirm(id))).toEqual(["done"]);
    const good = f.record(id), foreign = { ...good, items: [{ ...good.items[0]!, id: f.ids[1]! }] };
    writeFileSync(file, "{}"); await both(`The saved result of ${id} cannot be read`, false);
    writeFileSync(file, JSON.stringify({ ...foreign, items: [{ id: f.ids[1]!, phase: "pending", state: "not-started" }] })); await both(`The saved result of ${id} does not belong to its plan`, false);
    // A foreign result that shows a sent item says so.
    writeFileSync(file, JSON.stringify(foreign)); expect((await failure(f.run(["--confirm", id], { marked }))).message).toStartWith(SENT.confirm(id));
    expect(readdirSync(dir).filter(name => name.endsWith(".tmp"))).toEqual([]); f.single(1);
  }
}, 120_000);

test("#1198 AC5: a marked session gets fixed text when the policy withholds the cause, and nothing about a foreign project", async () => {
  const f = await rig(1), id = await f.plan(), file = join(f.base, "vault-plans", `${id}.json`), plan = readFileSync(file, "utf8"), path = f.env.PATH!;
  expect(states(await f.confirm(id))).toEqual(["done"]);
  const elsewhere = join(f.root, "elsewhere"); mkdirSync(elsewhere); f.env.PATH = "/usr/bin:/bin";
  const other = await failure(runCli(["vault-promote", "--confirm", id], { cwd: elsewhere, env: { ...f.env, CODEX_THREAD_ID: "fixture" }, stdinTTY: false, now: () => NOON }));
  expect(other.message).toContain("another project"); expect(other.message).not.toMatch(/earlier run|--result/);
  // The project is checked before the saved result, whatever state that is in, at the start and in the checks repeated by the run itself.
  const resultFile = join(f.base, "vault-plans", `${id}.result.json`), good = readFileSync(resultFile, "utf8"), swapped = (phase: string) => JSON.stringify({ ...JSON.parse(good), items: [{ ...JSON.parse(good).items[0], id: "0".repeat(32), phase }] });
  const { confirmVaultPlan, readVaultPlanResult } = await import("../src/memory/vault-confirm.ts"), { openVmem } = await import("../src/memory/vmem-client.ts"), client = openVmem(f.base, { env: { ...f.env, PATH: path } });
  for (const content of [good, good.replaceAll('"phase":"verified"', '"phase":"pending"'), swapped("verified"), swapped("pending"), "{}"]) {
    writeFileSync(resultFile, content);
    for (const option of ["--confirm", "--result"])
      expect((await failure(runCli(["vault-promote", option, id], { cwd: elsewhere, env: { ...f.env, CODEX_THREAD_ID: "fixture" }, stdinTTY: false, now: () => NOON }))).message).toBe(other.message);
    for (const run of [confirmVaultPlan, readVaultPlanResult])
      expect((await failure(run(f.base, id, client, { ...accessOf(f), allowed: () => false }, { now: () => NOON, remaining: () => 60_000 }))).message).toBe(other.message);
  }
  expect(good).toContain('"phase":"verified"'); // so the all-pending case above differs from the sent one
  writeFileSync(resultFile, good);
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["vault-mem", "No such"] }), { mode: 0o600 });
  const STEP = "vmem or amem refused a step [cause: vault_step_refused].", check = `amem vault-promote --result ${id} ${HOW}`;
  for (const mode of ["confirm", "result"] as const) {
    const withheld = (await failure(f.run([`--${mode}`, id], { marked: true }))).message;
    expect(withheld).toStartWith(`${SENT[mode](id)}${STEP} Check that vmem runs`); expect(withheld).toEndWith(`After that, run ${check}`); expect(withheld).not.toContain("vault-mem");
    expect((await failure(f.run([`--${mode}`, id]))).message).toContain("Install vault-mem");
    writeFileSync(file, plan.replace("data-tools", "data-toolz"));
    expect((await failure(f.run([`--${mode}`, id], { marked: true }))).message).toBe(`${SENT[mode](id)}${STEP} ${mode === "result" ? MANUAL : `Run ${check}`}`);
    writeFileSync(file, plan);
  }
  // A policy that cannot be read withholds the cause in the same way.
  writeFileSync(join(f.base, "amem.config.json"), "{", { mode: 0o600 });
  for (const mode of ["confirm", "result"] as const) {
    const unread = (await failure(f.run([`--${mode}`, id], { marked: true }))).message;
    expect(unread).toStartWith(`${SENT[mode](id)}${STEP} Check that vmem runs`); expect(unread).toEndWith(`After that, run ${check}`); expect(unread).not.toContain("vault-mem");
  }
  f.env.PATH = path;
}, 120_000);

const NO_PROJECT = "This session's project could not be determined, so the plan was not checked and this run sent nothing. Check that the working directory still exists, is a readable project directory and that amem status works there, then run the same command again.";
test("#1198 AC5b: a session whose project cannot be determined learns nothing about the saved result", async () => {
  const f = await rig(1), id = await f.plan(), file = join(f.base, "vault-plans", `${id}.result.json`);
  expect(states(await f.confirm(id))).toEqual(["done"]);
  const good = readFileSync(file, "utf8"), record = JSON.parse(good), item = record.items[0], pending = { ...item, phase: "pending" }, other = "0".repeat(32);
  expect(item.phase).toBe("verified");
  const { confirmVaultPlan, readVaultPlanResult, startVaultPlan } = await import("../src/memory/vault-confirm.ts"), { openVmem } = await import("../src/memory/vmem-client.ts"), client = openVmem(f.base, { env: f.env });
  const access = { ...accessOf(f), allowed: (): boolean => { throw new Error(`EACCES: ${f.root}`); } }, options = { now: () => NOON, remaining: () => 60_000 };
  let opened = 0; const open = () => { opened++; return client; }, sent = f.writesSent();
  for (const items of [[item], [pending], [{ ...item, id: other }], [{ ...pending, id: other }], "unreadable", undefined]) {
    if (items === undefined) unlinkSync(file); else writeFileSync(file, items === "unreadable" ? "{}" : JSON.stringify({ ...record, items }));
    for (const reading of [false, true]) expect((await failure((async () => startVaultPlan(f.base, id, access, NOON, open, reading))())).message).toBe(NO_PROJECT);
    for (const run of [confirmVaultPlan, readVaultPlanResult]) expect((await failure(run(f.base, id, client, access, options))).message).toBe(NO_PROJECT);
  }
  expect(opened).toBe(0); expect(f.writesSent()).toBe(sent);
  // Through the CLI, a working directory that was removed is refused even earlier, with one generic text for every saved result.
  const seen = new Set<string>();
  for (const [n, content] of [good, "{}", undefined].entries()) for (const option of ["--confirm", "--result"]) {
    if (content === undefined) rmSync(file, { force: true }); else writeFileSync(file, content);
    const gone = join(f.root, `gone${n}${option}`); mkdirSync(gone);
    const child = Bun.spawnSync(["/bin/sh", "-c", 'cd "$1" && rmdir "$1" && shift && exec "$@"', "sh", gone, process.execPath, join(import.meta.dir, "../bin/amem.js"), "vault-promote", option, id], { env: { ...f.env, AMEM_HOME: f.base, CODEX_THREAD_ID: "fixture" }, stdout: "pipe", stderr: "pipe" });
    expect(child.exitCode).not.toBe(0); seen.add(child.stdout.toString() + child.stderr.toString());
  }
  expect(seen.size).toBe(1); expect([...seen][0]).toContain("amem: "); expect([...seen][0]).not.toMatch(/earlier run|--result|vp-/);
}, 120_000);

test("#1198: the plan check repeated under the lock names --result as well", async () => {
  const f = await rig(1), id = await f.plan(), file = join(f.base, "vault-plans", `${id}.json`);
  expect(states(await f.confirm(id))).toEqual(["done"]);
  const { confirmVaultPlan } = await import("../src/memory/vault-confirm.ts"), { openVmem } = await import("../src/memory/vmem-client.ts"), client = openVmem(f.base, { env: f.env });
  let reads = 0; // the first clock read belongs to the check before the lock
  const now = () => { if (++reads === 2) unlinkSync(file); return NOON; };
  expect((await failure(confirmVaultPlan(f.base, id, client, accessOf(f), { now, remaining: () => 60_000 }))).message).toBe(`${SENT.confirm(id)}No such vault plan, or it was changed. Run amem vault-promote --result ${id} ${HOW}`);
  expect(reads).toBe(2);
}, 60_000);
