import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * #1104: fixtures that stage capture rows at fixed past dates use the wall clock's eviction. An explicit `retention_days`
 * (a single window for every row, AC2) keeps them, as the 90-day default did when those dates were recent.
 */
export function keepFixtureCapture(base: string, days = 36500): void {
  mkdirSync(base, { recursive: true, mode: 0o700 });
  writeFileSync(join(base, "capture-config.json"), JSON.stringify({ cap_mb: 512, retention_days: days }) + "\n", { mode: 0o600 });
}
