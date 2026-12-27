export { HOST_API_VERSION, HOST_API_MIN } from "./memory/platform.ts";
export { ProfileLockError } from "./memory/profile-lock-diagnostic.ts";
export {
  MEMORY_SCHEMA, MEMORY_DB_BUSY_TIMEOUT_MS, KINDS, PROMOTED_KINDS, DEFAULT_TTL_MS, UNSETTLED_MS,
  GOAL_STATES, DEFAULT_LEASE_MS, SUGGESTED, entryId, looksSecret, extractNodes, taskKey, machineId,
  setMachineLabel, MemoryStore, buildGenerationIndex, buildPublicPruneIndex, openShardStore, summarizeRawExpiry,
  RecallBusyError, RECALL_BUSY_MESSAGE,
  type Machine, type SearchScoreDetails, type Kind, type Tier, type Scope, type Node, type NoteEntry, type OpEntry,
  type GoalEntry, type Entry, type GoalState, type Suggested, type Suggestion, type NoteInput, type OpInput,
  type GoalInput, type Extract, type View, type VaultEntry, type RecallStateOptions, type RecallRelation,
  type RetainedRecallState, type GoalView, type Filter, type SearchFilter, type SearchHit, type SearchResult,
  type Graph, type PromotionScreen, type StoreOptions, type TaskSettlementOutcome, type TaskSettlementStatus,
} from "./memory/store.ts";
// #431 / agent-hub#1522: hosts that run amem on an agent's behalf attribute its writes to that agent.
export { withCliAttribution, cliAttribution, noteDisplayActor, type CliAttribution } from "./memory/cli-attribution.ts";
export type { ScoreFactors } from "./memory/search-score.ts";
export * from "./memory/capture.ts";
export { checkCaptureSettings } from "./memory/settings-file.ts";
export { fts5Available, ftsTerms, SearchIndex, captureSearch } from "./memory/search-fts.ts";
export type { CuratedDoc, RankedRef } from "./memory/search-fts.ts";
export {
  SHARD_SCHEMA, aliasLogPath, appendAlias, appendUnalias, listAliases, effectiveAliases, resolveAlias, aliasedKeys, type AliasOp, type UnaliasOp, type AliasLogOp,
  shardKeyHash, isLocalKey, type PlacementRealmGap, localKeyOptInMessage, shardDir,
  shardMachineDir, type ShardDescriptor, ensureShardDescriptor, readShardDescriptor, captureShardDir,
  SHARDED_SCHEMA, SHARDED_V2_SCHEMA, SHARDED_V2_FIELDS, type ShardedSelection, userShardDir,
  legacyShardMarkerShape, readShardedSelection, PlacementRealmRefusal, assertCuratedShardLayout, assertCuratedShardPaths,
  type PlacementRealmView, placementRealmView, placementRealmGap, resolveShardProfile,
} from "./memory/shard.ts";
export * from "./memory/catalog.ts";
export * from "./memory/capacity.ts";
export { capacityApplyText, capacitySplitText, capacityText } from "./memory/capacity-text.ts";
export * from "./memory/lifecycle.ts";
export * from "./memory/usage.ts";
export * from "./memory/gc.ts";
export { gcText } from "./memory/gc-text.ts";
export { EXPORT_SCHEMA, exportHooks, exportProject, type ProjectExportFormat, type ExportCounts, type ExportResult } from "./memory/project-export.ts";
export * from "./memory/project-import.ts";
export * from "./memory/external-import.ts";
export * from "./memory/cross-project.ts";
export * from "./memory/sync.ts";
export { SyncProgress, type SyncProgressOptions, type SyncProgressSink, type SyncProgressSnapshot } from "./memory/sync-progress.ts";
export * from "./memory/import.ts";
export * from "./memory/project.ts";
export * from "./memory/home.ts";
export {
  canonicalPath, realPath, DENY_SEGMENTS, DENY_NAMES, isDenied, memoryGitArgv, memoryGitEnv, memoryGitSync,
  withGitTimeout, processSignature, processLiveness,
} from "./memory/platform.ts";
export type { Liveness } from "./memory/platform.ts";
export * from "./memory/commands.ts";
export {
  CANDIDATE_DB_BUSY_TIMEOUT_MS, ACCEPTED_CONSOLIDATION_PREFIX, CANDIDATE_RETENTION, CONSOLIDATION_REVIEW_LIMIT,
  ConsolidationReviewLimit, COUNTER_RETENTION, candidateInputId, acceptedCorrectionText, goalPromotionLinked,
  candidateTargetRevision, CandidateQueueFull, CandidateStore,
} from "./memory/candidates.ts";
export type {
  CandidateVerdict, CandidateTarget, CandidateInput, CandidateStatus, Candidate, ConsolidationReview, CandidateFilter,
  CounterKey, CounterValues, Counter, CandidateAcceptance, CandidateAcceptanceResult,
} from "./memory/candidates.ts";
export * from "./memory/ops-contract.ts";
export * from "./memory/generation.ts";
export { profileRevision } from "./memory/profile-revision.ts";
export * from "./memory/migrate.ts";
export { migrationText } from "./memory/migrate-text.ts";
export * from "./memory/prune.ts";
export { pruneText } from "./memory/prune-text.ts";
export * from "./memory/shard-migration.ts";
export { shardMigrationText } from "./memory/shard-migration-text.ts";

export { MCP_TOOLS, serveMcp, writeConfirmed } from "./mcp.ts";
export type { McpHandlers, McpOptions, McpToolName } from "./mcp.ts";
export * from "./mcp-memory.ts";
// The host surface is this named list; screenDoctorRead stays CLI-private (#1052).
export { createStandalonePolicy, fold, memoryPolicySnapshot } from "./memory/policy.ts";
export type { InspectableStandalonePolicy, MemoryPolicy, StandalonePolicy, StandalonePolicyDecline, StandalonePolicyOptions } from "./memory/policy.ts";
export { configuredPolicy, recordsEnabled } from "./memory/config.ts";
export { WorkListStore, type WorkListFields, type WorkListPolicy, type WorkListSource, type WorkListView } from "./memory/work-lists.ts";
export * from "./memory/vault.ts";

export * from "./hooks.ts";
export { ingestTranscript, type IngestKind, type IngestOptions, type IngestReceipt } from "./ingest.ts";
export { sessionStartBrief, type BriefOptions, type BriefResult } from "./session-brief.ts"; // approvedRecapRows stays hook-private (#1005)
export { prepareCuratedBriefCache } from "./curated-brief-cache.ts";

export * from "./memory/decay-review.ts";
export * from "./memory/goal-promotion.ts";

export * from "./memory/recall.ts";
export * from "./memory/recall-staleness.ts";
export * from "./memory/intent-brief.ts";
export * from "./memory/plan-guard.ts";
export * from "./memory/use-telemetry.ts";
export * from "./memory/review-targets.ts";
export * from "./memory/consolidate.ts";
export * from "./memory/record-candidates.ts";
export * from "./memory/consolidation-clusters.ts";
export * from "./memory/consolidation-model.ts";
export * from "./memory/evidence.ts";

export * from "./memory/sync-policy-inspection.ts";
export * from "./memory/sync-placement-inspection.ts";
export { declaredRowScreen, syncOutboundContent } from "./memory/sync-screen.ts";

export * from "./memory/sync-placement-format.ts";
export * from "./memory/sync-placement-plan.ts";
export * from "./memory/sync-placement-journal-format.ts";
export * from "./memory/sync-placement-projection.ts";
export * from "./memory/sync-placement-journal.ts";
export type { PlacementCapturePort } from "./memory/sync-placement-capture.ts";
export { measureSyncPlacementWriters, SyncPlacementWriterError } from "./memory/sync-placement-writers.ts";
export type { MeasuredSyncPlacementWriterRoot, SyncPlacementWriterMeasurement, SyncPlacementWriterErrorCode } from "./memory/sync-placement-writers.ts";
export { readSyncPlacementWriterRoots } from "./memory/sync-placement-writer-roots.ts";
export { readEffectiveSyncPlacementWriters, readEffectiveSyncPlacementWriterRoots } from "./memory/sync-placement-effective-writers.ts";
export type { EffectiveSyncPlacementWriters } from "./memory/sync-placement-effective-writers.ts";
export { readSetupWriterRoots, SetupWriterRootsError } from "./setup.ts";

export { parseRecordLines, RECORD_INSTRUCTION, RECORD_INSTRUCTION_B, RECORD_INSTRUCTIONS, RECORD_INSTRUCTION_BYTES, recordInstructionVariant, type RecordInstructionMode, type RecordInstructionVariant, type ParsedRecord, type ParsedRecordTurn, type RecordKind, type RecordDropReason } from "./hook-record.ts";
export { createPlacementAttestation, PlacementWriterContextError } from "./sync-placement-writer-context.ts";
export type { PlacementWriterRootCategory, PlacementWriterContextPhase } from "./sync-placement-writer-context.ts";

export { captureSessionKey } from "./memory/capture-input.ts";
export { readRecordInstruction, RECORD_INSTRUCTION_FILE } from "./memory/record-instruction.ts";
export { groupByTask, taskGroupKey } from "./memory/task-group.ts";

export { SKILL_NAMES, installSkills, exportSkills, skillRoot, type SkillAction, type SkillInstallReport } from "./skills-install.ts";
// #680: read-only curated lookup by id for read-only hosts; its presence is the capability signal.
export { readCuratedEntries, READ_CURATED_MAX_IDS, type ReadCuratedEntriesOptions, type ReadCuratedEntriesResult } from "./memory/read-curated-entries.ts";
export { buildHandoffBrief, type HandoffBriefOptions, type HandoffCheckpoint } from "./handoff-brief.ts";
