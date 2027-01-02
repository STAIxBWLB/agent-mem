import { shardKeyHash } from "../src/memory/shard.ts";
import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, opendirSync, readFileSync, readdirSync, realpathSync as realPathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as fs from "node:fs";
import { CaptureStore } from "../src/memory/capture.ts";
import { realPath } from "../src/memory/platform.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { appendAlias } from "../src/memory/shard.ts";

// Resolve the optional new module inside each named test, so the red-first receipt is an assertion failure.
async function ingestTranscript(kind: "codex" | "kimi" | "pi", options: Record<string, unknown>): Promise<any> {
  const target = "../src/ingest.ts";
  let api: { ingestTranscript?: (...args: any[]) => Promise<any> } = {};
  try { api = await import(target); } catch { /* The named assertion reports the absent feature. */ }
  expect(typeof api.ingestTranscript).toBe("function");
  return api.ingestTranscript!(kind, options);
}

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
// All source times and since cutoffs share yesterday's UTC anchor, including after a clock shift.
const day = Math.floor(Date.now() / 86400000) * 86400000 - 86400000;
const timeAt = (hour: number) => new Date(day + hour * 3600000).toISOString();
const at = timeAt(1);
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "amem-ingest-")); roots.push(root);
  const cwd = join(root, "project"), other = join(root, "foreign"), base = join(root, "memory"), file = join(root, "transcript.jsonl");
  mkdirSync(cwd); mkdirSync(other);
  return { root, cwd, other, base, file };
}
function rows(f: ReturnType<typeof fixture>) { const store = new CaptureStore({ memoryDir: f.base, project: memoryProjectKey(f.cwd) }); try { return store.rows({ limit: 100 }); } finally { store.close(); } }
const line = (value: unknown) => JSON.stringify(value) + "\n";
const codexHeader = (cwd: string) => ({ timestamp: at, type: "session_meta", payload: { id: "synthetic-session", cwd } });
const codexMessage = (text: string) => ({ timestamp: at, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } });
function kimiIndexedSession(parent: string, id: string, cwd: string, text: string) {
  const dir = join(parent, id), main = join(dir, "agents", "main"); mkdirSync(main, { recursive: true });
  writeFileSync(join(dir, "state.json"), JSON.stringify({ cwd }));
  writeFileSync(join(main, "wire.jsonl"), line({ type: "metadata", protocol_version: "1.5" }) + line({ type: "context.append_message", time: Date.parse(at), message: { role: "assistant", content: text } }));
  return { dir, file: join(main, "wire.jsonl") };
}

test("Codex ingestion is incremental, waits for partial tails, and replays a lost cursor idempotently", async () => {
  const f = fixture(); writeFileSync(f.file, line(codexHeader(f.cwd)) + line(codexMessage("first public answer")) + JSON.stringify(codexMessage("partial answer")));
  const first = await ingestTranscript("codex", { ...f, files: [f.file] }); expect(first.imported).toBe(1); expect(first.remaining).toBe(true);
  const idle = await ingestTranscript("codex", { ...f, files: [f.file] }); expect(idle.imported).toBe(0);
  appendFileSync(f.file, "\n"); expect((await ingestTranscript("codex", { ...f, files: [f.file] })).imported).toBe(1);
  const store = new CaptureStore({ memoryDir: f.base, project: memoryProjectKey(f.cwd) }); const cursors = join(store.dir, "ingest"); store.close();
  for (const name of readdirSync(cursors)) if (name.endsWith(".db")) rmSync(join(cursors, name));
  const replay = await ingestTranscript("codex", { ...f, files: [f.file] }); expect(replay.imported).toBe(0); expect(rows(f)).toHaveLength(2);
  expect(replay.skipReasons).toEqual({ foreign: 0, alreadyStored: 2, nonCapturable: 1, other: 0 });
  expect(replay.skipped).toBe(3);
  const cursorText = readdirSync(cursors).filter(n => n.endsWith(".db")).map(n => readFileSync(join(cursors,n),"utf8")).join("");
  expect(cursorText).not.toContain("first public answer"); expect(cursorText).not.toContain(f.cwd);
});

test("#1239 Codex skip counts contain only disjoint source-row totals across a cwd change", async () => {
  const f = fixture();
  writeFileSync(f.file, line(codexHeader(f.other)) + line(codexMessage("foreign text")) +
    line({ type: "turn_context", payload: { cwd: f.cwd } }) + line({ type: "event_msg" }) +
    "malformed\n" + line(codexMessage("local text")));
  const receipt = await ingestTranscript("codex", { ...f, files: [f.file] });
  expect(receipt).toMatchObject({ read: 6, imported: 1, skipped: 5, errors: 1 });
  expect(receipt.skipReasons).toEqual({ foreign: 2, alreadyStored: 0, nonCapturable: 2, other: 1 });
  expect(rows(f).map(row => row.excerpt)).toEqual(["local text"]);
});

test("Pi accepts native session/message entries but never foreign, untimed, private or denied complete records", async () => {
  const f = fixture();
  writeFileSync(f.file, line({ type: "session", version: 3, id: "session", timestamp: at, cwd: f.cwd })
    + line({ type: "message", id: "one", timestamp: at, message: { role: "assistant", content: [{ type: "text", text: "public pi answer" }] } })
    + line({ type: "message", id: "two", timestamp: at, private: true, message: { role: "user", content: "hidden" } })
    + line({ type: "message", id: "three", timestamp: at, extra: "never-retain", message: { role: "user", content: "otherwise public" } })
    + line({ type: "message", id: "four", message: { role: "user", content: "missing time" } })
    + line({ type: "message", id: "five", timestamp: at, cwd: f.other, message: { role: "user", content: "foreign answer" } }));
  let screens = 0;
  const receipt = await ingestTranscript("pi", { ...f, files: [f.file], policy: { host: { async screen(value: unknown) { screens++; return !JSON.stringify(value).includes("never-retain"); } } } });
  expect(receipt.imported).toBe(1); expect(receipt.errors).toBeGreaterThan(0); expect(screens).toBeGreaterThan(1); expect(rows(f).map(r => r.excerpt)).toEqual(["public pi answer"]);
});

test("Kimi native wire records use session state cwd and numeric source time", async () => {
  const f = fixture(), session = join(f.root,"kimi-session"), main = join(session,"agents","main"); mkdirSync(main,{recursive:true});
  writeFileSync(join(session,"state.json"),JSON.stringify({ cwd: f.cwd })); const file=join(main,"wire.jsonl");
  writeFileSync(file,line({type:"metadata",protocol_version:"1.5"}) + line({type:"context.append_message",time:Date.parse(at),message:{role:"assistant",content:[{type:"text",text:"public kimi answer"}]}}));
  expect((await ingestTranscript("kimi",{...f,files:[file]})).imported).toBe(1); expect(rows(f)[0]?.at).toBe(at);
  writeFileSync(join(session,"state.json"),JSON.stringify({cwd:f.other})); appendFileSync(file,line({type:"context.append_message",time:Date.parse(at),message:{role:"assistant",content:"foreign"}}));
  expect((await ingestTranscript("kimi",{...f,files:[file]})).imported).toBe(0); expect(rows(f)).toHaveLength(1);
});

test("Kimi native session index prioritizes the current project beyond the recursive discovery bound", async () => {
  const f = fixture(), native = join(f.root, "native"), sessions = join(native, "sessions"), previous = process.env.KIMI_CODE_HOME;
  mkdirSync(sessions, { recursive: true }); process.env.KIMI_CODE_HOME = native;
  try {
    mkdirSync(join(sessions, "a")); mkdirSync(join(sessions, "z"));
    const first = readdirSync(sessions)[0], blocker = join(sessions, first!), indexed = join(sessions, first === "a" ? "z" : "a");
    for (let i = 0; i <= 4096; i++) writeFileSync(join(blocker, String(i)), "");
    const foreign = kimiIndexedSession(indexed, "session_00000000-0000-4000-8000-000000000001", f.other, "foreign indexed");
    const outside = kimiIndexedSession(f.root, "session_00000000-0000-4000-8000-000000000002", f.cwd, "outside root");
    const own = kimiIndexedSession(indexed, "session_00000000-0000-4000-8000-000000000003", f.cwd, "current indexed");
    const linked = join(sessions, "session_00000000-0000-4000-8000-000000000004"); symlinkSync(outside.dir, linked, "dir");
    writeFileSync(join(native, "session_index.jsonl"), [foreign, outside, { dir: linked }, own].map((session, index) => line({
      sessionId: index === 2 ? "session_00000000-0000-4000-8000-000000000004" : session.dir.split("/").pop(),
      sessionDir: session.dir, workDir: index === 0 ? f.other : f.cwd,
    })).join(""));
    const receipt = await ingestTranscript("kimi", { cwd: f.cwd, base: f.base, maxFiles: 1 });
    expect(receipt.imported).toBe(1); expect(receipt.reason).toBeUndefined();
    expect(rows(f).map(row => row.excerpt)).toEqual(["current indexed"]);
  } finally { if (previous === undefined) delete process.env.KIMI_CODE_HOME; else process.env.KIMI_CODE_HOME = previous; }
}, 20000);

async function kimiDiscoveryFixture(run: (context: {
  f: ReturnType<typeof fixture>; sessions: string; index: string;
  add: (n: number, cwd: string, parent?: string) => string;
  ingest: () => ReturnType<typeof ingestTranscript>;
}) => Promise<void>) {
  const f = fixture(), native = join(realPath(f.root), "native"), sessions = join(native, "sessions");
  const saved = process.env.KIMI_CODE_HOME;
  mkdirSync(sessions, { recursive: true });
  process.env.KIMI_CODE_HOME = native;
  try {
    const add = (n: number, cwd: string, parent = sessions) => {
      const sessionId = "session_00000000-0000-4000-8000-" + String(n).padStart(12, "0");
      const { dir } = kimiIndexedSession(parent, sessionId, cwd, "answer " + n);
      return line({ sessionId, sessionDir: dir, workDir: cwd });
    };
    const ingest = () => ingestTranscript("kimi", { cwd: f.cwd, base: f.base, since: timeAt(0) });
    await run({ f, sessions, index: join(native, "session_index.jsonl"), add, ingest });
  } finally {
    if (saved === undefined) delete process.env.KIMI_CODE_HOME; else process.env.KIMI_CODE_HOME = saved;
  }
}

test("#926: a complete index reaches the newest own wire beyond the walk limit on the first call", async () => {
  await kimiDiscoveryFixture(async ({ f, sessions, index, add, ingest }) => {
    // Use the same enumeration API as the fallback walker. Alphabetical order isn't guaranteed.
    for (const name of ["a", "b"]) mkdirSync(join(sessions, name));
    const dir = opendirSync(sessions);
    let first: string;
    try { first = dir.readSync()!.name; } finally { dir.closeSync(); }
    for (let i = 0; i < 4096; i++) writeFileSync(join(sessions, first, String(i)), "");
    const own = add(1, f.cwd, join(sessions, first === "a" ? "b" : "a"));
    const outside = join(f.root, "outside"), link = join(sessions, first, "link");
    mkdirSync(outside);
    symlinkSync(outside, link, "dir");
    const linked = add(2, f.cwd, link);
    // Without the index the first walk exhausts its 4,096 entries before reaching the wire.
    expect(await ingest()).toMatchObject({ files: 0, imported: 0, errors: 0, remaining: false, reason: "source_bound", unreachable: true, discoveryLimit: "tree" });
    writeFileSync(index, linked + own);
    expect(await ingest()).toMatchObject({ files: 1, imported: 1, errors: 0, remaining: false });
    expect(rows(f).map(row => row.excerpt)).toEqual(["answer 1"]);
  });
}, 20000);

test("#926: an unavailable index falls back without following links", async () => {
  await kimiDiscoveryFixture(async ({ f, sessions, index, add, ingest }) => {
    const { sessionId } = JSON.parse(add(1, f.cwd));
    const outside = join(f.root, "outside");
    const externalIndex = join(f.root, "index.jsonl");
    add(2, f.cwd, outside);
    writeFileSync(externalIndex, line({ sessionId, deleted: true }));
    symlinkSync(externalIndex, index);
    symlinkSync(outside, join(sessions, "linked"), "dir");
    expect(await ingest()).toMatchObject({ files: 1, imported: 1, errors: 0, remaining: false });
    expect(rows(f).map(row => row.excerpt)).toEqual(["answer 1"]);
  });
});

test("#926: default 32-file limit resumes an indexed tour and finishes on call two", async () => {
  await kimiDiscoveryFixture(async ({ f, index, add, ingest }) => {
    writeFileSync(index, Array.from({ length: 33 }, (_, i) => add(i, f.cwd)).join(""));
    const first = await ingest();
    expect(first).toMatchObject({ files: 32, imported: 32, remaining: true, unreachable: false, errors: 0 });
    expect(first.reason).toBeUndefined();
    expect(await ingest()).toMatchObject({ files: 1, imported: 1, remaining: false, unreachable: false, errors: 0 });
    expect(new Set(rows(f).map(row => row.excerpt)).size).toBe(33);
  });
}, 20000);

test("#926: an own session at the 4,096th index row from the end is captured on call one", async () => {
  await kimiDiscoveryFixture(async ({ f, index, add, ingest }) => {
    const own = add(1, f.cwd), foreign = add(2, f.other);
    writeFileSync(index, own + foreign.repeat(4095));
    expect(await ingest()).toMatchObject({ files: 2, imported: 1, remaining: false, unreachable: false, errors: 0 });
    expect(rows(f).map(row => row.excerpt)).toEqual(["answer 1"]);
  });
});

test("#926: an older creation cannot override a tombstone in a newer index window", async () => {
  await kimiDiscoveryFixture(async ({ f, index, add, ingest }) => {
    const own = add(1, f.cwd), foreign = add(2, f.other);
    writeFileSync(index, own + foreign.repeat(4095) + line({ sessionId: JSON.parse(own).sessionId, deleted: true }));
    for (let call = 0; call < 3; call++) {
      expect(await ingest()).toMatchObject({ imported: 0, errors: 0 });
    }
  });
});

test("#926: the own session at row 4,097 stays outside discovery, not in the retry queue", async () => {
  await kimiDiscoveryFixture(async ({ f, index, add, ingest }) => {
    const own = add(1, f.cwd), foreign = add(2, f.other);
    writeFileSync(index, own + foreign.repeat(4096));
    for (let call = 0; call < 2; call++) {
      expect(await ingest()).toMatchObject({ files: 1, imported: 0, errors: 0,
        remaining: false, reason: "source_bound", unreachable: true, discoveryLimit: "index" });
    }
  });
});

test("#926: indexed agent enumeration shares a bound and gives the current project priority", async () => {
  await kimiDiscoveryFixture(async ({ f, index, add, ingest }) => {
    const own = add(1, f.cwd), foreign = add(2, f.other);
    const agents = join(JSON.parse(own).sessionDir, "agents");
    // The main agent plus 4,095 entries fit exactly. The next session has its own main.
    for (let i = 0; i < 4095; i++) writeFileSync(join(agents, String(i)), "");
    writeFileSync(index, own);
    expect((await ingest()).discoveryLimit).toBeUndefined();
    writeFileSync(index, own + foreign);
    expect(await ingest()).toMatchObject({ files: 1, imported: 0, errors: 0, remaining: false,
      reason: "source_bound", unreachable: true, discoveryLimit: "agents" });
    expect(rows(f).map(row => row.excerpt)).toEqual(["answer 1"]);
  });
}, 20000);

test("#926: a foreign-only first page with no durable position cannot advance by retrying", async () => {
  await kimiDiscoveryFixture(async ({ f, index, add, ingest }) => {
    writeFileSync(index, Array.from({ length: 33 }, (_, n) => add(n, f.other)).join(""));
    for (let i = 0; i < 2; i++) {
      expect(await ingest()).toMatchObject({ files: 32, imported: 0, errors: 0, remaining: false,
        reason: "source_bound", unreachable: true, discoveryLimit: "rotation" });
    }
    expect(existsSync(join(f.base, "ingest-pending"))).toBe(false);
    expect(existsSync(join(f.base, "projects"))).toBe(false);
  });
});

for (const [scope, budget] of [["foreign", "byte"], ["foreign", "record"], ["unknown", "byte"], ["unknown", "record"]] as const) {
  test("#985: Kimi cannot resume past the " + budget + " limit with " + scope + " scope and no position", async () => {
    const { runCli } = await import("../src/cli.ts");
    await kimiDiscoveryFixture(async ({ f, index, add }) => {
      const row = add(1, scope === "foreign" ? f.other : f.cwd);
      writeFileSync(index, row);
      const { sessionDir } = JSON.parse(row);
      // An index preference alone cannot bind a wire to this project.
      if (scope === "unknown") rmSync(join(sessionDir, "state.json"));
      const wire = join(sessionDir, "agents", "main", "wire.jsonl");
      // Fill exactly one default window with complete JSON lines, each below the record size limit.
      const read = budget === "byte" ? 32 : 4096, width = budget === "byte" ? 128 * 1024 : 64;
      const record = (value: unknown) => JSON.stringify(value).padEnd(width - 1) + "\n";
      const step = record({ type: "step.begin" });
      writeFileSync(wire, record({ type: "metadata", protocol_version: "1.5" }) + step.repeat(read - 1));
      const context = { cwd: f.cwd, env: { AMEM_HOME: f.base }, stdinTTY: false };
      const ingest = async () => JSON.parse(await runCli(["ingest", "kimi", "--json"], context));
      expect(await ingest()).toMatchObject({ read, errors: 0, remaining: false, unreachable: false });
      appendFileSync(wire, step);
      const first = await ingest(), second = await ingest();
      expect(second).toEqual(first);
      expect(existsSync(join(f.base, "ingest-pending"))).toBe(false);
      expect(existsSync(join(f.base, "projects"))).toBe(false);
      expect(first).toMatchObject({ files: 1, read, skipped: read, imported: 0, spooled: 0, errors: 0,
        remaining: false, unreachable: true, discoveryLimit: "rotation", reason: "source_bound" });
      const text = (await runCli(["ingest", "kimi"], context)).replace(/\s+/g, " ");
      expect(text).toContain("Kimi cannot resume without a saved position. Check for a file, byte or record limit.");
      expect(text).not.toContain("amem ingest kimi");
    });
  }, 20000);
}

test("#985: an unfinished line in an earlier Kimi wire stalls an unchanged retry without a position", async () => {
  await kimiDiscoveryFixture(async ({ f, index, add, ingest }) => {
    const first = JSON.parse(add(1, f.other));
    // Prefer the partial wire, but leave its actual state.json bound to another project.
    writeFileSync(index, line({ ...first, workDir: f.cwd }) + add(2, f.other));
    const wire = join(first.sessionDir, "agents", "main", "wire.jsonl");
    appendFileSync(wire, JSON.stringify({ type: "step.begin" }));
    const stalled = await ingest();
    expect(stalled).toMatchObject({ files: 2, read: 4, errors: 0, remaining: false,
      unreachable: true, discoveryLimit: "rotation", reason: "source_bound" });
    expect(await ingest()).toEqual(stalled);
    appendFileSync(wire, "\n");
    expect(await ingest()).toMatchObject({ files: 2, read: 5, errors: 0, remaining: false, unreachable: false });
  });
});

test("#985: a position saved during the call lets Kimi finish a later foreign wire", async () => {
  await kimiDiscoveryFixture(async ({ f, index, add }) => {
    const own = add(1, f.cwd), foreign = add(2, f.other);
    writeFileSync(index, own + foreign);
    const wire = (row: string) => join(JSON.parse(row).sessionDir, "agents", "main", "wire.jsonl");
    const maxBytes = statSync(wire(own)).size + statSync(wire(foreign)).size;
    appendFileSync(wire(foreign), line({ type: "step.begin" }));
    for (const since of [undefined, timeAt(2)]) {
      const base = join(f.base, since ? "pending" : "captured");
      const ingest = () => ingestTranscript("kimi", { cwd: f.cwd, base, maxBytes, since });
      expect(await ingest()).toMatchObject({ imported: since ? 0 : 1, read: 4, errors: 0, remaining: true, unreachable: false });
      if (since) {
        expect(existsSync(join(base, "projects"))).toBe(false);
        expect(existsSync(join(base, "ingest-pending"))).toBe(true);
      }
      expect(await ingest()).toMatchObject({ imported: 0, read: 1, errors: 0, remaining: false, unreachable: false });
    }
  });
});

test("#985: a foreign Kimi file error alone is not a rotation stall and keeps precedence on a stall", async () => {
  await kimiDiscoveryFixture(async ({ f, index, add }) => {
    const foreign = add(1, f.other);
    writeFileSync(index, foreign);
    const wire = join(JSON.parse(foreign).sessionDir, "agents", "main", "wire.jsonl");
    writeFileSync(wire, readFileSync(wire, "utf8").replace('"protocol_version":"1.5"', '"protocol_version":"1.6"'));
    const maxBytes = statSync(wire).size;
    const ingest = () => ingestTranscript("kimi", { cwd: f.cwd, base: f.base, maxBytes });
    const error = { errors: 1, reason: "unsupported_version", version: "1.6" };
    expect(await ingest()).toMatchObject({ ...error, unreachable: false });
    appendFileSync(wire, line({ type: "step.begin" }));
    expect(await ingest()).toMatchObject({ ...error, remaining: false, unreachable: true, discoveryLimit: "rotation" });
  });
});

for (const scope of ["foreign", "unknown"]) {
  test("#994: a fully read Kimi wire with " + scope + " scope reports its error without suggesting a retry", async () => {
    const { runCli } = await import("../src/cli.ts");
    await kimiDiscoveryFixture(async ({ f, index, add }) => {
      const row = add(1, f.other);
      writeFileSync(index, row);
      const { sessionDir } = JSON.parse(row);
      const wire = join(sessionDir, "agents", "main", "wire.jsonl");
      if (scope === "unknown") rmSync(join(sessionDir, "state.json"));
      else writeFileSync(wire, readFileSync(wire, "utf8").replace('"protocol_version":"1.5"', '"protocol_version":"1.6"'));
      const error = scope === "unknown" ? { reason: "schema_or_time" } : { reason: "unsupported_version", version: "1.6" };
      const context = { cwd: f.cwd, env: { AMEM_HOME: f.base }, stdinTTY: false };
      const ingest = async () => JSON.parse(await runCli(["ingest", "kimi", "--json"], context));
      const first = await ingest(), second = await ingest();
      expect(second).toEqual(first);
      expect(first).toMatchObject({ ...error, files: 1, read: 2, imported: 0, errors: 1, remaining: false, unreachable: false });
      expect(first.discoveryLimit).toBeUndefined();
      expect(existsSync(join(f.base, "ingest-pending"))).toBe(false);
      expect(existsSync(join(f.base, "projects"))).toBe(false);
      const text = (await runCli(["ingest", "kimi"], context)).replace(/\s+/g, " ");
      expect(text).toContain(scope === "unknown" ? "check the native transcript format" : "check the reported writer version");
      expect(text).not.toContain("amem ingest kimi");
      expect(text).not.toContain("without a saved position");
    });
  });
}

test("#994: Kimi retains the error retry with explicit files or a saved project position", async () => {
  await kimiDiscoveryFixture(async ({ f, index, add, ingest }) => {
    const row = add(1, f.other);
    writeFileSync(index, row);
    const { sessionDir } = JSON.parse(row);
    const wire = join(sessionDir, "agents", "main", "wire.jsonl");
    writeFileSync(wire, readFileSync(wire, "utf8").replace('"protocol_version":"1.5"', '"protocol_version":"1.6"'));
    const error = { errors: 1, reason: "unsupported_version", version: "1.6", remaining: true, unreachable: false };
    expect(await ingestTranscript("kimi", { cwd: f.cwd, base: f.base, files: [wire] })).toMatchObject(error);
    writeFileSync(join(sessionDir, "state.json"), JSON.stringify({ cwd: f.cwd }));
    expect(await ingest()).toMatchObject(error);
    expect(existsSync(join(f.base, "ingest-pending"))).toBe(true);
  });
});

test("#994: Kimi rotation guidance covers an incomplete last line below the read limits", async () => {
  const { runCli } = await import("../src/cli.ts");
  await kimiDiscoveryFixture(async ({ f, index, add }) => {
    const row = add(1, f.other);
    writeFileSync(index, row);
    appendFileSync(join(JSON.parse(row).sessionDir, "agents", "main", "wire.jsonl"), '{"type":');
    const text = (await runCli(["ingest", "kimi"], { cwd: f.cwd, env: { AMEM_HOME: f.base }, stdinTTY: false })).replace(/\s+/g, " ");
    expect(text).toContain("If the last line is incomplete, wait for the writer to finish it.");
    expect(text).not.toContain("amem ingest kimi");
  });
});

test("#926 hint: a project with no indexed Kimi sessions can start one before checking metadata", async () => {
  const { runCli } = await import("../src/cli.ts");
  await kimiDiscoveryFixture(async ({ f, index, add }) => {
    writeFileSync(index, Array.from({ length: 33 }, (_, n) => add(n, f.other)).join(""));
    const context = { cwd: f.cwd, env: { AMEM_HOME: f.base }, stdinTTY: false };
    const receipt = JSON.parse(await runCli(["ingest", "kimi", "--json"], context));
    expect(receipt).toMatchObject({ files: 32, imported: 0, errors: 0, remaining: false,
      reason: "source_bound", unreachable: true, discoveryLimit: "rotation" });
    const text = (await runCli(["ingest", "kimi"], context)).replace(/\s+/g, " ");
    expect(text).toContain("If this project has no Kimi sessions, open one here.");
    expect(text).toContain("Otherwise, check");
    expect(text).toContain("workDir");
    expect(text).toContain("cwd");
    expect(text).not.toContain("review the native source size");
    expect(text).not.toContain("amem ingest kimi");
  });
});

test("#926 hint: the writer version remedy survives a simultaneous Kimi rotation limit", async () => {
  const { runCli } = await import("../src/cli.ts");
  await kimiDiscoveryFixture(async ({ f, index, add }) => {
    // This wire ranks first by workDir but its state.json binds another project, so no position is saved.
    const preferred = JSON.parse(add(0, f.other));
    const wire = join(preferred.sessionDir, "agents", "main", "wire.jsonl");
    writeFileSync(wire, readFileSync(wire, "utf8").replace('"protocol_version":"1.5"', '"protocol_version":"1.6"'));
    writeFileSync(index, line({ ...preferred, workDir: f.cwd }) + Array.from({ length: 32 }, (_, n) => add(n + 1, f.other)).join(""));
    const context = { cwd: f.cwd, env: { AMEM_HOME: f.base }, stdinTTY: false };
    const receipt = JSON.parse(await runCli(["ingest", "kimi", "--json"], context));
    expect(receipt).toMatchObject({ files: 32, imported: 0, errors: 1, remaining: false,
      reason: "unsupported_version", version: "1.6", unreachable: true, discoveryLimit: "rotation" });
    const text = (await runCli(["ingest", "kimi"], context)).replace(/\s+/g, " ");
    expect(text).toContain("unsupported version (version 1.6)");
    expect(text).toContain("check the reported writer version");
    expect(text).toContain("without a saved position");
    expect(text.indexOf("check the reported writer version")).toBeLessThan(text.indexOf("without a saved position"));
    expect(text).not.toContain("amem ingest kimi");
  });
});

test("#926 hint: an oversized record keeps its source-size remedy before rotation advice", async () => {
  const { runCli } = await import("../src/cli.ts");
  await kimiDiscoveryFixture(async ({ f, index, add }) => {
    const sessions = Array.from({ length: 33 }, (_, n) => add(n, f.other));
    writeFileSync(index, sessions.join(""));
    // A shardless tour starts at the newest wire. Force that order even on coarse timestamps.
    const wire = join(JSON.parse(sessions[0]!).sessionDir, "agents", "main", "wire.jsonl");
    appendFileSync(wire, "x".repeat(256 * 1024 + 1)); // No terminating newline.
    const newest = new Date(Date.now() + 60_000);
    utimesSync(wire, newest, newest);
    const context = { cwd: f.cwd, env: { AMEM_HOME: f.base }, stdinTTY: false };
    const receipt = JSON.parse(await runCli(["ingest", "kimi", "--json"], context));
    expect(receipt).toMatchObject({ files: 32, imported: 0, errors: 1, remaining: false,
      reason: "source_bound", unreachable: true, discoveryLimit: "rotation" });
    const text = (await runCli(["ingest", "kimi"], context)).replace(/\s+/g, " ");
    expect(text).toContain("review the native source size");
    expect(text).toContain("without a saved position");
    expect(text.indexOf("review the native source size")).toBeLessThan(text.indexOf("without a saved position"));
    expect(text).not.toContain("amem ingest kimi");
  });
});

test("#926: linked main agents and linked wires are skipped before rotation", async () => {
  await kimiDiscoveryFixture(async ({ f, index, add, ingest }) => {
    const own = add(1, f.cwd), outside = add(2, f.cwd, f.root);
    const agents = join(JSON.parse(own).sessionDir, "agents"), otherMain = join(JSON.parse(outside).sessionDir, "agents", "main");
    renameSync(join(agents, "main"), join(agents, "safe"));
    symlinkSync(otherMain, join(agents, "main"), "dir");
    mkdirSync(join(agents, "linked"));
    symlinkSync(join(otherMain, "wire.jsonl"), join(agents, "linked", "wire.jsonl"));
    writeFileSync(index, own);
    expect(await ingest()).toMatchObject({ files: 1, imported: 1, errors: 0, remaining: false });
    expect(rows(f).map(row => row.excerpt)).toEqual(["answer 1"]);
  });
});

test("#926: Kimi JSON and text distinguish a retry, a discovery limit and both together", async () => {
  const { runCli } = await import("../src/cli.ts");
  await kimiDiscoveryFixture(async ({ f, index, add }) => {
    const command = (json: boolean, base: string, since?: string) => runCli(["ingest", "kimi", ...(since ? ["--since", since] : []), ...(json ? ["--json"] : [])],
      { cwd: f.cwd, env: { AMEM_HOME: join(f.base, base) }, stdinTTY: false });
    const sessions = Array.from({ length: 33 }, (_, n) => add(n, f.cwd));
    const foreign = add(100, f.other);
    writeFileSync(index, sessions.join(""));
    const retry = JSON.parse(await command(true, "retry-json"));
    expect(retry).toMatchObject({ files: 32, remaining: true, unreachable: false });
    expect(retry.discoveryLimit).toBeUndefined();
    const cutoff = timeAt(0), retryText = await command(false, "retry-text", cutoff);
    expect(retryText).toContain("amem ingest kimi --since " + cutoff);
    expect(retryText).toMatch(/Unreachable:\s+no/);
    writeFileSync(index, sessions.join("") + foreign.repeat(4096));
    expect(JSON.parse(await command(true, "limit-json"))).toMatchObject({
      files: 1, imported: 0, remaining: false, reason: "source_bound", unreachable: true, discoveryLimit: "index" });
    const text = await command(false, "limit-text");
    expect(text).toMatch(/Unreachable:\s+yes/);
    expect(text).toContain("session_index.jsonl");
    expect(text).not.toContain("amem ingest kimi");
    writeFileSync(index, foreign.repeat(4096) + sessions.join(""));
    expect(JSON.parse(await command(true, "both-json"))).toMatchObject({
      files: 32, remaining: true, unreachable: true, discoveryLimit: "index", reason: "source_bound" });
    const mixed = await command(false, "both-text");
    expect(mixed).toMatch(/Unreachable:\s+yes/);
    expect(mixed).toContain("session_index.jsonl");
    expect(mixed).toContain("amem ingest kimi");
  });
}, 30000);

// The wire path includes a random fixture root. Assign projects and mtimes by the resulting ID rank.
function kimiWiresById(sessions: string, count: number) {
  return Array.from({ length: count }, (_, n) => {
    const sessionId = "session_00000000-0000-4000-8000-00000000000" + n;
    const wire = join(sessions, sessionId, "agents", "main", "wire.jsonl");
    return { sessionId, wire, id: createHash("sha256").update("kimi\n" + wire).digest("hex") };
  }).sort((a, b) => a.id.localeCompare(b.id));
}

for (const scenario of [
  { name: "lower preferred ID", own: [0], visits: [0, 1] },
  { name: "higher preferred ID", own: [1], visits: [1, 0] },
  { name: "newest preferred first, then wrap", own: [0, 2], visits: [2, 1, 0] },
  { name: "previous source removed", own: [0, 2], visits: [2, 0, 1], removeFirst: true },
]) test("#948: Kimi indexed rotation visits each wire once with maxFiles=1, " + scenario.name, async () => {
  const f = fixture(), native = join(realPath(f.root), "native"), sessions = join(native, "sessions");
  const previous = process.env.KIMI_CODE_HOME;
  process.env.KIMI_CODE_HOME = native;
  try {
    const byId = kimiWiresById(sessions, scenario.visits.length);
    const index = byId.map(({ sessionId }, rank) => {
      const workDir = scenario.own.includes(rank) ? f.cwd : f.other;
      const { dir, file } = kimiIndexedSession(sessions, sessionId, workDir, "indexed answer " + rank);
      const modified = new Date(timeAt(rank + 1));
      utimesSync(file, modified, modified);
      return line({ sessionId, sessionDir: dir, workDir });
    });
    writeFileSync(join(native, "session_index.jsonl"), index.join(""));

    for (const [step, rank] of scenario.visits.entries()) {
      const result = await ingestTranscript("kimi", { cwd: f.cwd, base: f.base, maxFiles: 1 });
      expect(result).toMatchObject({ files: 1, errors: 0, imported: scenario.own.includes(rank) ? 1 : 0, remaining: step + 1 < byId.length });
      // A foreign wire produces no capture row, so check the attempted source even on a zero-import call.
      const store = new CaptureStore({ memoryDir: f.base, project: memoryProjectKey(f.cwd) });
      const cursors = join(store.dir, "ingest"); store.close();
      expect(existsSync(join(cursors, byId[rank]!.id + ".db"))).toBe(true);
      if (step === 0 && scenario.removeFirst) rmSync(join(sessions, byId[rank]!.sessionId), { recursive: true });
    }
    expect(rows(f).map(row => row.excerpt).sort()).toEqual(scenario.own.map(rank => "indexed answer " + rank));
  } finally { if (previous === undefined) delete process.env.KIMI_CODE_HOME; else process.env.KIMI_CODE_HOME = previous; }
});

test("#948: Kimi rotation reaches a later preferred wire that grows between bounded calls", async () => {
  const f = fixture(), native = join(realPath(f.root), "native"), sessions = join(native, "sessions");
  const previous = process.env.KIMI_CODE_HOME;
  process.env.KIMI_CODE_HOME = native;
  try {
    const wires = kimiWiresById(sessions, 2);
    const index = wires.map(({ sessionId }, rank) => {
      const { dir, file } = kimiIndexedSession(sessions, sessionId, f.cwd, "initial " + rank);
      const modified = new Date(timeAt(2 - rank)); // Start the shardless pass at the lower ID.
      utimesSync(file, modified, modified);
      return line({ sessionId, sessionDir: dir, workDir: f.cwd });
    });
    writeFileSync(join(native, "session_index.jsonl"), index.join(""));
    const pass = () => ingestTranscript("kimi", { cwd: f.cwd, base: f.base, maxFiles: 1 });
    expect(await pass()).toMatchObject({ files: 1, errors: 0, imported: 1, remaining: true });
    expect(rows(f).map(row => row.excerpt)).toEqual(["initial 0"]);

    // The changed set of stamps invalidates completion on each pass. Visits still alternate B, A, B.
    for (const [step, imported] of [2, 0, 2].entries()) {
      appendFileSync(wires[1]!.wire, line({ type: "context.append_message", time: Date.parse(timeAt(3 + step)),
        message: { role: "assistant", content: "append " + step } }));
      expect(await pass()).toMatchObject({ files: 1, errors: 0, imported, remaining: true });
    }
    expect(await pass()).toMatchObject({ files: 1, errors: 0, imported: 0, remaining: false });
    expect(rows(f).map(row => row.excerpt).sort()).toEqual(["append 0", "append 1", "append 2", "initial 0", "initial 1"]);
  } finally { if (previous === undefined) delete process.env.KIMI_CODE_HOME; else process.env.KIMI_CODE_HOME = previous; }
});

test("#948: Kimi resolves deletions, restores and changed session directories before visiting wires", async () => {
  const f = fixture(), native = join(f.root, "native"), sessions = join(native, "sessions");
  const previous = process.env.KIMI_CODE_HOME;
  process.env.KIMI_CODE_HOME = native;
  try {
    const [gone, live] = kimiWiresById(sessions, 2).map(item => item.sessionId);
    const entry = (sessionId: string, label: string) => {
      const { dir } = kimiIndexedSession(join(sessions, label), sessionId, f.cwd, label);
      return line({ sessionId, sessionDir: dir, workDir: f.cwd });
    };
    const index = entry(gone!, "deleted") + entry(live!, "old") + line({ sessionId: gone, deleted: true })
      + line({ sessionId: live, deleted: true }) + entry(live!, "restored") + entry(live!, "latest");
    writeFileSync(join(native, "session_index.jsonl"), index);
    const result = await ingestTranscript("kimi", { cwd: f.cwd, base: f.base });
    expect(result).toMatchObject({ files: 1, imported: 1, errors: 0 });
    expect(rows(f).map(row => row.excerpt)).toEqual(["latest"]);
  } finally { if (previous === undefined) delete process.env.KIMI_CODE_HOME; else process.env.KIMI_CODE_HOME = previous; }
});

test("#948: Kimi fallback skips deleted directories but still finds unindexed sessions", async () => {
  const f = fixture(), native = join(f.root, "native"), sessions = join(native, "sessions");
  const previous = process.env.KIMI_CODE_HOME;
  process.env.KIMI_CODE_HOME = native;
  try {
    const sessionId = "session_00000000-0000-4000-8000-000000000001";
    const gone = kimiIndexedSession(join(sessions, "workspace"), sessionId, f.cwd, "deleted");
    kimiIndexedSession(sessions, "unindexed", f.cwd, "unindexed");
    const index = join(native, "session_index.jsonl");
    writeFileSync(index, line({ sessionId, sessionDir: gone.dir, workDir: f.cwd }) + line({ sessionId, deleted: true }));
    const result = await ingestTranscript("kimi", { cwd: f.cwd, base: f.base });
    expect(result).toMatchObject({ files: 1, imported: 1, errors: 0 });
    expect(rows(f).map(row => row.excerpt)).toEqual(["unindexed"]);
  } finally { if (previous === undefined) delete process.env.KIMI_CODE_HOME; else process.env.KIMI_CODE_HOME = previous; }
});

test("#948: Kimi honors a tombstone past the index row bound", async () => {
  const f = fixture(), native = join(f.root, "native"), sessions = join(native, "sessions");
  const previous = process.env.KIMI_CODE_HOME;
  process.env.KIMI_CODE_HOME = native;
  try {
    const sessionId = "session_00000000-0000-4000-8000-000000000001";
    const gone = kimiIndexedSession(sessions, sessionId, f.cwd, "deleted");
    const record = line({ sessionId, sessionDir: gone.dir, workDir: f.cwd });
    writeFileSync(join(native, "session_index.jsonl"), "{}\n".repeat(4095) + record + line({ sessionId, deleted: true }));
    expect(await ingestTranscript("kimi", { cwd: f.cwd, base: f.base }))
      .toMatchObject({ files: 0, imported: 0, remaining: false, reason: "source_bound", unreachable: true, discoveryLimit: "index" });
  } finally { if (previous === undefined) delete process.env.KIMI_CODE_HOME; else process.env.KIMI_CODE_HOME = previous; }
});

test("#948: Kimi ignores a partial oldest line and honors deletions in the bounded index tail", async () => {
  const f = fixture(), native = join(f.root, "native"), sessions = join(native, "sessions");
  const previous = process.env.KIMI_CODE_HOME;
  process.env.KIMI_CODE_HOME = native;
  try {
    const index = join(native, "session_index.jsonl");
    const [gone, live] = kimiWiresById(sessions, 2).map(({ sessionId }, rank) => {
      const { dir } = kimiIndexedSession(sessions, sessionId, f.cwd, rank ? "latest" : "deleted");
      return { sessionId, sessionDir: dir, workDir: f.cwd };
    });
    writeFileSync(index, line(gone));
    truncateSync(index, 16 * 1024 * 1024);
    appendFileSync(index, "\n" + line(live) + line({ sessionId: gone!.sessionId, deleted: true }));
    const result = await ingestTranscript("kimi", { cwd: f.cwd, base: f.base });
    expect(result).toMatchObject({ files: 1, imported: 1, remaining: false, reason: "source_bound", unreachable: true, discoveryLimit: "index" });
    expect(rows(f).map(row => row.excerpt)).toEqual(["latest"]);
  } finally { if (previous === undefined) delete process.env.KIMI_CODE_HOME; else process.env.KIMI_CODE_HOME = previous; }
});

test("#948: Kimi reads the configured home index for a safe linked sessions root", async () => {
  const f = fixture(), home = realPath(f.root), native = join(home, "profile"), sessions = join(native, "sessions");
  const target = join(home, "storage", "sessions"), savedHome = process.env.HOME, previous = process.env.KIMI_CODE_HOME;
  mkdirSync(native); mkdirSync(target, { recursive: true, mode: 0o700 }); symlinkSync(target, sessions, "dir");
  process.env.HOME = home; process.env.KIMI_CODE_HOME = native;
  try {
    const indexRow = (parent: string, sessionId: string, text: string) => {
      const { dir } = kimiIndexedSession(parent, sessionId, f.cwd, text);
      return line({ sessionId, sessionDir: dir, workDir: f.cwd });
    };
    writeFileSync(join(native, "session_index.jsonl"),
      indexRow(sessions, "session_00000000-0000-4000-8000-000000000001", "configured path")
      + indexRow(target, "session_00000000-0000-4000-8000-000000000002", "physical path"));
    writeFileSync(join(home, "storage", "session_index.jsonl"),
      indexRow(target, "session_00000000-0000-4000-8000-000000000003", "wrong index"));
    const result = await ingestTranscript("kimi", { cwd: f.cwd, base: f.base });
    expect(result).toMatchObject({ files: 2, imported: 2, errors: 0 });
    expect(rows(f).map(row => row.excerpt).sort()).toEqual(["configured path", "physical path"]);
  } finally {
    if (previous === undefined) delete process.env.KIMI_CODE_HOME; else process.env.KIMI_CODE_HOME = previous;
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  }
});

test("Kimi native discovery falls back when the index has no valid in-root session", async () => {
  const f = fixture(), native = join(f.root, "native"), sessions = join(native, "sessions"), previous = process.env.KIMI_CODE_HOME;
  mkdirSync(sessions, { recursive: true }); process.env.KIMI_CODE_HOME = native;
  try {
    const outside = kimiIndexedSession(f.root, "session_00000000-0000-4000-8000-000000000005", f.cwd, "outside root");
    kimiIndexedSession(sessions, "session_00000000-0000-4000-8000-000000000006", f.cwd, "recursive fallback");
    writeFileSync(join(native, "session_index.jsonl"), line({ sessionId: "session_00000000-0000-4000-8000-000000000005", sessionDir: outside.dir, workDir: f.cwd }));
    const receipt = await ingestTranscript("kimi", { cwd: f.cwd, base: f.base });
    expect(receipt.imported).toBe(1); expect(rows(f).map(row => row.excerpt)).toEqual(["recursive fallback"]);
  } finally { if (previous === undefined) delete process.env.KIMI_CODE_HOME; else process.env.KIMI_CODE_HOME = previous; }
});

test("bounded passes resume complete records, reset truncation and refuse linked input", async () => {
  const f=fixture();writeFileSync(f.file,line(codexHeader(f.cwd))+line(codexMessage("one"))+line(codexMessage("two")));
  const first=await ingestTranscript("codex",{...f,files:[f.file],maxBytes:400}); expect(first.remaining).toBe(true);
  await ingestTranscript("codex",{...f,files:[f.file],maxBytes:1000}); expect(rows(f)).toHaveLength(2);
  writeFileSync(f.file,line(codexHeader(f.cwd))+line(codexMessage("replacement")));
  await ingestTranscript("codex",{...f,files:[f.file]}); expect(rows(f).some(r=>r.excerpt==="replacement")).toBe(true);
  const link=join(f.root,"linked.jsonl");symlinkSync(f.file,link);expect((await ingestTranscript("codex",{...f,files:[link]})).errors).toBe(1);
});

test("project aliases are resolved at startup and since never fabricates timestamps", async () => {
  const f=fixture();appendAlias(f.base,{alias:memoryProjectKey(f.other),key:memoryProjectKey(f.cwd),actor:"person",machine:"fixture"});
  writeFileSync(f.file,line(codexHeader(f.other))+line(codexMessage("aliased public answer")));
  expect((await ingestTranscript("codex",{...f,files:[f.file],since:new Date(day - 86400000).toISOString()})).imported).toBe(1);
  const unknown=join(f.root,"unknown.jsonl");writeFileSync(unknown,line(codexMessage("no session scope")));
  const r=await ingestTranscript("codex",{...f,files:[unknown]});expect(r.imported).toBe(0);expect(r.errors).toBeGreaterThan(0);expect(JSON.stringify(r)).not.toContain(f.root);
});


test("absent native discovery roots are unavailable, never an observed empty history", async () => {
  const f=fixture(), previous=process.env.CODEX_HOME; process.env.CODEX_HOME=join(f.root,"missing-codex-home");
  try { const receipt=await ingestTranscript("codex",{cwd:f.cwd,base:f.base}); expect(receipt.errors).toBeGreaterThan(0); expect(receipt.reason).toBe("source_unavailable"); }
  finally { if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous; }
});

test("cursor files are private and oversized or linked sidecar state is refused", async () => {
  const f=fixture();writeFileSync(f.file,line(codexHeader(f.cwd))+line(codexMessage("initial")));
  await ingestTranscript("codex",{...f,files:[f.file]});
  const store=new CaptureStore({memoryDir:f.base,project:memoryProjectKey(f.cwd)}),dir=join(store.dir,"ingest");store.close();
  const file=join(dir,readdirSync(dir).find(name=>name.endsWith(".db"))!);chmodSync(file,0o644);
  appendFileSync(f.file,line(codexMessage("next")));await ingestTranscript("codex",{...f,files:[f.file]});expect(statSync(file).mode&0o777).toBe(0o600);
  const canary=join(f.root,"canary");writeFileSync(canary,"unchanged");symlinkSync(canary,file+"-journal");
  appendFileSync(f.file,line(codexMessage("not imported")));
  expect((await ingestTranscript("codex",{...f,files:[f.file]})).errors).toBeGreaterThan(0);expect(readFileSync(canary,"utf8")).toBe("unchanged");rmSync(file+"-journal");
  writeFileSync(file,Buffer.alloc(129*1024));expect((await ingestTranscript("codex",{...f,files:[f.file]})).errors).toBeGreaterThan(0);expect(rows(f).map(r=>r.excerpt)).toEqual(["initial","next"]);
});

test("invalid UTF-8 native records are skipped rather than imported with replacement text", async () => {
  const f=fixture(),prefix='{"timestamp":"'+at+'","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"';
  writeFileSync(f.file,Buffer.concat([Buffer.from(line(codexHeader(f.cwd))+prefix),Buffer.from([255]),Buffer.from('"}]}}\n')]));
  const receipt=await ingestTranscript("codex",{...f,files:[f.file]});expect(receipt.imported).toBe(0);expect(receipt.errors).toBe(1);expect(rows(f)).toHaveLength(0);
});


test("lowering or removing since backfills older records without recapturing newer ones", async () => {
  const f=fixture(),newer={...codexMessage("newer"),timestamp:timeAt(3)};
  writeFileSync(f.file,line(codexHeader(f.cwd))+line(codexMessage("older"))+line(newer));
  expect((await ingestTranscript("codex",{...f,files:[f.file],since:timeAt(2)})).imported).toBe(1);
  expect((await ingestTranscript("codex",{...f,files:[f.file],since:timeAt(0)})).imported).toBe(1);
  expect((await ingestTranscript("codex",{...f,files:[f.file]})).imported).toBe(0);expect(rows(f).map(r=>r.excerpt).sort()).toEqual(["newer","older"]);
});

test("default discovery rotates past a perpetually partial first source", async () => {
  const f=fixture(),native=join(f.root,"native"),sessions=join(native,"sessions"),previous=process.env.CODEX_HOME;mkdirSync(sessions,{recursive:true});process.env.CODEX_HOME=native;
  try {
    writeFileSync(join(sessions,"a.jsonl"),line(codexHeader(f.cwd))+JSON.stringify(codexMessage("still partial")));
    for(const name of ["b","c"])writeFileSync(join(sessions,name+".jsonl"),line(codexHeader(f.cwd))+line(codexMessage("public "+name)));
    for(let i=0;i<4;i++)await ingestTranscript("codex",{cwd:f.cwd,base:f.base,maxFiles:1});
    expect(rows(f).map(r=>r.excerpt).sort()).toEqual(["public b","public c"]);
  } finally {if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;}
});

test("default discovery progresses beyond its former first 128 sources", async () => {
  const f=fixture(),native=join(f.root,"native"),sessions=join(native,"sessions"),previous=process.env.CODEX_HOME;mkdirSync(sessions,{recursive:true});process.env.CODEX_HOME=native;
  try {
    for(let i=0;i<130;i++)writeFileSync(join(sessions,String(i).padStart(3,"0")+".jsonl"),line(codexHeader(f.cwd))+line(codexMessage("source "+i)));
    let last: { remaining: boolean } | undefined;
    for(let i=0;i<3;i++)last=await ingestTranscript("codex",{cwd:f.cwd,base:f.base,maxFiles:64});
    expect(last?.remaining).toBe(false);
    const store=new CaptureStore({memoryDir:f.base,project:memoryProjectKey(f.cwd)});try{expect(store.rows({limit:200})).toHaveLength(130);}finally{store.close();}
  } finally {if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;}
},20000);

test("oversized native records drain across bounded passes once and do not strand later messages", async () => {
  const f=fixture(),large=line({type:"image",payload:"A".repeat(5*1024*1024)});
  writeFileSync(f.file,line(codexHeader(f.cwd))+line(codexMessage("before oversized"))+large+line(codexMessage("after oversized")));
  let imported=0,skipped=0,read=0,last:{remaining:boolean}|undefined;
  for(let i=0;i<4;i++){
    const receipt=await ingestTranscript("codex",{...f,files:[f.file]});
    imported+=receipt.imported;skipped+=receipt.skipped;read+=receipt.read;last=receipt;
  }
  expect(rows(f).map(row=>row.excerpt)).toEqual(["before oversized","after oversized"]);
  expect(imported).toBe(2);expect(read).toBe(4);expect(skipped).toBe(2);expect(last?.remaining).toBe(false);
});

test("oversized unterminated tails retain skip state until the real newline arrives", async () => {
  const f=fixture();writeFileSync(f.file,line(codexHeader(f.cwd))+"A".repeat(5*1024*1024));
  let read=0,skipped=0;
  for(let i=0;i<3;i++){
    const receipt=await ingestTranscript("codex",{...f,files:[f.file]});
    read+=receipt.read;skipped+=receipt.skipped;expect(receipt.remaining).toBe(true);expect(receipt.imported).toBe(0);
  }
  // This looks valid in isolation but remains part of the oversized physical record until its newline.
  appendFileSync(f.file,JSON.stringify(codexMessage("must remain discarded"))+"\n"+line(codexMessage("after actual newline")));
  const final=await ingestTranscript("codex",{...f,files:[f.file]});read+=final.read;skipped+=final.skipped;
  expect(rows(f).map(row=>row.excerpt)).toEqual(["after actual newline"]);
  expect(read).toBe(3);expect(skipped).toBe(2);expect(final.remaining).toBe(false);
});

test("a broader cutoff clears an in-flight oversized skip before backfilling", async () => {
  const f=fixture();writeFileSync(f.file,line(codexHeader(f.cwd))+line(codexMessage("backfilled before"))+line({type:"image",payload:"A".repeat(5*1024*1024)})+line(codexMessage("backfilled after")));
  await ingestTranscript("codex",{...f,files:[f.file],since:timeAt(2)});
  for(let i=0;i<3;i++)await ingestTranscript("codex",{...f,files:[f.file],since:timeAt(0)});
  expect(rows(f).map(row=>row.excerpt)).toEqual(["backfilled before","backfilled after"]);
});


test("pre-discard cursor schema migrates without replaying an already imported native record", async () => {
  const f=fixture();writeFileSync(f.file,line(codexHeader(f.cwd))+line(codexMessage("already present")));
  expect((await ingestTranscript("codex",{...f,files:[f.file]})).imported).toBe(1);
  const store=new CaptureStore({memoryDir:f.base,project:memoryProjectKey(f.cwd)}),dir=join(store.dir,"ingest");store.close();
  for(const name of readdirSync(dir).filter(name=>name.endsWith(".db"))){
    const database=new Database(join(dir,name));try{database.run("ALTER TABLE cursor DROP COLUMN skipping");}finally{database.close();}
  }
  appendFileSync(f.file,line(codexMessage("after schema migration")));
  expect((await ingestTranscript("codex",{...f,files:[f.file]})).imported).toBe(1);
  expect(rows(f).map(row=>row.excerpt)).toEqual(["already present","after schema migration"]);
});


test("ingest help returns guidance before intake, cwd access or any memory write, including agent shells", async () => {
  const f=fixture(),native=join(f.root,"native"),sessions=join(native,"sessions"),previous=process.env.CODEX_HOME;
  mkdirSync(sessions,{recursive:true});writeFileSync(join(sessions,"fixture.jsonl"),line(codexHeader(f.cwd))+line(codexMessage("help must not import")));process.env.CODEX_HOME=native;
  const { runCli }=await import("../src/cli.ts");
  try {
    for(const kind of ["codex","kimi","pi"]){
      const help=await runCli(["ingest",kind,"--help"],{
        get cwd(): string {throw new Error("help must not inspect a project or transcript");},
        env:{AMEM_HOME:f.base,AGENTHUB_PEER_ID:"codex"},stdinTTY:false,
      });
      expect(help).toContain("▸ Usage\n  amem ingest");expect(existsSync(f.base)).toBe(false);
    }
    // Static help remains safe; an unsupported historical read uses the same fixed refusal as MCP.
    expect(await runCli(["--help"],{cwd:f.cwd,env:{AMEM_HOME:f.base,AGENTHUB_PEER_ID:"codex"}})).toContain("▸ Usage\n  amem ");
    expect(await runCli(["list","--history"],{cwd:f.cwd,env:{AMEM_HOME:f.base,AGENTHUB_PEER_ID:"codex"}})).toContain("retained memory as of"); // #431
    expect(existsSync(f.base)).toBe(false);
  } finally {if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;}
});

test("#136: Kimi protocol 1.6 is unsupported_version with the version named, malformed metadata still schema_or_time", async () => {
  const f = fixture(), session = join(f.root,"kimi-session"), main = join(session,"agents","main"); mkdirSync(main,{recursive:true});
  writeFileSync(join(session,"state.json"),JSON.stringify({ cwd: f.cwd })); const file=join(main,"wire.jsonl");
  const answer = line({type:"context.append_message",time:Date.parse(at),message:{role:"assistant",content:[{type:"text",text:"newer kimi answer"}]}});
  writeFileSync(file,line({type:"metadata",protocol_version:"1.6"}) + answer);
  const newer = await ingestTranscript("kimi",{...f,files:[file]});
  expect(newer).toMatchObject({ imported: 0, reason: "unsupported_version", version: "1.6" });
  expect(JSON.stringify(newer)).not.toContain("newer kimi answer");
  writeFileSync(file,line({type:"metadata",protocol_version:"<b>not a version</b>"}) + answer);
  const bad = await ingestTranscript("kimi",{...f,files:[file]});
  expect(bad.reason).toBe("schema_or_time"); expect(bad.version).toBeUndefined();
});

test("#136: timestamped Kimi records with no metadata stay schema_or_time with no version", async () => {
  const f = fixture(), session = join(f.root,"kimi-session"), main = join(session,"agents","main"); mkdirSync(main,{recursive:true});
  writeFileSync(join(session,"state.json"),JSON.stringify({ cwd: f.cwd })); const file=join(main,"wire.jsonl");
  writeFileSync(file,line({type:"context.append_message",time:Date.parse(at),message:{role:"assistant",content:[{type:"text",text:"no metadata answer"}]}}));
  const receipt = await ingestTranscript("kimi",{...f,files:[file]});
  expect(receipt.imported).toBe(0); expect(receipt.reason).toBe("schema_or_time"); expect(receipt.version).toBeUndefined();
});

function kimiCursorProtocols(f: ReturnType<typeof fixture>): string[] {
  // #778: before the first admitted row, a same-project source's cursors wait in the pending cursor directory outside the shard.
  const pending = join(f.base, "ingest-pending", shardKeyHash(memoryProjectKey(f.cwd)));
  const dir = existsSync(pending) ? pending : (() => { const store = new CaptureStore({ memoryDir: f.base, project: memoryProjectKey(f.cwd) }), ingest = join(store.dir, "ingest"); store.close(); return ingest; })();
  return readdirSync(dir).filter(name => name.endsWith(".db")).map(name => { const db = new Database(join(dir, name), { readonly: true }); try { return (db.query("SELECT protocol FROM cursor").get() as { protocol: string }).protocol; } finally { db.close(); } });
}

test("#136: a policy-declined Kimi metadata record never lends its version to the cursor or the receipt", async () => {
  const f = fixture(), session = join(f.root,"kimi-session"), main = join(session,"agents","main"); mkdirSync(main,{recursive:true});
  writeFileSync(join(session,"state.json"),JSON.stringify({ cwd: f.cwd })); const file=join(main,"wire.jsonl");
  writeFileSync(file,line({type:"metadata",protocol_version:"1.6",marker:"decline-me"}) + line({type:"context.append_message",time:Date.parse(at),message:{role:"assistant",content:[{type:"text",text:"answer"}]}}));
  const policy = { host: { async screen(value: unknown) { return !JSON.stringify(value).includes("decline-me"); } } };
  const receipt = await ingestTranscript("kimi",{...f,files:[file],policy});
  expect(receipt.reason).toBe("schema_or_time"); expect(receipt.version).toBeUndefined(); expect(JSON.stringify(receipt)).not.toContain("1.6");
  const protocols = kimiCursorProtocols(f).filter(protocol => protocol !== "rotation-v1");   // the discovery tour keeps its own cursor row
  expect(protocols).toEqual(["unknown"]);
});

test("#136: a declined Kimi metadata record with a supported protocol still lets permitted records import", async () => {
  const f = fixture(), session = join(f.root,"kimi-session"), main = join(session,"agents","main"); mkdirSync(main,{recursive:true});
  writeFileSync(join(session,"state.json"),JSON.stringify({ cwd: f.cwd })); const file=join(main,"wire.jsonl");
  writeFileSync(file,line({type:"metadata",protocol_version:"1.5",marker:"decline-me"}) + line({type:"context.append_message",time:Date.parse(at),message:{role:"assistant",content:[{type:"text",text:"permitted answer"}]}}));
  const policy = { host: { async screen(value: unknown) { return !JSON.stringify(value).includes("decline-me"); } } };
  expect((await ingestTranscript("kimi",{...f,files:[file],policy})).imported).toBe(1);
  expect(rows(f).map(row => row.excerpt)).toEqual(["permitted answer"]);
});

test("#136: a Kimi version stored under an older policy is screened again before it is reported", async () => {
  const f = fixture(), session = join(f.root,"kimi-session"), main = join(session,"agents","main"); mkdirSync(main,{recursive:true});
  writeFileSync(join(session,"state.json"),JSON.stringify({ cwd: f.cwd })); const file=join(main,"wire.jsonl");
  const answer = (text: string) => line({type:"context.append_message",time:Date.parse(at),message:{role:"assistant",content:[{type:"text",text}]}});
  writeFileSync(file,line({type:"metadata",protocol_version:"1.6-internal"}) + answer("first"));
  expect(await ingestTranscript("kimi",{...f,files:[file]})).toMatchObject({ reason: "unsupported_version", version: "1.6-internal" });
  // The person tightens the policy; the cursor still holds 1.6-internal and the next run reads only the appended record.
  mkdirSync(f.base, { recursive: true }); writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["internal"] }));
  appendFileSync(file, answer("second"));
  const later = await ingestTranscript("kimi",{...f,files:[file]});
  expect(later.reason).toBe("schema_or_time"); expect(later.version).toBeUndefined(); expect(JSON.stringify(later)).not.toContain("internal");
});

test("#136: a declined Kimi message under a stored unsupported protocol reports no version", async () => {
  const f = fixture(), session = join(f.root,"kimi-session"), main = join(session,"agents","main"); mkdirSync(main,{recursive:true});
  writeFileSync(join(session,"state.json"),JSON.stringify({ cwd: f.cwd })); const file=join(main,"wire.jsonl");
  writeFileSync(file,line({type:"metadata",protocol_version:"1.6"}) + line({type:"context.append_message",time:Date.parse(at),marker:"decline-me",message:{role:"assistant",content:[{type:"text",text:"declined"}]}}));
  const policy = { host: { async screen(value: unknown) { return !JSON.stringify(value).includes("decline-me"); } } };
  const receipt = await ingestTranscript("kimi",{...f,files:[file],policy});
  expect(receipt.reason).not.toBe("unsupported_version"); expect(receipt.version).toBeUndefined(); expect(receipt.imported).toBe(0);
});

test("#399: Codex transcript tool arguments withhold answer values and retain unrelated bytes", async () => {
  const f = fixture();
  const args = JSON.stringify({ cmd: 'ahub answer qs-1 q=a --instructed "person-quote-canary" --other q="free-text-canary"' });
  const ordinary = '{ "cmd" : "echo --instructed hi" }';
  const script = 'FOO=1 ahub answer qs-1 q=a --instructed "person-quote-canary"';
  const argv = JSON.stringify({ command: ["bash", "-lc", script] });
  const assignedArgv = JSON.stringify({ command: ["FOO=1", "ahub", "answer", "qs-1", "q=a", "--instructed", "person-quote-canary"] });
  const malformed = '{"command": ahub answer qs-1 q=a --instructed person-quote-canary}';
  const call = (argumentsText: string) => ({ timestamp: at, type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: argumentsText } });
  writeFileSync(f.file, line(codexHeader(f.cwd)) + [args, ordinary, argv, assignedArgv, malformed].map(value => line(call(value))).join(""));
  expect((await ingestTranscript("codex", { ...f, files: [f.file] })).imported).toBe(5);
  const captured = rows(f).map(row => row.excerpt);
  expect(captured).toContain(JSON.stringify({ cmd: 'ahub answer qs-1 q=a --instructed [withheld] --other [withheld]' }));
  expect(captured).toContain(ordinary);
  expect(captured).toContain(JSON.stringify({ command: ["bash", "-lc", 'FOO=1 ahub answer qs-1 q=a --instructed [withheld]'] }));
  expect(captured).toContain(JSON.stringify({ command: ["FOO=1", "ahub", "answer", "qs-1", "q=a", "--instructed", "[withheld]"] }));
  expect(captured).toContain("[withheld]");
  expect(captured.join("\n")).not.toContain("person-quote-canary");
  expect(captured.join("\n")).not.toContain("free-text-canary");
});

for (const kind of ["codex", "kimi", "pi"] as const) test(`#509: ${kind} ingests a safe linked root once and preserves existing real-path cursors`, async () => {
  const f = fixture(), home = join(f.root, "home"), native = join(home, "profile"), target = join(home, "native-sessions"), savedHome = process.env.HOME;
  const key = kind === "codex" ? "CODEX_HOME" : kind === "kimi" ? "KIMI_CODE_HOME" : "PI_CODING_AGENT_DIR", saved = process.env[key];
  mkdirSync(native, { recursive: true }); mkdirSync(target, { recursive: true });
  symlinkSync(target, join(native, "sessions"));
  if (kind === "codex") symlinkSync(target, join(native, "archived_sessions"));
  let file: string;
  if (kind === "kimi") {
    const session = join(target, "one"), main = join(session, "agents", "main"); mkdirSync(main, { recursive: true });
    writeFileSync(join(session, "state.json"), JSON.stringify({ cwd: f.cwd })); file = join(main, "wire.jsonl");
    writeFileSync(file, line({ type: "metadata", protocol_version: "1.5" }) + line({ type: "context.append_message", time: Date.parse(at), message: { role: "assistant", content: "linked kimi" } }));
  } else {
    file = join(target, "fixture.jsonl");
    writeFileSync(file, kind === "codex" ? line(codexHeader(f.cwd)) + line(codexMessage("linked codex"))
      : line({ type: "session", version: 3, id: "session", timestamp: at, cwd: f.cwd }) + line({ type: "message", id: "one", timestamp: at, message: { role: "assistant", content: "linked pi" } }));
  }
  const alias = join(f.root, "home-alias"); symlinkSync(home, alias);
  const oldSpelling = file.replace(home, alias);
  process.env.HOME = home; process.env[key] = native;
  try {
    const first = await ingestTranscript(kind, { cwd: f.cwd, base: f.base, files: [oldSpelling] });
    expect(first.imported).toBe(1);
    const again = await ingestTranscript(kind, { cwd: f.cwd, base: f.base });
    expect(again.imported).toBe(0); expect(again.read).toBe(0); expect(again.files).toBe(1);
    expect(rows(f)).toHaveLength(1);
    const fresh = await ingestTranscript(kind, { cwd: f.cwd, base: join(f.root, "fresh-memory") });
    expect(fresh.imported).toBe(1); expect(fresh.files).toBe(1);
  } finally { if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome; if (saved === undefined) delete process.env[key]; else process.env[key] = saved; }
});

test("#509: unsafe linked roots and links beneath an accepted root are skipped", async () => {
  const f = fixture(), home = join(f.root, "home"), native = join(home, "profile"), target = join(home, "source"), outside = join(f.root, "outside"), savedHome = process.env.HOME, saved = process.env.CODEX_HOME;
  mkdirSync(native, { recursive: true }); mkdirSync(target, { recursive: true }); mkdirSync(outside);
  const root = join(native, "sessions"); process.env.HOME = home; process.env.CODEX_HOME = native;
  try {
    symlinkSync(outside, root);
    expect((await ingestTranscript("codex", { cwd: f.cwd, base: f.base })).reason).toBe("source_unavailable");
    rmSync(root); chmodSync(target, 0o777); symlinkSync(target, root);
    expect((await ingestTranscript("codex", { cwd: f.cwd, base: f.base })).reason).toBe("source_unavailable");
    chmodSync(target, 0o700);
    const source = join(outside, "foreign.jsonl"); writeFileSync(source, line(codexHeader(f.cwd)) + line(codexMessage("not followed")));
    symlinkSync(source, join(target, "linked.jsonl")); symlinkSync(outside, join(target, "linked-folder"));
    const result = await ingestTranscript("codex", { cwd: f.cwd, base: f.base });
    expect(result.files).toBe(0); expect(rows(f)).toHaveLength(0);
  } finally { if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome; if (saved === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved; }
});


test("#509: linked root with a different owner is refused", async () => {
  const f = fixture(), home = join(f.root, "home"), target = join(home, "target"), link = join(home, "sessions");
  mkdirSync(target, { recursive: true }); symlinkSync(target, link);
  const { inspectNativeRoot } = await import("../src/memory/native-roots.ts");
  const uid = process.getuid?.(); if (uid === undefined) return;
  const mocked = spyOn(process, "getuid").mockReturnValue(uid + 1);
  try { expect(inspectNativeRoot(link, home)).toEqual({ state: "unsafe" }); } finally { mocked.mockRestore(); }
});

// #839 B1: Pi titles and compaction summaries (session-manager v3 shapes, invented text).
const PI_SESSION = "0b1c2d3e-0000-4000-8000-000000000839";
const piHeader = (cwd: string, extra: Record<string, unknown> = {}) => ({ type: "session", version: 3, id: PI_SESSION, timestamp: timeAt(0), cwd, ...extra });
const piEntry = (id: string, type: string, extra: Record<string, unknown>) => ({ type, id, parentId: null, timestamp: at, ...extra });
const PI_SECRET = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";

test("#839 B1: Pi compaction, branch_summary and session_info become Compact, Compact and Title rows with the brief's session key, once", async () => {
  const f = fixture();
  writeFileSync(f.file, line(piHeader(f.cwd))
    + line(piEntry("c1", "compaction", { summary: "Invented compaction summary.", firstKeptEntryId: "x", tokensBefore: 10 }))
    + line(piEntry("b1", "branch_summary", { fromId: "x", summary: "Invented branch summary." }))
    + line(piEntry("n1", "session_info", { name: "Invented name" }))
    + line(piEntry("n2", "session_info", { name: "Invented name" }))
    + line(piEntry("e1", "compaction", { summary: "   " }))
    + line(piEntry("e2", "session_info", {}))
    + line(piEntry("e3", "compaction", { summary: 7 })) + "{not json\n");
  await ingestTranscript("pi", { ...f, files: [f.file] });
  const { captureSessionKey } = await import("../src/memory/capture-input.ts");
  const session = captureSessionKey(`pi:${PI_SESSION}`);
  expect(rows(f).map(row => [row.event, row.excerpt, row.session])).toEqual([["Compact", "Invented compaction summary.", session], ["Compact", "Invented branch summary.", session], ["Title", "Invented name", session]]);
  expect((await ingestTranscript("pi", { ...f, files: [f.file] })).imported).toBe(0);
  appendFileSync(f.file, line(piEntry("n3", "session_info", { name: "Invented name" })) + line(piEntry("n4", "session_info", { name: "Renamed invented" })));
  await ingestTranscript("pi", { ...f, files: [f.file] });
  expect(rows(f).filter(row => row.event === "Title").map(row => row.excerpt)).toEqual(["Invented name", "Renamed invented"]);
});

test("#839 B1: a Pi child session gets no summary rows; a secret or private span past character 2000 leaves no text", async () => {
  const f = fixture();
  writeFileSync(f.file, line(piHeader(f.cwd, { parentSession: "/elsewhere/parent.jsonl" })) + line(piEntry("c1", "compaction", { summary: "Child invented summary." })) + line(piEntry("n1", "session_info", { name: "Child name" })));
  await ingestTranscript("pi", { ...f, files: [f.file] });
  expect(rows(f).filter(row => row.event === "Compact" || row.event === "Title")).toEqual([]);
  const g = fixture(), pad = "invented filler ".repeat(160);
  writeFileSync(g.file, line(piHeader(g.cwd)) + line(piEntry("c1", "compaction", { summary: `${pad} ${PI_SECRET}` })) + line(piEntry("n1", "session_info", { name: `Name ${PI_SECRET}` }))
    + line(piEntry("c2", "compaction", { summary: `${pad} <private>invented hidden detail</private> tail` })));
  await ingestTranscript("pi", { ...g, files: [g.file] });
  const text = JSON.stringify(rows(g));
  expect(text).not.toContain(PI_SECRET); expect(text).not.toContain("secret-screened"); expect(text).not.toContain("invented hidden detail");
  expect(rows(g).filter(row => row.event === "Compact")).toHaveLength(1);
});

// #839 B2: Kimi 2.9.0 wire protocol 1.5 compaction and state.json title (native shapes, invented text).
function kimiSession(f: ReturnType<typeof fixture>, state: Record<string, unknown>, agent = "main") {
  const session = join(f.root, "kimi-b2"), dir = join(session, "agents", agent); mkdirSync(dir, { recursive: true });
  writeFileSync(join(session, "state.json"), JSON.stringify({ id: "session_b2", version: 1, cwd: f.cwd, archived: false, agents: {}, custom: {}, createdAt: Date.parse(timeAt(0)), updatedAt: Date.parse(at), lastTurnReason: "end_turn", isCustomTitle: false, ...state }));
  return { session, file: join(dir, "wire.jsonl") };
}
const kimiCompaction = (summary: unknown, agentId = "main") => ({ type: "context.apply_compaction", time: Date.parse(at), agentId, summary, contextSummary: `prefix ${String(summary)}`,
  compactedCount: 4, keptUserMessageCount: 1, tokensBefore: 100, tokensAfter: 10, summaryOutputTokens: 5, wireLines: { start: 1, end: 3 } });

test("#839 B2: a Kimi main-agent compaction becomes one Compact row of its raw summary; a generated or custom title becomes Title", async () => {
  const f = fixture(), { session, file } = kimiSession(f, { title: "Invented kimi title", titleKind: "generated" });
  writeFileSync(file, line({ type: "metadata", protocol_version: "1.5" }) + line(kimiCompaction("Invented kimi summary.")) + line(kimiCompaction(7)) + line(kimiCompaction("   ")));
  await ingestTranscript("kimi", { ...f, files: [file] });
  const { captureSessionKey } = await import("../src/memory/capture-input.ts");
  const key = captureSessionKey(`kimi:${realPathSync(file)}`);
  expect(rows(f).map(row => [row.event, row.excerpt, row.session])).toEqual([["Title", "Invented kimi title", key], ["Compact", "Invented kimi summary.", key]]);
  expect(JSON.stringify(rows(f))).not.toContain("prefix ");
  expect((await ingestTranscript("kimi", { ...f, files: [file] })).imported).toBe(0);
  // A title changed after the last wire line is still read; the same title again adds nothing; a lost cursor adds nothing.
  const state = JSON.parse(readFileSync(join(session, "state.json"), "utf8"));
  for (const title of ["Renamed invented", "Renamed invented"]) { writeFileSync(join(session, "state.json"), JSON.stringify({ ...state, title, titleKind: "custom" })); await ingestTranscript("kimi", { ...f, files: [file] }); }
  const store = new CaptureStore({ memoryDir: f.base, project: memoryProjectKey(f.cwd) }); const cursors = join(store.dir, "ingest"); store.close();
  for (const name of readdirSync(cursors)) if (name.endsWith(".db")) rmSync(join(cursors, name));
  await ingestTranscript("kimi", { ...f, files: [file] });
  expect(rows(f).filter(row => row.event === "Title").map(row => row.excerpt)).toEqual(["Invented kimi title", "Renamed invented"]);
  expect(rows(f).filter(row => row.event === "Compact")).toHaveLength(1);
});

test("#1314: once the alias log cannot be read, no title or row of any later session is stored", async () => {
  const read = fs.readFileSync, append = CaptureStore.prototype.append; let stopped = 0;
  for (let reads = 1; reads <= 16; reads++) {
    const f = fixture(), files = ["one", "two"].map(name => {
      const { session } = kimiSession(f, { title: `Invented title ${name}`, titleKind: "custom" }), moved = join(f.root, `kimi-${name}`);
      writeFileSync(join(session, "agents", "main", "wire.jsonl"), line({ type: "metadata", protocol_version: "1.5" }) + line(kimiCompaction(`Invented summary ${name}.`)));
      renameSync(session, moved); return join(moved, "agents", "main", "wire.jsonl");
    });
    let left = reads, failed = false, late = 0;
    const spies = [spyOn(fs, "readFileSync").mockImplementation(((path: string, ...rest: never[]) => {
      if (String(path).endsWith("aliases.jsonl") && left-- <= 0) { failed = true; throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" }); }
      return read(path, ...rest);
    }) as never), spyOn(CaptureStore.prototype, "append").mockImplementation(function (this: CaptureStore, ...args: never[]) { if (failed) late++; return (append as (...args: never[]) => never).apply(this, args); } as never)];
    let result; try { result = await ingestTranscript("kimi", { ...f, files }); } finally { for (const spy of spies) spy.mockRestore(); }
    expect([reads, late, result.reason]).toEqual([reads, 0, failed ? "aliases_unreadable" : undefined]);
    // Only the check after the last row leaves nothing to read.
    if (failed) { stopped++; expect(result.remaining).toBe(result.imported < 4); }
  }
  expect(stopped).toBeGreaterThan(3);
});

test("#839 B2: a replaceable Kimi title, a sub-agent compaction, a secret or a private span past character 2000 leave no summary text", async () => {
  const f = fixture(), pad = "invented filler ".repeat(160);
  const { file } = kimiSession(f, { title: "First prompt text", titleKind: "replaceable" });
  writeFileSync(file, line({ type: "metadata", protocol_version: "1.5" }) + line(kimiCompaction("Sub agent summary.", "agent-1"))
    + line(kimiCompaction(`${pad} ${PI_SECRET}`)) + line(kimiCompaction(`${pad} <private>invented hidden detail</private> kept`)));
  await ingestTranscript("kimi", { ...f, files: [file] });
  const text = JSON.stringify(rows(f));
  expect(rows(f).some(row => row.event === "Title")).toBe(false);
  expect(text).not.toContain("Sub agent summary"); expect(text).not.toContain(PI_SECRET); expect(text).not.toContain("secret-screened"); expect(text).not.toContain("invented hidden detail");
  expect(rows(f).filter(row => row.event === "Compact")).toHaveLength(1);
  const g = fixture(), sub = kimiSession(g, { title: "Invented sub title", titleKind: "custom" }, "agent-1");
  writeFileSync(sub.file, line({ type: "metadata", protocol_version: "1.5" }) + line(kimiCompaction("Invented summary.", "agent-1")));
  await ingestTranscript("kimi", { ...g, files: [sub.file] });
  expect(rows(g)).toEqual([]);
});

test("#839 B2 review: an expired Kimi title is handled once and never re-inserted; a changed title is still read", async () => {
  const f = fixture(), old = Date.now() - 120 * 86400000;
  const { session, file } = kimiSession(f, { title: "Invented old title", titleKind: "custom", createdAt: old });
  writeFileSync(file, line({ type: "metadata", protocol_version: "1.5" }) + line({ type: "context.append_message", time: Date.parse(at), message: { role: "assistant", content: "invented answer" } }));
  await ingestTranscript("kimi", { ...f, files: [file] });
  for (let pass = 0; pass < 3; pass++) expect((await ingestTranscript("kimi", { ...f, files: [file] })).imported).toBe(0);
  const state = JSON.parse(readFileSync(join(session, "state.json"), "utf8"));
  writeFileSync(join(session, "state.json"), JSON.stringify({ ...state, title: "Invented new title", createdAt: Date.parse(timeAt(0)) }));
  expect((await ingestTranscript("kimi", { ...f, files: [file] })).imported).toBe(1);
  expect(rows(f).filter(row => row.event === "Title").map(row => row.excerpt)).toEqual(["Invented new title"]);
});
