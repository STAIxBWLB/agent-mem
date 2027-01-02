import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as spool from "../src/hook-spool.ts";
import * as brief from "../src/brief-capture.ts";
import { briefCacheFile, readBriefCache } from "../src/brief-cache.ts";
import { ingestTranscript, type IngestKind } from "../src/ingest.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { sessionStartBrief } from "../src/session-brief.ts";
import { hookFixture, hookBin } from "./fakes/hooks-fixture.ts";

const clean: (() => void)[] = [], original = { ...process.env };
afterEach(() => { for (const close of clean.splice(0)) close(); for (const key of ["HOME", "AMEM_HOME", "AGENTHUB_HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "CODEX_HOME", "CODEX_THREAD_ID"]) { if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key]; } });
const at = new Date(Date.now() - 3600000).toISOString();
const valid = "amem: fix | src/read.ts#load | stale cache -> recheck source; basis:test";
const malformed = "amem: fix | - | invalid anchorless fix";
const line = (value: unknown) => JSON.stringify(value) + "\n";
function fixture(kind: IngestKind) {
  const f = hookFixture(); clean.push(f.close);
  for (const key of ["HOME", "AMEM_HOME", "AGENTHUB_HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"]) process.env[key] = f.env[key];
  const file = join(f.root, "native.jsonl"), session = randomUUID();
  const header = kind === "codex" ? { type: "session_meta", timestamp: at, payload: { id: session, cwd: f.cwd, source: "cli" } }
    : kind === "pi" ? { type: "session", version: 3, id: session, timestamp: at, cwd: f.cwd }
      : kind === "kimi" ? { type: "metadata", protocol_version: "1.5" } : undefined;
  if (kind === "kimi") writeFileSync(join(f.root, "state.json"), JSON.stringify({ cwd: f.cwd }));
  const message = (text: string, extras: Record<string, any> = {}) => kind === "codex"
    ? [{ type: "response_item", timestamp: at, payload: { type: "message", id: randomUUID(), role: "assistant", phase: "final_answer", content: [{ type: "output_text", text }], ...extras } }]
    : kind === "pi" ? [{ type: "message", id: randomUUID(), parentId: null, timestamp: at, message: { role: "assistant", content: [{ type: "text", text }], api: "openai-responses", provider: "openai", model: "fixture", timestamp: Date.parse(at), stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, ...extras } }]
      : kind === "kimi" ? (() => { const uuid = randomUUID(), agentId = extras.agentId ?? "main"; return [
        { type: "context.append_loop_event", time: Date.parse(at), agentId, event: { type: "step.begin", uuid } },
        { type: "context.append_loop_event", time: Date.parse(at), agentId, event: { type: "content.part", stepUuid: uuid, part: { type: "text", text } } },
        { type: "context.append_loop_event", time: Date.parse(at), agentId, event: { type: "step.end", uuid, messageId: randomUUID(), finishReason: extras.finishReason ?? "end_turn" } },
      ]; })()
        : [{ uuid: randomUUID(), parentUuid: null, sessionId: session, version: "0.26.1", timestamp: at, type: "assistant", cwd: f.cwd, message: { role: "model", parts: [{ text }] }, ...extras }];
  const write = (...rows: unknown[]) => writeFileSync(file, (header ? line(header) : "") + rows.map(line).join(""));
  const run = () => ingestTranscript(kind, { cwd: f.cwd, base: f.base, files: [file] });
  const rows = () => { const store = new CaptureStore({ memoryDir: f.base, project: f.project }); try { return store.rows({ limit: 200 }); } finally { store.close(); } };
  return { ...f, file, header, message, write, run, rows };
}

function startup(f: ReturnType<typeof fixture>): string {
  const child = f.runFunctional("SessionStart", { source: "startup" }, {}, 2000, "codex");
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  const context = JSON.parse(child.stdout.toString()).hookSpecificOutput.additionalContext;
  expect(Buffer.byteLength(context)).toBeLessThanOrEqual(1200);
  expect(context).toContain("coverage work=");
  return context;
}

function discovered(count: number) {
  const f = fixture("codex"), folder = join(f.env.CODEX_HOME!, "sessions");
  process.env.CODEX_HOME = f.env.CODEX_HOME!;
  mkdirSync(folder, { recursive: true });
  // Existing shard. Place the current session last in the normal hash rotation.
  const store = new CaptureStore({ memoryDir: f.base, project: f.project }); store.close();
  const files = Array.from({ length: count }, () => {
    const id = randomUUID(), file = join(folder, `rollout-2026-01-01T00-00-00-${id}.jsonl`);
    return { file, id, hash: createHash("sha256").update("codex\n" + file).digest("hex") };
  }).sort((a, b) => a.hash.localeCompare(b.hash));
  const source = (index: number, cwd = f.cwd) => {
    const { file, id } = files[index]!;
    writeFileSync(file, line({ type: "session_meta", timestamp: at, payload: { id, cwd, source: "cli" } }) +
      f.message(valid.replace("stale cache", "source-" + index)).map(line).join(""));
  };
  const current = files.at(-1)!;
  const ingest = (maxFiles?: number, thread: string = current.id) => ingestTranscript("codex", { base: f.base, cwd: f.cwd, maxFiles, thread });
  return { f, files, current, source, ingest };
}

const filler = line({ type: "event_msg", timestamp: at, payload: { type: "token_count", info: "x".repeat(2500) } });
const bulk = (mib: number) => filler.repeat(Math.ceil(mib * 1024 * 1024 / filler.length));

for (const hinted of [false, true]) test("#1239 the project tail beats foreign backfill " + (hinted ? "with" : "without") + " a hint", async () => {
  const { f, source, files, current } = discovered(5);
  const foreign = bulk(9);
  for (let i = 0; i < 4; i++) {
    source(i, f.env.HOME!);
    // Even a file that starts elsewhere can change into this project at its last turn.
    appendFileSync(files[i]!.file, foreign + line({ type: "turn_context", payload: { cwd: f.cwd } }) +
      f.message("backfill-" + i).map(line).join(""));
  }
  source(4);
  const tail = valid.replace("stale cache", "tail");
  appendFileSync(current.file, bulk(10) + f.message(tail).map(line).join(""));
  const run = () => ingestTranscript("codex", { base: f.base, cwd: f.cwd, thread: hinted ? current.id : undefined });
  let first: number | undefined, last: number | undefined, remaining = true;
  for (let call = 1; call <= 30 && remaining; call++) {
    const receipt = await run();
    expect(receipt.errors).toBe(0);
    expect(Object.values(receipt.skipReasons!).reduce((sum, n) => sum + n, 0)).toBe(receipt.skipped);
    remaining = receipt.remaining;
    const records = f.rows().filter(row => row.event === "Record");
    if (records.length) first ??= call;
    if (records.some(row => row.excerpt === tail)) last ??= call;
  }
  expect(first).toBe(1);
  expect(last).toBeLessThanOrEqual(hinted ? 5 : 3);
  expect(remaining).toBe(false);
  expect(await run()).toMatchObject({ read: 0, imported: 0, errors: 0, remaining: false });
  expect(f.rows().filter(row => row.event === "Record")).toHaveLength(2);
  expect(f.rows().filter(row => row.excerpt?.startsWith("backfill-")).map(row => row.excerpt).sort())
    .toEqual(["backfill-0", "backfill-1", "backfill-2", "backfill-3"]);
}, 60_000);

test("#1239 the bounded lookahead admits multiple local files and charges header reads to the pass", async () => {
  const { f, source, files } = discovered(4);
  source(0, f.env.HOME!);
  appendFileSync(files[0]!.file, filler.repeat(40));
  source(1); source(2); source(3);
  writeFileSync(join(f.base, "settings.json"), JSON.stringify({ "ingest.max_records": 12, "ingest.max_files": 3 }));
  const run = () => ingestTranscript("codex", { base: f.base, cwd: f.cwd });
  // Three header probes leave nine rows. Two local files precede the long
  // foreign file, and the fourth file stays outside this pass.
  expect(await run()).toMatchObject({ files: 3, read: 9, remaining: true, errors: 0, records: { staged: 2 } });
  expect(f.rows().filter(row => row.event === "Record").map(row => row.excerpt).sort()).toEqual(
    [1, 2].map(i => valid.replace("stale cache", "source-" + i)));
  expect(await run()).toMatchObject({ records: { staged: 1 } });
});

test("#1239 even a full slice of new hinted data per call leaves turns for older sources", async () => {
  const { f, source, current, ingest } = discovered(4);
  for (let i = 0; i < 4; i++) source(i);
  for (let i = 0; i < 6; i++) {
    appendFileSync(current.file, bulk(4));
    expect(await ingest(1)).toMatchObject({ files: 1, errors: 0, remaining: true });
  }
  expect(f.rows().filter(row => row.event === "Record")).toHaveLength(4);
}, 30_000);

test("#1224 existing Codex shard gives the current file a first turn and finishes older files", async () => {
  const { f, source, current, ingest } = discovered(33);
  for (let i = 0; i < 33; i++) source(i, i === 31 || i === 32 ? f.cwd : f.env.HOME!);
  const publish = spyOn(brief, "buildCaptureBriefCache"), open = fs.openSync;
  let publishedAtBackfill: number | undefined;
  const spy = spyOn(fs, "openSync").mockImplementation(((name: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    if (typeof name === "string" && name.endsWith(".jsonl") && name.startsWith(f.env.CODEX_HOME!) && name !== current.file)
      publishedAtBackfill ??= publish.mock.calls.length;
    return open(name, flags, mode);
  }) as typeof fs.openSync);
  try {
    expect(await ingest()).toMatchObject({ files: 32, read: 64, remaining: true, errors: 0, records: { staged: 1 } });
    expect(publishedAtBackfill).toBe(1);
    expect(publish).toHaveBeenCalledTimes(1);
  } finally { spy.mockRestore(); publish.mockRestore(); }
  expect(f.rows().filter(row => row.event === "Record").map(row => row.excerpt)).toEqual([valid.replace("stale cache", "source-32")]);
  expect(startup(f)).toContain("source-32");
  expect(await ingest()).toMatchObject({ remaining: false, errors: 0, records: { staged: 1 } });
  expect(f.rows().filter(row => row.event === "Record")).toHaveLength(2);
});

// Codex passes the ending thread only on the hook's stdin. The variable names the parent when Codex starts inside a Codex shell.
for (const inherited of [false, true]) test(`#1224 the registered SessionEnd hook puts the ending session first${inherited ? " over an inherited thread" : ""}`, async () => {
  const { f, source, current, files } = discovered(33);
  for (let i = 0; i < 33; i++) source(i, i > 30 ? f.cwd : f.env.HOME!);
  const { CODEX_THREAD_ID: _, ...env } = f.env;
  // Stream the payload as a hook host does. On Linux, Bun passes a Buffer stdin as a regular file, which ingest does not read.
  const child = Bun.spawn(["/bin/sh", "-c", `'${process.execPath}' --smol '${hookBin}' ingest codex --json`], {
    cwd: f.cwd, env: { ...env, ...(inherited ? { CODEX_THREAD_ID: files[31]!.id } : {}) }, stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 30_000,
  });
  child.stdin.write(JSON.stringify({ session_id: current.id, transcript_path: current.file, cwd: f.cwd, hook_event_name: "SessionEnd", reason: "other" }));
  child.stdin.end();
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, stderr).toBe(0);
  expect(JSON.parse(stdout)).toMatchObject({ files: 32, remaining: true, errors: 0 });
  expect(startup(f)).toContain("source-32");
}, 40_000);

test("#1224 a silent open stdin falls back to CODEX_THREAD_ID and never holds ingest", async () => {
  const { f, source, current } = discovered(33);
  for (let i = 0; i < 33; i++) source(i, i > 30 ? f.cwd : f.env.HOME!);
  const child = Bun.spawn([process.execPath, "--smol", hookBin, "ingest", "codex", "--json"], {
    cwd: f.cwd, env: { ...f.env, CODEX_THREAD_ID: current.id }, stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 30_000,
  });
  const receipt = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  child.stdin.end();
  expect(JSON.parse(receipt)).toMatchObject({ files: 32, remaining: true, errors: 0 });
  expect(startup(f)).toContain("source-32");
}, 40_000);

test("#1224 one file per call still advances backfill while the hinted transcript grows", async () => {
  const { f, current, source, ingest } = discovered(3);
  for (let i = 0; i < 3; i++) source(i);
  for (let i = 0; i < 4; i++) {
    appendFileSync(current.file, line({ type: "padding" }));
    expect(await ingest(1)).toMatchObject({ files: 1, errors: 0 });
  }
  expect(f.rows().filter(row => row.event === "Record")).toHaveLength(3);
});

for (const hint of ["path", "foreign"] as const) test(`#1224 Codex ${hint} hint cannot enlarge discovery or bypass project scope`, async () => {
  const { f, source, ingest } = discovered(2);
  source(0); source(1, f.env.HOME!);
  f.write(...f.message(valid));
  const thread = hint === "path" ? f.file : undefined;
  const first = await ingest(1, thread);
  expect(first).toMatchObject({ files: 1, errors: 0, remaining: true, records: { staged: hint === "path" ? 1 : 0 } });
  await ingest(1, thread);
  expect(f.rows().filter(row => row.event === "Record").map(row => row.excerpt)).toEqual([valid.replace("stale cache", "source-0")]);
});

test("#1224 a committed Codex batch publishes once before native startup and recovers a missing cache at EOF", async () => {
  const f = fixture("codex");
  f.write(...f.message(valid), ...f.message(valid.replace("stale cache", "next result")));
  const publish = spyOn(brief, "buildCaptureBriefCache");
  try {
    expect(await f.run()).toMatchObject({ errors: 0, records: { staged: 2 } });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(startup(f).split(valid)).toHaveLength(2);
    expect(await f.run()).toMatchObject({ read: 0, errors: 0 });
    expect(publish).toHaveBeenCalledTimes(1);
    const store = new CaptureStore({ memoryDir: f.base, project: f.project }); store.close();
    rmSync(briefCacheFile({ directory: store.dir, project: f.project, section: "capture" }, 2));
    expect(startup(f)).toContain("capture cache missing");
    expect(await f.run()).toMatchObject({ read: 0, errors: 0 });
    expect(publish).toHaveBeenCalledTimes(2);
    expect(startup(f).split(valid)).toHaveLength(2);
  } finally { publish.mockRestore(); }
});

test("#1224 busy publication retains the Record and reports a retry without replaying the source", async () => {
  const f = fixture("codex");
  f.write(...f.message(valid));
  const publish = spyOn(brief, "buildCaptureBriefCache").mockImplementation(() => { throw Error("SQLITE_BUSY"); });
  try {
    expect(await f.run()).toMatchObject({ errors: 1, reason: "brief_unavailable", remaining: true, records: { staged: 1 } });
    expect(startup(f)).toContain("capture cache missing");
  } finally { publish.mockRestore(); }
  expect(await f.run()).toMatchObject({ errors: 0, remaining: false, read: 0, records: { staged: 0 } });
  expect(f.rows().filter(row => row.event === "Record")).toHaveLength(1);
  expect(startup(f).split(valid)).toHaveLength(2);
});

for (const pass of ["current-first", "backfill-first"]) test(`#1224 the current Record stays cached at every source of a ${pass} pass`, async () => {
  const { f, current, source, ingest } = discovered(4);
  for (let i = 0; i < 4; i++) source(i);
  const store = new CaptureStore({ memoryDir: f.base, project: f.project }); store.close();
  const binding = { directory: store.dir, project: f.project, section: "capture" as const };
  // One file per call hands the whole first pass to the current session, so the next pass owes its turn to backfill.
  const before = pass === "backfill-first" ? 1 : 0;
  if (before) expect(await ingest(1)).toMatchObject({ files: 1, errors: 0, records: { staged: 1 } });
  const seen: boolean[] = [], open = fs.openSync;
  const spy = spyOn(fs, "openSync").mockImplementation(((name: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    if (typeof name === "string" && name.endsWith(".jsonl") && name.startsWith(f.env.CODEX_HOME!) && name !== current.file)
      seen.push(JSON.stringify(readBriefCache(binding, 2)?.rows ?? []).includes("source-3"));
    return open(name, flags, mode);
  }) as typeof fs.openSync);
  try { expect(await ingest()).toMatchObject({ errors: 0, remaining: false, records: { staged: 4 - before } }); }
  finally { spy.mockRestore(); }
  expect(seen.length).toBeGreaterThanOrEqual(3);
  expect(seen).not.toContain(false);
});

test("#1224 a transient early publication failure is recovered by the final attempt", async () => {
  const { f, source, ingest } = discovered(3);
  for (let i = 0; i < 3; i++) source(i, i === 2 ? f.cwd : f.env.HOME!);
  const publish = spyOn(brief, "buildCaptureBriefCache").mockImplementationOnce(() => { throw Error("SQLITE_BUSY"); });
  try {
    const result = await ingest();
    expect(result).toMatchObject({ errors: 0, remaining: false, records: { staged: 1 } });
    expect(result.reason).toBeUndefined();
    expect(publish).toHaveBeenCalledTimes(2);
  } finally { publish.mockRestore(); }
  expect(startup(f)).toContain("source-2");
});

test("#1224 blocked cache temps keep reporting until they are cleared", async () => {
  const f = fixture("codex"); f.write(...f.message(valid));
  const store = new CaptureStore({ memoryDir: f.base, project: f.project }); store.close();
  const binding = { directory: store.dir, project: f.project, section: "capture" as const };
  const temps = [briefCacheFile(binding, 2) + ".tmp", briefCacheFile(binding) + ".tmp"];
  for (const temp of temps) mkdirSync(temp);
  for (let attempt = 0; attempt < 2; attempt++)
    expect(await f.run()).toMatchObject({ errors: 1, reason: "brief_unavailable", remaining: true });
  for (const temp of temps) rmSync(temp, { recursive: true });
  expect(await f.run()).toMatchObject({ errors: 0, remaining: false, read: 0 });
  expect(startup(f)).toContain(valid);
});

test("#1224 a host screen never publishes a shared standalone snapshot", async () => {
  const f = fixture("codex"); f.write(...f.message(valid));
  const result = await ingestTranscript("codex", { cwd: f.cwd, base: f.base, files: [f.file], policy: { host: { screen: async () => true } } });
  expect(result.records?.staged).toBe(1);
  expect(startup(f)).toContain("capture cache missing");
});

for (const kind of ["codex", "pi", "kimi"] as const) {
  test(`${kind}: valid main final Records use capture staging, malformed lines refuse, and tool/nonfinal rows never yield Records`, async () => {
    const f = fixture(kind);
    const nonfinal = kind === "codex" ? { phase: "commentary" } : kind === "pi" ? { stopReason: "toolUse", content: [{ type: "toolCall", id: "tool-1", name: "read", arguments: { text: valid } }] } : { finishReason: "tool_use" };
    f.write(...f.message(valid + "\n" + malformed), ...f.message(valid.replace("stale cache", "not final"), nonfinal));
    const result = await f.run(), records = f.rows().filter(row => row.event === "Record");
    expect(result.errors).toBe(0); expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ agent: kind, excerpt: valid, paths: ["src/read.ts#load"], at });
    expect(records[0]!.session).toMatch(/^[a-f0-9]{16}$/);
    expect(result.records).toMatchObject({ supported: true, staged: 1, refused: { record_invalid: 1 }, duplicatesSkipped: 0 });
    const again = await f.run(); expect(again.records).toMatchObject({ found: 0, staged: 0, duplicatesSkipped: 0 }); expect(f.rows().filter(row => row.event === "Record")).toHaveLength(1);
  });
  for (const where of ["home", "repo"] as const) test(`${kind}: ${where} records=false disables extraction without changing ordinary intake`, async () => {
    const f = fixture(kind); f.write(...f.message(valid));
    const dir = where === "home" ? f.base : join(f.cwd, ".amem"); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, where === "home" ? "amem.config.json" : "config"), JSON.stringify({ records: false }));
    const result = await f.run(); expect(result.errors).toBe(0); expect(result.records).toMatchObject({ found: 0, staged: 0 }); expect(f.rows().some(row => row.event === "Record")).toBe(false);
    if (kind === "codex") expect(startup(f)).not.toContain(valid);
    if (kind !== "kimi") expect(result.imported).toBe(1);
  });
  test(`${kind}: explicit child attribution cannot supply main-session Records`, async () => {
    const f = fixture(kind);
    if (kind === "codex") (f.header as any).payload.source = { subagent: "review" };
    if (kind === "pi") (f.header as any).parentSession = join(f.root, "parent.jsonl");
    f.write(...f.message(valid, kind === "kimi" ? { agentId: "child-agent" } : {}));
    const result = await f.run(); expect(result.records!.staged).toBe(0); expect(f.rows().filter(row => row.event === "Record")).toEqual([]);
    if (kind === "codex") expect(startup(f)).not.toContain(valid);
  });
  test(`${kind}: ingested Records use the existing brief slot and byte cap`, async () => {
    const f = fixture(kind); f.write(...f.message(valid)); await f.run();
    const brief = await sessionStartBrief({ cwd: f.cwd, base: f.base, project: f.project });
    expect(brief.context).toContain('"event":"Record"'); expect(brief.context).toContain("stale cache"); expect(Buffer.byteLength(brief.context)).toBeLessThanOrEqual(1200);
  });
}

test("Kimi 1.5 completes on end_turn; tool_use, error and interrupted stay finality-unavailable", async () => {
  const f = fixture("kimi");
  f.write(...f.message(valid), ...f.message(valid.replace("stale cache", "tool turn"), { finishReason: "tool_use" }),
    ...f.message(valid.replace("stale cache", "error turn"), { finishReason: "error" }), ...f.message(valid.replace("stale cache", "interrupted turn"), { finishReason: "interrupted" }));
  const result = await f.run();
  expect(result.errors).toBe(0);
  expect(result.records).toMatchObject({ supported: true, found: 4, staged: 1, duplicatesSkipped: 0, refused: { "finality-unavailable": 3 } });
  expect(f.rows().filter(row => row.event === "Record").map(row => row.excerpt)).toEqual([valid]);
});

test("a Codex header's multi-kilobyte base_instructions does not refuse the session or its Records", async () => {
  const f = fixture("codex");
  // Real session_meta lines carry about 21.8 KB here, over the screen's 16 KiB single-string bound.
  (f.header as any).payload.base_instructions = "x".repeat(21_866);
  (f.header as any).payload.git = { repository_url: "git@github.com:someone/amem.git", commit_hash: "0".repeat(40) };
  f.write(...f.message(valid));
  const result = await f.run();
  expect(result.errors).toBe(0);
  expect(result.records).toMatchObject({ supported: true, found: 1, staged: 1, duplicatesSkipped: 0, refused: {} });
  expect(f.rows().filter(row => row.event === "Record").map(row => row.excerpt)).toEqual([valid]);
});

test("Qwen native text has no finality marker: report refusal, preserve ordinary capture, ignore thought/tool/subagent text", async () => {
  const f = fixture("qwen");
  f.write(...f.message(valid + "\n" + malformed), ...f.message(valid, { isSidechain: true, agentId: "child" }),
    ...f.message("", { message: { role: "model", parts: [{ text: valid, thought: true }] } }),
    ...f.message("", { message: { role: "model", parts: [{ functionCall: { name: "read", args: { text: valid } } }] } }));
  const result = await f.run();
  expect(result.records).toEqual({ supported: false, found: 2, staged: 0, duplicatesSkipped: 0, refused: { record_invalid: 1, "finality-unavailable": 1 } });
  expect(result.imported).toBe(3); expect(f.rows().filter(row => row.event === "Record")).toEqual([]);
  expect((await f.run()).records!.found).toBe(0);
});

test("existing EOF cursors are never reset or backfilled when extraction becomes enabled", async () => {
  const f = fixture("codex"); mkdirSync(f.base, { recursive: true }); const config = join(f.base, "amem.config.json");
  writeFileSync(config, JSON.stringify({ records: false })); f.write(...f.message(valid)); await f.run();
  writeFileSync(config, JSON.stringify({ records: true }));
  const idle = await f.run(); expect(idle.read).toBe(0); expect(idle.records!.found).toBe(0); expect(f.rows().filter(row => row.event === "Record")).toHaveLength(0);
  appendFileSync(f.file, f.message(valid.replace("stale cache", "new current result")).map(line).join(""));
  expect((await f.run()).records!.staged).toBe(1); expect(f.rows().filter(row => row.event === "Record")).toHaveLength(1);
});

test("lost source cursor replays the same Record receipt and counts its duplicate instead of adding a row", async () => {
  const f = fixture("codex"); f.write(...f.message(valid)); await f.run();
  const store = new CaptureStore({ memoryDir: f.base, project: f.project }), dir = join(store.dir, "ingest"); store.close();
  for (const name of readdirSync(dir)) if (name.endsWith(".db")) rmSync(join(dir, name));
  const repeated = await f.run(); expect(repeated.records).toMatchObject({ staged: 0, duplicatesSkipped: 1 }); expect(f.rows().filter(row => row.event === "Record")).toHaveLength(1);
});

test("Record screens preserve full source privacy and anchor policy before writing a whole canonical line", async () => {
  const f = fixture("codex"); f.write(...f.message(valid));
  mkdirSync(join(f.cwd, ".amem")); writeFileSync(join(f.cwd, ".amem", "config"), JSON.stringify({ denyPaths: ["src/read.ts"] }));
  const result = await f.run(); expect(result.records).toMatchObject({ found: 1, staged: 0, refused: { record_policy: 1 } }); expect(f.rows().filter(row => row.event === "Record")).toHaveLength(0);
  expect(startup(f)).not.toContain(valid);
});

test("source replacement during an awaited Record screen cannot publish a pending body", async () => {
  const f = fixture("codex"); f.write(...f.message(valid));
  let changed = false;
  const result = await ingestTranscript("codex", { cwd: f.cwd, base: f.base, files: [f.file], policy: { host: { screen: async (value: unknown) => {
    if (!changed && JSON.stringify(value).includes('"event":"Record"')) { changed = true; appendFileSync(f.file, line({ type: "event_msg", timestamp: at, payload: { type: "task_complete" } })); }
    return true;
  } } } });
  expect(changed).toBe(true); expect(result.remaining).toBe(true); expect(f.rows().filter(row => row.event === "Record")).toHaveLength(0);
  expect(startup(f)).not.toContain(valid);
  const pending = join(f.base, "hook-spool"); expect(existsSync(pending) ? readdirSync(pending).filter(name => name.startsWith("hook-v4-")) : []).toEqual([]);
});

for (const kind of ["codex", "pi", "kimi", "qwen"] as const) test(`${kind} ingest --json exposes Record counters without a new ingest-kind CLI`, () => {
  const f = fixture(kind);
  const root = kind === "codex" ? f.env.CODEX_HOME! : kind === "kimi" ? join(f.env.HOME!, ".kimi-code") : kind === "pi" ? join(f.env.HOME!, ".pi", "agent") : join(f.env.HOME!, ".qwen");
  const sourceDir = kind === "qwen" ? join(root, "projects", "fixture", "chats") : join(root, "sessions", "fixture");
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(join(sourceDir, kind === "kimi" ? "wire.jsonl" : "rollout-record.jsonl"), (f.header ? line(f.header) : "") + f.message(valid).map(line).join(""));
  if (kind === "kimi") writeFileSync(join(sourceDir, "state.json"), JSON.stringify({ cwd: f.cwd }));
  const child = Bun.spawnSync([process.execPath, hookBin, "ingest", kind, "--json"], { cwd: f.cwd, env: f.env, stdout: "pipe", stderr: "pipe", timeout: 5000 });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  expect(JSON.parse(child.stdout.toString()).records).toMatchObject(kind === "qwen"
    ? { supported: false, found: 1, staged: 0, refused: { "finality-unavailable": 1 }, duplicatesSkipped: 0 }
    : { supported: true, found: 1, staged: 1, refused: {}, duplicatesSkipped: 0 });
});

for (const kind of ["codex", "pi"] as const) test(`${kind}: a complete physical message tail waits, then extracts only after the newline`, async () => {
  const f = fixture(kind), message = f.message(valid)[0]!;
  writeFileSync(f.file, line(f.header) + JSON.stringify(message));
  const incomplete = await f.run(); expect(incomplete.remaining).toBe(true); expect(incomplete.records!.staged).toBe(0);
  appendFileSync(f.file, "\n"); expect((await f.run()).records!.staged).toBe(1);
});

test("Kimi completion requires the matching step identity and no prior privacy/tool refusal", async () => {
  const f = fixture("kimi"), rows = f.message(valid);
  (rows[2] as any).event.uuid = randomUUID(); f.write(...rows);
  const missing = await f.run(); expect(missing.records).toMatchObject({ staged: 0, refused: { "finality-unavailable": 1 } }); expect(f.rows().filter(row => row.event === "Record")).toEqual([]);
});

test("Kimi split windows refuse unknown completion instead of inventing a persistent backfill", async () => {
  const f = fixture("kimi"), native = f.message(valid); f.write(...native);
  const prefix = line(f.header) + native.slice(0, 2).map(line).join("");
  const first = await ingestTranscript("kimi", { cwd: f.cwd, base: f.base, files: [f.file], maxBytes: Buffer.byteLength(prefix) });
  expect(first.remaining).toBe(true); expect(first.records).toMatchObject({ staged: 0, refused: { "finality-unavailable": 1 } });
  expect((await f.run()).records!.staged).toBe(0); expect(f.rows().filter(row => row.event === "Record")).toEqual([]);
});


test("tightening source-only privacy during an awaited full-envelope screen cannot publish a Record", async () => {
  const f = fixture("codex"), native = f.message(valid);
  (native[0] as any).sourceNote = "source-only-marker";
  f.write(...native); let changed = false;
  const result = await ingestTranscript("codex", { cwd: f.cwd, base: f.base, files: [f.file], policy: { host: { screen: async (value: unknown) => {
    if (!changed && Array.isArray(value) && JSON.stringify(value).includes("source-only-marker")) {
      changed = true; writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["source-only-marker"] }));
    }
    return true;
  } } } });
  expect(changed).toBe(true); expect(result.remaining).toBe(true); expect(result.records!.staged).toBe(0);
  expect(f.rows().filter(row => row.event === "Record")).toEqual([]);
  const pending = join(f.base, "hook-spool"); expect(existsSync(pending) ? readdirSync(pending).filter(name => name.startsWith("hook-v4-")) : []).toEqual([]);
});


for (const kind of ["codex", "pi", "kimi"] as const) test(`${kind}: duplicate native message identity in one window reports the receipt duplicate`, async () => {
  const f = fixture(kind), native = f.message(valid); f.write(...native, ...native);
  const result = await f.run();
  expect(result.records).toMatchObject({ found: 2, staged: 1, duplicatesSkipped: 1 });
  expect(f.rows().filter(row => row.event === "Record")).toHaveLength(1);
});

for (const kind of ["codex", "kimi"] as const) test(`${kind}: staging backpressure holds the source commit behind the whole Record frame`, async () => {
  const f = fixture(kind); f.write(...f.message(valid + "\n" + valid.replace("stale cache", "other cache")));
  const originalStage = spool.stageTranscriptCapture; let publications = 0;
  const failed = spyOn(spool, "stageTranscriptCapture").mockImplementation(async (...args) => {
    if (++publications === 2) throw new spool.HookSpoolFull();
    return originalStage(...args);
  });
  try { expect((await f.run()).remaining).toBe(true); } finally { failed.mockRestore(); }
  expect(f.rows().filter(row => row.event === "Record")).toHaveLength(0);
  const resumed = await f.run(); expect(resumed.records).toMatchObject({ found: 2, staged: 1, duplicatesSkipped: 1 });
  expect(f.rows().filter(row => row.event === "Record")).toHaveLength(2);
  expect((await f.run()).records!.found).toBe(0);
});


test("broadening the existing since filter keeps ordinary capture backfill but never backfills Records behind its cursor", async () => {
  const f = fixture("codex"); f.write(...f.message(valid));
  const excluded = await ingestTranscript("codex", { cwd: f.cwd, base: f.base, files: [f.file], since: new Date(Date.parse(at) + 1000).toISOString() });
  expect(excluded.records!.found).toBe(0);
  const broader = await f.run(); expect(broader.imported).toBe(1); expect(broader.records!.found).toBe(0);
  expect(f.rows().filter(row => row.event === "Record")).toHaveLength(0);
});

test("#369 N1: a stored Record re-staged in one turn and drained by a later turn counts as duplicatesSkipped, not staged", async () => {
  const f = fixture("codex"), first = f.message(valid); f.write(...first); await f.run();
  expect(f.rows().filter(row => row.event === "Record")).toHaveLength(1);
  // Lose the source cursor so the same stored Record is re-staged, and add a second, new Record in a later turn.
  const store = new CaptureStore({ memoryDir: f.base, project: f.project }), dir = join(store.dir, "ingest"); store.close();
  for (const name of readdirSync(dir)) if (name.endsWith(".db")) rmSync(join(dir, name));
  const other = valid.replace("stale cache", "second cache");
  f.write(...first, ...f.message(other));
  // The first turn's drain does not run, so its per-turn receipt map is gone when the second turn drains both.
  const originalDrain = spool.drainHookCaptures; let drains = 0;
  const delayed = spyOn(spool, "drainHookCaptures").mockImplementation(async (...args) => ++drains === 1 ? { captured: [], blocked: 0 } : originalDrain(...args));
  let result;
  try { result = await f.run(); } finally { delayed.mockRestore(); }
  expect(drains).toBe(2);
  expect(result.records).toMatchObject({ found: 2, staged: 1, duplicatesSkipped: 1 });
  const records = f.rows().filter(row => row.event === "Record");
  expect(records).toHaveLength(2); expect(records.map(row => row.excerpt).sort()).toEqual([other, valid].sort());
  // A later call stages nothing and reports nothing.
  expect((await f.run()).records).toMatchObject({ found: 0, staged: 0, duplicatesSkipped: 0 });
});

test("#369 N1 review: a later call that drains an earlier call's stored Record counts nothing it did not find", async () => {
  const { isHookTranscriptProgress } = await import("../src/hook-contract.ts");
  const f = fixture("codex"), first = f.message(valid); f.write(...first); await f.run();
  // Re-stage the same stored Record in one call without draining it.
  const store = new CaptureStore({ memoryDir: f.base, project: f.project }), dir = join(store.dir, "ingest"); store.close();
  for (const name of readdirSync(dir)) if (name.endsWith(".db")) rmSync(join(dir, name));
  const skip = spyOn(spool, "drainHookCaptures").mockImplementation(async () => ({ captured: [], blocked: 0 }));
  let staging;
  try { staging = await f.run(); } finally { skip.mockRestore(); }
  expect(staging.records).toMatchObject({ found: 1, staged: 1, duplicatesSkipped: 0 });
  // A second call finds one new Record and drains both; the earlier receipt is reported already.
  const other = valid.replace("stale cache", "third cache");
  appendFileSync(f.file, f.message(other).map(line).join(""));
  const later = await f.run();
  expect(later.records).toMatchObject({ found: 1, staged: 1, duplicatesSkipped: 0 });
  expect(isHookTranscriptProgress({ offset: 0, records: later.records })).toBe(true);
  expect(f.rows().filter(row => row.event === "Record")).toHaveLength(2);
});

function kimiBudget(limit: number) {
  const f = fixture("kimi");
  mkdirSync(f.base, { recursive: true });
  writeFileSync(join(f.base, "settings.json"), JSON.stringify({ "ingest.max_records": limit }));
  return f;
}

test("#1224 interrupted Kimi skips resume at the previous checkpoint and retain the next whole Record", async () => {
  const f = fixture("kimi");
  f.write(...Array(72).fill({ type: "progress" }), ...f.message(valid));
  let seen = 0;
  const first = await ingestTranscript("kimi", { cwd: f.cwd, base: f.base, files: [f.file], policy: { host: { screen: async value => {
    if ((value as { type?: string })?.type === "progress" && ++seen === 72) appendFileSync(join(f.root, "state.json"), " ");
    return true;
  } } } });
  expect(seen).toBe(72);
  expect(first).toMatchObject({ errors: 1, remaining: true, reason: "source_unavailable" });
  // Header and 63 skips were saved together. The remaining 9 skips precede the 3-line turn.
  expect(await f.run()).toMatchObject({ read: 12, errors: 0, records: { staged: 1 } });
  expect((await f.run()).read).toBe(0);
  expect(f.rows().filter(row => row.event === "Record").map(row => row.excerpt)).toEqual([valid]);
});

test("#1224 a bounded Codex pass checkpoints ignored events before a partial tail", async () => {
  const f = fixture("codex");
  f.write(...Array(9).fill({ type: "event_msg" }));
  const message = line(f.message(valid)[0]);
  appendFileSync(f.file, message.slice(0, 10));
  expect(await f.run()).toMatchObject({ read: 10, remaining: true, errors: 0 });
  appendFileSync(f.file, message.slice(10));
  expect(await f.run()).toMatchObject({ read: 1, remaining: false, errors: 0, records: { staged: 1 } });
});

for (const [limit, padding, reread] of [[4096, 4093, 3], [4096, 4092, 0], [3, 0, 3], [4, 2, 3]] as const) {
  test(`#1144 Kimi step crossing ${limit} records with ${padding} padding rows`, async () => {
    const f = kimiBudget(limit);
    f.write(...Array(padding).fill({ type: "padding" }), ...f.message(valid));
    const first = await f.run(), second = await f.run();
    expect([first.read, second.read]).toEqual([limit, reread]);
    expect(first.remaining).toBe(reread > 0);
    expect(first.skipped + second.skipped).toBe(padding + 4);
    expect(first.records).toMatchObject({ found: reread ? 0 : 1, staged: reread ? 0 : 1, duplicatesSkipped: 0, refused: {} });
    expect(second.records).toMatchObject({ found: reread ? 1 : 0, staged: reread ? 1 : 0, duplicatesSkipped: 0, refused: {} });
    expect((await f.run()).read).toBe(0);
    expect(f.rows().filter(row => row.event === "Record").map(row => row.excerpt)).toEqual([valid]);
  }, 20000);
}

for (const limit of [1, 2]) test(`#1144 a Kimi step larger than ${limit} records cannot stall the cursor`, async () => {
  const f = kimiBudget(limit);
  f.write(...f.message(valid));
  const calls = [];
  for (let i = 0; i < 5; i++) calls.push(await f.run());
  expect(calls.map(row => row.read)).toEqual(limit === 1 ? [1, 1, 1, 1, 0] : [2, 2, 1, 0, 0]);
  expect(calls.reduce((n, row) => n + row.skipped, 0)).toBe(4);
  expect(calls.reduce((n, row) => n + (row.records?.refused["finality-unavailable"] ?? 0), 0)).toBe(1);
  expect(calls.at(-1)?.remaining).toBeFalse();
  expect(f.rows().some(row => row.event === "Record")).toBeFalse();
});

test("#1144 rotation can spend budget before a step at the second source cursor", async () => {
  const f = kimiBudget(3);
  const files = [f.file, join(f.root, "other.jsonl")];
  const run = () => ingestTranscript("kimi", { cwd: f.cwd, base: f.base, files });
  for (const file of files) writeFileSync(file, line(f.header));
  // The first call starts at the newest file. Tie mtimes so it starts at the lower ID.
  for (const file of files) utimesSync(file, 1, 1);
  expect((await run()).read).toBe(2);
  // Explicit sources rotate by hashed path. A completed tour starts again at the lower ID.
  const id = (file: string) => createHash("sha256").update("kimi\n" + file).digest("hex");
  files.sort((a, b) => id(a).localeCompare(id(b)));
  appendFileSync(files[0]!, line({ type: "padding" }));
  appendFileSync(files[1]!, f.message(valid).map(line).join(""));
  const first = await run();
  expect(first.read).toBe(3);
  expect(first.records).toMatchObject({ staged: 0, refused: { "finality-unavailable": 1 } });
  appendFileSync(files[0]!, line({ type: "padding" }));
  const second = await run();
  expect(second.read).toBe(2);
  expect(second.records?.staged).toBe(0);
  expect((await run()).read).toBe(0);
});

for (const failure of ["interrupted", "mismatch", "private", "incomplete"]) test(`#1144 Kimi reread refuses ${failure}`, async () => {
  const f = kimiBudget(3), rows = f.message(valid);
  if (failure === "interrupted") (rows[2] as any).event.finishReason = "interrupted";
  if (failure === "mismatch") (rows[2] as any).event.uuid = randomUUID();
  if (failure === "private") Object.assign(rows[1]!, { private: true });
  if (failure === "incomplete") rows.pop();
  f.write(...rows);
  const first = await f.run(), second = await f.run();
  expect([first.read, second.read]).toEqual([3, failure === "incomplete" ? 0 : 3]);
  expect(first.records!.found + second.records!.found).toBe(1);
  expect(f.rows().some(row => row.event === "Record")).toBeFalse();
});

test("#1144 a pending Kimi message alone keeps its existing cursor and refusal", async () => {
  const f = kimiBudget(2), id = randomUUID();
  f.write({ type: "context.append_message", time: Date.parse(at), agentId: "main",
    message: { id, role: "assistant", content: [{ type: "text", text: valid }] } },
    { type: "context.append_loop_event", time: Date.parse(at), agentId: "main",
      event: { type: "step.end", uuid: randomUUID(), messageId: id, finishReason: "end_turn" } });
  const first = await f.run(), second = await f.run();
  expect([first.read, second.read]).toEqual([2, 1]);
  expect(first.records).toMatchObject({ staged: 0, refused: { "finality-unavailable": 1 } });
  expect(second.records?.staged).toBe(0);
});

test("#1144 an interleaved Kimi capture prevents rewind at the row limit", async () => {
  const f = kimiBudget(4), [begin, part, end] = f.message(valid);
  const message = { type: "context.append_message", time: Date.parse(at), agentId: "main",
    message: { role: "user", content: [{ type: "text", text: "interleaved capture" }] } };
  f.write(begin, part, message, end);
  const first = await f.run(), second = await f.run();
  expect(first).toMatchObject({ read: 4, imported: 1, skipped: 3, remaining: true, errors: 0 });
  expect(first.records).toMatchObject({ staged: 0, refused: { "finality-unavailable": 1 } });
  expect(second).toMatchObject({ read: 1, imported: 0, skipped: 1, remaining: false, errors: 0 });
  expect(f.rows().map(row => [row.event, row.excerpt])).toEqual([["message", "interleaved capture"]]);
});

// Every read of the alias log fails in turn, once or from then on, over two sessions with Records (and titles for Kimi). A stored Record
// past its retention makes an append read the log too, for what eviction must keep. A failure there does not reach the append.
for (const kind of ["codex", "kimi"] as const) for (const lasting of [false, true]) test(`#1314 ${kind}: nothing is stored after the alias log could not be read ${lasting ? "any more" : "once"}`, async () => {
  const read = fs.readFileSync, append = CaptureStore.prototype.append, wrong: string[] = []; let failures = 0, clean = false;
  const expired = (f: ReturnType<typeof fixture>) => {
    const past = Date.parse(at) - 120 * 86_400_000, store = new CaptureStore({ memoryDir: f.base, project: f.project, cwd: f.cwd, now: () => past });
    store.append({ project: f.project, agent: kind, event: "Record", excerpt: "amem: decision | - | old", at: new Date(past).toISOString() } as never); store.close();
    writeFileSync(join(f.base, "aliases.jsonl"), "");
  };
  for (let reads = 0; !clean && reads < 60; reads++) {
    let run: () => Promise<any>;
    if (kind === "codex") { const d = discovered(2); d.source(0); d.source(1); expired(d.f); run = () => d.ingest(); }
    else {
      const f = fixture("kimi"), files = ["one", "two"].map(name => {
        const session = join(f.root, name), dir = join(session, "agents", "main"); mkdirSync(dir, { recursive: true });
        writeFileSync(join(session, "state.json"), JSON.stringify({ id: name, cwd: f.cwd, title: `Title ${name}`, titleKind: "custom", createdAt: Date.parse(at) }));
        writeFileSync(join(dir, "wire.jsonl"), line(f.header) + f.message(valid.replace("stale cache", name)).map(line).join("")); return join(dir, "wire.jsonl");
      });
      expired(f); run = () => ingestTranscript("kimi", { cwd: f.cwd, base: f.base, files });
    }
    let left = reads, failed = false, late = 0, saved = 0;
    const spies = [spyOn(fs, "readFileSync").mockImplementation(((path: string, ...rest: never[]) => {
      if (String(path).endsWith("aliases.jsonl") && (lasting ? left-- <= 0 : left-- === 0)) { failed = true; throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" }); }
      return read(path, ...rest);
    }) as never), spyOn(CaptureStore.prototype, "append").mockImplementation(function (this: CaptureStore, ...args: never[]) { if (failed) late++; return (append as (...args: never[]) => never).apply(this, args); } as never)];
    const query = Database.prototype.query; // A saved position past the failure would hide input from the next run.
    spies.push(spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) { if (failed && sql.startsWith("UPDATE cursor SET identity=")) saved++; return query.call(this, sql); } as never) as never);
    let result; try { result = await run(); } finally { for (const spy of spies) spy.mockRestore(); }
    if (!failed) { clean = true; expect(result.errors).toBe(0); break; }
    failures++;
    if (late || saved || result.reason !== "aliases_unreadable" || result.files === 1 && !result.remaining) wrong.push(JSON.stringify({ reads, late, saved, reason: result.reason, files: result.files, errors: result.errors, remaining: result.remaining }));
  }
  expect([clean, failures > 5, wrong]).toEqual([true, true, []]);
}, 60_000);
