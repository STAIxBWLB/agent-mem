import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installRuntimeFixtures } from "./fakes/runtime-dependencies.ts";

test("isolated real prune writer target placement and proof mutants fail the frozen compatibility gate", () => {
  const root = mkdtempSync(join(tmpdir(), "amem-isolated-writer-mutants-"));
  try {
    mkdirSync(join(root, "src", "memory"), { recursive: true }); mkdirSync(join(root, "test", "fixtures"), { recursive: true }); mkdirSync(join(root, "tmp"));
    // This explicit small list mirrors the fixture's import closure; only the pinned dependency runtime files are added.
    for (const name of ["store", "curated-proof", "curated-revision", "read-deadline", "recap-scratch", "task-group", "formats", "purge-intent", "live-state", "note-expiry", "goal-lease-settings", "sqlite-wal", "index-file", "machine", "generation", "profile-marker-cache", "profile-lock-diagnostic", "profile-lock-inspection", "sync-placement-remote-adoption-format", "sync-placement-remote-stage", "sync-placement-remote-refusal", "generation-index", "inspection-bound", "inspection-stream", "bridge", "platform", "mutation", "home", "prune", "prune-input", "store-project-scope", "ops-contract", "migrate", "screen", "search-fts", "search-score", "capture", "capture-brief-files", "capture-input", "capture-internal", "capture-plan", "capture-windows", "settings-file", "wait-settings", "shard", "aliases", "lifecycle", "lifecycle-log", "reader-lease", "shard-bridge", "config", "policy", "private-spans", "project", "style", "cli-attribution", "public-prune-inputs", "public-prune-input-chain", "binding-read-set", "public-prune-view", "public-prune-witness", "shard-sync-format", "sync-placement-yield", "sync-placement-format", "sync-placement-guard", "lazy-module", "hook-settings", "settings-path", "sync-placement-activation-path", "sync-placement-active", "home-identity", "sync-placement-plan", "sync-placement-journal-format", "sync-placement-batch-intent", "sync-placement-bound", "sync-placement-checkpoint-format", "sync-placement-checkpoint-storage", "sync-placement-journal-storage", "sync-placement-projection", "sync-placement-publication-plan", "sync-placement-realm-attribution", "sync-placement-realm-effective", "sync-placement-realm-extension-format", "sync-placement-realm-extension-storage", "sync-placement-realm-intent-format", "sync-placement-realm-intent-storage", "sync-placement-realm-pending", "sync-placement-realm-proof", "sync-placement-realm-torn", "sync-placement-writer-history", "sync-placement-writer-revision-format", "sync-placement-writers", "sync-screen", "curated-cache-state", "preference-brief", "metrics"]) writeFileSync(join(root, "src", "memory", `${name}.ts`), readFileSync(new URL(`../src/memory/${name}.ts`, import.meta.url)));
    for (const name of ["brief-curated.ts", "brief-capture.ts", "brief-cache.ts", "brief-result.ts", "hook-record.ts", "hook-resources.ts"]) writeFileSync(join(root, "src", name), readFileSync(new URL(`../src/${name}`, import.meta.url)));
    installRuntimeFixtures(root);
    writeFileSync(join(root, "test", "generation-replay.test.ts"), readFileSync(new URL("./generation-replay.test.ts", import.meta.url)));
    writeFileSync(join(root, "test", "fixtures", "generation-prune.json"), readFileSync(new URL("./fixtures/generation-prune.json", import.meta.url)));
    const run = () => Bun.spawnSync([process.execPath, "test", "test/generation-replay.test.ts", "--test-name-pattern", "real generation prune writer matches"], {
      cwd: root, stdout: "pipe", stderr: "pipe", timeout: 10000, env: { ...process.env, TMPDIR: join(root, "tmp"), AGENTHUB_HOME: join(root, "default"), AMEM_HOME: join(root, "default", "memory") },
    });
    const positive = run();
    expect(positive.exitCode, new TextDecoder().decode(positive.stderr)).toBe(0); // Positive control prevents an import/setup failure from masquerading as a caught mutant.
    const path = join(root, "src", "memory", "prune.ts"), original = readFileSync(path, "utf8");
    const mutants = [
      ['const target: PruneTarget = { id, rowHash:', 'const target: PruneTarget = { id: "f".repeat(32), rowHash:'],
      ['if (!auth.policy) return "local";', 'if (!auth.policy) return "synced";'],
      ['rowHash: pruneRowHash(basis) } };', 'rowHash: "0".repeat(64) } };'],
    ];
    for (const [before, after] of mutants) {
      expect(original.split(before!).length).toBe(2);
      writeFileSync(path, original.replace(before!, after!));
      const result = run(), output = new TextDecoder().decode(result.stderr);
      expect(result.exitCode).toBe(1);
      expect(output).toContain("(fail) real generation prune writer matches");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
