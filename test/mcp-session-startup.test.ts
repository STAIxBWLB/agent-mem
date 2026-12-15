import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionContext } from "@staix/mcp-stdio";
import { mcpSessionOptions } from "../src/mcp-session.ts";
import { capacityReport } from "../src/memory/capacity.ts";
import { readMetrics, type MetricSample } from "../src/memory/metrics.ts";
import { realPath } from "../src/memory/platform.ts";
import { inspectionGit } from "./fakes/sync-placement-inspection.ts";

// #869: one shared MCP process records process startup once; a later session, a reused context and idle time never
// count as startup, and no later session claims the process's existing lifetime peak as a new rise.
test("#869 a shared backend records startup once across two contexts, a reused context and an idle gap", async () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-mcp-startup-"))), home = join(root, "memory");
  inspectionGit(root, "init", "-q");
  const env = { AMEM_HOME: home } as Record<string, string | undefined>;
  const ready = performance.now();
  const options = mcpSessionOptions({ version: "0.0.0-test", skills: false, preload: async () => {} });
  const first = { cwd: root, env } as unknown as SessionContext, second = { cwd: root, env } as unknown as SessionContext;
  try {
    const search = (context: SessionContext) => options.tools.amem_search!({ query: "fixture" }, context);
    await search(first);
    await search(first); // reused context
    await Bun.sleep(1150); // idle gap: neither session is starting
    const secondStarted = performance.now();
    await search(second);
    await Bun.sleep(150); // deferred telemetry drains
    const startup = readMetrics(home).filter(row => row.kind === "mcp-phase" && row.tool === "startup");
    expect(startup).toHaveLength(1);
    // Startup ends when the backend is ready, before any call or idle time.
    expect(startup[0]!.wallMs!).toBeLessThanOrEqual(ready + 50);
    expect(startup[0]!.wallMs!).toBeLessThan(secondStarted);
    // A later session never reports the existing lifetime peak as a raised startup peak.
    const raised = readMetrics(home).filter(row => row.kind === "mcp-phase" && row.peakRaised === true && Date.parse(row.at) >= Date.now() - (performance.now() - secondStarted));
    expect(raised.some(row => row.tool === "startup")).toBe(false);
    // Capacity reports a measured phase: the startup peak it can name is the single process sample, never a per-session one.
    const peak = capacityReport({ memoryDir: home }).metrics.mcpPhasePeak;
    expect(peak).not.toBeNull();
    if (peak!.phase === "startup") expect(peak!.wallMs).toBe(startup[0]!.wallMs!);
    expect(readMetrics(home).filter(row => row.kind === "mcp-phase" && row.tool === "preload").length).toBeLessThanOrEqual(1);
  } finally {
    await options.close?.();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("#873 a rising preload owns the peak while idle-gap samples stay uncredited", async () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "amem-mcp-preload-"))), cwd = join(root, "project"), home = join(root, "memory");
  mkdirSync(cwd, { recursive: true });
  const session = fileURLToPath(new URL("../src/mcp-session.ts", import.meta.url));
  const metricsModule = fileURLToPath(new URL("../src/memory/metrics.ts", import.meta.url));
  const code = `import { mcpSessionOptions } from ${JSON.stringify(session)};
import { readMetrics } from ${JSON.stringify(metricsModule)};
const env={AMEM_HOME:${JSON.stringify(home)},HOME:${JSON.stringify(root)}}, a={cwd:${JSON.stringify(cwd)},env};
let preGap, held, postGap;
const backend = mcpSessionOptions({version:"0.0.0-test",skills:false,preload:async()=>{held=new Uint8Array(64*1024*1024);for(let i=0;i<held.length;i+=4096)held[i]=1;}});
preGap=new Uint8Array(12*1024*1024);for(let i=0;i<preGap.length;i+=4096)preGap[i]=1;
try {
  await backend.tools.amem_search({query:"preload-probe-empty",limit:1},a);
  postGap=new Uint8Array(2*1024*1024);for(let i=0;i<postGap.length;i+=4096)postGap[i]=1;
  await backend.tools.amem_search({query:"preload-probe-empty",limit:1},a);
  let rows = [];
  for (let i = 0; i < 200; i++) {
    await Bun.sleep(5);
    rows = readMetrics(${JSON.stringify(home)}).filter(row => row.kind === "mcp-phase" || row.kind === "search");
    if (rows.filter(row => row.kind === "search" && row.tool === "amem_search").length === 2) break;
  }
  console.log(JSON.stringify({rows}));
} finally { await backend.close?.(); preGap=undefined; held=undefined; postGap=undefined; }
`;
  try {
    const result = Bun.spawnSync([process.execPath, "--smol", "-e", code], {
      cwd, env: { ...process.env, HOME: root, AMEM_HOME: home }, stdout: "pipe", stderr: "pipe", timeout: 30_000,
    });
    expect(result.success, result.stderr.toString()).toBe(true);
    const output = JSON.parse(result.stdout.toString()) as { rows: MetricSample[] };
    expect(output.rows.filter(row => row.kind === "search" && row.tool === "amem_search")).toHaveLength(2);
    const phases = output.rows.filter(row => row.kind === "mcp-phase");
    const preloadRows = phases.filter(row => row.tool === "preload");
    const idleRows = phases.filter(row => row.tool === "idle-gap");
    expect(preloadRows).toHaveLength(1);
    expect(preloadRows[0]).toMatchObject({ peakRaised: true });
    expect(idleRows.every(row => row.peakRaised === false), JSON.stringify(output)).toBe(true);
    const preload = preloadRows[0]!;
    const preloadIndex = output.rows.indexOf(preload);
    const before = output.rows.slice(0, preloadIndex).filter(row => row.kind === "mcp-phase" && row.tool === "idle-gap");
    expect(before.length, JSON.stringify(output)).toBeGreaterThan(0);
    expect(preload.rssMB! - Math.max(...before.map(row => row.rssMB ?? 0))).toBeGreaterThanOrEqual(32);
    // The lifetime peak includes construction and the first search. Charge only the rise in each later gap.
    let highest = 0;
    for (const [index, row] of output.rows.entries()) {
      if (index > preloadIndex && row.kind === "mcp-phase" && row.tool === "idle-gap") {
        expect(row.rssMB! - highest, JSON.stringify(output)).toBeLessThanOrEqual(8);
      }
      highest = Math.max(highest, row.rssMB ?? 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 45_000);
