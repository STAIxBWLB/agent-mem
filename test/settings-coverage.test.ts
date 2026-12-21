import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { SETTINGS } from "../src/memory/settings-registry.ts";

// #1129 AC1: a registry constant read anywhere but the resolver fails this test. Each family task converts its readers and
// removes their lines from ALLOWED; the closing task (T13) leaves it empty. A new direct read fails until it goes through
// resolveSetting. The defining module's own declaration does not count; any further use there does.
const ALLOWED: readonly string[] = [
  "cli.ts:DECAY_DEFAULT_DAYS",
  "cli.ts:READ_BUDGET_MS",
  "cli.ts:SYNC_IF_DUE_DEADLINE_MS",
  "hook-spool.ts:CAPTURE_MAX_EXCERPT",
  "hooks.ts:HANDLER_MS",
  "hooks.ts:HOOK_CONTEXT_BYTES",
  "index.ts:CANDIDATE_DB_BUSY_TIMEOUT_MS",
  "index.ts:CANDIDATE_RETENTION",
  "index.ts:COUNTER_RETENTION",
  "index.ts:DEFAULT_LEASE_MS",
  "mcp-memory.ts:CANDIDATE_DB_BUSY_TIMEOUT_MS",
  "mcp-memory.ts:READ_BUDGET_MS",
  "memory/candidate-pending.ts:CANDIDATE_AGE_MS",
  "memory/candidate-pending.ts:CANDIDATE_DUE_MS",
  "memory/candidates.ts:CANDIDATE_DB_BUSY_TIMEOUT_MS",
  "memory/candidates.ts:CANDIDATE_RETENTION",
  "memory/candidates.ts:COUNTER_RETENTION",
  "memory/capacity.ts:ACTIVITY_FLOOR",
  "memory/capacity.ts:ACTIVITY_HALF_LIFE_DAYS",
  "memory/capacity.ts:CAPTURE_DEFAULT_CAP_MB",
  "memory/capacity.ts:CAPTURE_DEFAULT_RETENTION_DAYS",
  "memory/capacity.ts:GROWTH_DAYS",
  "memory/capacity.ts:PROJECT_DAYS",
  "memory/capacity.ts:RETENTION_CEILING_DAYS",
  "memory/capacity.ts:SPLIT_HORIZON_DAYS",
  "memory/capacity.ts:SPLIT_RETENTION_FLOOR_DAYS",
  "memory/capture-export.ts:CAPTURE_MAX_EXCERPT",
  "memory/capture-export.ts:CAPTURE_MAX_PATHS",
  "memory/capture-input.ts:CAPTURE_MAX_EXCERPT",
  "memory/capture-input.ts:CAPTURE_MAX_PATHS",
  "memory/capture-prune.ts:CAPTURE_EVICT_MAX_MS",
  "memory/capture-windows.ts:CAPTURE_DEFAULT_TOOL_RETENTION_DAYS",
  "memory/capture-windows.ts:CAPTURE_SHORT_TERM_AUTHORED_DAYS",
  "memory/capture.ts:CAPTURE_BUSY_TIMEOUT_MS",
  "memory/capture.ts:CAPTURE_DEFAULT_CAP_MB",
  "memory/capture.ts:CAPTURE_DEFAULT_RETENTION_DAYS",
  "memory/capture.ts:CAPTURE_EVICT_MAX_MS",
  "memory/capture.ts:CAPTURE_MAX_EXCERPT",
  "memory/capture.ts:CAPTURE_MAX_PATHS",
  "memory/capture.ts:SPOOL_MAX_MS",
  "memory/consolidate.ts:CANDIDATE_RETENTION",
  "memory/cross-project.ts:READ_BUDGET_MS",
  "memory/decay-review.ts:DECAY_DEFAULT_DAYS",
  "memory/doctor.ts:CAPTURE_STALE_MS",
  "memory/doctor.ts:OLD_SCRATCH_AGE_MS",
  "memory/doctor.ts:SESSION_COVERAGE_DAYS",
  "memory/doctor.ts:SYNC_STALE_MS",
  "memory/empty-shards.ts:CAPTURE_BUSY_TIMEOUT_MS",
  "memory/empty-shards.ts:EMPTY_SHARD_IDLE_MS",
  "memory/empty-shards.ts:RETIRED_GRACE_MS",
  "memory/external-import.ts:EXTERNAL_IMPORT_LIMITS",
  "memory/import.ts:CAPTURE_MAX_EXCERPT",
  "memory/lifecycle-log.ts:MAX_LOG_BYTES",
  "memory/machine.ts:HANDLER_MS",
  "memory/metrics.ts:METRICS_MAX_BYTES",
  "memory/mutation.ts:MUTATION_BUSY_TIMEOUT_MS",
  "memory/read-deadline.ts:READ_BUDGET_MS",
  "memory/record-variant-log.ts:RECORD_VARIANTS_DAYS",
  "memory/record-variant-log.ts:RECORD_VARIANTS_MAX_BYTES",
  "memory/search-score.ts:CAPTURE_CONVERSATION_WEIGHT",
  "memory/search-score.ts:CAPTURE_RECORD_WEIGHT",
  "memory/search-score.ts:MONTH_DAYS",
  "memory/store.ts:DEFAULT_LEASE_MS",
  "memory/store.ts:MUTATION_BUSY_TIMEOUT_MS",
  "memory/store.ts:READ_BUDGET_MS",
  "memory/sync-cadence.ts:MAX_FAILURES",
  "memory/sync-cadence.ts:SYNC_BACKOFF_BASE_MS",
  "memory/sync-cadence.ts:SYNC_BACKOFF_CAP_MS",
  "memory/sync-cadence.ts:SYNC_INTERVAL_MS",
  "memory/sync-placement-activation-locks.ts:MUTATION_BUSY_TIMEOUT_MS",
  "memory/sync-placement-transport.ts:MUTATION_BUSY_TIMEOUT_MS",
  "session-recap.ts:HOOK_CONTEXT_BYTES",
  "ui/plugin.ts:DECAY_DEFAULT_DAYS",
];

const root = resolve(import.meta.dir, "../src");
function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out); else if (path.endsWith(".ts")) out.push(path);
  }
  return out;
}
const resolverFiles = new Set(["memory/settings-registry.ts", "memory/settings.ts"]);

export function directReads(): string[] {
  const files = sources(root).map(path => ({ rel: relative(root, path).split("\\").join("/"), text: readFileSync(path, "utf8") }));
  const found = new Set<string>();
  for (const def of SETTINGS) for (const constant of def.constants) {
    const [module, symbol] = constant.split(":") as [string, string];
    const pattern = new RegExp(`\\b${symbol}\\b`, "g");
    for (const file of files) {
      if (resolverFiles.has(file.rel)) continue;
      const uses = file.text.match(pattern)?.length ?? 0;
      if (uses > (basename(file.rel) === module ? 1 : 0)) found.add(`${file.rel}:${symbol}`);
    }
  }
  return [...found].sort();
}

test("every registry constant is declared in the module it names", () => {
  const files = new Map(sources(root).map(path => [basename(path), readFileSync(path, "utf8")]));
  for (const def of SETTINGS) for (const constant of def.constants) {
    const [module, symbol] = constant.split(":") as [string, string];
    expect(files.get(module) ?? "", `${def.key}: ${constant}`).toMatch(new RegExp(`export const [^;]*\\b${symbol}\\b`));
  }
});

test("registry constants are read only through the resolver, apart from the shrinking allowlist", () => {
  const reads = directReads();
  expect(reads.filter(read => !ALLOWED.includes(read)), "new direct reads: route them through resolveSetting").toEqual([]);
  expect(ALLOWED.filter(read => !reads.includes(read)), "converted reads: remove them from ALLOWED").toEqual([]);
});
