import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runCli } from "../src/cli.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { shardDir } from "../src/memory/shard.ts";
import { MemoryStore, openShardStore, type NoteInput } from "../src/memory/store.ts";
import { createStandalonePolicy } from "../src/memory/policy.ts";
import { recordVaultLink, vaultCandidates } from "../src/memory/vault.ts";
import { buildVaultPlan, noteHeading, vaultContentDigest } from "../src/memory/vault-promote.ts";
import { readVaultPlan, vaultPlanExpiry } from "../src/memory/vault-plan-store.ts";
import { openVmem } from "../src/memory/vmem-client.ts";
import type { FakeVmem } from "./fixtures/fake-vmem.ts";

const cleanup: (() => void)[] = [], prior = process.env.AMEM_HOME;
afterEach(() => { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; for (const fn of cleanup.splice(0).reverse()) fn(); });
const GOOD = ["--vault", "example", "--domain", "research", "--topics", "pipelines", "--log-project", "data-tools"];
const NOON = new Date(2026, 11, 23, 12).getTime();

async function rig(config: FakeVmem = {}, texts = ["First durable lesson about exports.", "Second durable lesson about queues.", "Third durable lesson about cursors."]) {
  const root = mkdtempSync(join(tmpdir(), "amem-vault-promote-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const base = join(root, "memory"), cwd = join(root, "repo"), bin = join(root, "bin"), vmemHome = join(root, "vmem");
  for (const dir of [cwd, bin, vmemHome]) mkdirSync(dir);
  const project = memoryProjectKey(cwd);
  new MemoryStore({ home: root, screen: () => "keep" }).close();
  await migrateShards({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
  const store = openShardStore({ memoryDir: base, project, screen: () => "promote" });
  const add = (text: string, extra: Partial<NoteInput> = {}) => store.note({ op: "note", project, scope: "project", tier: "long", kind: "decision", peer: "person", source: "person", title: text.replace(/\.$/, ""), text, about: [], ...extra });
  const ids = texts.map(text => add(text)); cleanup.push(() => store.close());
  writeFileSync(join(bin, "vmem"), `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fixtures/fake-vmem.ts")}" "$@"\n`); chmodSync(join(bin, "vmem"), 0o755);
  const configure = (next: FakeVmem) => writeFileSync(join(vmemHome, "fake.json"), JSON.stringify(next));
  configure({ titles: Object.fromEntries(ids.map((id, i) => [id, texts[i]!.replace(/\.$/, "")])), ...config });
  process.env.AMEM_HOME = base;
  const env: Record<string, string> = { PATH: `${bin}:/usr/bin:/bin`, VMEM_HOME: vmemHome, HOME: root, SECRET_FOR_TEST: "not-for-vmem" };
  let exit = 0;
  const run = async (args: string[], marked = false, now = NOON) => { exit = 0; return runCli(["vault-promote", ...args], { cwd, env: marked ? { ...env, CODEX_THREAD_ID: "fixture" } : env, stdinTTY: false, now: () => now, onExitCode: code => { exit = code; } }); };
  const plans = () => existsSync(join(base, "vault-plans")) ? readdirSync(join(base, "vault-plans")) : [];
  const calls = () => existsSync(join(vmemHome, "calls.jsonl")) ? readFileSync(join(vmemHome, "calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line) as { args: string[]; env: Record<string, string> }) : [];
  return { root, base, cwd, project, store, add, ids, env, configure, run, plans, calls, exit: () => exit };
}

test("listing shows screened candidates, vaults and labelled suggestions, and saves nothing", async () => {
  const f = await rig({ topics: ["pipelines", "queues"] }), listing = JSON.parse(await f.run(["--json"]));
  expect(listing.candidates.map((row: { id: string }) => row.id).sort()).toEqual([...f.ids].sort());
  expect(listing.candidates.every((row: { id: string; prefix: string }) => row.prefix.length >= 8 && row.id.startsWith(row.prefix))).toBe(true);
  expect(listing.vaults).toEqual([{ id: "example", kind: "personal", eligible: true, domains: ["research", "projects"], registry: "/fixture/registry.yaml" }]);
  expect(listing.suggested).toEqual({ vault: "example", source: "the only registered personal vault that accepts writes", topics: ["pipelines", "queues"] });
  expect(f.plans()).toEqual([]);
  const text = await f.run([]);
  expect(text).toContain("suggestions are never");
}, 30_000);

test("AC1, AC2, AC11: prefixes give one saved plan without a write command, and text and JSON agree", async () => {
  const f = await rig(), select = f.ids.map(id => id.slice(0, 8)).join(",");
  const plan = JSON.parse(await f.run(["--select", select, ...GOOD, "--json"]));
  expect(f.exit()).toBe(0);
  expect([plan.state, plan.logProject, plan.items.map((item: { id: string }) => item.id)]).toEqual(["ready", "unverified", f.ids]);
  expect(f.calls().some(call => call.args.includes("--confirm") || call.args.includes("--fingerprint"))).toBe(false);
  expect(f.store.vaultLinks(f.project)).toEqual([]);
  const file = join(f.base, "vault-plans", `${plan.planId}.json`), raw = readFileSync(file, "utf8"), stored = JSON.parse(raw);
  expect(statSync(file).mode & 0o777).toBe(0o600); expect(statSync(join(f.base, "vault-plans")).mode & 0o777).toBe(0o700);
  expect(Object.keys(stored).sort()).toEqual(["createdAt", "expiresAt", "items", "nonce", "schema", "vault", "vmemVersion"]);
  expect(Object.keys(stored.items[0]).sort()).toEqual(["action", "contentDigest", "id", "project", "state", "values"]);
  expect(raw).not.toMatch(/durable|lesson|notes\//i);
  expect(readVaultPlan(f.base, plan.planId, NOON).items.map(item => item.id)).toEqual(f.ids);
  const text = await f.run(["--select", select, ...GOOD]);
  for (const item of plan.items) { expect(text).toContain(`${item.prefix} ${item.state}`); expect(text).toContain(item.id); }
  expect(text).toContain("(unverified)"); expect(text).toContain("Capture retention does not"); expect(text).toContain(`amem vault-promote --confirm ${/vp-[a-f0-9]{12}/.exec(text)![0]}`);
}, 30_000);

test("the child gets only vmem's declared environment and the memory home amem resolved", async () => {
  const f = await rig(), markers = { AGENTHUB_PEER_ID: "fixture-peer", CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "fixture-claude", CODEX_THREAD_ID: "fixture-codex", PI_SESSION_ID: "fixture-pi" };
  // The markers and the undeclared names are set here, so an agent session and CI give the same result.
  Object.assign(f.env, markers); const undeclared = "AMEM_TEST_UNDECLARED", before = process.env[undeclared];
  process.env[undeclared] = "not-for-vmem";
  try { await f.run([]); } finally { if (before === undefined) delete process.env[undeclared]; else process.env[undeclared] = before; }
  expect(f.calls().length).toBeGreaterThan(0);
  const allowed = new Set([...Object.keys(markers), "VMEM_HOME", "AGENTHUB_HOME", "AMEM_HOME", "HOME", "PATH", "XDG_CONFIG_HOME", "TMPDIR", "TMP", "TEMP", "USER", "LOGNAME", "LANG", "LC_ALL", "TZ"]);
  for (const { env } of f.calls()) {
    expect(env.AMEM_HOME).toBe(realpathSync(f.base)); // macOS reaches its temporary directory through a link
    expect(env).toMatchObject(markers); expect(env[undeclared]).toBeUndefined(); expect(env.SECRET_FOR_TEST).toBeUndefined();
    // The wrapper shell and the runtime may add their own names; nothing of the caller's may pass.
    expect(Object.keys(env).filter(key => !allowed.has(key) && !["PWD", "SHLVL", "_", "OLDPWD", "__CF_USER_TEXT_ENCODING"].includes(key))).toEqual([]);
  }
}, 30_000);

test("AC3: missing and invalid values are refused with their choices before any preview", async () => {
  const f = await rig(), select = ["--select", f.ids[0]!];
  const problems = async (args: string[]) => { const plan = JSON.parse(await f.run([...select, ...args, "--json"])); expect(f.exit()).toBe(1); expect(plan.planId).toBeNull(); return plan.problems as { value: string; message: string; choices?: string[] }[]; };
  expect((await problems([]))[0]).toMatchObject({ value: "--vault", message: "missing", choices: ["example"] });
  expect((await problems(["--vault", "other"]))[0]).toMatchObject({ value: "--vault", message: "not a registered vault", choices: ["example"] });
  const missing = await problems(["--vault", "example"]);
  expect(missing.map(row => [row.value, row.choices])).toEqual([["--domain", ["research", "projects"]], ["--topics", ["pipelines"]], ["--log-project", undefined]]);
  expect(missing[2]!.message).toContain("/fixture/registry.yaml"); expect(missing[2]!.message).toContain("use - for no project");
  expect((await problems(["--vault", "example", "--domain", "nope", "--topics", "nope", "--log-project", "-"])).map(row => row.value)).toEqual(["--domain", "--topics"]);
  expect(f.calls().some(call => call.args[0] === "promote-from-amem")).toBe(false); expect(f.plans()).toEqual([]);
  // One wrong value for one note: the text names that note, and where the choices come from even when vmem could not list them.
  const both = ["--select", `${f.ids[0]},${f.ids[1]}`, ...GOOD], one = await f.run([...both, "--item", `${f.ids[1]}:domain=nope`]);
  expect(one).toContain("(1 note)"); expect(one).toContain(f.ids[1]!.slice(0, 8)); expect(one).not.toContain(f.ids[0]!.slice(0, 8));
  f.configure({ fail: "graph snapshot" }); expect(await f.run([...select, "--vault", "example", "--domain", "research", "--log-project", "-"])).toContain("vmem could not list the topic notes"); f.configure({});
  for (const args of [["--domain=-x"], ["--log-project", "Bad Name"], ["--item", `${f.ids[0]}:topics=-x`], ["--item", `${f.ids[1]}:domain=research`], ["--item", `${f.ids[0]}:title=x`]])
    await expect(f.run([...select, "--vault", "example", ...args])).rejects.toMatchObject({ exitCode: 2 });
}, 30_000);

test("selection refuses project names and ambiguous or unknown prefixes", async () => {
  const { resolveSelection, shownPrefixes } = await import("../src/memory/vault-selection.ts");
  const a = { id: "abcdef12" + "0".repeat(24), title: "A" }, b = { id: "abcdef12" + "1".repeat(24), title: "B" };
  expect(resolveSelection(["mem:ABCDEF120"], [a, b])).toEqual({ selected: [a] });
  const refusal = (token: string) => (resolveSelection([token], [a, b]) as { refusal: string }).refusal;
  expect(refusal("abcdef")).toContain(a.id); expect(refusal("abcdef")).toContain(b.id);
  expect(refusal("export-tool")).toContain("--project"); expect(refusal("123456")).toContain("No listed candidate");
  expect([...shownPrefixes([a.id, b.id]).values()]).toEqual(["abcdef120", "abcdef121"]);
});

test("duplicates need a choice, a choice resolves them, and vmem refusals keep their codes", async () => {
  const f = await rig(), [a, b, c] = f.ids as [string, string, string];
  f.configure({ previews: { [a]: { possibleDuplicates: ["notes/old.md"], choices: ["create", "link-existing notes/old.md"], issues: [{ code: "V08", severity: "warning", message: "possible\u001b[31m duplicate\nline" }] },
    [b]: { ok: false, issues: [{ code: "V04", severity: "error", message: "cannot derive an ASCII stem from the title; pass --stem" }] }, [c]: { action: "link", path: "notes/c.md", alreadyLinked: true, linked: "notes/c.md" } } });
  const plan = JSON.parse(await f.run(["--select", f.ids.join(","), ...GOOD, "--json"]));
  expect(plan.items.map((item: { state: string }) => item.state)).toEqual(["needs-choice", "refused", "already-linked"]);
  expect(plan.items[1].issues[0].code).toBe("V04"); expect(f.plans()).toEqual([]); expect(f.exit()).toBe(1);
  const text = await f.run(["--select", f.ids.join(","), ...GOOD]);
  expect(text).not.toContain("\u001b[31m"); expect(text).toContain(`--item ${a.slice(0, 8)}:action=create`); expect(text).toContain(`--item ${b.slice(0, 8)}:stem=<name>`);
  const chosen = JSON.parse(await f.run(["--select", `${a},${c}`, ...GOOD, "--item", `${a.slice(0, 8)}:action=create`, "--json"]));
  expect([chosen.state, chosen.items[0].state]).toEqual(["ready", "ready"]);
  f.configure({});
  const linked = JSON.parse(await f.run(["--select", a, "--vault", "example", `--item=${a}:action=link:old`, "--json"]));
  expect(linked.items[0]).toMatchObject({ state: "ready", action: "link", values: { linkTo: "old" } });
}, 30_000);

test("AC7: items that share a path or a title conflict before a plan exists", async () => {
  const f = await rig(), [a, b] = f.ids as [string, string];
  const same = JSON.parse(await f.run(["--select", `${a},${b}`, ...GOOD, "--item", `${a}:stem=same`, "--item", `${b}:stem=Same`, "--json"]));
  expect(same.items.map((item: { state: string; conflictsWith: string[] }) => [item.state, item.conflictsWith])).toEqual([["needs-choice", [b]], ["needs-choice", [a]]]);
  f.configure({ titles: { [a]: "Same Title", [b]: "same-title" } });
  const title = JSON.parse(await f.run(["--select", `${a},${b}`, ...GOOD, "--item", `${a}:stem=one`, "--item", `${b}:stem=two`, "--json"]));
  expect(title.items.every((item: { state: string }) => item.state === "needs-choice")).toBe(true);
  expect(f.plans()).toEqual([]);
}, 30_000);

test("AC4, dependency 4: the content digest ignores the vault-wide fingerprint and notices everything it covers", async () => {
  const f = await rig(), id = f.ids[0]!, client = openVmem(f.base, { env: f.env });
  const request = { id, project: f.project, vault: "example", domain: "research", topics: ["pipelines"], logProject: "data-tools" };
  const fingerprint = () => JSON.parse(Bun.spawnSync([join(f.root, "bin/vmem"), "promote-from-amem", "example", `mem:${id}`], { env: f.env }).stdout.toString()).fingerprint;
  f.configure({ revision: "r1" }); const before = vaultContentDigest(client.preview(request)), first = fingerprint();
  f.configure({ revision: "r2" }); expect(fingerprint()).not.toBe(first); expect(vaultContentDigest(client.preview(request))).toBe(before);
  for (const change of [{ text: "# Changed\n" }, { path: "notes/other.md" }, { possibleDuplicates: ["notes/new.md"] }, { linked: "notes/x.md" }]) {
    f.configure({ previews: { [id]: change } }); expect(vaultContentDigest(client.preview(request))).not.toBe(before);
  }
}, 30_000);

test("AC8: a missing, old or prerelease vmem refuses with a next step while vault-candidates still works", async () => {
  const f = await rig();
  for (const version of ["0.26.1", "0.27.0-beta.1", "nonsense"]) { f.configure({ version }); await expect(f.run([])).rejects.toThrow(/not supported. Install vault-mem 0\.26\.2/); }
  f.env.PATH = "relative:/usr/bin:/bin";
  await expect(f.run([])).rejects.toThrow(/not installed or not on PATH/);
  expect(JSON.parse(await runCli(["vault-candidates", "--json"], { cwd: f.cwd, env: f.env }))).toHaveLength(3);
}, 30_000);

test("malformed, applied, slow and oversized vmem answers are refused and save nothing", async () => {
  const f = await rig(), id = f.ids[0]!, args = ["--select", id, ...GOOD];
  for (const raw of [{ "vaults list": "not json" }, { "vaults list": "{}" }, { "promote-from-amem": "[]" }]) { f.configure({ raw: raw as unknown as Record<string, string> }); await expect(f.run(args)).rejects.toThrow(/vmem/); }
  for (const change of [{ applied: true }, { id: "0".repeat(32) }, { fingerprint: "short" }, { path: 7 }, { preview: false }, { text: null }, { text: "__missing__" }, { text: " " }]) { f.configure({ previews: { [id]: change } }); await expect(f.run(args)).rejects.toThrow(/unexpected preview|unexpected note path/); }
  f.configure({ raw: { "vaults list": "x".repeat(5 * 1024 * 1024) } }); await expect(f.run(args)).rejects.toThrow(/more output/);
  f.configure({ sleepMs: 5000 }); expect(() => openVmem(f.base, { env: f.env, remaining: () => 200 })).toThrow(/did not answer in time/);
  expect(f.plans()).toEqual([]);
}, 60_000);

test("the item bound and the time limit save no plan, and the limit names how far it got", async () => {
  const f = await rig(), candidates = await vaultCandidates(f.store, { project: f.project, policy: createStandalonePolicy() }), client = openVmem(f.base, { env: f.env });
  const request = { select: f.ids.join(","), vault: "example", domain: "research", topics: "pipelines", logProject: "-", items: [] };
  let left = 2;
  expect(() => buildVaultPlan(f.base, request, candidates, client, { now: () => NOON, remaining: () => left-- })).toThrow(/after 2 of 3 notes. No plan was saved/);
  const many = Array.from({ length: 21 }, (_, i) => ({ ...candidates[0]!, id: i.toString(16).padStart(32, "a") }));
  expect(() => buildVaultPlan(f.base, { ...request, select: many.map(row => row.id).join(",") }, many, client, { now: () => NOON, remaining: () => 1000 })).toThrow(/at most 20 notes; 21/);
  expect(f.plans()).toEqual([]);
}, 30_000);

test("plans expire after an hour or at local midnight, refuse edits, and only expired plan files are removed", async () => {
  const f = await rig(), late = new Date(2026, 11, 23, 23, 50).getTime();
  expect(vaultPlanExpiry(NOON)).toBe(NOON + 3600_000); expect(vaultPlanExpiry(late)).toBe(new Date(2026, 11, 24).getTime());
  const make = async (now: number) => JSON.parse(await f.run(["--select", f.ids[0]!, ...GOOD, "--json"], false, now)).planId as string;
  const old = await make(NOON), dir = join(f.base, "vault-plans");
  expect(() => readVaultPlan(f.base, old, NOON + 3600_000)).toThrow(/expired/); expect(() => readVaultPlan(f.base, "../machine", NOON)).toThrow(/No such/);
  writeFileSync(join(dir, "keep.json"), "{}");
  const next = await make(NOON + 3600_000);
  expect(f.plans().sort()).toEqual(["keep.json", `${next}.json`].sort());
  const file = join(dir, `${next}.json`); writeFileSync(file, readFileSync(file, "utf8").replace("data-tools", "other-tool"));
  expect(() => readVaultPlan(f.base, next, NOON + 3600_000)).toThrow(/changed/);
  chmodSync(dir, 0o755); await expect(make(NOON)).rejects.toThrow(/not a private directory/);
}, 30_000);

test("AC9: a marked session keeps the candidate screen and cannot tell unknown, withheld and linked IDs apart", async () => {
  const f = await rig(), [open, linked] = f.ids as [string, string];
  const withheld = f.add("Token sk-" + "a".repeat(48));
  await recordVaultLink(f.store, linked, "notes/linked.md", { project: f.project, policy: createStandalonePolicy() });
  const message = async (id: string) => { try { await f.run(["--select", id, ...GOOD], true); return "accepted"; } catch (error) { return (error as Error).message.replaceAll(id, "<id>"); } };
  const unknown = await message("0".repeat(32));
  expect(unknown).toContain("No listed candidate matches <id>");
  expect(await message(withheld)).toBe(unknown); expect(await message(linked)).toBe(unknown);
  for (const args of [["--project", f.project], ["--all-projects"]]) await expect(f.run(args, true)).rejects.toThrow(/only this project's candidates/);
  const candidates = JSON.parse(await runCli(["vault-candidates", "--json"], { cwd: f.cwd, env: { ...f.env, CODEX_THREAD_ID: "fixture" } }));
  expect(JSON.parse(await f.run(["--json"], true)).candidates.map((row: { id: string }) => row.id)).toEqual(candidates.map((row: { id: string }) => row.id));
  expect(JSON.parse(await f.run(["--select", open, ...GOOD, "--json"], true)).state).toBe("ready");
  // Output the policy withholds must leave no plan behind, whether vmem put it in a preview or in an error.
  const saved = f.plans();
  f.configure({ previews: { [open]: { text: `# T\n\nsk-${"b".repeat(48)}\n` } } });
  await expect(f.run(["--select", open, ...GOOD], true)).rejects.toThrow(/policy_withheld/);
  expect(f.plans()).toEqual(saved);
}, 30_000);

test("a link keeps the target as typed, and nothing vmem or the note supplied reaches the saved bytes", async () => {
  const f = await rig(), id = f.ids[0]!;
  f.configure({ previews: { [id]: { path: "notes/resolved-by-vmem.md", text: "# Vmem heading\n\nVmem body.\n", possibleDuplicates: ["notes/vmem-duplicate.md"], choices: ["link-only notes/vmem-choice.md"] } } });
  const plan = JSON.parse(await f.run(["--select", id, "--vault", "example", "--item", `${id}:action=link:notes/existing.md`, "--json"]));
  expect(plan.items[0]).toMatchObject({ state: "ready", path: "notes/resolved-by-vmem.md", values: { linkTo: "notes/existing.md" } });
  const raw = readFileSync(join(f.base, "vault-plans", `${plan.planId}.json`), "utf8");
  expect(raw).toContain('"linkTo":"notes/existing.md"');
  expect(raw).not.toMatch(/resolved-by-vmem|vmem-duplicate|vmem-choice|Vmem heading|Vmem body|durable|lesson/i);
}, 30_000);

test("a policy that matches only the plan ID or only the text output withholds the preview and saves nothing", async () => {
  const f = await rig(), args = ["--select", f.ids[0]!, ...GOOD];
  for (const [pattern, extra] of [["vp-", ["--json"]], ["vp-", []], ["preview ready", []]] as const) {
    writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: [pattern] }), { mode: 0o600 });
    await expect(f.run([...args, ...extra], true)).rejects.toThrow(/policy_withheld/);
    expect(f.plans()).toEqual([]);
  }
}, 30_000);

test("a topic list that times out stops the plan, while one vmem declines leaves the check to vmem", async () => {
  const f = await rig(), candidates = await vaultCandidates(f.store, { project: f.project, policy: createStandalonePolicy() });
  const request = { select: f.ids[0]!, vault: "example", domain: "research", topics: "not-listed", logProject: "-", items: [] };
  f.configure({ sleepOn: "graph snapshot" });
  let calls = 0; // the third call is the topic list: only it gets a short limit, with time left for the plan
  const slow = openVmem(f.base, { env: f.env, remaining: () => ++calls === 3 ? 300 : 20_000 });
  expect(() => buildVaultPlan(f.base, request, candidates, slow, { now: () => NOON, remaining: () => 20_000 })).toThrow(/did not answer in time/);
  expect(f.plans()).toEqual([]);
  f.configure({ fail: "graph snapshot" });
  expect(openVmem(f.base, { env: f.env }).topicNotes("example")).toBeUndefined();
  f.configure({ raw: { "graph snapshot": "x".repeat(5 * 1024 * 1024) } });
  expect(() => openVmem(f.base, { env: f.env }).topicNotes("example")).toThrow(/more output/);
}, 30_000);

test("--select names a project read failure instead of an unknown candidate", async () => {
  const f = await rig();
  writeFileSync(join(shardDir(f.base, f.project), "generation.json"), "invalid");
  await expect(f.run(["--project", f.project, "--select", f.ids[0]!, ...GOOD])).rejects.toThrow(/could not be read \(curated-unavailable\).*amem doctor/);
}, 30_000);

test("a link target vmem cannot find refuses only its own note", async () => {
  const f = await rig(), [a, b, c] = f.ids as [string, string, string], args = ["--select", f.ids.join(","), ...GOOD, "--item", `${b}:action=link:missing`];
  const plan = JSON.parse(await f.run([...args, "--json"]));
  expect(f.exit()).toBe(1); expect(plan).toMatchObject({ state: "not-ready", planId: null });
  expect(plan.items.map((item: { id: string; state: string }) => [item.id, item.state])).toEqual([[a, "ready"], [b, "refused"], [c, "ready"]]);
  expect(plan.items[1].issues).toEqual([{ code: "vmem", severity: "error", message: "note: unknown target" }]);
  expect(await f.run(args)).toContain("vmem: note: unknown target"); expect(f.plans()).toEqual([]);
}, 30_000);

test("a preview whose exit code and answer disagree is refused", async () => {
  const f = await rig(), id = f.ids[0]!, args = ["--select", id, ...GOOD];
  f.configure({ exits: { [id]: 1 } }); await expect(f.run(args)).rejects.toThrow(/unexpected preview/);
  f.configure({ exits: { [id]: 0 }, previews: { [id]: { ok: false, issues: [{ code: "V04", severity: "error", message: "no stem" }] } } }); await expect(f.run(args)).rejects.toThrow(/unexpected preview/);
  expect(f.plans()).toEqual([]);
}, 30_000);

test("a batch that crosses local midnight or spends its time on the last note saves no plan", async () => {
  const f = await rig(), candidates = await vaultCandidates(f.store, { project: f.project, policy: createStandalonePolicy() }), client = openVmem(f.base, { env: f.env });
  const request = { select: f.ids[0]!, vault: "example", domain: "research", topics: "pipelines", logProject: "-", items: [] };
  const midnight = new Date(2026, 11, 24).getTime(), times = [midnight - 1000, midnight + 1000];
  expect(() => buildVaultPlan(f.base, request, candidates, client, { now: () => times.shift()!, remaining: () => 1000 })).toThrow(/Midnight passed/);
  let left = 1;
  expect(() => buildVaultPlan(f.base, request, candidates, client, { now: () => NOON, remaining: () => left-- })).toThrow(/after 1 of 1 notes/);
  expect(f.plans()).toEqual([]);
}, 30_000);

test("link choices without a duplicate issue are shown in text", async () => {
  const f = await rig(), id = f.ids[0]!;
  f.configure({ previews: { [id]: { choices: ["create", "link-existing notes/canon.md"] } } });
  const text = await f.run(["--select", id, ...GOOD]);
  expect(text).toContain("needs-choice"); expect(text).toContain("notes/canon.md");
}, 30_000);

test("headings are compared as vmem compares them, so closing hashes and fenced code hide no conflict", async () => {
  expect(noteHeading("---\n# yaml comment\ntitle: x\n---\n```\n# in code\n```\n  #\tQueue  policy ##  \n")).toBe("Queue  policy");
  expect(noteHeading("## Only H2\n#hashtag\n")).toBe("");
  const f = await rig(), [a, b] = f.ids as [string, string];
  f.configure({ previews: { [a]: { text: "---\ntitle: x\n---\n# Queue policy\n" }, [b]: { text: "---\ntitle: x\n---\n# Queue policy ###\n" } } });
  const plan = JSON.parse(await f.run(["--select", `${a},${b}`, ...GOOD, "--item", `${a}:stem=one`, "--item", `${b}:stem=two`, "--json"]));
  expect(plan.items.map((item: { state: string; conflictsWith: string[] }) => [item.state, item.conflictsWith])).toEqual([["needs-choice", [b]], ["needs-choice", [a]]]);
  expect(f.plans()).toEqual([]);
}, 30_000);

test("a vault that is rebound during the preview saves no plan", async () => {
  const f = await rig(), candidates = await vaultCandidates(f.store, { project: f.project, policy: createStandalonePolicy() }), client = openVmem(f.base, { env: f.env });
  const request = { select: f.ids[0]!, vault: "example", domain: "research", topics: "pipelines", logProject: "-", items: [] };
  let lists = 0;
  const rebound = { ...client, vaults: () => client.vaults().map(vault => ++lists === 1 ? vault : { ...vault, path: "/fixture/other" }) };
  expect(() => buildVaultPlan(f.base, request, candidates, rebound, { now: () => NOON, remaining: () => 1000 })).toThrow(/changed during the preview/);
  expect(f.plans()).toEqual([]);
}, 30_000);

test("a link-only selection does not ask for the topic list", async () => {
  const f = await rig(), id = f.ids[0]!; f.configure({ fail: "graph snapshot" });
  expect(JSON.parse(await f.run(["--select", id, "--vault", "example", "--item", `${id}:action=link:old`, "--json"])).state).toBe("ready");
  expect(f.calls().some(call => call.args[0] === "graph")).toBe(false);
}, 30_000);

test("organization vaults are never offered, suggested or accepted", async () => {
  const f = await rig(), vault = (id: string, kind: string) => ({ id, path: `/fixture/${id}`, kind, write: "mcp", domains: ["research"], pii: "deny", piiPolicy: {} });
  f.configure({ vaults: [vault("team", "org")] });
  const only = JSON.parse(await f.run(["--json"]));
  expect(only.vaults[0]).toMatchObject({ id: "team", kind: "org", eligible: false }); expect(only.suggested).toBeNull();
  await expect(f.run(["--vault", "team"])).rejects.toMatchObject({ exitCode: 2 });
  f.configure({ vaults: [vault("team", "org"), vault("mine", "personal")] });
  expect(JSON.parse(await f.run(["--json"])).suggested.vault).toBe("mine");
  const plan = JSON.parse(await f.run(["--select", f.ids[0]!, ...GOOD, "--vault", "team", "--json"]));
  expect(plan.problems).toEqual([{ value: "--vault", items: [f.ids[0]!], prefixes: [f.ids[0]!.slice(0, 8)], message: "an organization vault; choose a personal vault", choices: ["mine"], source: "vmem vaults list" }]);
  f.configure({ vaults: [vault("odd", "other")] }); await expect(f.run([])).rejects.toThrow(/unexpected vault kind/);
  expect(f.plans()).toEqual([]); expect(f.calls().some(call => call.args[0] === "promote-from-amem")).toBe(false);
}, 30_000);

test("the time limit covers the last vault check, and previews with two dates save no plan", async () => {
  const f = await rig(), candidates = await vaultCandidates(f.store, { project: f.project, policy: createStandalonePolicy() }), client = openVmem(f.base, { env: f.env });
  const request = { select: f.ids.slice(0, 2).join(","), vault: "example", domain: "research", topics: "pipelines", logProject: "-", items: [] };
  for (const fails of [false, true]) {
    let lists = 0, left = 1000;
    const slow = { ...client, vaults: () => { if (++lists === 2) { left = 0; if (fails) throw new Error("late"); } return client.vaults(); } };
    expect(() => buildVaultPlan(f.base, request, candidates, slow, { now: () => NOON, remaining: () => left })).toThrow(/after 2 of 2 notes/);
  }
  const dated = (title: string, date: string) => ({ text: `---\n"title": "x"\n"promoted_at": "${date}"\n---\n# ${title}\n` });
  f.configure({ previews: { [f.ids[0]!]: dated("One", "2026-12-23"), [f.ids[1]!]: dated("Two", "2026-12-24") } });
  expect(() => buildVaultPlan(f.base, request, candidates, client, { now: () => NOON, remaining: () => 1000 })).toThrow(/Midnight passed/);
  expect(f.plans()).toEqual([]);
}, 30_000);

test("AC7: headings that fold to nothing still conflict, as in vmem, and empty headings do not", async () => {
  const f = await rig(), [a, b] = f.ids as [string, string];
  const states = async (left: string, right: string) => {
    f.configure({ previews: { [a]: { text: `---\ntitle: x\n---\n${left}\n` }, [b]: { text: `---\ntitle: x\n---\n${right}\n` } } });
    const plan = JSON.parse(await f.run(["--select", `${a},${b}`, ...GOOD, "--item", `${a}:stem=one`, "--item", `${b}:stem=two`, "--json"]));
    return [plan.state, ...plan.items.map((item: { conflictsWith: string[] }) => item.conflictsWith)];
  };
  expect(await states("# ---", "# ___")).toEqual(["not-ready", [b], [a]]); expect(f.plans()).toEqual([]);
  expect(await states("# ---", "# Other")).toEqual(["ready", [], []]);
  expect(await states("#", "#")).toEqual(["ready", [], []]);
  expect(noteHeading("\uFEFF--- \ntitle: x\n...\n# After dots\n")).toBe("After dots");
  expect(noteHeading("---\ntitle: x\n# never closed\n")).toBe("");
}, 30_000);

test("a successful answer must match the request: link, file name, issues and link state", async () => {
  const f = await rig(), id = f.ids[0]!, client = openVmem(f.base, { env: f.env }), base = { id, project: f.project, vault: "example" };
  const answer = (previews: Record<string, unknown>, request: { linkTo?: string; stem?: string } = {}) => { f.configure({ previews: { [id]: previews } }); return client.preview({ ...base, ...request }); };
  const create = { action: "create", path: "notes/new.md", text: "# New\n", alreadyLinked: undefined }, error = { code: "POLICY", severity: "error", message: "refused" };
  expect(() => answer(create, { linkTo: "old" })).toThrow(/unexpected preview/);
  // vmem gives a refused link request its default create action; the item keeps the action that was asked for.
  expect(answer({ ...create, ok: false, path: null, issues: [error] }, { linkTo: "old" })).toMatchObject({ ok: false, action: "link" });
  expect(answer({ ...create, ok: false, path: null, issues: [error] })).toMatchObject({ ok: false, action: "create" });
  f.configure({ previews: { [id]: { action: "create", ok: false, path: null, text: undefined, alreadyLinked: undefined, issues: [{ code: "AMEM", severity: "error", message: "entry is not an available curated entry of this project" }] } } });
  const link = ["--select", id, "--vault", "example", "--item", `${id}:action=link:old`], refused = JSON.parse(await f.run([...link, "--json"])); expect(f.exit()).toBe(1);
  expect(refused.items[0]).toMatchObject({ state: "refused", action: "link", values: { linkTo: "old" }, issues: [{ code: "AMEM", message: "entry is not an available curated entry of this project" }] });
  const shown = await f.run(link); expect(f.exit()).toBe(1); expect(shown).toContain("link an existing note"); expect(shown).not.toContain("create a note"); expect(shown).toContain("AMEM: entry is not an available");
  // Link recovery: an ordinary request finds the note an earlier promotion wrote.
  expect(answer({ action: "link", path: "notes/earlier.md", alreadyLinked: false, choices: ["link-only notes/earlier.md"] })).toMatchObject({ ok: true, action: "link", path: "notes/earlier.md" });
  expect(answer({}, { stem: "chosen" }).path).toBe("notes/chosen.md");
  expect(() => answer({ path: "notes/other.md" }, { stem: "chosen" })).toThrow(/unexpected preview/);
  expect(() => answer({ issues: [error] })).toThrow(/unexpected preview/);
  expect(() => answer({ ok: false, issues: [{ ...error, severity: "warning" }] })).toThrow(/unexpected preview/);
  expect(() => answer({ alreadyLinked: true })).toThrow(/unexpected preview/);
  expect(() => answer({ action: "link", path: "notes/a.md", linked: "notes/b.md", alreadyLinked: true })).toThrow(/unexpected preview/);
  f.configure({ previews: { [id]: create } });
  await expect(f.run(["--select", id, "--vault", "example", "--item", `${id}:action=link:old`])).rejects.toThrow(/unexpected preview/);
  expect(f.plans()).toEqual([]);
}, 60_000);

test("running out of time during the topic list names the progress, and a single slow call keeps its own message", async () => {
  const f = await rig(), candidates = await vaultCandidates(f.store, { project: f.project, policy: createStandalonePolicy() }), client = openVmem(f.base, { env: f.env });
  const request = { select: f.ids.join(","), vault: "example", domain: "research", topics: "pipelines", logProject: "-", items: [] };
  for (const [after, expected] of [[0, /after 0 of 3 notes/], [1000, /slow topic list/]] as const) {
    let left = 1000;
    const slow = { ...client, topicNotes: () => { left = after; throw new Error("slow topic list"); } };
    expect(() => buildVaultPlan(f.base, request, candidates, slow, { now: () => NOON, remaining: () => left })).toThrow(expected);
  }
  expect(f.plans()).toEqual([]);
}, 30_000);

test("a title or file name vmem refuses never suggests creating the note again", async () => {
  const f = await rig(), id = f.ids[0]!, p = id.slice(0, 8);
  f.configure({ previews: { [id]: { ok: false, issues: [{ code: "V08", severity: "error", message: "a note with the same stem or normalized H1 already exists" }] } } });
  for (const extra of [[], ["--item", `${id}:action=create`]]) {
    const text = (await f.run(["--select", id, ...GOOD, ...extra])).replace(/\s+/g, " ");
    expect(text).not.toContain("action=create"); expect(text).toContain(`--item ${p}:action=link:<note>, or leave this one out`);
  }
  expect(f.plans()).toEqual([]);
}, 30_000);

test("shown prefixes are the shortest unique ones and stay fast for many projects", async () => {
  const { shownPrefixes } = await import("../src/memory/vault-selection.ts");
  const ids = Array.from({ length: 400 }, (_, i) => new Bun.CryptoHasher("sha256").update(String(i)).digest("hex").slice(0, 32));
  const close = [ids[0]!.slice(0, 12) + "f".repeat(20), ids[0]!.slice(0, 31) + (ids[0]!.endsWith("0") ? "1" : "0")], all = [...ids, ...close, ids[1]!];
  const expected = new Map(all.map(id => { let n = 8; while (n < id.length && all.some(other => other !== id && other.startsWith(id.slice(0, n)))) n++; return [id, id.slice(0, n)]; }));
  expect(shownPrefixes(all)).toEqual(expected);
  // The old scan needed 400 million comparisons here.
  const many = Array.from({ length: 20_000 }, (_, i) => new Bun.CryptoHasher("sha256").update(`m${i}`).digest("hex").slice(0, 32)), started = performance.now();
  expect(shownPrefixes(many).size).toBe(20_000); expect(performance.now() - started).toBeLessThan(2000);
});

test("warnings about other notes are only counted, and never limit, block or stale a preview", async () => {
  const f = await rig(), id = f.ids[0]!, client = openVmem(f.base, { env: f.env }), args = ["--select", id, ...GOOD];
  const request = { id, project: f.project, vault: "example", domain: "research", topics: ["pipelines"], logProject: "data-tools" };
  const other = (n: number) => Array.from({ length: n }, (_, i) => ({ code: "V02", severity: "warning", path: `notes/old-${i}.md`, message: "topics must be nonempty wiki links to existing MOC notes" }));
  const own = { code: "V11", severity: "warning", path: "notes/mine.md", message: "own warning" }, bare = { code: "V01", severity: "warning", message: "no path" };
  const set = (issues: unknown[], extra: Record<string, unknown> = {}) => f.configure({ previews: { [id]: { path: "notes/mine.md", issues, ...extra } } });
  for (const count of [201, 5000]) {
    set([...other(count), own, bare]);
    const plan = JSON.parse(await f.run([...args, "--json"]));
    expect(plan.state).toBe("ready"); expect(plan.items[0].otherWarnings).toBe(count);
    expect(plan.items[0].issues.map((issue: { code: string }) => issue.code)).toEqual(["V11", "V01"]);
    const text = await f.run(args);
    expect(text.replace(/\s+/g, " ")).toContain(`${count} warnings about other notes in the vault not shown.`); expect(text).not.toContain("old-0");
  }
  const digest = (issues: unknown[]) => { set(issues); return vaultContentDigest(client.preview(request)); };
  const before = digest([own, ...other(3)]);
  expect(digest([own, ...other(4)])).toBe(before); expect(digest([own])).toBe(before); expect(digest(other(3))).not.toBe(before);
  // The path of a possible duplicate is the similar existing note, so it is never "another note's" warning.
  const saved = f.plans().length;
  set([...other(2), { code: "V08", severity: "warning", path: "notes/similar.md", message: "possible duplicate" }]);
  expect(JSON.parse(await f.run([...args, "--json"])).items[0]).toMatchObject({ state: "needs-choice", otherWarnings: 2, issues: [{ code: "V08", path: "notes/similar.md" }] });
  set([...other(2), { code: "V02", severity: "error", path: "notes/broken.md", message: "breaks another note" }], { ok: false });
  expect(JSON.parse(await f.run([...args, "--json"])).items[0]).toMatchObject({ state: "refused", otherWarnings: 2, issues: [{ code: "V02", path: "notes/broken.md" }] });
  const refused = (await f.run(args)).replace(/\s+/g, " ");
  expect(refused).toContain("V02: breaks another note (notes/broken.md)"); expect(refused).toContain("2 warnings about other notes");
  for (const bad of [{ code: "V02", severity: "warning", path: "notes/x.md" }, { code: "V02", severity: "notice", path: "notes/x.md", message: "m" }, { code: "V02", severity: "warning", path: 7, message: "m" }, null]) {
    set([...other(300), bad]); await expect(f.run(args)).rejects.toThrow(/unexpected issue/);
  }
  set([], { possibleDuplicates: Array.from({ length: 300 }, (_, i) => `notes/d-${i}.md`), choices: ["create", ...Array.from({ length: 300 }, (_, i) => `link-existing notes/d-${i}.md`)] });
  expect(JSON.parse(await f.run([...args, "--json"])).items[0].possibleDuplicates).toHaveLength(300);
  expect(f.plans()).toHaveLength(saved);
}, 90_000);

test("AC7: a link to the note of an already linked entry conflicts, and the already linked item stays as it is", async () => {
  const f = await rig(), [a, b, c] = f.ids as [string, string, string];
  f.configure({ previews: { [b]: { action: "link", path: "notes/Shared.md", linked: "notes/Shared.md", alreadyLinked: true, text: undefined } } });
  const args = ["--select", `${a},${b}`, ...GOOD, "--item", `${a}:action=link:shared`], plan = JSON.parse(await f.run([...args, "--json"]));
  expect(plan.items.map((item: { state: string; conflictsWith: string[] }) => [item.state, item.conflictsWith])).toEqual([["needs-choice", [b]], ["already-linked", []]]);
  expect(plan.planId).toBeNull();
  const text = await f.run(args); expect(text).toContain("Another selected note uses the same vault note"); expect(text).not.toContain("stem=");
  expect(JSON.parse(await f.run(["--select", `${b},${c}`, ...GOOD, "--json"])).state).toBe("ready");
});

test("the hash of a linked note is accepted only for exactly the previewed path", async () => {
  const f = await rig(), a = f.ids[0]!, args = ["--select", a, "--vault", "example", "--item", `${a}:action=link:shared`, "--json"], hash = "c".repeat(64);
  expect(JSON.parse(await f.run(args)).state).toBe("ready");
  // vmem refuses a window smaller than the first character, for example a byte order mark.
  const show = f.calls().find(call => call.args[0] === "show")!.args; expect(Number(show[show.indexOf("--max-bytes") + 1])).toBeGreaterThanOrEqual(4);
  // An alias of the asked path, the path with its folder, and no path at all.
  for (const answer of [{ path: "renamed.md", hash }, { path: "notes/shared.md", hash }, { hash }]) {
    f.configure({ raw: { show: JSON.stringify(answer) } });
    await expect(f.run(args)).rejects.toThrow(/unexpected linked note/);
  }
});

test("a note whose path amem or the policy cannot record is refused before a plan exists; an already linked one stays as it is", async () => {
  const f = await rig(), [a, b] = f.ids as [string, string];
  const only = async (id: string, extra: string[] = []) => { const plan = JSON.parse(await f.run(["--select", id, ...GOOD, ...extra, "--json"])); expect(plan.planId === null).toBe(plan.state !== "ready"); return plan.items[0]; };
  for (const path of ["notes/2025: Review.md", "notes/a\\b.md", `notes/${"x".repeat(520)}.md`]) {
    f.configure({ previews: { [a]: { action: "link", path, text: undefined, alreadyLinked: false, linked: null } } });
    // Chosen by the caller, and offered by vmem because the note was made from this entry earlier.
    for (const extra of [["--item", `${a}:action=link:legacy`], [], ["--item", `${a}:action=create`]]) {
      const item = await only(a, extra); expect(item).toMatchObject({ state: "refused", issues: [{ code: "amem", severity: "error" }] }); expect(item.issues).toHaveLength(1);
      expect(item.issues[0].message).toContain("link another one");
    }
  }
  f.configure({ previews: { [a]: { action: "link", path: "notes/2025: Review.md", text: undefined, alreadyLinked: true, linked: "notes/2025: Review.md" } } });
  expect((await only(a)).state).toBe("already-linked");
  // The policy also decides about the path of a new note; another file name is accepted.
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["withheld-name"] }), { mode: 0o600 }); f.configure({});
  const item = await only(b, ["--item", `${b}:stem=withheld-name`]); expect(item.state).toBe("refused"); expect(item.issues[0].message).toContain("stem=<name>");
  expect((await only(b, ["--item", `${b}:stem=plain-name`])).state).toBe("ready");
}, 60_000);

test("an explicit create that vmem answers with a link needs the caller's word", async () => {
  const f = await rig(), a = f.ids[0]!, base = ["--select", a, ...GOOD], create = ["--item", `${a}:action=create`];
  const offer = (path: string, alreadyLinked = false) => f.configure({ previews: { [a]: { action: "link", path, text: undefined, alreadyLinked, linked: alreadyLinked ? path : null, choices: alreadyLinked ? [] : [`link-only ${path}`] } } });
  offer("notes/earlier.md");
  const plan = JSON.parse(await f.run([...base, ...create, "--json"])), option = `${plan.items[0].prefix}:action=link:notes/earlier.md`;
  expect(plan.items[0]).toMatchObject({ state: "needs-choice", action: "link", path: "notes/earlier.md" }); expect(plan.planId).toBeNull(); expect(f.exit()).toBe(1); expect(f.plans()).toEqual([]);
  const text = (await f.run([...base, ...create])).replace(/\s+/g, " ");
  expect(text).toContain("A note promoted earlier from this entry exists: notes/earlier.md"); expect(text).toContain(`--item ${option}`); expect(text).not.toContain("action=create");
  // The printed form is accepted; without an explicit action the offered link is ready; an already linked entry stays as it is.
  expect(JSON.parse(await f.run([...base, "--item", option, "--json"]))).toMatchObject({ state: "ready", items: [{ state: "ready", action: "link" }] });
  expect(JSON.parse(await f.run([...base, "--json"]))).toMatchObject({ state: "ready", items: [{ state: "ready", action: "link" }] });
  offer("notes/earlier.md", true); expect(JSON.parse(await f.run([...base, ...create, "--json"]))).toMatchObject({ state: "ready", items: [{ state: "already-linked" }] });
  offer("notes/Earlier note's.md"); expect(JSON.parse(await f.run([...base, ...create, "--json"])).items[0].issues[0].message).toContain(`--item '${plan.items[0].prefix}:action=link:notes/Earlier note'\\''s.md'`);
}, 30_000);

test("only a valid page of notes or edges ends the topic list; any other answer stops the plan", async () => {
  const f = await rig(), args = ["--select", f.ids[0]!, ...GOOD, "--json"], topics = ["pipelines", "queues"];
  const nodes = { schema: 1, vault: "example", kind: "nodes", columns: { id: ["queues"], type: ["moc"] }, next: null }, edges = { ...nodes, kind: "edges", columns: { source: [0], target: [1] } };
  for (const laterPage of [nodes, edges, { ...edges, next: "page-3" }]) { f.configure({ topics, laterPage }); expect(JSON.parse(await f.run(args)).state).toBe("ready"); }
  const bad = [{}, { ...nodes, kind: undefined }, { ...nodes, kind: "clusters" }, { ...nodes, vault: "other" }, { ...nodes, schema: 2 }, { ...nodes, next: undefined }, { ...nodes, columns: { id: ["queues"], type: [] } },
    { ...nodes, columns: { id: [7], type: ["moc"] } }, { ...nodes, columns: { id: ["queues"], type: [7] } }, { ...edges, columns: {} }, { ...edges, columns: { source: [0], target: [] } }];
  const before = f.plans();
  for (const page of bad) for (const config of [{ topics, laterPage: page }, { raw: { "graph snapshot": JSON.stringify(page) } }]) { f.configure(config); await expect(f.run(args)).rejects.toThrow(/unexpected topic list/); }
  // vmem always sends the notes first, so edges alone say nothing about topics.
  f.configure({ raw: { "graph snapshot": JSON.stringify(edges) } }); await expect(f.run(args)).rejects.toThrow(/unexpected topic list/);
  expect(f.plans()).toEqual(before);
}, 60_000);

test("no value given for one note is dropped or replaced without saying so", async () => {
  const f = await rig(), a = f.ids[0]!, base = ["--select", a, ...GOOD], item = (value: string) => ["--item", `${a}:${value}`];
  for (const args of [[...item("stem=one"), ...item("stem=two")], [...item("action=create"), ...item("action=link:old")], [...item("action=link:old"), ...item("action=create")]])
    await expect(f.run([...base, ...args])).rejects.toMatchObject({ exitCode: 2, message: expect.stringContaining("twice") });
  for (const value of ["domain=projects", "topics=pipelines", "type=insight", "stem=one", "log-project=-"])
    for (const args of [[...item(value), ...item("action=link:old")], [...item("action=link:old"), ...item(value)]])
      await expect(f.run([...base, ...args])).rejects.toMatchObject({ exitCode: 2, message: expect.stringContaining(value.split("=")[0]!) });
  // vmem answers with the note it made earlier, so a file name for a new one is not used.
  for (const alreadyLinked of [false, true]) {
    f.configure({ previews: { [a]: { action: "link", path: "notes/earlier.md", text: undefined, alreadyLinked, linked: alreadyLinked ? "notes/earlier.md" : null } } });
    const plan = JSON.parse(await f.run([...base, ...item("stem=one"), "--json"]));
    expect(plan.items[0].state).toBe(alreadyLinked ? "already-linked" : "ready"); expect(plan.items[0].issues).toEqual([{ code: "amem", severity: "warning", message: expect.stringContaining("The stem given for this entry has no effect") }]);
    // Values shared by the whole selection are not a choice for this note, and text does not show them for it.
    expect(JSON.parse(await f.run([...base, "--json"])).items[0].issues).toEqual([]); expect(await f.run(base)).not.toContain("Domain:");
  }
}, 60_000);

test("an entry that got a link to another note after it was selected is refused", async () => {
  const f = await rig(), a = f.ids[0]!, base = ["--select", a, ...GOOD, "--json"];
  for (const preview of [{ linked: "notes/other.md" }, { action: "link", path: "notes/old.md", text: undefined, alreadyLinked: false, linked: "notes/other.md" }]) {
    f.configure({ previews: { [a]: preview } }); const plan = JSON.parse(await f.run(base));
    expect(plan.planId).toBeNull(); expect(plan.items[0]).toMatchObject({ state: "refused", issues: [{ code: "amem", message: expect.stringContaining("already linked to notes/other.md") }] });
  }
}, 30_000);

test("AC3: wrong arguments are refused before any candidate is read, and an unknown prefix before vmem is started", async () => {
  const f = await rig(), [a, b] = f.ids as [string, string], vmemless = { ...f.env, PATH: "/usr/bin:/bin" };
  const run = (args: string[], env: Record<string, string>) => runCli(["vault-promote", ...args], { cwd: f.cwd, env, stdinTTY: false, now: () => NOON });
  const wrong: [string[], RegExp][] = [[["--select", "export-tool"], /note IDs or unique prefixes.*--project/], [["--select", " , "], /one or more note IDs/], [["--select", `${a},nope`], /note IDs/], [["--select", a, "--domain=-x"], /--domain/], [["--select", a, "--topics", ","], /--topics/],
    [["--select", a, "--log-project", "Bad Name"], /--log-project/], [["--select", a, "--item", "nope"], /--item takes/], [["--select", a, "--item", `${a}:title=x`], /--item keys/], [["--select", a, "--item", `${a}:stem=x`, "--item", `${a}:stem=y`], /twice/],
    [["--select", a, "--item", `${a}:stem=x`, "--item", `${a}:action=link:y`], /action=link/]];
  const sessions = [vmemless, { ...vmemless, CODEX_THREAD_ID: "fixture" }];
  // With its folder closed, a store read fails with another error, so these refusals prove that none was tried.
  const shards = dirname(shardDir(f.base, f.project)); f.store.close(); chmodSync(shards, 0o000);
  try {
    for (const env of sessions) {
      for (const [args, message] of wrong) await expect(run(args, env)).rejects.toMatchObject({ exitCode: 2, message: expect.stringMatching(message) });
      const read = await run(["--select", "123456"], env).catch(error => error as Error & { exitCode?: number });
      expect(read).toBeInstanceOf(Error); expect((read as { exitCode?: number }).exitCode).not.toBe(2);
    }
  } finally { chmodSync(shards, 0o700); }
  for (const env of sessions) {
    await expect(run(["--select", "123456"], env)).rejects.toMatchObject({ exitCode: 2, message: expect.stringMatching(/No listed candidate/) });
    await expect(run(["--select", a, "--item", `${b}:stem=x`], env)).rejects.toMatchObject({ exitCode: 2, message: expect.stringMatching(/given in --select/) });
    // Two prefixes of one note: the text alone does not show that the key is given twice.
    await expect(run(["--select", a, "--item", `${a}:stem=x`, "--item", `${a.slice(0, 10)}:stem=y`], env)).rejects.toMatchObject({ exitCode: 2, message: expect.stringMatching(/twice/) });
    await expect(run(["--select", `${a},${a.slice(0, 10)}`, ...GOOD], env)).rejects.toMatchObject({ exitCode: 1, message: expect.stringMatching(/nstall/) });
  }
  expect(f.plans()).toEqual([]);
}, 60_000);

test("a missing value names each note by a prefix that is unique in the listing", async () => {
  const f = await rig(), { openVmem } = await import("../src/memory/vmem-client.ts"), { vaultPlanText } = await import("../src/memory/vault-promote-text.ts");
  const view = f.store.vaultEntries(f.project)[0]!.view, twins = ["0", "1"].map(end => ({ ...view, id: "abcdef12" + end.repeat(24) }));
  const plan = buildVaultPlan(f.base, { select: twins.map(row => row.id).join(","), vault: "example", domain: "research", topics: "pipelines", logProject: "-", items: [`${twins[1]!.id}:domain=nope`] }, twins, openVmem(f.base, { env: f.env }), { now: () => NOON, remaining: () => 60_000 });
  expect(plan.problems).toMatchObject([{ value: "--domain", items: [twins[1]!.id], prefixes: ["abcdef121"] }]); expect(vaultPlanText(plan)).toContain("abcdef121");
}, 30_000);

test("the suggested preview command keeps the project that was listed", async () => {
  const f = await rig(), text = async (args: string[]) => (await f.run(args)).replace(/\s+/g, " ");
  expect(await text([])).toContain("amem vault-promote --select <id>,<id>");
  const named = await text(["--project", f.project]); expect(named).toContain(`amem vault-promote --project ${f.project} --select`);
  const all = await text(["--all-projects"]); expect(all).toContain("amem vault-promote --project <key> --select"); expect(all).toContain("One preview takes notes of one project");
}, 30_000);

test("a report too large for a marked session says so and names the way out, and content is still screened first", async () => {
  const texts = Array.from({ length: 6 }, (_, i) => `Durable lesson number ${i} about exports.`), f = await rig({}, texts), topics = Array.from({ length: 20 }, (_, i) => `${"long-topic-name-".repeat(11)}${i}`);
  f.configure({ topics }); const args = ["--select", f.ids.join(","), "--vault", "example", "--domain", "research", "--topics", topics.join(","), "--log-project", "-"];
  for (const extra of [[], ["--json"]]) await expect(f.run([...args, ...extra], true)).rejects.toThrow(/too large to show in an agent-marked session. No plan was saved. Select fewer notes/);
  expect(f.plans()).toEqual([]);
  expect(JSON.parse(await f.run(["--select", f.ids[0]!, ...args.slice(2), "--json"], true)).state).toBe("ready"); expect(await f.run(args)).toContain("preview ready");
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["long-topic-name"] }), { mode: 0o600 }); await expect(f.run([...args, "--json"], true)).rejects.toThrow(/policy_withheld/);
}, 60_000);

test("AC7: every pair of create, link and already linked items conflicts exactly when a pending one shares the path, or two new notes share a title", async () => {
  const f = await rig(), [a, b] = f.ids as [string, string], kinds = ["create", "link", "already-linked"] as const, wrong: unknown[] = [];
  type Kind = typeof kinds[number];
  const preview = (kind: Kind, path: string, title: string) => kind === "create" ? { path, text: `---\ntitle: x\n---\n# ${title}\n` }
    : { action: "link", path, text: undefined, alreadyLinked: kind === "already-linked", linked: kind === "already-linked" ? path : null };
  const item = (id: string, kind: Kind, path: string) => kind === "link" ? ["--item", `${id}:action=link:${path.slice(6, -3)}`] : [];
  for (const left of kinds) for (const right of kinds) for (const [name, second, title] of [["same path", "notes/one.md", "Two"], ["same path, other case", "notes/One.md", "Two"], ["other path", "notes/two.md", "Two"], ["other path, same title", "notes/two.md", "ONE"]] as const) {
    f.configure({ previews: { [a]: preview(left, "notes/one.md", "One"), [b]: preview(right, second, title) } });
    const plan = JSON.parse(await f.run(["--select", `${a},${b}`, ...GOOD, ...item(a, left, "notes/one.md"), ...item(b, right, second), "--json"]));
    const clash = name.startsWith("same path") || name.endsWith("same title") && left === "create" && right === "create";
    const expected = ([[left, b], [right, a]] as const).map(([kind, other]) => kind === "already-linked" ? ["already-linked", []] : clash ? ["needs-choice", [other]] : ["ready", []]);
    const actual = plan.items.map((row: { state: string; conflictsWith: string[] }) => [row.state, row.conflictsWith]), saved = expected.every(([state]) => state !== "needs-choice");
    if (JSON.stringify(actual) !== JSON.stringify(expected) || (plan.planId !== null) !== saved) wrong.push({ left, right, name, actual, planId: plan.planId });
  }
  expect(wrong).toEqual([]);
}, 120_000);
