import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryConfigError } from "../src/memory/config.ts";
import { readCaptureConfig } from "../src/memory/capture.ts";
import { toolRetentionDays } from "../src/memory/capture-windows.ts";
import { GROUP_C, SETTINGS } from "../src/memory/settings-registry.ts";
import { loadSettings, resolveSetting, settingsPath, settingsReport } from "../src/memory/settings.ts";
import { memoryHome } from "../src/memory/home.ts";
import { runCli } from "../src/cli.ts";

// #1129 T1: the settings file, registry, resolver with source, R3 validation and `amem config show`. Temporary homes only.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "amem-settings-")); roots.push(dir); return dir; };
const settings = (base: string, body: unknown) => writeFileSync(settingsPath(base), typeof body === "string" ? body : JSON.stringify(body));
const refusal = (fn: () => unknown): MemoryConfigError => {
  try { fn(); } catch (error) { expect(error).toBeInstanceOf(MemoryConfigError); return error as MemoryConfigError; }
  throw new Error("expected a refusal");
};

test("registry: every key is unique, ranged, and its built-in default lies in range", () => {
  expect(new Set(SETTINGS.map(s => s.key)).size).toBe(SETTINGS.length);
  for (const def of SETTINGS) {
    if (def.default === null) { expect(def.key).toBe("mcp.idle_exit_ms"); continue; }
    expect(def.min).toBeLessThanOrEqual(def.default);
    expect(def.default).toBeLessThanOrEqual(def.max);
    if (def.group === "B") expect(def.max).toBe(def.default);
    expect(def.constants.length).toBeGreaterThan(0);
  }
  // D2 fallback (#806): the store-wide expiry values are fixed, not settings.
  expect(GROUP_C.map(c => c.name)).toEqual(expect.arrayContaining(["note.ttl_ms", "note.unsettled_ms"]));
  expect(SETTINGS.some(s => s.key.startsWith("note."))).toBe(false);
});

test("console, listener and skill settings validate both ends of their machine ranges", () => {
  const base = temp();
  for (const [key, value, min, max] of [
    ["ui.inbox.max_items", 50, 1, 50],
    ["ui.inbox.max_bytes", 65536, 4096, 65536],
    ["ui.inbox.work_ms", 30000, 1000, 30000],
    ["ui.inbox.min_start_ms", 30000, 30000, 300000],
    ["ui.inbox.max_backoff_ms", 300000, 30000, 900000],
    ["ui.undo_ms", 60000, 1000, 60000],
    ["ui.plan_ms", 120000, 1000, 120000],
    ["mcp.max_sessions", 64, 1, 64],
    ["skills.max_files", 256, 1, 256],
    ["skills.max_file_bytes", 1048576, 1024, 1048576],
  ] as const) {
    expect(SETTINGS.find(def => def.key === key)).toMatchObject({ default: value, min, max, integer: true, scope: "machine" });
    for (const limit of [min, max]) {
      settings(base, { [key]: limit });
      expect(resolveSetting(key, { base })).toEqual({ value: limit, source: "home" });
    }
    for (const invalid of [min - 1, max + 1, min + 0.5]) {
      settings(base, { [key]: invalid });
      expect(refusal(() => loadSettings(base)).message).toContain(key);
    }
  }
});

test("resolver: built-in, then the settings file, each with its source", () => {
  const base = temp();
  expect(resolveSetting("decay.days", { base })).toEqual({ value: 90, source: "built-in" });
  settings(base, { "decay.days": 30, "ranking.record_weight": 2 });
  expect(resolveSetting("decay.days", { base })).toEqual({ value: 30, source: "home" });
  expect(resolveSetting("ranking.record_weight", { base })).toEqual({ value: 2, source: "home" });
  expect(resolveSetting("decay.days", { base, cli: { "decay.days": 7 } })).toEqual({ value: 7, source: "cli" });
});

test("resolver: capture precedence stays shard config.json > capture-config.json > amem.config.json > settings file > built-in", () => {
  const base = temp(), shard = join(base, "shard");
  mkdirSync(shard);
  expect(resolveSetting("capture.retention_days", { base, shardDir: shard })).toEqual({ value: 45, source: "built-in" });
  settings(base, { "capture.retention_days": 60, "capture.cap_mb": 100 });
  expect(resolveSetting("capture.retention_days", { base, shardDir: shard })).toEqual({ value: 60, source: "home" });
  writeFileSync(join(base, "amem.config.json"), JSON.stringify({ capture: { retentionDays: 50 } }));
  expect(resolveSetting("capture.retention_days", { base, shardDir: shard })).toEqual({ value: 50, source: "home" });
  writeFileSync(join(base, "capture-config.json"), JSON.stringify({ cap_mb: 64, retention_days: 40 }));
  expect(resolveSetting("capture.retention_days", { base, shardDir: shard })).toEqual({ value: 40, source: "home" });
  writeFileSync(join(shard, "config.json"), JSON.stringify({ cap_mb: 8, retention_days: 20 }));
  expect(resolveSetting("capture.retention_days", { base, shardDir: shard })).toEqual({ value: 20, source: "shard" });
  expect(resolveSetting("capture.cap_mb", { base, shardDir: shard })).toEqual({ value: 8, source: "shard" });
  // Parity with the shipped readers while no settings value applies.
  expect(readCaptureConfig(shard, base)).toEqual({ capMb: 8, retentionDays: 20 });
  // AC2: a capture file with only retention_days keeps a single window; the tool window follows it.
  expect(resolveSetting("capture.tool_retention_days", { base, shardDir: shard })).toEqual({ value: 20, source: "shard" });
  expect(toolRetentionDays(shard, base, 20)).toBe(20);
});

test("resolver: a tool window from the capture files is never longer than the authored window (shipped read-down)", () => {
  const base = temp();
  writeFileSync(join(base, "capture-config.json"), JSON.stringify({ retention_days: 40, tool_retention_days: 90 }));
  expect(resolveSetting("capture.tool_retention_days", { base }).value).toBe(40);
});

test("validation: out-of-range values are refused with the file, key and range", () => {
  const base = temp();
  settings(base, { "decay.days": 0 });
  const error = refusal(() => loadSettings(base));
  expect(error.file).toBe(settingsPath(base));
  expect(error.message).toContain(settingsPath(base));
  expect(error.message).toContain("decay.days");
  expect(error.message).toContain("from 1 to 3650");
  settings(base, { "decay.days": 1.5 });
  expect(refusal(() => loadSettings(base)).message).toContain("whole number");
  settings(base, { "decay.days": "30" });
  expect(refusal(() => loadSettings(base)).message).toContain("decay.days");
});

test("validation: unknown keys and non-objects are refused with the key named", () => {
  const base = temp();
  settings(base, { "decay.dayz": 30 });
  expect(refusal(() => loadSettings(base)).message).toContain(`unknown key "decay.dayz"`);
  settings(base, "[]");
  expect(refusal(() => loadSettings(base)).message).toContain("is not a JSON object");
  settings(base, "{");
  expect(refusal(() => loadSettings(base)).message).toContain("does not parse as JSON");
});

test("validation: group B values can only be lowered", () => {
  const base = temp();
  settings(base, { "capture.max_excerpt": 1000 });
  expect(resolveSetting("capture.max_excerpt", { base })).toEqual({ value: 1000, source: "home" });
  settings(base, { "capture.max_excerpt": 4000 });
  const error = refusal(() => loadSettings(base));
  expect(error.message).toContain("capture.max_excerpt");
  expect(error.message).toContain("can only be lowered");
  expect(() => resolveSetting("capture.max_paths", { base: temp(), cli: { "capture.max_paths": 64 } })).toThrow("capture.max_paths");
});

test("relations: refused, never clamped (R3)", () => {
  const base = temp();
  settings(base, { "capture.tool_retention_days": 50, "capture.retention_days": 45 });
  expect(refusal(() => loadSettings(base)).message).toContain("capture.tool_retention_days (50) must be at most capture.retention_days (45)");
  // D3: the authored floor is derived from the candidate lifecycle (30 + 7 built in).
  settings(base, { "capture.retention_days": 36 });
  expect(refusal(() => loadSettings(base)).message).toContain("at least candidates.age_days + candidates.shown_grace_days (37)");
  settings(base, { "capture.retention_days": 37 });
  expect(() => loadSettings(base)).not.toThrow();
  settings(base, { "candidates.age_days": 40 });
  expect(refusal(() => loadSettings(base)).message).toContain("(47)");
  // D10: a split floor may not pass max(ceiling, candidate floor), which is 45 or 37 built in. A lowered ceiling alone is valid.
  for (const valid of [{ "capacity.retention_ceiling_days": 20 }, { "capacity.split_retention_floor_days": 45 }, { "capacity.split_retention_floor_days": 10 },
    { "capacity.retention_ceiling_days": 20, "capacity.split_retention_floor_days": 37 }, { "capacity.retention_ceiling_days": 60, "capacity.split_retention_floor_days": 60 }]) {
    settings(base, valid); expect(() => loadSettings(base)).not.toThrow();
  }
  settings(base, { "capacity.split_retention_floor_days": 46 });
  expect(refusal(() => loadSettings(base)).message).toContain("capacity.split_retention_floor_days (46) must be at most 45");
  settings(base, { "capacity.retention_ceiling_days": 20, "capacity.split_retention_floor_days": 38 });
  expect(refusal(() => loadSettings(base)).message).toContain("capacity.split_retention_floor_days (38) must be at most 37");
  // An unset split floor is reported as the floor in force.
  settings(base, { "candidates.age_days": 60, "capture.retention_days": 67 });
  expect(resolveSetting("capacity.split_retention_floor_days", { base })).toEqual({ value: 67, source: "home" });
  settings(base, { "capacity.split_retention_floor_days": 10 });
  expect(resolveSetting("capacity.split_retention_floor_days", { base })).toEqual({ value: 37, source: "built-in" });
  settings(base, { "capacity.split_retention_floor_days": 40 });
  expect(resolveSetting("capacity.split_retention_floor_days", { base })).toEqual({ value: 40, source: "home" });
  expect(resolveSetting("capacity.split_retention_floor_days", { base: temp() })).toEqual({ value: 37, source: "built-in" });
  settings(base, { "hook.handler_ms": 70 });
  expect(refusal(() => loadSettings(base)).message).toContain("must fit inside hook.handler_ms (70)");
  settings(base, { "hook.handler_ms": 75 });
  expect(() => loadSettings(base)).not.toThrow();
});

test("relations: the shipped capture-file read-ups stay (D3): a short capture-file window is not refused", () => {
  const base = temp();
  writeFileSync(join(base, "capture-config.json"), JSON.stringify({ retention_days: 10 }));
  expect(resolveSetting("capture.retention_days", { base })).toEqual({ value: 10, source: "home" });
});

test("repository narrowing: lower only, repository-narrow keys only", () => {
  const base = temp(), repo = temp();
  mkdirSync(join(repo, ".amem"));
  writeFileSync(join(repo, ".amem", "settings.json"), JSON.stringify({ "capture.max_excerpt": 500 }));
  expect(resolveSetting("capture.max_excerpt", { base, repoRoot: repo })).toEqual({ value: 500, source: "repository" });
  settings(base, { "capture.max_excerpt": 300 });
  expect(resolveSetting("capture.max_excerpt", { base, repoRoot: repo })).toEqual({ value: 300, source: "home" });
  writeFileSync(join(repo, ".amem", "settings.json"), JSON.stringify({ "decay.days": 5 }));
  expect(refusal(() => loadSettings(base, repo)).message).toContain("a repository may narrow only repository-narrow keys");
});

test("amem config show lists every registry key with value, source, range and scope, plus the fixed values", async () => {
  const base = temp(), prior = process.env.AMEM_HOME;
  process.env.AMEM_HOME = base;
  try {
    const home = memoryHome();
    mkdirSync(home, { recursive: true });
    settings(home, { "decay.days": 30 });
    const report = JSON.parse(await runCli(["config", "show", "--json"], { cwd: base, env: {}, stdinTTY: false })) as ReturnType<typeof settingsReport>;
    expect(report.settings.map(s => s.key)).toEqual(SETTINGS.map(s => s.key));
    expect(report.settings.find(s => s.key === "decay.days")).toMatchObject({ value: 30, source: "home", min: 1, max: 3650, scope: "machine", group: "A" });
    expect(report.fixed.map(f => f.name)).toEqual(GROUP_C.map(f => f.name));
    const text = await runCli(["config", "show"], { cwd: base, env: {}, stdinTTY: false });
    expect(text).toContain("decay.days = 30 (home; 1..3650 days; default 90; machine)");
    expect(text).toContain("note.ttl_ms = 1209600000:");
    expect(await runCli(["config"], { cwd: base, env: {}, stdinTTY: false })).toContain("fixed (not configurable):");
  } finally { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; }
});
