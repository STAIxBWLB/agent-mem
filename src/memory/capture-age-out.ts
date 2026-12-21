import { readCandidates } from "./candidate-pending.ts";
import { assertFormatFloor } from "./formats.ts";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { readCaptureConfig } from "./capture.ts";
import { authoredEventSql, captureWindowDays } from "./capture-windows.ts";
import { captureSetting, readCaptureSettings } from "./settings-file.ts";
import { walkShards } from "./catalog.ts";

const DAY_MS = 24 * 3600_000;

/**
 * #1104: authored capture rows (Record, Recap, Compact) of one project that leave their window within 7 days. The windows are
 * given only when every contributing machine directory shares them; mixed settings leave them out rather than mislabel the sum.
 */
/** `authoredDueWithin7Days` keeps its released JSON name; `withinDays` names the notice window it counted (#1129 T5). */
export interface CaptureAgeOut { authoredDueWithin7Days: number; withinDays: number; authoredDays?: number; toolDays?: number }

/**
 * Read-only count for `amem status`: authored rows past their window minus seven days but not yet past the window itself.
 * Discovery is the catalog walk (descriptor-checked shards, real machine directories, no followed symlinks), and a capture.db
 * that is not a regular file is skipped. Unreadable or busy stores count as zero; this never writes or waits on a writer.
 */
export function captureAgeOut(base: string, keys: readonly string[], now: number, withinDays = captureSetting(readCaptureSettings(base), "ageOutNoticeDays")): CaptureAgeOut | undefined {
  // The format-floor contract: check the capture surface before discovery; a refusal withholds the count.
  try { assertFormatFloor(base, "capture"); } catch { return undefined; }
  const wanted = new Set(keys);
  let due = 0, seen = false;
  const authored = new Set<number>(), tool = new Set<number>();
  for (const shard of walkShards(base)) {
    if (!wanted.has(shard.key)) continue;
    for (const dir of shard.machineDirs) {
      const file = join(dir, "capture.db");
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile()) continue;
      let config;
      try { config = readCaptureConfig(dir, base); } catch { continue; }
      seen = true;
      const w = captureWindowDays(dir, base, config.retentionDays);
      authored.add(w.authored); tool.add(w.tool);
      const cutoff = new Date(now - w.authored * DAY_MS), soon = new Date(now - Math.max(0, w.authored - withinDays) * DAY_MS);
      if (!Number.isFinite(cutoff.getTime()) || !Number.isFinite(soon.getTime())) continue;
      // The non-mutating sidecar reader (#1026/#723): no -wal/-shm is created, grown or removed, and a busy store reads as unavailable.
      const read = readCandidates(file, db => (db.query(`SELECT COUNT(*) AS n FROM rows WHERE ${authoredEventSql()} AND at >= ? AND at < ?`).get(cutoff.toISOString(), soon.toISOString()) as { n: number }).n);
      if (read.ok) due += read.value;
    }
  }
  if (!seen) return undefined;
  return { authoredDueWithin7Days: due, withinDays, ...(authored.size === 1 ? { authoredDays: [...authored][0]! } : {}), ...(tool.size === 1 ? { toolDays: [...tool][0]! } : {}) };
}
