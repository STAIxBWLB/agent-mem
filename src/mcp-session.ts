import { DISPLAY_TOOLS, withReadDeadline } from "./memory/read-deadline.ts";
import type { SessionContext } from "@staix/mcp-stdio";
import { userInfo } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { captureSessionKey } from "./memory/capture-input.ts";
import { MemoryConfigError } from "./memory/config.ts";
import { machineSettings, MemorySettingsError } from "./memory/settings-file.ts";
import { MCP_MAX_SESSIONS } from "./memory/settings-ui-defaults.ts";
import { memoryHome, resolveMemoryHome } from "./memory/home.ts";
import { appendMetricsLater, createPeakTracker, observeMcpPhase, processPeakRssKB } from "./memory/metrics.ts";
import { realPath, withMemorySessionPlatform } from "./memory/platform.ts";
import { newReadDeadline } from "./memory/wait-settings.ts";
import { memoryProjectKey } from "./memory/project.ts";
import { AliasLogError, PlacementRealmRefusal } from "./memory/shard.ts";
import { CALL_BUSY_MESSAGE, RECALL_BUSY_MESSAGE, readContention } from "./memory/store.ts";
import { McpCallBusyError, createMemoryMcp, type MemoryMcp } from "./mcp-memory.ts";
import { MCP_TOOLS, type ContextualMcpOptions, type McpOptions } from "./mcp.ts";

export const MCP_SESSION_ENV = [
  "AMEM_HOME", "AGENTHUB_HOME", "HOME", "AMEM_ORIGIN_SESSION",
  "AMEM_ORIGIN_HOST", "CLAUDE_CODE_SESSION_ID", "AGENTHUB_PEER_ID",
] as const;

function bindMcpSession(context: Pick<SessionContext, "cwd" | "env">) {
  const cwd = context.cwd;
  if (!isAbsolute(cwd)) throw new Error(/* refusal-by-design: operator-knowledge the client must supply the working directory in its hello. */ "MCP session cwd must be absolute; reconnect from an absolute working directory.");
  const env = Object.fromEntries(MCP_SESSION_ENV.map(key => [key, context.env[key]]));
  const home = env.HOME?.trim() ? resolve(cwd, env.HOME.trim()) : userInfo().homedir;
  const run = <T>(work: () => T) => withMemorySessionPlatform({ cwd, home }, work);
  return run(() => {
    const base = resolveMemoryHome(env, { cwd, home }).home;
    const nativeSession = env.AMEM_ORIGIN_HOST === "claude" ? env.CLAUDE_CODE_SESSION_ID : undefined;
    const session = captureSessionKey(env.AMEM_ORIGIN_SESSION ?? nativeSession);
    const peer = env.AGENTHUB_PEER_ID?.trim() || undefined;
    return { run, base, cwd, ...(session || peer ? { origin: () => ({ ...(session ? { session } : {}), ...(peer ? { peer } : {}) }) } : {}) };
  });
}

type Session = { context: SessionContext; bound: ReturnType<typeof bindMcpSession>; memory: MemoryMcp; busy: number; lastUsed: number };
class SessionCapacityError extends Error {}
function use<T>(session: Session, work: () => T | Promise<T>): Promise<T> {
  session.busy++;
  return session.bound.run(async () => {
    try { return await work(); }
    finally { session.lastUsed = performance.now(); session.busy--; }
  });
}

/** #887: a non-read tool (a write, or a work-state or capacity call) that met a locked store. A work-state row can be durable
 * before a later index refresh meets the lock, so the text promises neither that nothing was stored nor that a repeat is safe. */
export const MCP_WRITE_BUSY_MESSAGE = CALL_BUSY_MESSAGE;

export const failureText: NonNullable<McpOptions["failureText"]> = error => {
  if (error instanceof PlacementRealmRefusal || error instanceof AliasLogError) return error.message;
  if (error instanceof MemorySettingsError) return error.clientText;
  if (error instanceof MemoryConfigError) return `Cannot load MCP policy at ${JSON.stringify(error.file)}. Fix or remove that config and reconnect.`;
  // #887: the one MCP contention decision, from positive evidence only (store.ts readContention). The read tools'
  // wrapper turns a lock into RecallBusyError; the other tools' wrapper turns their locks into McpCallBusyError, whose text says the call did not finish and part of it may have been saved.
  if (error instanceof McpCallBusyError) return MCP_WRITE_BUSY_MESSAGE;
  if (readContention(error)) return RECALL_BUSY_MESSAGE;
  if (error instanceof SessionCapacityError) return "MCP backend is closing or at capacity. Retry when the backend is available.";
};

function construct(bound: ReturnType<typeof bindMcpSession>, peaks: ReturnType<typeof createPeakTracker>, project?: string): MemoryMcp {
  const { base, cwd, origin } = bound;
  const finish = observeMcpPhase(base, peaks, "construct");
  try { return createMemoryMcp({ cwd, base, project, peaks, origin, boundSearchResults: true, allowUnadmittedProject: true }); }
  finally { finish(); }
}

/** #869: process startup is measured once, from process start to backend ready, before any connection or idle time. */
function measureStartup(): { wallMs: number; peakKB: number | undefined } {
  try { return { wallMs: performance.now(), peakKB: processPeakRssKB() }; } catch { return { wallMs: performance.now(), peakKB: undefined }; }
}

function recordStartup(base: string, measured: { wallMs: number; peakKB: number | undefined }): void {
  try {
    if (measured.peakKB !== undefined) appendMetricsLater(base, [{ at: new Date().toISOString(), kind: "mcp-phase", tool: "startup", wallMs: measured.wallMs, rssMB: measured.peakKB / 1024, peakRaised: true }]);
  } catch { /* telemetry is optional */ }
}

export async function stdioMcpSessionOptions(
  context: Pick<SessionContext, "cwd" | "env">,
  options: { version: string; skills: boolean; preload(): Promise<unknown> },
): Promise<McpOptions> {
  const bound = bindMcpSession(context), peaks = createPeakTracker();
  return bound.run(async () => {
    recordStartup(bound.base, measureStartup());
    const finish = observeMcpPhase(bound.base, peaks, "preload");
    try { await options.preload(); } finally { finish(); }
    // Without a readable alias log the session still starts, and every call names the cause until the log can be read (#1314).
    // The project stays the one of the start, whatever the checkout's remote says by then.
    let memory: MemoryMcp | undefined, project: string | undefined;
    const open = () => memory ??= construct(bound, peaks, project ??= memoryProjectKey(realPath(bound.cwd)));
    try { open(); } catch (error) { if (!(error instanceof AliasLogError)) throw error; }
    return {
      version: options.version, skills: options.skills, failureText,
      tools: Object.fromEntries(MCP_TOOLS.map(({ name }) => [name, (args: Record<string, unknown>) => bound.run(() => {
        const call = () => open().tools[name](args);
        // A first open that was left to this call waits on the same allowance as the call.
        return !memory && DISPLAY_TOOLS.some(tool => tool === name) ? withReadDeadline(call, newReadDeadline(bound.base)) : call();
      })])) as McpOptions["tools"],
      onEmitted: (name, id, value) => bound.run(() => memory?.onEmitted(name, id, value)),
      close: () => bound.run(() => memory?.close()),
    };
  });
}

export function mcpSessionOptions(options: {
  version: string; skills: boolean; preload(): Promise<unknown>; storeIdleMs?: number;
}): ContextualMcpOptions {
  // The listener owns admission. A connecting client's AMEM_HOME cannot change its capacity.
  const setting = machineSettings(memoryHome());
  const maxSessions = setting("mcp.max_sessions", MCP_MAX_SESSIONS);
  const idleMs = options.storeIdleMs ?? 60_000;
  const byContext = new WeakMap<SessionContext, Session>();
  // The project of a context's first call, kept through an open that failed (#1314).
  const projects = new WeakMap<SessionContext, string>();
  const active = new Set<Session>();
  const inFlight = new Set<Promise<unknown>>();
  let closing = false;
  const run = async <T>(entry: Session, work: () => T | Promise<T>): Promise<T> => {
    const task = use(entry, work);
    inFlight.add(task);
    try { return await task; } finally { inFlight.delete(task); }
  };
  const retire = (entry: Session) => {
    active.delete(entry);
    byContext.delete(entry.context);
    entry.bound.run(entry.memory.close);
  };
  // mcp-stdio 1.2.1 closes the listener, not individual application sessions. Keep a bounded idle pool.
  const timer = setInterval(() => {
    for (const entry of active) if (!entry.busy && performance.now() - entry.lastUsed >= idleMs) {
      try { retire(entry); } catch { /* close attempts every resource before reporting failure */ }
    }
  }, idleMs).unref();
  const peaks = createPeakTracker();
  // #869: one startup sample per shared process, written at the first session's home; later sessions are described
  // only by their own construct phase, so they never count earlier calls or idle time or claim the existing peak.
  let startup: ReturnType<typeof measureStartup> | undefined = measureStartup();
  let preloaded: Promise<unknown> | undefined;
  // #869: the one shared preload is measured as the `preload` phase at the first caller's home, as the stdio path does;
  // a caller whose session cannot bind still waits for the same preload, unmeasured.
  const preload = (context: SessionContext): Promise<unknown> => {
    let finish: (() => void) | undefined;
    try { const bound = bindMcpSession(context); finish = bound.run(() => observeMcpPhase(bound.base, peaks, "preload")); } catch { finish = undefined; }
    return (async () => { try { return await options.preload(); } finally { try { finish?.(); } catch { /* telemetry is optional */ } } })();
  };
  const get = async (context: SessionContext): Promise<Session> => {
    await (preloaded ??= preload(context));
    if (closing) throw new SessionCapacityError();
    const prior = byContext.get(context);
    if (prior) return prior;
    if (active.size >= maxSessions) throw new SessionCapacityError();
    const bound = bindMcpSession(context);
    const entry = bound.run(() => {
      if (startup) { recordStartup(bound.base, startup); startup = undefined; }
      const project = projects.get(context) ?? memoryProjectKey(realPath(bound.cwd));
      projects.set(context, project);
      return { context, bound, memory: construct(bound, peaks, project), busy: 0, lastUsed: performance.now() };
    });
    byContext.set(context, entry);
    active.add(entry);
    return entry;
  };
  return {
    version: options.version, skills: options.skills,
    tools: Object.fromEntries(MCP_TOOLS.map(({ name }) => [name, async (args: Record<string, unknown>, context: SessionContext) => {
      const call = async () => {
        const entry = await get(context);
        if (closing) throw new SessionCapacityError();
        return run(entry, () => entry.memory.tools[name](args));
      };
      // The first shared call pays for constructing its context too.
      return DISPLAY_TOOLS.some(tool => tool === name) ? withReadDeadline(call) : call();
    }])) as ContextualMcpOptions["tools"],
    onEmitted(name, id, value, context) {
      const entry = context && byContext.get(context);
      if (!closing && entry && active.has(entry)) return run(entry, () => entry.memory.onEmitted(name, id, value));
    },
    failureText,
    async close() {
      closing = true;
      clearInterval(timer);
      await Promise.allSettled(inFlight);
      let failure: unknown;
      for (const entry of active) {
        try { retire(entry); } catch (error) { failure ??= error; }
      }
      if (failure) throw failure;
    },
  };
}
