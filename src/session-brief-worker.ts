import type { BriefOptions } from "./session-brief.ts";
import type { CaptureStore } from "./memory/capture.ts";
import { captureBriefNeedsRefresh, captureBriefRefreshRequired } from "./brief-cache.ts";
import { hookMetadataDeadline } from "./hook-native.ts";
import { acceptHookProjectReceipt } from "./hook-project.ts";
import { writeSync } from "node:fs";
import { hookRssReading, hookPeakRssKB } from "./hook-resources.ts";
import { rssSourceCode } from "./hook-rss-wire.ts";
import { aliasWatch, resolveAlias } from "./memory/aliases.ts";
import { realPath } from "./memory/platform.ts";
import { HOOK_EVENTS, HOOK_INPUT_BYTES, type HookTranscriptProgress } from "./hook-contract.ts";
import { drainHookCaptures, hookCaptureScope, hookPendingCount, hookReplayBudget } from "./hook-spool.ts";
/** Existing allowance for the scan's own cursor commit; the parent also retains its cleanup reserve. */
const SCAN_COMMIT_MS = 20;

/** #226: options arrive as newline-delimited JSON. A transcript hook first sends the scan options, then (after native
 * metadata) the drain options; other hooks send only the drain options. Total input stays bounded. */
function optionLines(): () => Promise<string | undefined> {
  const reader = Bun.stdin.stream().getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "", bytes = 0, done = false;
  return async () => {
    for (;;) {
      const at = pending.indexOf("\n");
      if (at >= 0) { const line = pending.slice(0, at); pending = pending.slice(at + 1); return line; }
      if (done) { const rest = pending; pending = ""; return rest || undefined; }
      const next = await reader.read();
      if (next.done) { done = true; pending += decoder.decode(); continue; }
      bytes += next.value.byteLength;
      // Native input is at most 64 KiB, sent at most twice (scan, then drain); leave bounded room for fixed options.
      if (bytes > 2 * HOOK_INPUT_BYTES + 32 * 1024) throw new Error("input bound");
      pending += decoder.decode(next.value, { stream: true });
    }
  };
}

// Fixed package helper, launched and reaped by each native hook; never registered or resident.
export async function runWorker() {
  let owned = false, rssTelemetryValid = true;
  let lastProgress: HookTranscriptProgress | undefined;
  const frame = (rss: number[]) => { try { writeSync(1, JSON.stringify({ rss }) + "\n"); } catch { rssTelemetryValid = false; } };
  const progress = (transcript: HookTranscriptProgress) => {
    lastProgress = { ...lastProgress, ...transcript, ...(lastProgress?.stopReason === "unavailable" ? { stopReason: "unavailable" as const } : {}) };
    try { writeSync(1, JSON.stringify({ transcript: lastProgress }) + "\n"); } catch { rssTelemetryValid = false; }
  };
  const drain = (value: { startMs?: number; drained: number } | { stopReason: "deadline" | "failed" }) => { try { writeSync(1, JSON.stringify({ drain: value }) + "\n"); } catch { rssTelemetryValid = false; } };
  frame([0]);
  const stop: () => never = () => {
    if (!rssTelemetryValid) frame([4]);
    const self = hookRssReading(); frame([3, self.kb, self.rawKB, rssSourceCode(self)]);
    if (owned) try { process.kill(-process.pid, "SIGKILL"); } catch { /* A direct unowned invocation has no group. */ }
    process.exit(0);
  };
  const emit = async (result: unknown) => {
    const body = JSON.stringify({ ...(result as object), complete: true, rssTelemetryValid });
    const rssKB = hookPeakRssKB();
    await Bun.stdout.write(body.slice(0, -1) + `,"rssKB":${rssKB}}\n`);
    stop();
  };
  // Ordinary hooks preload only the store, as before. They must not pay for a transcript module they never use.
  let captureReady = false;
  const captureModule = import("./memory/capture.ts");
  captureModule.then(() => { captureReady = true; }, () => { /* Reported when the final drain awaits it. */ });
  const next = optionLines(), now = () => performance.timeOrigin + performance.now();
  let store: CaptureStore | undefined;
  try {
    const line = await next();
    if (line === undefined) stop();
    const first = JSON.parse(line) as Record<string, unknown>;
    type Scan = { cwd: string; base: string; transcript: unknown; policy?: BriefOptions["policy"]; deadlineAt: number; event?: "Stop" | "SessionEnd"; backlog?: boolean };
    type DrainOptions = BriefOptions & { current: string; event: string; identity?: unknown; deadlineAt: number; ownedGroup: boolean; hookStartAt?: number; session?: string };
    const scan = first.scan as Scan | undefined;
    const scanEvent = scan?.event === "Stop" || scan?.event === "SessionEnd" ? scan.event : undefined;
    const deadlineAt = scan?.deadlineAt ?? first.deadlineAt;
    if (!Number.isFinite(deadlineAt) || first.ownedGroup !== true) stop();
    owned = true;
    const end = deadlineAt as number;
    let failed = false, cutoff = false;
    const expire = () => {
      if (scan) progress({ stopReason: "deadline" });
      else if (!failed) drain({ stopReason: "deadline" });
      stop();
    };
    if (now() >= end) expire();
    setTimeout(expire, end - now()).unref();
    const short = (remaining: number) => {
      if (remaining >= 8) return false;
      cutoff = true;
      return true;
    };

    /** One watch for the whole hook: after a failed read of the alias log no later pass stores anything. */
    let steady = () => {};
    // Read the native receipt while scan setup runs. Publication callbacks await it only when replay can proceed.
    const drainLine = scan ? next() : Promise.resolve(line);
    const ready = (async () => {
      const text = await drainLine;
      if (text === undefined) return undefined;
      const options = JSON.parse(text) as DrainOptions;
      if (options.ownedGroup !== true || options.deadlineAt !== end || !(HOOK_EVENTS as readonly string[]).includes(options.event) || options.event === "SessionStart") return undefined;
      const expectedScope = hookCaptureScope(options.cwd, options.base!);
      let project: string | undefined;
      steady = aliasWatch(options.base!);
      try { project = resolveAlias(options.base!, acceptHookProjectReceipt(options.identity, { cwd: options.cwd, base: options.base!, scope: expectedScope, timeRemaining: () => end - now() })); } catch (error) {
        if (error instanceof Error && error.cause === hookMetadataDeadline) cutoff = true;
        else failed = true;
      }
      return { options, expectedScope, project };
    })();
    let receiptReady = false;
    ready.then(() => { receiptReady = true; }, () => { /* The final drain reports failure inside the owned helper. */ });
    const budget = hookReplayBudget();
    let drainedCount = 0, captured = false, drainStarted = false;
    let storeBinding: string | undefined, preparedThrough = 0;
    const replayFor = async (context: NonNullable<Awaited<typeof ready>>, cwd: string, project: string, expectedScope: string, until: number, session?: string) => {
      if (!budget.files || !budget.bytes || short(Math.min(end, until) - now())) return false;
      const { CaptureStore } = await captureModule;
      const { options } = context, base = options.base!, remaining = () => Math.min(end, until) - now();
      if (short(remaining())) return false;
      try { steady(); } catch { failed = true; return false; }
      const binding = JSON.stringify([base, cwd, project]);
      if (store && storeBinding !== binding) {
        store.close(); store = undefined; preparedThrough = 0;
      }
      storeBinding = binding;
      if (!drainStarted) {
        drain({ startMs: Math.round(now() - (options.hookStartAt ?? end)), drained: drainedCount });
        drainStarted = true;
      }
      // #385 route A: attribute this session's non-project rows. ponytail: a non-project cwd's own hook still drains its own rows
      // under that directory's fallback key (memory@..., tmp@...), which files them in a junk project; known limit, upgrade: defer them to route A.
      let committed = false;
      const drained = await drainHookCaptures({ ...options, cwd, base, project, expectedScope, timeRemaining: remaining, replayBudget: budget, session,
        onDrainDeadline: () => { cutoff = true; } }, (input, _receipt, appendOptions) => {
        steady();
        store ??= new CaptureStore({ memoryDir: base, project, busyTimeoutMs: 0, cwd });
        const appended = store!.append(input, appendOptions);
        if ("spooled" in appended) failed = true;
        committed ||= "id" in appended;
        drain({ drained: ++drainedCount }); // DB commit or durable capture-spool acknowledgement, as in the existing contract.
        return appended;
      });
      if (drained.blocked) failed = true;
      if (failed && !scan) drain({ stopReason: "failed" });
      try {
        if (store && captureBriefNeedsRefresh(store, preparedThrough, committed && remaining() >= 8)) {
          const { buildCaptureBriefCache } = await import("./brief-capture.ts");
          steady(); // The last append keeps its row, but no brief is made from it while the project is uncertain.
          if (captureBriefRefreshRequired(store, preparedThrough) || remaining() >= 8) {
            buildCaptureBriefCache(store, { base, project, cwd, builtThrough: store.briefCommitId, policy: options.policy });
            preparedThrough = store.briefCommitId;
          }
        }
      } catch { /* Committed rows are durable. A later drain can retry either missing file. */ }
      if (cwd === realPath(options.cwd)) captured ||= drained.captured.includes(options.current);
      return drained.captured.length > 0;
    };
    const replaySiblingCwd = async (sourceCwd: string, until: number) => {
      const context = await ready;
      if (!context?.project || context.expectedScope === undefined) return false;
      const { options } = context, cwd = realPath(sourceCwd), base = options.base!;
      const siblingScope = hookCaptureScope(cwd, base), remaining = () => Math.min(end, until) - now();
      if (!siblingScope || !budget.files || !budget.bytes || remaining() < 8) return false;
      let project = context.project;
      if (cwd !== realPath(options.cwd)) {
        try {
          const { resolveHookProjectAsync } = await import("./hook-project.ts");
          const identityUsage = { rssKB: 0, rawRssKB: 0 };
          project = resolveAlias(base, await resolveHookProjectAsync({ cwd, base, scope: siblingScope, timeRemaining: remaining, prefetch: true }, identityUsage));
        } catch { return false; }
      }
      return replayFor(context, cwd, project, siblingScope, until);
    };
    const replay = async (until: number, waitForReady = true) => {
      // Scanning must not wait on native metadata or cold store imports between summary lines.
      // The final replay may await them; publication/backpressure callbacks only use ready resources.
      if (!waitForReady && (!receiptReady || !captureReady)) return false;
      if (!budget.files || !budget.bytes || short(until - now())) return false;
      const context = await ready;
      if (!context?.project || context.expectedScope === undefined || short(Math.min(end, until) - now())) return false;
      const { options, expectedScope, project } = context;
      const session = typeof options.session === "string" && /^[a-f0-9]{16}$/.test(options.session) ? options.session : undefined;
      return replayFor(context, realPath(options.cwd), project, expectedScope, until, session);
    };
    let context: Awaited<typeof ready>;
    try {
      if (scan && hookCaptureScope(scan.cwd, scan.base) !== undefined) {
        const scanEnd = end - SCAN_COMMIT_MS;
        if (scanEnd - now() < 5) progress({ stopReason: "deadline" });
        else try {
          const { scanHookTranscriptTail, scanSiblingTranscriptTails } = await import("./hook-transcript.ts");
          const scanned = await scanHookTranscriptTail(scan.transcript, {
            backlog: scan.backlog === true,
            cwd: scan.cwd, base: scan.base, policy: scan.policy, workBudgetMs: 60, deadline: performance.now() + (scanEnd - now()),
            // #526/#215: a final hook leaves its buffered summaries durable; scanEnd and the handler budget are unchanged.
            finishSummaries: scanEvent === "Stop" || scanEvent === "SessionEnd",
            allowAhead: () => budget.bytes > 0 && budget.files > hookPendingCount(scan.cwd, scan.base),
            // Same existing oldest-first drain and one shared budget, never a new 32-file allowance per publication.
            // SessionEnd stages its bounded tail first; pressure and the final replay keep the same allowance.
            onPublication: scanEvent === "SessionEnd" ? undefined : async () => { await replay(scanEnd, false); },
            onBackpressure: () => replay(scanEnd, false),
          });
          if (scanned) progress(scanned);

          // The new session's worker recovers only sibling files in this transcript directory. Each scan takes that
          // sibling's own cursor lock and advances only through complete lines; a busy sibling is deferred.
          const siblingEndAt = Math.min(scanEnd, now() + 30), siblingRemaining = () => siblingEndAt - now();
          const siblingScan = await scanSiblingTranscriptTails(scan.transcript, {
            cwd: scan.cwd, base: scan.base, policy: scan.policy, workBudgetMs: 60, deadline: performance.now() + siblingRemaining(),
            finishSummaries: true, timeRemaining: siblingRemaining, maxFiles: 8, maxBytesPerFile: 64 * 1024,
          });
          // The shared replay helper switches store bindings before draining a sibling CWD.
          for (const sourceCwd of siblingScan.sourceCwds) {
            if (scanEnd - now() <= 0) break;
            try { await replaySiblingCwd(sourceCwd, scanEnd); } catch { /* Preserve that sibling's durable pending row. */ }
          }
        } catch { progress({ stopReason: "unavailable" }); }
      }
      context = await ready;
      await replay(end); // Newly staged summaries get their final commit opportunity in this hook too.
    } finally { store?.close(); }
    if (context?.project && hookCaptureScope(context.options.cwd, context.options.base!) !== context.expectedScope) stop();
    if (!scan && cutoff && !failed) drain({ stopReason: "deadline" });
    if (!context?.project) stop();
    await emit({ context: "", captured, valid: true });
  } catch { if (owned) stop(); process.exitCode = 1; }
}

if (import.meta.main) await runWorker();
