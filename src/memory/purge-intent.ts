import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";

/** Stable-home barriers. Even malformed or link-shaped evidence blocks access. */
export const PURGE_INTENT_FILE = "purge-intent.json";
export const PURGE_PUBLICATION_BLOCK_FILE = "purge-publication-block.json";
export const PURGE_PENDING = "A local purge is pending; keep the home closed and use amem doctor to check status.";
export const PURGE_PUBLICATION_BLOCKED = "Publication is blocked after a local purge; see the new private remote procedure in the purge documentation.";

function barrierPresent(home: string, file: string): boolean {
  try { return lstatSync(join(home, file), { throwIfNoEntry: false }) !== undefined; }
  catch { return true; }
}

export function purgePending(home: string): boolean {
  return barrierPresent(home, PURGE_INTENT_FILE);
}

export function assertNoPendingPurge(home: string): void {
  if (purgePending(home)) throw new Error(PURGE_PENDING);
}

/** Mutation directories include the home and its project and transport directories. */
export function assertPurgeMutationAllowed(dir: string): void {
  for (let path = dir; ; path = dirname(path)) {
    assertNoPendingPurge(path);
    if (dirname(path) === path) return;
  }
}

/** Local-first: alternate remote spellings never bypass this home-wide block. */
export function purgePublicationRefusal(home: string): string | undefined {
  if (purgePending(home)) return PURGE_PENDING;
  if (barrierPresent(home, PURGE_PUBLICATION_BLOCK_FILE)) return PURGE_PUBLICATION_BLOCKED;
}
