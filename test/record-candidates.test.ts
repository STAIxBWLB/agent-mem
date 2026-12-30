import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureSessionKey } from "../src/memory/capture-input.ts";
import { CaptureStore, type CaptureRow } from "../src/memory/capture.ts";
import { CandidateStore, candidateInputId } from "../src/memory/candidates.ts";
import { proposeConsolidation, type ConsolidationOptions } from "../src/memory/consolidate.ts";
import { createStandalonePolicy } from "../src/memory/policy.ts";
import { failRecordSources, recordCandidates, recordCaptureLookup, recordSourceCheck, type RecordCandidateWindow } from "../src/memory/record-candidates.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { readRecordKindShadowStatus, recordKindShadow } from "../src/memory/record-kind-shadow.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

const session = (n: number) => captureSessionKey(`session-${n}`)!;
const recordTimeOrigin = Date.now() - 86_400_000;
const at = (n: number) => new Date(recordTimeOrigin + n * 1000).toISOString();
function row(id: number, excerpt: string, extra: Partial<CaptureRow> = {}): CaptureRow {
  const anchors = /^amem: [^|]+ \| ([^|]+) \|/.exec(excerpt)?.[1]?.trim() ?? "-";
  return { id, at: at(id), project: "project", agent: "claude", event: "Record", tool: null, status: null,
    paths: anchors === "-" ? [] : anchors.split(",").map(anchor => anchor.trim()), excerpt, session: session(id), ...extra };
}
const empty = { queued: new Set<string>(), reviewed: new Set<string>() };
/** The v1 key as amem 0.71.1 and older stored it, spelled out so a change to the shipped schema fails here. */
const oldGroupKey = (kind: string, anchors: string[]) => createHash("sha256").update(JSON.stringify({ schema: "agent-mem.record-group/v1", kind, anchors })).digest("hex");
const window = (rows: CaptureRow[], partial = false): RecordCandidateWindow => ({ rows, partial });

test("one candidate per eligible Record; subagent, malformed and rewritten rows yield none", () => {
  const rows = [
    row(1, "amem: decision | src/writer.ts | bounded writer lease avoids contention"),
    row(2, "amem: decision | src/writer.ts | bounded writer lease avoids contention", { subagent: true }),
    row(3, "amem: decision | src/writer.ts | space is dropped on the way in"),
    row(4, "amem: fix | src/writer.ts | a fix without its arrow"),
    row(5, "not a record at all"),
    row(6, "amem: decision | src/writer.ts | another project", { project: "elsewhere" }),
    row(7, "amem: finding | src/writer.ts | no session hash", { session: undefined }),
    row(8, "amem: decision | src/reader.ts#tail | anchors come from the line, not the stored paths"),
  ];
  // The row the window reads is one canonical line: a line a re-parse would rewrite is not the Record it was staged as.
  rows[2]!.excerpt = "amem: decision |  src/writer.ts  | space is dropped on the way in";
  // `paths` is suffix-truncated at 400 bytes, so anchors are read from the line and a short stored copy is not a mismatch.
  rows[7]!.paths = ["src/reader.ts"];
  const result = recordCandidates(window(rows), "project", empty);
  expect(result.proposals).toHaveLength(2);
  expect(result.counts).toEqual({ found: 2, grouped: 0, alreadyQueued: 0, alreadyReviewed: 0, excluded: 6, truncated: false });
  expect(result.proposals[0]!.input).toMatchObject({ kind: "memory", noteKind: "decision", text: "bounded writer lease avoids contention",
    about: ["path:src/writer.ts"], record: { anchors: ["src/writer.ts"] } });
  expect(result.proposals[0]!.input.record!.sources).toEqual([{ session: session(1), at: at(1), textHash: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
  expect(result.proposals[1]!.input.record!.anchors).toEqual(["src/reader.ts#tail"]);
});

test("two sessions with the same kind and anchors become one candidate citing both rows", () => {
  const rows = [
    row(2, "amem: fix | src/writer.ts#lease | the 25 ms budget is the real deadline -> keep it under 20 ms"),
    row(1, "amem: fix | src/writer.ts#lease | lease deadline exceeded -> shorten the lease"),
  ];
  const result = recordCandidates(window(rows), "project", empty);
  expect(result.proposals).toHaveLength(1);
  expect(result.counts.grouped).toBe(1);
  const input = result.proposals[0]!.input;
  // The window is newest first, so the candidate quotes the newest text and cites both rows behind it.
  expect(input).toMatchObject({ kind: "memory", noteKind: "finding", title: "fix: the 25 ms budget is the real deadline -> keep it under 20 ms", text: "the 25 ms budget is the real deadline -> keep it under 20 ms" });
  expect(input.record!.sources.map(source => source.at)).toEqual([at(2), at(1)]);
  expect(input.about).toEqual(["path:src/writer.ts", "symbol:lease@src/writer.ts"]);
});

test("two Records in one turn stay two sources, and an empty-anchor Record keys by its text", () => {
  const same = ["amem: decision | src/writer.ts | one turn, two lessons", "amem: decision | src/writer.ts | one turn, another lesson"];
  const turn = recordCandidates(window([row(1, same[0]!), row(2, same[1]!, { at: at(1) })]), "project", empty);
  expect(turn.proposals).toHaveLength(1);
  expect(turn.proposals[0]!.input.record!.sources).toHaveLength(2);   // same session and time, distinguished by the stored line

  // `-` anchors are decision/contract only, so grouping by kind alone would merge two unrelated lessons into one candidate.
  const empty1 = row(3, "amem: decision | - | the empty anchor rule keeps decisions apart");
  const empty2 = row(4, "amem: contract | - | the empty anchor rule keeps contracts apart");
  const separate = recordCandidates(window([empty1, empty2]), "project", empty);
  expect(separate.proposals).toHaveLength(2);
  expect(separate.proposals.map(proposal => proposal.input.record!.anchors)).toEqual([[], []]);
  const distinct = separate.proposals[0]!.input.record!.key !== separate.proposals[1]!.input.record!.key;
  expect(distinct).toBe(true);

  // The same empty-anchor text twice is the same lesson, so those two rows are one candidate citing both.
  const repeat = recordCandidates(window([row(5, "amem: decision | - | keep the grammar additive"), row(6, "amem: decision | - | keep the grammar additive")]), "project", empty);
  expect(repeat.proposals).toHaveLength(1);
  expect(repeat.proposals[0]!.input.record!.sources).toHaveLength(2);
});

test("a fail Record fills the symptom and the retry condition it recorded, leaving approach and cause to the reviewer", () => {
  const result = recordCandidates(window([row(1, "amem: fail | src/capture.ts | writer starved under load -> retry after the queue drains")]), "project", empty);
  expect(result.proposals[0]!.input).toMatchObject({ kind: "fail", approach: "", symptom: "writer starved under load", cause: "",
    retryWhen: "retry after the queue drains", evidenceRefs: ["src/capture.ts"], about: ["path:src/capture.ts"] });
});

test("#1197 fail attempts: a repeat adds a source, a redelivered or copied row does not", () => {
  const line = "amem: fail | src/sync.ts | checksum mismatch -> retry after a full resync";
  const sources = (rows: CaptureRow[]) => {
    const result = recordCandidates(window(rows), "project", empty);
    expect(result.proposals).toHaveLength(1);
    return result.proposals[0]!.input.record!.sources;
  };
  // One fail Record still reaches review (#368 AC1).
  expect(sources([row(1, line)])).toHaveLength(1);
  // Another session, or a later time in the same session, is another attempt.
  expect(sources([row(2, line), row(1, line)])).toHaveLength(2);
  expect(sources([row(2, line, { session: session(1) }), row(1, line)])).toHaveLength(2);
  // The same row again, or the same message copied under another session hash, is the same attempt.
  expect(sources([row(2, line, { at: at(1), session: session(1) }), row(1, line)])).toHaveLength(1);
  expect(sources([row(2, line, { at: at(1) }), row(1, line)])).toHaveLength(1);
  // The retry condition, the unverified mark and spacing do not separate one symptom into two.
  expect(sources([row(2, "amem: fail | src/sync.ts | ? checksum  mismatch -> retry with a new cursor"), row(1, line)])).toHaveLength(2);
});

test("#1197 different symptoms on the same anchors stay separate; other kinds keep grouping by anchors", () => {
  const result = recordCandidates(window([
    row(4, "amem: fail | src/sync.ts | checksum mismatch -> retry after a full resync"),
    row(3, "amem: fail | src/sync.ts | lease deadline exceeded -> retry when the queue is idle"),
    row(2, "amem: finding | src/sync.ts | the cursor is per machine"),
    row(1, "amem: finding | src/sync.ts | the cursor survives a restart"),
  ]), "project", empty);
  expect(result.proposals.map(proposal => proposal.input.kind === "fail" ? proposal.input.symptom : proposal.input.text))
    .toEqual(["checksum mismatch", "lease deadline exceeded", "the cursor is per machine"]);
  expect(result.proposals.map(proposal => proposal.input.record!.sources.length)).toEqual([1, 1, 2]);
  expect(result.counts).toMatchObject({ found: 4, grouped: 1 });
  // The stored key of every other kind is unchanged.
  expect(result.proposals[2]!.input.record!.key).toBe(oldGroupKey("finding", ["src/sync.ts"]));
});

test("#1197 a withheld fail row is counted as refused and never cited or counted as an attempt", async () => {
  const f = fixture();
  f.stage(1, "amem: fail | src/sync.ts | checksum mismatch -> retry after a full resync");
  f.stage(2, "amem: fail | src/sync.ts | checksum mismatch -> ask person@example.com before a retry");
  const policy = { async screen(value: unknown) { return !JSON.stringify(value).includes("person@example.com"); }, screenStandalone() { return true; }, declinesPersonal() { return false; } };
  const report = await f.run({ policy: () => policy });
  expect(report.records).toMatchObject({ found: 2, queued: 1, grouped: 0, refused: 1, excluded: 0 });
  const [candidate] = f.candidates.list({ project: f.project });
  expect(candidate!.input).toMatchObject({ kind: "fail", retryWhen: "retry after a full resync", record: { sources: [{ session: session(1), at: at(1) }] } });
  expect(JSON.stringify(f.candidates.list({ project: f.project }))).not.toContain("person@example.com");
});

for (const state of ["pending", "rejected", "accepted"] as const) test(`#1197 fail candidate (${state}) stored under the old key is not proposed again, a different symptom is`, async () => {
  const f = fixture();
  f.stage(1, "amem: fail | src/sync.ts | checksum mismatch -> retry after a full resync");
  const current = recordCandidates(f.capture.readBriefRecords(), f.project, empty).proposals[0]!.input;
  const old = { ...current, record: { ...current.record!, key: oldGroupKey("fail", ["src/sync.ts"]) } };
  f.candidates.put(old, "public");
  const id = candidateInputId(old);
  if (state === "rejected") f.candidates.reject(id, { project: f.project, actor: "person", verdict: "public" });
  if (state === "accepted") f.candidates.accept(id, f.acceptance);
  const same = await f.run();
  expect(same.records).toMatchObject({ found: 1, queued: 0, alreadyQueued: state === "pending" ? 1 : 0, alreadyReviewed: state === "pending" ? 0 : 1 });

  f.stage(2, "amem: fail | src/sync.ts | lease deadline exceeded -> retry when the queue is idle");
  const other = await f.run();
  expect(other.records).toMatchObject({ found: 2, queued: 1 });
  expect(f.candidates.get(other.candidates[0]!.id, f.project)!.input).toMatchObject({ symptom: "lease deadline exceeded" });
  expect(f.candidates.get(id, f.project)).toMatchObject({ status: state, input: old });
  expect((await f.run()).records).toMatchObject({ queued: 0 });
});

test("#1197 an old-key candidate that already cites another symptom does not block it, and both still accept", async () => {
  const f = fixture();
  f.stage(1, "amem: fail | src/sync.ts | lease deadline exceeded -> retry when the queue is idle");
  f.stage(2, "amem: fail | src/sync.ts | checksum mismatch -> retry after a full resync");
  const [newest, other] = recordCandidates(f.capture.readBriefRecords(), f.project, empty).proposals.map(proposal => proposal.input);
  // What 0.71.1 stored: one candidate quoting the newest symptom and citing the rows of both.
  const old = { ...newest!, record: { ...newest!.record!, key: oldGroupKey("fail", ["src/sync.ts"]), sources: [...newest!.record!.sources, ...other!.record!.sources] } };
  f.candidates.put(old, "public");
  const report = await f.run();
  expect(report.records).toMatchObject({ found: 2, queued: 1, alreadyQueued: 1, refused: 0 });
  expect(f.candidates.get(report.candidates[0]!.id, f.project)!.input).toMatchObject({ symptom: "lease deadline exceeded", record: { sources: [{ session: session(1), at: at(1) }] } });
  for (const id of [candidateInputId(old), report.candidates[0]!.id]) expect(f.candidates.accept(id, f.acceptance).alreadyAccepted).toBe(false);
});

test("#1197 a decision under the old key, and one of another kind, holds when newer candidates of joined project keys fill the 500-row listing", async () => {
  const f = fixture();
  f.stage(1, "amem: fail | src/sync.ts | checksum mismatch -> retry after a full resync");
  f.stage(2, "amem: finding | src/sync.ts | the cursor is per machine");
  const [finding, current] = recordCandidates(f.capture.readBriefRecords(), f.project, empty).proposals.map(proposal => proposal.input);
  const old = { ...current!, record: { ...current!.record!, key: oldGroupKey("fail", ["src/sync.ts"]) } }, decided = [old, finding!].map(candidateInputId);
  let now = Date.now() - 3_600_000;
  const joined = new CandidateStore({ memoryDir: f.root, now: () => now, reconcile: { canonical: f.project, aliases: ["alias"] } });
  cleanup.push(() => joined.close());
  for (const input of [old, finding!]) joined.put(input, "public");
  for (const id of decided) joined.reject(id, { project: f.project, actor: "person", verdict: "public" });
  now += 1000;
  for (let n = 0; n < 250; n++) for (const project of [f.project, "alias"]) joined.put({ kind: "memory", project, noteKind: "finding", text: `newer ${n}` }, "public");
  // The listing no longer shows either decision, and the store still holds both.
  expect(joined.list({ project: f.project, status: "all" }).some(candidate => decided.includes(candidate.id))).toBe(false);
  for (const id of decided) expect(joined.get(id, f.project)).toMatchObject({ status: "rejected" });
  const report = await proposeConsolidation(f.store, joined, { project: f.project, actor: "person", policy: () => createStandalonePolicy(), policyVersion: () => "fixed", records: () => f.capture.readBriefRecords() });
  expect(report.records).toMatchObject({ found: 2, queued: 0, alreadyReviewed: 2 });
});

test("#1197 a host that rebuilds its rows on every read still has its withheld fail kept out", async () => {
  const f = fixture();
  f.stage(1, "amem: fail | src/sync.ts | checksum mismatch -> ask person@example.com before a retry");
  f.stage(2, "amem: fail | src/sync.ts | checksum mismatch -> retry after a full resync");
  const read = f.capture.readBriefRecords(), denied = read.rows.find(value => value.excerpt.includes("person@example.com"))!;
  const policy = { async screen(value: unknown) { return !JSON.stringify(value).includes("person@example.com"); }, screenStandalone() { return true; }, declinesPersonal() { return false; } };
  // Fresh objects per read, and one denied object listed twice: both rows are refused.
  const records = () => ({ partial: false, get rows() { return [...structuredClone([...read.rows]), denied, denied]; } });
  const report = await f.run({ policy: () => policy, records });
  expect(report.records).toMatchObject({ found: 4, queued: 1, grouped: 0, refused: 3 });
  expect(f.candidates.list({ project: f.project })[0]!.input).toMatchObject({ record: { sources: [{ session: session(2), at: at(2) }] } });
});

test("#1273 a withheld line stays out through the public helpers when the window returns fresh or reordered rows", () => {
  const denied = "amem: fail | src/sync.ts | checksum mismatch -> ask person@example.com before a retry";
  const rows = [row(3, denied), row(2, "amem: fail | src/sync.ts | checksum mismatch -> retry after a full resync"), row(1, denied)];
  let reads = 0;
  const host: RecordCandidateWindow = { partial: false, get rows() { const fresh = structuredClone(rows); return reads++ ? fresh.reverse() : fresh; } };
  const withheld = new Set(failRecordSources(host, "project").map(source => source.excerpt).filter(line => line.includes("person@example.com")));
  const result = recordCandidates(host, "project", empty, withheld);
  expect(reads).toBe(2);
  expect(result.counts).toMatchObject({ found: 3, grouped: 0 });
  expect(result.proposals.map(proposal => proposal.input.record!.sources)).toEqual([[{ session: session(2), at: at(2), textHash: expect.any(String) }]]);
  expect(JSON.stringify(result.proposals)).not.toContain("person@example.com");
});

test("#1273 a row whose subagent mark is a prototype getter is excluded and never reaches the shadow observer", async () => {
  const f = fixture(), observed: string[] = [];
  f.stage(1, "amem: decision | src/writer.ts | bounded writer lease avoids contention");
  f.stage(2, "amem: finding | src/sync.ts | a subagent said this");
  // Only the mark sits on the prototype: a copy that drops it still looks like an eligible main-session row.
  class SubagentRow { constructor(value: CaptureRow) { Object.assign(this, value); } get subagent() { return true as const; } }
  const records = () => window(f.capture.readBriefRecords().rows.map(value => value.excerpt.includes("a subagent") ? new SubagentRow(value) as unknown as CaptureRow : value));
  const report = await f.run({ records, recordKindShadow: { async observe(_id, record) { observed.push(record.text); }, finish() {} } });
  expect(report.records).toMatchObject({ found: 1, queued: 1, excluded: 1 });
  expect(observed).toEqual(["bounded writer lease avoids contention"]);
});

test("#1273 the retained lookup is skipped for an empty window and leaves the store usable when a visit throws", async () => {
  const f = fixture(), visits = spyOn(f.candidates, "visitRetained");
  expect((await f.run({ records: () => window([]) })).records).toMatchObject({ found: 0, queued: 0 });
  expect(visits).not.toHaveBeenCalled();
  for (const n of [1, 2]) f.candidates.put({ kind: "memory", project: f.project, noteKind: "finding", text: `kept ${n}` }, "public");
  expect(() => f.candidates.visitRetained(f.project, () => { throw new Error("stop"); })).toThrow("stop");
  f.candidates.put({ kind: "memory", project: f.project, noteKind: "finding", text: "kept 3" }, "public");
  const seen: string[] = [];
  f.candidates.visitRetained(f.project, candidate => { if (candidate.input.kind === "memory") seen.push(candidate.input.text); });
  expect(seen.sort()).toEqual(["kept 1", "kept 2", "kept 3"]);
});

test("#1197 each Record source is screened once", async () => {
  const f = fixture(), screened: string[] = [];
  f.stage(1, "amem: fail | src/sync.ts | checksum mismatch -> retry after a full resync");
  f.stage(2, "amem: finding | src/sync.ts | the cursor is per machine");
  const policy = { async screen(value: unknown) { const source = value as { event?: string; excerpt?: string }; if (source.event === "Record") screened.push(source.excerpt!); return true; }, screenStandalone() { return true; }, declinesPersonal() { return false; } };
  expect((await f.run({ policy: () => policy })).records).toMatchObject({ found: 2, queued: 2 });
  expect(screened.sort()).toEqual(["amem: fail | src/sync.ts | checksum mismatch -> retry after a full resync", "amem: finding | src/sync.ts | the cursor is per machine"]);
});

test("a group key already queued or already decided is not proposed again, and a partial window is reported", () => {
  const rows = [row(1, "amem: decision | src/writer.ts | bounded writer lease"), row(2, "amem: decision | src/other.ts | bounded reader lease")];
  const queued = recordCandidates(window(rows), "project", { queued: new Set([recordCandidates(window(rows), "project", empty).proposals[0]!.input.record!.key]), reviewed: new Set() });
  expect(queued.proposals.map(proposal => proposal.input.record!.anchors[0])).toEqual(["src/other.ts"]);
  expect(queued.counts.alreadyQueued).toBe(1);
  const reviewed = recordCandidates(window(rows, true), "project", { queued: new Set(), reviewed: new Set(rows.map((_, index) => recordCandidates(window(rows), "project", empty).proposals[index]!.input.record!.key)) });
  expect(reviewed.proposals).toEqual([]);
  expect(reviewed.counts).toMatchObject({ alreadyReviewed: 2, truncated: true });
});

test("consolidate proposes Record candidates, queues them once and leaves curated memory alone", async () => {
  const f = fixture();
  f.stage(1, "amem: decision | src/writer.ts | bounded writer lease avoids contention");
  f.stage(2, "amem: decision | src/writer.ts | bounded writer lease avoids contention", { session: session(9) });
  f.stage(3, "amem: fix | src/writer.ts#lease | lease deadline exceeded -> shorten the lease");
  f.stage(4, "amem: fail | src/capture.ts | writer starved under load -> retry after the queue drains");
  const before = f.store.list({ project: f.project });
  const first = await f.run(), again = await f.run();
  expect(first.records).toMatchObject({ found: 4, queued: 3, grouped: 1, refused: 0, excluded: 0, truncated: false });
  expect(first.candidates.map(row => row.action).sort()).toEqual(["record:decision", "record:fail", "record:finding"]);
  expect(again.records).toMatchObject({ found: 4, queued: 0, alreadyQueued: 3, alreadyReviewed: 0 });
  expect(again.candidates).toEqual([]);
  expect(f.candidates.list({ project: f.project })).toHaveLength(3);
  expect(f.store.list({ project: f.project })).toEqual(before);
});

test("accepting a fix and a fail Record candidate writes the decided kind and a labelled fail note", async () => {
  const f = fixture();
  f.stage(1, "amem: fix | src/writer.ts#lease | lease deadline exceeded -> shorten the lease");
  f.stage(2, "amem: fail | src/capture.ts | writer starved under load -> retry after the queue drains");
  const report = await f.run();
  const fix = report.candidates.find(row => row.action === "record:finding")!.id, fail = report.candidates.find(row => row.action === "record:fail")!.id;
  const fixed = f.candidates.accept(fix, f.acceptance);
  const note = f.store.get(fixed.noteId, f.project)!;
  expect(note.kind).toBe("finding");
  expect(note.title).toBe("fix: lease deadline exceeded -> shorten the lease");
  expect(note.about).toContain("path:src/writer.ts");
  expect(note.about).toContain("symbol:lease@src/writer.ts");

  const failed = f.candidates.accept(fail, f.acceptance), body = f.store.get(failed.noteId, f.project)!;
  expect(body.kind).toBe("fail");
  const labels = ["Approach: ", "Symptom: writer starved under load", "Cause: ", "Evidence: src/capture.ts", "Retry when: retry after the queue drains"];
  expect(labels.every(label => body.text.includes(`${label}\n`) || body.text.endsWith(label))).toBe(true);
  // #323: a Record candidate's capture sessions stay in its bound sources; none is inferred into origin, so the note gains no session edge.
  expect(body.about).toEqual(["path:src/capture.ts"]);
});

test("acceptance refuses with a named next step when the quoted row changed or was pruned", async () => {
  const f = fixture();
  f.stage(1, "amem: decision | src/writer.ts | bounded writer lease avoids contention");
  const [queued] = (await f.run()).candidates;
  f.rewrite(1, "amem: decision | src/writer.ts | bounded writer leases now share one deadline");
  expect(() => f.candidates.accept(queued!.id, f.acceptance)).toThrow("record source row changed since this candidate was queued; rerun `amem consolidate`");

  const second = fixture();
  second.stage(1, "amem: decision | src/writer.ts | bounded writer lease avoids contention");
  const [again] = (await second.run()).candidates;
  second.prune(1);
  expect(() => second.candidates.accept(again!.id, second.acceptance)).toThrow("record source row is missing (1 cited, pruned or forgotten from capture); reject this candidate");
});

test("a host with no capture read proposes no Record candidate and still consolidates", async () => {
  const f = fixture();
  f.stage(1, "amem: decision | src/writer.ts | bounded writer lease avoids contention");
  const report = await f.run({ records: undefined });
  expect(report.records).toBeUndefined();
  expect(f.candidates.list({ project: f.project })).toEqual([]);
});

test("recordSourceCheck asks only for the cited turns and answers from them", () => {
  const rows = [row(1, "amem: decision | src/writer.ts | bounded writer lease avoids contention")];
  const proposal = recordCandidates(window(rows), "project", empty).proposals[0]!;
  const asked: unknown[] = [];
  const check = recordSourceCheck((project, turns) => { asked.push({ project, turns }); return rows; });
  expect(check("project", proposal.input.record!)).toBe("present");
  // The window is never consulted: the check names the cited turn itself, so 32 newer Records cannot hide this one.
  expect(asked).toEqual([{ project: "project", turns: [{ session: session(1), at: at(1) }] }]);
  expect(recordSourceCheck(() => [])("project", proposal.input.record!)).toBe("missing");
  expect(recordSourceCheck(() => [row(1, "amem: decision | src/writer.ts | another lesson")])("project", proposal.input.record!)).toBe("changed");
});

test("a realistic volume proposes across sessions and acceptance outlives the brief window", async () => {
  const f = fixture();
  let n = 0;
  // Nine Records older than the window, then thirty inside it spread over four sessions (one path each, so one group
  // each), then the two shapes a person cares about: an empty-anchor decision and a fail with a recorded retry condition.
  for (let i = 0; i < 9; i++) f.stage(++n, `amem: decision | src/older-${i}.ts | older lesson ${i} stays outside the window`);
  for (let i = 0; i < 30; i++) f.stage(++n, `amem: decision | src/module-${i}.ts | lesson ${i} keeps the writer lease inside its budget`, { session: session(1 + i % 4) });
  f.stage(++n, "amem: decision | - | an empty anchor record keeps its own text");
  f.stage(++n, "amem: fail | src/capture.ts | writer starved under load -> retry after the queue drains");
  const report = await f.run();
  expect(report.records).toMatchObject({ found: 32, queued: 32, grouped: 0, refused: 0, excluded: 0, truncated: true });

  const inputOf = (id: string) => f.candidates.get(id, f.project)!.input;
  const fail = inputOf(report.candidates.find(row => row.action === "record:fail")!.id);
  expect(fail).toMatchObject({ kind: "fail", approach: "", symptom: "writer starved under load", cause: "", retryWhen: "retry after the queue drains" });
  const anchored = report.candidates.map(row => inputOf(row.id)).filter(input => input.kind === "memory" || input.kind === "fail")
    .filter(input => input.record!.anchors.length === 0);
  expect(anchored).toHaveLength(1);
  expect(anchored[0]).toMatchObject({ kind: "memory", text: "an empty anchor record keeps its own text" });

  // The oldest row inside the window is what a window-based recheck would lose first.
  const oldest = f.candidates.list({ project: f.project, limit: 500 }).find(candidate => {
    const input = candidate.input;
    return (input.kind === "memory" || input.kind === "fail") && input.record?.sources.some(source => source.at === at(10)) === true;
  })!;
  for (let i = 0; i < 33; i++) f.stage(++n, `amem: finding | src/later-${i}.ts | later lesson ${i} arrives after the candidate was queued`);
  expect(f.capture.readBriefRecords(32).rows.some(row => row.at === at(10))).toBe(false);

  // The row is out of the brief window and still in capture, so acceptance must read it as present, not as pruned.
  const accepted = f.candidates.accept(oldest.id, f.acceptance);
  expect(accepted.alreadyAccepted).toBe(false);
  expect(f.store.get(accepted.noteId, f.project)!.text).toContain("lesson 0 keeps the writer lease inside its budget");
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "amem-record-candidates-")), project = "project";
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "machine.json"), JSON.stringify({ id: "a".repeat(16), label: "fixture" }), { mode: 0o600 });
  let now = recordTimeOrigin;
  const store = new MemoryStore({ memoryDir: root, deferPromotions: true, screen: () => "promote", now: () => now++ }),
    candidates = new CandidateStore({ memoryDir: root }), capture = new CaptureStore({ memoryDir: root, project });
  cleanup.push(() => store.close(), () => candidates.close(), () => capture.close());
  const ids = new Map<number, number>(), read = () => capture.readBriefRecords();
  const edit = (sql: string, ...values: (string | number)[]) => { const db = new Database(join(capture.dir, "capture.db")); try { db.query(sql).run(...values); } finally { db.close(); } };
  const options: ConsolidationOptions = { project, actor: "person", policy: () => createStandalonePolicy(), policyVersion: () => "fixed" };
  const acceptance = { project, actor: "person" as const, verdict: "public" as const, store, policy: () => true,
    recordSource: recordSourceCheck(recordCaptureLookup(root, root)) };
  return { root, project, store, candidates, capture, acceptance,
    stage(n: number, excerpt: string, extra: { session?: string } = {}) {
      const anchors = /^amem: [^|]+ \| ([^|]+) \|/.exec(excerpt)![1]!.trim();
      const result = capture.append({ project, agent: "claude", event: "Record", excerpt, paths: anchors === "-" ? [] : anchors.split(",").map(anchor => anchor.trim()),
        at: at(n), session: extra.session ?? session(n) });
      if (!("id" in result)) throw new Error("fixture staging spooled instead of writing");
      ids.set(n, result.id);
    },
    rewrite(n: number, excerpt: string) { edit("UPDATE rows SET excerpt = ? WHERE id = ?", excerpt, ids.get(n)!); },
    prune(n: number) { edit("DELETE FROM rows WHERE id = ?", ids.get(n)!); },
    run(extra: Partial<ConsolidationOptions> = {}) {
      return proposeConsolidation(store, candidates, { ...options, records: read, ...extra });
    },
  };
}

test("record-kind shadow is opt-in, receives only raw kind/text, and leaves candidate and capture bytes identical", async () => {
  const now = spyOn(Date, "now").mockReturnValue(recordTimeOrigin + 86_400_000);
  const baseline = fixture(), shadowed = fixture();
  try {
    const record = "amem: fix | src/writer.ts#lease | deadline exceeded -> shorten the lease";
    baseline.stage(1, record); shadowed.stage(1, record);
    const fileBytes = (file: string, label: string): unknown[] => {
      const stat = lstatSync(file);
      if ((stat.mode & 0o170000) !== 0o40000) return [[label, readFileSync(file).toString("base64")]];
      return [[label, readdirSync(file).sort().flatMap(name => fileBytes(join(file, name), label + "/" + name))]];
    };
    const captureBefore = fileBytes(shadowed.capture.dir, "capture");
    const neverFetch = async () => { throw new Error("off mode must not fetch"); };
    expect(recordKindShadow(baseline.root, { recordKind: "off" }, neverFetch)).toBeUndefined();
    const old = await baseline.run();
    const observer = recordKindShadow(shadowed.root, { recordKind: "shadow" }, async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(url).toBe("http://127.0.0.1:8740/v1/systemone");
      expect(body).toEqual({ questions: { decision: { type: "choice", instructions: "Choose the best record kind for this text.",
        criteria: { decision: null, fix: null, fail: null, contract: null, finding: null } } },
        state: "deadline exceeded -> shorten the lease", adec: { questionId: "amem.kind.v1", current: "fix" } });
      return Response.json({ answers: { decision: { type: "choice", choice: "finding", probabilities: { finding: 1 }, confidence: 1 } },
        adec: { id: "e".repeat(32), questionId: "amem.kind.v1", choice: "finding", abstain: false } });
    });
    expect(observer).toBeDefined();
    const enabled = await shadowed.run({ recordKindShadow: observer });
    const candidateId = enabled.candidates.find(row => row.action.startsWith("record:"))!.id;
    expect(readRecordKindShadowStatus(shadowed.root, true)).toMatchObject({ lastRun: { sent: 1, failed: 0, abstained: 0 } });
    const sidecar = JSON.parse(readFileSync(join(shadowed.root, ".record-kind-shadow", candidateId + ".json"), "utf8"));
    expect(sidecar).toEqual({ decisionId: "e".repeat(32), kind: "fix" });
    expect(enabled.candidates).toEqual(old.candidates);
    expect(fileBytes(join(baseline.root, "candidates.db"), "candidates.db")).toEqual(fileBytes(join(shadowed.root, "candidates.db"), "candidates.db"));
    expect(fileBytes(shadowed.capture.dir, "capture")).toEqual(captureBefore);
    const baselineAccepted = baseline.candidates.accept(enabled.candidates.find(row => row.action.startsWith("record:"))!.id, baseline.acceptance);
    const shadowAccepted = shadowed.candidates.accept(enabled.candidates.find(row => row.action.startsWith("record:"))!.id, shadowed.acceptance);
    expect(shadowAccepted.noteId).toBe(baselineAccepted.noteId);
    expect(fileBytes(join(baseline.store.dir, "log"), "log")).toEqual(fileBytes(join(shadowed.store.dir, "log"), "log"));
  } finally { now.mockRestore(); }
});

test("shadow observer failures are fail-open, and a PII row never reaches the decider", async () => {
  const failed = fixture();
  failed.stage(1, "amem: decision | src/writer.ts | a bounded writer lease helps");
  let finished = 0;
  const result = await failed.run({ recordKindShadow: { async observe() { throw Error("shadow unavailable"); }, finish() { finished++; } } });
  expect(result.records?.queued).toBe(1);
  expect(failed.candidates.list({ project: failed.project })).toHaveLength(1);
  expect(finished).toBe(1);

  const denied = fixture(); denied.stage(1, "amem: decision | src/writer.ts | contact person@example.com about the lease");
  let observe = 0;
  const transport = recordKindShadow(denied.root, { recordKind: "shadow" }, async () => {
    observe++;
    throw new Error("PII source reached the decider");
  });
  const policy = {
    async screen() { return true; },
    screenStandalone(value: unknown) {
      return typeof value !== "string" || !value.includes("person@example.com");
    },
    declinesPersonal() { return false; },
  };
  const response = await denied.run({ policy: () => policy, recordKindShadow: transport });
  expect(response.records?.queued).toBe(1);
  expect(denied.candidates.list({ project: denied.project })).toHaveLength(1);
  expect(observe).toBe(0);
});

// A pruned row must also disappear from the window the acceptance recheck reads, so the two agree.
test("a pruned row is gone from the read-only window the acceptance recheck opens", () => {
  const f = fixture();
  f.stage(1, "amem: decision | src/writer.ts | bounded writer lease avoids contention");
  expect(f.capture.readBriefRecords().rows).toHaveLength(1);
  f.prune(1);
  const reopened = new CaptureStore({ memoryDir: f.root, project: f.project, readOnly: true, recentReadRows: true, maxReadRows: 32 });
  try { expect(reopened.readBriefRecords().rows).toEqual([]); } finally { reopened.close(); }
  // The candidate input stays JSON round-trippable: a binding is stored with the candidate, not inferred at acceptance.
  const proposal = recordCandidates(window([row(1, "amem: decision | src/writer.ts | bounded writer lease avoids contention")]), "project", empty).proposals[0]!.input;
  const stored = JSON.parse(JSON.stringify(proposal)) as { record?: { sources: unknown[] } };
  expect(stored.record!.sources).toHaveLength(1);
});
