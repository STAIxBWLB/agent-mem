import { decidedReviewDays } from "./settings-file.ts";
import { withReadWait } from "./read-deadline.ts";
import { Database } from "bun:sqlite";
import { closeSync, constants, createReadStream, fstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { candidateTargetRevision, type CandidateTarget } from "./candidates.ts";
import { assertFormatFloor, formatFloorAtLeast } from "./formats.ts";
import { hashJSON } from "./generation.ts";
import { createModelReviewSchema } from "./model-review-schema.ts";
import { assertNoPendingPurge } from "./purge-intent.ts";
import { stripPrivateSpans } from "./private-spans.ts";
import type { MemoryStore, NoteInput, View } from "./store.ts";

const MAX_BYTES = 256 * 1024, MAX_ROWS = 128, MAX_QUEUE = 500, MAX_SEEN = 100_000;
const kinds = ["note", "consolidate", "supersedes", "contradicts"] as const;
const digest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const bounded = (value: unknown, max: number): value is string =>
  typeof value === "string" && !!value.trim() && Buffer.byteLength(value) <= max && !value.includes(String.fromCharCode(0));
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

interface Proposal {
  proposalId: string;
  kind: typeof kinds[number];
  text?: string;
  origin: "model-derived";
  producer: { provider: string; model: string; version: string; promptSha256: string; createdAt: string };
  sourceRefs: { kind: string; id: string; sha256: string }[];
  targets: CandidateTarget[];
  privacyTier: "public" | "private" | "pii" | "unknown";
}

function decodeProposal(value: unknown): Proposal | undefined {
  if (!value || typeof value !== "object" || !exact(value, ["proposalId", "kind", "origin", "producer", "sourceRefs", "targets", "privacyTier",
    ...(Object.hasOwn(value, "text") ? ["text"] : [])])) return;
  const { proposalId, kind, text, origin, producer, sourceRefs, targets, privacyTier } = value;
  if (!bounded(proposalId, 128) || !kinds.includes(kind as Proposal["kind"]) || origin !== "model-derived"
    || !["public", "private", "pii", "unknown"].includes(String(privacyTier)) || typeof privacyTier !== "string") return;
  if ((kind !== "contradicts" || text !== undefined) && !bounded(text, 4000)) return;
  if (!exact(producer, ["provider", "model", "version", "promptSha256", "createdAt"])
    || !bounded(producer.provider, 128) || !bounded(producer.model, 128) || !bounded(producer.version, 128)
    || !digest(producer.promptSha256) || typeof producer.createdAt !== "string"
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(producer.createdAt)
    || !Number.isFinite(Date.parse(producer.createdAt)) || new Date(producer.createdAt).toISOString() !== producer.createdAt) return;
  if (!Array.isArray(sourceRefs) || sourceRefs.length > 16 || !sourceRefs.every(ref => exact(ref, ["kind", "id", "sha256"])
    && bounded(ref.kind, 32) && bounded(ref.id, 256) && digest(ref.sha256))) return;
  if (!Array.isArray(targets) || targets.length > 8 || !targets.every(target => exact(target, ["id", "revision"]) && typeof target.id === "string" && /^[0-9a-f]{32}$/.test(target.id) && digest(target.revision))
    || new Set(targets.map(target => target.id)).size !== targets.length) return;
  if (kind === "note" ? targets.length !== 0 : kind === "supersedes" ? targets.length !== 1 : targets.length < 2) return;
  return value as unknown as Proposal;
}

type Status = "pending" | "accepting" | "accepted" | "rejected";
type Row = { id: string; project: string; payload: string; at: number; status: Status; note_id: string | null };
export interface ModelReviewCandidate { id: string; createdAt: string; status: Status; input: Proposal; acceptedNoteId: string | null }
const idFor = (project: string, proposalId: string) => hashJSON(["agent-mem.model-review/v1", project, proposalId]);

function decodeModelReviewRow(row: Row): ModelReviewCandidate {
  const input = decodeProposal(JSON.parse(row.payload));
  if (!input || !["public", "private"].includes(input.privacyTier) || idFor(row.project, input.proposalId) !== row.id)
    throw Error("Host review row is invalid. Run amem doctor and inspect the review database.");
  return { id: row.id, createdAt: new Date(row.at).toISOString(), status: row.status, input, acceptedNoteId: row.note_id };
}

type TargetRefusal = "target-unavailable" | "target-stale" | "private-replacement-target" | "shared-replacement-target";
function resolveTargets(input: Proposal, store: MemoryStore, project: string): View[] | TargetRefusal {
  const views: View[] = [];
  for (const target of input.targets) {
    const view = store.get(target.id, project);
    if (!view || view.id !== target.id || view.project !== project) return "target-unavailable";
    if (view.supersededBy || candidateTargetRevision(view) !== target.revision) return "target-stale";
    if (input.kind === "consolidate" || input.kind === "supersedes") {
      if (input.privacyTier === "private" && (!view.local || view.tier !== "short" || view.scope !== "project")) return "private-replacement-target";
      if (view.scope !== "project") return "shared-replacement-target";
    }
    views.push(view);
  }
  if (input.privacyTier === "private" && (input.kind === "consolidate" || input.kind === "supersedes")) {
    try {
      const placements = store.entryPlacements(input.targets.map(target => target.id), project);
      if (views.some(view => placements.get(view.id) !== "local")) return "private-replacement-target";
    } catch { return "target-unavailable"; }
  }
  return views;
}

export interface ReviewImportContext {
  project: string;
  store: MemoryStore;
  screen: (value: unknown) => boolean;
  assertCurrent: () => void;
}
export interface ReviewImportReceipt {
  imported: number;
  duplicate: number;
  withheld: number;
  refused: Record<TargetRefusal | "invalid" | "pii-tier" | "unknown-tier" | "queue-full", number>;
}

export async function* reviewImportInput(file: string, stdin?: () => string): AsyncIterable<Uint8Array> {
  if (file === "-") {
    if (stdin) yield Buffer.from(stdin());
    else yield* process.stdin;
    return;
  }
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw inputUnavailable();
    yield* createReadStream(file, { fd, autoClose: false });
  } finally { closeSync(fd); }
}

function inputUnavailable(): Error {
  return Error("Review input is unreadable or exceeds the batch limit. Split valid UTF-8 JSONL into batches and run amem review import again.");
}

export function assertReviewImportFloor(home: string): void {
  if (!formatFloorAtLeast(home, "candidates", "0.51.0")) {
    throw Error("Host proposal intake needs a candidates format floor of 0.51.0. Run amem formats raise candidates 0.51.0 --confirm.");
  }
  assertFormatFloor(home, "candidates");
}

export class ModelReviewStore {
  private db: Database;
  private readonly decidedDays: number;
  /** `busyTimeoutMs` (#893): a display listing passes what remains of its read budget. */
  constructor(private readonly home: string, create: boolean, busyTimeoutMs = 1000) {
    if (create) assertReviewImportFloor(home);
    this.decidedDays = decidedReviewDays(home);
    assertNoPendingPurge(home);
    this.db = new Database(join(home, "candidates.db"), { create: false });
    try {
      assertNoPendingPurge(home);
      this.db.run(`PRAGMA busy_timeout = ${Math.max(0, Math.min(1000, Math.floor(busyTimeoutMs)))}`);
      if (create) createModelReviewSchema(this.db);
    } catch (error) { this.db.close(); throw error; }
  }

  close(): void { this.db.close(); }
  private hasTable(): boolean {
    return withReadWait(this.db, () => !!this.db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'model_review_candidates'").get());
  }
  get(id: string, project: string): ModelReviewCandidate | undefined {
    if (!this.hasTable()) return;
    const row = withReadWait(this.db, () => this.db.query("SELECT * FROM model_review_candidates WHERE id = ? AND project = ?").get(id, project)) as Row | null;
    if (row) return decodeModelReviewRow(row);
  }
  list(project: string, status: string, limit: number): ModelReviewCandidate[] {
    if (!this.hasTable()) return [];
    return (withReadWait(this.db, () => this.db.query("SELECT * FROM model_review_candidates WHERE project = ? AND (? = 'all' OR status = ? OR (? = 'waiting' AND status IN ('pending', 'accepting'))) ORDER BY at DESC, rowid DESC LIMIT ?")
      .all(project, status, status, status, limit)) as Row[]).map(decodeModelReviewRow);
  }
  known(project: string, proposalId: string): boolean {
    return !!this.db.query("SELECT 1 FROM model_review_seen WHERE id = ?").get(idFor(project, proposalId));
  }
  put(project: string, input: Proposal): "imported" | "duplicate" | "queue-full" {
    assertReviewImportFloor(this.home);
    const id = idFor(project, input.proposalId), now = Date.now();
    return this.db.transaction(() => {
      if (this.db.query("SELECT 1 FROM model_review_seen WHERE id = ?").get(id)) return "duplicate";
      this.db.run("DELETE FROM model_review_candidates WHERE at <= ? AND status IN ('accepted', 'rejected')", [now - this.decidedDays * 86400_000]);
      if (this.db.query("SELECT 1 FROM model_review_candidates WHERE project = ? LIMIT 1 OFFSET ?").get(project, MAX_QUEUE - 1)
        || this.db.query("SELECT 1 FROM model_review_seen LIMIT 1 OFFSET ?").get(MAX_SEEN - 1)) return "queue-full";
      this.db.run("INSERT INTO model_review_seen VALUES (?)", [id]);
      this.db.run("INSERT INTO model_review_candidates VALUES (?, ?, ?, ?, 'pending', NULL)", [id, project, JSON.stringify(input), now]);
      return "imported";
    }).immediate();
  }
  reject(candidate: ModelReviewCandidate, project: string): void {
    if (this.db.run("UPDATE model_review_candidates SET status = 'rejected' WHERE id = ? AND project = ? AND status = 'pending'", [candidate.id, project]).changes !== 1)
      throw Error("Host candidate is no longer pending. Run amem review list --status all.");
  }
  accept(candidate: ModelReviewCandidate, context: ReviewImportContext, actor: string, peer: string, edit?: string): string {
    // An accepting row fences replay across the separate sidecar and append-only log writes.
    // ponytail: interrupted multi-target acceptance needs person inspection. Add explicit recovery before auto-replay.
    const { input, id } = candidate, { store, project, screen, assertCurrent } = context;
    if (candidate.status === "accepted" && candidate.acceptedNoteId) return candidate.acceptedNoteId;
    const body = stripPrivateSpans(edit ?? input.text ?? "These entries contradict each other.").trim();
    const { provider, model, version } = input.producer;
    const text = [
      `Accepted candidate: ${id}`,
      "Origin: model-derived",
      `Producer: ${JSON.stringify({ provider, model, version })}`,
      ...input.targets.map(target => `Target: mem:${target.id} revision ${target.revision}`),
      "",
      input.kind === "contradicts" ? `Contradiction: ${body}` : body,
    ].join("\n");
    if (!body || !bounded(text, 4000)) throw Error("Host review text with its provenance is empty or over its limit. Edit it with amem review walk.");
    const replaces = input.kind === "consolidate" || input.kind === "supersedes";
    const apply = (locked: readonly View[]) => {
      const original = locked[0]?.kind;
      const keepKind = (original === "contract" || original === "fail" || original === "preference")
        && locked.every(target => target.kind === original);
      const replacementKind = keepKind ? original : "decision";
      const note: NoteInput = { op: "note", project, scope: "project", tier: input.privacyTier === "private" ? "short" : "long",
        kind: replaces ? replacementKind : "finding", source: "person", peer,
        about: input.targets.map(target => `mem:${target.id}`), text };
      return store.withAcceptedNote(note, append => {
        assertCurrent();
        const targets = resolveTargets(input, store, project);
        if (typeof targets === "string") throw Error(`Host candidate target refused (${targets}). Run amem review list and submit a fresh proposal with amem review import.`);
        if (!screen(input) || !screen(note) || targets.some(target => !screen(target))) throw Error("Host candidate refused by current privacy policy. Inspect the policy with amem doctor.");
        if (this.db.run("UPDATE model_review_candidates SET status = 'accepting' WHERE id = ? AND project = ? AND status = 'pending'", [id, project]).changes !== 1)
          throw Error("Host candidate is settled or acceptance was interrupted. Run amem review list --status all.");
        const noteId = append();
        if (replaces) for (const target of targets) {
          if (!store.supersede(target.id, noteId, actor, project)) throw Error("Host replacement was interrupted. Inspect the candidate with amem review show.");
        }
        this.db.run("UPDATE model_review_candidates SET status = 'accepted', note_id = ? WHERE id = ? AND project = ?", [noteId, id, project]);
        return noteId;
      });
    };
    return input.targets.length ? store.withCurrentEntries(input.targets.map(target => target.id), project, apply) : apply([]);
  }
}

export async function importReviewProposals(source: AsyncIterable<Uint8Array>, context: ReviewImportContext, queue: ModelReviewStore): Promise<ReviewImportReceipt> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let lines: string[];
  try {
    for await (const chunk of source) {
      if ((bytes += chunk.byteLength) > MAX_BYTES) throw inputUnavailable();
      chunks.push(chunk);
    }
    lines = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)).split("\n").filter(line => line.trim());
    if (lines.length > MAX_ROWS) throw inputUnavailable();
  } catch { throw inputUnavailable(); }
  const result: ReviewImportReceipt = { imported: 0, duplicate: 0, withheld: 0, refused: {
    invalid: 0, "target-unavailable": 0, "target-stale": 0, "private-replacement-target": 0, "shared-replacement-target": 0,
    "pii-tier": 0, "unknown-tier": 0, "queue-full": 0,
  } };
  for (const line of lines) {
    let proposal: Proposal | undefined;
    try { proposal = decodeProposal(JSON.parse(line)); } catch { /* Treat malformed JSON as a refused row. */ }
    if (!proposal) { result.refused.invalid++; continue; }
    if (proposal.privacyTier === "pii" || proposal.privacyTier === "unknown") { result.refused[`${proposal.privacyTier}-tier`]++; continue; }
    context.assertCurrent();
    if (queue.known(context.project, proposal.proposalId)) { result.duplicate++; continue; }
    if (proposal.text !== undefined && stripPrivateSpans(proposal.text) !== proposal.text || !context.screen(proposal)) { result.withheld++; continue; }
    const targets = resolveTargets(proposal, context.store, context.project);
    if (typeof targets === "string") { result.refused[targets]++; continue; }
    if (targets.some(target => !context.screen(target))) { result.withheld++; continue; }
    const status = queue.put(context.project, proposal);
    if (status === "queue-full") result.refused[status]++;
    else result[status]++;
  }
  return result;
}
