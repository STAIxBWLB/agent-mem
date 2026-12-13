import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { assertFormatFloor } from "./formats.ts";
import { memoryBase } from "./home.ts";
import { captureShardDir, readShardDescriptor, resolveAlias, shardKeyHash } from "./shard.ts";
import { CaptureStore, type CaptureOptions } from "./capture.ts";

/** Open an existing machine-local capture database without materializing an absent project shard. Callers repeat
 * this probe while absent, so a later admitted writer in this or another process becomes visible. */
export function openCaptureStoreIfPresent(opts: CaptureOptions): CaptureStore | undefined {
  if (typeof opts.project !== "string" || !opts.project.trim()) {
    // refusal-by-design: operator-knowledge capture reads require the caller to bind a non-empty project key.
    throw new Error("capture shards need a project key");
  }
  const base = opts.memoryDir ?? memoryBase(opts.home);
  assertFormatFloor(base, "capture");
  const key = resolveAlias(base, opts.project), projectDir = join(base, "projects", shardKeyHash(key));
  const unavailableMachineDirectory = (): never => {
    // refusal-by-design: world-action repair the machine directory and its entries before reading capture data.
    throw new Error("capture machine directory unavailable; restore a regular machine directory and retry");
  };
  const hasAnyCaptureDatabase = (): boolean => {
    const root = join(projectDir, "machine"), rootStat = lstatSync(root, { throwIfNoEntry: false });
    if (!rootStat) return false;
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) unavailableMachineDirectory();
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) unavailableMachineDirectory();
      const file = join(root, entry.name, "capture.db"), stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat) return true;
    }
    return false;
  };
  const descriptorFile = join(projectDir, "project.json"), descriptorStat = lstatSync(descriptorFile, { throwIfNoEntry: false });
  const invalidDescriptor = (): never => {
    // refusal-by-design: world-action restore a valid project.json before reading capture data from this shard.
    throw new Error(`${descriptorFile} holds no valid shard descriptor; restore a valid project.json before retrying`);
  };
  let descriptor: ReturnType<typeof readShardDescriptor> = undefined;
  if (descriptorStat) {
    if (!descriptorStat.isFile() || descriptorStat.isSymbolicLink() || descriptorStat.size > 4096) invalidDescriptor();
    descriptor = readShardDescriptor(base, shardKeyHash(key));
    if (!descriptor) return invalidDescriptor();
    if (descriptor.key !== key) {
      // refusal-by-design: world-action restore the project key that matches this shard descriptor.
      throw new Error("capture project identity mismatch; restore a project.json for the resolved project key and retry");
    }
  }
  const machineFile = join(base, "machine.json"), machineStat = lstatSync(machineFile, { throwIfNoEntry: false });
  const unavailableMachineIdentity = (): never => {
    // refusal-by-design: world-action restore a valid home machine.json identity before reading capture data.
    throw new Error("capture machine identity unavailable; run amem doctor --json to inspect capture status, then restore a valid machine.json and retry");
  };
  let homeMachine: string | undefined;
  if (machineStat) {
    if (!machineStat.isFile() || machineStat.isSymbolicLink() || machineStat.size > 4096) unavailableMachineIdentity();
    let value: unknown;
    try { value = JSON.parse(readFileSync(machineFile, "utf8")) as unknown; } catch { return unavailableMachineIdentity(); }
    if (!value || typeof value !== "object" || Array.isArray(value) || typeof (value as { id?: unknown }).id !== "string" || !/^[a-f0-9]{16}$/.test((value as { id: string }).id)) return unavailableMachineIdentity();
    homeMachine = (value as { id: string }).id;
  } else if (!opts.machine && hasAnyCaptureDatabase()) unavailableMachineIdentity();
  const machine = opts.machine ?? homeMachine;
  if (machine !== undefined && !/^[a-f0-9]{16}$/.test(machine)) unavailableMachineIdentity();
  if (!descriptor) {
    if (machine && lstatSync(join(captureShardDir(base, opts.project, machine), "capture.db"), { throwIfNoEntry: false })) invalidDescriptor();
    return undefined;
  }
  if (!machine) return undefined;
  const file = join(captureShardDir(base, opts.project, machine), "capture.db"), stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.isSymbolicLink()) {
    // refusal-by-design: world-action restore a regular capture.db before reading this capture shard.
    throw new Error("capture database unavailable; run amem doctor --json to inspect capture status, then restore a regular capture.db and retry");
  }
  return new CaptureStore({ ...opts, memoryDir: base, machine });
}
