import { retiredIndexLines } from "./retired-index-text.ts";
import { planRetiredIndexes, summarizeRetiredIndexes, type RetiredIndexReport } from "./retired-indexes.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readCatalogFresh, type CatalogProject, type CuratedUnavailableReason } from "./catalog.ts";

/**
 * #15 T5 / D3: `amem usage`. Totals and the largest shards, derived from the shards through the catalog scan (never a number of its own). A forgotten
 * project is out of the default view and the totals; `includeForgotten` shows it. A curated count the catalog could not read is `null`, never zero.
 */
export interface UsageTotals { shards: number; captureRows: number; captureBytes: number; curatedEntries: number | null; diskBytes: number }
/** `curatedSplit`: curated notes are counted per project only once the home is split into shards (`amem migrate --shards`); before that they live in one shared store and no per-project count exists, so it is unavailable, never 0. */
export interface UsageReport { projects: CatalogProject[]; totals: UsageTotals; largest: CatalogProject[]; curatedSplit: boolean; retiredIndexes?: RetiredIndexReport; incompleteCurated?: { key: string; reason: CuratedUnavailableReason }[] }

export function usageReport(base: string, opts: { limit?: number; includeForgotten?: boolean; unadmitted?: "refuse" | "inspect" } = {}): UsageReport {
  const limit = opts.limit ?? 5;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("--limit takes a number from 1 to 100");
  const projects = readCatalogFresh(base, opts.unadmitted ? { unadmitted: opts.unadmitted } : {}).filter(project => opts.includeForgotten === true || project.state !== "forgotten");
  const curatedSplit = existsSync(join(base, "shards.json"));
  const curated = curatedSplit && projects.every(project => project.curatedEntries !== null) ? projects.reduce((sum, project) => sum + (project.curatedEntries ?? 0), 0) : null;
  const totals: UsageTotals = { shards: projects.length, captureRows: projects.reduce((s, p) => s + p.captureRows, 0), captureBytes: projects.reduce((s, p) => s + p.captureBytes, 0),
    curatedEntries: curated, diskBytes: projects.reduce((s, p) => s + p.diskBytes, 0) };
  const largest = [...projects].sort((a, b) => b.diskBytes - a.diskBytes || b.captureBytes - a.captureBytes || a.key.localeCompare(b.key)).slice(0, limit);
  const incomplete = projects.flatMap(p => p.curatedUnavailable ? [{ key: p.key, reason: p.curatedUnavailable }] : []);
  return { projects, totals, largest, curatedSplit, retiredIndexes: summarizeRetiredIndexes(planRetiredIndexes(base)), ...(incomplete.length ? { incompleteCurated: incomplete } : {}) };
}

const MB = 1048576;
const mb = (n: number): string => `${(n / MB).toFixed(1)} MB`;

/** The non-JSON rendering of `amem usage`. */
export function usageText(report: UsageReport): string {
  const t = report.totals;
  return [
    `${t.shards} project shard(s): ${t.captureRows} capture rows (${mb(t.captureBytes)}), ${t.curatedEntries === null ? `curated count unavailable${report.curatedSplit ? "" : " (home not split into shards)"}` : `${t.curatedEntries} curated entries`}, ${mb(t.diskBytes)} on disk`,
    ...incompleteCuratedLines(report.incompleteCurated),
    ...retiredIndexLines(report.retiredIndexes),
    ...(report.largest.length ? ["largest:", ...report.largest.map(p => `  ${mb(p.diskBytes).padStart(10)}  ${p.key}${p.state === "active" ? "" : ` (${p.state})`}  ${p.captureRows} rows`)] : []),
  ].join("\n");
}

/** #1098: name each shard whose curated count is missing from the totals, and the person's next step. Admission stays the person's decision. */
export function incompleteCuratedLines(incomplete: UsageReport["incompleteCurated"]): string[] {
  if (!incomplete?.length) return [];
  return [`curated count incomplete: ${incomplete.length} shard(s) outside the activated sync placement inventory`,
    ...incomplete.map(entry => `  ${entry.key}  ${entry.reason}`),
    "  to include one, review amem migrate --sync-placement --admit <project> --dry-run, then --apply; or keep it local, or archive it with amem project archive <project>"];
}
