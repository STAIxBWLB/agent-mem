import { displayText } from "./brief-capture.ts";
import { briefHeader, unavailableBrief, type BriefResult } from "./brief-result.ts";
import { parseRecordLines } from "./hook-record.ts";
import { resolveAlias } from "./memory/aliases.ts";
import { readCaptureSessionSnapshot } from "./memory/capture-export.ts";
import { configuredPolicyOptions, loadAmemConfig, policyVersionReader, repoConfigRoot } from "./memory/config.ts";
import { hookSettings } from "./memory/hook-settings.ts";
import { projectState } from "./memory/lifecycle.ts";
import { createStandalonePolicy } from "./memory/policy.ts";
import { stripPrivateDeep } from "./memory/private-spans.ts";
import { memoryProjectKey } from "./memory/project.ts";
import { assertNoPendingPurge } from "./memory/purge-intent.ts";

export interface HandoffCheckpoint {
  task: { id: string; title: string; acceptanceCriteria: readonly string[] };
  decisions?: readonly string[];
  files: readonly { path: string; commit: string }[];
  openQuestions: readonly string[];
  nextStep: string;
  captureThrough?: number;
}
export interface HandoffBriefOptions {
  base: string;
  cwd: string;
  project: string;
  session: string;
  allowed: () => boolean;
  checkpoint: HandoffCheckpoint;
}

type Source = "caller-supplied" | "capture";
type Text = { text: string; source: Source };
type File = { path: string; commit?: string; source: Source };
const CALLER = "caller-supplied";
export const HANDOFF_BRIEF_BYTES = 4096;
// ponytail: cap each section at 64 items. A larger handoff needs a paged source contract.
const MAX_ITEMS = 64;
const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);

export function buildHandoffBrief(options: HandoffBriefOptions): BriefResult {
  try {
    if (options.allowed() !== true) return unavailableBrief();
    const { base, cwd, session } = options;
    const project = resolveAlias(base, options.project);
    if (projectState(base, options.project) !== "active" ||
      resolveAlias(base, memoryProjectKey(cwd, { repositoryIsolation: true, strictGitErrors: true })) !== project)
      return unavailableBrief();
    assertNoPendingPurge(base);
    const policyVersion = policyVersionReader(() => base, cwd), version = policyVersion();
    const policy = createStandalonePolicy(configuredPolicyOptions(base, cwd));
    const readBudget = () => {
      const setting = hookSettings(base), bytes = setting("brief.handoff_bytes", HANDOFF_BRIEF_BYTES);
      return Math.min(bytes, loadAmemConfig(base, repoConfigRoot(cwd)).config.briefBytes ?? bytes);
    };
    const budget = readBudget();
    const { checkpoint } = options;
    const coverage: BriefResult["coverage"] = { curated: "unavailable", work: "complete", capture: "complete" };
    function screen(value: string, limit: number, section: "work" | "capture"): string | undefined {
      if (typeof value !== "string" || value.length > 4096) { coverage[section] = "partial"; return; }
      const clean = stripPrivateDeep(value);
      if (!clean.trim() || !policy.screenStandalone(clean)) { coverage[section] = "partial"; return; }
      const display = displayText(clean, limit);
      if (display.partial || clean !== value) coverage[section] = "partial";
      if (!policy.screenStandalone(display.text)) { coverage[section] = "partial"; return; }
      return display.text;
    }
    function pathFor(value: string, section: "work" | "capture"): string | undefined {
      const clean = screen(value, 400, section);
      if (!clean || clean !== value || /[\\]/.test(clean) || clean.split("/").some(part => !part || part === "." || part === "..")) {
        coverage[section] = "partial";
        return;
      }
      return clean;
    }
    function bounded<T>(items: readonly T[]): readonly T[] {
      if (items.length > MAX_ITEMS) coverage.work = "partial";
      return items.slice(0, MAX_ITEMS);
    }
    const task = {
      source: CALLER, id: screen(checkpoint.task.id, 128, "work"), title: screen(checkpoint.task.title, 384, "work"),
      acceptanceCriteria: [] as Text[],
    };
    const next = screen(checkpoint.nextStep, 384, "work");
    const payload = {
      schema: "agent-mem.handoff-brief/v1", task, decisions: [] as Text[], files: [] as File[],
      openQuestions: [] as Text[], nextStep: next === undefined ? null : { text: next, source: CALLER },
    };
    const capturedDecisions = new Set<string>(), capturedFiles = new Set<string>();
    const proved = readCaptureSessionSnapshot(base, project, session, checkpoint.captureThrough, (row, paths) => {
      if (row.subagent || row.event !== "Record" && !TOOL_EVENTS.has(row.event)) return;
      if (!policy.screenStandalone(stripPrivateDeep({ ...row, paths }))) { coverage.capture = "partial"; return; }
      if (row.event === "Record") {
        const { records, drops, incomplete } = parseRecordLines(row.excerpt), record = records[0];
        if (incomplete || !record || records.length !== 1 || Object.keys(drops).length || record.line !== row.excerpt ||
          JSON.stringify(record.anchors) !== JSON.stringify(paths)) { coverage.capture = "partial"; return; }
        if (record.kind !== "decision") return;
        const value = screen(record.text, 384, "capture");
        if (!value) return;
        capturedDecisions.delete(value);
        capturedDecisions.add(value);
        if (capturedDecisions.size > MAX_ITEMS) {
          capturedDecisions.delete(capturedDecisions.values().next().value!);
          coverage.capture = "partial";
        }
      } else for (const path of paths) {
        const value = pathFor(path, "capture");
        if (!value || capturedFiles.has(value)) continue;
        if (capturedFiles.size >= MAX_ITEMS) { coverage.capture = "partial"; break; }
        capturedFiles.add(value);
      }
    });
    if (!proved) coverage.capture = "unavailable";
    const context = () => briefHeader(coverage) + "\n" + JSON.stringify(payload);
    // Reserve space for the longest possible coverage header before adding an item.
    const maxHeader = Buffer.byteLength(briefHeader(unavailableBrief().coverage)) + 1;
    if (maxHeader + Buffer.byteLength(JSON.stringify(payload)) > budget) {
      coverage.work = "partial";
      // Allow for the three JSON strings and up to two serialized bytes per display byte.
      const envelope = { ...payload, task: { ...task, id: "", title: "" }, nextStep: { text: "", source: CALLER } };
      const limit = Math.max(0, Math.floor((budget - maxHeader - Buffer.byteLength(JSON.stringify(envelope))) / 6));
      const clip = (value: string | undefined) => value === undefined ? undefined : screen(value, limit, "work") || undefined;
      task.id = clip(task.id);
      task.title = clip(task.title);
      const step = clip(next);
      payload.nextStep = step === undefined ? null : { text: step, source: CALLER };
    }
    function add<T>(items: T[], item: T, source: Source): void {
      items.push(item);
      if (maxHeader + Buffer.byteLength(JSON.stringify(payload)) <= budget) return;
      items.pop();
      if (source === CALLER) coverage.work = "partial"; else coverage.capture = "partial";
    }
    function addText(items: Text[], value: string, source: Source): void {
      if (!items.some(item => item.text === value)) add(items, { text: value, source }, source);
    }
    for (const criterion of bounded(checkpoint.task.acceptanceCriteria)) {
      const value = screen(criterion, 384, "work");
      if (value) addText(task.acceptanceCriteria, value, CALLER);
    }
    if (proved) for (const value of [...capturedDecisions].reverse()) addText(payload.decisions, value, "capture");
    for (const decision of bounded(checkpoint.decisions ?? [])) {
      const value = screen(decision, 384, "work");
      if (value) addText(payload.decisions, value, CALLER);
    }
    const files = new Map<string, File>();
    if (proved) for (const path of capturedFiles) files.set(path, { path, source: "capture" });
    for (const file of bounded(checkpoint.files)) {
      const path = pathFor(file.path, "work"), commit = screen(file.commit, 64, "work");
      if (path && commit && commit === file.commit && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) {
        files.set(path, { path, commit, source: CALLER });
      } else coverage.work = "partial";
    }
    for (const path of [...files.keys()].sort()) {
      const file = files.get(path)!;
      add(payload.files, file, file.source);
    }
    for (const question of bounded(checkpoint.openQuestions)) {
      const value = screen(question, 384, "work");
      if (value) addText(payload.openQuestions, value, CALLER);
    }
    assertNoPendingPurge(base);
    if (options.allowed() !== true || policyVersion() !== version || readBudget() !== budget ||
      resolveAlias(base, options.project) !== project ||
      projectState(base, options.project) !== "active") return unavailableBrief();
    const output = context(), tokens = Buffer.byteLength(output);
    return tokens > budget ? unavailableBrief() : {
      context: output, tokens, partial: coverage.work !== "complete" || coverage.capture !== "complete", coverage,
    };
  } catch { return unavailableBrief(); }
}
