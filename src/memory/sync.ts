import { placementDueStart, readSyncState, recordSyncAttempt, syncSettings, syncDueResume, syncCliWriterRefused, syncOutcome, syncStopCause, syncSucceededRecently, syncTransportAttempt, type StopCause } from "./sync-cadence.ts";
import { successorBindingForHome } from "./purge-rebind.ts";
import { purgePublicationRefusal } from "./purge-intent.ts";
import type { PlacementCapturePort } from "./sync-placement-capture.ts";
import { placementRuntimeRefusal } from "./sync-placement-guard.ts";
import { assertFormatFloor } from "./formats.ts";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { rebindPublicPruneProfile } from "./generation.ts";
import { memoryGitArgv, memoryGitEnv, memoryGitSync, processLiveness, processSignature } from "./platform.ts";
import { acquireMutation } from "./mutation.ts";
import { busyOrStopped, lockedMutation, SYNC_LOCK_BROKEN, SyncLockBusy, syncLockBusy } from "./sync-lock-busy.ts";
import type { MemoryStore } from "./store.ts";
import { syncGenerationMemory } from "./generation-sync.ts";
import { checkpointOnBoundOptIn, loadAmemConfig } from "./config.ts";
import { memoryHome } from "./home.ts";
import { outboundScreen, screenOutboundRows, screenOwnSegment, type RowScreen } from "./sync-screen.ts";
import { shardSyncBinding } from "./sync-binding.ts";
import type { PlacementSyncBound } from "./sync-placement-bound.ts";
import type { PlacementJournalObjectComposition } from "./sync-placement-journal-storage.ts";
import type { SyncProgress, SyncProgressPhase } from "./sync-progress.ts";
import type { PlacementRefusalCategory } from "./sync-placement-refusal.ts";

/**
 * #258 phase 2: hub memory between a person's machines through a git remote they configure. The memory directory is a
 * git repository that tracks only `log/*.jsonl`; each machine commits only its own segment, so a merge of another
 * machine's history never conflicts. Pull, then push; fail-open: a failure is a result with one reason, never a throw.
 */
export type Visibility = "public" | "private" | "unknown";
/**
 * #462: the closed cause class of a placement sync that did not succeed, so a host can name the next step without
 * parsing `error` text. `bound` carries its numbers in `placementPublication.bound`; `refusal` carries its fixed
 * category; `unavailable` is any other refusal before an attempt (activation, inventory or I/O).
 */
export const SYNC_FAILURE_CAUSES = ["bound", "refusal", "unknown-outcome", "writer-renewal", "remote", "stopped", "unavailable", "checkpoint-pending", "checkpoint-refused"] as const;
export type SyncFailureCause = typeof SYNC_FAILURE_CAUSES[number];
export interface SyncResult { ok: boolean; pushed: boolean; entries: number; warning?: string; error?: string;
  /** A successful zero-work skip, or a busy stop after earlier placement batches. */
  skipped?: "recent-success" | "busy";
  /** #462: set on every failed placement sync; absent on success and on the legacy transports. */
  failure?: { cause: SyncFailureCause; category?: PlacementRefusalCategory };
  /** #450: per-realm outcomes of a whole-inventory placement sync, in run order (`user` or the full realm key hash). */
  placementRealms?: { realm: string; outcome: "committed" | "not-needed" | "unknown" | "failed" | "not-run" | "not-local" | "inactive" | "held"; publication?: number }[];
  placementPublication?: { attemptHash?: string; outcome: "committed" | "unknown" | "not-needed"; withheld: number; exported: number;
    lastPolicyHash?: string; lastPolicyCheckUnixMs?: number; policyCheckSource?: "live" | "durable-intent"; policyCeiling: "last-positive-check-before-in-flight-push"; recovered?: boolean;
    /** #419: an expected size refusal before any publication attempt; numbers only. */
    bound?: PlacementSyncBound;
    /** #288 step 1: what held the whole epoch's objects when the journal-objects bound was measured; numbers only. */
    journalObjects?: PlacementJournalObjectComposition;
    /** #426: the fixed category and phase of a refusal before any publication attempt; no path, row or secret. */
    refusal?: { category: PlacementRefusalCategory; phase: SyncProgressPhase } };
  /** #578 Q2: set only when this call ran a sync-run placement checkpoint at the journal-objects bound; numbers only. */
  checkpoint?: { window: number; objectsBefore: number; objectsAfter: number };
  pruneApplication?: {transport:"durable"|"unconfirmed";proofComplete:number;projectionActive:number|null;nativeApplied:number|null;held:number;phase:"preflight"|"prepared"|"active"|"complete"};
}

const GITIGNORE = "/*\n!/.gitignore\n!/log/\n/log/*\n!/log/*.jsonl\n";
const STEP_MS = 60_000;

/**
 * Git runs in its own process group when the caller passes a stop signal (see `git` below), so that group no longer receives what the terminal sends to amem's own. Every
 * such group is registered here while it lives, and a process that exits for any reason (a second Ctrl-C, SIGHUP when the terminal closes, SIGQUIT, a throw) signals each one
 * before it goes: a git left at ppid 1 with no deadline would hold `sync.lock`'s repository while the next sync removes its `index.lock`. The exit handler is synchronous and
 * installed once, only when the first group is registered, so a process that never runs a deadline git does not get one. SIGKILL of amem itself cannot be handled by anyone.
 */
const liveGroups = new Set<number>();
let exitHandler = false;
function signalGroups(name: "SIGTERM" | "SIGKILL"): void { for (const pid of liveGroups) { try { process.kill(-pid, name); } catch { /* the group is already gone */ } } }
function register(pid: number): () => void {
  if (!exitHandler) { exitHandler = true; process.on("exit", () => signalGroups("SIGKILL")); }
  liveGroups.add(pid);
  return () => { liveGroups.delete(pid); };
}
/** Test seam: how many deadline-git groups are alive right now, and a way to stop them as the exit handler would. */
export const syncGroupsForTest = { live: () => liveGroups.size, stopAll: () => signalGroups("SIGKILL") };

async function git(dir: string, args: string[], signal?: AbortSignal, ms = STEP_MS): Promise<{ code: number; out: string; err: string }> {
  if (signal?.aborted) return { code: -1, out: "", err: "stopped" };
  // A caller that passes a stop signal (`amem sync --if-due`, a stopping hub) gets git in its own process group, so a stop reaches the transport children git started (ssh, a
  // credential helper): killing only git's pid left them running. The price is that a terminal Ctrl-C no longer reaches git by itself, so such a caller must turn its own
  // interrupt into the signal (`stopSignal` in sync-cadence.ts does). A call with no signal keeps the unchanged spawn.
  const group = signal !== undefined;
  const p = Bun.spawn(memoryGitArgv(["-C", dir, ...args], { credentials: true }), { stdout: "pipe", stderr: "pipe", stdin: "ignore", env: memoryGitEnv(), ...(group ? { detached: true } : {}) });
  const send = (name: "SIGTERM" | "SIGKILL") => { if (group) { try { process.kill(-p.pid, name); return; } catch { /* no group left: fall through to the pid */ } } p.kill(name); };
  const unregister = group ? register(p.pid) : () => {};
  // SIGTERM first, so git removes its lock files; SIGKILL only if it is still there after a grace period.
  let hard: ReturnType<typeof setTimeout> | undefined;
  let signalled = false;
  const kill = () => { signalled = true; send("SIGTERM"); hard ??= setTimeout(() => send("SIGKILL"), 2_000); };
  const timer = setTimeout(kill, ms);
  signal?.addEventListener("abort", kill, { once: true });
  try {
    const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code, out: out.trim(), err: err.trim() };
  } finally {
    // git is gone, but a transport child in its group that ignored SIGTERM (a credential helper, a proxy) may not be, and the timer that would have killed it is cleared below. Once the
    // group was signalled, SIGKILL whatever is left of it (ESRCH when nothing is) before it is forgotten: it would otherwise live on at ppid 1 holding the repository.
    if (group && signalled) try { process.kill(-p.pid, "SIGKILL"); } catch { /* the group is already gone */ }
    unregister(); clearTimeout(timer); if (hard) clearTimeout(hard); signal?.removeEventListener("abort", kill);
  }
}

export { git as syncGit };

/** Shared hardening for text history queries and bounded binary object reads. */
function spawnGenerationGit(dir: string, args: string[], group: boolean) {
  const env = memoryGitEnv(process.env, { repositoryIsolation: true });
  delete env.GH_TOKEN; delete env.GITHUB_TOKEN;
  // The shell receives only positional arguments; its umask is child-local.
  return Bun.spawn(["/bin/sh", "-c", 'umask 077; exec "$@"', "amem-git", ...memoryGitArgv(["-C", dir, ...args], { credentials: true })], { stdout: "pipe", stderr: "pipe", stdin: "ignore", env, ...(group ? { detached: true } : {}) });
}

/** Generation-only process isolation; shared-v1 above retains its pre-P9 spawn and environment contract. */
export async function generationSyncGit(dir: string, args: string[], signal?: AbortSignal, ms = STEP_MS): Promise<{ code: number; out: string; err: string }> {
  if (signal?.aborted) return { code: -1, out: "", err: "stopped" };
  // A fixed child-only umask keeps Git-created metadata private without changing the daemon's process umask.
  // Args are positional shell parameters, never interpolated or evaluated as shell code.
  const group = signal !== undefined;   // see `git` above: own process group when the caller has a deadline
  const p = spawnGenerationGit(dir, args, group);
  const send = (name: "SIGTERM" | "SIGKILL") => { if (group) { try { process.kill(-p.pid, name); return; } catch { /* no group left: fall through to the pid */ } } p.kill(name); };
  const unregister = group ? register(p.pid) : () => {};
  // SIGTERM first, so git removes its lock files; SIGKILL only if it is still there after a grace period.
  let hard: ReturnType<typeof setTimeout> | undefined;
  let signalled = false;
  const kill = () => { signalled = true; send("SIGTERM"); hard ??= setTimeout(() => send("SIGKILL"), 2_000); };
  const timer = setTimeout(kill, ms);
  signal?.addEventListener("abort", kill, { once: true });
  try {
    const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code, out: out.trim(), err: err.trim() };
  } finally {
    // git is gone, but a transport child in its group that ignored SIGTERM (a credential helper, a proxy) may not be, and the timer that would have killed it is cleared below. Once the
    // group was signalled, SIGKILL whatever is left of it (ESRCH when nothing is) before it is forgotten: it would otherwise live on at ppid 1 holding the repository.
    if (group && signalled) try { process.kill(-p.pid, "SIGKILL"); } catch { /* the group is already gone */ }
    unregister(); clearTimeout(timer); if (hard) clearTimeout(hard); signal?.removeEventListener("abort", kill);
  }
}


/** Exact Git object bytes. Bounds apply only here, never to full text history audits. */
export async function generationSyncGitBytes(dir: string, args: string[], signal?: AbortSignal, ms = STEP_MS, maxBytes = 2 * 1024 * 1024): Promise<{ code: number; out: Uint8Array; err: string }> {
  const empty = () => new Uint8Array(0);
  if (signal?.aborted) return { code: -1, out: empty(), err: "stopped" };
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || !Number.isFinite(ms) || ms <= 0) return { code: -1, out: empty(), err: "invalid git output bound or deadline" };
  // A bound or deadline can stop this call even without a caller signal, so always own its group.
  const p = spawnGenerationGit(dir, args, true), unregister = register(p.pid);
  const send = (name: "SIGTERM" | "SIGKILL") => {
    try { process.kill(-p.pid, name); } catch { try { p.kill(name); } catch { /* already exited */ } }
  };
  let hard: ReturnType<typeof setTimeout> | undefined, stopped = false, overflow = false;
  const kill = () => { stopped = true; send("SIGTERM"); hard ??= setTimeout(() => send("SIGKILL"), 2_000); };
  const timer = setTimeout(kill, ms);
  signal?.addEventListener("abort", kill, { once: true });
  // Drain both pipes concurrently, including after overflow. Waiting on exit before draining
  // deadlocks a full pipe; cancelling a reader can leave inherited child pipes unaccounted for.
  const collect = async (stream: ReadableStream<Uint8Array>, limit: number, refuse: boolean): Promise<Buffer> => {
    const reader = stream.getReader(), chunks: Buffer[] = []; let size = 0;
    try {
      for (;;) {
        const part = await reader.read(); if (part.done) break;
        const bytes = part.value, remaining = limit - size;
        if (refuse && bytes.byteLength > remaining) { overflow = true; chunks.length = 0; kill(); }
        if (!refuse || !overflow) {
          const keep = Math.min(remaining, bytes.byteLength);
          if (keep) { chunks.push(Buffer.from(bytes.subarray(0, keep))); size += keep; }
        }
      }
      return Buffer.concat(chunks);
    } finally { reader.releaseLock(); }
  };
  const operations = [p.exited, collect(p.stdout, maxBytes, true), collect(p.stderr, 65_536, false)] as const;
  try {
    const [code, out, err] = await Promise.all(operations);
    return overflow ? { code: -1, out: empty(), err: "git output exceeds byte bound" }
      : stopped ? { code: -1, out: empty(), err: "stopped" } : { code, out, err: err.toString("utf8").trim() };
  } catch {
    kill(); await Promise.allSettled(operations);
    return { code: -1, out: empty(), err: "git output unavailable" };
  } finally {
    // Reap descendants even if Git exited first while they retained its pipe handles.
    if (stopped) send("SIGKILL");
    unregister(); clearTimeout(timer); if (hard) clearTimeout(hard); signal?.removeEventListener("abort", kill);
  }
}


/**
 * The `owner/repo` of a remote URL whose host is EXACTLY `github.com` (case-insensitive) over `https://`, `ssh://git@github.com/` or the scp form
 * `[git@]github.com:`; anything else is undefined, so it is `unknown` and never asked. An unanchored match let `https://notgithub.com/acme/notes`,
 * `git@evil-github.com:acme/notes` and `https://git.example.org/mirror/github.com/acme/notes` resolve to `acme/notes` (task #121 review round 1; published 0.6.0
 * has the unanchored form). `http://` and `git://` are not verifiable as private transports and an explicit port is not github.com's, so both are unknown.
 */
export function githubRepoOf(url: string): string | undefined {
  const text = url.trim();
  if (!text || /[\s\u0000-\u001f\u007f\\]/.test(text) || text.length > 512) return undefined;
  let host: string, path: string;
  const scp = /^(?:([A-Za-z0-9._-]+)@)?([^:/@]+):([^/].*)$/.exec(text); // `[user@]host:path`, never a URL with `://`
  if (!text.includes("://") && scp) {
    if (scp[1] !== undefined && scp[1] !== "git") return undefined;
    host = scp[2]!; path = scp[3]!;
  } else {
    let parsed: URL;
    try { parsed = new URL(text); } catch { return undefined; }
    if (parsed.protocol !== "https:" && parsed.protocol !== "ssh:") return undefined;
    if (parsed.port) return undefined;
    if (parsed.search || parsed.hash) return undefined;
    if (parsed.protocol === "ssh:" && parsed.username !== "git") return undefined;
    host = parsed.hostname; path = parsed.pathname.replace(/^\//, "");
  }
  if (host.toLowerCase() !== "github.com") return undefined;
  const match = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/.exec(path);
  return match && match[2] !== "." && match[2] !== ".." ? `${match[1]}/${match[2]}` : undefined;
}

/**
 * GitHub remotes are asked through `gh`, pinned to github.com. Any other URL is private only when it exactly matches the home's
 * person-attested `privateRemotes` (#420); otherwise, or when `gh` cannot answer or the policy is unreadable, it is unknown.
 */
export async function remoteVisibility(url: string): Promise<Visibility> {
  const repo = githubRepoOf(url);
  if (!repo) { try { return loadAmemConfig(memoryHome()).config.privateRemotes?.includes(url) ? "private" : "unknown"; } catch { return "unknown"; } }
  try {
    // GH_HOST (and the enterprise token variables) would send `gh repo view` to a different server: pin it, so the answer is about github.com's repository.
    const env: Record<string, string | undefined> = { ...process.env, GH_HOST: "github.com" };
    delete env.GH_ENTERPRISE_TOKEN; delete env.GITHUB_ENTERPRISE_TOKEN;
    delete env.GH_TOKEN; delete env.GITHUB_TOKEN;
    const p = Bun.spawn(["gh", "repo", "view", repo, "--json", "visibility", "--jq", ".visibility"], { stdout: "pipe", stderr: "ignore", stdin: "ignore", env: env as Record<string, string> });
    const timer = setTimeout(() => p.kill("SIGKILL"), 15_000);
    const [code, out] = await Promise.all([p.exited, new Response(p.stdout).text()]);
    clearTimeout(timer);
    const v = out.trim().toLowerCase();
    // ponytail: `internal` (GitHub Enterprise Cloud: visible to the enterprise's members, not the public) counts as private, as `amem sync` always has. A stricter policy would map it to unknown.
    return code === 0 && (v === "private" || v === "internal") ? "private" : code === 0 && v === "public" ? "public" : "unknown";
  } catch { return "unknown"; }
}

/**
 * #915: the existing sync.lock entry's owner record, read without following a link. `missing` (gone since the failed create) keeps the
 * caller's retry; any entry that is not a regular file, or that changed between the checks, is `broken` and is never touched. The dev/ino
 * comparison between lstat and the open descriptor also covers a platform without O_NOFOLLOW.
 */
function readOwnerRecord(file: string): { owner: string; dev: number; ino: number } | "missing" | "broken" {
  let named;
  try { named = lstatSync(file); } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "broken"; }
  if (!named.isFile()) return "broken";
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "broken"; }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== named.dev || opened.ino !== named.ino) return "broken";
    return { owner: readFileSync(fd, "utf8").trim(), dev: opened.dev, ino: opened.ino };
  } catch { return "broken"; }
  finally { closeSync(fd); }
}

/**
 * One sync per machine at a time: hubs of several projects share the store. A lock whose owner is gone is taken over (a signatureless
 * record too). #911: only an existing record with a signature whose owner is proven live calls `onContention`; an unreadable, malformed,
 * signatureless-live or unknown-liveness record, or an open error other than EEXIST, returns undefined (a broken lock, not contention).
 */
function lock(dir: string, onContention: () => never): (() => void) | undefined {
  const file = join(dir, "sync.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, "wx", 0o600);
      writeSync(fd, `${process.pid} ${processSignature(process.pid) ?? ""}\n`);
      closeSync(fd);
      return () => rmSync(file, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
      const record = readOwnerRecord(file);
      if (record === "missing") continue;
      if (record === "broken") return undefined;
      const [pid, ...sig] = record.owner.split(" "), signature = sig.join(" ") || undefined;
      const live = processLiveness(Number(pid), signature);
      if (live === "live" && signature) onContention();
      if (live !== "gone") return undefined;
      // Reclaim only the regular file whose record was read; a swapped or changed entry is left alone.
      let current;
      try { current = lstatSync(file); } catch { continue; }
      if (!current.isFile() || current.dev !== record.dev || current.ino !== record.ino) return undefined;
      rmSync(file, { force: true });
    }
  }
  return undefined;
}

export interface SyncOptions {
  /** Total pre-dispatch placement mutation wait in ms per publication, excluding network and computation. Default 3000, zero probes once. */
  placementLockWaitMs?: number;
  /** Skip on a home-wide success this many milliseconds ago. Absent or zero disables the check. */
  ifRecentOkWithinMs?: number;
  [syncSettings]?: import("./settings-file.ts").SettingReader;
  [syncStopCause]?: () => StopCause | undefined;
  /** #878: set only by the CLI `sync --if-due`; this placement run may start from the stored `nextPair`. */
  [syncDueResume]?: true;
  /** #878: internal, from `syncMemory` to the inventory driver: the stored hint of a due run. */
  [placementDueStart]?: string;
  [syncCliWriterRefused]?: () => boolean;
  [syncTransportAttempt]?: () => void;
  /** Fresh compatibility facts for an already activated v3 profile; never activates a legacy profile or bypasses policy. */
  placementAttestation?: PlacementCapturePort["attest"];
  /** #418: advisory placement-sync progress reporter; never authority, and a failing sink cannot fail the sync. */
  progress?: SyncProgress;
  /** Set (or replace) the remote first: a person's choice. */
  remote?: string;
  visibility?: (url: string) => Promise<Visibility>;
  /** An extra screen over each outbound row's text, on top of the machine's configured policy (the CLI passes the repository-narrowed policy). */
  screen?: RowScreen;
  /** Host-only policy binding stamp, never authorization or a substitute for screening. */
  policyVersion?: () => string;
  /** A stopping hub aborts: the running git step is killed and the sync ends without touching the store. */
  signal?: AbortSignal;
  /**
   * #578 Q2: this caller may run a placement checkpoint when the next publication refuses the journal-objects bound.
   * Effective only with the home's `syncPlacement.checkpointOnBound` opt-in and a `placementAttestation` port. The CLI
   * `amem sync` (including `--if-due`) and a library host may set it; hooks, `amem mcp` and capture never do.
   */
  placementCheckpoint?: boolean;
}

export { shardSyncBinding, shardSyncSourceBinding } from "./sync-binding.ts";

const NO_SYNC_REMOTE = "no sync remote: a person sets one with `amem sync --remote <private git url>`";

/** Configuration-only preflight: an unconfigured transport has no outbound rows to screen. */
function missingSyncRemote(store: MemoryStore): string | undefined {
  const sharded = store.profile.sharded, generation = store.profile.kind === "generation";
  const dir = sharded ? join(store.profile.home, "shard-sync") : store.dir;
  const repository = sharded ? join(dir, "objects.git") : join(dir, ".git");
  const reason = sharded ? "no shard sync remote configured" : generation ? "no generation sync remote configured" : NO_SYNC_REMOTE;
  if (!existsSync(repository)) return reason;
  const args = [...(sharded ? ["--git-dir", repository] : []), "remote", "get-url", "origin"];
  // Admission below must remain synchronous until it acquires the mutation lock.
  const remote = memoryGitSync(["-C", dir, ...args], { encoding: "utf8", timeout: STEP_MS,
    env: memoryGitEnv(process.env, { repositoryIsolation: generation }) });
  return remote.status === 0 && remote.stdout.trim() ? undefined : reason;
}

export async function syncMemory(store: MemoryStore, opts: SyncOptions = {}): Promise<SyncResult> {
  assertFormatFloor(store.profile.home, "sync");
  const home = store.profile.home;
  const setting = opts[syncSettings];
  if (!opts.signal?.aborted && syncSucceededRecently(home, opts.ifRecentOkWithinMs, Date.now(), setting))
    return { ok: true, pushed: false, entries: 0, skipped: "recent-success" };
  const rebind = successorBindingForHome(home, store.profile);
  const placementRefusal = (rebind ? undefined : purgePublicationRefusal(store.profile.home)) ?? placementRuntimeRefusal(store.profile.home, store.profile);
  if (placementRefusal) return { ok: false, pushed: false, entries: 0, error: placementRefusal };
  let attempted = false;
  const transportOptions: SyncOptions = { ...opts, [syncTransportAttempt]: () => { if (!opts.signal?.aborted) attempted = true; } };
  delete transportOptions[placementDueStart];
  if (store.profile.publicationFormat === "agent-mem.sync-placement/v1") {
    // #450: the whole activated inventory, independent of the binding that opened `store`.
    const [{ syncPlacementInventory, placementResumeHint, placementResumeInfo }, { syncPlacementMemory }, { openShardStore }] = await Promise.all([import("./sync-placement-inventory.ts"), import("./sync-placement-transport.ts"), import("./store.ts")]);
    // #878: only a scheduled run reads the hint; a plain run and a library host keep the canonical order.
    const dueHint = opts[syncDueResume] === true ? readSyncState(home, setting).nextPair : undefined;
    if (dueHint !== undefined) transportOptions[placementDueStart] = dueHint;
    const held = store.openedSyncTargets(), opened = new Set<MemoryStore>();
    // A realm the caller already holds is reused (no second lease or fence file); others are opened and closed per publication.
    const reuse = (realm: { scope: "user" } | { scope: "project"; key: string }) => held.find(item => realm.scope === "user" ? item.profile.shardUser : !item.profile.shardUser && item.profile.shardKey === realm.key);
    // #868: without a caller callback the inventory creates its own status reporter once its pre-work refusals pass.
    const result = await syncPlacementInventory(home, transportOptions, {
      open: realm => reuse(realm) ?? (() => { const fresh = openShardStore({ memoryDir: home, deferPromotions: true, ...(realm.scope === "user" ? { user: true } : { project: realm.key }) }); opened.add(fresh); return fresh; })(),
      close: item => { if (opened.delete(item)) item.close(); },
      publish: (primary, targets, options) => syncPlacementMemory(primary, options, undefined, undefined, undefined, targets),
      ...(!rebind && opts.placementCheckpoint === true && opts.placementAttestation && checkpointOnBoundOptIn(home)
        ? { checkpointOnBound: async () => (await import("./sync-placement-checkpoint-person.ts")).checkpointOnBound(home, opts.placementAttestation!, undefined, opts.signal) } : {}),
    });
    const stop = opts[syncStopCause]?.();
    const remoteOutcome = result.ok || stop === "deadline" || result.failure?.cause === "remote"
      || result.failure?.cause === "unknown-outcome" || result.placementPublication?.refusal?.category === "remote";
    const cliWriterRefused = !result.ok && opts[syncCliWriterRefused]?.() === true;
    if ((attempted && remoteOutcome || cliWriterRefused) && !result.skipped && stop !== "person" && (!opts.signal?.aborted || stop === "deadline" || result.ok))
    {
      const info = (result as unknown as Record<symbol, import("./sync-placement-inventory.ts").PlacementResumeInfo | undefined>)[placementResumeInfo];
      recordSyncAttempt(home, result.ok, Date.now(), stop === "deadline", // A CLI writer refusal keeps the prior hint even when it coincides with the deadline (it is reported as stopped once aborted).
      cliWriterRefused ? undefined : info ? placementResumeHint(info, stop) : result.ok ? null : undefined, setting);
    }
    return result;
  }
  const result = await syncLegacyMemory(store, transportOptions);
  const stop = opts[syncStopCause]?.();
  if (attempted && (result.ok || (!opts.signal?.aborted || stop === "deadline") && syncOutcome(result.error ?? "sync failed", stop) !== "local"))
    recordSyncAttempt(home, result.ok, Date.now(), stop === "deadline", undefined, setting);
  return result;
}

async function syncLegacyMemory(store: MemoryStore, opts: SyncOptions): Promise<SyncResult> {
  if (opts.signal?.aborted) return { ok: false, pushed: false, entries: 0, error: "stopped" };
  if (!opts.remote) {
    try {
      const error = missingSyncRemote(store);
      if (opts.signal?.aborted) return { ok: false, pushed: false, entries: 0, error: "stopped" };
      if (error) return { ok: false, pushed: false, entries: 0, error };
    } catch { return { ok: false, pushed: false, entries: 0, error: "sync remote configuration unavailable" }; }
  }
  if (store.profile.sharded) {
    try {
      // Refresh only through the existing proved monotone profile rebind before pinning this attempt.
      for (const target of store.openedSyncTargets()) rebindPublicPruneProfile(target.profile);
      const binding = shardSyncBinding(store), policyVersion = opts.policyVersion?.();
      const assertBinding = () => {
        if (opts.policyVersion?.() !== policyVersion || shardSyncBinding(store) !== binding) throw new Error("binding changed");
      };
      assertBinding();
      const screen = outboundScreen(store.profile.home, opts.screen);
      const pass: RowScreen = row => { assertBinding(); const accepted = screen(row); assertBinding(); if (typeof accepted !== "boolean") throw new Error("invalid screen result"); return accepted; };
      const errors: string[] = [];
      for (const target of store.openedSyncTargets()) {
        const screened = screenOutboundRows(target, pass); assertBinding();
        if (!screened.ok) errors.push(screened.reason);
      }
      if (errors.length) return { ok: false, pushed: false, entries: 0, error: errors.join("; ") };
      const transport = await import("./shard-sync.ts"); assertBinding();
      return transport.syncShardedMemory(store, opts);
    } catch { return { ok: false, pushed: false, entries: 0, error: "sharded sync binding or policy unavailable or changed" }; }
  }
  // F4: before anything is staged or pushed, this machine's own long-term notes pass the person's configured policy (every profile: single log, generation, shards).
  const pass = outboundScreen(store.profile.home, opts.screen), errors: string[] = [];
  for (const target of store.openedSyncTargets()) {
    const screened = target.profile.kind === "generation" ? screenOutboundRows(target, pass) : screenOwnSegment(target.dir, target.machine.id, pass);
    if (!screened.ok) errors.push(screened.reason);
  }
  if (errors.length) return { ok: false, pushed: false, entries: 0, error: errors.join("; ") };
  if (store.profile.kind === "generation") return syncGenerationMemory(store, opts);
  const dir = store.dir;
  const fail = (error: string): SyncResult => ({ ok: false, pushed: false, entries: 0, error });
  if (opts.signal?.aborted) return fail("stopped");
  let release: (() => void) | undefined;
  try { release = lock(dir, syncLockBusy); } catch (error) { if (error instanceof SyncLockBusy) return busyOrStopped(opts); throw error; }
  if (!release) return fail(SYNC_LOCK_BROKEN);
  let releaseMutation: (() => void) | undefined, releaseCurated: (() => void) | undefined;
  try {
    releaseMutation = lockedMutation(() => acquireMutation(dir, store.profile.home, undefined, undefined, syncLockBusy));
    releaseCurated = store.beginCuratedCacheUpdate();
    // Holding sync.lock, no other git runs in this repository: what a killed one left behind is stale.
    rmSync(join(dir, ".git", "index.lock"), { force: true });
    if (existsSync(join(dir, ".git", "MERGE_HEAD"))) await git(dir, ["merge", "--abort"]);
    if (!existsSync(join(dir, ".git"))) {
      const init = await git(dir, ["init", "-q"], opts.signal);
      if (init.code !== 0) return fail(`git init failed: ${init.err.slice(0, 200)}`);
      await git(dir, ["symbolic-ref", "HEAD", "refs/heads/main"], opts.signal);
    }
    if (!existsSync(join(dir, ".gitignore")) || readFileSync(join(dir, ".gitignore"), "utf8") !== GITIGNORE) writeFileSync(join(dir, ".gitignore"), GITIGNORE, { mode: 0o600 });
    if (opts.remote) {
      await git(dir, ["remote", "remove", "origin"], opts.signal);
      const add = await git(dir, ["remote", "add", "origin", opts.remote], opts.signal);
      if (add.code !== 0) return fail(`the remote could not be set: ${add.err.slice(0, 200)}`);
    }
    const url = (await git(dir, ["remote", "get-url", "origin"], opts.signal)).out;
    if (opts.signal?.aborted) return fail("stopped");
    if (!url) return fail(NO_SYNC_REMOTE);
    // Long-term entries hold note text: a public remote would publish them.
    const visibility = await (opts.visibility ?? remoteVisibility)(url);
    if (visibility === "public") return fail("the sync remote is public; memory syncs only to a private remote");
    const warning = visibility === "unknown" ? "the sync remote's visibility is unknown; keep it private" : undefined;

    const own = `log/${store.machine.id}.jsonl`;
    const who = ["-c", "user.name=agent-hub", "-c", `user.email=agent-hub@${store.machine.id}.invalid`];
    const staged = await git(dir, ["add", "--", ".gitignore", ...(existsSync(join(dir, own)) ? [own] : [])], opts.signal);
    if (staged.code !== 0) return fail(`git add failed: ${staged.err.slice(0, 200)}`); // never a push that left this machine's entries out
    if ((await git(dir, ["diff", "--cached", "--quiet"], opts.signal)).code === 1) {
      const commit = await git(dir, [...who, "commit", "-q", "--no-verify", "-m", `memory: ${store.machine.label}`], opts.signal);
      if (commit.code !== 0) return fail(`commit failed: ${commit.err.slice(0, 200)}`);
    }
    const pull = async (): Promise<string | undefined> => {
      opts[syncTransportAttempt]?.();
      const fetch = await git(dir, ["fetch", "-q", "origin"], opts.signal);
      if (fetch.code !== 0) return `fetch failed: ${fetch.err.slice(0, 200)}`;
      if ((await git(dir, ["rev-parse", "--verify", "-q", "refs/remotes/origin/main"], opts.signal)).code !== 0) return undefined; // an empty remote
      if ((await git(dir, ["rev-parse", "--verify", "-q", "HEAD"], opts.signal)).code !== 0) {
        const checkout = await git(dir, ["checkout", "-q", "-B", "main", "refs/remotes/origin/main"], opts.signal);
        return checkout.code === 0 ? undefined : `checkout failed: ${checkout.err.slice(0, 200)}`;
      }
      // Each machine writes only its own segment, and every machine starts its own history: unrelated, never conflicting.
      const merge = await git(dir, [...who, "merge", "-q", "--no-edit", "--no-verify", "--allow-unrelated-histories", "refs/remotes/origin/main"], opts.signal);
      if (merge.code !== 0) { await git(dir, ["merge", "--abort"]); return `merge failed: ${merge.err.slice(0, 200)}`; } // cleanup runs even when stopping
      return undefined;
    };
    const pulled = await pull();
    if (pulled) return fail(pulled);
    let pushed = false;
    if ((await git(dir, ["rev-parse", "--verify", "-q", "HEAD"], opts.signal)).code === 0) {
      let push = await git(dir, ["push", "-q", "origin", "HEAD:refs/heads/main"], opts.signal);
      if (push.code !== 0) { // another machine pushed in between: take its history, then push once more
        const again = await pull();
        if (again) return fail(again);
        push = await git(dir, ["push", "-q", "origin", "HEAD:refs/heads/main"], opts.signal);
      }
      if (push.code !== 0) return fail(`push failed: ${push.err.slice(0, 200)}`);
      pushed = true;
    }
    if (opts.signal?.aborted) return fail("stopped");
    return store.withDeferredPromotions(() => {
      store.refresh();
      return { ok: true, pushed, entries: store.counts().long, ...(warning ? { warning } : {}) };
    });
  } catch (e) {
    if (e instanceof SyncLockBusy) return busyOrStopped(opts);
    return fail((e as Error).message.slice(0, 200));
  } finally { try { releaseMutation?.(); } finally { try { releaseCurated?.(); } finally { release(); } } }
}
