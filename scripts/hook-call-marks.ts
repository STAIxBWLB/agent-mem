/**
 * #698 T1: the literal anchors and the instrumenter the measure-hook-calls preload loads into each hook call.
 * Kept free of store and fixture imports so loading it adds as little as possible to the measured runtime start.
 */
import { hookStageAnchors, instrumentHookStageSource, type HookStageFile } from "../test/fakes/hook-stage-preload.ts";

export function nativeCommandKind(argv: readonly string[]): "git" | "native" {
  const executable = argv[3] === "amem-hook-native" ? argv[6] : argv[0];
  return executable?.split("/").pop() === "git" ? "git" : "native";
}

/** Extra literal anchors for stages the shared table does not mark. Each must occur exactly once. */
export const callAnchors: Record<string, [string, string, string?][]> = {
  "src/session-brief-worker.ts": [
    ["worker-stdin-start", "    const line = await next();"],
    ["worker-stdin-done", "    if (line === undefined) stop();"],
    ["worker-store-import-start", '  const captureModule = import("./memory/capture.ts");'],
    ["worker-store-import-done", "captureReady = true;"],
    ["worker-drain-start", "      const drained = await drainHookCaptures("],
    ["worker-drain-done", "      try {\n        if (store && captureBriefNeedsRefresh(store, preparedThrough, committed && remaining() >= 8)) {"],
    ["worker-reply-start", '    await Bun.stdout.write(body.slice(0, -1)'],
    ["worker-reply-done", "    stop();\n  };"],
    ["worker-exit", '    if (owned) try { process.kill(-process.pid, "SIGKILL"); }'],
  ],
  "bin/amem.js": [
    ["module-start", '    const { hookMain } = await import("../src/hooks.ts");'],
    ["module-done", "    const output = await hookMain(args.slice(1), started);"],
    ["output-done", "  } catch { /* Context-only hooks never deny a native action. */ }"],
  ],
  "src/hooks.ts": [
    ["worker-deadline", "stop(); resolve(undefined);"],
    ["worker-capture-confirmed", "    result.captured = parsed.captured === true;", "parsed.captured === true"],
    ["session-stage-done", "  if (!pending && !full && !contextOnly) return undefined;"],
    ["intake-done", '    if (args[0] === "SessionStart" && metricInputString(input, "source")'],
    ["intake-start", "    const reader = Bun.stdin.stream().getReader();"],
    ["stage-start", "  try { pending = await stageHookCapture(event, input, { ...options, base, deferAtCapacity: true }); }\n  catch (error) {\n    if (!(error instanceof HookSpoolFull)) throw error;"],
    ["stage-done", "  if (!pending) {\n    if (result) return { ...result, pending: false };"],
  ],
  "src/hook-project.ts": [
    ["identity-start", "  const reads = new Map<string, ReturnType<ProjectGitRead>>();"],
    ["identity-reaped", "    usage.rssSources = combineRssSources(...[...pending.values()].map(child => child.usage.rssSources));"],
  ],
  "src/hook-spool.ts": [
    ["screen-start", "    if (!await policy.screen(input)) return refusedByPolicy(options);\n    const clone: unknown = structuredClone(input)"],
    ["screen-done", "  return publishCapture(event, capture, { ...options, cwd, base });"],
  ],
};

export function instrument(file: string, source: string): string {
  let contents = source;
  if (file in hookStageAnchors) {
    try { contents = instrumentHookStageSource(file as HookStageFile, source); }
    catch (error) {
      throw new Error(`${String(error)}; update hookStageAnchors in test/fakes/hook-stage-preload.ts to the current source and rerun`);
    }
  }
  for (const [name, needle, condition] of callAnchors[file] ?? []) {
    const count = contents.split(needle).length - 1;
    if (count !== 1) throw new Error(`hook call anchor ${name} in ${file}: expected exactly once, found ${count}; update callAnchors in scripts/hook-call-marks.ts to the current source and rerun`);
    contents = contents.replace(needle, `${condition ? `if (${condition}) ` : ""}globalThis.__amemHookStage('${name}');` + needle);
  }
  return contents;
}

export const instrumentedFiles = (): string[] => [...new Set([...Object.keys(hookStageAnchors), ...Object.keys(callAnchors)])];
