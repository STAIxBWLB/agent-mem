import { PURGE_PENDING, purgePending } from "./purge-intent.ts";
import { metadataReader, sameMetadataStamp } from "./profile-marker-cache.ts";
import type { ActivePlacementBinding } from "./sync-placement-active.ts";
import type { EffectiveRealmInventory } from "./sync-placement-realm-effective.ts";
import { lazyModule } from "./lazy-module.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { canonicalJSON } from "./generation.ts";
import { realPath } from "./platform.ts";
import { types } from "node:util";
/** Closed activation metadata admits v3 readers; publication still requires full journal/source/policy proof. */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { LOCAL_METADATA_MAX_BYTES, legacyProfileMarkerShape, type BoundProfile } from "./generation.ts";
import { legacyShardMarkerShape } from "./shard.ts";
import { PLACEMENT_FORMAT, PLACEMENT_PROFILE_SCHEMA, PLACEMENT_SHARDS_SCHEMA } from "./sync-placement-format.ts";
import { PLACEMENT_ACTIVATION_INTENT } from "./sync-placement-activation-path.ts";
import { profileLockRefusal, rememberProfileLockError } from "./profile-lock-diagnostic.ts";
// #729: loaded only for a placement-v3 home, so a plain hook capture does not parse the realm chain.
const placementActive = lazyModule(() => require("./sync-placement-active.ts") as typeof import("./sync-placement-active.ts"));
const realmEffective = lazyModule(() => require("./sync-placement-realm-effective.ts") as typeof import("./sync-placement-realm-effective.ts"));

// The capability can only name the fresh scratch home made below, never a caller-supplied directory.
const doctorContext = new AsyncLocalStorage<{ home: string; dev: bigint; ino: bigint; realHome: string; binding?: ActivePlacementBinding }>();
export async function withDoctorPlacementScratch<T>(realHome: string, adopt: (dir: string) => void, run: (scratch: string) => Promise<T>): Promise<T> {
  const scratch = mkdtempSync(join(tmpdir(), `amem-doctor-${process.pid}-`));
  try {
    adopt(scratch);
    const directory = join(scratch, "home"); mkdirSync(directory, { mode: 0o700 });
    const home = realPath(directory);
    const stat = lstatSync(home, { bigint: true });
    let binding: ActivePlacementBinding | undefined;
    try {
      if (!placementRuntimeRefusal(realHome)) {
        const markers = readPlacementRuntimeMarkers(realHome);
        if (schema(markers.profile) === PLACEMENT_PROFILE_SCHEMA) binding = placementActive().readActivePlacementBinding(realHome, markers.profile, markers.shards);
      }
    } catch { /* A changed real binding leaves scratch unadmitted; doctor reports its real-home refusal. */ }
    return await doctorContext.run({ home, dev: stat.dev, ino: stat.ino, realHome, binding }, () => run(scratch));
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
/** A scratch binding is valid only while the original v3 home and both copied markers still match. */
export function doctorScratchBinding(home: string): ActivePlacementBinding | undefined {
  const context = doctorContext.getStore();
  if (!context?.binding) return undefined;
  try {
    if (realPath(home) !== context.home) return undefined;
    const stat = lstatSync(home, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== context.dev || stat.ino !== context.ino) return undefined;
    const real = readPlacementRuntimeMarkers(context.realHome), copy = readPlacementRuntimeMarkers(home);
    if (placementRuntimeRefusal(context.realHome) || canonicalJSON(real) !== canonicalJSON(copy)) return undefined;
    return placementActive().readActivePlacementBinding(context.realHome, real.profile, real.shards);
  } catch { return undefined; }
}

/** Only the private doctor scratch capability can borrow the real home's freshly verified inventory. */
export function doctorScratchInventory(home: string): EffectiveRealmInventory | undefined {
  const binding = doctorScratchBinding(home), context = doctorContext.getStore();
  if (!binding || !context) return undefined;
  const inventory = realmEffective().readEffectiveRealmInventory(context.realHome, binding);
  if (!doctorScratchBinding(home)) return undefined;
  inventory.assertCurrent();
  return inventory;
}

export const PLACEMENT_STAGE1_REFUSAL = "sync placement v3 requires matching durable activation metadata; keep the current compatible profile active until person-authorized activation is complete";
export const PLACEMENT_MARKER_REFUSAL = "sync placement metadata is invalid or unsupported; person inspection and a compatible reader are required before continuing";
export const PLACEMENT_ACTIVATION_PENDING = "sync placement activation is pending or incomplete; inspect retained evidence and run amem migrate --sync-placement --resume, or --abandon only while both markers retain their original v2 bytes";
export class SyncPlacementRuntimeError extends Error {
  readonly code: "sync_placement_not_enabled" | "sync_placement_unavailable";
  constructor(reason: string) { super(reason); this.name = "SyncPlacementRuntimeError"; this.code = reason === PLACEMENT_STAGE1_REFUSAL ? "sync_placement_not_enabled" : "sync_placement_unavailable";rememberProfileLockError(this,reason); }
}
class MarkerChanged extends Error {}
function readMarkerUncached(file: string): { stamp: BigIntStats; value: unknown } | undefined {
  for (let attempt = 0; attempt < 6; attempt++) {
    let fd: number | undefined;
    try {
      const before = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!before) return undefined;
      if (!before.isFile() || before.isSymbolicLink() || before.size > BigInt(LOCAL_METADATA_MAX_BYTES)) throw new SyncPlacementRuntimeError(PLACEMENT_MARKER_REFUSAL);
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const opened = fstatSync(fd, { bigint: true });
      if (!sameMetadataStamp(before, opened)) throw new MarkerChanged();
      const bytes = Buffer.alloc(Number(opened.size) + 1); let count = 0;
      while (count < bytes.length) { const read = readSync(fd, bytes, count, bytes.length - count, count); if (!read) break; count += read; }
      const after = fstatSync(fd, { bigint: true }), named = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (count !== Number(opened.size) || !sameMetadataStamp(opened, after) || !named || named.isSymbolicLink() || !sameMetadataStamp(opened, named)) throw new MarkerChanged();
      return { stamp: named, value: JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, count))) as unknown };
    } catch (error) { if (error instanceof MarkerChanged && attempt < 5) continue; throw new SyncPlacementRuntimeError(PLACEMENT_MARKER_REFUSAL); }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  throw new SyncPlacementRuntimeError(PLACEMENT_MARKER_REFUSAL);
}
const readMarker = metadataReader(readMarkerUncached);
/** The shard reader reuses only parsed v3 markers. Legacy and malformed values keep their existing reader. */
export function readPlacementV3Marker(file: string): Record<string, unknown> | undefined {
  let value: unknown;
  try { value = readMarker(file); } catch { return undefined; }
  const format = schema(value);
  return format === PLACEMENT_PROFILE_SCHEMA || format === PLACEMENT_SHARDS_SCHEMA ? value as Record<string, unknown> : undefined;
}
function runtimeMarkers(home: string): { profile: unknown | undefined; shards: unknown | undefined } {
  return { profile: readMarker(join(home, "profile.json")), shards: readMarker(join(home, "shards.json")) };
}
export function readPlacementRuntimeMarkers(home: string): { profile: unknown | undefined; shards: unknown | undefined } {
  return structuredClone(runtimeMarkers(home));
}
/**
 * #656, internal fence reads only: the reader's own frozen snapshots, uncloned, so the shard-proof and binding WeakMaps hit while the
 * markers are unchanged. Callers never mutate or return them; anything handed outward still takes readPlacementRuntimeMarkers.
 */
export function readPlacementRuntimeMarkerSnapshots(home: string): { profile: unknown | undefined; shards: unknown | undefined } {
  return runtimeMarkers(home);
}
/** #551 AC2: whether a home is provably a placement home, provably not one, or unprovable from its own markers. */
export type PlacementMarkerState = "placement" | "unverified" | "not placement";
/**
 * #551 AC2: a caller that decides whether placement writer verification applies reads this instead of parsing the markers
 * itself. A marker that cannot be read, is unsafe or does not parse proves neither state, so it is `unverified` - never a
 * home reported as one that never activated placement sync, and never a root reported as missing.
 */
export function placementMarkerState(home: string): PlacementMarkerState {
  let markers: { profile: unknown | undefined; shards: unknown | undefined };
  try { markers = runtimeMarkers(home); } catch { return "unverified"; }
  if (schema(markers.profile) === PLACEMENT_PROFILE_SCHEMA || schema(markers.shards) === PLACEMENT_SHARDS_SCHEMA)
    return (markers.profile as { publicationFormat?: unknown } | undefined)?.publicationFormat === PLACEMENT_FORMAT ? "placement" : "unverified";
  // A missing marker or a recognizable legacy one is a home that never activated placement sync; any other shape is malformed.
  return legacyProfileMarkerShape(markers.profile) && legacyShardMarkerShape(markers.shards) ? "not placement" : "unverified";
}
function schema(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return Object.getOwnPropertyDescriptor(value, "schema")?.value;
}
function plainMarker(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value) || types.isProxy(value) || Object.getOwnPropertySymbols(value).length) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Object.values(Object.getOwnPropertyDescriptors(value)).every(field => "value" in field && field.enumerable);
}
/** Pure dispatch, so generation's active selector reader need not recursively call readSelector. */
export function placementMarkerRefusal(profile: unknown, shards: unknown): string | undefined {
  if (!plainMarker(profile) || !plainMarker(shards)) return PLACEMENT_MARKER_REFUSAL;
  if (schema(profile) === PLACEMENT_PROFILE_SCHEMA || schema(shards) === PLACEMENT_SHARDS_SCHEMA) {
    try { placementActive().provePlacementShards(shards, profile); }
    catch { return PLACEMENT_MARKER_REFUSAL; }
    return PLACEMENT_STAGE1_REFUSAL;
  }
  if (!legacyProfileMarkerShape(profile) || !legacyShardMarkerShape(shards)) return PLACEMENT_MARKER_REFUSAL;
  return undefined;
}
/** Selector preflight only recognizes v3. Legacy malformed/split metadata must retain its existing reader/recovery path. */
// This narrow probe is not a data/transport gate; effects must still use the full runtime guard.
export function placementSelectorRefusal(home: string): string | undefined {
  if (doctorScratchBinding(home)) return undefined;
  const refusal=selectorRefusal(home);return refusal?profileLockRefusal(home)??refusal:undefined;
}
function selectorRefusal(home:string):string|undefined {
  // A durable placement fence forbids falling back to raw legacy sync after marker rollback.
  const fenced = placementFencePresent(home);
  const pending = placementActivationPending(home);
  let profile: unknown, shards: unknown;
  try { profile = readMarker(join(home, "profile.json")); } catch { /* The original selector reader reports this legacy failure. */ }
  try { shards = readMarker(join(home, "shards.json")); } catch { /* Ordinary migration still owns malformed split-state recovery. */ }
  if (schema(profile) !== PLACEMENT_PROFILE_SCHEMA && schema(shards) !== PLACEMENT_SHARDS_SCHEMA) return pending ? PLACEMENT_ACTIVATION_PENDING : fenced ? PLACEMENT_MARKER_REFUSAL : undefined;
  const refusal = placementMarkerRefusal(profile, shards);
  if (refusal !== PLACEMENT_STAGE1_REFUSAL) return pending ? PLACEMENT_ACTIVATION_PENDING : refusal;
  try { return placementActive().readActivePlacementBinding(home, profile, shards) ? undefined : pending ? PLACEMENT_ACTIVATION_PENDING : refusal; } catch { return PLACEMENT_MARKER_REFUSAL; }
}
function placementActivationPending(home: string): boolean {
  return lstatSync(join(home,PLACEMENT_ACTIVATION_INTENT),{throwIfNoEntry:false}) !== undefined;
}
function placementFencePresent(home: string): boolean {
  const root = lstatSync(join(home, "sync-placement"), { throwIfNoEntry: false });
  if (!root) return false;
  if (root.isSymbolicLink() || !root.isDirectory() || root.uid !== process.getuid?.() || (root.mode & 0o077) !== 0) return true;
  return lstatSync(join(home, "sync-placement", "active.json"), { throwIfNoEntry: false }) !== undefined;
}
/** Bounded activation/view metadata only; no data/index open, cache mutation, lock or child/network call.
 * The v3 publication coordinator separately proves the complete journal, selected sources and policy. */
export function placementRuntimeRefusal(home: string, bound?: Pick<BoundProfile,"kind"|"sharded"|"generation"|"publicationFormat"|"placementHead">): string | undefined {
  if (doctorScratchBinding(home)) return undefined;
  if (purgePending(home)) return PURGE_PENDING;
  try { const fenced = placementFencePresent(home), pending = placementActivationPending(home), markers = runtimeMarkers(home);
    const refusal = placementMarkerRefusal(markers.profile, markers.shards);
    if (refusal === PLACEMENT_STAGE1_REFUSAL) {
      const active=placementActive().readActivePlacementBinding(home,markers.profile,markers.shards);
      if(!active)return pending ? PLACEMENT_ACTIVATION_PENDING : refusal;
      if(bound && (bound.kind!=="generation"||bound.sharded!==true||bound.generation!==active.profile.generation||bound.publicationFormat!==active.profile.publicationFormat||bound.placementHead!==active.profile.placementHead)) return PLACEMENT_MARKER_REFUSAL;
      return undefined;
    }
    return refusal ?? (pending ? PLACEMENT_ACTIVATION_PENDING : fenced ? PLACEMENT_MARKER_REFUSAL : undefined); }
  catch { return PLACEMENT_MARKER_REFUSAL; }
}
export function assertPlacementRuntime(home: string): void {
  const refusal = placementRuntimeRefusal(home); if (refusal) throw new SyncPlacementRuntimeError(profileLockRefusal(home)??refusal);
}

/** No-follow lstat stamps of the selector pair, to tell a torn read from stable metadata: every publication replaces a
 * marker by rename, so a finished writer changes its inode. Reads no content and follows no link. Not a revision; never shown. */
export function selectorMarkers(memoryDir: string): string {
  const stamp = (name: string) => {
    try { const s = lstatSync(join(memoryDir, name), { bigint: true }); return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`; }
    catch (error) { return `!${(error as NodeJS.ErrnoException).code ?? "error"}`; }
  };
  return `${stamp("profile.json")}\n${stamp("shards.json")}`;
}
