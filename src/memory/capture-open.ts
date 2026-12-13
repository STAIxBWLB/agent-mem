import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertFormatFloor } from "./formats.ts";
import { memoryBase } from "./home.ts";
import { captureShardDir, readShardDescriptor, resolveAlias, shardKeyHash } from "./shard.ts";
import { CaptureStore, type CaptureOptions } from "./capture.ts";

/** Open an existing machine-local capture database without materializing an absent project shard. Callers repeat
 * this probe while absent, so a later admitted writer in this or another process becomes visible. */
export function openCaptureStoreIfPresent(opts: CaptureOptions): CaptureStore | undefined {
  if (typeof opts.project !== "string" || !opts.project.trim()) throw new Error("capture shards need a project key");
  const base = opts.memoryDir ?? memoryBase(opts.home);
  assertFormatFloor(base, "capture");
  const key = resolveAlias(base, opts.project), machine = opts.machine ?? (() => {
    const file = join(base, "machine.json"), stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error("capture machine identity unavailable");
    const value = JSON.parse(readFileSync(file, "utf8")) as { id?: unknown };
    return typeof value?.id === "string" && /^[a-f0-9]{16}$/.test(value.id) ? value.id : undefined;
  })();
  const descriptor = machine ? readShardDescriptor(base, shardKeyHash(key)) : undefined;
  if (!machine || descriptor?.key !== key) return undefined;
  const file = join(captureShardDir(base, opts.project, machine), "capture.db"), stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("capture database unavailable");
  return new CaptureStore({ ...opts, memoryDir: base, machine });
}
