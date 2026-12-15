// Synthetic #870 investigation only. Run on the remote Linux development host; never point this at a live memory home.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { acquireMutation } from "../src/memory/mutation.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { activatePublicPruneView } from "../src/memory/public-prune-activation.ts";
import { captureSyncPlacementContext } from "../src/memory/sync-placement-capture.ts";
import { canonicalJSON, hashJSON } from "../src/memory/generation.ts";
import { readMetrics, type MetricSample } from "../src/memory/metrics.ts";
import { realPath } from "../src/memory/platform.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { MemoryStore, openExistingShardStore } from "../src/memory/store.ts";
import { ensurePlacementFence } from "../src/memory/sync-placement-journal-storage.ts";
import { planPlacementJournal, preparePlacementJournal, type PlacementJournalPort } from "../src/memory/sync-placement-journal.ts";
import { PLACEMENT_FORMAT, PLACEMENT_SHARDS_SCHEMA } from "../src/memory/sync-placement-format.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CapturePhases } from "./measure-search-r3-870-child.ts";

const capturePhases = process.argv.includes("--capture-phases");
const pairedCapture = process.argv[2] === "--paired-capture";
const captureClock = Date.parse("2026-12-15T00:00:00Z");
const preload = (root: string) => capturePhases || pairedCapture ? ["--preload", join(root, "capture-probe.ts")] : [];
const digest = (result: unknown) => createHash("sha256").update(JSON.stringify(result)).digest("hex");
const BROAD_QUERY = "r3broadneedle";
const SELECTIVE_QUERY = "r3selectiveneedle";
const EMPTY_QUERY = "r3emptyneedle";
const DAY_MS = 86_400_000;
const round = (value: number) => Math.round(value * 100) / 100;
const mib = (kib: number) => round(kib / 1024);
const p95 = (values: number[]) => {
  if (!values.length) throw Error("search measurement has no samples");
  return round([...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!);
};
const json = (value: unknown) => canonicalJSON(value) + "\n";
const labels = ["broad", "selective", "empty"] as const;
type QueryLabel = typeof labels[number] | "curated";
const queryText: Record<QueryLabel, string> = { broad: BROAD_QUERY, selective: SELECTIVE_QUERY, empty: EMPTY_QUERY, curated: "r3curatedneedle" };
const allowedEnv = (home: string, root: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "", HOME: root, AMEM_HOME: home, TMPDIR: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
});
function queryRows(args: unknown, label: QueryLabel, project: string): number {
  const value = args as { engine?: string; hits?: { source: string; capture?: { project: string } }[] };
  if (value.engine !== "fts5" || !Array.isArray(value.hits) || value.hits.length > 20
    || (label === "empty") !== (value.hits.length === 0) || value.hits.some(hit => label === "curated" ? hit.source !== "curated" : hit.capture?.project !== project)) {
    throw Error(`synthetic ${label} search returned an unexpected hit count`);
  }
  return value.hits.length;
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
type Call = { label: QueryLabel; searchMs: number; hits: number; responsePeakMiB: number; phases?: CapturePhases; digest?: string; maxIdleMs?: number };
type Session = { observations?: unknown; startupMs: number; idle: ReturnType<typeof processRss>; calls: Call[] };

function order(run: number) {
  const first = run % labels.length;
  return [...labels.slice(first), ...labels.slice(0, first)];
}

function attachPhases(root: string, session: Session, matches: Record<typeof labels[number], number>, shared: boolean) {
  const file = join(root, "capture-times.json");
  const rows = JSON.parse(readFileSync(file, "utf8")) as CapturePhases[];
  rmSync(file);
  if (rows.length !== session.calls.length) throw Error("capture timing count mismatch");
  for (const [index, call] of session.calls.entries()) {
    const row = rows[index]!;
    if (call.label === "curated" || row.candidates !== matches[call.label] || row.screened !== row.candidates
      || row.appended !== row.candidates || call.hits !== (row.candidates ? 20 : 0)
      || row.constructs !== Number(!shared || index === 0 || index === labels.length)
      || Object.values(row).some(value => !Number.isFinite(value) || value < 0)) throw Error("unexpected capture phase counts");
    call.phases = row;
  }
}

function summarize(sessions: Session[], metrics: MetricSample[], runs: number) {
  const searches = metrics.filter(row => row.kind === "search" && row.tool === "amem_search");
  const calls = sessions.flatMap(session => session.calls);
  if (searches.length !== calls.length || calls.length !== runs * labels.length) throw Error("search telemetry count mismatch");
  // One writer at a time. Match in completion order, after the child has drained and exited.
  const samples = calls.map((call, index) => {
    const sample = searches[index]!;
    if (sample.rssMB === undefined || !Number.isFinite(sample.rssMB)) throw Error("missing completed search RSS");
    return { ...call, ...(capturePhases ? { toolMs: round(sample.wallMs!) } : {}),
      searchPeakMiB: round(sample.rssMB), peakRaised: sample.peakRaised, shared: sample.shared === true };
  });
  return {
    samples,
    ...(capturePhases ? { medianMs: Object.fromEntries(labels.map(label => [label, round(median(samples.filter(row => row.label === label).map(row => row.searchMs)))])) } : {}),
    p95Ms: Object.fromEntries(labels.map(label => [label, p95(samples.filter(row => row.label === label).map(row => row.searchMs))])),
    startupP95Ms: p95(sessions.map(session => session.startupMs)),
    idleRssP95MiB: p95(sessions.map(session => session.idle.rssMB)),
    idlePeakP95MiB: p95(sessions.map(session => session.idle.peakMB)),
    phaseP95: Object.fromEntries(["startup", "idle-gap", "preload", "construct", "recall-prepare", "on-emitted"].map(tool => [tool, phaseSummary(metrics, tool)])),
    searchMetrics: searchSummary(metrics),
  };
}

function load1(): number {
  const value = Number(readFileSync("/proc/loadavg", "utf8").trim().split(/\s+/)[0]);
  if (!Number.isFinite(value)) throw Error("Linux load average is unavailable");
  return value;
}
function currentCommit(): string {
  // dot remote run mirrors the worktree without its Git metadata.
  if (process.env.AMEM_BENCH_COMMIT && /^[a-f0-9]{40}$/.test(process.env.AMEM_BENCH_COMMIT)) return process.env.AMEM_BENCH_COMMIT;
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

async function seedShards(home: string, projects: readonly string[]): Promise<void> {
  const curated = new MemoryStore({ memoryDir: home, deferPromotions: true });
  try {
    curated.note({ op: "note", project: projects[0]!, scope: "shared", tier: "long", kind: "finding", peer: "person", source: "person", text: "Synthetic shared placement benchmark note.", about: [] });
    for (const project of projects) curated.note({ op: "note", project, scope: "project", tier: "long", kind: "finding", peer: "person", source: "person", text: "Synthetic admitted project benchmark note.", about: [] });
  } finally { curated.close(); }

  const generation = "a".repeat(32);
  const migration = await migrateShards({ memoryDir: home, generation, mode: "apply", authorizedPerson: true, tty: true });
  if (!migration.active) throw Error("synthetic placement home did not migrate");
  await activatePublicPruneView({ memoryDir: home, mode: "apply", authorizedPerson: true, tty: true });
}

async function seedPlacementHome(home: string, cwd: string, projects: readonly string[]): Promise<void> {
  await seedShards(home, projects);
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

function seedCaptureRows(home: string, projects: readonly string[], counts: readonly number[], now = Date.now() - 60_000) {
  const databaseSizes: number[] = [];
  const padding = " Compare the stored project records and retrieval results after refreshing the session index.".repeat(24);
  const matches: Record<typeof labels[number], number> = { broad: 0, selective: 0, empty: 0 };
  let rows = 0, minBytes = Infinity, maxBytes = 0;
  for (let shard = 0; shard < projects.length; shard++) {
    const project = projects[shard]!, count = counts[shard]!;
    const capture = new CaptureStore({ memoryDir: home, project });
    const file = join(capture.dir, "capture.db");
    // Include the production MCP index in the measured database sizes before any timed read.
    try {
      if (capture.readPage({ project, query: EMPTY_QUERY, limit: 1 }).engine !== "fts5") throw Error("synthetic MCP index unavailable");
    } finally { capture.close(); }
    // Calibrated with both FTS indexes. Cycle through length buckets independently of the 1-in-40 marker.
    const maxLength = [1650, 1820, 1300][shard] ?? 1200;
    const db = new Database(file);
    try {
      const insert = db.query("INSERT INTO rows (at, project, agent, event, tool, paths, status, excerpt, bytes, session) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      db.transaction(() => {
        for (let i = 0; i < count; i++) {
          const length = 384 + Math.floor(((i * 631 + shard) % 1009) * (maxLength - 384) / 1008);
          const excerpt = (`synthetic ${BROAD_QUERY} ${i % 40 === 0 ? SELECTIVE_QUERY : ""} placement search row ${shard}:${i}.` + padding).slice(0, length);
          minBytes = Math.min(minBytes, length);
          maxBytes = Math.max(maxBytes, length);
          const path = `src/project-${shard}/entry-${i % 97}.ts`;
          insert.run(new Date(now - (i % 90) * DAY_MS - i * 17).toISOString(), project, i % 2 ? "codex" : "claude", "PostToolUse", "Read",
            JSON.stringify([path]), "ok", excerpt, Buffer.byteLength(excerpt), (Math.floor(i / 30) + shard * 100_000).toString(16).padStart(16, "0"));
        }
      })();
      const stored = (db.query("SELECT count(*) AS count FROM rows").get() as { count: number }).count;
      if (stored !== count) throw Error("synthetic capture row count mismatch");
      if (shard === 0) {
        const countMatches = db.query("SELECT count(*) AS n FROM mcp_fts WHERE mcp_fts MATCH ?");
        for (const label of labels) matches[label] = (countMatches.get(queryText[label]) as { n: number }).n;
        if (matches.broad !== count || matches.selective !== Math.ceil(count / 40) || matches.empty !== 0) throw Error("fixture match count mismatch");
      }
    } finally { db.close(); }
    rows += count;
    databaseSizes.push(statSync(file).size);
  }
  if (counts[0]! > counts[1]! && databaseSizes[0] !== Math.max(...databaseSizes)) throw Error("queried project is not the largest");
  const databaseBytes = databaseSizes.reduce((a, b) => a + b, 0);
  const largeDatabaseBytes = databaseSizes.slice(0, 3);
  return { shards: projects.length, rows, databaseBytes, largeDatabaseBytes, projectRows: counts[0], matches, minBytes, maxBytes };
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

function lines(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader(), decoder = new TextDecoder();
  let buffer = "";
  return async () => {
    for (;;) {
      const end = buffer.indexOf("\n");
      if (end >= 0) { const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); return line; }
      const chunk = await reader.read();
      if (chunk.done) throw Error("MCP child ended before its response");
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  };
}

async function runFreshStdio(cwd: string, home: string, root: string, project: string, label: QueryLabel, idleMs: number, script = import.meta.path): Promise<Session> {
  const started = performance.now(), cmd = [process.execPath, "--smol", ...preload(root), resolve(script, "../../bin/amem.js"), "mcp"];
  const child = Bun.spawn(cmd, { cwd, env: allowedEnv(home, root), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const stderr = new Response(child.stderr).text(), nextLine = lines(child.stdout);
  let sequence = 0;
  const request = async (method: string, params: unknown) => {
    const id = ++sequence;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); child.stdin.flush();
    const response = JSON.parse(await nextLine()) as { id: number; result?: Record<string, unknown>; error?: unknown };
    if (response.id !== id || response.error || !response.result) throw Error(`fresh stdio request failed: ${method}`);
    return response.result;
  };
  try {
    await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "search-r3-870", version: "1" } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"); child.stdin.flush();
    const startupMs = performance.now() - started;
    await Bun.sleep(idleMs);
    const idle = processRss(child.pid);
    const searchStarted = performance.now();
    const reply = await request("tools/call", { name: "amem_search", arguments: { query: queryText[label], limit: 20 } });
    const searchMs = round(performance.now() - searchStarted), responsePeakMiB = processRss(child.pid).peakMB;
    if (reply.isError === true || !Array.isArray(reply.content))
      throw Error(JSON.stringify(reply).includes("read_busy") ? "fresh stdio read_busy" : "fresh stdio search failed");
    const text = (reply.content as { type: string; text?: string }[]).find(row => row.type === "text")?.text;
    if (typeof text !== "string") throw Error("fresh stdio search response had no result text");
    const payload = JSON.parse(text);
    const hits = queryRows(payload, label, project);
    await Bun.sleep(50); // Give the asynchronous telemetry writer time to drain before EOF.
    return { startupMs: round(startupMs), idle, calls: [{ label, searchMs, hits, responsePeakMiB, ...(pairedCapture ? { digest: digest(payload) } : {}) }] };
  } finally {
    child.stdin.end();
    const exitCode = await child.exited;
    await stderr;
    if (exitCode !== 0) throw Error(`fresh stdio process exited ${exitCode}`);
  }
}

async function runSharedGroup(cwd: string, home: string, root: string, runs: number, idleMs: number, first?: QueryLabel, script = fileURLToPath(import.meta.url), trace = false) {
  const flags = trace ? ["--preload", join(root, "catch-up-probe.ts")] : preload(root);
  const child = Bun.spawn([process.execPath, "--smol", ...flags, script, "--shared-child", cwd, home, String(runs), String(idleMs), ...(first ? [first] : []), ...(process.argv.includes("--curated-probe") ? ["--curated-probe"] : [])], {
    cwd, env: allowedEnv(home, root), stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (exitCode !== 0) throw Error(`warm shared child exited ${exitCode}: ${stderr.slice(-300)}`);
  return JSON.parse(stdout) as Session;
}

async function runSharedChild(cwd: string, home: string, runs: number, idleMs: number, first?: QueryLabel): Promise<void> {
  const { mcpSessionOptions } = await import("../src/mcp-session.ts");
  const observations = process.argv.includes("--curated-probe")
    ? (await import("./measure-search-r3-870-child.ts")).observeCuratedMethods() : undefined;
  const backend = mcpSessionOptions({ version: "0.0.0-bench", skills: false, preload: async () => {} });
  const env = { AMEM_HOME: home, HOME: process.env.HOME ?? cwd };
  const contexts = [{ cwd, env }, { cwd, env }];
  const ready = performance.now();
  await Bun.sleep(idleMs);
  const idle = processRss(process.pid), calls: Call[] = [];
  const project = memoryProjectKey(cwd);
  try {
    const call = async (label: QueryLabel, run: number, ended?: Map<number, number>) => {
      const started = performance.now();
      const response = await backend.tools.amem_search!({ query: queryText[label], limit: 20 }, contexts[run % 2] as never);
      const finish = performance.now();
      ended?.set(run % 2, finish);
      const searchMs = round(finish - started), responsePeakMiB = processRss(process.pid).peakMB;
      return { label, searchMs, responsePeakMiB, hits: queryRows(response, label, project),
        ...(ended ? { digest: digest(response) } : {}) };
    };
    if (process.argv.includes("--stream")) {
      // Check both contexts, including the one idle during its sibling's call.
      const last = new Map<number, number>();
      let maxIdleMs = 0;
      const checkIdle = () => {
        const now = performance.now();
        for (const ended of last.values()) maxIdleMs = Math.max(maxIdleMs, now - ended);
        if (maxIdleMs >= 60_000) throw Error("shared capture context reached the idle limit");
      };
      const measured = async (label: QueryLabel, run: number) => {
        checkIdle();
        last.delete(run % 2);
        const sample = await call(label, run, last);
        checkIdle();
        return { ...sample, maxIdleMs: round(maxIdleMs) };
      };
      for (const context of [0, 1]) await measured("empty", context);
      console.log("ready");
      for await (const line of console) {
        if (!line) continue; // Bun emits an empty line at EOF after a trailing newline.
        const [run, name] = line.split(" "), label = labels.find(item => item === name);
        if (!label || !Number.isSafeInteger(Number(run))) throw Error("invalid paired capture request");
        console.log(JSON.stringify(await measured(label, Number(run))));
      }
      checkIdle();
      return;
    }
    for (let run = 0; run < runs; run++) {
      for (const label of first ? [first] : order(run)) calls.push(await call(label, run));
    }
    await Bun.sleep(200);
    (globalThis as { __retention?: { settled(): void } }).__retention?.settled();
    console.log(JSON.stringify({ startupMs: round(ready), idle, calls, observations }));
  } finally { await backend.close?.(); }
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((values.length - 1) / 2)]! + sorted[Math.floor(values.length / 2)]!) / 2;
}
function peakSummary(values: number[]) {
  return { median: median(values), max: Math.max(...values), above200: values.filter(value => value > 200).length };
}

// One fixture and a fresh process for every sample. Alternate continuously across the checkpoint.
async function measureConstructPairs(stage: string, cwd: string, home: string, root: string, idleMs: number, mainScript: string): Promise<void> {
  const livePairs = 5, frozen = stage === "frozen-journal", count = frozen ? 10 : livePairs;
  const scripts = { main: mainScript, head: fileURLToPath(import.meta.url) };
  const peaks = { main: [] as number[], head: [] as number[] };
  const elapsed = { main: [] as number[], head: [] as number[] };
  for (let pair = 1; pair <= count; pair++) {
    const order: ("main" | "head")[] = (pair + (frozen ? livePairs : 0)) % 2 ? ["main", "head"] : ["head", "main"];
    for (const version of order) {
      rmSync(join(home, "metrics.jsonl"), { force: true });
      const session = await runSharedGroup(cwd, home, root, 1, idleMs, "empty", scripts[version]);
      const metrics = readMetrics(home);
      const rows = metrics.filter(row => row.kind === "mcp-phase" && row.tool === "construct");
      const sample = rows[0];
      if (session.calls.length !== 1 || session.calls[0]?.hits !== 0 || rows.length !== 1 || !sample?.rssMB ||
          !Number.isFinite(sample.rssMB) || sample.wallMs === undefined || !Number.isFinite(sample.wallMs)
          || !sample.peakRaised || sample.shared) throw Error("expected one isolated construct peak");
      peaks[version].push(sample.rssMB);
      elapsed[version].push(sample.wallMs);
      console.log(JSON.stringify({ stage, pair, version, constructMiB: sample.rssMB, constructMs: sample.wallMs, load: load1() }));
    }
  }
  const summary = (version: keyof typeof peaks) => ({ ...peakSummary(peaks[version]),
    atOrAbove200: peaks[version].filter(value => value >= 200).length, medianMs: median(elapsed[version]) });
  console.log(JSON.stringify({ stage, main: summary("main"), head: summary("head") }));
}

async function measureSearchPairs(label: "curated" | "empty", cwd: string, home: string, root: string, idleMs: number, mainScript: string) {
  const count = label === "curated" ? 10 : 5, expectedHits = label === "curated" ? 20 : 0;
  const scripts = { main: mainScript, head: fileURLToPath(import.meta.url) };
  type Sample = { searchMiB: number; wallMs: number; searchMs: number };
  const samples: Record<keyof typeof scripts, Sample[]> = { main: [], head: [] };
  for (let pair = 1; pair <= count; pair++) {
    const order: (keyof typeof scripts)[] = pair % 2 ? ["main", "head"] : ["head", "main"];
    for (const version of order) {
      rmSync(join(home, "metrics.jsonl"), { force: true });
      const session = await runSharedGroup(cwd, home, root, 1, idleMs, label, scripts[version]);
      const rows = readMetrics(home).filter(row => row.kind === "search" && row.tool === "amem_search");
      const call = session.calls[0], row = rows[0];
      if (session.observations !== undefined || session.calls.length !== 1 || call?.label !== label || call.hits !== expectedHits ||
          rows.length !== 1 || !row?.rssMB || !Number.isFinite(row.rssMB) || row.wallMs === undefined || !Number.isFinite(row.wallMs) ||
          typeof row.peakRaised !== "boolean" || !Number.isFinite(call.searchMs)) throw Error(`invalid ${label} search sample for ${version} pair ${pair}`);
      // Include shared and unchanged peaks. Only the completed read's raw RSS counts against the budget.
      const sample = { label, pair, version, searchMiB: row.rssMB, wallMs: row.wallMs, peakRaised: row.peakRaised,
        shared: row.shared === true, searchMs: call.searchMs, responsePeakMiB: call.responsePeakMiB, hits: call.hits };
      samples[version].push(sample);
      console.log(JSON.stringify(sample));
    }
  }
  const summary = (rows: Sample[]) => ({ ...peakSummary(rows.map(row => row.searchMiB)),
    medianWallMs: median(rows.map(row => row.wallMs)), medianSearchMs: median(rows.map(row => row.searchMs)) });
  console.log(JSON.stringify({ label, pairs: count, main: summary(samples.main), head: summary(samples.head) }));
}

// One shared backend per three-round block. Its handles close before the next arm opens.
function sharedArm(script: string, cwd: string, home: string, root: string) {
  const child = Bun.spawn([process.execPath, "--smol", ...preload(root), script, "--shared-child", cwd, home, "1", "100", "--stream"], {
    cwd, env: allowedEnv(home, root), stdin: "pipe", stdout: "pipe", stderr: "inherit",
  });
  const next = lines(child.stdout);
  return {
    ready: async () => { if (await next() !== "ready") throw Error("shared process did not initialize"); },
    call: async (run: number, label: QueryLabel) => {
      child.stdin.write(`${run} ${label}\n`); child.stdin.flush();
      return JSON.parse(await next()) as Call;
    },
    close: async () => {
      child.stdin.end();
      if (await child.exited !== 0) throw Error("shared process failed");
    },
  };
}

async function measureCapturePairs(cwd: string, home: string, root: string, project: string, scripts: string[], smoke: boolean) {
  const arms = ["tag", "paging", "both"];
  const reference = new Map<string, string>();
  const queries = (run: number) => run < 9 ? order(run) : (run % 2 ? order(1) : order(2)).filter(label => label !== "broad");
  const rounds = smoke ? 3 : 18;
  for (const locked of [false, true]) {
    const release = locked ? acquireMutation(join(home, "user"), home) : undefined;
    if (locked && !release) throw Error("could not hold synthetic user lock");
    try {
      for (const mode of ["shared", "stdio"]) {
        console.log(JSON.stringify({ mode, locked, start: load1() }));
        const record = async (i: number, run: number, label: QueryLabel, child?: ReturnType<typeof sharedArm>) => {
          const arm = arms[i]!, round = run + 1;
          try {
            const sample = child ? await child.call(run, label)
              : (await runFreshStdio(cwd, home, root, project, label, 100, scripts[i])).calls[0]!;
            if (!sample.digest || sample.label !== label || sample.hits !== (label === "empty" ? 0 : 20)
              || !Number.isFinite(sample.searchMs) || !Number.isFinite(sample.responsePeakMiB)
              || (child && !Number.isFinite(sample.maxIdleMs))) throw Error("incomplete caller sample");
            if (!reference.has(label)) reference.set(label, sample.digest);
            if (sample.digest !== reference.get(label)) throw Error("ordered result differs from baseline");
            console.log(JSON.stringify({ mode, locked, round, arm, label, ms: sample.searchMs, peakMiB: sample.responsePeakMiB,
              hits: sample.hits, maxIdleMs: sample.maxIdleMs }));
          } catch (error) {
            console.error(JSON.stringify({ mode, locked, round, arm, label, failed: true }));
            throw error;
          }
        };
        if (mode === "shared") {
          for (let block = 0; block < rounds / 3; block++) for (let offset = 0; offset < 3; offset++) {
            const i = (block + offset) % 3, child = sharedArm(scripts[i]!, cwd, home, root);
            try {
              await child.ready();
              for (let run = block * 3; run < block * 3 + 3; run++) {
                for (const label of queries(run)) await record(i, run, label, child);
              }
            } finally { await child.close(); }
          }
        } else {
          for (let run = 0; run < rounds; run++) for (const label of queries(run)) {
            for (let offset = 0; offset < 3; offset++) await record((run + offset) % 3, run, label);
          }
        }
        console.log(JSON.stringify({ mode, locked, end: load1() }));
      }
    } finally { release?.(); }
  }
}

async function main(): Promise<void> {
  if (process.platform !== "linux") throw Error("Run #870's full memory measurement on the remote Linux development host.");
  const constructPhases = process.argv.includes("--construct-phases");
  if (constructPhases && process.argv.slice(2).some(arg => arg !== "--construct-phases" && arg !== "--smoke"))
    throw Error("--construct-phases takes only the optional --smoke flag");
  if (capturePhases && process.argv.slice(2).some(arg => arg !== "--capture-phases" && arg !== "--smoke"))
    throw Error("--capture-phases supports only the capture matrix and optional --smoke");
  const probe = process.argv.includes("--curated-probe");
  const catchUp = process.argv[2] === "--paired-catch-up";
  const detail = process.argv[2] === "--catch-up-detail";
  const retention = process.argv.includes("--retention");
  const applyFlag = process.argv.find(arg => arg.startsWith("--apply-probe"));
  const apply = applyFlag?.slice("--apply-probe=".length);
  if (applyFlag && (!detail || process.argv.length !== 4 || !/^--apply-probe=(decode|verify|insert|sweep)$/.test(applyFlag)))
    throw Error("use --catch-up-detail --apply-probe=decode|verify|insert|sweep");
  if (retention && !detail || detail && !apply && process.argv.slice(3).some(arg => !["--single", "--retention"].includes(arg)))
    throw Error("use --catch-up-detail [--single] [--retention] or --catch-up-detail --apply-probe=decode|verify|insert|sweep");
  const pairedSearch = process.argv.includes("--paired-search");
  const paired = process.argv.indexOf(catchUp ? "--paired-catch-up" : pairedSearch ? "--paired-search" : "--paired-construct");
  const mainDir = paired < 0 ? undefined : process.argv[paired + 1];
  if (catchUp && (!mainDir || mainDir.startsWith("--") || process.argv.slice(4).some(arg => !["--single", "--trace"].includes(arg))))
    throw Error("use --paired-catch-up <baseline package> [--single] [--trace]");
  if (pairedSearch && (!mainDir || mainDir.startsWith("--") || process.argv.length !== 4)) throw Error("use --paired-search with just a main package directory");
  if (paired >= 0 && !pairedSearch && !catchUp && (!mainDir || probe || process.argv.includes("--smoke"))) throw Error("--paired-construct needs a main package directory and the full journal fixture");
  const mainScript = mainDir && resolve(mainDir, "scripts/measure-search-r3-870.ts");
  if (mainScript && (realPath(mainScript) === realPath(fileURLToPath(import.meta.url)) || !readFileSync(mainScript).equals(readFileSync(fileURLToPath(import.meta.url)))))
    throw Error("use the same benchmark script in two separate package directories");
  const commit = currentCommit(), smoke = probe || pairedSearch || catchUp || detail || process.argv.includes("--smoke"), runs = 3;
  const scripts = [fileURLToPath(import.meta.url)];
  if (pairedCapture) {
    if (process.argv.length !== (smoke ? 6 : 5) || (smoke && process.argv[5] !== "--smoke"))
      throw Error("use --paired-capture <tag package> <paging package> [--smoke]");
    scripts.unshift(...process.argv.slice(3, 5).map(dir => resolve(dir, "scripts/measure-search-r3-870.ts")));
    if (new Set(scripts.map(script => realPath(script))).size !== 3
      || scripts.some(script => !readFileSync(script).equals(readFileSync(import.meta.path)))) throw Error("use three separate packages with the same driver");
  }
  const shardCount = smoke ? 8 : 242, totalRows = smoke ? 12_800 : 879_000, idleMs = smoke ? 20 : 100;
  const counts = rowCounts(totalRows, shardCount, smoke), root = mkdtempSync(join(tmpdir(), "amem-search-r3-870-")), cwd = join(root, "project"), home = join(root, "memory");
  Object.assign(process.env, allowedEnv(home, root));
  mkdirSync(cwd, { recursive: true });
  const project = memoryProjectKey(cwd), projects = [project, ...Array.from({ length: shardCount - 1 }, (_, index) => `example.test/search-r3/project-${String(index + 1).padStart(3, "0")}`)];
  try {
    if (capturePhases || pairedCapture) (await import("./measure-search-r3-870-child.ts")).writeCaptureProbe(root, captureClock, pairedCapture);
    const journalOnly = constructPhases || (!!mainScript && !pairedSearch && !catchUp) || process.argv.includes("--journal-only");
    const history = probe || pairedSearch || catchUp || detail || journalOnly || process.argv.includes("--history");
    if (history) await seedShards(home, [project]);
    else await seedPlacementHome(home, cwd, projects);
    const fixture = seedCaptureRows(home, projects, counts, capturePhases || pairedCapture ? captureClock - 60_000 : undefined);
    console.error(JSON.stringify({ fixture }));
    if (!smoke) {
      const sizes = [fixture.databaseBytes, ...fixture.largeDatabaseBytes], targets = [2500, 764, 570, 216];
      if (sizes.some((bytes, i) => Math.abs(bytes / (targets[i]! * 1_000_000) - 1) > 0.05)) throw Error("fixture size outside 5% tolerance");
    }
    if (catchUp || detail) {
      const { measureCatchUp, traceCatchUp } = await import("./measure-search-r3-870-child.ts");
      const single = process.argv.includes("--single"), trace = detail || process.argv.includes("--trace");
      if (trace) traceCatchUp(root, retention, apply);
      console.log(JSON.stringify({ commit, bun: Bun.version, fixture, single, trace, detail, ...(retention ? { retention } : {}) }));
      await measureCatchUp(root, home, project, single, detail, async (stage, pair, arm, rows, bytes) => {
        if (detail && !apply) for (const control of retention ? ["text", "parse", "hash", "serialize", "id", ""] : [""]) {
          const load = load1();
          const child = Bun.spawnSync([process.execPath, "--smol", import.meta.path, "--shared-child", cwd, home, "1", "0",
            stage.startsWith("user-") ? "decode-user" : "decode-project", ...(single ? ["--single"] : []),
            ...(retention ? ["--retention"] : []), ...(control ? ["--control=" + control] : [])],
            { cwd, env: allowedEnv(home, root), stdout: "pipe", stderr: "pipe" });
          if (!child.success) throw Error(child.stderr.toString().slice(-600));
          const decodeOnly = JSON.parse(child.stdout.toString());
          if (decodeOnly.rows !== rows || decodeOnly.bytes !== bytes) throw Error("decode control size mismatch");
          if (retention && (decodeOnly.control !== (control || undefined) || !decodeOnly.retention?.live.settled
            || !control && !decodeOnly.retention.rowSetBytes)) throw Error("missing decoder retention control");
          console.log(JSON.stringify({ stage, load, decodeOnly }));
        }
        rmSync(join(home, "metrics.jsonl"), { force: true });
        const instrument = trace && arm === "head" && stage.endsWith("-catch-up"), load = load1();
        const session = await runSharedGroup(cwd, home, root, 1, idleMs, "empty", arm === "main" ? mainScript! : import.meta.path, instrument);
        const metrics = readMetrics(home), call = session.calls[0];
        const metric = (kind: MetricSample["kind"], tool: string) => {
          const samples = metrics.filter(row => row.kind === kind && row.tool === tool), row = samples[0];
          if (samples.length !== 1 || !row?.rssMB || !Number.isFinite(row.rssMB) || row.wallMs === undefined || !Number.isFinite(row.wallMs))
            throw Error("invalid catch-up measurement for " + tool);
          return { peak: row.rssMB, ms: row.wallMs };
        };
        if (session.calls.length !== 1 || call?.label !== "empty" || call.hits !== 0 || !Number.isFinite(call.searchMs))
          throw Error("unexpected catch-up result");
        let phases;
        if (instrument) {
          const file = join(root, "catch-up.json");
          phases = JSON.parse(readFileSync(file, "utf8"));
          rmSync(file);
          if (phases.bytes !== bytes || phases.rows !== rows || !phases.committed || !phases.ftsMs) throw Error("invalid catch-up trace");
          if (detail && (!phases.reduced || phases.prunes !== 0 || phases.snapshotRows < rows)) throw Error("missing reduction trace");
          if (apply) {
            const sample = phases.applyControl;
            if (sample?.mode !== apply || sample.rows !== rows || sample.bytes !== bytes || sample.sweeps !== (apply === "sweep" ? Math.floor(rows / 1024) : 0)
              || !sample.start?.heap || !sample.end?.heap || !sample.end.beforeRss || !sample.peak || !sample.ms) throw Error("incomplete apply probe");
          }
          if (retention) {
            const r = phases.retention;
            if (!r?.live.committed || !r.live.overlap || !r.live.settled || r.touched !== rows || r.prefixBytes !== bytes || r.suffixBytes !== bytes
              || r.parsed.count !== rows || r.store.count !== rows || r.validated.count !== (r.parked ? 0 : rows)
              || r.sqlRows !== rows + 1 || r.sqlRows !== phases.snapshotRows || r.identical !== r.sqlRows || r.mapSize !== r.sqlRows)
              throw Error("incomplete retention trace");
          }
        }
        console.log(JSON.stringify({ stage, pair, arm, rows, bytes, load, construct: metric("mcp-phase", "construct"),
          search: metric("search", "amem_search"), ...call, phases }));
      });
      return;
    }
    if (pairedCapture) {
      console.log(JSON.stringify({ commit, bun: Bun.version, captureClock, fixture, protocol: 2 }));
      await measureCapturePairs(cwd, home, root, project, scripts, smoke);
      return;
    }
    if (history) {
      const { measureHistory } = await import("./measure-search-r3-870-child.ts");
      console.log(JSON.stringify({ commit, bun: Bun.version, fixture }));
      await measureHistory(root, home, project, smoke, async (stage, label) => {
        if ((pairedSearch || journalOnly) && stage.endsWith("-catch-up")) {
          // Prime the project and user indexes outside the measured children.
          const store = openExistingShardStore({ memoryDir: home, project, deferPromotions: true });
          if (!store) throw Error("bound project missing");
          try { store.readPage({ project, query: EMPTY_QUERY, limit: 256, order: "id" }); }
          finally { store.close(); }
          return;
        }
        if (pairedSearch && mainScript) {
          if (label !== "curated" && label !== "empty") throw Error("unexpected paired search query");
          await measureSearchPairs(label, cwd, home, root, idleMs, mainScript);
          return;
        }
        if (journalOnly && (label === "trace" || (stage !== "live-journal" && stage !== "frozen-journal"))) return;
        if (constructPhases) {
          const { measureConstructPhases } = await import("./measure-construct-922.ts");
          if (label === "empty") await measureConstructPhases(root, home, cwd, stage, smoke);
          return;
        }
        if (mainScript) {
          if (label === "empty") await measureConstructPairs(stage, cwd, home, root, idleMs, mainScript);
          return;
        }
        if (label === "trace") {
          const probe = Bun.spawnSync([process.execPath, "--smol", fileURLToPath(import.meta.url), "--shared-child", cwd, home, "1", "0", "trace"],
            { cwd, env: allowedEnv(home, root), stdout: "pipe", stderr: "pipe" });
          if (!probe.success) throw Error(probe.stderr.toString().slice(-600));
          console.log(JSON.stringify({ stage, trace: JSON.parse(probe.stdout.toString()) }));
          return;
        }
        rmSync(join(home, "metrics.jsonl"), { force: true });
        const session = await runSharedGroup(cwd, home, root, 1, idleMs, label);
        const metrics = readMetrics(home);
        const search = metrics.filter(row => row.kind === "search" && row.tool === "amem_search");
        if (search.length !== 1 || !session.calls[0] || !search[0]?.rssMB) throw Error("missing first search measurement");
        const phases = metrics.map(row => [row.tool, round(row.wallMs!), round(row.rssMB!), row.peakRaised, !!row.shared]);
        console.log(JSON.stringify({ stage, ...session.calls[0], phases, observations: session.observations }));
      });
      return;
    }
    const groups: Record<string, unknown> = {};
    const metricsFile = join(home, "metrics.jsonl");
    for (const contention of [false, true]) {
      const release = contention ? acquireMutation(join(home, "user"), home) : undefined;
      if (contention && !release) throw Error("synthetic user-batch contention could not be acquired");
      try {
        for (const mode of ["warm-shared", "fresh-stdio"] as const) {
          const scenario = `${mode}-${contention ? "contended" : "clear"}`, load1Start = load1();
          const sessions: Session[] = [], metrics: MetricSample[] = [];
          const collect = (session: Session) => {
            if (capturePhases) attachPhases(root, session, fixture.matches, mode === "warm-shared");
            sessions.push(session);
            metrics.push(...readMetrics(home));
          };
          rmSync(metricsFile, { force: true });
          if (mode === "warm-shared") {
            collect(await runSharedGroup(cwd, home, root, runs, idleMs));
          } else {
            for (let run = 0; run < runs; run++) {
              for (const label of order(run)) {
                rmSync(metricsFile, { force: true }); // Avoid mixing child processes or trimming phase rows.
                collect(await runFreshStdio(cwd, home, root, project, label, idleMs));
              }
            }
          }
          groups[scenario] = { ...summarize(sessions, metrics, runs), load1Start, load1End: load1() };
          console.error(`Completed ${scenario}`);
        }
      } finally { release?.(); }
    }
    console.log(JSON.stringify({ issue: capturePhases ? 924 : 870, commit, bun: Bun.version, r3PeakBudgetMiB: 200,
      ...(capturePhases ? { captureClock } : {}),
      fixture: { ...fixture, projectRealms: shardCount, userRealm: 1, largeProjectRows: counts.slice(0, 3) }, runsPerQuery: runs,
      phases: ["startup", "idle", "construct", "recall-prepare", "completed amem_search"], groups }, null, 2));
  } finally { rmSync(root, { recursive: true, force: true }); }
}

if (process.argv[2] === "--shared-child") {
  const [cwd, home, runs, idleMs, first] = process.argv.slice(3);
  const root = process.env.HOME;
  if (!root || !cwd || !home || !runs || !idleMs || cwd !== join(root, "project") || home !== join(root, "memory")
    || process.env.AMEM_HOME !== home || process.env.TMPDIR !== root || !root.includes("/amem-search-r3-870-")) {
    throw Error("shared child needs the isolated benchmark home");
  }
  if (first === "decode-project" || first === "decode-user") {
    const { traceDecode } = await import("./measure-search-r3-870-child.ts");
    console.log(JSON.stringify(await traceDecode(home, memoryProjectKey(cwd), first === "decode-user")));
  } else if (first === "trace") {
    const { traceHistory } = await import("./measure-search-r3-870-child.ts");
    traceHistory(home, memoryProjectKey(cwd));
  } else await runSharedChild(cwd, home, Number(runs), Number(idleMs), first === "curated" ? first : labels.find(label => label === first));
} else {
  await main();
}
