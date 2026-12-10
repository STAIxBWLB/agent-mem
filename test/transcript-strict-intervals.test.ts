import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendMetrics, readMetrics } from "../src/memory/metrics.ts";
import { transcriptTiming } from "../scripts/transcript-timing.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";

test("old metric rows remain readable and the 0.29 reader accepts new timing", async () => {
  const home = mkdtempSync(join(tmpdir(), "amem-metric-timing-"));
  try {
    const old = { at: "2026-01-01T00:00:00Z", kind: "hook" as const, wallMs: 2 };
    appendMetrics(home, [old, { ...old, transcriptTiming: { metricSampleAtMs: 12, killAtMs: 10, reapAtMs: 11 } }]);
    const current = { ...old, transcriptTiming: { metricSampleAtMs: 18, boundedWaitReturnAtMs: 14, workerExitObserved: 0 as const,
      tail: { workerAccounting: { startAtMs: 14, endAtMs: 15, userCpuUs: 5, systemCpuUs: 1 } } } };
    appendMetrics(home, [current]);
    const rows = readMetrics(home);
    expect(rows[2]).toEqual(current);
    expect(rows[0]).toEqual(old);
    appendMetrics(home, [{ at: old.at, kind: "mcp-phase", tool: "startup", wallMs: 4, rssMB: 50, peakRaised: true }]);
    const oldReader = await import("../node_modules/@staix/agent-mem-v0290/src/memory/metrics.ts");
    expect(oldReader.readMetrics(home)).toEqual(rows.map(row => ({ ...row, kind: "hook" as const })));
    expect(transcriptTiming(rows[0], undefined, 15)).toEqual({ paired: false, reason: "missing-or-outside-invocation" });
    expect(transcriptTiming(rows[1], rows[0], 15)).toEqual({ paired: true, killToReapMs: 1, reapToMetricSampleMs: 1,
      metricSampleToParentReturnUpperBoundMs: 3, missing: [] });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("missing, stale, invalid or out-of-order marks do not invent an interval", () => {
  const base = { at: "2026-01-01T00:00:00Z", kind: "hook" as const };
  expect(transcriptTiming({ ...base, transcriptTiming: { metricSampleAtMs: 16 } }, undefined, 15).paired).toBe(false);
  const stale = { ...base, transcriptTiming: { metricSampleAtMs: 12 } };
  expect(transcriptTiming(stale, stale, 15)).toEqual({ paired: false, reason: "unchanged-metric" });
  expect(transcriptTiming({ ...base, transcriptTiming: { metricSampleAtMs: 12, killAtMs: 14, reapAtMs: 11 } }, undefined, 15))
    .toEqual({ paired: true, killToReapMs: null, reapToMetricSampleMs: 1, metricSampleToParentReturnUpperBoundMs: 3, missing: ["kill"] });
  expect(transcriptTiming({ ...base, transcriptTiming: { metricSampleAtMs: 12 } }, undefined, 15))
    .toEqual({ paired: true, killToReapMs: null, reapToMetricSampleMs: null, metricSampleToParentReturnUpperBoundMs: 3, missing: ["kill", "reap"] });
});

test("a real hook metric pairs with its own spawn and return", async () => {
  const f = hookFixture();
  try {
    await f.seed();
    const previous = readMetrics(f.base).filter(row => row.kind === "hook").at(-1);
    const started = performance.now();
    const result = f.run("Stop");
    const wall = performance.now() - started;
    expect(result.exitCode).toBe(0);
    const metric = readMetrics(f.base).filter(row => row.kind === "hook").at(-1);
    expect(transcriptTiming(metric, previous, wall).paired).toBe(true);
  } finally { f.close(); }
});

test("bounded wait provenance and valid wall/CPU samples pair independently of legacy marks", () => {
  const observation = { at: "2026-01-01T00:00:00Z", kind: "hook" as const, transcriptTiming: {
    killAtMs: 10, boundedWaitReturnAtMs: 20, workerExitObserved: 0 as const, metricSampleAtMs: 29,
    tail: {
      workerAccounting: { startAtMs: 20, endAtMs: 22, userCpuUs: 10, systemCpuUs: 3 },
      captureReturn: { startAtMs: 21, endAtMs: 24, userCpuUs: 10, systemCpuUs: 3 },
      recordIdentity: { startAtMs: 22, endAtMs: 24, userCpuUs: -1, systemCpuUs: 0 },
      stdinCancel: { startAtMs: 24, endAtMs: 26, userCpuUs: 50, systemCpuUs: 4 },
      selfRss: { startAtMs: 26, endAtMs: 30, userCpuUs: 10, systemCpuUs: 3 },
    },
  } };
  const expected = {
    paired: true, killToBoundedWaitReturnMs: 10, boundedWaitReturnToMetricSampleMs: 9,
    workerExitObserved: 0 as const, metricSampleToParentReturnUpperBoundMs: 1, missing: [],
    phases: {
      workerAccounting: { wallMs: 2, userCpuUs: 10, systemCpuUs: 3 },
      stdinCancel: { wallMs: 2, userCpuUs: 50, systemCpuUs: 4 },
    },
  };
  expect(transcriptTiming(observation, undefined, 30)).toEqual(expected);
  expect(transcriptTiming({ ...observation, transcriptTiming: { ...observation.transcriptTiming, workerExitObserved: 1 } }, undefined, 30))
    .toEqual({ ...expected, workerExitObserved: 1 as const });
});

test("Stop and SessionEnd publish all six parent-only phases for a transcript", async () => {
  const f = hookFixture();
  try {
    await f.seed();
    const transcript = join(f.root, "transcript.jsonl");
    writeFileSync(transcript, '{"type":"ai-title","aiTitle":"timing fixture"}\n');
    for (const event of ["Stop", "SessionEnd"]) {
      const previous = readMetrics(f.base).filter(row => row.kind === "hook").at(-1);
      const started = performance.now();
      const result = f.runFunctional(event, { transcript_path: transcript });
      expect(result.exitCode).toBe(0);
      const sample = readMetrics(f.base).filter(row => row.kind === "hook").at(-1)!;
      expect(sample.transcriptTiming?.reapAtMs).toBeUndefined();
      expect(transcriptTiming(sample, previous, performance.now() - started)).toMatchObject({
        paired: true, workerExitObserved: 1, phases: Object.fromEntries(
          ["workerAccounting", "captureReturn", "recordIdentity", "stdinCancel", "recordVariant", "selfRss"]
            .map(phase => [phase, { wallMs: expect.any(Number), userCpuUs: expect.any(Number), systemCpuUs: expect.any(Number) }]),
        ),
      });
    }
  } finally { f.close(); }
});
