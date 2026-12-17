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
      writeFileSync(cfg, JSON.stringify({ briefBytes: budget }));
      const run = start();
      if (!run.stdout.length) return undefined;
      const context = JSON.parse(run.stdout.toString()).hookSpecificOutput.additionalContext as string;
      return context.split("\n").filter(line => line.startsWith('{"section":"capture"'))
        .map(line => (JSON.parse(line) as { data: { excerpt: string } }).data.excerpt);
    };
    // One SessionStart per sibling captures them one at a time; equal timestamps then tie-break by row id.
    // The first assertion pins the A, B, A order this test needs, so a changed order fails instead of passing vacuously.
    for (const [session, content] of [["a1", "same recap"], ["z2", "other recap"], ["b3", "same recap"]]) {
      writeFileSync(join(f.root, session + ".jsonl"), JSON.stringify({ type: "system", subtype: "away_summary", timestamp: at, cwd: f.cwd, content }) + "\n");
      start();
    }
    const full = rows(4096)!;
    expect(full).toEqual(["same recap", "other recap", "same recap"]);
    const kept: string[][] = [];
    for (let budget = 900; budget <= 1200; budget += 15) {
      const retained = rows(budget);
      if (!retained) continue;
      expect(retained).toEqual(full.slice(0, retained.length));
      kept.push(retained);
    }
    // Some budget keeps exactly two of the three rows: the reserved copy and the distinct sibling.
    expect(kept.some(retained => retained.length === 2)).toBe(true);
  } finally { f.close(); }
});
