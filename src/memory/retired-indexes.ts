import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { amemReaderVersion, readFormatFloors } from "./formats.ts";
import { versionBelow } from "./formats-raise.ts";
import { validGeneration, validateGeneration } from "./generation.ts";
import { INDEX_VERSION, indexFileName } from "./index-file.ts";
import { realPath } from "./platform.ts";
import { assertNoPendingPurge } from "./purge-intent.ts";
import { readShardDescriptor, shardKeyHash, userShardDir } from "./shard.ts";

// First release that no longer opens each derived file. Unknown versions stay out of this inventory.
const RETIRED_INDEXES = [[3, "0.25.0"], [4, "0.29.0"], [5, "0.39.0"]] as const;
const LEGACY_SEARCH_FILE = "search.db"; // Independent FTS schema, retired by 4b2da870 in v0.42.0.
const SUFFIXES = ["", "-wal", "-shm", "-journal"] as const;
const PLAIN_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
type Cause = "missing-floor" | "unproved-floor" | "pending-purge" | "path-unavailable" | "unexpected-sidecar" | "changed-or-unreadable";
interface Notice { cause: Cause; next: string }
export interface RetiredIndexReport { files: number; bytes: number; notices: Notice[] }
interface File { path: string; stamp: string; bytes: number }
interface Family { dir: string; name: string; retiredAt: string; parents: string[]; files: File[] }
interface Plan { base: string; families: Family[]; notices: Notice[] }

function notice(cause: Cause): Notice {
  return { cause, next: cause === "missing-floor" ? "amem formats raise curated 0.25.0"
    : cause === "pending-purge" ? "amem purge --resume" : "amem gc" };
}

function admission(base: string): { floor: string; currentMinor: string } | Cause {
  try { assertNoPendingPurge(base); } catch { return "pending-purge"; }
  try {
    const reader = amemReaderVersion();
    const release = reader && PLAIN_VERSION.exec(reader);
    if (!release || !reader) return "unproved-floor";
    const floors = (readFormatFloors(base) ?? []).filter(row => row.surface === "home" || row.surface === "curated");
    if (!floors.length) return "missing-floor";
    let floor = "0.0.0";
    for (const row of floors) {
      if (!PLAIN_VERSION.test(row.minReader) || versionBelow(reader, row.minReader)) return "unproved-floor";
      if (versionBelow(floor, row.minReader)) floor = row.minReader;
    }
    const major = Number(release[1]), minor = Number(release[2]);
    // A cache retired in this minor may still be opened by N-1.
    return { floor, currentMinor: `${major}.${minor}.0` };
  } catch { return "unproved-floor"; }
}

export function retiredIndexEligible(retiredAt: string, permitted: { floor: string; currentMinor: string }): boolean {
  return !versionBelow(permitted.floor, retiredAt) && versionBelow(retiredAt, permitted.currentMinor);
}

function ownedDirectory(path: string): string | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory() || stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o022n) !== 0n)
    throw new Error("unsafe retired index directory. Run amem doctor.");
  return `${stat.dev}:${stat.ino}`;
}

function parentStamps(base: string, dir: string): string[] {
  // ponytail: checked absolute paths assume no hostile same-UID parent swap between stat and unlink.
  // A descriptor-relative unlink primitive would close the final race.
  const chain = [base];
  if (dir !== base) {
    for (const segment of relative(base, dir).split("/")) chain.push(join(chain.at(-1)!, segment));
  }
  return chain.map(path => {
    const stamp = ownedDirectory(path);
    if (!stamp) throw new Error("missing retired index directory. Run amem doctor.");
    return stamp;
  });
}

function filesIn(dir: string, name: string, entries: readonly string[]): File[] | Cause {
  const names = SUFFIXES.map(suffix => name + suffix);
  if (entries.some(entry => entry.startsWith(name + "-") && !names.includes(entry))) return "unexpected-sidecar";
  const files: File[] = [];
  for (const filename of names) {
    const path = join(dir, filename), stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(process.getuid!()))
      return "path-unavailable";
    files.push({ path, bytes: Number(stat.size), stamp: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") });
  }
  return files;
}

export function planRetiredIndexes(home: string): Plan {
  const plan: Plan = { base: home, families: [], notices: [] };
  const causes = new Set<Cause>();
  try {
    const base = plan.base = realPath(home);
    const permitted = admission(base);
    if (typeof permitted === "string") return { ...plan, notices: [notice(permitted)] };
    const retired = new Map<string, string>();
    for (const [version, retiredAt] of RETIRED_INDEXES)
      if (version < INDEX_VERSION && retiredIndexEligible(retiredAt, permitted))
        for (const foreign of [false, true]) retired.set(indexFileName(foreign, version), retiredAt);
    if (retiredIndexEligible("0.42.0", permitted)) retired.set(LEGACY_SEARCH_FILE, "0.42.0");

    function scan(dir: string): void {
      try {
        if (!ownedDirectory(dir)) return;
        const parents = parentStamps(base, dir), entries = readdirSync(dir);
        for (const [name, retiredAt] of retired) {
          const files = filesIn(dir, name, entries);
          if (typeof files === "string") causes.add(files);
          else if (files.length) plan.families.push({ dir, name, retiredAt, parents, files });
        }
      } catch { causes.add("path-unavailable"); }
    }
    scan(base);
    scan(userShardDir(base));
    for (const bucket of ["projects", "generations"] as const) {
      const directory = join(base, bucket);
      try {
        if (!ownedDirectory(directory)) continue;
        for (const entry of readdirSync(directory).sort()) {
          const dir = join(directory, entry);
          try {
            if (bucket === "projects") {
              if (!/^[a-f0-9]{16}$/.test(entry)) continue;
              parentStamps(base, dir);
              const descriptorPath = join(dir, "project.json");
              const stat = lstatSync(descriptorPath, { throwIfNoEntry: false });
              if (!stat?.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid!()) { causes.add("path-unavailable"); continue; }
              const descriptor = readShardDescriptor(base, entry);
              if (!descriptor || shardKeyHash(descriptor.key) !== entry) { causes.add("path-unavailable"); continue; }
              scan(dir);
            } else if (validGeneration(entry)) {
              parentStamps(base, dir);
              scan(validateGeneration(base, entry));
            }
          } catch { causes.add("path-unavailable"); }
        }
      } catch { causes.add("path-unavailable"); }
    }
  } catch { causes.add("path-unavailable"); }
  plan.notices = [...causes].map(notice);
  return plan;
}

export function summarizeRetiredIndexes(plan: Plan): RetiredIndexReport {
  const files = plan.families.flatMap(family => family.files);
  return { files: files.length, bytes: files.reduce((total, file) => total + file.bytes, 0), notices: plan.notices };
}

export function collectRetiredIndexes(plan: Plan, confirm: boolean): RetiredIndexReport & { paths: string[] } {
  const included: File[] = [], notices = new Map(plan.notices.map(row => [row.cause, row]));
  for (const family of plan.families) {
    if (!confirm) { included.push(...family.files); continue; }
    try {
      const permitted = admission(plan.base);
      if (typeof permitted === "string") { notices.set(permitted, notice(permitted)); break; }
      const parents = parentStamps(plan.base, family.dir);
      const files = filesIn(family.dir, family.name, readdirSync(family.dir));
      if (typeof files === "string") { notices.set(files, notice(files)); continue; }
      if (!retiredIndexEligible(family.retiredAt, permitted) || parents.some((stamp, i) => stamp !== family.parents[i])
        || files.length !== family.files.length || files.some((file, i) => file.stamp !== family.files[i]?.stamp || file.path !== family.files[i]?.path)) {
        notices.set("changed-or-unreadable", notice("changed-or-unreadable"));
        continue;
      }
      for (const file of files) {
        unlinkSync(file.path);
        included.push(file);
      }
    } catch { notices.set("changed-or-unreadable", notice("changed-or-unreadable")); }
  }
  return { paths: included.map(file => relative(plan.base, file.path)), files: included.length,
    bytes: included.reduce((total, file) => total + file.bytes, 0), notices: [...notices.values()] };
}
