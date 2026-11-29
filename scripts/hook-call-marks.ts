/**
 * #698 T1: the literal anchors and the instrumenter the measure-hook-calls preload loads into each hook call.
 * Kept free of store and fixture imports so loading it adds as little as possible to the measured runtime start.
 */
import { hookStageAnchors, instrumentHookStageSource, type HookStageFile } from "../test/fakes/hook-stage-preload.ts";

/** Extra literal anchors for stages the shared table does not mark. Each must occur exactly once. */
export const callAnchors: Record<string, [string, string][]> = {
  "src/hooks.ts": [
    ["intake-start", "    const reader = Bun.stdin.stream().getReader();"],
    ["stage-start", "  try { pending = await stageHookCapture(event, input, { ...options, base, deferAtCapacity: true }); }\n  catch (error) {\n    if (!(error instanceof HookSpoolFull)) throw error;"],
    ["stage-done", "  if (!pending) {\n    if (result) return { ...result, pending: false };"],
  ],
  "src/hook-spool.ts": [
    ["screen-start", "  if (!await policy.screen(input)) return undefined;\n  const value = structuredClone(input)"],
    ["screen-done", "  return publishCapture(event, capture, { ...options, cwd, base });"],
  ],
};

export function instrument(file: string, source: string): string {
  let contents = file in hookStageAnchors ? instrumentHookStageSource(file as HookStageFile, source) : source;
  for (const [name, needle] of callAnchors[file] ?? []) {
    const count = contents.split(needle).length - 1;
    if (count !== 1) throw new Error(`hook call anchor ${name} in ${file}: expected exactly once, found ${count}; update callAnchors in scripts/hook-call-marks.ts to the current source and rerun`);
    contents = contents.replace(needle, `globalThis.__amemHookStage('${name}');` + needle);
  }
  return contents;
}

export const instrumentedFiles = (): string[] => [...new Set([...Object.keys(hookStageAnchors), ...Object.keys(callAnchors)])];
