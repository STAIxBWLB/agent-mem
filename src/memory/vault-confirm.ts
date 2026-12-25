import { hashJSON, validVaultPath } from "./generation.ts";
import { acquireMutation } from "./mutation.ts";
import type { View } from "./store.ts";
export { PLAN_ID } from "./vault-plan-store.ts";
import { plansDir, privatePlansDir, readStartedVaultPlan, readVaultPlan, type StoredVaultPlanItem, type VaultPlanBody } from "./vault-plan-store.ts";
import { unrecordable, vaultContentDigest } from "./vault-promote.ts";
import { earlierVaultWrite, readVaultResult, saveVaultResult, sentBefore, type VaultFieldState, type VaultResultItem, type VaultResultRecord, type VaultResultState } from "./vault-result-store.ts";
import { VaultPromoteRefusal, type VmemClient, type VmemIssue, type VmemPreview, type VmemPreviewRequest, type VmemVault } from "./vmem-client.ts";

/**
 * #1165 T3 and T4: confirm a saved plan item by item, read every result back and finish an interrupted run. vmem does every vault write.
 *
 * Rules that keep a note and its log event single:
 * - the intent is saved before vmem is asked to write, and an item with an intent is read back before anything else is sent;
 * - a note is created again only when nothing of it can be found (see `mayCreateAgain`);
 * - a note that exists without its link gets vmem's link-only offer, which writes neither a note nor a log event;
 * - an item that was verified once is never written again.
 */
export interface VaultEntryState { title: string | null; kind: string; rowHash: string; /** The paths of amem's own vault links for this exact entry. */ links: string[] }
/** amem's side. Every call opens and closes the store itself: vmem opens the same store, so none may be open while it runs. */
export interface VaultItemAccess {
  /** False for another project in a session that may read only its own. */
  allowed(project: string): boolean;
  /** The entry if the screened candidate list shows it now. */
  candidate(id: string, project: string): Promise<View | undefined>;
  entry(id: string, project: string): Promise<VaultEntryState | undefined>;
  /** Whether the policy admits a vault link from this entry to this path. */
  recordable(view: View, path: string): Promise<boolean>;
}
export interface VaultResultReportItem {
  id: string; prefix: string; project: string; title: string | null; state: VaultResultState; action: "create" | "link"; path: string | null;
  note: VaultFieldState; link: VaultFieldState; log: VaultFieldState;
  /** The note still names this entry, or amem links to it, but it changed after it was written. */ edited?: true;
  /** The first run ended before vmem's receipt was saved, so there is no hash to compare. */ hashCompared?: false;
  issues: VmemIssue[]; reason?: string; next?: string[];
}
export type VaultResultOverall = "complete" | "partial" | "unknown" | "not-written";
export interface VaultResultReport { state: VaultResultOverall; planId: string; vault: string; vmemVersion: string; checkedOnly: boolean; items: VaultResultReportItem[] }
export interface VaultConfirmOptions { now: () => number; remaining: () => number }

const quote = (value: string) => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
const codeOf = (error: unknown): VmemIssue => ({ code: "vmem", severity: "error", message: error instanceof VaultPromoteRefusal ? error.declined ?? "vmem gave no usable answer" : "the entry could not be read in amem" });
const STILL_OPEN = "vmem gave no answer for this note and may still be working on it. Make sure no vmem is running.";
const VAULT_LOCKED = "The vault's mutation.lock is held. Wait for other vmem commands. vmem recover does not cover this lock: only if no vmem is running, remove mutation.lock from the vault directory yourself.";
const NOTHING = { note: "not-expected", link: "not-expected", log: "not-expected" } as const;

const STEP_REFUSED = "vmem or amem refused a step [cause: vault_step_refused].";
const REFUSED = `${STEP_REFUSED} Check that vmem runs (vmem --version) and lists the vault (vmem vaults list), and that only you can access the vault-plans directory in the memory home. After that,`;
/**
 * What a refusal says without its own advice. Here "nothing was saved" would read as a statement about the notes, and "run amem vault-promote
 * again" would start a new plan although notes may exist.
 */
function causeOf(refusal: VaultPromoteRefusal): string {
  return /^(.*)(?:[;.]|, so) (?:nothing was (?:saved|written)|it is unknown)\b/i.exec(refusal.message)?.[1] ?? /^(.*?)\. (?:Make|Inspect) /.exec(refusal.message)?.[1]
    ?? /^(.*), then run amem vault-promote again\./.exec(refusal.message)?.[1] ?? refusal.message.replace(/\.$/, "");
}

/**
 * A confirm that ended with an error once a note may have been sent, by this run (`sentNow`) or an earlier one. `message` is fixed apart from
 * the plan ID and a system error code, so any session may see it. `forPerson` also quotes the refusal and is for unmarked sessions only.
 */
export class VaultConfirmInterrupted extends VaultPromoteRefusal {
  readonly forPerson: string;
  constructor(planId: string, error: unknown, sentNow = true) {
    const code = (error as { code?: unknown } | null)?.code, shown = typeof code === "string" && /^E[A-Z0-9]{2,20}$/.test(code) ? ` (${code})` : "";
    const refusal = error instanceof VaultPromoteRefusal ? error : undefined, check = `amem vault-promote --result ${planId} to check them before you do anything else.`;
    const what = refusal && !sentNow ? `The confirm of ${planId} was refused before this run sent anything, but an earlier run may have written notes.`
      : `The confirm of ${planId} stopped with an error${shown} after it had started, so notes may have been written.`;
    super(refusal ? `${what} Cause: ${REFUSED} run ${check}` : `${what} Run ${check}`);
    this.forPerson = refusal ? `${what} Cause: ${causeOf(refusal)}. Once this is solved, run ${check}` : this.message;
    this.name = "VaultConfirmInterrupted";
  }
}

/**
 * #1198: refused before the item step, while an earlier run of the plan may have written notes or its record cannot tell. `message` holds the
 * cause, so a marked session sees it only when the policy admits it, and `withheld` otherwise.
 */
export class VaultStartRefused extends VaultPromoteRefusal {
  readonly withheld: string;
  /** `solvable`: the same command can work once the cause is gone. A changed plan or an unreadable result stays as it is, for `--result` too. */
  constructor(planId: string, error: unknown, earlier: "sent" | "unknown", reading: boolean, solvable: boolean) {
    const code = (error as { code?: unknown } | null)?.code, shown = typeof code === "string" && /^E[A-Z0-9]{2,20}$/.test(code) ? ` (${code})` : "";
    const what = `${reading ? `The saved result of ${planId} was not checked` : `The confirm of ${planId} was refused before this run sent anything`}${earlier === "sent" ? ", but an earlier run may have written notes." : ". It is unknown whether an earlier run wrote notes."}`;
    // A system error's own text can name a path.
    const cause = error instanceof VaultPromoteRefusal ? causeOf(error) : `the saved plan or its result could not be read${shown}`;
    const check = `run amem vault-promote --result ${planId} to check them before you do anything else.`;
    const next = solvable ? `Once this is solved, ${check}` : reading ? "Check the notes with vmem log grep and amem vault-candidates, then make a new plan for those that are still listed." : `R${check.slice(1)}`;
    super(`${what} Cause: ${cause}. ${next}`);
    this.withheld = `${what} Cause: ${solvable ? `${REFUSED} ${check}` : `${STEP_REFUSED} ${next}`}`;
    this.name = "VaultStartRefused";
  }
}
class ForeignResult extends VaultPromoteRefusal {}
/** Passes `beforeItems` as it is: it must not tell a session of another project about an earlier run. */
class ForeignProject extends VaultPromoteRefusal {}
/** The session's own project is unknown, so it is refused like a foreign one. The text is fixed, so no policy needs to admit it. */
class UnknownProject extends ForeignProject {
  readonly withheld: string;
  constructor() {
    super("This session's project could not be determined, so the plan was not checked and this run sent nothing. Check that the working directory still exists, is a readable project directory and that amem status works there, then run the same command again.");
    this.withheld = this.message;
  }
}
/** The one way out for every refusal before the item step. Without an earlier write the refusal keeps its own text. */
function beforeItems<T>(base: string, planId: string, reading: boolean, step: "plan" | "vmem", work: () => T): T {
  try { return work(); } catch (error) {
    if (error instanceof ForeignProject) throw error;
    const saved = earlierVaultWrite(base, planId), earlier = saved === "none" && error instanceof ForeignResult ? "unknown" : saved;
    if (earlier === "none") throw error;
    let solvable = step === "vmem" || !(error instanceof VaultPromoteRefusal);
    if (!solvable) try { privatePlansDir(plansDir(base)); } catch { solvable = true; }
    throw new VaultStartRefused(planId, error, earlier, reading, solvable);
  }
}

export async function confirmVaultPlan(base: string, planId: string, client: VmemClient, access: VaultItemAccess, options: VaultConfirmOptions): Promise<VaultResultReport> {
  checkPlan(base, planId, access, options.now(), false);
  // Held for the whole run and released by the system when this process ends. vmem never takes it.
  const release = acquireMutation(plansDir(base), base, undefined, 0);
  if (!release) throw new VaultPromoteRefusal("Another vault-promote confirm is running in this memory home, so nothing was written. Wait for it, then run the same command again.");
  const progress = { earlier: false, now: false };
  try {
    try { return await run(base, planId, client, access, options, true, progress); } finally { release(); }
  } catch (error) { throw progress.earlier || progress.now ? new VaultConfirmInterrupted(planId, error, progress.now) : error; }
}
/** Read everything back and write nothing, the result record included. */
export async function readVaultPlanResult(base: string, planId: string, client: VmemClient, access: VaultItemAccess, options: VaultConfirmOptions): Promise<VaultResultReport> {
  return run(base, planId, client, access, options, false, { earlier: false, now: false });
}

/** Everything that can refuse the whole plan without vmem. The project is checked before anything of the saved result is read or reported. */
function loadPlan(base: string, planId: string, access: VaultItemAccess, now: number): { body: VaultPlanBody; expired: boolean; record: VaultResultRecord } {
  let started: ReturnType<typeof readStartedVaultPlan>;
  // Without the plan the project is unknown. A result that cannot be read either is then the more exact cause.
  try { started = readStartedVaultPlan(base, planId, now); } catch (error) { readVaultResult(base, planId); throw error; }
  const { body, expired } = started;
  let allowed: boolean;
  try { allowed = body.items.every(item => access.allowed(item.project)); } catch { throw new UnknownProject(); }
  if (!allowed) throw new ForeignProject("This plan holds notes of another project. An agent-marked session can confirm only notes of its own project. Nothing was written.");
  const saved = readVaultResult(base, planId);
  if (!saved) readVaultPlan(base, planId, now); // a plan that was never confirmed is refused once it has expired
  if (saved && (saved.items.length !== body.items.length || saved.items.some((item, i) => item.id !== body.items[i]!.id))) throw new ForeignResult(`The saved result of ${planId} does not belong to its plan, so it is unknown whether notes were written. Check the notes with vmem log grep and amem vault-candidates, then make a new plan for those that are still listed.`);
  return { body, expired: saved !== undefined && expired, record: saved ?? { schema: "agent-mem.vault-result/v1", planId, updatedAt: new Date(now).toISOString(), items: body.items.map(item => ({ id: item.id, phase: "pending", state: "not-started" })) } };
}
const checkPlan = (base: string, planId: string, access: VaultItemAccess, now: number, reading: boolean) => beforeItems(base, planId, reading, "plan", () => loadPlan(base, planId, access, now));
/** The plan is checked before vmem is started. */
export function startVaultPlan(base: string, planId: string, access: VaultItemAccess, now: number, open: () => VmemClient, reading: boolean): VmemClient {
  checkPlan(base, planId, access, now, reading);
  return beforeItems(base, planId, reading, "vmem", open);
}

async function run(base: string, planId: string, client: VmemClient, access: VaultItemAccess, options: VaultConfirmOptions, writes: boolean, progress: VaultProgress): Promise<VaultResultReport> {
  const { body, expired, record } = checkPlan(base, planId, access, options.now(), !writes);
  progress.earlier = sentBefore(record);
  const save = () => { if (!writes) return; record.updatedAt = new Date(options.now()).toISOString(); saveVaultResult(base, record); };
  const vaults = writes ? client.vaults() : beforeItems(base, planId, true, "vmem", () => client.vaults()); // a confirm reports it through `progress`
  const vault = vaults.find(entry => entry.id === body.vault.id);
  const sameRoot = vault !== undefined && hashJSON(vault.path) === body.vault.rootDigest;
  const samePolicy = sameRoot && vault.kind === "personal" && vault.write !== "none" && hashJSON(vault.policyDigestInput) === body.vault.policyDigest;
  save(); // from here on the plan is kept with its result
  if (writes) readStartedVaultPlan(base, planId, options.now()); // a cleanup may have removed the plan just before
  const report: VaultResultReport = { state: "not-written", planId, vault: body.vault.id, vmemVersion: client.version, checkedOnly: !writes, items: [] };
  let stopped: string | undefined;
  for (const [index, item] of body.items.entries()) {
    const saved = record.items[index]!;
    if (!stopped && options.remaining() <= 0) stopped = "The run reached its time limit before this note.";
    const flow = new ItemRun({ planId, body, expired, client, access, options, writes, item, saved, save, progress, vault: vault!, sameRoot, samePolicy, stopped });
    const result = await flow.run();
    report.items.push(result);
    if (flow.unanswered) stopped = "The run stopped before this note, because vmem had not finished the one before it.";
    if (writes) { saved.state = result.state; Object.assign(saved, { note: result.note, link: result.link, log: result.log }); if (result.issues.length) saved.codes = [...new Set(result.issues.map(issue => issue.code))].slice(0, 20); else delete saved.codes; save(); }
  }
  const states = report.items.map(item => item.state), finished = (state: VaultResultState) => state === "done" || state === "already-linked";
  report.state = states.every(finished) ? "complete" : states.includes("unknown") ? "unknown" : states.some(state => finished(state) || state === "partial") ? "partial" : "not-written";
  return report;
}

/** Whether vmem may have been asked to write: by an earlier run of this plan, by this one. */
interface VaultProgress { earlier: boolean; now: boolean }
interface ItemContext {
  planId: string; body: VaultPlanBody; expired: boolean; client: VmemClient; access: VaultItemAccess; options: VaultConfirmOptions; writes: boolean;
  item: StoredVaultPlanItem; saved: VaultResultItem; save: () => void; progress: VaultProgress; vault: VmemVault; sameRoot: boolean; samePolicy: boolean; stopped: string | undefined;
}
type Outcome = Pick<VaultResultReportItem, "state"> & Partial<VaultResultReportItem>;

class ItemRun {
  /** vmem is still working on this item: nothing else may be sent. */
  unanswered = false;
  /** This run saw the only vmem that was sent for this item end, although it gave no readable answer. */
  private ended = false;
  private entry: VaultEntryState | undefined;
  private entryUnread = false;
  private readonly request: VmemPreviewRequest;
  private readonly again: string;
  private readonly recheck: string;
  constructor(private readonly c: ItemContext) {
    this.request = { id: c.item.id, project: c.item.project, vault: c.body.vault.id, ...c.item.values };
    this.again = `amem vault-promote --confirm ${c.planId}`; this.recheck = `amem vault-promote --result ${c.planId}`;
  }

  async run(): Promise<VaultResultReportItem> {
    const { item } = this.c;
    await this.readEntry();
    const outcome = await this.outcome();
    return { id: item.id, prefix: item.id.slice(0, 8), project: item.project, title: this.entry?.title ?? null, action: item.values.linkTo === undefined ? item.action : "link", path: null, ...NOTHING, issues: [], ...outcome };
  }

  private async readEntry(): Promise<void> {
    try { this.entry = await this.c.access.entry(this.c.item.id, this.c.item.project); this.entryUnread = false; }
    catch { this.entry = undefined; this.entryUnread = true; }
  }

  private async outcome(): Promise<Outcome> {
    const { item, saved, sameRoot, stopped } = this.c;
    const sent = saved.phase === "confirming" || saved.phase === "confirmed";
    // A confirm that found the entry linked sent nothing, so the phase is still pending, but it read the note back. Only such an item has a note state here.
    const found = saved.phase === "pending" && saved.note !== undefined && saved.note !== "not-expected";
    if (!sameRoot) {
      if (sent || found || saved.phase === "verified") return { state: "unknown", note: "unknown", link: "unknown", log: "unknown", reason: `The vault ID ${this.c.body.vault.id} no longer points to the vault of this plan, so its notes cannot be checked. See vmem vaults list.`, next: ["vmem vaults list"] };
      return this.newPlan("changed", "The vault of this plan was moved, replaced or removed after the preview.");
    }
    if (saved.phase === "verified") return this.verify(this.entry?.links[0] ?? null);
    if (sent) return this.resume();
    if (item.state === "already-linked") return this.linkedBefore("This entry no longer has the vault link the plan showed.");
    if (found) return this.linkedBefore("This entry no longer has the vault link the last confirm found.");
    if (!this.c.writes) {
      const issues = (saved.codes ?? []).map(code => ({ code, severity: "error", message: "reported by the last confirm" })), wrote = "The last confirm wrote nothing for this note.";
      return saved.state === "not-started" ? { ...this.notStarted(issues.length ? wrote : "This note was not confirmed yet."), issues } : { state: saved.state, issues, reason: wrote };
    }
    if (stopped) return this.notStarted(stopped);
    return this.first();
  }

  /** Nothing was written for this note. The same confirm is offered only while it can still work. */
  private notStarted(reason: string): Outcome {
    const late = this.createEnded(this.c.item.values.linkTo === undefined ? this.c.item.action : "link");
    return late ? this.newPlan("not-started", `${reason} ${late}`) : { state: "not-started", reason, next: [this.again] };
  }

  /** An entry that got its link outside this plan: read the note and the link again. */
  private async linkedBefore(gone: string): Promise<Outcome> {
    if (this.entryUnread) return { ...this.unknown([codeOf(undefined)], "The entry could not be read in amem."), log: "not-expected" };
    return this.entry?.links.length ? this.verify(this.entry.links[0]!, true) : { ...this.newPlan("changed", gone), note: "unknown", link: "failed" };
  }

  /** The first attempt: nothing was ever sent for this item. */
  private async first(): Promise<Outcome> {
    const { item } = this.c;
    const preview = this.preview();
    if ("issue" in preview) return { state: "failed", issues: [preview.issue], reason: "The note could not be previewed again. Nothing was written for it.", next: [this.again] };
    // Someone linked this entry in the meantime. That is the result the plan asked for, unless it is another note.
    if (preview.ok && preview.alreadyLinked) return this.verify(preview.path, true);
    if (!preview.ok) return { state: "refused", path: preview.path, issues: preview.issues, reason: "vmem refused this note. Nothing was written for it.", next: ["amem vault-promote"] };
    const late = this.createEnded(preview.action);
    if (late) return { ...this.newPlan("not-started", late), path: preview.path };
    if (vaultContentDigest(preview) !== item.contentDigest) return { ...this.newPlan("changed", "The preview differs from the plan: the entry, the vault or a similar note changed."), path: preview.path, issues: preview.issues };
    const blocked = await this.blocked(preview);
    return blocked ?? this.send(preview);
  }

  /** Something was sent before. Find out what exists, then do only the step that is missing. */
  private async resume(): Promise<Outcome> {
    const { item, saved, client, writes, stopped } = this.c;
    if (this.entry?.links.length) return this.verify(this.entry.links[0]!);
    const preview = this.preview();
    if ("issue" in preview) return this.unknown([preview.issue], "The state of this note could not be read. Nothing more was sent.");
    if (!preview.ok) return this.unknown(preview.issues, "vmem refused to show the state of this note. Nothing more was sent.");
    if (preview.action === "link" && item.values.linkTo === undefined) {
      // The plan's digest describes a new note, so it cannot match this offer. The rule instead: the same entry, still admitted, and exactly its own note.
      let owner: string | null | undefined;
      try { owner = client.note(this.request.vault, preview.path!)?.promotedFrom; } catch { owner = undefined; }
      if (owner === undefined) return this.unknown([], "The note vmem offers could not be read. Nothing more was sent.", preview.path);
      if (owner !== `mem:${item.id}`) return this.changedSince(preview.path, "vmem offers a note that was not made from this entry.");
      if (preview.alreadyLinked) return this.verify(preview.path);
      if (!writes || stopped) return this.verify(preview.path);
      return await this.blocked(preview) ?? this.send(preview);
    }
    if (preview.action === "link") {
      if (preview.alreadyLinked) return this.verify(preview.path);
      if (!writes || stopped) return this.verify(preview.path);
      if (vaultContentDigest(preview) !== item.contentDigest) return this.changedSince(preview.path, "The note to link changed after the preview.");
      return await this.blocked(preview) ?? this.send(preview);
    }
    if (!writes || stopped) return this.verify(preview.path);
    const refusal = this.mayCreateAgain(preview);
    if (refusal) return refusal;
    return await this.blocked(preview) ?? this.send(preview);
  }

  /** The plan no longer fits something that was sent: a new plan is needed, but what exists is still reported as read. */
  private async changedSince(path: string | null, reason: string): Promise<Outcome> {
    const found = await this.verify(path);
    return this.open() ? { ...found, state: "unknown", reason: `${reason} ${STILL_OPEN}`, next: [this.recheck, "amem vault-promote"] } : { ...found, ...this.newPlan("changed", reason) };
  }

  /** vmem finds no note for this entry although a create was sent. Only a create that left no trace may be sent again. */
  private mayCreateAgain(preview: VmemPreview): Outcome | Promise<Outcome> | undefined {
    const { item, saved, client } = this.c;
    if (saved.phase !== "confirming" || saved.noteHash !== undefined) return this.verify(preview.path);
    let events: ReturnType<VmemClient["promotions"]>;
    try { events = client.promotions(this.request.vault, item.id); } catch (error) { return this.unknown([codeOf(error)], "The vault log could not be read. Nothing more was sent.", preview.path); }
    if (!events.complete) return this.unknown([], "The vault log could not be read completely. Nothing more was sent.", preview.path);
    if (events.paths.length) return this.verify(preview.path);
    const late = this.createEnded(preview.action);
    if (late) return this.stillOpen(late.replace("before this note was written", "before this note was found"), preview.path);
    if (vaultContentDigest(preview) !== item.contentDigest) return this.stillOpen("The preview now differs from the plan.", preview.path);
    return undefined;
  }

  /** Why this plan may not create a note any more. A link-only step has no such limit. */
  private createEnded(action: "create" | "link"): string | undefined {
    const { body, client, expired, options } = this.c;
    if (action !== "create") return undefined;
    if (expired || options.now() >= Date.parse(body.expiresAt)) return "The plan expired before this note was written.";
    return client.version === body.vmemVersion ? undefined : `The plan was made with vmem ${body.vmemVersion}, and ${client.version} is installed now.`;
  }

  /** Conditions for every write. Undefined when it may be sent. */
  private async blocked(preview: VmemPreview): Promise<Outcome | undefined> {
    const { item, saved, access, samePolicy } = this.c, path = preview.path!;
    // A note that exists without its link is unfinished work: report its real state, not only the reason.
    const stop = async (state: "changed" | "not-started" | "refused", reason: string): Promise<Outcome> => {
      const fresh = this.newPlan(state, reason);
      if (saved.phase === "pending") return { ...fresh, path };
      if (preview.action === "create") return this.stillOpen(reason, path);
      return { ...await this.verify(path), ...(fresh.next ? { next: fresh.next } : {}), reason };
    };
    if (!samePolicy) return stop("changed", "The vault's write policy changed after the preview.");
    const late = this.createEnded(preview.action);
    if (late) return stop("not-started", late);
    // A check that throws stops this note only; the others and the report go on.
    const unchecked = (issue: VmemIssue, reason: string): Outcome => saved.phase === "pending" ? { state: "failed", path, issues: [issue], reason, next: [this.again] } : { ...this.unknown([issue], reason, path), next: [this.again] };
    if (this.entryUnread) return unchecked(codeOf(undefined), "The entry could not be read in amem. Nothing more was sent.");
    let view: View | undefined, admitted: boolean;
    try { view = await access.candidate(item.id, item.project); }
    catch { return unchecked(codeOf(undefined), "The entry could not be read in amem. Nothing more was sent."); }
    if (!view || !this.entry || saved.rowHash !== undefined && saved.rowHash !== this.entry.rowHash) return stop("changed", "The entry changed or is no longer a vault candidate.");
    try { admitted = validVaultPath(path) && await access.recordable(view, path); }
    catch { return unchecked({ code: "amem", severity: "error", message: "amem's policy could not be checked for this vault link" }, "amem's policy could not be read or changed during the check. Nothing more was sent."); }
    if (!admitted) return { ...await stop("refused", "amem could not store the vault link, so nothing was sent."), issues: [unrecordable(preview.action === "link")] };
    return undefined;
  }

  private async send(preview: VmemPreview): Promise<Outcome> {
    const { item, saved, save, client, vault } = this.c, path = preview.path!, before = { ...saved };
    Object.assign(saved, { phase: "confirming", state: "unknown", rowHash: this.entry!.rowHash, startedAt: new Date(this.c.options.now()).toISOString() });
    if (item.values.linkTo !== undefined) saved.noteHash = preview.targetHash!;
    save();
    this.c.progress.now = true;
    const receipt = await client.confirm(this.request, { fingerprint: preview.fingerprint!, expectedRoot: vault.path }, path);
    if (receipt === "running") {
      this.unanswered = true;
      return { ...this.unknown([], "vmem did not finish in time. It was not stopped and may still write this note."), link: "unknown", path };
    }
    if (receipt !== "unreadable" && !receipt.ok && !receipt.applied) {
      // vmem wrote nothing in this call. An earlier unanswered one may still have: then only a read can tell.
      for (const key of Object.keys(saved) as (keyof VaultResultItem)[]) delete saved[key];
      Object.assign(saved, before); save();
      if (before.phase !== "pending") return this.unknown(receipt.issues, locked(receipt.issues) ?? "vmem refused the missing step.", path);
      const stale = receipt.issues.some(issue => issue.code === "V09" || issue.code === "VAULT_DRIFT");
      // The next confirm previews again, and asks for a new plan itself if that preview differs from this one.
      if (stale) return { ...this.notStarted("The vault changed between the preview and the confirm. Nothing was written for this note."), path, issues: receipt.issues };
      return { state: "refused", path, issues: receipt.issues, reason: locked(receipt.issues) ?? "vmem refused this note. Nothing was written for it.", next: [locked(receipt.issues) ? this.again : "amem vault-promote"] };
    }
    if (receipt !== "unreadable") { saved.phase = "confirmed"; if (receipt.hash !== null) saved.noteHash = receipt.hash; save(); }
    else this.ended = before.phase !== "confirming"; // an earlier unanswered vmem may still be there
    await this.readEntry();
    const outcome = await this.verify(path);
    return receipt === "unreadable" || outcome.state === "done" ? outcome : { ...outcome, issues: [...receipt.issues, ...outcome.issues ?? []] };
  }

  /**
   * Read note, link and log back. `linkedBefore`: this run found the entry linked and sent nothing.
   *
   * Without a receipt vmem may still be at work, so a missing part is then unknown. vmem 0.26.2 holds the vault's mutation.lock from before it
   * publishes the note until after it appends the log event, and records the link last. So once the note is there and the lock is gone, in that
   * order, a log event read after that is really missing. Before the note exists nothing can be shown: vmem may not have taken the lock yet.
   */
  private async verify(path: string | null, linkedBefore = false): Promise<Outcome> {
    const { item, saved, client, writes } = this.c, id = `mem:${item.id}`, vault = this.request.vault, open = this.open();
    const existing = item.values.linkTo !== undefined, planned = item.state === "already-linked" || linkedBefore, out: Outcome = { state: "unknown", path, issues: [] };
    const absent: VaultFieldState = open ? "unknown" : "failed";
    const link: VaultFieldState = this.entryUnread ? "unknown" : path !== null && this.entry?.links.includes(path) ? "ok" : absent;
    // Without amem's link the note's path is not known, so nothing can be said about the note.
    let note: VaultFieldState = path === null ? "unknown" : absent, missing = false, own = false;
    if (path !== null) try {
      const found = client.note(vault, path);
      missing = found === undefined;
      if (found) {
        own = existing || planned || found.promotedFrom === id;
        note = own ? "ok" : found.promotedFrom === undefined ? "unknown" : "failed";
        if (own && !planned) {
          if (saved.noteHash === undefined) out.hashCompared = false;
          // Until every part was verified once, only vmem's own text counts: amem cannot tell what a changed note said before.
          else if (saved.noteHash !== found.hash) { out.edited = true; if (saved.phase !== "verified") note = "failed"; }
        }
      }
    } catch (error) { note = "unknown"; out.issues!.push(codeOf(error)); }
    const busy = open && client.locked(this.c.vault.path), settled = !open || own && !busy;
    let log: VaultFieldState = "not-expected", count = 0, here = 0;
    if (!existing && !planned) try {
      const events = client.promotions(vault, item.id);
      count = events.paths.length;
      // Another path for this ID is another event: a note moved in the vault keeps its first line. A note that existed before the plan may have
      // been renamed since its event, so for that one any path counts.
      here = path === null || item.action === "link" ? count : events.paths.filter(entry => entry === path).length;
      log = here === 1 && count === 1 ? "ok" : count > 0 ? "failed" : events.complete && settled ? "failed" : "unknown";
      if (count === 1 && here === 0 && !events.complete) log = "unknown";
    } catch (error) { log = "unknown"; out.issues!.push(codeOf(error)); }
    Object.assign(out, { note, link, log });
    const fields = [note, link, log];
    if (fields.every(field => field === "ok" || field === "not-expected")) {
      out.state = planned ? "already-linked" : "done";
      if (!planned && saved.phase !== "verified" && writes) { saved.phase = "verified"; }
      return out;
    }
    if (path === null && link === "failed") return { ...out, state: "unknown", reason: "amem no longer has the link from this entry to its note, so the note's path is not known and the note was not checked.", next: [...(existing ? [] : [`vmem log grep ${quote(vault)} ${item.id} --type LEARN`]), this.recheck] };
    if (fields.includes("unknown")) {
      if (!open || out.issues!.length || this.entryUnread) return { ...out, state: "unknown", reason: "A part of the result could not be read.", next: [this.recheck] };
      return { ...out, state: "unknown", reason: `${busy ? VAULT_LOCKED : STILL_OPEN} Then run the confirm again; it does only the missing step.`, next: [this.recheck, this.again] };
    }
    out.state = fields.includes("ok") ? "partial" : "failed";
    const next: string[] = [], reasons: string[] = [], changed = note === "failed" && own;
    if (changed) reasons.push(existing ? "The linked note changed after the preview, so amem cannot confirm the content that was linked." : "The note was changed after vmem wrote it, so amem cannot confirm the original content. The change is kept.");
    else if (note === "failed") {
      reasons.push(missing ? "The note is no longer at its path." : "The note at this path was not made from this entry.");
      // A linked entry is no candidate any more, so a new plan cannot help: only the vault can get the note back.
      if (link === "ok") { reasons.push("Restore it in the vault, then check again."); next.push(this.recheck); }
      else if (saved.phase !== "verified") next.push(saved.phase === "confirming" && saved.noteHash === undefined ? this.again : "amem vault-promote");
    }
    if (link === "failed" && (note !== "failed" || changed) && saved.phase !== "verified") { reasons.push("The note exists, but its link in amem is missing."); next.push(this.again); }
    else if (link === "failed") reasons.push("amem has no link from this entry to that note.");
    if (log === "failed" && count > 1) reasons.push(`The vault log has ${count} events for this entry; one is expected. amem removes none.`);
    else if (log === "failed" && count === 1 && here === 0) reasons.push("The vault log has an event for this entry, but for another path.");
    else if (log === "failed" && own) {
      reasons.push("The vault log has no event for this note. amem does not write it. Check first, and only if no line is shown, add it once:");
      next.push(`vmem log grep ${quote(vault)} ${item.id} --type LEARN`, `vmem log append ${quote(vault)} LEARN ${quote(item.values.logProject ?? "-")} ${id} ${quote(`promoted: ${this.entry?.kind ?? "note"}`)} --dest ${quote(path!)}`, this.recheck);
    }
    return { ...out, reason: reasons.join(" "), next: next.length ? next : [this.recheck] };
  }

  /** Something was sent, no receipt was saved, and this run did not see that vmem end. */
  private open(): boolean { return this.c.saved.phase === "confirming" && !this.ended; }
  /** A plan that can go no further, while the vmem it started may still be at work: never "nothing was written". */
  private stillOpen(reason: string, path: string | null): Outcome {
    return { ...this.unknown([], `${reason} ${STILL_OPEN} If the entry is still listed by amem vault-promote then, make a new plan.`, path), link: this.entry?.links.length ? "ok" : "unknown", next: [this.recheck, "amem vault-promote"] };
  }
  private preview(): VmemPreview | { issue: VmemIssue } { try { return this.c.client.preview(this.request); } catch (error) { return { issue: codeOf(error) }; } }
  private newPlan(state: "changed" | "not-started" | "refused", reason: string): Outcome { return { state, reason, next: ["amem vault-promote"] }; }
  private unknown(issues: VmemIssue[], reason: string, path: string | null = null): Outcome {
    return { state: "unknown", note: "unknown", link: this.entryUnread ? "unknown" : this.entry?.links.length ? "ok" : "failed", log: this.c.item.values.linkTo === undefined ? "unknown" : "not-expected", path, issues, reason, next: [this.recheck, this.again] };
  }
}
/** What to do about a lock vmem reports. amem never removes one. */
function locked(issues: readonly VmemIssue[]): string | undefined {
  const issue = issues.find(entry => entry.code === "LOCKED");
  if (!issue) return undefined;
  return issue.message.includes("registry") ? "vmem's registry lock (config.lock) is held. Wait for other vmem commands; if none is running, run vmem recover."
    : VAULT_LOCKED;
}
