import { immediate, readDeadline, remainingReadMs, withReadWait } from "./read-deadline.ts";
import { assertNoPendingPurge } from "./purge-intent.ts";
import { assertFormatFloor } from "./formats.ts";
import { Database } from "bun:sqlite";
import { boundWal, closeWal } from "./sqlite-wal.ts";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { candidateLifecycle, readSettingValues } from "./settings-file.ts";
import { hasShownColumn } from "./candidate-pending.ts";
import { oneLine } from "./note-add.ts";
import { cliAttribution } from "./cli-attribution.ts";
import { memoryHome } from "./home.ts";
import { realPath } from "./platform.ts";
import { stripPrivateDeep } from "./private-spans.ts";
import { originNodes, validOrigin, type CandidateOrigin } from "./candidate-origin.ts";
import { topicNode, validTopic } from "./topic.ts";
const hasColumn = (db: Database, name: string): boolean => (db.query("PRAGMA table_info(candidates)").all() as { name: string }[]).some(column => column.name === name);
import { MemoryStore, type GoalView, type NoteInput, type View } from "./store.ts";

export const CANDIDATE_DB_BUSY_TIMEOUT_MS = 3000;
/** First line of every note written by accepting a consolidation candidate; `consolidationClusters` reads it to avoid proposing summaries of its own summaries. */
export const ACCEPTED_CONSOLIDATION_PREFIX = "Accepted consolidation candidate: ";
export { CANDIDATE_RETENTION, COUNTER_RETENTION } from "./settings-file.ts";
// The public list bound is independent of a lower admission cap. Previously admitted rows remain reviewable.
const LIST_LIMIT = 500;
export const CONSOLIDATION_REVIEW_LIMIT = 10_000;
export class ConsolidationReviewLimit extends Error {
  readonly code = "consolidation_review_limit";
  readonly limit = CONSOLIDATION_REVIEW_LIMIT;
  constructor(readonly project: string, readonly count: number) {
    super(`consolidation review cap reached: project ${project}, count ${count}, limit ${CONSOLIDATION_REVIEW_LIMIT}; no reviewed identities evicted`);
    this.name = "ConsolidationReviewLimit";
  }
}
export const UNUSED_INJECTION_REASON = "Unused injection: frequent rendered or delivered notes have no reported citations in the review window.";
export type CandidateVerdict = "public" | "private" | "pii" | "unknown";
export interface CandidateTarget { id: string; revision: string }
/** One capture `Record` row a candidate was derived from: the session hash, its row time and the hash of the stored line. */
export interface RecordSource { session: string; at: string; textHash: string }
/**
 * #368 binds a Record-derived candidate to the capture rows it quotes, so acceptance can prove they are still present and
 * unchanged. `key` is the group it was stored under (kind plus anchors, or kind plus text when the Record carries no anchor),
 * so a later `amem consolidate` over the same sources does not queue the same lesson twice. A `fail` groups by anchors and
 * symptom, and one queued before #1197 still holds the older key: ask `recordGroupKey(input)` for a group, not this field.
 */
export interface RecordSourceBinding { key: string; anchors: string[]; sources: RecordSource[] }
export type CandidateInput = { project: string } & (
  /** #580 `topic`: routed here because exactly one live note of the project carried it; the accepted note keeps it. */
  | { kind: "correction"; target: CandidateTarget; proposedText: string; reason: string; noteKind?: "decision" | "contract" | "fail"; topic?: string }
  /** `about` is the deterministic edge set a proposer already knows (the anchors a Record names), so acceptance needs no re-extraction. */
  | { kind: "fail"; target?: CandidateTarget; approach: string; symptom: string; cause: string; evidenceRefs: string[]; retryWhen: string; about?: string[]; record?: RecordSourceBinding }
  /** #580 `topicMatches`: the live notes that shared `topic` when it was proposed (two or more); none is superseded on accept. */
  | { kind: "memory"; text: string; title?: string; noteKind?: "decision" | "finding" | "contract" | "fail" | "preference"; about?: string[]; record?: RecordSourceBinding; topic?: string; topicMatches?: CandidateTarget[] }
  | { kind: "decay"; target: CandidateTarget; reason: string }
  | { kind: "promotion"; target: CandidateTarget; goalId: string }
  | { kind: "consolidation"; action: "merge" | "supersession" | "recurring-fix"; targets: CandidateTarget[]; text: string; about: string[]; noteKind: "decision" | "finding" | "contract" | "fail" }
  | { kind: "model-answer"; marker: "model-answer"; targets: CandidateTarget[]; text: string }
);
export type CandidateStatus = "pending" | "accepting" | "accepted" | "rejected";
export interface Candidate { id: string; createdAt: string; status: CandidateStatus; input: CandidateInput; acceptedNoteId: string | null;
  /** #323: ids the proposing host supplied; absent when it supplied none. */
  origin?: CandidateOrigin;
  /** #323: false for a row written before origin was recorded (pre-0.28 writer): its origin is unknown, not absent. */
  originKnown: boolean }
export interface ConsolidationReview { status: Exclude<CandidateStatus, "pending">; acceptedNoteId: string | null }
const KINDS: readonly string[] = ["correction", "fail", "decay", "memory", "promotion", "consolidation", "model-answer"] satisfies CandidateInput["kind"][];
export interface CandidateFilter { project: string; status?: CandidateStatus | "all"; kind?: CandidateInput["kind"]; limit?: number }
export interface CounterKey { entryId: string; project: string; task?: string | null; turn?: string | null; session?: string | null; deliveryId: string }
export interface CounterValues { rendered?: number | null; delivered?: number | null; cited?: number | null }
export interface Counter extends CounterValues { id: string; key: CounterKey; createdAt: string; rendered: number | null; delivered: number | null; cited: number | null }
export interface CandidateAcceptance {
  project: string;
  /** The host binds this to CLI attribution; it is not an authentication token. */
  actor: "person" | "agent";
  verdict: CandidateVerdict;
  store: MemoryStore;
  policy: (candidate: Candidate, target: View | undefined, note: NoteInput, goal?: GoalView) => boolean;
  /** Required for multi-source consolidation; must change with the effective host policy. */
  policyVersion?: () => string;
  /**
   * #368: rechecks the capture rows a Record-derived candidate quotes, at acceptance time. Absent means the host cannot
   * prove the source, and accepting such a candidate refuses instead of writing memory from a row nobody verified.
   */
  recordSource?: (project: string, binding: RecordSourceBinding) => "present" | "changed" | "missing";
  unusedEligible?: (view: View) => boolean;
}
export interface CandidateAcceptanceResult { candidateId: string; noteId: string; alreadyAccepted: boolean }

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value);
}
const hash = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const text = (value: unknown, max = 4000): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= max && !value.includes("\0");
const entryId = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
const candidateId = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const publicOnly = (verdict: CandidateVerdict) => { if (verdict !== "public") throw new Error("candidate data refused by host privacy verdict"); };
const validActor = (actor: string) => { if (actor !== "person" && actor !== "agent") throw new Error("candidate actor must be person or agent"); };
const attributionPeer = (actor: "person" | "agent") => cliAttribution()?.peer ?? actor;
const validTarget = (value: CandidateTarget | undefined) => value !== undefined && entryId(value.id) && candidateId(value.revision);
const SOURCE_HASH = /^[a-f0-9]{64}$/, SESSION_HASH = /^[a-f0-9]{16}$/;
/** A Record binding names its own rows: session hash, exact row time and stored-line hash, keyed by the grouping identity. */
function validRecord(value: RecordSourceBinding | undefined): value is RecordSourceBinding {
  return value !== undefined && SOURCE_HASH.test(value.key) && Array.isArray(value.sources) && value.sources.length >= 1 && value.sources.length <= 8
    && value.sources.every(source => SESSION_HASH.test(source.session) && typeof source.at === "string" && !Number.isNaN(Date.parse(source.at)) && SOURCE_HASH.test(source.textHash))
    // One turn may emit two Records, so a source is identified by its text as well as its session and time.
    && new Set(value.sources.map(source => `${source.session}\n${source.at}\n${source.textHash}`)).size === value.sources.length
    && Array.isArray(value.anchors) && value.anchors.length <= 32 && value.anchors.every(anchor => text(anchor, 400));
}
/** Path and symbol edges of a Record candidate, kept to the same node bound as a consolidation proposal. */
const validAbout = (value: unknown) => value === undefined
  || Array.isArray(value) && value.length <= 32 && value.every(node => text(node, 400));
/**
 * A Record-derived fail candidate leaves approach and cause for the reviewer: the grammar records one `<symptom/cause>`
 * group and one `<fix/retry-when>` group, so the row fills the symptom and the retry condition, while the approach and a
 * cause stated separately have no source. Only a candidate carrying the binding may leave those two empty.
 */
const recordFailField = (key: "approach" | "symptom" | "cause" | "retryWhen", value: unknown, record: RecordSourceBinding | undefined) =>
  (key === "approach" || key === "cause") && record !== undefined ? (value === "" || text(value)) : text(value);
function validate(input: CandidateInput): void {
  if (!input || !text(input.project, 400)) throw new Error("invalid candidate project");
  if (input.kind === "correction") {
    if (!validTarget(input.target) || !text(input.proposedText) || !text(input.reason) || input.topic !== undefined && !validTopic(input.topic) || input.noteKind !== undefined && !["decision", "contract", "fail"].includes(input.noteKind)) throw new Error("invalid correction candidate");
  } else if (input.kind === "fail") {
    if (input.target !== undefined && !validTarget(input.target) || input.record !== undefined && !validRecord(input.record) || !validAbout(input.about)
      || !recordFailField("approach", input.approach, input.record) || !recordFailField("symptom", input.symptom, input.record)
      || !recordFailField("cause", input.cause, input.record) || !recordFailField("retryWhen", input.retryWhen, input.record)
      || !Array.isArray(input.evidenceRefs) || input.evidenceRefs.length < 1 || input.evidenceRefs.length > 16 || !input.evidenceRefs.every(x => text(x, 400))) throw new Error("invalid fail candidate");
  } else if (input.kind === "memory") {
    if (!text(input.text, 3000) || input.title !== undefined && !text(input.title, 200) || input.noteKind !== undefined && !["decision", "finding", "contract", "fail", "preference"].includes(input.noteKind)
      || input.record !== undefined && !validRecord(input.record) || !validAbout(input.about) || input.topic !== undefined && !validTopic(input.topic)
      || input.topicMatches !== undefined && (input.topic === undefined || !Array.isArray(input.topicMatches) || input.topicMatches.length < 2 || input.topicMatches.length > TOPIC_MATCH_LIMIT || !input.topicMatches.every(validTarget))) throw new Error("invalid memory candidate");
  } else if (input.kind === "promotion") {
    if (!validTarget(input.target) || !entryId(input.goalId)) throw new Error("invalid promotion candidate");
  } else if (input.kind === "consolidation") {
    if (!["merge", "supersession", "recurring-fix"].includes(input.action) || !Array.isArray(input.targets) || input.targets.length < 1 || input.targets.length > 8 || !input.targets.every(validTarget)
      || new Set(input.targets.map(target => target.id)).size !== input.targets.length || !text(input.text, 3000) || !["decision", "finding", "contract", "fail"].includes(input.noteKind)
      || !Array.isArray(input.about) || input.about.length > 32 || !input.about.every(node => text(node, 400))) throw Error("invalid consolidation candidate");
  } else if (input.kind === "model-answer") {
    if (input.marker !== "model-answer" || !text(input.text, 3000) || !input.text.startsWith("Model answer:\n") || !input.text.slice("Model answer:\n".length).trim() || !Array.isArray(input.targets) || input.targets.length < 1 || input.targets.length > 8 || !input.targets.every(validTarget)
      || new Set(input.targets.map(target => target.id)).size !== input.targets.length) throw Error("invalid model answer candidate");
  } else if (input.kind === "decay") {
    if (!validTarget(input.target) || !text(input.reason)) throw new Error("invalid decay candidate");
  } else throw new Error("invalid candidate kind");
  if (Buffer.byteLength(canonical(input), "utf8") > 16_384) throw new Error("candidate payload exceeds 16 KiB");
}

/** The same normalized identity used by put(), without a sidecar write or a capped listing. */
export function candidateInputId(rawInput: CandidateInput): string {
  const input = stripPrivateDeep(rawInput); validate(input);
  return hash({ schema: "agent-mem.candidate/v1", input });
}
/** Exact correction body shared by proposal validation and person acceptance. */
export function acceptedCorrectionText(input: Extract<CandidateInput, { kind: "correction" }>, id = candidateInputId(input)): string {
  const data = stripPrivateDeep(input);
  return `Accepted candidate: ${id}\nTarget revision: ${data.target.revision}\nTarget entry: ${data.target.id}\n\n${data.proposedText}\n\nReason: ${data.reason}`;
}
export function goalPromotionLinked(view: Pick<View, "task" | "about">, goal: Pick<GoalView, "id" | "links">): boolean {
  const tasks = new Set(goal.links.map(link => link.task));
  return !!view.task && tasks.has(view.task) || view.about.some(node => node === `goal:${goal.id}` || node.startsWith("task:") && tasks.has(node.slice(5)));
}
/** Includes current lifecycle state, so a changed promotion, supersession or demotion makes a proposal stale. */
export function candidateTargetRevision(target: View): string {
  return hash({ ...target, about: [...target.about].sort(), supersedes: [...target.supersedes].sort() });
}

function counterKey(key: CounterKey): CounterKey {
  if (!key || !entryId(key.entryId) || !text(key.project, 400) || !text(key.deliveryId, 200)) throw new Error("invalid counter key");
  for (const value of [key.task, key.turn, key.session]) if (value !== undefined && value !== null && !text(value, 400)) throw new Error("invalid counter context");
  return { entryId: key.entryId, project: key.project, task: key.task ?? null, turn: key.turn ?? null, session: key.session ?? null, deliveryId: key.deliveryId };
}

/** Explicitly opened machine-local data. Importing this module never opens a store or registers a consumer. */

/** WAL setup may refuse without waiting. Even with no allowance, try once. */
function retryLocked(deadline: number, work: () => void): void {
  for (let delay = 5;; delay = Math.min(delay * 2, 100)) {
    try { work(); return; }
    catch (error) {
      const wait = remainingReadMs(deadline, delay);
      if (!wait || !/database is locked|SQLITE_BUSY/i.test((error as Error).message)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
      if (!remainingReadMs(deadline)) throw error;
    }
  }
}

type CandidateRow = { id: string; payload: string; at: number; status: CandidateStatus; note_id: string | null; origin?: string | null };
/** #323: NULL (a pre-0.28 row, or a column an older writer never filled) is unknown; `{}` is a recorded empty origin. */
function decodeOrigin(raw: string | null | undefined): { origin?: CandidateOrigin; originKnown: boolean } {
  if (raw === null || raw === undefined) return { originKnown: false };
  let parsed: unknown; try { parsed = JSON.parse(raw); } catch { throw new Error("candidate origin unreadable; inspect or restore the candidate database before retrying"); }
  const origin = validOrigin(parsed);
  return origin ? { origin, originKnown: true } : { originKnown: true };
}
/** Canonical persisted decoding shared by the writer and its read-only inbox port. */
function decodeCandidate(row: CandidateRow, unknownKind: () => void): Candidate | undefined {
  const input = JSON.parse(row.payload) as CandidateInput;
  if (input && typeof input === "object" && !KINDS.includes(input.kind)) { unknownKind(); return undefined; }
  validate(input);
  if (hash({ schema: "agent-mem.candidate/v1", input }) !== row.id) throw new Error("candidate content hash mismatch");
  return { id: row.id, createdAt: new Date(row.at).toISOString(), status: row.status, input, acceptedNoteId: row.note_id, ...decodeOrigin(row.origin) };
}
const CANDIDATE_EXPIRED_SQL = "(status IN ('accepted', 'rejected') AND at <= ?) OR (status NOT IN ('accepted', 'rejected') AND at <= ? AND shown_at IS NOT NULL AND shown_at <= ?)";
const PROTECTED_SQL = "status IN ('pending', 'accepting') AND shown_at IS NULL";
const RETAINED_SQL = `(retention_rank <= ? OR (${PROTECTED_SQL}))`;
const CANDIDATE_PRIORITY_SQL = `CASE WHEN ${PROTECTED_SQL} THEN 2 WHEN status IN ('pending', 'accepting') THEN 1 ELSE 0 END DESC, at DESC`;
type Timing = ReturnType<typeof candidateLifecycle>;
function candidateSelection(shown: boolean, origins: boolean, timing: Timing, now: number) {
  const cutoffs = [now - timing.decidedMs, now - timing.ageMs, now - timing.graceMs] as const;
  const live = (scope: boolean) => `WITH raw AS (SELECT rowid AS candidate_rowid, id, project, kind, payload, at, status, note_id, ${shown ? "shown_at" : "NULL AS shown_at"}, ${origins ? "origin" : "NULL AS origin"} FROM candidates${scope ? " WHERE project IN (SELECT value FROM json_each(?))" : ""}),
    live AS (SELECT * FROM raw WHERE NOT (${CANDIDATE_EXPIRED_SQL})),
    retained AS (SELECT *, row_number() OVER (PARTITION BY project ORDER BY ${CANDIDATE_PRIORITY_SQL}, candidate_rowid DESC) AS retention_rank FROM live)`;
  return { cutoffs, live };
}

// Rank the full live queue first. Pending rows consume slots even when only decisions are requested.
export function retainedDecisions(db: Database, scope: string, timing: Timing, now: number) {
  const { cutoffs, live } = candidateSelection(hasShownColumn(db), false, timing, now);
  return db.query(`${live(true)} SELECT at,payload FROM retained WHERE ${RETAINED_SQL} AND status IN ('accepted','rejected') ORDER BY at,id`)
    .all(scope, ...cutoffs, timing.count) as { at: number; payload: string }[];
}

const COUNTER_RANK = "row_number() OVER (PARTITION BY project ORDER BY at DESC, rowid DESC)";
export function retainedCounters(db: Database, scope: string, timing: Timing, now: number, citedOnly: boolean): Counter[] {
  // A newer uncited delivery can evict an older citation.
  const rows = db.query(`WITH ranked AS (SELECT id,payload,at,rendered,delivered,cited, ${COUNTER_RANK} AS rank
    FROM counters WHERE project IN (SELECT value FROM json_each(?)) AND at > ?)
    SELECT * FROM ranked WHERE rank <= ? ${citedOnly ? "AND cited > 0 ORDER BY at DESC" : "ORDER BY id"}`)
    .all(scope, now - timing.counterMs, timing.counterCount) as { id: string; payload: string; at: number; rendered: number | null; delivered: number | null; cited: number | null }[];
  return rows.map(row => ({ id: row.id, key: JSON.parse(row.payload), createdAt: new Date(row.at).toISOString(), rendered: row.rendered, delivered: row.delivered, cited: row.cited }));
}

export interface PendingCandidateReader { projects(): string[]; list(projects: readonly string[]): Candidate[]; nextExpiry(): number | null }
/** Internal inbox read port. It neither creates/migrates a database nor prunes or stamps any row.
 * The port is valid only during the synchronous callback. No immutable fallback may hide current WAL frames. */
export function withPendingCandidates<T>(memoryDir: string, run: (reader: PendingCandidateReader) => T): T {
  assertFormatFloor(memoryDir, "candidates");
  const file = join(memoryDir, "candidates.db"), stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) {
    let closed = false;
    const assertOpen = () => { if (closed) throw new Error("pending candidate reader is closed"); };
    try { return run({ projects() { assertOpen(); return []; }, list(projects) {
      assertOpen(); if (!Array.isArray(projects) || projects.some(project => !text(project, 400))) throw new Error("invalid candidate project scope"); return [];
    }, nextExpiry() { assertOpen(); return null; } }); } finally { closed = true; }
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("pending candidates unavailable");
  const db = new Database(file, { readonly: true }); let closed = false;
  try {
    assertNoPendingPurge(memoryDir);
    const shown = hasShownColumn(db), origins = hasColumn(db, "origin"), now = Date.now();
    const timing = candidateLifecycle(readSettingValues(memoryDir));
    const { cutoffs, live } = candidateSelection(shown, origins, timing, now);
    const assertOpen = () => { if (closed) throw new Error("pending candidate reader is closed"); };
    return run({
      nextExpiry() {
        assertOpen(); if (!shown) return null;
        const row = db.query(`${live(false)} SELECT min(expiry) AS expiry FROM (
          SELECT max(at + ?, shown_at + ?) AS expiry FROM retained WHERE ${RETAINED_SQL} AND status = 'pending'
            AND shown_at IS NOT NULL AND kind IN (SELECT value FROM json_each(?))) WHERE expiry > ?`)
          .get(...cutoffs, timing.ageMs,
            timing.graceMs, timing.count, JSON.stringify(KINDS), now) as { expiry: number | null };
        if (row.expiry !== null && (!Number.isFinite(row.expiry) || row.expiry <= now)) throw new Error("pending candidate expiry unavailable");
        return row.expiry;
      },
      projects() {
        assertOpen();
        const rows = db.query(`${live(false)} SELECT DISTINCT project FROM retained WHERE ${RETAINED_SQL} AND status = 'pending' AND kind IN (SELECT value FROM json_each(?)) ORDER BY project`)
          .all(...cutoffs, timing.count, JSON.stringify(KINDS)) as { project: string }[];
        if (rows.some(row => !text(row.project, 400))) throw new Error("pending candidate project unavailable");
        return rows.map(row => row.project);
      },
      list(projects) {
        assertOpen();
        if (!Array.isArray(projects) || projects.some(project => !text(project, 400))) throw new Error("invalid candidate project scope");
        if (!projects.length) return [];
        const rows = db.query(`${live(true)} SELECT * FROM retained WHERE ${RETAINED_SQL} AND status = 'pending' AND kind IN (SELECT value FROM json_each(?)) ORDER BY at DESC, candidate_rowid DESC LIMIT ?`)
          .all(JSON.stringify([...new Set(projects)]), ...cutoffs, timing.count, JSON.stringify(KINDS), LIST_LIMIT) as (CandidateRow & { project: string })[];
        return rows.flatMap(row => {
          const candidate = decodeCandidate(row, () => {});
          if (candidate && candidate.input.project !== row.project) throw new Error("candidate project binding mismatch");
          return candidate ? [candidate] : [];
        });
      },
    });
  } finally { closed = true; db.close(); }
}

/** The queue holds the cap's worth of candidates nobody has seen. Named so a caller (the MCP tool) can map it. */
export class CandidateQueueFull extends Error {
  readonly code = "candidate_queue_full";
  constructor(readonly waiting: number) { super(`${waiting} unshown candidates await review; no more are accepted until the queue is reviewed. Run \`amem review\``); this.name = "CandidateQueueFull"; }
}
/** #580 AC4: an invalid `topic`; the MCP adapter shows its message, which names only the allowed form and no data. */
export class InvalidTopic extends Error {
  readonly code = "invalid_topic";
  constructor(form: string) { super(`topic must match ${form}`); this.name = "InvalidTopic"; }
}
/** #580: the most live notes one topic proposal lists; more refuse, so a listed match set is always complete. */
export const TOPIC_MATCH_LIMIT = 8;
export class TopicOverfull extends Error {
  readonly code = "topic_overfull";
  constructor() { super(`more than ${TOPIC_MATCH_LIMIT} live notes carry this topic; consolidate them with amem consolidate, or use a more specific topic`); this.name = "TopicOverfull"; }
}
export class CandidateStore {
  readonly dir: string;
  readonly path: string;
  private readonly db: Database;
  private readonly now: () => number;
  private readonly maxWaitMs: number;
  /** #27: the keys aliased to the canonical project; its candidates read, accept and reject under the canonical key. Absent in the library default. */
  private readonly reconcile?: { canonical: string; aliases: readonly string[] };
  private scope(project: string): string { return JSON.stringify(this.reconcile && project === this.reconcile.canonical ? [project, ...this.reconcile.aliases] : [project]); }
  /** `busyTimeoutMs` (#893) bounds every lock wait while opening; a caller that must not wait passes 0. Later calls keep it until `setBusyTimeout`. */
  constructor(options: { home?: string; memoryDir?: string; now?: () => number; reconcile?: { canonical: string; aliases: readonly string[] }; busyTimeoutMs?: number } = {}) {
    if (options.reconcile?.aliases.length) this.reconcile = { canonical: options.reconcile.canonical, aliases: [...options.reconcile.aliases] };
    if (options.memoryDir !== undefined && options.home !== undefined) throw new Error("choose a home or an exact memory directory");
    this.dir = options.memoryDir ?? (options.home === undefined ? memoryHome() : join(options.home, "memory"));
    assertFormatFloor(this.dir, "candidates");
    const values = readSettingValues(this.dir), timing = candidateLifecycle(values);
    this.maxWaitMs = values.get("candidates.busy_timeout_ms") ?? CANDIDATE_DB_BUSY_TIMEOUT_MS;
    const busyTimeoutMs = this.clampWait(options.busyTimeoutMs ?? this.maxWaitMs);
    // Only a caller's shorter wait bounds the whole open; the configured wait bounds each lock.
    const deadline = readDeadline() ?? (busyTimeoutMs === this.maxWaitMs ? undefined : performance.now() + busyTimeoutMs);
    this.now = options.now ?? Date.now;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 }); chmodSync(this.dir, 0o700);
    this.path = join(this.dir, "candidates.db");
    this.db = new Database(this.path, { create: true });
    try { assertNoPendingPurge(this.dir); } catch (error) { this.db.close(); throw error; }
    this.db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    // A warm read must not manufacture a revision; every extra permission bit still gets stripped.
    if ((lstatSync(this.path).mode & 0o7777) !== 0o600) chmodSync(this.path, 0o600);
    // `journal_mode = WAL` takes a lock that busy_timeout does not always wait for, so several processes opening a brand-new home at once (every `amem mcp` builds this store at
    // startup) can see "database is locked". It is retried for a bounded time: the first caller switches the mode, the others then find it already WAL.
    try {
      const run = (sql: string) => withReadWait(this.db, () => this.db.run(sql), deadline);
      retryLocked(Math.min(deadline ?? Infinity, performance.now() + Math.min(2000, busyTimeoutMs)), () => run("PRAGMA journal_mode = WAL"));
      boundWal(this.db);
      run("CREATE TABLE IF NOT EXISTS candidates (id TEXT PRIMARY KEY, project TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL, note_id TEXT)");
      // F7 / AC4: when a candidate was first shown to the person. In place and nullable: an older database gains it here, and a reader without it treats every row as unshown.
      // Several processes open this store at once (every `amem mcp` builds it at startup), so the check and the ALTER are one immediate transaction: the loser waits, then sees the column.
      if (!withReadWait(this.db, () => hasShownColumn(this.db), deadline)) immediate(this.db, () => { if (!hasShownColumn(this.db)) this.db.run("ALTER TABLE candidates ADD COLUMN shown_at INTEGER"); }, deadline);
      // #323: the origin ids, in place and nullable like shown_at. Outside the hashed payload, so ids are unchanged and an older reader never sees it.
      if (!withReadWait(this.db, () => hasColumn(this.db, "origin"), deadline)) immediate(this.db, () => { if (!hasColumn(this.db, "origin")) this.db.run("ALTER TABLE candidates ADD COLUMN origin TEXT"); }, deadline);
      run("CREATE TABLE IF NOT EXISTS consolidation_reviews (id TEXT PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, note_id TEXT)");
      run("CREATE TABLE IF NOT EXISTS counters (id TEXT PRIMARY KEY, project TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL, rendered INTEGER, delivered INTEGER, cited INTEGER)");
      this.prune(timing, deadline);
    } catch (error) { this.db.close(); throw error; }
  }
  /** A wait is an integer from 0 to the configured value, never longer. */
  private clampWait(ms: number): number { return Number.isFinite(ms) ? Math.max(0, Math.min(this.maxWaitMs, Math.floor(ms))) : this.maxWaitMs; }
  /** #893: the lock wait for the calls that follow; a lazily opened store moves between a no-wait use and a proposal. */
  setBusyTimeout(ms: number): void {
    this.db.run(`PRAGMA busy_timeout = ${this.clampWait(ms)}`);
  }
  close(): void { closeWal(this.db); this.db.close(); }
  /** Keep only identity and disposition after payload retention, never source text or target lists. */
  private retainConsolidationReviews(): void {
    const overflow = this.db.query(`SELECT project, count(*) AS n FROM consolidation_reviews GROUP BY project HAVING count(*) > ?
      UNION ALL SELECT c.project, count(*) + (SELECT count(*) FROM consolidation_reviews WHERE project = c.project) AS n FROM candidates c LEFT JOIN consolidation_reviews r ON r.id = c.id
      WHERE c.kind = 'consolidation' AND c.status IN ('accepting', 'accepted', 'rejected') AND r.id IS NULL
      GROUP BY c.project HAVING count(*) + (SELECT count(*) FROM consolidation_reviews WHERE project = c.project) > ? LIMIT 1`)
      .get(CONSOLIDATION_REVIEW_LIMIT, CONSOLIDATION_REVIEW_LIMIT) as { project: string; n: number } | null;
    if (overflow) throw new ConsolidationReviewLimit(overflow.project, overflow.n);
    this.db.run(`INSERT INTO consolidation_reviews (id, project, status, note_id)
      SELECT id, project, status, note_id FROM candidates WHERE kind = 'consolidation' AND status IN ('accepting', 'accepted', 'rejected')
      ON CONFLICT(id) DO UPDATE SET status = excluded.status, note_id = excluded.note_id
      WHERE consolidation_reviews.status IS NOT excluded.status OR consolidation_reviews.note_id IS NOT excluded.note_id`);
  }
  // MCP keeps this store open. Read once for each operation, sharing the snapshot across both prunes.
  private lifecycle(): Timing { return candidateLifecycle(readSettingValues(this.dir)); }
  private prune(timing = this.lifecycle(), deadline = readDeadline()): void {
    immediate(this.db, () => {
      const now = this.now();
      this.retainConsolidationReviews();
      // Candidates (AC4, no candidate expires unshown): by age only a decided one, or a pending one that was shown and has had its grace period, goes. By count three tiers decide who is
      // kept: unshown pending first, then shown pending, then decided, so a cap eviction takes decided rows before a shown one (which is owed its grace) and unshown rows are never evicted, even after lowering the count.
      this.db.query(`DELETE FROM candidates WHERE ${CANDIDATE_EXPIRED_SQL}`).run(now - timing.decidedMs, now - timing.ageMs, now - timing.graceMs);
      this.db.query(`DELETE FROM candidates WHERE NOT (${PROTECTED_SQL}) AND rowid IN (SELECT rowid FROM (SELECT rowid, row_number() OVER (PARTITION BY project ORDER BY ${CANDIDATE_PRIORITY_SQL}, rowid DESC) AS rank FROM candidates) WHERE rank > ?)`).run(timing.count);
      this.db.query("DELETE FROM counters WHERE at <= ?").run(now - timing.counterMs);
      this.db.query(`DELETE FROM counters WHERE rowid IN (SELECT rowid FROM (SELECT rowid, ${COUNTER_RANK} AS rank FROM counters) WHERE rank > ?)`).run(timing.counterCount);
    }, deadline);
  }
  /** #199: rows of a kind this version does not know (a newer writer's) are skipped and counted here, never thrown. */
  skippedUnknownKinds = 0;
  private decode(row: CandidateRow): Candidate | undefined {
    return decodeCandidate(row, () => { this.skippedUnknownKinds++; });
  }
  put(rawInput: CandidateInput, verdict: CandidateVerdict, rawOrigin?: CandidateOrigin, screen?: (origin: CandidateOrigin) => boolean): string {
    assertNoPendingPurge(this.dir);
    // `<private>` spans are never stored: dropped before the input is validated, hashed (so the id) or written.
    const input = stripPrivateDeep(rawInput);
    publicOnly(verdict); validate(input);
    const origin = validOrigin(rawOrigin), payload = canonical(input), id = candidateInputId(input);
    // AC3: the caller's configured privacy screen sees the origin ids before they are stored; a refused origin refuses the proposal.
    if (origin && screen && screen(origin) !== true) throw new Error("candidate origin refused by the configured privacy policy; remove the declined id or review the current policy");
    // Prune, count, insert and prune again are ONE immediate transaction: concurrent proposers (several agents) cannot all pass the count and then let the cap evict an unseen candidate.
    return this.db.transaction((): string => {
      const timing = this.lifecycle();
      this.prune(timing);
      if (input.kind === "consolidation" && this.reviewedConsolidation(id, input.project)) return id;
      // AC4: a new candidate never pushes an unshown one out. With the cap's worth waiting the person has to review first, and the refusal says so (a named error an MCP tool can map).
      const waiting = (this.db.query("SELECT COUNT(*) AS n FROM candidates WHERE project = ? AND status IN ('pending', 'accepting') AND shown_at IS NULL").get(input.project) as { n: number }).n;
      const known = this.db.query("SELECT 1 FROM candidates WHERE id = ?").get(id);
      if (!known && waiting >= timing.count) throw new CandidateQueueFull(waiting);
      if (!known && input.kind === "consolidation") {
        const allocated = this.db.query(`SELECT (SELECT count(*) FROM consolidation_reviews WHERE project = ?) +
          (SELECT count(*) FROM candidates c WHERE project = ? AND kind = 'consolidation' AND status IN ('pending', 'accepting')
            AND NOT EXISTS (SELECT 1 FROM consolidation_reviews r WHERE r.id = c.id)) AS n`).get(input.project, input.project) as { n: number };
        // ponytail: 10,000 lasting review identities per project; refuse new proposals instead of forgetting a person's decision.
        // Upgrade with an explicit person-audited receipt archive before increasing this bounded sidecar capacity.
        if (allocated.n >= CONSOLIDATION_REVIEW_LIMIT) throw new ConsolidationReviewLimit(input.project, allocated.n);
      }
      // A re-proposal of the same content keeps its first origin: the id is content-addressed, and the first proposer is the one to re-check.
      this.db.query("INSERT OR IGNORE INTO candidates (id, project, kind, payload, at, status, origin) VALUES (?, ?, ?, ?, ?, 'pending', ?)").run(id, input.project, input.kind, payload, this.now(), JSON.stringify(origin ?? {}));
      this.prune(timing);
      return id;
    }).immediate();
  }
  get(id: string, project: string): Candidate | undefined {
    assertNoPendingPurge(this.dir);
    if (!candidateId(id) || !text(project, 400)) throw new Error("invalid candidate identity");
    this.prune();
    const row = withReadWait(this.db, () => this.db.query("SELECT * FROM candidates WHERE id = ? AND project IN (SELECT value FROM json_each(?))")
      .get(id, this.scope(project))) as Parameters<CandidateStore["decode"]>[0] | null;
    return row ? this.decode(row) : undefined;
  }
  reviewedConsolidation(id: string, project: string): ConsolidationReview | undefined {
    assertNoPendingPurge(this.dir);
    if (!candidateId(id) || !text(project, 400)) throw new Error("invalid candidate identity");
    const row = this.db.query("SELECT status, note_id FROM consolidation_reviews WHERE id = ? AND project IN (SELECT value FROM json_each(?))").get(id, this.scope(project)) as { status: ConsolidationReview["status"]; note_id: string | null } | null;
    return row ? { status: row.status, acceptedNoteId: row.note_id } : undefined;
  }
  list(filter: CandidateFilter): Candidate[] {
    assertNoPendingPurge(this.dir);
    if (!text(filter.project, 400) || filter.status !== undefined && !["pending", "accepting", "accepted", "rejected", "all"].includes(filter.status) || filter.kind !== undefined && !KINDS.includes(filter.kind)) throw new Error("invalid candidate filter");
    const limit = filter.limit ?? LIST_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > LIST_LIMIT) throw new Error("candidate limit must be 1..500");
    this.prune();
    const where = ["project IN (SELECT value FROM json_each(?))"], bind: (string | number)[] = [this.scope(filter.project)];
    if (filter.status === undefined) where.push("status IN ('pending', 'accepting')"); else if (filter.status !== "all") { where.push("status = ?"); bind.push(filter.status); }
    if (filter.kind) { where.push("kind = ?"); bind.push(filter.kind); }
    // #199: unknown kinds are skipped before LIMIT, so a newer writer's rows never displace a supported candidate; they are still counted.
    this.skippedUnknownKinds += (withReadWait(this.db, () => this.db.query(`SELECT count(*) AS n FROM candidates WHERE ${where.join(" AND ")} AND kind NOT IN (SELECT value FROM json_each(?))`)
      .get(...bind, JSON.stringify(KINDS))) as { n: number }).n;
    return (withReadWait(this.db, () => this.db.query(`SELECT * FROM candidates WHERE ${where.join(" AND ")} AND kind IN (SELECT value FROM json_each(?)) ORDER BY at DESC, rowid DESC LIMIT ?`)
      .all(...bind, JSON.stringify(KINDS), limit)) as Parameters<CandidateStore["decode"]>[0][]).flatMap(row => this.decode(row) ?? []);
  }
  /**
   * #1197: visits every candidate retention keeps for the project and its aliases, in no set order. `list` stops at 500 rows
   * over all of them together, so an earlier decision can fall outside it. One row is read and decoded at a time.
   */
  visitRetained(project: string, visit: (candidate: Candidate) => void): void {
    assertNoPendingPurge(this.dir);
    if (!text(project, 400)) throw new Error("invalid candidate filter");
    this.prune();
    withReadWait(this.db, () => {
      const rows = this.db.query("SELECT * FROM candidates WHERE project IN (SELECT value FROM json_each(?))").iterate(this.scope(project));
      for (const row of rows as Iterable<Parameters<CandidateStore["decode"]>[0]>) {
        const candidate = this.decode(row);
        if (candidate) visit(candidate);
      }
    });
  }
  recordCounter(key: CounterKey, values: CounterValues, verdict: CandidateVerdict): string {
    assertNoPendingPurge(this.dir);
    publicOnly(verdict); const normalized = counterKey(key);
    for (const value of [values.rendered, values.delivered, values.cited]) if (value !== undefined && value !== null && (!Number.isSafeInteger(value) || value < 0)) throw new Error("counter values must be nonnegative integers or unknown");
    const timing = this.lifecycle();
    this.prune(timing); const id = hash({ schema: "agent-mem.counter/v1", key: normalized });
    this.db.query(`INSERT INTO counters (id, project, payload, at, rendered, delivered, cited) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET rendered = coalesce(excluded.rendered, counters.rendered), delivered = coalesce(excluded.delivered, counters.delivered), cited = coalesce(excluded.cited, counters.cited)`)
      .run(id, normalized.project, canonical(normalized), this.now(), values.rendered ?? null, values.delivered ?? null, values.cited ?? null);
    this.prune(timing); return id;
  }
  counters(project: string, entry?: string): Counter[] {
    assertNoPendingPurge(this.dir);
    if (!text(project, 400) || entry !== undefined && !entryId(entry)) throw new Error("invalid counter filter");
    this.prune();
    const rows = this.db.query("SELECT * FROM counters WHERE project IN (SELECT value FROM json_each(?)) ORDER BY at DESC, rowid DESC").all(this.scope(project)) as { id: string; payload: string; at: number; rendered: number | null; delivered: number | null; cited: number | null }[];
    return rows.map(row => ({ id: row.id, key: JSON.parse(row.payload) as CounterKey, createdAt: new Date(row.at).toISOString(), rendered: row.rendered, delivered: row.delivered, cited: row.cited })).filter(row => !entry || row.key.entryId === entry);
  }
  reject(id: string, context: { project: string; actor: "person" | "agent"; verdict: CandidateVerdict }): void {
    assertNoPendingPurge(this.dir);
    validActor(context.actor); publicOnly(context.verdict);
    this.db.transaction(() => {
      const candidate = this.get(id, context.project);
      if (!candidate) throw new Error("candidate unavailable");
      if (candidate.status === "accepted" || candidate.status === "accepting") throw new Error("candidate acceptance already started; inspect its ordinary note before any further action");
      this.db.query("UPDATE candidates SET status = 'rejected' WHERE id = ? AND project IN (SELECT value FROM json_each(?)) AND status = 'pending'").run(id, this.scope(context.project));
      if (candidate.input.kind === "consolidation") this.retainConsolidationReviews();
    }).immediate();
  }
  /**
   * Undo of a reject: the rejected candidate is pending again. Only a rejected one; an accepted one is undone by forgetting its note.
   * Retention deletes a decided candidate older than 30 days on the next open, so a caller offering undo passes the candidate it rejected as
   * `restore`: when the row is already gone it is written back as pending with its original time, after the same identity and hash checks as a read.
   */
  reopen(id: string, context: { project: string; actor: "person" | "agent"; restore?: Candidate }): void {
    assertNoPendingPurge(this.dir);
    validActor(context.actor);
    if (!candidateId(id) || !text(context.project, 400)) throw new Error("invalid candidate identity");
    this.db.transaction(() => {
      // No prune here: it would delete the very row this undoes.
      const row = this.db.query("SELECT * FROM candidates WHERE id = ? AND project IN (SELECT value FROM json_each(?))").get(id, this.scope(context.project)) as Parameters<CandidateStore["decode"]>[0] | null;
      const candidate = row ? this.decode(row) : undefined, restore = context.restore;
      if (candidate) {
        if (candidate.status !== "rejected") throw new Error("only a rejected candidate can be reopened");
        this.db.query("UPDATE candidates SET status = 'pending' WHERE id = ? AND status = 'rejected'").run(id);
      } else {
        if (!restore || restore.id !== id || !(JSON.parse(this.scope(context.project)) as string[]).includes(restore.input.project)) throw new Error("candidate unavailable");
        validate(restore.input);
        if (hash({ schema: "agent-mem.candidate/v1", input: restore.input }) !== id) throw new Error("candidate content hash mismatch");
        const at = Date.parse(restore.createdAt);
        if (!Number.isFinite(at)) throw new Error("invalid candidate time");
        this.db.query("INSERT INTO candidates (id, project, kind, payload, at, status) VALUES (?, ?, ?, ?, ?, 'pending')").run(id, restore.input.project, restore.input.kind, canonical(restore.input), at);
      }
      const input = candidate?.input ?? restore!.input;
      // The lasting review identity would make a later proposal of the same consolidation a no-op; the decision is withdrawn.
      if (input.kind === "consolidation") this.db.query("DELETE FROM consolidation_reviews WHERE id = ?").run(id);
    }).immediate();
  }
  /** Projects with candidates waiting for review, as stored (an alias key is not resolved here). */
  projects(): string[] {
    assertNoPendingPurge(this.dir);
    return (this.db.query("SELECT DISTINCT project FROM candidates WHERE status IN ('pending', 'accepting') ORDER BY project").all() as { project: string }[]).map(row => row.project);
  }
  accept(id: string, context: CandidateAcceptance): CandidateAcceptanceResult {
    assertNoPendingPurge(this.dir);
    validActor(context.actor); publicOnly(context.verdict);
    if (realPath(context.store.profile.home) !== realPath(this.dir) || typeof context.policy !== "function") throw new Error("candidate acceptance requires its memory store and a current host policy");
    return context.store.withDeferredPromotions(() => this.acceptDeferred(id, context));
  }
  private acceptDeferred(id: string, context: CandidateAcceptance): CandidateAcceptanceResult {
    const candidate = this.get(id, context.project);
    if (!candidate) throw new Error("candidate unavailable");
    if (candidate.status === "accepted") return { candidateId: id, noteId: candidate.acceptedNoteId!, alreadyAccepted: true };
    if (candidate.status !== "pending") throw new Error("candidate is rejected or acceptance was interrupted; no automatic replay");
    const data = candidate.input;
    if (data.kind === "model-answer") throw Error("model answers cannot become curated memory; use amem note add to author an independent note");
    if (data.kind === "decay") return this.acceptDecay(candidate, data, context);
    if (data.kind === "promotion") return this.acceptPromotion(candidate, data, context);
    if (data.kind === "consolidation") return this.acceptConsolidation(candidate, data, context);
    // #368: a Record-derived candidate quotes capture rows. Absent proof, or a row that moved since the queue, refuses
    // before anything is written, and the message names the one command that queues a candidate over the current rows.
    const sources = (data.kind === "memory" || data.kind === "fail") ? data.record : undefined;
    const recheckSources = () => {
      if (sources === undefined) return;
      if (typeof context.recordSource !== "function") throw new Error("record source check unavailable; this host cannot verify the capture row this candidate quotes");
      const verdict = context.recordSource(context.project, sources);
      if (verdict === "missing") throw new Error(`record source row is missing (${sources.sources.length} cited, pruned or forgotten from capture); reject this candidate, or rerun \`amem consolidate\` once the transcript has been ingested again`);
      if (verdict === "changed") throw new Error("record source row changed since this candidate was queued; rerun `amem consolidate` to queue a candidate over the current rows");
    };
    const execute = () => {
      const resolve = () => {
        const target = data.kind === "memory" ? undefined : data.target;
        if (!target) return undefined;
        const current = context.store.get(target.id, context.project);
        if (!current || current.id !== target.id || candidateTargetRevision(current) !== target.revision) throw new Error("candidate target revision is stale");
        return current;
      };
      const target = resolve();
      recheckSources();
      const body = data.kind === "memory" ? data.text : data.kind === "correction" ? `${data.proposedText}\n\nReason: ${data.reason}`
        : `Approach: ${oneLine(data.approach)}\nSymptom: ${oneLine(data.symptom)}\nCause: ${oneLine(data.cause)}\nEvidence: ${data.evidenceRefs.map(oneLine).join(", ")}\nRetry when: ${oneLine(data.retryWhen)}`;
      const note: NoteInput = { op: "note", ...(data.kind === "memory" && data.title ? { title: data.title } : {}), project: data.kind === "correction" ? target!.project : context.project,
        scope: data.kind === "correction" ? target!.scope : "project",
        ...(candidate.origin?.session === undefined ? {} : { session: candidate.origin.session }),
        // A demoted synced target is logically short, but replacing it locally would narrow its reach (X04).
        tier: data.kind === "correction" && target!.local ? "short" : "long",
        kind: data.kind === "fail" ? "fail" : data.noteKind ?? (target?.kind === "contract" || target?.kind === "fail" || target?.kind === "preference" ? target.kind : "decision"), peer: attributionPeer(context.actor), source: "person",
        // A Record candidate carries the edges its anchors name, so the accepted note stays findable by path and symbol.
        about: [...new Set([...(target?.about ?? []), ...(data.kind === "memory" || data.kind === "fail" ? data.about ?? [] : []),
          ...((data.kind === "memory" || data.kind === "correction") && data.topic !== undefined ? [topicNode(data.topic)] : []), ...originNodes(candidate.origin)])],
        text: data.kind === "correction" ? acceptedCorrectionText(data, id) : `Accepted candidate: ${id}\nTarget revision: ${(data.kind === "memory" ? undefined : data.target)?.revision ?? "none"}\nTarget entry: ${(data.kind === "memory" ? undefined : data.target)?.id ?? "none"}\n\n${body}` };
      if (note.text.length > 4000) throw new Error("accepted candidate text exceeds the v1 note limit");
      if (context.policy(structuredClone(candidate), target && structuredClone(target), structuredClone(note)) !== true) throw new Error("candidate refused by current host policy");
      return context.store.withAcceptedNote(note, append => {
        resolve(); // Recheck under the same mutation lock as the note and supersede appends.
        recheckSources();
        const started = this.beginAcceptance(id, context.project);
        if (started) return { candidateId: id, noteId: started, alreadyAccepted: true };
        // ponytail: the sidecar receipt and v1 append are not one transaction. An interrupted 'accepting' row refuses
        // automatic replay; add explicit person-audited recovery before offering background acceptance retries.
        const noteId = append();
        if (data.kind === "correction" && !context.store.supersede(target!.id, noteId, context.actor, context.project)) throw new Error("candidate replacement refused; inspect the accepted note before recovery");
        this.db.query("UPDATE candidates SET status = 'accepted', note_id = ? WHERE id = ? AND project IN (SELECT value FROM json_each(?))").run(noteId, id, this.scope(context.project));
        return { candidateId: id, noteId, alreadyAccepted: false };
      });
    };
    const target = data.kind === "memory" ? undefined : data.target;
    if (!target) return execute();
    const current = context.store.get(target.id, context.project);
    if (!current || current.id !== target.id || candidateTargetRevision(current) !== target.revision) throw new Error("candidate target revision is stale");
    return context.store.withCurrentEntries([target.id], context.project, execute);
  }
  private acceptDecay(candidate: Candidate, data: Extract<CandidateInput, { kind: "decay" }>, context: CandidateAcceptance): CandidateAcceptanceResult {
    if (data.reason !== UNUSED_INJECTION_REASON || !context.unusedEligible) throw Error("decay candidates are listing-only unless proposed for unused injection; use amem decay to review current eligibility");
    return context.store.withCurrentEntries([data.target.id], context.project, () => {
      const target = context.store.get(data.target.id, context.project);
      if (!target || target.tier !== "long" || target.kind === "preference" || target.supersededBy || candidateTargetRevision(target) !== data.target.revision || !context.unusedEligible!(target)) throw Error("decay candidate is no longer eligible; run amem decay --propose again");
      const note: NoteInput = { op: "note", project: target.project, scope: target.scope, tier: target.tier, kind: target.kind, peer: target.peer, source: target.source as NoteInput["source"], about: target.about, text: target.text };
      if (!context.policy(structuredClone(candidate), structuredClone(target), note)) throw Error("decay candidate refused by current policy; review the policy before accepting");
      const replay = this.beginAcceptance(candidate.id, context.project); if (replay) return { candidateId: candidate.id, noteId: replay, alreadyAccepted: true };
      // ponytail: the sidecar receipt and append are not atomic; interrupted acceptance requires inspection, not automatic replay.
      if (!context.store.demote(target.id, context.actor, context.project)) throw Error("decay demotion outcome unavailable; inspect the accepting candidate");
      this.db.query("UPDATE candidates SET status = 'accepted', note_id = ? WHERE id = ? AND project IN (SELECT value FROM json_each(?))").run(target.id, candidate.id, this.scope(context.project));
      return { candidateId: candidate.id, noteId: target.id, alreadyAccepted: false };
    });
  }
  private acceptConsolidation(candidate: Candidate, data: Extract<CandidateInput, { kind: "consolidation" }>, context: CandidateAcceptance): CandidateAcceptanceResult {
    if (typeof context.policyVersion !== "function") throw Error("consolidation requires a policy revision guard");
    const boundStore = context.store, boundProject = context.project, boundActor = context.actor, boundPolicy = context.policy;
    const policyVersion = context.policyVersion(); if (typeof policyVersion !== "string") throw Error("consolidation policy revision unavailable");
    return context.store.withCurrentEntries(data.targets.map(target => target.id), context.project, () => {
      const sourcePlacements = context.store.entryPlacements(data.targets.map(target => target.id), context.project);
      if (data.targets.some(target => sourcePlacements.get(target.id) !== "synced")) throw Error("consolidation requires verified synced source placement");
      const policyCurrent = () => {
        if (context.actor !== boundActor || context.store !== boundStore || context.project !== boundProject || context.policy !== boundPolicy) throw Error("consolidation acceptance context changed");
        if (context.policyVersion!() !== policyVersion) throw Error("consolidation policy changed");
      };
      // One placement proof per locked section: `sourcePlacements` (read once inside withCurrentEntries, whose fences stay held) serves every check before the append section;
      // the append section reads one fresh proof. Each proof re-reads the legacy snapshot (up to 32 MiB), so four per acceptance was the cost this removes.
      const check = (fresh = false) => {
        policyCurrent();
        const current = data.targets.map(target => {
          const row = context.store.get(target.id, context.project);
          if (!row || row.id !== target.id || row.project !== context.project || row.supersededBy || candidateTargetRevision(row) !== target.revision) throw Error("consolidation source revision is stale");
          return row;
        });
        const placements = fresh ? context.store.entryPlacements(data.targets.map(target => target.id), context.project) : sourcePlacements;
        if (current.some(row => row.scope !== current[0]!.scope || placements.get(row.id) !== placements.get(current[0]!.id))) throw Error("consolidation sources must have the same placement and scope");
        if (data.targets.some(target => placements.get(target.id) !== sourcePlacements.get(target.id))) throw Error("consolidation source placement changed");
        policyCurrent(); // The proof scan can be long; fence policy changes after it, not only before it.
        return current;
      };
      const sources = check(), first = sources[0]!;
      const note: NoteInput = { op: "note", project: context.project, scope: first.scope, tier: "long", kind: data.noteKind, peer: attributionPeer(context.actor), source: "person", about: [...new Set([...data.about, ...originNodes(candidate.origin)])],
        text: `${ACCEPTED_CONSOLIDATION_PREFIX}${candidate.id}\nAction: ${data.action}\nSources: ${data.targets.map(target => `mem:${target.id}`).join(", ")}\n\n${data.text}` };
      if (note.text.length > 4000) throw Error("accepted consolidation exceeds the v1 note limit");
      for (const source of sources) if (context.policy(structuredClone(candidate), structuredClone(source), structuredClone(note)) !== true) throw Error("consolidation refused by current host policy");
      check();
      return context.store.withAcceptedNote(note, append => {
        check(true);
        const replay = this.beginAcceptance(candidate.id, context.project, policyCurrent); if (replay) return { candidateId: candidate.id, noteId: replay, alreadyAccepted: true };
        const noteId = append(), applied: string[] = [];
        try {
          if (data.action !== "recurring-fix") for (const target of data.targets) {
            if (!context.store.supersede(target.id, noteId, context.actor, context.project)) throw Error("supersession refused");
            applied.push(target.id);
          }
        } catch {
          // ponytail: v1 appends cannot form an atomic multi-source replacement. Keep 'accepting' and
          // report every confirmed effect; recovery requires person inspection before any replay.
          throw Error(`consolidation interrupted: inspect note ${noteId}; superseded ${applied.join(", ") || "none"}; remaining or uncertain ${data.targets.filter(target => !applied.includes(target.id)).map(target => target.id).join(", ")}`);
        }
        this.db.transaction(() => {
          this.db.query("UPDATE candidates SET status = 'accepted', note_id = ? WHERE id = ? AND project IN (SELECT value FROM json_each(?))").run(noteId, candidate.id, this.scope(context.project));
          this.db.query("UPDATE consolidation_reviews SET status = 'accepted', note_id = ? WHERE id = ? AND project IN (SELECT value FROM json_each(?))").run(noteId, candidate.id, this.scope(context.project));
        }).immediate();
        return { candidateId: candidate.id, noteId, alreadyAccepted: false };
      });
    });
  }
  private acceptPromotion(candidate: Candidate, data: Extract<CandidateInput, { kind: "promotion" }>, context: CandidateAcceptance): CandidateAcceptanceResult {
    const resolve = () => {
      const target = context.store.get(data.target.id, context.project);
      if (!target || target.id !== data.target.id || candidateTargetRevision(target) !== data.target.revision || target.tier !== "short" || target.supersededBy) throw Error("candidate target revision is stale");
      const goal = context.store.goalOf(data.goalId, context.project);
      if (!goal || goal.id !== data.goalId || goal.state !== "done" || !goalPromotionLinked(target, goal)) throw Error("promotion requires a current done goal and a linked short note");
      return { target, goal };
    };
    resolve();
    return context.store.withCurrentEntries([data.target.id], context.project, () => {
      const { target, goal } = resolve();
      const note: NoteInput = { op: "note", project: target.project, scope: target.scope, tier: "long", kind: target.kind, peer: target.peer, source: target.source as NoteInput["source"], text: target.text, about: [...target.about],
        ...(target.title ? { title: target.title } : {}), ...(target.task ? { task: target.task } : {}), promotedFrom: target.id };
      if (context.policy(structuredClone(candidate), structuredClone(target), structuredClone(note), structuredClone(goal)) !== true) throw Error("candidate refused by current host policy");
      resolve();
      const replay = this.beginAcceptance(candidate.id, context.project); if (replay) return { candidateId: candidate.id, noteId: replay, alreadyAccepted: true };
      // A thrown append remains accepting: its authored-row outcome needs person-audited recovery.
      // #323: a promotion keeps its canonical identity (the id is the source note's own fields), so its origin stays on the candidate row
      // (`amem review list --status all`), not on the promoted note: an extra edge would fork that id across machines.
      const noteId = context.store.promote(target.id, context.actor, context.project);
      if (noteId === undefined) {
        this.db.query("UPDATE candidates SET status = 'pending' WHERE id = ? AND project IN (SELECT value FROM json_each(?)) AND status = 'accepting'").run(candidate.id, this.scope(context.project));
        throw Error("promotion unavailable or declined; candidate remains pending");
      }
      const promoted = context.store.get(noteId, context.project);
      if (noteId === target.id || !promoted || promoted.id !== noteId || promoted.tier !== "long" || promoted.promotedFrom !== target.id) throw Error("promotion outcome unconfirmed; inspect the accepting candidate");
      this.db.query("UPDATE candidates SET status = 'accepted', note_id = ? WHERE id = ? AND project IN (SELECT value FROM json_each(?))").run(noteId, candidate.id, this.scope(context.project));
      return { candidateId: candidate.id, noteId, alreadyAccepted: false };
    });
  }
  /** Reserve before the optional callback, including failed attempts. No table is created on capture/MCP reads. */
  reserveConsolidationModel(inputBytes: number): boolean {
    assertNoPendingPurge(this.dir);
    if (!Number.isSafeInteger(inputBytes) || inputBytes < 1 || inputBytes > 8192) throw Error("invalid model input budget");
    const at = this.now(); if (!Number.isFinite(at)) throw Error("model budget clock unavailable");
    const day = new Date(at).toISOString().slice(0, 10);
    return this.db.transaction(() => {
      this.db.run("CREATE TABLE IF NOT EXISTS consolidation_budget (day TEXT PRIMARY KEY, calls INTEGER NOT NULL, input_bytes INTEGER NOT NULL)");
      const latest = this.db.query("SELECT MAX(day) AS day FROM consolidation_budget").get() as { day: string | null };
      if (latest.day && latest.day > day) return false;
      const row = this.db.query("SELECT calls,input_bytes FROM consolidation_budget WHERE day = ?").get(day) as { calls: number; input_bytes: number } | null;
      if (row && (!Number.isSafeInteger(row.calls) || row.calls < 0 || !Number.isSafeInteger(row.input_bytes) || row.input_bytes < 0)) throw Error("model budget state unavailable");
      if (row && (row.calls >= 4 || row.input_bytes + inputBytes > 32768)) return false;
      this.db.query("INSERT INTO consolidation_budget (day,calls,input_bytes) VALUES (?,1,?) ON CONFLICT(day) DO UPDATE SET calls = calls + 1, input_bytes = input_bytes + excluded.input_bytes").run(day, inputBytes);
      this.db.query("DELETE FROM consolidation_budget WHERE day < ?").run(new Date(at - 30 * 86400_000).toISOString().slice(0, 10));
      return true;
    }).immediate();
  }
  private beginAcceptance(id: string, project: string, before?: () => void): string | undefined {
    return this.db.transaction(() => {
      const current = this.get(id, project);
      if (!current) throw Error("candidate unavailable");
      if (current.status === "accepted") return current.acceptedNoteId!;
      if (current.status !== "pending") throw Error("candidate is rejected or acceptance was interrupted; no automatic replay");
      before?.();
      this.db.query("UPDATE candidates SET status = 'accepting' WHERE id = ? AND project IN (SELECT value FROM json_each(?))").run(id, this.scope(project));
      if (current.input.kind === "consolidation") this.retainConsolidationReviews();
      return undefined;
    }).immediate();
  }
}
