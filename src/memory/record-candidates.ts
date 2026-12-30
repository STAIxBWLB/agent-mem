import { recordTextHash } from "./capture-input.ts";
export { recordTextHash } from "./capture-input.ts";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseRecordLines, type ParsedRecord } from "../hook-record.ts";
import type { CandidateInput, RecordSource, RecordSourceBinding } from "./candidates.ts";
import { CaptureStore, type CaptureRow } from "./capture.ts";
import { captureShardDir } from "./shard.ts";

/**
 * #368: the capture `Record` rows a session already stores become curated candidates here. The window is the brief one, so
 * a proposal never costs more than the SessionStart read already pays: newest first, project-bound, main-session only and
 * index-backed.
 */
export const RECORD_CANDIDATE_WINDOW = 32;
/** One candidate cites at most this many rows; the rest stay in capture for the next run. */
export const RECORD_SOURCE_LIMIT = 8;
const ANCHOR_LIMIT = 32, ANCHOR_MAX = 400, ABOUT_LIMIT = 32, EVIDENCE_LIMIT = 16, TITLE_MAX = 200;

export interface RecordCandidateWindow { rows: readonly CaptureRow[]; partial: boolean }
/** One turn a candidate cites: the session hash and the row time. Two Records of one turn share both. */
export interface RecordTurn { session: string; at: string }
/** The stored rows of the named turns of one project, read without the brief window's 32-row ceiling. */
export type RecordSourceLookup = (project: string, turns: readonly RecordTurn[]) => readonly CaptureRow[];
export type RecordCandidateInput = Extract<CandidateInput, { kind: "fail" | "memory" }>;
/** Exactly the capture content the policy screens before the row becomes a candidate. */
export interface RecordCandidateSource { event: "Record"; paths: string[]; excerpt: string }
export interface RecordProposal {
  input: RecordCandidateInput;
  source: RecordCandidateSource;
  /** Raw parsed kind/text for opt-in consolidation-only shadow questions. Never persisted with the candidate. */
  shadow: { kind: ParsedRecord["kind"]; text: string };
}
/** Group keys already in the queue: pending/accepting is queued, accepted/rejected is reviewed. */
export interface RecordQueueIndex { queued: ReadonlySet<string>; reviewed: ReadonlySet<string> }
export interface RecordCandidateCounts {
  /** Rows in the window that parsed as one canonical Record. */
  found: number;
  /** Proposals that merged more than one row. */
  grouped: number;
  alreadyQueued: number; alreadyReviewed: number;
  /** Rows that yielded no canonical Record: malformed, truncated, rewritten or subagent. */
  excluded: number;
  /** The window had more Records than it could show. */
  truncated: boolean;
}
export interface RecordCandidateResult { proposals: RecordProposal[]; counts: RecordCandidateCounts }

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** The left group of a `symptom/cause -> fix/retry-when` text. */
const symptomOf = (text: string): string => { const split = text.indexOf(" -> "); return split < 0 ? text : text.slice(0, split).trim(); };
/** #1197: a fail is one lesson per anchors and recorded symptom, so two different failures on one path stay two candidates. */
// ponytail: the symptom text stands in for a failure class, which no capture row carries, so a reworded repeat stays
// separate. A screened class (with task, revision and verifier) from the host is the upgrade path.
const failKey = (anchors: readonly string[], symptom: string): string => digest({ schema: "agent-mem.record-group/v2", kind: "fail", anchors,
  symptom: symptom.replace(/^\?\s*/, "").replace(/\s+/g, " ").trim() });
/** Kind plus anchors, or kind plus text when the Record carries none, so the same lesson is not queued twice. */
const groupKey = (record: ParsedRecord): string => record.kind === "fail" ? failKey(record.anchors, symptomOf(record.text)) : digest(record.anchors.length
  ? { schema: "agent-mem.record-group/v1", kind: record.kind, anchors: record.anchors }
  : { schema: "agent-mem.record-group/v1", kind: record.kind, text: record.text });
/** The group a stored candidate answers for. A fail queued before #1197 holds a v1 key, so its key is derived from what it quotes. */
export function recordGroupKey(input: CandidateInput): string | undefined {
  if (input.kind === "fail") return input.record && failKey(input.record.anchors, input.symptom);
  return input.kind === "memory" ? input.record?.key : undefined;
}

/** One row is one canonical line: a re-parse that drops anything or rewrites the line is not a whole Record. */
function parses(row: CaptureRow): ParsedRecord | undefined {
  if (row.event !== "Record" || row.subagent === true || typeof row.excerpt !== "string" || typeof row.at !== "string"
    || !Number.isFinite(Date.parse(row.at)) || typeof row.session !== "string" || !/^[a-f0-9]{16}$/.test(row.session)) return undefined;
  const turn = parseRecordLines(row.excerpt), record = turn.records[0];
  if (!record || turn.records.length !== 1 || Object.keys(turn.drops).length || record.line !== row.excerpt) return undefined;
  return record.anchors.length <= ANCHOR_LIMIT && record.anchors.every(anchor => anchor.length <= ANCHOR_MAX) ? record : undefined;
}

const sourceOf = (record: ParsedRecord): RecordCandidateSource => ({ event: "Record", paths: [...record.anchors], excerpt: record.line });
/** What the policy screens for each fail row of one window. The `excerpt` of a denied one goes into `withheld` of `recordCandidates`. */
export function failRecordSources(window: RecordCandidateWindow, project: string): RecordCandidateSource[] {
  return window.rows.flatMap(row => {
    const record = row.project === project ? parses(row) : undefined;
    return record?.kind === "fail" ? [sourceOf(record)] : [];
  });
}

/** A Record anchor is a repository path, optionally with one `#symbol`; the curated store keeps them as two node kinds. */
function aboutNodes(anchors: readonly string[]): string[] {
  const nodes: string[] = [];
  for (const anchor of anchors) {
    const at = anchor.indexOf("#"), path = at < 0 ? anchor : anchor.slice(0, at), symbol = at < 0 ? "" : anchor.slice(at + 1);
    nodes.push(`path:${path}`);
    if (symbol) nodes.push(`symbol:${symbol}@${path}`);
    if (nodes.length >= ABOUT_LIMIT) break;
  }
  return nodes.slice(0, ABOUT_LIMIT);
}

function fixTitle(text: string): string {
  const room = TITLE_MAX - "fix: ".length, characters = Array.from(text);
  return `fix: ${characters.length <= room ? text : `${characters.slice(0, room - 3).join("")}...`}`;
}

function propose(project: string, key: string, record: ParsedRecord, sources: RecordSource[]): RecordCandidateInput {
  const binding: RecordSourceBinding = { key, anchors: [...record.anchors], sources }, about = aboutNodes(record.anchors);
  if (record.kind === "fail") {
    // The grammar records one `<symptom/cause>` group and one `<fix/retry-when>` group, which is exactly the split a fail
    // note needs on both ends: the left group is the symptom and the right one is the retry condition the row recorded.
    // The approach and the cause have no source in a Record, so those two are the reviewer's, and `amem review walk`
    // opens them in the labelled template the person edits.
    const split = record.text.indexOf(" -> ");
    return { kind: "fail", project, approach: "", symptom: symptomOf(record.text), cause: "",
      retryWhen: split < 0 ? "" : record.text.slice(split + 4).trim(), evidenceRefs: record.anchors.slice(0, EVIDENCE_LIMIT),
      ...(about.length ? { about } : {}), record: binding };
  }
  return { kind: "memory", project, text: record.text, noteKind: record.kind === "fix" ? "finding" : record.kind,
    ...(record.kind === "fix" ? { title: fixTitle(record.text) } : {}), ...(about.length ? { about } : {}), record: binding };
}

/**
 * Deterministic proposals over one already-read window; no store, capture read, model or network work. Grouping uses the
 * window's newest-first order, so the candidate quotes the most recent text of its group and cites the rows behind it.
 * `withheld` holds the lines the policy denied. A row quoting one is found but neither grouped nor cited, and the caller
 * counts it as refused. The line is what was screened, so a window that is read again or reordered cannot free the row.
 */
export function recordCandidates(window: RecordCandidateWindow, project: string, index: RecordQueueIndex, withheld?: ReadonlySet<string>): RecordCandidateResult {
  if (typeof project !== "string" || !project.trim()) throw new Error("record candidates need a project key");
  const counts: RecordCandidateCounts = { found: 0, grouped: 0, alreadyQueued: 0, alreadyReviewed: 0, excluded: 0, truncated: window.partial === true };
  const groups = new Map<string, { record: ParsedRecord; sources: RecordSource[] }>();
  for (const row of window.rows) {
    const record = row.project === project ? parses(row) : undefined;
    if (!record) { counts.excluded++; continue; }
    counts.found++;
    if (withheld?.has(record.line)) continue;
    const key = groupKey(record), source: RecordSource = { session: row.session!, at: row.at, textHash: recordTextHash(record.line) };
    const group = groups.get(key);
    if (group === undefined) { groups.set(key, { record, sources: [source] }); continue; }
    // One turn may emit two Records, so a source is distinguished by its text as well as its session and time.
    // #1197: a fail source is one attempt, and the same message copied under another session hash is not another one.
    if (group.sources.length < RECORD_SOURCE_LIMIT && !group.sources.some(cited => (record.kind === "fail" || cited.session === source.session) && cited.at === source.at && cited.textHash === source.textHash)) group.sources.push(source);
  }
  const proposals: RecordProposal[] = [];
  for (const [key, group] of groups) {
    if (index.reviewed.has(key)) { counts.alreadyReviewed++; continue; }
    if (index.queued.has(key)) { counts.alreadyQueued++; continue; }
    if (group.sources.length > 1) counts.grouped++;
    proposals.push({ input: propose(project, key, group.record, group.sources),
      source: sourceOf(group.record),
      shadow: { kind: group.record.kind, text: group.record.text } });
  }
  return { proposals, counts };
}

/**
 * Acceptance-time proof that the rows a candidate quotes are still there and unchanged. It asks for the cited turns
 * themselves rather than the brief window: a candidate can outlive 32 newer Records, and reading its own rows as pruned
 * would deadlock acceptance, because the fix it names (rerun `amem consolidate`) also reads that window.
 */
export function recordSourceCheck(lookup: RecordSourceLookup): (project: string, binding: RecordSourceBinding) => "present" | "changed" | "missing" {
  return (project, binding) => {
    const turns = new Set<string>(), present = new Set<string>();
    for (const row of lookup(project, binding.sources.map(source => ({ session: source.session, at: source.at })))) {
      if (row.project !== project || typeof row.session !== "string" || typeof row.at !== "string") continue;
      const turn = `${row.session}\n${row.at}`;
      turns.add(turn);
      const record = parses(row);
      if (record) present.add(`${turn}\n${recordTextHash(record.line)}`);
    }
    if (binding.sources.every(source => present.has(`${source.session}\n${source.at}\n${source.textHash}`))) return "present";
    // A row at the cited turn that no longer parses, or now holds another Record, was changed rather than pruned.
    return binding.sources.some(source => turns.has(`${source.session}\n${source.at}`)) ? "changed" : "missing";
  };
}

/** The stored machine identity of a home, or `undefined` when it has none: the same check the capture readers make. */
function machineIdOf(base: string): string | undefined {
  try {
    const value = (JSON.parse(readFileSync(join(base, "machine.json"), "utf8")) as { id?: unknown }).id;
    return typeof value === "string" && /^[a-f0-9]{16}$/.test(value) ? value : undefined;
  } catch { return undefined; }
}
function hasCaptureShard(base: string, project: string): boolean {
  const machine = machineIdOf(base);
  return machine !== undefined && lstatSync(join(captureShardDir(base, project, machine), "capture.db"), { throwIfNoEntry: false })?.isFile() === true;
}

/**
 * The newest `Record` window of one project, or `undefined` when this home has no capture shard to read. Read-only and
 * synchronous, so acceptance can recheck a source row without opening a writable store or authoring capture metadata.
 */
export function recordWindow(base: string, project: string, cwd: string): (() => RecordCandidateWindow) | undefined {
  if (!hasCaptureShard(base, project)) return undefined;
  // ponytail: the brief window is the whole Record history `amem consolidate` sees, so the 32 newest Records are the ceiling.
  // A dedicated bounded Record scan over the shard (its own index, its own row budget) is the upgrade when that is too few.
  return () => {
    const store = new CaptureStore({ memoryDir: base, project, cwd, readOnly: true, busyTimeoutMs: 1000, maxReadRows: RECORD_CANDIDATE_WINDOW, recentReadRows: true });
    try { return store.readBriefRecords(RECORD_CANDIDATE_WINDOW); } finally { store.close(); }
  };
}

/**
 * The lookup acceptance uses: the cited turns of one project, point-read from its shard. A home with no capture shard
 * answers no rows, which reads as pruned, so the refusal keeps naming the row instead of failing on a missing file.
 */
export function recordCaptureLookup(base: string, cwd: string): RecordSourceLookup {
  return (project, turns) => {
    if (!hasCaptureShard(base, project)) return [];
    const store = new CaptureStore({ memoryDir: base, project, cwd, readOnly: true, busyTimeoutMs: 1000, maxReadRows: RECORD_CANDIDATE_WINDOW, recentReadRows: true });
    try { return store.readRecordTurns(turns); } finally { store.close(); }
  };
}
