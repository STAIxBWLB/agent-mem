/**
 * Console plugin for acon (STAIxBWLB/agent-console contract api 1; UX per STAIxBWLB/vault-mem#48), agent-mem#158.
 * Reads go through the screened MCP read handlers in process, so the console sees what an MCP client of that project sees.
 * Review writes run the same library calls as `amem review accept|reject` and `review walk`'s edit, stamped as the person.
 */
import { createHash } from "node:crypto";
import { InboxCache } from "./inbox-cache.ts";
import { FRESH_SNAPSHOT_CURSOR_BASE, SnapshotCache } from "./snapshot-cache.ts";
import { snapshotRevision } from "./snapshot-revision.ts";
import { canonicalJSON, readSelector } from "../memory/generation.ts";
import { candidateText, candidateTargets as targetsOf, visibleCandidate as visible } from "./inbox.ts";
export { candidateText } from "./inbox.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createMemoryMcp } from "../mcp-memory.ts";
import { sessionStartBrief } from "../session-brief.ts";
import { RecapSourceChangedError, withBriefSnapshot } from "../memory/doctor.ts";
import { MCP_TOOLS } from "../mcp.ts";
import { CandidateStore, withPendingCandidates, type Candidate, type CandidateInput } from "../memory/candidates.ts";
import { pendingSummary } from "../memory/candidate-pending.ts";
import { candidateOverlapsBatch } from "../memory/candidate-overlaps.ts";
import { capacityReport } from "../memory/capacity.ts";
import { readCaptureConfigFile } from "../memory/capture.ts";
import { readToolRetentionFile, writeCaptureWindowsFile } from "../memory/capture-windows.ts";
import { withSettingsScope } from "../memory/settings-scope.ts";
import { decayDays, machineSettings, MemorySettingsError, settingRangeText, strictAuthoredFloorDays } from "../memory/settings-file.ts";
import { UI_PLAN_MS, UI_UNDO_MS } from "../memory/settings-ui-defaults.ts";
import { type CatalogScanOptions, catalogKeys, readCatalogFresh } from "../memory/catalog.ts";
import { strictSettings } from "../memory/wait-settings.ts";
import { configuredPolicy, configuredPolicyOptions } from "../memory/config.ts";
import { openCuratedForRead, openCuratedForReadExact, openCuratedForReadWithUserFallback, requireShard } from "../memory/curated-read.ts";
import { applyDecay, assertExactDecayForget, decayPreview, readDecayCounters } from "../memory/decay-review.ts";
import { DECAY_DAYS_ERROR, validDecayWindow } from "../memory/decay-input.ts";
import { planGc, runGc } from "../memory/gc.ts";
import { gcText } from "../memory/gc-text.ts";
import { memoryHome } from "../memory/home.ts";
import { appendLifecycle, assertProjectActive, projectState } from "../memory/lifecycle.ts";
import { hasFailLabel, noteAdd, parseFailTemplate } from "../memory/note-add.ts";
import type { StandalonePolicy } from "../memory/policy.ts";
import { applyPrune, planPrune } from "../memory/prune.ts";
import { PRUNE_CUTOFF_ERROR, validPruneCutoff } from "../memory/prune-input.ts";
import { pruneText } from "../memory/prune-text.ts";
import { aliasedKeys, AliasLogError, PlacementRealmRefusal, placementRealmGap, placementRealmView, readShardedSelection, resolveAlias, type PlacementRealmGap, type PlacementRealmView } from "../memory/shard.ts";
import { machineId, MemoryStore, openShardStore, type StoreOptions, type View } from "../memory/store.ts";

// The contract types this module uses, copied from agent-console src/contract.ts (api 1, additive only): src/ takes no
// package imports. test/ui-plugin.test.ts type-checks the plugin against the real contract and runs its conformance suite.
type Args = Record<string, unknown>;
interface Change { op: "create" | "modify" | "delete" | "log"; target: string; note?: string }
type ActionResult =
  | ({ ok: true; message?: string; undo?: { action: string } & Args } & Args)
  | { ok: false; error: string }
  | { ok: false; needsConfirm: true; preview: string[]; fingerprint: string; verb?: string; changes?: Change[]; warnings?: string[] };
interface Provider {
  assets: { js: string; css?: string };
  close(): Promise<void>;
  snapshot(input: { after: number; panel: string } & Args): Promise<Args>;
  action(input: { action: string; confirmed?: true; fingerprint?: string } & Args): Promise<ActionResult>;
}
type Preview = { verb: string; preview: string[]; changes: Change[]; warnings?: string[] };
type Found = { id: string; project: string; candidate: Candidate };

const asset = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");
const VERSION = (JSON.parse(asset("../../package.json")) as { version: string }).version;
/** agent-mem#143: actions from the console are the person's; the console is never an agent session's surface. */
const ACTOR = "person" as const;
const PLAN_MAX = 16;
const ACTIONS = ["accept", "reject", "edit_accept", "accept_undo", "reject_undo", "gc", "capacity_apply", "config_set", "project_forget", "decay_apply", "prune"];
const str = (v: unknown): string | undefined => typeof v === "string" && v.trim() ? v : undefined;
const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0]!;
const oneLine = (text: string, max = 160) => { const flat = text.replace(/\s+/g, " ").trim(); return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat; };

/** The text `review walk`'s edit opens for a memory or fail candidate. */
function editText(input: CandidateInput): string | null {
  if (input.kind === "fail") return `Approach: ${input.approach}\nSymptom: ${input.symptom}\nCause: ${input.cause}\nEvidence: ${input.evidenceRefs.join(", ")}\nRetry when: ${input.retryWhen}\n`;
  if (input.kind !== "memory") return null;
  return input.noteKind === "fail" && !hasFailLabel(input.text) ? `Approach: ${input.text}\nSymptom: \nCause: \nEvidence: \nRetry when: \n` : input.text;
}

/** Explicit note-write path for accept, edit and undo actions. Read-only previews use openCuratedForRead below. */
function openCurated(base: string, project: string, opts: StoreOptions, reconciled = true): MemoryStore {
  assertProjectActive(base, project);
  const aliases = reconciled ? aliasedKeys(base, project) : [];
  const withAliases: StoreOptions = aliases.length ? { ...opts, reconcile: { canonical: project, aliases } } : opts;
  if (existsSync(join(base, "shards.json"))) { readShardedSelection(base); return openShardStore({ ...withAliases, memoryDir: base, project }); }
  return new MemoryStore({ ...withAliases, memoryDir: base });
}

/** A refusal that names which part of the screen declined, never the text. */
function refusal(value: unknown, policy: StandalonePolicy): ActionResult {
  let personal = false;
  try { personal = policy.declinesPersonal(JSON.stringify(value)); } catch { /* unreadable: reported as unscreenable */ }
  return { ok: false, error: `Refused by the privacy screen: ${personal ? "personal data, a configured PII pattern or a deny path" : "a likely secret, or a value the screen cannot read"}. Nothing was written.` };
}

export const plugin = {
  manifest: {
    api: 1 as const, tool: "amem", version: VERSION, title: "Memory", icon: "memory", pollMs: 15_000,
    panels: [
      { id: "review", title: "Review", order: 1 },
      { id: "recap", title: "Recap", order: 2, maxAgeMs: 15_000 },
      { id: "find", title: "Search", order: 3 },
      { id: "timeline", title: "Timeline", order: 4 },
      { id: "work", title: "Work lists", order: 5 },
      { id: "goals", title: "Goals", order: 6 },
      { id: "capacity", title: "Capacity", order: 7, maxAgeMs: 15_000 },
      { id: "settings", title: "Settings", order: 8 },
    ],
    commands: [
      { id: "gc", title: "Evict expired capture rows", hint: "amem gc", action: "gc" },
      { id: "capacity-apply", title: "Apply the capture capacity proposal", hint: "amem capacity apply", action: "capacity_apply" },
    ],
    capabilities: { actions: ACTIONS, confirm: true, multiProject: true, inbox: true, search: true },
  },
  async open(ctx: { home: string; log(line: string): void }): Promise<Provider> {
    const base = memoryHome({ ...process.env, AGENTHUB_HOME: ctx.home });
    // The machine policy of this home. The console runs in no repository, so a repository's `.amem/config` narrowing does not apply here.
    const policy = () => configuredPolicy(base);
    const policyVersion = () => JSON.stringify(configuredPolicyOptions(base));
    const hasCandidates = () => existsSync(join(base, "candidates.db"));
    const withCandidates = <T>(project: string | undefined, run: (store: CandidateStore) => T): T => {
      const aliases = project ? aliasedKeys(base, project) : [];
      const store = new CandidateStore({ memoryDir: base, ...(project && aliases.length ? { reconcile: { canonical: project, aliases } } : {}) });
      try { return run(store); } finally { store.close(); }
    };

    const snapshots = new SnapshotCache(() => snapshotRevision(base));
    let catalog: { revision: string; list: string[]; until: number; sampledAt: number } | undefined;
    let catalogExpiry = Infinity;
    const expiryOf = (views: View[]) => views.reduce((until, view) => view.expiresAt === null ? until : Math.min(until, Date.parse(view.expiresAt)), Infinity);
    /** Projects with notes in an unsplit (shared-v1 or generation) home: that store is one file set for every project, with no shard per project. */
    function sharedStoreProjects(): string[] {
      if (existsSync(join(base, "shards.json")) || !["log", "local", "generations"].some(dir => existsSync(join(base, dir)))) return [];
      const store = new MemoryStore({ memoryDir: base, deferPromotions: true });
      try {
        const views = store.list({ limit: Number.MAX_SAFE_INTEGER, includeSuperseded: true });
        catalogExpiry = Math.min(catalogExpiry, expiryOf(views));
        return [...new Set(views.filter(view => !view.supersededBy).map(view => view.project))];
      } finally { store.close(); }
    }
    let inventoryIncomplete = false;
    function projects(): string[] {
      catalogExpiry = Infinity; inventoryIncomplete = false;
      if (!existsSync(base)) return [];
      const keys = new Set<string>(), waiting = new Set<string>();
      try { for (const key of catalogKeys(base)) keys.add(key); } catch (e) { if (e instanceof AliasLogError) throw e; inventoryIncomplete = true; ctx.log(`amem: project catalog unavailable: ${errorText(e)}`); }
      try { for (const key of sharedStoreProjects()) keys.add(resolveAlias(base, key)); } catch (e) { if (e instanceof AliasLogError) throw e; inventoryIncomplete = true; ctx.log(`amem: shared store projects unavailable: ${errorText(e)}`); }
      if (hasCandidates()) for (const key of withCandidates(undefined, store => store.projects())) { const canonical = resolveAlias(base, key); keys.add(canonical); waiting.add(canonical); }
      return [...keys].filter(key => projectState(base, key) === "active").sort((a, b) => Number(waiting.has(b)) - Number(waiting.has(a)) || a.localeCompare(b));
    }
    // #525: a project realm outside the activated inventory cannot open its memory panels, and the class says why. It rides
    // the same revision-cached listing; reuse re-proves the inventory, and a failed proof claims `unverified`, never a class.
    // An unproved view is never cached and a payload carrying one is never cached either, so a transient binding or inventory
    // failure is retried on the next call even when the revision has not moved.
    let realmView: { revision: string; view: PlacementRealmView; gaps: Record<string, PlacementRealmGap> } | undefined;
    function projectGaps(revision: string | undefined, list: string[]): { gaps: Record<string, PlacementRealmGap>; proved: boolean } {
      if (revision !== undefined && realmView?.revision === revision) {
        try { if (realmView.view.kind === "inventory") realmView.view.assertCurrent(); return { gaps: realmView.gaps, proved: true }; }
        catch { realmView = undefined; }
      }
      let view: PlacementRealmView | undefined;
      try { view = placementRealmView(base); } catch { view = undefined; }
      const gaps: Record<string, PlacementRealmGap> = {};
      for (const key of list) { const gap = placementRealmGap(base, key, view); if (gap) gaps[key] = gap; }
      if (view === undefined) { realmView = undefined; return { gaps, proved: false }; }
      if (revision !== undefined) realmView = { revision, view, gaps };
      return { gaps, proved: true };
    }
    function projectList(): { list: string[]; gaps: Record<string, PlacementRealmGap>; cacheable: boolean } {
      let revision: string;
      try { revision = snapshotRevision(base); }
      catch { catalog = undefined; const list = projects(), marks = projectGaps(undefined, list); return { list, gaps: marks.gaps, cacheable: false }; }
      const now = Date.now();
      if (catalog?.revision === revision && now >= catalog.sampledAt && now < catalog.until) {
        const marks = projectGaps(revision, catalog.list);
        return { list: [...catalog.list], gaps: marks.gaps, cacheable: marks.proved };
      }
      const list = projects();
      // #359: an inventory a read failure cut short serves this snapshot only; the next one reads again, write or not.
      if (inventoryIncomplete) { catalog = undefined; return { list, gaps: projectGaps(undefined, list).gaps, cacheable: false }; }
      // A missing witness affects reuse only; ordinary fresh reads remain available.
      try {
        if (snapshotRevision(base) === revision) {
          const marks = projectGaps(revision, list);
          catalog = { revision, list: [...list], sampledAt: now, until: catalogExpiry };
          return { list, gaps: marks.gaps, cacheable: marks.proved };
        }
      } catch { /* Uncacheable; do not turn an inventory race into a panel failure. */ }
      catalog = undefined;
      const marks = projectGaps(undefined, list);
      return { list, gaps: marks.gaps, cacheable: false };
    }
    // The shell's tabs navigate without params, so the project chosen on one panel is kept for the others and the palette.
    // ponytail: one choice per provider; fine for H0's single person, per session once a console serves several.
    let chosen: string | undefined, actionVersion = 0;
    /** An active project whose curated store holds a note of its own, also when no listing source named it. */
    const exists = (key: string) => {
      if (projectState(base, key) !== "active") return false;
      const store = openCuratedForRead(base, key);
      try { return !!store?.list({ project: key, limit: 1 }).some(view => view.project === key); } finally { store?.close(); }
    };
    const pick = (args: Args, list: string[]) => {
      const asked = str(args.project), key = asked ? resolveAlias(base, asked) : undefined;
      if (key && !list.includes(key) && existsSync(base) && exists(key)) list.push(key);
      if (key && !list.includes(key)) return undefined;
      if (key) chosen = key;
      return chosen && list.includes(chosen) ? chosen : list[0];
    };

    /** Every option the MCP tool declares is forwarded; nothing is hand-picked. The handler validates and refuses as it does for MCP. */
    const forward = (tool: "amem_search" | "amem_timeline" | "amem_work_state_read", args: Args): Args => {
      const schema = MCP_TOOLS.find(t => t.name === tool)!.inputSchema as { properties: Record<string, { type?: string }> };
      const out: Args = {};
      for (const [key, spec] of Object.entries(schema.properties)) {
        let value = args[key];
        if (value === undefined || value === "") continue;
        if (spec.type === "integer" && typeof value === "string" && /^[0-9]+$/.test(value)) value = Number(value);
        if (spec.type === "boolean" && (value === "true" || value === "false")) value = value === "true";
        out[key] = value;
      }
      return out;
    };
    async function read(project: string, tool: "amem_search" | "amem_timeline" | "amem_work_state_read", args: Args): Promise<unknown> {
      const mcp = createMemoryMcp({ cwd: base, base, project });
      try { return await mcp.tools[tool](forward(tool, args)); } finally { mcp.close(); }
    }

    const projectOf = new Map<string, string>();
    async function pending(project: string, detail: boolean, onExpiry?: (at: number) => void) {
      if (!hasCandidates()) return { rows: [], hidden: 0 };
      const p = policy(), store = openCuratedForRead(base, project);
      try {
        if (store && onExpiry) onExpiry(expiryOf(store.list({ project, limit: Number.MAX_SAFE_INTEGER, includeSuperseded: true })));
        const all = withPendingCandidates(base, reader => reader.list([project, ...aliasedKeys(base, project)]));
        const shown = all.filter(c => visible(c, project, store, p));
        for (const c of shown) projectOf.set(c.id, project);
        const overlaps = detail && store ? await candidateOverlapsBatch(shown, store, { project, policy, policyVersion }) : [];
        const rows = shown.map((c, index) => {
          const input = c.input;
          const targets = targetsOf(input).map(t => { const v = store?.get(t.id, project); return v ? { id: v.id, at: v.at, kind: v.kind, title: v.title, text: v.text } : { id: t.id }; });
          return {
            id: c.id, kind: input.kind, createdAt: c.createdAt, text: candidateText(input),
            // #323: ids only; "unknown" for a row written before origin was recorded, null when the proposer supplied none.
            origin: c.originKnown ? c.origin ?? null : "unknown",
            noteKind: "noteKind" in input ? input.noteKind ?? null : null,
            diff: input.kind === "correction" ? { now: (targets[0] as { text?: string } | undefined)?.text ?? null, proposed: input.proposedText, reason: input.reason } : null,
            evidence: input.kind === "fail" ? input.evidenceRefs : [],
            targets, overlaps: overlaps[index] ?? [],
            acceptable: input.kind !== "decay" && input.kind !== "model-answer",
            edit: editText(input),
          };
        });
        return { rows, hidden: all.length - shown.length };
      } finally { store?.close(); }
    }

    async function capacity() {
      if (!existsSync(base)) return undefined;
      const report = capacityReport({ memoryDir: base });
      if (!await policy().screen(report)) return { withheld: true as const };
      return { report, applyNeeded: report.current.capMb !== report.proposal.capMb || report.current.retentionDays !== report.proposal.retentionDays
        || report.currentToolRetentionDays !== report.proposal.toolRetentionDays };
    }
    const inboxCache = new InboxCache(base, { log: ctx.log });

    function searchHit(hit: Args, project: string, q: string) {
      const view = hit.view as View | undefined;
      const capture = hit.capture as { id: number; at: string; event: string; excerpt: string } | undefined;
      const id = view ? (hit.source === "repo" ? `repo:${view.id}` : view.id) : `capture:${capture?.id}`;
      return { id, kind: view ? `${String(hit.source)} ${view.kind}` : `capture ${capture?.event ?? ""}`, title: oneLine(view ? view.title ?? view.text : capture?.excerpt ?? "", 100),
        ...(view?.title ? { detail: oneLine(view.text, 120) } : {}), ...(view?.at ?? capture?.at ? { at: view?.at ?? capture?.at } : {}), link: { panel: "find", params: { project, q } } };
    }

    async function panel(name: string, args: Args, project: string, onExpiry?: (at: number) => void, onValidate?: (validate: () => void, retries: number, bytes: number) => void): Promise<Args> {
      switch (name) {
        case "review": return { ...(await pending(project, true, onExpiry)), selected: str(args.id) ?? null };
        case "recap": {
          const revision = policyVersion(), generatedAt = new Date().toISOString();
          assertProjectActive(base, project);
          if (onExpiry && pendingSummary(base, [project, ...aliasedKeys(base, project)], Date.now(), true, onExpiry) === null)
            onExpiry(-Infinity); // Unknown candidate timing disables reuse, never the fresh projection.
          const brief = await withBriefSnapshot(base, project, measureOnly => {
            if (measureOnly.curated && onExpiry) onExpiry(expiryOf(measureOnly.curated.list({ project, limit: Number.MAX_SAFE_INTEGER, includeSuperseded: true })));
            return sessionStartBrief({ cwd: base, base, project, repository: false, policy: configuredPolicyOptions(base), measureOnly });
          }, (validate, retries, bytes) => onValidate?.(() => { validate(); if (policyVersion() !== revision) throw Error("recap policy changed"); }, retries, bytes));
          assertProjectActive(base, project);
          if (policyVersion() !== revision) throw Error("recap policy changed");
          return { brief, generatedAt, repoAbsent: true };
        }
        case "find": {
          const q = str(args.q);
          if (!q) return { q: "", hits: [] };
          return { q, ...(await read(project, "amem_search", { ...args, query: q }) as Args) };
        }
        case "timeline": return { entries: await read(project, "amem_timeline", { ...args, expand: true }) }; // #544: the panel lists raw rows; capture-run summaries are for MCP and agent reads.
        case "work": return { lists: await read(project, "amem_work_state_read", args) };
        case "goals": {
          const store = openCuratedForRead(base, project), p = policy();
          try {
            return { goals: (store?.goals(project) ?? []).filter(goal => p.screenStandalone(goal))
              .map(g => ({ id: g.id, at: g.at, title: g.title, state: g.state, milestones: g.milestones, dependsOn: g.dependsOn, links: g.links.map(l => l.task) })) };
          } finally { store?.close(); }
        }
        default: return {};
      }
    }

    // Undo stays bound to what this console just did: an accepted or edited note to forget, a rejection to withdraw.
    // A rejected candidate is held here too: retention may delete it before the undo arrives, and reopen() writes it back from this copy.
    const undo = new Map<string, { kind: "accept" | "reject"; project: string; noteId?: string; reopen?: boolean; candidate?: Candidate; until: number }>();
    // Previewed prune plans keep their original expiry even when the configured window changes.
    const prunePlans = new Map<string, { plan: ReturnType<typeof planPrune>; project: string; cutoff: string; until: number }>();
    function candidateFor(args: Args): Found | string {
      const id = str(args.id);
      if (!id || !/^[a-f0-9]{64}$/.test(id)) return "a full 64-character candidate id is required";
      if (!hasCandidates()) return "candidate unavailable";
      const asked = str(args.project);
      const project = asked ? resolveAlias(base, asked) : projectOf.get(id) ?? projects().find(p => withCandidates(p, c => c.get(id, p)));
      const candidate = project ? withCandidates(project, c => c.get(id, project)) : undefined;
      return project && candidate ? { id, project, candidate } : "candidate unavailable";
    }
    /** The console never acts on a candidate it would not show. */
    function hiddenReason(found: Found): string | undefined {
      if (found.candidate.status !== "pending") return `candidate is ${found.candidate.status}, not pending`;
      const store = openCuratedForRead(base, found.project);
      try { return visible(found.candidate, found.project, store, policy()) ? undefined : "this candidate is withheld by the privacy screen; review it with amem review walk"; }
      finally { store?.close(); }
    }

    async function accept({ id, project, candidate }: Found, undoMs: number): Promise<ActionResult> {
      const p = policy();
      if (candidate.input.kind === "decay") return { ok: false, error: "decay candidates are listing-only; use amem demote or amem forget after review" };
      // `amem review accept`: the current policy screens the proposal, then acceptance screens the note it writes with its target and goal.
      if (!await p.screen(candidate.input)) return refusal(candidate.input, p);
      let declined: unknown;
      const store = openCurated(base, project, { deferPromotions: true, screen: note => policy().screenStandalone(note) ? "promote" : "keep" });
      try {
        const result = withCandidates(project, c => c.accept(id, { project, actor: ACTOR, verdict: "public", store, policyVersion,
          policy: (proposal, target, note, goal) => {
            const value = { ...proposal.input, ...(target ? { targetView: target } : {}), note, ...(goal ? { goalView: goal } : {}) };
            if (policy().screenStandalone(value)) return true;
            declined = value; return false;
          } }));
        // A promotion hides its short-term source; forgetting the copy would not bring that back, so it gets no undo.
        const reversible = candidate.input.kind !== "promotion" && !result.alreadyAccepted;
        if (reversible) undo.set(id, { kind: "accept", project, noteId: result.noteId, until: Date.now() + undoMs });
        return { ok: true, message: `Accepted as note ${result.noteId.slice(0, 8)}`, noteId: result.noteId, ...(reversible ? { undo: { action: "accept_undo", id, project } } : {}) };
      } catch (e) {
        if (declined !== undefined) return refusal(declined, p);
        return { ok: false, error: errorText(e) };
      } finally { store.close(); }
    }
    function editAccept({ id, project, candidate }: Found, text: string | undefined, undoMs: number): ActionResult {
      const input = candidate.input;
      if (input.kind !== "memory" && input.kind !== "fail") return { ok: false, error: "edit is for memory and fail candidates; accept or reject this one" };
      if (!text) return { ok: false, error: "the edited text is required" };
      const p = policy(), asFail = input.kind === "fail" || input.noteKind === "fail";
      const title = input.kind === "memory" && input.title ? { title: input.title } : {};
      const store = openCurated(base, project, { deferPromotions: true, screen: note => p.screenStandalone(note) ? "promote" : "keep" });
      let noteId: string;
      try {
        // `review walk`'s edit: the person's own long-term note, then the candidate is closed.
        noteId = noteAdd(store, project, asFail ? { kind: "fail", tier: "long", scope: "project", fail: parseFailTemplate(text), ...title }
          : { kind: input.kind === "memory" ? input.noteKind ?? "finding" : "finding", tier: "long", scope: "project", text, ...title }, p).id;
      } catch (e) {
        return /privacy policy/.test(errorText(e)) ? refusal({ text, ...title }, p) : { ok: false, error: errorText(e) };
      } finally { store.close(); }
      withCandidates(project, c => c.reject(id, { project, actor: ACTOR, verdict: "public" }));
      undo.set(id, { kind: "accept", project, noteId, reopen: true, candidate, until: Date.now() + undoMs });
      return { ok: true, message: `Saved your edit as note ${noteId.slice(0, 8)}; the candidate is closed`, noteId, undo: { action: "accept_undo", id, project } };
    }
    function undoFor(args: Args, kind: "accept" | "reject") {
      const id = str(args.id) ?? "", entry = undo.get(id);
      if (!entry || entry.kind !== kind) return undefined;
      undo.delete(id);
      return entry.until >= Date.now() ? { id, ...entry } : undefined;
    }

    /** Destructive forms: the first call previews; a write needs the console's confirmation with the same fingerprint, recomputed here. */
    const gate = (input: Args, fingerprint: string, view: Preview): ActionResult | undefined =>
      input.confirmed === true && input.fingerprint === fingerprint ? undefined : { ok: false, needsConfirm: true, fingerprint, ...view };
    function projectArg(args: Args): string {
      const asked = str(args.project);
      if (!asked) throw new Error("project is required");
      const key = resolveAlias(base, asked);
      assertProjectActive(base, key);
      return key;
    }
    async function destructive(input: Args): Promise<ActionResult> {
      if (input.action === "config_set") {
        const { previewSettingUpdate, applySettingUpdate, settingsPath } = await import("../memory/settings.ts");
        const { settingDef } = await import("../memory/settings-registry.ts");
        const key = str(input.key);
        if (!key || !settingDef(key)) return { ok: false, error: "Unknown or read-only setting. Run amem config show to list editable keys." };
        const raw = typeof input.value === "string" ? input.value.trim() : "";
        const fingerprint = str(input.fingerprint);
        const range = `${key} requires ${settingRangeText(key)}.`;
        const file = settingsPath(base);
        const preview = async (request: Args) => {
          const update = previewSettingUpdate({ base }, key, raw);
          const p = policy();
          if (!await p.screen(update)) return refusal(update, p);
          const { current, proposed, value, fingerprint } = update;
          return gate(request, fingerprint, {
            verb: "Save setting", changes: [{ op: existsSync(file) ? "modify" : "create", target: "settings.json" }],
            preview: [...(update.settingsWarning ? [update.settingsWarning] : []),
              ...(update.compatibilityWarning ? [update.compatibilityWarning] : []),
              `Write ${key} to settings.json with value ${value}`,
              `Current effective value is ${current.value ?? "unset"} (${current.source})`,
              `Effective value after saving is ${proposed.value} (${proposed.source})`],
          });
        };
        try {
          const blocked = await preview({ confirmed: input.confirmed, fingerprint });
          if (blocked) return blocked;
          const saved = await applySettingUpdate({ base }, key, raw, fingerprint!, update => {
            // The locked preflight is synchronous. Recheck machine policy after the awaited preview.
            if (!policy().screenStandalone(update)) throw Error("Privacy policy changed. Run amem config show and preview again.");
          });
          return { ok: true, message: `Saved ${key} = ${saved.value} in settings.json. Running servers may need a restart.` };
        } catch (error) {
          if (error instanceof MemorySettingsError) return { ok: false, error: error.clientText };
          if (errorText(error).startsWith("settings preview changed")) {
            // An edit landed after the preview, during the awaited screen or lock acquisition.
            return await withSettingsScope(() => preview({}), true) ?? { ok: false, error: range };
          }
          const detail = errorText(error);
          // Invalid input can contain arbitrary text. Only echo the registry key and bounds in that case.
          if (detail.startsWith(`${key} is `)) return { ok: false, error: range };
          return { ok: false, error: policy().screenStandalone(detail) ? detail : range };
        }
      }
      if (!existsSync(base)) return { ok: false, error: "no memory home yet" };
      switch (input.action) {
        case "gc": {
          const plan = planGc(base), view: Preview = { verb: "Evict capture rows", preview: [], changes: [] };
          const warnings: string[] = [];
          if (plan.some(s => s.trimRows)) warnings.push("Trimming removes only enough rows to meet the cap, oldest first within each group. Rows held for pending candidates go last. One run may stop before the shard fits.");
          for (const shard of plan) {
            const { key, expiredRows, trimRows, capMb, heldRows, heldTrimRows, heldUnknown } = shard;
            const details: string[] = [];
            if (expiredRows) details.push(`${expiredRows} expired`);
            if (trimRows) details.push(`${trimRows} trimmed to fit ${capMb} MB`);
            if (heldRows) details.push(`${heldRows} held for pending candidates past their age window`);
            if (heldTrimRows) {
              details.push(`trim includes ${heldTrimRows} held Record(s) as a last resort`);
              warnings.push(`${key}: Trimming would remove ${heldTrimRows} held Record(s) that pending candidates still need.`);
            }
            if (heldUnknown) {
              details.push("held count unknown");
              warnings.push(`${key}: Could not read the candidate store or alias log reliably. All Records stay, so the shard may remain over cap. Check both and retry gc.`);
            }
            const note = details.join(", ");
            if (note) view.preview.push(`${key}: ${note}`);
            if (expiredRows || trimRows) view.changes.push({ op: "delete", target: `capture rows of ${key}`, note });
          }
          if (!view.preview.length) view.preview.push("nothing to evict");
          if (warnings.length) view.warnings = warnings;
          const blocked = gate(input, sha(plan), view);
          if (blocked) return blocked;
          // #1104 AC5: a remainder that could not be counted is a failure; the receipt keeps every project and the retry command.
          const result = runGc(base), unknown = result.shards.filter(row => row.remainingUnknown);
          if (unknown.some(row => row.heldUnknown) || result.skipped.some(row => row.reason === "unsafe shard")) return { ok: false, error: gcText(result) };
          if (unknown.length) return { ok: false, error: [...gcText(result).split("\n"), `next: amem gc --confirm (could not count the expired rows left in ${unknown.map(row => row.key).join(", ")})`].join("; ") };
          // #1121: three project lines can hide that another run is needed, so what is left leads the message.
          const total = (count: (row: typeof result.shards[number]) => number) => result.shards.reduce((sum, row) => sum + count(row), 0);
          const backlog = total(row => row.remainingExpired ?? 0), overCap = total(row => row.remainingOverCap ? 1 : 0), lost = total(row => row.heldTrimmed ?? 0);
          const notices = [
            ...(lost ? [`${lost} held Record(s) removed as a last resort`] : []),
            ...(backlog || overCap ? [`${[...(backlog ? [`${backlog} expired capture row(s) left`] : []), ...(overCap ? [`${overCap} project(s) still over cap`] : [])].join(" and ")}; run amem gc --confirm again`] : []),
          ];
          // Lines after the project rows apply to the whole run, such as the missing tool index.
          const lines = gcText(result).split("\n"), rows = Math.max(1, result.shards.length + result.skipped.length);
          return { ok: true, message: [...notices, ...lines.slice(rows), ...lines.slice(0, Math.min(rows, 3))].join("; ") };
        }
        case "capacity_apply": {
          const report = capacityReport({ memoryDir: base });
          if (!await policy().screen(report)) return refusal(report, policy());
          const file = join(base, "capture-config.json"), currentTool = readToolRetentionFile(file);
          const current = { ...readCaptureConfigFile(file), ...(currentTool === undefined ? {} : { toolRetentionDays: currentTool }) };
          const { capMb, retentionDays, toolRetentionDays } = report.proposal, target = { capMb, retentionDays, toolRetentionDays };
          // The values in effect, inherited ones included, are shown and bound too: a settings change after the preview makes the token stale.
          const effective = { ...report.current, toolRetentionDays: report.currentToolRetentionDays };
          const from = (key: keyof typeof effective) => current[key] ?? `${effective[key]} (inherited)`;
          // `amem capacity apply`: the CLI's preview file is replaced by the console's confirm token, bound to the same values.
          const blocked = gate(input, sha({ file, current, effective, target }), { verb: "Apply capacity", changes: [{ op: existsSync(file) ? "modify" : "create", target: file }],
            preview: [`cap_mb: ${from("capMb")} -> ${target.capMb}`, `retention_days: ${from("retentionDays")} -> ${target.retentionDays}`,
              `tool_retention_days: ${from("toolRetentionDays")} -> ${target.toolRetentionDays}`, `reason: ${report.proposal.reason}`] });
          if (blocked) return blocked;
          const written = writeCaptureWindowsFile(file, target, { capMb, floorDays: strictAuthoredFloorDays(base) });
          return { ok: true, message: `Capture capacity set to ${written.capMb} MB, ${written.retentionDays} days, ${written.toolRetentionDays} tool days` };
        }
        case "project_forget": {
          const key = requireShard(base, projectArg(input)), state = projectState(base, key), shard = readCatalogFresh(base, strictSettings(base) as CatalogScanOptions).find(p => p.key === key);
          const blocked = gate(input, sha({ key, state }), { verb: "Forget project", changes: [{ op: "log", target: "lifecycle.jsonl", note: `forget ${key}` }],
            preview: [`forget ${key} (now ${state}; capture ${shard?.captureRows ?? 0} rows)`, "Forget is an append-only record that takes the project out of recall and every listing for good. Nothing is erased."],
            warnings: ["This cannot be undone."] });
          if (blocked) return blocked;
          appendLifecycle(base, { op: "forget", key, actor: ACTOR, machine: machineId(base).id });
          return { ok: true, message: `Forgot ${key}` };
        }
        case "decay_apply": {
          const project = projectArg(input), forget = input.forget === true || input.forget === "true";
          const days = input.days === undefined ? decayDays(base) : Number(input.days);
          if (!validDecayWindow(days, Date.now())) return { ok: false, error: DECAY_DAYS_ERROR };
          const aliases = aliasedKeys(base, project);
          const store = openCuratedForReadWithUserFallback(base, project, { onlyWithProjectRows: true });
          if (!store) return { ok: true, message: "No eligible notes" };
          try {
            const current = { days, aliases, counters: () => readDecayCounters(base, [project, ...aliases]), screen: (view: View) => policy().screenStandalone(view) };
            const plan = decayPreview(store, project, current), action = forget ? "forget" : "demote";
            const blocked = gate(input, sha({ project, action, days, targets: plan.entries.map(e => e.target) }), {
              verb: forget ? "Forget old notes" : "Demote old notes",
              preview: [`${action}: ${plan.entries.length} notes older than ${days} days in ${project}${plan.truncated ? " (truncated)" : ""}; citation history unknown`,
                ...plan.entries.map(e => `mem:${e.target.id}  ${e.view.at.slice(0, 10)}  ${e.view.kind}: ${oneLine(e.view.title ?? e.view.text, 80)}`)],
              changes: plan.entries.map(e => ({ op: forget ? "delete" : "modify", target: `mem:${e.target.id}`, note: forget ? "forget" : `short-term, expires ${plan.demoteExpiresAt}` })),
              ...(plan.withheld ? { warnings: [`${plan.withheld} notes withheld by the privacy screen are left alone`] } : {}) });
            if (blocked) return blocked;
            if (!plan.entries.length) return { ok: true, message: "No eligible notes" };
            if (forget) assertExactDecayForget(store, plan.entries.map(e => e.target.id), project);
            const result = applyDecay(store, plan, { ...current, actor: ACTOR, confirmed: true, forget });
            return { ok: true, message: `${result.action}: ${result.ids.length} notes` };
          } finally { store.close(); }
        }
        case "prune": {
          const setting = machineSettings(base);
          const planMs = setting("ui.plan_ms", UI_PLAN_MS);
          const project = projectArg(input), cutoff = str(input.cutoff);
          if (!cutoff) return { ok: false, error: "cutoff is required (UTC time)" };
          if (!validPruneCutoff(cutoff, Date.now())) return { ok: false, error: PRUNE_CUTOFF_ERROR };
          const store = openCuratedForReadExact(base, project);
          if (!store) return { ok: true, message: "No eligible notes" };
          try {
            const auth = { project, actor: ACTOR, authorize: () => true }, port = store.prunePort();
            // A plan carries its authoring time inside the seal, so a new plan never matches the previewed one. The confirmed call applies
            // the very plan the person saw; applyPrune rechecks it against the current home and refuses a stale one.
            const kept = typeof input.fingerprint === "string" ? prunePlans.get(input.fingerprint) : undefined;
            for (const [seal, entry] of prunePlans) if (entry.until < Date.now()) prunePlans.delete(seal);
            if (input.confirmed === true && kept && kept.until >= Date.now() && kept.project === project && kept.cutoff === cutoff) {
              prunePlans.delete(kept.plan.seal);
              return { ok: true, message: `Pruned: ${applyPrune(port, JSON.stringify(kept.plan), auth).completed.length} rows` };
            }
            const plan = planPrune(port, { cutoff }, auth);
            if (prunePlans.size >= PLAN_MAX) prunePlans.delete(prunePlans.keys().next().value!);
            prunePlans.set(plan.seal, { plan, project, cutoff, until: Date.now() + planMs });
            return { ok: false, needsConfirm: true, fingerprint: plan.seal, verb: "Prune expired notes", preview: pruneText(plan).split("\n"),
              changes: plan.rows.map(r => ({ op: "log", target: `${r.placement} prune row`, note: `${r.payload.targets.length} targets` })) };
          } finally { store.close(); }
        }
      }
      return { ok: false, error: `unknown action ${String(input.action)}` };
    }

    const preparedReads = new Set<string>();
    const cachedPanels = new Set(["review", "recap", "work"]);
    async function snapshot(input: { after: number; panel: string } & Args, retryCache = true, diagnostic: { reason?: string; unavailable?: boolean } = {}): Promise<Args> {
      const args = input as Args;
      const priority: Record<string, number> = { "no cached result": 0, expired: 1, "revision change": 2, "cache capacity": 3, "uncacheable selection": 4, "onExpiry -Infinity": 5, "failed copy": 6 };
      const noteMiss = (reason: string) => { if (reason === "uncacheable selection" || reason === "onExpiry -Infinity") diagnostic.unavailable = true; if ((priority[reason] ?? 0) > (priority[diagnostic.reason ?? ""] ?? -1)) diagnostic.reason = reason; };
      if (input.panel === "inbox") {
        const value = await inboxCache.snapshot();
        for (const item of value.items) if (item.group === "candidate" && item.link.params?.project) projectOf.set(item.id, item.link.params.project);
        return { ...value };
      }
      let list: string[] = [], project: string | undefined, gaps: Record<string, PlacementRealmGap> = {};
      // #525: every payload that lists projects carries the class of the ones whose memory panels cannot open.
      const framed = (extra: Args): Args => ({ projects: list, ...(Object.keys(gaps).length ? { gaps } : {}), ...extra });
      try {
        if (input.panel === "settings") {
          const { settingsReport } = await import("../memory/settings.ts");
          const { settings, fixed, settingsWarning } = settingsReport({ base });
          const report = { settings, fixed, ...(settingsWarning && { settingsWarning }) };
          // refusal-by-design: operator-knowledge only the operator can review the machine privacy rules.
          if (!await policy().screen(report)) return framed({ error: "Settings withheld by the privacy screen. Review the privacy rules in amem.config.json, then reopen Settings." });
          return framed(report);
        }
        if (input.panel === "timeline" || input.panel === "work") {
          const requested = str(args.project), selected = requested ? resolveAlias(base, requested) : chosen;
          const bindingOf = (key: string) => canonicalJSON([key, readSelector(base).revision, aliasedKeys(base, key)]);
          if (!selected || !preparedReads.has(bindingOf(selected))) {
            // Settle cold MCP schemas/pruning before the first cache revision read.
            // This is ordinary setup, never a published revision or a retained lease.
            const initial = pick(args, projects());
            if (initial) {
              // #525: a realm outside the activated inventory cannot warm its curated store. The panel read below reports
              // that realm's class, so a failed warm must not pre-empt the selection the payload frames.
              try { createMemoryMcp({ cwd: base, base, project: initial }).close(); } catch { /* reported by the panel read */ }
              if (preparedReads.size >= 16) preparedReads.delete(preparedReads.values().next().value!);
              preparedReads.add(bindingOf(initial)); catalog = undefined;
            }
          }
        }
        // #359: every panel reuses the project list (and its #525 class marks) behind the snapshotRevision witness; only result caching stays limited to cachedPanels.
        const listed = projectList(), selection = cachedPanels.has(input.panel) ? listed : { ...listed, cacheable: false };
        if (input.panel === "recap" && !selection.cacheable) noteMiss("uncacheable selection");
        list = selection.list; gaps = selection.gaps; project = pick(args, list);
        if (str(args.project) && !project) return framed({ project: null, error: "The requested memory project is unavailable; choose an active project from the project selector." });
        if (input.panel === "search") {
          const q = str(args.q);
          if (!q || !project) return { hits: [], total: 0 };
          const limit = Math.min(10, Math.max(1, Number(args.limit) || 10));
          const result = await read(project, "amem_search", { query: q, limit }) as { hits: Args[] };
          const hits = result.hits.map(hit => searchHit(hit, project!, q));
          return { hits, total: hits.length };
        }
        const load = async (onExpiry?: (at: number) => void, onValidate?: (validate: () => void, retries: number, bytes: number) => void): Promise<Args> => input.panel === "capacity"
          ? framed({ project: project ?? null, ...(await capacity() ?? { report: null }) })
          : !project ? framed({ project: null }) : framed({ project, ...(await panel(input.panel, args, project, onExpiry, onValidate)) });
        // Capacity samples resources/time; Timeline probes arbitrary referenced files.
        // Neither has a cheap complete revision, so both stay uncached.
        if (!cachedPanels.has(input.panel)) return await load();
        const key = canonicalJSON({ ...args, after: undefined, project: project ?? null, projects: list });
        let projectionVersion = actionVersion;
        let sourceRetried = false;
        const projection = async () => {
          if (projectionVersion !== actionVersion) {
            const keys = projects(), marks = projectGaps(undefined, keys);
            list = keys; gaps = marks.gaps; project = pick(args, list); catalog = undefined;
            projectionVersion = actionVersion;
          }
          let until = Math.min(catalogExpiry,
            withPendingCandidates(base, reader => reader.nextExpiry()) ?? Infinity);
          let validate: (() => void) | undefined, validationBytes = 0;
          const data = await load(at => { if (input.panel === "recap" && at === -Infinity) noteMiss("onExpiry -Infinity"); until = Math.min(until, at); }, (check, retries, bytes) => { validate = check; validationBytes = bytes; sourceRetried ||= retries > 0; if (retries > 0) noteMiss("failed copy"); });
          return { data, until, ...(validate ? { validate, validationBytes } : {}) };
        };
        const result = selection.cacheable ? await snapshots.snapshot(key, input.after, projection, reason => { if (input.panel === "recap") noteMiss(reason); }) : await snapshots.fresh(projection);
        // ponytail: one fresh selection after a successful copy retry whose initial revision drifted. This cannot loop.
        if (retryCache && sourceRetried && selection.cacheable && !diagnostic.unavailable && typeof result.cursor === "number" && result.cursor > FRESH_SNAPSHOT_CURSOR_BASE)
          return await snapshot(input, false, diagnostic);
        return result;
      } catch (e) {
        if (input.panel === "recap" && e instanceof RecapSourceChangedError) {
          noteMiss("failed copy");
          return framed({ project: project ?? null, error: e.message });
        }
        ctx.log(`amem: ${input.panel} for ${project ?? "project"} failed: ${errorText(e)}`);
        // #525: a realm outside the activated inventory names its class and remedy; everything else keeps the generic sentence.
        // The command palette shows hits only.
        if (input.panel === "search" && e instanceof AliasLogError) return { hits: [{ id: "aliases", kind: "problem", title: "Memory cannot be searched", detail: e.message, link: { panel: "review", params: {} } }], total: 1 };
        return framed({ project: project ?? null, error: e instanceof PlacementRealmRefusal || e instanceof AliasLogError ? e.message : e instanceof MemorySettingsError ? e.clientText : "Memory is unavailable for this project right now; details are in the terminal." });
      } finally {
        if (retryCache && input.panel === "recap" && diagnostic.reason) try { ctx.log(`amem: recap cache miss: ${diagnostic.reason}`); } catch { /* diagnostics never fail a snapshot */ }
      }
    }
    // The measured cold Review path opens the curated index and computes overlaps.
    // Warm only the initial selection, once; never enumerate every project's bodies.
    try { projects(); await snapshot({ panel: "review", after: 0 }); }
    catch (e) { ctx.log(`amem: review warm-up unavailable: ${errorText(e)}`); }
    return {
      assets: { js: asset("./panel.js"), css: asset("./panel.css") },
      close: async () => { catalog = undefined; preparedReads.clear(); await Promise.all([snapshots.close(), inboxCache.close()]); },
      // #1129 R3: each request is its own command, with its own settings snapshot, even when a command started this console.
      snapshot: input => withSettingsScope(() => snapshot(input), true),
      async action(input) {
        actionVersion++; snapshots.invalidate(); catalog = undefined;
        const result = await withSettingsScope(() => performAction(input), true);
        if (result.ok) {
          const id = str(input.id);
          const hard = ["config_set", "capacity_apply", "project_forget", "prune", "decay_apply", "accept_undo"].includes(input.action);
          const removes = ["accept", "reject", "edit_accept"].includes(input.action);
          inboxCache.invalidate({ hard, capacity: hard || input.action === "gc", ...(removes && id ? { removeIds: [id] } : {}), ...(input.action === "reject_undo" ? { added: 1 } : {}) });
        }
        return result;
      },
    };
    async function performAction(input: { action: string; confirmed?: true; fingerprint?: string } & Args): Promise<ActionResult> {
        const args = input as Args;
        try {
          switch (input.action) {
            case "accept": case "reject": case "edit_accept": {
              const setting = machineSettings(base), undoMs = setting("ui.undo_ms", UI_UNDO_MS);
              const found = candidateFor(args);
              if (typeof found === "string") return { ok: false, error: found };
              const hidden = hiddenReason(found);
              if (hidden) return { ok: false, error: hidden };
              if (input.action === "accept") return await accept(found, undoMs);
              if (input.action === "edit_accept") return editAccept(found, str(args.text), undoMs);
              withCandidates(found.project, c => c.reject(found.id, { project: found.project, actor: ACTOR, verdict: "public" }));
              undo.set(found.id, { kind: "reject", project: found.project, candidate: found.candidate, until: Date.now() + undoMs });
              // agent-mem stores no reject reason (no new storage, #158 non-goals); the reply says so instead of dropping it silently.
              return { ok: true, message: str(args.reason) ? "Rejected; agent-mem keeps no reject reason, so it was not recorded" : "Rejected", undo: { action: "reject_undo", id: found.id, project: found.project } };
            }
            case "reject_undo": {
              const entry = undoFor(args, "reject");
              if (!entry) return { ok: false, error: "nothing to undo for this candidate" };
              withCandidates(entry.project, c => c.reopen(entry.id, { project: entry.project, actor: ACTOR, ...(entry.candidate ? { restore: entry.candidate } : {}) }));
              return { ok: true, message: "Reject undone; the candidate is pending again" };
            }
            case "accept_undo": {
              const entry = undoFor(args, "accept");
              if (!entry?.noteId) return { ok: false, error: "nothing to undo for this candidate" };
              // Append-only: a forget op hides the note, and a note it replaced shows again. Nothing is deleted.
              const store = openCurated(base, entry.project, { deferPromotions: true });
              try { if (!store.forget(entry.noteId, ACTOR, entry.project, true)) return { ok: false, error: "the accepted note is no longer available" }; }
              finally { store.close(); }
              if (entry.reopen) withCandidates(entry.project, c => c.reopen(entry.id, { project: entry.project, actor: ACTOR, ...(entry.candidate ? { restore: entry.candidate } : {}) }));
              return { ok: true, message: entry.reopen ? "Undone; the note is forgotten and the candidate is pending again" : "Undone; the accepted note is forgotten" };
            }
            case "config_set": case "gc": case "capacity_apply": case "project_forget": case "decay_apply": case "prune": return await destructive(args);
            default: return { ok: false, error: `unknown action ${input.action}` };
          }
        } catch (e) {
          ctx.log(`amem: ${input.action} failed: ${errorText(e)}`);
          return { ok: false, error: errorText(e) };
        }
    }
  },
};

export default plugin;
