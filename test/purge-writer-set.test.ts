import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { openShardStore } from "../src/memory/store.ts";
import { amemReaderVersion } from "../src/memory/formats.ts";
import * as admission from "../src/memory/reader-lease.ts";
import { withPlacementActivationFences } from "../src/memory/sync-placement-activation-locks.ts";
import { previewPurgeSources } from "../src/memory/sync-placement-capture.ts";
import { readPurgeState, applyPurge, resumePurge, stagePurgeReplay } from "../src/memory/purge-generation.ts";
import { listPlacementWriters } from "../src/memory/sync-placement-writer-listing.ts";
import { activateSyncPlacement } from "../src/memory/sync-placement-activation.ts";
import { activationOwnRoot, placementActivationFixture } from "./fakes/sync-placement-activation.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

function install(root: string, version = amemReaderVersion() ?? "0.60.0"): string {
  mkdirSync(join(root, "src"), { recursive: true, mode: 0o700 });
  mkdirSync(join(root, "bin"), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@staix/agent-mem", version }), { mode: 0o600 });
  writeFileSync(join(root, "src", "index.ts"), "// purge writer fixture\n", { mode: 0o600 });
  writeFileSync(join(root, "bin", "amem.js"), "// purge writer fixture\n", { mode: 0o700 });
  return root;
}

function saveSetupReceipt(home: string, root: string): void {
  const image = (text: string) => ({ mode: 0o600, bytes: Buffer.from(text).toString("base64") });
  const entry = join(root, "bin", "amem.js");
  const native = JSON.stringify({ mcpServers: { amem: { command: "/fixture/bin/bun", args: ["--smol", entry, "mcp"] } } });
  mkdirSync(join(home, "setup"), { mode: 0o700 });
  writeFileSync(join(home, "setup", "qwen.json"), JSON.stringify({ version: 2, target: "qwen", intent: "a".repeat(64), phase: "applied",
    changes: [{ key: "qwen:0", path: "/fixture/native/qwen.json", before: image("{}"), after: image(native), start: image("{}") }] }) + "\n", { mode: 0o600 });
}

async function fixture() {
  const f = await placementActivationFixture();
  cleanup.push(f.close);
  const extra = install(join(f.root, "second writer"));
  await activateSyncPlacement({ ...f.options("apply"), writerRoots: [activationOwnRoot, extra] });
  writeFileSync(join(f.base, "formats.json"), JSON.stringify([{ surface: "home", minReader: amemReaderVersion(), since: "2026-12-14" }]) + "\n", { mode: 0o600 });
  const prior = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.base;
  cleanup.push(() => { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; });
  const saved = join(f.root, "purge-preview.json");
  const cli = (args: string[], env: Record<string, string> = {}) => runCli(["purge", ...args], { cwd: f.cwd, env, stdinTTY: false });
  await cli([f.allowed, "--out", saved]);
  return { f, extra, saved, cli };
}

function assertNoPurgeWrites(home: string, project: string, id: string): void {
  expect(readPurgeState(home)).toBeUndefined();
  expect(readdirSync(home).filter(name => name.startsWith("purge-stage-") || name === "purge-intent.json")).toEqual([]);
  const store = openShardStore({ memoryDir: home, project });
  try { expect(store.get(id)).not.toBeNull(); }
  finally { store.close(); }
}

async function expectWriterRefusal(cli: (args: string[], env?: Record<string, string>) => Promise<string>, saved: string, kind: string, renewal: { dryRun: string; apply: string }): Promise<void> {
  for (const env of [{}, { CLAUDECODE: "1" }] as Record<string, string>[]) {
    let refusal: unknown;
    try { await cli(["--confirm", "--plan", saved], env); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(Error);
    if (env.CLAUDECODE) {
      const message = (refusal as Error).message;
      const markedKind = kind === "setup receipt root not listed" ? "unlisted receipt root" : kind;
      expect(message).toContain(`writer set is ${markedKind}`);
      expect(message).toContain("amem migrate --sync-placement --writers");
      expect(message).toContain("fresh amem purge preview");
      expect(message).not.toContain(renewal.dryRun);
      expect(message).not.toContain(renewal.apply);
    } else {
      expect((refusal as Error).message).toContain(`writer set is ${kind}`);
      expect((refusal as Error).message).toContain(renewal.dryRun);
      expect((refusal as Error).message).toContain(renewal.apply);
      expect((refusal as Error).message).toContain("make a fresh amem purge preview");
      expect((refusal as Error).message).toContain("writerRevision");
    }
  }
}

test("purge pre-intent refusal names removed, changed and unlisted receipt writers without writing an intent", async () => {
  const { f, extra, saved, cli } = await fixture();
  try {
    const renewal = listPlacementWriters(f.base, activationOwnRoot, {}, { measure: false }).renewal!;

    rmSync(extra, { recursive: true });
    const removedRenewal = listPlacementWriters(f.base, activationOwnRoot, {}, { measure: false }).renewal!;
    await expectWriterRefusal(cli, saved, "removed", removedRenewal);
    assertNoPurgeWrites(f.base, f.project, f.allowed);

    install(extra);
    writeFileSync(join(extra, "src", "index.ts"), "// changed after preview\n", { mode: 0o600 });
    await expectWriterRefusal(cli, saved, "changed", renewal);
    assertNoPurgeWrites(f.base, f.project, f.allowed);

    install(extra);
    const receiptRoot = install(join(f.root, "receipt writer"));
    saveSetupReceipt(f.base, receiptRoot);
    const receiptRenewal = listPlacementWriters(f.base, activationOwnRoot, {}, { measure: false }).renewal!;
    await expectWriterRefusal(cli, saved, "setup receipt root not listed", receiptRenewal);
    assertNoPurgeWrites(f.base, f.project, f.allowed);
  } finally { f.close(); }
}, 300_000);

test("after the named writer renewal a fresh purge preview confirms", async () => {
  const { f, extra, cli } = await fixture();
  try {
    writeFileSync(join(extra, "src", "index.ts"), "// changed after preview\n", { mode: 0o600 });
    const roots = [activationOwnRoot, extra];
    await runCli(["migrate", "--sync-placement", "--dry-run", ...roots.flatMap(root => ["--writer-root", root])], { cwd: f.cwd, env: {}, stdinTTY: false });
    await runCli(["migrate", "--sync-placement", "--apply", ...roots.flatMap(root => ["--writer-root", root])], { cwd: f.cwd, env: {}, stdinTTY: false });
    const fresh = join(f.root, "fresh-purge-preview.json");
    await cli([f.allowed, "--out", fresh]);
    const result = JSON.parse(await cli(["--confirm", "--plan", fresh]));
    expect(result.schema).toBe("agent-mem.purge-local-receipt/v1");
    expect(result.removed.map((row: { id: string }) => row.id)).toContain(f.allowed);
    expect(readPurgeState(f.base)).toBeUndefined();
  } finally { f.close(); }
}, 300_000);

test("#1277 a crash or source change at the intent fence cannot install a priced cut", async () => {
  const { f, saved } = await fixture();
  const approved = JSON.parse(readFileSync(saved, "utf8"));
  await withPlacementActivationFences(f.base, previewPurgeSources(f.base).directories, async (_mutation, owner) => {
    const stage = () => stagePurgeReplay(f.base, approved, { generation: "e".repeat(32) }, owner);
    const original = admission.withNoLiveReaderAdmission;
    let crash = true;
    const fence = spyOn(admission, "withNoLiveReaderAdmission").mockImplementation((home, work, options) =>
      original(home, counts => {
        if (crash) throw new Error("interrupted before intent");
        // Change only the stamp. File names, widths and content are identical.
        const machine = join(home, "user", "machine.json");
        writeFileSync(machine, readFileSync(machine));
        return work(counts);
      }, options));
    try {
      expect(stage).toThrow("interrupted before intent");
      expect(readPurgeState(f.base)).toBeUndefined();
      crash = false;
      expect(stage).toThrow("source bindings changed");
      expect(fence).toHaveBeenCalledTimes(2);
      expect(readPurgeState(f.base)).toBeUndefined();
      expect(readdirSync(f.base).some(name => name.startsWith("purge-stage-"))).toBe(false);
    } finally { fence.mockRestore(); }
  });
  await expect(resumePurge(f.base)).rejects.toThrow("Local purge intent");
}, 120_000);

test("an incomplete stage resumes by discarding it, and a post-cut refusal resumes when the exact writer returns", async () => {
  const { f, extra, saved } = await fixture();
  try {
    const plan = JSON.parse(readFileSync(saved, "utf8"));
    await expect(applyPurge(f.base, plan, { checkpoint(point) {
      if (point === "intent") writeFileSync(join(extra, "src", "index.ts"), "// changed after the intent\n", { mode: 0o600 });
    } })).rejects.toThrow(/writer set is changed.*amem purge --resume/);
    expect(readPurgeState(f.base)).toBeDefined();
    expect(readdirSync(f.base).some(name => name.startsWith("purge-stage-"))).toBe(true);
    const stageName = readdirSync(f.base).find(name => name.startsWith("purge-stage-"));
    expect(stageName).toBeDefined();
    const stage = join(f.base, stageName!);
    expect(existsSync(join(stage, "replacement.json"))).toBe(false);
    const discarded = JSON.parse(await runCli(["purge", "--resume"], { cwd: f.cwd, env: {}, stdinTTY: false }));
    expect(discarded).toMatchObject({ discarded: true });
    expect(readPurgeState(f.base)).toBeUndefined();

    install(extra);
    const nextPlan = join(f.root, "post-cut-preview.json");
    await runCli(["purge", f.allowed, "--out", nextPlan], { cwd: f.cwd, env: {}, stdinTTY: false });
    const approved = JSON.parse(readFileSync(nextPlan, "utf8"));
    await expect(applyPurge(f.base, approved, { checkpoint(point) { if (point === "epoch") rmSync(extra, { recursive: true }); } }))
      .rejects.toThrow(/writer set is removed.*amem purge --resume/);
    expect(readPurgeState(f.base)).toBeDefined();
    let markedRefusal: unknown;
    try { await runCli(["purge", "--resume"], { cwd: f.cwd, env: { CLAUDECODE: "1" }, stdinTTY: false }); }
    catch (error) { markedRefusal = error; }
    expect(markedRefusal).toBeInstanceOf(Error);
    expect((markedRefusal as Error).message).toContain("writer set is removed");
    expect((markedRefusal as Error).message).toContain("amem purge --resume");
    expect((markedRefusal as Error).message).not.toContain(extra);
    await expect(runCli(["purge", "--resume"], { cwd: f.cwd, env: {}, stdinTTY: false }))
      .rejects.toThrow(/writer set is removed/);
    install(extra);
    const resumed = await runCli(["purge", "--resume"], { cwd: f.cwd, env: {}, stdinTTY: false });
    expect(JSON.parse(resumed).schema).toBe("agent-mem.purge-local-receipt/v1");
    expect(readPurgeState(f.base)).toBeUndefined();
  } finally { f.close(); }
}, 300_000);
