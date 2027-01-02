import { afterEach, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { runHook } from "../src/hooks.ts";
import { failureText } from "../src/mcp-session.ts";
import { aliasLogPath, aliasedKeys, appendAlias, appendUnalias, effectiveAliases, listAliases, resolveAlias } from "../src/memory/aliases.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { memoryGitSync } from "../src/memory/platform.ts";
import { compareProjectKeys } from "../src/memory/project-compare.ts";
import { readProjectCurrentViews } from "../src/memory/read-curated-entries.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { MemoryStore, openShardStore } from "../src/memory/store.ts";

// #1314: only a missing aliases.jsonl means "no renamed projects". One that is there but cannot be read is refused.
const OLD = "github.com/synthetic/old-lab", NEW = "github.com/synthetic/new-lab";
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
function home() {
  const root = mkdtempSync(join(tmpdir(), "amem-alias-read-")), base = join(root, "memory"), previous = process.env.AMEM_HOME;
  mkdirSync(base); process.env.AMEM_HOME = base;
  cleanup.push(() => { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; rmSync(root, { recursive: true, force: true }); });
  return { root, base, log: aliasLogPath(base) };
}
const REFUSED = /aliases\.jsonl in the memory home cannot be read \(E[A-Z]+\).*then retry\.$/;
/** Puts a directory in place of the log while `work` runs. */
async function broken(log: string, work: () => unknown) {
  renameSync(log, `${log}.kept`); mkdirSync(log);
  try { await work(); } finally { rmSync(log, { recursive: true }); renameSync(`${log}.kept`, log); }
}

test("a missing alias log means no aliases, and a malformed line is still skipped (AC1, AC4)", () => {
  const { base, log } = home();
  expect([listAliases(base), [...effectiveAliases(base)], resolveAlias(base, OLD), aliasedKeys(base, NEW)]).toEqual([[], [], OLD, []]);
  expect(listAliases(join(base, "no-such-home"))).toEqual([]);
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

test("doctor, a marked session and an MCP client name the cause, and compare cannot decide (AC3)", async () => {
  const { base, log } = home();
  appendAlias(base, { alias: OLD, key: NEW, actor: "person", machine: "m1" });
  await broken(log, async () => {
    for (const env of [{}, { CLAUDECODE: "1" }]) for (const argv of [["doctor"], ["search", "lesson"], ["alias", "list"]]) {
      await expect(runCli(argv, { env })).rejects.toThrow(REFUSED);
    }
    try { listAliases(base); } catch (error) { expect(failureText(error)).toMatch(REFUSED); }
    const compared = compareProjectKeys(base, OLD, NEW);
    expect(JSON.stringify(compared)).toContain("alias log");
  });
});

test("a hook never fails over it, and the event is captured once the log can be read again (AC3)", async () => {
  const { root, base, log } = home(), cwd = join(root, "repo");
  mkdirSync(cwd);
  for (const args of [["init", "-q"], ["remote", "add", "origin", `https://${OLD}.git`]]) expect(memoryGitSync(args, { cwd }).status).toBe(0);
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
