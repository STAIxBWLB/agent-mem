export const DEFAULT_LEASE_MS = 4 * 3600_000;
export const GOAL_LEASE = { key: "goal.lease_ms", min: 60_000, max: 7 * 24 * 3600_000 } as const;

/** Goal claims resolve the machine settings on demand. Keep the registry off the eager store path. */
export function goalLeaseMs(base: string): number {
  const { resolveSetting } = require("./settings.ts") as typeof import("./settings.ts");
  return resolveSetting(GOAL_LEASE.key, { base }).value;
}
