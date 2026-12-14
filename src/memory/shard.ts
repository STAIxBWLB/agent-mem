import { assertPlacementRuntime, doctorScratchBinding, doctorScratchInventory, readPlacementV3Marker, selectorMarkers, SyncPlacementRuntimeError } from "./sync-placement-guard.ts";
import { assertNoPublicPruneIntent, readPublicPruneView } from "./public-prune-view.ts";
import { indexFileName } from "./index-file.ts";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, opendirSync, readFileSync, rmSync, writeFileSync, type Dir } from "node:fs";
import { join } from "node:path";
import { canonicalJSON, generationDescriptor, hashJSON, readProfileJSON, readSelector, validGeneration, PROFILE_LOCK_TIMEOUT_MS, type BoundProfile, type GenerationSeal } from "./generation.ts";
import { SHARD_SCHEMA, resolveAlias } from "./aliases.ts";
import { profileLockRecoveryError, safeProfileLockMessage } from "./profile-lock-diagnostic.ts";
import { lazyModule } from "./lazy-module.ts";
// #729: loaded on the paths that need them, so a plain hook capture keeps these modules out of its eager import closure.
// A placement-v3 home still loads the realm chain through the curated preflight.
const placementActive = lazyModule(() => require("./sync-placement-active.ts") as typeof import("./sync-placement-active.ts"));
const realmEffective = lazyModule(() => require("./sync-placement-realm-effective.ts") as typeof import("./sync-placement-realm-effective.ts"));
const searchFts = lazyModule(() => require("./search-fts.ts") as typeof import("./search-fts.ts"));

/**
 * #15 T1: the per-project shard layout under the user home. One shard per project key at `projects/<key-hash>/`;
 * the machine scope (capture tier, spool, per-machine config) lives one level down at `machine/<id>/`, so the
 * layout already matches the #15 scope table (machine scope never syncs) while D1's `projects/<key-hash>/` stays
 * the shard root the later phases put the curated logs and index into. Each shard holds its own locks (its own
 * sqlite files), so two projects never contend.
 *
 * Identity (D2): the project key is `memoryProjectKey` (the normalized origin URL), unchanged; a worktree, a
 * submodule and the main checkout share the repository's key, and two unrelated same-named repositories without a
 * remote get distinct path-hash keys, flagged `local` in the shard's `project.json` and in the catalog. A
 * person-reviewed alias op maps a renamed, moved or claude-mem-imported key onto the canonical one; aliases are
 * append-only ops in `aliases.jsonl`, resolved one hop, and never merged automatically on a name match.
 */

export { SHARD_SCHEMA, aliasLogPath, appendAlias, appendUnalias, listAliases, effectiveAliases, resolveAlias, aliasedKeys, type AliasOp, type UnaliasOp, type AliasLogOp } from "./aliases.ts";

/** The directory name of one project's shard: a hash, since keys are URLs and path-hash forms. */
export function shardKeyHash(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

/** A key in the no-remote path-hash form (`chain@hash8`) is this machine's only; the catalog flags it. */
export const isLocalKey = (key: string): boolean => /.+@[0-9a-f]{8}$/.test(key);

/**
 * #525: why a project realm is outside the activated inventory. The class comes from the realm's own evidence, never
 * from its key form alone: a restored curated realm can be GitHub-keyed and unadmitted, and an absent curated marker
 * only means capture *might* be the case. `unverified` answers whenever a check could not run safely.
 */
export type PlacementRealmGap = "local-key" | "capture-only" | "no-memory" | "curated-unadmitted" | "unverified";

export function localKeyOptInMessage(key: string): string {
  return `Local project ${JSON.stringify(key)} requires an explicit amem sync --remote <url> opt-in, or run amem project archive with that project key.`;
}

export function shardDir(base: string, key: string): string {
  return join(base, "projects", shardKeyHash(key));
}

/** The machine scope of one shard: capture.db, the spool and the per-machine config. */
export function shardMachineDir(base: string, key: string, machine: string): string {
  return join(shardDir(base, key), "machine", machine);
}

export interface ShardDescriptor { schema: typeof SHARD_SCHEMA; key: string; local: boolean }

/**
 * The shard's own record of its key (the directory name is a hash). Created once, race-safe: every writer links
 * its own temp file into place and the winner's content stands, exactly like `machine.json`.
 */
export function ensureShardDescriptor(base: string, key: string): ShardDescriptor {
  const dir = shardDir(base, key);
  const file = join(dir, "project.json");
  const read = (): ShardDescriptor | undefined => {
    try {
      const d = JSON.parse(readFileSync(file, "utf8")) as ShardDescriptor;
      if (d?.schema === SHARD_SCHEMA && d.key === key && typeof d.local === "boolean") return d;
    } catch { /* none, or unreadable */ }
    return undefined;
  };
  const found = read();
  if (found) return found;
  const descriptor: ShardDescriptor = { schema: SHARD_SCHEMA, key, local: isLocalKey(key) };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(descriptor) + "\n", { mode: 0o600 });
  try { linkSync(tmp, file); } catch { /* another process created it: its content wins */ } finally { rmSync(tmp, { force: true }); }
  const won = read();
  if (!won) throw new Error(`${file} holds no valid shard descriptor; remove it and a new one is made`);
  return won;
}

/** Every shard's descriptor, for the catalog. A shard without a readable descriptor is skipped, never fatal. */
export function readShardDescriptor(base: string, hash: string): ShardDescriptor | undefined {
  try {
    const d = JSON.parse(readFileSync(join(base, "projects", hash, "project.json"), "utf8")) as ShardDescriptor;
    if (d?.schema === SHARD_SCHEMA && typeof d.key === "string" && typeof d.local === "boolean") return d;
  } catch { /* absent or unreadable */ }
  return undefined;
}

/** `memoryBase(home)` plus the shard of `key` after alias resolution. */
export function captureShardDir(base: string, key: string, machine: string): string {
  return shardMachineDir(base, resolveAlias(base, key), machine);
}

export const SHARDED_SCHEMA = "agent-mem.shards/v1";
export const SHARDED_V2_SCHEMA = "agent-mem.shards/v2";
export const SHARDED_V2_FIELDS = ["schema", "generation", "phase", "selectorRevision", "sourceGeneration", "sources", "machine", "legacyCommit", "deadLeasesRemoved"] as const;
export interface ShardedSelection { schema: typeof SHARDED_SCHEMA | typeof SHARDED_V2_SCHEMA | "agent-mem.shards/v3"; generation: string; phase: "active"; selectorRevision: string }

export function userShardDir(base: string): string {
  return join(base, "user");
}

type ShardedJournal = Record<string, unknown> & ShardedSelection;
/** Keep the existing active reader shape and the migration's captured-v1/v2 state distinct from v3. */
export function legacyShardMarkerShape(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (row.schema === SHARDED_SCHEMA || row.schema === SHARDED_V2_SCHEMA) && validGeneration(row.generation)
    && typeof row.phase === "string" && ["captured", "active"].includes(row.phase) && typeof row.selectorRevision === "string"
    && (row.schema !== SHARDED_V2_SCHEMA || !Object.keys(row).some(key => !(SHARDED_V2_FIELDS as readonly string[]).includes(key)));
}
function readShardMarker(path: string): Record<string, unknown> | undefined {
  return readPlacementV3Marker(path) ?? (readProfileJSON(path) as Record<string, unknown> | undefined);
}

function shardJournal(memoryDir: string): ShardedJournal {
  const value = readShardMarker(join(memoryDir, "shards.json"));
  if (value?.schema === "agent-mem.shards/v3") {
    return placementActive().provePlacementShards(value, readShardMarker(join(memoryDir, "profile.json"))).shards as unknown as ShardedJournal;
  }
  if (!value || (value.schema !== SHARDED_SCHEMA && value.schema !== SHARDED_V2_SCHEMA) || !validGeneration(value.generation) || value.phase !== "active" || typeof value.selectorRevision !== "string") throw new Error("no active curated shard migration");
  if (value.schema === SHARDED_V2_SCHEMA && Object.keys(value).some(key => !(SHARDED_V2_FIELDS as readonly string[]).includes(key))) throw new Error("unsupported curated shard view");
  return value as ShardedJournal;
}
function compatibleShardAdvance(before: ShardedJournal, after: ShardedJournal): boolean {
  if (![SHARDED_V2_SCHEMA, "agent-mem.shards/v3"].includes(before.schema) || after.schema !== before.schema) return false;
  const { selectorRevision: _old, ...old } = before, { selectorRevision: _next, ...next } = after;
  return canonicalJSON(old) === canonicalJSON(next);
}
function shardSnapshot(memoryDir: string, deadline: number) {
  assertPlacementRuntime(memoryDir);
  assertNoPublicPruneIntent(memoryDir, deadline);
  let journal = shardJournal(memoryDir);
  for (let attempt = 0; attempt < 6 && Date.now() <= deadline; attempt++) {
    let selector: ReturnType<typeof readSelector>;
    try { selector = readSelector(memoryDir, deadline); }
    catch (error) {
      if(safeProfileLockMessage(error))throw error;
      if (error instanceof SyncPlacementRuntimeError) throw error;
      // The writer's spent wait budget or unavailable proof is never restarted here.
      if (error instanceof Error && error.message === "public prune view unavailable") throw error;
      const current = shardJournal(memoryDir);
      if (current.selectorRevision === journal.selectorRevision || !compatibleShardAdvance(journal, current)) throw error;
      journal = current; continue;
    }
    const current = shardJournal(memoryDir);
    if (current !== journal && canonicalJSON(current) !== canonicalJSON(journal)) {
      if (!compatibleShardAdvance(journal, current)) throw new Error("curated shard selector changed");
      journal = current; continue;
    }
    if ((journal.schema === SHARDED_V2_SCHEMA || journal.schema === "agent-mem.shards/v3") !== (selector.selector?.schema === "agent-mem.profile/v2" || selector.selector?.schema === "agent-mem.profile/v3")) throw new Error("curated shard selector changed");
    if ((journal.schema === SHARDED_V2_SCHEMA || journal.schema === "agent-mem.shards/v3") && (selector.revision !== journal.selectorRevision || selector.selector?.generation !== journal.generation)) continue;
    return { journal, selector };
  }
  throw new Error("curated shard selector changed");
}
export function readShardedSelection(memoryDir: string): ShardedSelection {
  const deadline = Date.now() + PROFILE_LOCK_TIMEOUT_MS;
  for (let attempt = 0; ; attempt++) {
    const markers = selectorMarkers(memoryDir);
    try {
      const { journal } = shardSnapshot(memoryDir, deadline);
      return { schema: journal.schema, generation: journal.generation, phase: "active", selectorRevision: journal.selectorRevision };
    } catch (error) {
      if (safeProfileLockMessage(error)) throw error;
      // #893: a placement refusal from a pair read torn by a publication that already finished is read again, within the
      // same attempts and deadline, only when the markers provably moved; a stable refusal still refuses.
      if (error instanceof SyncPlacementRuntimeError && attempt < 5 && Date.now() <= deadline && selectorMarkers(memoryDir) !== markers) continue;
      throw profileLockRecoveryError(memoryDir) ?? error;
    }
  }
}

/** #525: each class carries its own next step. No path, project name or key appears here; the key hash stays the identifier. */
function realmGapRemedy(gap: PlacementRealmGap | undefined): string {
  const admit = "admit it with amem migrate --sync-placement --admit <project> --dry-run, then --apply";
  switch (gap) {
    // Admission alone does not publish a local-key realm: sync needs an explicit remote opt-in per invocation.
    case "local-key": return `class=local-key; to keep it, ${admit} when you want curated memory, then give sync an explicit remote opt-in with amem sync --remote <url>; otherwise remove it with amem project archive <project>`;
    case "capture-only": return `class=capture-only; it holds capture rows and no curated memory, so capture stays readable; ${admit} if you want curated memory for it`;
    case "no-memory": return `class=no-memory; it holds no captured rows and no curated notes yet; ${admit} if you want curated memory for it, or remove it with amem project archive <project>`;
    case "curated-unadmitted": return `class=curated-unadmitted; it holds curated notes that are not part of the activated inventory, and ${admit} opens them`;
    case "unverified": return "class=unverified; neither its curated state nor the activated inventory could be verified safely; inspect the home before changing anything";
    default: return admit;
  }
}

/** Bounded identifiers only, safe to surface without exposing a project key or row. */
export class PlacementRealmRefusal extends Error {
  constructor(readonly scope: "user" | "project", readonly keyHash: string | undefined, readonly origin: "cwd binding" | "remote" | "local binding", readonly gap?: PlacementRealmGap) {
    // A same-epoch extension record describes a project realm only, so the user realm is fixed by activation and has no admission command.
    const next = scope === "user" ? "the user realm is fixed at activation; review it with amem migrate --sync-placement --dry-run" : realmGapRemedy(gap);
    super(`sync placement realm is outside the activated inventory: scope=${scope}${keyHash ? ` keyHash=${keyHash}` : ""}; origin=${origin}; ${next}`);
  }
}

/**
 * The fixed layout of one curated shard, checked with `lstat` and never followed: a symlinked directory or metadata file
 * would redirect a write out of the home. Split from `assertCuratedShardPaths` so a writer that has not yet created the
 * shard can refuse a redirecting scaffold before it creates anything, while the inventory gate stays with the callers that
 * open an existing one.
 */
export function assertCuratedShardLayout(memoryDir: string, opts: { project?: string; user?: boolean }): void {
  const dir = opts.user === true ? userShardDir(memoryDir) : shardDir(memoryDir, opts.project!);
  const check = (path: string, directory: boolean) => {
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) throw new Error("curated shard path is not a regular owned path");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  };
  if (opts.user !== true) check(join(memoryDir, "projects"), true);
  check(dir, true);
  for (const folder of ["log", "local", "legacy", "legacy/log", "legacy/local", "legacy-main", "legacy-main/log", "legacy-main/local"]) check(join(dir, folder), true);
  for (const name of ["project.json", "generation.json", "generation-seal.json", "migration-sources.json", "machine.json", "legacy/machine.json", "legacy-main/machine.json", "prune-translations.jsonl"]) check(join(dir, name), false);
  for (const database of new Set(["index.db", "index-v2.db", indexFileName(false), indexFileName(true), "search.db", searchFts().searchFileName(), "mutation-lock.db"])) for (const suffix of ["", "-wal", "-shm", "-journal"]) check(join(dir, database + suffix), false);
}
/** Fixed curated paths cannot redirect writes into legacy inputs or another shard.
 * ponytail: same-user concurrent parent replacement needs descriptor-relative opens; fixed preflight does not claim that fence.
 */
export function assertCuratedShardPaths(memoryDir: string, opts: { project?: string; user?: boolean }, origin: "cwd binding" | "remote" | "local binding" = "local binding"): void {
  checkShardPaths(memoryDir, opts, origin, "strict");
}
function checkShardPaths(memoryDir: string, opts: { project?: string; user?: boolean }, origin: "cwd binding" | "remote" | "local binding" = "local binding", purpose: "strict" | "profile"): void {
  assertPlacementRuntime(memoryDir);
  const selector = readShardMarker(join(memoryDir, "profile.json"));
  let recheckInventory: (() => void) | undefined;
  if (selector?.schema === "agent-mem.profile/v3") {
    const scratch = doctorScratchBinding(memoryDir);
    const active = scratch ?? placementActive().readActivePlacementBinding(memoryDir, selector, readShardMarker(join(memoryDir, "shards.json")));
    const keyHash = opts.user ? undefined : createHash("sha256").update(opts.project!).digest("hex");
    // An appended same-epoch extension is part of the inventory a curated write may open (#448); a realm it does not name stays refused.
    const inventory = scratch ? doctorScratchInventory(memoryDir) : !active ? undefined
      : purpose === "profile" ? realmEffective().readSealedProfileRealmInventory(memoryDir, active)
      : realmEffective().readEffectiveRealmInventory(memoryDir, active);
    if (!inventory?.realms.some(realm => opts.user ? realm.scope === "user" : realm.scope === "project" && realm.keyHash === keyHash))
      throw new PlacementRealmRefusal(opts.user ? "user" : "project", keyHash, origin, opts.user ? undefined : placementRealmGap(memoryDir, opts.project!, inventoryView(inventory)));
    inventory.assertCurrent();
    recheckInventory = inventory.assertCurrent;
  }
  assertCuratedShardLayout(memoryDir, opts);
  recheckInventory?.();
}

type RealmInventory = import("./sync-placement-realm-effective.ts").EffectiveRealmInventory;

function inventoryView(inventory: RealmInventory | undefined): PlacementRealmView | undefined {
  return inventory
    ? { kind: "inventory", admitted: keyHash => inventory.realms.some(realm => realm.scope === "project" && realm.keyHash === keyHash), assertCurrent: inventory.assertCurrent }
    : undefined;
}

/**
 * #525: the activated inventory as the console sees it, built the way the curated preflight builds it. `undefined` means a
 * placement-v3 home whose proof could not be established, where no class may be claimed. A home that is not placement-v3
 * gates no curated open, so it answers `none` and nothing is marked.
 */
export type PlacementRealmView = { readonly kind: "none" } | { readonly kind: "inventory"; admitted(keyHash: string): boolean; assertCurrent(): void };

export function placementRealmView(base: string): PlacementRealmView | undefined {
  let selector: Record<string, unknown> | undefined;
  try { selector = readShardMarker(join(base, "profile.json")); } catch { return undefined; }
  if (selector?.schema !== "agent-mem.profile/v3") return { kind: "none" };
  // No fallback to `none` here: a malformed v3 home is unproved, not ungated.
  try {
    const scratch = doctorScratchBinding(base);
    const active = scratch ?? placementActive().readActivePlacementBinding(base, selector, readShardMarker(join(base, "shards.json")));
    return inventoryView(scratch ? doctorScratchInventory(base) : active ? realmEffective().readEffectiveRealmInventory(base, active) : undefined);
  } catch { return undefined; }
}

/**
 * #525: why this project realm is outside the activated inventory, from the realm's own evidence. The key form decides only
 * the local-key class; capture is proved by a machine-scope capture store and curated memory by its seal or generation record,
 * so an absent curated marker never implies capture. Anything unreadable or incompletely scanned stays `unverified` rather
 * than guessed.
 */
export function placementRealmGap(base: string, key: string, view: PlacementRealmView | undefined): PlacementRealmGap | undefined {
  if (view?.kind === "none") return undefined;
  if (!view) return "unverified";
  if (view.admitted(createHash("sha256").update(key).digest("hex"))) return undefined;
  if (isLocalKey(key)) return "local-key";
  // Never follow a linked projects/ or shard directory while deriving a class: evidence behind a link is not this home's.
  // ponytail: a same-user parent replacement between this lstat and the marker reads is not fenced; descriptor-relative opens are the upgrade.
  for (const dir of [join(base, "projects"), shardDir(base, key)]) {
    try { const stat = lstatSync(dir); if (stat.isSymbolicLink() || !stat.isDirectory()) return "unverified"; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") break; return "unverified"; }
  }
  const curated = curatedMarker(base, key);
  if (curated === "present") return "curated-unadmitted";
  if (curated === "unreadable") return "unverified";
  const capture = captureMarker(base, key);
  if (capture === "unreadable" || capture === "incomplete") return "unverified";
  return capture === "present" ? "capture-only" : "no-memory";
}

/**
 * One owned regular file, never followed: `present` only for a regular file of this user without group or world write, and
 * `unreadable` for a link, a foreign or loosened file, a platform that cannot name the owner, and any error but a missing one.
 */
function ownedFileState(path: string): "present" | "absent" | "unreadable" {
  try {
    const stat = lstatSync(path), uid = process.getuid?.();
    return uid !== undefined && !stat.isSymbolicLink() && stat.isFile() && stat.uid === uid && (stat.mode & 0o022) === 0 ? "present" : "unreadable";
  } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable"; }
}

/** The curated marker is the seal or the generation record. Neither is opened, so a malformed one still reads as presence. */
function curatedMarker(base: string, key: string): "present" | "absent" | "unreadable" {
  const dir = shardDir(base, key);
  const states = ["generation.json", "generation-seal.json"].map(name => ownedFileState(join(dir, name)));
  if (states.includes("present")) return "present";
  return states.includes("unreadable") ? "unreadable" : "absent";
}

/** Machine-scope entries one shard may hold and still be scanned completely; at most one more entry than this is read. */
// ponytail: ceiling is 64 machine entries; a shard with more and no store in the scanned prefix reads unverified. Upgrade: a full streaming scan or a per-shard capture index.
const MACHINE_SCAN_LIMIT = 64;

/**
 * #525: capture is proved by a machine-scope capture store, never inferred from an absent curated marker. Every entry the
 * listing yields counts toward the bound, so a directory full of stray names cannot make the scan unbounded; a shard with
 * more entries, or with an entry that is not a plain directory (a link could hold the store elsewhere), cannot establish
 * absence and answers `incomplete` or `unreadable`. A store found inside the scanned prefix still proves capture.
 */
function captureMarker(base: string, key: string): "present" | "absent" | "unreadable" | "incomplete" {
  const root = join(shardDir(base, key), "machine");
  try { const stat = lstatSync(root); if (stat.isSymbolicLink() || !stat.isDirectory()) return "unreadable"; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable"; }
  let handle: Dir;
  try { handle = opendirSync(root); } catch { return "unreadable"; }
  const names: string[] = [];
  let seen = 0, unsafe = false, overflow = false;
  try {
    for (;;) {
      if (seen > MACHINE_SCAN_LIMIT) { overflow = true; break; }
      const entry = handle.readSync();
      if (!entry) break;
      seen++;
      // Only a plain directory is a machine scope; a link or any other entry leaves the store unproved.
      if (!entry.isDirectory()) { unsafe = true; continue; }
      names.push(entry.name);
    }
  } catch { return "unreadable"; }
  finally { try { handle.closeSync(); } catch { /* already closed */ } }
  // Sorted, so "the scanned prefix" is a fact about the names rather than the filesystem's listing order.
  let unreadable = unsafe;
  for (const name of names.sort().slice(0, MACHINE_SCAN_LIMIT)) {
    const state = ownedFileState(join(root, name, "capture.db"));
    if (state === "present") return "present";
    if (state === "unreadable") unreadable = true;
  }
  if (unreadable) return "unreadable";
  return overflow ? "incomplete" : "absent";
}

/** Open one already-sealed shard without consulting the legacy home or the catalog. */
export function resolveShardProfile(memoryDir: string, opts: { project?: string; user?: boolean }, origin?: "cwd binding" | "remote" | "local binding"): BoundProfile {
  return resolveProfile(memoryDir, opts, origin, "profile");
}
/** Internal. Store admission and effect paths require strict inventory evidence. */
export const resolveStrictShardProfile: typeof resolveShardProfile = (memoryDir, opts, origin) =>
  resolveProfile(memoryDir, opts, origin, "strict");

function resolveProfile(memoryDir: string, opts: { project?: string; user?: boolean }, origin: Parameters<typeof resolveShardProfile>[2], purpose: "strict" | "profile"): BoundProfile {
  if (opts.user === true && opts.project !== undefined || opts.user !== true && !opts.project) throw new Error("choose exactly one project or the user shard");
  checkShardPaths(memoryDir, opts, origin, purpose);
  const deadline = Date.now() + PROFILE_LOCK_TIMEOUT_MS, initial = shardSnapshot(memoryDir, deadline), generation = initial.journal.generation;
  const dir = opts.user === true ? userShardDir(memoryDir) : shardDir(memoryDir, opts.project!);
  if (opts.project !== undefined && readShardDescriptor(memoryDir, shardKeyHash(opts.project))?.key !== opts.project) throw new Error("curated shard project identity mismatch");
  const expected = generationDescriptor(generation);
  if (canonicalJSON(readProfileJSON(join(dir, "generation.json"), 4096)) !== canonicalJSON(expected)) throw new Error("curated shard generation metadata mismatch");
  const sources = readProfileJSON(join(dir, "migration-sources.json")) as { schema?: unknown; sources?: unknown; legacyCommit?: unknown } | undefined;
  const seal = readProfileJSON(join(dir, "generation-seal.json"), 4096) as GenerationSeal | undefined;
  if (!sources || sources.schema !== "agent-mem.migration-sources/v1" || !Array.isArray(sources.sources)
    || !seal || seal.schema !== "agent-mem.generation-seal/v1" || seal.generation !== generation
    || seal.descriptorHash !== hashJSON(expected) || seal.sourceDigest !== hashJSON({ sources: sources.sources, legacyCommit: sources.legacyCommit })) throw new Error("curated shard source seal mismatch");
  const rootMachine = readProfileJSON(join(memoryDir, "machine.json"), 4096) as { id?: unknown } | undefined;
  const shardMachine = readProfileJSON(join(dir, "machine.json"), 4096) as { id?: unknown } | undefined;
  if (typeof rootMachine?.id !== "string" || !/^[a-f0-9]{16}$/.test(rootMachine.id) || rootMachine.id !== shardMachine?.id) throw new Error("curated shard machine identity mismatch");
  const final = shardSnapshot(memoryDir, deadline), selector = final.selector;
  if (final.journal !== initial.journal && canonicalJSON(final.journal) !== canonicalJSON(initial.journal) && !compatibleShardAdvance(initial.journal, final.journal)
    || selector.revision !== final.journal.selectorRevision) throw new Error("curated shard selector changed; resume or inspect migration state");
  if (selector.selector?.schema === "agent-mem.profile/v2" || selector.selector?.schema === "agent-mem.profile/v3") readPublicPruneView(memoryDir, selector.selector.pruneInputSetHash, generation, deadline);
  const legacyMainHome = join(dir, "legacy-main");
  const hasLegacyMain = existsSync(legacyMainHome) || sources.sources.some(source => !!source && typeof source === "object" && "source" in source && source.source === "legacy-main");
  return { kind: "generation", home: memoryDir, dir, generation, selectorRevision: selector.revision,
    ...((selector.selector?.schema === "agent-mem.profile/v2" || selector.selector?.schema === "agent-mem.profile/v3") ? { foreignPruneFormat: selector.selector.foreignPruneFormat, pruneInputSetHash: selector.selector.pruneInputSetHash, ...(selector.selector.schema === "agent-mem.profile/v3" ? { publicationFormat: selector.selector.publicationFormat, placementHead: selector.selector.placementHead } : {}) } : {}),
    legacyHome: join(dir, "legacy"), ...(hasLegacyMain ? { legacyMainHome } : {}), sharded: true, ...(opts.user === true ? { shardUser: true } : { shardKey: opts.project! }) };
}
