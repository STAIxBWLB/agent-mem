import { createHash } from "node:crypto";
import { lstatSync, opendirSync } from "node:fs";
import { join } from "node:path";
import { collectBindingReads } from "./binding-read-set.ts";
import { legacyProfileMarkerShape } from "./generation.ts";
import { realPath } from "./platform.ts";
import { homeBindingPaths } from "./home-binding-fence.ts";
import { shardDir, userShardDir } from "./shard.ts";
import { readActivePlacementBinding } from "./sync-placement-active.ts";
import { readPlacementRuntimeMarkerSnapshots } from "./sync-placement-guard.ts";
import { PLACEMENT_CHECKPOINT_DIR, PLACEMENT_CHECKPOINT_LIMIT, PLACEMENT_CHECKPOINT_WINDOWS,
  PLACEMENT_CHECKPOINT_ARCHIVE_MAX_MEMBERS } from "./sync-placement-checkpoint-format.ts";
import { validatePlacementProfile } from "./sync-placement-format.ts";
import { PLACEMENT_JOURNAL_MAX_OBJECTS } from "./sync-placement-journal-format.ts";
import { REALM_EXTENSION_LOG } from "./sync-placement-realm-extension-storage.ts";
import { REALM_INTENT_PREFIX } from "./sync-placement-realm-pending.ts";
import { WRITER_RENEWAL_INTENT_FILE } from "./sync-placement-writer-revision-format.ts";

function unavailable(): never {
  throw new Error("profile revision unavailable; run amem doctor and resolve the profile again");
}

/** Opaque invalidation hint, never a binding or an admission proof. Pass the resolved project key.
 * Compare around a successful resolution and discard the result on a change or error. */
export function profileRevision(memoryDir: string, opts: { project?: string; user?: boolean } = {}): string {
  const home = realPath(memoryDir), digest = createHash("sha256");
  if (opts.project !== undefined && (!opts.project || opts.user)) unavailable();
  digest.update(JSON.stringify([home, opts.project, !!opts.user]));
  function observe(file: string, kind: "file" | "directory" | "either" = "file"): boolean {
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (stat) {
      if (stat.isDirectory() ? kind === "file" : !stat.isFile() || kind === "directory") unavailable();
    }
    digest.update(JSON.stringify([file, stat && [stat.dev, stat.ino, stat.mode, stat.uid, stat.nlink,
      stat.size, stat.mtimeNs, stat.ctimeNs].map(String)]));
    return !!stat;
  }
  function names(dir: string, limit: number): string[] {
    const reader = opendirSync(dir), result: string[] = [];
    try {
      for (let entry; (entry = reader.readSync()); ) {
        if (result.length >= limit) unavailable();
        result.push(entry.name);
      }
      return result.sort();
    } finally { reader.closeSync(); }
  }
  function generation(dir: string) {
    if (!observe(dir, "directory")) return;
    for (const name of ["project.json", "generation.json", "generation-seal.json", "migration-sources.json",
      "machine.json", "prune-translations.jsonl"]) observe(join(dir, name));
    for (const name of ["legacy", "legacy-main"]) observe(join(dir, name), "directory");
  }
  const { profile, shards } = readPlacementRuntimeMarkerSnapshots(home);
  const selector = legacyProfileMarkerShape(profile) ? profile : validatePlacementProfile(profile);
  // Include the original activation's prune set and any subsequent input chain
  // consulted by the binding reader. The fixed paths also cover absent markers.
  const evidence = selector?.schema === "agent-mem.profile/v3"
    ? collectBindingReads(() => readActivePlacementBinding(home, profile, shards)).paths : [];
  const selected = selector && "pruneInputSetHash" in selector ? selector : undefined;
  for (const file of homeBindingPaths(home, selected, evidence)) observe(file, "either");
  for (const name of ["machine.json", "formats.json", REALM_EXTENSION_LOG, WRITER_RENEWAL_INTENT_FILE]) observe(join(home, name));
  if (shards !== undefined) {
    generation(userShardDir(home));
    if (opts.project && observe(join(home, "projects"), "directory")) generation(shardDir(home, opts.project));
  } else if (selector?.generation && observe(join(home, "generations"), "directory")) {
    generation(join(home, "generations", selector.generation));
  }
  if (selector?.schema === "agent-mem.profile/v3") {
    for (const name of names(home, 20_000)) if (name.startsWith(REALM_INTENT_PREFIX)) observe(join(home, name));
    // A directory stamp misses in-place appends. Include the live tail and frozen
    // members without reading journal contents or decoding checkpoint payloads.
    let remaining = PLACEMENT_CHECKPOINT_ARCHIVE_MAX_MEMBERS + PLACEMENT_JOURNAL_MAX_OBJECTS;
    function members(dir: string) {
      if (!observe(dir, "directory")) return;
      for (const name of names(dir, remaining)) { observe(join(dir, name)); remaining--; }
    }
    members(join(home, "sync-placement", "epochs", selector.placementHead));
    const root = join(home, PLACEMENT_CHECKPOINT_DIR), dir = join(root, selector.placementHead);
    if (observe(root, "directory") && observe(dir, "directory")) {
      for (const name of names(dir, 4)) {
        const file = join(dir, name);
        if (name !== PLACEMENT_CHECKPOINT_WINDOWS) observe(file);
        else if (observe(file, "directory")) {
          for (const child of names(file, PLACEMENT_CHECKPOINT_LIMIT + 1)) members(join(file, child));
        }
      }
    }
  }
  return digest.digest("hex");
}
