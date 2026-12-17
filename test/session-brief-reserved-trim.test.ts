import { test, expect } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hookFixture } from "./fakes/hooks-fixture.ts";

// #1011: sibling summaries with the same timestamp and excerpt render to byte-identical lines. When a late
// header increase forces the over-limit trim, it must keep the reserved (first) copy and remove the last
// unreserved row, so the retained rows are always a prefix of the untrimmed order.
test("#1011 the over-limit trim keeps the reserved summary and drops the last row, even when lines are equal", () => {
  const f = hookFixture();
  try {
    const cfg = join(f.base, "amem.config.json"), at = new Date().toISOString();
    mkdirSync(f.base, { recursive: true });
    const start = () => f.runFunctional("SessionStart", { source: "startup", session_id: "new", transcript_path: join(f.root, "new.jsonl") });
    const rows = (budget: number) => {
      writeFileSync(cfg, JSON.stringify({ briefBytes: budget, showSessionRecap: true }));
      const run = start();
      expect(run.exitCode).toBe(0);
      if (!run.stdout.length) return undefined;
      const output = JSON.parse(run.stdout.toString()) as { systemMessage?: string; hookSpecificOutput: { additionalContext: string } };
      const context = output.hookSpecificOutput.additionalContext.split("\n").filter(line => line.startsWith('{"section":"capture"'))
        .map(line => (JSON.parse(line) as { data: { excerpt: string } }).data.excerpt);
      const shown = (output.systemMessage ?? "").split("\n").filter(line => line.startsWith("- ")).map(line => line.slice(2));
      return { context, shown };
    };
    // Equal timestamps order siblings by session hash. The first assertion pins the A, B, A order this test
    // needs, so a changed order fails instead of passing vacuously.
    for (const [session, content] of [["a1", "same recap"], ["z2", "other recap"], ["b3", "same recap"]]) {
      writeFileSync(join(f.root, session + ".jsonl"), JSON.stringify({ type: "system", subtype: "away_summary", timestamp: at, cwd: f.cwd, content }) + "\n");
    }
    const full = rows(4096)!;
    expect(full.context).toEqual(["same recap", "other recap", "same recap"]);
    const kept: string[][] = [];
    for (let budget = 900; budget <= 1200; budget += 15) {
      const retained = rows(budget);
      if (!retained) continue;
      expect(retained.context).toEqual(full.context.slice(0, retained.context.length));
      // The recap display (#1001) shows only retained rows, one per retained line.
      expect(retained.shown).toEqual(full.shown.slice(0, retained.shown.length));
      kept.push(retained.context);
    }
    // Some budget keeps exactly two of the three rows: the reserved copy and the distinct sibling.
    expect(kept).toContainEqual(["same recap", "other recap"]);
  } finally { f.close(); }
});
