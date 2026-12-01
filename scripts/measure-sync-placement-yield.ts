/** Opt-in isolated #462 measurement. No real home, host policy, network or model is used. */
import { createHash } from "node:crypto";
import { appendFileSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "../src/cli.ts";
import { entryId } from "../src/memory/store.ts";
import { shardDir } from "../src/memory/shard.ts";
import { syncMemory } from "../src/memory/sync.ts";
import { SyncProgress } from "../src/memory/sync-progress.ts";
import { measureSyncPlacementWriters } from "../src/memory/sync-placement-writers.ts";
import { SegmentReader } from "../src/memory/bridge.ts";
import { createPlacementInspectionFixture, inspectionNote } from "../test/fakes/sync-placement-inspection.ts";

const runLarge = process.argv.includes("--run-large"), runV1 = process.argv.includes("--run-v1"), runPair = process.argv.includes("--pair");
const attribute = process.argv.includes("--attribute");
const gapsOut = process.argv.find(value => value.startsWith("--gaps-out="))?.slice("--gaps-out=".length);
// #462: the reported floor, so a stretch that dropped under the 250 ms bound can still be named and attributed.
const gapFloor = Number(process.argv.find(value => value.startsWith("--gap-ms="))?.slice("--gap-ms=".length) ?? 250);
if (!runLarge && !runV1 && !runPair) throw Error("Pass --run-large, --run-v1 or --pair to run an isolated placement measurement.");
if (runPair && attribute) throw Error("--pair records no CPU-profile gap windows; run --run-large --attribute --gaps-out=<file> for attribution.");
const rowsArg = process.argv.find(value => value.startsWith("--rows="))?.slice("--rows=".length);
if (rowsArg !== undefined && !/^[1-9][0-9]{0,6}$/.test(rowsArg)) throw Error(`--rows must be a positive whole number up to 9999999, not ${JSON.stringify(rowsArg)}.`);
if (attribute && !gapsOut) throw Error("--attribute requires --gaps-out=<file> to hold the #470 gap windows.");
if (runV1) {
  const legacy = await createPlacementInspectionFixture({ seed(store, project) {
    const first = store.note(inspectionNote("isolated seed", project));
    const log = join(store.profile.home, "log", readdirSync(join(store.profile.home, "log")).find(name => name.endsWith(".jsonl"))!);
    const { id: _id, ...template } = JSON.parse(readFileSync(log, "utf8").trim());
    let rows = "";
    for (let i = 1; i < 150; i++) { const body = { ...template, text: `synthetic row ${i}` }; rows += JSON.stringify({ ...body, id: entryId(body) }) + "\n"; }
    appendFileSync(log, rows); return { first };
  } });
  try {
    let last = performance.now(), maximum = 0, callbacks = 0;
    const sample = () => { const now = performance.now(); maximum = Math.max(maximum, now - last); last = now; };
    const timer = setInterval(sample, 10), progress = new SyncProgress({ intervalMs: 0, sink: snapshot => {
      if (snapshot.phase === "journal" && snapshot.unit === "records") {
        callbacks++; const end = performance.now() + 3; while (performance.now() < end) { /* isolated synchronous per-record cost */ }
      }
    } });
    let result;
    try { result = await syncMemory(legacy.store, { ...legacy.opts(), progress }); await new Promise<void>(resolve => setImmediate(resolve)); sample(); }
    finally { clearInterval(timer); }
    console.log(JSON.stringify({ fixture: "isolated v1 journal; synthetic 3ms progress callback", rows: 150, callbacks, maximumGapMs: Math.round(maximum * 100) / 100, ok: result.ok }));
    if (!result.ok || callbacks < 100 || maximum >= 250) throw Error("The v1 journal loop did not meet the fixture's 250ms bound.");
  } finally { legacy.close(); }
}
if (runLarge || runPair) {
const ROWS = rowsArg !== undefined ? Number(rowsArg) : runPair ? 4000 : 8000, TOKENS = 100, MIN_REALM_BYTES = 200 * 1024 * 1024;
const ownRoot = fileURLToPath(new URL("..", import.meta.url));
const value = (i: number) => Array.from({ length: TOKENS }, (_, j) => createHash("sha256").update(`synthetic ${i} ${j}`).digest("hex")).join(" ");
const f = await createPlacementInspectionFixture({
  seed(store, project) {
    const first = store.note(inspectionNote("isolated seed", project));
    const log = join(store.profile.home, "log", readdirSync(join(store.profile.home, "log")).find(name => name.endsWith(".jsonl"))!);
    const { id: _id, ...template } = JSON.parse(readFileSync(log, "utf8").trim());
    let rows = "";
    for (let i = 1; i < ROWS; i++) { const body = { ...template, text: `synthetic row ${i} ${value(i)}` }; rows += JSON.stringify({ ...body, id: entryId(body) }) + "\n"; }
    appendFileSync(log, rows); return { first };
  },
  async beforeMigrate(home) {
    const previous = process.env.AMEM_HOME; process.env.AMEM_HOME = home;
    try { await runCli(["formats", "raise", "sync", "0.28.0", "--confirm"], { cwd: home, env: {}, processTable: () => "" }); }
    finally { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; }
  },
});
try {
  const visited = new Set<string>();
  const size = (dir: string): number => {
    const stat = lstatSync(dir, { bigint: true });
    if (stat.isSymbolicLink()) throw Error("fixture contains a link");
    if (stat.isFile()) { const key = `${stat.dev}:${stat.ino}`; if (visited.has(key)) return 0; visited.add(key); return Number(stat.size); }
    if (!stat.isDirectory()) throw Error("fixture contains an unsupported node");
    return readdirSync(dir).reduce((sum, name) => sum + size(join(dir, name)), 0);
  };
  const realmBytes = size(shardDir(f.home, f.project));
  if (runPair) { try { await measurePair(f, ROWS, realmBytes); } finally { f.close(); } process.exit(0); }
  if (realmBytes < MIN_REALM_BYTES) throw Error(`Generated realm is ${realmBytes} bytes, below the ${MIN_REALM_BYTES}-byte measurement requirement.`);
  let phase = "startup", last = performance.now(), maximum = 0;
  const started = last;
  const gaps: { phase: string; ms: number; startEpochMs: number; endEpochMs: number }[] = [], attestMs: number[] = [], segmentMs: number[] = [];
  const originalRead = SegmentReader.prototype.read;
  SegmentReader.prototype.read = function (this: SegmentReader, ...args: Parameters<SegmentReader["read"]>) {
    const start = performance.now();
    try { return originalRead.apply(this, args); } finally { segmentMs.push(performance.now() - start); }
  };
  // #470: each >250 ms gap is written as an absolute window so a CPU profile's samples can be intersected with it;
  // the phase name only marks the last report, never the work that filled the gap.
  const sample = () => { const now = performance.now(), gap = now - last; last = now; maximum = Math.max(maximum, gap);
    if (gap > gapFloor) gaps.push({ phase, ms: Math.round(gap * 100) / 100,
      startEpochMs: Math.round((performance.timeOrigin + now - gap) * 1000) / 1000, endEpochMs: Math.round((performance.timeOrigin + now) * 1000) / 1000 }); };
  const timer = setInterval(sample, 10), progress = new SyncProgress({ intervalMs: 0, sink: value => { phase = value.phase; } });
  let result;
  try {
    result = await syncMemory(f.store, { ...f.opts(), progress, placementAttestation: () => {
      const start = performance.now(); measureSyncPlacementWriters([ownRoot]); attestMs.push(performance.now() - start);
      return f.port.attest(); // Synthetic fixture's expected writer; the real install measurement is timing only.
    } });
    await new Promise<void>(resolve => setImmediate(resolve)); sample();
  } finally { clearInterval(timer); SegmentReader.prototype.read = originalRead; }
  if (!result.ok && !result.failure?.cause) throw Error("Placement failure did not carry a cause class.");
  console.log(JSON.stringify({ fixture: "isolated synthetic high-entropy rows; host proof is a timed install measurement plus fixture attestation",
    rows: ROWS, realmBytes, elapsedMs: Math.round(performance.now() - started), elapsedPhase: phase, maximumGapMs: Math.round(maximum * 100) / 100, gapThresholdMs: gapFloor, gapsOverThresholdMs: gaps,
    maximumInstallMeasureMs: attestMs.length ? Math.round(Math.max(...attestMs) * 100) / 100 : null,
    maximumSegmentReadMs: segmentMs.length ? Math.round(Math.max(...segmentMs) * 100) / 100 : null,
    result: { ok: result.ok, cause: result.failure?.cause ?? null, bound: result.placementPublication?.bound ?? null, journalObjects: result.placementPublication?.journalObjects ?? null,
      // #288 step 1: `amem sync` renders this message, so the measurement prints it beside the receipt it was built from.
      error: result.error ?? null } }, null, 2));
  if (gapsOut) {
    writeFileSync(gapsOut, JSON.stringify({ rows: ROWS, realmBytes, gapThresholdMs: gapFloor, gaps }, null, 2) + "\n", { mode: 0o600 });
    console.log(`attribution: ${gaps.length} gap window(s) written to ${gapsOut}`);
  }
} finally { f.close(); }
}

/**
 * #511 step 1: the completing two-pass pair on the same synthetic rows. Each wall gap over the floor is reported with
 * the inventory scans it enclosed, and every GenerationIndex.index() call (the row apply inside the index transaction, excluding begin, frontier check and commit) is timed on its own, so an atomic span can be
 * named apart from the fenced work around it. Diagnostic only; it changes no decision.
 */
async function measurePair(f: Awaited<ReturnType<typeof createPlacementInspectionFixture>>, rows: number, realmBytes: number): Promise<void> {
  const { placementInventoryProbe: counters } = await import("../src/memory/sync-placement-journal-storage.ts");
  const { GenerationIndex } = await import("../src/memory/generation-index.ts");
  counters.enabled = true;
  const proto = GenerationIndex.prototype as unknown as { index: (...args: unknown[]) => unknown };
  const index = proto.index, transactions: number[] = [];
  proto.index = function (this: unknown, ...args: unknown[]) { const start = performance.now(); try { return index.apply(this, args); } finally { transactions.push(performance.now() - start); } };
  const round = (value: number) => Math.round(value * 100) / 100;
  try {
    for (const pass of ["pass1", "pass2"]) {
      let phase = `${pass}:startup`, last = performance.now(), scans = counters.scans, scanMs = counters.totalMs, maximum = 0;
      const gaps: { phase: string; ms: number; scans: number; scanMs: number }[] = [], started = last, txStart = transactions.length;
      const sample = () => { const now = performance.now(), gap = now - last; last = now; maximum = Math.max(maximum, gap);
        if (gap > gapFloor) gaps.push({ phase, ms: round(gap), scans: counters.scans - scans, scanMs: round(counters.totalMs - scanMs) });
        scans = counters.scans; scanMs = counters.totalMs; };
      const timer = setInterval(sample, 10), progress = new SyncProgress({ intervalMs: 0, sink: value => { phase = `${pass}:${value.phase}`; } });
      counters.maxMs = 0;
      let result;
      try { result = await syncMemory(f.store, { ...f.opts(), progress }); await new Promise<void>(resolve => setImmediate(resolve)); sample(); }
      finally { clearInterval(timer); }
      const tx = transactions.slice(txStart);
      console.log(JSON.stringify({ pass, rows, realmBytes, elapsedMs: Math.round(performance.now() - started), maximumGapMs: round(maximum), gapThresholdMs: gapFloor, gaps,
        inventoryMaxMs: round(counters.maxMs), indexApplyCalls: tx.length, indexApplyMaxMs: tx.length ? round(Math.max(...tx)) : null,
        result: { ok: result.ok, cause: result.failure?.cause ?? null } }));
      if (!result.ok) throw Error(`${pass} did not complete (${result.failure?.cause ?? result.error}); the pair needs both passes to commit, so rerun with fewer --rows or use --run-large for the refusal path.`);
      if (pass === "pass1") f.store.note(inspectionNote("#511 second-pass row", f.project));
    }
  } finally { proto.index = index; }
}
