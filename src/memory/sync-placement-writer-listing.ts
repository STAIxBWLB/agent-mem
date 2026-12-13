/**
 * #639: a read-only listing of the placement writer inventory and the install roots a renewal must declare. It writes
 * nothing, takes no lock and never searches the filesystem for installs; it only reads the active inventory, the running
 * install, the setup receipts and (#660) library hosts found from the process table or as ahub/vmem on PATH, then suggests
 * the present roots and the saving-preview command built from them.
 */
import { realPath } from "./platform.ts";
import { basename, dirname, join } from "node:path";
import { measureSyncPlacementWriters, extractSyncPlacementWriterFailure, SYNC_PLACEMENT_WRITER_LIMITS, type SyncPlacementWriterBound } from "./sync-placement-writers.ts";
import { embeddedAmemRoot, installAbsent, installVersion, runningAmemRoots } from "./formats-raise.ts";
import { readEffectiveSyncPlacementWriters } from "./sync-placement-effective-writers.ts";
import { readSetupWriterLaunchers, type SetupTarget } from "../setup-writer-roots.ts";
import { isProvenRemovedWriterRoot } from "./writer-root-presence.ts";
import { syncPlacementWriterId } from "./sync-placement-writers.ts";
import { placementWriterAdmissionKind } from "./sync-placement-writer-admission.ts";

export const PLACEMENT_WRITERS_LISTING = "amem migrate --sync-placement --writers";
export const PLACEMENT_WRITERS_SCHEMA = "amem.placement-writers/v1";
export const PLACEMENT_WRITERS_NOTE = "Installs bundled inside other tools (agent-hub, vault-mem) appear here when they are in the inventory or a setup receipt, run in a live process, or sit behind ahub or vmem on PATH; add any other host bundle with another --writer-root.";

export interface PlacementWriterListing {
  schema: typeof PLACEMENT_WRITERS_SCHEMA;
  inventory: { root: string; version: string | null; state: "present" | "missing" | "removed" }[];
  running: { root: string; version: string | null; inInventory: boolean };
  receipts: { target: SetupTarget; root: string; state: "present" | "missing" }[];
  /** #660, additive: amem roots loaded by a live process (`pid`) or behind ahub/vmem on PATH (`host` is the entry script). */
  runningHosts?: { pid?: number; root: string; version: string | null; host?: string }[];
  /** #875: absent Bun preload scripts are references only, never new live evidence. */
  missingPreloads?: { root: string; pid: number }[];
  suggestedRoots: string[];
  /** #732, additive: the present inventory roots equal suggestedRoots as a set (a missing inventory root or an unlisted suggestion is false). */
  inventoryMatches?: boolean;
  /**
   * #702, additive: every candidate root with its class and evidence, suggested roots first in `--writer-root` order. An over-bound
   * root carries `bound` here, so a refusal's measured position never has to be matched against this order. required: the running CLI or a setup receipt; live: a process or a PATH entry
   * uses it; present-only: nothing uses it and a newer install of the same host supersedes it; unproven: an existing pin
   * with no proof of use stays suggested. A missing preload alone is listed for review without suggesting a new pin.
   * Measured per-root totals sit against the per-root bounds.
   */
  roots?: PlacementWriterRootRow[];
  limits?: { files: number; bytes: number; entries: number };
  /** Plain renewal first; the checkpoint is for a full window (#702 AC3). */
  renewal?: { dryRun: string; apply: string };
  command: string;
  note: string;
}

/** POSIX single-quote shell quoting: the printed command is pasted into a shell as is. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
export type PlacementWriterRootClass = "required" | "locally-admitted" | "live" | "present-only" | "unproven" | "removed";
export interface PlacementWriterRootRow {
  root: string; version: string | null; class: PlacementWriterRootClass; evidence: string[]; suggested: boolean;
  files?: number; bytes?: number; entries?: number; bound?: SyncPlacementWriterBound;
}
export function placementWriterRenewalCommands(roots: readonly string[], home?: string): { dryRun: string; apply: string } {
  const flags = roots.map(root => `--writer-root ${shellQuote(root)}`).join(" ");
  const prefix = home === undefined ? "" : `AMEM_HOME=${shellQuote(home)} `;
  return { dryRun: `${prefix}amem migrate --sync-placement --dry-run ${flags}`, apply: `${prefix}amem migrate --sync-placement --apply ${flags}` };
}
/** The same host's installs differ only in version-like path segments (releases/0.46.0, amem@0.44.1). */
function hostFamily(root: string): string { return root.split("/").map(part => part.replace(/\d+\.\d+\.\d+[^/]*/g, "*")).join("/"); }
function newer(a: string, b: string): boolean {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}
/** One root's measured totals, or the bound it exceeds; any other refusal leaves the totals out. */
function measuredSize(root: string): Pick<PlacementWriterRootRow, "files" | "bytes" | "entries" | "bound"> {
  try { const size = measureSyncPlacementWriters([root]).sizes?.[0]; return size ? { files: size.files, bytes: size.bytes, entries: size.entries } : {}; }
  catch (error) { const bound = extractSyncPlacementWriterFailure(error)?.bound; return bound ? { bound } : {}; }
}
export function placementWriterCommand(roots: readonly string[]): string {
  const flags = roots.map(root => `--writer-root ${shellQuote(root)}`).join(" ");
  return `amem migrate --sync-placement --checkpoint ${flags} --out checkpoint-plan.json, then amem migrate --sync-placement --checkpoint --confirm --plan checkpoint-plan.json`;
}

/** #660 discovery seams: the `pid args` process table, the embedded-package probe and the PATH to resolve ahub/vmem on. */
export interface PlacementWriterDiscovery { table?: () => string; embedded?: (dir: string) => boolean; path?: string }
function discoverHosts(own: string, discovery: PlacementWriterDiscovery) {
  const missingPreloads = new Map<string, number>();
  const out: NonNullable<PlacementWriterListing["runningHosts"]> = [], seen = new Set<string>();
  const add = (root: string, extra: { pid?: number; host?: string }) => {
    let canonical: string; try { canonical = realPath(root); } catch { return; }
    if (canonical === own || seen.has(`${canonical}\0${extra.pid ?? ""}`)) return; seen.add(`${canonical}\0${extra.pid ?? ""}`);
    out.push({ ...(extra.pid !== undefined ? { pid: extra.pid } : {}), root: canonical, version: installVersion(canonical), ...(extra.host ? { host: extra.host } : {}) });
  };
  // ponytail: a failed process listing finds no live hosts, and runningAmemRoots splits `ps` args on whitespace, so a script path
  // with a space is missed; the PATH check and an explicit --writer-root still cover them. Upgrade: read argv per pid.
  if (discovery.table) try {
    for (const row of runningAmemRoots(discovery.table, discovery.embedded)) {
      if (row.missingPreload) {
        try { missingPreloads.set(realPath(row.root), row.pid); } catch { /* unavailable install */ }
      } else add(row.root, { pid: row.pid, ...(row.host ? { host: row.host } : {}) });
    }
  } catch { /* no live hosts */ }
  for (const dir of (discovery.path ?? "").split(":")) {
    if (!dir.startsWith("/")) continue;
    for (const name of ["ahub", "vmem"]) {
      let script: string; try { script = realPath(join(dir, name)); } catch { continue; }
      const root = embeddedAmemRoot(script, discovery.embedded); if (root) add(root, { host: script });
    }
    // #702: an amem CLI on PATH resolving to <root>/bin/amem.js keeps that root live.
    let amem: string | undefined; try { amem = realPath(join(dir, "amem")); } catch { /* not on this PATH entry */ }
    if (amem && basename(amem) === "amem.js" && basename(dirname(amem)) === "bin" && installVersion(dirname(dirname(amem))) !== null) add(dirname(dirname(amem)), { host: amem });
  }
  return { runningHosts: out, missingPreloads };
}

/**
 * #732: roots a live process (a pid, never a PATH entry alone) loads that `named` leaves out. Every root is compared
 * canonically; a named root that no longer resolves is kept as written.
 */
export function omittedLiveRoots(listing: Pick<PlacementWriterListing, "runningHosts">, named: readonly string[]): string[] {
  const canonical = new Set(named.map(root => { try { return realPath(root); } catch { return root; } }));
  return [...new Set((listing.runningHosts ?? []).filter(row => row.pid !== undefined && row.version !== null && !installAbsent(row.root) && !canonical.has(row.root)).map(row => row.root))].sort();
}

/** #732: the receipt line naming each live root a renewal's --writer-root list omits. */
export function omittedLiveRootsText(roots: readonly string[]): string {
  return roots.map(root => `warning: a running process loads writer root ${root}, which --writer-root omits; check amem migrate --sync-placement --writers`).join("\n");
}

export function listPlacementWriters(home: string, ownRoot: string, discovery: PlacementWriterDiscovery = {}, options: { measure?: boolean } = {}): PlacementWriterListing {
  const effective = readEffectiveSyncPlacementWriters(home), expected = new Map(effective.writers.map(row => [row.writerId, row]));
  const inventory = (effective.roots ?? []).map(root => {
    const state = isProvenRemovedWriterRoot(root) ? "removed" as const : installAbsent(root) ? "missing" as const : "present" as const;
    const sealed = expected.get(syncPlacementWriterId(root));
    return { root, version: state === "present" ? installVersion(root) : state === "removed" ? sealed?.version ?? null : null, state };
  });
  const own = realPath(ownRoot);
  const running = { root: own, version: installVersion(own), inInventory: inventory.some(row => row.root === own) };
  const receipts = readSetupWriterLaunchers(home), { runningHosts, missingPreloads } = discoverHosts(own, discovery);
  const present = new Set<string>([own]);
  // A missing row (absent, removal not strictly proven) is neither present nor suggested, as before #864.
  for (const row of inventory) if (row.state === "present") {
    try { present.add(realPath(row.root)); } catch { present.add(row.root); }
  }
  for (const row of receipts) if (row.state === "present") present.add(realPath(row.root));
  for (const row of runningHosts) if (row.version !== null && !installAbsent(row.root)) present.add(row.root);
  // #702 AC3: classify each present candidate by its evidence; only a superseded root with no use is left out of the suggestion.
  const evidence = new Map<string, { class: PlacementWriterRootClass; evidence: string[] }>();
  const note = (root: string, cls: PlacementWriterRootClass, why: string) => {
    const row = evidence.get(root), rank = { "locally-admitted": 0, required: 1, live: 2, unproven: 3, "present-only": 4, removed: 5 } as const;
    if (!row) { evidence.set(root, { class: cls, evidence: [why] }); return; }
    row.evidence.push(why); if (rank[cls] < rank[row.class]) row.class = cls;
  };
  note(own, "required", "running CLI");
  for (const row of receipts) if (row.state === "present") note(realPath(row.root), "required", row.suiteManaged ? `agent-suite wiring ${row.target}` : `setup receipt ${row.target}`);
  for (const row of runningHosts) if (row.version !== null && !installAbsent(row.root)) note(row.root, "live", row.pid !== undefined ? `process ${row.pid}` : `PATH ${row.host ?? ""}`.trim());
  const inventoried = new Set(inventory.map(row => row.root));
  for (const root of present) {
    if (inventoried.has(root) || receipts.some(row => row.state === "present" && row.root === root)) continue;
    const admission = placementWriterAdmissionKind(home, root);
    if (admission) note(root, "locally-admitted", `${admission} local proof`);
  }
  const versions = new Map<string, string | null>([...present].map(root => [root, installVersion(root)]));
  for (const root of present) if (!evidence.has(root)) {
    const version = versions.get(root) ?? null, family = hostFamily(root);
    const newerInUse = !missingPreloads.has(root) && version !== null && [...evidence].some(([other, row]) => row.class !== "present-only" && row.class !== "unproven" && hostFamily(other) === family && versions.get(other) && newer(versions.get(other)!, version));
    note(root, newerInUse ? "present-only" : "unproven", newerInUse ? "superseded by a newer install of the same host in use" : "in the inventory; no process, PATH entry or receipt found");
  }
  // #864: the running CLI stays in the suggestion even when locally admitted: an explicit root list must still carry it.
  const suggestedRoots = [...present].filter(root => root === own || !["present-only", "locally-admitted"].includes(evidence.get(root)?.class ?? "")).sort();
  const order = [...suggestedRoots, ...[...present].filter(root => !suggestedRoots.includes(root)).sort()];
  const roots: PlacementWriterRootRow[] = order.map(root => ({ root, version: versions.get(root) ?? null, class: evidence.get(root)!.class, evidence: evidence.get(root)!.evidence,
    suggested: suggestedRoots.includes(root), ...(options.measure === false ? {} : measuredSize(root)) }));
  for (const row of inventory.filter(item => item.state === "removed")) {
    const sealed = expected.get(syncPlacementWriterId(row.root));
    roots.push({ root: row.root, version: sealed?.version ?? null, class: "removed", evidence: ["absent under a readable canonical parent chain"], suggested: false });
  }
  const presentInventory = new Set(inventory.filter(row => row.state === "present").map(row => realPath(row.root)));
  // A locally admitted running root outside the inventory does not by itself ask for a renewal (AC3).
  const comparedRoots = suggestedRoots.filter(root => !(root === own && evidence.get(own)?.class === "locally-admitted" && !presentInventory.has(own)));
  const inventoryMatches = inventory.every(row => row.state === "present" || row.state === "removed")
    && presentInventory.size === comparedRoots.length && comparedRoots.every(root => presentInventory.has(root));
  const limits = { files: SYNC_PLACEMENT_WRITER_LIMITS.files, bytes: SYNC_PLACEMENT_WRITER_LIMITS.bytes, entries: SYNC_PLACEMENT_WRITER_LIMITS["namespace-entries"] };
  return { schema: PLACEMENT_WRITERS_SCHEMA, inventory, running,
    ...(missingPreloads.size ? { missingPreloads: [...missingPreloads].map(([root, pid]) => ({ root, pid })) } : {}),
    receipts: receipts.map(({ target, root, state }) => ({ target, root, state })), runningHosts, suggestedRoots, inventoryMatches, roots, limits, renewal: placementWriterRenewalCommands(suggestedRoots),
    command: placementWriterCommand(suggestedRoots), note: PLACEMENT_WRITERS_NOTE };
}

export function placementWritersText(listing: PlacementWriterListing): string {
  const lines = ["sync placement writer inventory:"];
  for (const row of listing.inventory) lines.push(`  ${row.state} ${row.version ?? "unknown"} ${row.root}`);
  if (!listing.inventory.length) lines.push("  (no inventory roots recorded)");
  lines.push(`running install: ${listing.running.version ?? "unknown"} ${listing.running.root} (${listing.running.inInventory ? "in the inventory" : "not in the inventory"})`);
  lines.push("setup receipts:");
  for (const row of listing.receipts) lines.push(`  ${row.target} ${row.state} ${row.root}`);
  if (!listing.receipts.length) lines.push("  (none)");
  lines.push("library hosts:");
  for (const row of listing.runningHosts ?? []) lines.push(`  ${row.version ?? "unknown"} ${row.root}${row.pid !== undefined ? ` (pid ${row.pid})` : " (on PATH)"}`);
  if (!listing.runningHosts?.length) lines.push("  (none found)");
  for (const row of listing.missingPreloads ?? []) lines.push(`missing preload reference (pid ${row.pid}, usage unverified): ${row.root}`);
  lines.push("roots to declare:");
  if (listing.roots && listing.limits) {
    // #702: [n] is the position in the printed --writer-root list; an over-bound root is marked here by path, since a sync's
    // refusal counts positions in the stored inventory, which can differ.
    const limits = listing.limits;
    listing.roots.forEach((row, index) => {
      const size = row.bound ? `exceeds its ${row.bound.kind} bound (observed ${row.bound.observed}, limit ${row.bound.limit})`
        : row.files !== undefined ? `files ${row.files}/${limits.files}, bytes ${row.bytes}/${limits.bytes}, entries ${row.entries}/${limits.entries}` : "not measured";
      lines.push(`  ${row.suggested ? `[${index}]` : "[--]"} ${row.class} ${row.version ?? "unknown"} ${row.root} (${row.evidence.join("; ")}; ${size})`);
    });
    const omitted = listing.roots.filter(row => row.class === "present-only");
    if (omitted.length) lines.push(`left out (${omitted.length}): present-only roots superseded by a newer install in use; check no process still runs from them before dropping them for good`);
  } else for (const root of listing.suggestedRoots) lines.push(`  ${root}`);
  if (listing.inventoryMatches) lines.push("the inventory already matches these roots; no renewal is needed");
  else if (listing.renewal) lines.push(`renew: ${listing.renewal.dryRun}`, `then: ${listing.renewal.apply}`, `if the live window is full: ${listing.command}`);
  else lines.push(`next: ${listing.command}`);
  lines.push(`note: ${listing.note}`);
  return lines.join("\n");
}
