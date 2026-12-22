import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { SETTINGS } from "../src/memory/settings-registry.ts";

// #1129 AC1: a registry constant read anywhere but the resolver fails this test. Each family task converts its readers and
// removes their lines from ALLOWED; the closing task (T13) leaves it empty. A new direct read fails until it goes through
// resolveSetting. The defining module's own declaration does not count; any further use there does.
const ALLOWED: readonly string[] = [
  "cli.ts:READ_BUDGET_MS",
  "cli.ts:SYNC_IF_DUE_DEADLINE_MS",
  "hook-spool.ts:CAPTURE_MAX_EXCERPT",
  "hooks.ts:HANDLER_MS",
  "hooks.ts:HOOK_CONTEXT_BYTES",
  "mcp-memory.ts:CANDIDATE_DB_BUSY_TIMEOUT_MS",
  "mcp-memory.ts:READ_BUDGET_MS",
  "memory/candidates.ts:CANDIDATE_DB_BUSY_TIMEOUT_MS",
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
  "memory/capture.ts:CAPTURE_BUSY_TIMEOUT_MS",
  "memory/capture.ts:CAPTURE_DEFAULT_CAP_MB",
  "memory/capture.ts:CAPTURE_DEFAULT_RETENTION_DAYS",
  "memory/capture.ts:CAPTURE_EVICT_MAX_MS",
  "memory/capture.ts:SPOOL_MAX_MS",
  "memory/cross-project.ts:READ_BUDGET_MS",
  "memory/doctor.ts:CAPTURE_STALE_MS",
  "memory/doctor.ts:OLD_SCRATCH_AGE_MS",
  "memory/doctor.ts:SESSION_COVERAGE_DAYS",
  "memory/doctor.ts:SYNC_STALE_MS",
  "memory/empty-shards.ts:CAPTURE_BUSY_TIMEOUT_MS",
  "memory/empty-shards.ts:EMPTY_SHARD_IDLE_MS",
  "memory/empty-shards.ts:RETIRED_GRACE_MS",
  "memory/import.ts:CAPTURE_MAX_EXCERPT",
  "memory/lifecycle-log.ts:MAX_LOG_BYTES",
  "memory/machine.ts:HANDLER_MS",
  "memory/metrics.ts:METRICS_MAX_BYTES",
  "memory/mutation.ts:MUTATION_BUSY_TIMEOUT_MS",
  "memory/read-deadline.ts:READ_BUDGET_MS",
  "memory/record-variant-log.ts:RECORD_VARIANTS_DAYS",
  "memory/record-variant-log.ts:RECORD_VARIANTS_MAX_BYTES",
  "memory/store.ts:MUTATION_BUSY_TIMEOUT_MS",
  "memory/store.ts:READ_BUDGET_MS",
  "memory/sync-cadence.ts:MAX_FAILURES",
  "memory/sync-cadence.ts:SYNC_BACKOFF_BASE_MS",
  "memory/sync-cadence.ts:SYNC_BACKOFF_CAP_MS",
  "memory/sync-cadence.ts:SYNC_INTERVAL_MS",
  "memory/sync-placement-activation-locks.ts:MUTATION_BUSY_TIMEOUT_MS",
  "memory/sync-placement-transport.ts:MUTATION_BUSY_TIMEOUT_MS",
  "session-recap.ts:HOOK_CONTEXT_BYTES",
];

const root = resolve(import.meta.dir, "../src");
function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out); else if (path.endsWith(".ts")) out.push(path);
  }
  return out;
}
// settings-file.ts is the hook-path reader for the capture keys (#1129 T5); re-export lines are not reads.
const resolverFiles = new Set(["memory/settings-registry.ts", "memory/settings.ts", "memory/settings-file.ts", "memory/goal-lease-settings.ts"]);
// `setting("key", CONSTANT)` is a resolver read (settings-file.ts, hook-settings.ts); the pairing test below checks each one.
const settingCalls = /\b(?:setting|hookSettings\(base\))\("([a-z_.]+)", ([A-Z_]+)\)/g;
// A plain named import is not a read either; its uses are what count. A renaming import still counts, so an alias cannot hide one.
const imports = /^import \{(?![^}]* as )[^}]*\} from "[^"]+";$/gm;
const reexports = /^export \{[^}]*\} from "[^"]+";$/gm;

export function directReads(): string[] {
  const files = sources(root).map(path => ({ rel: relative(root, path).split("\\").join("/"), text: readFileSync(path, "utf8") }));
  const found = new Set<string>();
  for (const def of SETTINGS) for (const constant of def.constants) {
    const [module, symbol] = constant.split(":") as [string, string];
    const pattern = new RegExp(`\\b${symbol}\\b`, "g");
    for (const file of files) {
      if (resolverFiles.has(file.rel)) continue;
      const uses = file.text.replace(reexports, "").replace(imports, "").replace(settingCalls, "").match(pattern)?.length ?? 0;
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

test("every setting(key, constant) read names a registry key and that key's own constant", () => {
  let calls = 0;
  for (const path of sources(root)) for (const [call, key, symbol] of readFileSync(path, "utf8").matchAll(settingCalls)) {
    calls++;
    const def = SETTINGS.find(entry => entry.key === key);
    expect(def?.constants.map(constant => constant.split(":")[1]), `${relative(root, path)}: ${call}`).toContain(symbol);
  }
  expect(calls).toBeGreaterThan(0);
});
