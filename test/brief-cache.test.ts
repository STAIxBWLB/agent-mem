import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRIEF_CACHE_BYTES, type BriefCacheRow, briefCacheFile, captureBriefNeedsRefresh, readBriefCache, writeBriefCache } from "../src/brief-cache.ts";
import { buildCaptureBriefCache, validCachedCapture } from "../src/brief-capture.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { processSignature } from "../src/memory/platform.ts";
import { WorkListStore } from "../src/memory/work-lists.ts";
import { sessionStartBrief } from "../src/session-brief.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";

const originalReadFileSync = fs.readFileSync;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
async function fixture(seed = true) {
  const root = mkdtempSync(join(tmpdir(), "amem-brief-cache-")); roots.push(root);
  const base = join(root, "memory"), project = "cache-project";
  const capture = new CaptureStore({ memoryDir: base, project });
  const append = (excerpt: string, event = "Recap", subagent = false) => {
    const result = capture.append({ project, agent: "claude", event, excerpt, paths: ["public.ts", "other.ts", "hidden.ts"], session: "a".repeat(16), subagent });
    if (!("id" in result)) throw Error("fixture append spooled");
    return result.id;
  };
  if (seed) {
    const id = append("previous recap"); append("subagent forbidden", "Recap", true);
    buildCaptureBriefCache(capture, { base, project, cwd: root, builtThrough: id });
  }
  const directory = capture.dir; capture.close();
  const binding = { directory, project, section: "capture" as const };
  const options = { cwd: root, base, project, nativeSession: { signature: processSignature(process.pid)! }, timeRemaining: () => 70 };
  return { root, base, project, binding, options };
}
const captureRows = (context: string) => context.split("\n").filter(line => line.startsWith('{"section":"capture"')).map(line => JSON.parse(line).data);

test("private cache preserves library summary display and native reads no capture database", async () => {
  const f = await fixture(), cache = readBriefCache(f.binding, 2)!;
  expect(cache.builtThrough).toBe(2);
  expect(cache.captureSelection).toBe(2);
  expect(statSync(briefCacheFile(f.binding, 2)).mode & 0o777).toBe(0o600);
  const library = await sessionStartBrief({ cwd: f.root, base: f.base, project: f.project });
  writeFileSync(join(f.binding.directory, "capture.db"), "invalid sqlite, native must not open it");
  const native = await sessionStartBrief(f.options);
  expect(native.coverage.capture).toBe("partial"); // display hides the third path
  expect(captureRows(native.context)).toEqual(captureRows(library.context));
  expect(native.context).toContain("previous recap");
  expect(native.context).not.toContain("subagent forbidden");
  expect(native.tokens).toBeLessThanOrEqual(1200);
});

for (const native of [true, false]) test(`capture is preloaded before slow work spends the deadline, with output order preserved: ${native ? "native" : "library"}`, async () => {
  const f = await fixture(), work = new WorkListStore({ base: f.base, project: f.project, policy: () => true });
  await work.write("queue", { task: "slow-work", status: "doing" }); work.close();
  let remaining = 70, reached = false, captureScreenedBeforeWork = false;
  const result = await sessionStartBrief({ ...f.options, nativeSession: native ? f.options.nativeSession : undefined, timeRemaining: () => remaining, policy: { host: { screen: async value => {
    const text = JSON.stringify(value);
    if (text.includes("previous recap") && !reached) captureScreenedBeforeWork = true;
    if (text.includes("slow-work")) { reached = true; remaining = -1; }
    return true;
  } } } });
  expect(reached).toBe(true);
  expect(captureScreenedBeforeWork).toBe(true);
  expect(result.context).toContain("previous recap");
  expect(result.context.indexOf('"section":"work"')).toBeLessThan(result.context.indexOf('"section":"capture"'));
});

for (const mode of ["missing", "public", "oversize", "symlink", "malformed", "foreign"] as const) test(`selection cache ${mode} is unavailable without repairing it`, async () => {
  const f = await fixture(), file = briefCacheFile(f.binding, 2);
  if (mode === "missing") rmSync(file);
  if (mode === "public") chmodSync(file, 0o644);
  if (mode === "oversize") writeFileSync(file, "x".repeat(BRIEF_CACHE_BYTES + 1));
  if (mode === "malformed") writeFileSync(file, "{bad");
  if (mode === "foreign") { const cache = readBriefCache(f.binding)!; cache.project = "foreign"; writeFileSync(file, JSON.stringify(cache)); }
  if (mode === "symlink") { const target = file + ".target"; writeFileSync(target, readFileSync(file)); rmSync(file); symlinkSync(target, file); }
  const before = readdirSync(f.binding.directory).sort(), bytes = mode === "missing" ? undefined : readFileSync(file);
  const result = await sessionStartBrief(f.options);
  expect(result.coverage.capture).toBe("unavailable");
  expect(result.context).toContain("capture: capture cache missing");
  expect(readdirSync(f.binding.directory).sort()).toEqual(before);
  if (bytes) expect(readFileSync(file)).toEqual(bytes);
});

test("changed policy screens the full cached source, including undisplayed paths", async () => {
  const f = await fixture();
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ denyPaths: ["hidden.ts"] }));
  const result = await sessionStartBrief(f.options);
  expect(result.context).not.toContain("previous recap");
  expect(result.coverage.capture).toBe("partial");
});

test("cache transport retains a newer watermark and caps the payload", async () => {
  const f = await fixture(), cache = readBriefCache(f.binding)!;
  writeBriefCache(f.binding, { ...cache, builtThrough: 10 });
  writeBriefCache(f.binding, { ...cache, builtThrough: 9, rows: [] });
  expect(readBriefCache(f.binding)?.builtThrough).toBe(10);
  expect(() => writeBriefCache(f.binding, { ...cache, rows: [{ source: "x".repeat(BRIEF_CACHE_BYTES), data: {}, partial: false }] })).toThrow("byte bound");
});

test("an older writer can update only the compatibility cache; the selected cache stays readable", async () => {
  const f = await fixture(), selected = readBriefCache(f.binding, 2)!, legacy = readBriefCache(f.binding)!;
  writeBriefCache(f.binding, { ...legacy, builtThrough: legacy.builtThrough + 1, rows: [] });
  expect(readBriefCache(f.binding, 2)).toEqual(selected);
  const native = await sessionStartBrief(f.options);
  expect(native.coverage.capture).toBe("partial");
  expect(native.context).toContain("previous recap");
});

test("selection 2 caches three recap-first sessions and caps long Recap display at 480 bytes", async () => {
  const f = await fixture(false), store = new CaptureStore({ memoryDir: f.base, project: f.project, cwd: f.root });
  const baseAt = Date.now() - 10_000, sessions = ["a".repeat(16), "b".repeat(16), "c".repeat(16)];
  try {
    store.append({ project: f.project, agent: "claude", event: "Recap", session: sessions[0], at: new Date(baseAt).toISOString(), excerpt: "long recap " + "x".repeat(700) });
    store.append({ project: f.project, agent: "claude", event: "Compact", session: sessions[0], at: new Date(baseAt + 5000).toISOString(), excerpt: "newer compact A" });
    store.append({ project: f.project, agent: "claude", event: "Recap", session: sessions[1], at: new Date(baseAt + 1000).toISOString(), excerpt: "recap B" });
    store.append({ project: f.project, agent: "claude", event: "Compact", session: sessions[1], at: new Date(baseAt + 4000).toISOString(), excerpt: "newer compact B" });
    store.append({ project: f.project, agent: "claude", event: "Compact", session: sessions[2], at: new Date(baseAt + 3000).toISOString(), excerpt: "compact fallback C" });
    buildCaptureBriefCache(store, { base: f.base, project: f.project, cwd: f.root, builtThrough: store.briefCommitId });
    const cache = readBriefCache(f.binding, 2)!;
    const summaries = cache.rows.filter(row => (row.source as { event: string }).event !== "Record");
    expect(cache.captureSelection).toBe(2);
    expect(summaries.map(row => (row.source as { event: string }).event)).toEqual(["Recap", "Recap", "Compact"]);
    expect(summaries.map(row => (row.source as { excerpt: string }).excerpt)).toEqual([
      "long recap " + "x".repeat(700), "recap B", "compact fallback C",
    ]);
    expect(summaries.map(row => Buffer.byteLength((row.data as { excerpt: string }).excerpt))).toEqual([480, 7, 18]);
  } finally { store.close(); }
});

for (const event of ["Stop", "SessionEnd"] as const) test(`${event} prepares summaries for startup and the same compacted session`, async () => {
  const f = hookFixture();
  try {
    await f.seed();
    const sessionId = "summary";
    const current = { session_id: sessionId, transcript_path: join(f.root, sessionId + ".jsonl"), cwd: f.cwd };
    writeFileSync(current.transcript_path, [
      { type: "system", subtype: "away_summary", timestamp: new Date().toISOString(), content: "fresh recap marker" },
      { type: "user", isCompactSummary: true, timestamp: new Date().toISOString(), message: { content: "fresh compact marker" } },
    ].map(row => JSON.stringify({ ...row, sessionId, cwd: f.cwd })).join("\n") + "\n");
    expect(f.runFunctional(event, current).exitCode).toBe(0);
    const start = (input: object) => {
      const next = f.runFunctional("SessionStart", input);
      expect(next.exitCode, next.stderr.toString()).toBe(0);
      const output = JSON.parse(next.stdout.toString());
      expect(output.systemMessage).toBeUndefined();
      const context = output.hookSpecificOutput.additionalContext as string;
      expect(context).not.toContain("fresh compact marker");
      expect(Buffer.byteLength(context)).toBeLessThanOrEqual(1200);
      return context;
    };
    expect(start({ source: "startup" })).toContain("fresh recap marker");
    const compact = start({ source: "compact", ...current });
    expect(compact.match(/fresh recap marker/g)).toHaveLength(1);
    expect(compact).not.toContain("capture history deferred");
    for (const session_id of [sessionId, undefined]) {
      const deferred = start({ source: "compact", session_id });
      expect(deferred).toContain("capture history deferred for current session");
      expect(deferred).not.toContain("fresh recap marker");
    }
  } finally { f.close(); }
});

test("a summary commit invalidates the older cache before a failed refresh can claim completeness", async () => {
  const f = await fixture(), store = new CaptureStore({ memoryDir: f.base, project: f.project });
  try { store.append({ project: f.project, agent: "claude", event: "Recap", excerpt: "new durable summary" }); }
  finally { store.close(); }
  expect(readBriefCache(f.binding)).toBeUndefined();
  expect(readBriefCache(f.binding, 2)).toBeUndefined();
  const native = await sessionStartBrief(f.options);
  expect(native.coverage.capture).toBe("unavailable");
  expect(native.context).not.toContain("previous recap");
  expect(native.context).toContain("capture cache missing");
});

test("snapshot publication serializes against a competing summary writer and its later spool replay", async () => {
  const f = await fixture(), first = new CaptureStore({ memoryDir: f.base, project: f.project });
  try {
    first.withBriefCaptureSnapshot(() => {
      const second = new CaptureStore({ memoryDir: f.base, project: f.project, busyTimeoutMs: 0 });
      try { expect(second.append({ project: f.project, agent: "claude", event: "Compact", excerpt: "competing compact" })).toEqual({ spooled: true }); }
      finally { second.close(); }
      expect(readBriefCache(f.binding)).toBeDefined();
      expect(readBriefCache(f.binding, 2)).toBeDefined();
    });
    first.append({ project: f.project, agent: "claude", event: "PostToolUse", excerpt: "drain summary" });
    expect(first.briefCommitId).toBeGreaterThan(0);
    expect(readBriefCache(f.binding)).toBeUndefined();
    expect(readBriefCache(f.binding, 2)).toBeUndefined();
    buildCaptureBriefCache(first, { base: f.base, project: f.project, cwd: f.root, builtThrough: first.briefCommitId });
    expect(JSON.stringify(readBriefCache(f.binding)?.rows)).toContain("competing compact");
  } finally { first.close(); }
});

test("#1013 an ordinary hook rebuilds both caches after evicting the last summary", () => {
  const f = hookFixture();
  try {
    const store = new CaptureStore({ memoryDir: f.base, project: f.project, retentionDays: 365 });
    const binding = { directory: store.dir, project: f.project, section: "capture" as const };
    try {
      store.append({ project: f.project, agent: "claude", event: "Recap", excerpt: "old summary",
        at: new Date(Date.now() - 180 * 86400_000).toISOString() });
      buildCaptureBriefCache(store, { ...f, builtThrough: store.briefCommitId });
      expect(readBriefCache(binding, 2)?.rows).toHaveLength(1);
    } finally { store.close(); }
    // The worker opens the store with the default 90-day retention.
    expect(f.runFunctional("PostToolUse", { prompt: "ordinary append" }).exitCode).toBe(0);
    const rows = f.rows();
    expect(rows.map(row => row.event)).toEqual(["PostToolUse"]);
    for (const version of [2, undefined] as const)
      expect(readBriefCache(binding, version)).toMatchObject({ builtThrough: rows[0]!.id, rows: [] });
  } finally { f.close(); }
});

test("#1013 evicting an older summary requires publication even with the optional probe disabled", async () => {
  const f = await fixture(false), day = 86400_000;
  let now = Date.now();
  const store = new CaptureStore({ memoryDir: f.base, project: f.project, now: () => now, retentionDays: 90 });
  try {
    store.append({ project: f.project, agent: "claude", event: "Compact", excerpt: "old", at: new Date(now - 89 * day).toISOString() });
    store.append({ project: f.project, agent: "claude", event: "Recap", excerpt: "new" });
    const prepared = store.briefCommitId;
    const publish = () => buildCaptureBriefCache(store, { ...f.options, builtThrough: store.briefCommitId });
    publish();
    now += 2 * day;
    store.append({ project: f.project, agent: "claude", event: "PostToolUse", excerpt: "advance retention" });
    expect(store.rows().map(row => row.event)).toEqual(["Recap", "PostToolUse"]);
    expect(store.briefCommitId).toBe(prepared);
    expect(captureBriefNeedsRefresh(store, prepared, false)).toBe(true);
    const shared = briefCacheFile(f.binding);
    mkdirSync(shared);
    expect(publish).toThrow();
    rmSync(shared, { recursive: true });
    expect(captureBriefNeedsRefresh(store, prepared, false)).toBe(true);
    publish();
    expect(captureBriefNeedsRefresh(store, prepared, false)).toBe(false);
    expect(readBriefCache(f.binding, 2)?.rows).toHaveLength(1);
  } finally { store.close(); }
});

test("#1013 a later tool hook recovers a committed summary and abandoned capture temps only", () => {
  const f = hookFixture();
  try {
    const store = new CaptureStore({ memoryDir: f.base, project: f.project });
    const binding = { directory: store.dir, project: f.project, section: "capture" as const };
    const selected = briefCacheFile(binding, 2), shared = briefCacheFile(binding);
    try {
      store.append({ project: f.project, agent: "claude", event: "Compact", excerpt: "previous" });
      buildCaptureBriefCache(store, { ...f, builtThrough: store.briefCommitId });
      store.append({ project: f.project, agent: "claude", event: "Recap", excerpt: "recover me" });
    } finally { store.close(); }
    expect(existsSync(selected) || existsSync(shared)).toBe(false);
    // A worker died between exclusive creation and rename. Include the old writer's zero-byte form.
    const abandoned = [selected + ".123.0123456789abcdef.tmp", shared + ".456.0123456789abcdef.tmp",
      selected + ".tmp", shared + ".tmp"];
    for (const file of abandoned) writeFileSync(file, "", { mode: 0o600 });
    writeFileSync(shared + ".tmp", "partial");
    const unrelated = join(store.dir, "brief-curated.json.123.0123456789abcdef.tmp");
    writeFileSync(unrelated, "keep", { mode: 0o600 });
    const link = shared + ".789.0123456789abcdef.tmp", hard = selected + ".789.0123456789abcdef.tmp";
    symlinkSync(unrelated, link);
    linkSync(unrelated, hard);
    const ordinary = () => expect(f.runFunctional("PostToolUse", { prompt: "ordinary follow-up" }).exitCode).toBe(0);
    ordinary();
    for (const version of [2, undefined] as const) expect(JSON.stringify(readBriefCache(binding, version)?.rows)).toContain("recover me");
    for (const file of abandoned) expect(existsSync(file)).toBe(false);
    for (const file of [unrelated, link, hard]) expect(readFileSync(file, "utf8")).toBe("keep");
    const published = readFileSync(selected, "utf8");
    ordinary();
    expect(f.rows().filter(row => row.event === "PostToolUse")).toHaveLength(2);
    expect(readFileSync(selected, "utf8")).toBe(published);
  } finally { f.close(); }
});

test("#1013 the recovery probe finds a Record even without a Recap or Compact", () => {
  const f = hookFixture();
  try {
    const store = new CaptureStore({ memoryDir: f.base, project: f.project });
    const binding = { directory: store.dir, project: f.project, section: "capture" as const };
    try { store.append({ project: f.project, agent: "claude", event: "Record", paths: [], excerpt: "amem: decision | - | recover this Record" }); }
    finally { store.close(); }
    const blocked = briefCacheFile(binding, 2) + ".tmp", target = join(f.base, "other-file");
    writeFileSync(target, "keep", { mode: 0o600 });
    linkSync(target, blocked);
    expect(f.runFunctional("PostToolUse", { prompt: "ordinary" }).exitCode).toBe(0);
    expect(readBriefCache(binding, 2)?.rows[0]?.data).toMatchObject({ event: "Record", excerpt: "amem: decision | - | recover this Record" });
    expect(readBriefCache(binding)?.rows).toEqual(readBriefCache(binding, 2)!.rows);
    expect(readFileSync(blocked, "utf8")).toBe("keep");
    expect(statSync(target).nlink).toBe(2);
    expect(readdirSync(store.dir).filter(name => name.endsWith(".tmp"))).toEqual(["brief-capture-v2.json.tmp"]);
  } finally { f.close(); }
});

test("#1013 a tool-only shard without a cache has nothing to recover", () => {
  const f = hookFixture();
  try {
    expect(f.runFunctional("PostToolUse", { prompt: "ordinary" }).exitCode).toBe(0);
    expect(f.rows().map(row => row.event)).toEqual(["PostToolUse"]);
    const store = new CaptureStore({ memoryDir: f.base, project: f.project });
    try { expect(readdirSync(store.dir).filter(name => name.startsWith("brief-capture"))).toEqual([]); }
    finally { store.close(); }
  } finally { f.close(); }
});

test("retention eviction invalidates cached source rows without serving removed summaries", async () => {
  const f = await fixture(), store = new CaptureStore({ memoryDir: f.base, project: f.project, now: () => Date.now() + 366 * 24 * 3600_000 });
  try { expect(store.evict().expired).toBeGreaterThan(0); }
  finally { store.close(); }
  expect(readBriefCache(f.binding)).toBeUndefined();
  expect(readBriefCache(f.binding, 2)).toBeUndefined();
  const native = await sessionStartBrief(f.options);
  expect(native.context).not.toContain("previous recap");
  expect(native.context).toContain("capture cache missing");
});

test("equal-budget native and library reserve only the newest recap before saturated work, ahead of large Records", async () => {
  const f = await fixture(false), store = new CaptureStore({ memoryDir: f.base, project: f.project });
  const work = new WorkListStore({ base: f.base, project: f.project, policy: () => true });
  try {
    for (let i = 0; i < 4; i++) await work.write(`queue-${i}`, { status: "doing", title: `work-${i} ` + "w".repeat(65), detail: "d".repeat(10) });
  } finally { work.close(); }
  try {
    for (let i = 0; i < 2; i++) store.append({ project: f.project, agent: "claude", event: "Record", paths: [],
      excerpt: `amem: decision | - | ${i} ${"r".repeat(280)}` });
    const budget = 868; // The existing 1200-byte hook pool after the 332-byte Record instruction reservation.
    const options = { ...f.options, maxTokens: budget, timeRemaining: () => 2000 };
    const project = async () => [await sessionStartBrief(options), await sessionStartBrief({ ...options, nativeSession: undefined })];
    const workRows = (context: string) => context.split("\n").filter(line => line.startsWith('{"section":"work"')).length;
    buildCaptureBriefCache(store, { base: f.base, project: f.project, cwd: f.root, builtThrough: store.briefCommitId });
    const before = await project();
    store.append({ project: f.project, agent: "claude", event: "Recap", paths: [], at: new Date(Date.now() + 1000).toISOString(),
      excerpt: "newest reserved recap " + "n".repeat(60) });
    buildCaptureBriefCache(store, { base: f.base, project: f.project, cwd: f.root, builtThrough: store.briefCommitId });
    const one = await project();
    store.append({ project: f.project, agent: "claude", event: "Compact", paths: [], at: new Date(Date.now() - 1000).toISOString(),
      excerpt: "older deferred compact " + "o".repeat(60) });
    buildCaptureBriefCache(store, { base: f.base, project: f.project, cwd: f.root, builtThrough: store.briefCommitId });
    expect(readBriefCache(f.binding)?.rows.filter(row => (row.source as { event: string }).event !== "Record")).toHaveLength(2);
    const both = await project();
    expect(captureRows(both[0]!.context)).toEqual(captureRows(both[1]!.context));
    for (let i = 0; i < both.length; i++) {
      const result = both[i]!;
      expect(result.context).toContain("newest reserved recap");
      expect(result.context).not.toContain("older deferred compact");
      expect(captureRows(result.context).map(row => row.event)).toEqual(["Recap"]);
      expect(result.coverage.work).toBe("partial");
      expect(workRows(result.context)).toBeGreaterThan(0);
      expect(workRows(result.context)).toBeLessThan(workRows(before[i]!.context));
      expect(workRows(result.context)).toBe(workRows(one[i]!.context));
      expect(result.tokens).toBeLessThanOrEqual(budget);
    }
  } finally { store.close(); }
});

for (const fits of [true, false]) test("#932 newest summary reserves a prefix only when a whole line fits, fits=" + fits, async () => {
  const f = await fixture(), store = new CaptureStore({ memoryDir: f.base, project: f.project });
  try {
    const fill = fits ? "a" : '"';
    store.append({ project: f.project, agent: "claude", event: "Recap", paths: [fill.repeat(80), (fits ? "b" : fill).repeat(80)],
      excerpt: "oversized newest " + "x".repeat(224), at: new Date(Date.now() + 1000).toISOString() });
    buildCaptureBriefCache(store, { base: f.base, project: f.project, cwd: f.root, builtThrough: store.briefCommitId });
  } finally { store.close(); }
  const work = new WorkListStore({ base: f.base, project: f.project, policy: () => true });
  try { await work.write("must-keep-work", { status: "doing", title: "w".repeat(72), detail: "d".repeat(30) }); }
  finally { work.close(); }
  const native = await sessionStartBrief({ ...f.options, maxTokens: 600, timeRemaining: () => 2000 });
  if (fits) {
    const [row] = captureRows(native.context);
    expect(row?.excerpt).toStartWith("oversized newest");
    expect(row.excerpt.length).toBeLessThan(240);
    expect(row.paths).toEqual(["a".repeat(80), "b".repeat(80)]);
  } else {
    expect(native.context).toContain("must-keep-work");
    expect(native.context).not.toContain("oversized newest");
  }
  expect(native.context).not.toContain("previous recap");
  expect(native.coverage.capture).toBe("partial");
  expect(native.tokens).toBeLessThanOrEqual(600);
});

test("#932 over-768 shared cache summary stays canonical and is skipped whole as a later row", async () => {
  const f = await fixture(false), store = new CaptureStore({ memoryDir: f.base, project: f.project });
  try {
    store.append({ project: f.project, agent: "claude", event: "Recap", excerpt: "older " + '"'.repeat(470) });
    store.append({ project: f.project, agent: "claude", event: "Recap", excerpt: "first choice", at: new Date(Date.now() + 1000).toISOString() });
    buildCaptureBriefCache(store, { base: f.base, project: f.project, cwd: f.root, builtThrough: store.briefCommitId });
  } finally { store.close(); }
  const shared = readBriefCache(f.binding)!, selected = readBriefCache(f.binding, 2)!;
  expect(shared.rows).toEqual(selected.rows.map(({ fallback: _fallback, ...row }) => row));   // #1121: the fallback is selection-2 only
  expect(shared.rows).toHaveLength(2);
  expect(Buffer.byteLength(JSON.stringify(shared.rows[1]!.data))).toBeGreaterThan(768);
  expect(shared.partial).toBe(false);
  const ordinary = await sessionStartBrief({ ...f.options, maxTokens: 2400 });
  expect(captureRows(ordinary.context).map(row => row.excerpt)).toEqual(["first choice"]);
  expect(ordinary.coverage.capture).toBe("partial"); // No stale witness to set this flag.
  // Present only the short row in selection 2 and the oversized row through the N-1 witness.
  writeBriefCache(f.binding, { ...selected, rows: selected.rows.slice(0, 1) }, 2);
  writeBriefCache(f.binding, { ...shared, rows: shared.rows.slice(1), builtThrough: shared.builtThrough + 1 });
  const native = await sessionStartBrief({ ...f.options, maxTokens: 2400 });
  expect(captureRows(native.context).map(row => row.excerpt)).toEqual(["first choice"]);
  expect(native.coverage.capture).toBe("partial");
});

test("cache retains five whole Records and two summaries independently of the brief byte pool", async () => {
  const f = await fixture(false), store = new CaptureStore({ memoryDir: f.base, project: f.project });
  try {
    for (let i = 0; i < 5; i++) store.append({ project: f.project, agent: "claude", event: "Record", paths: [],
      excerpt: `amem: decision | - | ${i} ${"r".repeat(280)}` });
    store.append({ project: f.project, agent: "claude", event: "Record", paths: [],
      excerpt: "amem: decision | - | " + "한".repeat(280) });
    store.append({ project: f.project, agent: "claude", event: "Recap", excerpt: "first recap" });
    store.append({ project: f.project, agent: "claude", event: "Compact", excerpt: "second compact" });
    buildCaptureBriefCache(store, { base: f.base, project: f.project, cwd: f.root, builtThrough: store.briefCommitId });
    const cache = readBriefCache(f.binding)!;
    expect(cache.rows.map(row => (row.source as { event: string }).event)).toEqual([
      "Record", "Record", "Record", "Record", "Record", "Compact", "Recap",
    ]);
    expect(JSON.stringify(cache.rows)).not.toContain("한".repeat(280));
    expect(cache.partial).toBe(true);
    expect(statSync(briefCacheFile(f.binding)).size).toBeLessThanOrEqual(BRIEF_CACHE_BYTES);
  } finally { store.close(); }
});

test("the person-raised capture format floor gates native cache and library reads without discarding work", async () => {
  const f = await fixture(), work = new WorkListStore({ base: f.base, project: f.project, policy: () => true });
  try { await work.write("floor-work", { task: "allowed work above capture floor", status: "doing" }); }
  finally { work.close(); }
  const file = briefCacheFile(f.binding), before = readFileSync(file);
  // Acting as the person on this isolated fixture: production never writes format floors.
  writeFileSync(join(f.base, "formats.json"), JSON.stringify([{ surface: "capture", minReader: "99.0.0", since: "2026-11-09" }]));
  for (const native of [true, false]) {
    const result = await sessionStartBrief({ ...f.options, nativeSession: native ? f.options.nativeSession : undefined, timeRemaining: () => 2000 });
    expect(result.coverage.capture).toBe("unavailable");
    expect(result.context).not.toContain("previous recap");
    expect(result.context).toContain("allowed work above capture floor");
    if (native) expect(result.context).toContain("floor: upgrade amem");
    expect(result.tokens).toBeLessThanOrEqual(1200);
  }
  expect(readFileSync(file)).toEqual(before);
});

test("the person-raised home format floor gates both native and library capture caches and work", async () => {
  const f = await fixture(), work = new WorkListStore({ base: f.base, project: f.project, policy: () => true });
  try { await work.write("home-floor-work", { task: "work withheld by home floor", status: "doing" }); }
  finally { work.close(); }
  const file = briefCacheFile(f.binding), before = readFileSync(file);
  // Acting as the person on this isolated fixture; never inspect or change the real home's floor.
  writeFileSync(join(f.base, "formats.json"), JSON.stringify([{ surface: "home", minReader: "99.0.0", since: "2026-11-09" }]));
  for (const native of [true, false]) {
    const result = await sessionStartBrief({ ...f.options, nativeSession: native ? f.options.nativeSession : undefined, timeRemaining: () => 2000 });
    expect(result.coverage).toEqual({ work: "unavailable", curated: "unavailable", capture: "unavailable" });
    expect(result.context).not.toContain("previous recap");
    expect(result.context).not.toContain("work withheld by home floor");
    expect(result.tokens).toBeLessThanOrEqual(1200);
  }
  expect(readFileSync(file)).toEqual(before);
});

test("#1121 oversized capture config cannot expose cached recaps", async () => {
  const f = await fixture();
  const file = join(f.base, "capture-config.json");
  writeFileSync(file, "{");
  expect((await sessionStartBrief(f.options)).context).toContain("previous recap");
  writeFileSync(file, JSON.stringify({ retention_days: 1, pad: "x".repeat(65536) }));
  const oversized = await sessionStartBrief(f.options);
  expect(oversized.coverage.capture).toBe("unavailable");
  expect(oversized.context).not.toContain("previous recap");
});

test("#1121 invalid machine config cannot expose an expired cached recap", async () => {
  const f = await fixture();
  writeFileSync(join(f.base, "amem.config.json"), "{");
  const invalid = await sessionStartBrief({ ...f.options, now: () => Date.now() + 50 * 86400_000 });
  expect(invalid.context).not.toContain("previous recap");
});

test("#1121 SessionStart exits normally with an oversized capture configuration", async () => {
  const f = hookFixture();
  try {
    await f.seed();
    writeFileSync(join(f.base, "capture-config.json"), JSON.stringify({ pad: "x".repeat(65536) }));
    const result = f.runFunctional("SessionStart", { source: "startup" });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  } finally { f.close(); }
});

const FALLBACK_DAY = 86_400_000, FALLBACK_NOW = Date.now();
/** One session: a Recap 44 days old and, unless left out, a Compact 10 days old. Two days later only the Recap is past the 45-day window. */
async function fallbackFixture(rows: { event: string; daysAgo: number; excerpt: string }[] = [
  { event: "Recap", daysAgo: 44, excerpt: "aged recap" }, { event: "Compact", daysAgo: 10, excerpt: "retained compact" }], policy?: { piiPatterns: string[] }) {
  const f = await fixture(false), store = new CaptureStore({ memoryDir: f.base, project: f.project });
  for (const row of rows) store.append({ project: f.project, agent: "claude", event: row.event, session: "a".repeat(16), excerpt: row.excerpt, at: new Date(FALLBACK_NOW - row.daysAgo * FALLBACK_DAY).toISOString() });
  buildCaptureBriefCache(store, { base: f.base, project: f.project, cwd: f.root, builtThrough: store.briefCommitId, ...(policy ? { policy } : {}) });
  store.close();
  const brief = (days: number, options: object = {}) => sessionStartBrief({ ...f.options, now: () => FALLBACK_NOW + days * FALLBACK_DAY, timeRemaining: () => 1000, ...options });
  const cached = () => readBriefCache(f.binding, 2)!;
  const rewrite = (change: (row: BriefCacheRow) => BriefCacheRow) => { const cache = cached(); writeBriefCache(f.binding, { ...cache, rows: cache.rows.map(change) }, 2); };
  return { ...f, brief, cached, rewrite };
}

test("#1121 a cached brief shows the retained Compact once the session's Recap is past its window", async () => {
  const f = await fallbackFixture();
  const today = await f.brief(0);
  expect(today.context).toContain("aged recap"); expect(today.context).not.toContain("retained compact");
  const later = await f.brief(2);
  expect(later.context).not.toContain("aged recap"); expect(later.context).toContain("retained compact");
  expect(later.coverage.capture).toBe("complete");
  const expired = await f.brief(40);   // the Compact is past the window as well
  expect(expired.context).not.toContain("retained compact"); expect(expired.coverage.capture).toBe("partial");
});

test("#1121 a retained Compact shortened for display marks the section partial only when it is shown", async () => {
  const f = await fallbackFixture([{ event: "Recap", daysAgo: 44, excerpt: "aged recap" }, { event: "Compact", daysAgo: 10, excerpt: "retained compact " + "x".repeat(600) }]);
  expect(f.cached().rows[0]!.fallback!.partial).toBe(true);
  expect((await f.brief(0)).coverage.capture).toBe("complete");
  const later = await f.brief(2);
  expect(later.context).toContain("retained compact"); expect(later.coverage.capture).toBe("partial");
});

test("#1121 the fallback stays out of the compatibility cache, and a reader without it accepts the selected cache", async () => {
  const f = await fallbackFixture(), shared = readBriefCache(f.binding)!;
  expect(JSON.stringify(shared)).not.toContain("fallback"); expect(JSON.stringify(shared)).not.toContain("retained compact");
  const row = f.cached().rows[0]!;
  expect(row.fallback).toMatchObject({ source: { event: "Compact", excerpt: "retained compact" } });
  const { fallback: _fallback, ...released } = row;
  expect(released).toEqual(shared.rows[0]!);   // the released fields are unchanged beside the new key
  expect(validCachedCapture(row, f.project)).toBe(true);
});

test("#1121 an expired Recap without a usable fallback makes the section partial, and without any newer Compact it stays complete", async () => {
  const none = await fallbackFixture([{ event: "Compact", daysAgo: 45, excerpt: "older compact" }, { event: "Recap", daysAgo: 44, excerpt: "aged recap" }]);
  expect(none.cached().rows[0]!.fallback).toBeNull();
  expect((await none.brief(2)).coverage.capture).toBe("complete");

  const change: [string, (row: BriefCacheRow) => BriefCacheRow][] = [
    ["an older writer", ({ fallback: _fallback, ...row }) => row],
    ["another session", row => ({ ...row, fallback: { ...row.fallback!, source: { ...row.fallback!.source as object, session: "b".repeat(16) } } })],
    ["another event", row => ({ ...row, fallback: { source: row.source, data: row.data, partial: row.partial } })],
    ["a changed display", row => ({ ...row, fallback: { ...row.fallback!, data: { excerpt: "retained compact" } } })],
    ["a malformed value", row => ({ ...row, fallback: "retained compact" as never })],
  ];
  for (const [name, edit] of change) {
    const f = await fallbackFixture(); f.rewrite(edit);
    const result = await f.brief(2);
    expect(result.coverage.capture, name).toBe("partial");
    expect(result.context, name).not.toContain("retained compact"); expect(result.context, name).not.toContain("aged recap");
  }
  const refusedAtRead = await fallbackFixture();
  const read = await refusedAtRead.brief(2, { policy: { piiPatterns: ["retained compact"] } });
  expect(read.context).not.toContain("retained compact"); expect(read.coverage.capture).toBe("partial");
  const refusedAtBuild = await fallbackFixture(undefined, { piiPatterns: ["retained compact"] });
  expect(refusedAtBuild.cached().rows[0]).not.toHaveProperty("fallback");
  expect((await refusedAtBuild.brief(2)).coverage.capture).toBe("partial");
});

test("#1121 a fallback uses only free space: at 32 KiB every row stays and the fallback is left out", async () => {
  // Each quote takes two bytes in JSON and every row carries long paths, so the last fallbacks no longer fit.
  const paths = Array.from({ length: 5 }, (_, i) => `${i}${"p".repeat(250)}`);
  const long = (tag: string) => `${tag} ` + '"'.repeat(1900);
  const f = await fixture(false), store = new CaptureStore({ memoryDir: f.base, project: f.project, excerptBytes: 1_000_000 });
  for (const [index, session] of ["a", "b", "c"].entries()) {
    store.append({ project: f.project, agent: "claude", event: "Recap", session: session.repeat(16), paths, excerpt: long(`recap ${session}`), at: new Date(FALLBACK_NOW - (44 - index / 10) * FALLBACK_DAY).toISOString() });
    store.append({ project: f.project, agent: "claude", event: "Compact", session: session.repeat(16), paths, excerpt: long(`compact ${session}`), at: new Date(FALLBACK_NOW - 10 * FALLBACK_DAY + index).toISOString() });
  }
  buildCaptureBriefCache(store, { base: f.base, project: f.project, cwd: f.root, builtThrough: store.briefCommitId }); store.close();
  const selected = readBriefCache(f.binding, 2)!, shared = readBriefCache(f.binding)!;
  expect(statSync(briefCacheFile(f.binding, 2)).size).toBeLessThanOrEqual(BRIEF_CACHE_BYTES);
  expect(selected.rows.map(({ fallback: _fallback, ...row }) => row)).toEqual(shared.rows as never);
  expect(selected.rows).toHaveLength(3);
  expect(selected.rows.map(row => row.fallback === undefined ? "left out" : "kept")).toEqual(["kept", "kept", "left out"]);
});

test("#1121 a slow config read does not spend the transcript scan's budget, and the windows are read once", async () => {
  const f = await fallbackFixture(), id = "current-session", path = join(f.root, id + ".jsonl");
  writeFileSync(join(f.base, "capture-config.json"), JSON.stringify({ cap_mb: 512, retention_days: 45, tool_retention_days: 14 }));
  writeFileSync(path, JSON.stringify({ type: "system", subtype: "away_summary", timestamp: new Date().toISOString(), content: "current tail recap", sessionId: id, cwd: f.root }) + "\n");
  // #1296: the scan's own 30 ms limit reads this clock, so only the config read spends time, however slow the runner is.
  let reads = 0, clock = performance.now();
  const now = spyOn(performance, "now").mockImplementation(() => clock);
  let spy: { mockRestore(): void } | undefined;
  try {
    spy = spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, options?: unknown) => {
      if (String(file).endsWith("capture-config.json")) { reads++; clock += 40; }
      return (originalReadFileSync as (p: fs.PathOrFileDescriptor, o?: unknown) => string | Buffer)(file, options);
    }) as typeof fs.readFileSync);
    for (const cachePresent of [true, false]) {
      if (!cachePresent) rmSync(briefCacheFile(f.binding, 2));
      reads = 0;
      const result = await sessionStartBrief({ ...f.options, timeRemaining: () => 1000, transcript: { path, sessionId: id, source: "compact" } });
      expect(result.context).toContain("current tail recap"); expect(reads).toBe(1);
    }
  } finally { spy?.mockRestore(); now.mockRestore(); }
});
