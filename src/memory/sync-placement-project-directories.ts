import { lstatSync, opendirSync, type BigIntStats } from "node:fs";
import { join } from "node:path";

/** The listing cap is separate from the 256 admitted-realm and selected-realm limits. */
export const PLACEMENT_PROJECT_ENTRY_LIMIT = 2048;
export const PLACEMENT_REALM_LIMIT = 256;
export const PLACEMENT_PROJECT_ENTRY_WARNING_AT = Math.ceil(PLACEMENT_PROJECT_ENTRY_LIMIT * 0.8);
export const PLACEMENT_REALM_WARNING_AT = Math.ceil(PLACEMENT_REALM_LIMIT * 0.8);
export const placementProjectInventoryNearBound = (entries: number, realms: number): boolean =>
  entries >= PLACEMENT_PROJECT_ENTRY_WARNING_AT || realms >= PLACEMENT_REALM_WARNING_AT;

export interface ProjectDirectoryEntry {
  name: string;
  dir: string;
  hasGeneration: boolean;
}

export interface ProjectDirectorySnapshot {
  path: string;
  present: boolean;
  names: string[];
  entries: ProjectDirectoryEntry[];
  stat?: BigIntStats;
  assertUnchanged(): void;
}

export class ProjectDirectoryBoundError extends Error {
  readonly kind = "source-files";
  readonly limit = PLACEMENT_PROJECT_ENTRY_LIMIT;
  constructor(readonly observed: number) {
    super(`project directory inventory exceeds its ${PLACEMENT_PROJECT_ENTRY_LIMIT}-entry bound`);
    this.name = "ProjectDirectoryBoundError";
  }
}

const statToken = (value: BigIntStats): string => JSON.stringify([
  String(value.dev), String(value.ino), String(value.mode), String(value.uid), String(value.gid),
  String(value.nlink), String(value.size), String(value.mtimeNs), String(value.ctimeNs),
]);
const directoryIdentity = (value: BigIntStats): string => JSON.stringify([
  String(value.dev), String(value.ino), String(value.mode), String(value.uid), String(value.gid),
]);

function assertDirectory(value: BigIntStats): void {
  if (!value.isDirectory() || value.isSymbolicLink() || value.uid !== BigInt(process.getuid!()) || (value.mode & 0o022n) !== 0n) {
    throw new Error(/* refusal-by-design: operator-knowledge retry amem migrate --sync-placement --dry-run after the project inventory is stable. */ "project directory inventory changed");
  }
}

function assertMarker(value: BigIntStats): void {
  if (!value.isFile() || value.isSymbolicLink() || value.nlink !== 1n || value.uid !== BigInt(process.getuid!()) || (value.mode & 0o022n) !== 0n) {
    throw new Error(/* refusal-by-design: operator-knowledge restore a private generation marker, then retry amem migrate --sync-placement --dry-run. */ "project generation marker is not a private regular file");
  }
}

function optionalStat(path: string): BigIntStats | undefined {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function readNames(path: string): string[] {
  const reader = opendirSync(path), names: string[] = [];
  try {
    for (;;) {
      const entry = reader.readSync();
      if (!entry) break;
      if (names.length >= PLACEMENT_PROJECT_ENTRY_LIMIT) throw new ProjectDirectoryBoundError(names.length + 1);
      names.push(entry.name);
    }
  } finally { reader.closeSync(); }
  return names.sort();
}

/**
 * One bounded, no-follow snapshot shared by source capture and writer-renewal fences.
 * Generation-marker presence is tracked even for scaffolds that are not read as realms.
 */
export function projectDirectorySnapshot(path: string): ProjectDirectorySnapshot {
  const root = optionalStat(path);
  if (!root) {
    const snapshot: ProjectDirectorySnapshot = {
      path, present: false, names: [], entries: [],
      assertUnchanged() { if (optionalStat(path)) throw new Error(/* refusal-by-design: operator-knowledge retry amem migrate --sync-placement --dry-run after the project inventory is stable. */ "project directory inventory changed"); },
    };
    return snapshot;
  }
  assertDirectory(root);
  const names = readNames(path);
  const entries: ProjectDirectoryEntry[] = [];
  const entryStates = names.map(name => {
    const dir = join(path, name), stat = optionalStat(dir);
    if (!stat) throw new Error(/* refusal-by-design: operator-knowledge retry amem migrate --sync-placement --dry-run after the project inventory is stable. */ "project directory entry disappeared");
    assertDirectory(stat);
    const markerPath = join(dir, "generation.json"), marker = optionalStat(markerPath);
    if (marker) assertMarker(marker);
    const entry = { name, dir, hasGeneration: marker !== undefined };
    entries.push(entry);
    return { entry, identity: directoryIdentity(stat), marker: marker ? statToken(marker) : undefined };
  });
  const rootToken = statToken(root);
  const snapshot: ProjectDirectorySnapshot = {
    path, present: true, names, entries, stat: root,
    assertUnchanged() {
      const currentRoot = optionalStat(path);
      if (!currentRoot) throw new Error(/* refusal-by-design: operator-knowledge retry amem migrate --sync-placement --dry-run after the project inventory is stable. */ "project directory inventory changed");
      assertDirectory(currentRoot);
      if (statToken(currentRoot) !== rootToken) throw new Error(/* refusal-by-design: operator-knowledge retry amem migrate --sync-placement --dry-run after the project inventory is stable. */ "project directory inventory changed");
      const currentNames = readNames(path);
      if (JSON.stringify(currentNames) !== JSON.stringify(names)) throw new Error(/* refusal-by-design: operator-knowledge retry amem migrate --sync-placement --dry-run after the project inventory is stable. */ "project directory inventory changed");
      for (const state of entryStates) {
        const currentDir = optionalStat(state.entry.dir);
        if (!currentDir) throw new Error(/* refusal-by-design: operator-knowledge retry amem migrate --sync-placement --dry-run after the project inventory is stable. */ "project directory entry disappeared");
        assertDirectory(currentDir);
        if (directoryIdentity(currentDir) !== state.identity) throw new Error(/* refusal-by-design: operator-knowledge retry amem migrate --sync-placement --dry-run after the project inventory is stable. */ "project directory entry changed");
        const markerPath = join(state.entry.dir, "generation.json"), currentMarker = optionalStat(markerPath);
        if ((currentMarker !== undefined) !== state.entry.hasGeneration) throw new Error(/* refusal-by-design: operator-knowledge retry amem migrate --sync-placement --dry-run after the project inventory is stable. */ "project generation marker appeared or disappeared");
        if (currentMarker) {
          assertMarker(currentMarker);
          if (statToken(currentMarker) !== state.marker) throw new Error(/* refusal-by-design: operator-knowledge retry amem migrate --sync-placement --dry-run after the project inventory is stable. */ "project generation marker changed");
        }
      }
    },
  };
  return snapshot;
}

/** The exact historical project-listing contribution to sourceHash; keep this shape stable. */
export function projectDirectorySourceFacts(snapshot: Pick<ProjectDirectorySnapshot, "path" | "present" | "names" | "stat">): unknown[][] {
  if (!snapshot.present || !snapshot.stat) return [[snapshot.path, null]];
  return [
    [snapshot.path, "directory", String(snapshot.stat.dev), String(snapshot.stat.ino), String(snapshot.stat.uid)],
    [snapshot.path, snapshot.names],
  ];
}
