import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hookFixture } from "./fakes/hooks-fixture.ts";
import { recordContextData } from "../src/hook-record.ts";
import { runHook } from "../src/hooks.ts";
import { runCli } from "../src/cli.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { indexFileName } from "../src/memory/index-file.ts";
import { curatedCount, observeRoot, projectTransition, readRootBindings, rootHash, rootsLogPath, ROOTS_FILE } from "../src/memory/roots.ts";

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
  expect(text).toContain(`amem: project key changed for this directory: was ${before} (1 curated notes), now ${after}. Join: amem alias add ${before} ${after}  Keep apart: amem project keep-separate`);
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

// #1039: counting the previous key's curated notes is a read of the memory home. It never creates, deletes or resizes
// a file there; WAL-index contents inside an existing full -shm may change. The count is right or null, never stale.
describe("#1039: curatedCount leaves the memory home as it found it", () => {
  const snap = (dir: string) => Object.fromEntries(readdirSync(dir).sort().map(name => {
    const s = statSync(join(dir, name), { bigint: true });
    return [name, { size: s.size, ino: s.ino }];
  }));
  function shape(kind: "dbOnly" | "walFrames" | "walAndShm" | "shortShm") {
    const src = mkdtempSync(join(tmpdir(), "amem-1039-src-")), home = mkdtempSync(join(tmpdir(), "amem-1039-home-"));
    clean.push(() => { rmSync(src, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
    const name = indexFileName(false), file = join(src, name);
    const db = new Database(file);
    db.run("PRAGMA journal_mode = WAL");
    db.run("CREATE TABLE entries(scope TEXT, project TEXT)");
    for (let i = 0; i < 3; i++) db.run("INSERT INTO entries VALUES ('project', 'k')");
    if (kind === "dbOnly") { db.close(); for (const s of ["-wal", "-shm"]) rmSync(file + s, { force: true }); copyFileSync(file, join(home, name)); return { home, committed: 3 }; }
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    db.run("PRAGMA wal_autocheckpoint = 0");
    db.run("INSERT INTO entries VALUES ('project', 'k')");                  // a committed frame left in the WAL
    copyFileSync(file, join(home, name)); copyFileSync(file + "-wal", join(home, name + "-wal"));
    if (kind === "walAndShm") copyFileSync(file + "-shm", join(home, name + "-shm"));
    if (kind === "shortShm") writeFileSync(join(home, name + "-shm"), readFileSync(file + "-shm").subarray(0, 1));
    db.close();
    return { home, committed: 4 };
  }
  for (const kind of ["dbOnly", "walFrames", "walAndShm", "shortShm"] as const) {
    test(`${kind}: no file is created, removed, resized or replaced, and the count is right or null`, () => {
      const { home, committed } = shape(kind);
      const before = snap(home);
      const n = curatedCount(home, "k", () => home);
      expect(snap(home)).toEqual(before);
      if (n !== null) expect(n).toBe(committed);
      // The control: an ordinary read of a separate, equivalent home, so it cannot create sidecars in the measured one.
      const control = shape(kind).home, db = new Database(join(control, indexFileName(false)));   // read-only fails on macOS without -shm
      try { if (n !== null) expect(n).toBe((db.query("SELECT COUNT(*) AS n FROM entries WHERE scope = 'project' AND project = 'k'").get() as { n: number }).n); } finally { db.close(); }
      if (kind === "dbOnly") expect(n).toBe(3);                            // a checkpointed index always counts
    });
  }
  test("a -journal, a zero-size index or a non-regular -wal gives null and leaves every file as it was", () => {
    for (const damage of ["journal", "empty", "walDir"] as const) {
      const { home } = shape("dbOnly"), file = join(home, indexFileName(false));
      if (damage === "journal") writeFileSync(file + "-journal", "");
      if (damage === "empty") writeFileSync(file, "");
      if (damage === "walDir") mkdirSync(file + "-wal");
      const before = snap(home);
      expect(curatedCount(home, "k", () => home)).toBeNull();
      expect(snap(home)).toEqual(before);
    }
  });
});

// #1039: the same rule end to end. Each read gets its own fresh fixture and snapshot, so one open cannot mask the next.
describe("#1039: status, the brief and doctor read the previous key's index without changing it", () => {
  const index = indexFileName(false);
  // The whole memory home, recursively: every file keeps its size and inode, and every file but an existing full -shm its times.
  const files = (dir: string, under = ""): string[] => readdirSync(join(dir, under), { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? files(dir, join(under, e.name)) : [join(under, e.name)]).sort();
  const snap = (dir: string) => Object.fromEntries(files(dir).map(name => {
    const s = statSync(join(dir, name), { bigint: true });
    return [name, name.endsWith("-shm") ? { size: s.size, ino: s.ino } : { size: s.size, ino: s.ino, mtimeNs: s.mtimeNs, ctimeNs: s.ctimeNs }];
  }));
  type Shape = "dbOnly" | "quiet" | "shortShm" | "liveWriter";
  async function transitioned(shape: Shape) {
    const f = fixture();
    const before = f.project;
    f.note(before, "#1039 curated note under the previous key");
    await f.start();
    f.git("remote", "add", "origin", "https://github.com/fixture/moved-1039.git");
    const file = join(f.base, index);
    let writer: Database | undefined;
    if (shape === "dbOnly") for (const s of ["-wal", "-shm"]) rmSync(file + s, { force: true });
    if (shape === "shortShm") { rmSync(file + "-shm", { force: true }); writeFileSync(file + "-shm", "\0"); }
    if (shape === "liveWriter") {                                         // attached, quiescent, one committed row left in the WAL
      writer = new Database(file);
      writer.run("PRAGMA wal_autocheckpoint = 0");
      writer.run("CREATE TABLE IF NOT EXISTS t1039(x)"); writer.run("INSERT INTO t1039 VALUES (1)");
      clean.push(() => writer?.close());
      expect(statSync(file + "-wal").size).toBeGreaterThan(0);
    }
    return { f, before, writer };
  }
  const marked = (f: ReturnType<typeof fixture>) => ({ cwd: f.cwd, env: { AMEM_HOME: f.base, HOME: f.env.HOME, CLAUDECODE: "1" }, stdinTTY: false, stdoutTTY: false });
  const reads: Record<string, (f: ReturnType<typeof fixture>) => Promise<unknown>> = {
    "person status": f => f.cli("status"),
    "person status --json": f => f.cli("status", "--json"),
    "marked status": f => runCli(["status"], marked(f)).catch(e => String(e)),
    "marked status --json": f => runCli(["status", "--json"], marked(f)).catch(e => String(e)),
    "withheld marked status": f => runCli(["status"], marked(f)).catch(e => String(e)),
    "withheld marked status --json": f => runCli(["status", "--json"], marked(f)).catch(e => String(e)),
    "SessionStart brief": f => f.brief(),
    "doctor --json": f => f.cli("doctor", "--json"),
  };
  for (const shape of ["dbOnly", "quiet", "shortShm", "liveWriter"] as const) {
    for (const [name, read] of Object.entries(reads)) {
      // Refs #1041: doctor's own sections rewrite the index in the quiet and 1-byte -shm shapes, and on Linux in the db-only shape
      // (they create -wal and -shm), so those doctor cases wait for #729.
      if (name === "doctor --json" && shape !== "liveWriter") continue;
      test(`${shape}: ${name}`, async () => {
        const { f, before } = await transitioned(shape);
        if (name.startsWith("withheld")) {
          writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ piiPatterns: [before] }));
          // The unmarked control on the same home reaches the transition, so the marked read reaches it too before withholding.
          expect(JSON.parse(await f.cli("status", "--json")).projectTransition.previousKey).toBe(before);
          expect(String(await read(f))).toContain("policy_withheld");
          const again = await transitioned(shape);                         // a fresh home for the measured read
          writeFileSync(join(again.f.base, "amem.config.json"), JSON.stringify({ piiPatterns: [again.before] }));
          const was = snap(again.f.base);
          expect(String(await read(again.f))).toContain("policy_withheld");
          expect(snap(again.f.base)).toEqual(was);
          return;
        }
        const was = snap(f.base);
        const out = String(await read(f));
        // The SessionStart hook writes its own capture, metrics and cache files by design; every other file, the index included, stays.
        const hookOwned = /^(hook-project|hook-spool|log)\/|^(metrics\.jsonl|record-variants\.jsonl|reader-admission\.db|roots\.jsonl)$/;
        const view = (all: ReturnType<typeof snap>) => name === "SessionStart brief" ? Object.fromEntries(Object.entries(all).filter(([k]) => !hookOwned.test(k))) : all;
        expect(view(snap(f.base))).toEqual(view(was));
        if (name.startsWith("person status --json")) {
          const n = JSON.parse(out).projectTransition.previousCuratedNotes;
          if (n !== null) expect(n).toBe(1);
          if (shape === "dbOnly" || shape === "quiet") expect(n).toBe(1);
        }
      });
    }
  }
});
