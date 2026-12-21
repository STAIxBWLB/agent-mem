/** Capacity advisor bounds, kept out of capacity.ts so the settings registry (#1129) can import them without widening the index exports. */
export const ACTIVITY_HALF_LIFE_DAYS = 14, ACTIVITY_FLOOR = 0.02, SPLIT_HORIZON_DAYS = 30;
// ponytail: a quiet shard keeps its last month of rows, counted from its last capture, so a proposal never empties a shard that merely went quiet (gc evicts by
// age from now). That floor is the one case allowed above the year ceiling: a shard idle for more than 335 days keeps idle days plus the floor. The upgrade path is a configured floor.
export const SPLIT_RETENTION_FLOOR_DAYS = 30;
export const GROWTH_DAYS = 7, PROJECT_DAYS = 30;
// #565: accepted live amem mcp lifetime maxRSS. The CI fixture peak gate stays at 200 MB.
export const LIVE_MCP_SEARCH_RSS_MB = 320;
// ponytail: the advisor never proposes more than a year of retention. The ceiling keeps a quiet home's proposal finite; the upgrade path is a person setting (a configured ceiling) once someone wants longer.
export const RETENTION_CEILING_DAYS = 365;
