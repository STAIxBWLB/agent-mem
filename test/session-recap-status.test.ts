import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hookFixture } from "./fakes/hooks-fixture.ts";
import { buildCaptureBriefCache } from "../src/brief-capture.ts";
import { runCli } from "../src/cli.ts";
import { runHook } from "../src/hooks.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { captureSessionKey } from "../src/memory/capture-input.ts";
import { readMetrics } from "../src/memory/metrics.ts";

// #1016: `amem status` reports the recap setting without touching the home; SessionStart metrics carry only the
// number of summary bullets the hook returned.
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
const status = async (cwd: string) => JSON.parse(await runCli(["status", "--json"], { cwd, env: {}, stdinTTY: false, stdoutTTY: false })) as Record<string, unknown>;
const statusLine = async (cwd: string) => (await runCli(["status"], { cwd, env: {}, stdinTTY: false, stdoutTTY: false })).split("\n").find(line => line.includes("session recap"));
const bulletsOf = (message?: string) => message?.split("\n").filter(line => line.startsWith("- ")).length ?? 0;

test("#1016 status reports the recap setting and leaves the home unchanged", async () => {
  const f = fixture(), before = snapshot(f.base);
  expect(existsSync(f.base)).toBe(false);
  const off = await status(f.cwd);
  expect(off.sessionRecap).toEqual({ enabled: false });
  expect(await statusLine(f.cwd)).toMatch(/session recap:\s+off$/);
  expect(snapshot(f.base)).toEqual(before);
  expect(existsSync(join(f.base, "machine.json"))).toBe(false);
  // An empty directory snapshots like a missing one, so check status did not create the home itself.
  expect(existsSync(f.base)).toBe(false);
  mkdirSync(f.base, { recursive: true, mode: 0o700 });
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ showSessionRecap: true }));
  const configured = snapshot(f.base), on = await status(f.cwd);
  expect(on.sessionRecap).toEqual({ enabled: true });
  expect(await statusLine(f.cwd)).toMatch(/session recap:\s+on$/);
  expect(snapshot(f.base)).toEqual(configured);
  // Additive only: the existing keys keep their names and order, and the new key comes last.
  expect(Object.keys(on)).toEqual([...Object.keys(on).filter(key => key !== "sessionRecap"), "sessionRecap"]);
  for (const key of ["home", "config", "candidates", "active", "pending"]) expect(on).toHaveProperty(key);
});

test("#1016 SessionStart metrics count the returned recap bullets, never text, paths or IDs", async () => {
  const f = fixture();
  seed(f, ["SECRET_RECAP_ONE", "SECRET_RECAP_TWO"]);
  const input = { source: "startup", session_id: "current-session-id", cwd: f.cwd, hook_event_name: "SessionStart" };
  const hooks = () => readMetrics(f.base).filter(sample => sample.kind === "hook");
  const last = () => hooks().at(-1)!;
  // Each call must add exactly its own sample, so a skipped one cannot pass on the previous call's value.
  const sampleOf = async (call: () => unknown) => {
    const before = hooks().length; await call();
    expect(hooks().length).toBe(before + 1); return last();
  };
  const functionalRun = (payload: object) => {
    const child = f.runFunctional("SessionStart", payload);
    expect(child.exitCode, child.stderr.toString()).toBe(0); return child;
  };
  // Off by default: nothing is shown, and the sample still says so.
  expect((await runHook("SessionStart", input, { cwd: f.cwd, base: f.base }, { deadlineMs: 2000 })).output?.systemMessage).toBeUndefined();
  expect(last().recapShown).toBe(0);
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ showSessionRecap: true }));
  const shown = await runHook("SessionStart", input, { cwd: f.cwd, base: f.base }, { deadlineMs: 2000 });
  expect(bulletsOf(shown.output?.systemMessage)).toBe(2);   // distinct sessions: each summary keeps its own bullet
  expect(last().recapShown).toBe(2);
  // The CLI entry point records exactly one sample with the count of what it printed.
  const startupId = "functional-session", resumeId = "functional-resume";
  let functional: { systemMessage?: string } = {};
  const printed = await sampleOf(() => { functional = JSON.parse(functionalRun({ ...input, session_id: startupId }).stdout.toString()); });
  expect(bulletsOf(functional.systemMessage)).toBeGreaterThan(0);
  expect(printed.recapShown).toBe(bulletsOf(functional.systemMessage));
  // Nothing displayed means 0: a host that does not request a display, a resumed session, and a refused context.
  expect((await sampleOf(() => runHook("SessionStart", input, { cwd: f.cwd, base: f.base, sessionStartHost: "codex" }, { deadlineMs: 2000 }))).recapShown).toBe(0);
  expect((await sampleOf(() => runHook("SessionStart", { ...input, source: "resume" }, { cwd: f.cwd, base: f.base }, { deadlineMs: 2000 }))).recapShown).toBe(0);
  expect((await sampleOf(() => functionalRun({ ...input, source: "resume", session_id: resumeId }))).recapShown).toBe(0);
  writeFileSync(join(f.base, "amem.config.json"), JSON.stringify({ showSessionRecap: true, piiPatterns: ["Untrusted"] }));
  expect((await sampleOf(() => runHook("SessionStart", input, { cwd: f.cwd, base: f.base }, { deadlineMs: 2000 }))).recapShown).toBe(0);
  // Other events carry no recap field.
  await runHook("Stop", { session_id: "current-session-id", cwd: f.cwd, hook_event_name: "Stop" }, { cwd: f.cwd, base: f.base }, { deadlineMs: 2000 });
  expect(last()).not.toHaveProperty("recapShown");
  const text = readFileSync(join(f.base, "metrics.jsonl"), "utf8");
  for (const leak of ["SECRET_RECAP", input.session_id, startupId, resumeId, f.cwd, f.root]) expect(text).not.toContain(leak);
  for (const sample of hooks()) if ("recapShown" in sample) expect(Number.isSafeInteger(sample.recapShown) && sample.recapShown! >= 0).toBe(true);
});
