/**
 * #417 AC1/AC3, #418 AC6: synthetic first placement sync. Counts complete writer attestations and policy
 * evaluations and records wall/CPU time; no real memory records, no network (a local bare remote).
 *
 *   bun scripts/bench-placement-sync.ts --rows 1000 --roots 4 [--row-bytes 300] [--progress] [--batch-floor] [--deterministic | --host-screen | --declared-host-screen] [--advanced-prune] [--phase-timer]
 *
 * #656 AC1: --advanced-prune advances the home's public prune view with one neutral prune input before planning (the
 * same public API the live-advance tests use) and asserts that pruneInputSetHash moved; it implies --phase-timer, which
 * adds `phaseMs` (wall time per sync progress phase, policy-evaluation included) to the output; with --progress,
 * `progressEvents` then counts that reporter's snapshots. Without either option the
 * output is unchanged.
 *
 * #1167: --host-screen uses the deterministic policy through an unregistered callback. Add --declared-host-screen instead to declare the same callback. All three modes
 * report policyCosts for the row loop only. Complete includes its own fence work, and otherMs includes
 * the built-in policy, projection, cloning, yields and progress reporting.
 *
 * Each attestation measures --roots synthetic copies of this package's runtime with the production
 * measureSyncPlacementWriters, so the per-attestation cost is real install I/O. Run it on dgx02, not the Mac.
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { MemoryStore, openShardStore } from "../src/memory/store.ts";
import { memoryGitSync, realPath } from "../src/memory/platform.ts";
import { canonicalJSON, hashJSON } from "../src/memory/generation.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { activatePublicPruneView } from "../src/memory/public-prune-activation.ts";
import { captureSyncPlacementContext } from "../src/memory/sync-placement-capture.ts";
import { planPlacementJournal, preparePlacementJournal, type PlacementJournalPort } from "../src/memory/sync-placement-journal.ts";
import { acquireMutation } from "../src/memory/mutation.ts";
import { ensurePlacementFence } from "../src/memory/sync-placement-journal-storage.ts";
import { PLACEMENT_FORMAT, PLACEMENT_SHARDS_SCHEMA } from "../src/memory/sync-placement-format.ts";
import { measureSyncPlacementWriters } from "../src/memory/sync-placement-writers.ts";
import { syncPlacementMemory } from "../src/memory/sync-placement-transport.ts";
import type { SyncOptions } from "../src/memory/sync.ts";
import { runCli } from "../src/cli.ts";
import { SyncProgress } from "../src/memory/sync-progress.ts";
import { readSelector } from "../src/memory/generation.ts";
import { resolveShardProfile } from "../src/memory/shard.ts";
import { advancePublicPruneView } from "../src/memory/public-prune-advance.ts";
import { persistPublicPruneInput, preparePublicPruneInput } from "../src/memory/public-prune-inputs.ts";
import type { MutationHandle } from "../src/memory/mutation.ts";
import { publicPruneGraph } from "../test/fixtures/public-prune-graph.ts";

const arg = (name: string, fallback: number) => { const at = process.argv.indexOf(name); return at < 0 ? fallback : Number(process.argv[at + 1]); };
const deterministic = process.argv.includes("--deterministic"), hostScreen = process.argv.includes("--host-screen");
const declared = process.argv.includes("--declared-host-screen");
if ([declared, hostScreen, deterministic].filter(Boolean).length > 1) throw Error("Choose only one screen mode");
const timed = deterministic || hostScreen || declared;
const advancedPrune = process.argv.includes("--advanced-prune"), phaseTimer = timed || advancedPrune || process.argv.includes("--phase-timer");
const rows = arg("--rows", 1000), roots = arg("--roots", 4), rowBytes = arg("--row-bytes", 300), withProgress = process.argv.includes("--progress");
const PROJECT = "example.test/placement/bench", json = (value: unknown) => canonicalJSON(value) + "\n";
const base = realPath(mkdtempSync(join(tmpdir(), "amem-placement-bench-")));
try {
  const home = join(base, "memory"), remote = join(base, "remote.git"), repo = fileURLToPath(new URL("..", import.meta.url));
  mkdirSync(remote); if (memoryGitSync(["-C", remote, "init", "--bare", "-q"], { encoding: "utf8" }).status !== 0) throw Error("bare remote unavailable");
  const writerRoots: string[] = [];
  for (let index = 0; index < roots; index++) {
    const root = join(base, `writer-${index}`); mkdirSync(root);
    for (const name of ["package.json", "src", "bin", "hooks", ".claude-plugin"]) if (existsSync(join(repo, name))) cpSync(join(repo, name), join(root, name), { recursive: true });
    writerRoots.push(root);
  }
  const original = new MemoryStore({ memoryDir: home, deferPromotions: true });
  const pad = "synthetic filler ".repeat(Math.ceil(rowBytes / 17));
  for (let index = 0; index < rows; index++) {
    // Mixed outcomes: every 10th row is policy-declined, every 7th is machine-local, one in 50 is a user-scope row.
    const text = `${index % 10 === 3 ? "NEVER_PUBLIC_" : "row"} ${index} ${pad}`.slice(0, Math.max(24, rowBytes));
    original.note({ op: "note", project: PROJECT, scope: index % 50 === 1 ? "shared" : "project", tier: index % 7 === 5 ? "short" : "long", kind: "finding", peer: "person", source: "person", text, about: [] });
  }
  original.close();
  // Fixture-only opt-in uses the same explicit floor command, against this disposable home and an empty process table.
  if (process.argv.includes("--batch-floor")) {
    const priorHome = process.env.AMEM_HOME; process.env.AMEM_HOME = home;
    try { await runCli(["formats", "raise", "sync", "0.28.0", "--confirm"], { processTable: () => "", cwd: base, env: {} }); }
    finally { if (priorHome === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = priorHome; }
  }
  if (!(await migrateShards({ memoryDir: home, generation: "b".repeat(32), mode: "apply", authorizedPerson: true, tty: true })).active) throw Error("shard migration unavailable");
  await activatePublicPruneView({ memoryDir: home, mode: "apply", authorizedPerson: true, tty: true });
  const pruneInputSetHash = advancedPrune ? await advancePrune(home, remote) : undefined;
  writeFileSync(join(home, "amem.config.json"), json({ piiPatterns: ["NEVER_PUBLIC_"] }), { mode: 0o600 });
  let attestations = 0, measureMs = 0, evaluations = 0, phase = "materialize";
  const byPhase: Record<string, number> = {};
  const port: PlacementJournalPort = { attest: () => {
    attestations++; byPhase[phase] = (byPhase[phase] ?? 0) + 1;
    if (writerRoots.length) { const started = performance.now(); measureSyncPlacementWriters(writerRoots); measureMs += performance.now() - started; }
    return { writers: [{ writerId: "1".repeat(64), version: "0.22.0", pin: "2".repeat(64), publicationFormat: PLACEMENT_FORMAT, compatible: true }], legacySyncQuiesced: true };
  }, policyVersion: () => "bench", authorize: () => true };
  const preview = planPlacementJournal(home, port), { epochHash } = preparePlacementJournal(home, preview, port);
  const oldShards = JSON.parse(readFileSync(join(home, "shards.json"), "utf8")), profile = preview.plan.targetProfile;
  writeFileSync(join(home, "profile.json"), json(profile), { mode: 0o600 });
  writeFileSync(join(home, "shards.json"), json({ ...oldShards, schema: PLACEMENT_SHARDS_SCHEMA, selectorRevision: hashJSON(profile), publicationFormat: PLACEMENT_FORMAT, placementHead: epochHash }), { mode: 0o600 });
  const proof = captureSyncPlacementContext(home, port), mutation = acquireMutation(home, home); if (!mutation) throw Error("home mutation unavailable");
  try { ensurePlacementFence(home, epochHash, { mutation, assertCurrent: proof.assertCurrent }); } finally { mutation(); }
  const store = openShardStore({ memoryDir: home, project: PROJECT, deferPromotions: true });
  const sourceBytes = [...captureSyncPlacementContext(home, port).rows.values()].reduce((sum, row) => sum + Buffer.byteLength(canonicalJSON(row.row)), 0);
  let progressEvents = 0;
  const costs = { complete: { count: 0, ms: 0 }, fence: { count: 0, ms: 0 }, callback: { count: 0, ms: 0 } };
  const observe = (kind: keyof typeof costs, ms: number) => {
    costs[kind].count++;
    costs[kind].ms += ms;
  };
  // #656 AC1: --deterministic wires the CLI's own pair, a package-owned deterministicRowScreen and a config-reading policyVersion.
  const config = await import("../src/memory/config.ts") as typeof import("../src/memory/config.ts") & { policyVersionReader?: (home: () => string, cwd: string) => () => string };
  const { configuredPolicyOptions } = config, { deterministicRowScreen, declaredRowScreen } = await import("../src/memory/sync-screen.ts");
  const policy = configuredPolicyOptions(home, base), screen = deterministicRowScreen(policy);
  const host = (row: Record<string, unknown>) => screen(row);
  const revision = JSON.stringify(["bench-v1", policy]);
  // The CLI's own policyVersion: the cached reader where this tree has it (#656), else the per-call read it replaced.
  const cliPolicyVersion = config.policyVersionReader ? config.policyVersionReader(() => home, base) : () => JSON.stringify(configuredPolicyOptions(home, base));
  // #656: phase entry times from the package's own progress reporter; policy-evaluation spans its row loop over evaluate().
  const phaseEntered: { phase: string; at: number }[] = [];
  const timer = phaseTimer ? new SyncProgress({ intervalMs: 0, sink: snapshot => { if (withProgress) progressEvents++; if (phaseEntered.at(-1)?.phase !== snapshot.phase) phaseEntered.push({ phase: snapshot.phase, at: performance.now() }); } }) : undefined;
  const options = { remote, visibility: async () => "private", placementAttestation: port.attest,
    policyVersion: timed ? cliPolicyVersion : port.policyVersion,
    screen: deterministic ? screen : declared ? declaredRowScreen(host, { identity: () => revision }) : hostScreen ? host : () => { evaluations++; return true; }, ...(withProgress ? { progress: () => { progressEvents++; } } : {}), ...(timer ? { progress: timer } : {}) } as SyncOptions;
  attestations = 0; measureMs = 0; for (const key of Object.keys(byPhase)) delete byPhase[key];
  let failure: unknown;
  const cpu = process.cpuUsage(), started = performance.now();
  const phaseAt: Record<string, number> = {};
  const result = await syncPlacementMemory(store, options, at => { phase = at; phaseAt[at] = Math.round(performance.now() - started); }, error => { failure = error; }, undefined, undefined, timed ? observe : undefined);
  const wallMs = performance.now() - started, used = process.cpuUsage(cpu), ended = performance.now();
  const phaseMs: Record<string, number> = {};
  phaseEntered.forEach((entry, index) => { phaseMs[entry.phase] = Math.round(((phaseMs[entry.phase] ?? 0) + (phaseEntered[index + 1]?.at ?? ended) - entry.at) * 100) / 100; });
  store.close();
  const policyCosts = timed ? {
    mode: declared ? "declared" : hostScreen ? "undeclared" : "deterministic", ...costs,
    otherMs: (phaseMs["policy-evaluation"] ?? 0) - costs.complete.ms - costs.fence.ms - costs.callback.ms,
  } : undefined;
  const epochDir = join(home, "sync-placement", "epochs", epochHash);
  console.log(JSON.stringify({ rows, roots, rowBytes, sourceBytes, ok: result.ok, error: result.error, failure: failure instanceof Error ? failure.message : undefined,
    outcome: result.placementPublication?.outcome, exported: result.placementPublication?.exported, withheld: result.placementPublication?.withheld,
    attestations, attestationsByPhase: byPhase, measureMs: Math.round(measureMs), perAttestationMs: attestations ? Number((measureMs / attestations).toFixed(2)) : 0,
    evaluations: timed ? costs.callback.count : evaluations, policyCosts, progressEvents, phaseAtMs: phaseAt, wallMs: Math.round(wallMs), cpuMs: Math.round((used.user + used.system) / 1000), journalObjects: readdirSync(epochDir).length,
    ...(phaseTimer ? { phaseMs, policyEvaluationMs: phaseMs["policy-evaluation"] ?? null } : {}), ...(pruneInputSetHash ? { pruneInputSetHash } : {}) }));
} finally { rmSync(base, { recursive: true, force: true }); }

/** #656 AC1: one neutral public prune input for the bench project, then a view advance; refuses unless the hash moved. */
async function advancePrune(memoryDir: string, remote: string): Promise<string> {
  const before = resolveShardProfile(memoryDir, { project: PROJECT }).pruneInputSetHash;
  // The publication audit reopens the registered witness at its original remote ref.
  const remoteHash = createHash("sha256").update(remote).digest("hex");
  const proof = publicPruneGraph({ provenance: { remoteHash }, note: { project: PROJECT }, manifest: value => { value.realm = { scope: "project", key: PROJECT }; } });
  for (const { oid, bytes } of proof.input.objects) {
    const type = Buffer.from(bytes).subarray(0, bytes.indexOf(32)).toString();
    const written = memoryGitSync(["-C", remote, "hash-object", "-w", "-t", type, "--stdin"],
      { input: Buffer.from(bytes.subarray(bytes.indexOf(0) + 1)), encoding: "utf8" });
    if (written.status !== 0 || written.stdout.trim() !== oid) throw Error("bench prune object mismatch");
  }
  if (memoryGitSync(["-C", remote, "update-ref", proof.input.source.ref, proof.commit.oid], { encoding: "utf8" }).status !== 0)
    throw Error("bench prune ref unavailable");
  const target = resolveShardProfile(memoryDir, { project: PROJECT }), selected = readSelector(memoryDir);
  const binding = { realm: proof.manifest.realm, receivingGeneration: target.generation!, selectorRevision: selected.revision, inputSetHash: null };
  const registration = persistPublicPruneInput(preparePublicPruneInput({ dir: target.dir, binding, current: () => binding, input: proof.input }));
  const handles: MutationHandle[] = [];
  try {
    for (const dir of [...new Set([memoryDir, target.dir])].sort()) { const handle = acquireMutation(dir, dir); if (!handle) throw Error(`--advanced-prune: could not take the mutation lock on ${dir} in the disposable bench home; rerun the bench, and if it repeats run without --advanced-prune and report it`); handles.push(handle); }
    await advancePublicPruneView({ memoryDir, view: { schema: "agent-mem.public-prune-view/v1", receivingGeneration: target.generation!, realms: { [`project:${PROJECT}`]: registration.inputSetHash } },
      expectedRevision: readSelector(memoryDir).revision, mutations: handles });
  } finally { for (const handle of handles.reverse()) handle(); }
  const after = resolveShardProfile(memoryDir, { project: PROJECT }).pruneInputSetHash;
  if (!after || after === before) throw Error(`--advanced-prune: pruneInputSetHash did not advance (${before ?? "none"} -> ${after ?? "none"}); run bun test test/public-prune-live-advance.test.ts on this tree to check the advance path, or run the bench without --advanced-prune`);
  return after;
}
