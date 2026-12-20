import { Database } from "bun:sqlite";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { readCaptureConfig } from "./capture.ts";
import { authoredEventSql, toolRetentionDays } from "./capture-windows.ts";
import { walkShards } from "./catalog.ts";

const DAY_MS = 24 * 3600_000;

/**
 * #1104: authored capture rows (Record, Recap, Compact) of one project that leave their window within 7 days. The windows are
 * given only when every contributing machine directory shares them; mixed settings leave them out rather than mislabel the sum.
 */
export interface CaptureAgeOut { authoredDueWithin7Days: number; authoredDays?: number; toolDays?: number }

/**
 * Read-only count for `amem status`: authored rows past their window minus seven days but not yet past the window itself.
 * Discovery is the catalog walk (descriptor-checked shards, real machine directories, no followed symlinks), and a capture.db
 * that is not a regular file is skipped. Unreadable or busy stores count as zero; this never writes or waits on a writer.
 */
export function captureAgeOut(base: string, keys: readonly string[], now: number, withinDays = 7): CaptureAgeOut | undefined {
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
      authored.add(config.retentionDays); tool.add(toolRetentionDays(dir, base, config.retentionDays));
      const cutoff = new Date(now - config.retentionDays * DAY_MS), soon = new Date(now - Math.max(0, config.retentionDays - withinDays) * DAY_MS);
      if (!Number.isFinite(cutoff.getTime()) || !Number.isFinite(soon.getTime())) continue;
      try {
        const db = new Database(file, { readonly: true });
        try {
          db.run("PRAGMA busy_timeout = 0");
          due += (db.query(`SELECT COUNT(*) AS n FROM rows WHERE ${authoredEventSql()} AND at >= ? AND at < ?`).get(cutoff.toISOString(), soon.toISOString()) as { n: number }).n;
        } finally { db.close(); }
      } catch { /* a busy or unreadable store reports nothing rather than stalling status */ }
    }
  }
  if (!seen) return undefined;
  return { authoredDueWithin7Days: due, ...(authored.size === 1 ? { authoredDays: [...authored][0]! } : {}), ...(tool.size === 1 ? { toolDays: [...tool][0]! } : {}) };
}
