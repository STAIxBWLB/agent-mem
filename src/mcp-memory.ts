import { hookSettings } from "./memory/hook-settings.ts";
import { lenientStore, newReadDeadline, sqliteWaitMs } from "./memory/wait-settings.ts";
import { DISPLAY_TOOLS, readDeadline, remainingReadMs, withReadDeadline } from "./memory/read-deadline.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { EVIDENCE_DEFAULT_BYTES, packEvidence } from "./memory/evidence.ts";
import { createHash, randomUUID } from "node:crypto";
import { buildIntentBrief } from "./memory/intent-brief.ts";
import { createIntentBriefSource, recallViewIsLive } from "./memory/recall.ts";
import { createRecallStalenessProbe } from "./memory/recall-staleness.ts";
import { recordMemoryUse } from "./memory/use-telemetry.ts";
import { lstatSync, statSync } from "node:fs";
import { join } from "node:path";
import { MCP_RESULT_BYTES } from "./mcp-bounds.ts";
import type { McpHandlers, McpOptions } from "./mcp.ts";
import { CandidateStore, InvalidTopic, TOPIC_MATCH_LIMIT, TopicOverfull, acceptedCorrectionText, candidateInputId, candidateTargetRevision, type CandidateInput } from "./memory/candidates.ts";
import { candidateOverlaps } from "./memory/candidate-overlaps.ts";
import { capacityReport } from "./memory/capacity.ts";
import { type CaptureRow, type CaptureSearchWindow, type CaptureStore } from "./memory/capture.ts";
import { openCaptureStoreIfPresent } from "./memory/capture-open.ts";
import { hashJSON, readSelector, rebindPublicPruneProfile, type BoundProfile } from "./memory/generation.ts";
import { memoryHome } from "./memory/home.ts";
import { appendMetricsLater, createPeakTracker, observeMcpPhase, recordMcpGap, type PeakTracker } from "./memory/metrics.ts";
import { canonicalPath, realPath } from "./memory/platform.ts";
import { createStandalonePolicy, type StandalonePolicy, type StandalonePolicyOptions } from "./memory/policy.ts";
import { configuredPolicyOptions } from "./memory/config.ts";
import { memoryProjectKey } from "./memory/project.ts";
import { ProfileLockWithoutIntent, registerReaderLease } from "./memory/reader-lease.ts";
import { isPublicPruneLock } from "./memory/profile-lock-diagnostic.ts";
import { livePlacementAdvance, settledPlacementAdvance } from "./memory/public-prune-advance.ts";
import { PendingPruneIntent } from "./memory/public-prune-view.ts";
import { rankingWeights } from "./memory/search-score.ts";
import { EVIDENCE_DEFAULT_LIMIT, INTENT_BRIEF_BYTES, RECALL_DEFAULT_LIMIT, RECALL_MAX_LIMIT, SETTING_BOUNDS, machineSettings, type SettingReader } from "./memory/settings-file.ts";
import { type ReadRef, type ReadWindow, SearchIndex, ScreenedSearchIndex } from "./memory/search-fts.ts";
import { aliasedKeys, AliasLogError, PlacementRealmRefusal, readShardedSelection, resolveAlias, resolveShardProfile, type ShardedSelection } from "./memory/shard.ts";
import { projectState } from "./memory/lifecycle.ts";
import { boundRepoRoot, readRepoScope, repoReadPolicy, type RepoView } from "./memory/repo-scope.ts";
import { createSearchLifecycle, MemoryStore, RecallBusyError, readContention, openExistingShardStore, openExistingUserShardForProject, type Graph, type View } from "./memory/store.ts";
import { vaultCandidates } from "./memory/vault.ts";
import { validOrigin, type CandidateOrigin } from "./memory/candidate-origin.ts";
import { TOPIC_FORM, topicNode, topicOf, validTopic } from "./memory/topic.ts";
import { groupByTask } from "./memory/task-group.ts";
/** #423: how many ranked hits per requested slot a grouped search reads, so folded same-task hits do not empty the page. */
const TASK_GROUP_WINDOW = 4;
import { openWorkListStoreIfPresent, WorkListStore, type WorkListFields } from "./memory/work-lists.ts";

// Graph retains its complete-corpus ceiling; search/timeline/show page matching bodies instead.
export const MCP_SCAN_LIMIT = 5000;
// ponytail: evidence still ranks its newest 5000 permitted candidates; upgrade to the screened search stream if evidence needs global ranking.
const SEARCH_CANDIDATES = 5000;
const READ_PAGE = 256;
type SearchValue = { source: "curated"; evidence: true; view: View } | { source: "repo"; evidence: false; view: RepoView } | { source: "capture"; evidence: false; capture: CaptureRow };
/** Account for the exact inner JSON payload; the wire encodes that payload as a text block. */
function boundedSearchResult<Hit>(result: { engine: string; hits: Hit[]; curatedUnavailable?: string }): {
  engine: string; hits: Hit[]; curatedUnavailable?: string; truncated?: true; hint?: string;
} {
  const empty = { ...result, hits: [] as Hit[] };
  const truncated = { ...empty, truncated: true as const, hint: "Narrow the query, add a since filter, or lower limit." };
  let bytes = Buffer.byteLength(JSON.stringify(empty));
  const markerBytes = Buffer.byteLength(JSON.stringify(truncated)) - bytes;
  let count = 0, prefix = 0;
  for (const hit of result.hits) {
    bytes += Buffer.byteLength(JSON.stringify(hit)) + (count === 0 ? 0 : 1);
    if (bytes > MCP_RESULT_BYTES) break;
    count++;
    if (bytes + markerBytes <= MCP_RESULT_BYTES) prefix = count;
  }
  return count === result.hits.length ? result : { ...truncated, hits: result.hits.slice(0, prefix) };
}
export interface MemoryMcpOptions {
  /** Stdio MCP and marked CLI reads routed through MCP can serve capture when placement refuses this project's curated shard. */
  allowUnadmittedProject?: boolean;
  /** #323: ids the host knows about the proposing session, read on each proposal; nothing is inferred when absent. */
  origin?: () => { session?: string; peer?: string; turn?: string } | undefined;
  cwd: string; base?: string; project?: string; policy?: StandalonePolicyOptions; allowed?: () => boolean; policyVersion?: () => string; assertCurrent?: () => void; peaks?: PeakTracker; boundSearchResults?: true }
export interface MemoryMcp { tools: McpHandlers; close(): void; onEmitted: NonNullable<McpOptions["onEmitted"]> }
/** #887: a non-read MCP tool met a locked store; failureText gives it MCP_WRITE_BUSY_MESSAGE, never the read text. */
export class McpCallBusyError extends Error { constructor() { super("mcp call busy"); this.name = "McpCallBusyError"; } }
const WRITE_TOOLS: ReadonlySet<string> = new Set(["amem_work_state_write", "amem_remember", "amem_correct"]);
const unavailable = (): never => { throw new Error("memory operation unavailable"); };
const bound = (args: Record<string, unknown>, keys: string[]) => { if (Object.keys(args).some(key => !keys.includes(key))) unavailable(); };
/** The tool schema is static, so a limit it allows is lowered to the configured maximum, never refused. */
const limitOf = (args: Record<string, unknown>, setting: SettingReader): number => args.limit === undefined ? setting("recall.default_limit", RECALL_DEFAULT_LIMIT)
  : Number.isSafeInteger(args.limit) && Number(args.limit) >= 1 && Number(args.limit) <= SETTING_BOUNDS["recall.max_limit"]!.max ? Math.min(Number(args.limit), setting("recall.max_limit", RECALL_MAX_LIMIT)) : unavailable();
const textOf = (args: Record<string, unknown>, key: string, optional = false): string | undefined => {
  const value = args[key]; if (value === undefined && optional) return undefined;
  return typeof value === "string" && value.trim() && !value.includes("\0") ? value : unavailable();
};
const sinceOf = (args: Record<string, unknown>): string | undefined => { const since = textOf(args, "since", true); if (since !== undefined && !Number.isFinite(Date.parse(since))) unavailable(); return since === undefined ? undefined : new Date(since).toISOString(); };
interface TimelineEntry { at: string; ref: string; value: unknown; memoryId?: string; capture?: CaptureRow; key?: string; pinned?: boolean }
const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);
/** #544: one pass over rows already read and screened (screened-out rows were never returned, so they neither count nor break a run).
 * A run is consecutive tool-event capture rows in time order with one agent and one non-empty session; any other entry breaks it.
 * A run of two or more becomes one marked `capture-run` entry with counts only: no excerpt, paths or stale fields. */
function collapseToolRuns(entries: readonly TimelineEntry[], distance: (at: string) => number): TimelineEntry[] {
  const chronological = [...entries].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  const out: TimelineEntry[] = []; let run: TimelineEntry[] = [];
  const flush = () => {
    if (run.length === 1) out.push(run[0]!);
    else if (run.length > 1) {
      const rows = run.map(entry => entry.capture!), events: Record<string, number> = {}, tools = new Map<string, number>();
      for (const row of rows) { events[row.event] = (events[row.event] ?? 0) + 1; if (row.tool) tools.set(row.tool, (tools.get(row.tool) ?? 0) + 1); }
      const top = [...tools].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 3).map(([tool, count]) => ({ tool, count }));
      const first = rows[0]!, last = rows[rows.length - 1]!;
      const key = run.reduce((best, entry) => distance(entry.at) < distance(best) ? entry.at : best, run[0]!.at);
      out.push({ at: last.at, key, ref: `capture-run:${first.id}`, pinned: run.some(entry => entry.pinned), value: { source: "capture-run", evidence: false,
        run: { agent: first.agent, session: first.session!, from: first.at, to: last.at, count: rows.length, events, tools: top, first: `capture:${first.id}`, last: `capture:${last.id}` } } });
    }
    run = [];
  };
  for (const entry of chronological) {
    const row = entry.capture;
    const tool = !!row && TOOL_EVENTS.has(row.event) && !!row.session;
    const head = run[0]?.capture;
    if (tool && head && (row!.agent !== head.agent || row!.session !== head.session)) flush();
    if (tool) run.push(entry); else { flush(); out.push(entry); }
  }
  flush(); return out;
}

/** All identities are resolved once. Per-call arguments cannot change projects, homes, profiles or policy. */
export function createMemoryMcp(options: MemoryMcpOptions): MemoryMcp {
  return withReadDeadline(() => openMemoryMcp(options), newReadDeadline(options.base ?? memoryHome()));
}
function openMemoryMcp(options: MemoryMcpOptions): MemoryMcp {
  const permitted = () => { try { return options.allowed?.() !== false; } catch { return false; } };
  if (!permitted()) return unavailable();
  const cwd = realPath(options.cwd), base = canonicalPath(options.base ?? memoryHome());
  const peaks = options.peaks ?? createPeakTracker();
  const requested = options.project ?? memoryProjectKey(cwd), project = resolveAlias(base, requested);
  // #15 T5: an archived or forgotten project has no MCP server: the person took it out of recall.
  if (projectState(base, project) !== "active") unavailable();
  // F4: the person's configured policy (machine file, plus this repository's narrowing file) screens every MCP answer; a host passes a stricter one through `options.policy`.
  const calls = new AsyncLocalStorage<{ policy: StandalonePolicy; revision: string; configured: StandalonePolicyOptions; lifecycle?: ReturnType<typeof createSearchLifecycle>; capture?: { store: CaptureStore | undefined } }>();
  const policyOptions = () => configuredPolicyOptions(base, cwd, options.policy);
  const policyKey = (value: StandalonePolicyOptions) => hashJSON({ denyPaths: value.denyPaths ?? [], piiPatterns: value.piiPatterns ?? [], hostRevision: options.policyVersion?.() ?? null });
  const currentPolicy = () => calls.getStore()?.policy ?? createStandalonePolicy(policyOptions());
  const policyRevisionForCall = () => { const revision = policyKey(policyOptions()), active = calls.getStore(); if (active && active.revision !== revision) return unavailable(); return revision; };
  const policy = currentPolicy();
  // #893: a held admission fence costs a server start at most one read budget, then reads as read_busy. Renewal and
  // release keep the lease's default wait.
  let release: ReturnType<typeof registerReaderLease>;
  // #893: one start deadline covers admission and the initial store opens; later calls take a fresh budget each.
  const startDeadline = readDeadline()!;
  // Check the live writer only for a recognized lock refusal, outside the
  // admission fence. Stale or ambiguous evidence retains its recovery text.
  const readFailure = (error: unknown) => {
    if (error instanceof ProfileLockWithoutIntent && settledPlacementAdvance(base, error.stamp)) return new RecallBusyError("placement-advance");
    if ((isPublicPruneLock(error) || error instanceof PendingPruneIntent)
      && (livePlacementAdvance(base) || settledPlacementAdvance(base))) return new RecallBusyError("placement-advance");
    return readContention(error) ?? error;
  };
  try { release = registerReaderLease(base, { busyTimeoutMs: sqliteWaitMs(hookSettings(base)), admissionTimeoutMs: remainingReadMs(startDeadline) }); } catch (error) { throw readFailure(error); }
  // #354: a work read's per-row and per-view screens take this call's own snapshot, so a policy tightened after the
  // server started still reaches them; outside a call it stays the startup policy, exactly as before, and no policy
  // is built per row.
  const screenPolicy = () => calls.getStore()?.policy ?? policy;
  const closers: (() => void)[] = [release]; let closed = false;
  const close = () => { if (closed) return; closed = true; let failure: unknown; for (const closer of closers.reverse()) { try { closer(); } catch (error) { failure ??= error; } } if (failure) throw failure; };
  try {
    const sharded = !!lstatSync(join(base, "shards.json"), { throwIfNoEntry: false });
    // #887: the binding follows a public-prune advance the stores follow too, proved by the same rebindPublicPruneProfile;
    // a generation, format, placement head, alias or project-state change still refuses. Without this, every later call
    // of a session was refused after one advance, until the client reconnected.
    // #893: the selector revision, the sharded selection and the profile to follow are settled against one revision; an
    // advance between those reads is read once more, then read_busy. A profile that cannot be resolved is not followed.
    const captureBinding = () => {
      for (let attempt = 0; ; attempt++) {
        const before = readSelector(base).revision;
        const split = sharded ? readShardedSelection(base) : undefined;
        let profile: BoundProfile | undefined;
        if (sharded) try { const resolved = resolveShardProfile(base, { user: true }); if (resolved.foreignPruneFormat) profile = structuredClone(resolved); } catch { profile = undefined; }
        const after = readSelector(base).revision;
        if (before === after && (!split || split.selectorRevision === after) && (!profile || profile.selectorRevision === after))
          return { selection: after, shardSelection: split && JSON.stringify(split), followProfile: profile };
        if (attempt >= 1) throw new RecallBusyError("binding-moving");
      }
    };
    const captured = captureBinding();
    let selection = captured.selection, shardSelection = captured.shardSelection, followProfile = captured.followProfile;
    // The kept profile, selection and shardSelection change together, only after every check passed: a clone is rebound,
    // so a throw or a second advance mid-check leaves the session bound to the last proven revision. One retry when the
    // selector moved again during the checks; a selector still moving after it is contention, read_busy.
    const followSelector = () => {
      for (let attempt = 0; ; attempt++) {
        const current = readSelector(base).revision;
        if (current === selection) return;
        if (!followProfile || followProfile.selectorRevision !== selection) return unavailable();
        const fixed = JSON.parse(shardSelection!) as ShardedSelection;
        const candidate = structuredClone(followProfile);
        rebindPublicPruneProfile(candidate);
        const next = readShardedSelection(base), settled = readSelector(base).revision;
        if (next.schema !== fixed.schema || next.generation !== fixed.generation || next.phase !== fixed.phase) return unavailable();
        if (candidate.selectorRevision === settled && next.selectorRevision === settled) {
          followProfile = candidate; selection = settled; shardSelection = JSON.stringify(next); return;
        }
        if (attempt >= 1) throw new RecallBusyError("selector-moving");
      }
    };
    // #27: the project filter covers the canonical key and every key aliased to it; the keys are fixed with the project, so a later alias change fails the guard below.
    const aliases = aliasedKeys(base, project), reconcile = aliases.length ? { canonical: project, aliases } : undefined;
    let store: MemoryStore | undefined;
    let userStore: MemoryStore | undefined;
    let placementRefusal: PlacementRealmRefusal | undefined;
    const storeOptions = { ...lenientStore(base), memoryDir: base, deferPromotions: true, ...(reconcile ? { reconcile } : {}) };
    // A late open spends the current read's remaining allowance.
    const openOptions = () => ({ ...storeOptions, readDeadline: readDeadline() ?? newReadDeadline(base) });
    const keepStore = (opened: MemoryStore | undefined): MemoryStore | undefined => {
      if (opened) closers.push(() => opened.close());
      return opened;
    };
    try {
      const startOptions = { ...storeOptions, readDeadline: startDeadline };
      store = keepStore(sharded ? openExistingShardStore({ ...startOptions, project }) : new MemoryStore(startOptions));
    } catch (error) {
      if (!options.allowUnadmittedProject || !(error instanceof PlacementRealmRefusal)
        || error.scope !== "project" || error.keyHash !== createHash("sha256").update(project).digest("hex")) throw error;
      placementRefusal = error;
    }
    if (sharded && !store && !placementRefusal) userStore = keepStore(openExistingUserShardForProject(base, project, true, { ...lenientStore(base), readDeadline: startDeadline }));
    const currentStore = (): MemoryStore | undefined => {
      if (!sharded) return store;
      if (!store && !placementRefusal) {
        try { store = keepStore(openExistingShardStore({ ...openOptions(), project })); }
        catch (error) {
          if (!options.allowUnadmittedProject || !(error instanceof PlacementRealmRefusal)
            || error.scope !== "project" || error.keyHash !== createHash("sha256").update(project).digest("hex")) throw error;
          placementRefusal = error;
        }
      }
      if (!store && !userStore && !placementRefusal) userStore = keepStore(openExistingUserShardForProject(base, project, true, { ...lenientStore(base), readDeadline: openOptions().readDeadline }));
      return store ?? userStore;
    };
    const readStore = (partial = false): MemoryStore | undefined => {
      const current = currentStore();
      if (!current && placementRefusal && !partial) throw placementRefusal;
      return current;
    };
    const requireStore = () => readStore() ?? unavailable();
    const readNow = () => currentStore()?.readNow() ?? Date.now();
    const curatedNotice = placementRefusal ? { curatedUnavailable: placementRefusal.message } : {};
    let capture: CaptureStore | undefined;
    // #1104: the cached store keeps the windows of its open; a changed capture config (shard, home default, machine file or
    // settings.json, #1129 T5)
    // reopens it, so each request reads with the windows in effect when it starts.
    let captureConfigSignature = "", lastCaptureDir: string | undefined, captureCloserRegistered = false;
    const captureConfigNow = (dir: string) => [join(dir, "config.json"), join(base, "capture-config.json"), join(base, "amem.config.json"), join(base, "settings.json")]
      .map(file => { try { const st = statSync(file, { throwIfNoEntry: false }); return st ? `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}` : "-"; } catch { return "?"; } }).join("|");
    // #1121: requests still reading a store, and stores a config change replaced while one was.
    const captureUsers = new Map<CaptureStore, number>(), replacedCaptures = new Set<CaptureStore>();
    const currentCapture = (): CaptureStore | undefined => {
      if (capture) {
        if (captureConfigNow(capture.dir) === captureConfigSignature) return capture;
        const stale = capture; capture = undefined;
        if (captureUsers.has(stale)) replacedCaptures.add(stale); else stale.close();
      }
      // The signature is taken before the store reads its settings and again after; a file replaced in between could pair the
      // new signature with the old windows, so the store is reused only when both reads agree (otherwise the next request reopens).
      // The shard directory is known from an earlier open; the first open has no pre-read signature, so the next request reopens once.
      const before = lastCaptureDir === undefined ? undefined : captureConfigNow(lastCaptureDir);
      capture = openCaptureStoreIfPresent({ memoryDir: base, project, cwd });
      if (capture) {
        const opened = capture, after = captureConfigNow(opened.dir), sameDir = lastCaptureDir === opened.dir;
        lastCaptureDir = opened.dir;
        captureConfigSignature = sameDir && before === after ? after : "";
        if (!captureCloserRegistered) { captureCloserRegistered = true; closers.push(() => {
          for (const store of replacedCaptures) store.close();
          replacedCaptures.clear(); capture?.close();
        }); }   // one closer, for the current store and any replaced one a request still reads
      }
      return capture;
    };
    // #1121: one request reads every page, and a timeline its anchor, from the store it first opened (or from none), so a config
    // change between two pages cannot mix retention windows in one response.
    const requestCapture = (): CaptureStore | undefined => {
      const call = calls.getStore();
      if (!call) return currentCapture();
      if (!call.capture) {
        const store = currentCapture();
        call.capture = { store };
        if (store) captureUsers.set(store, (captureUsers.get(store) ?? 0) + 1);
      }
      return call.capture.store;
    };
    const releaseCapture = (store: CaptureStore | undefined): void => {
      if (!store) return;
      const users = (captureUsers.get(store) ?? 1) - 1;
      if (users > 0) { captureUsers.set(store, users); return; }
      captureUsers.delete(store);
      if (replacedCaptures.delete(store)) store.close();
    };
    const capturePage = (window: ReadWindow) => requestCapture()?.readPage(window) ?? { rows: [] };
    // #15 T4: the bound repository's `.amem/log.jsonl`, only when that repository's own key IS this project (AC3). The root is fixed at start like the project; the file is read per call.
    const repoRoot = boundRepoRoot(cwd, base, project);
    const repoRows = async (): Promise<RepoView[]> => {
      const scoped = repoRoot ? repoReadPolicy(repoRoot, calls.getStore()?.configured ?? policyOptions()) : undefined;
      if (!scoped || "reason" in scoped) return [];
      const read = await readRepoScope(repoRoot, scoped.policy); guard();
      return read.state === "ok" ? read.views : [];
    };
    // #893: opened on first use, not at start, so a held candidates.db never delays a read. The path that opens it registers
    // its closer then; a failed open leaves nothing behind and the next use tries again.
    let candidateStore: CandidateStore | undefined;
    const candidates = (busyTimeoutMs = Infinity): CandidateStore => {
      if (closed) unavailable();
      if (candidateStore) { candidateStore.setBusyTimeout(busyTimeoutMs); return candidateStore; }
      const opened = new CandidateStore({ memoryDir: base, busyTimeoutMs, ...(reconcile ? { reconcile } : {}) });
      candidateStore = opened; closers.push(() => opened.close());
      return opened;
    };
    const workPolicy = async (row: unknown) => { const permitted = await screenPolicy().screen(row); guard(); return permitted; };
    const workOptions = { ...lenientStore(base), base, project, aliases, briefPolicyOptions: policyOptions, policy: workPolicy };
    let workWriter: WorkListStore | undefined; const workReaders = new Set<WorkListStore>();
    const work = {
      async read(list?: string, includeClosed = false) {
        const reader = openWorkListStoreIfPresent(workOptions);
        if (!reader) return [];
        workReaders.add(reader);
        try { return await reader.read(list, includeClosed); } finally { workReaders.delete(reader); reader.close(); }
      },
      async write(list: string, fields: WorkListFields) {
        workWriter ??= new WorkListStore(workOptions);
        return workWriter.write(list, fields);
      },
      close() {
        let failure: unknown;
        for (const reader of workReaders) try { reader.close(); } catch (error) { failure ??= error; }
        workReaders.clear();
        try { workWriter?.close(); } catch (error) { failure ??= error; }
        if (failure !== undefined) throw failure;
      },
    };
    closers.push(() => work.close());
    const fullGuard = () => {
      if (!permitted()) unavailable();
      if (closed) unavailable(); options.assertCurrent?.();
      release.verify();
      // #893: aliases and project state first, then the split; the selector is followed last, so an advance landing during
      // these checks is followed (or read_busy), never the generic refusal. A generation, format or phase change still refuses.
      if (resolveAlias(base, requested) !== project || aliasedKeys(base, project).join("\n") !== aliases.join("\n") || projectState(base, project) !== "active") unavailable();
      const split = !!lstatSync(join(base, "shards.json"), { throwIfNoEntry: false });
      if (split !== sharded) unavailable();
      if (!sharded) { if (readSelector(base).revision !== selection) unavailable(); return; }
      const fixed = JSON.parse(shardSelection!) as ShardedSelection, now = readShardedSelection(base);
      if (now.schema !== fixed.schema || now.generation !== fixed.generation || now.phase !== fixed.phase) unavailable();
      followSelector();
    };
    const guard = () => { if (!permitted() || closed) return unavailable(); if (!calls.getStore()) fullGuard(); };
    const emitted = new WeakMap<object, { ids: string[]; deliveryId: string }>(), session = randomUUID(); let sequence = 0;
    const observed = <T>(value: T, ids: readonly string[], _rows: readonly unknown[] = []): T => { guard(); if (value && typeof value === "object") emitted.set(value, { ids: [...new Set(ids)].filter(id => /^[a-f0-9]{32}$/.test(id)).slice(0, 256), deliveryId: `mcp:${session}:${++sequence}` }); return value; };
    const onEmitted: MemoryMcp["onEmitted"] = (_tool, _requestId, value) => {
      if (!value || typeof value !== "object") return;
      const receipt = emitted.get(value); emitted.delete(value); if (!receipt?.ids.length) return;
      const { ids, deliveryId } = receipt;
      const finish = observeMcpPhase(base, peaks, "on-emitted");
      // #893: usage is recorded after the answer and never waits on a lock; a lost record is acceptable.
      let usage: CandidateStore;
      // The session guard runs first: a host that withdrew access gets no schema, prune or receipt.
      try { guard(); usage = candidates(0); } catch { finish(); return; }
      try { for (const entryId of ids) recordMemoryUse(usage, { project, entryId, deliveryId, session }, { rendered: 1 }, { allowed: permitted, assertCurrent: guard }); }
      finally { finish(); }
    };
    const staleRoot = repoRoot ?? cwd, rootConfirmed = repoRoot !== undefined || project.startsWith("local:") && resolveAlias(base, memoryProjectKey(cwd)) === project;
    const stale = () => { policyRevisionForCall(); return createRecallStalenessProbe({ cwd: staleRoot, rootConfirmed, policy: currentPolicy }); };
    const decorate = (view: View, probe: ReturnType<typeof stale>) => {
      const reason = probe.reason(view);
      return { ...view, ...(topicOf(view) === null ? {} : { topic: topicOf(view)! }), ...(reason ? { stale: true, staleReason: reason } : {}) };
    };
    const screen = async <T>(rows: T[]): Promise<T[]> => {
      if (rows.length > MCP_SCAN_LIMIT) unavailable();
      const publicRows: T[] = []; for (const row of rows) { guard(); if (await currentPolicy().screen(row)) publicRows.push(row); guard(); } return publicRows;
    };
    const curated = async (superseded = false) => {
      guard();
      const activeStore = readStore();
      if (!activeStore) return [];
      // list() includes shared rows: remove other projects before screening or selection.
      const rows = activeStore.list({ project, includeSuperseded: superseded, limit: MCP_SCAN_LIMIT + 1 });
      if (rows.length > MCP_SCAN_LIMIT) unavailable();
      return screen(rows.filter(row => row.project === project && recallViewIsLive(row, readNow())));
    };
    const permittedRows = async function* <T>(read: (window: ReadWindow) => { rows: T[]; next?: ReadRef; engine?: "fts5" | "substring" },
      options: Omit<ReadWindow, "project" | "limit" | "after">, matches: (row: T, engine?: "fts5" | "substring") => boolean = () => true): AsyncGenerator<T> {
      let after: ReadWindow["after"];
      for (;;) {
        guard();
        const page = read({ ...options, project, limit: READ_PAGE, after });
        for (const row of page.rows) {
          const allowed = await currentPolicy().screen(row); guard();
          if (allowed && matches(row, page.engine)) yield row;
        }
        guard();
        if (!page.next) break;
        after = { position: page.next.position, id: page.next.id };
      }
    };
    const readPermitted = async <T>(read: (window: ReadWindow) => { rows: T[]; next?: ReadRef; engine?: "fts5" | "substring" },
      options: Omit<ReadWindow, "project" | "limit" | "after">, cap: number, matches: (row: T, engine?: "fts5" | "substring") => boolean = () => true): Promise<T[]> => {
      const result: T[] = [];
      for await (const row of permittedRows(read, options, matches)) { result.push(row); if (result.length === cap) break; }
      return result;
    };
    const timelineAnchor = async (id: string, activeStore?: MemoryStore): Promise<{ at: string; ref: string; captureId?: string; memoryId?: string } | undefined> => {
      if (/^capture:[1-9][0-9]*$/.test(id)) {
        const row = (await readPermitted(capturePage, { id: id.slice(8) }, 1))[0];
        return row && { at: row.at, ref: id, captureId: id.slice(8) };
      }
      if (!activeStore) return undefined;
      const rows = await readPermitted(window => activeStore.readPage(window), { prefix: id.replace(/^mem:/, "") }, 2, view => recallViewIsLive(view, activeStore.readNow()));
      const row = rows.length === 1 ? rows[0] : undefined;
      return row && { at: row.at, ref: row.id, memoryId: row.id };
    };
    const correctionTarget = (id: string): View => {
      guard();
      const current = requireStore().get(id, project);
      // Proposal visibility matches MCP reads; shared rows from another project are not evidence here.
      if (!current || current.id !== id || current.supersededBy || current.project !== project) return unavailable();
      return current;
    };
    /**
     * #580: live notes of the bound project that carry the exact topic node and pass the current policy. Shared rows of other
     * projects and refused rows are invisible, matching correctionTarget. ponytail: a full project list per topic proposal;
     * an indexed `about` lookup is the upgrade if proposals reach the read budget.
     */
    const topicCandidates = (topic: string) => {
      const activeStore = readStore(); if (!activeStore) return [];
      const node = topicNode(topic), now = readNow();
      return activeStore.list({ project, limit: Number.MAX_SAFE_INTEGER }).filter(view => view.project === project && !view.supersededBy && recallViewIsLive(view, now) && view.about.includes(node));
    };
    const topicMatches = async (topic: string): Promise<View[]> => {
      guard(); const rows = topicCandidates(topic), allowed: View[] = [];
      for (const view of rows) { if (await currentPolicy().screen(view)) allowed.push(view); guard(); }
      return allowed;
    };
    const topicMatchesNow = (topic: string) => { const policy = currentPolicy(); return topicCandidates(topic).filter(view => policy.screenStandalone(view)).map(view => view.id).sort().join(","); };
    const propose = async (input: CandidateInput, target?: View, includeOverlaps = false, current: () => void = () => {}): Promise<{ id: string; overlaps?: string[] }> => {
      if (input.kind === "correction" && acceptedCorrectionText(input).length > 4000) return unavailable();
      const revision = target && candidateTargetRevision(target);
      const currentPolicy = () => createStandalonePolicy(configuredPolicyOptions(base, cwd, options.policy));
      const check = () => { guard(); if (target && candidateTargetRevision(correctionTarget(target.id)) !== revision) unavailable(); current(); };
      let supplied: ReturnType<NonNullable<MemoryMcpOptions["origin"]>>;
      try { supplied = options.origin?.(); } catch { supplied = undefined; }
      // Ids only and bounded (validOrigin, secret screen included); an invalid host value records no origin rather than refusing.
      let origin: CandidateOrigin | undefined;
      try { origin = validOrigin(supplied ? { ...supplied, at: new Date(readNow()).toISOString() } : undefined); } catch { origin = undefined; }
      // AC3: the origin is screened with the proposal by the full host policy, then by the final synchronous snapshot that fences the append.
      // A declined origin is dropped and the proposal alone is screened again on both paths, so the proposal still stands.
      const completeOf = (withOrigin: boolean) => ({ ...(target ? { ...input, targetView: target } : input), ...(withOrigin && origin ? { origin } : {}) });
      check();
      if (origin && !await currentPolicy().screen(completeOf(true))) origin = undefined;
      if (!await currentPolicy().screen(completeOf(false))) unavailable();
      check();
      const overlapStore = includeOverlaps ? readStore() : undefined;
      const overlaps = overlapStore ? (await candidateOverlaps(candidates().get(candidateInputId(input), project) ?? { status: "pending", input }, overlapStore,
        { project, policy: currentPolicy, policyVersion: policyRevisionForCall, assertCurrent: check })).map(row => row.id) : undefined;
      // Config can tighten while the host screen awaits. Its synchronous check fences the final append, origin included.
      if (!currentPolicy().screenStandalone(completeOf(false))) unavailable();
      if (origin && !currentPolicy().screenStandalone(completeOf(true))) origin = undefined;
      check();
      return { id: candidates().put(input, "public", origin), ...(overlaps === undefined ? {} : { overlaps }) };
    };
    const tools: McpHandlers = {
      async amem_evidence(args) {
        bound(args, ["question", "limit", "maxBytes"]); guard();
        const question = textOf(args, "question")!, setting = machineSettings(base), weights = rankingWeights(setting), cap = args.limit ?? setting("evidence.default_limit", EVIDENCE_DEFAULT_LIMIT), maxBytes = args.maxBytes ?? setting("evidence.default_bytes", EVIDENCE_DEFAULT_BYTES);
        if (question.length > 1000 || !Number.isSafeInteger(cap) || Number(cap) < 1 || Number(cap) > 20 || !Number.isSafeInteger(maxBytes) || Number(maxBytes) < 256 || Number(maxBytes) > 8192) unavailable();
        if (!await currentPolicy().screen({ question })) unavailable(); guard();
        const index = new SearchIndex(":memory:");
        try {
          const words = question.toLowerCase().split(/\s+/).filter(Boolean);
          const activeStore = readStore();
          const now = activeStore?.readNow() ?? Date.now();
          const notes = activeStore ? await readPermitted(window => activeStore.readPage({ ...window, ...(index.available ? { query: question } : {}) }), {}, SEARCH_CANDIDATES,
            view => view.project === project && recallViewIsLive(view, now) && view.peer !== "amem-model" && !view.text.startsWith("Model answer:")
              && (index.available || words.every(word => `${view.title ?? ""}\n${view.text}\n${view.about.join(" ")}`.toLowerCase().includes(word)))) : [];
          if (index.available) {
            index.resync(() => notes.map(view => ({ id: view.id, at: view.at, project, tier: view.tier, scope: view.scope, body: `${view.title ?? ""}\n${view.text}\n${view.about.join(" ")}` })));
            if (index.needsResync(notes.length)) unavailable();
          }
          const ranks = new Map((index.available ? index.query(question, SEARCH_CANDIDATES, project) : []).map(row => [row.ref, row.rank]));
          const ranked = notes.flatMap(view => {
            const rank = ranks.get(view.id); if (index.available && rank === undefined) return [];
            const score = -(rank ?? -1) * (view.tier === "long" ? weights.tierLong : weights.tierDefault) / (1 + Math.max(0, now - Date.parse(view.at)) / (weights.monthDays * 86400_000));
            return [{ view, score }];
          }).sort((a, b) => b.score - a.score || a.view.id.localeCompare(b.view.id)).map(row => row.view);
          const result = packEvidence(ranked, { project, question, limit: Math.min(Number(cap), setting("recall.max_limit", RECALL_MAX_LIMIT)), maxBytes: Number(maxBytes), now: readNow });
          if (notes.length === SEARCH_CANDIDATES) result.bundle.truncated = true;
          guard(); return observed(result.bundle, result.ids);
        } finally { index.close(); }
      },
      async amem_search(args) {
        bound(args, ["query", "limit", "since", "includeCapture", "explain", "ungrouped", "exactVersion"]); const query = textOf(args, "query")!, setting = machineSettings(base), limit = limitOf(args, setting), since = sinceOf(args);
        if (args.exactVersion !== undefined && typeof args.exactVersion !== "boolean") unavailable();
        if (args.includeCapture !== undefined && typeof args.includeCapture !== "boolean") unavailable();
        if (args.ungrouped !== undefined && typeof args.ungrouped !== "boolean") unavailable();
        if (args.explain !== undefined && typeof args.explain !== "boolean") unavailable();
        if (!await currentPolicy().screen({ query })) unavailable();
        // ponytail: scan all matches into private disposable disk state, keeping one body page in JS.
        // Work scales with matches; a policy-bound cache is the upgrade if this reaches the unchanged watchdog.
        const index = new ScreenedSearchIndex<SearchValue>(rankingWeights(setting), args.exactVersion ? query : undefined);
        const releaseIndex = () => index.close(); closers.push(releaseIndex);
        try {
          const words = query.toLowerCase().split(/\s+/).filter(Boolean), activeStore = readStore(true);
          const captureState: CaptureSearchWindow & { engine?: "fts5" | "substring" } = {};
          let batch: { body: string; ref: string; tier: string; at: string; value: SearchValue; expiresAt?: string | null; event?: string; session?: string }[] = [];
          const append = (value: SearchValue) => {
            const row = value.source === "capture" ? value.capture : value.view;
            batch.push(value.source === "capture"
              ? { value, ref: `capture:${value.capture.id}`, at: row.at, tier: "capture", body: `${value.capture.excerpt}\n${value.capture.paths.join(" ")}\n${value.capture.event}`,
                event: value.capture.event, ...(typeof value.capture.session === "string" && /^[a-f0-9]{16}$/.test(value.capture.session) ? { session: value.capture.session } : {}) }
              : { value, ref: value.source === "repo" ? `repo:${value.view.id}` : value.view.id, at: row.at, tier: value.source === "repo" ? "long" : value.view.tier, body: `${value.view.title ?? ""}\n${value.view.text}\n${value.view.about.join(" ")}`, expiresAt: value.source === "curated" ? value.view.expiresAt : null });
            if (batch.length === READ_PAGE) { index.append(batch); batch = []; }
          };
          if (args.includeCapture !== false) {
            for await (const row of permittedRows(window => {
              const page = requestCapture()?.readPage({ ...window, query, ...(captureState.engine === "substring" ? { match: "substring" as const } : {}) }, captureState) ?? { rows: [] };
              captureState.engine ??= page.engine; return page;
            }, { since, order: "id" }, (row, engine) => index.available && engine === "fts5" || words.every(word => `${row.excerpt}\n${row.paths.join(" ")}\n${row.event}`.toLowerCase().includes(word)))) {
              append({ source: "capture", evidence: false, capture: row });
            }
          }
          const useFts = index.available && captureState.engine !== "substring";
          const lifecycle = calls.getStore()!.lifecycle!;
          if (activeStore) for await (const view of permittedRows(window => lifecycle.run(() => activeStore.readPage({ ...window, ...(useFts ? { query } : {}) })), { since, order: "id" },
            view => recallViewIsLive(view, activeStore.readNow()) && (useFts || words.every(word => `${view.title ?? ""}\n${view.text}\n${view.about.join(" ")}`.toLowerCase().includes(word))))) append({ source: "curated", evidence: true, view });
          const repoNotes = (await repoRows()).filter(view => (!since || Date.parse(view.at) >= Date.parse(since)) && (useFts || words.every(word => `${view.title ?? ""}\n${view.text}\n${view.about.join(" ")}`.toLowerCase().includes(word))));
          for (const view of repoNotes) append({ source: "repo", evidence: false, view });
          if (batch.length) index.append(batch);
          index.finish();
          const now = activeStore?.readNow() ?? Date.now(), ranked = index.best(query, args.ungrouped === true ? limit : limit * TASK_GROUP_WINDOW, now, useFts, args.explain === true);
          // #423: fold curated hits of one task into the best one. ponytail: the fold count covers the ranked window
          // (limit x TASK_GROUP_WINDOW), not the whole match set; page `best` if a task folds more than that.
          const baseline = args.ungrouped === true ? ranked : groupByTask(ranked, hit => hit.value.source === "curated" ? hit.value.view : undefined).slice(0, limit)
            .map(({ item, folded }) => folded ? { ...item, value: { ...item.value, folded } } : item);
          const captureSlots = baseline.filter(hit => hit.value.source === "capture").length;
          const weightedCapture = captureSlots ? index.bestCaptureGroups(query, captureSlots, now, useFts, args.explain === true) : [];
          let captureIndex = 0;
          // Keep every baseline noncapture slot and position. Only its capture slots receive weighted,
          // one-per-session rows from the separately screened TEMP corpus; exhausted slots are omitted.
          const filled = baseline.flatMap(hit => {
            if (hit.value.source !== "capture") return [hit];
            const replacement = weightedCapture[captureIndex++]; return replacement ? [replacement] : [];
          });
          // A duplicate session can leave a fallback capture in a literal slot. Keep all exact hits ahead of it.
          if (args.exactVersion) filled.sort((a, b) => Number(!!b.exact) - Number(!!a.exact));
          const selected = filled.map(({ value, score, scoreDetails }) => {
            const hit = { ...value, score };
            return scoreDetails ? { ...hit, scoreDetails: { source: value.source, ...scoreDetails } } : hit;
          });
          const probe = stale(), rankedResult = { ...curatedNotice, engine: useFts ? "fts5" : "substring", hits: selected.map(hit => hit.source === "curated" && "view" in hit && hit.view ? { ...hit, view: decorate(hit.view as View, probe) } : hit) };
          const result = options.boundSearchResults ? boundedSearchResult(rankedResult) : rankedResult;
          guard(); return observed(result, result.hits.flatMap(hit => hit.source === "curated" && "view" in hit && hit.view ? [hit.view.id] : []), result.hits.map(hit => "view" in hit ? hit.view : hit.capture));
        } finally { const position = closers.indexOf(releaseIndex); if (position >= 0) closers.splice(position, 1); releaseIndex(); }
      },
      async amem_show(args) {
        bound(args, ["id"]); guard(); const id = textOf(args, "id")!;
        if (/^repo:[a-f0-9]{32}$/.test(id)) { const row = (await repoRows()).find(view => `repo:${view.id}` === id); guard(); return row ? { source: "repo", evidence: false, view: row } : null; }
        if (/^capture:[1-9][0-9]*$/.test(id)) {
          const row = (await readPermitted(capturePage, { id: id.slice(8) }, 1))[0];
          guard(); return row ? { source: "capture", evidence: false, capture: row } : null;
        }
        const activeStore = readStore();
        if (!activeStore) { guard(); return null; }
        const rows = await readPermitted(window => activeStore.readPage(window), { prefix: id.replace(/^mem:/, "") }, 2);
        const view = rows.length === 1 && recallViewIsLive(rows[0]!, activeStore.readNow()) ? rows[0]! : undefined;
        guard(); return view ? observed(decorate(view, stale()), [view.id], [view]) : null;
      },
      async amem_timeline(args) {
        bound(args, ["id", "since", "limit", "expand"]);
        const id = textOf(args, "id", true), since = sinceOf(args), limit = limitOf(args, machineSettings(base));
        if (args.expand !== undefined && typeof args.expand !== "boolean") unavailable();
        guard();
        const activeStore = readStore(true);
        const focus = id ? await timelineAnchor(id, activeStore) : undefined, anchor = focus?.at;
        if (id && !anchor) { guard(); return placementRefusal ? { ...curatedNotice, entries: [] } : []; }
        const rows = activeStore ? await readPermitted(window => activeStore.readPage(window), { since, anchor, anchorId: focus?.memoryId }, limit, view => recallViewIsLive(view, activeStore.readNow())) : [];
        const recalls = await readPermitted(capturePage, { since, anchor, anchorId: focus?.captureId }, limit);
        const repoNotes = placementRefusal ? (await repoRows()).filter(row => !since || Date.parse(row.at) >= Date.parse(since)) : [];
        const entries: TimelineEntry[] = [...rows.map(row => ({ at: row.at, ref: row.id, value: row as unknown, memoryId: row.id })),
          ...recalls.map(row => ({ at: row.at, ref: `capture:${row.id}`, value: { source: "capture", evidence: false, capture: row } as unknown, capture: row })),
          ...repoNotes.map(row => ({ at: row.at, ref: `repo:${row.id}`, value: { source: "repo", evidence: false, view: row } }))];
        // Pin only the row that survived the neighborhood read's since, lifecycle and policy filters.
        const now = activeStore?.readNow() ?? Date.now();
        const currentEntries = entries.filter(row => !row.memoryId || recallViewIsLive(row.value as View, now));
        const requested = focus && currentEntries.find(row => row.ref === focus.ref);
        if (requested) requested.pinned = true;
        const distance = (at: string): number => anchor ? Math.abs(Date.parse(at) - Date.parse(anchor)) : -Date.parse(at);
        const pinnedFirst = (a: TimelineEntry, b: TimelineEntry) => Number(!!b.pinned) - Number(!!a.pinned);
        const order = (a: TimelineEntry, b: TimelineEntry): number => pinnedFirst(a, b) || (distance(a.key ?? a.at) - distance(b.key ?? b.at)) || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0);
        let selected: TimelineEntry[];
        if (args.expand === true) selected = currentEntries.sort(order).slice(0, limit); // #544: today's raw algorithm and shapes.
        else {
          // #544: collapse only reduces entries and never reads again, so a collapsed result may hold fewer than `limit`.
          const collapsed = collapseToolRuns(currentEntries, distance);
          selected = collapsed.sort((a, b) => pinnedFirst(a, b) || Number(!!b.memoryId) - Number(!!a.memoryId) || order(a, b)).slice(0, limit).sort(order);
        }
        const probe = stale();
        const values = selected.map(row => row.memoryId ? decorate(row.value as View, probe) : row.value);
        guard(); return observed(placementRefusal ? { ...curatedNotice, entries: values } : values, selected.flatMap(row => row.memoryId ? [row.memoryId] : []), selected.map(row => row.value));
      },
      async amem_brief(args) {
        bound(args, ["intent", "paths", "symbols", "maxBytes"]); guard();
        const values = (key: string): string[] => { const value = args[key]; if (value === undefined) return []; if (!Array.isArray(value) || value.length > 150 || value.some(item => typeof item !== "string" || item.length > 512 || item.includes("\0"))) return unavailable(); return value as string[]; };
        const intent = textOf(args, "intent")!, paths = values("paths"), symbols = values("symbols"), setting = machineSettings(base), maxBytes = args.maxBytes ?? setting("brief.intent_bytes", INTENT_BRIEF_BYTES);
        if (intent.length > 1000 || !Number.isSafeInteger(maxBytes) || Number(maxBytes) < 1 || Number(maxBytes) > 8192) return unavailable();
        const activeStore = readStore();
        if (!activeStore) return observed({ brief: "", bytes: 0, truncated: false, state: "known" }, []);
        const result = await buildIntentBrief(createIntentBriefSource(activeStore, project),
          { project, cwd: staleRoot, repo: project, intent, paths, symbols, maxBytes: Number(maxBytes), policy: currentPolicy, policyVersion: policyRevisionForCall, allowed: permitted, assertCurrent: guard, now: readNow, stale: stale() });
        guard();
        return observed({ brief: result.text, bytes: result.bytes, truncated: result.truncated, state: result.state }, result.items.map(view => view.id), result.items);
      },
      async amem_graph(args) {
        bound(args, ["start", "hops", "limit"]); const start = textOf(args, "start")!, cap = limitOf(args, machineSettings(base)), hops = args.hops ?? 1;
        if (hops !== 1 && hops !== 2) unavailable();
        const rows = (await curated()).filter(row => recallViewIsLive(row, readNow())); const result = screenedGraph(rows, start, Number(hops), cap); guard(); return observed(result, result.nodes.filter(node => node.id.startsWith("mem:")).map(node => node.id.slice(4)), rows.filter(row => result.nodes.some(node => node.id === `mem:${row.id}`)));
      },
      async amem_work_state_read(args) {
        bound(args, ["list", "includeClosed"]); guard();
        if (args.includeClosed !== undefined && typeof args.includeClosed !== "boolean") unavailable();
        // Reduce complete views before policy: individually public appends can compose into private state.
        const result = await work.read(textOf(args, "list", true), true);
        const permitted: typeof result = [];
        for (const view of result) if (await screenPolicy().screen(view)) permitted.push(view);
        guard();
        return args.includeClosed === true ? permitted : permitted.filter(view => !view.closed).map(view => ({ ...view, items: view.items.filter(item => item.fields.status !== "done" && item.fields.status !== "dropped") }));
      },
      async amem_work_state_write(args) { bound(args, ["list", "fields"]); guard(); const result = await work.write(textOf(args, "list")!, args.fields as WorkListFields); guard(); return result; },
      async amem_remember(args) {
        const structured = ["approach", "symptom", "cause", "evidenceRefs", "retryWhen"];
        bound(args, ["text", "title", "kind", "topic", ...structured]); guard();
        const kind = args.kind ?? "finding";
        if (typeof kind !== "string" || !["decision", "finding", "contract", "fail", "preference"].includes(kind)) unavailable();
        // #580 AC4: an invalid topic names the allowed form; a topic is for plain text proposals only.
        if (args.topic !== undefined && !validTopic(args.topic)) throw new InvalidTopic(TOPIC_FORM);
        if (structured.some(key => args[key] !== undefined)) {
          if (args.topic !== undefined || kind !== "fail" || args.text !== undefined || args.title !== undefined || !Array.isArray(args.evidenceRefs) || args.evidenceRefs.length < 1 || args.evidenceRefs.length > 16) return unavailable();
          const evidenceRefs = args.evidenceRefs.map(value => typeof value === "string" && value.trim() && value.length <= 400 && !value.includes("\0") ? value : unavailable());
          return propose({ project, kind: "fail", approach: textOf(args, "approach")!, symptom: textOf(args, "symptom")!, cause: textOf(args, "cause")!, evidenceRefs, retryWhen: textOf(args, "retryWhen")! }, undefined, true);
        }
        const text = textOf(args, "text")!, title = args.title === undefined ? undefined : textOf(args, "title")!;
        const memory: CandidateInput = { project, kind: "memory", text, ...(title === undefined ? {} : { title }), noteKind: kind as "decision" | "finding" | "contract" | "fail" | "preference" };
        if (args.topic === undefined) return propose(memory, undefined, true);
        const topic = args.topic as string, matches = await topicMatches(topic), ids = matches.map(view => view.id).sort().join(",");
        // A listed match set is always complete: past the limit the proposal refuses with guidance instead of truncating.
        if (matches.length > TOPIC_MATCH_LIMIT) throw new TopicOverfull();
        // The match set is part of what the proposal says; a note gaining or losing the topic before the append refuses it.
        const unchanged = () => { if (topicMatchesNow(topic) !== ids) unavailable(); };
        if (matches.length === 1) {
          // #580 AC1: the same host-bound target and revision as amem_correct; acceptance stays with the person.
          const target = correctionTarget(matches[0]!.id);
          const input: CandidateInput = { project, kind: "correction", target: { id: target.id, revision: candidateTargetRevision(target) }, topic,
            proposedText: title === undefined ? text : `${title}\n\n${text}`, reason: `Topic ${topic}: the newer statement replaces this note.`,
            ...(["decision", "contract", "fail"].includes(kind as string) ? { noteKind: kind as "decision" | "contract" | "fail" } : {}) };
          return propose(input, target, false, unchanged);
        }
        // #580 AC3: several notes share the topic; the person picks a target or keeps them apart, nothing is superseded here.
        return propose({ ...memory, topic, ...(matches.length > 1 ? { topicMatches: matches.map(view => ({ id: view.id, revision: candidateTargetRevision(view) })) } : {}) }, undefined, true, unchanged);
      },
      async amem_correct(args) {
        bound(args, ["id", "proposedText", "reason", "kind"]); guard();
        const id = textOf(args, "id")!.replace(/^mem:/, "");
        if (!/^[a-f0-9]{32}$/.test(id) || args.kind !== undefined && (typeof args.kind !== "string" || !["decision", "contract", "fail"].includes(args.kind))) unavailable();
        const target = correctionTarget(id);
        const input: CandidateInput = { project, kind: "correction", target: { id, revision: candidateTargetRevision(target) }, proposedText: textOf(args, "proposedText")!, reason: textOf(args, "reason")!,
          ...(args.kind === undefined ? {} : { noteKind: args.kind as "decision" | "contract" | "fail" }) };
        return propose(input, target);
      },
      async amem_vault_candidates(args) { bound(args, ["limit"]); guard(); const activeStore = readStore(); if (!activeStore) return []; const result = await vaultCandidates(activeStore, { project, policy: currentPolicy(), limit: limitOf(args, machineSettings(base)) }); guard(); return result; },
      async amem_capacity(args) { bound(args, []); guard(); const report = capacityReport({ memoryDir: base }); if (!await policy.screen(report)) unavailable(); guard(); return report; },
    };
    const exposed = { ...tools };
    // #485: the process peak is monotonic, so a call can be credited with raising it only when no other read call was
    // in flight while it grew; the tracker owns that rule and the observed baseline.
    for (const name of DISPLAY_TOOLS) exposed[name] = args => withReadDeadline(async () => {
      // #485: the sample measures the served span, so the clock and the peak window open at entry, before the guard, the
      // policy snapshot and `beginRecallRead()` - whose preparation (an index refresh, a prune) the caller waits for.
      const started = performance.now();
      let window: ReturnType<typeof peaks.begin> | undefined;
      try { window = peaks.begin(); if (window.gapKB !== undefined) recordMcpGap(base, window.gapKB, window.gapMs ?? 0); } catch { /* telemetry is an observation, never a precondition */ }
      // One bounded sample per completed call: the tool name, the wall time and the process peak. Never the arguments,
      // the query text, an id or a result. It is handed off, not written: the response is queued first and the write is
      // asynchronous, so telemetry can neither fail, refuse, delay nor block a completed call on disk.
      const recorded = (): void => {
        try {
          const ended = window === undefined ? undefined : peaks.end(window);
          window = undefined;
          if (ended?.peakKB === undefined) return;
          appendMetricsLater(base, [{ at: new Date().toISOString(), kind: "search", tool: name, wallMs: performance.now() - started, rssMB: ended.peakKB / 1024, peakRaised: ended.raised, ...(ended.shared ? { shared: true } : {}) }]);
        } catch { /* a lost telemetry sample is never a failed call */ }
      };
      const lifecycle = name === "amem_search" ? createSearchLifecycle() : undefined;
      let call: NonNullable<ReturnType<typeof calls.getStore>> | undefined;
      try {
        fullGuard();
        const configured = policyOptions(), revision = policyKey(configured), snapshot = createStandalonePolicy(configured);
        const finishPrepare = observeMcpPhase(base, peaks, "recall-prepare", window);
        let sourceCurrent: (() => void) | undefined;
        const prepare = () => currentStore()?.beginRecallRead({ fenced: false });
        try { sourceCurrent = lifecycle ? lifecycle.run(prepare) : prepare(); } finally { finishPrepare(); }
        if (policyKey(policyOptions()) !== revision) return unavailable();
        call = { policy: snapshot, revision, configured, lifecycle };
        const result = await calls.run(call, async () => {
          const value = await tools[name](args);
          fullGuard(); sourceCurrent?.();
          if (policyKey(policyOptions()) !== revision) return unavailable();
          return value;
        });
        recorded();
        return result;
      } catch (error) {
        // A failed read remains separate from successful search samples and records no input or error text.
        try {
          const ended = window === undefined ? undefined : peaks.end(window); window = undefined;
          if (ended?.peakKB !== undefined && (ended.raised || ended.shared)) appendMetricsLater(base, [{ at: new Date().toISOString(), kind: "mcp-phase", tool: `failed:${name}`, wallMs: performance.now() - started, rssMB: ended.peakKB / 1024, peakRaised: ended.raised, ...(ended.shared ? { shared: true } : {}) }]);
        } catch { /* observational only */ }
        // #887: a read tool's lock becomes read_busy here; failureText gives other tools' locks their own text.
        throw readFailure(error);
      } finally { try { lifecycle?.close(); } finally { releaseCapture(call?.capture?.store); } }
    }, newReadDeadline(base));
    // #354: the work read runs the same per-call context as the read tools, so its per-row guard() takes the cheap
    // path instead of verifying the whole placement once per row. It is not one of the #485 sampled read tools, so it
    // takes neither the metrics sample nor the recall-source preparation; the checks around the call are the read
    // wrapper's: one full guard at entry, one after, and a policy revision that moved during the call refuses.
    exposed.amem_work_state_read = async args => {
      fullGuard();
      const configured = policyOptions(), revision = policyKey(configured), snapshot = createStandalonePolicy(configured);
      if (policyKey(policyOptions()) !== revision) return unavailable();
      return calls.run({ policy: snapshot, revision, configured }, async () => {
        const value = await tools.amem_work_state_read(args);
        fullGuard();
        if (policyKey(policyOptions()) !== revision) return unavailable();
        return value;
      });
    };
    for (const name of ["amem_work_state_read", "amem_work_state_write", "amem_remember", "amem_correct", "amem_capacity"] as const) {
      const call = exposed[name];
      exposed[name] = async args => {
        const finish = observeMcpPhase(base, peaks, name);
        // #887: any lock met by these tools, a RecallBusyError from a proposal's overlap read included, is this call's busy.
        try { return await call(args); } catch (error) { if (readContention(error)) throw new McpCallBusyError(); if (error instanceof AliasLogError && WRITE_TOOLS.has(name)) throw new AliasLogError(error.code, true); throw error; } finally { finish(); }
      };
    }
    return { tools: exposed, close, onEmitted };
  // #887: construction only opens stores to read them; a lock here stored nothing and is read_busy.
  } catch (error) { close(); throw readFailure(error); }
}

/** Build only from screened project rows; even an absent starting node does not leak its label. */
function screenedGraph(rows: View[], start: string, hops: number, cap: number): Graph {
  const nodes = new Map<string, Graph["nodes"][number]>(), edges: Graph["edges"] = [];
  const views = new Map(rows.map(row => [`mem:${row.id}`, row]));
  for (const [id, row] of views) {
    nodes.set(id, { id, type: "memory", label: (row.title ?? row.text).slice(0, 60), kind: row.kind, tier: row.tier });
    for (const [other, rel] of [...row.about.map(node => [node, row.kind === "fail" ? "rules_out" : "about"] as const), [`peer:${row.peer}`, "by"], [`machine:${row.machine}`, "by"], [`project:${row.project}`, "in"]]) {
      nodes.set(other!, { id: other!, type: other!.split(":")[0]!, label: other!.slice(other!.indexOf(":") + 1) }); edges.push({ from: id, to: other!, rel: rel! });
    }
    for (const old of row.supersedes) if (views.has(`mem:${old}`)) edges.push({ from: id, to: `mem:${old}`, rel: "supersedes" });
  }
  if (!nodes.has(start)) return { nodes: [], edges: [] };
  const selected = new Set([start]); let frontier = [start];
  for (let hop = 0; hop < hops; hop++) { const next: string[] = []; for (const id of frontier) for (const edge of edges) { const other = edge.from === id ? edge.to : edge.to === id ? edge.from : undefined; if (other && !selected.has(other) && selected.size < cap) { selected.add(other); next.push(other); } } frontier = next; }
  return { nodes: [...selected].map(id => nodes.get(id)!), edges: edges.filter(edge => selected.has(edge.from) && selected.has(edge.to)) };
}
