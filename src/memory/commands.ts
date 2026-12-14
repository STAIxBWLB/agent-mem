import { PlacementSyncBoundError } from "./sync-placement-bound.ts";
import { cliAttribution, noteDisplayActor } from "./cli-attribution.ts";
import { extractNodes, GOAL_STATES, KINDS, MemoryStore, setMachineLabel, type GoalState, type GoalView, type Kind, type Tier, type View } from "./store.ts";
import { syncMemory, type SyncOptions } from "./sync.ts";
import { importClaudeMem, type ImportResult, type WorkStateImportResult, type CaptureImportResult } from "./import.ts";
import { syncReportText } from "./report-text.ts";
import { CLI_MEMORY_RENDER, facts, label, memoryDetailText, memoryScoresText, memoryTableText, PLAIN, relativeTime, singleLine, type HumanMemoryRender, type Style } from "./style.ts";
import { Report } from "@staix/cli-output";
import { memoryProjectKey, projectChain } from "./project.ts";
import { recallForViews, recallGraph, recallRows, recallShow } from "./recall.ts";
import type { GoalPromotionReport } from "./goal-promotion.ts";
import type { RecallStalenessReason } from "./recall-staleness.ts";

/**
 * What the commands call themselves in their own messages. The default is amem's own surface; a host that exposes the same commands under its own
 * name (agent-hub's `ahub memory` and `ahub goal`) passes it, so no host name is baked into the library.
 */
export interface CommandNames { memory: string; goal: string }
export const AMEM_NAMES: CommandNames = { memory: "amem", goal: "amem goal" };

import type { ForgetNearby } from "./forget-nearby.ts";
import { forgetNearbyText } from "./forget-nearby.ts";
import { groupByTask } from "./task-group.ts";
import { topicOf } from "./topic.ts";
/** #580: a note's topic beside its row, so an agent reuses the key it finds. */
const withTopic = <T extends View>(view: T) => { const topic = topicOf(view); return topic === null ? view : { ...view, topic }; };
export interface MemoryCommandOptions {
  /** Host-authenticated person intent. Never accept this from model arguments. Required for retained history/as-of. */
  person?: boolean;
  /** Standalone person CLI opt-in. Hosts omit this to retain their screened substring recall. */
  rankedSearch?: boolean;
  /** Standalone person CLI opt-in; requires rankedSearch and person intent. */
  explainSearch?: boolean;
  /** Defaults to amem's own names. */
  names?: CommandNames;
  /** Startup-bound canonical project supplied by a host; no model-facing selector. */
  project?: string;
  store?: MemoryStore;
  sync?: Omit<SyncOptions, "remote">;
  open: () => MemoryStore;
  readable: (notes: View[]) => View[];
  /** #431: an agent-marked CLI graph is screened by `readable`; a host's raw graph stays an explicit person-only ceiling. */
  screenGraph?: boolean;
  stale?: (view: View) => boolean | undefined;
  /** Prepared row ids only: the host must wait for successful output before recording rendered. */
  outputReady?: (notes: readonly View[]) => void;
  importPolicy: () => (text: string) => boolean;
  /** Explicit person-status receipt; model-facing hosts omit this callback. */
  onBridgeStatus?: (status: { skippedRows: number } | undefined) => void;
  /** #188: standalone CLI only. Lists same-project machine-local rows near a forgotten note (ids, counts). */
  forgetNearby?: (note: { project: string; text: string; title: string | null }) => Promise<ForgetNearby>;
}
export interface GoalCommandOptions {
  /** Defaults to amem's own names. */
  names?: CommandNames;
  project?: string;
  store?: MemoryStore;
  link?: (goal: string, task: string) => Promise<string>;
  /** Optional host proposal hook; the goal state is saved before it runs. It never grants mutation authority. */
  onDone?: (goal: GoalView, store: MemoryStore) => Promise<GoalPromotionReport>;
  open: () => MemoryStore;
  clean: (title: string, milestones: string[], project: string) => boolean;
}

/**
 * #258: the memory commands, straight on the machine's store (no host needed; agent-hub exposes the same as `ahub memory`). Callers provide read visibility, retained-history intent and write policy;
 * ordinary CLI calls carry scoped attribution while library calls keep their existing defaults.
 */
/** The usage line of the memory commands under `name` (`amem` by default; agent-hub passes `ahub memory`). */
export const memoryUsage = (name: string = AMEM_NAMES.memory): string => `usage: ${name} [list] [--tier short|long] [--kind <kind>] [--peer <p>] [--machine <id>] [--since <iso>] [--limit N] | search <words> [--history] [--as-of <UTC>] | show <id> [--history] [--as-of <UTC>] | graph <id|node> [--hops 1|2] [--history] [--as-of <UTC>] | promote|demote|forget <id> | supersede <old> <new> | rebuild | sync [--remote <url>] | machine [--label <name>] | import claude-mem [--db <path>] [--limit N] [--restart] [--capture-days N] | dedupe [--apply] | suggestions | confirm|reject <suggestion id>  [--json]`;
export const MEMORY_USAGE = memoryUsage();
/** The usage line of the goal commands under `name` (`amem goal` by default; agent-hub passes `ahub goal`). */
export const goalUsage = (name: string = AMEM_NAMES.goal): string => `usage: ${name} [list] [--all] | show <id> | new <title> [--milestone <text>]... [--depends <id>]... [--shared] | link <id> <task id> | state <id> open|active|blocked|done|dropped | done <id> | take <id> [--force]  [--json]`;
export const GOAL_USAGE = goalUsage();

const fail = (message: string): never => { throw new Error(message); };

/** A person-facing aggregate receipt; import results and their JSON representation stay untouched. */
export function claudeMemImportText(notes: ImportResult, work: WorkStateImportResult, capture?: CaptureImportResult,
  options: { captureDays?: number; restart?: boolean } = {}, s: Style = PLAIN, render?: { columns?: number; next?: string }): string {
  const more = notes.more || work.more || capture?.more === true;
  const row = (name: string, result: { read: number; added: number; more: boolean }, skipped: number, spooled?: number) =>
    `${label(s, result.more || (spooled ?? 0) > 0 ? "attention" : "ok")} ${name}: ${facts({ read: String(result.read), added: String(result.added), skipped: String(skipped), spooled: spooled === undefined ? "n/a" : String(spooled) })}${result.more ? "; more remain" : ""}`;
  const noteSkipped = notes.read - notes.added, workSkipped = work.read - work.added;
  const otherNotes = Math.max(0, noteSkipped - notes.skipped.model - notes.skipped.pii - notes.skipped.secret);
  const duplicateWork = Math.max(0, workSkipped - work.skipped.invalid - work.skipped.policy);
  if (render) {
    const out = new Report(render.columns ?? 80, s.ascii, { sanitize: singleLine, keepTokensWhole: true });
    out.header("amem", "Import claude-mem"); out.section("Receipts");
    out.bullet(more || capture?.spooled ? "warn" : "ok", more ? "More rows remain to import." : capture?.spooled ? "Import completed; capture rows are spooled." : "Import completed.");
    out.kv([["Notes", `read ${notes.read}, added ${notes.added}, skipped ${noteSkipped}${notes.more ? "; more remain" : ""}`], ["Note skips", `model ${notes.skipped.model}, personal data ${notes.skipped.pii}, secret ${notes.skipped.secret}, other ${otherNotes}`], ["Work lists", `read ${work.read}, added ${work.added}, skipped ${workSkipped}${work.more ? "; more remain" : ""}`], ["Work skips", `invalid ${work.skipped.invalid}, policy ${work.skipped.policy}, already imported ${duplicateWork}`], ["Capture", capture ? `read ${capture.read}, added ${capture.added}, skipped ${capture.skipped}, spooled ${capture.spooled}${capture.more ? "; more remain" : ""}` : "not requested"]]);
    if (capture?.skipped) out.note(`Capture skipped ${capture.skipped} rows (empty, invalid, policy or already imported; no breakdown reported).`);
    if (capture && options.captureDays !== undefined) out.note(`Capture window: last ${options.captureDays} days. Widening --capture-days later requires --restart.`);
    if (options.restart) out.note("Selected cursors replayed from the start; existing receipts prevent duplicates.");
    if (more && render.next) out.next(render.next);
    else if (more) out.bullet("warn", "Some rows remain; inspect --json and rerun without --restart.");
    else if (capture?.spooled) out.note("The next capture write replays rows spooled while the store was busy.");
    return out.render(s.color).join("\n");
  }
  const lines = [`amem import claude-mem: ${more ? s.attention("run again") : s.ok("complete")}`,
    row("notes", notes, noteSkipped),
    `  skipped reasons: ${facts({ model: notes.skipped.model, PII: notes.skipped.pii, secret: notes.skipped.secret, "empty/malformed/already imported": otherNotes }) || "none"}`,
    row("work lists", work, workSkipped),
    `  skipped reasons: ${facts({ invalid: work.skipped.invalid, policy: work.skipped.policy, "already imported": duplicateWork }) || "none"}`];
  if (capture) {
    lines.push(row("capture", capture, capture.skipped, capture.spooled));
    if (capture.skipped) lines.push(`  skipped reasons: combined ${capture.skipped} (empty/invalid, policy or already imported; no breakdown reported)`);
  } else lines.push(`${label(s, "skipped")} capture: not requested (use --capture-days N for recent capture)`);
  lines.push(more ? options.restart
    ? "Next action: run the same import command again without --restart, keeping all other arguments, until all receipts are complete."
    : "Next action: run the same import command again until all receipts are complete."
    : capture?.spooled ? `Next action: ${capture.spooled} capture ${capture.spooled === 1 ? "row was" : "rows were"} spooled while busy; the next capture write (hook event or import adding capture rows) replays them.`
      : "Next action: none; all requested import receipts are complete.");
  if (capture && options.captureDays !== undefined) lines.push(`Capture window: last ${options.captureDays} days. Widening --capture-days later requires --restart.`);
  if (options.restart) lines.push("Restart: selected cursors replayed from the start; existing import receipts prevent duplicates.");
  return lines.join("\n");
}

const one = (v: View) => `${v.id.slice(0, 8)}  ${v.at.slice(0, 16).replace("T", " ")}  ${v.tier.padEnd(5)} ${v.kind.padEnd(8)} ${v.peer.padEnd(8)} ${v.scope === "shared" ? "shared " : ""}${`${v.title ? `${v.title}: ` : ""}${v.text}`.replace(/\s+/g, " ").slice(0, 100)}${v.supersededBy ? `  (superseded by ${v.supersededBy.slice(0, 8)})` : ""}`;

function detail(v: View): string[] {
  return [`${v.id}  ${v.kind}, ${v.tier}-term${v.expiresAt ? ` until ${v.expiresAt}` : ""}, ${v.scope}`, `by ${v.peer} on machine ${v.machine}, ${v.at}, project ${v.project}${v.task ? `, task ${v.task}` : ""}`,
    ...(cliAttribution() ? [`actor: ${noteDisplayActor(v.peer)}, peer: ${v.peer}`] : []), ...(v.promotedFrom ? [`promoted from ${v.promotedFrom}`] : []), ...(v.supersededBy ? [`superseded by ${v.supersededBy}`] : []), ...(v.about.length ? [`about: ${v.about.join(", ")}`] : []), "", ...(v.title ? [v.title] : []), v.text];
}

export async function rawMemoryCommand(args: string[], cwd: string, opts: MemoryCommandOptions): Promise<string> {
  // CLI-only presentation options do not extend the exported host API.
  const internal = (opts as MemoryCommandOptions & { [CLI_MEMORY_RENDER]?: { render: HumanMemoryRender; renderLegacy?: (legacy: string, formatted: string) => string } })[CLI_MEMORY_RENDER];
  const json = args.includes("--json");
  const rest = args.filter((a) => a !== "--json");
  const flag = (name: string) => { const i = rest.indexOf(name); if (i < 0) return undefined; const v = rest[i + 1] ?? fail(`${name} needs a value`); rest.splice(i, 2); return v; };
  const sub = rest[0] && !rest[0].startsWith("--") ? rest.shift()! : "list";
  const names = opts.names ?? AMEM_NAMES, usage = memoryUsage(names.memory);
  if (args.some(arg => arg === "--history" || arg === "--as-of" || arg.startsWith("--history=") || arg.startsWith("--as-of=")) && opts.person !== true) fail("historical recall requires authenticated person intent from the host");
  if (opts.rankedSearch && opts.person !== true) fail("ranked CLI search requires person intent");
  if (opts.explainSearch && (opts.person !== true || opts.rankedSearch !== true)) fail("score explanation requires ranked search and person intent");
  if (opts.explainSearch && sub !== "search") fail("score explanation applies only to search");
  if (args.includes("--explain") && (opts.person !== true || opts.rankedSearch !== true || opts.explainSearch !== true)) fail("score explanation requires ranked search and person intent");
  for (let index = rest.indexOf("--explain"); index >= 0; index = rest.indexOf("--explain")) rest.splice(index, 1);
  const store = opts.store ?? opts.open();
  const actor = cliAttribution()?.actor ?? "user";
  const visibleTarget = (view: View | undefined, id: string): View => {
    if (cliAttribution()?.actor === "agent" && (!view || !opts.readable([view]).some(row => row.id === view.id))) fail("Memory operation unavailable or refused; no partial result is shown.");
    return need(view, id);
  };
  const project = opts.project ?? memoryProjectKey(cwd);
  const need = (v: View | undefined, id: string) => v ?? fail(`no memory entry ${id} (${names.memory} list shows the ids)`);
  // #15 D4: this command is bound to one project. Crossing projects is the person's `amem search --all-projects`; here the flags would otherwise read as query words.
  for (const crossing of ["--all-projects", "--include-archived"]) if (rest.includes(crossing)) fail(`${crossing} crosses projects: run amem search --all-projects; ${names.memory} reads this project only`);
  // #15 T4: repo scope is the person's `amem promote --to repo`, which screens, previews the committed line and checks the repository's visibility. Here the flag would otherwise be ignored and the note promoted privately.
  for (const repoOnly of ["--to", "--confirm", "--confirm-public"]) if (rest.includes(repoOnly)) fail(`${repoOnly} belongs to the person's amem promote <id> --to repo; ${names.memory} never writes a repository file`);
  const staleInfo = (view: View): { stale: boolean; reason?: RecallStalenessReason } => {
    try {
      const probe = opts.stale as (typeof opts.stale & { reason?: (view: View) => RecallStalenessReason | undefined });
      if (probe?.reason) { const reason = probe.reason(view); return reason ? { stale: true, reason } : { stale: false }; }
      return { stale: probe?.(view) === true };
    } catch { return { stale: false }; }
  };
  const staleMarker = (view: View): string => {
    const info = staleInfo(view);
    return !info.stale ? "" : info.reason === "missing_in_checkout" ? "(stale? missing) " : info.reason === "mtime_newer_than_note" ? "(stale? mtime) " : "(stale?) ";
  };
  const staleDetail = (view: View): string[] => { const marker = staleMarker(view).trimEnd(); return marker ? [marker] : []; };
  const ready = (rows: readonly View[]) => { try { opts.outputReady?.(rows); } catch { /* optional output metadata cannot fail recall */ } };
  const rendered = (legacy: string, formatted: string) => internal?.renderLegacy ? internal.renderLegacy(legacy, formatted) : formatted;
  const decorated = (view: View) => { const info = staleInfo(view); return { ...withTopic(view), ...(info.stale ? { stale: true, ...(info.reason ? { staleReason: info.reason } : {}) } : {}) }; };
  if (!["list", "search", "show", "graph"].includes(sub) && (rest.includes("--history") || rest.includes("--as-of"))) fail("history/as-of apply only to memory reads");
  try {
    switch (sub) {
      case "list": case "search": {
        const tier = flag("--tier"), kind = flag("--kind"), peer = flag("--peer"), machine = flag("--machine"), since = flag("--since"), limit = flag("--limit"), asOf = flag("--as-of");
        const history = rest.includes("--history"); if (history) rest.splice(rest.indexOf("--history"), 1);
        const ungrouped = rest.includes("--ungrouped"); if (ungrouped) rest.splice(rest.indexOf("--ungrouped"), 1);
        if (since !== undefined && Number.isNaN(Date.parse(since))) fail(`--since needs a date or time (ISO 8601), not ${since}`);
        if (tier && tier !== "short" && tier !== "long") fail("--tier takes short or long");
        if (kind && !KINDS.includes(kind as Kind)) fail(`--kind takes ${KINDS.join(", ")}`);
        if (limit && !(Number(limit) > 0)) fail("--limit takes a positive number");
        const q = sub === "search" ? rest.join(" ") : undefined;
        const ranked = opts.rankedSearch && q?.trim() && !history && asOf === undefined;
        if (opts.explainSearch && (!ranked || !q?.trim())) fail("--explain requires a non-empty current-project ranked search without --history or --as-of");
        const state = recallRows(store, project, { person: opts.person, history, asOf, query: ranked ? undefined : q, limit: Number.MAX_SAFE_INTEGER });
        // Retained history has its own snapshot; the current index cannot rank it. Empty queries keep list semantics.
        // ponytail: fetch up to the current curated-view count before display caps, so metadata/readable exclusions consume no slots.
        // Upgrade to paged ranked views if this full-pool person read reaches the R3 ceiling.
        const rankedResult = ranked ? store.withDeferredPromotions(() => store.search(q!, { project, includeCapture: false, groupTasks: false, limit: Math.max(1, state.views.length), ...(opts.explainSearch ? { explain: true } : {}) })) : undefined;
        const scoreDetails = opts.explainSearch ? new Map(rankedResult?.hits.flatMap(hit => hit.view && hit.scoreDetails ? [[hit.view.id, hit.scoreDetails] as const] : []) ?? []) : undefined;
        const candidates = rankedResult ? rankedResult.hits.flatMap(hit => hit.view ? [hit.view] : []) : state.views;
        const all = candidates.filter(view => (!tier || view.tier === tier) && (!kind || view.kind === kind) && (!peer || view.peer === peer) && (!machine || view.machine === machine) && (!since || Date.parse(view.at) >= Date.parse(since)));
        // #423: a search folds same-task notes into its best hit after every filter, so a folded note never hides behind one
        // the reader cannot see. `--ungrouped` (or `amem show <id>`) reaches the folded notes; history keeps every row.
        const group = sub === "search" && !!q?.trim() && !ungrouped && !history && asOf === undefined;
        const readable = opts.readable(all), groupedRows = group ? groupByTask(readable, view => view) : readable.map(item => ({ item, folded: 0 }));
        const shownGroups = groupedRows.slice(0, limit ? Number(limit) : 50), rows = shownGroups.map(entry => entry.item);
        const folded = new Map(shownGroups.flatMap(entry => entry.folded ? [[entry.item.id, entry.folded] as const] : []));
        const foldNote = (view: View) => folded.has(view.id) ? `  (+${folded.get(view.id)} same task)` : "";
        ready(rows);
        if (history || asOf !== undefined) {
          const emitted = recallForViews(state, rows), publicIds = new Set(rows.map(view => view.id)), allForgotten = q?.trim() ? [] : state.forgotten;
          const forgotten = allForgotten.slice(0, Math.max(0, (limit ? Math.floor(Number(limit)) : 50) - rows.length));
          const result = { at: state.at, entries: rows.map(decorated), forgotten, relations: state.relations.filter(edge => publicIds.has(edge.from) && publicIds.has(edge.to)), incomplete: emitted.incomplete || readable.length > rows.length || forgotten.length < allForgotten.length, notices: emitted.notices };
          const legacy = [`retained memory as of ${state.at}`, ...result.notices, ...rows.map(view => `${staleMarker(view)}${one(view)}${view.expiresAt && Date.parse(view.expiresAt) <= Date.parse(state.at) ? ` (expired at ${view.expiresAt})` : ""}`), ...forgotten.map(row => `forgotten ${row.id} at ${row.at} (no retained text shown)`), ...(result.incomplete ? ["(retained state is incomplete)"] : [])].join("\n");
          if (!json && internal?.render) return rendered(legacy, [memoryTableText([...rows.map(view => { const marker = staleMarker(view); return { id: view.id, kind: view.kind, tier: view.tier, peer: view.peer, scope: view.scope, at: view.at, text: `${view.title ? `${view.title}: ` : ""}${view.text}`, flags: [...(view.expiresAt && Date.parse(view.expiresAt) <= Date.parse(state.at) ? ["(expired)"] : []), ...(marker ? [marker.trim()] : []), ...(view.supersededBy ? [`superseded by ${view.supersededBy.slice(0, 8)}`] : [])] }; }), ...forgotten.map(row => ({ id: row.id, kind: "forgotten", at: row.at, text: "No retained text" }))], "Retained memory", internal?.render, `retained memory as of ${relativeTime(state.at, internal?.render.now ?? Date.now())}.`), ...result.notices.map(singleLine), ...(result.incomplete ? ["Retained state is incomplete."] : [])].join("\n"));
          return json ? JSON.stringify(result, null, 2) : legacy;
        }
        if (json) return JSON.stringify(rows.map(view => ({ ...withTopic(view), ...(folded.has(view.id) ? { folded: folded.get(view.id) } : {}), ...(opts.explainSearch && scoreDetails?.has(view.id) ? { scoreDetails: scoreDetails.get(view.id) } : {}) })), null, 2);
        const counted = opts.readable(store.withDeferredPromotions(() => store.list({ project, limit: Number.MAX_SAFE_INTEGER, includeSuperseded: true })));
        const withheld = all.length - readable.length;
        const legacy = [`memory for ${project} on machine ${store.machine.label}: ${counted.filter(view => view.tier === "long").length} long-term, ${counted.filter(view => view.tier === "short").length} short-term`, ...(rows.length ? opts.explainSearch
          ? rows.flatMap(view => [`${staleMarker(view)}${one(view)}${foldNote(view)}`, ...(scoreDetails?.has(view.id) ? [`score: ${JSON.stringify(scoreDetails.get(view.id))}`] : [])])
          : rows.map(view => `${staleMarker(view)}${one(view)}${foldNote(view)}`) : ["(nothing)"]),
          ...(withheld ? [`(${withheld} withheld: they match a PII pattern; the dashboard shows them)`] : [])].join("\n");
        if (internal?.render) {
          const table = memoryTableText(rows.map(view => { const marker = staleMarker(view); return { id: view.id, kind: view.kind, tier: view.tier, peer: view.peer, scope: view.scope, at: view.at, text: `${view.title ? `${view.title}: ` : ""}${view.text}`, flags: [...(marker ? [marker.trim()] : []), ...(folded.has(view.id) ? [`+${folded.get(view.id)} same task`] : []), ...(view.supersededBy ? [`superseded by ${view.supersededBy.slice(0, 8)}`] : [])] }; }), sub === "search" ? "Search" : "Memory", internal?.render, `Project ${project}; machine ${store.machine.label}; ${counted.filter(view => view.tier === "long").length} long-term, ${counted.filter(view => view.tier === "short").length} short-term.`);
          const scores = opts.explainSearch ? memoryScoresText(rows.flatMap(view => scoreDetails?.has(view.id) ? [{ id: view.id, details: scoreDetails.get(view.id)! as unknown as Record<string, unknown> }] : []), internal?.render) : "";
          return rendered(legacy, [table, scores, ...(withheld ? [`${withheld} entries withheld by policy; review them in the dashboard.`] : [])].filter(Boolean).join("\n\n"));
        }
        return legacy;
      }
      case "show": {
        const asOf = flag("--as-of"), history = rest.includes("--history"); if (history) rest.splice(rest.indexOf("--history"), 1);
        const id = rest[0] ?? fail(`usage: ${names.memory} show <id>`), shown = recallShow(store, project, id, { person: opts.person, history, asOf });
        if (!shown.ids.length) return cliAttribution()?.actor === "agent" ? fail("Memory operation unavailable or refused; no partial result is shown.") : fail(`no memory entry ${id} (${names.memory} list shows the ids)`);
        if (cliAttribution()?.actor === "agent" && (!shown.entry || !opts.readable([shown.entry]).some(view => view.id === shown.entry!.id))) fail("Memory operation unavailable or refused; no partial result is shown.");
        if (shown.state) {
          const rows = opts.readable(shown.state.views), ids = new Set(rows.map(view => view.id)); ready(rows);
          const state = { ...recallForViews(shown.state, rows), views: rows.map(decorated), relations: shown.state.relations.filter(edge => ids.has(edge.from) && ids.has(edge.to)) };
          const legacy = [`retained memory as of ${state.at}`, ...state.notices, ...rows.flatMap(view => [...staleDetail(view), ...detail(view)]), ...state.forgotten.map(row => `forgotten ${row.id} at ${row.at} (no retained text shown)`), ...(state.incomplete ? ["(retained state is incomplete)"] : [])].join("\n");
          if (!json && internal?.render) return rendered(legacy, [...state.notices.map(singleLine), ...rows.map(view => memoryDetailText(view, { ...internal?.render, ...(cliAttribution() ? { actor: noteDisplayActor(view.peer) } : {}) })), ...state.forgotten.map(row => `Forgotten ${singleLine(row.id)}; no retained text.`), ...(state.incomplete ? ["Retained state is incomplete."] : [])].join("\n"));
          return json ? JSON.stringify(state, null, 2) : legacy;
        }
        const view = need(shown.entry, id); if (!opts.readable([view]).length) fail(`${view.id.slice(0, 8)} is withheld: it matches a PII pattern (the dashboard shows it)`);
        ready([view]); return json ? JSON.stringify(withTopic(view), null, 2) : internal?.render ? rendered([...staleDetail(view), ...detail(view)].join("\n"), [ ...staleDetail(view), memoryDetailText(view, { ...internal?.render, ...(cliAttribution() ? { actor: noteDisplayActor(view.peer) } : {}) }) ].join("\n")) : [...staleDetail(view), ...detail(view)].join("\n");
      }
      case "graph": {
        const hops = Number(flag("--hops") ?? 1);
        if (hops !== 1 && hops !== 2) fail("--hops takes 1 or 2");
        const asOf = flag("--as-of"), history = rest.includes("--history"); if (history) rest.splice(rest.indexOf("--history"), 1);
        const start = rest[0] ?? fail(`usage: ${names.memory} graph <id|node>`);
        const g = recallGraph(store, project, start, hops, { person: opts.person, history, asOf }, opts.screenGraph ? rows => opts.readable(rows) : undefined);
        if ((!start.includes(":") || start.startsWith("mem:")) && !g.nodes.length) fail(`no memory entry ${start} (${names.memory} list shows the ids)`);
        const node = !start.includes(":") || start.startsWith("mem:") ? g.nodes[0]!.id : start;
        return json ? JSON.stringify(g, null, 2) : [`${g.nodes.length} nodes, ${g.edges.length} edges around ${node}`, ...g.edges.map((e) => `${e.from} -${e.rel}-> ${e.to}`)].join("\n");
      }
      case "promote": { const v = visibleTarget(store.get(rest[0] ?? fail(usage), project), rest[0]!); if (v.supersededBy) fail(`${v.id.slice(0, 8)} is replaced by ${v.supersededBy.slice(0, 8)}: promote that one instead`); const id = store.promote(v.id, actor, project) ?? fail(v.project !== project ? `${v.id.slice(0, 8)} is another project's note: promote it from that project` : `${v.id.slice(0, 8)} stays short-term: it holds a secret, matches a PII pattern or is about a private path`); return id === v.id ? `${v.id.slice(0, 8)} is already long-term` : `promoted to long-term as ${id.slice(0, 8)}`; }
      case "demote": { const v = visibleTarget(store.get(rest[0] ?? fail(usage), project), rest[0]!); if (v.tier !== "long") return `${v.id.slice(0, 8)} is already short-term`; store.demote(v.id, actor, project); return `demoted ${v.id.slice(0, 8)}: it expires ${store.get(v.id, project)?.expiresAt ?? "with its short-term lifetime"}`; }
      case "forget": { const target = visibleTarget(store.get(rest[0] ?? fail(usage), project), rest[0]!);
        if (cliAttribution()?.actor === "agent") for (const member of store.forgetTargets(target.id, project)) visibleTarget(member, member.id);
        const v = need(store.forget(target.id, actor, project), rest[0]!);
        const remote = v.local ? "" : "; it stays in the sync remote's git history until a person rewrites it (docs/purge.md)";
        const nearby = opts.forgetNearby ? await opts.forgetNearby({ project: target.project, text: target.text, title: target.title ?? null }).catch(() => undefined) : undefined;
        // Hosts that do not opt in keep the existing single-line receipt (with or without --json).
        if (json && opts.forgetNearby) return JSON.stringify({ forgot: v.id, local: !!v.local, ...(nearby ? { nearby } : {}) }, null, 2);
        return [`forgot ${v.id.slice(0, 8)}${remote}`, ...(nearby ? forgetNearbyText(nearby) : [])].join("\n"); }
      case "supersede": {
        if (rest.length !== 2) fail(`usage: ${names.memory} supersede <old> <new>`);
        if (cliAttribution()?.actor === "agent") for (const id of rest) visibleTarget(store.get(id, project), id);
        return store.supersede(rest[0]!, rest[1]!, actor, project) ? `${rest[0]} is superseded by ${rest[1]}` : fail(`both ids must name different entries, and the newer one must reach as far: shared for a shared entry, long-term for a long-term one (${names.memory} promote it first)`);
      }
      case "sync": {
        const remote = flag("--remote");
        if (rest.length) fail(`usage: ${names.memory} sync [--remote <private git url>]`);
        const r = await syncMemory(store, { ...opts.sync, ...(remote ? { remote } : {}) });
        if (json) return JSON.stringify(r, null, 2);
        if (r.skipped && !r.entries && !r.pushed) return r.skipped === "busy" ? "sync skipped: another sync or memory write holds a lock" : "sync skipped: this home synced recently";
        const placement = r.placementPublication, placementText = placement ? `; placement ${placement.outcome}, ${placement.exported} exported, ${placement.withheld} withheld this attempt` : "";
        // #450: one line per activated realm (`user` or a key hash; never a project name).
        const realmLines = r.placementRealms?.length ? `\n${r.placementRealms.map(item => `realm ${item.realm === "user" ? "user" : item.realm.slice(0, 16)}: ${item.outcome}${item.publication ? ` (publication ${item.publication})` : ""}`).join("\n")}` : "";
        // #578 Q2: one counts-only line when this sync ran a placement checkpoint.
        const checkpointLine = r.checkpoint ? `\nplacement checkpoint: window ${r.checkpoint.window}, objects ${r.checkpoint.objectsBefore} -> ${r.checkpoint.objectsAfter}` : "";
        if (!r.ok) {
          const bound = placement?.bound;
          if (internal && cliAttribution()?.actor === "agent" && bound && (r.failure?.cause === "bound" || r.failure?.cause === "checkpoint-refused")) throw new PlacementSyncBoundError(bound);
          fail(`${names.memory} sync: ${r.error}${checkpointLine}${realmLines}`);
        }
        // #590 (task 429): the CLI renders the success report; hosts keep the legacy line below byte for byte.
        const cliSync = (legacy: string) => r.skipped === "busy" ? `sync skipped after partial progress (another sync or memory write holds a lock)\n${legacy}` : internal ? rendered(legacy, syncReportText(r, internal.render.style ?? PLAIN, { columns: internal.render.columns ?? 80 })) : legacy;
        if (r.pruneApplication) {
          const a = r.pruneApplication;
          return cliSync(`synced${r.pushed ? " and pushed" : ""}: ${r.entries} long-term entries transported; ${a.proofComplete} prune proofs complete, ${a.projectionActive ?? "pending"} foreign projections active, ${a.nativeApplied ?? "pending"} native prunes applied, ${a.held} held${placementText}${r.warning ? `\nnote: ${r.warning}` : ""}${realmLines}`);
        }
        return cliSync(`synced${r.pushed ? " and pushed" : ""}: ${r.entries} long-term entries visible here${placementText}${r.warning ? `\nnote: ${r.warning}` : ""}${checkpointLine}${realmLines}`);
      }
      case "dedupe": {
        const apply = rest.includes("--apply");
        if (rest.some(arg => arg !== "--apply")) fail(`usage: ${names.memory} dedupe [--apply] [--json]`);
        if (cliAttribution()?.actor === "agent") {
          const preview = store.dedupe(project, false);
          for (const group of preview.groups) { for (const view of group.members) visibleTarget(view, view.id); visibleTarget(store.get(group.target, project), group.target); }
        }
        const result = store.dedupe(project, apply);
        if (json) return JSON.stringify(result, null, 2);
        return [result.groups.length ? `${result.groups.length} duplicate import group(s)${apply ? `; appended ${result.applied} supersede operation(s)` : "; use --apply to reconcile"}` : "no duplicate import groups to reconcile",
          ...result.groups.map(g => `${g.members.map(v => v.id.slice(0, 8)).join(", ")} -> ${g.target.slice(0, 8)}: ${g.members[0]!.text}`)].join("\n");
      }
      case "import": {
        const db = flag("--db"), limit = flag("--limit");
        const restart = rest.includes("--restart");
        if (restart) rest.splice(rest.indexOf("--restart"), 1);
        if (rest[0] !== "claude-mem" || rest.length !== 1) fail(`usage: ${names.memory} import claude-mem [--db <path>] [--limit N] [--restart] [--capture-days N]`);
        if (limit && !(Number(limit) > 0)) fail("--limit takes a positive number");
        const isPii = opts.importPolicy();
        const key = opts.project ?? memoryProjectKey(cwd);
        const nodes = (text: string) => extractNodes(text, { cwd, project: key, repo: key.startsWith("github.com/") ? key.slice("github.com/".length) : key, checkExists: false });
        const r = importClaudeMem(store, { project: key, chain: projectChain(cwd), nodes, restart, isPii, ...(db ? { db } : {}), ...(limit ? { limit: Number(limit) } : {}) });
        if (json) return JSON.stringify(r, null, 2);
        return `imported ${r.added} of ${r.read} hub notes from claude-mem as long-term entries (skipped: ${r.skipped.model} model answers, ${r.skipped.pii} PII, ${r.skipped.secret} secret-looking; other candidates were empty, malformed or already imported)${r.more ? "\nmore remain: run it again" : ""}`;
      }
      case "suggestions": {
        const pending = store.suggestions(project).filter((x) => x.status === "suggested");
        if (json) return JSON.stringify(pending, null, 2);
        return pending.length ? pending.map((x) => `${x.id.slice(0, 8)}  ${x.from.slice(0, 8)} ${x.rel} ${x.to.slice(0, 8)}  (suggested by a model ${x.at}; not evidence until confirmed)`).join("\n") : "no edge suggestions waiting";
      }
      case "confirm": case "reject": {
        if (cliAttribution()?.actor === "agent") {
          const matches = store.suggestions(project).filter(row => row.id === rest[0] || row.id.startsWith(rest[0] ?? ""));
          if (matches.length !== 1) fail("Memory operation unavailable or refused; no partial result is shown.");
          for (const id of [matches[0]!.from, matches[0]!.to]) visibleTarget(store.get(id, project), id);
        }
        const x = store.judge(rest[0] ?? fail(`usage: ${names.memory} ${sub} <suggestion id>`), sub, actor, project) ?? fail(`no suggestion ${rest[0]} (${names.memory} suggestions lists them)`);
        return `${sub === "confirm" ? "confirmed" : "rejected"}: ${x.from.slice(0, 8)} ${x.rel} ${x.to.slice(0, 8)}`;
      }
      case "machine": {
        const label = flag("--label");
        const m = label ? setMachineLabel(store.profile.sharded ? store.profile.home : store.dir, label) : store.machine;
        return json ? JSON.stringify(m) : `this machine: ${m.id} (${m.label})`;
      }
      case "rebuild": { store.rebuild(); const c = store.counts(); return `rebuilt the index from ${c.segments} segment${c.segments === 1 ? "" : "s"}: ${c.long} long-term, ${c.short} short-term entries`; }
      default: return fail(usage);
    }
  } finally {
    try { opts.onBridgeStatus?.(store.bridgeStatus()); }
    finally { if (!opts.store) store.close(); }
  }
}

const goalOne = (g: GoalView, me: string, goal: string = AMEM_NAMES.goal) => `${g.id.slice(0, 8)}  ${g.state.padEnd(7)} ${g.title}${g.scope === "shared" ? "  [shared]" : ""}  ${leaseText(g, me, goal)}`;
function leaseText(g: GoalView, me: string, goal: string): string {
  const who = (m: string) => m === me ? "this machine" : `machine ${m.slice(0, 8)}`;
  if (g.lease.holder) return `held by ${who(g.lease.holder)} until ${g.lease.until}${g.lease.conflict.length ? `, CONFLICT with ${g.lease.conflict.map(who).join(", ")} (the earlier claim holds; a person settles it with ${goal} take --force)` : ""}`;
  return g.lease.expired ? `free (${who(g.lease.lastHolder!)}'s lease ended ${g.lease.until})` : "free";
}

/**
 * #258: the goal commands (agent-hub exposes the same as `ahub goal`), long-term tasks. Listing and showing are anyone's; new, link, state, done and take are a
 * person's. A peer links its own board task with hub_task_propose's `goal`.
 */
export async function rawGoalCommand(args: string[], cwd: string, opts: GoalCommandOptions): Promise<string> {
  const actor = cliAttribution()?.actor ?? "user";
  const json = args.includes("--json");
  const rest = args.filter((a) => a !== "--json");
  const take = (name: string) => { const out: string[] = []; for (let i = rest.indexOf(name); i >= 0; i = rest.indexOf(name)) { out.push(rest[i + 1] ?? fail(`${name} needs a value`)); rest.splice(i, 2); } return out; };
  const sub = rest[0] && !rest[0].startsWith("--") ? rest.shift()! : "list";
  const names = opts.names ?? AMEM_NAMES, usage = goalUsage(names.goal);
  const store = opts.store ?? opts.open();
  const project = opts.project ?? memoryProjectKey(cwd);
  const me = store.machine.id;
  // Only this project's long-term tasks and shared ones, like every other lookup an agent may run.
  const need = (id: string | undefined) => store.goalOf(id?.replace(/^goal:/, "") ?? fail(usage), project) ?? fail(`no long-term task ${id} for this project (${names.goal} list shows them)`);
  const clean = (title: string, milestones: string[], of = project) => opts.clean(title, milestones, of);
  try {
    switch (sub) {
      case "list": {
        const all = rest.includes("--all");
        const listed = store.goals(project).filter((g) => all || (g.state !== "done" && g.state !== "dropped"));
        const goals = listed.filter((g) => clean(g.title, g.milestones, g.project)), withheld = listed.length - goals.length;
        if (json) return JSON.stringify(goals, null, 2);
        return [...(goals.length ? goals.map((g) => goalOne(g, me, names.goal)) : [`no ${all ? "" : "open "}long-term tasks for ${project} (${names.goal} new <title>)`]),
          ...(withheld ? [`(${withheld} withheld: they match a PII pattern or a private path)`] : [])].join("\n");
      }
      case "show": {
        const g = need(rest[0]);
        if (!clean(g.title, g.milestones, g.project)) fail(`${g.id.slice(0, 8)} is withheld: it matches a PII pattern or a private path`);
        if (json) return JSON.stringify(g, null, 2);
        return [goalOne(g, me, names.goal), `${g.id}, project ${g.project}, created ${g.at} on machine ${g.machine.slice(0, 8)}`,
          ...g.milestones.map((m) => `milestone: ${m}`), ...g.dependsOn.map((d) => `depends on ${d.slice(0, 8)}`),
          ...(g.links.length ? g.links.map((l) => `board task ${l.task} (linked ${l.at} on machine ${l.machine.slice(0, 8)})`) : ["no board tasks linked yet"])].join("\n");
      }
      case "new": {
        const milestones = take("--milestone"), depends = take("--depends").map((d) => need(d).id);
        const shared = rest.includes("--shared");
        const title = rest.filter((a) => a !== "--shared").join(" ").trim() || fail(usage);
        if (!clean(title, milestones)) fail("a long-term task syncs to every machine: this one holds a secret, a PII pattern or a private path and is not saved");
        const id = store.goal({ project, scope: shared ? "shared" : "project", title, milestones, dependsOn: depends, actor });
        return `long-term task ${id.slice(0, 8)} created: ${title}`;
      }
      case "link": {
        const g = need(rest[0]);
        const task = rest[1] ?? fail(`usage: ${names.goal} link <id> <task id>`);
        if (!/^\d+$/.test(task)) fail("the task is a board task id of this project");
        return await (opts.link ?? fail("linking a goal to a task needs a host that has a task board; amem alone has none"))(g.id, task);
      }
      case "state": case "done": {
        const g = need(rest[0]);
        const state = (sub === "done" ? "done" : rest[1]) as GoalState;
        if (!GOAL_STATES.includes(state)) fail(`the state is one of ${GOAL_STATES.join(", ")}`);
        store.goalState(g.id, state, actor);
        if (state === "done" && opts.onDone) {
          const current = store.goalOf(g.id, project);
          if (!current || current.id !== g.id || current.state !== "done") return fail("goal state changed before promotion offering");
          const promotion = await opts.onDone(current, store);
          if (json) return JSON.stringify({ goalId: current.id, state: current.state, promotion }, null, 2);
          return `long-term task ${current.id.slice(0, 8)} is done\npromotion candidates: ${promotion.offered} offered, ${promotion.alreadyOffered} already offered, ${promotion.withheld} withheld${promotion.truncated ? "; more linked notes remain (truncated)" : ""}`;
        }
        return `long-term task ${g.id.slice(0, 8)} is ${state}`;
      }
      case "take": {
        const g = need(rest[0]);
        const r = store.take(g.id, actor, { force: rest.includes("--force") });
        if (!r.ok) fail(`held by machine ${r.holder.slice(0, 8)} until ${r.until}; wait for it to expire or take it over with --force`);
        return `this machine holds long-term task ${g.id.slice(0, 8)} until ${r.until}${rest.includes("--force") ? " (earlier claims are void)" : ""}`;
      }
      default: return fail(usage);
    }
  } finally { if (!opts.store) store.close(); }
}
