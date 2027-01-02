import { hashJSON, validVaultPath } from "./generation.ts";
import type { View } from "./store.ts";
import type { VaultCandidatesAll } from "./cross-project.ts";
import { invalidPrefix, resolveSelection, shownPrefixes } from "./vault-selection.ts";
import { expireVaultPlans, prepareVaultPlan, saveVaultPlan, vaultPlanExpiry, type VaultPlanValues } from "./vault-plan-store.ts";
import { aliasedKeys } from "./aliases.ts";
import { projectState } from "./lifecycle.ts";
import { VaultPromoteRefusal, VMEM_ALIAS_MIN_VERSION, vmemAtLeast, type VmemClient, type VmemIssue, type VmemPreview, type VmemVault } from "./vmem-client.ts";

/** #1165 T2: select screened candidates and preview them through vmem. This module writes one private plan record and nothing else. */
export const VAULT_PLAN_MAX_ITEMS = 20;
export const VAULT_PLAN_BUDGET_MS = 120_000;
const MAX_TOPICS = 20;

export type VaultItemState = "ready" | "already-linked" | "needs-choice" | "refused";
export interface VaultPlanItem {
  id: string; prefix: string; project: string; kind: string; title: string | null; state: VaultItemState; values: VaultPlanValues;
  action: "create" | "link"; path: string | null; text: string | null; issues: VmemIssue[]; otherWarnings: number; possibleDuplicates: string[]; choices: string[]; conflictsWith: string[];
}
export interface VaultValueProblem { value: string; items: string[]; /** The shown prefixes of `items`. */ prefixes: string[]; message: string; choices?: string[]; source?: string }
/** `eligible`: a personal vault that accepts writes. Promotion to an organization vault is outside #1165. */
export interface VaultRow { id: string; kind: "personal" | "org"; eligible: boolean; domains: string[]; registry: string | null }
export interface VaultListing {
  state: "select"; vmemVersion: string; /** The project named with --project, or true for --all-projects. A preview reads only one project. */ project?: string; allProjects?: true; candidates: { id: string; prefix: string; project: string; kind: string; title: string | null; at: string }[];
  skipped?: VaultCandidatesAll["skipped"]; vaults: VaultRow[];
  suggested: { vault: string; source: string; topics: string[] | null } | null;
}
export interface VaultPlanReport {
  state: "ready" | "not-ready"; planId: string | null; expiresAt: string | null; vmemVersion: string; vault: VaultRow | null;
  /** vmem 0.26.2 does not check a log project at preview. */
  logProject: "unverified"; problems: VaultValueProblem[]; items: VaultPlanItem[];
}
export interface VaultPlanRequest { select: string; vault?: string; domain?: string; topics?: string; logProject?: string; items: readonly string[] }

const eligible = (vault: VmemVault) => vault.kind === "personal" && vault.write !== "none";
const row = (vault: VmemVault): VaultRow => ({ id: vault.id, kind: vault.kind, eligible: eligible(vault), domains: vault.domains, registry: vault.registry });
const usage = (message: string): never => { throw new VaultPromoteRefusal(message, 2); };
/** Values become vmem arguments, so none may look like an option. */
function plain(value: string, option: string, max = 512): string {
  const text = value.trim();
  return text && text.length <= max && !text.startsWith("-") && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(text) ? text : usage(`${option} takes a plain value of at most ${max} characters that does not start with "-".`);
}
const topicList = (value: string, option: string): string[] => {
  // vmem reads x, x.md, notes/x.md and [[x]] as one note. The short form is used throughout, so the answer does not depend on whether vmem can list the topics.
  const topics = [...new Set(value.split(",").map(item => item.trim().replace(/^\[\[([^[\]|#]+)\]\]$/, "$1").replace(/^\.\//, "").replace(/^notes\//i, "").replace(/\.md$/i, "")).filter(Boolean))].map(item => plain(item, option, 200));
  if (topics.some(topic => /[[\]|#]/.test(topic))) usage(`${option} takes the names of topic notes, without link labels or headings.`);
  return topics.length && topics.length <= MAX_TOPICS ? topics : usage(`${option} takes 1 to ${MAX_TOPICS} topic notes, separated by commas.`);
};
/** How vmem compares note names (its `noteKey`). */
const noteKey = (value: string) => value.normalize("NFC").toLowerCase();
const logProjectOf = (value: string, option: string): string =>
  value === "-" || /^[a-z0-9][a-z0-9-]{0,63}$/.test(value) ? value : usage(`${option} takes a project ID from the vault's registry (lower-case letters, digits and hyphens), or - for no project.`);

/** The values given for one note that only a new note can use. */
const newNoteKeys = (values: VaultPlanValues): string[] => [...(values.domain === undefined ? [] : ["domain"]), ...(values.topics === undefined ? [] : ["topics"]), ...(values.type === undefined ? [] : ["type"]),
  ...(values.stem === undefined ? [] : ["stem"]), ...(values.logProject === undefined ? [] : ["log-project"])];
type ItemValues = VaultPlanValues & { create?: true };
interface ItemValue { token: string; key: string; values: ItemValues }
function itemValue(entry: string): ItemValue {
  const match = /^((?:mem:)?[A-Fa-f0-9]{6,32}):([a-z-]+)=(.+)$/.exec(entry);
  if (!match) return usage("--item takes <id or prefix>:<key>=<value>, with key domain, topics, type, stem, log-project or action.");
  const key = match[2]!, value = match[3]!, option = `--item ${key}`, parsed = (values: ItemValues): ItemValue => ({ token: match[1]!, key, values });
  if (key === "domain") return parsed({ domain: plain(value, option, 200) });
  if (key === "topics") return parsed({ topics: topicList(value, option) });
  if (key === "type") return parsed({ type: plain(value, option, 100) });
  if (key === "stem") return parsed({ stem: plain(value, option, 200) });
  if (key === "log-project") return parsed({ logProject: logProjectOf(value.trim(), option) });
  if (key === "action" && value === "create") return parsed({ create: true });
  if (key === "action" && value.startsWith("link:")) return parsed({ linkTo: plain(value.slice(5), option) });
  return usage("--item keys are domain, topics, type, stem, log-project and action. action takes create or link:<note>.");
}
/** Collect the values of each note. None may replace another one or be dropped without a word. */
function collect(items: readonly ItemValue[], noteOf: (item: ItemValue) => string): Map<string, ItemValues> {
  const out = new Map<string, ItemValues>(), given = new Set<string>();
  for (const item of items) {
    const note = noteOf(item);
    if (given.has(`${note}:${item.key}`)) usage(`--item gives ${item.key} twice for ${item.token}. Give each key once per note.`);
    given.add(`${note}:${item.key}`); out.set(note, { ...out.get(note), ...item.values });
  }
  for (const [note, values] of out) if (values.linkTo !== undefined && newNoteKeys(values).length)
    usage(`--item gives ${newNoteKeys(values).join(", ")} for ${note.slice(0, 8)}, but action=link uses an existing note as it is. Remove those values or the link.`);
  return out;
}
/** Everything the arguments alone can show to be wrong. It runs before any candidate is read. */
export function checkVaultRequest(request: VaultPlanRequest): { tokens: string[]; shared: VaultPlanValues; items: ItemValue[] } {
  const tokens = request.select.split(",").map(token => token.trim()).filter(Boolean);
  if (!tokens.length) usage("--select takes one or more note IDs or prefixes, separated by commas.");
  for (const token of tokens) { const wrong = invalidPrefix(token); if (wrong) usage(wrong); }
  const shared: VaultPlanValues = {
    ...(request.domain === undefined ? {} : { domain: plain(request.domain, "--domain", 200) }), ...(request.topics === undefined ? {} : { topics: topicList(request.topics, "--topics") }),
    ...(request.logProject === undefined ? {} : { logProject: logProjectOf(request.logProject, "--log-project") }) };
  const items = request.items.map(itemValue);
  collect(items, item => item.token.replace(/^mem:/, "").toLowerCase());
  return { tokens, shared, items };
}
/** Resolve the request inside the screened candidates. It runs before vmem is started. */
export function resolveVaultRequest(request: VaultPlanRequest, candidates: readonly View[]): { selected: View[]; shared: VaultPlanValues; overrides: Map<string, ItemValues> } {
  const { tokens, shared, items } = checkVaultRequest(request), found = resolveSelection(tokens, candidates);
  if ("refusal" in found) return usage(found.refusal);
  const selected = found.selected;
  if (selected.length > VAULT_PLAN_MAX_ITEMS) usage(`One plan takes at most ${VAULT_PLAN_MAX_ITEMS} notes; ${selected.length} were selected. Select fewer with --select.`);
  const overrides = collect(items, item => {
    const one = resolveSelection([item.token], selected);
    return "refusal" in one ? usage(`--item must name one note given in --select. ${one.refusal}`) : one.selected[0]!.id;
  });
  return { selected, shared, overrides };
}

export function vaultListing(candidates: readonly View[], client: VmemClient, vaultId?: string, skipped?: VaultCandidatesAll["skipped"], scope: { project?: string; allProjects?: true } = {}): VaultListing {
  const vaults = client.vaults(), offered = vaults.filter(eligible);
  if (vaultId !== undefined && !offered.some(vault => vault.id === vaultId)) usage(`--vault must name a registered personal vault that accepts writes: ${offered.map(vault => vault.id).join(", ") || "none is registered"}.`);
  const chosen = vaultId ?? (offered.length === 1 ? offered[0]!.id : undefined), prefixes = shownPrefixes(candidates.map(view => view.id));
  return { state: "select", vmemVersion: client.version, ...scope,
    candidates: candidates.map(view => ({ id: view.id, prefix: prefixes.get(view.id)!, project: view.project, kind: view.kind, title: view.title, at: view.at })),
    ...(skipped?.length ? { skipped } : {}), vaults: vaults.map(row),
    suggested: chosen === undefined ? null : { vault: chosen, source: vaultId !== undefined ? "--vault" : "the only registered personal vault that accepts writes", topics: client.topicNotes(chosen) ?? null } };
}

const fold = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[-_\s]+/g, " ").trim();
/** The H1 as vmem 0.26.2 compares it (its `parseNotes` and `proseLines`): after the frontmatter, outside fenced code, without closing hashes. */
export function noteHeading(source: string): string {
  let fence: { char: string; size: number } | undefined, body = source;
  const opening = /^\uFEFF?---[ \t]*\r?\n/.exec(source);
  if (opening) {
    const closing = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/gm; closing.lastIndex = opening[0].length;
    const end = closing.exec(source);
    if (!end) return ""; // vmem cannot parse such a note and compares nothing
    body = source.slice(end.index + end[0].length);
  }
  for (const line of body.split(/\r?\n/)) {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) { if (mark && mark[1]![0] === fence.char && mark[1]!.length >= fence.size && !mark[2]!.trim()) fence = undefined; continue; }
    if (mark && !(mark[1]![0] === "`" && mark[2]!.includes("`"))) { fence = { char: mark[1]![0]!, size: mark[1]!.length }; continue; }
    const h1 = /^ {0,3}#(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
    if (h1) return (h1[1] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trim();
  }
  return "";
}
/** The refusal for a path that amem's link record or the policy does not accept. */
export const unrecordable = (link: boolean): VmemIssue => ({ code: "amem", severity: "error", message: link
  ? "amem cannot store a link to this note, because its path has a character amem does not accept or the policy withholds it. Rename the note in the vault, link another one or leave this one out"
  : "amem cannot store a link to the new note, because the policy withholds its path. Choose another file name with stem=<name> or leave this one out" });
const promotedAt = (source: string) => /^---\r?\n[\s\S]*?^"?promoted_at"?:[ \t]*"?(\d{4}-\d{2}-\d{2})/m.exec(source)?.[1] ?? "";
const vaultIdentity = (vault: VmemVault | undefined) => vault && hashJSON([vault.path, vault.policyDigestInput]);
/** Everything a confirm would write or rely on, for one item. vmem's own fingerprint covers every note in the vault, so it is not kept.
 * The count of warnings about other notes stays out as well, so an unrelated note cannot make a plan stale. */
export const vaultContentDigest = (preview: VmemPreview): string => hashJSON({ action: preview.action, path: preview.path, text: preview.text, issues: preview.issues,
  possibleDuplicates: preview.possibleDuplicates, choices: preview.choices, linked: preview.linked, alreadyLinked: preview.alreadyLinked, targetHash: preview.targetHash });

function stateOf(preview: VmemPreview, chosen: boolean): VaultItemState {
  if (preview.ok && preview.alreadyLinked) return "already-linked";
  const errors = preview.issues.filter(issue => issue.severity === "error");
  if (!preview.ok) return !chosen && errors.length > 0 && errors.every(issue => issue.code === "V08") ? "needs-choice" : "refused";
  // A note already promoted from this entry is offered as link only; there is nothing to choose.
  const open = preview.possibleDuplicates.length > 0 || preview.issues.some(issue => issue.code === "V08") || preview.choices.some(choice => choice.startsWith("link-existing "));
  return preview.action === "create" && open && !chosen ? "needs-choice" : "ready";
}

/** The caller asked for a new note, but vmem offers the one it made from this entry earlier. That link needs the caller's word. */
const earlierNote = (prefix: string, path: string): VmemIssue => {
  const option = `${prefix}:action=link:${path}`;
  return { code: "amem", severity: "warning", message: `A note promoted earlier from this entry exists: ${path}. vmem creates no second one. Accept a link to it with --item ${/^[\w@%+=:,./-]+$/.test(option) ? option : `'${option.replaceAll("'", `'\\''`)}'`}, or leave this note out` };
};

export function buildVaultPlan(base: string, request: VaultPlanRequest, candidates: readonly View[], client: VmemClient, options: { now: () => number; remaining: () => number; admit?: (report: VaultPlanReport) => void; /** False when amem could not store a vault link to this path. */ recordable?: (view: View, path: string) => boolean }): VaultPlanReport {
  // Every report passes `admit` in its final form; a policy that withholds it must leave no plan behind.
  const admitted = (report: VaultPlanReport) => { options.admit?.(report); return report; };
  const { selected, shared, overrides } = resolveVaultRequest(request, candidates), prefixes = shownPrefixes(candidates.map(view => view.id));
  const chosenValues = new Map(selected.map(view => {
    const { create, ...own } = overrides.get(view.id) ?? {};
    // A link to an existing note writes no note and no log event, so the shared create values do not apply to it.
    return [view.id, { values: own.linkTo === undefined ? { ...shared, ...own } : { linkTo: own.linkTo }, chosen: create === true || own.linkTo !== undefined, create: create === true, unused: own.linkTo === undefined ? newNoteKeys(own) : [] }];
  }));

  let previewed = 0;
  const outOfTime = () => new VaultPromoteRefusal(`The preview reached its ${VAULT_PLAN_BUDGET_MS / 1000}-second limit after ${previewed} of ${selected.length} notes. No plan was saved. Select fewer notes with amem vault-promote --select.`);
  /** A call that fails because the whole command ran out of time reports the progress; any other failure keeps its own message. */
  const timed = <T>(call: () => T): T => { try { return call(); } catch (error) { if (options.remaining() <= 0) throw outOfTime(); throw error; } };
  const vaults = timed(() => client.vaults()), offered = vaults.filter(eligible), vault = vaults.find(entry => entry.id === request.vault);
  const report: VaultPlanReport = { state: "not-ready", planId: null, expiresAt: null, vmemVersion: client.version, vault: vault ? row(vault) : null, logProject: "unverified", problems: [], items: [] };
  const all = selected.map(view => view.id);
  if (!vault || !eligible(vault)) {
    report.problems.push({ value: "--vault", items: all, prefixes: all.map(id => prefixes.get(id)!), message: request.vault === undefined ? "missing" : !vault ? "not a registered vault" : vault.kind === "org" ? "an organization vault; choose a personal vault" : "this vault does not accept writes",
      choices: offered.map(entry => entry.id), source: "vmem vaults list" });
    return admitted(report);
  }
  const creates = all.filter(id => chosenValues.get(id)!.values.linkTo === undefined);
  const topics = creates.length ? timed(() => client.topicNotes(vault.id)) : []; // a link uses no topic
  const values = (id: string) => chosenValues.get(id)!.values;
  const problem = (value: string, items: string[], message: string, choices?: string[], source?: string) => { if (items.length) report.problems.push({ value, items, prefixes: items.map(id => prefixes.get(id)!), message, ...(choices ? { choices } : {}), ...(source ? { source } : {}) }); };
  problem("--domain", creates.filter(id => values(id).domain === undefined), "missing", vault.domains, "the vault's domains");
  problem("--domain", creates.filter(id => values(id).domain !== undefined && !vault.domains.includes(values(id).domain!)), "not a domain of this vault", vault.domains, "the vault's domains");
  const topicSource = topics ? "the vault's topic (moc) notes" : "vmem could not list the topic notes; name an existing moc note";
  problem("--topics", creates.filter(id => values(id).topics === undefined), "missing", topics, topicSource);
  if (topics) problem("--topics", creates.filter(id => values(id).topics?.some(topic => !topics.some(known => noteKey(known) === noteKey(topic)))), "not a topic note of this vault", topics, topicSource);
  problem("--log-project", creates.filter(id => values(id).logProject === undefined), `missing; vmem cannot list the choices, so ${vault.registry ? `take a project ID from ${vault.registry}` : "this vault has no registry file"}, or use - for no project`);
  if (report.problems.length) return admitted(report);

  const started = options.now(), expires = vaultPlanExpiry(started);
  const digests = new Map<string, string>();
  for (const view of selected) {
    if (options.remaining() <= 0) throw outOfTime();
    const { values: own, chosen, create, unused } = chosenValues.get(view.id)!;
    let preview: VmemPreview;
    try { preview = timed(() => client.preview({ id: view.id, project: view.project, vault: vault.id, ...own })); }
    catch (error) {
      if (!(error instanceof VaultPromoteRefusal) || error.declined === undefined) throw error;
      // vmem prints some refusals (a missing or ambiguous link target) as plain text without a code. They belong to this note only.
      preview = { ok: false, action: own.linkTo === undefined ? "create" : "link", path: null, text: null, issues: [{ code: "vmem", severity: "error", message: error.declined }], otherWarnings: 0,
        possibleDuplicates: [], choices: [], linked: null, alreadyLinked: false, targetHash: null, fingerprint: null };
    }
    if (!preview.ok && preview.issues.some(issue => issue.code === "AMEM") && !vmemAtLeast(client.version, VMEM_ALIAS_MIN_VERSION) && aliasedKeys(base, view.project).some(key => projectState(base, key) === "active"))
      preview = { ...preview, issues: [...preview.issues, { code: "amem", severity: "warning", message: `This project has older keys, and vmem ${client.version} reads only the current one. If the entry was saved under an older key, install vault-mem ${VMEM_ALIAS_MIN_VERSION} or a later release, then run amem vault-promote again` }] };
    // vmem would write first and amem's own link step would fail last, so an unusable path is refused here.
    if (preview.ok && !preview.alreadyLinked && !(validVaultPath(preview.path) && (options.recordable?.(view, preview.path) ?? true))) preview = { ...preview, ok: false, issues: [...preview.issues, unrecordable(preview.action === "link")] };
    // The entry was linked after it was selected. A second link would leave it with two notes.
    if (preview.ok && preview.linked !== null && !preview.alreadyLinked) preview = { ...preview, ok: false, issues: [...preview.issues, { code: "amem", severity: "error", message: `This entry is already linked to ${preview.linked}, so no other note is created or linked. Leave it out` }] };
    digests.set(view.id, vaultContentDigest(preview));
    const unasked = create && preview.ok && preview.action === "link" && !preview.alreadyLinked;
    if (unasked) preview = { ...preview, issues: [...preview.issues, earlierNote(prefixes.get(view.id)!, preview.path!)] };
    else if (preview.ok && preview.action === "link" && unused.length) preview = { ...preview, issues: [...preview.issues, { code: "amem", severity: "warning", message: `This entry already has a note, ${preview.path}, which is used as it is. The ${unused.join(", ")} given for this entry ${unused.length === 1 ? "has" : "have"} no effect` }] };
    report.items.push({ id: view.id, prefix: prefixes.get(view.id)!, project: view.project, kind: view.kind, title: view.title, state: unasked ? "needs-choice" : stateOf(preview, chosen), values: own,
      action: preview.action, path: preview.path, text: preview.text, issues: preview.issues, otherWarnings: preview.otherWarnings, possibleDuplicates: preview.possibleDuplicates, choices: preview.choices, conflictsWith: [] });
    previewed++;
  }
  if (options.remaining() <= 0) throw outOfTime();
  // Each preview resolved the vault ID again. Listing the vaults once more finds a change without `--expected-root`, whose registry lock
  // would stay behind if a slow preview had to be killed.
  const listed = timed(() => client.vaults()).find(entry => entry.id === vault.id);
  if (options.remaining() <= 0) throw outOfTime();
  if (vaultIdentity(listed) !== vaultIdentity(vault))
    throw new VaultPromoteRefusal("The vault's path or write policy changed during the preview. No plan was saved. Check vmem vaults list, then run amem vault-promote again.");
  // vmem previews one note at a time, so two new notes with one path or title both look clean to it.
  // An already linked item needs nothing itself, but another item must not take its note.
  const open = report.items.filter(item => item.state !== "already-linked");
  for (const a of open) for (const b of report.items) {
    if (a === b) continue;
    const samePath = a.path !== null && b.path !== null && a.path.normalize("NFC").toLowerCase() === b.path.normalize("NFC").toLowerCase();
    // vmem requires both headings to be nonempty before it folds them: "---" and "___" both fold to nothing and still clash.
    const left = noteHeading(a.text ?? ""), right = noteHeading(b.text ?? "");
    if (samePath || a.action === "create" && b.action === "create" && left !== "" && right !== "" && fold(left) === fold(right)) a.conflictsWith.push(b.id);
  }
  for (const item of open) if (item.conflictsWith.length && item.state === "ready") item.state = "needs-choice";
  if (report.items.some(item => item.state !== "ready" && item.state !== "already-linked")) return admitted(report);

  // The previewed text holds the local date, so a batch that crosses midnight mixes two dates and its plan is already stale.
  // vmem reads its clock later than amem does, so its own dates are compared as well.
  const dates = new Set(report.items.flatMap(item => item.action === "create" ? [promotedAt(item.text ?? "")] : []));
  if (dates.size > 1 || options.now() >= expires) throw new VaultPromoteRefusal("Midnight passed during the preview, so it is already out of date. No plan was saved. Run the same amem vault-promote command again.");
  report.state = "ready"; report.expiresAt = new Date(expires).toISOString();
  const prepared = prepareVaultPlan({ createdAt: new Date(started).toISOString(), expiresAt: report.expiresAt, vmemVersion: client.version,
    vault: { id: vault.id, rootDigest: hashJSON(vault.path), policyDigest: hashJSON(vault.policyDigestInput) },
    items: report.items.map(item => ({ id: item.id, project: item.project, values: item.values, state: item.state as "ready" | "already-linked", action: item.action, contentDigest: digests.get(item.id)! })) });
  report.planId = prepared.id;
  admitted(report);
  expireVaultPlans(base, started);
  saveVaultPlan(base, prepared);
  return report;
}
