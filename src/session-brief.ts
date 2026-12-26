import { briefHeader as header, unavailableBrief as unavailable, type BriefResult } from "./brief-result.ts";
import type { RecapCandidate, RecapRows } from "./session-recap.ts";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CaptureRow, CaptureStore } from "./memory/capture.ts";
import { type BriefCacheRow, readBriefCache } from "./brief-cache.ts";
import { captureCutoffs, isAuthoredEvent, shardWindowDays } from "./memory/capture-windows.ts";
import { SESSION_BRIEF_PAGES, SESSION_BRIEF_TOKENS } from "./brief-result.ts";
import { DOCTOR_SETTINGS, type DoctorInput } from "./memory/settings-file.ts";
import { hookSettings } from "./memory/hook-settings.ts";
import { noteDisplay, validCachedCurated, validCachedPreference } from "./brief-curated.ts";
import { CURATED_CACHE_MIN_READER, readCuratedBriefCache, readPreferenceBriefCache } from "./brief-curated-native.ts";
import { PREFERENCE_SLOT, SESSION_PREFERENCE_SHARE } from "./memory/preference-brief.ts";
import { curatedProfileBinding } from "./memory/curated-cache-state.ts";
import { captureDisplay, captureLine, displayText, fitSummaryProjection, recordDisplay, selectBriefSummaries, validCachedCapture } from "./brief-capture.ts";
import { readWorkBrief, workLogSegments, workPolicyRevision } from "./brief-work.ts";
import { assertFormatFloor, FormatFloorError } from "./memory/formats.ts";
import { collectBindingReads } from "./memory/binding-read-set.ts";
import { FENCE_MAX_PATHS, fenceIsComplete, homeBindingPaths, sameHomeBinding, snapshotHomeBinding, type HomeBindingSnapshot } from "./memory/home-binding-fence.ts";
import { readSelector } from "./memory/generation.ts";
import { memoryHome } from "./memory/home.ts";
import { canonicalPath, realPath } from "./memory/platform.ts";
import { createStandalonePolicy, type StandalonePolicyOptions } from "./memory/policy.ts";
import { configuredPolicyOptions, loadAmemConfig, repoConfigRoot } from "./memory/config.ts";
import { pendingLine, pendingSummary } from "./memory/candidate-pending.ts";
import { memoryProjectKey } from "./memory/project.ts";
import { projectTransition, transitionNotice } from "./memory/roots.ts";
import { registerReaderLease } from "./memory/reader-lease.ts";
import { CAPTURE_WINDOWS } from "./memory/capture-internal.ts";
import { type ReadRef, type ReadWindow } from "./memory/search-fts.ts";
import { briefFailureReason } from "./memory/metrics.ts";
import { aliasedKeys, captureShardDir, isLocalKey, readShardedSelection, resolveAlias, shardDir } from "./memory/shard.ts";
import { projectState } from "./memory/lifecycle.ts";
import { boundRepoRoot, nearestRepoRootWithLog, readRepoScope, repoLogNearby, repoLogPresent, repoReadPolicy, type RepoView } from "./memory/repo-scope.ts";
import type { MemoryStore, View } from "./memory/store.ts";
import { taskGroupKey } from "./memory/task-group.ts";
import { lenientStore, sqliteWaitMs, STORE_SETTINGS } from "./memory/wait-settings.ts";
import { openWorkListStoreIfPresent, type WorkListFields, type WorkListView } from "./memory/work-lists.ts";

export interface BriefOptions { cwd: string; base?: string; project?: string; maxTokens?: number; policy?: StandalonePolicyOptions;
  /** Claude startup/compact can supply a display-only transcript source. Resume is excluded. */
  transcript?: { path: string; sessionId: string; source: "startup" | "compact" };
  /** Repository-less hosts use only machine policy and omit the repo section, even if their home lies inside a repository. */
  repository?: false;
  /** Host-only monotonic budget probe. The native hook still owns the hard child deadline. */
  timeRemaining?: () => number;
  /** Host-only parent CLI path: precomputed owned process identity and zero-wait stores. */
  nativeSession?: { signature: string; requestRecap?: boolean };
  /** Set only by the SessionStart hook, whose `project` was resolved from this very `cwd`: the repo section then finds its root by `lstat` and spawns no git process. */
  projectFromCwd?: true;
  /** Test seam for the pending-candidate line's clock. */
  now?: () => number;
  /**
   * Read-only diagnostic/console projection: build the brief without writing to the memory home. No reader lease is taken. The caller supplies the two sections that would otherwise
   * open a store read-write: `curated` is a store opened on a private copy of the logs (absent: the project has no curated notes, an empty complete section) and
   * `workBase` is a private base holding a copy of the project's and its aliases' work logs (absent: the work section is `unavailable`, never claimed complete).
   * With `nativeSession`, curated uses the same read-only cache/floor path as the native hook, rather than this copied curated store.
   * The capture section opens this machine's capture database read-only, and only when it exists.
   */
  measureOnly?: { curated?: MemoryStore; workBase?: string };
}
export type { BriefResult } from "./brief-result.ts";
type Section = keyof BriefResult["coverage"];
const PAGE_ROWS = 32, SECTION_RECORDS = 4, RECORD_BYTES = 768;
class BindingChanged extends Error {}
interface PreparedCapture { line: string; size: number; partial: boolean }
interface PreparedSummary extends PreparedCapture { data: unknown; sourceText: string }
interface PreparedSummaryCandidate { event: "Recap" | "Compact"; session?: string; at: string; id: number; prepared: PreparedSummary }

function selectPreparedSummaries(candidates: readonly PreparedSummaryCandidate[], maximum = 3): PreparedSummaryCandidate[] {
  const groups = new Map<string, { latest: PreparedSummaryCandidate; recap?: PreparedSummaryCandidate; compact?: PreparedSummaryCandidate }>();
  const newer = (left: PreparedSummaryCandidate, right: PreparedSummaryCandidate) => left.at > right.at || left.at === right.at && left.id > right.id;
  for (const candidate of candidates) {
    const key = candidate.session ? `session:${candidate.session}` : `row:${candidate.id}`;
    let group = groups.get(key);
    if (!group) { group = { latest: candidate }; groups.set(key, group); }
    else if (newer(candidate, group.latest)) group.latest = candidate;
    if (candidate.event === "Recap" && (!group.recap || newer(candidate, group.recap))) group.recap = candidate;
    if (candidate.event === "Compact" && (!group.compact || newer(candidate, group.compact))) group.compact = candidate;
  }
  return [...groups.values()].sort((a, b) => newer(a.latest, b.latest) ? -1 : newer(b.latest, a.latest) ? 1 : 0)
    .slice(0, maximum).map(group => (group.recap ?? group.compact)!);
}

function workDisplay(view: WorkListView): { data: unknown; partial: boolean } {
  let partial = false;
  const text = (value: string, bytes: number) => { const result = displayText(value, bytes); partial ||= result.partial; return result.text; };
  const fields = (input: WorkListFields, maximum: number): WorkListFields => {
    const entries = Object.entries(input), result: WorkListFields = Object.create(null);
    entries.sort(([a], [b]) => {
      const priority = (key: string) => ["status", "goal", "title", "detail", "progress"].indexOf(key);
      const x = priority(a), y = priority(b);
      return (x < 0 ? 10 : x) - (y < 0 ? 10 : y);
    });
    partial ||= entries.length > maximum;
    for (const [key, value] of entries.slice(0, maximum)) result[text(key, 40)] = typeof value === "string" ? text(value, 72) : value;
    return result;
  };
  const open = view.items.filter(item => item.fields.status !== "done" && item.fields.status !== "dropped");
  partial ||= open.length > 2;
  const data = { list: text(view.list, 96), fields: fields(view.fields, 3),
    items: open.slice(0, 2).map(item => ({ task: text(item.task, 96), fields: fields(item.fields, 2) })) };
  return { data, partial };
}
function repoDisplay(view: RepoView): { data: unknown; partial: boolean } {
  const body = displayText(view.text, 240), title = view.title === null ? undefined : displayText(view.title, 96);
  return { data: { id: `repo:${view.id}`, at: view.at, kind: view.kind, ...(title ? { title: title.text } : {}), text: body.text },
    partial: body.partial || title?.partial === true };
}
/** A short-lived, model-free projection. The hook host supplies the hard process deadline; this function owns no timer or child. */
/** Hook-private and never serialized with the public brief: the retained rows keep their unfitted source (#1005). */
const nativeRecaps = new WeakMap<BriefResult, () => RecapRows | undefined>();

/** Consult the hook's original decision only after the final context screen. */
export function approvedRecapRows(result: BriefResult, enabled: boolean): (() => RecapRows | undefined) | undefined {
  return enabled ? nativeRecaps.get(result) : undefined;
}

export async function sessionStartBrief(options: BriefOptions): Promise<BriefResult> {
  let result = unavailable();
  const closers: (() => void)[] = [];
  try {
    if (options.nativeSession && typeof options.timeRemaining !== "function") return result;
    const cwdForConfig = options.cwd, baseForConfig = canonicalPath(options.base ?? memoryHome());
    const { briefBytes: configuredBrief } = loadAmemConfig(baseForConfig, options.repository === false ? undefined : repoConfigRoot(cwdForConfig)).config;
    // A caller's explicit budget wins over the default; the person's configured budget can only lower either. The native hook
    // always passes its own budget, so there the brief.session_tokens setting lowers it too (#1129).
    const snapshot = (options.measureOnly as DoctorInput | undefined)?.[DOCTOR_SETTINGS];
    const setting = snapshot?.setting ?? hookSettings(baseForConfig), standard = setting("brief.session_tokens", SESSION_BRIEF_TOKENS), maxPages = setting("brief.session_pages", SESSION_BRIEF_PAGES);
    const maximum = Math.min(options.maxTokens ?? standard, options.nativeSession ? standard : Number.MAX_SAFE_INTEGER, configuredBrief ?? Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(maximum) || maximum < 1) return result;
    const cwd = realPath(options.cwd), base = canonicalPath(options.base ?? memoryHome());
    const requested = options.project ?? memoryProjectKey(cwd, { repositoryIsolation: true }), project = resolveAlias(base, requested);
    // #15 T5: a project the person archived or forgot yields no brief at all, before any lease, store or screen is opened.
    if (projectState(base, project) !== "active") return result;
    const effectivePolicy = configuredPolicyOptions(base, options.repository === false ? undefined : cwd, options.policy);
    const policy = createStandalonePolicy(effectivePolicy), release = options.measureOnly ? Object.assign(() => {}, { verify: () => {} }) : registerReaderLease(base, options.nativeSession ? { signature: options.nativeSession.signature, busyTimeoutMs: 0 } : undefined);
    closers.push(release);
    const initial = readSelector(base), selection = initial.revision;
    const sharded = !!lstatSync(join(base, "shards.json"), { throwIfNoEntry: false });
    const shardSelection = sharded ? JSON.stringify(readShardedSelection(base)) : undefined;
    const aliases = aliasedKeys(base, project), reconcile = aliases.length ? { canonical: project, aliases } : undefined;
    // #396: every value the guard compares is derived from the binding's own bytes, so the per-value fence pays for a
    // full read of those bytes twice per screened row. This fence answers the same question by hashing them instead,
    // and hands the call back to the full comparison whenever an input moved, could not be read safely, or the reader
    // reported more paths than the caller bounds. `fenceSupported` latches off, so a home this fence cannot describe
    // keeps exactly today's cost.
    const fenceHome = (() => { try { return realPath(base); } catch { return undefined; } })();
    const fenceSelector = initial.selector as { pruneInputSetHash?: string; placementHead?: string } | undefined;
    let fenceSupported = fenceHome !== undefined, fence: HomeBindingSnapshot | undefined;
    let fencePaths = homeBindingPaths(fenceHome ?? base, fenceSelector);
    let drifted = false;
    const compareBinding = () => {
      if (resolveAlias(base, requested) !== project || aliasedKeys(base, project).join("\n") !== aliases.join("\n")
        || readSelector(base).revision !== selection || projectState(base, project) !== "active") throw new BindingChanged();
      const split = !!lstatSync(join(base, "shards.json"), { throwIfNoEntry: false });
      if (split !== sharded || split && JSON.stringify(readShardedSelection(base)) !== shardSelection) throw new BindingChanged();
    };
    const guard = (full = false) => {
      try {
        if (drifted) throw new BindingChanged();
        release.verify();
        if (!fenceSupported) { compareBinding(); return; }
        const known = fence?.paths ?? fencePaths;
        if (!full && fence !== undefined && sameHomeBinding(snapshotHomeBinding(known), fence)) return;
        // Adopt only over a set that did not move while it was compared, and never leave this guard on an unproven
        // state: a moved or newly reported set is re-read here, and two rounds that still disagree refuse. The caller's
        // bound is read on the reported list before the expanded set is ever hashed.
        let paths = known, adopted: HomeBindingSnapshot | undefined;
        for (let attempt = 0; attempt < 2 && adopted === undefined; attempt++) {
          const before = snapshotHomeBinding(paths);
          const { paths: reported } = collectBindingReads(compareBinding);
          const after = snapshotHomeBinding(paths);
          const next = homeBindingPaths(fenceHome!, fenceSelector, reported);
          // A set this fence cannot describe keeps today's cost: the comparison inside this bracket is the proof today's
          // guard offers too, and every later guard reads the binding itself.
          // The comparison above ran before the unsafe or over-limit observation, so it does not cover this instant: latch
          // off, then compare once more before this caller proceeds. A throw lands in the catch below and refuses.
          if (next.length > FENCE_MAX_PATHS || !fenceIsComplete(before) || !fenceIsComplete(after)) {
            fence = undefined; fencePaths = next; fenceSupported = false; compareBinding(); return;
          }
          const sameSet = next.length === paths.length && next.every((path, index) => path === paths[index]);
          // Only a set that did not move while it was compared, and whose two hashes agree, is stamped. Anything else is
          // re-read here, and a second round that still disagrees throws instead of handing this caller's screen a state
          // no comparison covered.
          if (sameSet && sameHomeBinding(before, after)) adopted = after; else paths = next;
        }
        if (adopted === undefined) throw new BindingChanged();
        fence = adopted; fencePaths = [...adopted.paths];
      } catch { drifted = true; throw new BindingChanged(); }
    };
    // Fixed native screening has no host callback to observe intermediate rows. Buffer
    // its fully screened output until the section and final binding guards succeed;
    // host callbacks retain their pre/post-await fence for every individual value.
    const screen = options.nativeSession && !options.policy?.host
      ? (value: unknown) => policy.screen(value)
      : async (value: unknown) => { guard(); const permitted = await policy.screen(value); guard(); return permitted; };
    const coverage: BriefResult["coverage"] = { work: "complete", curated: "complete", capture: "complete" };
    // #15 T4: the bound repository's `.amem/log.jsonl`, only when the repository IS this project (AC3). The `lstat` probe comes FIRST and on every path (the SessionStart
    // worker builds this brief without `nativeSession`): a repository with no `.amem/log.jsonl` at or above the cwd costs a few syscalls and no git process.
    const repoRoot = options.repository === false || !repoLogNearby(cwd) ? undefined : options.projectFromCwd ? nearestRepoRootWithLog(cwd) : boundRepoRoot(cwd, base, project);
    if (repoLogPresent(repoRoot)) coverage.repo = "complete";
    const lines: string[] = [];
    const reasons: Partial<Record<Section, string>> = {};
    // Native reasons are accounted for after selection; ordinary briefs keep their existing conservative reservation.
    const reservedHeader = options.nativeSession ? header(coverage) : header({ work: "unavailable", curated: "unavailable", capture: "unavailable", ...(coverage.repo ? { repo: "unavailable" as const } : {}) });
    let remaining = maximum - Buffer.byteLength(reservedHeader);
    // F7: one line, "N candidates pending, oldest expires in D days", only when some wait, so a brief with none is byte-identical to before. It is numbers only (no candidate text),
    // read-only (no database is created, pruned or altered here, and neither the brief nor the hook ever stamps a candidate as shown: only `amem review walk` does) and reserved out of the
    // same byte budget as everything else; when it does not fit it is left out.
    // #581: one notice line when this working root last resolved to a different, unjoined key. A bounded local read
    // (roots.jsonl tail, aliases.jsonl), and any failure yields no line. Reserved first. #1039: no curated count here, because
    // proving one reads up to 32 MiB of log synchronously and the brief cannot bound that against the hook's remaining time.
    let transitionLine: string | undefined;
    if (!options.measureOnly) {
      const transition = projectTransition(base, cwd, requested);
      const notice = transition ? transitionNotice(transition) : undefined;
      if (notice !== undefined && Buffer.byteLength(notice) + 1 <= remaining) { remaining -= Buffer.byteLength(notice) + 1; transitionLine = notice; }
    }
    let candidateLine: string | undefined;
    const line = pendingLine(pendingSummary(base, [project, ...aliases], (options.now ?? Date.now)(), undefined, undefined, snapshot?.timing));
    if (line !== undefined && Buffer.byteLength(line) + 1 <= remaining) { remaining -= Buffer.byteLength(line) + 1; candidateLine = line; }
    // Preload and screen before work can spend the deadline. Keep attribution private to the packing decision.
    const preparedRecords: (PreparedCapture & Pick<CaptureRow, "at" | "id" | "session">)[] = [];
    const summaryCandidates: PreparedSummaryCandidate[] = [];
    const summaryIds = new Set<number>();
    const prepare = (shown: { data: unknown; partial: boolean }): PreparedCapture => {
      const line = captureLine(shown.data);
      return { line, size: Buffer.byteLength(line) + 1, partial: shown.partial };
    };
    const addSummary = (source: CaptureRow, shown: { data: unknown; partial: boolean }) => {
      if (source.event !== "Recap" && source.event !== "Compact") return;
      summaryCandidates.push({ event: source.event, session: source.session, at: source.at, id: source.id,
        prepared: { ...prepare(shown), data: shown.data, sourceText: source.excerpt } });
      summaryIds.add(source.id);
    };
    // Capture diagnostics retain the read-only library projection, including raw chronological fill.
    // Curated diagnostics mirror native cache admission so they cannot claim context the hook would omit.
    const nativeCache = !!options.nativeSession && !options.measureOnly;
    const nativeCurated = !!options.nativeSession;
    const preparedCurated: { line: string; size: number; partial: boolean }[] = [];
    const preparedPreferences: { line: string; size: number; partial: boolean }[] = [];
    if (nativeCurated) {
      const deferredReason = sharded || readSelector(base).selector?.kind === "generation" ? "generation refresh deferred" : "curated refresh deferred";
      const prepared = readCuratedBriefCache({ base, project, profile: curatedProfileBinding(base, project),
        supportingRelease: CURATED_CACHE_MIN_READER, deferredReason, now: (options.now ?? Date.now)() });
      if (!prepared.cache) { coverage.curated = "unavailable"; reasons.curated = `${prepared.reason!}; use amem_brief`; }
      else {
        coverage.curated = prepared.cache.partial ? "partial" : "complete";
        for (const row of prepared.cache.rows) {
          if (preparedCurated.length >= SECTION_RECORDS || !validCachedCurated(row, project, (options.now ?? Date.now)())
            || !await screen(row.source) || !await screen(row.data)) { coverage.curated = "partial"; continue; }
          const line = JSON.stringify({ section: "curated", evidence: true, data: row.data });
          preparedCurated.push({ line, size: Buffer.byteLength(line) + 1, partial: row.partial });
        }
      }
      // #370: the preference slot's own sidecar, admitted under the same profile binding and reserved ahead of the curated rows below.
      // A missing sidecar (no preference on this home, or no off-hook preparation yet) changes neither coverage nor a byte of the brief.
      const preferences = readPreferenceBriefCache({ base, project, profile: curatedProfileBinding(base, project), now: (options.now ?? Date.now)() });
      if (preferences) {
        let reserved = 0;
        for (const row of preferences.rows) {
          if (preparedPreferences.length >= PREFERENCE_SLOT || !validCachedPreference(row, project, (options.now ?? Date.now)())
            || !await screen(row.source) || !await screen(row.data)) { coverage.curated = "partial"; continue; }
          const line = JSON.stringify({ section: "curated", evidence: true, data: row.data }), size = Buffer.byteLength(line) + 1;
          if (Buffer.byteLength(line) > RECORD_BYTES || reserved + size > SESSION_PREFERENCE_SHARE) { coverage.curated = "partial"; continue; }
          preparedPreferences.push({ line, size, partial: row.partial }); reserved += size;
        }
      }
      guard();
    }
    let capture: CaptureStore | undefined, captureFailed = false, captureWindowDir: string | undefined;
    // #1121: one read of the config files decides both windows for the whole brief; an open store already made that read.
    let resolvedCutoffs: { tool: string; authored: string } | null | undefined;
    const captureCutoff = (): { tool: string; authored: string } | undefined => {
      if (resolvedCutoffs === undefined) try {
        const windows = capture?.[CAPTURE_WINDOWS]() ?? shardWindowDays(captureWindowDir ?? join(base, "projects", "-"), base);
        resolvedCutoffs = captureCutoffs((options.now ?? Date.now)(), windows.tool, windows.authored) ?? null;
      } catch { resolvedCutoffs = null; /* windows that cannot be resolved withhold every cached and transcript recap */ }
      return resolvedCutoffs ?? undefined;
    };
    if (nativeCache) {
      let floorReason: string | undefined;
      try { assertFormatFloor(base, "capture"); }
      catch (error) { floorReason = error instanceof FormatFloorError && error.code === "format_floor" ? "floor: upgrade amem" : "floor: amem doctor"; }
      let machine: string | undefined;
      if (!floorReason) try { machine = JSON.parse(readFileSync(join(base, "machine.json"), "utf8")).id; } catch { /* no machine, no cache */ }
      const binding = !floorReason && typeof machine === "string" && /^[a-f0-9]{16}$/.test(machine)
        ? { directory: captureShardDir(base, project, machine), project, section: "capture" as const } : undefined;
      captureWindowDir = binding?.directory;
      const cache = binding ? readBriefCache(binding, 2) : undefined;
      const witness = binding ? readBriefCache(binding) : undefined;
      if (floorReason) { coverage.capture = "unavailable"; reasons.capture = `${floorReason}; use amem_search`; }
      else if (!cache) { coverage.capture = "unavailable"; reasons.capture = "capture cache missing; use amem_search"; }
      else {
        const staleLegacy = !witness || witness.builtThrough > cache.builtThrough;
        coverage.capture = cache.partial || staleLegacy ? "partial" : "complete";
        const candidates = [...cache.rows, ...(staleLegacy && witness ? witness.rows : [])];
        const seen = new Set<string>();
        // #1104: cached rows observe the same class cutoffs as CaptureStore (the shared resolver, authored window floored), so a row
        // past its window never shows before eviction runs.
        const cutoff = captureCutoff();
        // #1104: without resolved windows the cache cannot tell expired rows apart, so its rows are withheld, never shown unfiltered.
        if (!cutoff) { coverage.capture = "unavailable"; reasons.capture = "capture windows unavailable; use amem_search"; }
        const expired = (row: CaptureRow) => cutoff !== undefined && row.at < (isAuthoredEvent(row.event) ? cutoff.authored : cutoff.tool);
        const usable = async (row: BriefCacheRow) => validCachedCapture(row, project) && await screen(row.source) && await screen(row.data);
        for (const cached of cutoff ? candidates : []) {
          if (!await usable(cached)) { coverage.capture = "partial"; continue; }
          let row = cached, source = cached.source as CaptureRow;
          if (expired(source)) {
            // #1121: like the live path, a session whose Recap aged out shows its retained Compact.
            if (source.event !== "Recap" || cached.fallback === null) continue;
            const fallback = cached.fallback, compact = fallback?.source as CaptureRow | null | undefined;
            if (!fallback || !compact || compact.event !== "Compact" || !source.session || compact.session !== source.session
              || !await usable(fallback) || expired(compact)) { coverage.capture = "partial"; continue; }
            row = fallback; source = compact;
            if (row.partial) coverage.capture = "partial";   // the cache flag covers only the rows shown while the Recap was current
          }
          const rowKey = source.event === "Record" ? `record:${source.id}` : `${source.session ?? `row:${source.id}`}:${source.at}:${source.event}`;
          if (seen.has(rowKey)) continue;
          seen.add(rowKey);
          if (source.event === "Record") {
            preparedRecords.push({ ...prepare(row), at: source.at, id: source.id, session: source.session });
          } else addSummary(source, row);
        }
        // An older writer updates only the compatibility cache, so its newer Records follow the selected cache's rows.
        // Both caches copy ids from one store: restore its `at DESC, id DESC` order.
        preparedRecords.sort((a, b) => a.at < b.at ? 1 : a.at > b.at ? -1 : b.id - a.id);
        if (preparedRecords.length > 5) { preparedRecords.length = 5; coverage.capture = "partial"; }
      }
    } else try {
      const { openCaptureStoreIfPresent } = await import("./memory/capture-open.ts");
      capture = openCaptureStoreIfPresent({ memoryDir: base, project, cwd, ...(options.nativeSession || options.measureOnly ? { readOnly: true, [DOCTOR_SETTINGS]: snapshot, busyTimeoutMs: options.measureOnly ? Math.min(1000, sqliteWaitMs(setting)) : 0, maxReadRows: 128, recentReadRows: true } : {}) });
      if (capture) {
        captureWindowDir = capture.dir;
        closers.push(() => capture!.close());
        const summaries = capture.readBriefSummaries();
        if (capture.recentReadTruncated || summaries.partial) coverage.capture = "partial";
        const screened: CaptureRow[] = [];
        for (const row of summaries.rows) {
          if (row.project !== project) continue;
          summaryIds.add(row.id);
          if (row.subagent === true || !await screen(row)) continue;
          screened.push(row);
        }
        for (const row of selectBriefSummaries(screened, 3)) {
          const shown = captureDisplay(row);
          if (await screen(shown.data)) addSummary(row, shown);
        }
      }
    } catch (error) {
      if (error instanceof BindingChanged || drifted) throw new BindingChanged();
      captureFailed = true;
    }
    const compact = options.transcript?.source === "compact";
    let compactFallback = false;
    const deferred = "capture history deferred for current session";
    if (compact) {
      // Only a verified current tail can establish freshness after compaction.
      summaryCandidates.length = 0;
      coverage.capture = "partial";
      reasons.capture = deferred;
    }
    if (options.transcript?.path && (options.transcript.source === "startup" || compact)) {
      const cached = summaryCandidates.filter(row => row.event === "Recap");
      // A cached recap alone cannot prove that the forward scan has caught up.
      if (cached.length) { coverage.capture = "partial"; reasons.capture = "capture history deferred"; }
      // #1104: transcript recaps, the current session's own and its siblings', observe the same authored window as stored and
      // cached recaps; when the window cannot be resolved, none is shown rather than an unfiltered one.
      // #1121: resolved before the scan clock starts, so a slow config read cannot spend the scan's budget.
      const recapCutoff = captureCutoff()?.authored ?? "\uffff";
      // Leave 5 ms of the handler for final checks and output. Inside the 30 ms cap,
      // keep 2 ms to screen and merge verified rows and 3 ms before that for cheap siblings.
      const scanEnd = performance.now() + 30;
      const remainingScan = () => Math.min((options.timeRemaining?.() ?? 1000) - 5, scanEnd - performance.now());
      const remainingRead = () => remainingScan() - 2;
      const remainingNative = () => remainingRead() - 3;
      try {
        const { readSiblingRecapTails, SIBLING_RECAP_SCAN_BYTES } = await import("./hook-transcript.ts");
        const projectChecks = new Map<string, boolean | undefined>([[cwd, true]]);
        // For a remote project, origin alone usually settles a linked checkout.
        // Leave fallback Git reads to the resolver unless a local key can match.
        const prefetch = isLocalKey(project) || aliases.some(isLocalKey);
        const isCurrentProject = async (sourceCwd: string): Promise<boolean | undefined> => {
          if (!project || remainingRead() <= 0) return undefined;
          try {
            const canonical = realPath(sourceCwd);
            if (projectChecks.has(canonical)) return projectChecks.get(canonical);
            if (remainingNative() <= 0) return undefined;
            projectChecks.set(canonical, undefined); // A failed lookup stays unresolved for this scan.
            const [{ resolveHookProjectAsync }, { hookCaptureScope }] = await Promise.all([import("./hook-project.ts"), import("./hook-spool.ts")]);
            if (remainingNative() <= 0) return undefined;
            const scope = hookCaptureScope(canonical, base);
            if (scope === undefined || remainingNative() <= 0) return undefined;
            const identityUsage = { rssKB: 0, rawRssKB: 0 };
            const candidate = await resolveHookProjectAsync({ cwd: canonical, base, scope, timeRemaining: remainingNative, prefetch, publishCache: !compact }, identityUsage);
            if (remainingNative() <= 0) return undefined;
            const matches = resolveAlias(base, candidate) === project;
            projectChecks.set(canonical, matches);
            return matches;
          } catch { return undefined; }
        };
        const inWindow = (recap: { at?: unknown } | undefined) => typeof recap?.at === "string" && recap.at >= recapCutoff;
        const tail = compact && remainingRead() > 0
          ? await (await import("./hook-transcript-ahead.ts")).readCurrentTranscriptTail({
            ...options.transcript, cwd, base, policy: options.policy, screen, due: () => remainingRead() <= 0,
          }).catch(() => undefined) : undefined;
        const current = tail && inWindow(tail) ? tail : undefined;   // a resumed session's own summary past its window is not shown
        // Compact cleared cached summaries above. The whole selection is either
        // the verified current recap or sibling history, never a mix of both.
        compactFallback = compact && !current;
        const recaps = current ? [current] : await readSiblingRecapTails({ transcript_path: options.transcript.path, session_id: options.transcript.sessionId }, {
          cwd, base, policy: options.policy, timeRemaining: remainingRead, maxBytesPerFile: SIBLING_RECAP_SCAN_BYTES, screen, isCurrentProject,
          onTruncated: () => { coverage.capture = "partial"; },   // #846: a capped listing or exhausted deadline may leave selected files unsearched
        });
        const known = new Set(summaryCandidates.filter(row => row.event === "Recap" && row.session).map(row => `${row.session}:${row.at}`));
        const verified = new Map<string, string>();
        for (let index = 0; index < recaps.length; index++) {
          if (remainingScan() <= 0) { coverage.capture = "partial"; break; }
          const recap = recaps[index]!;
          if (!inWindow(recap)) continue;   // past its authored window
          if (known.has(`${recap.session}:${recap.at}`)) { verified.set(recap.session, recap.at); continue; }
          const excerpt = displayText(recap.excerpt, 480);
          const source = compactFallback ? "other session history" : "transcript-tail";
          const shown = { data: { event: "Recap", at: recap.at, excerpt: excerpt.text, source }, partial: excerpt.partial };
          if (!await screen(shown.data)) { coverage.capture = "partial"; continue; }
          if (remainingScan() <= 0) { coverage.capture = "partial"; break; }
          summaryCandidates.push({ event: "Recap", session: recap.session, at: recap.at, id: Number.MAX_SAFE_INTEGER - index,
            prepared: { ...prepare(shown), data: shown.data, sourceText: recap.excerpt } });
          if (current) delete reasons.capture;
          verified.set(recap.session, recap.at);
          known.add(`${recap.session}:${recap.at}`);
          coverage.capture = "partial";
        }
        if (cached.length && cached.every(row => row.session && (verified.get(row.session) ?? "") >= row.at)) delete reasons.capture;
      } catch { coverage.capture = "partial"; }
    }
    const selected = selectPreparedSummaries(summaryCandidates, 3);
    const preparedSummaries = selected.map(row => row.prepared);
    const newest = preparedSummaries[0];
    const notices = () => [...(transitionLine ? [transitionLine] : []), ...(candidateLine ? [candidateLine] : [])];
    const buildContext = () => [header(coverage, reasons), ...notices(), ...lines].join("\n");
    // The parent has charged the instruction and capture-loss notice. Each prepared
    // line includes its leading newline. Work/repo reasons can grow the header later.
    const captureRoom = () => maximum - Buffer.byteLength([header(coverage, reasons), ...notices()].join("\n"));
    // A newer whole Record from a different session takes precedence over the older summary.
    // Never borrow the current compaction's reservation or guess the origin of an unattributed row.
    const sibling = selected[0];
    const priority = !compact && sibling?.session ? preparedRecords.find(row =>
      row.session && row.session !== sibling.session && row.at > sibling.at && row.size - 1 <= RECORD_BYTES && row.size <= captureRoom()) : undefined;
    const summaryRoom = () => captureRoom() - (priority?.size ?? 0);
    const fitNewest = async (row: PreparedSummary): Promise<PreparedSummary | undefined> => {
      if (row.partial) coverage.capture = "partial";
      const lineBytes = row.size - 1;
      let bound = Math.min(RECORD_BYTES, summaryRoom() - 1);
      if (lineBytes > bound) {
        coverage.capture = "partial";
        // The shorter header can free one byte, but the line must still be shortened.
        bound = Math.min(lineBytes - 1, RECORD_BYTES, summaryRoom() - 1);
      }
      const data = fitSummaryProjection(row.data, row.sourceText, bound);
      if (!data) return;
      if (data === row.data) return row;
      if (!await screen(data)) return;
      const fitted = prepare({ data, partial: true });
      if (fitted.size - 1 <= bound) return { ...fitted, data, sourceText: row.sourceText };
    };
    let reservedSummary = newest && nativeCache ? await fitNewest(newest)
      : newest && newest.size - 1 <= RECORD_BYTES && newest.size <= remaining ? newest : undefined;
    if (newest && nativeCache) remaining = Math.max(0, captureRoom());
    if (reservedSummary) remaining -= reservedSummary.size;
    else if (newest) { coverage.capture = "partial"; if (compact) reasons.capture = deferred; }
    const firstRecord = coverage.repo ? preparedRecords[0] : undefined;
    const reservedRecord = priority ?? (firstRecord && firstRecord.size - 1 <= RECORD_BYTES && firstRecord.size <= remaining ? firstRecord : undefined);
    if (reservedRecord) remaining -= reservedRecord.size;
    else if (firstRecord) coverage.capture = "partial";
    const emitPrepared = (row: PreparedCapture): boolean => {
      if (row.size - 1 > RECORD_BYTES || row.size > remaining) { coverage.capture = "partial"; return false; }
      lines.push(row.line); remaining -= row.size;
      if (row.partial) coverage.capture = "partial";
      return true;
    };
    // The reserved summary's position, recorded when it is emitted and kept current as lines are removed: a sibling's
    // line can equal it byte for byte (same timestamp and excerpt), so its text cannot identify it (#1011).
    let reservedAt = -1, priorityAt = -1;
    const emitReserved = () => {
      if (reservedSummary) { reservedAt = lines.length; lines.push(reservedSummary.line); if (reservedSummary.partial) coverage.capture = "partial"; }
    };
    const add = async (section: Section, shown: { data: unknown; partial: boolean }, evidence: boolean): Promise<boolean> => {
      if (!await screen(shown.data)) return false;
      coverage[section] = shown.partial ? "partial" : coverage[section] ?? "complete";
      const line = JSON.stringify({ section, evidence, data: shown.data });
      const size = Buffer.byteLength(line) + 1;
      if (Buffer.byteLength(line) > RECORD_BYTES || size > remaining) { coverage[section] = "partial"; return false; }
      lines.push(line); remaining -= size; return true;
    };
    const run = async (section: Section, work: () => Promise<void>) => {
      const firstLine = lines.length, priorRemaining = remaining;
      try {
        guard();
        // ponytail: reserve cold-store variance plus cleanup/serialization before optional work.
        // A future paged deadline port can refine this section-level cutoff; the parent remains the hard stop.
        if (options.timeRemaining && options.timeRemaining() < (section === "work" ? 10 : 80)) { coverage[section] = "unavailable"; if (options.nativeSession) reasons[section] = `deadline exhausted; ${section === "repo" ? "inspect repo log" : `use ${section === "work" ? "amem_work_state_read" : section === "curated" ? "amem_brief" : "amem_search"}`}`; return; }
        await work(); guard();
      }
      catch (error) {
        if (error instanceof BindingChanged || drifted) throw new BindingChanged();
        lines.splice(firstLine); remaining = priorRemaining; coverage[section] = "unavailable";
        if (reservedAt >= firstLine) reservedAt = -1;
        if (options.nativeSession) {
          const cause = briefFailureReason(error, options.timeRemaining);
          reasons[section] = `${cause}; ${section === "repo" ? "inspect repo log" : `use ${section === "work" ? "amem_work_state_read" : section === "curated" ? "amem_brief" : "amem_search"}`}`;
        }
      }
    };
    if (remaining < 0) {
      result = { context: "", tokens: 0, partial: true, coverage: { work: "partial", curated: "partial", capture: "partial" } };
    } else {
      await run("work", async () => {
        const measured = options.measureOnly;
        if (measured && !measured.workBase) { coverage.work = "unavailable"; return; }
        if (measured && ![project, ...aliases].some(key => lstatSync(join(shardDir(measured.workBase!, key), "work", "log"), { throwIfNoEntry: false }))) return;   // no work log: the real brief shows an empty list
        // #455: the native brief reads the derived machine-local snapshot only; a stale, foreign or unreadable file is
        // unavailable with today's instruction, never older content. Every kept row is screened again at read.
        if (options.nativeSession && !measured && !effectivePolicy.host) {
          let floor: string | undefined;
          try { assertFormatFloor(base, "work-lists"); }
          catch (error) { floor = error instanceof FormatFloorError && error.code === "format_floor" ? "floor: upgrade amem" : "floor: amem doctor"; }
          if (floor) { coverage.work = "unavailable"; reasons.work = `${floor}; use amem_work_state_read`; return; }
          let machine: string | undefined;
          try { machine = JSON.parse(readFileSync(join(base, "machine.json"), "utf8")).id; } catch { /* no machine, no snapshot */ }
          const effective = effectivePolicy;
          const revision = workPolicyRevision(effective), homeRevision = workPolicyRevision(configuredPolicyOptions(base));
          const segments = workLogSegments(base, project, aliases);
          const snapshots = typeof machine === "string" && /^[a-f0-9]{16}$/.test(machine) && segments
            ? [project, ...aliases].map(cacheProject => readWorkBrief({ base, project: cacheProject, machine, ...(revision !== homeRevision ? { revision } : {}) }))
            : [];
          const snapshot = snapshots.find(candidate => candidate && candidate.policy === revision && JSON.stringify(candidate.segments) === JSON.stringify(segments))
            ?? snapshots.find((candidate): candidate is NonNullable<typeof candidate> => candidate !== undefined);
          if (!snapshot) { coverage.work = "unavailable"; reasons.work = "work cache missing; use amem_work_state_read"; return; }
          if (!segments || JSON.stringify(snapshot.segments) !== JSON.stringify(segments)
            || snapshot.policy !== revision) {
            coverage.work = "unavailable"; reasons.work = "work cache stale; use amem_work_state_read"; return;
          }
          if (revision !== homeRevision && snapshot.truncated) {
            coverage.work = "unavailable"; reasons.work = "work cache stale (incomplete); use amem_work_state_read"; return;
          }
          let shown = 0;
          for (const row of snapshot.rows) {
            const view = row.source;
            if (view.closed || !await screen(view)) continue;
            if (shown++ >= SECTION_RECORDS) { coverage.work = "partial"; break; }
            await add("work", workDisplay(view), false);
          }
          if (snapshot.truncated) coverage.work = "partial";
          return;
        }
        const work = openWorkListStoreIfPresent({ base: measured?.workBase ?? base, project, aliases, policy: screen, ...lenientStore(base), ...(options.nativeSession ? { busyTimeoutMs: 0, timeRemaining: options.timeRemaining } : {}) });
        if (!work) return;
        closers.push(() => work.close());
        // Complete operation rows AND the composed view are screened before closed-item filtering or display caps.
        const views = await work.read(undefined, true); guard();
        let selected = 0;
        for (const view of views) {
          if (!await screen(view) || view.closed) continue;
          if (selected++ >= SECTION_RECORDS) { coverage.work = "partial"; break; }
          await add("work", workDisplay(view), false);
        }
      });
      const recent = async <T>(section: "curated" | "capture", read: (window: ReadWindow) => { rows: T[]; next?: ReadRef },
        display: (row: T) => { data: unknown; partial: boolean }, selectedBefore = 0, skipCaptureIds: ReadonlySet<number> = new Set()) => {
        let after: ReadWindow["after"], selected = selectedBefore, complete = false;
        const tasks = new Set<string>(); // #423: one curated row per task, the newest; later same-task rows take no slot
        for (let pageNumber = 0; pageNumber < maxPages; pageNumber++) {
          guard();
          if (options.nativeSession && options.timeRemaining && options.timeRemaining() <= 0) throw new Error("brief deadline");
          const page = read({ project, limit: PAGE_ROWS, after });
          for (const row of page.rows) {
            if ((row as { project?: unknown }).project !== project) { coverage[section] = "partial"; continue; }
            if (section === "capture" && skipCaptureIds.has((row as { id: number }).id)) continue;
            // #173: subagent capture stays searchable but never enters the session brief.
            if (section === "capture" && (row as { subagent?: unknown }).subagent === true) continue;
            // Records have their own five-row, whole-line selection before raw captures.
            if (section === "capture" && (row as { event?: unknown }).event === "Record") continue;
            if (!await screen(row)) continue;
            const group = section === "curated" ? taskGroupKey(row as unknown as View) : undefined;
            if (group !== undefined && tasks.has(group)) continue;
            if (group !== undefined) tasks.add(group);
            if (selected++ >= SECTION_RECORDS) { coverage[section] = "partial"; return; }
            await add(section, display(row), section === "curated");
          }
          guard();
          if (!page.next) { complete = true; break; }
          after = { position: page.next.position, id: page.next.id };
        }
        if (!complete) coverage[section] = "partial";
      };
      if (nativeCurated) {
        // Pre-screened before work, but allocated only now from the remaining pool; the preference slot holds its share ahead of curated rows.
        for (const row of preparedPreferences) {
          if (row.size - 1 > RECORD_BYTES || row.size > remaining) { coverage.curated = "partial"; continue; }
          lines.push(row.line); remaining -= row.size;
          if (row.partial) coverage.curated = "partial";
        }
        for (const row of preparedCurated) {
          if (row.size - 1 > RECORD_BYTES || row.size > remaining) { coverage.curated = "partial"; continue; }
          lines.push(row.line); remaining -= row.size;
          if (row.partial) coverage.curated = "partial";
        }
      } else if (options.measureOnly) await run("curated", async () => {
        const store = options.measureOnly!.curated;
        if (store) await recent("curated", window => store.readPage(window), noteDisplay);   // no store: no curated notes, an empty and complete section
      }); else await run("curated", async () => {
        const { MemoryStore, openExistingShardStore, openExistingUserShardForProject } = await import("./memory/store.ts");
        const lenient = { [STORE_SETTINGS]: setting };
        const store = sharded
          ? openExistingShardStore({ ...lenient, memoryDir: base, project, deferPromotions: true, ...(reconcile ? { reconcile } : {}) })
            ?? openExistingUserShardForProject(base, project, true, { ...lenient } as object)
          : new MemoryStore({ ...lenient, memoryDir: base, deferPromotions: true, ...(reconcile ? { reconcile } : {}) });
        if (!store) return;
        closers.push(() => store.close());
        await recent("curated", window => store.readPage(window), noteDisplay);
      });
      if (coverage.repo) await run("repo", async () => {
        const scoped = repoReadPolicy(repoRoot!, configuredPolicyOptions(base, cwd, options.policy));
        if ("reason" in scoped) { coverage.repo = "unavailable"; reasons.repo = "repo policy unreadable; inspect repo policy"; return; }
        // The newest few rows only, and never past the caller's deadline: the read stops (partial) when less than the reserve is left, so a 1 MiB log cannot spend the hook's budget.
        const repo = await readRepoScope(repoRoot, scoped.policy, { limit: SECTION_RECORDS + 1, ...(options.timeRemaining ? { remainingMs: options.timeRemaining, reserveMs: 20 } : {}) }); guard();
        if (repo.state === "unsafe") { coverage.repo = "unavailable"; reasons.repo = "repo log is not a plain file; inspect repo log"; return; }
        if (repo.partial || repo.skipped.withheld) coverage.repo = "partial";
        let shownRepo = 0; // not `selected`: scripts/measure-hook-stages.ts anchors on that exact line once
        for (const view of repo.views) {
          if (shownRepo++ >= SECTION_RECORDS) { coverage.repo = "partial"; break; }
          await add("repo", repoDisplay(view), false); // repo lines are reviewed repository content, not the person's own curated evidence
        }
      });
      if (nativeCache) {
        if (reservedSummary && newest && reservedSummary.size > summaryRoom()) {
          reservedSummary = await fitNewest(newest);
          if (!reservedSummary && compact) reasons.capture = deferred;
          // Charge the current header, notices and emitted lines, then both pending reservations.
          remaining = maximum - Buffer.byteLength(buildContext()) - (reservedSummary?.size ?? 0) - (reservedRecord?.size ?? 0);
        }
        if (priority) priorityAt = lines.length;
        if (reservedRecord) { lines.push(reservedRecord.line); if (reservedRecord.partial) coverage.capture = "partial"; }
        for (const row of preparedRecords) if (row !== reservedRecord) emitPrepared(row);
        emitReserved();
        for (const row of preparedSummaries.slice(1)) emitPrepared(row);
      } else {
        const firstCaptureLine = lines.length;
        await run("capture", async () => {
          if (captureFailed) throw new Error("capture unavailable");
          if (!capture) return;
          const records = capture.readBriefRecords();
          if (records.partial) coverage.capture = "partial";
          let selectedRecords = 0;
          for (const row of records.rows) {
            if (row.project !== project || row.subagent === true) continue;
            if (selectedRecords >= 5) { coverage.capture = "partial"; break; }
            if (!await screen(row)) continue;
            const shown = recordDisplay(row);
            if (shown && await add("capture", shown, false)) selectedRecords++;
          }
          emitReserved();
          let selectedSummaries = reservedSummary ? 1 : 0;
          for (const row of preparedSummaries.slice(1)) if (emitPrepared(row)) selectedSummaries++;
          await recent("capture", window => capture!.readPage(window), captureDisplay, selectedSummaries, summaryIds);
        });
        // A slow work section may defer optional database reads, but cannot discard the already-screened reservation.
        if (reservedSummary && reservedAt < firstCaptureLine) {
          emitReserved(); coverage.capture = "partial";
        }
      }
      guard(true);
      let context = buildContext();
      while (Buffer.byteLength(context) > maximum) {
        const repoIndex = lines.findLastIndex(line => line.startsWith('{"section":"repo",'));
        const reservedIndex = reservedAt;
        const otherIndex = lines.findLastIndex((_line, index) => index !== reservedIndex && index !== priorityAt);
        const removeIndex = repoIndex >= 0 ? repoIndex : otherIndex;
        if (removeIndex >= 0) {
          const removed = JSON.parse(lines.splice(removeIndex, 1)[0]!) as { section?: Section };
          if (removeIndex < reservedAt) reservedAt--;
          if (removeIndex < priorityAt) priorityAt--;
          if (removed.section && coverage[removed.section] === "complete") coverage[removed.section] = "partial";
        } else if (candidateLine) candidateLine = undefined;
        else if (transitionLine) transitionLine = undefined;
        else if (reservedIndex >= 0) {
          lines.splice(reservedIndex, 1); reservedAt = -1;
          if (compact) reasons.capture = deferred;
          if (coverage.capture === "complete") coverage.capture = "partial";
        } else if (priorityAt >= 0) {
          lines.splice(priorityAt, 1); priorityAt = -1;
          if (coverage.capture === "complete") coverage.capture = "partial";
        } else break;
        context = buildContext();
      }
      if (Buffer.byteLength(context) > maximum) result = unavailable();
      else result = { context, tokens: Buffer.byteLength(context), partial: Object.values(coverage).some(value => value !== "complete"), coverage };
      // The same constant work with the display on or off: only the renderer, after the final screen of this
      // context, collects the final rows (after refitting and late removals) and fits them for display.
      if (result.context && nativeCache && options.nativeSession?.requestRecap) {
        const reserved = reservedSummary, otherSession = compactFallback;
        nativeRecaps.set(result, () => {
          // Equal lines can come from different sessions: each retained line admits one row.
          const retained = new Map<string, number>();
          for (const line of lines) retained.set(line, (retained.get(line) ?? 0) + 1);
          const candidates: RecapCandidate[] = [];
          for (const row of [reserved, ...preparedSummaries.slice(1)]) {
            const left = row ? retained.get(row.line) ?? 0 : 0;
            if (!row || !left) continue;
            retained.set(row.line, left - 1);
            candidates.push({ data: row.data as RecapCandidate["data"], sourceText: row.sourceText, ...(row === reserved ? {} : { maxLineBytes: row.size - 1 }) });
          }
          return candidates.length ? { candidates, otherSession } : undefined;
        });
      }
    }
  } catch { result = unavailable(); }
  finally {
    for (const close of closers.reverse()) {
      try { close(); } catch { result = unavailable(); }
    }
  }
  return result;
}
