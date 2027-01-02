import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { runHook } from "../src/hooks.ts";
import { failureText, mcpSessionOptions, stdioMcpSessionOptions } from "../src/mcp-session.ts";
import { readDeadline } from "../src/memory/read-deadline.ts";
import { aliasLogPath, aliasWatch, aliasedKeys, appendAlias, appendUnalias, effectiveAliases, listAliases, resolveAlias } from "../src/memory/aliases.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { memoryGitSync } from "../src/memory/platform.ts";
import { appendLifecycle } from "../src/memory/lifecycle.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { holdScope } from "../src/memory/candidate-pending.ts";
import { compareProjectKeys } from "../src/memory/project-compare.ts";
import { projectComparisonText } from "../src/memory/project-compare-text.ts";
import { readCuratedEntries, readProjectCurrentViews } from "../src/memory/read-curated-entries.ts";
import { ensureShardDescriptor } from "../src/memory/shard.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { MemoryStore, openShardStore } from "../src/memory/store.ts";
import { plugin } from "../src/ui/plugin.ts";

// #1314: only a missing aliases.jsonl means "no renamed projects". One that is there but cannot be read is refused.
const OLD = "github.com/synthetic/old-lab", NEW = "github.com/synthetic/new-lab";
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
function home() {
  const root = mkdtempSync(join(tmpdir(), "amem-alias-read-")), base = join(root, "memory"), previous = process.env.AMEM_HOME, user = process.env.HOME;
  mkdirSync(base); process.env.AMEM_HOME = base; process.env.HOME = root;
  cleanup.push(() => { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; process.env.HOME = user; rmSync(root, { recursive: true, force: true }); });
  return { root, base, log: aliasLogPath(base) };
}
const REFUSED = /aliases\.jsonl in the memory home cannot be read \(E[A-Z]+\).*then retry\.$/;
/** Puts a directory in place of the log while `work` runs. */
async function broken(log: string, work: () => unknown) {
  const there = existsSync(log);
  if (there) renameSync(log, `${log}.kept`);
  mkdirSync(log);
  try { await work(); } finally { rmSync(log, { recursive: true }); if (there) renameSync(`${log}.kept`, log); }
}
/** A repository whose remote is `key`. */
function repo(root: string, key?: string) {
  const cwd = join(root, "repo"); mkdirSync(cwd);
  for (const args of [["init", "-q"], ...(key ? [["remote", "add", "origin", `https://${key}.git`]] : [])]) expect(memoryGitSync(args, { cwd }).status).toBe(0);
  return cwd;
}
/** Lets the first `reads` reads of the log pass and fails every later one. */
async function failingAfter(log: string, reads: number, work: () => unknown) {
  const read = fs.readFileSync, spy = spyOn(fs, "readFileSync").mockImplementation(((path: string, ...rest: never[]) => {
    if (String(path).endsWith("aliases.jsonl") && reads-- <= 0) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    return read(path, ...rest);
  }) as never);
  try { await work(); } finally { spy.mockRestore(); }
}
const SESSIONS: Record<string, string>[] = [{}, { CLAUDECODE: "1" }];

test("a missing alias log means no aliases, and a malformed line is still skipped (AC1, AC4)", () => {
  const { base, log } = home();
  expect([listAliases(base), [...effectiveAliases(base)], resolveAlias(base, OLD), aliasedKeys(base, NEW)]).toEqual([[], [], OLD, []]);
  expect(listAliases(join(base, "no-such-home"))).toEqual([]);
  writeFileSync(join(base, "a-file"), "x");
  expect(listAliases(join(base, "a-file"))).toEqual([]);
  appendAlias(base, { alias: OLD, key: NEW, actor: "person", machine: "m1" });
  appendFileSync(log, "not json\n{\"schema\":1}\n");
  expect([resolveAlias(base, OLD), aliasedKeys(base, NEW)]).toEqual([NEW, [OLD]]);
});

test("an alias log that cannot be read is refused by every reader and writer of aliases (AC2)", async () => {
  const { base, log } = home();
  appendAlias(base, { alias: OLD, key: NEW, actor: "person", machine: "m1" });
  const calls = [() => listAliases(base), () => effectiveAliases(base), () => resolveAlias(base, OLD), () => aliasedKeys(base, NEW),
    () => appendAlias(base, { alias: "a", key: "b", actor: "person", machine: "m1" }), () => appendUnalias(base, { alias: OLD, actor: "person", machine: "m1" })];
  await broken(log, () => { for (const call of calls) expect(call).toThrow(REFUSED); });
  if (process.getuid?.() !== 0) {
    chmodSync(log, 0o000);
    try { for (const call of calls) expect(call).toThrow("EACCES"); } finally { chmodSync(log, 0o600); }
  }
  expect(listAliases(base)).toHaveLength(1);
  // A link whose target lies under a file is broken; only a home that is a file has no log.
  rmSync(log); writeFileSync(join(base, "plain"), ""); symlinkSync(join(base, "plain", "aliases.jsonl"), log);
  for (const call of calls) expect(call).toThrow("ENOTDIR");
});

test("a shard store refuses and the project reader is incomplete instead of leaving out the older key (AC2)", async () => {
  const { base, log } = home();
  const flat = new MemoryStore({ memoryDir: base, deferPromotions: true });
  for (const project of [OLD, NEW]) flat.note({ op: "note", project, scope: "project", tier: "long", kind: "decision", peer: "person", source: "person", about: [], title: `Lesson of ${project}`, text: `A synthetic lesson of ${project}.` });
  flat.close();
  await migrateShards({ memoryDir: base, mode: "apply", authorizedPerson: true, tty: true });
  appendAlias(base, { alias: OLD, key: NEW, actor: "person", machine: "m1" });
  const open = () => openShardStore({ memoryDir: base, project: NEW, deferPromotions: true }).close(), read = () => readProjectCurrentViews(base, NEW, []);
  open(); expect(read().incomplete).toBe(false);
  await broken(log, () => { expect(open).toThrow(REFUSED); expect(read().incomplete).toBe(true); });
  open(); expect(read().incomplete).toBe(false);
});

test("a marked session and an MCP client name the cause, and compare cannot decide but keeps a known restriction (AC3)", async () => {
  const { base, log } = home();
  appendAlias(base, { alias: OLD, key: NEW, actor: "person", machine: "m1" });
  ensureShardDescriptor(base, "github.com/synthetic/gone");
  appendLifecycle(base, { op: "forget", key: "github.com/synthetic/gone", actor: "person", machine: "m1" });
  await broken(log, async () => {
    for (const env of SESSIONS) for (const argv of [["search", "lesson"], ["alias", "list"]]) {
      await expect(runCli(argv, { env })).rejects.toThrow(REFUSED);
    }
    try { listAliases(base); } catch (error) { expect(failureText(error)).toMatch(REFUSED); }
    const compared = compareProjectKeys(base, "github.com/synthetic/gone", NEW);
    expect([compared.old.ownState, compared.old.state, compared.new.state]).toEqual(["forgotten", "forgotten", "unavailable"]);
    expect(compared.conflicts.length).toBeGreaterThan(0);
    // What follows from the log is not asserted without it.
    const old = compareProjectKeys(base, OLD, NEW);
    expect([old.joined, old.old]).toEqual(["unavailable", expect.objectContaining({ canonical: "unavailable", aliasesIn: "unavailable", ownState: "active", state: "unavailable" })]);
    expect(projectComparisonText(old)).toMatch(/canonical: unavailable\n  aliases onto it: unavailable\n.*lifecycle: unavailable \(own active\)[\s\S]*joined: unavailable\n/);
    expect(compareProjectKeys(base, OLD, OLD)).toMatchObject({ outcome: "same-key", effect: expect.stringContaining("The alias log could not be read") });
    const open = JSON.stringify(old);
    expect(open).toContain("alias log"); expect(open).not.toContain("lifecycle log");
    expect(compared.effect).toContain("The alias log could not be read");
  });
  // Comparison takes a link to nothing for damage.
  rmSync(log); symlinkSync(join(base, "gone"), log);
  expect(compareProjectKeys(base, OLD, NEW).effect).toContain("alias log");
});

test("doctor still reports, with the cause at every check of the project (AC3)", async () => {
  const { root, base, log } = home(), cwd = repo(root, OLD);
  appendAlias(base, { alias: OLD, key: NEW, actor: "person", machine: "m1" });
  await broken(log, async () => {
    for (const env of SESSIONS) {
      const report = JSON.parse(await runCli(["doctor", "--json"], { env, cwd }));
      expect(report).toMatchObject({ schema: "amem.doctor/v1", status: "unavailable" });
      for (const name of ["duplicates", "stale", "index", "candidates", "sessionCoverage", "capture", "brief"]) {
        expect([name, report.sections[name]]).toEqual([name, expect.objectContaining({ status: "unavailable", reason: expect.stringMatching(REFUSED) })]);
      }
      for (const name of ["readers", "policy", "spool"]) expect([name, report.sections[name].status]).toEqual([name, "ok"]);
      expect(await runCli(["doctor"], { env, cwd })).toContain("aliases.jsonl in the memory home cannot be read (EISDIR)");
    }
  });
  expect(JSON.parse(await runCli(["doctor", "--json"], { env: {}, cwd })).sections.capture.status).not.toBe("unavailable");
}, 30_000);

test("commands that resolve the project on their own name the cause too (AC3)", async () => {
  const { root, base, log } = home(), cwd = repo(root);
  await runHook("SessionStart", { source: "startup" }, { cwd, base }, { deadlineMs: 4000 });
  expect(memoryGitSync(["remote", "add", "origin", `https://${NEW}.git`], { cwd }).status).toBe(0);
  const run = (argv: string[], env: Record<string, string>) => runCli(argv, { cwd, env: { HOME: root, AMEM_HOME: base, ...env }, stdinTTY: true });
  expect(await run(["project", "keep-separate"], {})).toContain(`keep ${memoryProjectKey(cwd)} apart`);
  await failingAfter(log, 0, async () => { await expect(run(["project", "keep-separate"], {})).rejects.toThrow("EIO"); });
  // The log fails after the transcript was opened.
  const sessions = join(root, ".pi", "agent", "sessions", "s"); mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, "a.jsonl"), `${JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: new Date().toISOString(), cwd })}\n`);
  writeFileSync(join(sessions, "b.jsonl"), `${JSON.stringify({ type: "session", version: 3, id: "s2", timestamp: new Date().toISOString(), cwd })}\n`);
  // Nothing after it is read for a project that is no longer certain.
  await failingAfter(log, 1, async () => { expect(JSON.parse(await run(["ingest", "pi", "--json"], {}))).toMatchObject({ files: 1, errors: 1, imported: 0, remaining: true, reason: "aliases_unreadable" }); });
  // Only the later read for the repository fails: no other project, and no other reason to stop.
  for (const env of SESSIONS) await failingAfter(log, 1, async () => { await expect(run(["repo", "status", "--json"], env)).rejects.toThrow("EIO"); });
  const chats = join(root, ".gemini", "tmp", "synthetic", "chats"); mkdirSync(chats, { recursive: true });
  for (let i = 0; i <= 4096; i++) writeFileSync(join(chats, `session-${i}.jsonl`), "{}");
  writeFileSync(join(chats, "..", ".project_root"), cwd);
  await failingAfter(log, 1, async () => { expect(JSON.parse(await run(["ingest", "gemini", "--json"], {}))).toMatchObject({ reason: "aliases_unreadable", remaining: true }); });
  await broken(log, async () => {
    for (const env of SESSIONS) for (const argv of [["project", "keep-separate"], ["migrate", "--sync-placement", "--admit", ".", "--dry-run"]]) {
      await expect(run(argv, env)).rejects.toThrow(REFUSED);
    }
    for (const kind of ["pi", "gemini"]) {
      expect(JSON.parse(await run(["ingest", kind, "--json"], {}))).toMatchObject({ errors: 1, files: 0, reason: "aliases_unreadable" });
      expect(await run(["ingest", kind], {})).toContain("check that aliases.jsonl in the memory home is a regular file");
    }
  });
}, 30_000);

test("a lookup by id is incomplete, and the console shows the cause instead of an empty home (AC2, AC3)", async () => {
  const { root, base, log } = home();
  const store = new MemoryStore({ memoryDir: base, deferPromotions: true });
  const id = store.note({ op: "note", project: NEW, scope: "project", tier: "long", kind: "decision", peer: "person", source: "person", about: [], title: "A lesson", text: "A synthetic lesson." });
  store.close();
  const read = () => readCuratedEntries(base, [id], { policy: { screen: async () => true } });
  expect((await read()).entries.size).toBe(1);
  await broken(log, async () => {
    const found = await read();
    expect([found.entries.size, found.incomplete]).toEqual([0, true]);
    const provider = await plugin.open({ home: root, log: () => {} });
    try {
      expect(await provider.snapshot({ after: 0, panel: "search", q: "lesson" })).toMatchObject({ hits: [{ detail: expect.stringMatching(REFUSED), link: { panel: "review" } }], total: 1 });
      for (const panel of ["review", "find"]) expect(await provider.snapshot({ after: 0, panel })).toMatchObject({ error: expect.stringMatching(REFUSED) });
    } finally { await provider.close(); }
  });
});

test("a hook never fails over it, and the event is captured once the log can be read again (AC3)", async () => {
  const { root, base, log } = home(), cwd = repo(root, OLD);
  appendAlias(base, { alias: OLD, key: NEW, actor: "person", machine: "m1" });
  const prompt = (text: string) => runHook("UserPromptSubmit", { prompt: text }, { cwd, base }, { deadlineMs: 4000 });
  const before = readFileSync(log, "utf8");
  await broken(log, async () => {
    expect((await prompt("written while the log is broken")).captured).toBe(false);
    // The session starts without a brief, and its event waits in the spool.
    const started = await runHook("SessionStart", { source: "startup" }, { cwd, base }, { deadlineMs: 4000 });
    expect([started.pending, started.output]).toEqual([true, undefined]);
  });
  await prompt("written after the repair");
  const capture = new CaptureStore({ memoryDir: base, project: NEW });
  try {
    const rows = JSON.stringify(capture.rows({ project: NEW }));
    for (const text of ["written while the log is broken", "written after the repair"]) expect(rows).toContain(text);
  } finally { capture.close(); }
  expect(readFileSync(log, "utf8")).toBe(before);
}, 30_000);

test("a stdio MCP session starts without the log, names the cause at each call and works after the repair (AC3)", async () => {
  const { root, base, log } = home(), cwd = repo(root, NEW), env = { HOME: root, AMEM_HOME: base };
  let options: Awaited<ReturnType<typeof stdioMcpSessionOptions>> | undefined;
  const search = async () => options!.tools.amem_search({ query: "lesson" });
  const store = new MemoryStore({ memoryDir: base, deferPromotions: true });
  for (const project of [OLD, NEW]) store.note({ op: "note", project, scope: "project", tier: "long", kind: "decision", peer: "person", source: "person", about: [], title: `Lesson of ${project}`, text: `A synthetic lesson of ${project}.` });
  store.close();
  await broken(log, async () => {
    options = await stdioMcpSessionOptions({ cwd, env }, { version: "0.0.0", skills: false, preload: async () => undefined });
    const error = await search().then(() => undefined, (failure: unknown) => failure);
    expect(options.failureText!(error)).toMatch(REFUSED);
  });
  // The session keeps the project of its start, also when the remote has changed by the first call that works.
  expect(memoryGitSync(["remote", "set-url", "origin", `https://${OLD}.git`], { cwd }).status).toBe(0);
  // That call opens the stores and reads them within one allowance.
  const deadlines: (number | undefined)[] = [], read = fs.readFileSync;
  const spy = spyOn(fs, "readFileSync").mockImplementation(((path: string, ...rest: never[]) => { if (String(path) === log || String(path).endsWith("aliases.jsonl")) deadlines.push(readDeadline()); return read(path, ...rest); }) as never);
  let shown = "";
  try { shown = JSON.stringify(await search()); } finally { spy.mockRestore(); }
  expect(shown).toContain(`Lesson of ${NEW}`); expect(shown).not.toContain(`Lesson of ${OLD}`);
  expect([deadlines.length > 1, new Set(deadlines).size, typeof deadlines[0]]).toEqual([true, 1, "number"]);
  // A call that can have saved something is not answered with a plain retry.
  const write = async () => options!.tools.amem_work_state_write({ list: "synthetic", fields: { goal: "a goal" } });
  const rows = async () => JSON.stringify(await options!.tools.amem_work_state_read({}));
  await write(); expect(await rows()).toContain("a goal");
  await broken(log, async () => {
    const error = await write().then(() => undefined, (failure: unknown) => failure);
    expect(options!.failureText!(error)).toMatch(/cannot be read \(EISDIR\).*check the current state before you repeat the call/);
  });
  // So is one where only a single read on its way fails, whichever it is.
  let failures = 0;
  for (let reads = 0; reads < 60; reads++) {
    let left = reads, failed = false; const plain = fs.readFileSync;
    const once = spyOn(fs, "readFileSync").mockImplementation(((path: string, ...rest: never[]) => {
      if (String(path).endsWith("aliases.jsonl") && left-- === 0) { failed = true; throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" }); }
      return plain(path, ...rest);
    }) as never);
    let error: unknown; try { await write(); } catch (failure) { error = failure; } finally { once.mockRestore(); }
    if (!failed) break;
    failures++; expect([reads, options!.failureText!(error)]).toEqual([reads, expect.stringMatching(/cannot be read \(EIO\).*check the current state/)]);
  }
  expect(failures).toBeGreaterThan(3); expect(failures).toBeLessThan(60);
  await options!.close?.();
});

test("a shared MCP session keeps the project of its first call, also when that call failed (AC3)", async () => {
  const { root, base, log } = home(), cwd = repo(root, NEW), context = { cwd, env: { HOME: root, AMEM_HOME: base } } as never;
  const store = new MemoryStore({ memoryDir: base, deferPromotions: true });
  for (const project of [OLD, NEW]) store.note({ op: "note", project, scope: "project", tier: "long", kind: "decision", peer: "person", source: "person", about: [], title: `Lesson of ${project}`, text: `A synthetic lesson of ${project}.` });
  store.close();
  const options = mcpSessionOptions({ version: "0.0.0", skills: false, preload: async () => undefined });
  try {
    const search = async () => (options.tools.amem_search as (args: object, context: never) => unknown)({ query: "lesson" }, context);
    await broken(log, async () => { expect(failureText(await search().then(() => undefined, (failure: unknown) => failure))).toMatch(REFUSED); });
    expect(memoryGitSync(["remote", "set-url", "origin", `https://${OLD}.git`], { cwd }).status).toBe(0);
    const shown = JSON.stringify(await search());
    expect(shown).toContain(`Lesson of ${NEW}`); expect(shown).not.toContain(`Lesson of ${OLD}`);
  } finally { await options.close!(); }
});

test("a watch keeps a failed read that eviction survives, also a directory in place of the log, and only for its home (AC3)", async () => {
  const { base, log } = home(), timing = { ageMs: 1, graceMs: 1 } as never, steady = aliasWatch(base), other = aliasWatch(join(base, "..", "other"));
  expect(holdScope(base, NEW, timing)).not.toBeNull(); steady();
  await broken(log, () => { expect(holdScope(base, NEW, timing)).toBeNull(); });
  expect(steady).toThrow("(EISDIR)"); other(); aliasWatch(base)();
  // A link is no failed read. Eviction keeps every Record there for another reason.
  const linked = aliasWatch(base); symlinkSync("missing", log);
  expect(holdScope(base, NEW, timing)).toBeNull(); linked();
});
