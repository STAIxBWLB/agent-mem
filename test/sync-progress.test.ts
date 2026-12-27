import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SyncProgress, readSyncStatus, renderSyncProgress, renderSyncStatus, syncProgressSidecar, syncStatusSnapshot, SYNC_PROGRESS_DIR, type SyncProgressSnapshot } from "../src/memory/sync-progress.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });
function home() { const dir = mkdtempSync(join(tmpdir(), "amem-sync-progress-")); chmodSync(dir, 0o700); cleanup.push(() => rmSync(dir, { recursive: true, force: true })); return dir; }
function clocks() { const clock = { wall: 1_000_000, mono: 0 }; return { clock, now: () => clock.wall, mono: () => clock.mono }; }

test("a phase is reported at once; unit updates are rate-limited; a heartbeat never advances work", () => {
  const { clock, now, mono } = clocks(), seen: SyncProgressSnapshot[] = [];
  const progress = new SyncProgress({ sink: s => seen.push(s), intervalMs: 1000, now, mono, operationId: "a".repeat(16) });
  expect(seen).toHaveLength(1); expect(seen[0]).toMatchObject({ phase: "writer-verification", state: "running", elapsedMs: 0 });
  clock.mono = 10; clock.wall += 10; progress.phase("policy-evaluation", "rows", 1131);
  expect(seen.at(-1)).toMatchObject({ phase: "policy-evaluation", unit: "rows", completed: 0, total: 1131, attempt: 1 });
  for (let index = 0; index < 419; index++) { clock.mono += 1; clock.wall += 1; progress.advance(); }
  expect(seen).toHaveLength(2);
  clock.mono += 1000; clock.wall += 1000; progress.advance();
  expect(seen.at(-1)).toMatchObject({ completed: 420, total: 1131 });
  const work = seen.at(-1)!.lastWorkProgressUnixMs;
  clock.mono += 5000; clock.wall += 5000; progress.alive();
  expect(seen.at(-1)).toMatchObject({ completed: 420, lastWorkProgressUnixMs: work, lastAliveUnixMs: work + 5000 });
  const line = renderSyncProgress(seen.at(-1)!, clock.wall + 1000);
  expect(line).toBe("amem sync: policy evaluation: 420/1131 rows; elapsed 6s; last work progress 6s ago"); expect(line).not.toContain("%");
});

test("a re-entered phase gets a new attempt identity; terminal state is final; a throwing sink is dropped", () => {
  const { now, mono } = clocks(), seen: SyncProgressSnapshot[] = []; let calls = 0;
  const progress = new SyncProgress({ sink: s => { seen.push(s); if (++calls === 4) throw Error("observer failure"); }, intervalMs: 0, now, mono });
  progress.phase("journal", "records", 3); progress.advance(); progress.phase("journal", "records", 3);
  expect(seen.at(-1)).toMatchObject({ phase: "journal", attempt: 2, completed: 0 });
  progress.finish("failed", "unavailable"); progress.finish("succeeded"); progress.advance();
  expect(calls).toBe(4); expect(progress.snapshot()).toMatchObject({ state: "failed", cause: "unavailable" });
});

test("#1222 a lock wait remains readable to status readers with the original phase list", () => {
  const dir = home(), operationId = "a".repeat(16), file = join(dir, SYNC_PROGRESS_DIR, operationId + ".json");
  const progress = new SyncProgress({ sink: syncProgressSidecar(dir, { pid: process.pid }), operationId });
  progress.phase("remote-verification");
  progress.lockWait(true);
  expect(progress.snapshot()).toMatchObject({ phase: "remote-verification", lockWait: true });
  expect(renderSyncStatus(readSyncStatus(dir))).toContain("lock wait");
  progress.skipBusy();
  const stored = JSON.parse(readFileSync(file, "utf8"));
  expect(stored).toMatchObject({ phase: "remote-verification", lockWait: true, skipped: "busy" });
  expect(readSyncStatus(dir).operations[0]).toMatchObject({ phase: "remote-verification", lockWait: true, skipped: "busy" });
  writeFileSync(file, JSON.stringify({ ...stored, lockWait: "untrusted" }));
  expect(readSyncStatus(dir)).toEqual({ operations: [], malformed: 1 });
});

test("#1222 a lock wait preserves the enclosing attempt, elapsed time and last real unit", () => {
  const { clock, now, mono } = clocks(), seen: SyncProgressSnapshot[] = [];
  const progress = new SyncProgress({ sink: event => seen.push(event), now, mono });
  progress.phase("dependency-decisions", "rows", 4); progress.advance(3);
  const lastWork = clock.wall;
  clock.wall += 20; clock.mono += 20; progress.lockWait(true);
  expect(seen.at(-1)).toMatchObject({ lockWait: true, completed: 3, lastWorkProgressUnixMs: lastWork });
  clock.wall += 50; clock.mono += 50; progress.lockWait(false);
  expect(seen.at(-1)).not.toHaveProperty("lockWait");
  expect(seen.at(-1)).toMatchObject({ phase: "dependency-decisions", attempt: 1, phaseElapsedMs: 70, completed: 3, total: 4, lastWorkProgressUnixMs: lastWork });
});

test("sidecars keep one file per operation, and status reports a dead running owner as interrupted, never success", () => {
  const dir = home(), alive = { pid: process.pid }, dead = { pid: 2 ** 22 + 12345 };
  const a = new SyncProgress({ sink: syncProgressSidecar(dir, alive), intervalMs: 0, operationId: "1".repeat(16) });
  const b = new SyncProgress({ sink: syncProgressSidecar(dir, dead), intervalMs: 0, operationId: "2".repeat(16) });
  a.phase("policy-evaluation", "rows", 10); a.advance(4); b.phase("import"); a.finish("succeeded");
  expect(readdirSync(join(dir, SYNC_PROGRESS_DIR)).sort()).toEqual(["1".repeat(16) + ".json", "2".repeat(16) + ".json"]);
  const report = readSyncStatus(dir, Date.now(), pid => pid === dead.pid ? "gone" : "live");
  const byId = new Map(report.operations.map(row => [row.operationId, row]));
  expect(byId.get("1".repeat(16))).toMatchObject({ state: "succeeded" }); expect(byId.get("2".repeat(16))).toMatchObject({ state: "interrupted", phase: "import", ownerLiveness: "gone" });
  const text = renderSyncStatus(report); expect(text).toContain("interrupted in import"); expect(text).toContain("not a successful sync");
});

test("malformed, oversized or injected sidecars are counted, never rendered; a missing directory reports nothing", () => {
  const dir = home(); expect(readSyncStatus(dir)).toEqual({ operations: [], malformed: 0 });
  mkdirSync(join(dir, SYNC_PROGRESS_DIR), { mode: 0o700 });
  writeFileSync(join(dir, SYNC_PROGRESS_DIR, "3".repeat(16) + ".json"), "{not json", { mode: 0o600 });
  writeFileSync(join(dir, SYNC_PROGRESS_DIR, "4".repeat(16) + ".json"), JSON.stringify({ schema: "agent-mem.sync-progress/v1", operationId: "4".repeat(16), state: "running", phase: "import\u001b[2J" }), { mode: 0o600 });
  writeFileSync(join(dir, SYNC_PROGRESS_DIR, "5".repeat(16) + ".json"), "x".repeat(5000), { mode: 0o600 });
  const report = readSyncStatus(dir); expect(report).toEqual({ operations: [], malformed: 3 });
  expect(renderSyncStatus(report)).toBe("no placement sync operation recorded (3 unreadable status files ignored)");
});

test("status is read-only and bounded to the newest operations", () => {
  const dir = home();
  for (let index = 0; index < 12; index++) new SyncProgress({ sink: syncProgressSidecar(dir, { pid: process.pid }), intervalMs: 0, operationId: index.toString(16).padStart(16, "0") }).finish("succeeded");
  const before = readdirSync(join(dir, SYNC_PROGRESS_DIR)).sort(); expect(before.length).toBeLessThanOrEqual(8);
  expect(readSyncStatus(dir).operations.length).toBeLessThanOrEqual(8); expect(readdirSync(join(dir, SYNC_PROGRESS_DIR)).sort()).toEqual(before);
});

test("#426: a failed operation records its refusal category in the sidecar and amem sync --status shows it; a tampered category is rejected", () => {
  const dir = home(), { now, mono } = clocks();
  const progress = new SyncProgress({ sink: syncProgressSidecar(dir), intervalMs: 0, now, mono, operationId: "c".repeat(16) });
  progress.phase("remote-verification"); progress.finish("failed", "unavailable", "remote");
  const report = readSyncStatus(dir, now());
  expect(report.operations[0]).toMatchObject({ state: "failed", cause: "unavailable", category: "remote", phase: "remote-verification" });
  expect(renderSyncStatus(report, now())).toContain("failed (unavailable, remote) in remote verification");
  const ok = new SyncProgress({ sink: () => {}, now, mono }); ok.finish("succeeded", undefined, "lock");
  const file = join(dir, SYNC_PROGRESS_DIR, `${"c".repeat(16)}.json`), saved = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...saved, category: "\u001b[31m/etc/passwd" }), { mode: 0o600 });
  expect(readSyncStatus(dir, now()).operations).toHaveLength(0);
});

test("the frozen 0.28.2 status reader accepts additive inventory and writer refusal data", async () => {
  // Fixture is the verbatim v0.28.2 reader (`git show v0.28.2:src/memory/sync-progress.ts` and its two imports).
  const old = await import("./fixtures/sync-progress-0.28.2/sync-progress.ts");
  const dir = home(), sink = syncProgressSidecar(dir, { pid: process.pid });
  const progress = new SyncProgress({ sink: snapshot => sink(syncStatusSnapshot(snapshot, { causeClass: "missing", rootCategory: "running CLI" })),
    intervalMs: 0, operationId: "3".repeat(16) });
  progress.inventory({ publications: 2, completed: 1, realms: 3, outcomes: [{ realm: "user", outcome: "committed" }, { realm: "a".repeat(16), outcome: "not-local" }] });
  const current = readSyncStatus(dir, Date.now(), () => "live");
  expect(current.operations[0]?.inventory?.outcomes).toContainEqual({ realm: "a".repeat(16), outcome: "not-local" });
  progress.finish("failed", "unavailable", "writer-pin");
  const report = old.readSyncStatus(dir, Date.now(), () => "live");
  expect(report.malformed).toBe(0); expect(report.operations).toHaveLength(1);
  expect(report.operations[0]).toMatchObject({ operationId: "3".repeat(16), state: "failed", cause: "unavailable", category: "writer-pin" });
  expect(report.operations[0]).not.toHaveProperty("writerRefusal");
  expect(old.renderSyncStatus(report)).toContain("failed (unavailable, writer-pin) in writer verification");
});


test("#450: deferred failure retains category until all inventory outcomes are recorded", () => {
  const dir = home(), progress = new SyncProgress({ sink: syncProgressSidecar(dir), intervalMs: 0 });
  progress.deferFinish(true);
  progress.finish("failed", "unavailable", "remote");
  expect(progress.snapshot().state).toBe("running");
  progress.inventory({ publications: 2, completed: 1, realms: 3, outcomes: [
    { realm: "user", outcome: "committed" }, { realm: "a".repeat(16), outcome: "failed" }, { realm: "b".repeat(16), outcome: "not-run" },
  ] });
  progress.deferFinish(false);
  expect(readSyncStatus(dir).operations[0]).toMatchObject({ state: "failed", cause: "unavailable", category: "remote", inventory: { completed: 1, outcomes: [
    { realm: "user", outcome: "committed" }, { realm: "a".repeat(16), outcome: "failed" }, { realm: "b".repeat(16), outcome: "not-run" },
  ] } });
});


test("#613: writer refusal survives a deferred terminal snapshot, and malformed writer data drops the record", () => {
  const dir = home(), sink = syncProgressSidecar(dir);
  const writerRefusal = { causeClass: "changed", rootCategory: "running CLI" } as const;
  const progress = new SyncProgress({ sink: snapshot => sink(syncStatusSnapshot(snapshot, writerRefusal)), operationId: "a".repeat(16) });
  progress.deferFinish(true);
  progress.finish("failed", "unavailable", "writer-pin");
  expect(readSyncStatus(dir).operations[0]).not.toHaveProperty("writerRefusal");
  progress.deferFinish(false);
  expect(readSyncStatus(dir).operations[0]).toMatchObject({ state: "failed", cause: "unavailable", category: "writer-pin", writerRefusal });
  const file = join(dir, SYNC_PROGRESS_DIR, "a".repeat(16) + ".json");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  for (const tampered of [null, [], "changed", { causeClass: "wrong", rootCategory: "running CLI" },
    { causeClass: "missing", rootCategory: "wrong" }, { ...writerRefusal, detail: "private path" }, { causeClass: "missing" }]) {
    writeFileSync(file, JSON.stringify({ ...saved, writerRefusal: tampered }));
    expect(readSyncStatus(dir)).toEqual({ operations: [], malformed: 1 });
  }
  writeFileSync(file, JSON.stringify({ ...saved, state: "succeeded" }));
  expect(readSyncStatus(dir)).toEqual({ operations: [], malformed: 1 });
});

test("#613: success and cancellation omit writer refusal even if a proof failed earlier", () => {
  for (const state of ["succeeded", "cancelled"] as const) {
    const progress = new SyncProgress({ sink: () => {} });
    progress.finish(state, state === "cancelled" ? "cancelled" : undefined);
    expect(syncStatusSnapshot(progress.snapshot(), { causeClass: "unavailable", rootCategory: "writer renewal" })).not.toHaveProperty("writerRefusal");
  }
});

test("#613: a full inventory plus writer refusal fits 4 KiB, and an oversized update preserves the prior record", () => {
  const dir = home(), number = Number.MAX_SAFE_INTEGER;
  const sink = syncProgressSidecar(dir, { pid: number, signature: "\\".repeat(256) });
  const progress = new SyncProgress({ sink: snapshot => sink(syncStatusSnapshot(snapshot, { causeClass: "unavailable", rootCategory: "declared writer" })),
    now: () => number, mono: () => 0, operationId: "b".repeat(16) });
  progress.inventory({ publications: number, completed: number, realms: number,
    outcomes: Array.from({ length: 33 }, (_, index) => ({ realm: index.toString(16).padStart(16, "0"), outcome: "not-needed" })) });
  progress.counts({ permitted: number, local: number, declined: number, held: number });
  progress.finish("failed", "unavailable", "writer-pin");
  const file = join(dir, SYNC_PROGRESS_DIR, "b".repeat(16) + ".json"), before = readFileSync(file);
  expect(before.byteLength).toBeLessThanOrEqual(4096);
  expect(readSyncStatus(dir).operations[0]?.inventory?.outcomes).toHaveLength(32);
  expect(readSyncStatus(dir).operations[0]?.writerRefusal).toEqual({ causeClass: "unavailable", rootCategory: "declared writer" });
  const oversized = { ...progress.snapshot(), padding: "x".repeat(5000) };
  expect(() => sink(oversized)).toThrow("sync status exceeds its byte bound");
  expect(readFileSync(file)).toEqual(before);
});

test("#806: failed status names a category and both CLI versions accept a busy skip", () => {
  const dir = home();
  const failed = new SyncProgress({ sink: syncProgressSidecar(dir) });
  failed.finish("failed", "unavailable");
  const skip = new SyncProgress({ sink: syncProgressSidecar(dir) });
  skip.lockWait(true); skip.skipBusy();
  const current = readSyncStatus(dir);
  expect(current.malformed).toBe(0);
  expect(current.operations).toContainEqual(expect.objectContaining({ operationId: failed.operationId, state: "failed", category: "other" }));
  const skipped = current.operations.find(row => row.operationId === skip.operationId);
  expect(skipped).toMatchObject({ state: "cancelled", lockWait: true, skipped: "busy" });
  expect(skipped?.cause).toBeUndefined();
  expect(renderSyncStatus(current)).toContain("skipped (busy)");

  const runCli = (entry: string, ...args: string[]) => {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, entry), ...args], {
      cwd: dir, env: { PATH: process.env.PATH, HOME: dir, AMEM_HOME: dir }, stdout: "pipe", stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString();
  };
  const currentEntry = "../bin/amem.js", oldEntry = "../node_modules/@staix/agent-mem-v0530/bin/amem.js";
  expect(runCli(currentEntry, "sync", "--status")).toContain("skipped (busy)");
  const old = JSON.parse(runCli(oldEntry, "sync", "--status", "--json"));
  expect(old.malformed).toBe(0);
  expect(old.operations).toHaveLength(2);
  expect(old.operations.find((row: { operationId: string }) => row.operationId === skip.operationId)).toMatchObject({ state: "cancelled" });
  for (const entry of [currentEntry, oldEntry]) {
    const doctor = JSON.parse(runCli(entry, "doctor", "--json"));
    expect(doctor.sections.cadence).toMatchObject({ status: "ok", sync: { failures: 0 } });
  }
});

function statusRun(dir: string) {
  const { clock, now, mono } = clocks();
  const run = () => {
    clock.wall += 1000;
    return new SyncProgress({ sink: syncProgressSidecar(dir, { pid: process.pid }), now, mono });
  };
  return { run, now };
}

test("#1217: reserve the latest refusal in both pruning and the eight-row view with live owners", () => {
  const dir = home(), { run, now } = statusRun(dir);
  const failure = run();
  failure.finish("failed", "bound", "size-bound");
  for (let i = 0; i < 9; i++) run().skipBusy();
  const names = () => readdirSync(join(dir, SYNC_PROGRESS_DIR));
  expect(names()).toHaveLength(8);
  expect(names()).toContain(`${failure.operationId}.json`);
  // Live owners may exceed the pruning limit. Both live and interrupted rows rank above the old failure.
  for (let i = 0; i < 8; i++) run();
  run().skipBusy();
  expect(names().length).toBeGreaterThan(8);
  for (const state of ["live", "gone"] as const) {
    const report = readSyncStatus(dir, now(), () => state);
    expect(report.operations).toHaveLength(8);
    expect(report.operations.at(-1)).toMatchObject({ operationId: failure.operationId, cause: "bound" });
    expect(report.operations.some(row => row.state === (state === "live" ? "running" : "interrupted"))).toBe(true);
  }
});

test("#1217: a future success cannot displace a current refusal, even with a reused sidecar", () => {
  const dir = home(), sink = syncProgressSidecar(dir, { pid: process.pid });
  const { run, now } = statusRun(dir), failure = run();
  failure.finish("failed", "bound", "size-bound");
  new SyncProgress({ sink, now: () => Date.now() + 60_000 }).finish("succeeded");
  for (let i = 0; i < 12; i++) new SyncProgress({ sink, now: () => now() + i + 1 }).skipBusy();
  expect(readdirSync(join(dir, SYNC_PROGRESS_DIR))).toHaveLength(8);
  expect(readSyncStatus(dir).operations.at(-1)?.operationId).toBe(failure.operationId);
});

for (const outcome of ["succeeded", "failed", "cancelled"] as const) test(`#1217: a newer ${outcome} outcome releases the refusal slot`, () => {
  const dir = home(), { run, now } = statusRun(dir);
  const failure = run();
  failure.finish("failed", "bound", "size-bound");
  run().finish(outcome);
  for (let i = 0; i < 12; i++) run().skipBusy();
  const names = readdirSync(join(dir, SYNC_PROGRESS_DIR));
  expect(names).toHaveLength(8);
  expect(names).not.toContain(`${failure.operationId}.json`);
  expect(readSyncStatus(dir, now()).operations.every(row => row.skipped === "busy")).toBe(true);
});

/** #916: one holder starts, eight busy skips start and finish while it runs, then the holder ends with `end`. Deterministic clocks. */
function overlapping(dir: string, end: (p: SyncProgress) => void, clock = { wall: 2_000_000 }) {
  const now = () => clock.wall, sink = syncProgressSidecar(dir, { pid: process.pid }), id = (n: number) => n.toString(16).padStart(16, "0");
  const holder = new SyncProgress({ sink, intervalMs: 0, now, mono: now, operationId: "f".repeat(16) });
  holder.phase("source-capture");
  for (let index = 0; index < 8; index++) { clock.wall += 1000; new SyncProgress({ sink, intervalMs: 0, now, mono: now, operationId: id(index + 1) }).skipBusy(); }
  const during = readSyncStatus(dir, clock.wall, () => "live");
  clock.wall += 1000; end(holder);
  return { during, clock, id };
}
for (const [label, end, state] of [
  ["success", (p: SyncProgress) => p.finish("succeeded"), "succeeded"],
  ["failure with category", (p: SyncProgress) => p.finish("failed", "unavailable", "writer-pin"), "failed"],
  ["ordinary cancellation", (p: SyncProgress) => p.finish("cancelled", "cancelled"), "cancelled"],
] as const) test(`#916: a holder that finishes after eight overlapping busy skips stays first with seven skips (${label})`, () => {
  const dir = home(), { during, clock } = overlapping(dir, end);
  expect(during.operations).toHaveLength(8);
  expect(during.operations[0]).toMatchObject({ operationId: "f".repeat(16), state: "running" });
  const files = readdirSync(join(dir, SYNC_PROGRESS_DIR)).sort(), bytes = files.map(name => readFileSync(join(dir, SYNC_PROGRESS_DIR, name), "utf8"));
  const after = readSyncStatus(dir, clock.wall);
  expect(after.operations).toHaveLength(8);
  expect(after.operations[0]).toMatchObject({ operationId: "f".repeat(16), state });
  if (state === "failed") expect(after.operations[0]!.category).toBe("writer-pin");
  expect(after.operations.slice(1).every(op => op.skipped === "busy")).toBe(true);
  // Stable and read-only: repeated reads return the same ids, files are unchanged, and JSON and human output agree on order.
  expect(readSyncStatus(dir, clock.wall).operations.map(op => op.operationId)).toEqual(after.operations.map(op => op.operationId));
  expect(readdirSync(join(dir, SYNC_PROGRESS_DIR)).sort()).toEqual(files);
  expect(files.map(name => readFileSync(join(dir, SYNC_PROGRESS_DIR, name), "utf8"))).toEqual(bytes);
  const text = renderSyncStatus(after, clock.wall), order = after.operations.map(op => text.indexOf(op.operationId));
  expect(order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1]!))).toBe(true);
});

test("#916: a later completion ranks ahead; eight newer finished operations still evict the holder", () => {
  const dir = home(), { clock, id } = overlapping(dir, p => p.finish("succeeded")), sink = syncProgressSidecar(dir, { pid: process.pid }), now = () => clock.wall;
  clock.wall += 1000; new SyncProgress({ sink, intervalMs: 0, now, mono: now, operationId: "e".repeat(16) }).finish("succeeded");
  expect(readSyncStatus(dir, clock.wall).operations.slice(0, 2).map(op => op.operationId)).toEqual(["e".repeat(16), "f".repeat(16)]);
  for (let index = 0; index < 8; index++) { clock.wall += 1000; new SyncProgress({ sink, intervalMs: 0, now, mono: now, operationId: id(0x100 + index) }).finish("succeeded"); }
  expect(readSyncStatus(dir, clock.wall).operations.map(op => op.operationId)).not.toContain("f".repeat(16));
});

test("#916: on equal last observation a real outcome precedes a busy skip, then newer start, then operation id", () => {
  const dir = home(), sink = syncProgressSidecar(dir, { pid: process.pid }), clock = { wall: 3_000_000 }, now = () => clock.wall;
  const real = new SyncProgress({ sink, intervalMs: 0, now, mono: now, operationId: "a".repeat(16) });
  clock.wall += 10; const twinA = new SyncProgress({ sink, intervalMs: 0, now, mono: now, operationId: "c".repeat(16) }), twinB = new SyncProgress({ sink, intervalMs: 0, now, mono: now, operationId: "d".repeat(16) });
  clock.wall += 5; const skip = new SyncProgress({ sink, intervalMs: 0, now, mono: now, operationId: "b".repeat(16) }); // newer start than c and d
  clock.wall += 5; skip.skipBusy(); real.finish("succeeded"); twinB.skipBusy(); twinA.skipBusy();
  // All four end at the same instant: the real outcome first, then the newer-started skip b, then c and d (same start) by operation id.
  expect(readSyncStatus(dir, clock.wall).operations.map(op => op.operationId)).toEqual(["a".repeat(16), "b".repeat(16), "c".repeat(16), "d".repeat(16)]);
});

test("#916: an unknown owner stays running and first; an exited owner is interrupted and ranks by its last observation", () => {
  const dir = home(), clock = { wall: 4_000_000 }, now = () => clock.wall, unknownOwner = { pid: 2 ** 22 + 1 }, goneOwner = { pid: 2 ** 22 + 2 };
  const unknown = new SyncProgress({ sink: syncProgressSidecar(dir, unknownOwner), intervalMs: 0, now, mono: now, operationId: "1".repeat(16) }); unknown.phase("import");
  clock.wall += 1000; const gone = new SyncProgress({ sink: syncProgressSidecar(dir, goneOwner), intervalMs: 0, now, mono: now, operationId: "2".repeat(16) }); gone.phase("journal");
  clock.wall += 1000; new SyncProgress({ sink: syncProgressSidecar(dir, { pid: process.pid }), intervalMs: 0, now, mono: now, operationId: "3".repeat(16) }).skipBusy();
  clock.wall += 1000; gone.alive(); // observed after the skip finished
  writeFileSync(join(dir, SYNC_PROGRESS_DIR, "9".repeat(16) + ".json"), "{not json", { mode: 0o600 });
  const report = readSyncStatus(dir, clock.wall, pid => pid === unknownOwner.pid ? "unknown" : pid === goneOwner.pid ? "gone" : "live");
  expect(report.malformed).toBe(1);
  expect(report.operations.map(op => [op.operationId, op.state])).toEqual([["1".repeat(16), "running"], ["2".repeat(16), "interrupted"], ["3".repeat(16), "cancelled"]]);
});
