import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { briefCacheFile, readBriefCache, type BriefCacheBinding } from "./brief-cache.ts";
import { captureShardDir } from "./memory/shard.ts";

/** #1016: `amem status` view of the SessionStart recap. Read only: it never creates the machine identity, a shard
 * directory or a cache file, so an absent identity or directory reports `missing`. */
export interface SessionRecapStatus {
  enabled: boolean;
  captureBriefCache: "present" | "partial" | "missing" | "invalid" | "unbound";
}

/** The existing machine identity only; `machineId()` would create one on a fresh home. */
function existingMachine(home: string): string | undefined {
  try {
    const file = join(home, "machine.json"), stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 4096) return undefined;
    const id = (JSON.parse(readFileSync(file, "utf8")) as { id?: unknown }).id;
    return typeof id === "string" && /^[0-9a-f]{16}$/.test(id) ? id : undefined;
  } catch { return undefined; }
}

export function sessionRecapStatus(home: string, project: string | undefined, enabled: boolean): SessionRecapStatus {
  if (!project) return { enabled, captureBriefCache: "unbound" };
  try {
    const machine = existingMachine(home);
    if (!machine) return { enabled, captureBriefCache: "missing" };
    const binding: BriefCacheBinding = { directory: captureShardDir(home, project, machine), project, section: "capture" };
    try { lstatSync(briefCacheFile(binding, 2)); } catch (error) {
      return { enabled, captureBriefCache: (error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR" ? "missing" : "invalid" };
    }
    const cache = readBriefCache(binding, 2);
    return { enabled, captureBriefCache: !cache ? "invalid" : cache.partial ? "partial" : "present" };
  } catch { return { enabled, captureBriefCache: "invalid" }; }
}
