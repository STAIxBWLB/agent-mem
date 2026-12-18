import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { readBriefCache } from "../src/brief-cache.ts";
import { buildCaptureBriefCache } from "../src/brief-capture.ts";
import { readMetrics } from "../src/memory/metrics.ts";
import type { HookReceipt } from "../src/hooks.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { captureSessionKey } from "../src/memory/capture-input.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";

test("#1015 Claude startup shows only the Korean recap retained in model context", () => {
  const f = hookFixture();
  try {
    // Leave work and curated data empty and keep the default Record instruction.
    const { base, project, cwd } = f;
    // Each excerpt is 332 UTF-8 bytes before the hook adds its JSON envelope.
    const excerpts = ["검색", "편집", "복원"].map(topic => `${topic} 기능을 확인했습니다. `.repeat(9).trim());
    const store = new CaptureStore({ memoryDir: base, project, cwd });
    try {
      const now = Date.now();
      for (const [index, excerpt] of excerpts.entries()) {
        store.append({ project, agent: "claude", event: "Recap", excerpt, paths: [],
          session: captureSessionKey(`prior-${index}`), at: new Date(now - index * 1000).toISOString() });
      }
      buildCaptureBriefCache(store, { base, project, cwd, builtThrough: store.briefCommitId });
      expect(readBriefCache({ directory: store.dir, project, section: "capture" }, 2)?.rows).toHaveLength(3);
    } finally { store.close(); }

    const start = (showSessionRecap: boolean): NonNullable<HookReceipt["output"]> => {
      writeFileSync(join(base, "amem.config.json"), JSON.stringify({ showSessionRecap }));
      const result = f.runFunctional("SessionStart", { source: "startup", session_id: "current" });
      expect(result.exitCode).toBe(0);
      return JSON.parse(result.stdout.toString());
    };
    const off = start(false), on = start(true);
    expect(off.systemMessage).toBeUndefined();
    const samples = readMetrics(base).filter(row => row.kind === "hook");
    expect(samples).toHaveLength(2);
    expect(samples[0]).toMatchObject({ recapShown: 0, recapSkip: "off" });
    expect(samples[1]?.recapShown).toBe(1);
    expect(samples[1]).not.toHaveProperty("recapSkip");
    const context = on.hookSpecificOutput.additionalContext;
    expect(Buffer.from(context)).toEqual(Buffer.from(off.hookSpecificOutput.additionalContext));
    const retained = context.split("\n").filter(line => line.startsWith("{"))
      .map(line => JSON.parse(line)).filter(row => row.section === "capture" && row.data.event === "Recap")
      .map(row => row.data.excerpt);
    expect(retained).toEqual([excerpts[0]]);
    expect(on.systemMessage).toBe("Recent session recaps\n- " + retained[0]);
  } finally { f.close(); }
});
