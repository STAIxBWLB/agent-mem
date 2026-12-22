/** Capacity advisor bounds, kept out of capacity.ts so the settings registry (#1129) can import them without widening the index exports. */
export const ACTIVITY_HALF_LIFE_DAYS = 14, ACTIVITY_FLOOR = 0.02, SPLIT_HORIZON_DAYS = 30;
// #1114: the built-in authored floor (candidate age plus shown grace). The advisor reads the effective floor with authoredFloorDays; a quiet shard keeps that
// many days counted from its last capture, because gc evicts by age from now, and this idle floor is the one case above the ceiling below.
export const SPLIT_RETENTION_FLOOR_DAYS = 37;
export const GROWTH_DAYS = 7, DEFAULT_DISK_SHARE = 0.02;
// R2: a measured hook p95 above either value halves the proposed cap.
export const HOOK_PRESSURE_RSS_MB = 100, HOOK_PRESSURE_WALL_MS = 150;
// #565: accepted live amem mcp lifetime maxRSS. The CI fixture peak gate stays at 200 MB.
export const LIVE_MCP_SEARCH_RSS_MB = 320;
// #1114: capture is short-term memory, so the built-in ceiling is the short-term authored window. The effective ceiling is this or the authored floor, whichever is longer.
export const RETENTION_CEILING_DAYS = 45;
