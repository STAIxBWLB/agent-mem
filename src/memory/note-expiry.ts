const DAY_MS = 24 * 3600_000;

/** Fixed implicit deadlines for ordinary short notes and notes on unsettled tasks. */
export const NOTE_EXPIRY = { ttl: 14 * DAY_MS, unsettledMs: 180 * DAY_MS } as const;
