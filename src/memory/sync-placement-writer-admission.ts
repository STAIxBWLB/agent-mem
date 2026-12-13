import { canonicalJSON } from "./generation.ts";
import { installVersion } from "./formats-raise.ts";
import { formatVersionBelow, readFormatFloors } from "./formats.ts";
import { measureSyncPlacementWriters } from "./sync-placement-writers.ts";
import { requirePlacementHomeFloor } from "./sync-placement-prerequisites.ts";
import { agentHubReleaseWriterReceipt, suiteWriterReceipt } from "../setup-suite-wiring.ts";

export type PlacementWriterAdmissionKind = "agent-suite" | "agent-hub-release";

/** Admission is local proof. It never edits the sealed writer list. */
export function placementWriterAdmissionKind(home: string, root: string, env = process.env): PlacementWriterAdmissionKind | undefined {
  if (suiteAdmission(home, root, env)) return "agent-suite";
  if (agentHubReleaseAdmission(home, root, env)) return "agent-hub-release";
  return undefined;
}

export function isAdmittedPlacementWriter(home: string, root: string, env = process.env): boolean {
  return placementWriterAdmissionKind(home, root, env) !== undefined;
}

/** Existing agent-suite receipt admission, kept byte-for-byte in scope and floor behavior. */
export function isAdmittedSuitePlacementWriter(home: string, root: string, env = process.env): boolean {
  return suiteAdmission(home, root, env);
}

function suiteAdmission(home: string, root: string, env: NodeJS.ProcessEnv): boolean {
  try {
    const floor = requirePlacementHomeFloor(home), floors = readFormatFloors(home) ?? [];
    const version = installVersion(root);
    if (version === null || floors.some(row => ["home", "curated", "sync"].includes(row.surface)
      && formatVersionBelow(version, row.minReader))) return false;
    const receipt = suiteWriterReceipt(root, version, env);
    if (!receipt) return false;
    const current = measureSyncPlacementWriters([root]).roots[0]!;
    return current.root === root && current.version === version
      && suiteWriterReceipt(root, version, env) === receipt
      && requirePlacementHomeFloor(home) === floor;
  } catch { return false; }
}

/** Every recorded format floor applies to this full runtime copy; unreadable floors fail closed. */
function agentHubReleaseAdmission(home: string, root: string, env: NodeJS.ProcessEnv): boolean {
  try {
    const floor = requirePlacementHomeFloor(home), floors = readFormatFloors(home) ?? [];
    const version = installVersion(root);
    if (!version || floors.some(row => formatVersionBelow(version, row.minReader))) return false;
    const receipt = agentHubReleaseWriterReceipt(root, version, env);
    if (!receipt) return false;
    const current = measureSyncPlacementWriters([root]).roots[0]!;
    return current.root === root && current.version === version
      && agentHubReleaseWriterReceipt(root, version, env) === receipt
      && canonicalJSON(readFormatFloors(home) ?? []) === canonicalJSON(floors)
      && requirePlacementHomeFloor(home) === floor;
  } catch { return false; }
}
