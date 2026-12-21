import { MemoryConfigError, readPlain } from "./config.ts";
import { settingsPath } from "./settings-path.ts";

export const GOAL_LEASE = { key: "goal.lease_ms", defaultMs: 4 * 3600_000, min: 60_000, max: 7 * 24 * 3600_000 } as const;

/** Read only the machine-scoped lease setting, without reaching the settings registry from the store. */
export function goalLeaseMs(base: string): number {
  const file = settingsPath(base), raw = readPlain(file, file);
  if (raw === undefined) return GOAL_LEASE.defaultMs;
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new MemoryConfigError(/* refusal-by-design: operator-knowledge repair the malformed settings file by hand. */ `${file}: expected a JSON object; see docs/cli.md`, file);
  const value = (raw as Record<string, unknown>)[GOAL_LEASE.key];
  if (value === undefined) return GOAL_LEASE.defaultMs;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < GOAL_LEASE.min || value > GOAL_LEASE.max)
    throw new MemoryConfigError(/* refusal-by-design: operator-knowledge correct the invalid lease value in the settings file. */ `${file}: ${GOAL_LEASE.key} must be an integer from ${GOAL_LEASE.min} to ${GOAL_LEASE.max}; see docs/cli.md`, file);
  return value;
}
