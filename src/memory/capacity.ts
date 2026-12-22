import { readSettingValues, settingsReader } from "./settings-file.ts";
import { SETTING_VALUES, sqliteWaitMs, type StrictSettings } from "./wait-settings.ts";
import { memorySessionProcessOptions } from "./platform.ts";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import { memoryBase } from "./home.ts";
import { MCP_PHASE_NAMES, readMetrics, type MetricSample } from "./metrics.ts";
export { appendMetrics, readMetrics, metricsPath, type MetricSample } from "./metrics.ts";
import { walkShards } from "./catalog.ts";
import { lifecycleResolver } from "./lifecycle.ts";
import { captureShardGrowth, captureShardStats, readCaptureConfig, readCaptureConfigFile, type CaptureConfig } from "./capture.ts";
import { readToolRetentionFile, shardWindowDays } from "./capture-windows.ts";
import { ADVISOR_BUILT_INS, advisorSettings } from "./capacity-settings.ts";
import { ADVISOR_TOOL_DAYS, authoredCeilingDays, idleDays, splitWindowBounds, MAX_WRITABLE_DAYS, SplitWindowError } from "./idle-windows.ts";
import { LIVE_MCP_SEARCH_RSS_MB } from "./capacity-bounds.ts";


/**
 * #13 R7: the capacity advisor. `capacityReport()` reads this machine's load and proposes capture bounds; the
 * `amem capacity` CLI renders it and `amem capacity apply` writes the home default config after a preview. An
 * marked CLI calls may read the proposal; the CLI applies only after a matching preview and `--confirm`.
 *
 * Proposal rule: the cap is the disk-share bound itself (owner decision 2026-10-17, item 2; default 2% of free space, configurable). The windows are the
 * short-term ones (#1114): 14 days for tool events and 45 for authored rows, or the authored floor (candidate age plus shown grace) when that is longer.
 * A disk share too small for them shortens the tool window first and never takes the authored window below the floor. R2 halves the cap and R3 halves
 * the tool window. The reason names every binding constraint: `disk-share retention` or `retention ceiling`, `authored floor`, `disk-share cap`,
 * `retention above short-term window`, `R3 search RSS`, `R2 hook cost`. The advisor never writes: the CLI applies only after a preview and matching `--confirm`.
 *
 * Metrics: a small rolling `metrics.jsonl` in the memory home (not a memory log: it is trimmed, never synced).
 * `scripts/measure-budget.ts` writes only to its synthetic home; the P3 hooks will append real samples per invocation.
 */

const p95 = (samples: number[]): number | null => samples.length ? [...samples].sort((a, b) => a - b)[Math.max(0, Math.ceil(samples.length * 0.95) - 1)]! : null;

function diskReadings(path: string): { freeBytes: number; totalBytes: number } {
  const df = spawnSync("df", ["-k", path], { ...memorySessionProcessOptions(), encoding: "utf8" });
  const line = df.stdout?.trim().split("\n").at(-1) ?? "";
  const fields = line.split(/\s+/);
  const total = Number(fields[1]), avail = Number(fields[3]);
  if (df.status !== 0 || !Number.isFinite(total) || !Number.isFinite(avail)) throw new Error(`df could not read ${path}`);
  return { freeBytes: avail * 1024, totalBytes: total * 1024 };
}

/** Best-effort memory pressure: macOS `memory_pressure`, Linux `/proc/pressure/memory`; null when neither answers. */
function memoryPressure(): string | null {
  if (process.platform === "darwin") {
    const r = spawnSync("/usr/bin/memory_pressure", [], { ...memorySessionProcessOptions(), encoding: "utf8" });
    const free = /System-wide memory free percentage:\s*(\d+)%/.exec(r.stdout ?? "")?.[1];
    if (free !== undefined) return `free ${free}%`;
    const level = /The system has (?:memory pressure level )?(\w+)/.exec(r.stdout ?? "")?.[1];
    return level ?? null;
  }
  try {
    const avg10 = /avg10=([\d.]+)/.exec(readFileSync("/proc/pressure/memory", "utf8"))?.[1];
    return avg10 === undefined ? null : `avg10 ${avg10}`;
  } catch { return null; }
}

export interface CapacityReport {
  at: string;
  capture: { shards: number; bytes: number; rows: number; rowsPerDay: number; bytesPerDay: number };
  disk: { freeBytes: number; totalBytes: number };
  memory: { totalBytes: number; pressure: string | null };
  metrics: { samples: number; hookP95Ms: number | null; hookRssMB: number | null; searchP95Ms: number | null; searchRssMB: number | null; mcpPhasePeak: { phase: string; wallMs: number; rssMB: number; peakRaised: boolean; shared?: boolean } | null };
  projected: { days: number; bytes: number };
  /** The home default in effect: cap and authored window, as a shard without its own file reads them. */
  current: CaptureConfig;
  /** #1114: the home default tool-event window in effect, never longer than `current.retentionDays`. */
  currentToolRetentionDays: number;
  diskShare: number;
  proposal: {
    capMb: number; retentionDays: number; reason: string;
    /** #1114: the proposed tool-event window, never longer than `retentionDays`. */
    toolRetentionDays: number;
    reasons: {
      disk: ("disk-share-retention" | "retention-ceiling" | "disk-share-cap" | "retention-above-short-term-window")[];
      performance: ("r3-search-rss" | "r2-hook-cost")[];
      performanceOnlyCuts: ("retention" | "cap")[];
    };
  };
  /** #15 D7: the per-shard split of the global capture budget (the disk share, less what forgotten shards still hold), one row per non-forgotten shard. A proposal; applying it requires a matching preview and `--confirm`. */
  split: ShardSplit[];
  /** Why `split` is empty although shards exist: the budget cannot give each shard its 1 MB minimum, or a quiet shard needs a longer window than can be written. Absent when the split was made. */
  splitRefused?: string;
}

export interface ShardSplit { key: string; capMb: number; retentionDays: number; toolRetentionDays: number; reason: string }
export interface SplitInput {
  /** The global capture budget in bytes: the disk-share bound the single-shard advisor already uses. */
  budgetBytes: number;
  shards: { key: string; useBytes: number; growthBytesPerDay: number; lastAt: string | null }[];
  now: number;
  /** The effective authored floor in days (#1114, `authoredFloorDays`); the built-in floor when absent. */
  authoredFloorDays?: number;
  /** #1129 T11: the `capacity.*` settings. Each takes its built-in when absent; an absent split floor follows `authoredFloorDays`. */
  splitFloorDays?: number;
  ceilingDays?: number;
  activityHalfLifeDays?: number;
  activityFloor?: number;
  horizonDays?: number;
}

/** Share `amount` whole MB over `items` in proportion to weight x want, no item above its want (a bounded water-fill); the shares sum to at most `amount`. */
function waterFill(items: { key: string; weight: number; want: number }[], amount: number): Map<string, number> {
  const out = new Map<string, number>(items.map(item => [item.key, 0]));
  let free = items.filter(item => item.want > 0), remaining = amount;
  for (let guard = 0; guard <= items.length && free.length; guard++) {
    const total = free.reduce((sum, item) => sum + item.weight * item.want, 0);
    const share = (item: (typeof items)[number]) => remaining * item.weight * item.want / total;
    const high = free.filter(item => share(item) > item.want);
    if (high.length) { for (const item of high) { out.set(item.key, item.want); remaining -= item.want; } free = free.filter(item => !high.includes(item)); continue; }
    for (const item of free) out.set(item.key, Math.floor(share(item)));
    break;
  }
  return out;
}

/**
 * #15 D7: split one global capture budget across shards. Only capture is in it: the inputs are capture bytes, capture growth and the last capture time,
 * so curated notes, goals and work lists have no quantity here to evict.
 *
 * Each shard has an activity weight, 0.5 per 14 days since its last capture (a shard with none counts as a year cold), plus a small floor. What a shard needs
 * is what it holds now plus 30 days of its growth scaled by that weight. Three cases, by what fits:
 * 1. every need fits: each shard gets its need and the surplus goes by weight.
 * 2. every shard's use fits but not every need: each shard gets its use first (rounded up to whole MB, at least 1), and only the headroom is shared, by weight times
 *    the growth it asked for, so a cold shard keeps what it holds and a hot one gets the room.
 * 3. the use itself does not fit: the budget is shared by weight times need, between 1 MB and the need, so cold shards shrink first, and a shard pushed
 *    below what it holds says so.
 * The caps are whole MB, each at least 1 (a cap of 0 is not a bound), and their sum never exceeds the budget. When the budget holds fewer whole MB than there are shards, no split can
 * satisfy both, so the function refuses with `SplitBudgetError` instead of returning an over-budget proposal.
 * A shard's authored window runs from the authored floor to the ceiling by activity, and its tool window is 14 days. Neither is shorter than its idle time plus the
 * authored floor (authored) or plus 14 days (tool): gc counts age from now, so a shorter window would delete rows the shard still holds.
 */
/** The budget cannot give every shard its 1 MB minimum: there is no valid split to propose. */
export class SplitBudgetError extends Error {}

export function capacitySplit(input: SplitInput): ShardSplit[] {
  if (!Number.isFinite(input.budgetBytes) || input.budgetBytes < 0) throw new Error("the capture budget must be a finite number of bytes, zero or more");
  if (!Number.isFinite(input.now)) throw new Error("the split needs a clock");
  for (const shard of input.shards) {
    if (!Number.isFinite(shard.useBytes) || shard.useBytes < 0) throw new Error(`shard use must be a finite number of bytes, zero or more (${shard.key})`);
    if (!Number.isFinite(shard.growthBytesPerDay) || shard.growthBytesPerDay < 0) throw new Error(`shard growth must be a finite number of bytes per day, zero or more (${shard.key})`);
  }
  const floorDays = input.authoredFloorDays ?? ADVISOR_BUILT_INS.floorDays, configuredCeiling = input.ceilingDays ?? ADVISOR_BUILT_INS.ceilingDays;
  const splitFloorDays = Math.max(floorDays, input.splitFloorDays ?? floorDays), ceilingDays = authoredCeilingDays(floorDays, configuredCeiling);
  const halfLifeDays = input.activityHalfLifeDays ?? ADVISOR_BUILT_INS.activityHalfLifeDays, horizonDays = input.horizonDays ?? ADVISOR_BUILT_INS.horizonDays;
  const activityFloor = input.activityFloor ?? ADVISOR_BUILT_INS.activityFloor;
  for (const [name, days] of [["authored floor", floorDays], ["split floor", splitFloorDays], ["retention ceiling", configuredCeiling], ["activity half-life", halfLifeDays], ["growth horizon", horizonDays]] as const)
    if (!Number.isFinite(days) || days <= 0) throw new Error(`the ${name} must be a finite number of days above zero; check the capacity settings with amem config show`);
  if (!Number.isFinite(activityFloor) || activityFloor < 0) throw new Error("the activity floor must be a finite number, zero or more; check capacity.activity_floor with amem config show");
  if (splitFloorDays > ceilingDays) throw new Error(`the split floor (${splitFloorDays}) must be at most ${ceilingDays} days, the larger of the retention ceiling and the authored floor; lower it with amem config set capacity.split_retention_floor_days`);
  const shards = [...input.shards].sort((a, b) => a.key.localeCompare(b.key));
  if (!shards.length) return [];
  const budgetMb = Math.floor(input.budgetBytes / MB);
  if (budgetMb < shards.length) throw new SplitBudgetError(`the capture budget holds ${budgetMb} MB, fewer than the ${shards.length} shards that each need a 1 MB minimum; free disk or raise --disk-share before splitting`);
  const rows = shards.map((shard) => {
    const idle = idleDays(shard.lastAt, input.now), bounds = splitWindowBounds(idle, floorDays, configuredCeiling, splitFloorDays);
    const activity = Math.pow(0.5, (idle ?? 365) / halfLifeDays);
    const weight = Math.max(activity + activityFloor, 1e-300); // a zero floor and a long idle time must not make every weight zero
    const useMb = shard.useBytes / MB, growthMb = shard.growthBytesPerDay / MB;
    const base = Math.max(1, Math.ceil(useMb)), need = Math.max(base, Math.ceil(useMb + growthMb * horizonDays * activity));
    const retentionDays = Math.max(Math.round(splitFloorDays + (ceilingDays - splitFloorDays) * activity), bounds.minAuthored);
    const toolRetentionDays = Math.min(retentionDays, bounds.maxTool);
    if (retentionDays > MAX_WRITABLE_DAYS)
      throw new SplitWindowError(`${shard.key} needs ${retentionDays} authored days to keep the rows it holds, above the ${MAX_WRITABLE_DAYS}-day limit; lower candidates.age_days or candidates.shown_grace_days with amem config set, or take the project out with amem project forget`);
    return { key: shard.key, useMb, activity, weight, base, need, retentionDays, toolRetentionDays, cap: 1 };
  });
  const totalNeed = rows.reduce((sum, row) => sum + row.need, 0), totalBase = rows.reduce((sum, row) => sum + row.base, 0);
  const reasons = new Map<string, string>();
  if (totalNeed <= budgetMb) {
    const surplus = budgetMb - totalNeed, totalWeight = rows.reduce((sum, row) => sum + row.weight, 0);
    for (const row of rows) {
      row.cap = row.need + Math.floor(surplus * row.weight / totalWeight);
      reasons.set(row.key, `fits the budget: keeps its ${row.useMb.toFixed(1)} MB in use plus growth headroom for ${horizonDays} days at its recent activity (weight ${row.activity.toFixed(2)})`);
    }
  } else if (totalBase <= budgetMb) {
    const extra = waterFill(rows.map(row => ({ key: row.key, weight: row.weight, want: row.need - row.base })), budgetMb - totalBase);
    for (const row of rows) {
      row.cap = row.base + (extra.get(row.key) ?? 0);
      reasons.set(row.key, `budget is tight: keeps the ${row.useMb.toFixed(1)} MB it holds, and its growth headroom is shared by recent activity (weight ${row.activity.toFixed(2)})`);
    }
  } else {
    // The use itself does not fit: shares by weight x need, between 1 MB and the need; fix the violators of one bound at a time and share what is left.
    let free = [...rows], remaining = budgetMb;
    const fixed = new Map<string, number>();
    for (let guard = 0; guard <= rows.length && free.length; guard++) {
      const total = free.reduce((sum, row) => sum + row.weight * row.need, 0);
      const share = (row: (typeof rows)[number]) => remaining * row.weight * row.need / total;
      const low = free.filter(row => share(row) < 1), high = free.filter(row => share(row) > row.need);
      if (low.length) { for (const row of low) { fixed.set(row.key, 1); remaining -= 1; } free = free.filter(row => !low.includes(row)); continue; }
      if (high.length) { for (const row of high) { fixed.set(row.key, row.need); remaining -= row.need; } free = free.filter(row => !high.includes(row)); continue; }
      for (const row of free) fixed.set(row.key, Math.max(1, Math.floor(share(row))));
      free = [];
    }
    for (const row of rows) {
      row.cap = fixed.get(row.key) ?? 1;
      reasons.set(row.key, row.cap < row.useMb
        ? `budget forces shrink: the global budget is smaller than what the shards hold, and this shard's recent activity (weight ${row.activity.toFixed(2)}) ranks it ${row.cap <= 1 ? "last: the 1 MB minimum" : "below the others"}`
        : `budget is tight: capped below its growth headroom by recent activity (weight ${row.activity.toFixed(2)}), still above what it holds`);
    }
  }
  return rows.map(row => ({ key: row.key, capMb: row.cap, retentionDays: row.retentionDays, toolRetentionDays: row.toolRetentionDays, reason: reasons.get(row.key)! }));
}

const MB = 1048576;

export function capacityReport(opts: {
  home?: string; memoryDir?: string; diskShare?: number; now?: () => number;
  /** Tests and fixtures inject machine readings; the CLI always uses the native ones. */
  inject?: { disk?: { freeBytes: number; totalBytes: number }; memoryPressure?: string | null; metrics?: MetricSample[] };
} = {}): CapacityReport {
  if (opts.memoryDir !== undefined && opts.home !== undefined) throw new Error("choose a home or an exact memory directory");
  const base = opts.memoryDir ?? memoryBase(opts.home);
  mkdirSync(base, { recursive: true, mode: 0o700 }); // a report on a fresh home still needs a path df can read
  const now = opts.now ?? Date.now;
  const values = (opts as StrictSettings)[SETTING_VALUES] ?? readSettingValues(base), advisor = advisorSettings(values), { growthDays, floorDays } = advisor;
  const since = new Date(now() - growthDays * 24 * 3600_000).toISOString();
  const shards = walkShards(base), waitMs = sqliteWaitMs(settingsReader(values)), stateOf = lifecycleResolver(base);
  let bytes = 0, rows = 0, growthRows = 0, growthBytes = 0, authoredGrowthBytes = 0, forgottenBytes = 0;
  const perShard: SplitInput["shards"] = [];
  const ceilingDays = authoredCeilingDays(floorDays, advisor.ceilingDays), toolCeilingDays = Math.min(ADVISOR_TOOL_DAYS, ceilingDays);
  let excessShards = 0;
  for (const shard of shards) {
    let useBytes = 0, growthShard = 0, lastAt: string | null = null;
    for (const dir of shard.machineDirs) {
      const total = captureShardStats(dir, waitMs);
      rows += total.rows;
      bytes += total.bytes;
      useBytes += total.bytes;
      if (total.lastAt && (lastAt === null || total.lastAt > lastAt)) lastAt = total.lastAt;
      const growth = captureShardGrowth(dir, since, waitMs);
      growthRows += growth.rows;
      growthBytes += growth.bytes;
      authoredGrowthBytes += growth.authoredBytes;
      growthShard += growth.bytes;
    }
    if (stateOf(shard.key) === "forgotten") forgottenBytes += useBytes;
    else {
      perShard.push({ key: shard.key, useBytes, growthBytesPerDay: growthShard / growthDays, lastAt });
      // #1114: a shard whose own file is longer than a split would write is named; the home proposal does not change that file.
      const bounds = splitWindowBounds(idleDays(lastAt, now()), floorDays, advisor.ceilingDays, advisor.splitFloorDays);
      if (shard.machineDirs.some(dir => {
        const file = join(dir, "config.json");
        if (readCaptureConfigFile(file).retentionDays === undefined && readToolRetentionFile(file) === undefined) return false;
        const own = shardWindowDays(dir, base);
        return own.authored > bounds.maxAuthored || own.tool > bounds.maxTool;
      })) excessShards++;
    }
  }
  const rowsPerDay = growthRows / growthDays, bytesPerDay = growthBytes / growthDays;
  const disk = opts.inject?.disk ?? diskReadings(base);
  const pressure = opts.inject?.memoryPressure !== undefined ? opts.inject.memoryPressure : memoryPressure();
  const samples = opts.inject?.metrics ?? readMetrics(base);
  const hookWalls = samples.filter((s) => s.kind === "hook" && typeof s.wallMs === "number").map((s) => s.wallMs!);
  const hookRss = samples.filter((s) => s.kind === "hook" && typeof s.rssMB === "number").map((s) => s.rssMB!);
  // #485: every completed read-tool call appends a `search` sample carrying its tool name; R3's reading is `amem_search`'s.
  // A sample without a tool name counts as a search reading, so a hand-written or pre-#485 sample is still read.
  const searchSamples = samples.filter((s) => s.kind === "search" && (s.tool === undefined || s.tool === "amem_search"));
  const searchWalls = searchSamples.filter((s) => typeof s.wallMs === "number").map((s) => s.wallMs!);
  const searchRss = searchSamples.filter((s) => typeof s.rssMB === "number").map((s) => s.rssMB!);
  const phases = samples.filter(s => s.kind === "mcp-phase" && typeof s.tool === "string" && (MCP_PHASE_NAMES as readonly string[]).includes(s.tool) && typeof s.wallMs === "number" && Number.isFinite(s.wallMs) && s.wallMs >= 0 && typeof s.rssMB === "number" && Number.isFinite(s.rssMB) && s.rssMB > 0 && typeof s.peakRaised === "boolean");
  const peak = phases.reduce<MetricSample | undefined>((best, row) => !best || row.rssMB! > best.rssMB! ? row : best, undefined);
  const mcpPhasePeak = peak ? { phase: peak.tool!, wallMs: peak.wallMs!, rssMB: peak.rssMB!, peakRaised: peak.peakRaised!, ...(peak.shared === true ? { shared: true } : {}) } : null;
  const metrics = { mcpPhasePeak, samples: samples.length, hookP95Ms: p95(hookWalls), hookRssMB: p95(hookRss), searchP95Ms: p95(searchWalls), searchRssMB: p95(searchRss) };

  // The home default through the resolver every shard uses (home file, machine configuration, settings file, built-in). `base` holds no shard config.json.
  const windows = shardWindowDays(base, base), currentToolRetentionDays = windows.tool;
  const current: CaptureConfig = { capMb: readCaptureConfig(base, base).capMb, retentionDays: windows.authored };
  const diskShare = opts.diskShare ?? advisor.diskShare;
  // The single proposal below is one shard's bounds (the home default). #15 T5 (D7): `split` shares the machine-wide budget across the shards, so a
  // home with N shards no longer holds N x cap once `amem capacity apply --split --confirm` writes it.
  const budgetBytes = diskShare * disk.freeBytes;
  // The cap is the largest the disk share allows, above the current one when there is room (owner decision 2026-10-17, item 2). The windows are the
  // short-term ones: a longer setting is named and proposed down (#1114).
  let capMb = Math.max(1, Math.floor(budgetBytes / MB));
  let retentionDays = ceilingDays, toolDays = toolCeilingDays;
  const binding: string[] = [];
  const reasons: CapacityReport["proposal"]["reasons"] = { disk: [], performance: [], performanceOnlyCuts: [] };
  // Steady state holds each class for its own window. The tool window is cut first, down to one day; only then does the authored window
  // go down, and never below its floor (#1114).
  const authoredPerDay = authoredGrowthBytes / growthDays, toolPerDay = bytesPerDay - authoredPerDay;
  const held = (tool: number, authored: number) => toolPerDay * tool + authoredPerDay * authored;
  if (held(toolDays, retentionDays) > budgetBytes) {
    const room = budgetBytes - authoredPerDay * retentionDays;
    toolDays = toolPerDay > 0 && room > 0 ? Math.min(toolDays, Math.max(1, Math.floor(room / toolPerDay))) : 1;
    if (held(toolDays, retentionDays) > budgetBytes && authoredPerDay > 0)
      retentionDays = Math.max(floorDays, Math.min(retentionDays, Math.floor((budgetBytes - toolPerDay * toolDays) / authoredPerDay)));
    const short = held(toolDays, retentionDays) > budgetBytes;
    reasons.disk.push("disk-share-retention");
    binding.push(`disk-share retention: steady-state capture at the current growth fills the disk-share bound${short ? `; the share cannot hold the ${floorDays}-day authored floor and one day of tool events, which stay` : ""}`);
  } else {
    reasons.disk.push("retention-ceiling");
    binding.push(`retention ceiling: ${ceilingDays} days fit the disk share, so the ceiling stops growth`);
  }
  if (floorDays > advisor.ceilingDays)
    binding.push(`authored floor: candidate age plus shown grace is ${floorDays} days, above the ${advisor.ceilingDays}-day short-term window, so the floor is the ceiling`);
  if (advisor.configuredSplitFloorDays !== undefined && advisor.configuredSplitFloorDays < floorDays)
    binding.push(`split floor: capacity.split_retention_floor_days (${advisor.configuredSplitFloorDays}) is below candidate age plus shown grace, so splits keep the ${floorDays}-day floor`);
  reasons.disk.push("disk-share-cap");
  binding.push("disk-share cap: the cap is the largest size the disk-share bound allows");
  const homeExcess = current.retentionDays > ceilingDays || currentToolRetentionDays > toolCeilingDays;
  if (homeExcess || excessShards) {
    const shardText = `${excessShards} shard${excessShards === 1 ? " has its" : "s have their"} own longer windows (amem capacity apply --split)`;
    reasons.disk.push("retention-above-short-term-window");
    binding.push(`retention above short-term window: ${[
      ...(homeExcess ? [`${current.retentionDays} authored and ${currentToolRetentionDays} tool days exceed ${ceilingDays} and ${toolCeilingDays}`] : []),
      ...(excessShards ? [shardText] : [])].join(", ")}`);
  }
  if (metrics.searchRssMB !== null && metrics.searchRssMB > LIVE_MCP_SEARCH_RSS_MB) {
    // The tool window carries the search volume; the authored window keeps its floor (#1114).
    const reducedDays = Math.max(1, Math.floor(toolDays / 2));
    if (toolDays >= currentToolRetentionDays && reducedDays < currentToolRetentionDays) reasons.performanceOnlyCuts.push("retention");
    toolDays = reducedDays;
    reasons.performance.push("r3-search-rss");
    binding.push(`R3 search RSS: measured MCP search process peak exceeds ${LIVE_MCP_SEARCH_RSS_MB} MB`);
  }
  if ((metrics.hookRssMB !== null && metrics.hookRssMB > advisor.hookRssMb) || (metrics.hookP95Ms !== null && metrics.hookP95Ms > advisor.hookP95Ms)) {
    const reducedCap = Math.max(1, Math.floor(capMb / 2));
    if (capMb >= current.capMb && reducedCap < current.capMb) reasons.performanceOnlyCuts.push("cap");
    capMb = reducedCap;
    reasons.performance.push("r2-hook-cost");
    binding.push("R2 hook cost: measured hook latency or RSS exceeds the budget");
  }
  const reason = binding.join("; ");
  // The split shares the same disk-share budget; what a forgotten shard still holds on disk is not available to the others.
  let split: ShardSplit[] = [], splitRefused: string | undefined;
  try { split = capacitySplit({ budgetBytes: Math.max(0, budgetBytes - forgottenBytes), shards: perShard, now: now(), authoredFloorDays: floorDays, splitFloorDays: advisor.splitFloorDays,
    ceilingDays: advisor.ceilingDays, activityHalfLifeDays: advisor.activityHalfLifeDays, activityFloor: advisor.activityFloor, horizonDays: advisor.horizonDays }); }
  catch (error) { if (!(error instanceof SplitBudgetError || error instanceof SplitWindowError)) throw error; splitRefused = error.message; }
  return {
    at: new Date(now()).toISOString(),
    capture: { shards: shards.length, bytes, rows, rowsPerDay, bytesPerDay },
    disk,
    memory: { totalBytes: totalmem(), pressure },
    metrics,
    projected: { days: toolDays, bytes: Math.round(bytes + bytesPerDay * toolDays) },
    current,
    currentToolRetentionDays,
    diskShare,
    proposal: { capMb, retentionDays, toolRetentionDays: toolDays, reason, reasons },
    split,
    ...(splitRefused ? { splitRefused } : {}),
  };
}



