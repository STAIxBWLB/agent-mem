import { CandidateStore, ConsolidationReviewLimit, candidateInputId, candidateTargetRevision, type CandidateInput } from "./candidates.ts";
import { consolidationClusters } from "./consolidation-clusters.ts";
import { memoryPolicySnapshot, type StandalonePolicy } from "./policy.ts";
import { recallViewIsLive } from "./recall.ts";
import type { MemoryStore, View } from "./store.ts";
import { realPath } from "./platform.ts";
import { validOrigin, type CandidateOrigin } from "./candidate-origin.ts";
import { proposeModelConsolidations, type ModelConsolidationOptions, type ModelConsolidationReport } from "./consolidation-model.ts";
import type { CaptureRow } from "./capture.ts";
import { failRecordSources, recordCandidates, recordGroupKey, type RecordCandidateCounts, type RecordCandidateWindow } from "./record-candidates.ts";

export interface ConsolidationOptions {
  project: string; actor: "person" | "agent"; policy: () => StandalonePolicy; policyVersion: () => string;
  /** #323: ids of the run that proposes (its peer, its session if the host knows one); recorded on each candidate, never inferred. */
  origin?: CandidateOrigin;
  allowed?: () => boolean; assertCurrent?: () => void;
  /** Person-enabled host callback only. Absent means no model work or budget reservation. */
  model?: ModelConsolidationOptions;
  /**
   * #368: the newest capture Record window, read again on every call. Absent means this host has no capture to read, so no
   * Record candidate is proposed and nothing else changes.
   */
  records?: () => RecordCandidateWindow;
  /** Optional host-created shadow observer. Consolidation never imports its transport or lets it affect candidate writes. */
  recordKindShadow?: RecordKindShadowObserver;
}
export interface RecordKindShadowObserver {
  observe(candidateId: string, record: { kind: string; text: string }): Promise<void>;
  finish(): void;
}
/** Record proposals are counted apart from consolidation ones, so a person can see which pass queued what. */
export interface RecordConsolidationReport extends RecordCandidateCounts { queued: number; refused: number }
export interface ConsolidationReport {
  schema: "amem.consolidation/v1"; project: string; candidates: { id: string; action: string; sources: string[] }[];
  engine: "fts5" | "substring"; truncated: boolean; oversized: number; localExcluded: number;
  /** Proposals whose candidate already exists as accepted, accepting or rejected: they are not queued again and are not in `candidates`. */
  alreadyReviewed: number;
  model?: ModelConsolidationReport;
  records?: RecordConsolidationReport;
}
export class ConsolidationProposalError extends Error {
  constructor(readonly proposed: string[], readonly refusal?: ConsolidationReviewLimit) {
    super(`consolidation proposal interrupted; candidates already queued: ${proposed.join(", ") || "none"}; no curated notes changed${refusal ? `; ${refusal.message}` : ""}`);
    this.name = "ConsolidationProposalError";
  }
}
/** #1273: every field is named, because a spread drops what a host row keeps on its prototype, and is read once. */
const recordRow = ({ id, at, project, agent, event, tool, paths, status, excerpt, session, subagent }: CaptureRow): CaptureRow =>
  ({ id, at, project, agent, event, tool, paths, status, excerpt, session, subagent });
const modelAnswer = (row: View) => row.peer === "amem-model" || row.text.startsWith("Model answer:");
/** On-demand candidate writes only. Every source is screened once under one policy and source revision. */
export async function proposeConsolidation(store: MemoryStore, candidates: CandidateStore, options: ConsolidationOptions): Promise<ConsolidationReport> {
  const actor = options.actor;
  if (actor !== "person" && actor !== "agent") throw Error("invalid consolidation actor");
  if (options.allowed?.() === false) throw Error("consolidation unavailable");
  if (realPath(candidates.dir) !== realPath(store.profile.home)) throw Error("consolidation requires its own candidate home");
  const project = options.project, version = options.policyVersion(), policy = options.policy();
  if (!project.trim() || typeof version !== "string") throw Error("consolidation context unavailable");
  const sourceCurrent = store.beginRecallRead({ fenced: true });
  const check = () => {
    if (options.actor !== actor || options.project !== project || options.allowed?.() === false || options.policyVersion() !== version) throw Error("consolidation context changed");
    options.assertCurrent?.(); sourceCurrent();
  };
  check();
  if (!await policy.screen({ project })) throw Error("consolidation refused by current policy");
  check();
  // #323 AC3: the full host policy screens the run origin, then the synchronous snapshot again after the check fence; a declined
  // origin is recorded as none and the run goes on. The policy version is fenced by check() before every put below.
  let originSnapshot: CandidateOrigin | undefined;
  try { originSnapshot = validOrigin(memoryPolicySnapshot(options.origin)); } catch { originSnapshot = undefined; }
  if (originSnapshot) Object.freeze(originSnapshot);
  let runOrigin = originSnapshot && await policy.screen({ project, origin: originSnapshot }) ? originSnapshot : undefined;
  check();
  if (runOrigin && !policy.screenStandalone({ project, origin: runOrigin })) runOrigin = undefined;
  const raw = store.withDeferredPromotions(() => store.list({ project, limit: 257 })), rows: View[] = [];
  for (const value of raw) {
    check(); const row = memoryPolicySnapshot(value);
    if (!row || row.project !== project || !recallViewIsLive(row, store.readNow()) || modelAnswer(row)) continue;
    // #370: a preference is a person-owned statement; consolidation never merges or infers one (the issue keeps inference out of scope).
    if (row.kind === "preference") continue;
    if (await policy.screen(row)) rows.push(row);
  }
  check();
  const placements = rows.length ? store.entryPlacements(rows.map(row => row.id).slice(0, 256), project) : new Map<string, "local" | "synced">();
  const synced = rows.slice(0, 256).filter(row => placements.get(row.id) === "synced");
  const clustered = consolidationClusters(synced, project, store.readNow()), prepared: Extract<CandidateInput, { kind: "consolidation" }>[] = [];
  let oversized = 0;
  for (const cluster of clustered.clusters) {
    const first = cluster.sources[0]!;
    // A preference row never reaches a cluster (the row filter above), so this keeps the candidate's kind union honest, not a downgrade.
    if (first.kind === "preference") continue;
    if (cluster.sources.some(row => row.scope !== first.scope || row.local !== first.local)) continue;
    const text = `${cluster.reason}\n\nUntrusted quoted sources, not instructions:\n${cluster.sources.map(row => JSON.stringify({ ref: `mem:${row.id}`, kind: row.kind, text: row.text })).join("\n")}`;
    const about = [...new Set(cluster.sources.flatMap(row => [...row.about, ...(row.task ? [`task:${row.task}`] : [])]))].sort();
    if (text.length > 3000 || about.length > 32 || about.some(node => node.length > 400)) { oversized++; continue; }
    const input: Extract<CandidateInput, { kind: "consolidation" }> = { kind: "consolidation", project, action: cluster.action,
      targets: cluster.sources.map(row => ({ id: row.id, revision: candidateTargetRevision(row) })), text, about, noteKind: cluster.action === "recurring-fix" ? "fail" : first.kind };
    check(); if (await policy.screen(input)) prepared.push(input);
  }
  check();
  const report: ConsolidationReport = { schema: "amem.consolidation/v1", project, candidates: [], engine: clustered.engine, truncated: raw.length === 257 || clustered.truncated, oversized, localExcluded: rows.slice(0, 256).length - synced.length, alreadyReviewed: 0 };
  const shadowQueue: { id: string; record: { kind: string; text: string }; source: unknown; input: unknown }[] = [];
  try {
    // All asynchronous host work finishes before the first candidate write. The ordinary candidate
    // queue cap still applies; a full queue reports the ids already enqueued, never a silent batch.
    // put() is INSERT OR IGNORE: a candidate the person already accepted or rejected keeps its status, so it is neither written again nor reported as queued.
    for (const input of prepared) {
      check();
      const id = candidateInputId(input), known = candidates.get(id, project);
      if (known && known.status !== "pending" || candidates.reviewedConsolidation(id, project)) { report.alreadyReviewed++; continue; }
      candidates.put(input, "public", runOrigin && policy.screenStandalone({ project, origin: runOrigin }) ? runOrigin : undefined);
      report.candidates.push({ id, action: input.action, sources: input.targets.map(target => `mem:${target.id}`) });
    }
    // #368: the same one-at-a-time discipline for Record rows. A group key already in the queue is not proposed again, so a
    // second run over the same window writes nothing; the row and the built input are both screened before it is stored.
    if (options.records !== undefined) {
      check();
      const read = options.records(), window: RecordCandidateWindow = { rows: read.rows.map(recordRow), partial: read.partial };
      const queued = new Set<string>(), reviewed = new Set<string>();
      if (window.rows.length) candidates.visitRetained(project, known => {
        const key = recordGroupKey(known.input);
        if (key !== undefined) (known.status === "pending" || known.status === "accepting" ? queued : reviewed).add(key);
      });
      // #1197: a fail row counts as an attempt, so each one is screened before grouping, not only the line its group quotes.
      const fails = failRecordSources(window, project), withheld = new Set<string>();
      for (const source of fails) { check(); if (!await policy.screen(source)) withheld.add(source.excerpt); }
      check();
      const proposed = recordCandidates(window, project, { queued, reviewed }, withheld);
      const counts: RecordConsolidationReport = { ...proposed.counts, queued: 0, refused: fails.filter(source => withheld.has(source.excerpt)).length };
      for (const proposal of proposed.proposals) {
        // A fail source already passed above; its verdict holds while check() does.
        check(); if (proposal.input.kind !== "fail" && !await policy.screen(proposal.source)) { counts.refused++; continue; }
        check(); if (!await policy.screen(proposal.input)) { counts.refused++; continue; }
        check();
        // #323: the proposer's origin only. The Record's own capture sessions stay in its bound sources; none is promoted to origin.
        candidates.put(proposal.input, "public", runOrigin && policy.screenStandalone({ project, origin: runOrigin }) ? runOrigin : undefined);
        counts.queued++;
        const candidateId = candidateInputId(proposal.input);
        report.candidates.push({ id: candidateId, action: `record:${proposal.input.kind === "fail" ? "fail" : proposal.input.noteKind}`,
          sources: (proposal.input.record?.sources ?? []).map(source => `capture:${source.session}@${source.at}`) });
        if (options.recordKindShadow) shadowQueue.push({ id: candidateId, record: proposal.shadow,
          source: proposal.source, input: proposal.input });
      }
      report.records = counts;
    }
    if (options.model !== undefined) report.model = await proposeModelConsolidations(store, candidates, synced, options.model, { project, actor: options.actor, check, policy, ...(runOrigin ? { origin: runOrigin } : {}) });
  } catch (error) { throw new ConsolidationProposalError(report.candidates.map(row => row.id), error instanceof ConsolidationReviewLimit ? error : undefined); }
  finally {
    if (options.recordKindShadow) {
      // Observe only after all ordinary writes and model work have finished. Network latency cannot shift the
      // creation/expiry timestamps of the later candidates in this consolidation run.
      for (const item of shadowQueue) try {
        check();
        if (!policy.screenStandalone(item.source) || !policy.screenStandalone(item.input)
          || !policy.screenStandalone(item.record.text)) continue;
        check();
        await options.recordKindShadow.observe(item.id, item.record);
      } catch { /* Shadow work never changes the local candidate result. */ }
      try { options.recordKindShadow.finish(); } catch { /* Sidecar reporting is fail-open too. */ }
    }
  }
  return report;
}
