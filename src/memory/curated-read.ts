import { assertFormatFloor } from "./formats.ts";
import { readSelector } from "./generation.ts";
import { RECAP_SCRATCH } from "./recap-scratch.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { MemoryStore, machineId, openExistingShardStore, openExistingUserShardForProject, type StoreOptions } from "./store.ts";
import { aliasedKeys, PlacementRealmRefusal, readShardedSelection, resolveAlias, shardKeyHash, readShardDescriptor } from "./shard.ts";

/** Validate home-wide curated admission before a caller isolates individual shard failures. */
export function assertCuratedCatalogReadable(base: string): void {
  assertFormatFloor(base, "curated");
  if (existsSync(join(base, "shards.json"))) readShardedSelection(base);
  else readSelector(base);
}

/**
 * Opens the curated store that holds one project's notes, without initializing anything (#15 T5 reads, never creates):
 * an unsplit home has one shared store (the project filter selects), a split home has one shard per project. A split home's
 * capture-only shard (no `generation.json` yet) has no curated store, and the answer is `undefined`, never an empty one made on the spot.
 */
function openCuratedForReadMode(base: string, key: string, scratch: typeof RECAP_SCRATCH | undefined, exact: boolean, options: Pick<StoreOptions, "deferPromotions" | "screen" | "readDeadline"> = {}): MemoryStore | undefined {
  const internal = scratch === RECAP_SCRATCH ? { [RECAP_SCRATCH]: true as const } : {};
  const aliases = exact ? [] : aliasedKeys(base, key);
  const reconcile = exact ? { canonical: key, aliases } : aliases.length ? { canonical: key, aliases } : undefined;
  if (existsSync(join(base, "shards.json"))) {
    readShardedSelection(base);
    try { return openExistingShardStore({ ...internal, ...options, memoryDir: base, project: key, deferPromotions: options.deferPromotions ?? true, lifecycle: "ignore", ...(reconcile ? { reconcile } : {}) }); }
    catch (error) {
      if (error instanceof PlacementRealmRefusal && error.scope === "project" && (error.gap === "capture-only" || error.gap === "no-memory")) return undefined;
      throw error;
    }
  }
  if (!existsSync(join(base, "log")) && !existsSync(join(base, "local")) && !existsSync(join(base, "generations"))) return undefined;
  return new MemoryStore({ ...internal, ...options, memoryDir: base, deferPromotions: options.deferPromotions ?? true, ...(reconcile ? { reconcile } : {}) });
}

export function openCuratedForRead(base: string, key: string, scratch?: typeof RECAP_SCRATCH, options: Pick<StoreOptions, "readDeadline"> = {}): MemoryStore | undefined {
  return openCuratedForReadMode(base, key, scratch, false, options);
}

/** Open only the named project's curated shard; a shard reachable only through an alias is out of scope. */
export function openCuratedForReadExact(base: string, key: string): MemoryStore | undefined {
  return openCuratedForReadMode(base, key, undefined, true);
}

/** Open project notes first, then shared notes from the user shard when the project shard is absent. */
export function openCuratedForReadWithUserFallback(base: string, key: string, options: Pick<StoreOptions, "deferPromotions" | "screen" | "readDeadline"> & { onlyWithProjectRows?: boolean } = {}): MemoryStore | undefined {
  const { onlyWithProjectRows: _rows, ...projectOptions } = options;
  const project = openCuratedForReadMode(base, key, undefined, false, projectOptions);
  if (project || !existsSync(join(base, "shards.json"))) return project;
  return openExistingUserShardForProject(base, resolveAlias(base, key), options.deferPromotions ?? true,
    { lifecycle: "ignore", ...(options.screen ? { screen: options.screen } : {}), ...(options.readDeadline !== undefined ? { readDeadline: options.readDeadline } : {}), ...(options.onlyWithProjectRows ? { onlyWithProjectRows: true } : {}) });
}

/** The canonical key of `key`, refused unless a shard of it exists. */
export function requireShard(base: string, key: string): string {
  const canonical = resolveAlias(base, key.trim());
  if (!canonical || !readShardDescriptor(base, shardKeyHash(canonical))) throw new Error(`no project shard for ${canonical || key}`);
  return canonical;
}

export const thisMachine = (base: string): string => machineId(base).id;
