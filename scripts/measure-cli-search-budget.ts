// Opt-in #733 fixture. Run only on the remote Linux development host.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "../src/memory/platform.ts";
import { CONFIG_FILE } from "../src/memory/config.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { walkShards } from "../src/memory/catalog.ts";
import { readMetrics } from "../src/memory/metrics.ts";
import { memoryProjectKey } from "../src/memory/project.ts";

const R3_PEAK_MIB = 200, DAY_MS = 86_400_000;
const policy = { denyPaths: ["fixtures/private", "fixtures/closed"], piiPatterns: ["fixture withheld personal", "fixture withheld identity"] };
const notes = [
  "검색 회귀를 확인하고 배치 결과를 다시 읽었습니다. SQLite query plan에서 인덱스 선택을 비교했습니다.",
  "작업 목록 상태를 갱신했습니다. const next = items.filter(item => item.active)로 완료 항목을 제거했습니다.",
  "재시도 로그에서 같은 작업을 찾았습니다. The checkpoint resumes after the last committed row.",
  "사용자 설정이 바뀌어 정책 검사를 다시 실행했습니다. Tightening a policy should hide the previous result.",
  "테스트 fixture의 파일 경로와 세션 식별자를 대조했습니다. Review the project scope before writing.",
  "패키지 버전과 호스트 연결을 검증했습니다. The launcher follows the active package on a new session.",
  "메모리 사용량과 응답 시간을 기록했습니다. The preview keeps separate counters for disk and CPU.",
  "문서의 설명과 CLI 출력을 비교했습니다. Keep the existing JSON fields while adding reason codes.",
];

function seedCaptureHome(home: string, cwd: string, shards: number, rows: number) {
  const first = memoryProjectKey(cwd), perShard = Math.floor(rows / shards), extra = rows % shards, now = Date.now();
  let bytes = 0, seeded = 0;
  for (let shard = 0; shard < shards; shard++) {
    const project = shard === 0 ? first : `example.test/synthetic/work-${shard}`;
    const capture = new CaptureStore({ memoryDir: home, project });
    const file = join(capture.dir, "capture.db");
    capture.close();
    const db = new Database(file);
    try {
      // Exercise the real schema and FTS trigger without timing hook/spool work.
      const insert = db.query("INSERT INTO rows (at, project, agent, event, tool, paths, status, excerpt, bytes, session) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      db.transaction(() => {
        for (let row = 0; row < perShard + Number(shard < extra); row++) {
          const path = `src/work-${shard}/${["review", "capture", "lookup", "session"][row % 4]}/entry-${row % 97}.ts`;
          const deniedPath = row % 11 === 1 ? policy.denyPaths[shard % policy.denyPaths.length] + "/entry.ts" : undefined;
          const withheld = row % 13 === 2 ? " " + policy.piiPatterns[shard % policy.piiPatterns.length] : "";
          const rare = row % 539 === 0 ? " waypointfixture" : "";
          const excerpt = `${notes[row % notes.length]}\n${path} · Session ${Math.floor(row / 30)} · request ${row}: check capture checkpoint${rare}${withheld}.\n` +
            `검증 기록을 남겼습니다. Review ${path.replace(".ts", ".test.ts")} and compare the returned status before applying the change.`;
          insert.run(new Date(now - (row % 90) * DAY_MS - row * 157).toISOString(), project, row % 2 ? "codex" : "claude",
            row % 3 ? "PostToolUse" : "Stop", row % 3 ? "Read" : null, JSON.stringify(deniedPath === undefined ? [path] : [path, deniedPath]), "ok", excerpt,
            Buffer.byteLength(excerpt), (Math.floor(row / 30) + shard * perShard).toString(16).padStart(16, "0"));
        }
      })();
      seeded += (db.query("SELECT count(*) AS count FROM rows").get() as { count: number }).count;
    } finally { db.close(); }
    bytes += statSync(file).size;
  }
  const discovered = walkShards(home);
  if (discovered.length !== shards || discovered.some(shard => shard.machineDirs.length !== 1) || seeded !== rows) throw Error("capture fixture count mismatch");
  return { shards: discovered.length, rows: seeded, bytes };
}

const round = (value: number) => Math.round(value * 100) / 100;
const p95 = (samples: number[]) => [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1]!;

async function measureMcpSearch(cwd: string, home: string, env: NodeJS.ProcessEnv, queries: readonly string[], runs: number) {
  const since = new Date().toISOString();
  const child = spawn(process.execPath, ["--smol", join(import.meta.dir, "../bin/amem.js"), "mcp"],
    { cwd, env, stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  const replies = lines[Symbol.asyncIterator]();
  const timer = setTimeout(() => child.kill(), 120_000);
  let id = 0;
  const send = (frame: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  const request = async (method: string, params: object) => {
    send({ id: ++id, method, params });
    const next = await replies.next();
    if (next.done) throw Error("MCP stream ended before the reply");
    const envelope = JSON.parse(next.value) as {
      id: number; result?: { isError?: boolean; content?: { text: string }[] };
    };
    if (envelope.id !== id || !envelope.result || envelope.result.isError) throw Error(`MCP request failed: ${method}`);
    return envelope.result;
  };
  try {
    await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "capacity-benchmark", version: "1" } });
    send({ method: "notifications/initialized" });
    for (let run = 0; run < runs; run++) for (const query of queries) {
      const reply = await request("tools/call", { name: "amem_search", arguments: { query } });
      const output = reply.content?.[0]?.text;
      if (!output || !JSON.parse(output).hits?.length || [...policy.denyPaths, ...policy.piiPatterns].some(value => output.includes(value)))
        throw Error("MCP result failed fixture or policy validation");
    }
    child.stdin.end();
    const [code] = await closed;
    if (code !== 0) throw Error("MCP child did not exit cleanly");
  } finally {
    clearTimeout(timer);
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
  const samples = readMetrics(home).filter(row => row.kind === "search" && row.tool === "amem_search" && row.at >= since);
  const wall = samples.flatMap(row => row.wallMs === undefined ? [] : [row.wallMs]);
  const rss = samples.flatMap(row => row.rssMB === undefined ? [] : [row.rssMB]);
  if (!wall.length || !rss.length) throw Error("MCP search telemetry was not recorded");
  return { queries, calls: runs * queries.length, recordedSamples: samples.length, p95Ms: round(p95(wall)), recordedMaxRssMiB: round(Math.max(...rss)) };
}

async function measureCliSearchBudget(shards: number, rows: number, runs: number) {
  const tmp = realPath(mkdtempSync(join(tmpdir(), "amem-cli-search-budget-")));
  try {
    const cwd = join(tmp, "project"), home = join(tmp, "memory");
    mkdirSync(cwd);
    const fixture = seedCaptureHome(home, cwd, shards, rows);
    writeFileSync(join(home, CONFIG_FILE), JSON.stringify(policy), { mode: 0o600 });
    const env = { HOME: tmp, AMEM_HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
    // Execute the real bin entry, then read the Linux exec image's own high-water mark.
    // wait4-based RSS can retain the spawning process's peak on Linux.
    const childCode = [
      'import { readFileSync } from "node:fs";',
      'await import(process.argv[1]);',
      'console.error(readFileSync("/proc/self/status", "utf8").split("\\n").find(line => line.startsWith("VmHWM:")));',
    ].join("\n");
    function runSearch(scope: string, query: string) {
      const argv = [process.execPath, "--smol", "-e", childCode, "--", join(import.meta.dir, "../bin/amem.js"), "search",
        ...(scope === "all" ? ["--all-projects"] : []), query, "--json"];
      const started = performance.now();
      const searchEnv = scope === "all" ? env : { ...env, CODEX_THREAD_ID: "fixture-agent" };
      const result = Bun.spawnSync(argv, { cwd, env: searchEnv, stderr: "pipe", stdout: "pipe", timeout: 60_000 });
      const wallMs = performance.now() - started;
      if (!result.success) throw Error(`CLI search failed: ${result.stderr.toString().slice(0, 300)}`);
      const output = result.stdout.toString();
      if (scope === "marked-project" && [...policy.denyPaths, ...policy.piiPatterns].some(value => output.includes(value)))
        throw Error("screened CLI returned a denied fixture value");
      const payload = JSON.parse(output) as { projects?: string[]; hits?: unknown[] };
      if (!payload.hits?.length || scope === "all" && payload.projects?.length !== shards) throw Error(`search did not return the expected fixture scope and hits: ${scope} ${query}`);
      const peakRssMiB = Number(/VmHWM:\s*(\d+)\s*kB/.exec(result.stderr.toString())?.[1]) / 1024;
      if (!(peakRssMiB > 0)) throw Error("child peak RSS unavailable");
      return { wallMs: round(wallMs), peakRssMiB: round(peakRssMiB), hits: payload.hits.length };
    }
    const allProjectWorkloads = [["all", "capture checkpoint"], ["all", "waypointfixture"]] as const;
    const queries = ["capture", "waypointfixture", "검색", "entry-17"];
    const screenedMix = queries.map(query => ["marked-project", query] as const);
    const workloads = [...allProjectWorkloads, ...screenedMix];
    const results = workloads.map(([scope, query]) => {
      const firstInvocation = runSearch(scope, query);
      const samples = Array.from({ length: runs }, () => runSearch(scope, query));
      const peakRssMiB = Math.max(firstInvocation.peakRssMiB, ...samples.map(row => row.peakRssMiB));
      return { scope, query, firstInvocation, runs, p95Ms: p95(samples.map(row => row.wallMs)), peakRssMiB, withinR3Peak: peakRssMiB < R3_PEAK_MIB };
    });
    const diagnostics = allProjectWorkloads.map(([, query]) => {
      const child = Bun.spawnSync([process.execPath, "--smol", join(import.meta.dir, "budget-cli-search-child.ts"), query],
        { cwd, env, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
      if (!child.success) throw Error(`phase probe failed: ${child.stderr.toString().slice(0, 300)}`);
      return JSON.parse(child.stdout.toString());
    });
    const mcp = await measureMcpSearch(cwd, home, env, queries, runs);
    console.log(JSON.stringify({ platform: "remote Linux development host", bun: Bun.version, fixture: { ...fixture, meanBytesPerShard: Math.round(fixture.bytes / fixture.shards) }, policy, r3PeakBudgetMiB: R3_PEAK_MIB,
      cache: "first invocation follows seeding; no kernel cache flush", results, diagnostics, mcp }, null, 2));
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

if (process.platform !== "linux") throw Error("Run the CLI search budget benchmark on the remote Linux development host.");
const values = process.argv.slice(2).map(Number);
const [shards = 190, rows = 700_000, runs = 20] = values;
if (values.length > 3 || ![shards, rows, runs].every(n => Number.isSafeInteger(n) && n > 0) || rows < shards)
  throw Error("Usage: bun scripts/measure-cli-search-budget.ts [shards] [rows] [runs]");
await measureCliSearchBudget(shards, rows, runs);
