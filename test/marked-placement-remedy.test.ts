import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CaptureStore } from "../src/memory/capture.ts";
import { memoryProjectKey } from "../src/memory/project.ts";
import { shardDir } from "../src/memory/shard.ts";
import { installSyntheticRealm } from "./fakes/sync-placement-inventory.ts";
import { createPlacementInspectionFixture, inspectionGit } from "./fakes/sync-placement-inspection.ts";

test("#880: a marked historical graph keeps only the placement diagnosis and remedy", async () => {
  const f = await createPlacementInspectionFixture();
  try {
    const name = "unlisted-private-fixture", cwd = join(f.root, name), text = "NEVER_PUBLIC_fixture_row";
    mkdirSync(cwd);
    inspectionGit(cwd, "init", "-q");
    inspectionGit(cwd, "remote", "add", "origin", `https://example.test/placement/${name}.git`);
    const project = memoryProjectKey(cwd), capture = new CaptureStore({ memoryDir: f.home, project, cwd });
    try { capture.append({ project, agent: "test", event: "tool", excerpt: text }); } finally { capture.close(); }
    const graph = (marked: boolean, home = f.home, options: string[] = []) => {
      const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../bin/amem.js"), "graph", "mem:" + "a".repeat(32), ...options], {
        cwd, env: { PATH: process.env.PATH, HOME: f.root, AMEM_HOME: home, ...(marked ? { CODEX_THREAD_ID: "fixture" } : {}) },
        stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000,
      });
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout.toString()).toBe("");
      const message = result.stderr.toString().trim();
      for (const hidden of [name, project, cwd, f.home, text]) expect(message).not.toContain(hidden);
      return message;
    };
    const historical = ["--as-of", "2026-01-01T00:00:00.000Z"];
    // For a capture-only key the person handler intentionally falls back to the user shard.
    expect(graph(false, f.home, historical)).toContain("no memory entry");
    expect(graph(true, f.home, historical)).toContain("read_failed");
    expect(existsSync(join(shardDir(f.home, project), "generation.json"))).toBe(false);
    installSyntheticRealm(f.home, f.generation, project);
    const ordinary = graph(false, f.home, historical);
    expect(ordinary).toContain("class=curated-unadmitted");
    const routed = graph(true);
    expect(routed).toContain("--admit <project> --dry-run");
    const bad = join(f.root, "not-a-memory-home");
    writeFileSync(bad, text);
    const failed = graph(true, bad, historical);
    expect(failed).toContain("read_failed");
    expect(failed).not.toContain(bad);
    expect(failed).not.toContain("--admit");
    for (const options of [historical, [...historical, "--json"]]) {
      const message = graph(true, f.home, options);
      expect(message).toBe(routed);
      expect(message).toContain("class=curated-unadmitted");
    }
  } finally { f.close(); }
}, 60_000);
