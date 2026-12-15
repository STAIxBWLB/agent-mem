/**
 * #925: memory across a multi-publication placement sync, on synthetic homes and local bare remotes only.
 *
 *   bun scripts/measure-placement-memory.ts --matrix [--runs 3] [--scenario <name>[,<name>]] [--no-sample] [--sample-ms 50]
 *
 * For every run the orchestrator builds a new fixture in its own process (`--prepare`; a placement home binds its own
 * path, so a prepared home cannot be copied), then measures every pass in a fresh child (`--child`): first publication, unchanged second pass, then one small update (the update
 * note is appended by a separate fixture child). The fixture builder and an earlier pass therefore cannot set a measured
 * child's process peak. A child prints one content-free JSON line: counts, bytes, wall time, readings and outcomes.
 *
 * Readings (MiB): `rss` is the current resident set (process.memoryUsage().rss), `heap` is JS heap in use (heapUsed),
 * `peak` uses the child's own VmHWM on Linux. Elsewhere a maxRSS that never exceeds its starting value is flagged.
 * Compare `rss` after each completed publication and after return to assess retention.
 * Readings are taken at process start, after the store opens, at each progress phase entry, at each completed
 * publication, at return, after close and after a forced GC. `--no-sample` drops the interval sampler only.
 * No production code is instrumented: readings come from the package's own SyncProgress sink.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { processImageRssKB } from "../src/hook-resources.ts";
import { realPath } from "../src/memory/platform.ts";
import type { PlacementJournalPort } from "../src/memory/sync-placement-journal.ts";

const mib = (bytes: number) => Math.round(bytes / 1048576 * 10) / 10;
const usage = () => { const m = process.memoryUsage(); return { rss: mib(m.rss), heap: mib(m.heapUsed) }; };
const argv = process.argv, has = (flag: string) => argv.includes(flag);
const value = (flag: string) => { const at = argv.indexOf(flag); return at < 0 ? undefined : argv[at + 1]; };
const self = fileURLToPath(import.meta.url);

/** Notes per project realm, in realm order (project keys sort by index), plus one shared realm. */
interface Shape { realms: number[]; shared: number; rowBytes: number }
const TOTAL = Number(has("--total") ? value("--total") : 2600), BYTES = Number(value("--row-bytes") ?? 1000);
if (!Number.isSafeInteger(TOTAL) || TOTAL < 1) throw Error("--total must be a positive safe integer");
function splitRows(total: number, parts: number): number[] {
  const base = Math.floor(total / parts), remainder = total % parts;
  return Array.from({ length: parts }, (_, i) => base + (i < remainder ? 1 : 0));
}
function oneLarge(fraction: number, at: number): number[] {
  const large = Math.round(TOTAL * fraction), realms = splitRows(TOTAL - large, 12);
  realms.splice(at, 0, large);
  return realms;
}
const SCENARIOS: Record<string, Shape> = {
  // The #450 default inventory (22 project realms x 20 notes, 200-byte rows), measured in isolated children.
  "baseline-22x20": { realms: Array<number>(22).fill(20), shared: 20, rowBytes: 200 },
  // Equal rows and bytes, different partitioning.
  "equal-1x": { realms: [TOTAL], shared: 0, rowBytes: BYTES },
  "equal-13x": { realms: splitRows(TOTAL, 13), shared: 0, rowBytes: BYTES },
  // Thirteen project realms with one large batch of varying size and position.
  "large-half-first": { realms: oneLarge(0.5, 0), shared: 0, rowBytes: BYTES },
  "large-half-middle": { realms: oneLarge(0.5, 6), shared: 0, rowBytes: BYTES },
  "large-half-last": { realms: oneLarge(0.5, 12), shared: 0, rowBytes: BYTES },
  "large-quarter-last": { realms: oneLarge(0.25, 12), shared: 0, rowBytes: BYTES },
  "large-0.85-last": { realms: oneLarge(0.85, 12), shared: 0, rowBytes: BYTES },
};

if (has("--prepare")) await prepare(value("--prepare")!, JSON.parse(value("--shape")!) as Shape);
else if (has("--update")) await appendUpdate(value("--update")!);
else if (has("--child")) await child(value("--child")!, value("--pass")!);
else if (has("--matrix")) matrix();
else { console.error("usage: bun scripts/measure-placement-memory.ts --matrix [--runs 3] [--scenario a,b] [--no-sample] [--total 2600] [--row-bytes 1000]"); process.exit(2); }

function project(index: number) { return `example.test/measure/memory-${String(index).padStart(2, "0")}`; }

async function port(): Promise<PlacementJournalPort> {
  const { PLACEMENT_FORMAT } = await import("../src/memory/sync-placement-format.ts");
  return { attest: () => ({ writers: [{ writerId: "1".repeat(64), version: "0.22.0", pin: "2".repeat(64), publicationFormat: PLACEMENT_FORMAT, compatible: true }], legacySyncQuiesced: true }),
    policyVersion: () => "measure", authorize: () => true };
}

/** Same fixture path as measure-placement-inventory.ts, with a parameterized shape. */
async function prepare(root: string, shape: Shape) {
  const { MemoryStore } = await import("../src/memory/store.ts"), { memoryGitSync } = await import("../src/memory/platform.ts");
  const { canonicalJSON, hashJSON } = await import("../src/memory/generation.ts"), { migrateShards } = await import("../src/memory/shard-migration.ts");
  const { activatePublicPruneView } = await import("../src/memory/public-prune-activation.ts"), { captureSyncPlacementContext } = await import("../src/memory/sync-placement-capture.ts");
  const { planPlacementJournal, preparePlacementJournal } = await import("../src/memory/sync-placement-journal.ts"), { acquireMutation } = await import("../src/memory/mutation.ts");
  const { ensurePlacementFence } = await import("../src/memory/sync-placement-journal-storage.ts"), { PLACEMENT_FORMAT, PLACEMENT_SHARDS_SCHEMA } = await import("../src/memory/sync-placement-format.ts");
  const home = join(root, "memory"), remote = join(root, "remote.git"), json = (v: unknown) => canonicalJSON(v) + "\n";
  if (memoryGitSync(["init", "--bare", "-q", remote], { encoding: "utf8" }).status !== 0) throw Error("bare remote init failed");
  const pad = (prefix: string) => (prefix + " " + "z".repeat(shape.rowBytes)).slice(0, Math.max(prefix.length, shape.rowBytes));
  const seed = new MemoryStore({ memoryDir: home, deferPromotions: true });
  try {
    for (let i = 0; i < shape.shared; i++) seed.note({ op: "note", project: project(0), scope: "shared", tier: "long", kind: "finding", peer: "person", source: "person", text: pad(`shared ${i}`), about: [] });
    shape.realms.forEach((count, r) => { for (let i = 0; i < count; i++) seed.note({ op: "note", project: project(r), scope: "project", tier: "long", kind: "finding", peer: "person", source: "person", text: pad(`note ${r} ${i}`), about: [] }); });
  } finally { seed.close(); }
  await migrateShards({ memoryDir: home, generation: "c".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
  await activatePublicPruneView({ memoryDir: home, mode: "apply", authorizedPerson: true, tty: true });
  const p = await port(), preview = planPlacementJournal(home, p), { epochHash } = preparePlacementJournal(home, preview, p);
  const oldShards = JSON.parse(readFileSync(join(home, "shards.json"), "utf8")), profile = preview.plan.targetProfile;
  writeFileSync(join(home, "profile.json"), json(profile), { mode: 0o600 });
  writeFileSync(join(home, "shards.json"), json({ ...oldShards, schema: PLACEMENT_SHARDS_SCHEMA, selectorRevision: hashJSON(profile), publicationFormat: PLACEMENT_FORMAT, placementHead: epochHash }), { mode: 0o600 });
  const proof = captureSyncPlacementContext(home, p), mutation = acquireMutation(home, home); if (!mutation) throw Error("home mutation unavailable");
  try { ensurePlacementFence(home, epochHash, { mutation, assertCurrent: proof.assertCurrent }); } finally { mutation(); }
  const rows = captureSyncPlacementContext(home, p).rows;
  if (rows.size !== shape.shared + shape.realms.reduce((a, b) => a + b, 0)) throw Error("captured row count differs from fixture shape");
  const sourceBytes = [...rows.values()].reduce((sum, row) => sum + Buffer.byteLength(canonicalJSON(row.row)), 0);
  console.log(JSON.stringify({ prepared: true, rows: rows.size, sourceBytes }));
}

/** One small update in the first project realm, written by its own process so it never sets a measured peak. */
async function appendUpdate(root: string) {
  const { openShardStore } = await import("../src/memory/store.ts");
  const store = openShardStore({ memoryDir: join(root, "memory"), project: project(0), deferPromotions: true });
  try { store.note({ op: "note", project: project(0), scope: "project", tier: "long", kind: "finding", peer: "person", source: "person", text: "update note", about: [] }); } finally { store.close(); }
  console.log(JSON.stringify({ updated: 1 }));
}

async function child(root: string, pass: string) {
  // Linux maxRSS can include the launcher before exec. Never switch counters mid-pass.
  let missingPeak = false, highestKB = 0;
  function peakKB(): number {
    const kb = process.platform === "linux" ? processImageRssKB("self") : process.resourceUsage().maxRSS;
    // SyncProgress drops a throwing sink. Surface a lost reading again at return.
    if (missingPeak || kb === undefined || !Number.isFinite(kb) || kb <= 0) {
      missingPeak = true;
      throw Error("placement child peak RSS unavailable");
    }
    // A later /proc reading can be lower than a peak already seen at a phase boundary.
    highestKB = Math.max(highestKB, kb);
    return highestKB;
  }
  const reading = (kb = peakKB()) => ({ ...usage(), peak: mib(kb * 1024) });
  const startKB = peakKB(), startReading = reading(startKB);
  const { openShardStore } = await import("../src/memory/store.ts"), { syncMemory } = await import("../src/memory/sync.ts"), { SyncProgress } = await import("../src/memory/sync-progress.ts");
  const p = await port(), home = join(root, "memory"), remote = join(root, "remote.git");
  const imported = reading(), started = performance.now(), at = () => Math.round(performance.now() - started);
  const marks: { at: number; event: string; completed?: number; rss: number; heap: number; peak: number }[] = [];
  const samples: { at: number; rss: number; heap: number }[] = [];
  const sampleMs = Number(value("--sample-ms") ?? 50), sampler = has("--no-sample") ? undefined : setInterval(() => samples.push({ at: at(), ...usage() }), sampleMs);
  const store = openShardStore({ memoryDir: home, user: true, deferPromotions: true });
  marks.push({ at: at(), event: "store-open", ...reading() });
  let phase = "", completed = -1;
  const progress = new SyncProgress({ intervalMs: 0, sink: s => {
    if (s.phase !== phase) { phase = s.phase; marks.push({ at: at(), event: `phase:${s.phase}`, ...(s.inventory ? { completed: s.inventory.completed } : {}), ...reading() }); }
    if (s.inventory && s.inventory.completed !== completed) { completed = s.inventory.completed; if (completed > 0) marks.push({ at: at(), event: "publication-completed", completed, ...reading() }); }
  } });
  let result;
  try {
    result = await syncMemory(store, { remote, visibility: async () => "private" as const, placementAttestation: p.attest, policyVersion: p.policyVersion!, progress });
    marks.push({ at: at(), event: "returned", ...reading() });
  } finally { store.close(); }
  const wallMs = at();
  if (sampler) clearInterval(sampler);
  marks.push({ at: at(), event: "closed", ...reading() });
  Bun.gc(true);
  marks.push({ at: at(), event: "after-gc", ...reading() });
  const outcomes: Record<string, number> = {};
  for (const item of result.placementRealms ?? []) outcomes[item.outcome] = (outcomes[item.outcome] ?? 0) + 1;
  const finalKB = peakKB(), peak = mib(finalKB * 1024), samplePeak = samples.reduce((m, s) => Math.max(m, s.rss), 0);
  const peakUncertain = process.platform !== "linux" && finalKB <= startKB;
  console.log(JSON.stringify({ pass, ok: result.ok, error: result.ok ? undefined : "sync failed", realms: (result.placementRealms ?? []).length,
    publications: Math.max(0, ...(result.placementRealms ?? []).map(item => item.publication ?? 0)), outcomes, wallMs,
    start: startReading, imported, peak, ...(peakUncertain ? { peakUncertain } : {}),
    sampledRssMax: sampler ? samplePeak : null, sampleCount: samples.length, marks }));
}

/**
 * Hash [ref, published row count] pairs in ref-name order. Realm refs are stable across fixture homes,
 * while the row files contain each home's machine identity and timestamps.
 */
function remoteDigest(remote: string): string {
  // Any failed git inspection throws, so the run records a failure instead of comparing an empty summary.
  const git = (...args: string[]) => {
    const out = spawnSync("git", ["-C", remote, ...args], { encoding: "utf8", maxBuffer: 1 << 30 });
    if (out.status !== 0 || out.error) throw Error(`remote inspection failed: git ${args[0]} exited ${out.status}`);
    return out.stdout;
  };
  const refs = git("for-each-ref", "--format=%(refname)").trim().split("\n").filter(Boolean);
  if (!refs.length) throw Error("remote inspection found no published ref");
  const pairs = refs.sort().map(ref => {
    const paths = git("ls-tree", "-r", "--name-only", ref).trim().split("\n").filter(path => path.startsWith("rows/"));
    const count = paths.reduce((sum, path) => sum + git("show", `${ref}:${path}`).split("\n").filter(Boolean).length, 0);
    return [ref, count];
  });
  return createHash("sha256").update(JSON.stringify(pairs)).digest("hex");
}

function matrix() {
  const runs = Number(value("--runs") ?? 3), wanted = value("--scenario")?.split(",") ?? Object.keys(SCENARIOS), extra = has("--no-sample") ? ["--no-sample"] : value("--sample-ms") ? ["--sample-ms", value("--sample-ms")!] : [];
  const bun = process.execPath, run = (args: string[]) => {
    const out = spawnSync(bun, [self, ...args], { encoding: "utf8", maxBuffer: 256 << 20 });
    if (out.status !== 0) throw Error(`child ${args[0]} exited ${out.status}: ${out.stderr.trim().split("\n").slice(-3).join(" | ")}`);
    return JSON.parse(out.stdout.trim().split("\n").at(-1)!);
  };
  const git = spawnSync("git", ["rev-parse", "--short=12", "HEAD"], { encoding: "utf8", cwd: join(self, "..") }).stdout?.trim() ?? "";
  const loadavg = (() => { try { return readFileSync("/proc/loadavg", "utf8").trim().split(" ").slice(0, 3).join(" "); } catch { return null; } })();
  console.log(JSON.stringify({ environment: { bun: Bun.version, revision: git, platform: `${process.platform}-${process.arch}`, loadavg, runs, sampling: has("--no-sample") ? "off" : `${value("--sample-ms") ?? 50} ms`, total: TOTAL, rowBytes: BYTES } }));
  for (const name of wanted) {
    const shape = SCENARIOS[name]; if (!shape) throw Error(`unknown scenario ${name}`);
    {
      // The user realm always publishes (the shared notes land there), so it counts as one realm.
      const expected = shape.realms.length + 1, digests: string[] = [], firstPublications: number[] = [];
      for (let i = 0; i < runs; i++) {
        // A placement home binds its own path, so it cannot be copied: each run builds its fixture in a separate process.
        const root = realPathTmp(`amem-925-run-`);
        try {
          if (shape.realms.includes(0)) throw Error(`--total ${TOTAL} is too small to populate every project realm in ${name}`);
          const prepared = run(["--prepare", root, "--shape", JSON.stringify(shape)]);
          if (name !== "baseline-22x20" && prepared.rows !== TOTAL) throw Error("captured row count differs from --total");
          const first = run(["--child", root, "--pass", "first", ...extra]); const digest = remoteDigest(join(root, "remote.git"));
          const unchanged = run(["--child", root, "--pass", "no-change", ...extra]); const unchangedDigest = remoteDigest(join(root, "remote.git"));
          run(["--update", root]);
          const update = run(["--child", root, "--pass", "update", ...extra]); const finalDigest = remoteDigest(join(root, "remote.git"));
          const checks = { firstOk: first.ok && first.realms === expected && (first.outcomes.committed ?? 0) === expected
              && first.publications === Math.ceil(expected / 2),
            unchangedOk: unchanged.ok && (unchanged.outcomes.committed ?? 0) === 0 && unchangedDigest === digest,
            // One appended note republishes its project realm; the user realm was observed to republish with it (2 committed).
            updateOk: update.ok && [1, 2].includes(update.outcomes.committed ?? 0) && (update.outcomes["not-needed"] ?? 0) === expected - (update.outcomes.committed ?? 0) && finalDigest !== digest };
          if (checks.firstOk) firstPublications.push(first.publications);
          // Final records are the remote after the update pass; equivalence across runs compares these, from passing runs only.
          if (checks.firstOk && checks.unchangedOk && checks.updateOk) digests.push(finalDigest); else process.exitCode = 1;
          for (const pass of [first, unchanged, update]) console.log(JSON.stringify({ scenario: name, run: i + 1, rows: prepared.rows, sourceBytes: prepared.sourceBytes, expectedRealms: expected, ...pass }));
          console.log(JSON.stringify({ scenario: name, run: i + 1, checks, firstDigest: digest, finalDigest }));
        } catch (error) { process.exitCode = 1; console.log(JSON.stringify({ scenario: name, run: i + 1, failure: error instanceof Error ? error.message : String(error) })); }
        finally { rmSync(root, { recursive: true, force: true }); }
      }
      const equivalentFinalRecords = new Set(digests).size === 1 && digests.length === runs;
      const consistentPublications = new Set(firstPublications).size === 1 && firstPublications.length === runs;
      if (!equivalentFinalRecords || !consistentPublications) process.exitCode = 1;
      console.log(JSON.stringify({ scenario: name, publications: consistentPublications ? firstPublications[0] : null,
        consistentPublications, equivalentFinalRecords }));
    }
  }
}

function realPathTmp(prefix: string) { return realPath(mkdtempSync(join(tmpdir(), prefix))); }
