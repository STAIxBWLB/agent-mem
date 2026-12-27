/**
 * #1230. Synthetic local-Git sync only. Run --self-check before --matrix on the measurement host.
 * Each child gets an empty home. Only the sync call is timed. See docs/sync.md for the scope of each counter.
 */
import { strict as assert } from "node:assert";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { SyncProgressSnapshot } from "../src/memory/sync-progress.ts";
import type { NoteInput } from "../src/memory/store.ts";

type Shape = { pairs: number; extensions: number; writers: number; rows: number; prior: number; padding: number };
const reference: Shape = { pairs: 2, extensions: 0, writers: 1, rows: 64, prior: 0, padding: 0 };
const shapes: Record<string, Shape> = {
  reference, single: { ...reference, pairs: 1 }, four: { ...reference, pairs: 4 },
  extensions: { ...reference, extensions: 2 }, writers: { ...reference, writers: 3 },
  // Compare with writers. Keep the executing install intact and pad only the two disposable copies.
  padded: { ...reference, writers: 3, padding: 512 }, rows: { ...reference, rows: 256 },
  history: { ...reference, prior: 32 }, large: { ...reference, pairs: 1, rows: 1832 },
  combined: { pairs: 4, extensions: 2, writers: 3, rows: 256, prior: 32, padding: 512 },
};
const small = { ...reference, rows: 8, extensions: 1, prior: 2 };
const modes = ["deterministic", "host"] as const;
type ScreenMode = typeof modes[number];
const repo = resolve(import.meta.dir, "..");
const round = (ms: number) => Math.round(ms * 1000) / 1000;
const metric = () => ({ count: 0, ms: 0 });
const counters = () => ({
  forced: metric(), first: metric(), expired: metric(), fence: metric(), body: metric(),
  scan: metric(), recheck: metric(), journalRead: metric(), journalAppend: metric(), git: metric(),
});
type Kind = keyof ReturnType<typeof counters>;
const add = (counter: ReturnType<typeof metric>, ms: number) => { counter.count++; counter.ms += ms; };
const complete = (c: ReturnType<typeof counters>) => c.forced.count + c.first.count + c.expired.count;
const sample = () => ({
  all: counters(), policy: counters(), native: { complete: metric(), fence: metric(), callback: metric() },
  localMs: 0, localPolicyMs: 0, localIntervals: 0, policyMs: 0, policyRows: 0, policyPhases: 0, maxGapMs: 0, ticks: 0,
});
type Sample = ReturnType<typeof sample>;

// Like measure-profile-open.ts, load the original runtime with process-local probes. No wrapper
// around a mutation handle or a policy function: their identities are part of the checks.
function instrument(file: string, source: string): string {
  let text = source;
  const once = (anchor: string, replacement: string) => {
    assert.equal(text.split(anchor).length, 2, `anchor:${file}:${anchor}`);
    text = text.replace(anchor, () => replacement);
  };
  // Each named top-level function must have a unique declaration and a column-zero closing brace.
  const span = (declaration: string, kind: Kind) => {
    assert.equal(text.split(declaration).length, 2, `declaration:${file}:${kind}`);
    const start = text.indexOf(declaration), open = text.indexOf(" {\n", start), end = text.indexOf("\n}", start);
    assert(open > start && open < end, `span:${file}:${kind}`);
    const body = text.slice(open + 3, end);
    once(body, `const probeStart = performance.now(); try {\n${body}\n} finally { globalThis.__placement1230.time("${kind}", probeStart); }`);
  };
  switch (file) {
    case "sync-placement-transport.ts": {
      const decision = "const complete = fresh || this.provedAt === undefined || this.clock() - this.provedAt >= PLACEMENT_PROOF_REUSE_MS;";
      once(decision, `const probeStart = performance.now(); ${decision}
        const trigger = !complete ? "fence" : fresh ? "forced" : this.provedAt === undefined ? "first" : "expired";`);
      // Factual-only checks return before progress.proof and do not enter either count.
      const end = 'if (started !== undefined) this.timing!(complete ? "complete" : "fence", performance.now() - started);';
      once(end, end + " globalThis.__placement1230.time(trigger, probeStart);");
      break;
    }
    case "sync.ts": {
      const call = "syncPlacementMemory(primary, options, undefined, undefined, undefined, targets)";
      once(call, call.slice(0, -1) + ", globalThis.__placement1230.native)");
      span("export async function generationSyncGit(", "git");
      span("export async function generationSyncGitBytes(", "git");
      break;
    }
    case "sync-screen.ts": {
      const start = "const text = syncOutboundContent(row), own = policy.inspectStandalone(text);";
      const end = 'return accepted ? { ok: true } : { ok: false, category: "host" };';
      once(start, "const probeStart = performance.now(); try { " + start);
      once(end, end + ' } finally { globalThis.__placement1230.time("body", probeStart); }');
      break;
    }
    case "sync-placement-capture.ts": {
      span("function* sourcePreviewSteps(", "scan");
      const start = "const assertSourcesUnchanged = () => {";
      const end = "if(sourceOwner)assertPlacementActivationOwner(sourceOwner,home);\n    } catch { fail(); }";
      once(start, start + " const probeStart = performance.now();");
      once(end, end + ' finally { globalThis.__placement1230.time("recheck", probeStart); }');
      break;
    }
    case "sync-placement-journal-storage.ts":
      span('function snapshot(p: Paths, mode: "full" | "anchors" = "full"', "journalRead");
      span("export function appendPlacementEvent(", "journalAppend");
      span("export function appendPlacementEvents(", "journalAppend");
      break;
    case "mutation.ts": {
      const acquire = 'try { db.run("BEGIN IMMEDIATE"); }', release = 'try { db.run("ROLLBACK"); } finally { db.close(); }';
      once(acquire, acquire.replace(" }", " globalThis.__placement1230.lock(canonical, 1); }"));
      once(release, release.replace("db.close();", "globalThis.__placement1230.lock(canonical, -1); db.close();"));
      break;
    }
    default: throw Error("unexpected probe target");
  }
  return text;
}

function observePlacement() {
  const loaded = new Set<string>();
  let active: Sample | undefined, policy = false, held = 0, last = 0;
  const account = () => {
    const now = performance.now(), elapsed = now - last;
    if (active && policy) active.policyMs += elapsed;
    if (active && held) {
      active.localMs += elapsed;
      if (policy) active.localPolicyMs += elapsed;
    }
    last = now;
  };
  Object.assign(globalThis, { __placement1230: {
    time(kind: Kind, started: number) {
      if (!active) return;
      const ms = performance.now() - started;
      add(active.all[kind], ms);
      if (policy) add(active.policy[kind], ms);
    },
    native(kind: keyof Sample["native"], ms: number) { if (active) add(active.native[kind], ms); },
    lock(dir: string, delta: number) {
      if (!active || basename(dir) === "shard-sync-placement") return;
      account();
      if (!held && delta > 0) active.localIntervals++;
      held += delta;
    },
  } });
  Bun.plugin({ name: "placement-timing", setup(builder) {
    builder.onLoad({ filter: /[/]src[/]memory[/](sync|sync-screen|mutation|sync-placement-(transport|capture|journal-storage))[.]ts$/ }, ({ path }) => {
      const file = basename(path), contents = instrument(file, readFileSync(path, "utf8"));
      loaded.add(file);
      return { loader: "ts", contents };
    });
  } });
  return {
    start(value: Sample) { active = value; last = performance.now(); },
    phase(event: SyncProgressSnapshot) {
      const next = event.phase === "policy-evaluation" && event.state === "running";
      if (policy === next) return;
      account(); policy = next;
      if (active && next) { active.policyPhases++; active.policyRows += event.total ?? 0; }
    },
    stop() {
      account(); active = undefined;
      assert.equal(loaded.size, 6, "probe coverage");
      assert.equal(held, 0, "lock balance");
      assert(!policy, "phase balance");
    },
  };
}

async function prepareFixture(root: string, shape: Shape) {
  const { MemoryStore, openShardStore, entryId } = await import("../src/memory/store.ts");
  const { migrateShards } = await import("../src/memory/shard-migration.ts");
  const { activatePublicPruneView } = await import("../src/memory/public-prune-activation.ts");
  const { activateSyncPlacement } = await import("../src/memory/sync-placement-activation.ts");
  const { createPlacementAttestation } = await import("../src/sync-placement-writer-context.ts");
  const { applyRealmAdmission } = await import("../src/memory/sync-placement-realm-admission.ts");
  const { placementInventory, placementInventoryBatches } = await import("../src/memory/sync-placement-inventory.ts");
  const { measureSyncPlacementWriters } = await import("../src/memory/sync-placement-writers.ts");
  const { captureSyncPlacementContext } = await import("../src/memory/sync-placement-capture.ts");
  const { readPlacementJournal, appendPlacementEvent } = await import("../src/memory/sync-placement-journal-storage.ts");
  const { acquireMutation } = await import("../src/memory/mutation.ts");
  const { canonicalJSON, hashJSON } = await import("../src/memory/generation.ts");
  const { runCli } = await import("../src/cli.ts");
  const { createInspectionRemote } = await import("../test/fakes/sync-placement-inspection.ts");
  const home = join(root, "memory"), remote = createInspectionRemote(root);
  const writerRoots = [repo];
  for (let i = 1; i < shape.writers; i++) {
    const copy = join(root, `writer-${i}`);
    mkdirSync(copy, { mode: 0o755 });
    for (const name of ["package.json", "src", "bin", "hooks", ".claude-plugin"]) {
      if (existsSync(join(repo, name))) cpSync(join(repo, name), join(copy, name), { recursive: true });
    }
    for (let j = 0; j < shape.padding; j++) writeFileSync(join(copy, "bin", `pad-${j}`), Buffer.alloc(16384, 65));
    writerRoots.push(copy);
  }
  const sizes = measureSyncPlacementWriters(writerRoots).sizes!;
  const projects = Array.from({ length: 2 * shape.pairs - 1 }, (_, i) => `example.test/fixture/project-${i}`);
  const initial = projects.length - shape.extensions;
  const note = (project: string, scope: NoteInput["scope"] = "project"): NoteInput => ({
    op: "note", project, scope, tier: "long", kind: "finding", peer: "person", source: "person", about: [],
    text: `fixture ${scope} ${project} ${"synthetic ".repeat(24)}`,
  });
  // One shared row, one per other project and the remainder in project zero. Build the
  // bulk seed as in measure-sync-placement-yield.ts, only in this new v1 fixture before migration.
  const seed = new MemoryStore({ memoryDir: home, deferPromotions: true });
  try {
    seed.note(note(projects[0]!, "shared"));
    for (const project of projects.slice(0, initial)) seed.note(note(project));
  } finally { seed.close(); }
  const log = join(home, "log", readdirSync(join(home, "log")).find(name => name.endsWith(".jsonl"))!);
  const { id: _id, ...template } = JSON.parse(readFileSync(log, "utf8").split("\n")[1]!);
  const lines = [];
  for (let i = projects.length + 1; i < shape.rows; i++) {
    const body = { ...template, text: `fixture ${i} ${"synthetic ".repeat(27)}` };
    lines.push(canonicalJSON({ ...body, id: entryId(body) }));
  }
  if (lines.length) appendFileSync(log, lines.join("\n") + "\n");
  assert((await migrateShards({ memoryDir: home, generation: "c".repeat(32), mode: "apply", authorizedPerson: true, tty: true })).active);
  await activatePublicPruneView({ memoryDir: home, mode: "apply", authorizedPerson: true, tty: true });
  await runCli(["formats", "raise", "home", "0.36.0", "--confirm"], { cwd: root, env: {}, processTable: () => "" });
  const activated = await activateSyncPlacement({ memoryDir: home, mode: "apply", ownRoot: repo, writerRoots, authorize: () => true });
  assert(activated.active && "epochHash" in activated && typeof activated.epochHash === "string");
  const epoch = activated.epochHash, attest = createPlacementAttestation(home);
  for (const project of projects.slice(initial)) {
    assert.equal((await applyRealmAdmission(home, project, { mode: "apply" })).state, "admitted");
    const store = openShardStore({ memoryDir: home, project, deferPromotions: true });
    try { store.note(note(project)); } finally { store.close(); }
  }
  const { REALM_EXTENSION_LOG } = await import("../src/memory/sync-placement-realm-extension-storage.ts");
  const logFile = join(home, REALM_EXTENSION_LOG);
  assert.equal(existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").length : 0, shape.extensions);
  const local = placementInventory(home).local;
  assert.equal(local.length, 2 * shape.pairs);
  assert.equal(placementInventoryBatches(local).length, shape.pairs);
  assert.equal(attest().writers.length, shape.writers);
  const proof = captureSyncPlacementContext(home, { attest });
  assert.equal(proof.rows.size, shape.rows);
  if (shape.prior) {
    const mutation = acquireMutation(home, home);
    assert(mutation);
    try {
      let head = readPlacementJournal(home, epoch).headHash;
      for (let i = 0; i < shape.prior; i++) {
        const rowHash = hashJSON(["unused", i]);
        head = appendPlacementEvent(home, epoch, {
          kind: "hold", reason: "person-local", sourcePlacement: "synced", requestId: hashJSON(["request", i]),
          effectHash: hashJSON(["effect", i]), key: { realm: { scope: "user" }, id: rowHash.slice(0, 32), rowHash },
        }, head, { mutation, assertCurrent: proof.assertCurrent }).record.seal;
      }
    } finally { mutation(); }
  }
  const depth = () => readPlacementJournal(home, epoch).sequence;
  assert.equal(depth(), shape.prior);
  return { home, remote, attest, depth, files: sizes.map(s => s.files), bytes: sizes.map(s => s.bytes) };
}

async function runCell(root: string, shape: Shape, mode: ScreenMode, probes: boolean) {
  const observer = probes ? observePlacement() : undefined;
  const { home, remote, attest, files, bytes, depth } = await prepareFixture(root, shape);
  const { syncMemory } = await import("../src/memory/sync.ts");
  const { openShardStore } = await import("../src/memory/store.ts");
  const { configuredPolicyOptions, policyVersionReader } = await import("../src/memory/config.ts");
  const { deterministicRowScreen } = await import("../src/memory/sync-screen.ts");
  const { SyncProgress } = await import("../src/memory/sync-progress.ts");
  const { placementInventoryProbe: inventory } = await import("../src/memory/sync-placement-journal-storage.ts");
  const { reachableInspectionRowIds } = await import("../test/fakes/sync-placement-inspection.ts");
  const deterministic = deterministicRowScreen(configuredPolicyOptions(home, root));
  const screen = mode === "deterministic" ? deterministic : (row: Record<string, unknown>) => deterministic(row);
  const policyVersion = policyVersionReader(() => home, root);
  const rows = [];
  for (const pass of ["cold", "warm"] as const) {
    const store = openShardStore({ memoryDir: home, user: true, deferPromotions: true });
    try {
      const before = depth(), stats = sample(), load = loadavg()[0]!;
      const progress = new SyncProgress({ intervalMs: 0, sink: event => observer?.phase(event) });
      const scans = inventory.scans, scanMs = inventory.totalMs;
      inventory.enabled = probes;
      let last = performance.now();
      const tick = () => { const now = performance.now(); stats.maxGapMs = Math.max(stats.maxGapMs, now - last); last = now; };
      const timer = setInterval(() => { stats.ticks++; tick(); }, 10);
      observer?.start(stats);
      const cpu = process.cpuUsage(), start = performance.now();
      const result = await syncMemory(store, { remote, visibility: async () => "private", placementAttestation: attest, screen, policyVersion, progress })
        .finally(() => { clearInterval(timer); tick(); inventory.enabled = false; });
      const wallMs = performance.now() - start, used = process.cpuUsage(cpu);
      observer?.stop();
      const realms = result.placementRealms ?? [];
      assert(result.ok && !result.skipped, `sync-${pass}-${result.failure?.cause ?? "unexpected"}`);
      assert.equal(realms.length, 2 * shape.pairs);
      assert(realms.every(row => row.outcome === (pass === "cold" ? "committed" : "not-needed")), "realm outcome");
      assert.equal(reachableInspectionRowIds(remote).length, shape.rows);
      const terminal = progress.snapshot();
      assert.equal(terminal.state, "succeeded");
      if (observer) {
        assert.deepEqual(terminal.proofs, { complete: complete(stats.all), fence: stats.all.fence.count });
        assert.equal(complete(stats.policy), stats.native.complete.count);
        assert.equal(stats.policy.fence.count, stats.native.fence.count);
        assert.equal(stats.policy.body.count, stats.native.callback.count);
        assert(stats.all.git.count && stats.all.scan.count && stats.all.journalRead.count && stats.localIntervals, "empty counter");
        if (pass === "cold") assert.equal(stats.policyRows, shape.rows);
      }
      rows.push({ pass, mode, shape, files, bytes, before, after: depth(), load, cpus: availableParallelism(),
        wallMs, cpuMs: (used.user + used.system) / 1000, proofs: terminal.proofs, inventory: { count: inventory.scans - scans, ms: inventory.totalMs - scanMs },
        ...stats });
    } finally { store.close(); }
  }
  return rows;
}

class MeasurementError extends Error {}

function child<T = Awaited<ReturnType<typeof runCell>>>(args: string[], timeout: number, label: string, retry = "--self-check"): T {
  const failure = (cause: string) => new MeasurementError(`${label} - ${cause}. Rerun bun scripts/measure-placement-sync.ts ${retry}`);
  const temp = mkdtempSync(join(tmpdir(), "placement-child-"));
  try {
    let result;
    try {
      result = Bun.spawnSync([process.execPath, "--no-env-file", ...args], {
        cwd: repo, env: { PATH: process.env.PATH, TMPDIR: temp, HOME: temp, XDG_CONFIG_HOME: temp, AGENTHUB_HOME: temp,
          AMEM_HOME: join(temp, "empty"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
        stdout: "pipe", stderr: "pipe", timeout, stdin: "ignore",
      });
    } catch { throw failure("Cannot start the measurement child. Check the Bun installation"); }
    // Never relay raw child diagnostics or JSON parser errors. Both can contain paths or fixture data.
    if (result.exitedDueToTimeout) throw failure(`Child exceeded ${timeout} ms. Check host load`);
    if (result.signalCode) throw failure(`Child stopped by ${result.signalCode}. Check host limits`);
    if (result.exitCode !== 0) {
      if (result.stderr.toString().split("\n").includes("probe-error")) {
        throw failure("Measurement probe failed. Check the probe anchors and fixture assertions");
      }
      throw failure(`Child startup failed or ended before reporting a result (exit ${result.exitCode}). Check dependencies with bun install`);
    }
    let output;
    try { output = JSON.parse(result.stdout.toString()); }
    catch { throw failure("Malformed child JSON. Check for extra output on stdout"); }
    if (args[1] === "--child" && (!Array.isArray(output) || output.length !== 2 ||
        output[0]?.pass !== "cold" || output[1]?.pass !== "warm")) {
      throw failure("Expected cold and warm results. Check the measurement child's output format");
    }
    return output as T;
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

function selfCheck() {
  assert.throws(() => matrixCases(["singel"]), /Unknown --matrix case "singel".*single/);
  // The #417 benchmark is a separate control for the existing policy timer, not a matrix writer fixture.
  const control = child<{ ok: boolean; evaluations: number }>(
    ["scripts/bench-placement-sync.ts", "--rows", "16", "--roots", "1", "--progress", "--deterministic"],
    120_000, "Policy control (deterministic)",
  );
  if (!control?.ok || !(control.evaluations > 0)) {
    throw new MeasurementError("Policy control (deterministic) returned no evaluations. Check bench-placement-sync.ts and rerun --self-check");
  }
  for (const mode of modes) {
    const runs = ["plain", "observed"].map(kind =>
      child([import.meta.path, "--child", "small", mode, kind], 180_000, `small (${mode}, ${kind})`));
    const outcomes = runs.map(run => run.map(({ pass, before, after }) => ({ pass, before, after })));
    assert.deepEqual(outcomes[0], outcomes[1]);
    console.log(JSON.stringify({ mode, check: "ok", result: runs[1] }));
  }
}

function matrixCases(names: string[]) {
  const choices = Object.keys(shapes);
  const [name, extra] = names;
  if (name === undefined) return choices;
  const unknown = !Object.hasOwn(shapes, name);
  const rejected = unknown ? name : extra;
  if (rejected !== undefined) {
    // Echo a mistyped case name, never a path or arbitrary terminal input.
    const shown = /^[a-zA-Z0-9_-]{0,64}$/.test(rejected) ? JSON.stringify(rejected) : "(redacted)";
    throw new MeasurementError(`${unknown ? "Unknown" : "Extra"} --matrix case ${shown}. Choose one of ${choices.join(", ")} or omit the case to run all`);
  }
  return names;
}

function measurePlacementSync(names: string[]) {
  const stop = Math.min(Date.now() + 90 * 60_000, Number(process.env.AMEM_BENCH_STOP_MS ?? Infinity));
  for (const name of names) {
    for (const trial of [1, 2]) for (const mode of modes) {
      // Cap each child at ten minutes so a stalled trial cannot consume the full 90-minute budget.
      const timeout = Math.min(stop - Date.now(), 600_000);
      const label = `${name} (${mode}, trial ${trial})`;
      if (!(timeout > 0)) throw new MeasurementError(`${label} - matrix time budget unavailable. Check AMEM_BENCH_STOP_MS and rerun --matrix ${name}`);
      const result = child([import.meta.path, "--child", name, mode, "observed"], timeout, label, `--matrix ${name}`);
      for (const row of result) console.log(JSON.stringify({ name, trial, ...row }, (_, v) => typeof v === "number" ? round(v) : v));
    }
  }
}

if (import.meta.main) {
  const [command, name, mode, kind] = process.argv.slice(2);
  if (command === "--self-check" || command === "--matrix") {
    try {
      if (command === "--self-check") selfCheck();
      else measurePlacementSync(matrixCases(process.argv.slice(3)));
    } catch (error) {
      if (!(error instanceof MeasurementError)) throw error;
      console.error(error.message);
      process.exitCode = 1;
    }
  } else if (command === "--child" && name && (name === "small" || Object.hasOwn(shapes, name)) && (mode === "deterministic" || mode === "host")) {
    const root = mkdtempSync(join(tmpdir(), "placement-sync-"));
    try {
      Object.assign(process.env, { HOME: root, AGENTHUB_HOME: root, XDG_CONFIG_HOME: root, AMEM_HOME: join(root, "memory") });
      const result = await runCell(root, name === "small" ? small : shapes[name]!, mode, kind === "observed");
      console.log(JSON.stringify(result, (_, v) => typeof v === "number" ? round(v) : v));
    } catch {
      console.error("probe-error");
      process.exitCode = 1;
    } finally { rmSync(root, { recursive: true, force: true }); }
  } else throw Error("Use --self-check or --matrix [case]");
}
