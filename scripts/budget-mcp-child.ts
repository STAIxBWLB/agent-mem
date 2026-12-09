// Test-only R3 instrumentation around the production MCP transport and handlers. stdout stays MCP-only.
import { writeFileSync } from "node:fs";
import { serveMcp } from "../src/mcp.ts";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { peakRssKB } from "./budget-rss.ts";

const [cwd, base, report] = process.argv.slice(2);
if (!cwd || !base || !report) throw new Error("expected isolated cwd, memory base and report path");
if (!process.execArgv.includes("--smol")) throw Error("MCP budget child must match the installed --smol runtime");
const memory = await createMemoryMcp({ cwd, base });
let idleBytes = 0, maxRSS = 0, searches = 0, timelines = 0, workReads = 0, briefReads = 0, evidenceReads = 0;
const search = memory.tools.amem_search, timeline = memory.tools.amem_timeline, readWork = memory.tools.amem_work_state_read, brief = memory.tools.amem_brief;
await serveMcp({
  tools: { ...memory.tools, amem_search: async args => {
    if (!idleBytes) idleBytes = process.memoryUsage().rss;
    const result = await search(args);
    searches++;
    maxRSS = Math.max(maxRSS, peakRssKB());
    return result;
  }, amem_timeline: async args => {
    if (!idleBytes) idleBytes = process.memoryUsage().rss;
    const result = await timeline(args);
    timelines++;
    maxRSS = Math.max(maxRSS, peakRssKB());
    return result;
  }, amem_brief: async args => {
    if (!idleBytes) idleBytes = process.memoryUsage().rss;
    const result = await brief(args); briefReads++;
    maxRSS = Math.max(maxRSS, peakRssKB()); return result;
  }, amem_evidence: async args => {
    if (!idleBytes) idleBytes = process.memoryUsage().rss;
    const result = await memory.tools.amem_evidence(args); evidenceReads++;
    maxRSS = Math.max(maxRSS, peakRssKB()); return result;
  }, amem_work_state_read: async args => {
    if (!idleBytes) idleBytes = process.memoryUsage().rss;
    const result = await readWork(args);
    workReads++;
    maxRSS = Math.max(maxRSS, peakRssKB());
    return result;
  } },
  onEmitted: async (name, bytes, elapsedMs) => { await memory.onEmitted(name, bytes, elapsedMs); maxRSS = Math.max(maxRSS, peakRssKB()); },
  close: async () => {
    await memory.close();
    writeFileSync(report, JSON.stringify({ runtimeMode: "--smol", idleBytes, maxRSS, searches, timelines, workReads, briefReads, evidenceReads }), { mode: 0o600 });
  },
});
