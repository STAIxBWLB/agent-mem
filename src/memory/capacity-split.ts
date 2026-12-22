import { assertCliPolicy } from "./cli-attribution.ts";
import { lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { capacityReport, type ShardSplit } from "./capacity.ts";
import { captureShardStats, readCaptureConfigFile, type CaptureConfig } from "./capture.ts";
import { idleDays, splitWindowBounds } from "./idle-windows.ts";
import { readToolRetentionFile, writeCaptureWindowsFile } from "./capture-windows.ts";
import { advisorSettings } from "./capacity-settings.ts";
import { loadSettings, validateCaptureUpdate, type SettingsSnapshot } from "./settings.ts";
import { settingsReader } from "./settings-file.ts";
import { SETTING_VALUES, sqliteWaitMs, type StrictSettings } from "./wait-settings.ts";
import { walkShards } from "./catalog.ts";
import { lifecycleResolver } from "./lifecycle.ts";
import { machineId } from "./store.ts";

/**
 * #15 T5 / D7: `amem capacity apply --split`. Writes each shard's own capture config (`machine/<id>/config.json`, which overrides the home default) with its
 * share of the global budget. Like the other apply, it uses two steps:
 * a preview that records which shards, which current configs and which target values the person is shown, and a `--confirm` that writes exactly those
 * target values and nothing recomputed. It refuses unless the set of shards and every shard's current config are unchanged, and unless the preview is younger
 * than `PREVIEW_MAX_AGE_MS`: a week-old preview cannot write a cap the person never saw, and free disk drifting a little between the two steps changes nothing
 * that is written. A forgotten shard is never written. This changes capture bounds only: gc and the capture path apply them later, in bounded
 * batches (R2); nothing is evicted here, and no curated note, goal or work list is read or written.
 */

/** Both windows are previewed and written together (#1114). */
export interface SplitTarget { key: string; dir: string; current: Partial<CaptureConfig> & { toolRetentionDays?: number }; target: CaptureConfig & { toolRetentionDays: number }; reason: string }
export interface SplitPreview { at: number; split: SplitTarget[]; skipped: string[] }
/** A preview older than this is refused: the person saw those values, but the readings behind them are stale. */
export const PREVIEW_MAX_AGE_MS = 3600_000;

const previewPath = (base: string): string => join(base, "capacity-split.preview.json");

/**
 * One target per non-forgotten shard that has a directory of this machine. A shard that only another machine has (a synced home) is never written here: that
 * machine's config is its own, so the shard is left out and named in `skipped`. The directory is matched by its name, which is portable, not by a path suffix.
 */
function targets(base: string, split: ShardSplit[]): { targets: SplitTarget[]; skipped: string[] } {
  const dirs = new Map(walkShards(base).map(shard => [shard.key, shard.machineDirs]));
  const stateOf = lifecycleResolver(base);
  const machine = machineId(base).id;
  const out: SplitTarget[] = [], skipped: string[] = [];
  for (const row of split) {
    if (stateOf(row.key) === "forgotten") continue;
    const dir = (dirs.get(row.key) ?? []).find(candidate => basename(candidate) === machine);
    if (!dir) { skipped.push(row.key); continue; }
    const file = join(dir, "config.json"), tool = readToolRetentionFile(file);
    const current = { ...readCaptureConfigFile(file), ...(tool === undefined ? {} : { toolRetentionDays: tool }) };
    out.push({ key: row.key, dir, current, target: { capMb: row.capMb, retentionDays: row.retentionDays, toolRetentionDays: row.toolRetentionDays }, reason: row.reason });
  }
  return { targets: out, skipped };
}

function validateTargets(snapshot: SettingsSnapshot, rows: SplitTarget[]): void {
  for (const row of rows) {
    try { validateCaptureUpdate(snapshot, join(row.dir, "config.json"), row.target); }
    catch (error) { throw new Error(`${(error as Error).message}; re-run amem capacity apply --split without --confirm`); }
  }
}

export function previewSplit(base: string, opts: { diskShare?: number; now?: () => number } = {}): SplitPreview & { confirm: string } {
  const now = (opts.now ?? Date.now)();
  const snapshot = loadSettings(base); // one read for the report, the targets and the window check (#1129 T11)
  const report = capacityReport({ memoryDir: base, now: () => now, ...({ [SETTING_VALUES]: snapshot.home } as StrictSettings), ...(opts.diskShare !== undefined ? { diskShare: opts.diskShare } : {}) });
  if (report.splitRefused) throw new Error(`capacity apply --split: ${report.splitRefused}`);
  const found = targets(base, report.split);
  validateTargets(snapshot, found.targets);
  const preview: SplitPreview = { at: now, split: found.targets, skipped: found.skipped };
  assertCliPolicy(preview);
  writeFileSync(previewPath(base), JSON.stringify(preview) + "\n", { mode: 0o600 });
  return { ...preview, confirm: "re-run with --confirm to write each shard's share" };
}

export function applySplit(base: string, opts: { diskShare?: number; now?: () => number } = {}): { split: SplitTarget[]; written: { key: string; cap_mb: number; retention_days: number; tool_retention_days: number }[] } {
  const file = previewPath(base);
  let approved: SplitPreview;
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error();
    approved = JSON.parse(readFileSync(file, "utf8")) as SplitPreview;
  } catch { throw new Error("capacity apply --split needs a preview first; re-run without --confirm"); }
  const now = (opts.now ?? Date.now)();
  const snapshot = loadSettings(base); // one read for the report, the targets and the window check (#1129 T11)
  const report = capacityReport({ memoryDir: base, now: () => now, ...({ [SETTING_VALUES]: snapshot.home } as StrictSettings), ...(opts.diskShare !== undefined ? { diskShare: opts.diskShare } : {}) });
  if (report.splitRefused) throw new Error(`capacity apply --split: ${report.splitRefused}`);
  const live = targets(base, report.split).targets;
  const age = now - approved.at;
  if (!Number.isFinite(age) || age < 0 || age > PREVIEW_MAX_AGE_MS) throw new Error("capacity preview is out of date (older than an hour); re-run without --confirm");
  // What was previewed is what is written: the same shards, each with the config the person saw replaced by the target the person saw.
  const identity = (rows: SplitTarget[]) => JSON.stringify(rows.map(({ key, dir, current }) => ({ key, dir, current })));
  if (!Array.isArray(approved.split) || identity(approved.split) !== identity(live)) throw new Error("capacity preview changed (a shard appeared or went, or a shard's config moved); re-run without --confirm");
  assertCliPolicy({ approved, live });
  // Every target is checked before the first write. A preview saved by an older release has no tool window (#1114).
  if (approved.split.some(row => typeof row.target?.toolRetentionDays !== "number"))
    throw new Error("capacity preview has no tool windows (an older amem saved it); re-run amem capacity apply --split without --confirm");
  validateTargets(snapshot, approved.split);
  const { floorDays, ceilingDays, splitFloorDays } = advisorSettings(snapshot.home);
  // New captures can lower both idle ceilings. Check the entire saved split before writing any shard.
  const shards = new Map(walkShards(base).map(shard => [shard.key, shard.machineDirs])), waitMs = sqliteWaitMs(settingsReader(snapshot.home));
  for (const { key, target } of approved.split) {
    const last = (shards.get(key) ?? []).map(dir => captureShardStats(dir, waitMs).lastAt).filter(at => at !== null).sort().at(-1) ?? null;
    const { minAuthored, maxAuthored, minTool, maxTool } = splitWindowBounds(idleDays(last, now), floorDays, ceilingDays, splitFloorDays);
    if (target.retentionDays < minAuthored || target.toolRetentionDays < minTool)
      throw new Error(`capacity preview is out of date: ${key} now needs at least ${minAuthored} authored and ${minTool} tool days; re-run amem capacity apply --split without --confirm`);
    if (target.retentionDays > maxAuthored || target.toolRetentionDays > maxTool)
      throw new Error(`capacity preview is out of date: ${key} now allows at most ${maxAuthored} authored and ${maxTool} tool days; re-run amem capacity apply --split without --confirm`);
  }
  const written: { key: string; cap_mb: number; retention_days: number; tool_retention_days: number }[] = [];
  for (const row of approved.split) {
    const { capMb, retentionDays, toolRetentionDays } = row.target;
    try { writeCaptureWindowsFile(join(row.dir, "config.json"), { capMb, retentionDays, toolRetentionDays }, { capMb, floorDays }); }
    catch (error) {
      throw new Error(`capacity apply --split could not write ${row.key} (${(error as Error).message}); already written: ${written.map(item => item.key).join(", ") || "none"}. Re-run amem capacity apply --split without --confirm`);
    }
    written.push({ key: row.key, cap_mb: capMb, retention_days: retentionDays, tool_retention_days: toolRetentionDays });
  }
  rmSync(file, { force: true });
  return { split: approved.split, written };
}

