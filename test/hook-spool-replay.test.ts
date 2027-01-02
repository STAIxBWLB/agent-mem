import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hookFixture } from "./fakes/hooks-fixture.ts";
import { briefCacheFile, readBriefCache } from "../src/brief-cache.ts";
import { buildCaptureBriefCache } from "../src/brief-capture.ts";
import { stageHookCapture, stageTranscriptCapture } from "../src/hook-spool.ts";
import { applyHookSpoolReplay, claimFor, parseReplayPlan, planHookSpoolReplay, type HookSpoolReplayPlan } from "../src/hook-spool-replay.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { appendLifecycle } from "../src/memory/lifecycle.ts";
import { createHash } from "node:crypto";
import { runCli } from "../src/cli.ts";

// #217 PR2: fixture homes only. These tests never read or write a live or parked spool.
const clean: (() => void)[] = [];
const oldHome = process.env.HOME;
afterEach(() => { process.env.HOME = oldHome; for (const close of clean.splice(0)) close(); });
function fixture() {
  const f = hookFixture(); clean.push(f.close); process.env.HOME = f.env.HOME;
  const spool = join(f.base, "hook-spool");
  const pending = () => existsSync(spool) ? readdirSync(spool).filter(name => name.startsWith("hook-")).sort() : [];
  const rows = () => { const store = new CaptureStore({ memoryDir: f.base, project: f.project }); try { return store.rows({ project: f.project }); } finally { store.close(); } };
  const stage = async (text: string) => (await stageHookCapture("PostToolUse", { session_id: "s", tool_name: "Read", tool_response: text }, { cwd: f.cwd, base: f.base }))!;
  return { ...f, spool, pending, rows, stage };
}
const tree = (dir: string): string[] => existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).sort() : [];

test("preview is read-only and body-free: it creates no file, directory or index and shows no excerpt", async () => {
  const f = fixture(); await f.seed();
  await f.stage("secret-free but private body text 217");
  const before = tree(f.base), modes = readdirSync(f.base).map(name => name);
  const plan = await planHookSpoolReplay({ base: f.base });
  expect(tree(f.base)).toEqual(before);
  expect(readdirSync(f.base)).toEqual(modes);
  expect(JSON.stringify(plan)).not.toContain("private body text 217");
  expect(plan.counts.replayable).toBe(1);
  expect(plan.records[0]).toMatchObject({ class: "replayable", cwd: f.cwd, project: f.project });
});

test("apply replays a replayable record exactly once, then retires its exact claim", async () => {
  const f = fixture(); await f.seed();
  await f.stage("replay me once");
  const plan = await planHookSpoolReplay({ base: f.base });
  const receipt = await applyHookSpoolReplay({ base: f.base, plan });
  expect(receipt).toMatchObject({ applied: 1, retired: 1, retained: 0 });
  expect(f.rows().filter(row => row.excerpt.includes("replay me once"))).toHaveLength(1);
  expect(f.pending()).toEqual([]);
  // The same plan again appends nothing (the record is absent, I2); a fresh preview finds nothing either.
  expect(await applyHookSpoolReplay({ base: f.base, plan })).toMatchObject({ applied: 0, retired: 0, absent: 1 });
  expect(f.rows().filter(row => row.excerpt.includes("replay me once"))).toHaveLength(1);
  expect((await planHookSpoolReplay({ base: f.base })).records).toEqual([]);
});

test("crash after the append but before the claim retires: rerunning the same plan appends nothing twice", async () => {
  const f = fixture(); await f.seed();
  const staged = await f.stage("crash between append and ack");
  const plan = await planHookSpoolReplay({ base: f.base });
  // Crash point: the capture append completed but the exact claim was not retired. Reproduce it: append the record with
  // the receipt the replay uses, and leave it under the plan's own deterministic claim name (a rename keeps the inode).
  const raw = readFileSync(join(f.spool, staged.name)), c = JSON.parse(raw.toString("utf8")).capture;
  const store = new CaptureStore({ memoryDir: f.base, project: f.project });
  try {
    store.append({ project: f.project, agent: c.agent, event: c.event, at: c.at, paths: c.paths, ...(c.tool === null ? {} : { tool: c.tool }),
      ...(c.status === null ? {} : { status: c.status }), excerpt: c.excerpt, ...(c.session === undefined ? {} : { session: c.session }) },
      { receipt: createHash("sha256").update(raw).digest("hex") });
  } finally { store.close(); }
  renameSync(join(f.spool, staged.name), join(f.spool, `${staged.name}.draining-${claimFor(plan.digest, staged.name)}`));
  const receipt = await applyHookSpoolReplay({ base: f.base, plan });
  expect(receipt).toMatchObject({ applied: 1, retired: 1 });
  expect(f.rows().filter(row => row.excerpt.includes("crash between append"))).toHaveLength(1);
  expect(f.pending()).toEqual([]);
});

for (const change of ["excerpt", "paths", "PII", "deny"]) test(`#1162 Stop replay keeps the first commit after changing ${change}`, async () => {
  const f = await checkouts();
  const text = "long fixture response ".repeat(20);
  const paths = ["src/a.ts", "src/b.ts"];
  const staged = (await stageHookCapture("Stop", { last_assistant_message: text, session_id: "fixture", agent_id: "child",
    tool_input: { paths } }, { cwd: f.roomy, base: f.base }))!;
  const plan = await planHookSpoolReplay({ base: f.base });
  const project = plan.records[0]!.project!;
  const append = CaptureStore.prototype.append;
  const spy = spyOn(CaptureStore.prototype, "append").mockImplementationOnce(function (this: CaptureStore, ...args: Parameters<typeof append>) {
    append.apply(this, args);
    throw new Error("after commit before ack");
  });
  try { await expect(applyHookSpoolReplay({ base: f.base, plan })).rejects.toThrow("after commit before ack"); }
  finally { spy.mockRestore(); }
  const rows = () => {
    const store = new CaptureStore({ memoryDir: f.base, project });
    try { return store.rows({ project }); } finally { store.close(); }
  };
  const first = rows();
  expect(first.map(row => row.excerpt)).toEqual([text]);
  expect(first[0]!.paths).toEqual(paths);
  if (change === "PII" || change === "deny") {
    // Policy revisions invalidate a manual plan. Exercise the store boundary with the
    // same pending publication, and verify the old plan still cannot retire it.
    const policy = change === "PII" ? { piiPatterns: ["fixture response"] } : { denyPaths: ["src/a.ts"] };
    writeFileSync(join(f.base, "amem.config.json"), JSON.stringify(policy));
    await expect(applyHookSpoolReplay({ base: f.base, plan })).rejects.toThrow("since the preview");
    const raw = readFileSync(join(f.spool, f.pending()[0]!));
    const input = { ...JSON.parse(raw.toString()).capture, project };
    const store = new CaptureStore({ memoryDir: f.base, project, cwd: f.roomy });
    try {
      expect(store.append(input, { receipt: staged.receipt })).toEqual({ id: first[0]!.id, already: true });
      expect(store.rows({ project })).toEqual(first);
      store.append(input);
      expect(store.rows({ project })[1]).toMatchObject(change === "PII" ? { excerpt: "[secret-screened]" } : { paths: ["src/b.ts"] });
    } finally { store.close(); }
    return;
  }
  f.limit(f.roomy, change === "excerpt" ? { "capture.max_excerpt": 8 } : { "capture.max_paths": 1 });
  expect(await applyHookSpoolReplay({ base: f.base, plan })).toMatchObject({ applied: 1, retired: 1 });
  expect(rows()).toEqual(first);
});

test("a claim held by another plan is reported and left alone", async () => {
  const f = fixture(); await f.seed();
  const staged = await f.stage("held by another plan");
  renameSync(join(f.spool, staged.name), join(f.spool, `${staged.name}.draining-${"a".repeat(24)}`));
  const plan = await planHookSpoolReplay({ base: f.base });
  expect(plan.counts.claimed_elsewhere).toBe(1);
  const receipt = await applyHookSpoolReplay({ base: f.base, plan });
  expect(receipt.applied).toBe(0);
  expect(readdirSync(f.spool).some(name => name.endsWith(".draining-" + "a".repeat(24)))).toBe(true);
});

test("an abandoned cwd is cwd_missing plus attribution_unproven and is never rebound or retired", async () => {
  const f = fixture(); await f.seed();
  const other = join(f.root, "gone-project"); mkdirSync(other);
  await stageHookCapture("PostToolUse", { tool_response: "from a removed checkout" }, { cwd: other, base: f.base });
  rmSync(other, { recursive: true });
  const plan = await planHookSpoolReplay({ base: f.base });
  const record = plan.records.find(r => r.cwd.endsWith("gone-project"))!;
  expect(record).toMatchObject({ class: "cwd_missing", project: null, reasons: ["cwd_missing"] });
  expect(record.confirmable).toBeUndefined();
  expect((await applyHookSpoolReplay({ base: f.base, plan })).applied).toBe(0);
  expect((await applyHookSpoolReplay({ base: f.base, plan, confirmUnverifiable: true })).applied).toBe(0);   // never, even with the flag
  expect(f.pending()).toHaveLength(1);
});

/** A reboot-like previous-boot record: its device-bound scope matches neither this boot's scope nor its current legacy scope. */
async function previousBoot(f: ReturnType<typeof fixture>, text: string, cwd = f.cwd) {
  const staged = (await stageHookCapture("PostToolUse", { session_id: "s", tool_name: "Read", tool_response: text }, { cwd, base: f.base }))!;
  const file = join(f.spool, staged.name), value = JSON.parse(readFileSync(file, "utf8"));
  value.scope = "e".repeat(64); writeFileSync(file, JSON.stringify(value));
  const renamed = staged.name.replace(/-[a-f0-9]{64}-([a-f0-9]{32})\.json$/, `-${"e".repeat(64)}-$1.json`);
  renameSync(file, join(f.spool, renamed));
  return renamed;
}

test("decision A: a previous-boot record is physical_identity_unverifiable only, skipped without the flag, replayed with it", async () => {
  const f = fixture(); await f.seed();
  const renamed = await previousBoot(f, "previous boot record");
  const plan = await planHookSpoolReplay({ base: f.base });
  expect(plan.records[0]).toMatchObject({ class: "physical_identity_unverifiable", reasons: ["physical_identity_unverifiable"], confirmable: true, cwd: f.cwd, project: f.project });
  expect(plan.needsConfirmation).toEqual([{ cwd: f.cwd, project: f.project, count: 1 }]);
  const without = await applyHookSpoolReplay({ base: f.base, plan });
  expect(without.applied).toBe(0);
  expect(without.outcomes[0]!.reason).toContain("--confirm-unverifiable");
  expect(f.pending()).toEqual([renamed]);
  const confirmed = await applyHookSpoolReplay({ base: f.base, plan, confirmUnverifiable: true });
  expect(confirmed).toMatchObject({ applied: 1, retired: 1 });
  expect(f.rows().filter(row => row.excerpt.includes("previous boot record"))).toHaveLength(1);
  expect(f.pending()).toEqual([]);
});

test("decision A: a changed project, policy or alias between preview and confirmed apply refuses with no effect", async () => {
  for (const change of ["policy", "alias", "project"] as const) {
    const f = fixture(); await f.seed();
    await previousBoot(f, `confirm ${change}`);
    const plan = await planHookSpoolReplay({ base: f.base });
    expect(plan.needsConfirmation, change).toHaveLength(1);
    if (change === "policy") writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ denyPaths: ["unrelated/**"] }));
    if (change === "alias") appendFileSync(join(f.base, "aliases.jsonl"), JSON.stringify({ schema: "agent-mem.alias/v1", op: "alias", alias: f.project, key: "example.test/elsewhere", actor: "person", machine: "fixture", at: new Date().toISOString() }) + "\n");
    if (change === "project") Bun.spawnSync(["git", "-C", f.cwd, "remote", "add", "origin", "https://example.test/changed/repo.git"], { env: f.env });
    await expect(applyHookSpoolReplay({ base: f.base, plan, confirmUnverifiable: true }), change).rejects.toThrow(/preview/);
    expect(f.rows().filter(row => row.excerpt.includes(`confirm ${change}`)), change).toHaveLength(0);
  }
});

test("decision A: an inactive project or a policy-refused unverifiable record is never applied, even with the flag", async () => {
  for (const kind of ["inactive", "policy"] as const) {
    const f = fixture(); await f.seed();
    await previousBoot(f, kind === "policy" ? "holds marker-217-pii" : "inactive record");
    if (kind === "policy") writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["marker-217-pii"] }));
    if (kind === "inactive") appendLifecycle(f.base, { op: "archive", key: f.project, actor: "person", machine: "fixture" });
    const plan = await planHookSpoolReplay({ base: f.base });
    expect(plan.records[0]!.reasons, kind).toEqual(["physical_identity_unverifiable", kind === "policy" ? "policy_refused" : "project_inactive"]);
    expect(plan.records[0]!.confirmable, kind).toBeUndefined();
    expect(plan.needsConfirmation, kind).toEqual([]);
    expect((await applyHookSpoolReplay({ base: f.base, plan, confirmUnverifiable: true })).applied, kind).toBe(0);
  }
});

test("decision A: attribution_unproven (no strict project) is never applied, even with the flag", async () => {
  const f = fixture(); await f.seed();
  const plain = join(f.root, "no-git-here"); mkdirSync(plain);
  await previousBoot(f, "unattributable record", plain);
  // A strict-identity failure: an unreadable .git marker that physicalGit sees but Git cannot use.
  writeFileSync(join(plain, ".git"), "gitdir: /nonexistent/elsewhere");
  const plan = await planHookSpoolReplay({ base: f.base });
  const record = plan.records.find(r => r.cwd === plain)!;
  expect(record.reasons).toEqual(["physical_identity_unverifiable", "attribution_unproven"]);
  expect(record.confirmable).toBeUndefined();
  expect((await applyHookSpoolReplay({ base: f.base, plan, confirmUnverifiable: true })).applied).toBe(0);
});

test("an unknown or newer schema stays pending and untouched (#199)", async () => {
  const f = fixture(); await f.seed();
  const staged = await f.stage("future schema");
  const file = join(f.spool, staged.name), value = JSON.parse(readFileSync(file, "utf8"));
  value.format = 9; writeFileSync(file, JSON.stringify(value));
  const before = readFileSync(file, "utf8");
  const plan = await planHookSpoolReplay({ base: f.base });
  expect(plan.records[0]!.class).toBe("unknown_schema");
  await applyHookSpoolReplay({ base: f.base, plan });
  expect(readFileSync(file, "utf8")).toBe(before);
});

test("a policy refusal on the record's own cwd is policy_refused and not applied", async () => {
  const f = fixture(); await f.seed();
  await f.stage("contains marker-217-pii");
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["marker-217-pii"] }));
  const plan = await planHookSpoolReplay({ base: f.base });
  expect(plan.records[0]!.class).toBe("policy_refused");
  expect((await applyHookSpoolReplay({ base: f.base, plan })).applied).toBe(0);
  expect(f.rows().some(row => row.excerpt.includes("marker-217-pii"))).toBe(false);
});

test("an archived project is project_inactive and takes no replay", async () => {
  const f = fixture(); await f.seed();
  await f.stage("archived project body");
  appendLifecycle(f.base, { op: "archive", key: f.project, actor: "person", machine: "fixture" });
  const plan = await planHookSpoolReplay({ base: f.base });
  expect(plan.records[0]!.class).toBe("project_inactive");
});

test("apply refuses with no effect when the bytes, the policy, the source directory or the plan file changed", async () => {
  for (const change of ["bytes", "policy", "source", "edited"] as const) {
    const f = fixture(); await f.seed();
    const staged = await f.stage(`binding ${change}`);
    let plan: HookSpoolReplayPlan = await planHookSpoolReplay({ base: f.base });
    if (change === "bytes") { const file = join(f.spool, staged.name), v = JSON.parse(readFileSync(file, "utf8")); v.capture.excerpt += "!"; writeFileSync(file, JSON.stringify(v)); }
    if (change === "policy") writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ denyPaths: ["unrelated/**"] }));
    if (change === "source") { renameSync(f.spool, f.spool + ".old"); mkdirSync(f.spool, { mode: 0o700 }); renameSync(join(f.spool + ".old", staged.name), join(f.spool, staged.name)); }
    if (change === "edited") plan = { ...plan, records: plan.records.map(r => ({ ...r, project: "someone/else" })) };
    await expect(applyHookSpoolReplay({ base: f.base, plan }), change).rejects.toThrow(/preview|edited/);
    expect(f.rows().filter(row => row.excerpt.includes(`binding ${change}`)), change).toHaveLength(0);
  }
});

test("an explicit parked source is read in place; its private mode is required", async () => {
  const f = fixture(); await f.seed();
  const staged = await f.stage("parked record");
  const parked = join(f.root, "hook-spool-orphans-fixture"); mkdirSync(parked, { mode: 0o700 });
  renameSync(join(f.spool, staged.name), join(parked, staged.name));
  const plan = await planHookSpoolReplay({ base: f.base, source: parked });
  expect(plan.records[0]).toMatchObject({ tier: "source", class: "replayable" });
  expect((await applyHookSpoolReplay({ base: f.base, plan })).applied).toBe(1);
  expect(readdirSync(parked)).toEqual([]);
  chmodSync(parked, 0o755);
  await expect(planHookSpoolReplay({ base: f.base, source: parked })).rejects.toThrow("not a private directory");
});

test("one CaptureStore at a time across projects", async () => {
  const f = fixture(); await f.seed();
  const other = join(f.root, "second"); mkdirSync(other);
  Bun.spawnSync(["git", "init", "--quiet", other], { env: f.env });
  await f.stage("project one");
  await stageHookCapture("PostToolUse", { tool_response: "project two" }, { cwd: other, base: f.base });
  const plan = await planHookSpoolReplay({ base: f.base });
  expect(plan.counts.replayable).toBe(2);
  let open = 0, peak = 0;
  const realClose = CaptureStore.prototype.close, realAppend = CaptureStore.prototype.append, seen = new Set<CaptureStore>();
  const appendSpy = spyOn(CaptureStore.prototype, "append").mockImplementation(function (this: CaptureStore, ...args: Parameters<typeof realAppend>) {
    if (!seen.has(this)) { seen.add(this); open++; peak = Math.max(peak, open); }
    return realAppend.apply(this, args);
  });
  const closeSpy = spyOn(CaptureStore.prototype, "close").mockImplementation(function (this: CaptureStore) { if (seen.delete(this)) open--; return realClose.call(this); });
  try { expect((await applyHookSpoolReplay({ base: f.base, plan })).applied).toBe(2); }
  finally { appendSpy.mockRestore(); closeSpy.mockRestore(); }
  expect(peak).toBe(1);
  expect(open).toBe(0);
});

/** Two checkouts of one repository, so of one project, each with its own limits file. */
async function checkouts() {
  const f = fixture(); await f.seed();
  const made = ["roomy", "tight"].map(name => {
    const cwd = join(f.root, name); mkdirSync(join(cwd, ".amem"), { recursive: true });
    Bun.spawnSync(["git", "init", "--quiet", cwd], { env: f.env }); Bun.spawnSync(["git", "-C", cwd, "remote", "add", "origin", "https://example.test/two/checkouts.git"], { env: f.env });
    return cwd;
  });
  const excerpt = "amem: fix | src/example.ts#read | stale value -> refresh before reading";
  const record = async (cwd: string) => { expect(await stageTranscriptCapture({ agent: "claude", event: "Record", at: new Date().toISOString(), paths: ["src/example.ts#read"], excerpt }, { cwd, base: f.base })).toBeDefined(); };
  return { ...f, roomy: made[0]!, tight: made[1]!, record, limit: (cwd: string, value: unknown) => writeFileSync(join(cwd, ".amem", "settings.json"), JSON.stringify(value)) };
}

for (const order of [["tight", "roomy"], ["roomy", "tight"]] as const) test(`#1129 replay gives each checkout of one project its own limits: ${order.join(" then ")}`, async () => {
  const f = await checkouts();
  for (const name of order) {
    if (name === "roomy") await f.record(f.roomy); else await stageHookCapture("Stop", { session_id: "s", last_assistant_message: "tight checkout text" }, { cwd: f.tight, base: f.base });
    await Bun.sleep(5); // replay runs oldest first
  }
  f.limit(f.tight, { "capture.max_excerpt": 5 });
  const plan = await planHookSpoolReplay({ base: f.base }), project = plan.records[0]!.project!;
  expect(plan.records.map(row => row.project)).toEqual([project, project]);
  expect(await applyHookSpoolReplay({ base: f.base, plan })).toMatchObject({ applied: 2, retired: 2 });
  const store = new CaptureStore({ memoryDir: f.base, project });
  try { expect(Object.fromEntries(store.rows({ project }).map(row => [row.event, row.excerpt]))).toEqual({ Record: "amem: fix | src/example.ts#read | stale value -> refresh before reading", Stop: "tight" }); } finally { store.close(); }
});

test("#1129 CLI replay refuses an invalid repository settings file before it claims any record", async () => {
  const f = await checkouts(); await f.record(f.roomy); await Bun.sleep(5); await f.record(f.tight);
  f.limit(f.tight, { "capture.max_excerpt": 0 });
  const file = join(f.root, "plan.json"), before = f.pending(), saved = process.env.AMEM_HOME; process.env.AMEM_HOME = f.base;
  try {
    writeFileSync(file, await runCli(["spool", "replay", "--json"], { env: f.env, cwd: f.cwd }) as string);
    await expect(runCli(["spool", "replay", "--apply", "--plan", file], { env: f.env, cwd: f.cwd })).rejects.toThrow("settings.json");
    expect(f.pending()).toEqual(before);
  } finally { if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; }
});

test("CLI refuses bad invocations before any home or store access, for person and agent alike", async () => {
  const f = fixture();
  const home = join(f.root, "untouched-home");
  for (const env of [{ AMEM_HOME: home }, { AMEM_HOME: home, CLAUDECODE: "1" }]) {
    const cases: [string[], RegExp][] = [
      [["spool", "replay", "--source", "relative/dir"], /relative path/],
      [["spool", "replay", "--apply"], /needs --plan/],
      [["spool", "replay", "--plan", "x.json"], /only used with --apply/],
      [["spool", "replay", "--apply", "--plan", "x.json", "--source", "/tmp/x"], /fixed by the saved plan/],
      [["spool", "replay", "--source", "/tmp/a\0b"], /NUL/],
      [["spool", "replay", "--confirm-unverifiable"], /only applies with --apply/],
      [["spool", "other"], /unknown command spool other/],   // the pure parser refuses it first
    ];
    for (const [argv, message] of cases) await expect(runCli(argv, { env: { ...process.env, ...env }, cwd: f.cwd }), argv.join(" ")).rejects.toThrow(message);
    expect(existsSync(home)).toBe(false);
  }
});

test("a saved plan file round-trips and an edited one is refused", async () => {
  const f = fixture(); await f.seed();
  await f.stage("round trip");
  const plan = await planHookSpoolReplay({ base: f.base });
  expect(parseReplayPlan(JSON.parse(JSON.stringify(plan))).digest).toBe(plan.digest);
  expect(() => parseReplayPlan({ ...plan, counts: { ...plan.counts, replayable: 9 } })).toThrow("edited after the preview");
  expect(() => parseReplayPlan({ schema: "nope" })).toThrow("not an amem spool replay plan");
});

test("I2: a plan that failed on record 2 of 2 resumes: rerunning it applies record 2 exactly once", async () => {
  const f = fixture(); await f.seed();
  await f.stage("resume first"); await Bun.sleep(5); await f.stage("resume second");
  const plan = await planHookSpoolReplay({ base: f.base });
  expect(plan.counts.replayable).toBe(2);
  const realAppend = CaptureStore.prototype.append; let calls = 0;
  const spy = spyOn(CaptureStore.prototype, "append").mockImplementation(function (this: CaptureStore, ...args: Parameters<typeof realAppend>) {
    if (++calls === 2) throw new Error("injected failure on record 2");
    return realAppend.apply(this, args);
  });
  try { await expect(applyHookSpoolReplay({ base: f.base, plan })).rejects.toThrow("injected failure on record 2"); }
  finally { spy.mockRestore(); }
  // Record 1 retired; record 2 sits under this plan's own claim.
  expect(f.pending()).toHaveLength(1);
  expect(f.pending()[0]).toContain(".draining-");
  const receipt = await applyHookSpoolReplay({ base: f.base, plan });
  expect(receipt).toMatchObject({ applied: 1, retired: 1, retained: 0, absent: 1 });
  const rows = f.rows().map(row => row.excerpt);
  expect(rows.filter(text => text.includes("resume first"))).toHaveLength(1);
  expect(rows.filter(text => text.includes("resume second"))).toHaveLength(1);
  expect(receipt.outcomes.find(o => o.outcome === "absent")?.reason).toContain("nothing was appended");
  expect(rows).toHaveLength(new Set(rows).size);
  expect(f.pending()).toEqual([]);
});

test("I2: a resumed plan still refuses when a present record changed", async () => {
  const f = fixture(); await f.seed();
  const one = await f.stage("stale first"); await Bun.sleep(5); const two = await f.stage("stale second");
  const plan = await planHookSpoolReplay({ base: f.base });
  rmSync(join(f.spool, one.name));
  appendFileSync(join(f.spool, two.name), " ");
  await expect(applyHookSpoolReplay({ base: f.base, plan })).rejects.toThrow("changed since the preview");
  expect(f.rows().filter(row => row.excerpt.includes("stale second"))).toHaveLength(0);
});

test("I3: more records than the open-file limit preview completely or fail loudly, never silently short", async () => {
  const f = fixture(); await f.seed();
  // The hook path admits 64 active records per cwd, so park in batches (like the real orphan directory) to reach 100.
  const parked = join(f.root, "hook-spool-orphans-fd"); mkdirSync(parked, { mode: 0o700 });
  for (let i = 0; i < 100; i++) { const staged = await f.stage(`fd pressure ${i}`); renameSync(join(f.spool, staged.name), join(parked, staged.name)); }
  expect(readdirSync(parked)).toHaveLength(100);
  const script = join(f.root, "preview-fd.ts");
  writeFileSync(script, `import { planHookSpoolReplay } from ${JSON.stringify(join(import.meta.dir, "../src/hook-spool-replay.ts"))};
try { const plan = await planHookSpoolReplay({ base: ${JSON.stringify(f.base)}, source: ${JSON.stringify(parked)} }); console.log(JSON.stringify({ records: plan.records.length, counts: plan.counts })); }
catch (error) { console.log(JSON.stringify({ code: (error as { code?: string }).code, message: String((error as Error).message) })); }
`);
  const run = Bun.spawnSync(["/bin/sh", "-c", `ulimit -n 64 && exec "${process.execPath}" "${script}"`], { env: f.env, stdout: "pipe", stderr: "pipe", timeout: 30000 });
  const out = run.stdout.toString().trim().split("\n").pop() ?? "";
  expect(out, run.stderr.toString()).not.toBe("");
  const result = JSON.parse(out) as { records?: number; counts?: Record<string, number>; code?: string; message?: string };
  if (result.code !== undefined) {
    expect(result.code).toBe("replay_resource_exhausted");
    expect(result.message).toContain("ulimit -n");
  } else {
    expect(result.records).toBe(100);
    expect(result.counts!.replayable).toBe(100);
  }
});

test("I3: an open failure other than a vanished file fails the preview with its cause and next step", async () => {
  const f = fixture(); await f.seed();
  await f.stage("unreadable");
  const name = f.pending()[0]!;
  chmodSync(join(f.spool, name), 0o000);
  try {
    if (process.getuid?.() === 0) return; // root reads anyway
    await expect(planHookSpoolReplay({ base: f.base })).rejects.toThrow(/EACCES.*ulimit -n|EACCES/);
  } finally { chmodSync(join(f.spool, name), 0o600); }
});

test("#1013 ordinary replay repairs publication interrupted between the two cache files", async () => {
  const f = fixture(); await f.seed();
  const store = new CaptureStore({ memoryDir: f.base, project: f.project });
  const binding = { directory: store.dir, project: f.project, section: "capture" as const };
  const shared = briefCacheFile(binding), blocked = shared + ".tmp", target = join(f.base, "unrelated");
  try {
    store.append({ project: f.project, agent: "claude", event: "Recap", excerpt: "durable summary" });
    mkdirSync(shared); // Force the second rename to fail after the selected file was published.
    expect(() => buildCaptureBriefCache(store, { ...f, builtThrough: store.briefCommitId })).toThrow();
  } finally { store.close(); }
  rmSync(shared, { recursive: true });
  expect(readBriefCache(binding, 2)?.rows).toHaveLength(1);
  expect(readBriefCache(binding)).toBeUndefined();
  writeFileSync(target, "keep", { mode: 0o600 });
  symlinkSync(target, blocked);
  await f.stage("ordinary follow-up");
  const plan = await planHookSpoolReplay({ base: f.base });
  expect(await applyHookSpoolReplay({ base: f.base, plan })).toMatchObject({ applied: 1, retired: 1 });
  expect(readFileSync(blocked, "utf8")).toBe("keep");
  expect(readBriefCache(binding)?.rows).toEqual(readBriefCache(binding, 2)!.rows.map(({ fallback: _fallback, ...row }) => row));   // #1121: the fallback is selection-2 only
  expect(f.rows().filter(row => row.event === "Recap")).toHaveLength(1);
});

for (const blocked of [true, false]) test(`#1013 optional repair retires a tool row when the destination is blocked before probing: ${blocked}`, async () => {
  const f = fixture(); await f.seed();
  const store = new CaptureStore({ memoryDir: f.base, project: f.project });
  const binding = { directory: store.dir, project: f.project, section: "capture" as const };
  try { store.append({ project: f.project, agent: "claude", event: "Recap", excerpt: "needs recovery" }); }
  finally { store.close(); }
  // A known directory should skip the snapshot. A directory appearing mid-repair can still block rename.
  const destination = briefCacheFile(binding, 2);
  if (blocked) mkdirSync(destination);
  await f.stage("tool row before repair");
  const plan = await planHookSpoolReplay({ base: f.base });
  const read = CaptureStore.prototype.readBriefSummaries;
  const probe = spyOn(CaptureStore.prototype, "readBriefSummaries").mockImplementationOnce(function (this: CaptureStore, limit) {
    if (!blocked) mkdirSync(destination);
    return read.call(this, limit);
  });
  const snapshot = spyOn(CaptureStore.prototype, "withBriefCaptureSnapshot");
  try {
    expect(await applyHookSpoolReplay({ base: f.base, plan })).toMatchObject({ applied: 1, retired: 1 });
    expect(snapshot).toHaveBeenCalledTimes(blocked ? 0 : 1);
  } finally { snapshot.mockRestore(); probe.mockRestore(); }
  expect(readdirSync(destination)).toEqual([]);
  expect(f.pending()).toEqual([]);
  rmSync(destination, { recursive: true });
  await f.stage("tool row after repair");
  expect(await applyHookSpoolReplay({ base: f.base, plan: await planHookSpoolReplay({ base: f.base }) })).toMatchObject({ applied: 1, retired: 1 });
  expect(readBriefCache(binding, 2)?.rows).toHaveLength(1);
  expect(f.rows().filter(row => row.excerpt.includes("tool row before repair"))).toHaveLength(1);
});

test("#1013 a failed optional source probe does not pin a committed ordinary row", async () => {
  const f = fixture(); await f.seed();
  await f.stage("ordinary tool during a failed probe");
  const plan = await planHookSpoolReplay({ base: f.base });
  const probe = spyOn(CaptureStore.prototype, "readBriefSummaries").mockImplementation(() => { throw new Error("probe unavailable"); });
  try {
    expect(await applyHookSpoolReplay({ base: f.base, plan })).toMatchObject({ applied: 1, retired: 1 });
    expect(probe).toHaveBeenCalledTimes(1);
  } finally { probe.mockRestore(); }
  expect(f.pending()).toEqual([]);
  expect(f.rows().filter(row => row.excerpt.includes("ordinary tool during a failed probe"))).toHaveLength(1);
});

test("#1013 a required refresh still propagates non-temp failures and resumes its exact claim", async () => {
  const f = fixture(); await f.seed();
  await stageTranscriptCapture({ agent: "claude", event: "Recap", at: new Date().toISOString(), excerpt: "required refresh" }, { cwd: f.cwd, base: f.base });
  const plan = await planHookSpoolReplay({ base: f.base });
  const snapshot = spyOn(CaptureStore.prototype, "withBriefCaptureSnapshot").mockImplementation(() => { throw new Error("snapshot unavailable"); });
  try { await expect(applyHookSpoolReplay({ base: f.base, plan })).rejects.toThrow("snapshot unavailable"); }
  finally { snapshot.mockRestore(); }
  expect(f.pending()[0]).toContain(".draining-");
  const committed = f.rows();
  expect(await applyHookSpoolReplay({ base: f.base, plan })).toMatchObject({ applied: 1, retired: 1 });
  expect(f.rows()).toEqual(committed);
  expect(f.pending()).toEqual([]);
});

test("#1013 two blocked temps let ordinary replay retire but keep a new summary claim retryable", async () => {
  const f = fixture(); await f.seed();
  const store = new CaptureStore({ memoryDir: f.base, project: f.project });
  const binding = { directory: store.dir, project: f.project, section: "capture" as const };
  try { store.append({ project: f.project, agent: "claude", event: "Recap", excerpt: "needs recovery" }); }
  finally { store.close(); }
  const selected = briefCacheFile(binding, 2) + ".tmp", shared = briefCacheFile(binding) + ".tmp";
  mkdirSync(selected);
  writeFileSync(shared, "keep");
  chmodSync(shared, 0o644);
  await f.stage("ordinary despite blocked temps");
  const ordinary = await planHookSpoolReplay({ base: f.base });
  const snapshot = spyOn(CaptureStore.prototype, "withBriefCaptureSnapshot");
  try {
    expect(await applyHookSpoolReplay({ base: f.base, plan: ordinary })).toMatchObject({ applied: 1, retired: 1 });
    expect(snapshot).not.toHaveBeenCalled();
  } finally { snapshot.mockRestore(); }
  expect(f.pending()).toEqual([]);
  expect(readBriefCache(binding, 2)).toBeUndefined();
  await stageTranscriptCapture({ agent: "claude", event: "Compact", at: new Date().toISOString(), excerpt: "new summary" }, { cwd: f.cwd, base: f.base });
  const plan = await planHookSpoolReplay({ base: f.base });
  await expect(applyHookSpoolReplay({ base: f.base, plan })).rejects.toThrow(/brief-capture-v2\.json\.tmp.*brief-capture\.json\.tmp.*inspect.*retry/i);
  expect(readFileSync(shared, "utf8")).toBe("keep");
  expect(readdirSync(selected)).toEqual([]);
  const committed = f.rows();
  expect(committed.filter(row => row.event === "Compact")).toHaveLength(1);
  rmSync(selected, { recursive: true });
  expect(await applyHookSpoolReplay({ base: f.base, plan })).toMatchObject({ applied: 1, retired: 1 });
  expect(f.rows()).toEqual(committed);
  expect(readBriefCache(binding)?.rows).toEqual(readBriefCache(binding, 2)!.rows.map(({ fallback: _fallback, ...row }) => row));   // #1121: the fallback is selection-2 only
  expect(readFileSync(shared, "utf8")).toBe("keep");
});

for (const event of ["Recap", "Compact"] as const) test(`spool replay prepares a prebuilt ${event} section`, async () => {
  const f = fixture(); await f.seed();
  const staged = await stageTranscriptCapture({ agent: "claude", event, at: new Date().toISOString(), excerpt: "replayed summary marker", session: "a".repeat(16) }, { cwd: f.cwd, base: f.base });
  expect(staged).toBeDefined();
  const plan = await planHookSpoolReplay({ base: f.base });
  expect(await applyHookSpoolReplay({ base: f.base, plan })).toMatchObject({ applied: 1, retired: 1 });
  const store = new CaptureStore({ memoryDir: f.base, project: f.project });
  try {
    const cache = readBriefCache({ directory: store.dir, project: f.project, section: "capture" });
    expect(cache?.builtThrough).toBeGreaterThan(0);
    expect(JSON.stringify(cache?.rows)).toContain("replayed summary marker");
  } finally { store.close(); }
});

test("#1314 a preview and an apply stop at an alias log that cannot be read", async () => {
  const f = fixture(); await f.seed(); await f.stage("first"); await f.stage("second");
  const log = join(f.base, "aliases.jsonl"), read = fs.readFileSync;
  // A missing directory on the way reads like a vanished record, and a directory like an exhausted resource.
  symlinkSync(join(f.cwd, ".git", "HEAD", "x"), log);
  await expect(planHookSpoolReplay({ base: f.base })).rejects.toThrow("aliases.jsonl in the memory home cannot be read (ENOTDIR)");
  rmSync(log); mkdirSync(log);
  await expect(planHookSpoolReplay({ base: f.base })).rejects.toThrow("aliases.jsonl in the memory home cannot be read (EISDIR)");
  rmSync(log, { recursive: true }); writeFileSync(log, "");
  // An expired Record makes each append read the log for eviction, which survives the failure.
  const past = Date.now() - 120 * 86_400_000;
  const append = CaptureStore.prototype.append, late: number[] = []; let failures = 0;
  for (let reads = 0; reads < 60; reads++) {
    const target = fixture(); await target.seed(); await target.stage("first");
    await stageTranscriptCapture({ agent: "claude", event: "Recap", at: new Date().toISOString(), excerpt: "recap" }, { cwd: target.cwd, base: target.base }); await target.stage("second");
    const earlier = new CaptureStore({ memoryDir: target.base, project: target.project, now: () => past });
    earlier.append({ project: target.project, agent: "claude", event: "Record", excerpt: "amem: decision | - | old", at: new Date(past).toISOString() } as never); earlier.close();
    writeFileSync(join(target.base, "aliases.jsonl"), "");
    const plan = await planHookSpoolReplay({ base: target.base }); expect(plan.counts.replayable).toBe(3);
    // Neither a claim nor a brief may change after the failure, and the call must not end as done.
    const state = () => JSON.stringify([target.pending(), tree(target.base).filter(name => /brief-/.test(name)).map(name => [name, read(join(target.base, name), "utf8")])]);
    let left = reads, failed = false, done = false, before = "";
    const spies = [spyOn(fs, "readFileSync").mockImplementation(((path: string, ...rest: never[]) => {
      if (String(path).endsWith("aliases.jsonl") && left-- === 0) { failed = true; before = state(); throw Object.assign(new Error("EIO: fixture"), { code: "EIO" }); }
      return read(path, ...rest);
    }) as never), spyOn(CaptureStore.prototype, "append").mockImplementation(function (this: CaptureStore, ...args: never[]) { if (failed) late.push(reads); return (append as (...args: never[]) => never).apply(this, args); } as never)];
    try { await applyHookSpoolReplay({ base: target.base, plan }).then(() => { done = true; }, () => {}); } finally { for (const spy of spies) spy.mockRestore(); }
    if (!failed) { expect(done).toBe(true); break; }
    failures++; if (done || state() !== before) late.push(reads);
  }
  expect([late, failures > 3, failures < 60]).toEqual([[], true, true]);
}, 60_000);
