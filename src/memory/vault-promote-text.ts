import { Report } from "@staix/cli-output";
import { PLAIN, singleLine, type Style } from "./style.ts";
import type { VaultResultReport } from "./vault-confirm.ts";
import type { VaultListing, VaultPlanItem, VaultPlanReport } from "./vault-promote.ts";

interface RenderOptions { columns?: number }
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const frame = (s: Style, state: string, opts: RenderOptions) => new Report(opts.columns ?? 80, s.ascii, { sanitize: singleLine }).header("amem", "Vault promote", state);
const done = (report: Report, s: Style) => report.render(s.color).join("\n");
const choices = (values: readonly string[]) => values.length ? `${values.slice(0, 30).join(", ")}${values.length > 30 ? ` and ${values.length - 30} more (use --json)` : ""}` : "none";
/** Existing notes vmem offers for a link: possible duplicates and matches from its canonical tables. */
const offered = (item: VaultPlanItem) => [...new Set([...item.possibleDuplicates, ...item.choices.filter(choice => choice.startsWith("link-existing ")).map(choice => choice.slice("link-existing ".length))])];
const RETENTION = "The original notes stay in amem. Capture retention does not change.";

export function vaultListingText(listing: VaultListing, s: Style = PLAIN, opts: RenderOptions = {}): string {
  const report = frame(s, plural(listing.candidates.length, "candidate"), opts);
  if (listing.skipped?.length) {
    report.section("Skipped projects", String(listing.skipped.length));
    for (const row of listing.skipped) report.bullet("warn", `${row.project}: ${row.cause}. ${row.remedy}`);
  }
  if (listing.candidates.length) {
    const crossed = new Set(listing.candidates.map(row => row.project)).size > 1;
    report.section("Candidates", String(listing.candidates.length));
    report.table([...(crossed ? ["Project"] : []), "ID", "Kind", "Date", "Title"], listing.candidates.map(row => [...(crossed ? [row.project] : []), row.prefix, row.kind, row.at.slice(0, 10), row.title ?? "(untitled)"]), crossed ? 4 : 3);
    if (!crossed) report.note(`Project: ${listing.candidates[0]!.project}`);
  }
  report.section("Vaults", String(listing.vaults.length));
  for (const vault of listing.vaults) {
    report.bullet(vault.eligible ? "ok" : "absent", `${vault.id}: ${vault.eligible ? "accepts writes" : vault.kind === "org" ? "organization vault, not available here" : "read-only"}`);
    report.kv([["Domains", choices(vault.domains)], ["Registry", vault.registry ?? "none"]], 4);
  }
  if (listing.suggested) {
    report.section("Suggestion");
    report.kv([["Vault", `${listing.suggested.vault} (${listing.suggested.source})`], ["Topics", listing.suggested.topics ? choices(listing.suggested.topics) : "vmem could not list them"]]);
  }
  if (listing.candidates.length) {
    report.section("Next");
    report.note("Preview the notes you choose. Give every value yourself; suggestions are never filled in:");
    if (listing.allProjects) report.note("One preview takes notes of one project. Name it with --project, using the key shown above.");
    report.next(`amem vault-promote${listing.allProjects ? " --project <key>" : listing.project === undefined ? "" : ` --project ${shellWord(listing.project)}`} --select <id>,<id> --vault <vault> --domain <domain> --topics <topic> --log-project <id>`);
    report.note("vmem cannot list or check log projects at preview. Take the ID from the vault's registry file, or use - for no project.");
  }
  return done(report, s);
}

const shellWord = (value: string) => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
const MARK = { ready: "ok", "already-linked": "absent", "needs-choice": "warn", refused: "fail" } as const;
function itemLines(report: Report, item: VaultPlanItem): void {
  report.bullet(MARK[item.state], `${item.prefix} ${item.state}: ${item.title ?? "(untitled)"}`);
  const v = item.action === "link" ? {} : item.values; // an existing note uses none of them
  report.kv([["ID", item.id], ["Project", item.project], ["Action", item.state === "already-linked" ? "none, already linked" : item.action === "link" ? "link an existing note" : "create a note"], ["Path", item.path ?? "none"],
    ...(v.domain ? [["Domain", v.domain] as const] : []), ...(v.topics ? [["Topics", v.topics.join(", ")] as const] : []), ...(v.type ? [["Type", v.type] as const] : []),
    ...(v.logProject ? [["Log project", `${v.logProject} (unverified)`] as const] : []),
    ...(offered(item).length ? [["Similar notes", choices(offered(item))] as const] : []),
    ...(item.conflictsWith.length ? [["Conflicts", `same path or title as ${item.conflictsWith.join(", ")}`] as const] : [])], 4);
  for (const issue of item.issues) report.bullet(issue.severity === "error" ? "fail" : "warn", `${issue.code}: ${issue.message}${issue.path !== undefined && issue.path !== item.path ? ` (${issue.path})` : ""}`, true);
  if (item.otherWarnings) report.note(`${plural(item.otherWarnings, "warning")} about other notes in the vault not shown.`);
  if (item.state === "refused" && item.issues.some(issue => issue.code === "V04" && /\bstem\b/.test(issue.message))) report.note(`Give the note a file name with --item ${item.prefix}:stem=<name>.`);
  const p = item.prefix, taken = item.issues.some(issue => issue.code === "V08" && issue.severity === "error");
  if (item.conflictsWith.length && item.action === "link") report.note(`Another selected note uses the same vault note. Leave one out, or link this one to another note with --item ${p}:action=link:<note>.`);
  else if (item.conflictsWith.length) report.note(`If only the path is the same, give one of them another file name with --item ${p}:stem=<name>. vmem never creates two notes with the same title, so then leave one out.`);
  // An error-level V08 is a refusal: choosing create again would get the same answer.
  else if (taken) report.note(`vmem will not create this note, because one with this file name or title exists. Link that note with --item ${p}:action=link:<note>, or leave this one out. If only the file name is taken, use --item ${p}:stem=<name>.`);
  // For an existing note the issue above already names the one option that is left.
  else if (item.state === "needs-choice" && item.action === "create") report.note(`Choose with --item ${p}:action=create or --item ${p}:action=link:<note>.`);
}

export function vaultPlanText(plan: VaultPlanReport, s: Style = PLAIN, opts: RenderOptions = {}): string {
  const report = frame(s, plan.state === "ready" ? "preview ready" : "preview not ready", opts);
  if (plan.vault) { report.section("Vault"); report.kv([["Vault", plan.vault.id], ["vmem", plan.vmemVersion], ["Registry", plan.vault.registry ?? "none"]]); }
  if (plan.problems.length) {
    report.section("Missing or invalid values", String(plan.problems.length));
    for (const problem of plan.problems) {
      report.bullet("fail", `${problem.value}: ${problem.message} (${plural(problem.items.length, "note")})`);
      report.kv([["Notes", problem.prefixes.join(", ")], ...(problem.choices ? [["Choices", choices(problem.choices)] as const] : []), ...(problem.source ? [["Source", problem.source] as const] : [])], 4);
    }
  }
  if (plan.items.length) {
    report.section("Notes", String(plan.items.length));
    for (const item of plan.items) itemLines(report, item);
    if (plan.items.some(item => item.text !== null)) report.note("Use --json to read the full text of each new note.");
    if (plan.items.some(item => item.values.logProject !== undefined)) report.note("The log project is unverified: vmem checks it only when it writes the note.");
  }
  report.section("Result");
  if (plan.planId) { report.kv([["Plan", plan.planId], ["Expires", plan.expiresAt]]); report.note("To write exactly these notes:"); report.next(`amem vault-promote --confirm ${plan.planId}`); }
  else report.note("No plan was saved. Correct the values above and preview again.");
  report.note("Nothing was written to the vault, its log or the vault links.");
  report.note(RETENTION);
  return done(report, s);
}

const RESULT_MARK = { done: "ok", "already-linked": "absent", partial: "warn", unknown: "warn", "not-started": "absent", changed: "warn", refused: "fail", failed: "fail" } as const;
const OVERALL = { complete: "complete", partial: "partly done", unknown: "state unknown", "not-written": "nothing written" } as const;
const LINE = { ok: "ok", failed: "failed", "not-expected": "not expected", unknown: "unknown" } as const;
/** `--confirm` and `--result`: the same report object as `--json`. */
export function vaultResultText(result: VaultResultReport, s: Style = PLAIN, opts: RenderOptions = {}): string {
  const report = frame(s, OVERALL[result.state], opts);
  report.section("Plan"); report.kv([["Plan", result.planId], ["Vault", result.vault], ["vmem", result.vmemVersion]]);
  report.section("Notes", String(result.items.length));
  for (const item of result.items) {
    report.bullet(RESULT_MARK[item.state], `${item.prefix} ${item.state}: ${item.title ?? "(untitled)"}`);
    report.kv([["ID", item.id], ["Action", item.action === "link" ? "link an existing note" : "create a note"], ["Path", item.path ?? "none"],
      ["Note", `${LINE[item.note]}${item.edited ? ", changed after it was written" : item.hashCompared === false ? ", found by its origin; its content could not be compared" : ""}`], ["Link", LINE[item.link]], ["Log", LINE[item.log]]], 4);
    for (const issue of item.issues) report.bullet(issue.severity === "error" ? "fail" : "warn", `${issue.code}: ${issue.message}`, true);
    if (item.reason) report.note(item.reason);
    for (const command of item.next ?? []) report.next(command);
  }
  report.section("Result");
  report.note(`${result.items.filter(item => item.state === "done" || item.state === "already-linked").length} of ${plural(result.items.length, "note")} complete.${result.checkedOnly ? " This was a check only: the command itself wrote nothing." : ""}`);
  report.note(RETENTION);
  return done(report, s);
}
