import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureStore, captureShardGrowth } from "../src/memory/capture.ts";
import { appendMetrics, capacityReport, readMetrics, metricsPath, type MetricSample } from "../src/memory/capacity.ts";
import { readCaptureConfigFile } from "../src/memory/capture.ts";
import { readToolRetentionFile, writeCaptureWindowsFile } from "../src/memory/capture-windows.ts";
import { capacityApplyText, capacitySplitText, capacityText } from "../src/memory/capacity-text.ts";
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

function seed(dir: string, project: string, rows: number, at: string, excerptBytes = 1000, event = "PostToolUse"): void {
  const store = new CaptureStore({ home: dir, project, now: () => NOW });
  cleanup.push(() => store.close());
  for (let i = 0; i < rows; i++) store.append({ project, agent: "kimi", event, excerpt: "y".repeat(excerptBytes), at });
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
  // so the cap grows to the share and the retention to the ceiling (45 days since #1114), and the reason names what stopped the growth.
  const budgetMb = Math.floor(0.02 * 500 * 1024);
  expect(report.proposal.capMb).toBe(budgetMb);
  expect(report.proposal.capMb).toBeGreaterThan(report.current.capMb);
  expect(report.proposal).toMatchObject({ retentionDays: 45, toolRetentionDays: 14 });
  expect(report.proposal.reason).toContain("retention ceiling");
  expect(report.proposal.reason).toContain("disk-share cap");
});

/** Bytes per day of each class, as the advisor measures them. */
function growth(dir: string): { tool: number; authored: number } {
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW }), shard = store.dir; store.close();
  const { bytes, authoredBytes } = captureShardGrowth(shard, iso(NOW - 7 * DAY));
  return { tool: (bytes - authoredBytes) / 7, authored: authoredBytes / 7 };
}
const share = (bytes: number) => ({ freeBytes: Math.ceil(bytes / 0.02) + 50 });

test("#1114 design 3: disk pressure cuts the tool window to one day before the authored window moves, and stops at the floor", () => {
  const dir = home();
  seed(dir, "proj", 35, iso(NOW - DAY)); seed(dir, "proj", 35, iso(NOW - DAY), 1000, "Record");
  const { tool, authored } = growth(dir);
  expect(tool).toBeGreaterThan(0); expect(authored).toBeGreaterThan(0);
  const at = (bytes: number) => capacityReport({ home: dir, ...readings(share(bytes)) }).proposal;
  const cases: [number, number, number][] = [[14, 45, 0], [13.5, 45, 13], [8.5, 45, 8], [1, 45, 1]];
  for (const [toolDays, authoredDays, expected] of cases)
    expect(at(tool * toolDays + authored * authoredDays)).toMatchObject({ retentionDays: 45, toolRetentionDays: expected || 14 });
  expect(at(tool + authored * 41.5)).toMatchObject({ retentionDays: 41, toolRetentionDays: 1 });
  const floor = at(tool + authored * 37.5);
  expect(floor).toMatchObject({ retentionDays: 37, toolRetentionDays: 1 }); expect(floor.reason).not.toContain("cannot hold");
  const short = at(tool + authored * 20);
  expect(short).toMatchObject({ retentionDays: 37, toolRetentionDays: 1 });
  expect(short.reason).toContain("the share cannot hold the 37-day authored floor and one day of tool events");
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
  expect(r3.proposal).toMatchObject({ retentionDays: 45, toolRetentionDays: 7 });   // #1114: only the tool window is halved
  expect(r3.proposal.reason).toContain("R3 search RSS");
});

test("a tight disk share binds the tool window, and a smaller cap binds the cap", () => {
  const dir = home();
  seed(dir, "proj", 70, iso(NOW - DAY), 1000); // about 11 KB/day of tool growth
  const bound = capacityReport({ home: dir, ...readings(share(growth(dir).tool * 4.5)) });
  expect(bound.proposal).toMatchObject({ retentionDays: 45, toolRetentionDays: 4 });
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
  expect(r3.proposal.toolRetentionDays).toBeLessThan(14);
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
  expect(preview.preview.target).toMatchObject({ capMb: 64, retentionDays: 45, toolRetentionDays: 14 });   // the unset retention falls to the proposal: no growth is measured here, so the ceiling
  expect(readCaptureConfigFile(file)).toEqual({});
  const written = JSON.parse(await runCli(["capacity", "apply", "--cap-mb", "64", "--confirm", "--json"], agent)) as { written: { cap_mb: number; retention_days: number; tool_retention_days: number } };
  expect(written.written).toEqual({ cap_mb: 64, retention_days: 45, tool_retention_days: 14 }); // the unset values fall to the proposal
  expect(readCaptureConfigFile(file)).toEqual({ capMb: 64, retentionDays: 45 });
  expect(readToolRetentionFile(file)).toBe(14);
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
  const tightDisk = 3 * MB; // the share holds about five days of tool growth
  const disk = capacityReport({ home: dir, ...readings({ freeBytes: tightDisk }) });
  expect(disk.proposal.capMb).toBeLessThan(disk.current.capMb);
  expect(disk.proposal.retentionDays).toBeLessThan(disk.current.retentionDays);
  expect(disk.proposal.reasons).toEqual({
    disk: ["disk-share-retention", "disk-share-cap", "retention-above-short-term-window"], performance: [], performanceOnlyCuts: [],
  });
  const enoughDisk = 75_000 * MB;
  for (const rssMB of [290, 320]) {
    const withinLiveBound = capacityReport({ home: dir, ...readings({ freeBytes: enoughDisk, metrics: [{ at: iso(NOW), kind: "search", rssMB }] }) });
    expect(withinLiveBound.proposal).toMatchObject({ retentionDays: 45, toolRetentionDays: 14 });
    expect(withinLiveBound.proposal.reasons.performance).toEqual([]);
    expect(withinLiveBound.proposal.reasons.performanceOnlyCuts).toEqual([]);
  }
  const measured = capacityReport({ home: dir, ...readings({ freeBytes: enoughDisk, metrics: performance }) });
  expect(measured.proposal).toEqual({
    // The 365-day window is above the short-term ones whatever the readings, so only the cap is a performance-only cut.
    capMb: 750, retentionDays: 45, toolRetentionDays: 7,
    reason: "retention ceiling: 45 days fit the disk share, so the ceiling stops growth; disk-share cap: the cap is the largest size the disk-share bound allows; retention above short-term window: 365 authored and 365 tool days exceed 45 and 14; R3 search RSS: measured MCP search process peak exceeds 320 MB; R2 hook cost: measured hook latency or RSS exceeds the budget",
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

// ---- #1114: the short-term windows ----
const R3: MetricSample[] = [{ at: iso(NOW), kind: "search", rssMB: 321 }];
function configured(files: Record<string, unknown>): { dir: string; base: string } {
  const dir = home(), base = join(dir, "memory");
  mkdirSync(base, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(base, name), JSON.stringify(body));
  return { dir, base };
}

test("#1114 AC1: a 365-day home with ample disk names the excess, and preview then confirm change only the home default, both windows at once", async () => {
  const { dir, base } = configured({ "capture-config.json": { cap_mb: 1_000, retention_days: 365 } });
  const report = capacityReport({ home: dir, ...readings() });
  expect(report.current.retentionDays).toBe(365); expect(report.currentToolRetentionDays).toBe(365);
  expect(report.proposal).toMatchObject({ retentionDays: 45, toolRetentionDays: 14 });
  expect(report.proposal.reasons.disk).toContain("retention-above-short-term-window");
  expect(report.proposal.reason).toContain("365 authored and 365 tool days exceed 45 and 14");
  process.env.AMEM_HOME = base; cleanup.push(() => { delete process.env.AMEM_HOME; });
  const person = { cwd: dir, env: {}, stdinTTY: true }, file = join(base, "capture-config.json"), before = readFileSync(file, "utf8");
  await runCli(["capacity", "apply", "--cap-mb", "64", "--json"], person);
  expect(readFileSync(file, "utf8")).toBe(before);
  const listed = readdirSync(base).sort();
  await runCli(["capacity", "apply", "--cap-mb", "64", "--confirm", "--json"], person);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ cap_mb: 64, retention_days: 45, tool_retention_days: 14 });
  expect(readdirSync(base).sort()).toEqual(listed.filter(name => name !== "capture-config.preview.json"));
});

test("#1114: a tool window alone above 14 days is an excess, and the short-term defaults are not", () => {
  const long = configured({ "capture-config.json": { retention_days: 45, tool_retention_days: 30 } });
  expect(capacityReport({ home: long.dir, ...readings() }).proposal.reason).toContain("45 authored and 30 tool days exceed 45 and 14");
  expect(capacityReport({ home: home(), ...readings() }).proposal.reasons.disk).toEqual(["retention-ceiling", "disk-share-cap"]);
});

test("#1114 AC2: tight disk and high search RSS, alone and together, never propose authored below the floor", () => {
  const dir = home();
  seed(dir, "proj", 35, iso(NOW - DAY)); seed(dir, "proj", 35, iso(NOW - DAY), 1000, "Record");
  const { tool, authored } = growth(dir);
  // [bytes the share holds, authored, tool, tool after R3]
  for (const [bytes, days, plain, halved] of [[tool * 0.2, 37, 1, 1], [tool * 8.5 + authored * 45, 45, 8, 4], [tool * 1000 + authored * 1000, 45, 14, 7]] as const) {
    expect(capacityReport({ home: dir, ...readings(share(bytes)) }).proposal).toMatchObject({ retentionDays: days, toolRetentionDays: plain });
    expect(capacityReport({ home: dir, ...readings({ ...share(bytes), metrics: R3 }) }).proposal).toMatchObject({ retentionDays: days, toolRetentionDays: halved });
  }
});

test("#1114: an invalid settings file refuses the advisor, with an explicit --disk-share too", async () => {
  const { dir, base } = configured({ "settings.json": { "no.such.key": 1 } });
  expect(() => capacityReport({ memoryDir: base, ...readings() })).toThrow(/unknown key/);
  process.env.AMEM_HOME = base; cleanup.push(() => { delete process.env.AMEM_HOME; });
  for (const args of [["capacity"], ["capacity", "apply"], ["capacity", "apply", "--split"]])
    await expect(runCli([...args, "--disk-share", "0.02"], { cwd: dir, env: {}, stdinTTY: true })).rejects.toThrow(/unknown key/);
  expect(readdirSync(base).filter(name => name.includes("preview"))).toEqual([]);
});

test("#1114: the human preview shows a stored tool window that has no retention_days beside it", () => {
  const preview = { file: "/f", current: { toolRetentionDays: 7 }, target: { capMb: 1, retentionDays: 45, toolRetentionDays: 14 }, reason: "r" };
  expect(capacityApplyText({ preview }, undefined, { columns: 80 })).toContain("7 tool days");
  const split = { at: 1, split: [{ key: "k", dir: "/d", current: preview.current, target: preview.target, reason: "r" }], skipped: [], confirm: "c" };
  expect(capacitySplitText(split, undefined, { columns: 80 })).toContain("7 tool days");
});

test("#1114 design 4: the projection covers the proposed tool window, and the proposed cap stays the disk-share bound", () => {
  const dir = home();
  seed(dir, "proj", 70, iso(NOW - DAY));
  for (const [metrics, days] of [[[], 14], [R3, 7]] as const) {
    const report = capacityReport({ home: dir, ...readings({ metrics: [...metrics] }) });
    expect(report.projected).toEqual({ days, bytes: Math.round(report.capture.bytes + report.capture.bytesPerDay * days) });
    expect(report.proposal.capMb).toBe(Math.floor(0.02 * 500 * 1024));
  }
});

test("#1114 AC7: candidate age 60 and grace 7 propose 67 and 14, name the floor, and a home at 67 days is not excess", () => {
  const { dir } = configured({ "settings.json": { "candidates.age_days": 60, "candidates.shown_grace_days": 7, "capture.retention_days": 67 } });
  const report = capacityReport({ home: dir, ...readings() });
  expect(report.current.retentionDays).toBe(67);
  expect(report.proposal).toMatchObject({ retentionDays: 67, toolRetentionDays: 14 });
  expect(report.proposal.reason).toContain("authored floor: candidate age plus shown grace is 67 days, above the 45-day short-term window");
  expect(report.proposal.reasons.disk).toEqual(["retention-ceiling", "disk-share-cap"]);
});

test("#1114: a shard whose own file is longer than a split would write is named, and its idle floor is not an excess", () => {
  const dir = home(), base = join(dir, "memory");
  seed(dir, "proj", 1, iso(NOW - DAY));
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW }), file = join(store.dir, "config.json"); store.close();
  writeFileSync(file, JSON.stringify({ retention_days: 200, tool_retention_days: 100 }));
  const report = capacityReport({ memoryDir: base, ...readings() });
  expect(report.proposal.reason).toContain("1 shard has its own longer windows (amem capacity apply --split)");
  const { retentionDays, toolRetentionDays } = report.split[0]!;
  writeFileSync(file, JSON.stringify({ retention_days: retentionDays, tool_retention_days: toolRetentionDays }));
  expect(capacityReport({ memoryDir: base, ...readings() }).proposal.reasons.disk).not.toContain("retention-above-short-term-window");
});

test("#1114 AC6: a write that names a window never leaves a two-window file below the floor; each tool-only case has one result", () => {
  const { base } = configured({}), file = join(base, "capture-config.json"), defaults = { capMb: 512 };
  const put = (body: unknown) => writeFileSync(file, JSON.stringify(body)), body = () => JSON.parse(readFileSync(file, "utf8")) as unknown;
  const refused = (config: Parameters<typeof writeCaptureWindowsFile>[1], more: { floorDays?: number; inheritedRetentionDays?: number } = {}) => {
    const before = readFileSync(file, "utf8");
    expect(() => writeCaptureWindowsFile(file, config, { ...defaults, ...more })).toThrow(/authored floor.*amem capacity apply/);
    expect(readFileSync(file, "utf8")).toBe(before);
  };
  put({ cap_mb: 1 });
  refused({ retentionDays: 36, toolRetentionDays: 7 });
  refused({ retentionDays: 45, toolRetentionDays: 14 }, { floorDays: 67 });
  writeCaptureWindowsFile(file, { retentionDays: 37, toolRetentionDays: 7 }, defaults);
  expect(body()).toEqual({ cap_mb: 1, retention_days: 37, tool_retention_days: 7 });
  // Cap-only: the stored windows stay as found, below the floor or tool-only.
  for (const windows of [{ retention_days: 20, tool_retention_days: 7 }, { tool_retention_days: 7 }]) {
    put(windows); writeCaptureWindowsFile(file, { capMb: 3 }, defaults);
    expect(body()).toEqual({ ...windows, cap_mb: 3 });
  }
  // Tool-only: an inherited window at or above the floor becomes explicit; a shorter (machine retention 20) or unknown one is refused.
  put({ cap_mb: 1 });
  refused({ toolRetentionDays: 7 }, { inheritedRetentionDays: 20 });
  refused({ toolRetentionDays: 7 });
  writeCaptureWindowsFile(file, { toolRetentionDays: 7 }, { ...defaults, inheritedRetentionDays: 60 });
  expect(body()).toEqual({ cap_mb: 1, retention_days: 60, tool_retention_days: 7 });
  // A single legacy window is not a two-window file.
  put({ retention_days: 60 }); writeCaptureWindowsFile(file, { retentionDays: 20 }, defaults);
  expect(body()).toEqual({ cap_mb: 512, retention_days: 20 });
});

function homeApply() {
  const dir = home(), base = join(dir, "memory"), previous = process.env.AMEM_HOME;
  mkdirSync(base);
  process.env.AMEM_HOME = base;
  cleanup.push(() => { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; });
  const file = join(base, "capture-config.json"), original = JSON.stringify({ retention_days: 60, tool_retention_days: 30 });
  writeFileSync(file, original);
  const apply = (...args: string[]) => runCli(["capacity", "apply", "--cap-mb", "64", "--json", ...args], { cwd: dir, env: {}, stdinTTY: true });
  return { apply, base, file, unchanged: () => expect(readFileSync(file, "utf8")).toBe(original) };
}

for (const [bound, key, value] of [
  ["authored lower", "retentionDays", 36], ["authored upper", "retentionDays", 46],
  ["tool lower", "toolRetentionDays", 0], ["tool upper", "toolRetentionDays", 15],
] as const) test(`#1114 CLI refuses stale advisor ${bound} on confirm`, async () => {
  const w = homeApply();
  await w.apply();
  const file = join(w.base, "capture-config.preview.json"), saved = JSON.parse(readFileSync(file, "utf8"));
  saved.target[key] = value;
  writeFileSync(file, JSON.stringify(saved));
  await expect(w.apply("--confirm")).rejects.toThrow("capacity preview changed");
  w.unchanged();
});

for (const [authored, tool] of [[36, 14], [3651, 14], [45, 0], [3650, 3651], [45, 46]] as const)
  test(`#1114 CLI manual confirm refuses invalid windows ${authored}/${tool}`, async () => {
    const w = homeApply();
    await w.apply();
    await expect(w.apply("--retention-days", String(authored), "--tool-retention-days", String(tool), "--confirm")).rejects.toThrow(/retention/);
    w.unchanged();
  });

test("#1114 explicit CLI windows may exceed advisor ceilings but not bypass a new floor", async () => {
  const w = homeApply(), args = ["--retention-days", "60", "--tool-retention-days", "30"];
  await w.apply(...args);
  const settings = join(w.base, "settings.json");
  writeFileSync(settings, JSON.stringify({ "candidates.age_days": 60, "capture.retention_days": 67 }));
  await expect(w.apply(...args, "--confirm")).rejects.toThrow(/must be at least/);
  w.unchanged();
  writeFileSync(settings, "{}");
  await w.apply(...args);
  const result = JSON.parse(await w.apply(...args, "--confirm"));
  expect(result.written).toMatchObject({ retention_days: 60, tool_retention_days: 30 });
});
