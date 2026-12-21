import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generationDir, readSelector } from "./generation.ts";
import { hookSettings } from "./lazy-module.ts";
import { builtInSettings, machineSettings, type SettingReader } from "./settings-file.ts";

/**
 * F16, `amem sync --if-due`: the person's own shell (an EXIT trap) asks amem to sync when it is due; amem itself runs nothing between sessions and never
 * registers a hook for it. Like every mutating command it needs a terminal, so an unattended scheduler (cron, launchd) is not a caller (a hook may not do network work: AGENTS.md, test/hooks-network.test.ts). The only state is one small stamp beside the logs.
 * The stamp holds times and a failure count, never an error text (a git error can carry a remote URL).
 */
export interface SyncState {
  lastAttemptAt: string | null; lastOkAt: string | null; failures: number;
  /** #878: optional, local only. Where the next scheduled (`--if-due`) placement run starts: `user` or the 16 lowercase hex
   * characters of the first project realm of a canonical pair. A hint only; it never grants permission to sync a realm.
   * Any other value reads as absent, and an older writer drops it. */
  nextPair?: string;
}
/** #878: the only accepted shapes of `nextPair`. */
export const NEXT_PAIR = /^(?:user|[0-9a-f]{16})$/;
export const SYNC_STATE_FILE = "sync-state.json";
/** After a success, the next attempt is due this long after the last one. */
export const SYNC_INTERVAL_MS = 60 * 60_000;
/** After a failure the wait starts here and doubles with each further failure. */
export const SYNC_BACKOFF_BASE_MS = 15 * 60_000;
export const SYNC_BACKOFF_CAP_MS = 24 * 60 * 60_000;
export const MAX_FAILURES = 30;
const MAX_BYTES = 4096;
const EMPTY: SyncState = { lastAttemptAt: null, lastOkAt: null, failures: 0 };
const iso = (value: unknown): string | null => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value ? value : null;

/**
 * #1129 T7: the home a state was read from, so the schedule uses that home's settings without a field in the stamp. A state built
 * by hand has no home and uses the built-ins. Reading and stamping never fail on an invalid settings file; the schedule refuses it.
 */
const homes = new WeakMap<SyncState, string>();
const of = (home: string | undefined, state: SyncState): SyncState => { if (home !== undefined) homes.set(state, home); return state; };
const maxFailures = (home: string): number => { const setting = hookSettings(home); return setting("sync.max_failures", MAX_FAILURES); };

/** Never throws: a missing, oversized or malformed stamp is "no history", which makes a sync due. */
export function readSyncState(home: string): SyncState {
  let fd: number | undefined;
  try {
    fd = openSync(join(home, SYNC_STATE_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) return of(home, { ...EMPTY });
    const buffer = Buffer.alloc(stat.size), size = readSync(fd, buffer, 0, buffer.length, 0);
    const value = JSON.parse(buffer.subarray(0, size).toString("utf8")) as Record<string, unknown>;
    const failures = Number.isSafeInteger(value.failures) && (value.failures as number) >= 0 ? Math.min(value.failures as number, maxFailures(home)) : 0;
    const nextPair = typeof value.nextPair === "string" && NEXT_PAIR.test(value.nextPair) ? value.nextPair : undefined;
    return of(home, { lastAttemptAt: iso(value.lastAttemptAt), lastOkAt: iso(value.lastOkAt), failures, ...(nextPair === undefined ? {} : { nextPair }) });
  } catch { return of(home, { ...EMPTY }); }
  finally { if (fd !== undefined) try { closeSync(fd); } catch { /* nothing to close */ } }
}

/** Repeated failure, for doctor: three in a row, or the configured cap when it is lower, since the count never passes the cap. */
export function syncFailingRepeatedly(state: SyncState, setting: SettingReader): boolean {
  return state.failures >= Math.min(3, setting("sync.max_failures", MAX_FAILURES));
}

/** The wait after the last attempt: the plain interval after a success, 15 minutes doubling to a day after failures. */
export function syncWaitMs(failures: number): number { return waitMs(failures, builtInSettings); }
function waitMs(failures: number, setting: SettingReader): number {
  return failures <= 0 ? setting("sync.interval_ms", SYNC_INTERVAL_MS)
    : Math.min(setting("sync.backoff_base_ms", SYNC_BACKOFF_BASE_MS) * 2 ** (failures - 1), setting("sync.backoff_cap_ms", SYNC_BACKOFF_CAP_MS));
}

/** The earliest next attempt, or null when none was recorded (due now). Throws MemoryConfigError on an invalid settings file. */
export function nextSyncAt(state: SyncState): number | null {
  const home = homes.get(state), setting = home === undefined ? builtInSettings : machineSettings(home);
  return state.lastAttemptAt === null ? null : Date.parse(state.lastAttemptAt) + waitMs(state.failures, setting);
}

/** `force` (`--force`) ignores the schedule and the backoff. */
export function syncDue(state: SyncState, now: number, force = false): boolean {
  const next = nextSyncAt(state);
  return force || next === null || now >= next;
}

/** `--if-due` stops a running git step after this long, so a shell that runs it on exit is held for a bounded time. */
export const SYNC_IF_DUE_DEADLINE_MS = 30_000;

/**
 * The stop signal of one `--if-due` run: the 30 second deadline, or any way the person ends it: Ctrl-C (SIGINT), SIGTERM, SIGHUP (the terminal closed, which is also how an
 * EXIT trap's shell can go away) and SIGQUIT. git runs in its own process group while a stop signal is given (so the stop reaches its transport children), which also means a
 * terminal's signals no longer reach git by themselves: amem turns each of them into the abort. `on`, not `once`: a second Ctrl-C must not fall back to the default action
 * (which would end amem and strand git) while the first is still stopping git; the handlers stay until `dispose`. A process that dies some other way is covered by the exit
 * handler in sync.ts, which signals every live git group. The emitter is a seam for tests; the CLI passes `process`.
 */
export const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const;
export type StopCause = "person" | "deadline";
export function stopSignal(ms: number, emitter: { on(name: string, fn: () => void): unknown; off(name: string, fn: () => void): unknown }, names: readonly string[] = STOP_SIGNALS): { signal: AbortSignal; dispose: () => void; cause: () => StopCause | undefined; signalName: () => string | undefined } {
  const controller = new AbortController(), deadline = AbortSignal.timeout(ms);
  let cause: StopCause | undefined, named: string | undefined;
  // The first thing that ends the run is its cause: a person who closes the terminal after the deadline already fired did not stop it.
  const handlers = names.map(name => [name, () => { if (cause === undefined) { cause = "person"; named = name; } controller.abort(); }] as const);
  deadline.addEventListener("abort", () => { cause ??= "deadline"; }, { once: true });
  for (const [name, handler] of handlers) emitter.on(name, handler);
  return { signal: AbortSignal.any([controller.signal, deadline]), dispose: () => { for (const [name, handler] of handlers) emitter.off(name, handler); }, cause: () => cause, signalName: () => named };
}

/**
 * End this process the way the signal would have, once amem's own handlers are removed (a handler suppresses the default action, so a run a person ended would otherwise exit 1
 * instead of 130, 143, 129). SIGQUIT's default action is a core dump, and Bun honours it: a re-raised SIGQUIT on Linux writes a core file the size of the process image (measured
 * 5.9 GB, taking seconds, in a container with `ulimit -c unlimited`) while the shell waits for the exit, so it exits with the status that death would have had (128 + 3) at once.
 */
export function endLikeSignal(name: string): void {
  if (name === "SIGQUIT") process.exit(128 + 3);
  process.kill(process.pid, name as NodeJS.Signals);
}

/**
 * The repository the active profile syncs through: a curated split keeps a private cache in `shard-sync/objects.git`, a generation home keeps its own `.git` inside the
 * generation directory (the memory home's own `.git` is then only the legacy input), and shared-v1 keeps `.git` in the memory home. Undefined when the profile cannot be
 * resolved (an unreadable selector): no remote is then reported rather than a guess.
 */
function syncRepository(home: string): string | undefined {
  try {
    const { selector } = readSelector(home);
    if (selector?.schema === "agent-mem.profile/v3") return join(home,"shard-sync-placement","objects.git","config");
    if (lstatSync(join(home, "shards.json"), { throwIfNoEntry: false })) return join(home, "shard-sync", "objects.git", "config");
    if (selector?.kind === "generation") return join(generationDir(home, selector.generation!), ".git", "config");
    return join(home, ".git", "config");
  } catch { return undefined; }
}

/**
 * Whether the active profile has a sync remote configured, from its repository's own config file: no git process, and never the URL (it can carry a credential).
 */
export function remoteConfigured(home: string): boolean {
  const file = syncRepository(home);
  if (file === undefined) return false;
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 65536) return false;
    const buffer = Buffer.alloc(stat.size), size = readSync(fd, buffer, 0, buffer.length, 0);
    return /^\s*\[remote "origin"\]/m.test(buffer.subarray(0, size).toString("utf8"));
  } catch { return false; }   // no such repository
  finally { if (fd !== undefined) try { closeSync(fd); } catch { /* nothing to close */ } }
}

/** A stamp from the future (a clock set back, a hand edit) would block the sync until then plus the wait: it counts as no history, and so does a success it claims. */
export function usableState(state: SyncState, now: number): SyncState {
  const future = (value: string | null) => value !== null && Date.parse(value) > now;
  // #878: the resume hint is carried; it is not a time and grants nothing.
  const home = homes.get(state);
  if (future(state.lastAttemptAt)) return of(home, { lastAttemptAt: null, lastOkAt: future(state.lastOkAt) ? null : state.lastOkAt, failures: 0, ...(state.nextPair === undefined ? {} : { nextPair: state.nextPair }) });
  return future(state.lastOkAt) ? of(home, { ...state, lastOkAt: null }) : state;
}

/** Library-only opt-in. Invalid windows and future clock stamps are treated as no recent success. */
export function syncSucceededRecently(home: string, windowMs: number | undefined, now = Date.now()): boolean {
  if (windowMs === undefined || !Number.isFinite(windowMs) || windowMs <= 0) return false;
  const { lastOkAt } = usableState(readSyncState(home), now);
  return lastOkAt !== null && now - Date.parse(lastOkAt) < windowMs;
}

/** Internal ports for cadence accounting through the raw CLI or the placement transport. */
export const syncStopCause = Symbol("sync stop cause");
export const syncCliWriterRefused = Symbol("CLI sync writer refused");
export const syncTransportAttempt = Symbol("sync transport attempt");
/** #878: set only by the CLI `sync --if-due` (with or without `--force`): this placement run may start from the stored `nextPair`. */
export const syncDueResume = Symbol("sync due resume");
/** #878: the stored hint handed from `syncMemory` to the placement inventory driver; never set by a plain run. */
export const placementDueStart = Symbol("placement due start");
/** #878: internal, never serialized: a stopped placement result whose publication met a held lock while the run stopped. */
export const placementStoppedBusy = Symbol("placement stopped busy");

/**
 * What a finished sync means for the schedule. `ok` clears the backoff. `local` is a refusal that the schedule cannot fix and that no remote ever saw, or a run its person ended (another sync or
 * mutation holds the lock, no remote is configured, the configured policy declines a note, the remote is public, a usage error): it is not stamped, so it neither
 * backs the schedule off nor makes a contended run look like a failed one. Everything else is a `failed` transport or git step, and an error this module does not
 * recognise counts as failed (the safe side: it waits instead of retrying every minute).
 */
export type SyncOutcome = "ok" | "failed" | "local";
// #911: a broken sync.lock or mutation-lock.db is local too: the schedule cannot repair it and no remote saw it.
const LOCAL = /^(usage:|another (sync|memory mutation|generation|shard sync)|the sync lock could not|the memory mutation lock could not|no (generation )?sync remote|the configured privacy policy|the sync remote is public|this (machine's|store's) long-term|a line of this machine's long-term|more than \d+ long-term)/;
export function syncOutcome(error: string | undefined, cause?: StopCause): SyncOutcome {
  if (error === undefined) return "ok";
  // A run its person ended (Ctrl-C, a closing terminal) is not a failure of the remote: the same Ctrl-C reads "fetch failed" or "stopped" depending on which step it hit, so the cause,
  // not the text, decides. Only the deadline stays a failure to back off from, and the CLI holds it at one step (recordSyncAttempt `hold`).
  if (cause === "person") return "local";
  return LOCAL.test(error.replace(/^amem sync: /, "")) ? "local" : "failed";
}

/**
 * Records one attempt. A stamp that cannot be written never fails the sync it describes. `hold` (#657) is a run the `--if-due` deadline
 * stopped: it waits at least one backoff step (15 minutes) but never doubles the wait, so a slow local run is not treated as a failing remote.
 */
export function recordSyncAttempt(home: string, ok: boolean, at: number, hold = false, nextPair?: string | null): SyncState {
  const prior = readSyncState(home), when = new Date(at).toISOString();
  const failures = ok ? 0 : hold ? Math.max(prior.failures, 1) : Math.min(prior.failures + 1, maxFailures(home));
  // #878: a success clears the resume hint; null clears it; undefined keeps the prior one; a valid string sets it.
  const hint = ok || nextPair === null ? undefined : nextPair === undefined ? prior.nextPair : NEXT_PAIR.test(nextPair) ? nextPair : prior.nextPair;
  const next = of(home, { lastAttemptAt: when, lastOkAt: ok ? when : prior.lastOkAt, failures, ...(hint === undefined ? {} : { nextPair: hint }) });
  const file = join(home, SYNC_STATE_FILE), temp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    writeFileSync(temp, JSON.stringify(next) + "\n", { mode: 0o600 });
    renameSync(temp, file);
  } catch { try { rmSync(temp, { force: true }); } catch { /* best effort */ } }
  return next;
}
