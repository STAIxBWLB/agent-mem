import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { realPath } from "./platform.ts";
import { shardKeyHash, SHARD_SCHEMA, type ShardDescriptor } from "./shard.ts";

const absent = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException)?.code ?? "");

/** A missing descriptor is a normal creation race. Unsafe entries are identified only by
 * their directory hash (null for projects itself), never by an untrusted descriptor key. */
export function discoverShards(base: string, mode: "walk" | "keys" | "catalog" | { targetKey: string } = "walk") {
  const strict = mode === "keys" || typeof mode === "object";
  const shards: { hash: string; key: string; local: boolean; machineDirs: string[] }[] = [];
  const unsafe: (string | null)[] = [];
  const result = { shards, unsafe };
  let projects: string, hashes: string[];
  try {
    projects = join(realPath(base), "projects");
    const root = lstatSync(projects);
    if (root.isSymbolicLink()) { unsafe.push(null); return result; }
    if (!root.isDirectory()) return result;
    hashes = typeof mode === "object" ? [shardKeyHash(mode.targetKey)] : readdirSync(projects).filter(name => /^[0-9a-f]{16}$/.test(name)).sort();
  } catch (error) {
    if (absent(error)) return result;
    if (strict) throw error;
    unsafe.push(null);
    return result;
  }
  for (const hash of hashes) {
    try {
      const dir = join(projects, hash), stat = lstatSync(dir);
      if (stat.isSymbolicLink()) { unsafe.push(hash); continue; }
      if (!stat.isDirectory()) continue;
      const file = join(dir, "project.json"), descriptor = lstatSync(file);
      if (!descriptor.isFile() || descriptor.size > 4096) { unsafe.push(hash); continue; }
      const text = readFileSync(file, "utf8");
      let value: Partial<ShardDescriptor> | null;
      try { value = JSON.parse(text); } catch { continue; }
      if (value?.schema !== SHARD_SCHEMA || typeof value.key !== "string" || typeof value.local !== "boolean") continue;
      if (shardKeyHash(value.key) !== hash) { unsafe.push(hash); continue; }
      // The catalog still needs a verified project identity for the unverified-placement
      // warning (#525). Never give a linked machine scope to a store reader or GC.
      const machineDirs: string[] = [];
      const shard = { hash, key: value.key, local: value.local, machineDirs };
      if (mode === "keys") { shards.push(shard); continue; }
      let unsafeMachine = false;
      try {
        const machine = join(dir, "machine");
        const parent = lstatSync(machine, { throwIfNoEntry: false });
        unsafeMachine = parent?.isSymbolicLink() ?? false;
        if (parent?.isDirectory()) {
          for (const name of readdirSync(machine)) {
            const child = join(machine, name), entry = lstatSync(child, { throwIfNoEntry: false });
            if (entry?.isSymbolicLink()) { unsafeMachine = true; break; }
            if (entry?.isDirectory()) machineDirs.push(child);
          }
        }
      } catch (error) {
        if (strict) throw error;
        if (absent(error) && mode !== "catalog") continue;
        // A verified descriptor still belongs in the catalog, but a partial scan
        // cannot establish that the machine directories are safe for maintenance.
        machineDirs.length = 0;
        unsafeMachine = !absent(error);
      }
      if (unsafeMachine) {
        unsafe.push(hash);
        if (mode !== "catalog") continue;
        machineDirs.length = 0;
      }
      machineDirs.sort();
      shards.push(shard);
    } catch (error) {
      // Neither the picker nor an export can use a partial result after a transient failure.
      if (absent(error)) continue;
      if (strict) throw error;
      unsafe.push(hash);
    }
  }
  return result;
}
