import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureStore } from "../src/memory/capture.ts";
import { appendMetrics, capacityReport, readMetrics, metricsPath, type MetricSample } from "../src/memory/capacity.ts";
import { readCaptureConfigFile } from "../src/memory/capture.ts";
import { capacityText } from "../src/memory/capacity-text.ts";
import { runCli } from "../src/cli.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), "amem-capacity-test-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const MB = 1048576, DAY = 24 * 3600_000, NOW = Date.parse("2026-10-17T00:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function seed(dir: string, project: string, rows: number, at: string, excerptBytes = 1000): void {
  const store = new CaptureStore({ home: dir, project, now: () => NOW });
  cleanup.push(() => store.close());
  for (let i = 0; i < rows; i++) store.append({ project, agent: "kimi", event: "PostToolUse", excerpt: "y".repeat(excerptBytes), at });
}

const readings = (over: Partial<{ freeBytes: number; metrics: MetricSample[] }> = {}) => ({
  inject: { disk: { freeBytes: over.freeBytes ?? 500 * 1024 * MB, totalBytes: 1024 * 1024 * MB }, memoryPressure: null, metrics: over.metrics ?? [] },
  now: () => NOW,
});

test("the advisor reports load and, with ample disk, proposes growth to the disk-share bound and the retention ceiling", () => {
  const dir = home();
  seed(dir, "proj", 70, iso(NOW - DAY)); // 10 rows/day, about 11 KB/day
  const report = capacityReport({ home: dir, ...readings() });
  expect(report.capture.shards).toBe(1);
  expect(report.capture.rows).toBe(70);
  expect(report.capture.rowsPerDay).toBeCloseTo(10, 1);
  expect(report.capture.bytesPerDay).toBeGreaterThan(0);
  expect(report.projected.bytes).toBeGreaterThan(report.capture.bytes);
  expect(report.disk.totalBytes).toBe(1024 * 1024 * MB);
  expect(report.memory.totalBytes).toBeGreaterThan(0);
  // Reanchored for agent-mem#152 (owner decision 2026-10-17, item 2): this pinned shrink-only "512 MB, 90 days, none". With 500 GB free the 2% share is about 10 GB,
  // so the cap grows to the share and the retention to the ceiling (the 45-day short-term window since #1104), and the reason names what stopped the growth.
  const budgetMb = Math.floor(0.02 * 500 * 1024);
  expect(report.proposal.capMb).toBe(budgetMb);
  expect(report.proposal.capMb).toBeGreaterThan(report.current.capMb);
  expect(report.proposal.retentionDays).toBe(45);
  expect(report.proposal.reason).toContain("retention ceiling");
  expect(report.proposal.reason).toContain("disk-share cap");
});

test("growth is capped by the disk share: the proposal never projects past it, and the reason names the share", () => {
  const dir = home();
  seed(dir, "proj", 70, iso(NOW - DAY), 1000);
  const probe = capacityReport({ home: dir, ...readings() });
  // A share that holds about 200 days of the measured growth, larger than the 90-day default and smaller than the 365-day ceiling.
  // #1104: a share that holds about 30 days, between the 14-day tool window and the 45-day ceiling.
  const freeBytes = Math.ceil((probe.capture.bytesPerDay * 30) / 0.02);
  const grown = capacityReport({ home: dir, ...readings({ freeBytes }) });
  const budget = 0.02 * freeBytes;
  // #1104: the authored window keeps the 37-day candidate floor; the tool window, where the bytes live, fits the share.
  expect(Math.floor(budget / grown.capture.bytesPerDay)).toBeLessThan(37);
  expect(grown.proposal.retentionDays).toBe(37);
  expect(grown.proposal.toolRetentionDays).toBe(14);
  expect(grown.proposal.toolRetentionDays * grown.capture.bytesPerDay).toBeLessThanOrEqual(budget); // and the tool window inside the share
  expect(grown.proposal.reason).toContain("disk-share retention");
  expect(grown.proposal.capMb * MB).toBeLessThanOrEqual(Math.max(MB, budget)); // a 30-day share is under 1 MB here, and the cap floor is 1 MB
});

test("growth never exceeds the share even when no growth is measured, and a quiet home reaches the ceiling", () => {
  const dir = home();
  const report = capacityReport({ home: dir, ...readings({ freeBytes: 50 * 1024 * MB }) });
  expect(report.capture.bytesPerDay).toBe(0);
  expect(report.proposal.retentionDays).toBe(45);
  expect(report.proposal.capMb).toBe(Math.floor(0.02 * 50 * 1024));
  expect(report.proposal.reason).toContain("retention ceiling");
});

test("R2/R3 halving applies to the grown proposal", () => {
  const dir = home();
  seed(dir, "proj", 7, iso(NOW - DAY));
  const free = readings().inject.disk.freeBytes, grownCap = Math.floor(0.02 * free / MB);
  const r2 = capacityReport({ home: dir, ...readings({ metrics: [{ at: iso(NOW), kind: "hook", wallMs: 60, rssMB: 140 }] }) });
  expect(r2.proposal.capMb).toBe(Math.floor(grownCap / 2));
  expect(r2.proposal.reason).toContain("R2 hook cost");
  const r3 = capacityReport({ home: dir, ...readings({ metrics: [{ at: iso(NOW), kind: "search", rssMB: 321 }] }) });
  expect(r3.proposal.retentionDays).toBe(45);          // #1104: R3 halves the tool window; authored rows keep the candidate floor and more
  expect(r3.proposal.toolRetentionDays).toBe(7);
  expect(r3.proposal.reason).toContain("R3 search RSS");
});

test("a tight disk share binds retention, and a smaller cap binds the cap", () => {
  const dir = home();
  seed(dir, "proj", 70, iso(NOW - DAY), 1000); // about 11 KB/day of growth
  const probe = capacityReport({ home: dir, ...readings() });
  expect(probe.capture.bytesPerDay).toBeGreaterThan(0);
  // A disk share that fits only a few days of growth binds retention, not the cap.
  const freeBytes = Math.ceil((probe.capture.bytesPerDay * 4.5) / 0.02); // the share holds about four days
  const bound = capacityReport({ home: dir, ...readings({ freeBytes }) });
  const budget = 0.02 * freeBytes;
  expect(bound.proposal.toolRetentionDays).toBe(Math.max(1, Math.floor(budget / bound.capture.bytesPerDay)));
  expect(bound.proposal.retentionDays).toBe(37);   // #1104: never below the candidate floor, and the reason says the share holds less
  expect(bound.proposal.reason).toContain("37-day candidate floor, above what the share holds");
  expect(bound.proposal.toolRetentionDays * bound.capture.bytesPerDay).toBeLessThanOrEqual(budget);
  expect(bound.proposal.reason).toContain("disk-share retention");
  // 2% of 5 GB free is about 102 MB: under the 512 MB default cap.
  const capped = capacityReport({ home: dir, ...readings({ freeBytes: 5 * 1024 * MB }) });
  expect(capped.proposal.capMb).toBe(102);
  expect(capped.proposal.reason).toContain("disk-share cap");
});

test("measured R2/R3 breaches shrink the proposal and name the constraint", () => {
  const dir = home();
  seed(dir, "proj", 7, iso(NOW - DAY));
  const r3 = capacityReport({ home: dir, ...readings({ metrics: [{ at: iso(NOW), kind: "search", rssMB: 321 }] }) });
  expect(r3.proposal.retentionDays).toBeLessThan(365);
  expect(r3.proposal.reason).toContain("R3 search RSS");
  const r2 = capacityReport({ home: dir, ...readings({ metrics: [{ at: iso(NOW), kind: "hook", wallMs: 60, rssMB: 140 }] }) });
  expect(r2.proposal.capMb).toBeLessThan(Math.floor(0.02 * 500 * 1024));
  expect(r2.proposal.reason).toContain("R2 hook cost");
  const p95 = capacityReport({ home: dir, ...readings({ metrics: [{ at: iso(NOW), kind: "hook", wallMs: 200, rssMB: 30 }] }) });
  expect(p95.proposal.reason).toContain("R2 hook cost");
});

test("the rolling metrics file keeps the newest samples within its bound", () => {
  const dir = home(), base = join(dir, "memory");
  const samples: MetricSample[] = Array.from({ length: 500 }, (_, i) => ({ at: iso(NOW + i), kind: "hook", wallMs: i, rssMB: 30 }));
  appendMetrics(base, samples);
  const read = readMetrics(base);
  expect(read.length).toBeLessThanOrEqual(200);
  expect(read[read.length - 1]).toMatchObject({ kind: "hook", wallMs: 499 });
  expect(readMetrics(base)[0]!.at >= samples[300]!.at).toBe(true);
  // Without injected metrics the advisor reads the file itself.
  const report = capacityReport({ home: dir, now: () => NOW, inject: { disk: { freeBytes: 500 * 1024 * MB, totalBytes: 1024 * 1024 * MB }, memoryPressure: null } });
  expect(report.metrics.samples).toBe(read.length);
});

test("amem capacity reports, previews, and applies only with --confirm from a marked nonTTY CLI", async () => {
  const dir = home();
  process.env.AMEM_HOME = join(dir, "memory");
  cleanup.push(() => { delete process.env.AMEM_HOME; });
  const file = join(dir, "memory", "capture-config.json");
  const context = { cwd: dir, env: {}, stdinTTY: true };
  const agent = { cwd: dir, env: { CODEX_THREAD_ID: "fixture" }, stdinTTY: false };
  const text = await runCli(["capacity"], context);
  expect(text).toContain("> Capture"); expect(text).toContain("> Proposal");
  const report = JSON.parse(await runCli(["capacity", "--json"], context)) as { proposal: { capMb: number } };
  // Reanchored for agent-mem#152: the proposal grows with the real disk this test reads, so it is above the 512 MB default, not equal to it.
  expect(report.proposal.capMb).toBeGreaterThan(0);
  expect(report.proposal).toMatchObject({ reasons: { disk: ["retention-ceiling", "disk-share-cap"], performance: [], performanceOnlyCuts: [] } });
  // apply previews first and writes nothing without --confirm.
  await expect(runCli(["capacity", "apply", "--cap-mb", "64", "--confirm"], agent)).rejects.toThrow("Memory operation unavailable or refused; no partial result is shown.");
  await expect(runCli(["capacity", "apply", "--cap-mb", "64", "--confirm"], context)).rejects.toThrow("preview first");
  expect(readCaptureConfigFile(file)).toEqual({}); // a first-call --confirm cannot skip the preview
  const preview = JSON.parse(await runCli(["capacity", "apply", "--cap-mb", "64", "--json"], agent)) as { preview: { target: { capMb: number } } };
  expect(preview.preview.target).toMatchObject({ capMb: 64, retentionDays: 45 });   // the unset retention falls to the proposal: no growth is measured here, so the ceiling
  expect(readCaptureConfigFile(file)).toEqual({});
  const written = JSON.parse(await runCli(["capacity", "apply", "--cap-mb", "64", "--confirm", "--json"], agent)) as { written: { cap_mb: number; retention_days: number; tool_retention_days: number } };
  expect(written.written).toEqual({ cap_mb: 64, retention_days: 45, tool_retention_days: 14 }); // the unset values fall to the proposal, both windows (#1104)
  expect(readCaptureConfigFile(file)).toEqual({ capMb: 64, retentionDays: 45 });
});

test("measure-budget keeps synthetic samples out of the real memory home", async () => {
  const source = await Bun.file(join(import.meta.dir, "../scripts/measure-budget.ts")).text();
  expect(source).toContain("appendMetrics(memoryBase(home), samples)");
  expect(source).not.toContain("appendMetrics(memoryBase(), samples)");
});

test("capacity reports only allowlisted MCP phase peak without changing search metrics", () => {
  const dir = home(), at = iso(NOW);
  const report = capacityReport({ home: dir, ...readings({ metrics: [
    { at, kind: "search", tool: "amem_search", wallMs: 42, rssMB: 100 },
    { at, kind: "mcp-phase", tool: "preload", wallMs: 12, rssMB: 250, peakRaised: true },
    { at, kind: "mcp-phase", tool: "untrusted-text", wallMs: 9, rssMB: 500, peakRaised: true },
  ] }) });
  expect(report.metrics.searchP95Ms).toBe(42); expect(report.metrics.searchRssMB).toBe(100);
  expect(report.metrics.mcpPhasePeak).toEqual({ phase: "preload", wallMs: 12, rssMB: 250, peakRaised: true });
  const ambiguous = capacityReport({ home: dir, ...readings({ metrics: [{ at, kind: "mcp-phase", tool: "amem_remember", wallMs: 8, rssMB: 280, peakRaised: false, shared: true }] }) });
  expect(ambiguous.metrics.mcpPhasePeak).toEqual({ phase: "amem_remember", wallMs: 8, rssMB: 280, peakRaised: false, shared: true });
});

test("#733: capacity distinguishes disk cuts, performance-only cuts and joint constraints", () => {
  const dir = home();
  seed(dir, "proj", 70, iso(NOW - DAY));
  writeFileSync(join(dir, "memory", "capture-config.json"), JSON.stringify({ cap_mb: 1_000, retention_days: 365 }));
  const performance: MetricSample[] = [
    { at: iso(NOW), kind: "search", rssMB: 321 },
    { at: iso(NOW), kind: "hook", wallMs: 200 },
  ];
  const tightDisk = 10 * MB;
  const disk = capacityReport({ home: dir, ...readings({ freeBytes: tightDisk }) });
  expect(disk.proposal.capMb).toBeLessThan(disk.current.capMb);
  expect(disk.proposal.retentionDays).toBeLessThan(disk.current.retentionDays);
  expect(disk.proposal.reasons).toEqual({
    disk: ["disk-share-retention", "disk-share-cap", "retention-above-short-term-window"], performance: [], performanceOnlyCuts: [],
  });
  const enoughDisk = 75_000 * MB;
  for (const rssMB of [290, 320]) {
    const withinLiveBound = capacityReport({ home: dir, ...readings({ freeBytes: enoughDisk, metrics: [{ at: iso(NOW), kind: "search", rssMB }] }) });
    expect(withinLiveBound.proposal.retentionDays).toBe(45);   // #1104 AC4: a 365-day home is offered the short-term windows
    expect(withinLiveBound.proposal.reasons.performance).toEqual([]);
    expect(withinLiveBound.proposal.reasons.performanceOnlyCuts).toEqual([]);
  }
  const measured = capacityReport({ home: dir, ...readings({ freeBytes: enoughDisk, metrics: performance }) });
  expect(measured.proposal).toEqual({
    // #1104: the 365-day single window is named and the windows are proposed; R3 then halves the tool window. The tool cut comes from
    // the windows, not from performance alone, so only the cap is a performance-only cut.
    capMb: 750, retentionDays: 45, toolRetentionDays: 7,
    reason: "retention ceiling: 45 days fit the disk share, so the ceiling stops growth; disk-share cap: the cap is the largest size the disk-share bound allows; retention above short-term window: 365 days for tool events and 365 for authored rows exceed 14 and 45; R3 search RSS: measured MCP search process peak exceeds 320 MB; R2 hook cost: measured hook latency or RSS exceeds the budget",
    reasons: { disk: ["retention-ceiling", "disk-share-cap", "retention-above-short-term-window"], performance: ["r3-search-rss", "r2-hook-cost"], performanceOnlyCuts: ["cap"] },
  });
  for (const rendered of [capacityText(measured), capacityText(measured, { columns: 80 })])
    expect(rendered).toContain("Performance-only cuts: capture cap.");

  const both = capacityReport({ home: dir, ...readings({ freeBytes: tightDisk, metrics: performance }) });
  expect(both.proposal.reasons).toEqual({
    disk: ["disk-share-retention", "disk-share-cap", "retention-above-short-term-window"], performance: ["r3-search-rss", "r2-hook-cost"], performanceOnlyCuts: [],
  });
  expect(capacityText(both, { columns: 80 })).not.toContain("Performance-only cuts");
});
