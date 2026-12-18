import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { briefCacheFile, readBriefCache } from "./brief-cache.ts";
import { assertFormatFloor } from "./memory/formats.ts";
import { captureShardDir } from "./memory/shard.ts";
import type { SessionRecapStatus } from "./memory/status-text.ts";

/** machineId() initializes a new home. Status only reads an existing identity. */
function existingMachine(home: string): string | undefined | null {
  const file = join(home, "machine.json"), named = lstatSync(file, { throwIfNoEntry: false });
  if (!named) return undefined;
  if (!named.isFile() || named.nlink !== 1 || named.uid !== process.getuid?.() || (named.mode & 0o022) !== 0
    || named.size < 1 || named.size > 4096) return null;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (stat.dev !== named.dev || stat.ino !== named.ino || stat.ctimeMs !== named.ctimeMs) return null;
    const bytes = Buffer.alloc(named.size + 1);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== named.size || fstatSync(fd).ctimeMs !== named.ctimeMs) return null;
    const id: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, named.size)))?.id;
    return typeof id === "string" && /^[a-f0-9]{16}$/.test(id) ? id : null;
  } finally { closeSync(fd); }
}

/** Project is the shared SessionStart binding, including aliases. Never open a store or refresh a cache. */
export function sessionRecapStatus(home: string, project: string | undefined, enabled: boolean): SessionRecapStatus {
  if (!project) return { enabled, captureBriefCache: "unbound" };
  try {
    assertFormatFloor(home, "capture");
    const machine = existingMachine(home);
    if (machine === undefined) return { enabled, captureBriefCache: "missing" };
    if (machine === null) return { enabled, captureBriefCache: "invalid" };
    const binding = { directory: captureShardDir(home, project, machine), project, section: "capture" as const };
    if (!lstatSync(briefCacheFile(binding, 2), { throwIfNoEntry: false })) return { enabled, captureBriefCache: "missing" };
    const cache = readBriefCache(binding, 2);
    return { enabled, captureBriefCache: !cache ? "invalid" : cache.partial ? "partial" : "present" };
  } catch { return { enabled, captureBriefCache: "invalid" }; }
}
