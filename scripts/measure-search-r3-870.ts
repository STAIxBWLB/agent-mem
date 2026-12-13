// Synthetic #870 investigation only. Run on the remote Linux development host; never point this at a live memory home.
import { Database } from "bun:sqlite";
import { acquireMutation } from "../src/memory/mutation.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { activatePublicPruneView } from "../src/memory/public-prune-activation.ts";
import { captureSyncPlacementContext } from "../src/memory/sync-placement-capture.ts";
import { canonicalJSON, hashJSON } from "../src/memory/generation.ts";
import { readMetrics, type MetricSample } from "../src/memory/metrics.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { ensurePlacementFence } from "../src/memory/sync-placement-journal-storage.ts";
import { planPlacementJournal, preparePlacementJournal, type PlacementJournalPort } from "../src/memory/sync-placement-journal.ts";
import { PLACEMENT_FORMAT, PLACEMENT_SHARDS_SCHEMA } from "../src/memory/sync-placement-format.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BROAD_QUERY = "r3broadneedle";
const EMPTY_QUERY = "r3emptyneedle";
const DAY_MS = 86_400_000;
const round = (value: number) => Math.round(value * 100) / 100;
const mib = (kib: number) => round(kib / 1024);
const p95 = (values: number[]) => {
  if (!values.length) throw Error("search measurement has no samples");
  return round([...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!);
};
const spread = (values: number[]) => ({ min: round(Math.min(...values)), max: round(Math.max(...values)) });
const json = (value: unknown) => canonicalJSON(value) + "\n";
const labels = ["broad", "empty"] as const;
type QueryLabel = typeof labels[number];
const queryText: Record<QueryLabel, string> = { broad: BROAD_QUERY, empty: EMPTY_QUERY };
const allowedEnv = (home: string, root: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "", HOME: root, AMEM_HOME: home, TMPDIR: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
});
function queryRows(args: unknown, label: QueryLabel): number {
  const value = args as { hits?: unknown[] };
  if (!Array.isArray(value.hits) || (label === "broad" && value.hits.length === 0) || (label === "empty" && value.hits.length !== 0)) {
    throw Error(`synthetic ${label} search returned an unexpected hit count`);
  }
  return value.hits.length;
}
function phaseRows(rows: readonly MetricSample[]) {
  return rows.filter(row => row.kind === "mcp-phase").map(row => ({ tool: row.tool, wallMs: row.wallMs, rssMB: row.rssMB, peakRaised: row.peakRaised, shared: row.shared }));
}
function searchRows(rows: readonly MetricSample[]) {
  return rows.filter(row => row.kind === "search" && row.tool === "amem_search").map(row => ({ tool: "amem_search", wallMs: row.wallMs, rssMB: row.rssMB, peakRaised: row.peakRaised, shared: row.shared }));
}
function raisedPhases(rows: readonly MetricSample[]) {
  return [...phaseRows(rows), ...searchRows(rows)].filter(row => row.peakRaised === true).map(row => ({ tool: row.tool, wallMs: row.wallMs, rssMB: row.rssMB }));
}
function metricP95(rows: readonly MetricSample[], field: "wallMs" | "rssMB"): number | null {
  const values = rows.map(row => row[field]).filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return values.length ? p95(values) : null;
}
function metricMax(rows: readonly MetricSample[], field: "wallMs" | "rssMB"): number | null {
  const values = rows.map(row => row[field]).filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return values.length ? round(Math.max(...values)) : null;
}
function phaseSummary(rows: readonly MetricSample[], tool: string) {
  const samples = rows.filter(row => row.kind === "mcp-phase" && row.tool === tool);
  return { samples: samples.length, p95WallMs: metricP95(samples, "wallMs"), p95RssMB: metricP95(samples, "rssMB"), maxRssMB: metricMax(samples, "rssMB"), peakRaised: samples.filter(row => row.peakRaised === true).length };
}
function searchSummary(rows: readonly MetricSample[]) {
  const samples = rows.filter(row => row.kind === "search" && row.tool === "amem_search");
  return { samples: samples.length, p95WallMs: metricP95(samples, "wallMs"), p95RssMB: metricP95(samples, "rssMB"), maxRssMB: metricMax(samples, "rssMB"), peakRaised: samples.filter(row => row.peakRaised === true).length };
}
function peakAttribution(rows: readonly MetricSample[]) {
  const raised = rows.filter(row => row.kind === "mcp-phase" && row.peakRaised === true && typeof row.tool === "string");
  const byTool = new Map<string, MetricSample[]>();
  for (const row of raised) byTool.set(row.tool!, [...(byTool.get(row.tool!) ?? []), row]);
  return [...byTool].map(([tool, samples]) => ({ tool, samples: samples.length, maxRssMB: metricMax(samples, "rssMB"), maxWallMs: metricMax(samples, "wallMs") }));
}
function metricDelta(before: readonly MetricSample[], after: readonly MetricSample[]): MetricSample[] {
  const priorCounts = new Map<string, number>();
  for (const row of before) { const key = JSON.stringify(row); priorCounts.set(key, (priorCounts.get(key) ?? 0) + 1); }
  const added: MetricSample[] = [];
  for (const row of after) {
    const key = JSON.stringify(row), count = priorCounts.get(key) ?? 0;
    if (count > 0) priorCounts.set(key, count - 1);
    else added.push(row);
  }
  return added;
}
function load1(): number {
  const value = Number(readFileSync("/proc/loadavg", "utf8").trim().split(/\s+/)[0]);
  if (!Number.isFinite(value)) throw Error("Linux load average is unavailable");
  return value;
}
function currentCommit(): string {
  const result = Bun.spawnSync(["git", "rev-parse", "HEAD"], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw Error("benchmark commit is unavailable");
  return result.stdout.toString().trim();
}

function rowCounts(totalRows: number, shardCount: number, smoke: boolean): number[] {
  if (smoke) {
    const each = Math.floor(totalRows / shardCount), extra = totalRows % shardCount;
    return Array.from({ length: shardCount }, (_, i) => each + Number(i < extra));
  }
  if (totalRows !== 879_000 || shardCount !== 242) throw Error("full fixture bounds changed unexpectedly");
  const counts = [248_000, 165_000, 85_000];
  const rest = totalRows - counts.reduce((sum, value) => sum + value, 0), shardRest = shardCount - counts.length;
  const each = Math.floor(rest / shardRest), extra = rest % shardRest;
  counts.push(...Array.from({ length: shardRest }, (_, i) => each + Number(i < extra)));
  return counts;
}

async function seedPlacementHome(home: string, cwd: string, projects: readonly string[]): Promise<void> {
  const curated = new MemoryStore({ memoryDir: home, deferPromotions: true });
  try {
    curated.note({ op: "note", project: projects[0]!, scope: "shared", tier: "long", kind: "finding", peer: "person", source: "person", text: "Synthetic shared placement benchmark note.", about: [] });
    for (const project of projects) curated.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", peer: "person", source: "person", text: "Synthetic admitted project benchmark note.", about: [] });
  } finally { curated.close(); }

  const generation = "a".repeat(32);
  const migration = await migrateShards({ memoryDir: home, generation, mode: "apply", authorizedPerson: true, tty: true });
  if (!migration.active) throw Error("synthetic placement home did not migrate");
  await activatePublicPruneView({ memoryDir: home, mode: "apply", authorizedPerson: true, tty: true });
  const port: PlacementJournalPort = {
    attest: () => ({ writers: [{ writerId: "1".repeat(64), version: "0.22.0", pin: "2".repeat(64), publicationFormat: PLACEMENT_FORMAT, compatible: true }], legacySyncQuiesced: true }),
    policyVersion: () => "synthetic-r3",
    authorize: () => true,
  };
  const preview = planPlacementJournal(home, port), { epochHash } = preparePlacementJournal(home, preview, port);
  const oldShards = JSON.parse(readFileSync(join(home, "shards.json"), "utf8")) as Record<string, unknown>;
  const profile = preview.plan.targetProfile;
  writeFileSync(join(home, "profile.json"), json(profile), { mode: 0o600 });
  writeFileSync(join(home, "shards.json"), json({ ...oldShards, schema: PLACEMENT_SHARDS_SCHEMA, selectorRevision: hashJSON(profile), publicationFormat: PLACEMENT_FORMAT, placementHead: epochHash }), { mode: 0o600 });
  const proof = captureSyncPlacementContext(home, port), mutation = acquireMutation(home, home);
  if (!mutation) throw Error("synthetic placement activation could not acquire its home lock");
  try { ensurePlacementFence(home, epochHash, { mutation, assertCurrent: proof.assertCurrent }); }
  finally { mutation(); }
  if (memoryProjectKey(cwd) !== projects[0]) throw Error("synthetic project binding changed");
}

function seedCaptureRows(home: string, projects: readonly string[], counts: readonly number[]) {
  const now = Date.now() - 60_000;
  let rows = 0, bytes = 0;
  for (let shard = 0; shard < projects.length; shard++) {
    const project = projects[shard]!, count = counts[shard]!;
    const capture = new CaptureStore({ memoryDir: home, project });
    const file = join(capture.dir, "capture.db");
    capture.close();
    const db = new Database(file);
    try {
      const insert = db.query("INSERT INTO rows (at, project, agent, event, tool, paths, status, excerpt, bytes, session) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      db.transaction(() => {
        for (let i = 0; i < count; i++) {
          const excerpt = `synthetic ${BROAD_QUERY} placement search row ${shard}:${i}; common retrieval text for bounded recall.`;
          const path = `src/project-${shard}/entry-${i % 97}.ts`;
          insert.run(new Date(now - (i % 90) * DAY_MS - i * 17).toISOString(), project, i % 2 ? "codex" : "claude", "PostToolUse", "Read",
            JSON.stringify([path]), "ok", excerpt, Buffer.byteLength(excerpt), (Math.floor(i / 30) + shard * 100_000).toString(16).padStart(16, "0"));
        }
      })();
      const stored = (db.query("SELECT count(*) AS count FROM rows").get() as { count: number }).count;
      if (stored !== count) throw Error("synthetic capture row count mismatch");
    } finally { db.close(); }
    rows += count;
    bytes += statSync(file).size;
  }
  return { shards: projects.length, rows, databaseBytes: bytes, projectRows: counts[0] };
}

function processRss(pid: number) {
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  const read = (key: string) => {
    const match = new RegExp(`^${key}:\\s+(\\d+)\\s+kB$`, "m").exec(status);
    if (!match) throw Error(`Linux process status lacks ${key}`);
    return Number(match[1]);
  };
  return { rssMB: mib(read("VmRSS")), peakMB: mib(read("VmHWM")) };
}

async function runFreshStdio(cwd: string, home: string, root: string, label: QueryLabel, idleMs: number) {
  const started = performance.now(), cmd = [process.execPath, "--smol", join(import.meta.dir, "../bin/amem.js"), "mcp"];
  const child = Bun.spawn(cmd, { cwd, env: allowedEnv(home, root), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const stderr = new Response(child.stderr).text(), reader = child.stdout.getReader(), decoder = new TextDecoder();
  let buffer = "", sequence = 0;
  const nextLine = async () => {
    for (;;) {
      const end = buffer.indexOf("\n");
      if (end >= 0) { const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); return line; }
      const chunk = await reader.read();
      if (chunk.done) throw Error("fresh stdio MCP ended before its response");
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  };
  const request = async (method: string, params: unknown) => {
    const id = ++sequence;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); child.stdin.flush();
    const response = JSON.parse(await nextLine()) as { id: number; result?: Record<string, unknown>; error?: unknown };
    if (response.id !== id || response.error || !response.result) throw Error(`fresh stdio request failed: ${method}`);
    return response.result;
  };
  let result: { result: Record<string, unknown>; startupMs: number; idle: ReturnType<typeof processRss>; searchMs: number; hits: number } | undefined;
  try {
    await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "search-r3-870", version: "1" } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"); child.stdin.flush();
    const startupMs = performance.now() - started;
    await Bun.sleep(idleMs);
    const idle = processRss(child.pid);
    const searchStarted = performance.now();
    const reply = await request("tools/call", { name: "amem_search", arguments: { query: queryText[label], limit: 20 } });
    const searchMs = performance.now() - searchStarted;
    if (reply.isError === true || !Array.isArray(reply.content)) throw Error("fresh stdio search failed");
    const text = (reply.content as { type: string; text?: string }[]).find(row => row.type === "text")?.text;
    if (typeof text !== "string") throw Error("fresh stdio search response had no result text");
    const payload = JSON.parse(text);
    const hits = queryRows(payload, label);
    result = { result: reply, startupMs: round(startupMs), idle, searchMs: round(searchMs), hits };
  } finally {
    child.stdin.end();
    const exitCode = await child.exited;
    await stderr;
    if (exitCode !== 0) throw Error(`fresh stdio process exited ${exitCode}`);
    reader.releaseLock();
  }
  if (!result) throw Error("fresh stdio search produced no result");
  return result;
}

async function runSharedGroup(cwd: string, home: string, root: string, runs: number, idleMs: number) {
  const script = fileURLToPath(import.meta.url), child = Bun.spawn([process.execPath, "--smol", script, "--shared-child", cwd, home, String(runs), String(idleMs)], {
    cwd, env: allowedEnv(home, root), stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (exitCode !== 0) throw Error(`warm shared child exited ${exitCode}: ${stderr.slice(-300)}`);
  return JSON.parse(stdout) as { startupMs: number; idle: { rssMB: number; peakMB: number }; p95Ms: Record<QueryLabel, number>; hitCounts: Record<QueryLabel, { samples: number; distinctHits: number[] }>; phaseP95: Record<string, ReturnType<typeof phaseSummary>>; searchMetrics: ReturnType<typeof searchSummary>; peakAttribution: ReturnType<typeof peakAttribution> };
}

async function runSharedChild(cwd: string, home: string, runs: number, idleMs: number): Promise<void> {
  const { mcpSessionOptions } = await import("../src/mcp-session.ts");
  const backend = mcpSessionOptions({ version: "0.0.0-bench", skills: false, preload: async () => {} });
  const env = { AMEM_HOME: home, HOME: process.env.HOME ?? cwd };
  const contexts = [{ cwd, env }, { cwd, env }];
  const ready = performance.now();
  await Bun.sleep(idleMs);
  const idle = { rssMB: round(process.memoryUsage().rss / 1048576), peakMB: mib((await import("../src/memory/metrics.ts")).processPeakRssKB() ?? 0) };
  const times: Record<QueryLabel, number[]> = { broad: [], empty: [] }, hitCounts: Record<QueryLabel, number[]> = { broad: [], empty: [] };
  const measuredMetrics: MetricSample[] = [];
  let lastMetrics = readMetrics(home);
  try {
    for (let run = 0; run < runs; run++) {
      for (const label of run % 2 === 0 ? labels : [...labels].reverse()) {
        const started = performance.now();
        const response = await backend.tools.amem_search!({ query: queryText[label], limit: 20 }, contexts[run % 2] as never);
        times[label].push(round(performance.now() - started));
        hitCounts[label].push(queryRows(response, label));
        await Bun.sleep(1); // Let the content-free metric writer drain before the next sample snapshot.
        const current = readMetrics(home);
        measuredMetrics.push(...metricDelta(lastMetrics, current));
        lastMetrics = current;
      }
    }
    await Bun.sleep(200);
    const current = readMetrics(home);
    measuredMetrics.push(...metricDelta(lastMetrics, current));
    const metrics = measuredMetrics;
    console.log(JSON.stringify({ startupMs: round(ready), idle, p95Ms: { broad: p95(times.broad), empty: p95(times.empty) }, spreadMs: { broad: spread(times.broad), empty: spread(times.empty) },
      hitCounts: Object.fromEntries(labels.map(label => [label, { samples: hitCounts[label].length, distinctHits: [...new Set(hitCounts[label])] }])),
      phaseP95: { construct: phaseSummary(metrics, "construct"), preload: phaseSummary(metrics, "preload"), recallPrepare: phaseSummary(metrics, "recall-prepare") },
      searchMetrics: searchSummary(metrics), peakAttribution: peakAttribution(metrics) }));
  } finally { await backend.close?.(); }
}

async function main(): Promise<void> {
  if (process.platform !== "linux") throw Error("Run #870's full memory measurement on the remote Linux development host.");
  const smoke = process.argv.includes("--smoke"), runs = smoke ? 2 : 20, shardCount = smoke ? 8 : 242, totalRows = smoke ? 1_600 : 879_000, idleMs = smoke ? 20 : 100;
  const counts = rowCounts(totalRows, shardCount, smoke), root = mkdtempSync(join(tmpdir(), "amem-search-r3-870-")), cwd = join(root, "project"), home = join(root, "memory");
  mkdirSync(cwd, { recursive: true });
  const project = memoryProjectKey(cwd), projects = [project, ...Array.from({ length: shardCount - 1 }, (_, index) => `example.test/search-r3/project-${String(index + 1).padStart(3, "0")}`)];
  try {
    await seedPlacementHome(home, cwd, projects);
    const fixture = seedCaptureRows(home, projects, counts);
    const groups: Record<string, unknown> = {};
    const metricsFile = join(home, "metrics.jsonl");
    for (const contention of [false, true]) {
      const release = contention ? acquireMutation(join(home, "user"), home) : undefined;
      if (contention && !release) throw Error("synthetic user-batch contention could not be acquired");
      try {
        for (const mode of ["warm-shared", "fresh-stdio"] as const) {
          const scenarioLoad1Start = load1();
          rmSync(metricsFile, { force: true });
          if (mode === "warm-shared") {
            const measured = await runSharedGroup(cwd, home, root, runs, idleMs);
            groups[`${mode}-${contention ? "contended" : "clear"}`] = { ...measured, scenario: { host: process.env.AMEM_BENCH_HOST ?? "unspecified", image: process.env.AMEM_BENCH_IMAGE ?? "unspecified", load1Start: scenarioLoad1Start, load1End: load1() } };
          } else {
            const samples: Record<QueryLabel, { startupMs: number; idle: { rssMB: number; peakMB: number }; searchMs: number; hits: number }[]> = { broad: [], empty: [] };
            const freshMetrics: MetricSample[] = [];
            for (let run = 0; run < runs; run++) {
              for (const label of run % 2 === 0 ? labels : [...labels].reverse()) {
                const before = readMetrics(home), sample = await runFreshStdio(cwd, home, root, label, idleMs);
                samples[label].push(sample);
                freshMetrics.push(...metricDelta(before, readMetrics(home)));
              }
            }
            const startup = phaseRows(freshMetrics).filter(row => row.tool === "startup"), constructs = phaseRows(freshMetrics).filter(row => row.tool === "construct");
            groups[`${mode}-${contention ? "contended" : "clear"}`] = {
              p95Ms: Object.fromEntries(labels.map(label => [label, p95(samples[label].map(row => row.searchMs))])),
              spreadMs: Object.fromEntries(labels.map(label => [label, spread(samples[label].map(row => row.searchMs))])),
              startupP95Ms: p95(samples.broad.concat(samples.empty).map(row => row.startupMs)),
              idleRssP95MiB: p95(samples.broad.concat(samples.empty).map(row => row.idle.rssMB)),
              idlePeakP95MiB: p95(samples.broad.concat(samples.empty).map(row => row.idle.peakMB)),
              hitCounts: Object.fromEntries(labels.map(label => [label, { samples: samples[label].length, distinctHits: [...new Set(samples[label].map(row => row.hits))] }])),
              phaseP95: { startup: phaseSummary(freshMetrics, "startup"), construct: phaseSummary(freshMetrics, "construct"), preload: phaseSummary(freshMetrics, "preload"), recallPrepare: phaseSummary(freshMetrics, "recall-prepare") },
              searchMetrics: searchSummary(freshMetrics), peakAttribution: peakAttribution(freshMetrics),
              constructPhaseSamples: constructs.length, startupPhaseSamples: startup.length,
              scenario: { host: process.env.AMEM_BENCH_HOST ?? "unspecified", image: process.env.AMEM_BENCH_IMAGE ?? "unspecified", load1Start: scenarioLoad1Start, load1End: load1() },
            };
          }
        }
      } finally { release?.(); }
    }
    console.log(JSON.stringify({ issue: 870, commit: currentCommit(), bun: Bun.version, host: process.env.AMEM_BENCH_HOST ?? "unspecified", image: process.env.AMEM_BENCH_IMAGE ?? "unspecified", r3PeakBudgetMiB: 200,
      fixture: { ...fixture, projectRealms: shardCount, userRealm: 1, largeProjectRows: counts.slice(0, 3) }, runsPerQuery: runs,
      phases: ["startup", "idle", "construct", "recall-prepare", "completed amem_search"], groups }, null, 2));
  } finally { rmSync(root, { recursive: true, force: true }); }
}

if (process.argv[2] === "--shared-child") {
  const [cwd, home, runs, idleMs] = process.argv.slice(3);
  if (!cwd || !home || !runs || !idleMs) throw Error("shared child needs cwd, isolated home, runs and idle milliseconds");
  await runSharedChild(cwd, home, Number(runs), Number(idleMs));
} else {
  await main();
}
