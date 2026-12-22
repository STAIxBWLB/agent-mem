import type { SettingReader } from "./settings-file.ts";

/** One fixed score recipe for numeric library ranking and native screened SQL. */
export interface ScoreFactors {
  rawBm25Rank: number | null;
  tierFactor: number | null;
  recencyFactor: number | null;
  finalScore: number | null;
  matchMode: "fts5" | "substring";
}
export interface SearchScoreDetails extends ScoreFactors { source: "curated" | "capture" | "repo" }

type ScoreExpr = { op: "rank" | "tier" | "age" } | { op: "constant"; value: number }
  | { op: "negative" | "reciprocal"; value: ScoreExpr }
  | { op: "add" | "multiply" | "max"; left: ScoreExpr; right: ScoreExpr };
export const MONTH_DAYS = 30;
export const TIER_LONG_WEIGHT = 1, TIER_CAPTURE_WEIGHT = 0.5, TIER_DEFAULT_WEIGHT = 0.9;
// ponytail: 1.25x conversation and 1.5x Record weights by default, not a learned relevance model.
// Raise a built-in only with fresh S/M no-loss and private-capture evidence; curated tier factors stay unchanged.
export const CAPTURE_CONVERSATION_WEIGHT = 1.25;
export const CAPTURE_RECORD_WEIGHT = 1.5;
const CONVERSATIONAL_CAPTURE_EVENTS = ["Stop", "UserPromptSubmit", "Title", "Recap", "Compact"] as const;
/**
 * #1129 T8 (D5): the ranking weights as one value, so a configured set reaches the numeric and SQL forms alike. The defaults
 * are today's constants, and every function below takes them when no weights are passed, so the built-in ranking stays
 * byte-identical (test/search-score-settings.test.ts pins it).
 */
export interface RankingWeights { tierLong: number; tierCapture: number; tierDefault: number; conversation: number; record: number; monthDays: number }
export function rankingWeights(setting: SettingReader): RankingWeights {
  return {
    tierLong: setting("ranking.tier_long_weight", TIER_LONG_WEIGHT), tierCapture: setting("ranking.tier_capture_weight", TIER_CAPTURE_WEIGHT),
    tierDefault: setting("ranking.tier_default_weight", TIER_DEFAULT_WEIGHT), conversation: setting("ranking.conversation_weight", CAPTURE_CONVERSATION_WEIGHT),
    record: setting("ranking.record_weight", CAPTURE_RECORD_WEIGHT), monthDays: setting("ranking.month_days", MONTH_DAYS),
  };
}
/** One cross-project search hands its weights to every shard under this key, off the public SearchFilter. */
export const SEARCH_WEIGHTS = Symbol("search weights");
export type WeightedSearch = { [SEARCH_WEIGHTS]?: RankingWeights };
export const DEFAULT_RANKING_WEIGHTS: RankingWeights = Object.freeze(rankingWeights((_key, builtIn) => builtIn));
export function captureEventWeight(event: string, weights: RankingWeights = DEFAULT_RANKING_WEIGHTS): number {
  if (event === "Record") return weights.record;
  return (CONVERSATIONAL_CAPTURE_EVENTS as readonly string[]).includes(event) ? weights.conversation : 1;
}
/** Only fixed internal SQL identifiers are supplied by callers; event values remain stored data. Weights are validated finite numbers. */
export function captureEventWeightSql(eventColumn: string, weights: RankingWeights = DEFAULT_RANKING_WEIGHTS): string {
  return `(CASE WHEN ${eventColumn} = 'Record' THEN ${weights.record} WHEN ${eventColumn} IN (${CONVERSATIONAL_CAPTURE_EVENTS.map(event => `'${event}'`).join(", ")}) THEN ${weights.conversation} ELSE 1.0 END)`;
}
const tierWeight = (tier: string, w: RankingWeights): number => tier === "long" ? w.tierLong : tier === "capture" ? w.tierCapture : w.tierDefault;
const TIER_FACTOR: ScoreExpr = { op: "tier" };
const DENOMINATOR: ScoreExpr = { op: "add", left: { op: "constant", value: 1 }, right: { op: "max", left: { op: "constant", value: 0 }, right: { op: "age" } } };
const RECENCY_FACTOR: ScoreExpr = { op: "reciprocal", value: DENOMINATOR };
const SCORE: ScoreExpr = { op: "multiply", left: { op: "multiply", left: { op: "negative", value: { op: "rank" } }, right: TIER_FACTOR }, right: RECENCY_FACTOR };
// ponytail: this represents only the fixed rank/tier/age recipe, not arbitrary expressions;
// extend its operations with numeric/SQL parity tests when the ranking contract changes.
function numeric(expr: ScoreExpr, rank: number, tier: string, at: string, now: number, w: RankingWeights = DEFAULT_RANKING_WEIGHTS): number {
  switch (expr.op) {
    case "rank": return rank;
    case "tier": return tierWeight(tier, w);
    case "age": return (now - Date.parse(at)) / (w.monthDays * 24 * 3600_000);
    case "constant": return expr.value;
    case "negative": return -numeric(expr.value, rank, tier, at, now, w);
    case "reciprocal": return 1 / numeric(expr.value, rank, tier, at, now, w);
    case "add": return numeric(expr.left, rank, tier, at, now, w) + numeric(expr.right, rank, tier, at, now, w);
    case "multiply": return numeric(expr.left, rank, tier, at, now, w) * numeric(expr.right, rank, tier, at, now, w);
    case "max": return Math.max(numeric(expr.left, rank, tier, at, now, w), numeric(expr.right, rank, tier, at, now, w));
  }
}
const real = (value: number): string => Number.isInteger(value) ? `${value}.0` : String(value);
function sql(expr: ScoreExpr, rank: string, w: RankingWeights = DEFAULT_RANKING_WEIGHTS): string {
  const get = (part: ScoreExpr): string => sql(part, rank, w);
  switch (expr.op) {
    case "rank": return rank;
    case "tier": return `CASE tier WHEN 'long' THEN ${real(w.tierLong)} WHEN 'capture' THEN ${real(w.tierCapture)} ELSE ${real(w.tierDefault)} END`;
    case "age": return `((julianday(?) - julianday(at)) / ${real(w.monthDays)})`;
    case "constant": return real(expr.value);
    case "negative": return `(-(${get(expr.value)}))`;
    case "reciprocal": return `(1.0 / ${get(expr.value)})`;
    case "add": return `(${get(expr.left)} + ${get(expr.right)})`;
    // Preserve the existing SQL quotient's floating-point order; numeric ranking
    // retains its original reciprocal product. Both interpret the same recipe.
    case "multiply": return expr.right.op === "reciprocal" ? `(${get(expr.left)} / ${get(expr.right.value)})` : `(${get(expr.left)} * ${get(expr.right)})`;
    case "max": return `max(${get(expr.left)}, ${get(expr.right)})`;
  }
}
export function rankedScore(rank: number, tier: string, at: string, now: number, weights: RankingWeights = DEFAULT_RANKING_WEIGHTS): number {
  return numeric(SCORE, rank, tier, at, now, weights);
}
export function captureWeightedScore(rank: number, event: string, at: string, now: number, weights: RankingWeights = DEFAULT_RANKING_WEIGHTS): number {
  return rankedScore(rank, "capture", at, now, weights) * captureEventWeight(event, weights);
}
/** SQL uses fixed internal identifiers and bound clock values, never interpolated row/query input. */
export function rankedScoreSql(rank = "bm25(docs)", weights: RankingWeights = DEFAULT_RANKING_WEIGHTS): string { return sql(SCORE, rank, weights); }
export function rankedScoreSqlDetails(rank = "bm25(docs)", useFts = true, weights: RankingWeights = DEFAULT_RANKING_WEIGHTS): { rawBm25Rank: string; tierFactor: string; recencyFactor: string } {
  return { rawBm25Rank: useFts ? rank : "NULL", tierFactor: sql(TIER_FACTOR, rank, weights), recencyFactor: sql(RECENCY_FACTOR, rank, weights) };
}
export function rankedScoreDetails(source: SearchScoreDetails["source"], rank: number, tier: string, at: string, now: number, finalScore: number, weights: RankingWeights = DEFAULT_RANKING_WEIGHTS): SearchScoreDetails {
  return { source, rawBm25Rank: rank, tierFactor: numeric(TIER_FACTOR, rank, tier, at, now, weights), recencyFactor: numeric(RECENCY_FACTOR, rank, tier, at, now, weights), finalScore, matchMode: "fts5" };
}
export function unrankedScoreDetails(source: SearchScoreDetails["source"], finalScore: number | null): SearchScoreDetails {
  return { source, rawBm25Rank: null, tierFactor: null, recencyFactor: null, finalScore, matchMode: "substring" };
}
