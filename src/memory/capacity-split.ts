import { assertCliPolicy } from "./cli-attribution.ts";
import { readToolRetentionFile, writeCaptureWindowsFile } from "./capture-windows.ts";
import { lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { capacityReport, type ShardSplit } from "./capacity.ts";
import { CAPTURE_DEFAULT_CAP_MB, CAPTURE_DEFAULT_RETENTION_DAYS, readCaptureConfigFile, type CaptureConfig } from "./capture.ts";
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

/** #1104: `toolRetentionDays` is bound with the preview and written with the target, so the confirmed file carries both windows. */
export interface SplitTarget { key: string; dir: string; current: Partial<CaptureConfig> & { toolRetentionDays?: number }; target: CaptureConfig & { toolRetentionDays: number }; reason: string }
export interface SplitPreview { at: number; split: SplitTarget[]; skipped: string[] }
/** A preview older than this is refused: the person saw those values, but the readings behind them are stale. */
export const PREVIEW_MAX_AGE_MS = 3600_000;

const previewPath = (base: string): string => join(base, "capacity-split.preview.json");

/**
 * One target per non-forgotten shard that has a directory of this machine. A shard that only another machine has (a synced home) is never written here: that
 * machine's config is its own, so the shard is left out and named in `skipped`. The directory is matched by its name, which is portable, not by a path suffix.
 */
function currentOf(file: string): SplitTarget["current"] {
  const tool = readToolRetentionFile(file);
  return { ...readCaptureConfigFile(file), ...(tool === undefined ? {} : { toolRetentionDays: tool }) };
}

function targets(base: string, split: ShardSplit[]): { targets: SplitTarget[]; skipped: string[] } {
  const dirs = new Map(walkShards(base).map(shard => [shard.key, shard.machineDirs]));
  const stateOf = lifecycleResolver(base);
  const machine = machineId(base).id;
  const out: SplitTarget[] = [], skipped: string[] = [];
  for (const row of split) {
    if (stateOf(row.key) === "forgotten") continue;
    const dir = (dirs.get(row.key) ?? []).find(candidate => basename(candidate) === machine);
    if (!dir) { skipped.push(row.key); continue; }
    out.push({ key: row.key, dir, current: currentOf(join(dir, "config.json")), target: { capMb: row.capMb, retentionDays: row.retentionDays, toolRetentionDays: row.toolRetentionDays }, reason: row.reason });
  }
  return { targets: out, skipped };
}

export function previewSplit(base: string, opts: { diskShare?: number; now?: () => number } = {}): SplitPreview & { confirm: string } {
  const report = capacityReport({ memoryDir: base, ...(opts.diskShare !== undefined ? { diskShare: opts.diskShare } : {}) });
  if (report.splitRefused) throw new Error(`capacity apply --split: ${report.splitRefused}`);
  const found = targets(base, report.split);
  const preview: SplitPreview = { at: (opts.now ?? Date.now)(), split: found.targets, skipped: found.skipped };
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
  const report = capacityReport({ memoryDir: base, ...(opts.diskShare !== undefined ? { diskShare: opts.diskShare } : {}) });
  if (report.splitRefused) throw new Error(`capacity apply --split: ${report.splitRefused}`);
  const live = targets(base, report.split).targets;
  const age = (opts.now ?? Date.now)() - approved.at;
  if (!Number.isFinite(age) || age < 0 || age > PREVIEW_MAX_AGE_MS) throw new Error("capacity preview is out of date (older than an hour); re-run without --confirm");
  // What was previewed is what is written: the same shards, each with the config the person saw replaced by the target the person saw.
  const identity = (rows: SplitTarget[]) => JSON.stringify(rows.map(({ key, dir, current }) => ({ key, dir, current })));
  if (!Array.isArray(approved.split) || identity(approved.split) !== identity(live)) throw new Error("capacity preview changed (a shard appeared or went, or a shard's config moved); re-run without --confirm");
  assertCliPolicy({ approved, live });
  // #1104: a preview saved by an older release has no tool window; every target is checked before the first write.
  const valid = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n > 0;
  if (approved.split.some(row => !row?.target || !valid(row.target.capMb) || !valid(row.target.retentionDays) || !valid(row.target.toolRetentionDays))) {
    throw new Error("capacity preview is from an older release or incomplete; re-run amem capacity apply --split without --confirm");
  }
  const written = approved.split.map(row => {
    const file = join(row.dir, "config.json"), next = writeCaptureWindowsFile(file, row.target, { capMb: CAPTURE_DEFAULT_CAP_MB, retentionDays: CAPTURE_DEFAULT_RETENTION_DAYS });
    return { key: row.key, cap_mb: next.capMb ?? row.target.capMb, retention_days: next.retentionDays ?? row.target.retentionDays, tool_retention_days: next.toolRetentionDays };
  });
  rmSync(file, { force: true });
  return { split: approved.split, written };
}

