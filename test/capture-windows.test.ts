import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureStore, readCaptureConfig } from "../src/memory/capture.ts";
import { captureWindowDays, shardWindowDays, toolRetentionDays } from "../src/memory/capture-windows.ts";
import { captureAgeOut } from "../src/memory/capture-age-out.ts";
import { readCaptureSettings } from "../src/memory/settings-file.ts";
import { loadSettings, resolveSetting, settingsReport } from "../src/memory/settings.ts";
import { MemoryConfigError } from "../src/memory/config.ts";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { SETTINGS } from "../src/memory/settings-registry.ts";
import { RELATION_BUILT_INS, SETTING_BOUNDS } from "../src/memory/settings-file.ts";

// #1129 T5: the capture windows, the cap and the age-out notice window read the settings file below amem.config.json capture.*
// and above the built-ins, with the #1104 precedence and read-ups unchanged. Temporary homes only.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const DAY = 24 * 3600_000, NOW = Date.parse("2026-12-20T00:00:00.000Z");
const at = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();
function home(): { dir: string; base: string; shard: string } {
  const dir = mkdtempSync(join(tmpdir(), "amem-t5-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const base = join(dir, "memory");
  mkdirSync(base, { recursive: true });
  return { dir, base, shard: join(base, "shard-under-test") };
}
const write = (path: string, body: unknown) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, JSON.stringify(body)); };
const settings = (base: string, body: unknown) => write(join(base, "settings.json"), body);

/** Rows at the given ages, appended with windows wide enough to keep them, then the wide config removed. */
function seed(dir: string, base: string, rows: { event: string; daysAgo: number }[]): void {
  write(join(base, "capture-config.json"), { retention_days: 100_000, tool_retention_days: 100_000 });
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  for (const [i, row] of rows.entries()) store.append({ project: "proj", agent: "codex", event: row.event, excerpt: `row ${i}`, at: at(row.daysAgo) });
  store.close();
  rmSync(join(base, "capture-config.json"));
}
const kept = (dir: string) => {
  const store = new CaptureStore({ home: dir, project: "proj", now: () => NOW });
  try { return store.readPage({ project: "proj", limit: 100 }).rows.map(row => row.excerpt).sort(); } finally { store.close(); }
};

test("configured settings windows change which rows the store keeps; the shipped files still outrank them", () => {
  const { dir, base } = home();
  seed(dir, base, [{ event: "PostToolUse", daysAgo: 10 }, { event: "Record", daysAgo: 50 }, { event: "Record", daysAgo: 40 }]);
  // Built-ins: tool 14, authored 45.
  expect(kept(dir)).toEqual(["row 0", "row 2"]);
  settings(base, { "capture.tool_retention_days": 7, "capture.retention_days": 60 });
  expect(kept(dir)).toEqual(["row 1", "row 2"]);
  // A capture file that sets a window still decides (#1104 precedence); settings are only the layer above the built-ins.
  write(join(base, "capture-config.json"), { retention_days: 45, tool_retention_days: 14 });
  expect(kept(dir)).toEqual(["row 0", "row 2"]);
});

test("the settings file is the layer below amem.config.json capture.* and above the built-ins, for cap and windows", () => {
  const { base, shard } = home();
  expect(readCaptureConfig(shard, base)).toEqual({ capMb: 512, retentionDays: 45 });
  settings(base, { "capture.cap_mb": 64, "capture.retention_days": 50, "capture.tool_retention_days": 20 });
  expect(readCaptureConfig(shard, base)).toEqual({ capMb: 64, retentionDays: 50 });
  expect(shardWindowDays(shard, base)).toEqual({ tool: 20, authored: 50 });
  expect(toolRetentionDays(shard, base, 50)).toBe(20);
  write(join(base, "amem.config.json"), { capture: { capMb: 32, retentionDays: 40 } });
  expect(readCaptureConfig(shard, base)).toEqual({ capMb: 32, retentionDays: 40 });
  // A machine retentionDays is a single window, as in every release.
  expect(shardWindowDays(shard, base)).toEqual({ tool: 40, authored: 40 });
});

test("the age-out notice window is configurable and named in the status count", () => {
  const { dir, base } = home();
  seed(dir, base, [{ event: "Record", daysAgo: 40 }, { event: "Recap", daysAgo: 30 }]);
  expect(captureAgeOut(base, ["proj"], NOW)).toMatchObject({ authoredDueWithin7Days: 1, withinDays: 7 });
  settings(base, { "capture.age_out_notice_days": 20 });
  expect(captureAgeOut(base, ["proj"], NOW)).toMatchObject({ authoredDueWithin7Days: 2, withinDays: 20 });
});

test("relation-breaking or out-of-range capture settings: the strict reader refuses, the hook path keeps the built-ins", () => {
  const { base, shard } = home();
  for (const body of [{ "capture.tool_retention_days": 50, "capture.retention_days": 45 }, { "capture.cap_mb": 0 }, { "capture.age_out_notice_days": 400 }]) {
    settings(base, body);
    let refused: unknown;
    try { loadSettings(base); } catch (error) { refused = error; }
    expect(refused).toBeInstanceOf(MemoryConfigError);
    expect((refused as Error).message).toContain(Object.keys(body)[0]!);
    expect(readCaptureSettings(base)).toEqual({});
    expect(shardWindowDays(shard, base)).toEqual({ tool: 14, authored: 45 });
    expect(readCaptureConfig(shard, base)).toEqual({ capMb: 512, retentionDays: 45 });
  }
});

// arev advisory bugs:resolver-capture-window-diverges-from-reader (deferred from #805): the resolver reports what the readers use.
test("parity 1: amem.config.json capture.retentionDays with no capture-file window key gives tool = authored", () => {
  const { base, shard } = home();
  write(join(base, "amem.config.json"), { capture: { retentionDays: 30 } });
  const reader = captureWindowDays(shard, base, readCaptureConfig(shard, base).retentionDays);
  expect(reader).toEqual({ tool: 30, authored: 30 });
  expect(resolveSetting("capture.tool_retention_days", { base, shardDir: shard })).toEqual({ value: 30, source: "home" });
  expect(resolveSetting("capture.retention_days", { base, shardDir: shard })).toEqual({ value: 30, source: "home" });
});

test("parity 2: two windows read the authored window up to the floor, and config show reports the effective value", () => {
  const { base, shard } = home();
  write(join(base, "capture-config.json"), { retention_days: 20, tool_retention_days: 10 });
  const reader = captureWindowDays(shard, base, readCaptureConfig(shard, base).retentionDays);
  expect(reader).toEqual({ tool: 10, authored: 37 });
  expect(resolveSetting("capture.retention_days", { base, shardDir: shard })).toEqual({ value: 37, source: "home" });
  expect(resolveSetting("capture.tool_retention_days", { base, shardDir: shard })).toEqual({ value: 10, source: "home" });
  const report = settingsReport({ base, shardDir: shard });
  expect(report.settings.find(row => row.key === "capture.retention_days")?.value).toBe(37);
});

test("parity 3: primitive strings that released readers coerce for retention_days and cap_mb count", () => {
  const { base, shard } = home();
  write(join(base, "capture-config.json"), { retention_days: "30", cap_mb: "64" });
  expect(readCaptureConfig(shard, base)).toEqual({ capMb: 64, retentionDays: 30 });
  expect(resolveSetting("capture.cap_mb", { base, shardDir: shard })).toEqual({ value: 64, source: "home" });
  expect(resolveSetting("capture.retention_days", { base, shardDir: shard })).toEqual({ value: 30, source: "home" });
  // A retention_days-only file is a single window (AC2), string or not.
  expect(resolveSetting("capture.tool_retention_days", { base, shardDir: shard })).toEqual({ value: 30, source: "home" });
  expect(shardWindowDays(shard, base)).toEqual({ tool: 30, authored: 30 });
});

test("parity: with settings values the resolver and every reader agree", () => {
  const { base, shard } = home();
  settings(base, { "capture.tool_retention_days": 9, "capture.retention_days": 40, "capture.cap_mb": 100 });
  expect(shardWindowDays(shard, base)).toEqual({ tool: 9, authored: 40 });
  expect(resolveSetting("capture.tool_retention_days", { base, shardDir: shard })).toEqual({ value: 9, source: "home" });
  expect(resolveSetting("capture.retention_days", { base, shardDir: shard })).toEqual({ value: 40, source: "home" });
  expect(resolveSetting("capture.cap_mb", { base, shardDir: shard })).toEqual({ value: 100, source: "home" });
  rmSync(join(base, "settings.json"));
  expect(resolveSetting("capture.tool_retention_days", { base, shardDir: shard })).toEqual({ value: 14, source: "built-in" });
  expect(resolveSetting("capture.retention_days", { base, shardDir: shard })).toEqual({ value: 45, source: "built-in" });
});

// arev review of #1132 (record 11983d85).
test("bugs:mcp-capture-settings-stay-cached: a settings.json change reopens the cached MCP capture store", async () => {
  const { dir, base } = home(), now = Date.now();
  write(join(base, "capture-config.json"), { retention_days: 100_000, tool_retention_days: 100_000 });
  const writer = new CaptureStore({ home: dir, project: "proj" });
  writer.append({ project: "proj", agent: "codex", event: "PostToolUse", excerpt: "twenty day tool event", at: new Date(now - 20 * DAY).toISOString() });
  writer.append({ project: "proj", agent: "codex", event: "PostToolUse", excerpt: "fresh tool event", at: new Date(now - DAY).toISOString() });
  writer.close();
  rmSync(join(base, "capture-config.json"));
  settings(base, { "capture.tool_retention_days": 30 });
  const mcp = createMemoryMcp({ cwd: dir, base, project: "proj", allowUnadmittedProject: true });
  try {
    expect(JSON.stringify(await mcp.tools.amem_timeline({ limit: 20 }))).toContain("twenty day tool event");
    settings(base, { "capture.tool_retention_days": 7 });
    const after = JSON.stringify(await mcp.tools.amem_timeline({ limit: 20 }));
    expect(after).not.toContain("twenty day tool event");
    expect(after).toContain("fresh tool event");
  } finally { mcp.close(); }
});

test("bugs:capture-writer-applies-refused-settings: capture never applies a file loadSettings refuses", () => {
  const { base, shard } = home();
  // Each body passes the capture key ranges but loadSettings refuses the file: the authored floor (37), an invalid value beside an unknown key,
  // a non-capture key out of range, a non-capture relation.
  for (const body of [
    { "capture.retention_days": 20, "capture.tool_retention_days": 10 },
    { "capture.retention_days": 60, "unknown.key": 1, "decay.days": 0 },
    { "capture.retention_days": 60, "decay.days": 0 },
    { "capture.retention_days": 60, "capacity.retention_ceiling_days": 10, "capacity.split_retention_floor_days": 50 },
  ]) {
    settings(base, body);
    expect(() => loadSettings(base)).toThrow(MemoryConfigError);
    expect(readCaptureSettings(base)).toEqual({});
    expect(readCaptureConfig(shard, base)).toEqual({ capMb: 512, retentionDays: 45 });
    expect(shardWindowDays(shard, base)).toEqual({ tool: 14, authored: 45 });
  }
});

test("the hook-path bounds table matches the registry key by key", () => {
  expect(Object.keys(SETTING_BOUNDS).sort()).toEqual(SETTINGS.map(def => def.key).sort());
  for (const def of SETTINGS) expect(SETTING_BOUNDS[def.key], def.key).toEqual({ min: def.min, max: def.max, integer: def.integer });
});

test("bugs:capture-tool-source-uses-unvalidated-key: a non-positive tool key does not claim the source", () => {
  const { base, shard } = home();
  write(join(shard, "config.json"), { tool_retention_days: -1 });
  settings(base, { "capture.tool_retention_days": 9 });
  expect(shardWindowDays(shard, base).tool).toBe(9);
  expect(resolveSetting("capture.tool_retention_days", { base, shardDir: shard })).toEqual({ value: 9, source: "home" });
});

test("the dependency-free relation built-ins match the registry defaults", () => {
  for (const [key, value] of Object.entries(RELATION_BUILT_INS)) expect(SETTINGS.find(def => def.key === key)!.default, key).toBe(value);
});

test("parity with resolveSetting: the hook-path reader accepts exactly the files loadSettings accepts, with the same values", () => {
  const { base } = home();
  const bodies: Record<string, number>[] = [
    { "capture.cap_mb": 64, "mcp.idle_exit_ms": 0, "project.export_page_limit": 20000 },
    { "capture.cap_mb": 64, "mcp.idle_exit_ms": -1 },
    { "capture.cap_mb": 64, "project.export_page_limit": 20001 },
    { "capture.retention_days": 60, "capture.tool_retention_days": 20, "capture.cap_mb": 64 },
    { "capture.retention_days": 37 }, { "capture.retention_days": 36 },
    { "capture.retention_days": 50, "candidates.age_days": 40 }, { "capture.retention_days": 60, "candidates.age_days": 40, "candidates.due_days": 20 },
    { "capture.tool_retention_days": 45 }, { "capture.tool_retention_days": 46 },
    { "capture.age_out_notice_days": 30, "hook.handler_ms": 70 }, { "capture.age_out_notice_days": 30, "hook.handler_ms": 75 },
  ];
  for (const body of bodies) {
    settings(base, body);
    let accepted = true;
    try { loadSettings(base); } catch { accepted = false; }
    const light = readCaptureSettings(base);
    expect(Object.keys(light).length > 0, JSON.stringify(body)).toBe(accepted);
    if (!accepted) continue;
    for (const [key, field] of [["capture.retention_days", "retentionDays"], ["capture.tool_retention_days", "toolRetentionDays"], ["capture.cap_mb", "capMb"]] as const)
      if (body[key] !== undefined) expect(light[field]).toBe(resolveSetting(key, { base }).value);
  }
});

test("bugs:inherited-settings-keys: names inherited from Object.prototype are unknown keys for both readers", () => {
  const { base } = home();
  for (const key of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
    writeFileSync(join(base, "settings.json"), `{${JSON.stringify(key)}: 1, "capture.tool_retention_days": 9}`);
    expect(loadSettings(base).home.has(key), key).toBe(false);
    expect(readCaptureSettings(base), key).toEqual({ toolRetentionDays: 9 });
  }
});

test("D14 strict and capture readers keep valid home and repository settings beside unknown keys", () => {
  const { base } = home(), repo = join(base, "repo");
  settings(base, { "later.home": null, "capture.max_excerpt": 800 });
  write(join(repo, ".amem", "settings.json"), { "later.repo": {}, "capture.max_excerpt": 600 });
  const snapshot = loadSettings(base, repo);
  expect([...snapshot.home]).toEqual([["capture.max_excerpt", 800]]);
  expect([...snapshot.repo]).toEqual([["capture.max_excerpt", 600]]);
  expect(readCaptureSettings(base).maxExcerpt).toBe(800);
  expect(readCaptureSettings(base, repo).maxExcerpt).toBe(600);
  const report = settingsReport({ base, repoRoot: repo });
  expect(JSON.stringify(report)).toContain("Ignored 2 unknown");
});
