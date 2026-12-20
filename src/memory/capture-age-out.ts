import { Database } from "bun:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readCaptureConfig } from "./capture.ts";
import { authoredEventSql, toolRetentionDays } from "./capture-windows.ts";
import { shardDir } from "./shard.ts";

const DAY_MS = 24 * 3600_000;

/** #1104: authored capture rows (Record, Recap, Compact) of one project that leave their window within `withinDays`. */
export interface CaptureAgeOut { authoredDueWithin7Days: number; authoredDays: number; toolDays: number }

/**
 * Read-only count for `amem status`: authored rows of the project's shards (every machine directory) older than their
 * authored window minus seven days, so the person sees what the next evictions remove before it goes. Unreadable stores count
 * as zero; this never opens a store for writing and never blocks on a busy writer.
 */
export function captureAgeOut(base: string, keys: readonly string[], now: number, withinDays = 7): CaptureAgeOut | undefined {
  let due = 0, authoredDays = 0, toolDays = 0, seen = false;
  for (const key of keys) {
    const machines = join(shardDir(base, key), "machine");
    let names: string[] = [];
    try { names = readdirSync(machines); } catch { continue; }
    for (const name of names) {
      const dir = join(machines, name), file = join(dir, "capture.db");
      if (!existsSync(file)) continue;
      let config;
      try { config = readCaptureConfig(dir, base); } catch { continue; }
      seen = true;
      authoredDays = config.retentionDays; toolDays = toolRetentionDays(dir, base, config.retentionDays);
      const soon = new Date(now - Math.max(0, config.retentionDays - withinDays) * DAY_MS);
      if (!Number.isFinite(soon.getTime())) continue;
      try {
        const db = new Database(file, { readonly: true });
        try {
          db.run("PRAGMA busy_timeout = 0");
          due += (db.query(`SELECT COUNT(*) AS n FROM rows WHERE ${authoredEventSql()} AND at < ?`).get(soon.toISOString()) as { n: number }).n;
        } finally { db.close(); }
      } catch { /* a busy or unreadable store reports nothing rather than stalling status */ }
    }
  }
  return seen ? { authoredDueWithin7Days: due, authoredDays, toolDays } : undefined;
}
