import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hookFixture } from "./fakes/hooks-fixture.ts";
import { buildCaptureBriefCache } from "../src/brief-capture.ts";
import { briefCacheFile } from "../src/brief-cache.ts";
import { runCli } from "../src/cli.ts";
import { runHook } from "../src/hooks.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { captureSessionKey } from "../src/memory/capture-input.ts";
import { readMetrics, type MetricSample } from "../src/memory/metrics.ts";
import type { RecapMetric } from "../src/session-recap.ts";
type RecapSample = MetricSample & Partial<RecapMetric>;

// #1016: `amem status` reports the recap setting and the capture brief cache read-only; SessionStart metrics carry
// only a bullet count or a fixed reason class.
const clean: (() => void)[] = [];
const oldHome = process.env.HOME, oldAmem = process.env.AMEM_HOME, oldPeer = process.env.AGENTHUB_PEER_ID;
afterEach(() => {
  process.env.HOME = oldHome;
  if (oldAmem === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = oldAmem;
  if (oldPeer === undefined) delete process.env.AGENTHUB_PEER_ID; else process.env.AGENTHUB_PEER_ID = oldPeer;
  for (const close of clean.splice(0)) close();
});

function fixture() {
  delete process.env.AGENTHUB_PEER_ID;
  const f = hookFixture(); clean.push(f.close); process.env.HOME = f.env.HOME; process.env.AMEM_HOME = f.base;
  return f;
}
function seed(f: ReturnType<typeof fixture>, excerpts: readonly string[]) {
  const at = Date.now(), store = new CaptureStore({ memoryDir: f.base, project: f.project, cwd: f.cwd });
  try {
    excerpts.forEach((excerpt, index) => store.append({ project: f.project, agent: "claude", event: "Recap", session: captureSessionKey("prior-" + index), excerpt, at: new Date(at + index).toISOString(), paths: [] }));
    buildCaptureBriefCache(store, { base: f.base, project: f.project, cwd: f.cwd, builtThrough: store.briefCommitId });
    return store.dir;
  } finally { store.close(); }
}
const snapshot = (dir: string): Record<string, string> => {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    const stat = lstatSync(join(dir, name));
    out[name] = `${stat.isDirectory() ? "d" : stat.size}:${stat.mtimeMs}`;
  }
  return out;
};
const status = async (cwd: string) => JSON.parse(await runCli(["status", "--json"], { cwd, env: {}, stdinTTY: false })) as Record<string, unknown>;
const statusLine = async (cwd: string) => (await runCli(["status"], { cwd, env: {}, stdinTTY: false })).split("\n").find(line => line.includes("session recap"));

test("#1016 status reports recap off and a missing cache on a fresh home without creating anything", async () => {
  const f = fixture(), before = snapshot(f.base);
  expect((await status(f.cwd)).sessionRecap).toEqual({ enabled: false, captureBriefCache: "missing" });
  expect(await statusLine(f.cwd)).toContain("off, capture brief cache missing");
  expect(snapshot(f.base)).toEqual(before);
  expect(existsSync(join(f.base, "machine.json"))).toBe(false);
});

test("#1016 status reports recap on with a present, partial or invalid cache and leaves the home unchanged", async () => {
  const f = fixture(), dir = seed(f, ["prior recap"]);
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ showSessionRecap: true }));
  const file = briefCacheFile({ directory: dir, project: f.project, section: "capture" }, 2), before = snapshot(f.base);
  const json = await status(f.cwd);
  expect(json.sessionRecap).toEqual({ enabled: true, captureBriefCache: "present" });
  expect(await statusLine(f.cwd)).toContain("on, capture brief cache present");
  expect(snapshot(f.base)).toEqual(before);
  // Additive only: the existing keys keep their names.
  for (const key of ["home", "config", "candidates", "active", "pending"]) expect(json).toHaveProperty(key);
  const cache = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...cache, partial: true }), { mode: 0o600 });
  expect((await status(f.cwd)).sessionRecap).toEqual({ enabled: true, captureBriefCache: "partial" });
  writeFileSync(file, "{", { mode: 0o600 });
  expect((await status(f.cwd)).sessionRecap).toEqual({ enabled: true, captureBriefCache: "invalid" });
  // An enabled recap with a rejected cache needs a look; the human report says so and names a next step.
  const text = await runCli(["status"], { cwd: f.cwd, env: {}, stdinTTY: false });
  expect(text.split("\n")[0]).toContain("warning");
  expect(text).toContain("cannot be read");
  expect(text).toContain("mode 0600");
});

test("#1016 status binds the cache like SessionStart, ignoring inherited GIT_DIR routing to another checkout", async () => {
  const f = fixture(); seed(f, ["prior recap"]);
  const other = join(f.root, "other");
  Bun.spawnSync(["git", "init", "-q", other], { env: f.env });
  const sub = join(f.cwd, "sub"); mkdirSync(sub);
  const saved = { dir: process.env.GIT_DIR, tree: process.env.GIT_WORK_TREE, ceiling: process.env.GIT_CEILING_DIRECTORIES };
  process.env.GIT_DIR = join(other, ".git"); process.env.GIT_WORK_TREE = other;
  try { expect((await status(f.cwd)).sessionRecap).toEqual({ enabled: false, captureBriefCache: "present" }); }
  finally {
    if (saved.dir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved.dir;
    if (saved.tree === undefined) delete process.env.GIT_WORK_TREE; else process.env.GIT_WORK_TREE = saved.tree;
  }
  // An inherited ceiling at the repository root must not turn a subdirectory into a separate key.
  process.env.GIT_CEILING_DIRECTORIES = f.cwd;
  try { expect((await status(sub)).sessionRecap).toEqual({ enabled: false, captureBriefCache: "present" }); }
  finally { if (saved.ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES; else process.env.GIT_CEILING_DIRECTORIES = saved.ceiling; }
});

test("#1016 SessionStart metrics count emitted recap bullets or name a fixed skip class, never text, paths or IDs", async () => {
  const f = fixture();
  seed(f, ["SECRET_RECAP_ONE", "SECRET_RECAP_TWO"]);
  const input = { source: "startup", session_id: "current-session-id", cwd: f.cwd, hook_event_name: "SessionStart" };
  const hooks = () => readMetrics(f.base).filter(sample => sample.kind === "hook").length;
  const last = () => readMetrics(f.base).filter(sample => sample.kind === "hook").at(-1)! as RecapSample;
  // Off by default: no display is built.
  await runHook("SessionStart", input, { cwd: f.cwd, base: f.base }, { deadlineMs: 2000 });
  expect(last()).toMatchObject({ recapShown: 0, recapSkip: "off" });
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ showSessionRecap: true }));
  const shown = await runHook("SessionStart", input, { cwd: f.cwd, base: f.base }, { deadlineMs: 2000 });
  const bullets = shown.output?.systemMessage?.split("\n").filter(line => line.startsWith("- ")).length;
  expect(bullets).toBeGreaterThan(0);
  expect(last().recapShown).toBe(bullets!);
  expect(last()).not.toHaveProperty("recapSkip");
  expect(bullets).toBe(2);   // distinct sessions: each summary keeps its own bullet
  // Shown on the functional path too: exactly one new sample, not the runHook one left before it.
  const before = hooks();
  const functional = JSON.parse(f.runFunctional("SessionStart", { ...input, session_id: "functional-session" }).stdout.toString());
  expect(hooks()).toBe(before + 1);
  expect(last().recapShown).toBe(functional.systemMessage.split("\n").filter((line: string) => line.startsWith("- ")).length);
  // A non-Claude host does not request a display.
  await runHook("SessionStart", input, { cwd: f.cwd, base: f.base, sessionStartHost: "codex" }, { deadlineMs: 2000 });
  expect(last()).toMatchObject({ recapShown: 0, recapSkip: "off" });
  // Requested and enabled, but only the unavailable header fits the byte budget: not "off".
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ showSessionRecap: true, briefBytes: 1 }));
  await runHook("SessionStart", input, { cwd: f.cwd, base: f.base }, { deadlineMs: 2000 });
  expect(last()).toMatchObject({ recapShown: 0, recapSkip: "unavailable" });
  const prior = hooks();
  f.runFunctional("SessionStart", { ...input, session_id: "functional-budget" });
  expect(hooks()).toBe(prior + 1);
  expect(last()).toMatchObject({ recapShown: 0, recapSkip: "unavailable" });
  // A context refused by policy still records the zero count and a fixed cause.
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ showSessionRecap: true, piiPatterns: ["Untrusted"] }));
  const refused = hooks();
  await runHook("SessionStart", input, { cwd: f.cwd, base: f.base }, { deadlineMs: 2000 });
  expect(hooks()).toBe(refused + 1);
  expect(last()).toMatchObject({ recapShown: 0, recapSkip: "unavailable" });
  // A resumed Claude session never requests a display: off, not unavailable, on both entry points.
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ showSessionRecap: true }));
  const resumed = hooks();
  await runHook("SessionStart", { ...input, source: "resume" }, { cwd: f.cwd, base: f.base }, { deadlineMs: 2000 });
  expect(hooks()).toBe(resumed + 1);
  expect(last()).toMatchObject({ recapShown: 0, recapSkip: "off" });
  f.runFunctional("SessionStart", { ...input, source: "resume", session_id: "functional-resume" });
  expect(hooks()).toBe(resumed + 2);
  expect(last()).toMatchObject({ recapShown: 0, recapSkip: "off" });
  // Other events carry no recap fields.
  await runHook("Stop", { session_id: "current-session-id", cwd: f.cwd, hook_event_name: "Stop" }, { cwd: f.cwd, base: f.base }, { deadlineMs: 2000 });
  expect(last()).not.toHaveProperty("recapShown");
  const text = readFileSync(join(f.base, "metrics.jsonl"), "utf8");
  for (const leak of ["SECRET_RECAP", "current-session-id", f.cwd, f.root]) expect(text).not.toContain(leak);
  for (const sample of readMetrics(f.base) as RecapSample[]) if ("recapShown" in sample) {
    expect(Number.isSafeInteger(sample.recapShown) && sample.recapShown! >= 0).toBe(true);
    if (sample.recapSkip !== undefined) expect(["off", "unavailable", "deadline", "no-rows", "too-many-rows", "line-bytes", "output-bytes", "policy", "error"]).toContain(sample.recapSkip);
  }
});
