import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadAmemConfig } from "../src/memory/config.ts";
import { readCaptureConfig } from "../src/memory/capture.ts";
import { shardWindowDays } from "../src/memory/capture-windows.ts";
import { SETTINGS } from "../src/memory/settings-registry.ts";
import { AFTER_066, SETTINGS_FILE, settingsPath } from "../src/memory/settings.ts";

// #1129 D1 / R7: a home holding the new settings file stays readable by the existing reader paths for amem.config.json and the
// capture configs, without refusal, and none of them parse it. The released-amem check against the pinned host is T13.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("the existing readers ignore settings.json, even one they could not parse", () => {
  const base = mkdtempSync(join(tmpdir(), "amem-settings-n1-")), shard = join(base, "shard");
  roots.push(base);
  mkdirSync(shard);
  writeFileSync(join(base, "amem.config.json"), JSON.stringify({ capture: { capMb: 64, retentionDays: 50 } }));
  writeFileSync(join(base, "capture-config.json"), JSON.stringify({ tool_retention_days: 10, retention_days: 40 }));
  const before = { machine: loadAmemConfig(base).config, capture: readCaptureConfig(shard, base), windows: shardWindowDays(shard, base) };
  // Keys an older amem.config.json reader refuses, plus a key unknown even to this release: no current reader may look.
  writeFileSync(settingsPath(base), JSON.stringify({ "capture.retention_days": 90, "decay.days": 5, "from.a.later.release": 1 }));
  expect(loadAmemConfig(base).config).toEqual(before.machine);
  expect(readCaptureConfig(shard, base)).toEqual(before.capture);
  expect(shardWindowDays(shard, base)).toEqual(before.windows);
});

test("only the resolver names the settings file in the memory code", () => {
  const root = resolve(import.meta.dir, "../src/memory"), users: string[] = [];
  const walk = (dir: string) => { for (const name of readdirSync(dir)) { const path = join(dir, name); if (statSync(path).isDirectory()) walk(path); else if (path.endsWith(".ts") && readFileSync(path, "utf8").includes(`"${SETTINGS_FILE}"`)) users.push(path.slice(root.length + 1)); } };
  walk(root);
  expect(users.sort()).toEqual(["settings-file.ts", "settings-path.ts"]); // host setup files (setup-*.ts) name their agents' own settings.json, not the memory home
});

// Released 0.66.0 list --json accepted capture.tool_retention_days alone (exit 0)
// and refused the same file plus ui.undo_ms (exit 1). Freeze its SETTING_BOUNDS here.
test("D14 every registry key is known to 0.66.0 or explicitly marked for the preview warning", () => {
  const released = `
    brief.bytes brief.handoff_bytes brief.intent_bytes brief.session_pages
    brief.session_tokens brief.work_bytes candidates.age_days candidates.busy_timeout_ms
    candidates.due_days candidates.retention_count candidates.retention_days candidates.shown_grace_days
    capacity.activity_floor capacity.activity_half_life_days capacity.disk_share capacity.growth_days
    capacity.hook_p95_ms capacity.hook_rss_mb capacity.retention_ceiling_days capacity.split_horizon_days
    capacity.split_retention_floor_days capture.age_out_notice_days capture.busy_timeout_ms capture.cap_mb
    capture.evict_max_ms capture.max_excerpt capture.max_paths capture.retention_days
    capture.spool_drain_ms capture.tool_retention_days capture_export.max_output_bytes capture_export.max_rows
    counters.retention_count counters.retention_days decay.days doctor.capture_stale_ms
    doctor.old_scratch_age_ms doctor.session_coverage_days doctor.sync_stale_ms empty_shards.idle_ms
    empty_shards.retired_grace_ms evidence.default_bytes evidence.default_limit gc.batches
    goal.lease_ms hook.context_bytes hook.handler_ms import.claude_mem_limit
    import.max_candidates_per_run import.max_depth import.max_file_bytes import.max_files
    ingest.max_depth ingest.max_files ingest.max_records list.limit
    mcp.idle_exit_ms metrics.max_bytes project.export_page_limit ranking.conversation_weight
    ranking.month_days ranking.record_weight ranking.tier_capture_weight ranking.tier_default_weight
    ranking.tier_long_weight read.budget_ms recall.default_limit recall.max_limit
    review.list_limit review.recheck_days review.targets_limit review.unused_days
    review.unused_rendered review_import.decided_days search.limit sqlite.busy_timeout_ms
    store.list_limit sync.backoff_base_ms sync.backoff_cap_ms sync.if_due_deadline_ms
    sync.interval_ms sync.max_failures usage.limit vault_candidates.limit
  `.trim().split(/\s+/);
  expect(SETTINGS.map(def => def.key).sort()).toEqual([...released, ...AFTER_066].sort());
});

const previous = process.env.AMEM_PREV_ROOT;
if (previous && JSON.parse(readFileSync(join(previous, "package.json"), "utf8")).version === "0.66.0") {
  test("D14 published 0.66.0 reads known settings and refuses a later key", () => {
    const root = mkdtempSync(join(tmpdir(), "amem-settings-066-")), base = join(root, "memory");
    roots.push(root);
    mkdirSync(base);
    for (const newer of [false, true]) {
      writeFileSync(settingsPath(base), JSON.stringify({ "capture.tool_retention_days": 30, ...(newer && { "ui.undo_ms": 5000 }) }));
      const result = Bun.spawnSync([process.execPath, resolve(previous, "bin/amem.js"), "list", "--json"], {
        cwd: root, env: { HOME: root, AMEM_HOME: base, AGENTHUB_HOME: join(root, "hub"), PATH: process.env.PATH },
      });
      expect(result.exitCode).toBe(newer ? 1 : 0);
      if (newer) expect(result.stderr.toString()).toContain('unknown key "ui.undo_ms"');
    }
  });
}
