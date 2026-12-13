import { lstatSync, readFileSync, readdirSync } from "node:fs";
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
  const key = resolveAlias(base, opts.project), projectDir = join(base, "projects", shardKeyHash(key));
  const hasAnyCaptureDatabase = (): boolean => {
    const root = join(projectDir, "machine"), rootStat = lstatSync(root, { throwIfNoEntry: false });
    if (!rootStat) return false;
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("capture machine directory unavailable");
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error("capture machine directory unavailable");
      const file = join(root, entry.name, "capture.db"), stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat) return true;
    }
    return false;
  };
  const descriptorFile = join(projectDir, "project.json"), descriptorStat = lstatSync(descriptorFile, { throwIfNoEntry: false });
  let descriptor: ReturnType<typeof readShardDescriptor> = undefined;
  if (descriptorStat) {
    if (!descriptorStat.isFile() || descriptorStat.isSymbolicLink() || descriptorStat.size > 4096) throw new Error(`${descriptorFile} holds no valid shard descriptor`);
    descriptor = readShardDescriptor(base, shardKeyHash(key));
    if (!descriptor) throw new Error(`${descriptorFile} holds no valid shard descriptor`);
    if (descriptor.key !== key) throw new Error("capture project identity mismatch");
  }
  const machineFile = join(base, "machine.json"), machineStat = lstatSync(machineFile, { throwIfNoEntry: false });
  let homeMachine: string | undefined;
  if (machineStat) {
    if (!machineStat.isFile() || machineStat.isSymbolicLink() || machineStat.size > 4096) throw new Error("capture machine identity unavailable");
    let value: { id?: unknown };
    try { value = JSON.parse(readFileSync(machineFile, "utf8")) as { id?: unknown }; } catch { throw new Error("capture machine identity unavailable"); }
    if (typeof value?.id !== "string" || !/^[a-f0-9]{16}$/.test(value.id)) throw new Error("capture machine identity unavailable");
    homeMachine = value.id;
  } else if (!opts.machine && hasAnyCaptureDatabase()) throw new Error("capture machine identity unavailable");
  const machine = opts.machine ?? homeMachine;
  if (machine !== undefined && !/^[a-f0-9]{16}$/.test(machine)) throw new Error("capture machine identity unavailable");
  if (!descriptor) {
    if (machine && lstatSync(join(captureShardDir(base, opts.project, machine), "capture.db"), { throwIfNoEntry: false })) throw new Error(`${descriptorFile} holds no valid shard descriptor`);
    return undefined;
  }
  if (!machine) return undefined;
  const file = join(captureShardDir(base, opts.project, machine), "capture.db"), stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("capture database unavailable");
  return new CaptureStore({ ...opts, memoryDir: base, machine });
}
