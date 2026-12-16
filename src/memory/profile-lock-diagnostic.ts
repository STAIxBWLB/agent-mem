/** Read-only error hints. Only the lock writer may reclaim a proven orphan. */
import type { BigIntStats } from "node:fs";
import type { Liveness } from "./platform.ts";
import { lazyModule } from "./lazy-module.ts";

const inspection = lazyModule(() => require("./profile-lock-inspection.ts") as typeof import("./profile-lock-inspection.ts"));

export type PlacementMutationSurface = Exclude<ProfileLockError["operation"], "unknown">;
export function isPlacementMutation(value: unknown): value is PlacementMutationSurface {
  return value === "admit" || value === "checkpoint" || value === "renewal";
}

/** withProfileLock's contention error; internal (not re-exported by the package root), matched by the bounded placement fence (#805). */
export const PROFILE_LOCK_CONTENDED_MESSAGE = "profile lock held by a live or unknown owner";
const messages={
  shards:"An interrupted or still-running shard migration retains profile.lock; wait for it to finish or run amem migrate --shards --resume.",
  prune:"An interrupted or still-running public-prune view migration retains profile.lock; wait for it to finish or run amem migrate --public-prune-view --resume.",
  activation:"An interrupted or still-running sync-placement activation retains profile.lock; run amem migrate --sync-placement --resume, or amem migrate --sync-placement --abandon only while both markers retain their original v2 bytes.",
  renewal:"An interrupted or still-running writer-inventory renewal retains profile.lock; run amem migrate --sync-placement --resume, or amem migrate --sync-placement --abandon only before the first commit-log byte.",
  staging:"An interrupted or still-running writer-inventory renewal retains profile.lock and unpublished intent staging; run amem migrate --sync-placement --abandon, then amem migrate --sync-placement --dry-run before another apply.",
} as const;
export type Family = keyof typeof messages;
const recognised=new WeakMap<object,string>();
const unknownNext = "Retry after the owning command ends. If the lock persists with no amem command running, check the shard migration state with amem status.";
export const UNKNOWN_PROFILE_LOCK_MESSAGE = "profile lock prevents reader admission. The operation and owner state are unknown. " + unknownNext;

function lockMessage(operation: ProfileLockError["operation"], state: Liveness, recovery?: "admission" | "renewal" | "staging"): string {
  if (!isPlacementMutation(operation)) return UNKNOWN_PROFILE_LOCK_MESSAGE;
  const name = operation === "admit" ? "realm admission" : operation === "checkpoint" ? "checkpoint" : "writer-inventory renewal";
  if (state === "live") return `Sync placement ${name} holds the profile lock. Wait for it to finish and retry the read.`;
  if (state !== "gone") return `Sync placement ${name} holds the profile lock. The owner state is unknown. ${unknownNext}`;
  if (operation === "renewal") return recovery === "staging" ? messages.staging : recovery === "renewal" ? messages.renewal
    : "The writer-inventory renewal owner is gone with no retained renewal. If no checkpoint is pending, run amem migrate --sync-placement --checkpoint --resume to reclaim the profile lock.";
  if (operation === "checkpoint") return "The checkpoint owner is gone. Run amem migrate --sync-placement --checkpoint --resume to reclaim the profile lock.";
  return recovery === "admission"
    ? "The realm admission owner is gone. From the project being admitted, run amem migrate --sync-placement --admit . --resume to reclaim the profile lock."
    : "The realm admission owner is gone with no retained admission. If no checkpoint is pending, run amem migrate --sync-placement --checkpoint --resume to reclaim the profile lock.";
}

/** #890: a refusal, never authority to remove the lock. Hosts may retry a live holder later. */
export class ProfileLockError extends Error {
  readonly cause = "profile_lock" as const;
  readonly retryable: boolean;
  constructor(readonly operation: "admit" | "checkpoint" | "renewal" | "unknown", readonly ownerState: "live" | "gone" | "unknown",
    recovery?: "admission" | "renewal" | "staging") {
    super(lockMessage(operation, ownerState, recovery));
    this.name = "ProfileLockError";
    this.retryable = isPlacementMutation(operation) && ownerState === "live";
    recognised.set(this, this.message);
  }
}
/** A privacy-safe exception carries only one of our fixed messages, never a caught message or path. */
export function rememberProfileLockError(error:object,text:string):void {
  if((Object.values(messages) as readonly string[]).includes(text))recognised.set(error,text);
}
export function safeProfileLockMessage(error:unknown):string|undefined {
  return error!==null&&(typeof error==="object"||typeof error==="function")?recognised.get(error):undefined;
}
export function isPublicPruneLock(error: unknown): boolean {
  return safeProfileLockMessage(error) === messages.prune;
}

export function profileLockRefusal(home: string): string | undefined {
  const result = inspection().inspectLock(home);
  return typeof result === "string" ? messages[result] : result?.message;
}
export function profileLockRecoveryError(home: string, observed?: BigIntStats): Error | undefined {
  const result = inspection().inspectLock(home, observed);
  if (typeof result !== "string") return result;
  const text = messages[result], error = new Error(text);
  error.name = "ProfileLockMigrationError";
  rememberProfileLockError(error, text);
  return error;
}
