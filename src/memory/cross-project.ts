import { readDeadline, withReadDeadline } from "./read-deadline.ts";
import { bindHostPolicyFloor, HostPolicyFloorError } from "./host-policy-floor.ts";
import { captureSearchWindows } from "./search-fts.ts";
import { rankingWeights, SEARCH_WEIGHTS } from "./search-score.ts";
import { captureSettingsFrom, machineSettings, readSettingValues, settingsReader, type SettingReader } from "./settings-file.ts";
import { CONFIGURED_LIMIT, readBudgetMs, sqliteWaitMs, STORE_SETTINGS } from "./wait-settings.ts";
import { captureCutoffs, readCaptureWindows } from "./capture-windows.ts";
import type { CaptureRow } from "./capture.ts";
import { walkShards } from "./catalog.ts";
import { assertCuratedCatalogReadable, openCuratedForRead } from "./curated-read.ts";
import { lifecycleResolver } from "./lifecycle.ts";
import type { MemoryPolicy } from "./policy.ts";
import { readContention, type MemoryStore, type SearchHit, type View } from "./store.ts";
import { PURGE_PENDING } from "./purge-intent.ts";
import { validateVaultSelection } from "./vault-selection.ts";
import { vaultCandidates } from "./vault.ts";

/**
 * #15 T5 / D4 and D8: the two reads that deliberately cross project boundaries, each one project at a time.
 *
 * - `searchAllProjects` (`amem search --all-projects`): one ordinary project-scoped search per active project, merged by score. Every hit names its project and
 *   the reply says `crossedProjects: true` with the projects it read, so a caller can never mistake it for a single-project answer. An archived project is
 *   read only with `includeArchived`; a forgotten one never. It changes no content file of the home (only derived indexes and sidecars may refresh, as for any read).
 * - `vaultCandidatesAll` (`amem vault-candidates --all-projects | --project <key>`): the existing durable-candidate selection (`vaultCandidates`), under the
 *   caller's policy, run per project and grouped by project. amem lists; it never writes the vault or a vault link (D8).
 *
 * Both are person reads at the CLI: agents reach memory through MCP, which stays bound to one project and has no all-projects argument (D4).
 */

/**
 * #893 item 2: one project's curated store for a display read: a fresh `read.budget_ms` deadline for this shard's open, then
 * its read check (purge, input fingerprint, import-fence probe, preparation). The caller runs `closeRead` after this
 * shard's rows are read and before it keeps them. The answer is consistent per project, not one snapshot over all
 * projects. Contention on any shard ends the whole command with read_busy: a busy project never silently drops out.
 */
function openShardForDisplay(base: string, key: string, setting: SettingReader): { store: MemoryStore; closeRead: () => void } | undefined {
  const store = openCuratedForRead(base, key, undefined, { readDeadline: readDeadline()!, ...{ [STORE_SETTINGS]: setting } });
  if (!store) return undefined;
  try { return { store, closeRead: store.beginRecallRead({ fenced: false }) }; }
  catch (error) { store.close(); throw error; }
}

export interface CrossHit extends SearchHit { project: string }
export interface CrossSearchResult { crossedProjects: true; projects: string[]; hits: CrossHit[]; engine: "fts5" | "substring" }

function readableProjects(base: string, opts: { includeArchived?: boolean }): { key: string; machineDirs: string[] }[] {
  const stateOf = lifecycleResolver(base);
  return walkShards(base).filter(shard => { const state = stateOf(shard.key); return state === "active" || state === "archived" && opts.includeArchived === true; });
}

export function searchAllProjects(base: string, query: string, opts: { limit?: number; includeArchived?: boolean; includeCapture?: boolean; now?: () => number } = {}): CrossSearchResult {
  if (!query.trim()) throw new Error("usage: amem search --all-projects <words>");
  // One settings read serves the whole search: the configured default limit, ranking weights, waits and capture windows.
  const values = readSettingValues(base), configured = (opts as { [CONFIGURED_LIMIT]?: true })[CONFIGURED_LIMIT] ? values.get("search.limit") : undefined;
  const limit = opts.limit ?? configured ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("--limit takes a number from 1 to 500");
  const setting = settingsReader(values), captureSettings = captureSettingsFrom(values), now = (opts.now ?? Date.now)(), weights = rankingWeights(setting), captureWeight = weights.tierCapture, hits: CrossHit[] = [], projects: string[] = [];
  let engine: "fts5" | "substring" = "fts5";
  for (const shard of readableProjects(base, opts)) {
    projects.push(shard.key);
    withReadDeadline(() => {
      const read = openShardForDisplay(base, shard.key, setting);
      try {
        if (read) {
          const found = read.store.search(query, { project: shard.key, includeCapture: false, limit, ...{ [SEARCH_WEIGHTS]: weights } });
          read.closeRead();
          if (found.engine === "substring") engine = "substring";
          for (const hit of found.hits) if (hit.view && hit.view.project === shard.key) hits.push({ ...hit, project: shard.key });
        }
      } finally { read?.store.close(); }
      if (opts.includeCapture === false) return;
      // #196 fixes selected-project store/MCP capture slots; this separate cross-project merge keeps its legacy cohort.
      for (const dir of shard.machineDirs) {
        // #1104: authored rows within the authored window, tool and other hook events within the shorter tool window.
        const w = readCaptureWindows(dir, base, captureSettings), cut = captureCutoffs(now, w.tool, w.authored);
        for (const { row, rank } of captureSearchWindows(dir, query, Math.max(limit * 4, 32), cut?.authored, cut?.tool, { weightEvents: false, onePerSession: false, waitMs: sqliteWaitMs(setting), deadline: readDeadline()! })) {
          hits.push({ source: "capture", score: -rank * captureWeight, capture: row as CaptureRow, project: shard.key });
        }
      }
    }, performance.now() + readBudgetMs(setting));
  }
  const ref = (h: CrossHit): string => `${h.project}:${h.view?.id ?? String(h.capture?.id ?? 0).padStart(12, "0")}`;
  hits.sort((a, b) => b.score - a.score || ref(a).localeCompare(ref(b)));
  return { crossedProjects: true, projects: projects.sort(), hits: hits.slice(0, limit), engine };
}

export interface VaultCandidatesAll {
  crossedProjects: boolean;
  projects: { project: string; candidates: View[] }[];
  skipped?: { project: string; cause: "curated-unavailable"; remedy: string }[];
}

export async function vaultCandidatesAll(base: string, opts: { policy: MemoryPolicy; project?: string; limit?: number; includeArchived?: boolean }): Promise<VaultCandidatesAll> {
  const shards = readableProjects(base, opts).filter(shard => opts.project === undefined || shard.key === opts.project);
  if (opts.project !== undefined && !shards.length) throw new Error(`no readable project shard for ${opts.project}`);
  if (shards.length) {
    // Keep shared admission and caller errors distinct from an individual project read failure.
    validateVaultSelection({ ...opts, project: opts.project ?? shards[0]!.key });
    assertCuratedCatalogReadable(base);
  }
  const floor = bindHostPolicyFloor(base), setting = machineSettings(base);
  const projects: VaultCandidatesAll["projects"] = [], skipped: NonNullable<VaultCandidatesAll["skipped"]> = [];
  for (const shard of shards.sort((a, b) => a.key.localeCompare(b.key))) {
    floor.assertCurrent();
    try {
      await withReadDeadline(async () => {
        const read = openShardForDisplay(base, shard.key, setting);
        if (!read) return;
        let candidates: View[];
        try { candidates = await vaultCandidates(read.store, { project: shard.key, policy: opts.policy, ...(opts.limit !== undefined ? { limit: opts.limit } : {}) }); read.closeRead(); }
        finally { read.store.close(); }
        if (candidates.length) projects.push({ project: shard.key, candidates });
      }, performance.now() + readBudgetMs(setting));
    } catch (error) {
      if (error instanceof HostPolicyFloorError) throw error;
      // #893: contention ends the whole listing with read_busy; only another failure is this project's curated-unavailable.
      const busy = readContention(error); if (busy) throw busy;
      if (error instanceof Error && error.message === PURGE_PENDING) throw error;
      skipped.push({ project: shard.key, cause: "curated-unavailable", remedy: "Open this project and run amem doctor." });
    }
  }
  floor.assertCurrent();
  return { crossedProjects: opts.project === undefined, projects, ...(skipped.length ? { skipped } : {}) };
}
