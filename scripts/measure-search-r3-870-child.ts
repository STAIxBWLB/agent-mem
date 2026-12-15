// Fixture coordinator for --history and opt-in capture timing for #924.
// Use production formats and the isolated bulk-fixture patterns in the placement tests.
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkedEntry, completeLines, legacyEntries, SegmentReader } from "../src/memory/bridge.ts";
import { GenerationIndex } from "../src/memory/generation-index.ts";
import { applyFormatRaise, installVersion, planFormatRaise } from "../src/memory/formats-raise.ts";
import { canonicalJSON, hashJSON } from "../src/memory/generation.ts";
import { indexFileName } from "../src/memory/index-file.ts";
import { processPeakRssKB } from "../src/memory/metrics.ts";
import { acquireMutation } from "../src/memory/mutation.ts";
import { memoryGitArgv, memoryGitEnv } from "../src/memory/platform.ts";
import { ScreenedSearchIndex, SearchIndex, searchFileName } from "../src/memory/search-fts.ts";
import { resolveShardProfile, shardDir } from "../src/memory/shard.ts";
import { entryId, MemoryStore, openExistingShardStore, type NoteEntry } from "../src/memory/store.ts";
import { activateSyncPlacement } from "../src/memory/sync-placement-activation.ts";
import { readActivePlacementBinding } from "../src/memory/sync-placement-active.ts";
import { placementCacheTreePrivate } from "../src/memory/sync-placement-cache.ts";
import { applyPlacementCheckpoint, planPlacementCheckpoint } from "../src/memory/sync-placement-checkpoint.ts";
import { resolvePlacementWindow } from "../src/memory/sync-placement-checkpoint-storage.ts";
import { readEffectiveSyncPlacementWriterRoots } from "../src/memory/sync-placement-effective-writers.ts";
import { readPlacementRuntimeMarkers } from "../src/memory/sync-placement-guard.ts";
import { createPlacementRecord, PLACEMENT_JOURNAL_CHUNK_MAX_BYTES } from "../src/memory/sync-placement-journal-format.ts";
import { readPlacementJournal, readPlacementWriterJournalAnchors, releasePlacementStorageCaches } from "../src/memory/sync-placement-journal-storage.ts";
import { createPlacementPublicationFact, planPlacementPublication, publicationBytes, publicationFileNames } from "../src/memory/sync-placement-publication-plan.ts";
import { applyRealmAdmission } from "../src/memory/sync-placement-realm-admission.ts";
import { readInitialSyncPlacementWriterLocator } from "../src/memory/sync-placement-writer-roots.ts";
import { measureSyncPlacementWriters } from "../src/memory/sync-placement-writers.ts";
import { createInspectionRemote } from "../test/fakes/sync-placement-inspection.ts";

const ownRoot = fileURLToPath(new URL("..", import.meta.url));
const put = (file: string, data: string | Buffer) => writeFileSync(file, data, { mode: 0o600, flag: "wx" });

const emptyPhases = {
  constructMs: 0, readMs: 0, policyMs: 0, appendMs: 0, bestMs: 0, groupsMs: 0, encodeMs: 0,
  constructs: 0, pages: 0, candidates: 0, screened: 0, appended: 0, batches: 0,
};
export type CapturePhases = typeof emptyPhases;

// Only synthetic children get this preload. Time the actual calls without importing this
// fixture builder into stdio or adding callbacks to production. Refuse drift at each anchor.
export function writeCaptureProbe(root: string, clock: number, clockOnly = false): void {
  const edits: [string, string, number?][] = [];
  const time = (key: string, statement: string, after = "") => {
    edits.push([statement, `const start_${key} = performance.now(); ${statement} captureTiming.${key}Ms += performance.now() - start_${key}; ${after}`]);
  };
  time("read", 'const page = currentCapture()?.readPage({ ...window, query, ...(captureState.engine === "substring" ? { match: "substring" as const } : {}) }, captureState) ?? { rows: [] };',
    "captureTiming.pages++; captureTiming.candidates += page.rows.length;");
  time("policy", "const allowed = await currentPolicy().screen(row);", "captureTiming.screened++;");
  edits.push(["index.append(batch);", `{
    const start = performance.now(); index.append(batch); captureTiming.appendMs += performance.now() - start;
    captureTiming.appended += batch.length; captureTiming.batches++;
  }`, 2]);
  // Pin the scoring instant only. Lock deadlines, timers and elapsed time keep their normal clocks.
  time("append", "index.finish();");
  const scoring = "const now = activeStore?.readNow() ?? Date.now(), ranked = index.best(";
  edits.push([scoring,
    `const now = ${clock}, startBest = performance.now(), ranked = index.best(`]);
  edits.push(["const baseline = args.ungrouped", "captureTiming.bestMs += performance.now() - startBest; const baseline = args.ungrouped"]);
  time("groups", "const weightedCapture = captureSlots ? index.bestCaptureGroups(query, captureSlots, now, useFts, args.explain === true) : [];");
  time("encode", "const result = options.boundSearchResults ? boundedSearchResult(rankedResult) : rankedResult;", "globalThis.__finishCaptureProbe();");
  const construct = 'const finish = observeMcpPhase(base, peaks, "construct");';
  const session = clockOnly ? [] : [[construct, construct + " const start = performance.now(); captureTiming.constructs++;"],
    ["finally { finish(); }\n}", "finally { captureTiming.constructMs += performance.now() - start; finish(); }\n}"]];
  if (clockOnly) edits.splice(0, edits.length, [scoring, `const now = ${clock}, ranked = index.best(`]);
  put(join(root, "capture-probe.ts"), `
    import { readFileSync, writeFileSync } from "node:fs";
    const root = ${JSON.stringify(root)};
    if (process.env.HOME !== root || process.env.AMEM_HOME !== root + "/memory" || process.env.TMPDIR !== root)
      throw Error("capture probe needs the isolated benchmark home");
    const empty = ${JSON.stringify(emptyPhases)}, probe = globalThis.__captureProbe = { ...empty }, calls = [];
    globalThis.__finishCaptureProbe = () => { calls.push({ ...probe }); Object.assign(probe, empty); };
    if (!${clockOnly}) process.once("exit", () => writeFileSync(root + "/capture-times.json", JSON.stringify(calls), { mode: 0o600, flag: "wx" }));
    Bun.plugin({ name: "capture-search-timing", setup(builder) {
      builder.onLoad({ filter: /[/]src[/]mcp-(memory|session)[.]ts$/ }, ({ path }) => {
        let source = readFileSync(path, "utf8");
        const edits = path.endsWith("/mcp-memory.ts") ? ${JSON.stringify(edits)} : ${JSON.stringify(session)};
        for (const [needle, replacement, count = 1] of edits) {
          const parts = source.split(needle);
          if (parts.length !== count + 1) throw Error("capture timing anchor changed: " + needle);
          source = parts.join(replacement);
        }
        return { loader: "ts", contents: "const captureTiming = globalThis.__captureProbe;\\n" + source };
      });
    } });
  `);
}

const id = (n: number) => n.toString(16).padStart(32, "0");
const key = (n: number) => ({ realm: { scope: "user" as const }, id: id(n), rowHash: hashJSON(["row", n]) });
function totals(dir: string) {
  let files = 0, bytes = 0, largest = 0;
  for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    const st = statSync(join(dir, name.toString()));
    if (st.isFile()) { files++; bytes += st.size; largest = Math.max(largest, st.size); }
  }
  return { files, bytes, largest };
}

// Like test/perf/placement-due-progress.ts, the extra writer roots are measured but never executed.
function writerRoots(root: string, smoke: boolean) {
  const own = measureSyncPlacementWriters([ownRoot]).sizes![0]!;
  const extra = smoke ? 1 : 17, files = smoke ? 4 : 5239 - own.files;
  const pkg = JSON.stringify({ name: "@staix/agent-mem", version: "0.62.0" });
  const bytes = smoke ? 1000 : 75_000_000 - own.bytes - extra * pkg.length;
  const roots = [ownRoot];
  for (let n = 0; n < extra; n++) {
    const dir = join(root, "writer-" + n);
    for (const folder of ["src", "bin"]) mkdirSync(join(dir, folder), { recursive: true, mode: 0o700 });
    put(join(dir, "package.json"), pkg);
    roots.push(dir);
  }
  const runtime = files - extra;
  for (let i = 0; i < runtime; i++) {
    const name = i < extra ? "bin/amem.js" : i < 2 * extra ? "src/index.ts" : `src/unit-${i}.ts`;
    const length = Math.floor(bytes / runtime) + Number(i < bytes % runtime);
    put(join(roots[1 + i % extra]!, name), ("// synthetic " + i).padEnd(length, " "));
  }
  return roots;
}

function transport(root: string, home: string, smoke: boolean) {
  const dir = join(home, "shard-sync-placement"), blobs = join(root, "blobs");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  mkdirSync(blobs, { mode: 0o700 });
  const mask = process.umask(0o077);
  try {
    const cache = createInspectionRemote(dir, "objects.git");
    const paths = Array.from({ length: smoke ? 3 : 795 - totals(dir).files }, (_, i) => join(blobs, String(i)));
    for (const file of paths) put(file, randomBytes(10240));
    const loaded = Bun.spawnSync(memoryGitArgv(["hash-object", "-w", "--stdin-paths"]), {
      cwd: cache, env: memoryGitEnv(process.env, { repositoryIsolation: true }), stdin: Buffer.from(paths.join("\n") + "\n"), stdout: "pipe", stderr: "pipe",
    });
    if (loaded.exitCode !== 0 || !placementCacheTreePrivate(cache)) throw Error("private Git cache fixture failed");
    console.log(JSON.stringify({ transport: totals(dir) }));
  } finally { process.umask(mask); }
}

function legacyIndex(home: string, project: string, smoke: boolean) {
  const file = join(home, searchFileName("b".repeat(32))), index = new SearchIndex(file);
  try {
    index.resync(function* () {
      for (let n = 0; n < (smoke ? 30 : 8200); n++) yield { id: id(n), project, tier: "long", scope: "project",
        at: "2026-01-01T00:00:00.000Z", body: "immutable archived search document ".repeat(80) + n };
    });
    if (!index.available || index.needsResync(smoke ? 30 : 8200)) throw Error("legacy index fixture failed");
  } finally { index.close(); }
  console.log(JSON.stringify({ legacyBytes: statSync(file).size }));
}

function segmentLine(project: string, user: boolean, machine: string, j: number, label = machine) {
  const body: Omit<NoteEntry, "id"> = { schema: "agent-hub.memory/v1", op: "note", machine, project,
    at: "2026-01-01T00:00:00.000Z", scope: user ? "shared" : "project", tier: "long", kind: "finding",
    peer: "person", source: "person", about: [], text: `curated history ${label} ${j} ${j % 4 ? "" : "r3curatedneedle"} ` + "project retrieval and review. ".repeat(70) };
  return canonicalJSON({ ...body, id: entryId(body) }) + "\n";
}

// Append only new, independently named machine segments, as in sync-placement-checkpoint-large.test.ts.
// Their first open measures catch-up. The next child sees the same bytes with persistent checkpoints.
const writer = (user: boolean, i = 0) => (i + (user ? 1000 : 2000)).toString(16).padStart(16, "0");
function addSegments(dir: string, project: string, user: boolean, smoke: boolean, single = false) {
  const folder = join(dir, "log"), count = smoke ? 2 : 36, target = smoke ? 50000 : user ? 26_000_000 : 19_000_000;
  const first = smoke ? 25000 : user ? 8_300_000 : 1_500_000;
  const prior = totals(folder);
  let rows = 0, combined = "";
  for (let i = 0; i < count; i++) {
    const machine = writer(user, i);
    const length = i ? (target - first) / (count - 1) : first;
    let lines = "";
    for (let j = 0; lines.length < length; j++) {
      // In the single file keep the original label in the text and re-mint
      // the id with one fixed-width writer. Row lengths and order stay equal.
      lines += segmentLine(project, user, single ? writer(user) : machine, j, machine);
      rows++;
    }
    if (single) combined += lines;
    else put(join(folder, machine + ".jsonl"), lines);
  }
  if (single) put(join(folder, writer(user) + ".jsonl"), combined);
  const after = totals(folder);
  console.log(JSON.stringify({ user, logs: { files: after.files - prior.files, bytes: after.bytes - prior.bytes, largest: after.largest } }));
  return { rows, bytes: after.bytes - prior.bytes };
}

// Closed, unattempted plans, following sync-placement-publication-plan.test.ts. Each is sealed with
// production codecs and validated again by the checkpoint planner. No transport or publication runs.
function publicationWindow(home: string, epochHash: string, smoke: boolean) {
  const { epoch, sequence, headHash } = readPlacementJournal(home, epochHash);
  const { dir, window } = resolvePlacementWindow(home, epochHash);
  const journal = { sequence, headHash }, realm = { scope: "user" as const };
  const decision = (n: number) => ({ key: key(n), sourcePlacement: "synced" as const, eligible: false, hold: true, reason: "person-local" as const, dependencies: [] });
  const perChunk = Math.floor(65000 / publicationBytes(decision(1)).length);
  const plans = smoke ? 1 : window ? 17 : 18;
  for (let i = 0; i < plans; i++) {
    const chunks = window ? 8 : i < 15 ? 10 : 9;
    const createdUnixSeconds = 1_780_000_000 + window * 100 + i;
    const bundle = planPlacementPublication({
      epochHash, generation: epoch.generation, homeHash: epoch.homeHash, contextHash: epoch.contextHash,
      markerHash: hashJSON("marker"), sourceHash: hashJSON("source"), aliasesHash: hashJSON("aliases"),
      policyHash: hashJSON("policy"), remoteHash: hashJSON("offline"), journal, reservedRecords: 0, reservedRecordBytes: [],
      createdUnixSeconds, policySnapshotUnixMs: createdUnixSeconds * 1000,
      targets: [{ realm, publish: false, refHash: hashJSON("ref"), descriptorHash: hashJSON("descriptor"),
        exportSetHash: hashJSON("export"), expectedRemoteHead: null, expectedCacheHead: null, tree: null, commit: null }],
    }, { sources: [], decisions: Array.from({ length: smoke ? 6 : chunks * perChunk }, (_, n) => decision(n)), objects: [] });
    const attempt = bundle.root.seal;
    const completed = createPlacementPublicationFact(attempt, attempt, "completed", {
      intentFactHash: null, journal, outcomeHash: hashJSON("unattempted"), outcome: "unknown",
    });
    const bytes = [publicationBytes(bundle.root), ...bundle.chunks.map(publicationBytes), Buffer.alloc(0), Buffer.alloc(0), publicationBytes(completed)];
    publicationFileNames(bundle.root).forEach((name, index) => put(join(dir, name), bytes[index]!));
  }
  releasePlacementStorageCaches();
}

// Like seedRecords in sync-placement-storage.test.ts, use closed, consecutive chunks and distinct keys.
// Vary this independently from byte-heavy publication history, which has no projection entries.
function journalWindow(home: string, epochHash: string, smoke: boolean) {
  const { dir } = resolvePlacementWindow(home, epochHash);
  let head = epochHash, sequence = 0;
  for (let chunk = 0; chunk < (smoke ? 2 : 238); chunk++) {
    let text = "";
    for (let i = 0; i < (smoke ? 4 : 60); i++) {
      sequence++;
      const record = createPlacementRecord(epochHash, sequence, head, {
        key: key(sequence), requestId: hashJSON(["request", sequence]), effectHash: hashJSON(["effect", sequence]),
        sourcePlacement: "synced", kind: "hold", reason: "person-local",
      });
      text += canonicalJSON(record) + "\n";
      head = record.seal;
    }
    if (Buffer.byteLength(text) > PLACEMENT_JOURNAL_CHUNK_MAX_BYTES) throw Error("journal chunk too large");
    put(join(dir, `records-${String(chunk).padStart(5, "0")}.jsonl`), text);
  }
  releasePlacementStorageCaches();
  const checked = readPlacementJournal(home, epochHash);
  if (checked.sequence !== sequence || checked.headHash !== head || checked.pending) throw Error("journal fixture mismatch");
  return sequence;
}

async function activateFixture(root: string, home: string) {
  if (home !== join(root, "memory") || root !== process.env.TMPDIR || home !== process.env.AMEM_HOME || !root.includes("/amem-search-r3-870-"))
    throw Error("history fixture requires the isolated benchmark root");
  const floor = () => planFormatRaise(home, "home", "0.36.0", { writers: [{ root: ownRoot, version: installVersion(ownRoot), source: "self" }], incomplete: [] });
  applyFormatRaise(floor(), floor);
  const activate = (writerRoots: string[]) => activateSyncPlacement({ memoryDir: home, mode: "apply", writerRoots, ownRoot, authorize: () => true });
  if (!(await activate([ownRoot])).active) throw Error("fixture activation failed");
  return activate;
}

// #923. Restore only closed derived files in this disposable home. Preserve the
// source inodes, timestamps and contents, including the one-row control's prefix.
function saveIndexes(root: string, dir: string) {
  const files = [indexFileName(true), searchFileName()];
  const clean = (file: string) => {
    if (statSync(file + "-wal", { throwIfNoEntry: false })?.size || statSync(file + "-journal", { throwIfNoEntry: false }))
      throw Error("expected a closed, checkpointed fixture");
    for (const suffix of ["-wal", "-shm"]) rmSync(file + suffix, { force: true });
  };
  for (const file of files) {
    clean(join(dir, file));
    copyFileSync(join(dir, file), join(root, file));
  }
  return () => {
    for (const file of files) {
      clean(join(dir, file));
      copyFileSync(join(root, file), join(dir, file));
    }
  };
}

function counted(file: string, table: "entries" | "refs") {
  const db = new Database(file, { readonly: true });
  try { return (db.query("SELECT COUNT(*) AS n FROM " + table).get() as { n: number }).n; }
  finally { db.close(); }
}

export async function measureCatchUp(root: string, home: string, project: string, single: boolean, detail: boolean,
  sample: (stage: string, pair: number, arm: "main" | "head", rows: number, bytes: number) => Promise<void>) {
  await activateFixture(root, home);
  const store = openExistingShardStore({ memoryDir: home, project, deferPromotions: true });
  if (!store) throw Error("missing fixture project");
  try { store.readPage({ project, query: "r3emptyneedle", limit: 256, order: "id" }); }
  finally { store.close(); }
  for (const increment of detail ? [false] : [false, true]) for (const user of [false, true]) {
    const dir = user ? join(home, "user") : shardDir(home, project), scope = user ? "user" : "project";
    const index = join(dir, indexFileName(true)), search = join(dir, searchFileName());
    let expected = counted(index, "entries");
    const run = async (stage: string, rows: number, bytes: number) => {
      expected += rows;
      const check = () => {
        if (counted(index, "entries") !== expected || counted(search, "refs") !== expected)
          throw Error("catch-up row count mismatch");
      };
      if (detail) {
        await sample(scope + "-" + stage, 1, "head", rows, bytes);
        return check();
      }
      const restore = saveIndexes(root, dir);
      for (let pair = 1; pair <= 5; pair++) {
        const order = pair % 2 ? ["main", "head"] as const : ["head", "main"] as const;
        for (const arm of order) {
          restore();
          await sample(scope + "-" + stage, pair, arm, rows, bytes);
          check();
        }
      }
    };
    if (increment) {
      const machine = writer(user), suffix = segmentLine(project, user, machine, -1);
      appendFileSync(join(dir, "log", machine + ".jsonl"), suffix);
      await run("increment", 1, Buffer.byteLength(suffix));
    } else {
      const logs = addSegments(dir, project, user, false, single);
      if (logs.bytes !== (user ? 26_083_645 : 19_035_370)) throw Error("unexpected suffix size");
      await run("catch-up", logs.rows, logs.bytes);
      if (!detail) await run("indexed", 0, 0);
    }
  }
}

// #923, diagnostics only. Also serialized into the preload so the production
// modules are first loaded *after* installing its hooks. All sizes in bytes.
function census(jsc: typeof import("bun:jsc"), read: typeof readFileSync, parked: boolean) {
  const live: Record<string, { beforeRss: number; rss: number; heap: number; extra: number }> = {};
  const rss = () => {
    const bytes = Number(/^VmRSS:\s+(\d+)/m.exec(read("/proc/self/status", "utf8"))?.[1]) * 1024;
    if (!bytes) throw Error("missing VmRSS");
    return bytes;
  };
  function collect(stage: string) {
    const beforeRss = rss();
    jsc.releaseWeakRefs();
    jsc.gcAndSweep();
    const { heapSize: heap, extraMemorySize: extra } = jsc.heapStats();
    return live[stage] = { beforeRss, rss: rss(), heap, extra };
  }
  const refs = { parsed: [] as WeakRef<object>[], validated: [] as WeakRef<object>[], store: [] as WeakRef<object>[] };
  function watch(kind: keyof typeof refs, row: object) {
    refs[kind].push(new WeakRef(row));
    // Otherwise JSC keeps every target alive until this synchronous job ends.
    jsc.releaseWeakRefs();
  }
  function survivors(list: WeakRef<object>[]) {
    const count = list.length, alive = list.filter(ref => ref.deref() !== undefined).length;
    list.length = 0;
    return { count, alive };
  }
  const data: Record<string, unknown> = { parked, live };
  const samples: Record<string, WeakRef<object>> = {};
  function sample(name: string, value: object) {
    samples[name] = new WeakRef(value);
    jsc.releaseWeakRefs();
  }
  return {
    data, collect, watch, sample,
    settled() {
      collect("settled");
      data.alive = Object.fromEntries(Object.entries(samples).map(([name, ref]) => [name, !!ref.deref()]));
    },
    capture(reader: SegmentReader, segments: { bytes: Buffer }[]) {
      const prefixes = [...reader["prefixes"].values()];
      const buffers = new Set(prefixes.map(p => p.bytes.buffer));
      if (segments.some(s => s.bytes.length && buffers.has(s.bytes.buffer))) throw Error("aliased capture");
      data.prefixBytes = prefixes.reduce((n, p) => n + p.bytes.length, 0);
      data.suffixBytes = segments.reduce((n, s) => n + s.bytes.length, 0);
      sample("prefix", prefixes.find(p => p.bytes.length)!.bytes);
      sample("suffix", segments.find(s => s.bytes.length)!.bytes);
      collect("captured");
    },
    applied(touched: Set<string>) {
      data.touched = touched.size;
      data.idBytes = [...touched].reduce((n, id) => n + Buffer.byteLength(id), 0);
      collect("withWeakRefs");
      for (const key of Object.keys(refs) as (keyof typeof refs)[]) data[key] = survivors(refs[key]);
      collect("applied");
    },
    sql(rows: { line: string }[]) {
      data.sqlRows = rows.length;
      sample("sql", rows);
      data.lineBytes = rows.reduce((n, r) => n + Buffer.byteLength(r.line), 0);
      collect("sql");
      return rows;
    },
    mapped(row: object, i: number, rows: object[]) {
      // The last callback still has the input array and all earlier outputs.
      if (i === rows.length - 1) collect("overlap");
      return row;
    },
    sources(all: Map<string, object>, rows: { row: { id: string } }[]) {
      data.mapSize = all.size;
      data.identical = rows.reduce((n, r) => n + Number(all.get(r.row.id) === r), 0);
      collect("sources");
    },
  };
}

const parkedReader = () => readFileSync(join(ownRoot, "src/memory/generation-index.ts"), "utf8").includes("for (const raw of completeLines(suffix))");

// Calibrate one full set of JSON.parse results in the decoder *after* its
// peak has been recorded. Compare live heap with and without those roots.
function calibrate(probe: ReturnType<typeof census>, segments: { bytes: Buffer }[], expected: number) {
  const rows: NoteEntry[] = [];
  let textBytes = 0;
  for (const segment of segments) for (const raw of completeLines(segment.bytes)) {
    const row = JSON.parse(raw.toString("utf8")) as NoteEntry;
    textBytes += Buffer.byteLength(row.text);
    rows.push(row);
  }
  if (rows.length !== expected) throw Error("incomplete decoder calibration");
  const held = probe.collect("held").heap;
  rows.length = 0;
  const dropped = probe.collect("dropped").heap;
  if (held <= dropped) throw Error("decoder control did not release rows");
  return { ...probe.data, textBytes, rowSetBytes: held - dropped };
}

// Independent note-only controls. Keep the same reader and captured bytes.
// Each isolation arm starts a fresh process and never opens SQLite.
export async function traceDecode(home: string, project: string, user: boolean) {
  const dir = user ? join(home, "user") : shardDir(home, project);
  const parked = process.argv.includes("--retention") && parkedReader();
  const probe = process.argv.includes("--retention") ? census(require("bun:jsc"), readFileSync, parked) : undefined;
  const control = probe && process.argv.find(arg => arg.startsWith("--control="))?.slice(10);
  probe?.collect("initial");
  const reader = new SegmentReader(), peak = () => processPeakRssKB()! / 1024;
  const initial = peak(), start = performance.now();
  const segments = Array.from({ length: process.argv.includes("--single") ? 1 : 36 }, (_, i) => {
    const path = "log/" + writer(user, i) + ".jsonl";
    return { ...reader.read(join(dir, path)), source: "generation", path, local: false };
  });
  const readMs = performance.now() - start, read = peak();
  probe?.capture(reader, segments);
  const decodeStart = performance.now();
  let rows = 0, bytes = 0;
  for (const segment of segments) {
    bytes += segment.bytes.length;
    if (parked || control) {
      for (const raw of completeLines(segment.bytes)) {
        const line = raw.toString("utf8");
        if (control === "text") {
          if (line.length !== raw.length) throw Error("unexpected synthetic line");
        } else if (control === "hash") {
          if (createHash("sha256").update(line).digest("hex").length !== 64) throw Error("missing hash");
        } else {
          const row = JSON.parse(line) as NoteEntry;
          if (row.op !== "note") throw Error("expected synthetic note");
          if (control === "id") {
            const { id, ...body } = row;
            if (entryId(body) !== id) throw Error("invalid synthetic id");
          } else if (control === "serialize") {
            if (canonicalJSON(row) !== line) throw Error("invalid canonical line");
          } else if (control !== "parse" && canonicalJSON(checkedEntry(row)) !== line) throw Error("invalid fixture note");
        }
        rows++;
      }
      continue;
    }
    for (const line of segment.bytes.toString("utf8").split("\n").filter(Boolean)) {
      if (JSON.parse(line).op !== "note") throw Error("expected synthetic notes");
      const data = Buffer.from(line + "\n"), hash = createHash("sha256").update(data).digest("hex");
      const row = legacyEntries([{ ...segment, bytes: data, offset: data.length, hash }], { strict: true })[0];
      if (!row || canonicalJSON(row) !== line) throw Error("invalid fixture note");
      rows++;
    }
  }
  const decodeMs = performance.now() - decodeStart, decoded = peak();
  if (probe) {
    probe.collect("decoded");
    await Bun.sleep(200);
    probe.settled();
  }
  const retention = probe && (control ? probe.data : calibrate(probe, segments, rows));
  const metrics = reader.metrics();
  if (!initial || !read || !decoded || metrics.bytesRead !== 2 * bytes || metrics.bytesHashed !== bytes)
    throw Error("unexpected decode control");
  return { initial, read, decoded, readMs, decodeMs, rows, bytes, retention, control };
}

// #923. Two read-only controls use the same new note segments inside index()
// before its normal loop. Neither supplies rows to the store. The real loop
// still verifies and commits every row and the parent checks both indexes.
function applyProbeEdits(mode: string): string[][] {
  const dry = mode === "decode" || mode === "verify";
  const enter = "const db = this.options.db, touched = new Set<string>();";
  const leave = "if (captured.commit) db.query(";
  const scan = `
    const ids = new Set();
    for (const segment of captured.segments) {
      if (!segment.bytes.length) continue;
      if (segment.start || segment.source !== "generation") throw Error("expected new generation segments");
      for (const line of segment.bytes.toString("utf8").split("\\n").filter(Boolean)) {
        if (JSON.parse(line).op !== "note") throw Error("expected a synthetic note");
        const bytes = Buffer.from(line + "\\n"), hash = digest(bytes);
        // Match the bridge's line framing and second parse, then the store's
        // third parse. The verify arm adds the bridge and store ID checks.
        ${mode === "verify" ? `
        const [row] = legacyEntries([{ ...segment, bytes, offset: bytes.length, hash }], { strict: true });
        if (!row || canonicalJSON(row) !== line) throw Error("noncanonical fixture row");` : `
        if (digest(bytes) !== hash) throw Error("line hash mismatch");
        const row = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, -1)));`}
        const { id, ...body } = JSON.parse(line);
        if (row.id !== id${mode === "verify" ? " || entryId(body) !== id" : ""}) throw Error("fixture ID mismatch");
        ids.add(row.id);
        if (ids.size % 1024 === 0) sampleApply();
      }
    }
    finishProbe(ids);
  `;
  const edits = [
    [enter, `${enter}
      const bytesToApply = captured.segments.reduce((n, s) => n + s.bytes.length, 0);
      const control = { mode: ${JSON.stringify(mode)}, bytes: bytesToApply, sweeps: 0, peak: 0 };
      const sampleApply = () => { control.peak = Math.max(control.peak, probe.memory().peak); };
      const finishProbe = ids => {
        if (!bytesToApply) return;
        control.ms = performance.now() - started;
        sampleApply();
        control.end = retain.collect("end");
        control.rows = ids.size;
        probe.data.applyControl = control;
      };
      if (bytesToApply) control.start = retain.collect("start");
      const started = performance.now();
      ${dry ? `if (bytesToApply) { ${scan} }` : ""}`],
  ];
  if (!dry) edits.push(
    ["touched.add(row.id);", `touched.add(row.id);
      if (touched.size % 1024 === 0) {
        sampleApply();
        ${mode === "sweep" ? "Bun.gc(true); control.sweeps++;" : ""}
      }`],
    [leave, "finishProbe(touched); " + leave],
  );
  if (mode === "verify") edits.push(["import { PROMOTED_KINDS, type Entry }", "import { entryId, PROMOTED_KINDS, type Entry }"]);
  return edits;
}

// Diagnostic arm only. Preload before the shared child's static imports. Keep
// every read, validation and write, and fail if a timing anchor changes.
export function traceCatchUp(root: string, retention = false, apply?: string) {
  const parked = retention && parkedReader();
  const lines = 'segment.bytes.subarray(Math.max(0, consumed - (segment.start ?? 0))).toString("utf8").split("\\n").filter(Boolean)';
  const edits = [
    ["try { input = this.capture(reader); }", `try {
      const initial = probe.memory(), start = performance.now();
      input = this.capture(reader);
      const readMs = performance.now() - start;
      const bytes = input.segments.reduce((n, s) => n + s.bytes.length, 0);
      if (bytes) Object.assign(probe.data, { initial, readMs, bytes, read: probe.memory() });
    }`],
    parked ? ['const line = raw.toString("utf8");', 'const decode = performance.now(), line = raw.toString("utf8");'] :
    [`for (const line of ${lines}) {`, `const split = performance.now(), lines = ${lines};
      probe.data.splitMs += performance.now() - split;
      if (lines.length) probe.observe("split");
      for (const line of lines) { const decode = performance.now();`],
    ["const canonical = canonicalJSON(row), old =", `const canonical = canonicalJSON(row);
      probe.data.decodeMs += performance.now() - decode;
      if (probe.data.rows % 512 === 0) probe.observe("decode");
      const apply = performance.now(), old =`],
    ["touched.add(row.id);", `touched.add(row.id);
      probe.data.applyMs += performance.now() - apply;
      if (++probe.data.rows % 512 === 0) probe.observe("apply");`],
    ["const snapshot = this.snapshot(false);", `probe.data.applied = probe.memory();
      const beforeSnapshot = performance.now(), snapshot = this.snapshot(false);
      probe.data.snapshotMs = performance.now() - beforeSnapshot;
      probe.data.snapshot = probe.memory(); probe.data.snapshotRows = snapshot.rows.length;`],
    ["const reduced = reducePruneRows(prunes, snapshot, this.profile.generation!);", `const beforeReduce = performance.now();
      const reduced = reducePruneRows(prunes, snapshot, this.profile.generation!);
      probe.data.reduceMs = performance.now() - beforeReduce;
      probe.data.reduced = probe.memory(); probe.data.prunes = prunes.length;`],
    ["this.index(input); return true; }).immediate();", `this.index(input);
      probe.data.indexed = probe.memory(); probe.commit = performance.now(); return true; }).immediate();
      if (committed) { probe.data.commitMs = performance.now() - probe.commit; probe.data.committed = probe.memory(); }`],
  ];
  const store = [
    ["if (inserted && !this.rebuildingSearch && !this.recapScratch) this.searchIndex.addCurated(",
      `const beforeFts = probe.data.rows % 512 === 0 ? probe.memory() : undefined;
      const ftsStart = performance.now(); if (inserted && !this.rebuildingSearch && !this.recapScratch) this.searchIndex.addCurated(`],
    ["for (const node of e.about)", `probe.data.ftsMs += performance.now() - ftsStart;
      if (beforeFts) {
        const after = probe.memory();
        probe.data.maxFtsRise = Math.max(probe.data.maxFtsRise, after.peak - beforeFts.peak);
      }
      for (const node of e.about)`],
  ];
  const prune: string[][] = [];
  if (apply) edits.push(...applyProbeEdits(apply));
  if (retention) {
    const sql = 'this.options.db.query("SELECT line,local,public,own,legacy FROM generation_rows ORDER BY id").all()';
    edits.push(
      ["if (bytes) Object.assign(probe.data,", "if (bytes) retain.capture(reader, input.segments); if (bytes) Object.assign(probe.data,"],
      ["const canonical = canonicalJSON(row);", `retain.watch("parsed", parsed);
        if (row !== parsed) retain.watch("validated", row);
        const canonical = canonicalJSON(row);`],
      ["probe.data.applied = probe.memory();", "probe.data.applied = probe.memory(); retain.applied(touched);"],
      [sql, `retain.sql(${sql})`],
      [".map(r => ({ row: JSON.parse(r.line) as Entry, placement:", ".map((r, i, input) => retain.mapped({ row: JSON.parse(r.line) as Entry, placement:"],
      ["legacy: !!r.legacy }));", "legacy: !!r.legacy }, i, input));"],
      ["probe.data.snapshotRows = snapshot.rows.length;", `probe.data.snapshotRows = snapshot.rows.length;
        retain.data.expiries = snapshot.expiries.length; retain.sample("snapshot", snapshot.rows); retain.collect("snapshot");`],
      ["probe.data.prunes = prunes.length;", 'probe.data.prunes = prunes.length; retain.collect("reduced");'],
      ["probe.data.committed = probe.memory();", 'probe.data.committed = probe.memory(); retain.collect("committed");'],
    );
    store.push(["for (const node of e.about)", 'retain.watch("store", e); for (const node of e.about)']);
    prune.push(["const all = sources(snapshot);", "const all = sources(snapshot); retain.sources(all, snapshot.rows);"]);
  }
  put(join(root, "catch-up-probe.ts"), `
    import { readFileSync, writeFileSync } from "node:fs";
    const root = ${JSON.stringify(root)};
    if (process.env.HOME !== root || process.env.AMEM_HOME !== root + "/memory" || process.env.TMPDIR !== root)
      throw Error("catch-up probe needs the isolated benchmark home");
    const data = { rows: 0, splitMs: 0, decodeMs: 0, applyMs: 0, ftsMs: 0, maxFtsRise: 0 };
    ${retention || apply ? `const retain = (${census.toString()})(require("bun:jsc"), readFileSync, ${parked});
      globalThis.__retention = retain;
      data.retention = retain.data;` : ""}
    function memory() {
      const status = readFileSync("/proc/self/status", "utf8");
      const peak = Number(/^VmHWM:\\s+(\\d+)/m.exec(status)?.[1]) / 1024;
      const rss = Number(/^VmRSS:\\s+(\\d+)/m.exec(status)?.[1]) / 1024;
      if (!peak || !rss) throw Error("missing Linux counters");
      return { peak, rss, heap: process.memoryUsage().heapUsed / 1048576 };
    }
    globalThis.__catchUp = { data, memory, observe(key) {
      const m = memory();
      if (!data[key] || m.rss > data[key].rss) data[key] = { ...m, row: data.rows };
    } };
    process.once("exit", () => writeFileSync(root + "/catch-up.json", JSON.stringify(data), { flag: "wx", mode: 0o600 }));
    Bun.plugin({ name: "catch-up", setup(builder) {
      builder.onLoad({ filter: /[/]src[/]memory[/](generation-index|store${retention ? "|prune" : ""})[.]ts$/ }, ({ path }) => {
        let source = readFileSync(path, "utf8");
        const edits = path.endsWith("/store.ts") ? ${JSON.stringify(store)}
          : path.endsWith("/prune.ts") ? ${JSON.stringify(prune)} : ${JSON.stringify(edits)};
        for (const [needle, replacement] of edits) {
          const parts = source.split(needle);
          if (parts.length !== 2) throw Error("catch-up timing anchor changed: " + needle);
          source = parts.join(replacement);
        }
        return { loader: "ts", contents: "const probe = globalThis.__catchUp; ${retention || apply ? 'const retain = globalThis.__retention;' : ''}\\n" + source };
      });
    } });
  `);
}

type Measure = (stage: string, label: "broad" | "empty" | "curated" | "trace") => Promise<void>;
export async function measureHistory(root: string, home: string, project: string, smoke: boolean, measure: Measure) {
  const activate = await activateFixture(root, home);
  const pair = async (stage: string) => { await measure(stage, "empty"); await measure(stage, "broad"); };
  const pairedSearch = process.argv.includes("--paired-search");
  if (pairedSearch || process.argv.includes("--curated-probe")) {
    if (!pairedSearch) await measure("plain", "empty");
    for (const user of [false, true]) {
      const dir = user ? join(home, "user") : shardDir(home, project), stage = user ? "user" : "project";
      addSegments(dir, project, user, false);
      await measure(stage + "-catch-up", "empty");
      if (pairedSearch) continue;
      await measure(stage + "-indexed", "empty");
      await measure(stage + "-indexed", "curated");
    }
    if (pairedSearch) {
      await measure("user-indexed", "curated");
      await measure("user-indexed", "empty");
      return;
    }
    // An ordinary small suffix on the largest already-indexed segment of each shard.
    for (const user of [false, true]) {
      const dir = user ? join(home, "user") : shardDir(home, project), stage = user ? "user" : "project";
      const machine = writer(user);
      const file = join(dir, "log", machine + ".jsonl"), suffix = segmentLine(project, user, machine, -1);
      console.log(JSON.stringify({ stage, prefixBytes: statSync(file).size, suffixBytes: Buffer.byteLength(suffix) }));
      appendFileSync(file, suffix);
      await measure(stage + "-increment", "empty");
    }
    return;
  }
  await pair("base");
  const roots = writerRoots(root, smoke);
  if (!(await activate(roots)).active || readEffectiveSyncPlacementWriterRoots(home).length !== roots.length) throw Error("writer fixture failed");
  const measured = measureSyncPlacementWriters(roots);
  console.log(JSON.stringify({ roots: roots.length, files: measured.sizes!.reduce((a, r) => a + r.files, 0), bytes: measured.sizes!.reduce((a, r) => a + r.bytes, 0) }));
  await pair("writers");
  transport(root, home, smoke);
  await pair("transport");
  legacyIndex(home, project, smoke);
  await pair("legacy");
  const markers = readPlacementRuntimeMarkers(home), active = readActivePlacementBinding(home, markers.profile, markers.shards)!;
  const epochHash = active.profile.placementHead;
  const binding = { epochHash, generation: active.epoch.generation, activationHash: active.activation.seal,
    homeHash: active.epoch.homeHash, initialLocatorHash: readInitialSyncPlacementWriterLocator(home).seal };
  const checkpoint = (n: number) => {
    const input = { binding, roots: measured.roots, requestId: hashJSON(["checkpoint", n]) };
    const mutation = acquireMutation(home, home);
    if (!mutation) throw Error("fixture checkpoint lock unavailable");
    try {
      const plan = planPlacementCheckpoint(home, epochHash, input);
      const result = applyPlacementCheckpoint(home, plan, input, { mutation, assertCurrent() {} });
      if (result.window !== n) throw Error("wrong checkpoint window");
    } finally { mutation(); }
  };
  publicationWindow(home, epochHash, smoke);
  console.log(JSON.stringify({ placement: totals(join(home, "sync-placement")) }));
  await pair("epoch");
  checkpoint(1);
  const windows = smoke ? 2 : 10;
  for (let n = 2; n <= windows; n++) { publicationWindow(home, epochHash, smoke); checkpoint(n); }
  const archived = () => totals(join(home, "sync-placement-checkpoints"));
  console.log(JSON.stringify({ windows, checkpoints: archived() }));
  await pair("archive");
  if ((await applyRealmAdmission(home, "example.test/placement/r3-extra", { mode: "apply" })).state !== "admitted") throw Error("extension missing");
  await pair("extension");
  await measure("extension", "trace");
  for (const user of [false, true]) {
    const dir = user ? join(home, "user") : shardDir(home, project), stage = user ? "user" : "project";
    addSegments(dir, project, user, smoke);
    await measure(stage + "-catch-up", "empty");
    console.log(JSON.stringify({ stage, indexBytes: statSync(join(dir, indexFileName(true))).size }));
    await pair(stage + "-indexed");
    await measure(stage + "-indexed", "curated");
  }
  const records = journalWindow(home, epochHash, smoke);
  console.log(JSON.stringify({ records, checkpoints: archived() }));
  await pair("live-journal");
  await measure("live-journal", "trace");
  checkpoint(windows + 1);
  const replay = readPlacementJournal(home, epochHash);
  if (replay.sequence !== records || replay.pending) throw Error("checkpoint replay mismatch");
  console.log(JSON.stringify({ windows: windows + 1, records, checkpoints: archived() }));
  await pair("frozen-journal");
  await measure("frozen-journal", "curated");
  await measure("frozen-journal", "trace");
}

// A separate process isolates cold proof steps. This order intentionally warms each later step.
// Never mix these lifetime peaks with the unmodified shared MCP measurements.
export function traceHistory(home: string, project: string) {
  const rows: [string, number, number][] = [];
  let started = performance.now();
  const mark = (name: string) => {
    const peak = processPeakRssKB();
    if (!peak) throw Error("history probe requires a process peak");
    rows.push([name, Math.round(performance.now() - started), Math.round(peak / 1024 * 100) / 100]);
    started = performance.now();
  };
  const markers = readPlacementRuntimeMarkers(home), active = readActivePlacementBinding(home, markers.profile, markers.shards)!;
  const hash = active.profile.placementHead;
  mark("binding");
  resolvePlacementWindow(home, hash);
  mark("window");
  readPlacementWriterJournalAnchors(home, hash);
  mark("journal");
  resolveShardProfile(home, { user: true });
  mark("profile");
  const store = openExistingShardStore({ memoryDir: home, project, deferPromotions: true });
  if (!store) throw Error("bound project missing");
  try {
    mark("open");
    store.beginRecallRead({ fenced: false })();
    mark("prepare");
  } finally { store.close(); }
  console.log(JSON.stringify(rows));
}

// Only in a disposable, single-call diagnostic child. Sample synchronous method boundaries,
// forwarding all arguments, results and exceptions. The enclosing and nested peaks overlap.
export function observeCuratedMethods() {
  const result: Record<string, { calls: number; beforeMiB: number; maxAfterMiB: number; maxRiseMiB: number; rows?: number; suffixBytes?: number; firstHeapChangeMiB?: number }> = {};
  const peak = () => Math.round(processPeakRssKB()! / 1024 * 100) / 100;
  const observe = (prototype: object, name: string) => {
    const original = Object.getOwnPropertyDescriptor(prototype, name)?.value;
    if (typeof original !== "function") throw Error("missing diagnostic method " + name);
    Object.defineProperty(prototype, name, { value(this: unknown, ...args: unknown[]) {
      const sql = name === "readRows" ? String(args[0]) : "";
      const kind = sql.startsWith("SELECT id, at, tier") ? "entryMetadata"
        : sql.startsWith("SELECT id,own,legacy") ? "generationMetadata"
        : sql.startsWith("SELECT * FROM entries WHERE") ? "candidateBodies" : name;
      const before = peak(), row = result[kind] ??= { calls: 0, beforeMiB: before, maxAfterMiB: 0, maxRiseMiB: 0 };
      row.calls++;
      const heap = row.calls === 1 ? process.memoryUsage().heapUsed : undefined;
      try {
        const value = Reflect.apply(original, this, args);
        if (sql && Array.isArray(value)) row.rows = (row.rows ?? 0) + value.length;
        if (name === "read") row.suffixBytes = (row.suffixBytes ?? 0) + (value as ReturnType<SegmentReader["read"]>).bytes.length;
        return value;
      } finally {
        if (heap !== undefined) row.firstHeapChangeMiB = Math.round((process.memoryUsage().heapUsed - heap) / 1048576 * 100) / 100;
        const after = peak();
        row.maxAfterMiB = Math.max(row.maxAfterMiB, after);
        row.maxRiseMiB = Math.max(row.maxRiseMiB, Math.round((after - before) * 100) / 100);
      }
    } });
  };
  observe(SegmentReader.prototype, "read");
  for (const name of ["capture", "index"]) observe(GenerationIndex.prototype, name);
  for (const name of ["syncSearchIndex", "viewRows", "readRows"]) observe(MemoryStore.prototype, name);
  for (const name of ["append", "best", "bestCaptureGroups"]) observe(ScreenedSearchIndex.prototype, name);
  return result;
}
