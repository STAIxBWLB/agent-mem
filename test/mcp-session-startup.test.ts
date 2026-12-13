import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionContext } from "@staix/mcp-stdio";
import { mcpSessionOptions } from "../src/mcp-session.ts";
import { capacityReport } from "../src/memory/capacity.ts";
import { readMetrics } from "../src/memory/metrics.ts";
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
