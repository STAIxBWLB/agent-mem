import type { MetricSample, TranscriptTailPhase } from "../src/memory/metrics.ts";

const tailPhases = ["workerAccounting", "captureReturn", "recordIdentity", "stdinCancel", "recordVariant", "selfRss"] as const satisfies readonly TranscriptTailPhase[];
const validCpu = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000;

/** Each timing mark is child-relative; the previous row prevents a stale metric being paired. */
export function transcriptTiming(metric: MetricSample | undefined, previous: MetricSample | undefined, outerWallMs: number) {
  const timing = metric?.transcriptTiming;
  const valid = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= outerWallMs;
  if (metric && previous && JSON.stringify(metric) === JSON.stringify(previous)) return { paired: false, reason: "unchanged-metric" as const };
  if (!timing || !Number.isFinite(outerWallMs) || !valid(timing.metricSampleAtMs)) return { paired: false, reason: "missing-or-outside-invocation" as const };
  const metricAt = timing.metricSampleAtMs;
  const returnAt = timing.boundedWaitReturnAtMs ?? timing.reapAtMs;
  const reap = valid(returnAt) && returnAt <= metricAt ? returnAt : undefined;
  const kill = valid(timing.killAtMs) && reap !== undefined && timing.killAtMs <= reap ? timing.killAtMs : undefined;
  const killToReturnMs = kill === undefined || reap === undefined ? null : reap - kill;
  const returnToMetricMs = reap === undefined ? null : metricAt - reap;
  const metricSampleToParentReturnUpperBoundMs = outerWallMs - metricAt;
  if (timing.boundedWaitReturnAtMs === undefined) return {
    paired: true, killToReapMs: killToReturnMs, reapToMetricSampleMs: returnToMetricMs,
    metricSampleToParentReturnUpperBoundMs, missing: [...(kill === undefined ? ["kill"] : []), ...(reap === undefined ? ["reap"] : [])],
  };
  const phases: Partial<Record<TranscriptTailPhase, { wallMs: number; userCpuUs: number; systemCpuUs: number }>> = {};
  let previousEnd = reap;
  for (const phase of tailPhases) {
    const sample = timing.tail?.[phase];
    if (previousEnd === undefined || !sample || !valid(sample.startAtMs) || !valid(sample.endAtMs) ||
        sample.startAtMs < previousEnd || sample.endAtMs < sample.startAtMs || sample.endAtMs > metricAt ||
        !validCpu(sample.userCpuUs) || !validCpu(sample.systemCpuUs)) continue;
    phases[phase] = { wallMs: sample.endAtMs - sample.startAtMs, userCpuUs: sample.userCpuUs, systemCpuUs: sample.systemCpuUs };
    previousEnd = sample.endAtMs;
  }
  const observed = timing.workerExitObserved;
  return {
    paired: true, killToBoundedWaitReturnMs: killToReturnMs, boundedWaitReturnToMetricSampleMs: returnToMetricMs,
    workerExitObserved: reap !== undefined && (observed === 0 || observed === 1) ? observed : null,
    phases, metricSampleToParentReturnUpperBoundMs,
    missing: [...(kill === undefined ? ["kill"] : []), ...(reap === undefined ? ["boundedWaitReturn"] : [])],
  };
}
