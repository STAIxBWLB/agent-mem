/**
 * #871: a read-only comparison of two operator-supplied project keys, for a repository whose remote and directory were
 * renamed together. It reads the alias and lifecycle logs, the placement inventory and two counts, and writes nothing:
 * no store, lock, folder, shard, `-wal` or `-shm` file. It never infers consent to join from a basename, symlink or
 * redirect; the operator names both keys. Diagnosis and guidance only: every remedy is a printed command the person runs.
 */
import { createHash } from "node:crypto";
// SQLITE_OPEN_URI explicitly: Bun's `{ readonly: true }` omits it, and a Linux SQLite built without SQLITE_USE_URI reads the URI as a file name.
import { constants as sqlite, Database } from "bun:sqlite";
import { lstatSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { aliasLogPath, effectiveAliases } from "./aliases.ts";
import { lifecycleOf } from "./lifecycle-log.ts";
import { countProjectCuratedNotes, CURATED_COUNT_FRESHNESS_BYTES } from "./read-curated-entries.ts";
import { lifecyclePath, lifecycleStates, type LifecycleState } from "./lifecycle-log.ts";
import { aliasCommandFor, shellWord } from "./roots.ts";
import { shardDir } from "./shard.ts";
import { readActivePlacementBinding } from "./sync-placement-active.ts";
import { placementMarkerState, readPlacementRuntimeMarkers } from "./sync-placement-guard.ts";
import { readEffectiveRealmInventory } from "./sync-placement-realm-effective.ts";

/** A count that was read, a source that does not exist, one that exists but could not be read now, or (#889, curated only)
 * one whose logs exceed the freshness limit, so no refresh can prove it. */
export type CompareCount = number | "absent" | "unavailable" | "limited" | "bounded";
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
/** A side as shown: what follows from the alias log is `unavailable` when that could not be read (#1314). Only a forgotten key's state is certain without it. */
export interface ShownProjectKeySide extends Omit<ProjectKeySide, "canonical" | "aliasesIn" | "state"> {
  canonical: string;
  aliasesIn: string[] | "unavailable";
  state: LifecycleState | "unavailable";
}
export interface ProjectKeyComparison {
  old: ShownProjectKeySide;
  new: ShownProjectKeySide;
  joined: boolean | "unavailable";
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
 * or `-shm` and takes no lock (as candidate-pending.ts readCandidates does for a checkpointed file).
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
    db = new Database(`file:${encodeURI(file).replace(/\?/g, "%3F").replace(/#/g, "%23")}?immutable=1`, sqlite.SQLITE_OPEN_READONLY | sqlite.SQLITE_OPEN_URI);
    const row = db.query(sql).get(...params) as { n?: unknown } | null;
    return typeof row?.n === "number" && Number.isSafeInteger(row.n) && row.n >= 0 ? row.n : "unavailable";
  } catch { return "unavailable"; }
  finally { try { db?.close(); } catch { /* nothing to close */ } }
}

/** Curated project notes of `key`, proved fresh against its logs by the read-only curated reader. */
const curatedOf = (home: string, key: string, freshnessBytes = CURATED_COUNT_FRESHNESS_BYTES): CompareCount => countProjectCuratedNotes(home, key, freshnessBytes);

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
    if (count === "unavailable" || count === "limited" || count === "bounded") return "unavailable";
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
/** #1057: the reader's directory-entry ceiling as the advice states it. */
const PROJECT_EXPORT_MAX_FILES_TEXT = "4,096";
const has = (count: CompareCount) => typeof count === "number" && count > 0;

export function compareProjectKeys(home: string, oldInput: string, newInput: string, opts: { curatedFreshnessBytes?: number } = {}): ProjectKeyComparison {
  const oldKey = oldInput.trim(), newKey = newInput.trim(), add = aliasCommandFor(oldKey, newKey), retry = compareCommand(oldKey, newKey);
  // Evidence that could not be read is named and blocks advice; it is never read as "none".
  const unreadable: string[] = [];
  let aliases = new Map<string, string>();
  // A link to nothing is damage here, where other readers take it for no aliases.
  try { if (lstatSync(aliasLogPath(home), { throwIfNoEntry: false })?.isSymbolicLink()) statSync(aliasLogPath(home)); aliases = effectiveAliases(home); } catch { unreadable.push("alias log"); }
  let own = new Map<string, LifecycleState>();
  try { own = lifecycleStates(home); } catch { unreadable.push("lifecycle log"); }
  const state = lifecycleOf(own, aliases);
  const placement = placementReader(home);
  const side = (key: string, label: string): ProjectKeySide => {
    let folder = false;
    try { folder = lstatSync(shardDir(home, key), { throwIfNoEntry: false })?.isDirectory() === true; } catch { unreadable.push(`${label} folder`); }
    const result: ProjectKeySide = { key, canonical: aliases.get(key) ?? key, aliasesIn: [...aliases].filter(([, target]) => target === key).map(([alias]) => alias).sort(), folder, ownState: own.get(key) ?? "active", state: state(key),
      placement: placement(key), curated: curatedOf(home, key, opts.curatedFreshnessBytes), capture: captureOf(home, key) };
    if (result.placement === "unavailable") unreadable.push(`${label} placement`);
    if (result.curated === "unavailable") unreadable.push(`${label} curated index`);
    if (result.curated === "limited") unreadable.push(`${label} curated index (over the freshness limit)`);
    if (result.curated === "bounded") unreadable.push(`${label} curated index (over a read ceiling)`);
    return result;
  };
  const a = side(oldKey, "old"), b = side(newKey, "new"), joined = a.canonical === b.canonical;
  const conflicts: string[] = [];
  if (oldKey === newKey) conflicts.push("same-key");
  if (b.canonical !== newKey) conflicts.push("target-is-alias");
  if (a.aliasesIn.length) conflicts.push("old-is-alias-target");
  if (a.canonical !== oldKey && !joined) conflicts.push("old-is-alias");
  for (const s of [a, b]) if (s.state === "forgotten") conflicts.push(`forgotten-side:${s === a ? "old" : "new"}`);
  for (const s of [a, b]) if (s.state === "archived") conflicts.push(`archived-side:${s === a ? "old" : "new"}`);
  const aliasesUnknown = unreadable.includes("alias log"), unknownNote = aliasesUnknown ? "The alias log could not be read, so the keys aliased to each other are not known here. " : "";
  const shown = (s: ProjectKeySide): ShownProjectKeySide => aliasesUnknown ? { ...s, canonical: "unavailable", aliasesIn: "unavailable", state: s.ownState === "forgotten" ? s.ownState : "unavailable" } : s;
  const result = (outcome: CompareOutcome, effect: string, reason: string, commands: string[] = []): ProjectKeyComparison =>
    ({ old: shown(a), new: shown(b), joined: aliasesUnknown && oldKey !== newKey ? "unavailable" : joined, outcome, conflicts, effect, next: { commands, reason } });
  const realm = (s: ProjectKeySide) => has(s.curated) || s.placement === "admitted";
  const twoRealms = "An alias joins recall on this machine only: both realms keep syncing separately, and no rows are merged or moved.";

  if (oldKey === newKey) return result("same-key", `${unknownNote}Both names are one key; nothing changes.`, "Nothing to do.");
  // #889: forgotten is terminal whatever the other evidence says, so stale or missing indexes never hide it.
  if (a.state === "forgotten" || b.state === "forgotten") return result("forgotten", `${unknownNote}A forgotten project stays out of recall for good; an alias to or from it would bring it back, so amem alias add refuses it.`,
    "No join is possible; keep the keys apart.");
  if (unreadable.length) {
    const effect = `Evidence could not be read: ${unreadable.join(", ")}. No join advice is given until it can.`;
    const sideName = (s: ProjectKeySide) => s === a ? "old" : "new";
    const limited = [a, b].filter(s => s.curated === "limited").map(sideName);
    // #889: byte-only output is kept exactly as it was.
    if (limited.length && unreadable.every(item => item.endsWith("(over the freshness limit)")))
      return result("cannot-decide", effect,
        `The ${limited.join(" and ")} key's curated logs exceed the ${CURATED_COUNT_FRESHNESS_BYTES / 1024 / 1024} MiB freshness limit, so no refresh or rebuild can prove the count here and none is offered. Recall of that key is unaffected. Decide from the other evidence shown; amem alias add refuses only the conflicts it lists.`);
    // #1057: the directory-entry ceiling is permanent too. A side with an ordinary failure keeps its own wait-or-rebuild advice,
    // scoped to that side (beside a limited or a bounded key alike), so nothing offered is futile.
    const bounded = [a, b].filter(s => s.curated === "bounded").map(sideName);
    const permanent = [
      ...(limited.length ? [`The ${limited.join(" and ")} key's curated logs exceed the ${CURATED_COUNT_FRESHNESS_BYTES / 1024 / 1024} MiB freshness limit.`] : []),
      ...(bounded.length ? [`The ${bounded.join(" and ")} key's curated store is past the reader's fixed ceiling of ${PROJECT_EXPORT_MAX_FILES_TEXT} (directory entries across its log and local folders, or the sealed legacy inputs it was migrated from), which stopped the read before any byte limit could decide it.`] : []),
    ];
    const ordinary = unreadable.filter(item => !item.endsWith("(over the freshness limit)") && !item.endsWith("(over a read ceiling)"));
    const archived = [a, b].some(s => s.state === "archived");
    if (permanent.length) {
      const many = limited.length + bounded.length > 1;
      const fixed = `${permanent.join(" ")} No refresh, rebuild or wait can prove ${many ? "those counts" : "that count"} here and none is offered for ${many ? "them" : "it"}; recall of ${many ? "those keys" : "that key"} is unaffected.`;
      if (!ordinary.length) return result("cannot-decide", effect, `${fixed} Decide from the other evidence shown; amem alias add refuses only the conflicts it lists.`);
      const index = ordinary.filter(item => item.endsWith("curated index"));
      const rest = index.length && index.length === ordinary.length
        ? `The ${index.map(item => item.split(" ")[0]).join(" and ")} key's curated index could not be proved current: wait for running syncs and writers, or rebuild it with an ordinary cross-project read (amem search --all-projects${archived ? " --include-archived" : ""} <words>), then compare again.`
        : `For the ${ordinary.join(", ")}: fix access or wait for running writers to finish, then compare again; amem doctor reports home health.`;
      return result("cannot-decide", effect, `${fixed} ${rest}`, [retry]);
    }
    const index = unreadable.some(item => item.endsWith("curated index"));
    return result("cannot-decide", effect,
      index ? `${aliasesUnknown ? "First make aliases.jsonl in the memory home a regular file that you can read, because a cross-project read refuses without it. " : ""}A curated index could not be proved current: it may be missing or behind its logs, or a writer may be mid-change. Wait for running syncs and writers, or rebuild the index by key with an ordinary cross-project read (amem search --all-projects${archived ? " --include-archived" : ""} <words>), then compare again.`
        : "Fix access to the named evidence or wait for running writers to finish, then compare again; amem doctor reports home health.", [retry]);
  }
  if (joined && state(a.canonical) === "archived") return result("already-joined", `The keys are already joined, but their canonical project ${a.canonical} is archived, so both are out of default recall.`,
    "Unarchive the canonical project to bring both keys back into recall, or leave it archived.", [`amem project unarchive ${shellWord(a.canonical)}`]);
  if (joined) return result("already-joined", "Recall of either key already covers both through the existing alias; sync is unchanged.", "Nothing to do.");
  if (a.canonical !== oldKey) return result("old-is-alias", `The old key is already an alias of ${a.canonical}; amem alias add would silently retarget it and drop that join.`,
    "Compare the old key's canonical key with the new key instead, then decide.", [compareCommand(a.canonical, newKey)]);
  if (b.canonical !== newKey) return result("target-is-alias", `The new key is an alias of ${b.canonical}; an alias cannot target another alias.`,
    "Compare against the new key's canonical key.", [compareCommand(oldKey, b.canonical)]);
  // An unreadable capture database still shows the key exists.
  const present = (s: ProjectKeySide) => s.folder || has(s.curated) || s.capture === "unavailable" || has(s.capture) || s.placement === "admitted";
  const missing = [a, b].filter(s => !present(s));
  if (missing.length) return result("unknown-key", `${missing.map(s => s === a ? `The old key ${s.key}` : `The new key ${s.key}`).join(" and ")} has no folder, curated notes, capture rows or placement realm here.`,
    "Check the key spelling (amem alias list, amem status) and compare again; no join is advised for a key that does not exist here.");
  if (a.state === "archived" || b.state === "archived") {
    const which = [a, b].filter(s => s.state === "archived").map(s => s.key);
    const effect = b.state === "archived"
      ? "The new key is the canonical key and it is archived: after the join both keys resolve to an archived project, out of default recall."
      : "Only the old key is archived: after the join the new key stays active and its recall includes the old key's notes, while the old key's own archived op stays on record.";
    // #889: an archived project's realm is reported inactive by amem sync and not published.
    const stopped = [a, b].filter(s => s.placement === "admitted" && (b.state === "archived" || s.state === "archived")).map(s => s === a ? "old" : "new");
    const sync = stopped.length ? ` Sync: amem sync reports the ${stopped.join(" and ")} key's admitted realm inactive and stops publishing it until the project is unarchived.`
      : " Sync: no admitted placement realm ends up archived, so publication is unchanged.";
    return result("archived", effect + sync, "Decide first: unarchive the archived key, or keep the keys apart.", which.map(key => `amem project unarchive ${shellWord(key)}`));
  }
  if (a.aliasesIn.length) return result("old-has-aliases", `Keys already alias onto the old key, and an alias target cannot become an alias, so amem alias add is refused until they are moved.${realm(a) && realm(b) ? ` ${twoRealms}` : ""}`,
    `Manual reconciliation: remove each alias onto the old key, join the old key, then alias each removed key onto the new key again.${a.aliasesIn.some(key => state(key) === "forgotten") ? " A forgotten key is left out: amem alias add refuses it." : ""}`,
    [...a.aliasesIn.map(removeCommand), add, ...a.aliasesIn.filter(key => state(key) !== "forgotten").map(key => aliasCommandFor(key, newKey))]);
  if (realm(a) && realm(b)) return result("both-active-realms", twoRealms,
    "Manual reconciliation: both keys hold curated notes or a placement realm. Joining with amem alias add gives local recall of both; settle which realm keeps syncing before relying on it.", [add]);
  if (!has(b.curated) && b.placement !== "admitted" && has(b.capture)) return result("capture-only-successor",
    "The new key has capture only; aliasing the old key onto it makes recall from the new checkout include the old key's curated notes, and sync is unchanged.",
    "Join the old key onto the new key.", [add]);
  const captureNote = b.capture === "unavailable" ? " The new key's capture count could not be read; it does not change this advice." : "";
  return result("alias-ready", `Aliasing the old key onto the new key makes recall of the new key include the old key's notes; sync of each realm is unchanged.${captureNote}`,
    "Join the old key onto the new key.", [add]);
}
