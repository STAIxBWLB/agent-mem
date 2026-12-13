/**
 * #871: a read-only comparison of two operator-supplied project keys, for a repository whose remote and directory were
 * renamed together. It reads the alias and lifecycle logs, the placement inventory and two counts, and writes nothing:
 * no store, lock, folder, shard, `-wal` or `-shm` file. It never infers consent to join from a basename, symlink or
 * redirect; the operator names both keys. Diagnosis and guidance only: every remedy is a printed command the person runs.
 */
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { aliasedKeys, effectiveAliases } from "./aliases.ts";
import { indexFileName } from "./index-file.ts";
import { lifecycleResolver } from "./lifecycle.ts";
import { lifecycleStates, type LifecycleState } from "./lifecycle-log.ts";
import { aliasCommandFor, shellWord } from "./roots.ts";
import { shardDir } from "./shard.ts";
import { readActivePlacementBinding } from "./sync-placement-active.ts";
import { placementMarkerState, readPlacementRuntimeMarkers } from "./sync-placement-guard.ts";
import { readEffectiveRealmInventory } from "./sync-placement-realm-effective.ts";

/** A count that was read, a source that does not exist, or one that exists but could not be read now. */
export type CompareCount = number | "absent" | "unavailable";
export type ComparePlacement = "admitted" | "not-admitted" | "not-active" | "unavailable";
export interface ProjectKeySide {
  key: string;
  /** The key it resolves to now (itself when it is not an alias). */
  canonical: string;
  /** Keys aliased onto this key now. */
  aliasesIn: string[];
  /** Whether the key has a shard folder. */
  folder: boolean;
  /** The key's own lifecycle state, and the alias-aware one recall uses (the worse of its own and its canonical key's). */
  ownState: LifecycleState;
  state: LifecycleState;
  placement: ComparePlacement;
  curated: CompareCount;
  capture: CompareCount;
}
export const COMPARE_OUTCOMES = ["same-key", "cannot-decide", "forgotten", "already-joined", "old-is-alias", "target-is-alias",
  "old-has-aliases", "archived", "unknown-key", "both-active-realms", "capture-only-successor", "alias-ready"] as const;
export type CompareOutcome = (typeof COMPARE_OUTCOMES)[number];
export interface ProjectKeyComparison {
  old: ProjectKeySide;
  new: ProjectKeySide;
  joined: boolean;
  outcome: CompareOutcome;
  /** Reasons `amem alias add <old> <new>` is refused or would change more than the join, as closed codes. */
  conflicts: string[];
  /** One sentence on historical recall and sync. */
  effect: string;
  /** The next step: commands to run in order (each exists in COMMANDS), or none, with the reason. */
  next: { commands: string[]; reason: string };
}

const fullKeyHash = (key: string) => createHash("sha256").update(key).digest("hex");

/**
 * One count from an SQLite file without writing anything. A `-wal` with frames or a hot `-journal` means a writer is mid-change,
 * so the count is unavailable rather than possibly stale. Otherwise the file is opened `immutable=1`, which creates no `-wal`
 * or `-shm` and takes no lock (the pattern of candidate-pending.ts openReadOnly).
 */
function countIn(file: string, sql: string, ...params: string[]): CompareCount {
  try {
    const main = lstatSync(file, { throwIfNoEntry: false });
    if (!main) return "absent";
    if (!main.isFile() || main.isSymbolicLink()) return "unavailable";
    const wal = lstatSync(`${file}-wal`, { throwIfNoEntry: false }), journal = lstatSync(`${file}-journal`, { throwIfNoEntry: false });
    if (wal && wal.size > 0 || journal && journal.size > 0) return "unavailable";
  } catch { return "unavailable"; }
  let db: Database | undefined;
  try {
    db = new Database(`file:${encodeURI(file).replace(/\?/g, "%3F").replace(/#/g, "%23")}?immutable=1`, { readonly: true } as ConstructorParameters<typeof Database>[1]);
    const row = db.query(sql).get(...params) as { n?: unknown } | null;
    return typeof row?.n === "number" && Number.isSafeInteger(row.n) && row.n >= 0 ? row.n : "unavailable";
  } catch { return "unavailable"; }
  finally { try { db?.close(); } catch { /* nothing to close */ } }
}

/** Curated project notes of `key`: its shard's own index, else a shared-v1 home's single index (as roots.ts curatedCount). */
function curatedOf(home: string, key: string): CompareCount {
  const sql = "SELECT COUNT(*) AS n FROM entries WHERE scope = 'project' AND project = ?";
  let seen: CompareCount = "absent", sharded: boolean;
  try { sharded = lstatSync(join(home, "shards.json"), { throwIfNoEntry: false }) !== undefined; } catch { return "unavailable"; }
  // A sharded home's own index is retained legacy state, not this key's notes: only a shared-v1 home falls back to it.
  for (const file of [indexFileName(false), indexFileName(true)].flatMap(name => [join(shardDir(home, key), name), ...(sharded ? [] : [join(home, name)])])) {
    const count = countIn(file, sql, key);
    if (typeof count === "number") return count;
    if (count === "unavailable") seen = "unavailable";
  }
  return seen;
}

/** Capture rows of `key` across its machine scopes; absent when it has none, unavailable when any could not be read. */
function captureOf(home: string, key: string): CompareCount {
  const machines = join(shardDir(home, key), "machine");
  let names: string[];
  try {
    if (!lstatSync(machines, { throwIfNoEntry: false })) return "absent";
    names = readdirSync(machines, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  } catch { return "unavailable"; }
  let total = 0, any = false;
  for (const name of names) {
    const count = countIn(join(machines, name, "capture.db"), "SELECT COUNT(*) AS n FROM rows");
    if (count === "unavailable") return "unavailable";
    if (count !== "absent") { total += count; any = true; }
  }
  return any ? total : "absent";
}

/** Placement realms of this home's active epoch, matched by full key hash; "not-active" and unreadable evidence stay apart. */
function placementReader(home: string): (key: string) => ComparePlacement {
  let realms: Set<string> | "not-active" | "unavailable";
  try {
    const marker = placementMarkerState(home);
    if (marker === "not placement") realms = "not-active";
    else if (marker === "unverified") realms = "unavailable";
    else {
      const markers = readPlacementRuntimeMarkers(home);
      const active = readActivePlacementBinding(home, markers.profile, markers.shards);
      realms = active ? new Set(readEffectiveRealmInventory(home, active).realms.flatMap(realm => realm.scope === "project" ? [realm.keyHash] : [])) : "not-active";
    }
  } catch { realms = "unavailable"; }
  return key => typeof realms === "string" ? realms : realms.has(fullKeyHash(key)) ? "admitted" : "not-admitted";
}

const removeCommand = (key: string) => `amem alias remove ${shellWord(key)}`;
const compareCommand = (a: string, b: string) => `amem alias compare ${shellWord(a)} ${shellWord(b)}`;
const has = (count: CompareCount) => typeof count === "number" && count > 0;

export function compareProjectKeys(home: string, oldKey: string, newKey: string): ProjectKeyComparison {
  const aliases = effectiveAliases(home), own = lifecycleStates(home), state = lifecycleResolver(home), placement = placementReader(home);
  const side = (key: string): ProjectKeySide => {
    let folder = false;
    try { folder = lstatSync(shardDir(home, key), { throwIfNoEntry: false })?.isDirectory() === true; } catch { folder = false; }
    return { key, canonical: aliases.get(key) ?? key, aliasesIn: aliasedKeys(home, key), folder, ownState: own.get(key) ?? "active", state: state(key),
      placement: placement(key), curated: curatedOf(home, key), capture: captureOf(home, key) };
  };
  const a = side(oldKey), b = side(newKey), joined = a.canonical === b.canonical;
  const conflicts: string[] = [];
  if (oldKey === newKey) conflicts.push("same-key");
  if (b.canonical !== newKey) conflicts.push("target-is-alias");
  if (a.aliasesIn.length) conflicts.push("old-is-alias-target");
  if (a.canonical !== oldKey && !joined) conflicts.push("old-is-alias");
  for (const s of [a, b]) if (s.state === "forgotten") conflicts.push(`forgotten-side:${s === a ? "old" : "new"}`);
  for (const s of [a, b]) if (s.state === "archived") conflicts.push(`archived-side:${s === a ? "old" : "new"}`);
  const result = (outcome: CompareOutcome, effect: string, reason: string, commands: string[] = []): ProjectKeyComparison =>
    ({ old: a, new: b, joined, outcome, conflicts, effect, next: { commands, reason } });
  const add = aliasCommandFor(oldKey, newKey);

  if (oldKey === newKey) return result("same-key", "Both names are one key; nothing changes.", "Nothing to do.");
  const unreadable = [a, b].some(s => s.placement === "unavailable" || s.curated === "unavailable" || s.capture === "unavailable");
  if (unreadable) return result("cannot-decide", "Some evidence could not be read now (a writer may be mid-change), so no join advice is given.",
    "Retry after running syncs and writers finish; if it persists, run amem doctor.", [compareCommand(oldKey, newKey)]);
  if (a.state === "forgotten" || b.state === "forgotten") return result("forgotten", "A forgotten project stays out of recall for good; an alias to or from it would bring it back, so amem alias add refuses it.",
    "No join is possible; keep the keys apart.");
  if (joined) return result("already-joined", "Recall of either key already covers both through the existing alias; sync is unchanged.", "Nothing to do.");
  if (a.canonical !== oldKey) return result("old-is-alias", `The old key is already an alias of ${a.canonical}; amem alias add would silently retarget it and drop that join.`,
    "Compare the old key's canonical key with the new key instead, then decide.", [compareCommand(a.canonical, newKey)]);
  if (b.canonical !== newKey) return result("target-is-alias", `The new key is an alias of ${b.canonical}; an alias cannot target another alias.`,
    "Compare against the new key's canonical key.", [compareCommand(oldKey, b.canonical)]);
  if (a.aliasesIn.length) return result("old-has-aliases", "Keys already alias onto the old key, and an alias target cannot become an alias, so amem alias add is refused until they are moved.",
    "Manual reconciliation: remove each alias onto the old key, join the old key, then alias each removed key onto the new key again.",
    [...a.aliasesIn.map(removeCommand), add, ...a.aliasesIn.map(key => aliasCommandFor(key, newKey))]);
  if (a.state === "archived" || b.state === "archived") {
    const which = [a, b].filter(s => s.state === "archived").map(s => s.key);
    return result("archived", "A join takes the worse lifecycle state, so joining with an archived key makes the joined project archived and out of default recall.",
      "Decide first: unarchive the archived key to keep the joined project in recall, or keep the keys apart.", which.map(key => `amem project unarchive ${shellWord(key)}`));
  }
  const present = (s: ProjectKeySide) => s.folder || has(s.curated) || has(s.capture) || s.placement === "admitted";
  if (!present(a) && !present(b)) return result("unknown-key", "Neither key has a folder, curated notes, capture rows or a placement realm here.", "Check both key spellings (amem alias list, amem status).");
  const realm = (s: ProjectKeySide) => has(s.curated) || s.placement === "admitted";
  if (realm(a) && realm(b)) return result("both-active-realms",
    "An alias joins recall on this machine only: both realms keep syncing separately, and no rows are merged or moved.",
    "Manual reconciliation: both keys hold curated notes or a placement realm. Joining with amem alias add gives local recall of both; settle which realm keeps syncing before relying on it.", [add]);
  if (!has(b.curated) && b.placement !== "admitted" && has(b.capture)) return result("capture-only-successor",
    "The new key has capture only; aliasing the old key onto it makes recall from the new checkout include the old key's curated notes, and sync is unchanged.",
    "Join the old key onto the new key.", [add]);
  return result("alias-ready", "Aliasing the old key onto the new key makes recall of the new key include the old key's notes; sync of each realm is unchanged.",
    "Join the old key onto the new key.", [add]);
}
