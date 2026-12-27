import { openShardStore } from "../src/memory/store.ts";
import { syncMemory } from "../src/memory/sync.ts";
import { createInspectionRemote, inspectionFilesystemSnapshot, reachableInspectionRowIds } from "./fakes/sync-placement-inspection.ts";
import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { activationOwnRoot, placementActivationFixture } from "./fakes/sync-placement-activation.ts";
import { activateSyncPlacement } from "../src/memory/sync-placement-activation.ts";
import { renewSyncPlacementWriters } from "../src/memory/sync-placement-writer-renewal.ts";
import { releasePlacementStorageCaches } from "../src/memory/sync-placement-journal-storage.ts";
import { realPath } from "../src/memory/platform.ts";
import { measureSyncPlacementWriters, extractSyncPlacementWriterFailure } from "../src/memory/sync-placement-writers.ts";
import { checkpointOnBound, confirmPlacementCheckpoint, previewPlacementCheckpoint } from "../src/memory/sync-placement-checkpoint-person.ts";
import { listPlacementWriters, placementWriterCommand, placementWritersText, PLACEMENT_WRITERS_NOTE, shellQuote } from "../src/memory/sync-placement-writer-listing.ts";
import { runCli } from "../src/cli.ts";
import { completionScript } from "../src/completion.ts";
import { commandHelp } from "../src/commands-table.ts";

import { activePlacementWriterContext, initialPlacementWriterContext, placementWriterRefusalText, previewActivePlacementWriters, PlacementWriterContextError } from "../src/sync-placement-writer-context.ts";
import * as effectiveWriters from "../src/memory/sync-placement-effective-writers.ts";
import { readEffectiveSyncPlacementWriters } from "../src/memory/sync-placement-effective-writers.ts";
import * as admission from "../src/memory/sync-placement-writer-admission.ts";
import * as writerMeasurement from "../src/memory/sync-placement-writers.ts";
import { resolveSetupPaths } from "../src/setup-paths.ts";
import { readSetupWriterRoots } from "../src/setup-writer-roots.ts";
import * as activationLocks from "../src/memory/sync-placement-activation-locks.ts";
import * as checkpointPerson from "../src/memory/sync-placement-checkpoint-person.ts";
import * as materialize from "../src/memory/sync-placement-materialize.ts";
import { PlacementSyncBoundError } from "../src/memory/sync-placement-bound.ts";
import { resolvePlacementWindow } from "../src/memory/sync-placement-checkpoint-storage.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); releasePlacementStorageCaches(); });
function writer(dir: string, version: string): string {
  mkdirSync(join(dir, "src"), { recursive: true, mode: 0o755 }); mkdirSync(join(dir, "bin"), { mode: 0o755 });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@staix/agent-mem", version }), { mode: 0o644 });
  writeFileSync(join(dir, "src", "index.ts"), "// isolated writer\n", { mode: 0o644 });
  writeFileSync(join(dir, "src", "cli.ts"), "// isolated writer\n", { mode: 0o644 });
  writeFileSync(join(dir, "bin", "amem.js"), "// isolated writer\n", { mode: 0o755 });
  return realPath(dir);
}
function receipt(home: string, entry: string): void {
  const image = (text: string) => ({ mode: 0o600, bytes: Buffer.from(text).toString("base64") });
  const doc = JSON.stringify({ mcpServers: { amem: { command: "/fixture/bin/bun", args: ["--smol", entry, "mcp"] } } });
  mkdirSync(join(home, "setup"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "setup", "qwen.json"), JSON.stringify({ version: 2, target: "qwen", intent: "a".repeat(64), phase: "applied",
    changes: [{ key: "qwen:0", path: "/native/not-opened/qwen/0", before: image("{}"), after: image(doc), start: image("{}") }] }) + "\n", { mode: 0o600 });
}
/** Inventory {own, kept, removed}; removed is deleted; a running install outside the inventory; one qwen setup receipt. */
async function scene() {
  const f = await placementActivationFixture(); cleanup.push(f.close);
  await activateSyncPlacement(f.options("apply"));
  writeFileSync(join(f.base, "formats.json"), JSON.stringify([{ surface: "home", minReader: "0.30.0", since: "2026-11-19" }]) + "\n", { mode: 0o600 });
  const kept = writer(join(f.root, "kept writer"), "0.39.0"), removed = writer(join(f.root, "removed writer"), "0.38.0");
  const three = { writerRoots: [activationOwnRoot, kept, removed], ownRoot: activationOwnRoot };
  expect(await confirmPlacementCheckpoint(f.base, await previewPlacementCheckpoint(f.base, three), three)).toMatchObject({ window: 1, renewed: true });
  rmSync(removed, { recursive: true });
  const running = writer(join(f.root, "running writer"), "0.40.0"), hosted = writer(join(f.root, "host's bundle"), "0.40.0");
  receipt(f.base, join(hosted, "bin", "amem.js"));
  return { f, own: realPath(activationOwnRoot), kept, removed, running, hosted };
}

test("#639 AC1: the listing reports each source with its state, and its command saves a preview that confirms", async () => {
  const { f, own, kept, removed, running, hosted } = await scene();
  const listing = listPlacementWriters(f.base, running);
  expect(listing.schema).toBe("amem.placement-writers/v1");
  expect(listing.inventory).toEqual([own, kept, removed].sort().map(root => root === removed ? { root, version: "0.38.0", state: "removed" }
    : { root, version: root === kept ? "0.39.0" : expect.any(String), state: "present" }));
  expect(listing.running).toEqual({ root: running, version: "0.40.0", inInventory: false });
  expect(listing.receipts).toEqual([{ target: "qwen", root: hosted, state: "present" }]);
  const roots = [own, kept, running, hosted].sort();
  expect(listing.suggestedRoots).toEqual(roots);
  expect(listing.command).toBe(placementWriterCommand(roots));
  expect(listing.command).toContain(`--writer-root ${shellQuote(hosted)}`);
  expect(listing.command).toContain("'\\''");
  expect(listing.command).not.toContain(removed);
  expect(listing.roots?.find(row => row.root === removed)).toMatchObject({ class: "removed", suggested: false, version: "0.38.0" });
  expect(listing.note).toBe(PLACEMENT_WRITERS_NOTE);
  const declared = { writerRoots: listing.suggestedRoots, ownRoot: running };
  const preview = await previewPlacementCheckpoint(f.base, declared);
  expect(await confirmPlacementCheckpoint(f.base, preview, declared)).toMatchObject({ window: 2, renewed: true });
}, 300_000);

test("#864 AC2: a proven removed root stays in the sealed attestation, without spending a revision", async () => {
  const f=await placementActivationFixture();cleanup.push(f.close);
  const own=realPath(activationOwnRoot),kept=writer(join(f.root,"kept writer"),"0.39.0"),removed=writer(join(f.root,"removed writer"),"0.38.0");
  await activateSyncPlacement({...f.options("apply"),writerRoots:[own,kept,removed]});
  const before=readEffectiveSyncPlacementWriters(f.base);
  rmSync(removed,{recursive:true});
  const context=activePlacementWriterContext(f.base,own);
  expect(context.measurement.roots.map(row=>row.root)).toEqual([own,kept].sort());
  expect(context.measurement.writers).toEqual([...before.writers]);
  const preview=previewActivePlacementWriters(f.base,own);
  expect(preview.matches).toBe(true);
  expect(preview.differences.every(row=>row.state==="unchanged")).toBe(true);
  const listing = listPlacementWriters(f.base, own, {}, { measure: false });
  expect(listing.inventoryMatches).toBe(true);
  expect(listing.suggestedRoots).not.toContain(removed);
  expect(listing.roots?.find(row => row.root === removed)).toMatchObject({ class: "removed", suggested: false });
  const after=readEffectiveSyncPlacementWriters(f.base);
  expect(after.revisionSequence).toBe(before.revisionSequence);
  expect(after.writers).toEqual(before.writers);

  writer(removed,"0.38.0");
  expect(context.attest().writers).toEqual([...before.writers]);
  rmSync(removed,{recursive:true});
  writer(removed,"0.40.0");
  expect(()=>context.attest()).toThrow(/writer proof is changed/);
},300_000);

test("#864 AC2: a root that reappears during measurement is not carried as removed", async () => {
  const f=await placementActivationFixture();cleanup.push(f.close);
  const own=realPath(activationOwnRoot),kept=writer(join(f.root,"kept writer"),"0.39.0"),removed=writer(join(f.root,"removed writer"),"0.38.0");
  await activateSyncPlacement({...f.options("apply"),writerRoots:[own,kept,removed]});
  rmSync(removed,{recursive:true});
  const measure=writerMeasurement.measureSyncPlacementWriters;
  const spy=spyOn(writerMeasurement,"measureSyncPlacementWriters").mockImplementation(roots=>{
    const result=measure(roots);
    writer(removed,"0.38.0");
    return result;
  });
  try {
    expect(()=>activePlacementWriterContext(f.base,own)).toThrow(expect.objectContaining({category:"declared writer",causeClass:"changed"}));
  } finally { spy.mockRestore(); }
},300_000);

test("#864 AC2: a running process from a removed copy cannot carry its own root", async () => {
  const f=await placementActivationFixture();cleanup.push(f.close);
  const own=realPath(activationOwnRoot),removed=writer(join(f.root,"running removed writer"),"0.38.0");
  await activateSyncPlacement({...f.options("apply"),writerRoots:[own,removed]});
  rmSync(removed,{recursive:true});
  expect(()=>activePlacementWriterContext(f.base,removed)).toThrow(expect.objectContaining({category:"running CLI",causeClass:"unavailable"}));
},300_000);

test("#864 AC1/AC3: a proved hub release copy runs without changing sealed writers or writer revision", async () => {
  const f=await placementActivationFixture();cleanup.push(f.close);
  const inventory=writer(join(f.root,"inventory writer"),"0.39.0");
  await activateSyncPlacement({...f.options("apply"),ownRoot:activationOwnRoot,writerRoots:[activationOwnRoot,inventory]});
  const before=readEffectiveSyncPlacementWriters(f.base);
  rmSync(inventory,{recursive:true});

  const hub=join(f.root,"agenthub"),hubVersion="0.62.0",amemVersion="0.59.0",digest="c".repeat(64),release=join(hub,"releases",hubVersion);
  const root=writer(join(release,`source-${digest}`,"node_modules","@staix","agent-mem"),amemVersion);
  mkdirSync(join(release,"registry"),{recursive:true,mode:0o700});
  writeFileSync(join(release,"registry","verified.json"),JSON.stringify({digest}),{mode:0o600});
  const prior=process.env.AGENTHUB_HOME,priorAmem=process.env.AMEM_HOME;process.env.AGENTHUB_HOME=hub;process.env.AMEM_HOME=f.base;
  cleanup.push(()=>{if(prior===undefined)delete process.env.AGENTHUB_HOME;else process.env.AGENTHUB_HOME=prior;if(priorAmem===undefined)delete process.env.AMEM_HOME;else process.env.AMEM_HOME=priorAmem;});

  const context=activePlacementWriterContext(f.base,root);
  expect(context.measurement.roots.map(row=>row.root)).toEqual([realPath(activationOwnRoot)]);
  expect(context.measurement.writers).toEqual([...before.writers]);
  expect(context.attest().writers).toEqual([...before.writers]);
  const after=readEffectiveSyncPlacementWriters(f.base);
  expect(after.revisionSequence).toBe(before.revisionSequence);
  expect(after.writers).toEqual(before.writers);

  const releaseListing=listPlacementWriters(f.base,root,{}, {measure:false});
  // The running copy stays in the suggestion (an explicit root list must carry it), yet alone asks for no renewal.
  expect(releaseListing.roots?.find(row=>row.root===root)).toMatchObject({class:"locally-admitted",suggested:true});
  expect(releaseListing.suggestedRoots).toEqual([realPath(activationOwnRoot),root].sort());
  expect(releaseListing.inventoryMatches).toBe(true);
  expect(previewActivePlacementWriters(f.base,root).matches).toBe(true);

  const hostDist=join(release,`source-${digest}`,"node_modules","@staix","agent-hub","dist"),hostScript=join(hostDist,"ahub.js");
  mkdirSync(hostDist,{recursive:true});writeFileSync(hostScript,"// live hub process\n");
  const processTable=`4242 /usr/local/bin/bun ${hostScript} daemon\n`;
  const doctor=JSON.parse(await runCli(["doctor","--json"],{cwd:f.root,env:{AMEM_HOME:f.base,AGENTHUB_HOME:hub,PATH:""},stdinTTY:false,processTable:()=>processTable}));
  expect(doctor.sections.writers).toMatchObject({status:"ok",writers:2});
  expect(doctor.sections.writers.liveOutside).toBeUndefined();
  const dryRun=JSON.parse(await runCli(["migrate","--sync-placement","--dry-run","--json"],{cwd:f.root,env:{AMEM_HOME:f.base,AGENTHUB_HOME:hub,PATH:""},stdinTTY:false,processTable:()=>processTable}));
  expect(dryRun.writers.matches).toBe(true);
  expect(dryRun.applyCommand).toBeUndefined();
  expect(dryRun.writers.roots.map((row: {root:string})=>row.root)).toEqual([realPath(activationOwnRoot)]);

  const unversioned=join(hub,"releases",`source-${"d".repeat(64)}`,"node_modules","@staix","agent-mem");
  const unversionedRoot=writer(unversioned,amemVersion);
  let refusal: unknown;
  try { activePlacementWriterContext(f.base,unversionedRoot); } catch(error) { refusal=error; }
  expect(refusal).toBeInstanceOf(PlacementWriterContextError);
  const listing=listPlacementWriters(f.base,unversionedRoot,{}, {measure:false});
  expect((refusal as Error).message).toContain("(running CLI category)");
  expect((refusal as Error).message).toContain("amem migrate --sync-placement --writers");
  expect((refusal as Error).message).not.toContain(listing.renewal!.dryRun);
  expect((refusal as Error).message).not.toContain(root);
  expect(placementWriterRefusalText(refusal)).toBe((refusal as Error).message);
  expect(readEffectiveSyncPlacementWriters(f.base).revisionSequence).toBe(before.revisionSequence);
},300_000);

test("#639 AC1: a receipt whose install was removed is listed as missing instead of refusing", async () => {
  const { f, hosted, running } = await scene();
  rmSync(hosted, { recursive: true });
  const listing = listPlacementWriters(f.base, running);
  expect(listing.receipts).toEqual([{ target: "qwen", root: hosted, state: "missing" }]);
  expect(listing.suggestedRoots).not.toContain(hosted);
}, 300_000);

test("#639 AC3/AC4: CLI JSON is versioned, marked sessions pass the policy screen, misuse is a usage error, help and completion name it", async () => {
  const { f } = await scene();
  const prior = process.env.AMEM_HOME; process.env.AMEM_HOME = f.base;
  try {
    const plain = JSON.parse(await runCli(["migrate", "--sync-placement", "--writers", "--json"], { cwd: f.root, env: {}, stdinTTY: false, processTable: () => "" }));
    expect(plain.schema).toBe("amem.placement-writers/v1");
    expect(Object.keys(plain)).toEqual(["schema", "inventory", "running", "receipts", "runningHosts", "suggestedRoots", "inventoryMatches", "roots", "limits", "renewal", "command", "note"]);
    const marked = await runCli(["migrate", "--sync-placement", "--writers", "--json"], { cwd: f.root, env: { CODEX_THREAD_ID: "t" }, stdinTTY: false, processTable: () => "" });
    expect(JSON.parse(marked)).toEqual(plain);
    const text = await runCli(["migrate", "--sync-placement", "--writers"], { cwd: f.root, env: { CODEX_THREAD_ID: "t" }, stdinTTY: false, processTable: () => "" });
    expect(text).toContain("roots to declare:"); expect(text).toContain(`if the live window is full: ${plain.command}`); expect(text).toContain(`renew: ${plain.renewal.dryRun}`);
    for (const argv of [["migrate", "--writers"], ["migrate", "--sync-placement", "--writers", "--checkpoint"], ["migrate", "--sync-placement", "--writers", "--apply"]])
      await expect(runCli(argv, { cwd: f.root, env: {}, stdinTTY: false })).rejects.toThrow("usage: amem migrate --sync-placement --writers [--json]");
  } finally { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; }
  const help = commandHelp(["migrate"]);
  expect(help).toContain("--writers");
  for (const line of help.split("\n")) expect(line.length).toBeLessThanOrEqual(80);
  for (const shell of ["zsh", "bash", "fish"] as const) expect(completionScript(shell)).toContain("--writers");
}, 300_000);

test("#639 AC3: a marked session's output is withheld when the configured policy refuses it", async () => {
  const { f } = await scene();
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ denyPaths: [f.root] }) + "\n", { mode: 0o600 });
  const prior = process.env.AMEM_HOME; process.env.AMEM_HOME = f.base;
  try {
    const json = await runCli(["migrate", "--sync-placement", "--writers", "--json"], { cwd: f.root, env: { CODEX_THREAD_ID: "t" }, stdinTTY: false });
    expect(JSON.parse(json)).toEqual({ ok: true, completed: true, receiptWithheld: true });
    expect(json).not.toContain(f.root);
    const text = await runCli(["migrate", "--sync-placement", "--writers"], { cwd: f.root, env: { CODEX_THREAD_ID: "t" }, stdinTTY: false });
    expect(text).toBe("Operation completed; receipt withheld by policy. Run amem status to inspect state.");
    // An unmarked person read stays unscreened.
    expect(await runCli(["migrate", "--sync-placement", "--writers"], { cwd: f.root, env: {}, stdinTTY: false })).toContain("roots to declare:");
  } finally { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; }
}, 300_000);

test("#639 AC2: the doctor writer finding and the checkpoint candidate refusal name the listing first", async () => {
  const { writerFinding } = await import("../src/memory/doctor-text.ts");
  const { PlacementCheckpointError } = await import("../src/memory/sync-placement-checkpoint-person.ts");
  const reason = "Sync placement writer proof is missing (declared writer category); restore the inventoried install, or renew it through the checkpoint while sessions keep running: save the preview with (umask 077; set -C; amem migrate --sync-placement --checkpoint --writer-root <install root> --json > checkpoint-plan.json), repeating --writer-root for every install root, then run amem migrate --sync-placement --checkpoint --confirm --plan checkpoint-plan.json with the same --writer-root list.";
  expect(writerFinding({ cause: "missing", category: "declared writer", reason }).next).toEqual(["amem migrate --sync-placement --writers", "amem migrate --sync-placement --checkpoint"]);
  expect(new PlacementCheckpointError("candidate").message).toStartWith("A checkpoint carries one writer renewal: list the inventory and the roots to declare with amem migrate --sync-placement --writers, then pass the complete inventory");
});

test("#639 with #636: a stale agy receipt keeps its single next step; --writers is not added before it", async () => {
  const { writerFinding } = await import("../src/memory/doctor-text.ts");
  const reason = "Sync placement writer proof is missing (setup receipt category); list the agy workspaces with amem setup agy --list, or renew through amem migrate --sync-placement --checkpoint --confirm --plan checkpoint-plan.json.";
  expect(writerFinding({ cause: "missing", category: "setup receipt", reason }).next).toEqual(["amem setup agy --refresh", "amem setup agy --list"]);
});

test("#660 AC2: --writers finds a host bundle from the process table and behind ahub/vmem on PATH, and suggests it", async () => {
  const { f, running } = await scene();
  const live = join(f.root, "live-host"), onPath = join(f.root, "path host"), bin = join(f.root, "bin");
  const liveRoot = writer(join(live, "node_modules", "@staix", "agent-mem"), "0.41.0"), pathRoot = writer(join(onPath, "node_modules", "@staix", "agent-mem"), "0.41.0");
  mkdirSync(join(live, "dist"), { recursive: true }); writeFileSync(join(live, "dist", "ahub.js"), "// host\n");
  mkdirSync(join(onPath, "dist"), { recursive: true }); writeFileSync(join(onPath, "dist", "vmem.js"), "// host\n");
  mkdirSync(bin); symlinkSync(join(onPath, "dist", "vmem.js"), join(bin, "vmem"));
  const listing = listPlacementWriters(f.base, running, { table: () => `4242 /usr/local/bin/bun ${join(live, "dist", "ahub.js")} daemon\n`, path: `relative:${bin}` });
  expect(listing.runningHosts).toEqual([
    { pid: 4242, root: liveRoot, version: "0.41.0", host: join(live, "dist", "ahub.js") },
    { root: pathRoot, version: "0.41.0", host: realPath(join(onPath, "dist", "vmem.js")) },
  ]);
  expect(listing.suggestedRoots).toContain(liveRoot); expect(listing.suggestedRoots).toContain(pathRoot);
  expect(listing.command).toBe(placementWriterCommand(listing.suggestedRoots));
  // A host bundle without a readable version is listed but never suggested.
  writeFileSync(join(liveRoot, "package.json"), "{}");
  expect(listPlacementWriters(f.base, running, { table: () => `4242 /usr/local/bin/bun ${join(live, "dist", "ahub.js")}\n` }).suggestedRoots).not.toContain(liveRoot);
}, 300_000);

test("#660 AC3: --discovered-writers --out saves a private plan, and --confirm --plan without --writer-root re-measures its roots", async () => {
  const { f, own, kept, hosted } = await scene();
  const prior = process.env.AMEM_HOME; process.env.AMEM_HOME = f.base;
  const run = (...argv: string[]) => runCli(["migrate", "--sync-placement", "--checkpoint", ...argv], { cwd: f.root, env: {}, stdinTTY: false, processTable: () => "" });
  try {
    const plan = join(f.root, "checkpoint plan.json");
    const text = await run("--discovered-writers", "--out", plan);
    expect(statSync(plan).mode & 0o777).toBe(0o600);
    for (const root of [own, kept, hosted]) expect(text).toContain(`  ${root}`);           // every measured root is printed before confirming
    expect(text).toContain(`next: amem migrate --sync-placement --checkpoint --confirm --plan '${plan}'`);
    const saved = JSON.parse(readFileSync(plan, "utf8"));
    expect(saved.plan.writerRevision.roots.map((root: { root: string }) => root.root).sort()).toEqual([own, kept, hosted].sort());
    await expect(run("--discovered-writers", "--out", plan)).rejects.toThrow("the --out path already exists");
    const link = join(f.root, "link.json"); symlinkSync(join(f.root, "elsewhere.json"), link);
    await expect(run("--discovered-writers", "--out", link)).rejects.toThrow("choose a new --out file");
    expect(existsSync(join(f.root, "elsewhere.json"))).toBe(false); expect(lstatSync(link).isSymbolicLink()).toBe(true);
    for (const argv of [["--discovered-writers", "--writer-root", own], ["--confirm", "--plan", plan, "--out", join(f.root, "x.json")], ["--resume", "--discovered-writers"]])
      await expect(run(...argv)).rejects.toThrow("--out <file> and --discovered-writers apply only to a checkpoint preview");
    // A root changed on disk since the preview refuses; the plan's own roots are measured, never trusted.
    writeFileSync(join(kept, "src", "index.ts"), "// changed after the preview\n");
    await expect(run("--confirm", "--plan", plan)).rejects.toThrow();
    writeFileSync(join(kept, "src", "index.ts"), "// isolated writer\n");
    const fresh = join(f.root, "fresh.json");
    await run("--discovered-writers", "--out", fresh);
    expect(JSON.parse(await run("--confirm", "--plan", fresh, "--json"))).toMatchObject({ window: 2, renewed: true });
    // A marked session whose plan the policy withholds (a root name, absent from argv) writes no file.
    writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["kept writer"] }));
    const denied = join(f.root, "withheld.json");
    const marked = runCli(["migrate", "--sync-placement", "--checkpoint", "--discovered-writers", "--out", denied], { cwd: f.root, env: { CLAUDECODE: "1" }, stdinTTY: false, processTable: () => "" });
    await expect(marked).rejects.toThrow("no partial result is shown");
    expect(existsSync(denied)).toBe(false);
  } finally { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; }
}, 300_000);

test("#660 AC1: formats raise counts no removed install, and still refuses a present root with a corrupt package.json", async () => {
  const { f, kept, removed, hosted } = await scene();
  const prior = process.env.AMEM_HOME; process.env.AMEM_HOME = f.base;
  const raise = async () => JSON.parse(await runCli(["formats", "raise", "home", "0.36.0", "--json"], { cwd: f.root, env: {}, stdinTTY: false, processTable: () => "" }));
  try {
    const ready = await raise();
    expect(ready.absent.map((writer: { root: string }) => writer.root)).toEqual([removed]);
    expect(ready.below).toEqual([]); expect(ready.ready).toBe(true); expect(ready.refusal).toBeNull();
    // A surviving host that still names a path under the removed root keeps it counted, and so does an unreadable process table.
    const live = JSON.parse(await runCli(["formats", "raise", "home", "0.36.0", "--json"], { cwd: f.root, env: {}, stdinTTY: false, processTable: () => `  4343 node ${removed}/dist/host.js` }));
    expect(live.absent).toEqual([]); expect(live.below.map((writer: { root: string }) => writer.root)).toEqual([removed]); expect(live.ready).toBe(false);
    const blind = JSON.parse(await runCli(["formats", "raise", "home", "0.36.0", "--json"], { cwd: f.root, env: {}, stdinTTY: false, processTable: () => { throw Error("ps unavailable"); } }));
    expect(blind.absent).toEqual([]); expect(blind.ready).toBe(false);
    writeFileSync(join(kept, "package.json"), "not json");
    const refused = await raise();
    expect(refused.below.map((writer: { root: string; version: unknown }) => [writer.root, writer.version])).toEqual([[kept, null]]);
    expect(refused.refusal).toContain("unknown version");
    writeFileSync(join(kept, "package.json"), JSON.stringify({ name: "@staix/agent-mem", version: "0.39.0" }));
    expect(JSON.parse(await runCli(["formats", "raise", "home", "0.36.0", "--confirm", "--json"], { cwd: f.root, env: {}, stdinTTY: false, processTable: () => "" })).appended).toMatchObject({ surface: "home", minReader: "0.36.0" });
    // A host entry outside the bundle: <host>/dist/ahub.js whose inventoried <host>/node_modules/@staix/agent-mem was removed.
    const host = join(f.root, "gone-host"), bundle = writer(join(host, "node_modules", "@staix", "agent-mem"), "0.38.0");
    const roots = { writerRoots: [activationOwnRoot, kept, hosted, bundle], ownRoot: activationOwnRoot };
    expect(await confirmPlacementCheckpoint(f.base, await previewPlacementCheckpoint(f.base, roots), roots)).toMatchObject({ window: 2, renewed: true });
    rmSync(bundle, { recursive: true }); mkdirSync(join(host, "dist"), { recursive: true });
    const hostRun = (table: string) => runCli(["formats", "raise", "home", "0.37.0", "--json"], { cwd: f.root, env: {}, stdinTTY: false, processTable: () => table }).then(JSON.parse);
    const held = await hostRun(`  4444 node ${join(host, "dist", "ahub.js")}`);
    expect(held.below.map((w: { root: string }) => w.root)).toEqual([bundle]); expect(held.absent).toEqual([]); expect(held.ready).toBe(false);
    const freed = await hostRun(`  4445 node ${join(f.root, "other-host", "dist", "ahub.js")}`);
    expect(freed.absent.map((w: { root: string }) => w.root)).toEqual([bundle]); expect(freed.below).toEqual([]); expect(freed.ready).toBe(true);
  } finally { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; }
}, 300_000);

test("#702 AC3: roots are classified by evidence, a superseded unused root is left out, and renewal precedes the checkpoint", async () => {
  const { f, own, kept, running, hosted } = await scene();
  // A superseded copy of the hosted bundle: same host layout, older version, nothing uses it.
  const hostParent = join(f.root, "host-releases"), oldHost = writer(join(hostParent, "0.39.0", "pkg"), "0.39.0"), newHost = writer(join(hostParent, "0.40.0", "pkg"), "0.40.0");
  const pathDir = join(f.root, "path-bin"); mkdirSync(pathDir); symlinkSync(join(newHost, "bin", "amem.js"), join(pathDir, "amem"));
  const three = { writerRoots: [own, kept, oldHost, hosted], ownRoot: activationOwnRoot };
  expect(await confirmPlacementCheckpoint(f.base, await previewPlacementCheckpoint(f.base, three), three)).toMatchObject({ renewed: true });
  const listing = listPlacementWriters(f.base, running, { path: pathDir });
  const row = (root: string) => listing.roots!.find(value => value.root === root)!;
  expect(row(running)).toMatchObject({ class: "required", evidence: ["running CLI"], suggested: true });
  expect(row(hosted)).toMatchObject({ class: "required", evidence: ["setup receipt qwen"], suggested: true });
  expect(row(newHost)).toMatchObject({ class: "live", suggested: true }); expect(row(newHost).evidence[0]).toStartWith("PATH ");
  expect(row(oldHost)).toMatchObject({ class: "present-only", suggested: false });
  expect(row(kept)).toMatchObject({ class: "unproven", suggested: true });
  expect(listing.suggestedRoots).not.toContain(oldHost);
  // Suggested roots come first in --writer-root order, so a refusal's rootIndex is the row's position.
  expect(listing.roots!.slice(0, listing.suggestedRoots.length).map(value => value.root)).toEqual(listing.suggestedRoots);
  for (const value of listing.roots!) { expect(value.files).toBeGreaterThan(0); expect(value.files!).toBeLessThanOrEqual(listing.limits!.files); }
  expect(listing.renewal!.dryRun).toStartWith("amem migrate --sync-placement --dry-run --writer-root ");
  const text = placementWritersText(listing), renew = text.indexOf("renew: amem migrate --sync-placement --dry-run"), checkpoint = text.indexOf("--checkpoint");
  expect(renew).toBeGreaterThan(0); expect(checkpoint).toBeGreaterThan(renew);
  expect(text).toContain("[--] present-only 0.39.0"); expect(text).toContain("[0] ");
});

test("#702: a refusal's measured position need not match the listing order, so the listing marks the over-bound root by path", async () => {
  const { f, own, kept, running, hosted } = await scene();
  const big = writer(join(f.root, "aaa oversized"), "0.40.0");
  for (let i = 0; i < 4100; i++) writeFileSync(join(big, "src", `file-${i}.ts`), "", { mode: 0o644 });
  const pathDir = join(f.root, "path-bin"); mkdirSync(pathDir); symlinkSync(join(big, "bin", "amem.js"), join(pathDir, "amem"));
  // A sync measures the stored order; here the oversized root is third.
  let refusal: unknown; try { measureSyncPlacementWriters([kept, own, big]); } catch (error) { refusal = error; }
  const failure = extractSyncPlacementWriterFailure(refusal)!;
  expect(failure).toMatchObject({ code: "bound", rootIndex: 2, bound: { kind: "files", limit: 4096 } });
  expect((refusal as Error).message).toContain("measured position 2"); expect((refusal as Error).message).not.toContain("its position in amem migrate");
  expect((refusal as Error).message).not.toContain(big);
  const listing = listPlacementWriters(f.base, running, { path: pathDir });
  const index = listing.roots!.findIndex(row => row.root === big);
  expect(index).not.toBe(2); // the orders diverge
  expect(listing.roots![index]).toMatchObject({ class: "live", bound: { kind: "files", limit: 4096, observed: 4097 } });
  expect(listing.roots!.filter(row => row.bound).map(row => row.root)).toEqual([big]);
  expect(placementWritersText(listing)).toContain(`${big} (PATH`);
  expect(placementWritersText(listing)).toContain("exceeds its files bound (observed 4097, limit 4096)");
  void hosted;
});

/** #732: a placement home whose inventory holds only the activating install, plus a live host bundle and a PATH-only bundle. */
async function liveScene() {
  const f = await placementActivationFixture(); cleanup.push(f.close);
  await activateSyncPlacement(f.options("apply"));
  const live = join(f.root, "live-host"), onPath = join(f.root, "path host"), bin = join(f.root, "bin");
  const liveRoot = writer(join(live, "node_modules", "@staix", "agent-mem"), "0.41.0"), pathRoot = writer(join(onPath, "node_modules", "@staix", "agent-mem"), "0.41.0");
  mkdirSync(join(live, "dist"), { recursive: true }); writeFileSync(join(live, "dist", "ahub.js"), "// host\n");
  mkdirSync(join(onPath, "dist"), { recursive: true }); writeFileSync(join(onPath, "dist", "vmem.js"), "// host\n");
  mkdirSync(bin); symlinkSync(join(onPath, "dist", "vmem.js"), join(bin, "vmem"));
  const table = `4242 /usr/local/bin/bun ${join(live, "dist", "ahub.js")} daemon\n`;
  const prior = process.env.AMEM_HOME; process.env.AMEM_HOME = f.base;
  cleanup.push(() => { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; });
  return { f, liveRoot, pathRoot, bin, table };
}

test("#732 AC1: doctor names a live library-host root outside the active inventory; a PATH-only host stays ok", async () => {
  const { f, liveRoot, bin, table } = await liveScene();
  const doctor = (processTable: string, PATH = "") => runCli(["doctor", "--json"], { cwd: f.root, env: { PATH }, stdinTTY: false, processTable: () => processTable }).then(JSON.parse);
  const live = (await doctor(table)).sections.writers;
  expect(live).toMatchObject({ status: "attention", liveOutside: [liveRoot] });
  expect(String(live.reason)).toContain(liveRoot);
  const { writerFinding } = await import("../src/memory/doctor-text.ts");
  expect(writerFinding(live)).toEqual({ text: `a running process loads writer roots outside the active inventory: ${liveRoot}`, next: ["amem migrate --sync-placement --writers"] });
  const human = await runCli(["doctor"], { cwd: f.root, env: {}, stdinTTY: false, processTable: () => table });
  expect(human).toContain(liveRoot);
  expect((await doctor("", bin)).sections.writers).toMatchObject({ status: "ok" });
  expect((await doctor("", bin)).sections.writers.liveOutside).toBeUndefined();
}, 300_000);

test("#732 AC2: a renewal whose --writer-root omits a live root warns in the receipt and JSON, and still runs", async () => {
  const { f, liveRoot, table } = await liveScene();
  const own = realPath(activationOwnRoot);
  const run = (...argv: string[]) => runCli(["migrate", "--sync-placement", "--dry-run", "--writer-root", own, ...argv], { cwd: f.root, env: {}, stdinTTY: false, processTable: () => table });
  const text = await run();
  expect(text).toContain(`warning: a running process loads writer root ${liveRoot}, which --writer-root omits`);
  const json = JSON.parse(await run("--json"));
  expect(json.warnings).toEqual([{ kind: "live-writer-root-omitted", root: liveRoot }]);
  expect(json.mode).toBe("dry-run");
  const named = JSON.parse(await run("--writer-root", liveRoot, "--json"));
  expect(named.warnings).toBeUndefined();
}, 300_000);

test("#732 AC3: --writers prints the renewal only when the inventory differs from the suggested roots", async () => {
  const { f, liveRoot, table } = await liveScene();
  const differs = await runCli(["migrate", "--sync-placement", "--writers"], { cwd: f.root, env: {}, stdinTTY: false, processTable: () => table });
  expect(differs).toContain("renew:"); expect(differs).toContain(liveRoot);
  const matches = await runCli(["migrate", "--sync-placement", "--writers"], { cwd: f.root, env: {}, stdinTTY: false, processTable: () => "" });
  expect(matches).toContain("the inventory already matches these roots; no renewal is needed");
  expect(matches).not.toContain("renew:"); expect(matches).not.toContain("next:");
  expect(JSON.parse(await runCli(["migrate", "--sync-placement", "--writers", "--json"], { cwd: f.root, env: {}, stdinTTY: false, processTable: () => "" })).inventoryMatches).toBe(true);
}, 300_000);

async function suiteWiring(target: "qwen" | "pi" | "jcode" | "codex" = "qwen") {
  const f = await placementActivationFixture();
  cleanup.push(f.close);
  const userHome = join(realPath(f.root), "native-home"), suite = join(userHome, "suite");
  mkdirSync(userHome);
  for (const [key, value] of Object.entries({ AMEM_HOME: f.base, HOME: userHome, AGENT_SUITE_HOME: suite, QWEN_HOME: "", PI_CODING_AGENT_DIR: "", CODEX_HOME: join(userHome, ".codex"), JCODE_HOME: join(userHome, ".jcode") })) {
    const old = process.env[key];
    cleanup.push(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
  const paths = resolveSetupPaths().paths[target];
  mkdirSync(suite, { mode: 0o700 });
  const pkgs = join(suite, "pkgs", "amem");
  const rootA = writer(join(userHome, "retired"), "0.45.0");
  const rootB = writer(join(pkgs, "0.47.0", "node_modules", "@staix", "agent-mem"), "0.47.0");
  writeFileSync(join(pkgs, "0.47.0", ".suite.json"), JSON.stringify({ source: "@staix/agent-mem", version: "0.47.0",
    tree_sha256: "a".repeat(64), resolved_versions: { "node_modules/@staix/agent-mem": "0.47.0" } }), { mode: 0o600 });
  const pointer = join(pkgs, "current"), shim = join(suite, "bin", "asuite");
  mkdirSync(join(suite, "bin"), { recursive: true });
  writeFileSync(join(suite, "bin", ".asuite-launcher"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  symlinkSync(".asuite-launcher", shim);
  symlinkSync("0.47.0", pointer);
  const bun = "/fixture/bin/bun", entryA = join(rootA, "bin", "amem.js");
  const suiteEntry = join(pointer, "node_modules", "@staix", "agent-mem", "bin", "amem.js");
  const mcp = (suiteManaged: boolean) => ({ command: suiteManaged ? shim : bun, args: suiteManaged ? ["mcp-shim", "amem"] : ["--smol", entryA, "mcp"] });
  const hook = (entry: string) => `'${bun}' --smol '${entry}' ${target === "jcode" ? "hook jcode" : `ingest ${target} --json`}`;
  const config = (suiteManaged: boolean, entry: string, extra?: string): string[] => {
    if (target === "pi") return [
      JSON.stringify({ mcpServers: { amem: mcp(suiteManaged) } }),
      `// amem setup managed session-end ingest; fixture\nspawnSync(${JSON.stringify(bun)}, ['--smol', ${JSON.stringify(entry)}, 'ingest', 'pi']);\n`,
    ];
    if (target === "codex") return [
      Bun.TOML.stringify({ mcp_servers: { amem: mcp(suiteManaged) }, hooks: {
        Interrupt: [{ hooks: [{ type: "mcp_tool", server: "fixture", tool: "interrupt" }] }],
        SessionStart: [{ hooks: [{ type: "command", command: "/fixture/bin/session-start" },
          ...(extra ? [{ type: "command", command: extra }] : [])] }],
      } }),
      JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: "command", command: hook(entry) }] }] } }),
    ];
    if (target === "jcode") return [
      JSON.stringify({ servers: { amem: mcp(suiteManaged) } }),
      Bun.TOML.stringify({ hooks: { pre_tool_transform_timeout_ms: 500, pre_tool_timeout_ms: 5000, post_tool_feedback_timeout_ms: 10000,
        post_tool: ["/fixture/bin/observer", hook(entry), ...(extra ? [extra] : [])], turn_end: hook(entry) } }),
    ];
    const commands = [hook(entry), ...(extra ? [extra] : [])];
    return [JSON.stringify({ mcpServers: { amem: mcp(suiteManaged) }, hooks: { SessionEnd: [{ hooks: commands.map(command => ({ type: "command", command })) }] } })];
  };
  const recorded = config(false, entryA), image = (bytes: string | null) => ({ mode: 0o600, bytes: bytes === null ? null : Buffer.from(bytes).toString("base64") });
  const receiptFile = join(f.base, "setup", `${target}.json`);
  mkdirSync(join(f.base, "setup"), { mode: 0o700 });
  const receiptBytes = JSON.stringify({ version: 2, target, intent: "a".repeat(64), phase: "applied",
    changes: paths.map((path, index) => ({ path, key: `${target}:${index}`, before: image(null), after: image(recorded[index]!) })) });
  writeFileSync(receiptFile, receiptBytes, { mode: 0o600 });
  const live = (usesShim: boolean, hookEntry = suiteEntry, extra?: string) => {
    const configs = config(usesShim, hookEntry, extra);
    paths.forEach((path, index) => {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, configs[index]!, { mode: 0o600 });
    });
  };
  live(true);
  const own = realPath(activationOwnRoot);
  await activateSyncPlacement({ ...f.options("apply"), writerRoots: [own, rootB] });
  const list = () => listPlacementWriters(f.base, own, { table: () => "", path: "" }, { measure: false });
  return { f, rootA, rootB, own, entryA, suiteEntry, pointer, receiptFile, receiptBytes, live, hook, list };
}

test("#743: listing, placement verification and checkpoint use the same suite writer", async () => {
  const { f, rootA, rootB, own, receiptFile, receiptBytes, list } = await suiteWiring();
  const roots = [own, rootB].sort();
  writeFileSync(join(f.base, "formats.json"), JSON.stringify([{ surface: "home", minReader: "0.30.0", since: "2026-11-19" }]), { mode: 0o600 });
  const listing = JSON.parse(await runCli(["migrate", "--sync-placement", "--writers", "--json"], {
    cwd: f.root, env: { AMEM_HOME: f.base, PATH: "" }, stdinTTY: false, processTable: () => "",
  })) as ReturnType<typeof list>;
  expect(listing.suggestedRoots).toEqual(roots);
  expect(listing.roots).toContainEqual(expect.objectContaining({ root: rootB, class: "required", evidence: ["agent-suite wiring qwen"] }));
  expect(listing.roots?.find(row => row.root === rootA)?.class).not.toBe("required");
  expect(() => initialPlacementWriterContext(f.base, [own, rootA], own)).toThrow("setup receipt category");
  const active = activePlacementWriterContext(f.base, own);
  expect(active.measurement.roots.map(row => row.root)).toEqual(roots);
  expect(await checkpointOnBound(f.base, active.attest, own)).toMatchObject({ ok: true, window: 1 });
  expect(readFileSync(receiptFile, "utf8")).toBe(receiptBytes);
  rmSync(rootA, { recursive: true });
  expect(list().suggestedRoots).toEqual(roots);
  expect(initialPlacementWriterContext(f.base, roots, own).measurement.roots.map(row => row.root)).toEqual(roots);
}, 30_000);

test("#807: retire only a proven stale suite receipt and sync without renewing the inventory", async () => {
  const { f, rootA, own, entryA, live, receiptFile, receiptBytes } = await suiteWiring();
  const cli = (args: string[]) => runCli(args, { cwd: f.root, env: process.env, stdinTTY: false, processTable: () => "" });
  const retire = ["setup", "qwen", "--retire-receipt"];
  const homeFloor = [{ surface: "home", minReader: "0.30.0", since: "2026-11-19" }];
  writeFileSync(join(f.base, "formats.json"), JSON.stringify(homeFloor), { mode: 0o600 });
  await expect(cli([...retire, "--confirm"])).rejects.toThrow("recorded install is still present");
  rmSync(rootA, { recursive: true });
  live(true, entryA);
  await expect(cli([...retire, "--confirm"])).rejects.toThrow("MCP and hook wiring");
  expect(readFileSync(receiptFile, "utf8")).toBe(receiptBytes);
  expect(() => activePlacementWriterContext(f.base, own)).toThrow("the qwen setup receipt names an amem install that no longer exists");
  live(true);
  const before = inspectionFilesystemSnapshot(f.base), nativeConfig = resolveSetupPaths().paths.qwen[0]!;
  const configBytes = readFileSync(nativeConfig);
  const doctor = JSON.parse(await cli(["doctor", "--json"])).sections.writers;
  const preview = `AMEM_HOME=${shellQuote(f.base)} amem setup qwen --retire-receipt`;
  expect(doctor.retireReceipts).toEqual([{ target: "qwen", preview, confirm: `${preview} --confirm` }]);
  expect(await cli(["doctor"])).toContain(`${preview} --confirm`);
  expect(JSON.parse(await cli([...retire, "--json"]))).toMatchObject({ target: "qwen", state: "eligible" });
  expect(inspectionFilesystemSnapshot(f.base)).toEqual(before);
  const inventory = activePlacementWriterContext(f.base, own).measurement;
  expect(JSON.parse(await cli([...retire, "--confirm", "--json"]))).toEqual({ target: "qwen", state: "retired" });
  expect(existsSync(receiptFile)).toBe(false);
  expect(readFileSync(nativeConfig)).toEqual(configBytes);
  const writers = activePlacementWriterContext(f.base, own);
  expect(writers.measurement).toEqual(inventory);
  const remote = createInspectionRemote(f.root), store = openShardStore({ memoryDir: f.base, project: f.project, deferPromotions: true });
  try {
    const result = await syncMemory(store, { remote, visibility: async () => "private", placementAttestation: writers.attest });
    expect(result.ok, JSON.stringify(result)).toBe(true);
  } finally { store.close(); }
}, 60_000);

test("#743: direct, mixed and unresolved wiring keeps the receipt root required", async () => {
  const { f, rootA, rootB, own, entryA, suiteEntry, pointer, live, hook, list } = await suiteWiring();
  const required = () => [own, rootA].sort();
  live(false, entryA);
  expect(list().roots?.filter(row => row.class === "required").map(row => row.root)).toEqual(required());
  live(true, entryA);
  expect(list().roots?.filter(row => row.class === "required").map(row => row.root)).toEqual(required());
  live(true, suiteEntry, hook(entryA));
  expect(list().roots?.filter(row => row.class === "required").map(row => row.root)).toEqual(required());
  live(true);
  rmSync(pointer);
  expect(list().roots?.filter(row => row.class === "required").map(row => row.root)).toEqual(required());
  expect(initialPlacementWriterContext(f.base, required(), own).measurement.roots.map(row => row.root)).toEqual(required());
  expect(() => initialPlacementWriterContext(f.base, [own, rootB], own)).toThrow("setup receipt category");
  rmSync(rootA, { recursive: true });
  expect(list().receipts).toEqual([{ target: "qwen", root: rootA, state: "missing" }]);
  expect(() => initialPlacementWriterContext(f.base, [own, rootB], own)).toThrow("the qwen setup receipt names an amem install that no longer exists");
});

for (const target of ["pi", "jcode"] as const) {
  test(`#743: ${target}'s hook surface must follow the MCP shim`, async () => {
    const { rootA, rootB, own, entryA, live, list } = await suiteWiring(target);
    expect(list().suggestedRoots).toEqual([own, rootB].sort());
    live(true, entryA);
    expect(list().roots?.filter(row => row.class === "required").map(row => row.root)).toEqual([own, rootA].sort());
  });
}

test("#743: wiring changed during measurement refuses in the changed category", async () => {
  const { f, rootB, own, entryA, live } = await suiteWiring();
  const measure = writerMeasurement.measureSyncPlacementWriters;
  const spy = spyOn(writerMeasurement, "measureSyncPlacementWriters").mockImplementation(roots => {
    const result = measure(roots);
    live(true, entryA);
    return result;
  });
  try {
    expect(() => initialPlacementWriterContext(f.base, [own, rootB], own)).toThrow(expect.objectContaining({
      category: "setup receipt", causeClass: "changed",
    }));
  } finally {
    spy.mockRestore();
  }
});


test("#743: Codex ignores unrelated inline hooks and verifies inline amem commands", async () => {
  const { rootA, rootB, own, entryA, suiteEntry, live, hook, list } = await suiteWiring("codex");
  expect(list().suggestedRoots).toEqual([own, rootB].sort());
  live(true, suiteEntry, hook(suiteEntry));
  expect(list().suggestedRoots).toEqual([own, rootB].sort());
  live(true, suiteEntry, hook(entryA));
  expect(list().roots?.filter(row => row.class === "required").map(row => row.root)).toEqual([own, rootA].sort());
});

/** A verified agent-hub release copy (hub version differs from the amem version) with AGENTHUB_HOME and AMEM_HOME set. */
function hubReleaseCopy(f: Awaited<ReturnType<typeof placementActivationFixture>>): string {
  const hub = join(f.root, "agenthub"), digest = "e".repeat(64), release = join(hub, "releases", "0.62.0");
  const root = writer(join(release, `source-${digest}`, "node_modules", "@staix", "agent-mem"), "0.59.0");
  mkdirSync(join(release, "registry"), { recursive: true, mode: 0o700 });
  writeFileSync(join(release, "registry", "verified.json"), JSON.stringify({ digest }), { mode: 0o600 });
  const prior = process.env.AGENTHUB_HOME, priorAmem = process.env.AMEM_HOME; process.env.AGENTHUB_HOME = hub; process.env.AMEM_HOME = f.base;
  cleanup.push(() => { if (prior === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = prior; if (priorAmem === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = priorAmem; });
  return root;
}

test("#864 review: from a locally admitted running copy, a changed inventory root gets an applyCommand and the suggested list renews", async () => {
  const f = await placementActivationFixture(); cleanup.push(f.close);
  const kept = writer(join(f.root, "kept writer"), "0.59.0");
  await activateSyncPlacement({ ...f.options("apply"), ownRoot: activationOwnRoot, writerRoots: [activationOwnRoot, kept] });
  const before = readEffectiveSyncPlacementWriters(f.base);
  writeFileSync(join(kept, "package.json"), JSON.stringify({ name: "@staix/agent-mem", version: "0.59.1" }), { mode: 0o644 });
  // The renewal home floor, as a person's `amem formats raise` leaves it.
  writeFileSync(join(f.base, "formats.json"), JSON.stringify([{ surface: "home", minReader: "0.22.0", since: "2026-11-06" }]) + "\n", { mode: 0o600 });
  const root = hubReleaseCopy(f);
  const listing = listPlacementWriters(f.base, root, {}, { measure: false });
  expect(listing.suggestedRoots).toContain(root);
  expect(listing.inventoryMatches).toBe(true);
  // Every consumer of the list (printed renew/then commands, the purge refusal's renewal, checkpoint --discovered-writers)
  // carries the running copy, and the explicit list it names misses no category.
  expect(listing.renewal?.apply).toContain(root); expect(listing.command).toContain(root);
  const explicit = previewActivePlacementWriters(f.base, root, listing.suggestedRoots);
  expect(explicit.complete).toBe(true); expect(explicit.missingCategories).toEqual([]);
  const preview = await renewSyncPlacementWriters({ memoryDir: f.base, mode: "dry-run", writerRoots: [], ownRoot: root, authorize: () => true }) as { applyCommand?: string; writers: { missingCategories?: string[] } };
  expect(preview.writers.missingCategories ?? []).not.toContain("running CLI");
  expect(preview.applyCommand).toBeDefined();
  expect(await renewSyncPlacementWriters({ memoryDir: f.base, mode: "apply", writerRoots: listing.suggestedRoots, ownRoot: root, authorize: () => true })).toBeDefined();
  expect(readEffectiveSyncPlacementWriters(f.base).revisionSequence).toBeGreaterThan(before.revisionSequence);
}, 300_000);

test("#864 review: an absent inventory root whose removal is not strictly proven is not suggested", async () => {
  const f = await placementActivationFixture(); cleanup.push(f.close);
  const parent = join(f.root, "parent"), lost = writer(join(parent, "lost writer"), "0.59.0");
  await activateSyncPlacement({ ...f.options("apply"), ownRoot: activationOwnRoot, writerRoots: [activationOwnRoot, lost] });
  rmSync(parent, { recursive: true }); writeFileSync(parent, "not a directory\n");
  const listing = listPlacementWriters(f.base, activationOwnRoot, {}, { measure: false });
  expect(listing.inventory.find(row => row.root === lost)?.state).toBe("missing");
  expect(listing.suggestedRoots).not.toContain(lost);
  expect(previewActivePlacementWriters(f.base, activationOwnRoot, listing.suggestedRoots).complete).toBe(true);
  // The ordinary running root: printed commands name it, never the unproven missing root.
  expect(listing.renewal?.apply).toContain(realPath(activationOwnRoot)); expect(listing.renewal?.apply).not.toContain(lost);
}, 300_000);

/** The #1215 incident: both the running hub copy and the upgraded suite receipt root are outside the sealed inventory. */
async function admittedOutsideInventory() {
  const { f, own, rootB, pointer } = await suiteWiring();
  writeFileSync(join(f.base, "formats.json"), JSON.stringify([{ surface: "home", minReader: "0.30.0", since: "2026-11-19" }]) + "\n", { mode: 0o600 });
  const version = join(pointer, "..", "0.48.0"), suite = writer(join(version, "node_modules", "@staix", "agent-mem"), "0.48.0");
  const suiteProof = join(version, ".suite.json");
  writeFileSync(suiteProof, JSON.stringify({ source: "@staix/agent-mem", version: "0.48.0",
    tree_sha256: "b".repeat(64), resolved_versions: { "node_modules/@staix/agent-mem": "0.48.0" } }), { mode: 0o600 });
  rmSync(pointer); symlinkSync("0.48.0", pointer);
  const hub = hubReleaseCopy(f), hubProof = join(hub, "..", "..", "..", "..", "registry", "verified.json");
  const sealed = () => readEffectiveSyncPlacementWriters(f.base).roots, before = sealed();
  expect(before).toEqual([own, rootB].sort());
  expect(readSetupWriterRoots(f.base)).toEqual([suite]);
  const window = () => resolvePlacementWindow(f.base, readEffectiveSyncPlacementWriters(f.base).epochHash).window;
  const attest = () => activePlacementWriterContext(f.base, hub).attest();
  return { f, own, rootB, hub, hubProof, suite, suiteProof, sealed, before, window, attest };
}

test("#1215 AC1/AC2: an admitted hub copy and suite root outside the inventory checkpoint once, publish and keep the sealed writers", async () => {
  const { f, hub, sealed, before, window, attest } = await admittedOutsideInventory();
  const remote = createInspectionRemote(f.root), realCheckpoint = checkpointOnBound, realRows = materialize.materializePlacementRows;
  let inCheckpoint = false, runs = 0;
  // The sync process is this checkout, so the port hands the real checkpoint the hub copy as the running install.
  const port = spyOn(checkpointPerson, "checkpointOnBound").mockImplementation(async (home, pins, _own, signal) => {
    runs++; inCheckpoint = true;
    try { return await realCheckpoint(home, pins, hub, signal); } finally { inCheckpoint = false; }
  });
  const rows = spyOn(materialize, "materializePlacementRows").mockImplementation(async (...args: Parameters<typeof realRows>) => {
    if (!inCheckpoint && window() === 0) throw new PlacementSyncBoundError({ phase: "publication-plan", kind: "journal-objects", limit: 256, observed: 280 });
    return realRows(...args);
  });
  cleanup.push(() => { rows.mockRestore(); port.mockRestore(); });
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ syncPlacement: { checkpointOnBound: true } }) + "\n", { mode: 0o600 });
  const store = openShardStore({ memoryDir: f.base, project: f.project, deferPromotions: true });
  try {
    const result = await syncMemory(store, { remote, visibility: async () => "private", placementAttestation: attest, placementCheckpoint: true });
    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({ ok: true, checkpoint: { window: 1 } });
  } finally { store.close(); }
  expect(runs).toBe(1); expect(window()).toBe(1); expect(sealed()).toEqual(before);
  expect(reachableInspectionRowIds(remote)).toContain(f.allowed);
}, 300_000);

test("#1217: a stable change to a sealed package after attestation cannot renew the pin", async () => {
  const { f, rootB, hub, attest } = await admittedOutsideInventory();
  const files = inspectionFilesystemSnapshot(f.base);
  const result = await checkpointOnBound(f.base, () => {
    const proof = attest();
    writeFileSync(join(rootB, "src", "index.ts"), "// replacement at the same version\n");
    return proof;
  }, hub);
  expect(readFileSync(join(rootB, "src", "index.ts"), "utf8")).toContain("replacement");
  expect(result).toMatchObject({ ok: false, cause: "pins" });
  // Includes every intent, staging and journal byte, plus directory entries and timestamps.
  expect(inspectionFilesystemSnapshot(f.base)).toEqual(files);
}, 300_000);

for (const [change, cause] of [
  ["running removed", "pins"], ["receipt removed", "pins"], ["receipt removed during measurement", "pins"],
  ["sealed removed", "writer-missing"], ["sealed and running removed", "writer-missing"],
  ["running dangling link", "changed"], ["receipt unreadable", "changed"],
] as const) test(`#1217: fenced measurement, ${change}`, async () => {
  const { f, rootB, hub, suite, attest, window } = await admittedOutsideInventory();
  // A direct receipt cannot fall back to the suite's older recorded root on removal.
  if (change === "receipt removed") {
    receipt(f.base, join(suite, "bin", "amem.js"));
    expect(readSetupWriterRoots(f.base)).toEqual([suite]);
  }
  const real = activationLocks.withPlacementCheckpointFences, check = admission.isAdmittedPlacementWriter;
  let changed = false;
  const fence = spyOn(activationLocks, "withPlacementCheckpointFences").mockImplementation(async (home, directories, run, signal) =>
    real(home, directories, async (...args) => {
      // Make the second required() read fail after the receipt passed admission.
      if (change === "receipt removed during measurement") {
        const proof = spyOn(admission, "isAdmittedPlacementWriter").mockImplementation((base, root, env) => {
          const admitted = check(base, root, env);
          if (root === suite && admitted) { rmSync(suite, { recursive: true }); changed = true; }
          return admitted;
        });
        try { return await run(...args); } finally { proof.mockRestore(); }
      }
      if (change === "sealed removed" || change === "sealed and running removed") rmSync(rootB, { recursive: true });
      if (change === "running removed" || change === "sealed and running removed" || change === "running dangling link") rmSync(hub, { recursive: true });
      if (change === "running dangling link") symlinkSync("absent", hub);
      if (change === "receipt removed") rmSync(suite, { recursive: true });
      if (change === "receipt unreadable") writeFileSync(join(f.base, "setup", "qwen.json"), "{");
      changed = true;
      return run(...args);
    }, signal));
  try {
    const result = await checkpointOnBound(f.base, attest, hub);
    expect(changed).toBe(true);
    expect(result).toMatchObject({ ok: false, cause });
    expect(window()).toBe(0);
  } finally { fence.mockRestore(); }
}, 300_000);

test("#1215 AC3/AC4: a root without proof refuses as pins, also when the proof goes before the fenced measurement; the person command stays strict", async () => {
  const { f, own, hub, hubProof, suiteProof, sealed, before, window } = await admittedOutsideInventory();
  const attest = () => undefined, hubBytes = readFileSync(hubProof), suiteBytes = readFileSync(suiteProof);
  const pins = async (label: string, root = hub, pin: () => unknown = attest) => {
    const files = inspectionFilesystemSnapshot(f.base);
    expect(await checkpointOnBound(f.base, pin, root), label).toMatchObject({ ok: false, cause: "pins" });
    expect(inspectionFilesystemSnapshot(f.base), label).toEqual(files);
  };
  rmSync(hubProof); await pins("running copy without its release proof"); writeFileSync(hubProof, hubBytes, { mode: 0o600 });
  rmSync(suiteProof); await pins("receipt root without its suite proof", own); writeFileSync(suiteProof, suiteBytes, { mode: 0o600 });
  // Undeclared roots never reach the checkpoint's own floor check, so admission has to refuse one below the floor.
  const formats = join(f.base, "formats.json"), floors = readFileSync(formats);
  writeFileSync(formats, JSON.stringify([{ surface: "home", minReader: "0.48.1", since: "2026-11-19" }]) + "\n", { mode: 0o600 });
  await pins("receipt root below the home floor", own); writeFileSync(formats, floors, { mode: 0o600 });
  await pins("an unproven running copy", writer(join(f.root, "unproven"), "0.59.0"));
  // The attestation runs after the first check, so these proofs vanish before the preview measures.
  await pins("hub proof lost later", hub, () => rmSync(hubProof)); writeFileSync(hubProof, hubBytes, { mode: 0o600 });
  // Only the fenced measurement is left when the fence is taken.
  for (const [proof, bytes] of [[hubProof, hubBytes], [suiteProof, suiteBytes]] as const) {
    const real = activationLocks.withPlacementCheckpointFences;
    const fence = spyOn(activationLocks, "withPlacementCheckpointFences").mockImplementation(async (home, directories, run, signal) =>
      real(home, directories, (...args) => { rmSync(proof); return run(...args); }, signal));
    try { expect(await checkpointOnBound(f.base, attest, hub), proof).toMatchObject({ ok: false, cause: "pins" }); }
    finally { fence.mockRestore(); writeFileSync(proof, bytes, { mode: 0o600 }); }
    expect(window()).toBe(0);
  }
  // The person-run preview still wants every running and receipt root declared, admitted or not.
  await expect(previewPlacementCheckpoint(f.base, { writerRoots: before!, ownRoot: hub })).rejects.toMatchObject({ causeClass: "candidate" });
  expect(() => initialPlacementWriterContext(f.base, before!, own)).toThrow("setup receipt category");
  expect(window()).toBe(0); expect(sealed()).toEqual(before);
}, 300_000);

test("#1215 review: a renewal that lands after the sync-run checkpoint read the inventory is kept, not undone by admission", async () => {
  const { f, own, hub, suite, sealed, before, window, attest } = await admittedOutsideInventory();
  const early = readEffectiveSyncPlacementWriters(f.base), renewed = [...before!, hub, suite].sort();
  await renewSyncPlacementWriters({ memoryDir: f.base, mode: "apply", writerRoots: renewed, ownRoot: own, authorize: () => true });
  expect(sealed()).toEqual(renewed);
  // The first read is the one from before the renewal; every later read is live.
  const read = spyOn(effectiveWriters, "readEffectiveSyncPlacementWriters").mockImplementationOnce(() => early);
  try { expect(await checkpointOnBound(f.base, attest, hub)).toMatchObject({ ok: false, cause: "pins" }); }
  finally { read.mockRestore(); }
  expect(window()).toBe(0); expect(sealed()).toEqual(renewed);
}, 300_000);
