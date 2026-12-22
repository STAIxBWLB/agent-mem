import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { CaptureStore, readCaptureConfigFile, writeCaptureConfig, writeCaptureConfigFile } from "../src/memory/capture.ts";
import { PREVIEW_MAX_AGE_MS, applySplit, previewSplit } from "../src/memory/capacity-split.ts";
import { readToolRetentionFile } from "../src/memory/capture-windows.ts";
import { runGc } from "../src/memory/gc.ts";
import { shardMachineDir } from "../src/memory/shard.ts";
import { machineId } from "../src/memory/store.ts";

// #15 T5 review (split-confirm-writes-unpreviewed-values): --confirm writes the values the person saw, not a fresh computation.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const A = "github.com/o/a", B = "github.com/o/b", HOUR = 3600_000;
function world() {
  const dir = mkdtempSync(join(tmpdir(), "amem-split-confirm-")); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  // Capacity reads df through PATH. Fix free space at 512 GiB: the 0.0001 share
  // has 52 whole MiB, 0.05 has 26214, and the tiny share still cannot fund two shards.
  const bin = join(dir, "bin"); mkdirSync(bin, { mode: 0o700 });
  writeFileSync(join(bin, "df"), `#!/bin/sh
if [ "$#" -ne 2 ] || [ "$1" != "-k" ]; then
  exit 2
fi
printf '%s\\n' 'Filesystem 1024-blocks Used Available Capacity Mounted on' 'fixture-disk 1073741824 536870912 536870912 50% /'
`, { mode: 0o700 });
  const previousPath = process.env.PATH;
  process.env.PATH = previousPath === undefined ? bin : `${bin}:${previousPath}`;
  cleanup.push(() => { if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath; });
  const base = join(dir, "memory");
  for (const project of [A, B]) { const store = new CaptureStore({ home: dir, project }); store.append({ project, agent: "kimi", event: "PostToolUse", excerpt: `row ${"x".repeat(2000)}`, at: new Date().toISOString() }); store.close(); }
  const configOf = (key: string) => join(shardMachineDir(base, key, machineId(base).id), "config.json");
  return { dir, base, configOf };
}

test("confirm writes exactly the previewed values, even when the readings behind a recomputation have moved", () => {
  const w = world();
  const t0 = Date.now();
  const first = previewSplit(w.base, { diskShare: 0.05, now: () => t0 });
  // a recomputation with another disk share would give other caps: prove the readings differ, so the test can tell the two apart
  const fresh = previewSplit(w.base, { diskShare: 0.0001, now: () => t0 });
  expect(fresh.split.map(row => row.target.capMb)).not.toEqual(first.split.map(row => row.target.capMb));
  // The preview on disk is the one the person saw, so it is the one `seen` comes from: free disk space moves between calls (a full suite writes files), and an
  // earlier preview's caps may differ by a megabyte from the last one's. What the contract promises is that confirm writes the ON-DISK preview, not a recomputation.
  const preview = previewSplit(w.base, { diskShare: 0.05, now: () => t0 });
  const seen = Object.fromEntries(preview.split.map(row => [row.key, row.target]));
  const result = applySplit(w.base, { diskShare: 0.0001, now: () => t0 + 1000 });
  for (const key of [A, B]) {
    const { toolRetentionDays, ...rest } = seen[key]!;
    expect(readCaptureConfigFile(w.configOf(key))).toEqual(rest);
    expect(readToolRetentionFile(w.configOf(key))).toBe(toolRetentionDays);
    expect(result.written.find(row => row.key === key)).toMatchObject({ cap_mb: seen[key]!.capMb, retention_days: seen[key]!.retentionDays, tool_retention_days: seen[key]!.toolRetentionDays });
  }
});

test("a preview older than an hour is refused with nothing written, and a fresh one is not", () => {
  const w = world(); const t0 = Date.now();
  previewSplit(w.base, { now: () => t0 });
  expect(() => applySplit(w.base, { now: () => t0 + PREVIEW_MAX_AGE_MS + 1 })).toThrow(/out of date/);
  expect(existsSync(w.configOf(A))).toBe(false); expect(existsSync(w.configOf(B))).toBe(false);
  expect(() => applySplit(w.base, { now: () => t0 + PREVIEW_MAX_AGE_MS - 1 })).not.toThrow();
  expect(() => applySplit(w.base, { now: () => t0 })).toThrow(/preview first/);   // a preview is spent once it is applied
});

test("a preview dated in the future is refused too, so a clock step back cannot keep one alive", () => {
  const w = world(); const t0 = Date.now();
  previewSplit(w.base, { now: () => t0 + 10 * HOUR });
  expect(() => applySplit(w.base, { now: () => t0 })).toThrow(/out of date/);
});

test("a shard that only another machine has is left out and named, never written through another machine's directory", () => {
  const w = world();
  const mine = shardMachineDir(w.base, B, machineId(w.base).id), foreign = join(dirname(mine), "other-machine-id");
  cpSync(mine, foreign, { recursive: true }); rmSync(mine, { recursive: true, force: true });
  expect(basename(foreign)).not.toBe(machineId(w.base).id);
  const preview = previewSplit(w.base);
  expect(preview.split.map(row => row.key)).toEqual([A]); expect(preview.skipped).toEqual([B]);
  applySplit(w.base);
  expect(existsSync(join(foreign, "config.json"))).toBe(false);
  expect(existsSync(w.configOf(A))).toBe(true);
});

test("preview and confirm both refuse when the budget cannot give each shard its 1 MB, and write no config", () => {
  const w = world();
  expect(() => previewSplit(w.base, { diskShare: 0.000000001 })).toThrow(/fewer than the 2 shards/);
  expect(existsSync(join(w.base, "capacity-split.preview.json"))).toBe(false);
  expect(existsSync(w.configOf(A))).toBe(false);
  previewSplit(w.base, { diskShare: 0.05 });                                      // a valid preview exists, then the readings collapse
  expect(() => applySplit(w.base, { diskShare: 0.000000001 })).toThrow(/fewer than the 2 shards/);
  expect(existsSync(w.configOf(A))).toBe(false); expect(existsSync(w.configOf(B))).toBe(false);
});

/** Change the saved preview's targets, as an older release or a hand edit would leave them. */
function editPreview(base: string, edit: (target: Record<string, unknown>, index: number) => void): void {
  const file = join(base, "capacity-split.preview.json"), preview = JSON.parse(readFileSync(file, "utf8")) as { split: { target: Record<string, unknown> }[] };
  preview.split.forEach((row, index) => edit(row.target, index));
  writeFileSync(file, JSON.stringify(preview));
}

test("#1114 AC3: a split preview saved without tool windows is refused with every shard file unchanged", () => {
  const w = world();
  writeFileSync(w.configOf(A), JSON.stringify({ cap_mb: 9, retention_days: 60 }));
  previewSplit(w.base, { diskShare: 0.05 });
  editPreview(w.base, target => { delete target.toolRetentionDays; });
  expect(() => applySplit(w.base, { diskShare: 0.05 })).toThrow(/older amem saved it.*amem capacity apply --split/);
  expect(readFileSync(w.configOf(A), "utf8")).toBe(JSON.stringify({ cap_mb: 9, retention_days: 60 }));
  expect(existsSync(w.configOf(B))).toBe(false);
});

test("#1114 AC6: a target below the authored floor on the last shard leaves earlier shards untouched", () => {
  const w = world();
  expect(previewSplit(w.base, { diskShare: 0.05 }).split).toHaveLength(2);
  editPreview(w.base, (target, index) => { if (index === 1) target.retentionDays = 36; });
  expect(() => applySplit(w.base, { diskShare: 0.05 })).toThrow(/amem capacity apply --split proposed invalid bounds.*must be at least/);
  expect(existsSync(w.configOf(A))).toBe(false); expect(existsSync(w.configOf(B))).toBe(false);
});

test("#1114: a write that fails after the first shard names the shards already written", () => {
  const w = world();
  previewSplit(w.base, { diskShare: 0.05 });
  mkdirSync(w.configOf(B));   // a directory cannot be replaced by the renamed config file
  expect(() => applySplit(w.base, { diskShare: 0.05 })).toThrow(new RegExp(`could not write ${B}.*already written: ${A}`));
  expect(existsSync(w.configOf(A))).toBe(true);
});

test("#1114: with candidate age 60 and grace 7 a split previews and applies at the 67-day floor", () => {
  const w = world();
  writeFileSync(join(w.base, "settings.json"), JSON.stringify({ "candidates.age_days": 60, "candidates.shown_grace_days": 7, "capture.retention_days": 67 }));
  previewSplit(w.base, { diskShare: 0.05 });
  for (const row of applySplit(w.base, { diskShare: 0.05 }).written) expect(row.retention_days).toBeGreaterThanOrEqual(67);
  expect(readCaptureConfigFile(w.configOf(A)).retentionDays).toBeGreaterThanOrEqual(67);
});

test("#1114 AC3: a shard with only 20-day-old tool rows keeps them through a split and gc", () => {
  const w = world(), at = new Date(Date.now() - 20 * 24 * HOUR).toISOString(), project = "github.com/o/quiet";
  writeFileSync(join(w.base, "capture-config.json"), JSON.stringify({ retention_days: 365 }));
  const store = new CaptureStore({ home: w.dir, project });
  store.append({ project, agent: "kimi", event: "PostToolUse", excerpt: "old tool row", at }); store.close();
  previewSplit(w.base, { diskShare: 0.05 }); applySplit(w.base, { diskShare: 0.05 });
  expect(readToolRetentionFile(w.configOf(project))).toBeGreaterThanOrEqual(34);
  runGc(w.base, { dryRun: false });
  const after = new CaptureStore({ home: w.dir, project });
  try { expect(after.rows()).toHaveLength(1); } finally { after.close(); }
});

test("#1114: a target below the current idle floor is refused before any write when the candidate settings change after the preview", () => {
  const w = world(), project = "github.com/a/quiet" /* sorts first */, at = new Date(Date.now() - 20 * 24 * HOUR + HOUR).toISOString();
  writeFileSync(join(w.base, "capture-config.json"), JSON.stringify({ retention_days: 365 }));
  const store = new CaptureStore({ home: w.dir, project }); store.append({ project, agent: "kimi", event: "Record", excerpt: "quiet row", at }); store.close();
  expect(previewSplit(w.base, { diskShare: 0.05 }).split.find(row => row.key === project)!.target).toMatchObject({ retentionDays: 57, toolRetentionDays: 34 });
  writeFileSync(join(w.base, "settings.json"), JSON.stringify({ "candidates.age_days": 38, "candidates.shown_grace_days": 7 }));
  expect(() => applySplit(w.base, { diskShare: 0.05 })).toThrow(/quiet now needs at least 65 authored and 34 tool days.*amem capacity apply --split/);
  for (const key of [A, B, project]) expect(existsSync(w.configOf(key))).toBe(false);
});

test("#1114: the exported capture writers use the home's own floor, for the home default and a shard file", () => {
  const w = world(), two = { cap_mb: 9, retention_days: 70, tool_retention_days: 14 };
  writeFileSync(join(w.base, "settings.json"), JSON.stringify({ "candidates.age_days": 60, "candidates.shown_grace_days": 7, "capture.retention_days": 67 }));
  const loose = join(w.dir, "loose.json");
  for (const file of [join(w.base, "capture-config.json"), w.configOf(A), loose]) {
    writeFileSync(file, JSON.stringify(two));
    expect(() => writeCaptureConfigFile(file, { retentionDays: 45 })).toThrow(file === loose ? /floor for .* is unknown.*amem capacity apply/ : /67-day authored floor/);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(two);
    writeCaptureConfigFile(file, { capMb: 8 });   // cap-only never needs the floor
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...two, cap_mb: 8 });
  }
  expect(() => writeCaptureConfig(dirname(w.configOf(A)), { retentionDays: 45 })).toThrow(/67-day authored floor/);
  expect(writeCaptureConfig(dirname(w.configOf(A)), { retentionDays: 67 }).retentionDays).toBe(67);
});
