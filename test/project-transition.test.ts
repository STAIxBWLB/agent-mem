import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hookFixture } from "./fakes/hooks-fixture.ts";
import { homeSnapshot } from "./home-snapshot.ts";
import { recordContextData } from "../src/hook-record.ts";
import { runHook } from "../src/hooks.ts";
import { runCli } from "../src/cli.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { migrate } from "../src/memory/migrate.ts";
import { migrateShards } from "../src/memory/shard-migration.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { indexFileName } from "../src/memory/index-file.ts";
import { observeRoot, projectTransition, readRootBindings, rootHash, rootsLogPath, ROOTS_FILE } from "../src/memory/roots.ts";

// #581: a working root that resolves to a different project key gets a notice, never a stop.
const clean: (() => void)[] = [];
const oldHome = process.env.HOME, oldAmem = process.env.AMEM_HOME;
afterEach(() => {
  process.env.HOME = oldHome;
  if (oldAmem === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = oldAmem;
  for (const close of clean.splice(0)) close();
});

function fixture() {
  const f = hookFixture(); clean.push(f.close);
  process.env.HOME = f.env.HOME; process.env.AMEM_HOME = f.base;
  const git = (...args: string[]) => { const r = Bun.spawnSync(["git", "-C", f.cwd, ...args], { env: f.env, stdout: "pipe", stderr: "pipe" }); if (r.exitCode !== 0) throw new Error("git failed"); };
  const options = { cwd: f.cwd, base: f.base };
  const start = async () => runHook("SessionStart", { source: "startup" }, options, { deadlineMs: 3000 });
  const brief = async () => recordContextData((await start()).output?.hookSpecificOutput.additionalContext ?? "") ?? "";
  const cli = (...args: string[]) => runCli(args, { cwd: f.cwd, env: {}, stdinTTY: true });
  const note = (project: string, text: string) => {
    const store = new MemoryStore({ memoryDir: f.base, deferPromotions: true });
    try { return store.note({ op: "note", project, scope: "project", tier: "long", kind: "contract", text, peer: "person", source: "person", about: [] }); } finally { store.close(); }
  };
  return { ...f, git, start, brief, cli, note };
}
const status = async (f: ReturnType<typeof fixture>) => JSON.parse(await f.cli("status", "--json")).projectTransition ?? null;

test("AC1: after a remote is added, the brief and amem status name both keys and print a runnable alias command", async () => {
  const f = fixture();
  const before = f.project;
  f.note(before, "old-key contract kept under the pre-remote key");
  await f.start();                                                       // first sight records the pre-remote key
  expect(readRootBindings(f.base).get(rootHash(f.cwd))?.key).toBe(before);
  f.git("remote", "add", "origin", "https://github.com/Fixture/Moved.git");
  const after = memoryProjectKey(f.cwd);
  expect(after).toBe("github.com/fixture/moved");
  const text = await f.brief();
  expect(text).toContain(`amem: project key changed for this directory: was ${before}, now ${after}. Join: amem alias add ${before} ${after}  Keep apart: amem project keep-separate`);
  const t = await status(f);
  expect(t).toEqual({ previousKey: before, key: after, previousCuratedNotes: 1, aliasCommand: `amem alias add ${before} ${after}`, keepCommand: "amem project keep-separate" });
  expect(await f.cli("status")).toContain(`amem alias add ${before} ${after}`);
  const doctor = JSON.parse(await f.cli("doctor", "--json"));
  expect(doctor.sections.transition).toMatchObject({ status: "attention", previousKey: before, key: after });
  // The notice persists until settled: a second SessionStart still names the old key and writes no new line.
  const lines = readFileSync(rootsLogPath(f.base), "utf8").split("\n").filter(Boolean).length;
  expect(await f.brief()).toContain(`was ${before}`);
  expect(readFileSync(rootsLogPath(f.base), "utf8").split("\n").filter(Boolean).length).toBe(lines);
});

test("AC2: running the printed alias command ends the notice and the old notes read under the new key", async () => {
  const f = fixture();
  const before = f.project, id = f.note(before, "old-key contract readable after the join");
  await f.start();
  f.git("remote", "add", "origin", "https://github.com/fixture/joined.git");
  const t = await status(f);
  const [, ...args] = (t.aliasCommand as string).split(" ");             // "amem alias add <old> <new>"
  await f.cli(...args);
  expect(await status(f)).toBeNull();
  expect(await f.brief()).not.toContain("project key changed");
  expect(await f.cli("show", id)).toContain("old-key contract readable after the join");
});

test("AC2: an alias-settled transition re-binds, so a later change names the middle key", async () => {
  const f = fixture();
  const first = f.project;
  await f.start();
  f.git("remote", "add", "origin", "https://github.com/fixture/middle.git");
  const middle = memoryProjectKey(f.cwd);
  await f.cli("alias", "add", first, middle);
  await f.start();                                                       // re-bind to the middle key
  expect(readRootBindings(f.base).get(rootHash(f.cwd))?.key).toBe(middle);
  f.git("remote", "set-url", "origin", "https://github.com/fixture/newest.git");
  const t = await status(f);
  expect(t).toMatchObject({ previousKey: middle, key: "github.com/fixture/newest" });
});

test("AC3: keep-separate previews, then ends the notice without joining", async () => {
  const f = fixture();
  const before = f.project;
  await f.start();
  f.git("remote", "add", "origin", "https://github.com/fixture/apart.git");
  const aliases = join(f.base, "aliases.jsonl"), size = () => existsSync(rootsLogPath(f.base)) ? readFileSync(rootsLogPath(f.base), "utf8").length : 0;
  const was = size();
  const preview = await f.cli("project", "keep-separate");
  expect(preview).toContain("amem project keep-separate --confirm");
  expect(size()).toBe(was);                                              // preview writes nothing
  expect(JSON.parse(await f.cli("project", "keep-separate", "--confirm", "--json")).kept).toMatchObject({ previousKey: before, key: "github.com/fixture/apart" });
  expect(await status(f)).toBeNull();
  expect(await f.brief()).not.toContain("project key changed");
  expect(existsSync(aliases)).toBe(false);                               // nothing joined
  await expect(f.cli("project", "keep-separate")).rejects.toMatchObject({ exitCode: 2 });
});

test("AC4: capture goes to the new key and SessionStart never fails on the transition or an unreadable roots.jsonl", async () => {
  const f = fixture();
  await f.start();
  f.git("remote", "add", "origin", "https://github.com/fixture/capture.git");
  const after = memoryProjectKey(f.cwd);
  for (const damage of ["transition", "malformed", "unreadable"]) {
    if (damage === "malformed") writeFileSync(rootsLogPath(f.base), "not json\n{\"schema\":1}\n", { flag: "a" });
    if (damage === "unreadable") chmodSync(rootsLogPath(f.base), 0o000);
    const result = await runHook("SessionStart", { source: "startup", prompt: `capture ${damage}` }, { cwd: f.cwd, base: f.base }, { deadlineMs: 3000 });
    expect(result.skipped).toBe(false);
  }
  chmodSync(rootsLogPath(f.base), 0o600);
  const run = f.run("SessionStart", { source: "startup" });
  expect(run.exitCode).toBe(0);
  await runHook("UserPromptSubmit", { prompt: "after the key changed" }, { cwd: f.cwd, base: f.base }, { deadlineMs: 3000 });
  const capture = new CaptureStore({ home: f.root, project: after });
  try { expect(capture.rows({ project: after }).length).toBeGreaterThan(0); } finally { capture.close(); }
  expect(observeRoot(join(f.root, "no-such-home", "x"), f.cwd, after)).toBe("failed");
});

test("AC5: roots.jsonl holds no path text, and neither sync nor project export carries it", async () => {
  const f = fixture();
  await f.start();
  const text = readFileSync(rootsLogPath(f.base), "utf8");
  expect(text).not.toContain(f.root);
  for (const line of text.split("\n").filter(Boolean)) {
    const parsed = JSON.parse(line);
    expect(Object.keys(parsed).sort()).toEqual(["at", "key", "op", "root", "schema", ...(parsed.machine ? ["machine"] : [])].sort());
    expect(parsed.root).toMatch(/^[0-9a-f]{64}$/);
  }
  await runHook("UserPromptSubmit", { prompt: "make a capture shard" }, { cwd: f.cwd, base: f.base }, { deadlineMs: 3000 });
  const out = join(f.root, "export.json");
  await f.cli("project", "export", f.project, "--to", out);
  expect(readFileSync(out, "utf8")).not.toContain(ROOTS_FILE);
  expect(readFileSync(out, "utf8")).not.toContain(rootHash(f.cwd));
  const syncSources = readFileSync(join(import.meta.dir, "../src/memory/sync-binding.ts"), "utf8") + readFileSync(join(import.meta.dir, "../src/memory/sync-placement-capture.ts"), "utf8");
  expect(syncSources).not.toContain("roots.jsonl");
  expect(projectTransition(f.base, f.cwd, f.project)).toBeUndefined();
});

test("an inherited GIT_DIR never yields a false transition, and keep-separate records the isolation key the hook resolves", async () => {
  const f = fixture(), other = hookFixture("https://github.com/fixture/elsewhere.git"); clean.push(other.close);
  await f.start();
  const saved = process.env.GIT_DIR;
  process.env.GIT_DIR = join(other.cwd, ".git");
  try {
    expect(await status(f)).toBeNull();
    expect(JSON.parse(await f.cli("doctor", "--json")).sections.transition).toBeUndefined();
    f.git("--git-dir", join(f.cwd, ".git"), "remote", "add", "origin", "https://github.com/fixture/isolated.git");
    expect(await status(f)).toMatchObject({ previousKey: f.project, key: "github.com/fixture/isolated" });
    await f.cli("project", "keep-separate", "--confirm");
    expect(readRootBindings(f.base).get(rootHash(f.cwd))).toMatchObject({ op: "keep", key: "github.com/fixture/isolated" });
  } finally { if (saved === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved; }
  expect(await f.brief()).not.toContain("project key changed");
});

// #1039: the previous key's note count is read without creating, removing, resizing or replacing any file in the memory home,
// counted as the catalog counts it, or omitted (null). The SessionStart brief reads no log, index or gate for one, so it shows the
// transition with no count in every home. Each read gets its own fresh fixture and snapshot.
describe("#1039: status and doctor count the previous key's notes without changing the memory home, and the brief shows no count", () => {
  const snap = (dir: string) => homeSnapshot(dir);
  type Shape = "dbOnly" | "quiet" | "shortShm" | "liveWriter";
  // The SessionStart hook writes its own capture, metrics and cache files by design; every other file, the index included, stays.
  const hookOwned = /^(hook-project|hook-spool)\/|^(metrics\.jsonl|record-variants\.jsonl|reader-admission\.db|roots\.jsonl)$/;
  const view = (all: ReturnType<typeof snap>) => Object.fromEntries(Object.entries(all).filter(([k]) => !hookOwned.test(k)));
  async function transitioned(shape: Shape) {
    const f = fixture();
    const before = f.project;
    f.note(before, "#1039 curated note under the previous key");
    await f.start();
    f.git("remote", "add", "origin", "https://github.com/fixture/moved-1039.git");
    const after = memoryProjectKey(f.cwd), file = join(f.base, indexFileName(false));
    if (shape === "dbOnly") for (const s of ["-wal", "-shm"]) rmSync(file + s, { force: true });
    if (shape === "shortShm") { rmSync(file + "-shm", { force: true }); writeFileSync(file + "-shm", "\0"); }
    if (shape === "liveWriter") {                     // a store stays attached, quiescent, with a second curated note in its WAL
      const writer = new MemoryStore({ memoryDir: f.base, deferPromotions: true }); clean.push(() => writer.close());
      writer.note({ op: "note", project: before, scope: "project", tier: "long", kind: "contract", text: "#1039 second note, still in the WAL", peer: "person", source: "person", about: [] });
      expect(statSync(file + "-wal").size).toBeGreaterThan(0);
    }
    // Checkpointed shapes count the one committed note; with frames pending the count is omitted, never stale.
    return { f, before, after, count: shape === "liveWriter" ? null : 1 };
  }
  const marked = (f: ReturnType<typeof fixture>) => ({ cwd: f.cwd, env: { AMEM_HOME: f.base, HOME: f.env.HOME, CLAUDECODE: "1" }, stdinTTY: false, stdoutTTY: false });
  type T = Awaited<ReturnType<typeof transitioned>>;
  const jsonCheck = (t: T, out: string) => expect(JSON.parse(out).projectTransition).toMatchObject({ previousKey: t.before, key: t.after, previousCuratedNotes: t.count });
  const textCheck = (t: T, out: string) => { expect(out).toContain(`amem alias add ${t.before} ${t.after}`); };
  const reads: Record<string, { run: (f: T["f"]) => Promise<string>; check: (t: T, out: string) => void }> = {
    "person status": { run: f => f.cli("status"), check: textCheck },
    "person status --json": { run: f => f.cli("status", "--json"), check: jsonCheck },
    "marked status": { run: f => runCli(["status"], marked(f)), check: textCheck },
    "marked status --json": { run: f => runCli(["status", "--json"], marked(f)), check: jsonCheck },
    "withheld marked status": { run: f => runCli(["status"], marked(f)).then(() => "", e => String(e)), check: (_, out) => expect(out).toContain("policy_withheld") },
    "withheld marked status --json": { run: f => runCli(["status", "--json"], marked(f)).then(() => "", e => String(e)), check: (_, out) => expect(out).toContain("policy_withheld") },
    "SessionStart brief": { run: f => f.brief(), check: (t, out) => { expect(out).toContain(`was ${t.before}, now ${t.after}.`); expect(out).not.toContain("curated notes"); } },
    "doctor --json": { run: f => f.cli("doctor", "--json"), check: (t, out) => expect(JSON.parse(out).sections.transition).toMatchObject({ previousKey: t.before, key: t.after }) },
  };
  for (const shape of ["dbOnly", "quiet", "shortShm", "liveWriter"] as const) {
    for (const [name, read] of Object.entries(reads)) {
      test(`${shape}: ${name}`, async () => {
        const t = await transitioned(shape);
        if (name.startsWith("withheld")) {
          writeFileSync(join(t.f.base, "amem.config.json"), JSON.stringify({ piiPatterns: [t.before] }));
          // The unmarked control on the same home reaches the transition, so the marked read reaches it too before withholding.
          jsonCheck(t, await t.f.cli("status", "--json"));
          const again = await transitioned(shape);                         // a fresh home for the measured read
          writeFileSync(join(again.f.base, "amem.config.json"), JSON.stringify({ piiPatterns: [again.before] }));
          const was = snap(again.f.base);
          read.check(again, await read.run(again.f));
          expect(snap(again.f.base)).toEqual(was);
          return;
        }
        const was = snap(t.f.base);
        const out = await read.run(t.f);
        const seen = (all: ReturnType<typeof snap>) => name === "SessionStart brief" ? view(all) : all;
        expect(seen(snap(t.f.base))).toEqual(seen(was));
        read.check(t, out);
      });
    }
  }
  test("a split home omits the count instead of reading a shard, and leaves the home as it was", async () => {
    const t = await transitioned("quiet");
    await migrateShards({ memoryDir: t.f.base, mode: "apply", authorizedPerson: true, tty: true });
    expect(existsSync(join(t.f.base, "shards.json"))).toBe(true);
    const was = snap(t.f.base);
    expect(JSON.parse(await t.f.cli("status", "--json")).projectTransition.previousCuratedNotes).toBeNull();
    const text = await t.f.brief();
    expect(text).toContain(`was ${t.before}, now ${t.after}.`);
    expect(text).not.toContain("curated notes");
    expect(view(snap(t.f.base))).toEqual(view(was));
  });
  test("the brief shows the transition without the count on a home where status still reports one", async () => {
    const t = await transitioned("quiet");
    expect(JSON.parse(await t.f.cli("status", "--json")).projectTransition.previousCuratedNotes).toBe(1);
    const text = await t.f.brief();
    expect(text).toContain(`was ${t.before}, now ${t.after}.`);
    expect(text).not.toContain("curated notes");
  });
  test("an index behind its log omits the count instead of showing the older number", async () => {
    const t = await transitioned("dbOnly"), file = join(t.f.base, indexFileName(false)), kept = join(t.f.root, "behind-1039.db");
    copyFileSync(file, kept);
    t.f.note(t.before, "#1039 a second note the kept index has not seen");
    copyFileSync(kept, file); for (const s of ["-wal", "-shm"]) rmSync(file + s, { force: true });
    const was = snap(t.f.base);
    expect(JSON.parse(await t.f.cli("status", "--json")).projectTransition.previousCuratedNotes).toBeNull();
    expect(snap(t.f.base)).toEqual(was);
  });
  test("a generation home omits the count instead of reading the retained home index", async () => {
    const f = fixture(), before = f.project;
    f.note(before, "#1039 note before the migration");
    await migrate({ memoryDir: f.base, generation: "d".repeat(32), mode: "apply", authorizedPerson: true, tty: true });
    f.note(before, "#1039 note only the generation holds");
    await f.start();
    f.git("remote", "add", "origin", "https://github.com/fixture/generation-1039.git");
    const was = snap(f.base);
    expect(JSON.parse(await f.cli("status", "--json")).projectTransition.previousCuratedNotes).toBeNull();
    expect(snap(f.base)).toEqual(was);
  });
  // The unlistable folder records no path in the index, so an empty listing of it would still prove the count: only the changed branch omits it.
  test("an unlistable log directory the index records nothing for omits the count instead of reading it as empty", async () => {
    const t = await transitioned("dbOnly"), local = join(t.f.base, "local");
    if (!existsSync(local)) mkdirSync(local);
    const was = snap(t.f.base);
    chmodSync(local, 0o000);
    try { expect(JSON.parse(await t.f.cli("status", "--json")).projectTransition.previousCuratedNotes).toBeNull(); } finally { chmodSync(local, 0o700); }
    expect(snap(t.f.base)).toEqual(was);
  });
  test("a -journal, an empty index or a non-regular -wal omits the count and leaves every file as it was", async () => {
    for (const damage of ["journal", "empty", "walDir"] as const) {
      const t = await transitioned("dbOnly"), file = join(t.f.base, indexFileName(false));
      if (damage === "journal") writeFileSync(file + "-journal", "");
      if (damage === "empty") { rmSync(file); writeFileSync(file, ""); }
      if (damage === "walDir") mkdirSync(file + "-wal");
      const was = snap(t.f.base);
      expect(JSON.parse(await t.f.cli("status", "--json")).projectTransition.previousCuratedNotes).toBeNull();
      expect(snap(t.f.base)).toEqual(was);
    }
  });
});

// #1048: this refusal is the command's own outcome, not a read, so a marked session gets the person's message and exit code.
test("#1048: a marked keep-separate with no transition refuses exactly as the person does, exit code included", async () => {
  const f = fixture();
  const attempt = async (env: Record<string, string | undefined>) => {
    try { await runCli(["project", "keep-separate"], { cwd: f.cwd, env, stdinTTY: false, stdoutTTY: false }); } catch (error) { return error as Error & { exitCode?: number }; }
    throw new Error("expected the no-transition refusal");
  };
  const person = await attempt({ HOME: f.env.HOME, AMEM_HOME: f.base });
  const agent = await attempt({ HOME: f.env.HOME, AMEM_HOME: f.base, CLAUDECODE: "1" });
  expect(person.message).toContain("no project key transition for this directory: nothing to keep apart.");
  expect(person.exitCode).toBe(2);
  expect(agent.exitCode).toBe(2);
  expect(agent.message).toBe(person.message);
});

// #1048: the previous key a transition puts in the doctor's report is inside the screened payload, so an allowed marked read
// keeps it in both presentations and a matched policy withholds each whole.
test("#1048: a transition's previous key reads in an allowed marked doctor's text and JSON, and a matched policy withholds both", async () => {
  const f = fixture(), before = f.project;
  f.note(before, "#1048 curated note under the previous key");
  await f.start();                                                       // the first sight records the pre-remote key
  f.git("remote", "add", "origin", "https://github.com/fixture/moved-1048.git");
  const marked = { cwd: f.cwd, env: { AMEM_HOME: f.base, HOME: f.env.HOME, CLAUDECODE: "1" }, stdinTTY: false, stdoutTTY: false };
  const text = await f.cli("doctor"), json = await f.cli("doctor", "--json");
  expect(text).toContain(`was ${before}`);                               // the section line and the Attention finding both name it
  expect(json).toContain(`"previousKey": "${before}"`);
  expect(await runCli(["doctor"], marked)).toBe(text);
  expect(await runCli(["doctor", "--json"], marked)).toContain(`"previousKey": "${before}"`);
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: [before] }));
  for (const args of [["doctor"], ["doctor", "--json"]]) {
    const withheld = await runCli(args, marked).then(() => "", (error: unknown) => String(error));
    expect(withheld).toContain("policy_withheld"); expect(withheld).not.toContain(before);
  }
  expect(await f.cli("doctor")).toContain(`was ${before}`);              // the policy screens a marked read only
});

test("#1048: a transition omits the previous count until refresh removes the expired note", async () => {
  const f = fixture(), before = f.project, at = Date.now() - 30 * 24 * 3600_000;
  const store = new MemoryStore({ memoryDir: f.base, deferPromotions: true, now: () => at });
  try {
    store.note({ op: "note", project: before, scope: "project", tier: "short", kind: "contract", text: "#1048 expired before the transition", peer: "person", source: "person", about: [] });
  } finally { store.close(); }
  await f.start();
  f.git("remote", "add", "origin", "https://github.com/fixture/expired-1048.git");
  const snapshot = homeSnapshot(f.base, { hash: true });
  expect(await status(f)).toMatchObject({ previousKey: before, previousCuratedNotes: null });
  expect(await f.cli("status")).toContain(`resolved to ${before} before and to`);
  expect(JSON.parse(await f.cli("doctor", "--json")).sections.transition).toMatchObject({ previousKey: before, previousCuratedNotes: null });
  expect(homeSnapshot(f.base, { hash: true })).toEqual(snapshot);
  const refreshed = new MemoryStore({ memoryDir: f.base, deferPromotions: true });
  try { refreshed.refresh(); } finally { refreshed.close(); }
  expect(await status(f)).toMatchObject({ previousKey: before, previousCuratedNotes: 0 });
});
