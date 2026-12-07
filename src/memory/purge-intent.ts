import { lstatSync } from "node:fs";
import { join } from "node:path";

/** Stable-home barriers. Even malformed or link-shaped evidence blocks access. */
export const PURGE_INTENT_FILE = "purge-intent.json";
export const PURGE_PUBLICATION_BLOCK_FILE = "purge-publication-block.json";
export const PURGE_PENDING = "A local purge is pending; keep the home closed and use amem doctor to check status.";
export const PURGE_REMOTE_MOVE = "Freeze writes to the old remote. Verify the sanitized successor covers every published realm. Seed a new positively private remote from the verified successor only. Rebind each participating home after preview and confirmation, then retire access to the old remote. The old remote, its refs and retained copies are unreached. Rotate or revoke the leaked credential.";
export const PURGE_PUBLICATION_BLOCKED = "Publication is blocked after a local purge; see docs/purge-design.md, First implementation: local purge and manual remote move.";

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

/** Local-first: alternate remote spellings never bypass this home-wide block. */
export function purgePublicationRefusal(home: string): string | undefined {
  if (purgePending(home)) return PURGE_PENDING;
  if (barrierPresent(home, PURGE_PUBLICATION_BLOCK_FILE)) return PURGE_PUBLICATION_BLOCKED;
}
