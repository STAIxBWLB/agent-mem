import { currentSuccessorBinding } from "./memory/purge-rebind.ts";
import { remotePurgeRefusalForMarkedSession } from "./memory/purge-remote-refusal.ts";
import { markedLocalPurgeWriterRefusal } from "./memory/purge-writer-refusal.ts";
import { parseRecordLines } from "./hook-record.ts";
import { commandFirst, compiledBuild, npmRemedy, RELEASE_NPM_REMEDY } from "./compiled-build.ts";
import { assertFormatFloor, compiledPackageVersion } from "./memory/formats.ts";
import { placementRuntimeRefusal, readPlacementRuntimeMarkers } from "./memory/sync-placement-guard.ts";
import { readActivePlacementBinding } from "./memory/sync-placement-active.ts";
import { activatePublicPruneView } from "./memory/public-prune-activation.ts";
import { AgentReadAmbiguous, AgentReadFailure, AgentUsageError, agentCliRead, agentVaultCandidates } from "./cli-agent-reads.ts";
import { cliAttribution, withCliAttribution } from "./memory/cli-attribution.ts";
import { createHash, randomUUID } from "node:crypto";
import type { Writable } from "node:stream";
import { buildIntentBrief } from "./memory/intent-brief.ts";
import { prepareWorkBriefCache } from "./work-brief-preparation.ts";
import { proposeConsolidation } from "./memory/consolidate.ts";
import { recordCaptureLookup, recordSourceCheck, recordWindow } from "./memory/record-candidates.ts";
import { createIntentBriefSource, recallViewIsLive } from "./memory/recall.ts";
import { createRecallStalenessProbe } from "./memory/recall-staleness.ts";
import { recordMemoryUse } from "./memory/use-telemetry.ts";
import { DecayApplyError, UNUSED_INJECTION_REASON } from "./memory/decay-review.ts";
import { createMemoryMcp } from "./mcp-memory.ts";
import { safeProfileLockMessage } from "./memory/profile-lock-diagnostic.ts";
import { PLACEMENT_CHECKPOINT_PENDING_MESSAGE } from "./memory/sync-placement-journal-format.ts";
import { MCP_TOOLS, serveMcp, writeConfirmed } from "./mcp.ts";
import { MCP_SESSION_ENV, mcpSessionOptions, stdioMcpSessionOptions } from "./mcp-session.ts";
import { createStandalonePolicy, MAX_STRING_BYTES, screenDoctorRead } from "./memory/policy.ts";
import { configuredPolicy, configuredPolicyOptions, loadAmemConfig, policyVersionReader, repoConfigRoot } from "./memory/config.ts";
import { deterministicRowScreen } from "./memory/sync-screen.ts";
import { VaultPromoteRefusal } from "./memory/vmem-client.ts";
import { vaultCandidates, vaultCandidatesText, vaultCandidatesAllText } from "./memory/vault.ts";
import type { IngestKind, IngestReceipt } from "./ingest.ts";
import { KIMI_DISCOVERY_HINTS, kimiRetry } from "./memory/kimi-ingest.ts";
import { importClaudeMemCapture, importClaudeMemWorkState } from "./memory/import.ts";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { types } from "node:util";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { captureSessionKey } from "./memory/capture-input.ts";
import { originLine, originRecheck } from "./memory/candidate-origin.ts";
import { readDeadline, withReadDeadline } from "./memory/read-deadline.ts";
import { CONFIGURED_LIMIT, newReadDeadline, strictSettings } from "./memory/wait-settings.ts";
import { NOTE_EXPIRY } from "./memory/note-expiry.ts";
import { CALL_BUSY_MESSAGE, CallBusyError, MemoryStore, RecallBusyError, rawStoreLock, readContention, machineId, openExistingShardStore, openShardStore, type StoreOptions } from "./memory/store.ts";
import { CLI_MEMORY_RENDER } from "./memory/style.ts";
import { rawMemoryCommand, rawGoalCommand, claudeMemImportText } from "./memory/commands.ts";
import { memoryProjectKey } from "./memory/project.ts";
import { CandidateStore, candidateInputId, candidateTargetRevision, type CandidateFilter } from "./memory/candidates.ts";
import { candidateOverlaps, candidateOverlapsBatch } from "./memory/candidate-overlaps.ts";
import { openCuratedForRead, openCuratedForReadExact, openCuratedForReadWithUserFallback } from "./memory/curated-read.ts";
import { DECAY_DAYS_ERROR, DECAY_IDS_ERROR, normalizeDecayIds, validDecayWindow } from "./memory/decay-input.ts";
import { aliasedKeys, AliasLogError, appendAlias, appendUnalias, listAliases, PlacementRealmRefusal, readShardedSelection, resolveAlias, shardDir } from "./memory/shard.ts";
import { compareProjectKeys } from "./memory/project-compare.ts";
import { projectComparisonText } from "./memory/project-compare-text.ts";
import { curatedCount, projectTransition, recordKeepSeparate, rootsLogPath, transitionKey } from "./memory/roots.ts";
import { capacityReport } from "./memory/capacity.ts";
import { capacityText, capacityApplyText, capacitySplitText } from "./memory/capacity-text.ts";
import { CaptureStore, readCaptureConfigFile, type CaptureConfig } from "./memory/capture.ts";

import { COMMANDS, CommandUsageError, commandHelp, commandPath, parseCommand, usageLine } from "./commands-table.ts";
import { completionScript } from "./completion.ts";
import { memoryHome, resolveMemoryHome } from "./memory/home.ts";
import { formatProcessTable, memoryGitEnv, memoryGitSync, realPath } from "./memory/platform.ts";
import { RemoteRealmRefusal } from "./memory/sync-placement-remote-refusal.ts";
import { placementSyncBoundMessage, placementSyncBoundReceipt } from "./memory/sync-placement-bound.ts";
import { inspectionBoundReceipt } from "./memory/inspection-bound.ts";
import { hashJSON, readSelector, resolveProfile } from "./memory/generation.ts";
import { migrate } from "./memory/migrate.ts";
import { migrationText } from "./memory/migrate-text.ts";
import { migrateShards, shardMigrationStatus } from "./memory/shard-migration.ts";
import { shardMigrationText } from "./memory/shard-migration-text.ts";
import { applyPrune, planPrune, PRUNE_PLAN_MAX_BYTES, type PruneStorePort } from "./memory/prune.ts";
import { PRUNE_CUTOFF_ERROR, validPruneCutoff } from "./memory/prune-input.ts";
import { pruneText } from "./memory/prune-text.ts";
import { type CatalogScanOptions, readCatalogFresh } from "./memory/catalog.ts";
import { appendLifecycle, assertProjectActive, projectState } from "./memory/lifecycle.ts";
import { runGc } from "./memory/gc.ts";
import { gcText } from "./memory/gc-text.ts";
import { usageReport, usageText } from "./memory/usage.ts";
import * as reports from "./memory/report-text.ts";
import { exportProject, exportReadOnlyProjectJsonl, readOnlyProjectExportLines, READ_ONLY_PROJECT_EXPORT_MAX_ROWS, type ProjectExportFormat } from "./memory/project-export.ts";
import { importProject } from "./memory/project-import.ts";
import { importExternalMemory, type ExternalMemorySource } from "./memory/external-import.ts";
import { forgetNearby } from "./memory/forget-nearby.ts";
import { searchAllProjects, vaultCandidatesAll } from "./memory/cross-project.ts";
import { requireShard } from "./memory/curated-read.ts";
import { appendGitattributes, appendRepoLine, boundRepoRoot, planGitattributes, planRepoPromotion, readRepoScope, repoLogIgnored, repoLogPath, repoReadPolicy, repoVisibility } from "./memory/repo-scope.ts";
import type { Visibility } from "./memory/sync.ts";
import { readToolRetentionFile, writeCaptureWindowsFile } from "./memory/capture-windows.ts";
import { applySplit, previewSplit } from "./memory/capacity-split.ts";
import { withSettingsScope } from "./memory/settings-scope.ts";
import { strictAuthoredFloorDays } from "./memory/settings-file.ts";
import { parseKs } from "./memory/eval.ts";
import { evalText } from "./memory/eval-text.ts";
import { unrankedScoreDetails } from "./memory/search-score.ts";
import { builtinSet, evalSeeded, evalStore, FIXTURE_PATH, readEvalSet } from "./memory/eval-fixture.ts";
import { CAPTURE_EVICTION_PAUSED, candidateLifecycle, captureSettingsFrom, ignoredSettingsWarning, machineSettings, MemorySettingsError, readCaptureSettings, readSettingValues, reviewSettings } from "./memory/settings-file.ts";
import { candidateDueWindow, markShown, pendingSummary } from "./memory/candidate-pending.ts";
import { buildNote, FAIL_TEMPLATE, hasFailLabel, noteAdd, parseFailTemplate, type FailFields } from "./memory/note-add.ts";
import { runEditor } from "./memory/editor.ts";
import { listAgyReceiptLocations } from "./setup-drift.ts";
import { PURGE_INTENT_FILE, PURGE_REMOTE_MOVE, purgePending, purgePublicationRefusal } from "./memory/purge-intent.ts";
import { doctorReport } from "./memory/doctor.ts";
import { doctorText } from "./memory/doctor-text.ts";
import { statusText, type StatusView } from "./memory/status-text.ts";
import { asciiMarkers, errorLine, errorSpans, EXIT, markerCell, paint, Report, resolveColor, streamEnv } from "@staix/cli-output";
import { style, facts, label, memoryRecordText, memoryScoresText, memoryTableText, PLAIN, singleLine, wordedKey, type Style } from "./memory/style.ts";
import { endLikeSignal, nextSyncAt, readSyncState, recordSyncAttempt, remoteConfigured, syncDue, stopSignal, syncCliWriterRefused, syncDueResume, syncSettings, syncStopCause, usableState, syncIfDueDeadline, type StopCause } from "./memory/sync-cadence.ts";

const VERSION = compiledPackageVersion() ?? (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
export interface CliOutputReceipt { project: string; ids: readonly string[]; rendered(): boolean }
export interface CliContext {
  /** Prepared output metadata only. Invoke rendered only after the output writer succeeds. */
  onOutputReady?: (receipt: CliOutputReceipt) => void;
  onExitCode?: (code: number) => void;
  writeProjectExportLine?: (line: string) => Promise<void>;
  cwd?: string; env?: Readonly<Record<string, string | undefined>>; stdinTTY?: boolean;
  /** Narrow seam for deterministic fixtures standing in for `gh` (#15 T4): the CLI always uses the native remote visibility check. */
  visibility?: (url: string) => Promise<Visibility>;
  /** Legacy setup fixture seam; explicit apply/undo flags no longer prompt. */
  setupConfirm?: (plan: import("./setup.ts").SetupPlan) => Promise<boolean>;
  /** Narrow seams for `amem note add` and `amem review walk`; each defaults to the real terminal. Fixtures stand in for the person at the keyboard. */
  prompt?: (question: string) => string | null | Promise<string | null>;
  /** Where `review walk` prints each candidate BEFORE it asks about it; defaults to stdout, which must then be a terminal. A fixture that supplies this stands in for the terminal. */
  write?: (text: string) => void;
  /** Whether stdout is a terminal, for the real stdout only (default `process.stdout.isTTY`). */
  stdoutTTY?: boolean;
  edit?: (initial: string) => string | Promise<string>;
  /** Where `sync --progress` writes (default process.stderr) and whether that is a terminal; fixtures stand in for both. */
  stderr?: (text: string) => void; stderrTTY?: boolean;
  /** Test seams for `amem formats raise`: the process table (`pid args` lines; default `ps -axo pid=,args=`) and the clock that dates the record. */
  processTable?: () => string; now?: () => number; embeddedAmem?: (dir: string) => boolean;
  /** Test seam: the `sync --if-due` deadline in milliseconds (the CLI always uses 30 seconds). */
  syncDeadlineMs?: number;
  /** Called with the signal name when a person's signal ended `sync --if-due`, after its handlers are removed. `main` re-raises it once the output is written; absent, nothing happens. */
  onPersonStop?: (signal: string) => void;
  stdin?: () => string;
}

/** Candidate and note text came from an agent or the person, and goes to a terminal: flatten control characters (an ANSI escape included) and bound it. */
const terminalSafe = (value: string, max = 600): string => { const flat = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/ {2,}/g, " ").trim(); return flat.length > max ? `${flat.slice(0, max)}...` : flat; };
/** Every value given for a repeatable flag, in order (`parseCommand` keeps only the last). */
function repeated(argv: readonly string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === flag) { const value = argv[++i]; if (value !== undefined && !value.startsWith("--")) out.push(value); }
    else if (token.startsWith(`${flag}=`)) out.push(token.slice(flag.length + 1));
  }
  return out;
}
/** Narrow descriptor seam for deterministic race fixtures; the CLI always uses the native implementation. */
export interface PrunePlanFileIO {
  open(path: string, flags: number): number;
  stat(fd: number): { size: number; isFile(): boolean };
  read(fd: number, buffer: Buffer, offset: number, length: number, position: number): number;
  close(fd: number): void;
}
const planFileIO: PrunePlanFileIO = {
  open: (path, flags) => openSync(path, flags), stat: fd => fstatSync(fd),
  read: (fd, buffer, offset, length, position) => readSync(fd, buffer, offset, length, position), close: fd => closeSync(fd),
};

/** Open once: pathname replacement cannot redirect the read and growth cannot exceed the fixed byte budget. */
export function readPrunePlanFile(path: string, io: PrunePlanFileIO = planFileIO, maximum = PRUNE_PLAN_MAX_BYTES): string {
  try {
    const fd = io.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = io.stat(fd);
      if (!before.isFile() || !Number.isSafeInteger(before.size) || before.size < 0 || before.size > maximum) throw new Error();
      const data = Buffer.alloc(maximum + 1);
      let length = 0;
      while (length < data.length) {
        const n = io.read(fd, data, length, data.length - length, length);
        if (!Number.isSafeInteger(n) || n < 0 || n > data.length - length) throw new Error();
        if (n === 0) break;
        length += n;
      }
      if (length > maximum) throw new Error();
      const after = io.stat(fd);
      if (!after.isFile() || after.size !== before.size || length !== before.size) throw new Error();
      return new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, length));
    } finally { io.close(fd); }
  } catch { throw new Error("prune plan unavailable or oversized"); }
}

/** Honest native-shell defaults, matching every marker detectCliIdentity treats as non-console (invalid included). */
export function agentMarked(env: Readonly<Record<string, string | undefined>>): boolean {
  return ["AGENTHUB_PEER_ID", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "PI_SESSION_ID"].some(key => env[key] !== undefined);
}

/** #217 PR2: pure checks only (no home, source or store access), so a bad invocation is refused before anything is read. */
function assertSpoolReplayArguments(path: readonly string[], options: Record<string, unknown>): void {
  if (path[1] !== "replay") throw new AgentUsageError("usage: amem spool replay [--json] [--source <absolute dir>] | amem spool replay --apply --plan <file>");
  const apply = options["--apply"] === true, planFile = options["--plan"], source = options["--source"];
  if (apply && typeof planFile !== "string") throw new AgentUsageError("spool replay --apply needs --plan <saved preview>; run `amem spool replay --json > plan.json` first");
  if (!apply && planFile !== undefined) throw new AgentUsageError("--plan is only used with --apply; drop it to preview, or add --apply to apply it");
  if (apply && source !== undefined) throw new AgentUsageError("--source is fixed by the saved plan; drop --source when applying");
  if (options["--confirm-unverifiable"] === true && !apply) throw new AgentUsageError("--confirm-unverifiable only applies with --apply --plan; preview first, review the mappings, then apply");
  if (typeof planFile === "string" && (!planFile || planFile.includes("\0"))) throw new AgentUsageError("--plan is empty or contains a NUL byte; pass the saved preview's path");
  if (source !== undefined) {
    if (typeof source !== "string" || !source || source.includes("\0")) throw new AgentUsageError("--source is empty or contains a NUL byte; pass an absolute path to a private directory");
    if (!isAbsolute(source)) throw new AgentUsageError("--source is a relative path; pass the absolute path of the parked directory");
  }
}
/** Realm admission receipts name hashes and counts only; the project key is the caller's own argument. */
function resolveAdmissionProject(home: string, cwd: string, input: string): string {
  if (input === ".") {
    try {
      const directory = realPath(cwd);
      const git = memoryGitSync(["-C", directory, "rev-parse", "--git-dir"], {
        encoding: "utf8", env: memoryGitEnv(process.env, { repositoryIsolation: true }),
      });
      if (git.status !== 0 || !git.stdout.trim()) throw new Error("Git project unavailable");
      return resolveAlias(home, memoryProjectKey(directory, { strictGitErrors: true, repositoryIsolation: true }));
    } catch (error) {
      if (error instanceof AliasLogError) throw error;
      throw new AgentUsageError("--admit . requires a readable Git project in the current directory. Run from that project or pass its canonical project key.");
    }
  }
  if (!input || /^(?:\.\.?(?:[/\\]|$)|[/\\]|[a-z]:[/\\])/i.test(input)) {
    throw new AgentUsageError("--admit requires a canonical project key. Run from the project and use --admit . to resolve it.");
  }
  if (/^github\.com\//i.test(input) && input !== input.toLowerCase()) {
    const hint = /^github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(input) ? input.toLowerCase() : "github.com/<owner>/<repo>";
    throw new AgentUsageError(`--admit requires a lowercase GitHub project key. Use ${hint}.`);
  }
  return input;
}

const REALM_ADMISSION_READ_NOTE = "New store opens are refused while realm admission runs. A running hub using this memory home may need a restart after admission completes.";
function realmAdmissionDetail(result: { state: string; next?: { sequence: number; mode: "new" | "existing" }; sequence?: number; headHash?: string; created?: boolean; discarded?: number; discards?: number; staged?: number; nextStep?: string }): string {
  if (result.staged) return `; ${result.state === "abandoned" ? "removed" : "would remove"} ${result.staged} private intent stage(s), ${result.discarded ?? result.discards ?? 0} bytes${result.state === "abandoned" ? "" : "; rerun with --confirm"}`;
  if (result.state === "admitted") return `; appended record ${result.sequence} ${result.headHash}${result.created ? "; wrote the realm's empty curated metadata first" : ""}`;
  if (result.state === "already-admitted") return result.nextStep ? `; ${result.nextStep}` : "; the realm is already in the effective inventory and nothing was appended";
  if (result.state === "abandoned") return `; removed the retained intent for record ${result.sequence} and discarded ${result.discarded ?? 0} incomplete bytes`;
  if (result.next) return `; would append record ${result.next.sequence} over the ${result.next.mode} realm's curated metadata; writes nothing until --apply; ${REALM_ADMISSION_READ_NOTE}`;
  if (result.state === "abandonable" || result.state === "retained") return `; would remove the retained intent for record ${result.sequence} and discard ${result.discards ?? result.discarded ?? 0} incomplete bytes; rerun with --confirm`;
  return result.nextStep ? `; ${result.nextStep}` : `; no change`;
}
/** Body-free preview text: counts by class, then each record's cwd, current project and class for explicit confirmation. */
function replayPreviewText(plan: { records: { name: string; cwd: string; project: string | null; class: string; event: string | null }[]; counts: Record<string, number>; digest: string; needsConfirmation: { cwd: string; project: string; count: number }[] }): string {
  const lines = [`spool replay preview (no record bodies shown; plan ${plan.digest.slice(0, 12)})`,
    ...Object.entries(plan.counts).filter(([, n]) => n > 0).map(([cls, n]) => `  ${cls}: ${n}`)];
  const byCwd = new Map<string, { project: string | null; classes: Map<string, number> }>();
  for (const record of plan.records) {
    const row = byCwd.get(record.cwd) ?? { project: record.project, classes: new Map() };
    row.classes.set(record.class, (row.classes.get(record.class) ?? 0) + 1); byCwd.set(record.cwd, row);
  }
  for (const [cwd, row] of byCwd) lines.push(`  ${cwd || "(unreadable record)"} -> ${row.project ?? "(project unresolved)"}: ${[...row.classes].map(([c, n]) => `${c} ${n}`).join(", ")}`);
  if (plan.needsConfirmation.length) {
    lines.push("Needs confirmation (decision A: this boot cannot prove the original identity; each maps by its own cwd):");
    for (const group of plan.needsConfirmation) lines.push(`  ${group.cwd} -> ${group.project}: ${group.count}`);
    lines.push("To apply these mappings too, after checking each one: amem spool replay --json > plan.json && amem spool replay --apply --plan plan.json --confirm-unverifiable");
  }
  lines.push("Without --confirm-unverifiable only replayable records are applied: amem spool replay --json > plan.json && amem spool replay --apply --plan plan.json");
  return lines.join("\n");
}

/** Administrative metadata is checked as a complete value, never by stripping individual fields. */
function assertAgentAdministrative(value: unknown, policy: ReturnType<typeof configuredPolicy>): void {
  if (cliAttribution()?.actor !== "agent") return;
  let plain: unknown;
  try { plain = JSON.parse(JSON.stringify(value)); } catch { throw Error("Memory operation unavailable or refused; no partial result is shown."); }
  if (!policy.screenStandalone(plain)) throw new ReadPolicyWithheld();
}
function shardStatePresent(): boolean {
  try { lstatSync(join(memoryHome(), "shards.json")); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

/** Empty sealed prune plans need the active realm generation, but never a newly materialized project shard. */
function emptyProjectPrunePort(base: string): PruneStorePort {
  const selected = readShardedSelection(base);
  return {
    generation: selected.generation,
    machine: "0000000000000000", // No row is emitted by an empty snapshot, so this value is never serialized.
    selectorRevision: () => readShardedSelection(base).selectorRevision,
    now: Date.now,
    snapshot: () => ({ rows: [], expiries: [] }),
    withMutation: work => work(),
    persistPrunePlan: () => {},
    appendPrune: () => { throw Error("amem prune unavailable: an empty-project plan cannot append a row; preview a project with eligible rows before applying"); },
    refresh: () => {},
  };
}

/** `reconciled` (#27): the project filter also covers every key aliased to `project`; prune and other planners keep the exact key. */
function curatedStore(project: string, opts: StoreOptions, reconciled = true): MemoryStore {
  // #15 T5: the person's own project-local recall (search, list, show, graph, goals, prune) leaves an archived or forgotten project too, on a split home and on
  // an unsplit one alike. `search --all-projects --include-archived` and `project export` are the explicit ways to reach an archived project.
  assertProjectActive(memoryHome(), project);
  const aliases = reconciled ? aliasedKeys(memoryHome(), project) : [];
  const withAliases: StoreOptions = aliases.length ? { ...opts, reconcile: { canonical: project, aliases } } : opts;
  if (shardStatePresent()) {
    readShardedSelection(memoryHome());
    return openShardStore({ ...withAliases, project });
  }
  return new MemoryStore(withAliases);
}

/** Open a project read without adding a missing project or user shard to the migrated inventory. */
function curatedStoreForRead(project: string, opts: StoreOptions, base = memoryHome()): MemoryStore {
  assertProjectActive(base, project);
  if (!existsSync(join(base, "shards.json"))) {
    const aliases = aliasedKeys(base, project), withAliases: StoreOptions = aliases.length ? { ...opts, reconcile: { canonical: project, aliases } } : opts;
    return new MemoryStore({ ...withAliases, memoryDir: base });
  }
  const existing = openCuratedForReadWithUserFallback(base, project, opts);
  if (existing) return existing;
  throw new Error("curated memory is unavailable for this project; run amem doctor --json to inspect the selected shard inventory before continuing");
}

/** The same store `curatedStore` opens, on another base: doctor's private scratch copy. No lifecycle gate here, the copy carries the home's lifecycle log and doctor read it already. */
function curatedStoreAt(base: string, project: string, opts: StoreOptions): MemoryStore {
  if (existsSync(join(base, "shards.json"))) {
    const existing = openCuratedForReadWithUserFallback(base, project, opts);
    if (existing) return existing;
    throw new Error("curated memory is unavailable for this project; run amem doctor --json to inspect the selected shard inventory before continuing");
  }
  const aliases = aliasedKeys(base, project), withAliases: StoreOptions = aliases.length ? { ...opts, reconcile: { canonical: project, aliases } } : opts;
  return new MemoryStore({ ...withAliases, memoryDir: base });
}

/** Fixed metadata only: never include the withheld result or its error cause. */
class CliPartialApplyError extends Error {
  constructor(readonly appliedCount: number, readonly jsonOutput: boolean) {
    super(appliedCount > 0 ? "Operation partially applied; receipt withheld by policy. Inspect state before retrying."
      : "Operation stopped; the failed target may have changed. Receipt withheld by policy. Inspect state before retrying.");
  }
  render(): string {
    return this.jsonOutput ? JSON.stringify({ ok: false, partial: this.appliedCount > 0, appliedCount: this.appliedCount, failedMayHaveChanged: true, receiptWithheld: true }, null, 2) : this.message;
  }
}

/**
 * `amem manifest`: what this install serves, read by installers (dotfiles#320) without a compiled list. A tool is a plain name, or
 * `{ name, readOnly: true }` when its MCP annotation says it changes nothing. No memory data, so it needs no home.
 */
/** #719: package-relative path of the agents instruction block, UTF-8, at most 1 MiB, without installer markers. */
export const INSTRUCTION_BLOCK = "instructions/amem-agents.md";
export function manifest() {
  return { name: "@staix/agent-mem", version: VERSION,
    mcp: { server: "amem", skills: true, shared: true, env: [...MCP_SESSION_ENV], tools: MCP_TOOLS.map(tool => tool.annotations.readOnlyHint ? { name: tool.name, readOnly: true as const } : tool.name) },
    // #719: the package owns the agents instruction block; installers (asuite blocks) read this package-relative file and add their own markers.
    instructionBlock: INSTRUCTION_BLOCK,
    // #751: packaged skills as package-relative directory strings, the shape asuite and vmem's manifest use (agent-suite#69).
    // ponytail: literal list keeps skills-install.ts out of the eager CLI import closure; test/skills-remove.test.ts pins it to SKILL_NAMES.
    skills: ["amem-ops", "amem-recall", "amem-remember", "amem-review", "amem-status"].map(name => `skills/${name}`),
    commands: Object.keys(COMMANDS) };
}

/** Setup apply errors can contain configuration paths or native output. Classify only
 * this explicit operation into fixed text; never include the caught message or cause. */
function markedSetupApplyError(parsed: ReturnType<typeof parseCommand>, error: unknown): Error | undefined {
  const target = parsed.positionals[0];
  if (parsed.path.length !== 1 || parsed.path[0] !== "setup" || parsed.options["--apply"] !== true || parsed.options["--undo"] === true
    || parsed.positionals.length !== 1 || target === "console" || !COMMANDS.setup?.args?.[0]?.values?.includes(target!)) return undefined;
  const detail = error && typeof error === "object" ? error as { message?: unknown; code?: unknown; exitCode?: unknown } : {};
  const text = typeof detail.message === "string" ? detail.message : "";
  const code = typeof detail.code === "string" ? detail.code : "";
  let cause = "setup_apply_failed", next = "Review the setup preview and saved setup ownership state before retrying.", partial = true;
  if (text === "Memory operation unavailable or refused; no partial result is shown.") {
    cause = "setup_policy_refused"; next = "Review setup policy with the person and keep denied configuration private."; partial = false;
  } else if (/^installed (?:claude|codex|kimi|pi|qwen|jcode|opencode|gemini|agy) CLI does not expose MCP registration; no registration command was run$/.test(text)) {
    cause = "native_capability_unverified"; next = "Verify that the installed client can start and exposes MCP administration, then rerun setup preview."; partial = false;
  } else if (/^(?:claude|codex|pi|qwen|gemini) MCP registration timed out in staging; no native output disclosed$/.test(text)) {
    cause = "native_registration_timeout"; next = "Check that the installed client starts promptly, then rerun setup preview."; partial = false;
  } else if (/^qwen MCP registration rejected command arguments in staging; no native output disclosed$/.test(text)) {
    cause = "native_arguments_rejected"; next = "Check the installed client's supported MCP command syntax, then rerun setup preview."; partial = false;
  } else if (/^(?:claude|codex|pi|qwen|gemini) MCP registration failed in staging; no native output disclosed$/.test(text)) {
    cause = "native_registration_failed"; next = "Check the installed client's MCP administration locally, then rerun setup preview."; partial = false;
  } else if (/^(?:claude|codex|pi|qwen|gemini) native registration (?:produced no configuration|produced invalid configuration; no configuration published|did not produce the planned amem server|changed unrelated MCP servers; no configuration published)$/.test(text)
    || text === "codex native registration changed unrelated settings; no configuration published") {
    cause = "native_result_mismatch"; next = "Review the installed client's configuration format and version, then rerun setup preview."; partial = false;
  } else if (text === "setup receipt version is unsupported; run setup or undo with the release that wrote it") {
    cause = "setup_receipt_version_unsupported"; next = "Run setup or undo with the amem release that wrote the receipt."; partial = false;
  } else if (text === "setup receipt was written from an Orca Claude profile; rerun setup from that Orca profile") {
    cause = "setup_receipt_orca_profile"; next = "The receipt was written from an Orca Claude profile; rerun setup from that Orca profile."; partial = false;
  } else if (text === "setup receipt is stale: its managed entries were replaced at another amem install root; rerun with --adopt-current to adopt the current wiring") {
    cause = "setup_receipt_stale"; next = "The receipt's managed entries were replaced at another amem install root outside setup; rerun with --apply --adopt-current to keep the receipt aside and adopt the current wiring, which --undo then restores."; partial = false;
  } else if (/^setup-owned .+ changed; refusing to overwrite it$/.test(text) || text === "Pi amem-session extension already exists and is not this setup's file; inspect it, move your changes to another extension file or remove it, then rerun setup"
    || text === "previous-runtime hook settings are customized; review hook configuration before retrying setup"
    || /^setup receipt (?:does not match this installation|target mismatch|invalid|directory ownership invalid)$/.test(text)) {
    cause = "setup_ownership_conflict"; next = "Review the managed entries and saved setup receipt before retrying; keep unrelated configuration intact."; partial = false;
  } else if (/^setup is busy(?: or its lock is unreadable|; retry after the active setup exits)$/.test(text)) {
    cause = "setup_busy"; next = "Wait for the active setup to finish, then rerun setup preview."; partial = false;
  } else if (/^setup configuration changed (?:while reading|before removal|before publication|during preparation)$/.test(text)) {
    cause = "setup_configuration_changed"; next = "Wait for other configuration writers to finish, then rerun setup preview.";
  } else if (text === "agent-suite manages MCP and skills, but its active amem install could not be verified. Run amem doctor to inspect it") {
    cause = "setup_suite_install_unverified"; next = "Run amem doctor to inspect the agent-suite install."; partial = false;
  } else if (text.startsWith("this amem executable cannot check or install hooks for a host whose MCP agent-suite manages; nothing was changed.")) {
    cause = "setup_hooks_unchecked"; next = `This executable cannot check or install hooks where agent-suite manages MCP. Run amem setup ${target}; its preview prints the npm command to run instead.`; partial = false;
  } else if (text.startsWith("this amem executable cannot write the setup receipt for a host whose MCP agent-suite manages; nothing was changed.")) {
    cause = "setup_receipt_unchecked"; next = `This executable cannot write the setup receipt where agent-suite manages MCP. Run amem setup ${target}; its preview prints the npm command to run instead.`; partial = false;
  } else if (/^agent-suite manages MCP and skills; run amem setup [a-z]+ --apply to update the setup receipt before undo$/.test(text)) {
    cause = "setup_suite_receipt_legacy"; next = `Run amem setup ${target} --apply to update the suite-managed receipt before undo.`; partial = false;
  } else if (/^setup (?:configuration (?:must be an object|does not parse as a JSON object|does not parse as TOML|unavailable or oversized)|hook (?:groups|handlers) must be arrays|TOML unavailable or unsupported; no configuration changed)$/.test(text)) {
    cause = "setup_configuration_unavailable"; next = "Review the configuration's supported format and size, then rerun setup preview."; partial = false;
  } else if (["EACCES", "EPERM", "EROFS"].includes(code)) {
    cause = "setup_filesystem_permissions"; next = "Review the setup file and directory permissions, then rerun setup preview.";
  } else if (["ENOSPC", "EDQUOT"].includes(code)) {
    cause = "setup_storage_capacity"; next = "Check available storage and quotas, then rerun setup preview.";
  } else if (["EIO", "ENOENT", "ENOTDIR", "EISDIR", "EMFILE", "ENFILE"].includes(code)) {
    cause = "setup_filesystem_unavailable"; next = "Check that the setup configuration and storage are available, then rerun setup preview.";
  }
  const safe = new Error(`Setup apply failed [cause: ${cause}]. Next step: ${next} Recheck with amem setup ${target} --json before another apply.${partial ? " Some setup changes may already be applied; review current state before retrying." : ""}`);
  if (typeof detail.exitCode === "number" && Number.isSafeInteger(detail.exitCode)) Object.assign(safe, { exitCode: detail.exitCode });
  return safe;
}

/** Some commands write files despite having no mutates entry; preserve their existing effectful error/receipt treatment. */
function markedReadOnly(parsed: ReturnType<typeof parseCommand>): boolean {
  return parsed.definition.mutates === undefined && (parsed.path[0] !== "setup" || parsed.options["--list"] === true)
    && !(parsed.path[0] === "eval" && parsed.path[1] === "audit" && parsed.path[2] === "sample")
    && !(parsed.path[0] === "project" && parsed.path[1] === "export");
}

const confirmed = (value: string | boolean | undefined) => value === true || typeof value === "string";

/**
 * #893 item 3: the one CLI contention decision treats a confirm command's preview (no --confirm) as a read. Preview commands:
 * gc, project import, project forget, project keep-separate, repo attributes, review decide, formats raise, purge and purge
 * remote. `purge --resume` recovers an interrupted purge without --confirm and writes, so it is never a read here. Writing
 * the --out preview file or the review `shown` stamp is not a curated write and does not count.
 */
function contentionRead(parsed: ReturnType<typeof parseCommand>): boolean {
  return markedReadOnly(parsed) || parsed.definition.mutates === "confirm" && !confirmed(parsed.options["--confirm"]) && parsed.options["--resume"] !== true;
}

/** #893 item 1: a project display read's store with its read check (purge, F0, import-fence probe, preparation) begun. */
function openDisplayRead(open: () => MemoryStore): { store: MemoryStore; closeRead: () => void } {
  const store = open();
  try { return { store, closeRead: store.beginRecallRead({ fenced: false }) }; }
  catch (error) { store.close(); throw error; }
}

class ReadOnlyShowRefusal extends Error {}
class ReadPolicyWithheld extends Error {
  constructor(message = "Memory read withheld [cause: policy_withheld]; no partial result is shown. Ask the person to check the configured policy.") { super(message); }
}
/**
 * #1051: a marked doctor report past a size bound of the standalone policy (nodes, depth, bytes, a key, or the 256 KiB rendering cap)
 * is withheld whole like a policy match, but says so: the representation over a size limit is refused before its own content is
 * screened, and no policy edit clears a size refusal. A subclass, so every place that passes a policy refusal on passes this one
 * with the same stream and exit code.
 */
class ReadReportTooLarge extends ReadPolicyWithheld {
  constructor() { super("Doctor report withheld from this agent session [cause: report_too_large]; no partial result is shown. Ask the person to run amem doctor."); }
}
/** #1048: the keep-separate refusal is the command's own outcome, decided from a state lookup, so its exit code 2 is part of the answer. */
class NoTransitionRefusal extends Error { readonly exitCode = 2; }

/** Human-only receipts; host handlers and every JSON response retain their existing bytes. */
function receiptText(output: string, parsed: ReturnType<typeof parseCommand>, context: CliContext): string {
  const command = parsed.path.join(" ");
  const receipts = new Set(["review import", "note", "note add", "confirm", "reject", "promote", "demote", "forget", "supersede", "rebuild", "dedupe", "consolidate", "review accept", "review reject", "review decide", "project export", "project import", "project archive", "project unarchive", "project forget", "alias add", "alias remove", "goal new", "goal state", "goal done", "goal take", "import claude-mem", "import claude-auto", "import codex", "repo attributes"]);
  if (!receipts.has(command) || !output || command === "import claude-mem" || output === "Operation completed; receipt withheld by policy. Run amem status to inspect state." || output === "Operation did not complete; receipt withheld by policy. Inspect state before retrying." || command === "promote" && parsed.options["--to"] === "repo") return output;
  const preview = /^preview\b/i.test(output) || command === "review decide" && parsed.options["--confirm"] !== true || command === "dedupe" && parsed.options["--apply"] !== true;
  const s = outputStyle(context, parsed.options), lines = (command === "alias add" && !s.ascii ? output.replace(" -> ", " → ") : output).split("\n"), out = new Report(reportWidth(context) ?? 80, s.ascii, { sanitize: singleLine, keepTokensWhole: true });
  out.bullet(preview ? "pending" : "ok", lines[0]!);
  for (const line of lines.slice(1)) if (line.trim()) out.note(line);
  return out.render(s.color).join("\n");
}

/** #326: a marked score read the policy refuses names its cause class and where to check it, never the matched value. */
export const AUDIT_SCORE_REFUSED = "Audit score refused [cause: policy_denied]: the configured policy denies a value in the rendered score (its seed, as-of or project digest); no partial result is shown. Next step: check the policy (amem.config.json in the memory home, narrowed by the repository's .amem/config) against those values, or sample again with a different --seed.";

async function markedMigrateRefusal(error: unknown): Promise<string | undefined> {
  if (!error || typeof error !== "object" || types.isProxy(error)) return undefined;
  if (error instanceof Error && error.name === "PlacementSourceBoundError") {
    const { PlacementSourceBoundError } = await import("./memory/sync-placement-capture.ts");
    if (!(error instanceof PlacementSourceBoundError)) return undefined;
    const bound = inspectionBoundReceipt(error);
    if (!bound) return undefined;
    const realm = Object.getOwnPropertyDescriptor(error, "purgeRealm");
    if (realm && (bound.kind !== "rows" || (realm.value !== "user" && realm.value !== "project"))) return undefined;
    const fixed = new PlacementSourceBoundError(bound, realm?.value);
    return error.message === fixed.message && error.nextStep === fixed.nextStep ? fixed.message : undefined;
  }
  if (error instanceof Error && error.name === "WriterRenewalError") {
    const { WriterRenewalError } = await import("./memory/sync-placement-writer-renewal.ts");
    if (!(error instanceof WriterRenewalError)) return undefined;
    const cause = error.causeClass;
    if (!(["pending", "source", "prune-plans-bound", "selector-history-bound", "unreadable-prune-plans", "unreadable-journal", "candidate", "changed", "capacity", "authorization"] as readonly unknown[]).includes(cause)) return undefined;
    let fixed: Error | undefined;
    if (cause === "capacity") {
      const details = /^Writer renewal metadata capacity is exhausted (\(remaining [0-9]+ revision slots before the independent 64-revision ceiling\));/.exec(error.message)?.[1];
      if (details) fixed = new WriterRenewalError(cause, details);
    } else fixed = new WriterRenewalError(cause);
    return fixed && error.message === fixed.message ? fixed.message : undefined;
  }
  return undefined;
}

// Only argument-derived, fixed diagnostics may precede the marked-session boundary.
function compiledRefusal(argv: readonly string[]): string | undefined {
  const first = argv[0];
  if (first === "hook" || first === "ingest") {
    const reason = first === "hook" ? "Hook execution uses the local hook runtime." : "Transcript ingest uses the npm entry.";
    return `${reason} ${npmRemedy("amem " + first)}`;
  }
  if (first === "mcp" || first === "--version" || argv.includes("--help")) return;
  let parsed: ReturnType<typeof parseCommand>;
  try { parsed = parseCommand(argv); } catch { return; } // Leave usage errors to normal dispatch.
  const { options } = parsed;
  const [command, action] = parsed.path;
  const setup = command === "setup" && (["console", "hook-runtime"].includes(parsed.positionals[0] ?? "")
    || options["--root"] !== undefined || options["--retire-receipt"] === true);
  const placement = command === "migrate" && options["--sync-placement"] === true
    && options["--list-remote"] !== true && options["--checkpoint-on-bound"] === undefined;
  if (setup || placement || command === "formats" && action === "raise" || command === "skills" && action === "status"
    || command === "purge" && action === "remote" && options["--delete"] !== true && options["--peer"] !== true) {
    const target = parsed.positionals[0];
    const words = setup && (target === "console" || target === "hook-runtime") ? ["setup", target] : parsed.path;
    return `This command needs a physical npm install for writer evidence or package files. ${npmRemedy("amem " + words.join(" "))}`;
  }
}

export async function runCli(argv: readonly string[], context: CliContext = {}): Promise<string> {
  if (argv.includes("-h")) argv = argv.map(arg => arg === "-h" ? "--help" : arg);
  argv = commandFirst(argv);
  if (compiledBuild()) {
    const refusal = compiledRefusal(argv);
    if (refusal) throw new Error(/* refusal-by-design: world-action Install the versioned npm package named in the remedy. */ refusal);
  }
  // Native capture and the MCP server retain their existing surfaces and attribution.
  if (argv[0] === "hook" || argv[0] === "ingest" || argv[0] === "mcp") return runCliCommand(argv, context);
  const env = context.env ?? process.env, marked = agentMarked(env);
  const peer = !marked ? "person" : env.AGENTHUB_PEER_ID !== undefined ? env.AGENTHUB_PEER_ID || "agent"
    : env.CLAUDECODE !== undefined || env.CLAUDE_CODE_SESSION_ID !== undefined ? "claude" : env.CODEX_THREAD_ID !== undefined ? "codex" : "pi";
  return withCliAttribution({ actor: marked ? "agent" : "person", peer, policy: () => configuredPolicy(memoryHome(), context.cwd ?? process.cwd()) }, async () => {
    // #1129 R3: one settings snapshot for the command, taken at its first setting read. D8's three reports must still run with an invalid file.
    const report = argv[0] === "status" || argv[0] === "projects" || argv[0] === "sync" && argv.includes("--status");
    const output = await (report ? runCliCommand(argv, context) : withSettingsScope(() => runCliCommand(argv, context)));
    if (marked && !argv.includes("--help") && !["--version", "version", "--help", "help", "completion"].includes(argv[0] ?? "")) {
      const parsed = parseCommand(argv);
      // Audit outputs and review targets are screened whole for marked reads.
      if (parsed.definition.mutates !== undefined || parsed.path[0] === "setup" && parsed.options["--list"] !== true || parsed.path[0] === "eval" && parsed.path[1] === "audit" || parsed.path[0] === "review" && parsed.path[1] === "targets") {
        let receipt: unknown = output;
        // Import receipts contain fixed counters named `pii`; they are not row privacy flags.
        // Screen the complete rendered receipt, including every key and value, as text.
        if (!(parsed.path[0] === "import" && parsed.path[1] === "claude-mem" || parsed.path[0] === "review" && parsed.path[1] === "import")) {
          try { receipt = JSON.parse(output); } catch { /* human receipts remain strings */ }
        }
        try { assertAgentAdministrative(receipt, configuredPolicy(parsed.path[0] === "setup" ? memoryHome({ ...process.env, ...env }) : memoryHome(), context.cwd ?? process.cwd())); }
        catch (error) {
          if (markedReadOnly(parsed) && !(error instanceof ReadPolicyWithheld)) throw error;
          // A score leaves nothing behind, so an output the policy refuses refuses the read; a sample has written its private sheet already, and withholding
          // the receipt reports exactly that without naming the file.
          if (parsed.path[0] === "eval" && parsed.path[2] === "score") throw Error(AUDIT_SCORE_REFUSED);
          if (markedReadOnly(parsed)) throw new ReadPolicyWithheld();
          // The command returned successfully: withholding its receipt cannot undo its effects.
          const failed = receipt !== null && typeof receipt === "object" && "ok" in receipt && receipt.ok === false;
          return parsed.options["--json"] === true ? JSON.stringify({ ok: !failed, completed: !failed, receiptWithheld: true })
            : failed ? "Operation did not complete; receipt withheld by policy. Inspect state before retrying." : "Operation completed; receipt withheld by policy. Run amem status to inspect state.";
        }
      }
    }
    return output;
  }).catch(async (error: unknown) => {
    const admissionModule = error instanceof Error && error.name === "RealmAdmissionError"
      ? await import("./memory/sync-placement-realm-admission.ts") : undefined;
    const admissionBound = !!admissionModule && error instanceof admissionModule.RealmAdmissionError && error.causeClass === "bound"
      ? { bound: error.bound, nextStep: error.nextStep } : undefined;
    const admissionPendingIntent = !!admissionModule && error instanceof admissionModule.RealmAdmissionError && error.causeClass === "pending-intent"
      ? { nextStep: error.nextStep } : undefined;
    if (admissionBound?.bound && admissionBound.nextStep && argv.includes("--json")) {
      context.onExitCode?.(1);
      return JSON.stringify({ state: "unavailable", sourceBlocker: { kind: "bound", bound: admissionBound.bound, nextStep: admissionBound.nextStep } }, null, 2);
    }
    if (admissionPendingIntent?.nextStep && argv.includes("--json")) {
      context.onExitCode?.(1);
      return JSON.stringify({ state: "unavailable", sourceBlocker: { kind: "pending-intent", nextStep: admissionPendingIntent.nextStep } }, null, 2);
    }
    // Preserve the authoritative partial outcome, without exposing a cause or a withheld target.
    if (marked && error instanceof DecayApplyError) {
      let readable = false;
      try { readable = configuredPolicy(memoryHome(), context.cwd ?? process.cwd()).screenStandalone(error.report); } catch { /* Withhold if policy is unavailable. */ }
      if (!readable) throw new CliPartialApplyError(error.applied.length, error.jsonOutput);
      const safe = new DecayApplyError(error.report, undefined); safe.jsonOutput = error.jsonOutput; throw safe;
    }
    // Data-free errors (decided before any store or file is opened) keep their own message.
    // #590 H7: a CommandUsageError is decided from argv words before any store access, so it stays a usage error.
    if (marked && (error instanceof AgentUsageError || error instanceof CommandUsageError || error instanceof AgentReadFailure || error instanceof AgentReadAmbiguous || error instanceof ReadOnlyShowRefusal)) throw error;
    // #1048: a NoTransitionRefusal follows a state lookup in projectTransition, unlike the argv-word usage errors above; it names no
    // path, key or row, and its exit code is the command's documented outcome, so a marked session keeps both.
    if (marked && error instanceof NoTransitionRefusal) throw error;
    // #1165: a vault-promote refusal can quote vmem or a candidate title, so a marked session sees it only when the policy admits it.
    if (marked && error instanceof VaultPromoteRefusal) {
      let readable = false;
      try { readable = configuredPolicy(memoryHome(), context.cwd ?? process.cwd()).screenStandalone(error.message); } catch { /* Withhold if policy is unavailable. */ }
      // #1198: notes may exist, so a withheld cause must not hide how to check them.
      const withheld = (error as { withheld?: unknown }).withheld;
      throw readable ? error : typeof withheld === "string" ? new AgentReadFailure(withheld) : new ReadPolicyWithheld();
    }
    // #1129: configured defaults are read before the marked read itself; the client text names file, key and range, never a value.
    if (marked && error instanceof MemorySettingsError) throw new AgentReadFailure(error.clientText);
    if (marked && (error instanceof RemoteRealmRefusal || error instanceof AliasLogError)) throw error;
    // #866/#887: the one CLI contention decision, for a marked or a person read alike: the fixed, content-free retryable
    // read_busy message, never read_failed or a raw lock error. A marked session keeps an existing RecallBusyError on every
    // command (consolidate raises it from its fenced read); only the conversion of a raw lock is limited to read commands.
    if (marked && error instanceof RecallBusyError) throw error;
    // #893: a nested command (review decide --confirm delegating to accept) already decided its call-busy text; keep it.
    if (error instanceof CallBusyError) throw error;
    let readCommand = false;
    try { readCommand = contentionRead(parseCommand(argv)); } catch { /* usage errors keep their text */ }
    const busy = readCommand ? readContention(error) : undefined;
    if (busy) throw new RecallBusyError(busy.reason);
    const remotePurge = marked ? remotePurgeRefusalForMarkedSession(error) : undefined;
    if (remotePurge) throw remotePurge;
    const localPurgeWriter = marked ? markedLocalPurgeWriterRefusal(error) : undefined;
    if (localPurgeWriter) throw localPurgeWriter;
    // The checkpoint pending message is a fixed data-free remedy shared by journal and writer guards.
    if (marked && error instanceof Error && error.message === PLACEMENT_CHECKPOINT_PENDING_MESSAGE) throw new Error(PLACEMENT_CHECKPOINT_PENDING_MESSAGE);
    // #326: the audit score refusal is a fixed cause-class string that names no matched value.
    if (marked && error instanceof Error && error.message === AUDIT_SCORE_REFUSED) throw new Error(AUDIT_SCORE_REFUSED);
    // #288 step 3: checkpoint refusals are fixed cause-and-next-step strings with numbers only (no path, row or project).
    if (marked && error instanceof Error && error.name === "PlacementCheckpointError" && error instanceof (await import("./memory/sync-placement-checkpoint-person.ts")).PlacementCheckpointError) throw new Error(error.message);
    // #578 Q3: a placement fence refusal is a fixed cause class and next step (no path, pid, row or project).
    if (marked && error instanceof Error && error.name === "PlacementInventoryFenceError" && error instanceof (await import("./memory/sync-placement-activation-locks.ts")).PlacementInventoryFenceError) throw new Error(error.message);
    if (marked && error instanceof Error && error.name === "RealmAdmissionError"
      && error instanceof (await import("./memory/sync-placement-realm-admission.ts")).RealmAdmissionError
      && (error.causeClass === "busy" || (error.causeClass === "bound" && error.bound !== undefined)
        || (error.causeClass === "pending-intent" && error.nextStep !== undefined))) throw new Error(error.message);
    const migrateRefusal = marked ? await markedMigrateRefusal(error) : undefined;
    if (migrateRefusal) throw new Error(/* refusal-by-design: operator-knowledge validated placement and renewal refusals contain only fixed causes, numeric bounds and recovery steps. */ migrateRefusal);
    const recovery=marked?safeProfileLockMessage(error):undefined;if(recovery)throw new Error(recovery);
    // #520/#551: a placement refusal keeps its fixed data - the receipt case its target and remedy, every other case its
    // category, cause class and remedy - so a marked session prints that instead of the masked line. Every other placement
    // and sync failure keeps the generic masked refusal below.
    // #657: a deadline-stopped sync keeps its fixed numbers-only note on the refusal or masked line a marked session sees.
    const deadline = marked ? markedDeadline(error) : undefined, withDeadline = (text: string) => deadline ? `${text} ${deadline}` : text;
    if (marked) {
      const refusal = (await import("./sync-placement-writer-context.ts")).placementWriterRefusalText(error);
      if (refusal) throw new Error(withDeadline(refusal));
    }
    if (marked) {
      // parseCommand is pure: when it rejects argv, the error it raised is a usage error, not memory data.
      let usage: Error | undefined, parsed: ReturnType<typeof parseCommand> | undefined;
      try { parsed = parseCommand(argv); } catch (parseError) { usage = parseError as Error; }
      if (usage) throw Object.assign(new Error(usage.message), (error as { exitCode?: number }).exitCode === undefined ? {} : { exitCode: (error as { exitCode?: number }).exitCode });
      if (parsed?.path[0] === "sync") {
        const bound = placementSyncBoundReceipt(error);
        if (bound) throw new Error(placementSyncBoundMessage(bound));
      }
      const setupError = parsed && markedSetupApplyError(parsed, error);
      if (setupError) throw setupError;
      if (parsed && markedReadOnly(parsed)) {
        if (error instanceof ReadPolicyWithheld) throw error;
        if (error instanceof Error && error.message === "Memory operation unavailable or refused; no partial result is shown.") throw Error(error.message);
        if (error instanceof PlacementRealmRefusal) throw new AgentReadFailure(error.message);
        throw new AgentReadFailure();
      }
    }
    // #893 item 7: a command that is not a read and met a raw store lock says so, for a person and a marked session alike:
    // it did not finish, part of it may have been saved, check the state before repeating. Named refusals were decided above.
    if (!readCommand && rawStoreLock(error)) throw new CallBusyError(deadline);
    // Marked administrative failures must not reveal a target's private state or native errors.
    if (marked) throw Error(withDeadline("Memory operation unavailable or refused; no partial result is shown."));
    throw error;
  }).then(output => {
    // Preserve the value and the policy-screened result; only the JSON presentation changes.
    try {
      const parsed = parseCommand(argv);
      if (parsed.options["--help"] === true || argv.includes("--help")) return output;
      if (parsed.path[0] === "project" && parsed.path[1] === "export" && parsed.options["--read-only"] === true) return output;
      if (parsed.options["--json"] === true) return JSON.stringify(JSON.parse(output), null, 2);
      // #590: status and doctor wrap through the Report builder at the same width, so a continuation aligns under its value.
      const rendered = receiptText(output, parsed, context);
      if (marked && rendered !== output && !configuredPolicy(memoryHome(), context.cwd ?? process.cwd()).screenStandalone(rendered)) return "Operation completed; receipt withheld by policy. Run amem status to inspect state.";
      return rendered;
    } catch { /* Help and non-JSON special commands keep their existing output. */ }
    return output;
  });
}
/**
 * Every lazily imported module outside the CLI-only commands (relative to this file), loaded at `amem mcp` start (#199). A later `import()`
 * then hits the module cache, so an install replaced in place under a running server never mixes two versions in one process.
 * `test/coexistence.test.ts` fails when a new lazy import is neither listed here nor named there as CLI-only.
 */
export const MCP_PRELOAD = ["./memory/read-deadline.ts", "./memory/store.ts", "./memory/capture.ts", "./memory/capture-open.ts", "./memory/sync.ts", "./memory/shard-sync.ts", "./memory/public-prune-advance.ts", "./memory/search-fts.ts", "./memory/sync-placement-active.ts", "./memory/sync-placement-realm-effective.ts", "./memory/profile-lock-inspection.ts"] as const;
// The boundary check admits only literal specifiers, so the list above is spelled out again here; the test compares the two.
const preloadMcp = () => Promise.all([import("./memory/read-deadline.ts"), import("./memory/store.ts"), import("./memory/capture.ts"), import("./memory/capture-open.ts"), import("./memory/sync.ts"), import("./memory/shard-sync.ts"), import("./memory/public-prune-advance.ts"), import("./memory/search-fts.ts"), import("./memory/sync-placement-active.ts"), import("./memory/sync-placement-realm-effective.ts"), import("./memory/profile-lock-inspection.ts")]);
// Apply only configured flags. With no setting, retain the handler's own defaults (including marked reads).
const limitKeys = new Map([
  ["list", "list.limit"], ["search", "search.limit"], ["usage", "usage.limit"],
  ["vault-candidates", "vault_candidates.limit"], ["review targets", "review.targets_limit"],
  ["review list", "review.list_limit"], ["import claude-mem", "import.claude_mem_limit"],
]);

async function configuredFlag(key: string): Promise<number | undefined> {
  const { resolveSetting } = await import("./memory/settings.ts");
  const resolved = resolveSetting(key, { base: memoryHome() });
  return resolved.source === "built-in" ? undefined : resolved.value ?? undefined;
}

async function runCliCommand(argv: readonly string[], context: CliContext): Promise<string> {
  if (argv[0] === "mcp" && !argv.includes("--help")) {
    const parsed = parseCommand(argv);
    const socket = parsed.options["--listen"], idle = parsed.options["--idle-exit-ms"];
    if (typeof socket === "string" && !isAbsolute(socket)) throw new Error("MCP socket path is relative. Run amem mcp --listen with an absolute socket path.");
    if (idle !== undefined && socket === undefined) throw new Error("--idle-exit-ms requires a socket listener. Run amem mcp --listen with an absolute socket path, or omit --idle-exit-ms.");
    const idleExitMs = idle === undefined ? (socket === undefined ? undefined : await configuredFlag("mcp.idle_exit_ms")) : Number(idle);
    if (idle !== undefined && idleExitMs !== undefined && (!/^[0-9]+$/.test(String(idle)) || !Number.isSafeInteger(idleExitMs) || idleExitMs > 2_147_483_647)) {
      throw new Error("MCP idle exit is outside the timer range. Run amem mcp --listen with --idle-exit-ms set to an integer from 0 to 2147483647.");
    }
    const server = { version: VERSION, skills: parsed.options["--skills"] === true, preload: preloadMcp };
    if (typeof socket === "string") await serveMcp({ ...mcpSessionOptions(server), socket, ...(idleExitMs === undefined ? {} : { idleExitMs }) });
    else await serveMcp(await stdioMcpSessionOptions({ cwd: context.cwd ?? process.cwd(), env: context.env ?? process.env }, server));
    return "";
  }
  if (argv[0] === "hook" && !argv.includes("--help")) {
    const { hookMain } = await import("./hooks.ts");
    return hookMain(argv.some(arg => arg === "--ascii" || arg === "--color" || arg.startsWith("--color=")) ? parseCommand(argv).positionals : argv.slice(1));
  }
  if (argv[0] === "ingest") {
    // Capture-only native intake: no project/home override, policy bypass or curated write capability.
    const parsed = parseCommand(argv);
    if (parsed.options["--help"] === true) return commandHelp(argv);
    const kind = parsed.positionals[0];
    if (parsed.positionals.length !== 1 || !["codex", "kimi", "pi", "qwen", "opencode", "gemini", "agy"].includes(kind ?? "")) throw new Error("usage: amem ingest codex|kimi|pi|qwen|opencode|gemini|agy [--since ISO] [--json]");
    if (kind === "opencode" || kind === "gemini" || kind === "agy") {
      const { ingestHost } = await import("./ingest-hosts.ts");
      // #647: the Gemini SessionEnd hook passes its JSON on stdin; only transcript_path is read from it, and a bad input ingests nothing.
      let transcript: string | undefined;
      if (parsed.options["--hook-input"] === true) {
        if (kind !== "gemini") throw new Error("--hook-input applies only to amem ingest gemini");
        try {
          const input = JSON.parse((context.stdin ?? (() => readFileSync(0, "utf8")))().slice(0, 64 * 1024)) as { transcript_path?: unknown };
          if (typeof input.transcript_path === "string" && input.transcript_path.startsWith("/")) transcript = input.transcript_path;
        } catch { /* fail open: no transcript, nothing ingested */ }
        if (transcript === undefined) return parsed.options["--json"] === true ? JSON.stringify({ files: 0, read: 0, imported: 0, skipped: 0, spooled: 0, remaining: false, errors: 0 }, null, 2) : "";
      }
      const result = await ingestHost(kind, { cwd: context.cwd ?? process.cwd(), base: memoryHome(context.env ?? process.env), env: context.env ?? process.env,
        ...(transcript ? { transcript } : {}), ...(typeof parsed.options["--since"] === "string" ? { since: parsed.options["--since"] as string } : {}) });
      return parsed.options["--json"] === true ? JSON.stringify(result, null, 2) : ingestText(kind, result as IngestReceipt, outputStyle(context, parsed.options), reportWidth(context));
    }
    const { ingestTranscript } = await import("./ingest.ts");
    const thread = kind === "codex" ? await codexThread(context) : undefined;
    const result = await ingestTranscript(kind as IngestKind, {
      cwd: context.cwd ?? process.cwd(), base: memoryHome(context.env ?? process.env),
      ...(thread ? { thread } : {}),
      ...(typeof parsed.options["--since"] === "string" ? { since: parsed.options["--since"] as string } : {}),
    });
    return parsed.options["--json"] === true ? JSON.stringify(result, null, 2) : ingestText(kind as IngestKind, result, outputStyle(context, parsed.options), reportWidth(context),
      typeof parsed.options["--since"] === "string" ? parsed.options["--since"] : undefined);
  }
  // Help and version carry no memory data.
  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "version")) return `amem ${VERSION}`;
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "help")) return commandHelp();
  if (argv[0] === "--version" || argv[0] === "version") return `amem ${VERSION}`;
  if (argv[0] === "help") {
    // #590 H7: `help <unknown>` is a usage error, not the overview.
    const words = argv.slice(1).filter(word => !word.startsWith("-"));
    if (words.length && commandPath(argv.slice(1)).length < words.length) throw new CommandUsageError(`unknown command ${words.join(" ")}`);
    return commandHelp(argv.slice(1));
  }
  if (argv[0] === "--help" || argv.includes("--help")) return commandHelp(argv);
  let parsed;
  try {
    parsed = parseCommand(argv);
    // #590 H7: these groups do nothing bare (eval and capacity run their own report; spool and eval audit name their usage themselves).
    if (["project", "skills", "formats", "note", "import"].includes(parsed.path.join(" "))) throw new CommandUsageError(`amem ${parsed.path.join(" ")} needs a command`);
    if (parsed.path[0] === "version") return `amem ${VERSION}`;
    if (parsed.path[0] === "manifest") return JSON.stringify(manifest(), null, parsed.options["--json"] === true ? undefined : 2);
    if (parsed.path[0] === "completion") {
      if (parsed.positionals.length !== 1) throw new CommandUsageError("usage: amem completion zsh|bash|fish");
      return completionScript(parsed.positionals[0]!);
    }
  } catch (error) {
    if (argv.find(arg => !arg.startsWith("--")) === "completion") Object.assign(error as Error, { exitCode: 2 });
    throw error;
  }
  const limitKey = limitKeys.get(parsed.path.join(" "));
  // searchAllProjects takes its default from the same settings read as its ranking and windows.
  if (limitKey && parsed.options["--limit"] === undefined && !(limitKey === "search.limit" && parsed.options["--all-projects"] === true)) {
    const limit = await configuredFlag(limitKey);
    if (limit !== undefined) {
      parsed.options["--limit"] = String(limit);
      parsed.rawArgs.push("--limit", String(limit));
    }
  }
  if (parsed.path[0] === "capacity" && parsed.options["--disk-share"] === undefined) {
    const share = await configuredFlag("capacity.disk_share");
    if (share !== undefined) parsed.options["--disk-share"] = String(share);
  }
  const dispatch = () => runParsedCommand(argv, context, parsed);
  // Cross-project listings budget each shard separately. Fenced history,
  // snapshot-only inspection and commands that can write keep their own waits.
  const display = ["search", "list", "show", "graph", "goal list", "goal show", "review list", "review show", "brief", "vault-candidates"];
  return display.includes(parsed.path.join(" ")) && !parsed.options["--all-projects"] && !parsed.options["--read-only"]
    && !parsed.options["--history"] && parsed.options["--as-of"] === undefined
    && !(parsed.path[0] === "vault-candidates" && parsed.options["--project"] !== undefined) ? withReadDeadline(dispatch, newReadDeadline(memoryHome())) : dispatch();
}

async function runParsedCommand(argv: readonly string[], context: CliContext, parsed: ReturnType<typeof parseCommand>): Promise<string> {
  const { definition, options, rawArgs: args } = parsed;
  const identity = cliAttribution() ?? { actor: "person" as const, peer: "person" }, actor = identity.actor;
  if (parsed.path[0] === "migrate" && options["--sync-placement"] === true) {
    const modes = ["--dry-run","--apply","--resume","--abandon","--deactivate"].filter(key=>options[key]===true);
    // #660: the saved-plan file and root discovery belong to the checkpoint preview only.
    if ((options["--out"] !== undefined || options["--discovered-writers"] !== undefined)
      && (options["--checkpoint"] !== true || ["--confirm","--resume","--abandon","--json"].some(key => options[key] !== undefined && key !== "--json") || options["--discovered-writers"] !== undefined && options["--writer-root"] !== undefined))
      throw new AgentUsageError("--out <file> and --discovered-writers apply only to a checkpoint preview: amem migrate --sync-placement --checkpoint --discovered-writers --out checkpoint-plan.json (or --writer-root <install root>, repeated, instead of --discovered-writers), then amem migrate --sync-placement --checkpoint --confirm --plan checkpoint-plan.json.");
    if (modes.length>1 || parsed.positionals.length || ["--shards","--public-prune-view","--generation","--deactivate"].some(key=>options[key]!==undefined))
      throw new AgentUsageError("Sync placement is a home-wide forward-only migration; use only --sync-placement with --dry-run, --apply, --resume or pre-marker --abandon and the writer roots, never combine migration families or deactivate.");
    if (options["--list-remote"] === true && (modes.length || options["--admit"] !== undefined || options["--from-remote"] === true || options["--writer-root"] !== undefined || options["--confirm"] === true || options["--checkpoint"] === true || options["--plan"] !== undefined))
      throw new AgentUsageError("Remote realm listing uses only --sync-placement --list-remote and optional --json.");
    if (options["--writers"] === true && (modes.length || ["--admit","--list-remote","--from-remote","--writer-root","--confirm","--checkpoint","--checkpoint-on-bound","--plan"].some(key=>options[key]!==undefined)))
      throw new CommandUsageError("usage: amem migrate --sync-placement --writers [--json]");
    if (options["--from-remote"] === true && options["--admit"] === undefined)
      throw new AgentUsageError("--from-remote requires --sync-placement --admit <project>.");
    if (options["--checkpoint-on-bound"] !== undefined) {
      if (modes.length || ["--checkpoint","--admit","--list-remote","--from-remote","--writer-root","--plan"].some(key=>options[key]!==undefined) || !["on","off"].includes(String(options["--checkpoint-on-bound"])))
        throw new AgentUsageError("The sync-run checkpoint opt-in uses only --sync-placement --checkpoint-on-bound on|off, previewing by default and writing with --confirm.");
    } else if (options["--checkpoint"] === true) {
      // #288 step 3: preview (default), --confirm --plan, --resume or --abandon; one mode at a time.
      const chosen = [options["--confirm"] === true, options["--resume"] === true, options["--abandon"] === true].filter(Boolean).length;
      if (options["--admit"] !== undefined || options["--list-remote"] === true || options["--from-remote"] === true || options["--apply"] === true || options["--dry-run"] === true || chosen > 1 || (options["--confirm"] === true) !== (options["--plan"] !== undefined)
        || (options["--resume"] === true || options["--abandon"] === true) && options["--writer-root"] !== undefined)
        throw new AgentUsageError("A placement checkpoint previews with --sync-placement --checkpoint --writer-root <install root> (repeat) or --discovered-writers, saves the plan with --out checkpoint-plan.json, then confirms with amem migrate --sync-placement --checkpoint --confirm --plan checkpoint-plan.json (the plan names its writer roots), or uses --resume / --abandon alone.");
    } else if (options["--plan"] !== undefined) {
      throw new AgentUsageError("--plan applies only to --sync-placement --checkpoint --confirm.");
    } else if (options["--admit"] !== undefined) {
      if (options["--writer-root"] !== undefined || options["--confirm"] === true && options["--abandon"] !== true)
        throw new AgentUsageError("Admitting one realm uses only --sync-placement --admit <project> with --dry-run, --apply, --resume or --abandon --confirm; writer roots belong to initial activation.");
    } else if (options["--confirm"] === true) {
      throw new AgentUsageError("--confirm applies only to --sync-placement --admit <project> --abandon or --sync-placement --checkpoint --plan <file>; other placement modes keep their own confirmation.");
    }
  } else if (parsed.path[0] === "migrate" && options["--writers"] !== undefined) {
    throw new CommandUsageError("usage: amem migrate --sync-placement --writers [--json]");
  } else if (parsed.path[0] === "migrate" && (options["--writer-root"] !== undefined||options["--abandon"]!==undefined||options["--admit"]!==undefined||options["--list-remote"]!==undefined||options["--from-remote"]!==undefined||options["--checkpoint"]!==undefined||options["--plan"]!==undefined||options["--out"]!==undefined||options["--discovered-writers"]!==undefined)) {
    throw new AgentUsageError("--writer-root, --abandon, --admit, --list-remote, --from-remote, --checkpoint, --plan, --out and --discovered-writers apply only to --sync-placement; run amem migrate --sync-placement --dry-run to review the inventory.");
  }
  if (parsed.path[0] === "skills" && parsed.path[1] === "status") {
    if (parsed.positionals.length !== 0) throw new CommandUsageError("usage: amem skills status [--workspace <dir>] [--json]");
    const { skillsStatus } = await import("./skills-status.ts");
    const workspace = typeof options["--workspace"] === "string" ? options["--workspace"] : undefined;
    const report = skillsStatus({ cwd: context.cwd ?? process.cwd(), env: context.env ?? process.env, ...(workspace !== undefined ? { workspace } : {}) });
    assertAgentAdministrative(report, configuredPolicy(memoryHome(), context.cwd ?? process.cwd()));
    if (options["--json"] === true) return JSON.stringify(report, null, 2);
    const { skillsStatusText } = await import("./skills-status-text.ts");
    return skillsStatusText(report);
  }
  if (parsed.path[0] === "skills" && parsed.path[1] === "remove") {
    if (parsed.positionals.length !== 1) throw new CommandUsageError("usage: amem skills remove claude|codex|kimi|qwen [--apply] [--json]");
    const { removeSkills } = await import("./setup.ts");
    const rows = removeSkills(parsed.positionals[0]!, options["--apply"] === true, { env: context.env ?? process.env });
    if (rows.some(row => row.refused || row.report?.actions.some(a => ["refused", "foreign", "modified"].includes(a.change)))) context.onExitCode?.(1);
    if (options["--json"] === true) return JSON.stringify(rows, null, 2);
    return rows.flatMap(row => row.report ? [`amem skills remove ${row.target}${options["--apply"] === true ? "" : " (preview; rerun with --apply to remove)"}: ${row.report.root}${row.report.linkedFrom ? ` (linked from ${row.report.linkedFrom})` : ""}`, "NAME                 CHANGE     PATH / REASON", ...row.report.actions.map(a => `${a.name.padEnd(20)} ${a.change.padEnd(10)} ${a.path}${a.reason ? ` / ${a.reason}` : ""}`)] : [`amem skills remove ${row.target}: refused / ${row.reason}`]).join("\n");
  }
  if (parsed.path[0] === "skills" && parsed.path[1] === "export") {
    if (parsed.positionals.length !== 1) throw new CommandUsageError("usage: amem skills export <dir> [--json]");
    const { exportSkills } = await import("./skills-install.ts");
    const destination = parsed.positionals[0]!;
    const report = exportSkills(destination.trim() ? resolve(context.cwd ?? process.cwd(), destination) : destination, {
      env: context.env ?? process.env, ...(compiledBuild() ? { packageVersion: VERSION } : {}),
    });
    if (report.actions.some(a => ["refused", "foreign", "modified"].includes(a.change)) && !report.actions.some(a => a.change === "install" || a.change === "replace")) context.onExitCode?.(1);
    if (options["--json"] === true) return JSON.stringify(report, null, 2);
    return [`amem skills export: ${report.root}${report.linkedFrom ? ` (linked from ${report.linkedFrom})` : ""}`, "NAME                 CHANGE     PATH / REASON", ...report.actions.map(a => `${a.name.padEnd(20)} ${a.change.padEnd(10)} ${a.path}${a.reason ? ` / ${a.reason}` : ""}`)].join("\n");
  }
  if (parsed.path[0] === "setup") {
    if (options["--retire"] === true) {
      const { runHookRuntimeRetirement, setupMemoryHome } = await import("./setup.ts");
      const env = context.env ?? process.env;
      const result = runHookRuntimeRetirement(env, options["--json"] === true,
        options["--confirm"] === true ? options["--fingerprint"] as string : undefined);
      if (!result.ok) context.onExitCode?.(1);
      if (actor === "agent") {
        const policy = configuredPolicy(setupMemoryHome(env), context.cwd ?? process.cwd());
        assertAgentAdministrative(result.result, policy);
        assertAgentAdministrative(result.output, policy);
      }
      return result.output;
    }
    if (options["--retire-receipt"] === true) {
      const { retireSetupReceipt, SETUP_TARGETS } = await import("./setup.ts");
      const target = SETUP_TARGETS.find(item => item === parsed.positionals[0])!;
      const result = retireSetupReceipt(target, { env: context.env, cwd: context.cwd, confirm: options["--confirm"] === true });
      if (options["--json"] === true) return JSON.stringify(result, null, 2);
      if (result.state === "eligible") return `The ${target} setup receipt names a removed install and agent-suite wiring is verified.\nTo retire it, run ${result.confirmCommand}`;
      return result.state === "retired" ? `Retired the ${target} setup receipt.` : `No ${target} setup receipt found.`;
    }
    if (options["--refresh"] === true) {
      const { refreshAgyWorkspaces, agyRefreshText, setupMemoryHome } = await import("./setup.ts");
      const mode = options["--apply"] === true ? "apply" : "preview", env = context.env ?? process.env;
      const result = refreshAgyWorkspaces(mode, { env, stdinTTY: context.stdinTTY ?? process.stdin.isTTY,
        ...(typeof options["--root"] === "string" ? { root: options["--root"] } : {}), ...(options["--adopt-current"] === true ? { adoptCurrent: true } : {}) });
      if (result.workspaces.some(row => row.change === "refused" || mode === "apply" && row.change === "not-checked")) context.onExitCode?.(1);
      const output = options["--json"] === true ? JSON.stringify(result, null, 2) : agyRefreshText(result, mode);
      if (actor === "agent") {
        const policy = configuredPolicy(setupMemoryHome(env), context.cwd ?? process.cwd());
        assertAgentAdministrative(result, policy);
        assertAgentAdministrative(output, policy);
      }
      return output;
    }
    if (options["--list"] === true) {
      if (parsed.positionals[0] === "hook-runtime") {
        const { listHookRuntimeCache, setupMemoryHome } = await import("./setup.ts");
        const env = context.env ?? process.env;
        const { result, output } = listHookRuntimeCache(env, options["--json"] === true);
        if (actor === "agent") {
          const policy = configuredPolicy(setupMemoryHome(env), context.cwd ?? process.cwd());
          assertAgentAdministrative(result, policy);
          assertAgentAdministrative(output, policy);
        }
        return output;
      }
      const { setupMemoryHome } = await import("./setup.ts");
      const home = setupMemoryHome(context.env ?? process.env);
      const result = listAgyReceiptLocations(home);
      const lines = result.receipts.flatMap(receipt => [`${receipt.state}: ${receipt.workspace}`, `  ${receipt.apply}`, `  ${receipt.undo}`]);
      if (result.incomplete) lines.push("Some Antigravity setup receipts could not be listed safely.");
      else if (!lines.length) lines.push("No Antigravity setup receipts found.");
      const output = options["--json"] === true ? JSON.stringify(result, null, 2) : lines.join("\n");
      if (actor === "agent") {
        const policy = configuredPolicy(home, context.cwd ?? process.cwd());
        assertAgentAdministrative(result, policy);
        assertAgentAdministrative(output, policy);
      }
      return output;
    }
    if (parsed.positionals.length !== 1 || options["--apply"] === true && options["--undo"] === true
      || options["--adopt-current"] === true && (options["--apply"] !== true || parsed.positionals[0] === "console")) throw new CommandUsageError("usage: amem setup claude|codex|kimi|pi|qwen|jcode|opencode|gemini|agy|all|console [--root <abs path>] [--apply [--adopt-current]|--undo] | amem setup hook-runtime [--apply|--undo] [--json] | amem setup hook-runtime --list [--json] | amem setup hook-runtime --retire [--confirm --fingerprint <hex>] [--json] | amem setup agy --list [--json] | amem setup agy --refresh [--root <abs path>] [--apply [--adopt-current]] [--json]");
    if (parsed.positionals[0] === "console") {
      const { consoleSetup, consoleSetupText } = await import("./setup-console.ts");
      const mode = options["--apply"] === true ? "apply" : options["--undo"] === true ? "undo" : "preview";
      const root = typeof options["--root"] === "string" ? (await import("./setup.ts")).installRoot(options["--root"]).path : undefined;
      const result = root === undefined ? consoleSetup(mode, context.env ?? process.env) : consoleSetup(mode, context.env ?? process.env, join(root, "src", "ui", "plugin.ts"));
      return options["--json"] === true ? JSON.stringify(result, null, 2) : consoleSetupText(result, mode);
    }
    const { runSetup } = await import("./setup.ts");
    return runSetup(parsed.positionals[0]!, options["--apply"] === true ? "apply" : options["--undo"] === true ? "undo" : "preview", {
      env: context.env ?? process.env, stdinTTY: context.stdinTTY ?? process.stdin.isTTY, cwd: context.cwd ?? process.cwd(),
      ...(typeof options["--root"] === "string" ? { root: options["--root"] } : {}),
      ...(options["--adopt-current"] === true ? { adoptCurrent: true } : {}),
      ...(context.setupConfirm ? { confirm: context.setupConfirm } : {}), json: options["--json"] === true, style: outputStyle(context, options), columns: reportWidth(context), verbose: options["--verbose"] === true,
    });
  }
  if (parsed.path[0] === "show" && options["--read-only"] === true) {
    const ids = parsed.positionals.map(id => id.replace(/^mem:/, ""));
    if (options["--json"] !== true || options["--history"] !== undefined || options["--as-of"] !== undefined
      || ids.length < 1 || ids.length > 128 || ids.some(id => !/^[a-f0-9]{32}$/.test(id)))
      throw new CommandUsageError("usage: amem show <full-entry-id>... --json --read-only (1 to 128 IDs, without history flags)");
    const base = memoryHome(), cwd = context.cwd ?? process.cwd();
    const refusePurge = () => new ReadOnlyShowRefusal("Read-only show refused [cause: pending-purge]. Run amem purge --resume before retrying.");
    if (purgePending(base)) throw refusePurge();
    assertFormatFloor(base, "curated");
    const project = resolveAlias(base, memoryProjectKey(cwd));
    const { readProjectCurrentViews } = require("./memory/read-curated-entries.ts") as typeof import("./memory/read-curated-entries.ts");
    let snapshot;
    try { snapshot = readProjectCurrentViews(base, project, ids); }
    catch (error) { if (purgePending(base)) throw refusePurge(); throw error; }
    if (purgePending(base)) throw refusePurge();
    if (snapshot.incomplete) {
      const next = snapshot.reason === "pending-wal" ? "Let the writers close and retry amem show --json --read-only."
        : snapshot.reason === "stale" || snapshot.reason === "cold" ? "Run amem list --limit 1 to refresh the index, then retry."
          : "Run amem doctor to check the home before retrying.";
      throw new ReadOnlyShowRefusal(`Read-only show refused [cause: ${snapshot.reason}]. ${next}`);
    }
    const policy = identity.actor === "agent" ? configuredPolicy(base, cwd) : undefined;
    const views = new Map(snapshot.views.map(view => [view.id, view]));
    return JSON.stringify(ids.map(id => {
      const view = views.get(id);
      if (!view || policy && (view.project !== project || !policy.screenStandalone(view)))
        return { id, found: false, cause: "absent-or-withheld" };
      return { id, found: true, revision: candidateTargetRevision(view), view };
    }), null, 2);
  }
  if (identity.actor === "agent") {
    const read = await agentCliRead(parsed, argv, { ...context, columns: reportWidth(context) ?? 80, style: options["--json"] === true ? PLAIN : outputStyle(context, options) });
    if (read !== undefined) return read;
  }
  const goal = parsed.path[0] === "goal", review = parsed.path[0] === "review", sub = goal || review ? parsed.path[1]! : parsed.path[0]!;
  const policyFree = options["--policy-free"] === true;
  const mutating = definition.mutates === true || definition.mutates === "apply" && options["--apply"] === true || definition.mutates === "label" && options["--label"] !== undefined
    || definition.mutates === "confirm" && confirmed(options["--confirm"]);
  // F4: the configured policy (the machine's `amem.config.json`, narrowed by the repository's `.amem/config`) applies to every command that used to need
  // `--policy-free`. The flag is still accepted and means nothing more, so existing scripts keep working.
  const policyCwd = context.cwd ?? process.cwd();
  const policyOf = () => configuredPolicy(memoryHome(), policyCwd);   // the same home every other command here resolves
  const administrative = <T>(value: T): T => { assertAgentAdministrative(value, policyOf()); return value; };
  // Reformat only after the prior human receipt passes the same whole-output screen.
  const screenedLegacy = (legacy: string, formatted: string): string => actor === "agent" && !policyOf().screenStandalone(legacy) ? legacy : formatted;
  // #590 task 429: a mutating command's receipt in a marked session; a denial of either text keeps the existing withheld-receipt line.
  const screenedReceipt = (legacy: string, formatted: string): string =>
    actor === "agent" && (!policyOf().screenStandalone(legacy) || !policyOf().screenStandalone(formatted)) ? "Operation completed; receipt withheld by policy. Run amem status to inspect state." : formatted;
  const screenedReadPair = (legacy: string, formatted: string): string => {
    if (actor === "agent" && (!policyOf().screenStandalone(legacy) || !policyOf().screenStandalone(formatted))) throw new ReadPolicyWithheld();
    return formatted;
  };
  let canonicalProject: string | undefined;
  const boundProject = () => canonicalProject ??= resolveAlias(memoryHome(), memoryProjectKey(context.cwd ?? process.cwd()));
  const commandBinding = (home: string, project: string): (() => void) => {
    const base = realPath(home), selector = readSelector(base).revision, aliases = aliasedKeys(base, project).join("\n");
    const split = shardStatePresent(), shards = split ? JSON.stringify(readShardedSelection(base)) : undefined;
    return () => {
      const currentSplit = shardStatePresent();
      if (realPath(memoryHome()) !== base || resolveAlias(base, memoryProjectKey(policyCwd)) !== project || readSelector(base).revision !== selector || aliasedKeys(base, project).join("\n") !== aliases || projectState(base, project) !== "active" || split !== currentSplit || split && JSON.stringify(readShardedSelection(base)) !== shards) throw new Error("memory command binding changed since preview");
    };
  };
  const outputReady = (ids: readonly string[], project = boundProject()) => {
    if (!context.onOutputReady || !ids.length) return;
    const base = realPath(memoryHome()), assertCurrent = commandBinding(base, project), deliveryId = `cli:${randomUUID()}`, selected = [...new Set(ids)].slice(0, 256);
    context.onOutputReady({ project, ids: selected, rendered: () => {
      let candidates: CandidateStore | undefined;
      // #893: the usage receipt follows emitted output and never waits on a lock; a lost receipt is acceptable.
      try { assertCurrent(); candidates = new CandidateStore({ memoryDir: base, busyTimeoutMs: 0 }); let known = true;
        for (const entryId of selected) known = recordMemoryUse(candidates, { project, entryId, deliveryId }, { rendered: 1 }, { assertCurrent }) && known;
        return known;
      } catch { return false; } finally { try { candidates?.close(); } catch { /* optional telemetry cannot fail emitted output */ } }
    } });
  };
  // #217 PR2: pure argument refusals for spool replay run first, before the administrative policy read touches the home.
  if (sub === "spool") assertSpoolReplayArguments(parsed.path, options);
  if (["migrate", "prune", "capacity", "gc", "project", "alias", "machine", "sync", "import", "dedupe", "consolidate", "spool"].includes(sub)) administrative({ command: parsed.path, arguments: args });
  if (sub === "consolidate") {
    const requested = typeof options["--project"] === "string" ? options["--project"] as string : boundProject();
    if (!requested.trim() || requested.length > 400 || requested.includes("\0")) throw Error("invalid consolidation project");
    const base = memoryHome(), project = resolveAlias(base, requested), aliases = aliasedKeys(base, project);
    // The policy below is narrowed by the repository around the working directory, which is the bound project's. Another project's own repository policy cannot be resolved from here, so screening it with this one would apply the wrong narrowing.
    if (project !== boundProject()) throw Error("consolidate --project must name the current project; run it from the other project's directory to consolidate that one");
    assertProjectActive(base, project);
    readCaptureSettings(base, repoConfigRoot(policyCwd)); // Records are read after the first candidates are queued: refuse an invalid file before that
    const store = curatedStore(project, { deferPromotions: true, screen: () => "keep" });
    let candidates: CandidateStore | undefined;
    try {
      const binding = commandBinding(store.profile.home, boundProject()), policyKey = () => JSON.stringify(configuredPolicyOptions(base, policyCwd));
      const assertCurrent = () => { binding(); assertProjectActive(base, project); if (resolveAlias(base, requested) !== project || aliasedKeys(base, project).join("\n") !== aliases.join("\n")) throw Error("consolidation project binding changed"); };
      candidates = new CandidateStore({ memoryDir: base, reconcile: { canonical: project, aliases } });
      const readRecords = recordWindow(base, project, policyCwd);
      const origin = { peer: identity.peer, at: new Date().toISOString(), ...(captureSessionKey((context.env ?? process.env).AMEM_ORIGIN_SESSION) ? { session: captureSessionKey((context.env ?? process.env).AMEM_ORIGIN_SESSION)! } : {}) };
      const decide = readRecords && loadAmemConfig(base).config.decide;
      const shadow = decide && decide.recordKind === "shadow"
        ? (await import("./memory/record-kind-shadow.ts")).recordKindShadow(base, decide) : undefined;
      const shadowSettings = shadow && JSON.stringify(decide);
      const report = await proposeConsolidation(store, candidates, { project, actor, origin, policy: policyOf, policyVersion: policyKey,
        assertCurrent, ...(readRecords ? { records: readRecords } : {}),
        ...(shadow ? { recordKindShadow: {
          async observe(candidateId, record) {
            if (JSON.stringify(loadAmemConfig(base).config.decide) === shadowSettings) await shadow.observe(candidateId, record);
          },
          finish: () => shadow.finish(),
        } } : {}) });
      return options["--json"] ? JSON.stringify(report, null, 2) : `${report.candidates.length} consolidation candidates queued for amem review; no curated notes changed${report.records ? `; ${report.records.queued} of ${report.records.found} Record(s)${report.records.truncated ? " in the newest 32" : ""}` : ""}${report.alreadyReviewed ? `; ${report.alreadyReviewed} already reviewed` : ""}${report.truncated ? "; scan truncated" : ""}${report.oversized ? `; ${report.oversized} proposals too large` : ""}${report.localExcluded ? `; ${report.localExcluded} local sources excluded` : ""}`;
    } finally { candidates?.close(); store.close(); }
  }
  if (sub === "brief") {
    const intent = options["--for"]; if (typeof intent !== "string" || !intent.trim() || intent.length > 1000 || parsed.positionals.length) throw new CommandUsageError("usage: amem brief --for <intent> [--paths <path>] [--symbols <symbol>] [--bytes N] [--json]");
    const rawBytes = options["--bytes"];
    if (rawBytes !== undefined && !/^[1-9][0-9]*$/.test(String(rawBytes))) throw Error("brief bytes must be a positive decimal integer");
    const maxBytes = rawBytes === undefined ? (await import("./memory/settings.ts")).resolveSetting("brief.bytes", { base: memoryHome() }).value : Number(rawBytes); if (!Number.isSafeInteger(maxBytes) || maxBytes > 8192) throw Error("brief bytes must be 1..8192");
    const project = boundProject(), base = realPath(memoryHome()), paths = repeated(argv, "--paths"), symbols = repeated(argv, "--symbols");
    if (paths.length > 150 || symbols.length > 150 || [...paths, ...symbols].some(value => value.length > 512)) throw Error("brief paths and symbols exceed the input bound");
    // #887: brief stays fail-open: a store it cannot open within the read budget gives an unknown brief, not an error.
    let store: MemoryStore;
    try { store = curatedStore(project, { deferPromotions: true, readDeadline: readDeadline() ?? newReadDeadline(memoryHome()) }); }
    catch (error) {
      if (!readContention(error)) throw error;
      return options["--json"] ? JSON.stringify({ brief: "", bytes: 0, truncated: false, state: "unknown" }, null, 2) : "";
    }
    try {
      const assertCurrent = commandBinding(base, project), repository = boundRepoRoot(policyCwd, base, project), root = repository ?? policyCwd;
      const rootConfirmed = repository !== undefined || project.startsWith("local:") && resolveAlias(base, memoryProjectKey(policyCwd)) === project;
      const settings = () => configuredPolicyOptions(base, policyCwd), policyKey = () => hashJSON(settings()), revision = policyKey(), snapshot = createStandalonePolicy(settings());
      const policy = () => snapshot, policyVersion = () => policyKey();
      if (policyVersion() !== revision) throw Error("brief policy changed before read");
      // #893: a held work-list lock skips preparation instead of delaying this read; writers keep their default wait.
      await prepareWorkBriefCache(base, project, policyCwd, { busyTimeoutMs: 0 });
      const result = await buildIntentBrief(createIntentBriefSource(store, project),
        { project, cwd: root, repo: project, intent, paths, symbols, maxBytes, policy, policyVersion, assertCurrent, now: () => store.readNow(), stale: createRecallStalenessProbe({ cwd: root, rootConfirmed, policy }) });
      assertCurrent(); outputReady(result.items.map(view => view.id), project);
      store.prepareCuratedBriefs([project], { bestEffort: true });
      return options["--json"] ? JSON.stringify({ brief: result.text, bytes: result.bytes, truncated: result.truncated, state: result.state }, null, 2) : result.text;
    } finally { store.close(); }
  }
  if ((options["--history"] === true || options["--as-of"] !== undefined) && (options["--all-projects"] === true || options["--tier"] === "repo")) throw Error("historical recall selects this active project's curated store; cross-project/repo history is unavailable");
  if (sub === "migrate") {
    const modes = ["--apply", "--dry-run", "--resume", "--abandon", "--deactivate"].filter(key => options[key] === true);
    if (modes.length > 1) throw new Error("migration modes are mutually exclusive");
    const mode = options["--apply"] ? "apply" : options["--resume"] ? "resume" : options["--deactivate"] ? "deactivate" : "dry-run";
    if (options["--sync-placement"] === true) {
      if (options["--writers"] === true) {
        const { listPlacementWriters, placementWritersText } = await import("./memory/sync-placement-writer-listing.ts");
        const listing = listPlacementWriters(memoryHome(), fileURLToPath(new URL("..", import.meta.url)), placementDiscovery(context));
        return options["--json"] === true ? JSON.stringify(listing, null, 2) : placementWritersText(listing);
      }
      if (options["--list-remote"] === true) {
        const { discoverRemotePlacementRealms } = await import("./memory/sync-placement-transport.ts");
        const realms = await discoverRemotePlacementRealms(memoryHome(), { ...(context.visibility ? { visibility: context.visibility } : {}) });
        const nextStep = "amem migrate --sync-placement --admit <project> --from-remote --dry-run";
        return options["--json"] === true ? JSON.stringify({ realms, nextStep }, null, 2) : `${realms.map(realm => `scope=${realm.scope} keyHash=${realm.keyHash}; next ${nextStep}`).join("\n") || "no remote-only placement realms"}`;
      }
      if (options["--checkpoint-on-bound"] !== undefined) {
        const { checkpointOnBoundOptInChange } = await import("./memory/sync-placement-opt-in.ts");
        const r = checkpointOnBoundOptInChange(memoryHome(), options["--checkpoint-on-bound"] === "on", options["--confirm"] === true);
        return options["--json"] === true ? JSON.stringify(r, null, 2) : r.text;
      }
      if (options["--checkpoint"] === true) {
        const person = await import("./memory/sync-placement-checkpoint-person.ts");
        const ownRoot = fileURLToPath(new URL("..", import.meta.url));
        // #660: --discovered-writers measures the roots --writers suggests; the preview prints them before anything is confirmed.
        const writerRoots = options["--discovered-writers"] === true
          ? (await import("./memory/sync-placement-writer-listing.ts")).listPlacementWriters(memoryHome(), ownRoot, placementDiscovery(context)).suggestedRoots
          : repeated(argv, "--writer-root");
        // Human output keeps the fixed refusal text. Classified JSON failures exit 1 and carry their safe own fields.
        const checkpointRefusalJson = async (error: unknown): Promise<string> => {
          if (options["--json"] === true && error instanceof person.PlacementCheckpointError && error.causeClass === "history" && error.history) {
            context.onExitCode?.(1);
            return JSON.stringify({ ok: false, refusal: error.history, message: error.message, nextStep: error.history.cause === "bound" ? "retain the history; a window this large needs the multi-plan checkpoint work (#288)" : person.CHECKPOINT_PREVIEW }, null, 2);
          }
          if (options["--json"] === true && error instanceof person.PlacementCheckpointError && error.causeClass === "writer-below-floor") {
            context.onExitCode?.(1);
            return JSON.stringify({ ok: false, refusal: { cause: error.causeClass }, message: error.message }, null, 2);
          }
          if (options["--json"] === true) {
            const { placementWriterRefusalDetail, placementWriterRefusalText, placementWriterBound } = await import("./sync-placement-writer-context.ts");
            const refusal = placementWriterRefusalDetail(error);
            const message = refusal && placementWriterRefusalText(error);
            if (refusal && message) {
              context.onExitCode?.(1);
              // #702: a writer measurement bound keeps its kind, limit, observed count and root position, like the shard-history bound.
              const bound = placementWriterBound(error);
              return JSON.stringify({ ok: false, refusal: bound ? { category: refusal.rootCategory, cause: "bound", ...bound } : { category: refusal.rootCategory, cause: refusal.causeClass }, message }, null, 2);
            }
          }
          throw error;
        };
        if (options["--resume"] === true) { const r = await person.resumePlacementCheckpointPerson(memoryHome()); return options["--json"] === true ? JSON.stringify(r, null, 2) : `sync placement checkpoint: ${r.resumed ? "resumed" : "nothing pending"}; window ${r.window}\nnext: ${r.nextStep}\n`; }
        if (options["--abandon"] === true) { const r = await person.abandonPlacementCheckpointPerson(memoryHome()); return options["--json"] === true ? JSON.stringify(r, null, 2) : `sync placement checkpoint: ${r.abandoned ? `abandoned (${r.removed} staged files removed)` : "nothing pending"}\nnext: ${r.nextStep}\n`; }
        if (options["--confirm"] === true) {
          let saved: unknown;
          try { saved = JSON.parse(readPrunePlanFile(String(options["--plan"]), undefined, 4 * 1024 * 1024)); } catch { throw new Error("The checkpoint --plan file is unreadable or not the saved preview JSON; rerun amem migrate --sync-placement --checkpoint --json with the writer roots and save its output."); }
          const r = await person.confirmPlacementCheckpoint(memoryHome(), saved, { writerRoots, ownRoot }).catch(checkpointRefusalJson);
          if (typeof r === "string") return r;
          return options["--json"] === true ? JSON.stringify(r, null, 2) : `sync placement checkpoint: committed window ${r.window} with one writer renewal (plan ${r.planHash})\nnext: ${r.nextStep}\n`;
        }
        const preview = await person.previewPlacementCheckpoint(memoryHome(), { writerRoots, ownRoot }).catch(checkpointRefusalJson);
        if (typeof preview === "string") return preview;
        const out = typeof options["--out"] === "string" ? options["--out"] : undefined;
        // A marked session's plan and its destination pass the policy screen before any file exists (#660).
        if (out !== undefined) assertAgentAdministrative({ out, preview }, configuredPolicy(memoryHome(), context.cwd ?? process.cwd()));
        if (out !== undefined) { writePrivatePlan(out, JSON.stringify(preview, null, 2) + "\n"); preview.nextStep = `${person.CHECKPOINT_PREVIEW} --confirm --plan ${shellQuoteArg(out)}`; }
        if (options["--json"] === true) return JSON.stringify(preview, null, 2);
        const { placementJournalObjectCompositionText } = await import("./memory/sync-placement-journal-storage.ts"), h = preview.headroom;
        // Counts and hashes only; the sealed plan itself is in --json for the confirm step.
        return `sync placement checkpoint preview: window ${preview.window} -> ${preview.nextWindow}; ${preview.currentObjects} of ${h.limit} live objects now\n`
          + `${placementJournalObjectCompositionText(preview.journalObjects)}\n`
          + `completed plan: ${h.completedPlan.slots} slots + ${h.completedPlan.reservedJournalChunks} reserved journal chunks; prospective plan: ${h.prospectivePlan.state === "cache-only" ? `${h.prospectivePlan.slots} slots + ${h.prospectivePlan.reservedJournalChunks} reserved journal chunks (cache-only; remote may have changed)` : h.prospectivePlan.state === "none" ? "none" : "unavailable without current remote evidence; using completed history"}\n`
          + `headroom after checkpoint: ${h.remaining} of ${h.limit} (live ${h.liveAfter}, next renewal ${h.nextRenewal}, largest plan ${h.largestPlan.slots} + ${h.largestPlan.reservedJournalChunks} reserved journal chunks)\n`
          + `home floor ${preview.requiredHomeFloor}: ${preview.floorReady ? "ready" : `missing; preview amem formats raise home ${preview.requiredHomeFloor}, then --confirm it`}; writers ${preview.writers}; plan ${preview.planHash}\n`
          + `writer roots measured:\n${preview.plan.writerRevision.roots.map(root => `  ${root.root}`).join("\n")}\n`
          + (out !== undefined ? `plan saved: ${out}\n` : "")
          + `next: ${preview.nextStep}\n`;
      }
      if (options["--admit"] !== undefined) {
        const { previewRealmAdmission, planRealmAbandon, applyRealmAdmission } = await import("./memory/sync-placement-realm-admission.ts");
        const project = resolveAdmissionProject(memoryHome(), context.cwd ?? process.cwd(), String(options["--admit"]));
        const { readRemoteAdoption, inspectRemoteAdoptionPending, pendingRemoteAdoptions } = await import("./memory/sync-placement-remote-stage.ts");
        const realm = createHash("sha256").update(project).digest("hex"), recovery = options["--resume"] === true || options["--abandon"] === true;
        const pending = recovery ? pendingRemoteAdoptions(memoryHome()) : undefined;
        const remotePending = recovery && (!!readRemoteAdoption(memoryHome(), realm) || inspectRemoteAdoptionPending(memoryHome(), realm).length > 0 || !!pending?.unknown || !!pending?.hashes.includes(realm));
        if (options["--from-remote"] === true || remotePending) {
          const { remoteRealmAdmission } = await import("./memory/sync-placement-remote-admission.ts");
          const result = await remoteRealmAdmission(memoryHome(), project, { mode: options["--apply"] === true ? "apply" : options["--resume"] === true ? "resume" : options["--abandon"] === true ? "abandon" : "dry-run",
            ...(options["--confirm"] === true ? { confirm: true } : {}), ...(context.visibility ? { visibility: context.visibility } : {}) });
          if (result.state === "preview") result.nextStep = "amem migrate --sync-placement --admit <project> --from-remote --apply";
          const output = result.state === "preview" ? { ...result, admissionNote: REALM_ADMISSION_READ_NOTE } : result;
          if (options["--json"] === true) return JSON.stringify(output, null, 2);
          return `sync placement remote admission: ${result.state}; realm ${result.realm}${result.remoteHead ? `; remote head ${result.remoteHead}` : ""}${result.omitted !== undefined ? `; omitted ${result.omitted}` : ""}${result.nextStep ? `; next ${result.nextStep}` : ""}${result.state === "preview" ? `; ${REALM_ADMISSION_READ_NOTE}` : ""}\n`;
        }
        const result = options["--apply"] === true ? await applyRealmAdmission(memoryHome(), project, { mode: "apply" })
          : options["--resume"] === true ? await applyRealmAdmission(memoryHome(), project, { mode: "resume" })
          : options["--abandon"] === true ? options["--confirm"] === true ? await applyRealmAdmission(memoryHome(), project, { mode: "abandon", confirm: true })
            : planRealmAbandon(memoryHome(), project)
          : previewRealmAdmission(memoryHome(), project);
        const output = "next" in result && result.next ? { ...result, admissionNote: REALM_ADMISSION_READ_NOTE } : result;
        if (options["--json"] === true) return JSON.stringify(output, null, 2);
        // Identifiers and counts only: the named project key never reaches output.
        return `sync placement realm admission: ${result.state}; realm ${result.realm}${realmAdmissionDetail(result)}\n`;
      }
      const { activateSyncPlacement } = await import("./memory/sync-placement-activation.ts");
      const result = await activateSyncPlacement({ memoryDir:memoryHome(),mode:options["--abandon"]?"abandon":mode as "dry-run"|"apply"|"resume",
        writerRoots:repeated(argv,"--writer-root"),ownRoot:fileURLToPath(new URL("..",import.meta.url)),
        ...(mode === "dry-run" ? { writerDiscovery: placementDiscovery(context) } : {}),
        authorize:()=>true });
      // #732: warn (never refuse) when --writer-root omits a root a running process loads.
      const writerRoots = repeated(argv,"--writer-root"), listingModule = writerRoots.length && (mode === "dry-run" || mode === "apply") && !options["--abandon"] ? await import("./memory/sync-placement-writer-listing.ts") : undefined;
      let omittedLive: string[] = [];
      if (listingModule) try { omittedLive = listingModule.omittedLiveRoots(listingModule.listPlacementWriters(memoryHome(), fileURLToPath(new URL("..",import.meta.url)), placementDiscovery(context), { measure: false }), writerRoots); } catch { /* discovery proves nothing */ }
      if (options["--json"] === true) return JSON.stringify(omittedLive.length ? { ...result, warnings: omittedLive.map(root => ({ kind: "live-writer-root-omitted", root })) } : result,null,2);
      // Metadata only: the source reader and locator are never serialized into this receipt.
      // #702 AC2: a writer measurement bound is named in the human headline before the full result.
      const writerBound = (result as { writers?: { refusal?: { cause?: unknown }; message?: unknown } }).writers;
      const boundLine = writerBound?.refusal?.cause === "bound" && typeof writerBound.message === "string" ? `${writerBound.message}\n` : "";
      const liveLine = listingModule && omittedLive.length ? `${listingModule.omittedLiveRootsText(omittedLive)}\n` : "";
      const { applyCommand, ...receipt } = result as Record<string, unknown>;
      const applyLine = typeof applyCommand === "string" ? `\n${applyCommand}\n` : "";
      return `sync placement: ${result.mode}; ${result.active?"active":"inactive"}; home-wide, forward-only (no deactivate)\n${boundLine}${liveLine}${JSON.stringify(receipt,null,2)}${applyLine}`;
    }
    const common = { memoryDir: memoryHome(), ...(options["--generation"] ? { generation: String(options["--generation"]) } : {}), authorizedPerson: true, tty: true };
    if (options["--public-prune-view"] === true) {
      if (options["--deactivate"] || options["--generation"] || options["--shards"]) throw new Error("public prune view is forward-only on an active split; no deactivate, generation replacement or new split");
      if (actor === "agent" && mode !== "dry-run") administrative({ command: "migrate --public-prune-view", mode });
      const result = await activatePublicPruneView({ memoryDir: memoryHome(), mode: mode as "dry-run" | "apply" | "resume", authorizedPerson: true, tty: true });
      return options["--json"] ? JSON.stringify(result, null, 2) : `public prune view: ${result.mode}; generation ${result.generation}; mask build ${result.maskBuildCheck}; forward-only, no deactivation`;
    }
    const shardRequested = options["--shards"] === true || (mode === "resume" && shardStatePresent());
    if (shardRequested) {
      if (mode === "deactivate") throw new Error("--deactivate is not a shard migration mode");
      if (actor === "agent" && mode !== "dry-run") administrative(await migrateShards({ ...common, mode: "dry-run" }));
      const result = await migrateShards({ ...common, mode });
      return options["--json"] ? JSON.stringify(result, null, 2) : (mode === "dry-run" ? screenedReadPair : screenedReceipt)(shardMigrationText(result, outputStyle(context, options)), reports.shardMigrateReportText(result, outputStyle(context, options), { columns: reportWidth(context) ?? 80, ...(context.now ? { now: context.now() } : {}) }));
    }
    if (actor === "agent" && mode === "deactivate") administrative({ target: common.memoryDir, selector: readSelector(common.memoryDir), mode });
    else if (actor === "agent" && mode !== "dry-run") administrative(await migrate({ ...common, mode: "dry-run" }));
    const result = await migrate({ ...common, mode });
    return options["--json"] ? JSON.stringify(result, null, 2) : (mode === "dry-run" ? screenedReadPair : screenedReceipt)(migrationText(result, outputStyle(context, options)), reports.migrateReportText(result, outputStyle(context, options), { columns: reportWidth(context) ?? 80, ...(context.now ? { now: context.now() } : {}) }));
  }
  if (sub === "status") {
    // F1: say where the memory lives and which configuration is in effect. The migration fields keep their names and shape; `home` and `config` are added.
    const where = resolveMemoryHome(), loaded = loadAmemConfig(where.home, repoConfigRoot(policyCwd));
    const { config, source } = loaded;
    // #1129: status works with an invalid settings file, on the built-in values, and says so.
    let settingValues: ReadonlyMap<string, number> | undefined, settingsWarning: string | undefined;
    try {
      settingValues = readSettingValues(where.home);
      settingsWarning = ignoredSettingsWarning([settingValues], actor === "person");
    }
    catch (error) {
      if (!(error instanceof MemorySettingsError)) throw error;
      settingsWarning = `${error.clientText} Until then this report uses the built-in values, and commands that need the settings refuse. ${CAPTURE_EVICTION_PAUSED}.`;
    }
    const recordKindShadow = (await import("./memory/record-kind-shadow.ts")).readRecordKindShadowStatus(where.home, config.decide?.recordKind === "shadow");
    const { resolveStatusProject } = await import("./session-start-input.ts");
    const { sessionRecapStatus } = await import("./session-recap-status.ts");
    const recapProject = await resolveStatusProject(policyCwd, where.home, performance.now() + 1000);
    const captureOffload = recapProject === undefined ? undefined
      : (await import("./memory/capture-offload.ts")).captureOffloadStatus(where.home, recapProject, context.now?.());
    const status = { home: { path: where.home, source: where.source },
      ...(settingsWarning === undefined ? {} : { settingsWarning }),
      ...(captureOffload === undefined ? {} : { captureOffload }),
      ...(config.decide?.recordKind !== undefined || recordKindShadow.lastRun ? { recordKindShadow } : {}),
      config: { machine: source.machine, repo: source.repo, denyPaths: config.denyPaths.length, piiPatterns: config.piiPatterns.length,
        ...(config.briefBytes !== undefined ? { briefBytes: config.briefBytes } : {}), ...(config.excerptBytes !== undefined ? { excerptBytes: config.excerptBytes } : {}),
        ...(config.capturePaths !== undefined ? { capturePaths: config.capturePaths } : {}), ...(Object.keys(config.capture).length ? { capture: config.capture } : {}) },
      // F7: pending candidates, and a warning when any is within the warning window of its age expiry (a shown one is then deleted after its grace period; an unshown one is kept until it is shown).
      candidates: (() => { const bound = boundProject(), summary = pendingSummary(where.home, [bound, ...aliasedKeys(where.home, bound)], Date.now(), true, undefined, candidateLifecycle(settingValues ?? new Map()));
        if (summary === null) return { unavailable: "candidates.db exists but cannot be read" };
        return { ...summary, ...(summary.dueWithin7Days ? { warning: `${summary.dueWithin7Days} candidate${summary.dueWithin7Days === 1 ? "" : "s"} within ${candidateDueWindow(summary)} of expiry: run \`amem review walk\`` } : {}) }; })(),
      ...shardMigrationStatus(where.home),
      // #581: read-only (the SessionStart hook is the only writer of roots.jsonl); present only during a transition, so the default shape is unchanged.
      ...(() => { try { const t = projectTransition(where.home, policyCwd, transitionKey(policyCwd), key => curatedCount(where.home, key, shardDir));
        return t ? { projectTransition: { previousKey: t.previousKey, key: t.key, previousCuratedNotes: t.previousCuratedNotes, aliasCommand: t.aliasCommand, keepCommand: t.keepCommand } } : {}; } catch { return {}; } })(),
      sessionRecap: sessionRecapStatus(where.home, recapProject, config.showSessionRecap === true),
      ...await (async () => {
        // A refused file pauses eviction. A missing file yields an empty map and still uses the default windows.
        if (!settingValues) return {};
        try {
          const bound = boundProject(), { captureAgeOut } = await import("./memory/capture-age-out.ts");
          const ageOut = captureAgeOut(where.home, [bound, ...aliasedKeys(where.home, bound)], Date.now(), undefined, captureSettingsFrom(settingValues));
          return ageOut?.authoredDueWithin7Days ? { captureAgeOut: ageOut } : {};
        } catch { return {}; }
      })() };
    const human = { ...status, recordKindShadow } as unknown as StatusView;
    const rendered = options["--json"] ? JSON.stringify(status, null, 2) : statusText(human, outputStyle(context, options), reportOptions(context, options));
    // #1022: the report is administrative metadata, so a marked session is screened twice over the built report, never field by field.
    if (actor === "agent") {
      const screen = createStandalonePolicy({ denyPaths: config.denyPaths, piiPatterns: config.piiPatterns });
      assertAgentAdministrative(options["--json"] ? status : human, screen); assertAgentAdministrative(rendered, screen);
    }
    return rendered;
  }
  if (parsed.path[0] === "formats" && parsed.path[1] === "raise") {
    const { pairedWriter } = await import("./compiled-pair.ts");
    const { planFormatRaise, applyFormatRaise, formatRaiseRefusal, installVersion, runningAmemRoots, unrecognizedAmemProcess } = await import("./memory/formats-raise.ts");
    const { readSetupWriterRoots } = await import("./setup.ts"), { readEffectiveSyncPlacementWriterRoots } = await import("./memory/sync-placement-effective-writers.ts");
    const [surface, minReader] = parsed.positionals;
    if (!surface || !minReader || parsed.positionals.length !== 2) throw new CommandUsageError("formats raise requires a surface and minimum reader version");
    const home = realPath(memoryHome()), own = realPath(fileURLToPath(new URL("..", import.meta.url)));
    const inventory = (): import("./memory/formats-raise.ts").FormatWriterInventory => {
      const writers: import("./memory/formats-raise.ts").FormatWriter[] = [], incomplete: string[] = [], seen = new Set<string>();
      const add = (source: "setup" | "sync-placement" | "running" | "library-host" | "self", root: string, pid?: number, host?: string) => {
        let canonical = root; try { canonical = realPath(root); } catch { /* a missing root reads as an unknown version */ }
        const key = `${source}\0${canonical}\0${pid ?? ""}`; if (seen.has(key)) return; seen.add(key);
        writers.push({ source, root: canonical, version: installVersion(canonical), ...(pid !== undefined ? { pid } : {}), ...(host !== undefined ? { host } : {}) });
      };
      add("self", own);
      try { for (const root of readSetupWriterRoots(home)) add("setup", root); } catch (error) { incomplete.push(`setup receipts: ${(error as Error).message.split("\n")[0]}`); }
      if ((readPlacementRuntimeMarkers(home).profile as { publicationFormat?: string } | undefined)?.publicationFormat === "agent-mem.sync-placement/v1") {
        try { for (const root of readEffectiveSyncPlacementWriterRoots(home)) add("sync-placement", root); } catch { incomplete.push("sync-placement writer roots unreadable"); }
      }
      let processArgs: string[] | undefined;
      try {
        const starts = new Map<number, string>();
        const rows = context.processTable ? context.processTable() : formatProcessTable("args", starts);
        // Unlike placement suggestions, the floor must account for possibly loaded, now absent preloads too.
        const running = runningAmemRoots(() => rows, context.embeddedAmem, () => incomplete.push("running writer limit exceeded"));
        for (const { pid, root, host } of running) add(host ? "library-host" : "running", root, pid, host);
        const names = context.processTable ? undefined : formatProcessTable("comm", starts);
        const admitPair = (pid: number, deadline: number) => {
          const pair = pairedWriter(pid, starts.get(pid) ?? "", deadline);
          if (!pair || installVersion(pair.root) !== pair.version) return false;
          writers.push({ source: "running", root: pair.root, version: pair.version, pid });
          return true;
        };
        if (unrecognizedAmemProcess(rows, running, names, admitPair)) incomplete.push("an amem executable is running; stop it before retrying amem formats raise");
        processArgs = rows.split("\n");
      } catch { incomplete.push("running processes could not be listed"); }
      return { writers: writers.sort((a, b) => a.source.localeCompare(b.source) || a.root.localeCompare(b.root) || (a.pid ?? 0) - (b.pid ?? 0)), incomplete, ...(processArgs ? { processArgs } : {}) };
    };
    const now = context.now ? () => new Date(context.now!()) : undefined;
    const plan = planFormatRaise(home, surface, minReader, inventory(), now);
    if (options["--confirm"] !== true) {
      const refusal = formatRaiseRefusal(plan);
      if (options["--json"] === true) return JSON.stringify({ ...plan, refusal: refusal ?? null }, null, 2);
      const s = outputStyle(context, options), out = new Report(reportWidth(context) ?? 80, s.ascii, { sanitize: singleLine, keepTokensWhole: true });
      out.header("amem", "Format floor"); out.section("Preview"); out.bullet("pending", "Review the proposed floor before confirming.");
      out.kv([["Surface", plan.record.surface], ["Minimum reader", plan.record.minReader], ["Since", plan.record.since], ["File", plan.file], ["Existing", plan.existing.length ? plan.existing.map(floor => `${floor.surface} >= ${floor.minReader}`).join(", ") : "none"]]);
      out.section("Writers", String(plan.writers.length));
      if (plan.writers.length) out.table(["SOURCE", "VERSION", "INSTALL"], plan.writers.map(writer => [writer.source, writer.version ?? (plan.absent.includes(writer) ? "absent" : "?"), `${writer.root}${writer.pid ? ` (pid ${writer.pid}${writer.host ? `, ${writer.host}` : ""})` : ""}`]), 2);
      else out.note("No writers found.");
      // #660: a removed install cannot open this home, so it is shown but never counted as a writer below the floor.
      if (plan.absent.length) out.note(`${plan.absent.length} removed install${plan.absent.length === 1 ? "" : "s"} (absent on disk, no live process) not counted.`);
      if (refusal) { out.section("Attention"); out.bullet("warn", refusal); }
      else out.next(`amem formats raise ${surface} ${minReader} --confirm`);
      const legacy = [`preview: append ${JSON.stringify(plan.record)} to ${plan.file}`, `existing floors: ${plan.existing.length ? plan.existing.map(floor => `${floor.surface}>=${floor.minReader}`).join(", ") : "none"}`, `writers checked (${plan.writers.length}):`, ...plan.writers.map(writer => `  ${writer.source.padEnd(14)} ${writer.version ?? (plan.absent.includes(writer) ? "absent" : "unknown")}  ${writer.root}${writer.pid ? ` (pid ${writer.pid}${writer.host ? `, ${writer.host}` : ""})` : ""}`), refusal ? `refused: ${refusal}` : `ready: rerun with --confirm to append the record`].join("\n");
      return screenedLegacy(legacy, out.render(s.color).join("\n"));
    }
    const record = applyFormatRaise(plan, () => planFormatRaise(home, surface, minReader, inventory(), now));
    if (options["--json"] === true) return JSON.stringify({ appended: record, file: plan.file }, null, 2);
    const s = outputStyle(context, options), out = new Report(reportWidth(context) ?? 80, s.ascii, { sanitize: singleLine });
    out.bullet("ok", `Appended ${record.surface} minimum reader ${record.minReader} to ${plan.file}.`);
    return screenedLegacy(`appended ${JSON.stringify(record)} to ${plan.file}`, out.render(s.color).join("\n"));
  }
  if (sub === "doctor") {
    // F15: one read-only report; see src/memory/doctor.ts for exactly what "read-only" covers.
    const where = resolveMemoryHome();
    // #1048: a marked session reads the person's report, screened the way a marked `amem status` read is. The object each
    // presentation is built from and the exact string returned are screened whole, so a purge payload, a wrapped report or a
    // rendered one-liner is withheld rather than trimmed field by field. The person's read opens no policy.
    // #1048: a clean report can render past the standalone policy's 16 KiB per-string bound, where the whole-string snapshot would
    // refuse it for its size alone. screenDoctorRead (src/memory/policy.ts) owns that bound, the 256 KiB whole-value bound and the
    // string checks, so the same inputs get the same verdict as a marked read. A report over the cap is withheld, never chunked
    // (a match could straddle a split), truncated or retried.
    const doctorOut = (payload: unknown, rendered: string): string => {
      if (actor !== "agent") return rendered;
      // A payload that cannot round-trip through JSON is refused before any policy is built, as it always was.
      let plain: unknown;
      try { plain = JSON.parse(JSON.stringify(payload)); }
      catch { throw Error("Memory operation unavailable or refused; no partial result is shown."); }
      const cause = screenDoctorRead(plain, rendered, configuredPolicyOptions(memoryHome(), policyCwd));
      if (cause === "report_too_large") throw new ReadReportTooLarge();
      if (cause !== null) throw new ReadPolicyWithheld();
      return rendered;
    };
    if (purgePending(where.home)) {
      const { readPurgeState } = await import("./memory/purge-generation.ts");
      let phase: "prepared" | undefined;
      try { phase = readPurgeState(where.home)?.phase; } catch { /* Unreadable evidence still blocks admission. */ }
      const purge = { status: "pending", file: PURGE_INTENT_FILE, ...(phase ? { phase } : {}),
        next: "Keep this home closed and retain the barrier for recovery. See docs/purge-design.md, Placement cut and recovery." };
      const payload = { purge };
      return doctorOut(payload, options["--json"] ? JSON.stringify(payload, null, 2) : `Local purge pending (${purge.file}). ${purge.next}`);
    }
    const remoteMove = !currentSuccessorBinding(where.home) && purgePublicationRefusal(where.home)
      ? { status: "remote-move-required", remote: "unreached", next: PURGE_REMOTE_MOVE } as const
      : undefined;
    let project: string, aliases: string[] = [], aliasFailure: AliasLogError | undefined;
    try { project = boundProject(); aliases = aliasedKeys(where.home, project); }
    catch (error) { if (!(error instanceof AliasLogError)) throw error; project = memoryProjectKey(policyCwd); aliasFailure = error; }
    const report = await doctorReport({ ...(aliasFailure ? { aliasFailure } : {}), includeSettingNames: actor === "person", home: where.home, homeSource: where.source, cwd: policyCwd, project, aliases, now: Date.now(),
      openCurated: (base, settings) => curatedStoreAt(base, project, { deferPromotions: true, ...settings } as StoreOptions), writerDiscovery: placementDiscovery(context) });
    const payload = remoteMove ? { ...report, purge: remoteMove } : report;
    if (options["--json"]) return doctorOut(payload, JSON.stringify(payload, null, 2));
    const reportText = doctorText(report, outputStyle(context, options), reportOptions(context, options));
    return doctorOut(payload, remoteMove ? `${reportText}\n\nLocal purge publication block. ${remoteMove.next}` : reportText);
  }
  if (parsed.path.join(" ") === "purge remote") {
    if (options["--delete"] || options["--app-descriptor"] !== undefined) {
      const out = options["--out"], saved = options["--plan"], descriptor = options["--app-descriptor"], confirm = options["--confirm"] === true;
      if (!options["--delete"] || options["--peer"] || options["--rebind"] || typeof descriptor !== "string"
        || (confirm ? typeof saved !== "string" || out !== undefined : typeof out !== "string" || saved !== undefined))
        throw new Error("Remote deletion options are incomplete or conflicting; use amem purge remote --delete --app-descriptor --out to preview, then --delete --app-descriptor --confirm --plan.");
      const home = memoryHome(), env = context.env ?? process.env, cwd = context.cwd ?? process.cwd();
      const { canonicalPurgeBytes, REMOTE_PURGE_MAX_BYTES } = await import("./memory/purge-remote-format.ts");
      const { previewPredecessorDeletion, confirmPredecessorDeletion, decodeRemoteDeletionPlan } = await import("./memory/purge-remote-delete.ts");
      if (confirm) {
        let bytes: Buffer;
        try { bytes = Buffer.from(readPrunePlanFile(resolve(cwd, String(saved)), undefined, REMOTE_PURGE_MAX_BYTES)); }
        catch { throw new Error("The saved remote deletion plan is unreadable; run amem purge remote --delete --out with a new file."); }
        administrative(decodeRemoteDeletionPlan(bytes));
        return JSON.stringify(await confirmPredecessorDeletion(home, bytes, descriptor, { env }), null, 2);
      }
      const plan = administrative(await previewPredecessorDeletion(home, descriptor, { env }));
      const destination = resolve(cwd, String(out));
      administrative({ destination, plan });
      writePrivatePlan(destination, canonicalPurgeBytes(plan).toString("utf8"), "purge");
      return JSON.stringify(plan, null, 2);
    }

    if (options["--peer"] || options["--rebind"]) {
      const peer = options["--peer"] === true, rebind = options["--rebind"] === true;
      const out = options["--out"], saved = options["--plan"], confirm = options["--confirm"] === true;
      if (peer === rebind || (confirm ? typeof saved !== "string" || out !== undefined : typeof out !== "string" || saved !== undefined))
        throw new Error("Use amem purge remote --peer --out or amem purge remote --rebind --out to preview, then confirm the exact saved plan with --confirm --plan.");
      const home = memoryHome(), env = context.env ?? process.env;
      const { readConfiguredPendingPurge } = await import("./memory/purge-peer-configured.ts");
      const { confirmConfiguredPeerPurge, previewPeerPurge, previewPeerPurgeChain } = await import("./memory/purge-peer-cut.ts");
      const { confirmConfiguredSuccessorRebind, previewConfiguredSuccessorRebind } = await import("./memory/purge-rebind-configured.ts");
      const { REMOTE_PURGE_MAX_BYTES, canonicalPurgeBytes } = await import("./memory/purge-remote-format.ts");
      const read = () => readConfiguredPendingPurge(home, env);
      if (confirm) {
        let bytes: Buffer;
        try { bytes = Buffer.from(readPrunePlanFile(resolve(context.cwd ?? process.cwd(), String(saved)), undefined, REMOTE_PURGE_MAX_BYTES)); }
        catch { throw new Error("The saved peer purge or rebind plan is unreadable; run amem purge remote --peer --out or amem purge remote --rebind --out with a new file."); }
        administrative(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
        const done = peer ? await confirmConfiguredPeerPurge(home, bytes, read)
          : await confirmConfiguredSuccessorRebind(home, fileURLToPath(new URL("..", import.meta.url)), bytes, read);
        return JSON.stringify(done, null, 2);
      }
      const peerProof = peer ? await read() : undefined;
      const plan = administrative(peerProof ? peerProof.chain && peerProof.chain.length > 1
        ? previewPeerPurgeChain(home, peerProof.chain) : previewPeerPurge(home, peerProof.pending)
        : await previewConfiguredSuccessorRebind(home, fileURLToPath(new URL("..", import.meta.url)), read));
      const path = resolve(context.cwd ?? process.cwd(), String(out));
      administrative({ destination: path, plan });
      writePrivatePlan(path, canonicalPurgeBytes(plan).toString("utf8"), "purge");
      return JSON.stringify(plan, null, 2);
    }
    const out = options["--out"], saved = options["--plan"], confirm = options["--confirm"] === true;
    if (confirm ? typeof saved !== "string" || out !== undefined : typeof out !== "string" || saved !== undefined)
      throw new Error("Use amem purge remote --out <file> to preview, or amem purge remote --confirm --plan <file> to publish the reviewed plan.");
    const { readFinishedRemotePurge } = await import("./memory/purge-generation.ts");
    const { REMOTE_PURGE_MAX_BYTES, canonicalPurgeBytes, decodeRemotePurgePlan } = await import("./memory/purge-remote-format.ts");
    const { confirmConfiguredRemotePurge, configuredRemotePurgePort } = await import("./memory/purge-remote-configured.ts");
    const { previewRemotePurge } = await import("./memory/purge-remote.ts");
    const home = memoryHome(), ownRoot = fileURLToPath(new URL("..", import.meta.url)), env = context.env ?? process.env;
    const readFinished = () => readFinishedRemotePurge(home);
    // Verify the local predecessor before inspecting remote credentials, including the old-receipt remedy.
    readFinished();
    if (confirm) {
      let bytes: Buffer;
      try { bytes = Buffer.from(readPrunePlanFile(resolve(context.cwd ?? process.cwd(), String(saved)), undefined, REMOTE_PURGE_MAX_BYTES)); }
      catch { throw new Error("The saved remote purge plan is unreadable or too large; run amem purge remote --out with a new file."); }
      administrative(decodeRemotePurgePlan(bytes));
      return JSON.stringify(await confirmConfiguredRemotePurge(home, ownRoot, env, bytes, readFinished), null, 2);
    }
    const plan = administrative(await previewRemotePurge(configuredRemotePurgePort(home, ownRoot, env, readFinished)));
    const destination = resolve(context.cwd ?? process.cwd(), String(out));
    administrative({ destination, plan });
    writePrivatePlan(destination, canonicalPurgeBytes(plan).toString("utf8"), "purge");
    return JSON.stringify(plan, null, 2);
  }
  if (sub === "purge") {
    const acceptUnprovenHandles = options["--accept-unproven-handles"] === true;
    if (options["--print-handle-helper"]) {
      if (parsed.positionals.length || Object.keys(options).some(option => option !== "--print-handle-helper"))
        throw new Error("Handle helper output takes no other purge arguments; run amem purge --print-handle-helper.");
      const instructions = (await import("./memory/purge-handle-helper.ts")).renderPurgeHandleHelperInstructions();
      if (!instructions) throw new Error(/* refusal-by-design: operator-knowledge sudoers principal needs manual review. */ "The local username cannot be used in the helper sudoers entry; consult docs/purge.md for manual cleanup.");
      return instructions;
    }

    const { assertPurgeMatcherPlatform, decodePurgePlan, planPurge, PURGE_PLAN_MAX_BYTES } = await import("./memory/purge-plan.ts");
    const matchFile = options["--match-file"];
    const confirm = options["--confirm"] === true, resume = options["--resume"] === true, saved = options["--plan"];
    if (confirm || resume || saved !== undefined) {
      if (confirm === resume || confirm !== (typeof saved === "string") || parsed.positionals.length || matchFile || options["--out"])
        throw new Error("Use amem purge --confirm --plan <file> for a saved preview, or amem purge --resume to recover a pending cut.");
      const { applyPurge, resumePurge } = await import("./memory/purge-generation.ts");
      if (resume) return JSON.stringify(await resumePurge(memoryHome(), { acceptUnprovenHandles }), null, 2);
      let bytes: string;
      try { bytes = readPrunePlanFile(resolve(context.cwd ?? process.cwd(), String(saved)), undefined, PURGE_PLAN_MAX_BYTES); }
      catch { throw new Error("The saved purge plan is unreadable or too large; run amem purge <full-entry-id> and a new --out file."); }
      const confirmed = administrative(decodePurgePlan(bytes));
      return JSON.stringify(await applyPurge(memoryHome(), confirmed, { acceptUnprovenHandles }), null, 2);
    }
    const out = options["--out"];
    const savingMatcher = typeof matchFile === "string" && typeof out === "string";
    if (savingMatcher) assertPurgeMatcherPlatform();
    if (acceptUnprovenHandles && !savingMatcher)
      throw new Error("Handle acknowledgement requires a matcher plan or pending cut; use amem purge --match-file --out, amem purge --confirm --plan, or amem purge --resume.");
    const plan = administrative(planPurge(memoryHome(), { entryId: parsed.positionals[0] ?? "",
      ...(typeof matchFile === "string" ? { matchFile: resolve(context.cwd ?? process.cwd(), matchFile) } : {}),
      ...(savingMatcher ? { savedHandleProof: { acceptUnprovenHandles } } : {}) }));
    if (typeof out === "string") {
      const destination = resolve(context.cwd ?? process.cwd(), out);
      administrative({ destination, plan });
      writePrivatePlan(destination, JSON.stringify(plan, null, 2) + "\n", "purge");
    }
    return JSON.stringify(plan, null, 2);
  }
  if (sub === "prune") {
    const applying = options["--apply"] === true;
    if (applying ? options["--dry-run"] || options["--cutoff"] || !options["--plan"] : !options["--dry-run"] || !options["--cutoff"] || options["--plan"]) throw new Error("usage: amem prune [--user] --cutoff <UTC> --dry-run | [--user] --apply --plan <file>");
    let input: string | undefined;
    if (applying) {
      input = readPrunePlanFile(String(options["--plan"]));
    }
    const project = boundProject();
    if (options["--user"] === true) {
      if (!shardStatePresent()) throw new Error("prune --user requires an active curated shard migration; the default prune command selects the current project");
      readShardedSelection(memoryHome());
    }
    const base = memoryHome();
    if (options["--user"] !== true) assertProjectActive(base, project);
    if (!applying && !validPruneCutoff(String(options["--cutoff"]), Date.now())) throw Error(PRUNE_CUTOFF_ERROR);
    const store = options["--user"] === true
      ? openShardStore({ memoryDir: base, user: true, deferPromotions: true })
      : openCuratedForReadExact(base, project);
    const auth = { project, actor, authorize: () => true };
    if (!store) {
      const port = emptyProjectPrunePort(base);
      if (applying) {
        const result = administrative(applyPrune(port, input, auth));
        return options["--json"] ? JSON.stringify(result, null, 2) : screenedReceipt(pruneText(result, outputStyle(context, options)), reports.pruneReportText(result, outputStyle(context, options), { columns: reportWidth(context) ?? 80, ...(context.now ? { now: context.now() } : {}) }));
      }
      const plan = administrative(planPrune(port, { cutoff: String(options["--cutoff"]) }, auth));
      return options["--json"] ? JSON.stringify(plan, null, 2) : screenedReadPair(pruneText(plan, outputStyle(context, options)), reports.pruneReportText(plan, outputStyle(context, options), { columns: reportWidth(context) ?? 80, ...(context.now ? { now: context.now() } : {}) }));
    }
    try {
      if (options["--user"] !== true) assertProjectActive(base, project);
      const port = store.prunePort();
      let plan: ReturnType<typeof planPrune>;
      if (applying) { try { plan = JSON.parse(input!) as ReturnType<typeof planPrune>; } catch { throw Error("prune plan unavailable or oversized"); } }
      else plan = planPrune(port, { cutoff: String(options["--cutoff"]) }, auth);
      administrative(plan);
      if (actor === "agent") {
        const ids = new Set(plan.rows?.flatMap(row => row.payload.targets.map(target => target.id)) ?? []);
        administrative(port.snapshot().rows.filter(source => ids.has(source.row.id)).map(source => source.row));
      }
      const result = applying ? applyPrune(port, input, auth) : plan;
      return options["--json"] ? JSON.stringify(result, null, 2) : (applying ? screenedReceipt : screenedReadPair)(pruneText(result, outputStyle(context, options)), reports.pruneReportText(result, outputStyle(context, options), { columns: reportWidth(context) ?? 80, ...(context.now ? { now: context.now() } : {}) }));
    } finally { store.close(); }
  }
  if (sub === "decay") {
    const applying = options["--apply"] === true && options["--confirm"] === true;
    if (options["--confirm"] === true && options["--apply"] !== true) throw new Error("decay --confirm requires --apply");
    const { decayPreview, applyDecay, readDecayCounters, assertExactDecayForget, unusedInjectionTargets } = await import("./memory/decay-review.ts");
    const project = boundProject(), base = memoryHome(), aliases = aliasedKeys(base, project);
    if (options["--propose"] === true && (options["--apply"] || options["--confirm"] || options["--forget"] || options["--days"] || parsed.positionals.length)) throw Error("decay --propose cannot be combined with apply, age or ids; run it alone to queue candidates");
    assertProjectActive(base, project);
    if (options["--days"] !== undefined && !/^[1-9][0-9]*$/.test(String(options["--days"]))) throw new Error("decay days must be a positive decimal integer");
    const days = options["--days"] === undefined ? (await import("./memory/settings.ts")).resolveSetting("decay.days", { base: memoryHome() }).value : Number(options["--days"]);
    const now = Date.now(), cutoff = now - days * 86400_000;
    if (!validDecayWindow(days, now)) throw Error(DECAY_DAYS_ERROR);
    const selected = parsed.positionals.length ? normalizeDecayIds(parsed.positionals) : undefined;
    if (parsed.positionals.length && !selected) throw Error(DECAY_IDS_ERROR);
    const store = openCuratedForReadWithUserFallback(base, project, { deferPromotions: true, onlyWithProjectRows: true });
    if (!store) {
      if (options["--propose"] === true) return options["--json"] ? JSON.stringify({ unusedInjection: 0 }) : "queued 0 unused-injection decay candidates; review with amem review list";
      if (applying) return options["--json"] ? JSON.stringify({ action: options["--forget"] === true ? "forget" : "demote", ids: [] })
        : screenedReadPair("no eligible notes to apply", reports.decayReportText({ kind: "empty" }, outputStyle(context, options), { columns: reportWidth(context) ?? 80, ...(context.now ? { now: context.now() } : {}) }));
      const counters = readDecayCounters(base, [project, ...aliases]);
      const emptyPlan = administrative({ project, profile: hashJSON({ kind: "absent-project-shard/v1", project, selectorRevision: readSelector(base).revision }), days,
        at: new Date(now).toISOString(), cutoff: new Date(cutoff).toISOString(), demoteExpiresAt: new Date(now + NOTE_EXPIRY.ttl).toISOString(),
        entries: [], withheld: 0, citedExemptions: counters === undefined ? null : 0, truncated: false, citationHistory: "unknown" as const });
      const action = options["--forget"] === true ? "FORGET" : "demote";
      const display = [`${action} preview: 0 notes older than ${days} days; citation history unknown (${emptyPlan.citedExemptions ?? "unknown"} observed retained-positive exemptions)`].join("\n");
      return options["--json"] ? JSON.stringify(emptyPlan, null, 2) : screenedReadPair(display, reports.decayReportText({ kind: "preview", plan: emptyPlan, action }, outputStyle(context, options), { columns: reportWidth(context) ?? 80, ...(context.now ? { now: context.now() } : {}) }));
    }
    try {
      const assertCurrent = commandBinding(store.profile.home, project);
      if (options["--propose"] === true) {
        const { readReviewSnapshot } = await import("./memory/review-targets.ts");
        const settings = reviewSettings(base, loadAmemConfig(base, repoConfigRoot(policyCwd)).config.review);
        const candidates = new CandidateStore({ memoryDir: base, reconcile: { canonical: project, aliases } });
        try {
          const targets = unusedInjectionTargets(store, project, readReviewSnapshot(base, [project, ...aliases]), { now: store.readNow(), days: settings.unused_days, threshold: settings.unused_rendered, aliases, screen: view => policyOf().screenStandalone(view), exclude: target => candidates.get(candidateInputId({ project, kind: "decay", target, reason: UNUSED_INJECTION_REASON }), project) !== undefined });
          assertCurrent();
          for (const entry of targets) candidates.put({ project, kind: "decay", target: entry.target, reason: UNUSED_INJECTION_REASON }, "public");
          const receipt = { unusedInjection: targets.length };
          return options["--json"] ? JSON.stringify(receipt) : `queued ${targets.length} unused-injection decay candidates; review with amem review list`;
        } finally { candidates.close(); }
      }
      const settings = { days, ...(selected ? { ids: selected } : {}), aliases, counters: () => readDecayCounters(base, [project, ...aliases]) };
      const current = { ...settings, screen: (note: import("./memory/store.ts").View) => policyOf().screenStandalone(note), assertCurrent };
      const preview = administrative(decayPreview(store, project, current)), action = options["--forget"] === true ? "FORGET" : "demote";
      const display = [`${action} preview: ${preview.entries.length} notes older than ${days} days; citation history unknown (${preview.citedExemptions ?? "unknown"} observed retained-positive exemptions)${preview.truncated ? "; truncated" : ""}`,
        ...preview.entries.map(entry => `${entry.target.id}  revision ${entry.target.revision}  ${entry.view.at}  ${entry.view.kind}: ${terminalSafe(entry.view.title ?? entry.view.text)}`)].join("\n");
      if (!applying) return options["--json"] ? JSON.stringify(preview, null, 2) : screenedReadPair(display, reports.decayReportText({ kind: "preview", plan: preview, action }, outputStyle(context, options), { columns: reportWidth(context) ?? 80, ...(context.now ? { now: context.now() } : {}) }));
      if (!preview.entries.length) return options["--json"] ? JSON.stringify({ action, ids: [] }) : screenedReadPair("no eligible notes to apply", reports.decayReportText({ kind: "empty" }, outputStyle(context, options), { columns: reportWidth(context) ?? 80, ...(context.now ? { now: context.now() } : {}) }));
      if (options["--forget"] === true) assertExactDecayForget(store, preview.entries.map(entry => entry.target.id), project);
      assertCurrent();
      const result = applyDecay(store, preview, { ...current, actor, confirmed: true, forget: options["--forget"] === true });
      return options["--json"] ? JSON.stringify(result, null, 2) : screenedReceipt(`${result.action}: ${result.ids.length} entries${result.expiresAt ? `; expires ${result.expiresAt}` : ""}`, reports.decayReportText({ kind: "applied", ...result }, outputStyle(context, options), { columns: reportWidth(context) ?? 80, ...(context.now ? { now: context.now() } : {}) }));
    } catch (error) { if (error instanceof DecayApplyError) error.jsonOutput = options["--json"] === true; throw error; }
    finally { store.close(); }
  }
  if (sub === "note") {
    // F6: the person writes a curated note. Current attribution and configured policy apply to the complete note.
    const env = context.env ?? process.env, edit = (initial: string) => {
      if (!(context.stdinTTY ?? process.stdin.isTTY)) throw Error("note editor requires a terminal on stdin; provide text or - for non-interactive input");
      return (context.edit ?? ((value: string) => runEditor(env, value)))(initial);
    };
    const kind = (options["--kind"] ?? "finding") as Parameters<typeof buildNote>[0]["kind"];
    const fail: Partial<FailFields> = { ...(typeof options["--approach"] === "string" ? { approach: options["--approach"] } : {}), ...(typeof options["--symptom"] === "string" ? { symptom: options["--symptom"] } : {}),
      ...(typeof options["--cause"] === "string" ? { cause: options["--cause"] } : {}), ...(typeof options["--retry-when"] === "string" ? { retryWhen: options["--retry-when"] } : {}) };
    const evidence = repeated(argv, "--evidence"); if (evidence.length) fail.evidence = evidence;
    let text: string | undefined = parsed.positionals.join(" ");
    if (text === "-") text = (context.stdin ?? (() => readFileSync(0, "utf8")))();
    else if (!text.trim()) {
      text = undefined;
      // No text: a fail note with no field given opens the labelled template, any other note opens an empty file.
      if (kind === "fail" && !Object.keys(fail).length) Object.assign(fail, parseFailTemplate(await edit(FAIL_TEMPLATE)));
      else if (kind !== "fail") text = await edit("");
    }
    const project = boundProject(), policy = policyOf();
    const store = curatedStore(project, { deferPromotions: true, screen: note => policy.screenStandalone(note) ? "promote" : "keep" });
    try {
      const { id } = noteAdd(store, project, { kind, tier: (options["--tier"] ?? "long") as "short" | "long", scope: (options["--scope"] ?? "project") as "project" | "shared",
        ...(text !== undefined ? { text } : {}), ...(typeof options["--title"] === "string" ? { title: options["--title"] } : {}), ...(Object.keys(fail).length ? { fail } : {}) }, policy);
      return options["--json"] ? JSON.stringify({ id, kind }, null, 2) : `added ${kind} note ${id}`;
    } finally { store.close(); }
  }
  if (review) {
    if (sub === "targets") {
      const { reviewTargets, readReviewSnapshot, reviewUse, noRecentReview } = await import("./memory/review-targets.ts");
      const base = memoryHome(), bound = boundProject(), project = options["--project"] === undefined ? bound : resolveAlias(base, String(options["--project"]));
      if (project !== bound) throw Error("review targets can screen only the current project's policy; run it from that project's checkout");
      const rawLimit = options["--limit"] === undefined ? "50" : String(options["--limit"]);
      if (!/^[1-9][0-9]*$/.test(rawLimit) || Number(rawLimit) > 500) throw Error("review targets --limit must be from 1 to 500; pass a limit in that range");
      const aliases = aliasedKeys(base, project), snapshot = readReviewSnapshot(base, [project, ...aliases]);
      const store = openCuratedForRead(base, project);
      if (!store) {
        if (options["--json"]) return "[]";
        const s = outputStyle(context, options), out = new Report(reportWidth(context) ?? 80, s.ascii, { sanitize: singleLine });
        out.header("amem", "Review targets"); out.section("Entries", "0"); out.line("  No review targets.");
        return screenedLegacy("no review targets", out.render(s.color).join("\n"));
      }
      try {
        const policy = policyOf(), root = boundRepoRoot(policyCwd, base, project), stale = createRecallStalenessProbe({ cwd: root ?? policyCwd, rootConfirmed: root !== undefined, policy: () => policy });
        const settings = reviewSettings(base, loadAmemConfig(base, repoConfigRoot(policyCwd)).config.review);
        const rows = store.withDeferredPromotions(() => store.list({ project, limit: 5000 })).filter(row => actor !== "agent" || policy.screenStandalone(row));
        const result = reviewTargets(rows, { now: store.readNow(), recheckDays: settings.recheck_days, limit: Number(rawLimit), stale,
          use: row => reviewUse(snapshot, [project, ...aliases], row.id), eligibleForRecheck: (row, cutoff) => noRecentReview(snapshot, row.id, cutoff) });
        if (options["--json"]) return JSON.stringify(result, null, 2);
        const s = outputStyle(context, options), out = new Report(reportWidth(context) ?? 80, s.ascii, { sanitize: singleLine });
        out.header("amem", "Review targets"); out.section("Entries", String(result.length));
        if (result.length) { out.table(["ID", "REASON", "AGE", "RENDERED", "DELIVERED", "CITED"], result.map(row => [row.id.slice(0, 16), row.reason, `${row.ageDays} d`, String(row.counts.rendered ?? "?"), String(row.counts.delivered ?? "?"), String(row.counts.cited ?? "?")]), 1); out.note("Full entries: amem show <id> or --json."); }
        else out.line("  No review targets.");
        const legacy = result.length ? result.map(row => `${row.id}  ${row.reason}  ${row.ageDays}d  rendered ${row.counts.rendered ?? "unknown"} delivered ${row.counts.delivered ?? "unknown"} cited ${row.counts.cited ?? "unknown"}`).join("\n") : "no review targets";
        return screenedLegacy(legacy, out.render(s.color).join("\n"));
      } finally { store.close(); }
    }
    const id = parsed.positionals[0];
    if (sub !== "import" && sub !== "list" && sub !== "walk" && (!id || !/^[a-f0-9]{64}$/.test(id))) throw new Error(`review ${sub} requires a full 64-character candidate id`);
    if (sub === "walk" && !(context.stdinTTY ?? process.stdin.isTTY)) throw Error("review walk requires a terminal on stdin; stdout must be a terminal too");
    if (sub === "walk" && context.write === undefined && !(context.stdoutTTY ?? process.stdout.isTTY)) throw new Error("review walk prints each candidate and asks about it, so stdout must be a terminal (not redirected to a file or a pipe)");
    const { ModelReviewStore, assertReviewImportFloor, importReviewProposals, reviewImportInput } = require("./memory/review-import.ts") as typeof import("./memory/review-import.ts");
    if (sub === "import") assertReviewImportFloor(memoryHome());
    // Each synchronous candidate and host query uses the display deadline
    // for list/show. Accept, decide, walk and import keep their usual waits.
    const project = boundProject(), aliases = aliasedKeys(memoryHome(), project);
    if (sub === "decide" && options["--confirm"] !== true) {
      // The origin recheck answers "unavailable" for any capture failure, and opening the queue prunes it. An invalid settings
      // file is therefore refused before both (#1129 D12, #1163). A host proposal reads no capture limits, so it goes on.
      try { readCaptureSettings(memoryHome(), repoConfigRoot(policyCwd)); }
      catch (error) {
        let queue: import("./memory/review-import.ts").ModelReviewStore | undefined, host = false;
        try { queue = new ModelReviewStore(memoryHome(), false); host = queue.get(id!, project) !== undefined; } catch { /* no readable host queue: refuse */ } finally { queue?.close(); }
        if (!host) throw error;
      }
    }
    const candidates = new CandidateStore({
      ...(aliases.length ? { reconcile: { canonical: project, aliases } } : {}) });
    let overlapStore: MemoryStore | undefined;
    let hostQueue: import("./memory/review-import.ts").ModelReviewStore | undefined;
    const recordKindLabelFailure = async (candidateId: string, outcome: "accepted" | "rejected"): Promise<number> => {
      try {
        const settings = loadAmemConfig(candidates.dir).config.decide;
        if (settings?.recordKind !== "shadow") return 0;
        const { postRecordKindLabel } = await import("./memory/record-kind-shadow.ts");
        return await postRecordKindLabel(candidates.dir, settings, candidateId, outcome) === false ? 1 : 0;
      } catch { return 1; }
    };
    const shadowLabelNote = (failed: number) => failed
      ? `\n${failed} record-kind shadow ${failed === 1 ? "label" : "labels"} failed. Check that adec is running at decide.endpoint. Run amem status for the last run.`
      : "";
    const reviewReceipt = (receipt: object, text: string, failed: number) => options["--json"]
      ? JSON.stringify({ ...receipt, ...(failed ? { shadowLabelFailed: failed } : {}) }, null, 2)
      : text + shadowLabelNote(failed);
    try {
      const queue = hostQueue = new ModelReviewStore(candidates.dir, sub === "import");
      const withHostTargets = async <T>(run: (bound: import("./memory/review-import.ts").ReviewImportContext) => T | Promise<T>): Promise<T> => {
        const store = curatedStore(project, { deferPromotions: true, screen: note => policyOf().screenStandalone(note) ? "promote" : "keep" });
        try { return await run({ store, project, screen: value => policyOf().screenStandalone(value), assertCurrent: commandBinding(store.profile.home, project) }); }
        finally { store.close(); }
      };
      if (sub === "import") {
        const receipt = await withHostTargets(bound => importReviewProposals(reviewImportInput(id!, context.stdin), bound, queue));
        return options["--json"] ? JSON.stringify(receipt) : [
          `Imported ${receipt.imported}, duplicate ${receipt.duplicate}, withheld ${receipt.withheld}.`,
          ...Object.entries(receipt.refused).filter(([, count]) => count > 0).map(([reason, count]) => `  ${reason}  ${count}`),
          "Run amem review list to inspect queued proposals.",
        ].join("\n");
      }
      const hostPermitted = (candidate: import("./memory/review-import.ts").ModelReviewCandidate) =>
        actor !== "agent" || policyOf().screenStandalone(candidate);
      const acceptHost = (candidate: import("./memory/review-import.ts").ModelReviewCandidate, edit?: string) =>
        withHostTargets(bound => queue.accept(candidate, bound, actor, actor === "agent" && identity.peer === "person" ? "agent" : identity.peer, edit));
      const selectedHost = id ? queue.get(id, project) : undefined;
      if (selectedHost) {
        if (!hostPermitted(selectedHost)) throw new ReadPolicyWithheld();
        const checked = commandBinding(candidates.dir, project); checked();
        const decision = parsed.positionals[1];
        if (sub === "show" || sub === "decide" && options["--confirm"] !== true) {
          const result = { ...selectedHost, ...(sub === "decide" ? { decision, next: `amem review decide ${id} ${decision} --confirm` } : {}) };
          return options["--json"] ? JSON.stringify(result, null, 2) : terminalSafe(JSON.stringify(result, null, 2));
        }
        if (sub === "decide" && decision === "defer") return reviewReceipt({ candidateId: id, status: selectedHost.status }, `deferred candidate ${id}`, 0);
        if (sub === "reject" || sub === "decide" && decision === "reject") {
          queue.reject(selectedHost, project);
          return reviewReceipt({ candidateId: id, status: "rejected" }, `rejected candidate ${id}`, 0);
        }
        if (sub === "accept" || sub === "decide" && decision === "accept") {
          if (options["--kind"] !== undefined) throw Error("Host candidates use their recorded proposal kind. Run amem review accept without --kind.");
          const noteId = await acceptHost(selectedHost);
          return reviewReceipt({ candidateId: id, noteId }, `accepted candidate ${id} as note ${noteId}`, 0);
        }
      }
      const overlapsFor = async (candidate: import("./memory/candidates.ts").Candidate) => {
        if (candidate.status !== "pending") return [];
        overlapStore ??= openCuratedForRead(memoryHome(), project, undefined, { readDeadline: readDeadline() ?? newReadDeadline(memoryHome()) });
        if (!overlapStore) return [];
        const assertCurrent = commandBinding(memoryHome(), project); assertCurrent();
        const overlaps = await candidateOverlaps(candidate, overlapStore, { project, policy: policyOf,
          policyVersion: () => JSON.stringify(configuredPolicyOptions(memoryHome(), policyCwd)) });
        assertCurrent(); return overlaps;
      };
      const candidatePermitted = (candidate: import("./memory/candidates.ts").Candidate): boolean => {
        if (actor !== "agent") return true;
        const policy = policyOf();
        if (!policy.screenStandalone(candidate)) return false;
        const input = candidate.input, targets = "targets" in input ? input.targets : "target" in input ? [input.target] : [];
        if (!targets.length && input.kind !== "promotion") return true;
        const targetStore = curatedStore(project, { deferPromotions: true, screen: () => "skip" });
        try {
          if (targets.some(target => { if (!target) return true; const view = targetStore.get(target.id, project); return !view || view.project !== project || !policy.screenStandalone(view); })) return false;
          if (input.kind === "promotion") { const goal = targetStore.goalOf(input.goalId, project); if (!goal || !policy.screenStandalone(goal)) return false; }
          return true;
        } finally { targetStore.close(); }
      };
      if (actor === "agent" && sub !== "list" && sub !== "walk") {
        const selected = candidates.get(id!, project);
        if (!selected || !candidatePermitted(selected)) throw Error("Memory operation unavailable or refused; no partial result is shown.");
      }
      const body = (candidate: import("./memory/candidates.ts").Candidate): string => { const input = candidate.input;
        if (input.kind === "promotion") {
          const viewStore = curatedStore(project, { deferPromotions: true, screen: () => "skip" });
          try {
            const target = viewStore.get(input.target.id, project);
            administrative({ candidate, target });
            return target && target.id === input.target.id && candidateTargetRevision(target) === input.target.revision
              ? `promotion. Goal goal:${input.goalId}, mem:${target.id}. ${target.title ? `${target.title}: ` : ""}${target.text}`
              : `promotion. Goal goal:${input.goalId}, target mem:${input.target.id} changed or is unavailable; reject or skip`;
          } finally { viewStore.close(); }
        }
        if (input.kind === "model-answer") return `Model answer (not evidence; cannot accept, author an independent note with amem note add). ${input.text}`;
        if (input.kind === "consolidation") return `${input.action}. Sources: ${input.targets.map(target => `mem:${target.id}`).join(", ")}. ${input.text}`;
        // #580: a topic correction shows the note it replaces beside the new text; several matches are listed for the person to pick.
        if (input.kind === "correction" && input.topic !== undefined) {
          const viewStore = curatedStore(project, { deferPromotions: true, screen: () => "skip" });
          try {
            const target = viewStore.get(input.target.id, project);
            administrative({ candidate, target });
            const old = target && target.id === input.target.id && candidateTargetRevision(target) === input.target.revision ? `${target.title ? `${target.title}: ` : ""}${target.text}` : "(changed or unavailable; reject or skip)";
            return `topic correction (${input.topic}). Old mem:${input.target.id}: ${old} New: ${input.proposedText} Reason: ${input.reason}`;
          } finally { viewStore.close(); }
        }
        if (input.kind === "memory" && input.topicMatches) return `topic ${input.topic} is on ${input.topicMatches.length} live notes (${input.topicMatches.map(target => `mem:${target.id}`).join(", ")}); accepting adds a note and supersedes none, or correct one with amem_correct. ${input.title ? `${input.title}: ` : ""}${input.text}`;
        return input.kind === "memory" ? `${input.title ? `${input.title}: ` : ""}${input.text}` : input.kind === "fail" ? `fail. Approach: ${input.approach} Symptom: ${input.symptom} Cause: ${input.cause} Retry when: ${input.retryWhen}`
          : input.kind === "correction" ? `correction. ${input.proposedText} Reason: ${input.reason}` : `decay. ${input.reason}`; };
      // #323 item 4: can the origin still be re-checked against capture? An expired session is reported as such, never as a failed check.
      const recheckOf = (candidate: import("./memory/candidates.ts").Candidate) => {
        // Read-only: a preview never creates or migrates capture storage; a missing or cold shard is unavailable, not expired.
        let capture: import("./memory/capture.ts").CaptureStore | undefined;
        try {
          const policy = policyOf();
          return originRecheck(candidate.origin, candidate.originKnown, session => {
            const opened = capture ??= new CaptureStore({ memoryDir: memoryHome(), project, cwd: policyCwd, readOnly: true, recentReadRows: true, maxReadRows: 128 });
            return opened.sessionState(session, row => policy.screenStandalone(row));
          });
        } catch { return "unavailable" as const; } finally { capture?.close(); }
      };
      if (sub === "show") {
        const candidate = candidates.get(id!, project);
        if (!candidate || !candidatePermitted(candidate)) throw Error("Candidate unavailable. Run amem review list to find its full ID.");
        return options["--json"] ? JSON.stringify(candidate, null, 2) : terminalSafe(body(candidate));
      }
      if (sub === "decide") {
        // #431 AC5: what `review walk` gives a person, one candidate at a time and without a terminal. The preview prints the
        // candidate and its overlaps and stamps it shown (the caller read it); --confirm then applies exactly the named decision.
        const decision = parsed.positionals[1];
        if (decision !== "accept" && decision !== "reject" && decision !== "defer") throw new Error("usage: amem review decide <full-candidate-id> accept|reject|defer [--confirm]");
        const candidate = candidates.get(id!, project);
        if (!candidate || !candidatePermitted(candidate)) throw new Error("candidate unavailable");
        if (candidate.status !== "pending") throw new Error(`candidate is ${candidate.status}, not pending`);
        if (decision === "accept" && candidate.input.kind === "decay" && candidate.input.reason !== UNUSED_INJECTION_REASON) throw new Error("decay candidates are listing-only unless proposed for unused injection; use amem decay to review current eligibility");
        if (decision === "accept" && candidate.input.kind === "model-answer") throw new Error("model answers cannot be accepted; author an independent note with amem note add");
        if (options["--confirm"] !== true) {
          const shown = terminalSafe(body(candidate)), overlaps = await overlapsFor(candidate);
          const preview = { candidateId: candidate.id, kind: candidate.input.kind, createdAt: candidate.createdAt, decision, body: shown,
            origin: candidate.originKnown ? candidate.origin ?? null : "unknown", originRecheck: recheckOf(candidate),
            overlaps: overlaps.map(overlap => ({ id: overlap.id, score: overlap.score, title: overlap.title ?? null })), next: `amem review decide ${candidate.id} ${decision} --confirm` };
          administrative(preview);
          markShown(realPath(candidates.dir), [project, ...aliases], Date.now(), [candidate.id]);
          return options["--json"] ? JSON.stringify(preview, null, 2)
            : [`${candidate.id}  ${candidate.input.kind}  ${candidate.createdAt.slice(0, 10)}`, `  ${shown}`, `  ${originLine(candidate.origin, candidate.originKnown)} (recheck: ${preview.originRecheck})`, ...preview.overlaps.map(overlap => `  overlap mem:${overlap.id} (${overlap.score.toFixed(3)}): ${terminalSafe(overlap.title ?? "untitled")}`),
              `preview only: run ${preview.next} to ${decision} it`].join("\n");
        }
        if (decision === "defer") return options["--json"] ? JSON.stringify({ candidateId: candidate.id, status: "pending", decision }, null, 2) : `deferred candidate ${candidate.id}; it stays pending`;
        if (decision === "reject") {
          candidates.reject(candidate.id, { project, actor, verdict: "public" });
          const failed = await recordKindLabelFailure(candidate.id, "rejected");
          return reviewReceipt({ candidateId: candidate.id, status: "rejected" }, `rejected candidate ${candidate.id}`, failed);
        }
        candidates.close(); overlapStore?.close(); overlapStore = undefined;
        return runCli(["review", "accept", candidate.id, "--kind", candidate.input.kind, ...(options["--json"] === true ? ["--json"] : [])], context);
      }
      if (sub === "walk") {
        // F7 / AC4: each candidate is stamped shown as it is put in front of the person, then accepted, edited (written as the person's own note and the candidate closed), rejected or skipped.
        // The candidate is WRITTEN to the terminal before the question, and stamped shown only after that write succeeded: a person who answers a/e/r must have seen what it is, and a Ctrl-C
        // or a closed pipe before the print leaves nothing stamped. Each outcome is written as it happens, so an interrupted walk still shows what it did.
        // The walk asks accept, edit or reject questions, so what it prints must reach a person: with stdout redirected to a file or a pipe nobody sees the candidate, and stamping it shown
        // would start the 7-day clock for something unread. Refused before anything is read or stamped. (A caller-supplied `write` is a fixture standing in for the terminal.)
        if (context.write === undefined && !(context.stdoutTTY ?? process.stdout.isTTY)) throw new Error("review walk prints each candidate and asks about it, so stdout must be a terminal (not redirected to a file or a pipe)");
        const write = context.write ?? ((text: string) => { process.stdout.write(`${text}\n`); });
        const ask = context.prompt ?? ((question: string) => prompt(question)), scope = [project, ...aliases], base = realPath(candidates.dir), assertWalkCurrent = commandBinding(candidates.dir, project);
        // Oldest first: those are the ones nearest their expiry (`list` is newest first).
        const rows = candidates.list({ project, status: "pending", ...(options["--kind"] ? { kind: options["--kind"] as CandidateFilter["kind"] } : {}) }).reverse().filter(candidatePermitted);
        const hostRows = options["--kind"] ? [] : queue.list(project, "pending", 500).reverse().filter(hostPermitted);
        if (!rows.length && !hostRows.length) return "no candidates pending";
        const done = { accepted: 0, edited: 0, rejected: 0, skipped: 0, failed: 0 };
        const lines = { push: (...texts: string[]) => { for (const text of texts) write(text); return 0; } };
        let shadowLabelFailed = 0;
        const itemFailure = (error: unknown) => {
          lines.push(`  ${rawStoreLock(error) ? CALL_BUSY_MESSAGE : (error as Error).message.split("\n")[0]}`);
          done.failed++;
        };
        const step = async (args: string[]) => {
          try {
            const result = await runCli(args, context);
            try {
              if ((JSON.parse(result) as { shadowLabelFailed?: number }).shadowLabelFailed === 1) shadowLabelFailed++;
            } catch { /* A withheld receipt does not undo the review. */ }
            return true;
          } catch (error) {
            itemFailure(error); return false;
          }
        };
        for (const candidate of hostRows) {
          assertWalkCurrent();
          if (!hostPermitted(candidate)) throw new ReadPolicyWithheld();
          lines.push(`${candidate.id}  ${candidate.input.kind}  ${candidate.input.privacyTier}`, `  ${terminalSafe(candidate.input.text ?? "Contradicts")}`,
            ...candidate.input.targets.map(target => `  target mem:${target.id}`));
          const answer = ((await ask("[a]ccept [e]dit [r]eject [s]kip [q]uit: ")) ?? "q").trim().toLowerCase()[0];
          assertWalkCurrent();
          if (answer === "q") return `accepted ${done.accepted}, edited ${done.edited}, rejected ${done.rejected}, skipped ${done.skipped}, failed ${done.failed}`;
          try {
            if (answer === "a") { await acceptHost(candidate); done.accepted++; }
            else if (answer === "r") { queue.reject(candidate, project); done.rejected++; }
            else if (answer === "e") {
              const edit = context.edit ?? ((initial: string) => runEditor(context.env ?? process.env, initial));
              const edited = await edit(candidate.input.text ?? ""); assertWalkCurrent();
              await acceptHost(candidate, edited); done.edited++;
            } else done.skipped++;
          } catch (error) { itemFailure(error); }
        }
        for (const [index, candidate] of rows.entries()) {
          assertWalkCurrent();
          if (!candidatePermitted(candidate)) throw Error("Memory operation unavailable or refused; no partial result is shown.");
          lines.push(`${index + 1}/${rows.length}  ${candidate.id.slice(0, 12)}  ${candidate.input.kind}  ${candidate.createdAt.slice(0, 10)}`, `  ${originLine(candidate.origin, candidate.originKnown)}`, `  ${terminalSafe(body(candidate))}`);
          for (const overlap of await overlapsFor(candidate)) lines.push(`  overlap mem:${overlap.id} (${overlap.score.toFixed(3)}): ${terminalSafe(overlap.title ?? "untitled")}`);
          assertWalkCurrent();
          markShown(base, scope, Date.now(), [candidate.id]);     // after the write: shown means the person could read it
          const answer = ((await ask("[a]ccept [e]dit [r]eject [s]kip [q]uit: ")) ?? "q").trim().toLowerCase()[0] ?? "s";
          assertWalkCurrent();
          if (answer === "q") break;
          if (answer === "a") { if (await step(["review", "accept", candidate.id, ...(candidate.input.kind === "memory" ? ["--kind", "memory"] : []), "--json"])) done.accepted++; }
          else if (answer === "r") { if (await step(["review", "reject", candidate.id, "--json"])) done.rejected++; }
          else if (answer === "e") {
            const input = candidate.input;
            if (input.kind !== "memory" && input.kind !== "fail") { lines.push("  edit is for memory and fail candidates; accept, reject or skip this one"); done.failed++; continue; }
            const edit = context.edit ?? ((initial: string) => runEditor(context.env ?? process.env, initial));
            // A memory candidate proposed as a fail note opens the template (its own text pre-filled under Approach when it is not already labelled), so the person can structure it.
            const first = input.kind === "fail" ? `Approach: ${input.approach}\nSymptom: ${input.symptom}\nCause: ${input.cause}\nEvidence: ${input.evidenceRefs.join(", ")}\nRetry when: ${input.retryWhen}\n`
              : input.noteKind === "fail" && !hasFailLabel(input.text) ? `Approach: ${input.text}\nSymptom: \nCause: \nEvidence: \nRetry when: \n` : input.text;
            try {
              const edited = await edit(first); assertWalkCurrent(); const standalone = policyOf(), store = curatedStore(project, { deferPromotions: true, screen: note => standalone.screenStandalone(note) ? "promote" : "keep" });
              // A fail candidate, and a general memory candidate proposed as a fail note, are both written as a structured fail note from the labelled body the person edited.
              const editedKind = input.kind === "fail" ? "fail" : input.noteKind ?? "finding";
              try { noteAdd(store, project, editedKind === "fail" ? { kind: "fail", tier: "long", scope: "project", fail: parseFailTemplate(edited), ...(input.kind === "memory" && input.title ? { title: input.title } : {}) } : { kind: editedKind, tier: "long", scope: "project", text: edited, ...(input.kind === "memory" && input.title ? { title: input.title } : {}) }, standalone); }
              finally { store.close(); }
              candidates.reject(candidate.id, { project, actor, verdict: "public" }); done.edited++;
              shadowLabelFailed += await recordKindLabelFailure(candidate.id, "accepted");
            } catch (error) { itemFailure(error); }
          } else done.skipped++;
        }
        return `accepted ${done.accepted}, edited ${done.edited}, rejected ${done.rejected}, skipped ${done.skipped}, failed ${done.failed}`
          + shadowLabelNote(shadowLabelFailed);
      }
      if (sub === "list") {
        const rows = candidates.list({ project, ...(options["--status"] ? { status: options["--status"] as CandidateFilter["status"] } : {}),
          ...(options["--kind"] ? { kind: options["--kind"] as CandidateFilter["kind"] } : {}), ...(options["--limit"] ? { limit: Number(options["--limit"]) } : {}) });
        const limit = Number(options["--limit"] ?? 500);
        const hosts = options["--kind"] ? [] : queue.list(project, String(options["--status"] ?? "waiting"), limit).filter(hostPermitted);
        const combine = <T extends { createdAt: string }>(legacy: T[], additions: typeof hosts) =>
          [...legacy, ...additions].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
        // AC4, "shown" means the person read the candidate's content, and the list cannot know that: it prints an id, a kind and a date (no content), it is run by scripts and cron, and
        // `--json` may be piped to a program. So `review list` stamps nothing, exactly like the hook; only `review walk`, which prints each candidate before it asks, does.
        if (options["--json"]) {
          const revision = JSON.stringify(configuredPolicyOptions(memoryHome(), policyCwd)), assertCurrent = commandBinding(memoryHome(), project);
          if (rows.some(candidate => candidate.status === "pending")) overlapStore ??= openCuratedForRead(memoryHome(), project, undefined, { readDeadline: readDeadline()! });
          const sourceCurrent = overlapStore?.beginRecallRead({ fenced: false });
          // Project identity can require Git processes: fence it around the whole read, not once per note.
          // The helper still checks source and policy revisions after every awaited screen.
          assertCurrent();
          const overlaps = overlapStore ? await candidateOverlapsBatch(rows, overlapStore, { project, policy: policyOf,
            policyVersion: () => JSON.stringify(configuredPolicyOptions(memoryHome(), policyCwd)) }) : rows.map(() => []);
          const hinted = rows.map((candidate, index) => ({ ...candidate, overlaps: overlaps[index]! }));
          assertCurrent(); sourceCurrent?.();
          if (JSON.stringify(configuredPolicyOptions(memoryHome(), policyCwd)) !== revision) throw Error("overlap policy changed");
          return JSON.stringify(combine(hinted, hosts), null, 2);
        }
        const lines = combine(rows.map(candidate => ({ createdAt: candidate.createdAt,
          display: `${candidate.id}  ${candidate.input.kind}  ${candidate.status}  ${candidate.createdAt}  ${originLine(candidate.origin, candidate.originKnown)}` })), hosts);
        return lines.length ? lines.map(row => "display" in row ? row.display : `${row.id}  ${row.input.kind}  ${row.status}  ${row.createdAt}  model-derived  ${row.input.privacyTier}`).join("\n") : "no candidates waiting for review";
      }
      if (sub === "reject") {
        candidates.reject(id!, { project, actor, verdict: "public" });
        const failed = await recordKindLabelFailure(id!, "rejected");
        return reviewReceipt({ candidateId: id, status: "rejected" }, `rejected candidate ${id}`, failed);
      }
      const candidate = candidates.get(id!, project);
      if (!candidate) throw new Error("candidate unavailable");
      if (options["--kind"] !== undefined && candidate.input.kind !== options["--kind"]) throw new Error("candidate kind does not match --kind");
      if (candidate.input.kind === "decay" && candidate.input.reason !== UNUSED_INJECTION_REASON) throw new Error("decay candidates are listing-only unless proposed for unused injection; use amem decay to review current eligibility");
      const store = curatedStore(project, { deferPromotions: true, screen: note => policyOf().screenStandalone(note) ? "promote" : "keep" });
      try {
        const assertCurrent = commandBinding(store.profile.home, project);
        if (!await policyOf().screen(candidate.input)) throw new Error("candidate refused by the current standalone privacy policy (secrets, personal data, deny paths and the patterns in amem.config.json)");
        assertCurrent();
        const result = candidates.accept(id!, { project, actor, verdict: "public", store,
          policyVersion: () => JSON.stringify(configuredPolicyOptions(realPath(store.profile.home), policyCwd)),
          policy: (proposal, target, note, goal) => { assertCurrent(); return policyOf().screenStandalone({ ...proposal.input, ...(target ? { targetView: target } : {}), note, ...(goal ? { goalView: goal } : {}) }); },
          // #368: a Record candidate quotes capture rows, so acceptance point-reads exactly those turns of its shard,
          // rather than the brief window a candidate can outlive.
          recordSource: recordSourceCheck(recordCaptureLookup(realPath(store.profile.home), policyCwd)),
          unusedEligible: view => {
            const { readReviewSnapshot } = require("./memory/review-targets.ts") as typeof import("./memory/review-targets.ts");
            const { unusedInjectionTargets } = require("./memory/decay-review.ts") as typeof import("./memory/decay-review.ts");
            const settings = reviewSettings(store.profile.home, loadAmemConfig(store.profile.home, repoConfigRoot(policyCwd)).config.review);
            return unusedInjectionTargets(store, project, readReviewSnapshot(store.profile.home, [project, ...aliases]), { now: store.readNow(), days: settings.unused_days, threshold: settings.unused_rendered, aliases, id: view.id, screen: row => policyOf().screenStandalone(row) }).some(entry => entry.target.id === view.id);
          },
        });
        const input = candidate.input;
        const isRecord = (input.kind === "fail" || input.kind === "memory") && input.record !== undefined;
        const failed = isRecord ? await recordKindLabelFailure(id!, "accepted") : 0;
        return reviewReceipt(result, `accepted candidate ${id} as ${input.kind === "promotion" ? "promoted" : "ordinary"} note ${result.noteId}`, failed);
      } finally { store.close(); }
    } finally { overlapStore?.close(); hostQueue?.close(); candidates.close(); }
  }
  if (sub === "vault-candidates" && (options["--all-projects"] === true || options["--project"] !== undefined)) {
    if (options["--all-projects"] === true && options["--project"] !== undefined) throw new Error("choose either --all-projects or --project <key>, not both");
    const result = await vaultCandidatesAll(memoryHome(), { policy: policyOf(), ...(options["--project"] !== undefined ? { project: resolveAlias(memoryHome(), String(options["--project"])) } : {}), ...(options["--limit"] ? { limit: Number(options["--limit"]) } : {}) });
    if (result.skipped) administrative(result.skipped);
    return options["--json"] ? JSON.stringify(result, null, 2) : screenedReadPair(vaultCandidatesAllText(result, outputStyle(context, options)), reports.vaultReportText(result.projects, result.crossedProjects, outputStyle(context, options), { columns: reportWidth(context) ?? 80, ...(context.now ? { now: context.now() } : {}) }, result.skipped));
  }
  if (sub === "vault-promote") {
    const { buildVaultPlan, checkVaultRequest, resolveVaultRequest, vaultListing, VAULT_PLAN_BUDGET_MS } = await import("./memory/vault-promote.ts"), { openVmem } = await import("./memory/vmem-client.ts");
    const { vaultListingText, vaultPlanText } = await import("./memory/vault-promote-text.ts");
    const select = options["--select"], named = options["--project"], base = memoryHome(), layout = { columns: reportWidth(context) ?? 80 };
    // The report object is screened first. Its text is one string, which the policy also refuses for its length alone; that needs its own advice.
    const screenedText = (text: string, remedy: string): string => {
      if (actor === "agent" && Buffer.byteLength(text) > MAX_STRING_BYTES) throw new VaultPromoteRefusal(`This report is too large to show in an agent-marked session. ${remedy}`);
      return administrative(text);
    };
    const confirmed = options["--confirm"] ?? options["--result"];
    if (confirmed !== undefined) {
      const reading = options["--result"] !== undefined;
      if (Object.keys(options).some(key => !["--confirm", "--result", "--json", "--color", "--ascii"].includes(key)) || reading && options["--confirm"] !== undefined) throw new CommandUsageError("--confirm and --result take one plan ID and no other vault-promote option. The plan already holds every value. To change one, make a new plan with amem vault-promote --select.");
      const planId = String(confirmed), { startVaultPlan, PLAN_ID, confirmVaultPlan, readVaultPlanResult, VaultConfirmInterrupted } = await import("./memory/vault-confirm.ts"), { vaultResultText } = await import("./memory/vault-promote-text.ts");
      const { bindHostPolicyFloor } = await import("./memory/host-policy-floor.ts");
      if (!PLAN_ID.test(planId)) throw new CommandUsageError(`${reading ? "--result" : "--confirm"} takes a plan ID such as vp-0123456789ab. amem vault-promote --select prints it.`);
      const open = (project: string) => { assertProjectActive(base, project); return openCuratedForReadWithUserFallback(base, project, { onlyWithProjectRows: true, readDeadline: newReadDeadline(base) }); };
      const access: import("./memory/vault-confirm.ts").VaultItemAccess = {
        allowed: project => actor !== "agent" || project === boundProject(),
        candidate: async (id, project) => {
          if (actor === "agent") return (await agentVaultCandidates(context)).find(view => view.id === id);
          const store = open(project);
          try { return store && (await vaultCandidates(store, { project, policy: policyOf(), limit: 200 })).find(view => view.id === id); } finally { store?.close(); }
        },
        entry: async (id, project) => {
          const store = open(project);
          try {
            const found = store?.vaultEntries(project).find(row => row.view.id === id), rows = store?.vaultLinks(project).filter(row => row.target === id && (!found || row.rowHash === found.rowHash)) ?? [];
            return found || rows.length ? { title: found?.view.title ?? null, kind: found?.view.kind ?? "note", rowHash: found?.rowHash ?? rows[0]!.rowHash, links: rows.map(row => row.path) } : undefined;
          } finally { store?.close(); }
        },
        recordable: (view, path) => bindHostPolicyFloor(base, policyOf(), true).screen({ entry: view, path }),
      };
      const began = performance.now(), run = { now: context.now ?? Date.now, remaining: () => VAULT_PLAN_BUDGET_MS - (performance.now() - began) };
      const client = startVaultPlan(base, planId, access, run.now(), () => openVmem(base, { env: { ...process.env, ...context.env } }), reading);
      // Its message holds no data, so a marked session sees it even when the policy that would screen it cannot be read. A person also gets the cause.
      const interrupted = (error: unknown): Error => {
        const failure = error instanceof VaultConfirmInterrupted ? error : new VaultConfirmInterrupted(planId, error);
        return actor === "agent" ? new AgentReadFailure(failure.message) : new VaultPromoteRefusal(failure.forPerson);
      };
      const result = await (reading ? readVaultPlanResult : confirmVaultPlan)(base, planId, client, access, run).catch((error: unknown) => { throw error instanceof VaultConfirmInterrupted ? interrupted(error) : error; });
      // The record is saved by now: notes may exist, so withheld output must not hide that a run can be checked again.
      if (result.state !== "complete") context.onExitCode?.(EXIT.fail);
      try {
        administrative(result);
        return options["--json"] ? JSON.stringify(result, null, 2) : screenedText(vaultResultText(result, outputStyle(context, options), layout), `${reading ? "" : "The confirm ran, and notes may have been written. "}Run amem vault-promote --result ${planId} --json.`);
      } catch (error) {
        if (reading || error instanceof VaultPromoteRefusal) throw error;
        if (!(error instanceof ReadPolicyWithheld)) throw interrupted(error);
        throw new ReadPolicyWithheld("The confirm ran, and notes may have been written, but its report is withheld [cause: policy_withheld]. Ask the person to check the configured policy, then run amem vault-promote --result <plan-id>.");
      }
    }
    if (options["--all-projects"] === true && (named !== undefined || select !== undefined)) throw new CommandUsageError("--all-projects only lists candidates. Run amem vault-promote --project <key> with --select.");
    if (select === undefined && ["--domain", "--topics", "--log-project", "--item"].some(key => options[key] !== undefined)) throw new CommandUsageError("--domain, --topics, --log-project and --item need --select. Run amem vault-promote to list the candidates.");
    if (actor === "agent" && (named !== undefined || options["--all-projects"] === true)) throw new AgentUsageError("agent-marked vault-promote reads only this project's candidates. Run amem vault-promote without --project or --all-projects from the project's directory.");
    const value = (key: string) => options[key] === undefined ? undefined : String(options[key]), vault = value("--vault"), domain = value("--domain"), topics = value("--topics"), logProject = value("--log-project");
    const request = select === undefined ? undefined : { select: String(select), items: repeated(argv, "--item"), ...(vault === undefined ? {} : { vault }), ...(domain === undefined ? {} : { domain }),
      ...(topics === undefined ? {} : { topics }), ...(logProject === undefined ? {} : { logProject }) };
    if (request) checkVaultRequest(request); // before any candidate is read
    let candidates: Awaited<ReturnType<typeof vaultCandidates>>, skipped: Awaited<ReturnType<typeof vaultCandidatesAll>>["skipped"];
    if (actor === "agent") candidates = await agentVaultCandidates(context);
    else if (named !== undefined || options["--all-projects"] === true) {
      const found = await vaultCandidatesAll(base, { policy: policyOf(), limit: 200, ...(named !== undefined ? { project: resolveAlias(base, String(named)) } : {}) });
      candidates = found.projects.flatMap(group => group.candidates); skipped = found.skipped;
      if (select !== undefined && skipped?.length) throw new VaultPromoteRefusal(`Candidates of ${skipped[0]!.project} could not be read (${skipped[0]!.cause}). ${skipped[0]!.remedy}`);
    } else {
      const project = boundProject(); assertProjectActive(base, project);
      const store = openCuratedForReadWithUserFallback(base, project, { onlyWithProjectRows: true, readDeadline: newReadDeadline(base) });
      try { candidates = store ? await vaultCandidates(store, { project, policy: policyOf(), limit: 200 }) : []; } finally { store?.close(); }
    }
    if (request) resolveVaultRequest(request, candidates); // before vmem is started
    const started = performance.now(), remaining = () => VAULT_PLAN_BUDGET_MS - (performance.now() - started);
    const client = openVmem(base, { env: { ...process.env, ...context.env }, remaining });
    if (request === undefined) {
      const listing = vaultListing(candidates, client, vault, skipped, options["--all-projects"] === true ? { allProjects: true } : named === undefined ? {} : { project: String(named) });
      administrative(listing);
      return options["--json"] ? JSON.stringify(listing, null, 2) : screenedText(vaultListingText(listing, outputStyle(context, options), layout), "Run amem vault-promote --json.");
    }
    let shown = "";
    const plan = buildVaultPlan(base, request, candidates, client, { now: context.now ?? Date.now, remaining, recordable: (view, path) => policyOf().screenStandalone({ entry: view, path }), admit: report => { administrative(report); shown = screenedText(vaultPlanText(report, outputStyle(context, options), layout), "No plan was saved. Select fewer notes with amem vault-promote --select."); } });
    if (plan.state !== "ready") context.onExitCode?.(EXIT.fail);
    return options["--json"] ? JSON.stringify(plan, null, 2) : shown;
  }
  if (sub === "vault-candidates") {
    const project = boundProject(), base = memoryHome();
    assertProjectActive(base, project);
    const store = openCuratedForReadWithUserFallback(base, project, { onlyWithProjectRows: true, readDeadline: readDeadline() ?? newReadDeadline(memoryHome()) });
    try {
      const result = store ? await vaultCandidates(store, { project, policy: policyOf(), ...(options["--limit"] ? { limit: Number(options["--limit"]) } : {}) }) : [];
      return options["--json"] ? JSON.stringify(result, null, 2) : screenedReadPair(vaultCandidatesText(result, outputStyle(context, options)), reports.vaultReportText(result.length ? [{ project: result[0]!.project, candidates: result }] : [], false, outputStyle(context, options), { columns: reportWidth(context) ?? 80, ...(context.now ? { now: context.now() } : {}) }));
    } finally { store?.close(); }
  }
  if (sub === "eval") {
    // F13: read-only. A set with entries is scored against a throwaway store seeded with them (touches no memory home); one without scores the bound project's real entries.
    if (parsed.path[1] === "audit") {
      // #326: a private local sheet plus a content-free score. Judging happens outside amem, so nothing on this path calls a model or the network.
      const audit = await import("./memory/eval-audit.ts"), auditText = await import("./memory/eval-audit-text.ts"), { MAX_AUDIT_NOTES } = await import("./memory/eval.ts");
      if (parsed.path[2] === "sample") {
        const n = options["--n"] === undefined ? 40 : Number(options["--n"]), seed = typeof options["--seed"] === "string" ? options["--seed"] : "";
        if (!Number.isInteger(n) || n < 1 || n > MAX_AUDIT_NOTES) throw new Error(`--n must be an integer from 1 to ${MAX_AUDIT_NOTES}`);
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(seed)) throw new Error("--seed is required: 1 to 64 letters, digits, '.', '_' or '-', so the same seed and store draw the same sample");
        // Anchors are checked against this cwd's work tree, so another project's key would silently check them against the wrong repository: the audit only
        // samples the project bound here or one of its aliases, and names the checkout to run it from.
        const cwd = context.cwd ?? process.cwd(), home = memoryHome(), bound = boundProject();
        const project = options["--project"] === undefined ? bound : resolveAlias(home, String(options["--project"]));
        if (project !== bound && !aliasedKeys(home, bound).includes(project)) throw new Error(`the audit checks note anchors against the git work tree of ${cwd}, so it samples only the project bound there (${bound}); run \`amem eval audit sample\` from that project's checkout to audit that project`);
        const root = audit.auditRoot(cwd);
        // The age buckets the draw stratifies by are measured at one explicit instant, recorded in the sheet: the same seed, store and as-of draw the same sample.
        const asOf = options["--as-of"] === undefined ? Date.now() : audit.auditAsOf(String(options["--as-of"]), Date.now());
        const store = curatedStore(project, { deferPromotions: true });
        let sheet;
        // The configured policy screens each frame member before the sheet's first write, for a person and an agent-marked session alike (like `project export`).
        // It screens the complete view, not the fields the sheet copies: a denied pattern in `task`, `peer` or `source` is a denial of that note.
        // It is read once: the screen runs per frame member, and the policy reads the config files when it is built.
        const screen = policyOf();
        try { sheet = audit.auditSample({ store, project, n, seed, root, asOf, screen: view => screen.screenStandalone(view) }); } finally { store.close(); }
        const out = typeof options["--out"] === "string" ? options["--out"] : join(memoryHome(), "eval", `audit-${project.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 80)}-${seed}.json`);
        const file = audit.writeAuditSheet(out, sheet);
        return options["--json"] === true ? JSON.stringify({ file, project: sheet.project, seed: sheet.seed, asOf: sheet.asOf, frame: sheet.frame, drawn: sheet.drawn, truncated: sheet.truncated, withheld: sheet.withheld }, null, 2) : screenedLegacy(auditText.auditSheetText(sheet, file), auditText.auditSheetText(sheet, file, { columns: reportWidth(context) ?? 80, style: outputStyle(context, options), ...(context.now ? { now: context.now() } : {}) }));
      }
      if (parsed.path[2] === "score") {
        const [sheet] = parsed.positionals;
        if (!sheet) throw new CommandUsageError("usage: amem eval audit score <sheet> (the file `amem eval audit sample` wrote)");
        const score = audit.auditScore(audit.readAuditSheet(sheet));
        return options["--json"] === true ? JSON.stringify(score, null, 2) : screenedLegacy(auditText.auditScoreText(score), auditText.auditScoreText(score, { columns: reportWidth(context) ?? 80, style: outputStyle(context, options), ...(context.now ? { now: context.now() } : {}) }));
      }
      throw new CommandUsageError("usage: amem eval audit sample --seed <s> [--n <n>] [--project <key>] | amem eval audit score <sheet>");
    }
    const ks = parseKs(typeof options["--k"] === "string" ? options["--k"] : undefined);
    const file = typeof options["--set"] === "string" ? options["--set"] : undefined;
    const builtin = file === undefined ? undefined : builtinSet(file);
    const set = readEvalSet(builtin ?? file ?? FIXTURE_PATH);
    let report;
    if (set.entries?.length) report = evalSeeded(set, ks);
    else {
      const project = boundProject(), store = curatedStore(project, { deferPromotions: true });
      try { report = evalStore(store, project, set, ks); } finally { store.close(); }
    }
    return options["--json"] ? JSON.stringify(report, null, 2) : evalText(report, builtin ? `built-in fixture ${file}` : file ?? "built-in fixture", { columns: reportWidth(context) ?? 80, style: outputStyle(context, options) });
  }
  if (sub === "spool") {
    // #217 PR2. Every argument refusal runs before any home, source or store access; both actors take this guarded
    // preview/apply path (no marker-only ban, no generic TTY gate). The replay module is loaded only here.
    // Argument refusals already ran in assertSpoolReplayArguments, before any home access.
    const apply = options["--apply"] === true, planFile = options["--plan"], source = options["--source"];
    const replay = await import("./hook-spool-replay.ts");
    if (!apply) {
      const plan = administrative(await replay.planHookSpoolReplay({ base: memoryHome(), ...(typeof source === "string" ? { source } : {}) }));
      return options["--json"] === true ? JSON.stringify(plan, null, 2) : screenedReadPair(replayPreviewText(plan), reports.spoolReplayReportText(plan, outputStyle(context, options), { columns: reportWidth(context) ?? 80, ...(context.now ? { now: context.now() } : {}) }));
    }
    let saved: unknown;
    try { saved = JSON.parse(readFileSync(planFile as string, "utf8")); }
    catch { throw new Error(`cannot read the replay plan ${planFile as string}; run \`amem spool replay --json > plan.json\` and pass that file`); }
    const plan = administrative(replay.parseReplayPlan(saved));
    readSettingValues(memoryHome()); // refuse an invalid file before the first record is claimed
    const receipt = administrative(await replay.applyHookSpoolReplay({ base: memoryHome(), plan, confirmUnverifiable: options["--confirm-unverifiable"] === true }));
    return options["--json"] === true ? JSON.stringify(receipt, null, 2)
      : `replayed ${receipt.applied} (${receipt.spooled} via the capture spool), retired ${receipt.retired}, retained ${receipt.retained}, ${receipt.absent} absent (completed by an earlier run of this plan, or removed or drained by someone else; nothing was appended for it); ${receipt.outcomes.filter(o => o.outcome === "skipped").length} skipped by the plan`;
  }
  if (sub === "config") {
    // Loaded on demand: the registry imports every defining module, which other commands (and the hook path) must not pay for.
    const { applySettingUpdate, previewSettingUpdate, settingsReport, settingsReportText, settingsRepoRoot } = await import("./memory/settings.ts");
    const cwd = context.cwd ?? process.cwd(), repoRoot = settingsRepoRoot(cwd);
    const ctx = { base: memoryHome(), ...(repoRoot === undefined ? {} : { repoRoot }) };
    if (parsed.path[1] === "set") {
      const [key, value] = parsed.positionals;
      if (!key || value === undefined || parsed.positionals.length !== 2)
        throw new CommandUsageError("usage: amem config set <key> <value> [--confirm --fingerprint <hex>] [--json]");
      const confirm = options["--confirm"] === true, fingerprint = options["--fingerprint"];
      if (confirm ? typeof fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(fingerprint) : fingerprint !== undefined)
        throw new CommandUsageError("run amem config set without --confirm to preview, then pass --confirm --fingerprint with the printed fingerprint");
      const preview = confirm
        ? await applySettingUpdate(ctx, key, value, fingerprint as string, administrative)
        : administrative(previewSettingUpdate(ctx, key, value, actor === "person"));
      const result = { ...preview, written: confirm };
      if (options["--json"] === true) return JSON.stringify(result, null, 2);
      const summary = `${key}: ${preview.current.value ?? "unset"} (${preview.current.source}) -> ${preview.proposed.value} (${preview.proposed.source})`;
      return confirm ? `wrote ${key} = ${preview.value}\n${summary}`
        : [preview.settingsWarning, preview.compatibilityWarning, `${summary}\nproposed file value: ${preview.value}\nnext: amem config set ${key} ${preview.value} --confirm --fingerprint ${preview.fingerprint}`].filter(Boolean).join("\n");
    }
    const report = settingsReport(ctx, actor === "person");
    assertAgentAdministrative(report, configuredPolicy(memoryHome(), cwd));
    return options["--json"] === true ? JSON.stringify(report, null, 2) : settingsReportText(report);
  }
  if (sub === "capacity") {
    const share = options["--disk-share"];
    if (share !== undefined && (!Number.isFinite(Number(share)) || Number(share) <= 0 || Number(share) > 1)) throw new Error("--disk-share must be a number in (0, 1]");
    const report = administrative(capacityReport({ ...(share !== undefined ? { diskShare: Number(share) } : {}) }));
    const capacityStyle = options["--json"] === true ? PLAIN : outputStyle(context, options), capacityRender = { columns: reportWidth(context) ?? 80, style: capacityStyle };
    if (parsed.path[1] !== "apply") return options["--json"] ? JSON.stringify(report, null, 2) : capacityText(report, capacityRender);
    const confirmation = ["amem", "capacity", "apply", ...(options["--split"] === true ? ["--split"] : []), ...(["--disk-share", "--cap-mb", "--retention-days", "--tool-retention-days"] as const).flatMap(flag => typeof options[flag] === "string" && options[flag] !== "" ? [flag, String(Number(options[flag]))] : []), "--confirm"].join(" ");
    if (options["--split"] === true) {
      // #15 D7: each shard's own share of the global budget, written to its own config. The same two steps as the home default below, bound to the shards it was made for.
      if (["--cap-mb", "--retention-days", "--tool-retention-days"].some(flag => options[flag] !== undefined))
        throw new Error("amem capacity apply --split computes each shard's values; omit --cap-mb, --retention-days and --tool-retention-days");
      const diskShare = share !== undefined ? { diskShare: Number(share) } : {};
      const result = options["--confirm"] === true ? applySplit(memoryHome(), diskShare) : previewSplit(memoryHome(), diskShare);
      return options["--json"] ? JSON.stringify(result, null, 2) : capacitySplitText(result, capacityStyle, { ...capacityRender, next: confirmation });
    }
    // Preview first; --confirm writes the bound home default config.
    const file = join(memoryHome(), "capture-config.json");
    const currentTool = readToolRetentionFile(file);
    const tool = options["--tool-retention-days"];
    const retentionDays = options["--retention-days"] ? Number(options["--retention-days"]) : report.proposal.retentionDays;
    // #1114: both windows are previewed and written together; without the flag the tool window is the proposal, never longer than the authored one.
    const target = {
      capMb: options["--cap-mb"] ? Number(options["--cap-mb"]) : report.proposal.capMb,
      retentionDays,
      toolRetentionDays: tool === undefined ? Math.min(report.proposal.toolRetentionDays, retentionDays) : Number(tool),
    };
    const { loadSettings, validateCaptureUpdate } = await import("./memory/settings.ts");
    validateCaptureUpdate(loadSettings(memoryHome()), undefined, target);
    const current = { ...readCaptureConfigFile(file), ...(currentTool === undefined ? {} : { toolRetentionDays: currentTool }) };
    const preview = administrative({ file, current, target, reason: report.proposal.reason });
    const previewFile = join(memoryHome(), "capture-config.preview.json");
    if (options["--confirm"] !== true) {
      writeFileSync(previewFile, JSON.stringify(preview) + "\n", { mode: 0o600 });
      const result = { preview, confirm: "re-run with --confirm to write" };
      return options["--json"] ? JSON.stringify(result, null, 2) : capacityApplyText(result, capacityStyle, { ...capacityRender, next: confirmation });
    }
    let approved: { file?: string; current?: unknown; target?: typeof target };
    try { approved = JSON.parse(readFileSync(previewFile, "utf8")) as typeof approved; }
    catch { throw new Error("capacity apply needs a preview first; re-run without --confirm"); }
    if (approved.file !== file || JSON.stringify(approved.current) !== JSON.stringify(preview.current)
      || approved.target?.capMb !== target.capMb || approved.target?.retentionDays !== target.retentionDays
      || approved.target?.toolRetentionDays !== target.toolRetentionDays) {
      throw new Error("capacity preview changed; re-run without --confirm");
    }
    const written = writeCaptureWindowsFile(file, target, { capMb: target.capMb, floorDays: strictAuthoredFloorDays(memoryHome()) });
    rmSync(previewFile, { force: true });
    const result = { preview, written: { cap_mb: written.capMb, retention_days: written.retentionDays,
      ...(written.toolRetentionDays === undefined ? {} : { tool_retention_days: written.toolRetentionDays }) } };
    return options["--json"] ? JSON.stringify(result, null, 2) : capacityApplyText(result, capacityStyle, { ...capacityRender, next: confirmation });
  }
  if (sub === "projects") {
    // Archived projects stay listed (the person must see what is cold); a forgotten one is out of the default view, and --all brings it back with its state.
    const rows = readCatalogFresh(memoryHome(), { unadmitted: "inspect" }).filter(project => options["--all"] === true || project.state !== "forgotten");
    if (options["--json"]) return JSON.stringify(rows, null, 2);
    if (!rows.length) return screenedReadPair("no project shards yet", reports.projectsReportText(rows, false, outputStyle(context, options), { columns: reportWidth(context) ?? 80, ...(context.now ? { now: context.now() } : {}) }));
    const mb = (n: number) => `${(n / 1048576).toFixed(1)} MB`;
    // Per-project curated counts exist only after the split; before it every note is in one shared store, so the honest figure is unavailable, never 0.
    const split = shardStatePresent();
    const legacy = rows.map(p => `${p.key}  ${p.state}${p.local ? "  local-only key" : ""}${p.aliases.length ? `  aliases: ${p.aliases.join(", ")}` : ""}  capture ${p.captureRows} rows ${mb(p.captureBytes)}  curated ${split ? p.curatedEntries ?? "unavailable" : "unavailable (home not split)"}  disk ${mb(p.diskBytes)}  last ${p.captureLastAt ?? "never"}`).join("\n");
    return screenedReadPair(legacy, reports.projectsReportText(rows, split, outputStyle(context, options), { columns: reportWidth(context) ?? 80, ...(context.now ? { now: context.now() } : {}) }));
  }
  if (sub === "usage") {
    const limit = options["--limit"] === undefined ? undefined : Number(options["--limit"]);
    const report = usageReport(memoryHome(), { ...(limit !== undefined ? { limit } : {}), includeForgotten: options["--all"] === true, unadmitted: "inspect", ...strictSettings(memoryHome()) });
    return options["--json"] ? JSON.stringify(report, null, 2) : screenedReadPair(usageText(report), reports.usageReportText(report, outputStyle(context, options), { columns: reportWidth(context) ?? 80, ...(context.now ? { now: context.now() } : {}) }));
  }
  if (sub === "gc" && options["--empty-shards"] === true) {
    // #778: preview by default; --confirm removes only shards re-proven empty and idle under their capture lock.
    if (options["--batches"] !== undefined) throw new CommandUsageError("--batches does not apply to amem gc --empty-shards; run amem gc --empty-shards [--confirm]");
    const { retireEmptyShards } = await import("./memory/empty-shards.ts");
    if (actor === "agent") administrative(retireEmptyShards(memoryHome()));
    const result = retireEmptyShards(memoryHome(), { confirm: options["--confirm"] === true });
    if (options["--json"]) return JSON.stringify(result, null, 2);
    const bytes = (rows: { bytes: number }[]) => rows.reduce((total, row) => total + row.bytes, 0);
    const lines = result.dryRun
      ? [`preview (nothing removed; add --confirm): ${result.candidates.length} empty shards idle over ${result.idleHours} h, ${bytes(result.candidates)} bytes`]
      : [`retired ${result.retired.length} empty shards (${bytes(result.retired)} bytes; deleted by a later --confirm once still empty), deleted ${result.removed.length} earlier retired shards (${bytes(result.removed)} bytes)`];
    for (const row of result.dryRun ? result.candidates : result.retired) lines.push(`  ${row.hash} ${row.bytes} bytes`);
    for (const row of result.skipped) lines.push(`  kept ${row.hash}: ${row.reason}${row.nextStep ? `; next: ${row.nextStep}` : ""}`);
    if (result.dryRun && result.candidates.length) lines.push("next: amem gc --empty-shards --confirm");
    return lines.join("\n");
  }
  if (sub === "gc") {
    // A preview reads; only explicit --confirm evicts, after the administrative preflight.
    const batches = options["--batches"] === undefined ? await configuredFlag("gc.batches") : Number(options["--batches"]);
    if (actor === "agent") administrative(runGc(memoryHome(), { retiredIndexes: true, dryRun: true, ...(batches !== undefined ? { maxBatchesPerShard: batches } : {}) }));
    const result = runGc(memoryHome(), { retiredIndexes: true, dryRun: options["--confirm"] !== true, ...(batches !== undefined ? { maxBatchesPerShard: batches } : {}) });
    // #1104 Design 6: a failed remainder count is a failure; the partial receipt is still printed.
    if (result.shards.some(row => row.remainingUnknown) || result.skipped.some(row => row.reason === "unsafe shard")) context.onExitCode?.(1);
    return options["--json"] ? JSON.stringify(result, null, 2) : screenedLegacy(`${result.dryRun ? "preview (nothing evicted; add --confirm):\n" : ""}${gcText(result)}`, gcText(result, { columns: reportWidth(context) ?? 80, style: outputStyle(context, options), next: `amem gc --confirm${batches === undefined ? "" : ` --batches ${batches}`}` }));
  }
  if (sub === "import" && ["claude-auto", "codex"].includes(parsed.path[1] ?? "")) {
    for (const flag of ["--db", "--limit", "--restart", "--capture-days"]) if (options[flag] !== undefined) throw new Error(`${flag} only applies to import claude-mem`);
    const source = parsed.path[1] as ExternalMemorySource, policy = policyOf();
    const result = await importExternalMemory({ base: memoryHome(), project: boundProject(), source, cwd: policyCwd, env: context.env ?? process.env,
      ...(typeof options["--from"] === "string" ? { from: options["--from"] } : {}), policy: value => policy.screenStandalone(value) });
    return options["--json"] ? JSON.stringify(result, null, 2)
      : result.checked ? `no ${source} memory found; checked ${result.checked.join(" and ")}`
      : `imported ${result.added} ${source} candidates from ${result.files} files (${result.read} records, ${result.pending.count} pending); skipped ${result.skipped.rules} rule files, ${result.skipped.policy} policy/secret records, ${result.skipped.invalid} invalid records and ${result.skipped.truncated} oversized inputs${result.queueFull ? "; candidate queue is full" : result.limitReached ? "; per-run candidate cap reached" : ""}`;
  }
  if (sub === "project" && parsed.path[1] === "keep-separate") {
    // #581: end a project-key transition for this directory without joining the keys. Preview without --confirm.
    const home = memoryHome(), key = transitionKey(policyCwd);
    const transition = projectTransition(home, policyCwd, key, previous => curatedCount(home, previous, shardDir));
    // The transition check never throws, so an alias log that cannot be read is refused here and not taken for "no transition" (#1314).
    if (!transition) listAliases(home);
    if (!transition) throw new NoTransitionRefusal("no project key transition for this directory: nothing to keep apart. Run amem status to see the bound project.");
    if (options["--confirm"] !== true) {
      const preview = { preview: true, previousKey: transition.previousKey, key: transition.key, previousCuratedNotes: transition.previousCuratedNotes, file: rootsLogPath(home), confirmCommand: "amem project keep-separate --confirm" };
      return options["--json"] ? JSON.stringify(preview, null, 2)
        : `preview: keep ${transition.key} apart from ${transition.previousKey} for this directory. Appends one keep line to ${rootsLogPath(home)}; no key is joined and no note moves. Run: amem project keep-separate --confirm`;
    }
    const line = recordKeepSeparate(home, policyCwd, transition);
    return options["--json"] ? JSON.stringify({ kept: { previousKey: line.prev, key: line.key, at: line.at }, file: rootsLogPath(home) }, null, 2)
      : `kept ${line.key} apart from ${line.prev} for this directory; the notice stops. To join them later: ${transition.aliasCommand}`;
  }
  if (sub === "capture") {
    const action = parsed.path[1];
    if (action === "offload") {
      const { CaptureOffloadConflict, confirmCaptureOffload, previewCaptureOffload } = await import("./memory/capture-offload.ts");
      const { CaptureMaintenanceRefusal } = await import("./memory/capture-prune.ts");
      const { captureMaintenanceText } = await import("./memory/capture-prune-text.ts");
      const to = options["--to"], project = options["--project"], fingerprint = options["--confirm"];
      if (typeof to !== "string") throw new CommandUsageError("amem capture offload needs --to <dir> outside the memory home.");
      if (options["--all"] === true && project !== undefined)
        throw new CommandUsageError("For amem capture offload, choose either --project or --all.");
      if (fingerprint !== undefined && (typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint)))
        throw new CommandUsageError("Preview amem capture offload, then repeat with --confirm <fingerprint>.");
      const request = { to: resolve(policyCwd, to), policy: policyOf(),
        ...(options["--all"] === true ? {} : { project: typeof project === "string" ? project : boundProject() }) };
      if (actor === "agent") administrative({ command: parsed.path, arguments: args });
      try {
        const preview = actor === "agent" || fingerprint === undefined
          ? administrative(await previewCaptureOffload(memoryHome(), request)) : undefined;
        const receipt = fingerprint === undefined ? preview! : await confirmCaptureOffload(memoryHome(), request, fingerprint);
        const json = JSON.stringify(receipt, null, 2);
        if (options["--json"]) return fingerprint === undefined ? json : screenedReceipt(json, json);
        const rows = receipt.shards.reduce((count, shard) => count + shard.rows, 0);
        const withheld = receipt.shards.reduce((count, shard) => count + shard.withheld, 0);
        const text = [receipt.preview ? "Preview of capture offload" : "Capture offload complete", receipt.target,
          ...receipt.shards.flatMap(shard => [`${shard.project}  ${shard.rows} rows, ${shard.excerptBytes} excerpt bytes, ${shard.withheld} withheld`,
            ...(shard.archiveFile ? [`  ${shard.archiveFile}`] : [])]),
          `${rows} rows, ${withheld} withheld`, ...(receipt.preview ? [`Repeat with --confirm ${receipt.fingerprint}`] : receipt.manifest ? [receipt.manifest] : [])].join("\n");
        return receipt.preview ? screenedReadPair(json, text) : screenedReceipt(json, text);
      } catch (error) {
        if (error instanceof CaptureMaintenanceRefusal) {
          context.onExitCode?.(EXIT.fail);
          const message = captureMaintenanceText({ reason: error.reason });
          return options["--json"] ? JSON.stringify({ reason: error.reason, message }) : message;
        }
        if (!(error instanceof CaptureOffloadConflict)) throw error;
        context.onExitCode?.(EXIT.fail);
        const file = actor === "agent" ? undefined : singleLine(error.file);
        return options["--json"] ? JSON.stringify({ reason: "conflict", message: error.message, file })
          : file === undefined ? error.message : error.message + "\n" + file;
      }
    }
    if (action === "prune" || action === "compact") {
      const { CAPTURE_PRUNE_CLASSES, CaptureMaintenanceRefusal, confirmCaptureMaintenance, previewCaptureMaintenance } = await import("./memory/capture-prune.ts");
      const { captureMaintenanceText } = await import("./memory/capture-prune-text.ts");
      const selected = options["--project"];
      if (options["--all"] && selected !== undefined) throw new CommandUsageError("For amem capture prune or amem capture compact, choose either --project or --all.");
      const classes = [...new Set(repeated(args, "--class"))].sort();
      const isClass = (value: string): value is typeof CAPTURE_PRUNE_CLASSES[number] => CAPTURE_PRUNE_CLASSES.some(kind => kind === value);
      if (action === "prune" && (!classes.length || !classes.every(isClass)))
        throw new CommandUsageError(`For amem capture prune, choose --class from ${CAPTURE_PRUNE_CLASSES.join(", ")}.`);
      const before = options["--before"];
      const cutoff = typeof before === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(before) ? new Date(before) : undefined;
      if (before !== undefined && (!cutoff || Number.isNaN(cutoff.getTime()) || cutoff.toISOString() !== (typeof before === "string" && before.length === 20 ? before.slice(0, -1) + ".000Z" : before)))
        throw new CommandUsageError("amem capture prune --before takes an ISO UTC timestamp such as 2026-01-01T00:00:00Z.");
      const fingerprint = options["--fingerprint"];
      const confirm = options["--confirm"] === true;
      if (confirm !== (typeof fingerprint === "string" && /^[a-f0-9]{64}$/.test(fingerprint)) || !confirm && fingerprint !== undefined)
        throw new CommandUsageError("Preview with amem capture prune or amem capture compact, then repeat with --confirm and --fingerprint from that preview.");
      const scope = options["--all"] ? {} : { project: typeof selected === "string" ? selected : boundProject() };
      const request = action === "compact" ? { action, ...scope } as const : {
        action, ...scope, classes: classes.filter(isClass), ...(cutoff ? { before: cutoff.toISOString() } : {}),
      } as const;
      try {
        if (actor === "agent") {
          administrative({ command: parsed.path, arguments: args });
          if (confirm) administrative(previewCaptureMaintenance(memoryHome(), request));
        }
        const result = administrative(confirm && typeof fingerprint === "string"
          ? confirmCaptureMaintenance(memoryHome(), request, fingerprint) : previewCaptureMaintenance(memoryHome(), request));
        if (result.shards.some(shard => "reason" in shard && shard.reason)) context.onExitCode?.(EXIT.fail);
        return options["--json"] ? JSON.stringify(result, null, 2) : captureMaintenanceText(result);
      } catch (error) {
        if (!(error instanceof CaptureMaintenanceRefusal)) throw error;
        context.onExitCode?.(EXIT.fail);
        if (error.reason === "tool_index_mismatch") {
          const { reason, project } = error;
          const refusal = administrative({ reason, project, message: captureMaintenanceText(error) });
          return options["--json"] ? JSON.stringify(refusal) : refusal.message;
        }
        return options["--json"] ? JSON.stringify({ reason: error.reason }) : captureMaintenanceText({ reason: error.reason });
      }
    }
    const session = options["--session"];
    if (typeof session !== "string" || !/^[0-9a-f]{16}$/.test(session) || options["--format"] !== "jsonl" || options["--read-only"] !== true)
      throw new CommandUsageError("usage: amem capture export <project> --session <hash> --format jsonl --read-only");
    const { CaptureExportRefusal, exportCaptureSession } = require("./memory/capture-export.ts") as typeof import("./memory/capture-export.ts");
    try {
      const result = exportCaptureSession(parsed.positionals[0]!, session, { base: memoryHome(), cwd: policyCwd });
      if (result.incomplete) context.onExitCode?.(EXIT.fail);
      return result.jsonl;
    } catch (error) {
      if (actor === "agent" && error instanceof CaptureExportRefusal) throw new AgentUsageError(error.message);
      throw error;
    }
  }
  if (sub === "project") {
    const op = parsed.path[1]!, [requested] = parsed.positionals;
    if (!requested) throw new Error(`usage: amem project ${op} <key>`);
    if (op === "export") {
      const cursor = options["--after"], since = options["--since"], limit = options["--limit"];
      const paged = cursor !== undefined || since !== undefined || limit !== undefined;
      if (options["--read-only"] === true) {
        if (options["--format"] !== "jsonl" || options["--to"] !== undefined || options["--include-capture"] === true || options["--json"] === true)
          throw new Error("Read-only export emits JSONL on stdout; use amem project export <key> --format jsonl --read-only.");
        if (!paged) return await exportReadOnlyProjectJsonl(memoryHome(), requested, policyOf());
        if (cursor !== undefined && (typeof cursor !== "string" || !/^[a-f0-9]{32}$/.test(cursor)))
          throw new CommandUsageError("Use a full lowercase entry ID with amem project export --after.");
        if (since !== undefined && (typeof since !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(since) || !Number.isFinite(Date.parse(since))))
          throw new CommandUsageError("Use an ISO timestamp with amem project export --since.");
        if (limit !== undefined && (typeof limit !== "string" || !/^[1-9][0-9]*$/.test(limit) || Number(limit) > READ_ONLY_PROJECT_EXPORT_MAX_ROWS))
          throw new CommandUsageError("Use a limit from 1 to 20000 with amem project export --limit.");
        const lines = await readOnlyProjectExportLines(memoryHome(), requested, policyOf(), {
          ...(typeof cursor === "string" ? { after: cursor } : {}),
          ...(typeof since === "string" ? { since: new Date(since).toISOString() } : {}),
          limit: typeof limit === "string" ? Number(limit) : (await import("./memory/settings.ts")).resolveSetting("project.export_page_limit", { base: memoryHome() }).value,
        });
        if (!context.writeProjectExportLine) return lines.join("\n") + "\n";
        for (const line of lines) await context.writeProjectExportLine(line + "\n");
        return "";
      }
      if (paged) throw new CommandUsageError("Paging requires amem project export <key> --format jsonl --read-only.");
      if (typeof options["--to"] !== "string") throw new Error("usage: amem project export <key> --to <file>");
      const format = (options["--format"] ?? "json") as ProjectExportFormat;
      // The bundle leaves the home, so it is screened by the configured policy (secrets, personal data, the configured patterns and deny paths).
      const result = await exportProject(memoryHome(), requested, { to: options["--to"], policy: policyOf(), format, includeCapture: options["--include-capture"] === true });
      return options["--json"] ? JSON.stringify(result, null, 2) : `exported ${result.project} to ${result.file} as ${result.format}: ${result.counts.curated} notes, ${result.counts.goals} goals, ${result.counts.workLists} work lists, ${result.counts.capture} capture rows (${result.capture === "included" ? "included" : "excluded; add --include-capture"}); ${result.withheld} withheld by the screen`;
    }
    if (op === "import") {
      if (typeof options["--from"] !== "string") throw new Error("usage: amem project import <key> --from <file.jsonl> [--confirm] [--allow-shared]");
      const key = resolveAlias(memoryHome(), requested), policy = policyOf();
      const store = curatedStore(key, { deferPromotions: true, screen: note => policy.screenStandalone(note) ? "promote" : "keep", createAliases: true });
      try {
        const result = await importProject(store, { from: options["--from"], project: key, confirm: options["--confirm"] === true,
          allowShared: options["--allow-shared"] === true, policy: note => policy.screenStandalone(note) });
        const describe = (values: Record<string, number>) => Object.entries(values).map(([key, value]) => `${wordedKey(key)} ${value}`).join(", ") || "none";
        const counts = `sources ${describe(result.provenance.source)}, peers ${describe(result.provenance.peer)}, scopes ${describe(result.provenance.scope)}, machines ${describe(result.provenance.machine)}`;
        const summary = result.applied ? `imported ${result.added} of ${result.read} curated notes into ${result.project} with their original ids`
          : `preview: ${result.wouldAdd} of ${result.read} curated notes can be imported into ${result.project} with their original ids (re-run with --confirm to write)`;
        const unresolved = `${result.unresolvedTargets} accepted ${result.unresolvedTargets === 1 ? "note" : "notes"} with an unresolved target`;
        const formatted = `${summary}; ${counts}; ${unresolved}; skipped ${result.skipped.invalid} invalid, ${result.skipped.policy} policy/secret and ${result.skipped.other} non-curated records. ${result.warnings.join(" ")}`;
        const legacyCounts = `sources ${JSON.stringify(result.provenance.source)}, peers ${JSON.stringify(result.provenance.peer)}, scopes ${JSON.stringify(result.provenance.scope)}, machines ${JSON.stringify(result.provenance.machine)}`;
        const legacy = `${summary}; ${legacyCounts}; ${unresolved}; skipped ${result.skipped.invalid} invalid, ${result.skipped.policy} policy/secret and ${result.skipped.other} non-curated records. ${result.warnings.join(" ")}`;
        return options["--json"] ? JSON.stringify(result, null, 2) : screenedLegacy(legacy, formatted);
      } finally { store.close(); }
    }
    const key = administrative(requireShard(memoryHome(), requested));
    if (op === "forget" && options["--confirm"] !== true) {
      const state = projectState(memoryHome(), key), shard = readCatalogFresh(memoryHome(), strictSettings(memoryHome()) as CatalogScanOptions).find(p => p.key === key);
      return `preview: forget ${key} (now ${state}; capture ${shard?.captureRows ?? 0} rows, curated ${shardStatePresent() ? shard?.curatedEntries ?? "unavailable" : "unavailable (home not split)"}). Forget is an append-only record that takes the project out of recall and every listing for good; nothing is erased here and it cannot be undone. Re-run with --confirm to record it.`;
    }
    const written = appendLifecycle(memoryHome(), { op: op as "archive" | "unarchive" | "forget", key, actor, machine: machineId(memoryHome()).id });
    return options["--json"] ? JSON.stringify(written, null, 2) : `${op === "forget" ? "forgot" : op === "archive" ? "archived" : "unarchived"} ${written.key}${requested !== written.key ? ` (alias ${requested})` : ""}`;
  }
  // Only the existing cross-project capture renderer uses this; project search and agent MCP routing stay unchanged.
  const captureSearchText = (capture: { event: string; excerpt: string; paths: string[] }): string => {
    if (capture.event !== "Record") return capture.excerpt.split(/[\r\n]/, 1)[0]! + (/[\r\n]/.test(capture.excerpt) ? "..." : "");
    const parsed = parseRecordLines(capture.excerpt), record = parsed.records[0];
    // Historical capture can contain arbitrary event text. Never render it as a canonical Record or inject another display line.
    return record && parsed.records.length === 1 && Object.keys(parsed.drops).length === 0 && record.line === capture.excerpt
      && JSON.stringify(record.anchors) === JSON.stringify(capture.paths) ? record.line : "[invalid Record format or anchors; inspect --json output]";
  };
  if (sub === "search" && options["--all-projects"] === true) {
    if (options["--explain"] === true) throw new Error("--explain applies to current-project ranked search, not --all-projects");
    if (options["--filter"] === true) throw new Error("--filter applies to project-local search, not --all-projects");
    const words = parsed.positionals.join(" ");
    if (!words.trim()) throw new CommandUsageError("usage: amem search --all-projects <words> [--limit N] [--include-archived] [--json]");
    const result = searchAllProjects(memoryHome(), words, { ...(options["--limit"] !== undefined ? { limit: Number(options["--limit"]) } : {}), includeArchived: options["--include-archived"] === true, ...{ [CONFIGURED_LIMIT]: true } });
    if (options["--json"]) return JSON.stringify(result, null, 2);
    const one = (hit: (typeof result.hits)[number]) => hit.view ? `${hit.project}  ${hit.view.id.slice(0, 8)}  ${hit.view.kind}  ${(hit.view.title ?? hit.view.text).split("\n")[0]!.slice(0, 100)}` : `${hit.project}  capture ${hit.capture!.id}  ${hit.capture!.event}${hit.capture!.subagent ? "  subagent" : ""}  ${hit.capture!.event === "Record" ? captureSearchText(hit.capture!) : hit.capture!.excerpt.split("\n")[0]!.slice(0, 100)}`;
    const legacy = [`crossed projects: searched ${result.projects.length} (${result.projects.join(", ")})`, ...(result.hits.length ? result.hits.map(one) : ["(nothing)"])].join("\n");
    const rows = result.hits.map(hit => hit.view ? { project: hit.project, id: hit.view.id, kind: hit.view.kind, tier: hit.view.tier, peer: hit.view.peer, scope: hit.view.scope, at: hit.view.at, text: `${hit.view.title ? `${hit.view.title}: ` : ""}${hit.view.text}` } : { project: hit.project, id: `capture:${hit.capture!.id}`, kind: "capture", peer: hit.capture!.agent, at: hit.capture!.at, text: `${hit.capture!.event}${hit.capture!.subagent ? " subagent" : ""}: ${captureSearchText(hit.capture!)}` });
    const width = reportWidth(context) ?? 80, displayStyle = outputStyle(context, options), projects = new Report(width, displayStyle.ascii, { sanitize: singleLine });
    projects.section("Projects", String(result.projects.length)); projects.line(`Crossed projects: ${result.projects.join(", ") || "none"}.`);
    return screenedReadPair(legacy, `${memoryTableText(rows, "Cross-project search", { columns: width, style: displayStyle, ...(context.now ? { now: context.now() } : {}) })}\n\n${projects.render(displayStyle.color).join("\n")}`);
  }
  if (sub === "search" && options["--include-archived"] === true) throw new Error("--include-archived only applies with --all-projects");
  if (sub === "search" && options["--explain"] === true) {
    if (options["--filter"] === true) throw new Error("--explain cannot be combined with --filter");
    if (options["--history"] === true || options["--as-of"] !== undefined) throw new Error("--explain cannot be combined with --history or --as-of");
    if (!parsed.positionals.join(" ").trim()) throw new Error("--explain requires a non-empty search query");
  }
  if (sub === "alias") {
    if (parsed.path[1] === "add") {
      const [from, to] = parsed.positionals;
      if (!from || !to) throw new Error("usage: amem alias add <from-key> <to-key>");
      const op = appendAlias(memoryHome(), { alias: from, key: to, actor, machine: machineId(memoryHome()).id });
      return options["--json"] ? JSON.stringify(op, null, 2) : `alias ${op.alias} -> ${op.key}`;
    }
    if (parsed.path[1] === "compare") {
      // #871: read-only; the operator names both keys. Nothing here opens a store, takes a lock or creates a folder.
      const [from, to] = parsed.positionals;
      if (!from || !to || parsed.positionals.length !== 2) throw new CommandUsageError("usage: amem alias compare <old-key> <new-key>");
      const comparison = compareProjectKeys(memoryHome(), from, to);
      assertAgentAdministrative(comparison, configuredPolicy(memoryHome(), context.cwd ?? process.cwd()));
      return options["--json"] ? JSON.stringify(comparison, null, 2) : projectComparisonText(comparison);
    }
    if (parsed.path[1] === "remove") {
      // #27 option 2: append only, the latest op wins; attribution is not authentication.
      const [from] = parsed.positionals;
      if (!from || parsed.positionals.length !== 1) throw new Error("usage: amem alias remove <alias-key>");
      const op = appendUnalias(memoryHome(), { alias: from, actor, machine: machineId(memoryHome()).id });
      return options["--json"] ? JSON.stringify(op, null, 2) : `alias ${op.alias} removed`;
    }
    const ops = listAliases(memoryHome());
    return options["--json"] ? JSON.stringify(ops, null, 2) : ops.length ? ops.map((op) => op.op === "alias" ? `${op.at}  ${op.alias} -> ${op.key}  (${op.actor})` : `${op.at}  ${op.alias} removed  (${op.actor})`).join("\n") : "no aliases recorded";
  }
  // ponytail: board task links need the host's authenticated task boundary; add a host bridge before supporting them here.
  if (goal && sub === "link") throw new Error("goal link needs a host with a task board; amem alone has none");
  // #15 T4 / D6: repository writes keep their explicit confirmation and visibility fences; amem never runs git.
  const repoCwd = context.cwd ?? process.cwd();
  if (sub === "repo") {
    const project = boundProject(), root = boundRepoRoot(repoCwd, memoryHome(), project);
    if (!root) throw new Error("this directory is not inside the working tree of the repository that is this project (amem repo works on the current repository only)");
    if (parsed.path[1] === "attributes") {
      const plan = planGitattributes(root);
      if (plan.unsafe) throw new Error(plan.unsafe);
      if (plan.present) return `${plan.path} already has the merge=union entry for .amem/log.jsonl`;
      if (options["--confirm"] !== true) return `preview: append ".amem/log.jsonl merge=union" to ${plan.path} (nothing written; add --confirm). amem never commits it: you do.`;
      const written = appendGitattributes(root);
      return `${written.added ? "added" : "already had"} the merge=union entry in ${written.path}; commit it through normal review`;
    }
    const scoped = repoReadPolicy(root);
    const read = "reason" in scoped ? undefined : await readRepoScope(root, scoped.policy);
    const status = { root, file: repoLogPath(root), state: read?.state ?? "unavailable", entries: read?.views.length ?? 0, skipped: read?.skipped ?? null, ...(read?.reason ? { reason: read.reason } : {}), ...("reason" in scoped ? { reason: scoped.reason } : {}) };
    if (options["--json"]) return JSON.stringify(status, null, 2);
    return screenedReadPair([`repo scope of ${project}: ${status.state}`, `file: ${status.file}`, `entries: ${status.entries}${read ? ` (skipped: ${read.skipped.malformed} malformed, ${read.skipped.mismatched} id mismatch, ${read.skipped.duplicate} duplicate, ${read.skipped.withheld} withheld by the screen)` : ""}`,
      ...(status.reason ? [`unavailable: ${status.reason}`] : [])].join("\n"), reports.repoStatusReportText(status, project, outputStyle(context, options), { columns: reportWidth(context) ?? 80, ...(context.now ? { now: context.now() } : {}) }));
  }
  if (sub === "promote" && options["--to"] === undefined && (options["--confirm"] !== undefined || options["--confirm-public"] !== undefined)) throw new Error("--confirm and --confirm-public only apply with --to repo");
  if (sub === "promote" && options["--to"] !== undefined) {
    const idText = parsed.positionals[0];
    if (!idText || parsed.positionals.length !== 1) throw new CommandUsageError("usage: amem promote <id> --to repo --policy-free [--confirm [--confirm-public <entry id prefix>]]");
    const project = boundProject(), root = boundRepoRoot(repoCwd, memoryHome(), project);
    if (!root) throw new Error("repo scope needs the working tree of the repository that is this project: run it from inside that repository");
    const store = curatedStore(project, { deferPromotions: true, screen: () => "skip" });
    let view;
    try { view = store.get(idText, project); } finally { store.close(); }
    if (!view) throw new Error(`no memory entry ${idText} in this project (amem list shows the ids)`);
    // `get` also returns shared-scope notes of other projects: only this project's own private notes go into this repository.
    if (resolveAlias(memoryHome(), view.project) !== project) throw new Error(`${view.id.slice(0, 8)} belongs to another project; only this project's notes can be promoted into its repository`);
    const sourceView = view, sourceRevision = candidateTargetRevision(view);
    if (actor === "agent" && !recallViewIsLive(sourceView, Date.now())) throw Error("Memory operation unavailable or refused; no partial result is shown.");
    administrative(sourceView); // Screen fields the repository representation deliberately drops, too.
    const assertSourceReadable = () => {
      if (actor !== "agent") return;
      const fresh = curatedStore(project, { deferPromotions: true, screen: () => "skip" });
      try {
        const current = fresh.get(sourceView.id, project);
        if (!current || candidateTargetRevision(current) !== sourceRevision || !recallViewIsLive(current, fresh.readNow()) || resolveAlias(memoryHome(), current.project) !== project) throw Error("Memory operation unavailable or refused; no partial result is shown.");
        administrative(current);
      } finally { fresh.close(); }
    };
    const plan = await planRepoPromotion(root, view, configuredPolicyOptions(memoryHome(), root));
    if (plan.refusals.length) throw new Error(`not promoted to repo scope:\n- ${plan.refusals.join("\n- ")}`);
    const seen = await repoVisibility(root, context.visibility);
    assertSourceReadable(); // Visibility can await: recheck before either preview or publication.
    administrative({ path: plan.path, line: plan.line });
    const preview = [`the exact line that would be appended to ${plan.path}:`, plan.text, ...(plan.droppedNodes.length ? [`(left out, private references: ${plan.droppedNodes.join(", ")})`] : []),
      `repository visibility: ${seen.state}${seen.remotes.length ? ` (${[...new Set(seen.remotes.map(r => `${r.name}${r.kind === "push" ? " (push)" : ""} ${r.visibility}`))].join(", ")})` : " (no remote)"}`];
    const entryPrefix = plan.line.id.slice(0, 8);
    if (plan.alreadyPresent || options["--confirm"] !== true) {
      const s = outputStyle(context, options), report = new Report(reportWidth(context) ?? 80, s.ascii, { sanitize: singleLine, keepTokensWhole: true });
      report.header("amem", "Repository promotion"); report.section("Preview");
      const targetParts = Array.from(plan.path), target = targetParts.length > 25 ? `${targetParts.slice(0, 10).join("")}...${targetParts.slice(-12).join("")}` : plan.path;
      report.kv([["Scope", "repo"], ["Kind", plan.line.kind], ["Target", target], ["Visibility", seen.state]]);
      if (plan.droppedNodes.length) report.line(`Private references omitted: ${plan.droppedNodes.join(", ")}`);
      report.line(plan.alreadyPresent ? "already in the file: nothing to write" : seen.state === "private" ? "Nothing written; add --confirm to append it." : `NOT a verified private repository: add --confirm --confirm-public ${entryPrefix} to append this entry (per entry, never blanket).`);
      // AC8 exception: the canonical line must be shown verbatim before appending to a shared repository.
      return `${report.render(s.color).join("\n")}\nLine to append:\n${plan.text}`;
    }
    if (seen.state !== "private") {
      const given = options["--confirm-public"];
      if (typeof given !== "string" || given.length < 8 || !/^[a-f0-9]+$/.test(given) || !plan.line.id.startsWith(given)) throw new Error(`the repository is ${seen.state === "public" ? "public" : "not verified private"}: repo scope needs your confirmation of this entry: --confirm-public ${entryPrefix} (the first 8 characters of the id in the line above)`);
    }
    assertSourceReadable();
    const written = appendRepoLine(root, plan.line);
    return [...preview, `appended to ${written.path}. amem does not commit or push: review and commit it yourself.`,
      ...(repoLogIgnored(root) ? ["WARNING: git ignores .amem/log.jsonl here, so `git status` will not show it and it cannot be committed until you un-ignore it (a .gitignore or .git/info/exclude rule)."] : [])].join("\n");
  }
  if (sub === "show" && /^capture:[1-9][0-9]*$/.test(parsed.positionals[0] ?? "") && options["--history"] !== true && options["--as-of"] === undefined) {
    // #323 item 3: a capture row (a Record included) by id, through the screened MCP read, with its session and row time.
    const memory = createMemoryMcp({ cwd: context.cwd ?? process.cwd(), base: memoryHome() });
    try {
      const shown = await memory.tools.amem_show({ id: parsed.positionals[0]! }) as { capture?: import("./memory/capture.ts").CaptureRow } | null;
      const row = shown?.capture; if (!row) throw new Error(`no capture row ${parsed.positionals[0]} in this project (capture is machine-local and expires; inspect the current project timeline and retention)`);
      return options["--json"] === true ? JSON.stringify(row, null, 2)
        : memoryRecordText({ id: `capture:${row.id}`, kind: row.event, at: row.at, text: row.excerpt }, { columns: reportWidth(context) ?? 80, style: outputStyle(context, options), ...(context.now ? { now: context.now() } : {}) }, [["Recorded at", row.at], ["Agent", row.agent], ["Session", row.session ?? "unavailable"], ...(row.tool ? [["Tool", row.tool] as [string, string]] : []), ...(row.paths.length ? [["Paths", row.paths.join(", ")] as [string, string]] : []), ...(row.subagent ? [["Subagent", "yes"] as [string, string]] : [])]);
    } finally { memory.close(); }
  }
  if (sub === "show" && /^repo:/.test(parsed.positionals[0] ?? "")) {
    const project = boundProject(), root = boundRepoRoot(repoCwd, memoryHome(), project), scoped = root ? repoReadPolicy(root) : undefined;
    const rows = root && scoped && !("reason" in scoped) ? (await readRepoScope(root, scoped.policy)).views : [];
    const wanted = parsed.positionals[0]!.slice(5), hit = rows.filter(row => row.id === wanted || wanted.length >= 6 && row.id.startsWith(wanted));
    if (hit.length !== 1) throw new Error(`no repo entry ${parsed.positionals[0]} in this repository's .amem/log.jsonl`);
    const row = hit[0]!;
    if (actor === "agent" && options["--json"] !== true) return [`repo:${row.id}  ${row.kind}, repo scope, ${row.at}`, ...(row.about.length ? [`about: ${row.about.join(", ")}`] : []), "", ...(row.title ? [row.title] : []), row.text].join("\n");
    return options["--json"] ? JSON.stringify(row, null, 2) : memoryRecordText({ id: `repo:${row.id}`, kind: row.kind, at: row.at, text: `${row.title ? `${row.title}\n` : ""}${row.text}` }, { columns: reportWidth(context) ?? 80, style: outputStyle(context, options), ...(context.now ? { now: context.now() } : {}) }, [["Scope", "repo"], ...(row.about.length ? [["About", row.about.join(", ")] as [string, string]] : [])]);
  }
  let priorRead: string | undefined;
  // Recall (D4): the current project plus, when the repository IS this project, that repository's `.amem/`. Never another project's.
  const withRepoRows = async (output: string): Promise<string> => {
    if (options["--history"] === true || options["--as-of"] !== undefined) return output;
    if (sub !== "list" && sub !== "search") return output;
    const root = boundRepoRoot(repoCwd, memoryHome(), boundProject());
    if (!root) return output;
    const scoped = repoReadPolicy(root);
    if ("reason" in scoped) return options["--json"] ? output : `${output}\n(repo scope unavailable: ${scoped.reason})`;
    const read = await readRepoScope(root, scoped.policy);
    if (read.state === "absent" && !read.skipped.malformed) return output;
    const words = sub === "search" ? parsed.positionals.join(" ").toLowerCase().split(/\s+/).filter(Boolean) : [];
    const kind = options["--kind"], since = options["--since"], limit = options["--limit"] !== undefined ? Number(options["--limit"]) : 50;
    const rows = read.views.filter(row => options["--tier"] !== "short" && (kind === undefined || row.kind === kind) && (typeof since !== "string" || Date.parse(row.at) >= Date.parse(since))
      && words.every(word => `${row.title ?? ""}\n${row.text}\n${row.about.join(" ")}`.toLowerCase().includes(word))).slice(0, limit);
    const repoDetails = explainSearch ? rows.map(row => ({ ...row, scoreDetails: unrankedScoreDetails("repo", null) })) : rows;
    if (options["--json"]) { try { const base = JSON.parse(output) as unknown[]; return JSON.stringify([...base, ...repoDetails], null, 2); } catch { return output; } }
    const note = read.state === "unsafe" ? [`(repo scope unavailable: ${read.reason})`] : read.skipped.malformed + read.skipped.mismatched + read.skipped.withheld ? [`(${read.skipped.malformed + read.skipped.mismatched} repo lines skipped as invalid, ${read.skipped.withheld} withheld by the screen)`] : [];
    const line = (row: (typeof rows)[number]) => `repo:${row.id.slice(0, 8)}  ${row.at.slice(0, 16).replace("T", " ")}  repo  ${row.kind.padEnd(8)} ${`${row.title ? `${row.title}: ` : ""}${row.text}`.replace(/\s+/g, " ").slice(0, 100)}`;
    const lines = explainSearch ? rows.flatMap(row => [line(row), `score: ${JSON.stringify(unrankedScoreDetails("repo", null))}`]) : rows.map(line);
    const legacy = [priorRead ?? output, ...(rows.length ? ["repo scope (.amem/log.jsonl):", ...lines] : []), ...note].join("\n");
    const render = { columns: reportWidth(context) ?? 80, style: outputStyle(context, options), ...(context.now ? { now: context.now() } : {}) };
    const table = rows.length ? memoryTableText(rows.map(row => ({ id: `repo:${row.id}`, kind: row.kind, at: row.at, text: `${row.title ? `${row.title}: ` : ""}${row.text}` })), "Repository", render) : "";
    const scores = explainSearch ? memoryScoresText(rows.map(row => ({ id: `repo:${row.id}`, details: unrankedScoreDetails("repo", null) as unknown as Record<string, unknown> })), render) : "";
    return screenedReadPair(legacy, [output, ...(rows.length ? ["repo scope (.amem/log.jsonl):", table] : []), ...(scores ? ["", scores] : []), ...note].join("\n"));
  };
  const crosses = definition.policyFree === true;
  const cwd = context.cwd ?? process.cwd();
  const configured = policyOf(), recallRoot = boundRepoRoot(cwd, memoryHome(), boundProject());
  const rootConfirmed = recallRoot !== undefined || boundProject().startsWith("local:") && resolveAlias(memoryHome(), memoryProjectKey(cwd)) === boundProject();
  // Reads can trigger held-note reconciliation. Defer it unless this command is one that moves notes across the boundary (promote, sync, import, review accept), and then the configured policy decides each note.
  const readOnlyProjectCommand = goal ? ["list", "show"].includes(sub) : ["list", "search", "show", "graph"].includes(sub);
  const open = () => {
    const project = boundProject(), opts = { ...(readOnlyProjectCommand ? { readDeadline: readDeadline() ?? newReadDeadline(memoryHome()) } : {}), ...(identity.actor === "agent" ? { deferPromotions: true } : {}), screen: (note: import("./memory/store.ts").View) => !crosses ? "skip" as const : configured.screenStandalone(note) ? "promote" as const : "keep" as const };
    return readOnlyProjectCommand ? curatedStoreForRead(project, opts) : curatedStore(project, opts);
  };
  // A person's reads are unscreened. A write is screened by the configured policy, which includes the built-in secret screen.
  const runGoal = (store?: MemoryStore) => rawGoalCommand(args, cwd, { project: boundProject(), open, ...(store ? { store } : {}), clean: (title, milestones) => !mutating || configured.screenStandalone({ title, milestones }),
    onDone: async (done, store) => {
      const project = boundProject(), base = realPath(store.profile.home), assertCurrent = commandBinding(store.profile.home, project);
      if (readSelector(base).revision !== store.profile.selectorRevision) throw new Error("goal promotion store selector changed");
      assertCurrent();
      const { offerGoalPromotions } = await import("./memory/goal-promotion.ts");
      assertCurrent();
      const candidates = new CandidateStore({ memoryDir: base, reconcile: { canonical: project, aliases: aliasedKeys(base, project) } });
      try { return await offerGoalPromotions(store, candidates, project, done.id, { policy: () => configuredPolicy(base, cwd), assertCurrent }); }
      finally { candidates.close(); }
    } });
  if (goal && actor === "agent") {
    const ids = sub === "new" ? repeated(argv, "--depends") : parsed.positionals.slice(0, 1);
    if (ids.length) {
      const targetStore = open();
      try {
        for (const id of ids) { const target = targetStore.goalOf(id.replace(/^goal:/, ""), boundProject()); if (!target) throw Error("Memory operation unavailable or refused; no partial result is shown."); administrative(target); }
        if (sub === "show") return await runGoal(targetStore);
      } finally { targetStore.close(); }
    }
  }
  if (goal) return runGoal();
  const receipt: { bridgeStatus?: { skippedRows: number } } = {};
  // F16: `sync --if-due` is the entry for the person's own shell (an EXIT trap; it needs a terminal like every mutating command). amem registers no sync hook and runs nothing between sessions. It does nothing without a
  // configured remote, nothing when the schedule or the failure backoff says it is not due (`--force` skips that), and it stops a running git step after 30 seconds by default.
  const ifDue = sub === "sync" && options["--if-due"] === true, syncHome = memoryHome();
  if (options["--force"] === true && !ifDue) throw new Error("--force only applies with sync --if-due");
  if (sub === "sync" && options["--status"] === true) {
    // #418: read-only status from the telemetry sidecars; no realm, lock, proof, journal or schedule is touched.
    if (Object.keys(options).some(name => name !== "--status" && name !== "--json")) throw new Error("sync --status takes only --json");
    const { readSyncStatus, renderSyncStatus } = await import("./memory/sync-progress.ts"), report = readSyncStatus(syncHome);
    return options["--json"] ? JSON.stringify(report, null, 2) : screenedReadPair(renderSyncStatus(report), reports.syncStatusReportText(report, context.now?.() ?? Date.now(), outputStyle(context, options), { columns: reportWidth(context) ?? 80, ...(context.now ? { now: context.now() } : {}) }));
  }
  const syncSnapshot = sub === "sync" ? machineSettings(syncHome) : undefined;
  if (sub === "sync") { assertFormatFloor(syncHome, "sync"); const refusal = placementRuntimeRefusal(syncHome); if (refusal) throw new Error("amem sync: " + refusal); }
  if (ifDue) {
    if (options["--remote"] === undefined && !remoteConfigured(syncHome)) return options["--json"] ? JSON.stringify({ ok: true, skipped: "no sync remote configured" }) : "no sync remote configured: nothing to do";
    const state = usableState(readSyncState(syncHome, syncSnapshot), Date.now());
    if (!syncDue(state, Date.now(), options["--force"] === true, syncSnapshot)) {
      const next = nextSyncAt(state, syncSnapshot);
      return options["--json"] ? JSON.stringify({ ok: true, skipped: "not due", nextAttemptAt: next === null ? null : new Date(next).toISOString(), failures: state.failures })
        : `sync not due until ${next === null ? "now" : new Date(next).toISOString()}${state.failures ? ` (${state.failures} failure${state.failures === 1 ? "" : "s"} in a row: --force skips the backoff)` : ""}`;
    }
  }
  // #657: a run the --if-due deadline stopped says so, and names the command that runs without one.
  const deadlineMs = ifDue && syncSnapshot ? context.syncDeadlineMs ?? syncIfDueDeadline(syncSnapshot) : undefined;
  const deadlineNote = (text: string, cause?: StopCause) => cause === "deadline" && deadlineMs !== undefined && !text.includes("--if-due stopped")
    ? `${text} sync --if-due stopped at its ${Math.round(deadlineMs / 1000)} s deadline; run amem sync to finish without one.` : text;
  const captureImport = sub === "import" && parsed.path[1] === "claude-mem", captureDays = options["--capture-days"] === undefined ? undefined : Number(options["--capture-days"]);
  if (captureImport && captureDays !== undefined && (!Number.isSafeInteger(captureDays) || captureDays <= 0)) throw new Error("--capture-days takes a positive integer");
  if (captureImport && captureDays !== undefined) readCaptureSettings(memoryHome(), repoConfigRoot(cwd)); // refuse an invalid repository file before any row is imported
  const captureArgs = new Set<number>();
  if (captureImport) for (let index = 0; index < args.length; index++) {
    if (args[index] === "--capture-days") { captureArgs.add(index); captureArgs.add(index + 1); }
    else if (args[index]?.startsWith("--capture-days=")) captureArgs.add(index);
  }
  // `sync --progress` is the CLI's own rendering choice; the raw command, which hosts share, never sees it.
  if (sub === "sync") for (let index = 0; index < args.length; index++) {
    if (args[index] === "--progress") { captureArgs.add(index); captureArgs.add(index + 1); }
    else if (args[index]?.startsWith("--progress=")) captureArgs.add(index);
  }
  // --filter and --explain select standalone CLI behavior; hosts keep their existing raw command arguments.
  const legacySearch = options["--filter"] === true;
  const explainSearch = sub === "search" && options["--explain"] === true;
  const syncArgs = args.filter((arg, index) => arg !== "--if-due" && arg !== "--force" && !captureArgs.has(index) && (!legacySearch || arg !== "--filter") && (!explainSearch || arg !== "--explain"));
  const memoryArgs = captureImport && !options["--json"] ? [...syncArgs, "--json"] : syncArgs;
  let output: string;
  let placementWriters: import("./sync-placement-writer-context.ts").PlacementWriterContext | undefined;
  let progress: import("./memory/sync-progress.ts").SyncProgress | undefined;
  let writerRefusal: import("./memory/sync-placement-refusal-category.ts").PlacementWriterRefusal | undefined;
  let attestPlacement: import("./sync-placement-writer-context.ts").PlacementWriterContext["attest"] | undefined;
  const stop = deadlineMs === undefined ? undefined : stopSignal(deadlineMs, process);
  try {
    if (sub === "sync" && (readPlacementRuntimeMarkers(syncHome).profile as { publicationFormat?:string } | undefined)?.publicationFormat === "agent-mem.sync-placement/v1") {
      if (compiledBuild()) throw new Error("amem sync needs a physical npm install to attest the placement writer. " + RELEASE_NPM_REMEDY);
      const { activePlacementWriterContext, placementWriterRefusalDetail, placementWriterRefusalText } = await import("./sync-placement-writer-context.ts");
      progress = await placementProgress(syncHome, typeof options["--progress"] === "string" ? options["--progress"] as string : "auto", context, () => writerRefusal);
      try { placementWriters = activePlacementWriterContext(syncHome,fileURLToPath(new URL("..",import.meta.url))); }
      catch (error) {
        writerRefusal = placementWriterRefusalDetail(error);
        // #551 AC1: a writer-context refusal is this run's own failed result, so --json reports it instead of printing one
        // masked line; a human run keeps the refusal's fixed text and exit 1, and every other refusal keeps its own path.
        const refusal = placementWriterRefusalText(error);
        if (refusal === undefined || !options["--json"]) throw error;
        // #657: a deadline that already fired during setup keeps its note after the fixed refusal text.
        return JSON.stringify({ ok: false, pushed: false, entries: 0, failure: { cause: "refusal" }, error: deadlineNote(refusal, stop?.cause()) }, null, 2);
      }
      const attest = placementWriters.attest;
      attestPlacement = () => {
        try {
          const proof = attest();
          writerRefusal = undefined;
          return proof;
        } catch (error) {
          writerRefusal = placementWriterRefusalDetail(error);
          throw error;
        }
      };
      const markers = readPlacementRuntimeMarkers(syncHome);
      if (!readActivePlacementBinding(syncHome, markers.profile, markers.shards)) throw Error("sync placement activation metadata unavailable or changed; inspect the retained activation before continuing");
    }
    // #893 item 1: a project display read (search, list, show, graph; person or the marked fallback) takes the same check
    // as the MCP reads: open, beginRecallRead, the read and its formatting, the closing check, then close. Repo rows are
    // added after the check; the store, readable filter and rendering are unchanged, so person output stays unscreened.
    const recall = readOnlyProjectCommand && !goal && ["search", "list", "show", "graph"].includes(sub) ? openDisplayRead(open) : undefined;
    try {
    output = await withRepoRows(await (async () => { const raw = await rawMemoryCommand(memoryArgs, cwd, { ...(recall ? { store: recall.store } : {}), person: true, rankedSearch: !legacySearch, ...(identity.actor === "agent" ? { screenGraph: true } : {}), ...(explainSearch ? { explainSearch: true } : {}), ...(options["--json"] !== true ? { [CLI_MEMORY_RENDER]: { render: { columns: reportWidth(context) ?? 80, style: outputStyle(context, options), ...(context.now ? { now: context.now() } : {}) }, ...(actor === "agent" ? { renderLegacy: (legacy: string, formatted: string) => { priorRead = legacy; return sub === "sync" ? screenedReceipt(legacy, formatted) : screenedReadPair(legacy, formatted); } } : {}) } } : {}), project: boundProject(), open: sub === "sync" && placementWriters ? () => openShardStore({ memoryDir: syncHome, user: true, deferPromotions: true }) : open, readable: notes => identity.actor === "person" ? notes : notes.filter(view => view.project === boundProject() && policyOf().screenStandalone(view)), stale: createRecallStalenessProbe({ cwd: recallRoot ?? cwd, rootConfirmed, policy: () => configured }), outputReady: notes => outputReady(notes.map(view => view.id)), importPolicy: () => text => configured.declinesPersonal(text),
      // #578 Q2: the CLI sync (also --if-due) is eligible; the home opt-in still decides whether a checkpoint can run.
      sync: { [syncSettings]: syncSnapshot, ...(attestPlacement ? { placementAttestation: attestPlacement, placementCheckpoint: true, [syncCliWriterRefused]: () => writerRefusal !== undefined } : {}), ...(progress ? { progress } : {}), screen: deterministicRowScreen(configuredPolicyOptions(memoryHome(), policyCwd)), policyVersion: policyVersionReader(memoryHome, policyCwd), ...(stop ? { signal: stop.signal, [syncStopCause]: stop.cause, [syncDueResume]: true as const } : {}) },   // the repository-narrowed policy binds what sync publishes too
      onBridgeStatus: status => { receipt.bridgeStatus = status; },
      // #188: ids-only listing of nearby machine-local rows; policy-refused rows are neither listed nor counted.
      forgetNearby: note => forgetNearby({ base: memoryHome(), project: note.project, text: note.text, title: note.title, screen: value => configured.screenStandalone(value) }) }); recall?.closeRead(); return raw; })());
    } finally { recall?.store.close(); }
  } catch (error) {
    if (sub === "sync") progress?.finish(stop?.cause() ? "cancelled" : "failed", stop?.cause() ? "cancelled" : "unavailable", writerRefusal ? "writer-pin" : undefined);
    const failure = sub === "sync" && placementWriters?.lastRefusal ? (await import("./sync-placement-writer-context.ts")).placementSyncFailure(placementWriters.lastRefusal, error) : error;
    if (sub === "sync" && failure instanceof Error && stop?.cause() === "deadline") withSyncDeadline(failure, deadlineNote("", "deadline").trim());
    throw failure;
  }
  finally {
    // A run that never reached the transport's receipt (an early refusal) must not stay "running".
    progress?.finish("failed", "unavailable", writerRefusal ? "writer-pin" : undefined);
    // #551: a CLI writer-context refusal has always backed off, including when JSON returns it before opening a store.
    const stoppedBy = stop?.cause();
    if (writerRefusal && !placementWriters && stoppedBy !== "person")
      recordSyncAttempt(syncHome, false, Date.now(), stoppedBy === "deadline", undefined, syncSnapshot);
    stop?.dispose();
    // A run its person ended ends like that signal (130, 143, 129, 131), as `amem doctor` does, also when `--json` reports it as a result instead of an error: the caller decides when.
    const ended = stop?.cause() === "person" ? stop.signalName() : undefined;
    if (ended !== undefined) context.onPersonStop?.(ended);
  }
  if (sub === "sync") {
    // `--json` returns the failed result instead of throwing: read the real outcome from it, never assume a returned string means the sync worked.
    let failure: string | undefined;
    if (options["--json"]) { try {
      const result = JSON.parse(output) as { ok?: unknown; error?: unknown };
      if (result.ok === false) {
        failure = typeof result.error === "string" ? result.error : "sync failed";
        if (placementWriters?.lastRefusal) result.error = `${placementWriters.lastRefusal.message} ${failure}`;
        if (stop?.cause() === "deadline") result.error = deadlineNote(String(result.error ?? failure), "deadline");
        if (placementWriters?.lastRefusal || stop?.cause() === "deadline") output = JSON.stringify(result,null,2);
      }
    } catch { /* not a sync result */ } }
  }
  if (captureImport) {
    const policy = configured, db = options["--db"] ? { db: String(options["--db"]) } : {}, limit = options["--limit"] ? { limit: Number(options["--limit"]) } : {}, restart = options["--restart"] === true;
    const work = await importClaudeMemWorkState({ base: memoryHome(), project: boundProject(), policy: row => policy.screen(row), ...db, ...limit, restart });
    const capture = captureDays === undefined ? undefined : await importClaudeMemCapture({ base: memoryHome(), project: boundProject(), cwd, days: captureDays, ...db, ...limit, restart, policy: { host: policy } });
    if (options["--json"]) return JSON.stringify({ ...JSON.parse(output), work, ...(capture ? { capture } : {}) }, null, 2);
    const s = outputStyle(context, options), notes = JSON.parse(output), source = typeof options["--db"] === "string" ? options["--db"] : undefined;
    const safe = source === undefined || !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(source);
    const next = safe ? ["amem import claude-mem", ...(source ? [`--db '${source.replaceAll("'", "'\\''")}'`] : []), ...(limit.limit !== undefined ? [`--limit ${limit.limit}`] : []), ...(captureDays !== undefined ? [`--capture-days ${captureDays}`] : [])].join(" ") : undefined;
    return screenedLegacy(claudeMemImportText(notes, work, capture, { captureDays, restart }, s), claudeMemImportText(notes, work, capture, { captureDays, restart }, s, { columns: reportWidth(context) ?? 80, ...(next ? { next } : {}) }));
  }
  return !options["--json"] && receipt.bridgeStatus
    ? `${output}\n(legacy malformed lines skipped: ${receipt.bridgeStatus.skippedRows})` : output;
}

/** #657: appends the deadline note to a sync failure and carries it, numbers only, for a marked session's fixed text. */
export function withSyncDeadline<T extends Error>(error: T, note: string): T {
  if (!error.message.includes(note)) error.message = `${error.message} ${note}`;
  Object.defineProperty(error, "syncDeadlineNote", { value: note }); return error;
}
/** The deadline note a sync failure carries as an own property, accepted only in its fixed numbers-only form. */
export function markedDeadline(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || types.isProxy(error)) return undefined;
  const note: unknown = Object.getOwnPropertyDescriptor(error, "syncDeadlineNote")?.value;
  return typeof note === "string" && /^sync --if-due stopped at its \d{1,6} s deadline; run amem sync to finish without one\.$/.test(note) ? note : undefined;
}
/** Save a preview to a new private file and sync it before returning. */
function writePrivatePlan(file: string, text: string, kind: "checkpoint" | "purge" = "checkpoint"): void {
  let fd: number;
  try { fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (error) {
    const cause = (error as NodeJS.ErrnoException).code === "EEXIST" ? "the --out path already exists" : "the --out path cannot be created";
    if (kind === "purge") throw new Error(`The purge plan was not saved: ${cause}; choose a new --out file and rerun amem purge.`);
    throw new Error(`The checkpoint plan was not saved: ${(error as NodeJS.ErrnoException).code === "EEXIST" ? "the --out path already exists" : "the --out path cannot be created"}; choose a new --out file and preview again.`);
  }
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
}
const shellQuoteArg = (value: string) => /^[A-Za-z0-9_./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
/** The `pid args` process table `formats raise` and `--writers` read; `context.processTable` is the test seam. */
function processTable(context: CliContext): () => string {
  return context.processTable ?? (() => readProcessTable("pid=,args="));
}
function readProcessTable(fields: "pid=,args=" | "pid=,comm="): string {
  return require("node:child_process").execFileSync("ps", ["-axo", fields], {
    encoding: "utf8", timeout: 3000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" },
  }) as string;
}
/** #660: what `--writers` and `--discovered-writers` search for library hosts: live processes and ahub/vmem on PATH. */
function placementDiscovery(context: CliContext): import("./memory/sync-placement-writer-listing.ts").PlacementWriterDiscovery {
  return { table: processTable(context), ...(context.embeddedAmem ? { embedded: context.embeddedAmem } : {}), path: (context.env ?? process.env).PATH ?? "" };
}
/** Color for human output only on an interactive stdout without NO_COLOR or TERM=dumb (#125). */
/**
 * #418: one reporter per placement sync. The private sidecar backs `sync --status` in every mode; stderr gets human
 * lines or versioned JSON events. Each part fails alone and silently: telemetry never fails or alters the sync.
 */
async function placementProgress(home: string, mode: string, context: CliContext, writerRefusal: () => import("./memory/sync-placement-refusal-category.ts").PlacementWriterRefusal | undefined): Promise<import("./memory/sync-progress.ts").SyncProgress> {
  const { SyncProgress, renderSyncProgress, syncProgressSidecar, syncStatusSnapshot } = await import("./memory/sync-progress.ts");
  const write = context.stderr ?? ((text: string) => { process.stderr.write(text); });
  const render = mode === "json" ? "json" : mode === "human" || mode === "auto" && (context.stderrTTY ?? process.stderr.isTTY) ? "human" : undefined;
  const parts = [syncProgressSidecar(home), ...(render ? [(snapshot: import("./memory/sync-progress.ts").SyncProgressSnapshot) => write((render === "json" ? JSON.stringify(snapshot) : renderSyncProgress(snapshot)) + "\n")] : [])];
  const live = new Set(parts.keys());
  return new SyncProgress({ sink: snapshot => {
    const status = syncStatusSnapshot(snapshot, writerRefusal());
    for (const index of live) try { parts[index]!(status); } catch { live.delete(index); }
  } });
}
function outputStyle(context: CliContext, options: Record<string, string | boolean>): Style {
  const color = resolveColor(typeof options["--color"] === "string" ? options["--color"] : undefined, streamEnv((context.stdoutTTY ?? process.stdout.isTTY) === true, context.env ?? process.env), "amem");
  if (color instanceof Error) throw color;
  return style(options["--json"] !== true && color, asciiMarkers(context.env ?? process.env, options["--ascii"] === true));
}
function reportOptions(context: CliContext, options: Record<string, string | boolean>): { verbose: boolean; version: string; columns?: number } {
  const columns = reportWidth(context);
  return { verbose: options["--verbose"] === true, version: VERSION, ...(columns !== undefined ? { columns } : {}) };
}
function reportWidth(context: CliContext): number | undefined {
  const env = context.env ?? process.env, configured = Number(env.COLUMNS);
  if (Number.isSafeInteger(configured) && configured >= 20) return configured;
  return (context.stdoutTTY ?? process.stdout.isTTY) ? process.stdout.columns : undefined;
}

/** Native ingest remains capture-only and agent-reachable; this formats only its returned receipt. */
export function ingestText(kind: IngestKind | "opencode" | "gemini" | "agy", result: IngestReceipt, s: Style = PLAIN, columns?: number, since?: string): string {
  const limit = kind === "kimi" && result.discoveryLimit ? KIMI_DISCOVERY_HINTS[result.discoveryLimit] : undefined;
  const state = limit || result.errors || result.remaining || result.spooled ? "attention" : result.files || result.read ? "complete" : "skipped";
  const reason: string | undefined = result.reason;
  const actions: Record<string, string> = {
    source_unavailable: "check that this client's native transcript root is available, then ingest again",
    source_bound: "review the native source size and supported discovery bounds before retrying",
    cursor_busy: "wait for the active ingest writer, then ingest again",
    brief_unavailable: "retry ingest to prepare the startup brief from stored capture; if it repeats, look for an unsafe brief-capture*.json.tmp in the project's machine directory",
    aliases_unreadable: "check that aliases.jsonl in the memory home is a regular file that you can read, then ingest again; renamed projects are unknown without it",
    scope_changed: "run ingest again from the same repository after its scope is stable",
    schema_or_time: "check the native transcript format and timestamps; unreadable records were skipped",
    unsupported_version: "check the reported writer version against the supported ingest contract before retrying",
  };
  const version = "version" in result && typeof result.version === "string" ? result.version : undefined;
  // A file error and a discovery limit can both report source_bound. Only a pure limit needs one remedy.
  const action = limit && result.errors === 0 && (!reason || reason === "source_bound") ? undefined
    : reason ? actions[reason] ?? "review the receipt before retrying"
    : result.errors ? "review the ingest errors and supported native source contract before retrying"
      : result.remaining ? "run the same ingest command again to continue"
      : result.spooled ? "the next capture write replays rows spooled while the store was busy"
        : state === "skipped" ? "open a native session in this repository before ingesting its transcript" : undefined;
  const report = new Report(columns ?? 80, s.ascii, { sanitize: singleLine, keepTokensWhole: true });
  report.header("amem", `Ingest ${kind}`); report.section("Receipt");
  report.bullet(state === "complete" ? "ok" : state === "skipped" ? "absent" : "warn", state === "complete" ? "Ingest completed." : state === "skipped" ? "No transcript imported." : "Ingest needs attention.");
  report.kv([["State", state], ["Files", String(result.files)], ["Read", String(result.read)], ["Imported", String(result.imported)], ["Skipped", String(result.skipped)], ["Spooled", String(result.spooled)], ["Errors", String(result.errors)], ["Remaining", result.remaining ? "yes" : "no"],
    ...(kind === "kimi" && result.unreachable !== undefined ? [["Unreachable", result.unreachable ? "yes" : "no"] as [string, string]] : []), ...(reason ? [["Reason", reason.replace(/_/g, " ") + (version ? ` (version ${version})` : "")] as [string, string]] : [])]);
  if (action || limit) {
    report.section("Attention");
    if (action) report.bullet(state === "attention" ? "warn" : "absent", action);
    if (limit) report.bullet("warn", limit + (result.remaining ? " Run the same ingest command again to finish reachable work." : " Repeating this command cannot extend discovery."));
  }
  if (result.remaining || reason === "cursor_busy" || reason === "scope_changed") report.next(kind === "kimi" ? kimiRetry(since) : `amem ingest ${kind}`);
  report.line(""); report.line(`Summary: ${result.imported} imported, ${result.skipped} skipped, ${result.errors} errors`);
  return report.render(s.color).join("\n");
}

/**
 * #590 H7: a usage error prints its message, one usage line and the help page that explains it. A message that already
 * is a `usage:` line stays the one usage line.
 */
export function formatCliError(error: unknown, usage = false, argv: readonly string[] = []): string {
  if (error instanceof DecayApplyError || error instanceof CliPartialApplyError) return error.render();
  const raw = String((error as Error).message), message = errorLine("amem", raw, "", { tty: false })[0]!;
  if (!usage && (error as { exitCode?: number }).exitCode !== 2) return message;
  const path = commandPath(argv[0] === "help" ? [] : argv);
  const help = `Run 'amem help${path.length ? ` ${path.join(" ")}` : ""}' for details.`;
  return raw.startsWith("usage:") ? `${message}\n${help}` : `${message}\nUsage: ${usageLine(path)}\n${help}`;
}

/** A completed write means rendered output, never evidence of host delivery or citation. */
export async function writeCliOutput(text: string, output: Writable = process.stdout): Promise<void> { await writeConfirmed(output, text); }
/**
 * The ending Codex thread. A SessionEnd hook names it only in its stdin JSON; CODEX_THREAD_ID there can be a parent shell's.
 * Setup's hook command takes no flag for this, because Codex ties hook trust to the exact command text.
 * Other callers may leave a silent pipe open, so the read stops after 200 ms and the variable is used.
 */
async function codexThread(context: CliContext): Promise<string | undefined> {
  const fallback = (context.env ?? process.env).CODEX_THREAD_ID;
  let text = "";
  try {
    if (context.stdin) text = context.stdin();
    else {
      const stat = fstatSync(0);
      if (!stat.isFIFO() && !stat.isSocket()) return fallback;
      const reader = Bun.stdin.stream().getReader(), decoder = new TextDecoder();
      const { promise: late, resolve } = Promise.withResolvers<undefined>();
      const timer = setTimeout(() => resolve(undefined), 200);
      try {
        for (;;) {
          const next = await Promise.race([reader.read(), late]);
          if (!next || text.length > 64 * 1024) return fallback;
          if (next.done) break;
          text += decoder.decode(next.value, { stream: true });
        }
      } finally { clearTimeout(timer); await reader.cancel().catch(() => {}); }
    }
    const input = JSON.parse(text) as { hook_event_name?: unknown; session_id?: unknown } | null;
    if (input?.hook_event_name === "SessionEnd") return typeof input.session_id === "string" ? input.session_id : undefined;
  } catch { /* No hook payload: the hint only orders work. */ }
  return fallback;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  let personStop: string | undefined;
  try {
    const receipts: CliOutputReceipt[] = [], output = await runCli(argv, { onOutputReady: receipt => receipts.push(receipt), onPersonStop: name => { personStop ??= name; }, onExitCode: code => { process.exitCode = code; }, writeProjectExportLine: line => writeCliOutput(line) });
    if (output) { await writeCliOutput(output + "\n"); for (const receipt of receipts) { try { receipt.rendered(); } catch { /* telemetry stays optional */ } } }
  } catch (error) {
    let prefix = "";
    if (process.stderr.isTTY) {
      let options: Record<string, string | boolean> = {};
      try { options = parseCommand(argv).options; } catch { /* Invalid options still report their usage error. */ }
      const color = resolveColor(typeof options["--color"] === "string" ? options["--color"] : undefined, streamEnv(true, process.env), "amem");
      const ascii = asciiMarkers(process.env, options["--ascii"] === true);
      // ponytail: amem keeps the two-cell marker column; upgrade when errorSpans exposes that padding.
      const marker = errorSpans("amem", "", "", { tty: true, ascii })[0]![0]!;
      prefix = `${paint([{ ...marker, text: markerCell("fail", ascii) }], !argv.includes("--json") && color === true)} `;
    }
    const code = (error as { exitCode?: number }).exitCode ?? ((error as Error).message.startsWith("usage:") ? EXIT.usage : EXIT.fail);
    console.error(prefix + formatCliError(error, code === 2, argv)); process.exitCode = code;
  }
  if (personStop !== undefined) endLikeSignal(personStop);   // after the report, with amem's own handlers already removed
}

if (import.meta.main) await main();
