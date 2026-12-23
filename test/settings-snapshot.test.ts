import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import { stageHookCapture } from "../src/hook-spool.ts";
import { CandidateStore } from "../src/memory/candidates.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { readDecayCounters } from "../src/memory/decay-review.ts";
import { hookSettings } from "../src/memory/hook-settings.ts";
import { realPath } from "../src/memory/platform.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { machineSettings, readCaptureSettings } from "../src/memory/settings-file.ts";
import { withSettingsScope } from "../src/memory/settings-scope.ts";
import { MemoryStore } from "../src/memory/store.ts";
import plugin from "../src/ui/plugin.ts";

// #1129 R3: a command a person runs takes every setting from one strict read, whatever happens to the file afterwards.
const DAY = 86_400_000, BROKEN = "{ broken", json = (value: object) => JSON.stringify(value);
const roots: string[] = [], saved = process.env.AMEM_HOME;
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); if (saved === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = saved; });

function rig() {
  const root = realPath(fs.mkdtempSync(join(tmpdir(), "amem-snapshot-"))), base = join(root, "memory"), cwd = join(root, "repo"); roots.push(root);
  for (const dir of [base, cwd]) fs.mkdirSync(dir);
  expect(Bun.spawnSync(["git", "init", "-q", cwd]).exitCode).toBe(0);
  process.env.AMEM_HOME = base;
  const project = memoryProjectKey(cwd), file = join(base, "settings.json");
  return { root, base, cwd, project, file,
    set: (text: string) => fs.writeFileSync(file, text),
    cli: (args: string[], env: Record<string, string> = {}) => runCli(args, { cwd, env, stdinTTY: false }),
    /** A tool row this many days old, and today's row. */
    tool(days: number) {
      const at = new CaptureStore({ memoryDir: base, project, now: () => Date.now() - days * DAY }); try { at.append({ project, agent: "codex", event: "PostToolUse", tool: "Read", excerpt: "old tool row" }); } finally { at.close(); }
    },
    rows() { const db = new Database(captureFile(base), { readonly: true }); try { return (db.query("SELECT excerpt FROM rows").all() as { excerpt: string }[]).map(row => row.excerpt); } finally { db.close(); } },
  };
}
const captureFile = (base: string) => join(base, (fs.readdirSync(base, { recursive: true }) as string[]).find(path => path.endsWith("capture.db"))!);

/** Replaces the file at the `at`-th read of it: `before` that read, or right after it. */
async function replacing<T>(file: string, next: string | undefined, run: () => T | Promise<T>, at = 1, before = false): Promise<T> {
  const real = fs.openSync, close = fs.closeSync; let count = 0, target: number | undefined;
  const put = () => next === undefined ? fs.rmSync(file, { force: true }) : fs.writeFileSync(file, next);
  fs.openSync = ((path: fs.PathLike, ...rest: [fs.OpenMode]) => {
    const hit = path === file && ++count === at;
    if (hit && before) put();
    try { const fd = real(path, ...rest); if (hit && !before) target = fd; return fd; }
    catch (error) { if (hit && !before) put(); throw error; }
  }) as typeof fs.openSync;
  fs.closeSync = (fd => { close(fd); if (fd === target) { target = undefined; put(); } }) as typeof fs.closeSync;
  syncBuiltinESMExports();
  try { return await run(); } finally { fs.openSync = real; fs.closeSync = close; syncBuiltinESMExports(); }
}
const WIDE = json({ "capture.tool_retention_days": 40 }), NARROW = json({ "capture.tool_retention_days": 7 });

for (const marked of [false, true]) test(`gc --confirm keeps its first read when the tool window shrinks midway${marked ? " (agent-marked preflight)" : ""}`, async () => {
  const f = rig(); f.set(WIDE); f.tool(30);
  await replacing(f.file, NARROW, () => f.cli(["gc", "--confirm"], marked ? { CLAUDECODE: "1" } : {}));
  expect(fs.readFileSync(f.file, "utf8")).toBe(NARROW);
  expect(f.rows()).toContain("old tool row");
  await f.cli(["gc", "--confirm"]); // the next command takes the new window
  expect(f.rows()).not.toContain("old tool row");
}, 60_000);

test("console gc: the confirmed plan is what is evicted, and a changed plan is refused", async () => {
  const f = rig(); f.set(WIDE); f.tool(30); const console = await plugin.open({ home: f.base, log: () => {} });
  try {
    const preview = async () => await console.action({ action: "gc" }) as { fingerprint: string };
    const first = await preview();
    await replacing(f.file, NARROW, () => console.action({ action: "gc", confirmed: true, fingerprint: first.fingerprint }));
    expect(f.rows()).toContain("old tool row");
    // The next request is a new snapshot: the old confirmation no longer matches its plan.
    expect(await console.action({ action: "gc", confirmed: true, fingerprint: first.fingerprint })).toMatchObject({ ok: false, needsConfirm: true });
    expect(f.rows()).toContain("old tool row");
    expect(await console.action({ action: "gc", confirmed: true, fingerprint: (await preview()).fingerprint })).toMatchObject({ ok: true });
    expect(f.rows()).not.toContain("old tool row");
  } finally { await console.close(); }
}, 60_000);

test("a console started inside a command still takes a new snapshot for each request", async () => {
  const f = rig(); f.set(WIDE); f.tool(30);
  await withSettingsScope(async () => {
    machineSettings(f.base);
    const console = await plugin.open({ home: f.base, log: () => {} });
    try {
      expect(json(await console.action({ action: "gc" }))).toContain("nothing to evict");
      f.set(NARROW);
      expect(await console.action({ action: "gc" })).toMatchObject({ preview: [`${f.project}: 1 expired`] });
    } finally { await console.close(); }
  });
}, 60_000);

/** An old note with a citation recorded 60 days ago, which decay must not touch (counters are kept 90 days). */
function cited(f: ReturnType<typeof rig>) {
  const store = new MemoryStore({ memoryDir: f.base, deferPromotions: true, now: () => Date.now() - 200 * DAY });
  let id: string; try { id = store.note({ op: "note", project: f.project, scope: "project", tier: "long", kind: "decision", peer: "person", source: "person", about: ["path:b.ts"], text: "old cited note" })!; } finally { store.close(); }
  const candidates = new CandidateStore({ memoryDir: f.base, now: () => Date.now() - 60 * DAY });
  try { candidates.recordCounter({ entryId: id, project: f.project, deliveryId: "d1" }, { rendered: 1, delivered: 1, cited: 1 }, "public"); } finally { candidates.close(); }
  return () => { fs.rmSync(f.file, { force: true }); const check = new MemoryStore({ memoryDir: f.base, deferPromotions: true }); try { return check.get(id, f.project)?.tier; } finally { check.close(); } };
}
for (const forget of [false, true]) {
  const args = ["decay", "--days", "90", "--apply", "--confirm", ...(forget ? ["--forget"] : [])], name = `decay --apply${forget ? " --forget" : ""}`;
  test(`${name} refuses a settings file that is invalid from the start and keeps the cited note`, async () => {
    const f = rig(), tier = cited(f); f.set(BROKEN);
    await expect(f.cli(args)).rejects.toThrow("settings.json");
    expect(tier()).toBe("long");
  }, 60_000);
  for (const [what, next] of [["becomes invalid", BROKEN], ["lowers counters.retention_days from 90 to 30", json({ "counters.retention_days": 30 })]] as const)
    for (const [when, at, before] of [["after the first read", 1, false], ["before a second read", 2, true]] as const) test(`${name} keeps the cited note when the file ${what} ${when}`, async () => {
      const f = rig(), tier = cited(f); f.set(json({ "counters.retention_days": 90 }));
      await replacing(f.file, next, () => f.cli(args), at, before);
      expect(tier()).toBe("long");
    }, 60_000);
}
test("readDecayCounters refuses an invalid settings file; a missing candidates.db stays unknown", () => {
  const f = rig(); expect(readDecayCounters(f.base, [f.project])).toBeUndefined();
  f.set(BROKEN); expect(() => readDecayCounters(f.base, [f.project])).toThrow("settings.json");
});

test("the first outcome holds: repaired, created or removed midway", async () => {
  const f = rig(); f.tool(30); f.set(BROKEN);
  await expect(replacing(f.file, NARROW, () => f.cli(["gc", "--confirm"]))).rejects.toThrow("settings.json");
  expect(f.rows()).toContain("old tool row");
  fs.rmSync(f.file);
  await withSettingsScope(() => {
    const read = () => machineSettings(f.base)("capture.tool_retention_days", 14);
    expect(read()).toBe(14); f.set(NARROW); expect(read()).toBe(14);
  });
  await withSettingsScope(() => {
    const read = () => machineSettings(f.base)("capture.tool_retention_days", 14);
    expect(read()).toBe(7); fs.rmSync(f.file); expect(read()).toBe(7);
  });
}, 60_000);

test("inside a command the capture-path readers use its snapshot and refuse an invalid file; outside they still read it as unset", () => {
  const f = rig(), g = rig(); f.set(json({ "hook.context_bytes": 800 })); g.set(json({ "hook.context_bytes": 900 }));
  const bytes = (base: string) => hookSettings(base)("hook.context_bytes", 9999);
  expect(bytes(f.base)).toBe(800); // fills the process-wide cache
  withSettingsScope(() => {
    expect([bytes(f.base), bytes(g.base)]).toEqual([800, 900]); // one snapshot per home
    f.set(BROKEN); expect(bytes(f.base)).toBe(800);
    withSettingsScope(() => expect(bytes(f.base)).toBe(800)); // a nested command shares it
    withSettingsScope(() => { expect(() => bytes(f.base)).toThrow("settings.json"); expect(() => readCaptureSettings(f.base)).toThrow("settings.json"); }, true);
  });
  expect(bytes(f.base)).toBe(9999); expect(readCaptureSettings(f.base)).toEqual({});
});

test("config set --confirm still sees another writer's edit, and later reads see what it wrote", async () => {
  const f = rig(); f.set(json({ "search.limit": 7 }));
  const preview = JSON.parse(await f.cli(["config", "set", "search.limit", "9", "--json"])) as { fingerprint: string };
  const confirm = ["config", "set", "search.limit", "9", "--confirm", "--fingerprint", preview.fingerprint];
  await expect(replacing(f.file, json({ "search.limit": 8 }), () => f.cli(confirm))).rejects.toThrow("settings preview changed");
  expect(JSON.parse(fs.readFileSync(f.file, "utf8"))).toEqual({ "search.limit": 8 });
  const again = JSON.parse(await f.cli(["config", "set", "search.limit", "9", "--json"])) as { fingerprint: string };
  await withSettingsScope(async () => {
    expect(machineSettings(f.base)("search.limit", 0)).toBe(8);
    await f.cli(["config", "set", "search.limit", "9", "--confirm", "--fingerprint", again.fingerprint]);
    expect(machineSettings(f.base)("search.limit", 0)).toBe(9);
  });
}, 60_000);

test("project export refuses an invalid settings file before it creates the destination", async () => {
  const f = rig(), out = join(f.root, "export.json"); f.tool(1); f.set(BROKEN); const real = fs.openSync; let created = false;
  fs.openSync = ((path: fs.PathLike, ...rest: [fs.OpenMode]) => { created ||= path === out; return real(path, ...rest); }) as typeof fs.openSync; syncBuiltinESMExports();
  try { await expect(f.cli(["project", "export", f.project, "--to", out, "--include-capture"])).rejects.toThrow("settings.json"); }
  finally { fs.openSync = real; syncBuiltinESMExports(); }
  expect(created).toBeFalse(); expect(fs.existsSync(out)).toBeFalse();
}, 60_000);

test("spool replay reads once for two projects, and refuses an invalid file before it claims a record", async () => {
  const f = rig(), other = join(f.root, "other"), plan = join(f.root, "plan.json"), spool = join(f.base, "hook-spool"); fs.mkdirSync(other);
  Bun.spawnSync(["git", "init", "-q", other]);
  for (const cwd of [f.cwd, other]) {
    const project = memoryProjectKey(cwd), store = new CaptureStore({ memoryDir: f.base, project }); try { store.append({ project, agent: "codex", event: "Stop", excerpt: "seed" }); } finally { store.close(); }
    await stageHookCapture("PostToolUse", { session_id: "s", tool_name: "Read", tool_response: "replayed text ".repeat(20) }, { cwd, base: f.base });
  }
  fs.writeFileSync(plan, await f.cli(["spool", "replay", "--json"]));
  const apply = () => f.cli(["spool", "replay", "--apply", "--plan", plan, "--json"]), staged = fs.readdirSync(spool).sort();
  f.set(BROKEN); await expect(apply()).rejects.toThrow("settings.json");
  expect(fs.readdirSync(spool).sort()).toEqual(staged);
  f.set(json({ "capture.max_excerpt": 100 }));
  expect(JSON.parse(await replacing(f.file, BROKEN, apply))).toMatchObject({ applied: 2, retired: 2 });
  const lengths = (fs.readdirSync(f.base, { recursive: true }) as string[]).filter(path => path.endsWith("capture.db")).flatMap(path => {
    const db = new Database(join(f.base, path), { readonly: true }); try { return (db.query("SELECT excerpt FROM rows WHERE event = 'PostToolUse'").all() as { excerpt: string }[]).map(row => row.excerpt.length); } finally { db.close(); }
  });
  expect(lengths).toEqual([100, 100]);
}, 60_000);

test("import claude-mem and sync with a remote each read settings.json once", async () => {
  const f = rig(), source = join(f.root, "claude-mem.db"), remote = join(f.root, "remote.git"); f.set(json({ "import.claude_mem_limit": 50 }));
  const db = new Database(source, { create: true });
  db.run("CREATE TABLE observations (id INTEGER PRIMARY KEY, project TEXT, title TEXT, text TEXT, narrative TEXT, created_at_epoch INTEGER, metadata TEXT)");
  db.run("INSERT INTO observations (project, title, text, created_at_epoch, metadata) VALUES ('repo', 't', 'imported', ?, ?)", [Date.now(), json({ peer: "claude", kind: "decision" })]); db.close();
  Bun.spawnSync(["git", "init", "-q", "--bare", remote]);
  // A file replaced by a broken one after the first read would refuse any second read.
  for (const args of [["import", "claude-mem", "--db", source, "--capture-days", "5"], ["sync", "--remote", `file://${remote}`]]) {
    const good = json({ "import.claude_mem_limit": 50 }); f.set(good);
    const outcome = await replacing(f.file, BROKEN, () => f.cli(args)).catch(error => String(error.message));
    expect(outcome, args[0]).not.toContain("settings.json");
  }
}, 60_000);

test("doctor's capture section and brief measurement wait for the smaller of one second and sqlite.busy_timeout_ms", async () => {
  const f = rig(); f.tool(1);
  const real = Database.prototype.run, waits: string[] = [], brief: string[] = [];
  Database.prototype.run = function (this: Database, ...args: Parameters<typeof real>) {
    const wait = /busy_timeout = (\d+)/.exec(String(args[0]))?.[1], stack = wait ? new Error().stack ?? "" : "";
    if (wait && stack.includes("captureSection")) waits.push(wait);
    if (wait && stack.includes("openCaptureStoreIfPresent") && stack.includes("session-brief")) brief.push(wait);
    return real.apply(this, args);
  } as typeof real;
  try {
    for (const [settings, wait] of [[{ "sqlite.busy_timeout_ms": 20 }, "20"], [{}, "1000"]] as const) {
      waits.length = brief.length = 0; f.set(json(settings)); await f.cli(["doctor", "--json"]).catch(() => undefined);
      expect(waits[0]).toBe(wait); expect(brief[0]).toBe(wait);
    }
  } finally { Database.prototype.run = real; }
}, 60_000);
