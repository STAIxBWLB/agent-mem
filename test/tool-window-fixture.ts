import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Set only `tool_retention_days` in a capture config file. Fixtures need states the product writer refuses since #1114. */
export function writeToolRetentionFile(path: string, days: number): void {
  let current: Record<string, unknown> = {};
  try { current = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>; } catch { /* a new file */ }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ ...current, tool_retention_days: days }) + "\n", { mode: 0o600 });
}
