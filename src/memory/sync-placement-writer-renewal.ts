/** Person-only same-epoch writer renewal. No source/journal recovery, publication or floor writer. */
import { randomBytes, createHash } from "node:crypto";
import { lstatSync, opendirSync } from "node:fs";
import { join } from "node:path";
import { types } from "node:util";
import { canonicalJSON, readProfileJSON, hashJSON, legacyProfileMarkerShape } from "./generation.ts";
import { validatePlacementProfile } from "./sync-placement-format.ts";
import { realPath } from "./platform.ts";
import { readPlacementRuntimeMarkers } from "./sync-placement-guard.ts";
import { readActivePlacementBinding, type ActivePlacementBinding } from "./sync-placement-active.ts";
import { readInitialSyncPlacementWriterLocator } from "./sync-placement-writer-roots.ts";
import { readEffectiveSyncPlacementWriters } from "./sync-placement-effective-writers.ts";
import { readPlacementJournal, readPlacementWriterJournalAnchors, writerRenewalCapacity, readPlacementPublicationMetadata, placementJournalObjectComposition, type PlacementJournalObjectComposition } from "./sync-placement-journal-storage.ts";
import { readWriterHistory, writeWriterRenewalIntent, writeWriterRevision, appendWriterCommit, clearWriterRenewalIntent, abandonWriterRenewal, abandonUnpublishedWriterStaging, type WriterHistoryPhase, type WriterHistoryRead } from "./sync-placement-writer-history.ts";
import { createWriterRevision, createWriterCommit, createWriterRenewalIntent, writerRevisionWriters, WRITER_REVISION_SCHEMA, WRITER_RENEWAL_INTENT_SCHEMA, WRITER_REVISION_LIMIT, WRITER_COMMIT_LOG, SharedWriterRevisionError, type WriterRenewalIntent } from "./sync-placement-writer-revision-format.ts";
import { requireWriterRenewalHomeFloor } from "./sync-placement-prerequisites.ts";
import { resolvePlacementWindow } from "./sync-placement-checkpoint-storage.ts";
import { withPlacementMutationFences } from "./sync-placement-activation-locks.ts";
import { assertPlacementActivationOwner, type PlacementActivationOwner } from "./sync-placement-activation-proof.ts";
import { verifyRenewalSources, PlacementPendingSourceError, PlacementSourceBoundError } from "./sync-placement-capture.ts";
import { projectDirectorySnapshot, ProjectDirectoryBoundError, PLACEMENT_REALM_LIMIT } from "./sync-placement-project-directories.ts";
import { SyncPlacementJournalError } from "./sync-placement-journal-format.ts";
import type { InspectionBound } from "./inspection-bound.ts";
import { captureInspectionPendingPrunes } from "./sync-placement-inspection-pending.ts";
import { validatePrunePlan } from "./prune.ts";
import { listPlacementWriters, omittedLiveRoots, placementWriterRenewalCommands } from "./sync-placement-writer-listing.ts";
import { initialPlacementWriterContext, previewActivePlacementWriters } from "../sync-placement-writer-context.ts";
import { isAdmittedPlacementWriter } from "./sync-placement-writer-admission.ts";
import type { PlacementActivationOptions } from "./sync-placement-activation.ts";

export class WriterRenewalError extends Error{
  constructor(readonly causeClass:"pending"|"source"|"prune-plans-bound"|"selector-history-bound"|"unreadable-prune-plans"|"unreadable-journal"|"candidate"|"changed"|"capacity"|"authorization",details=""){
    super(causeClass==="pending"
      ? "Writer renewal refuses an outstanding append, publication, reservation or source-recovery intent; if a precommit renewal is retained, run amem migrate --sync-placement --abandon first. Then restore the inventoried install (for example dot ai rollback amem or the host's previous pin), run amem sync to finish the exact attempt, then preview and apply renewal."
      :causeClass==="source"
        ? "Writer renewal could not read a stable project source inventory; inspect project descriptors and generation markers, correct unreadable or changed metadata, then rerun amem migrate --sync-placement --dry-run."
      :causeClass==="prune-plans-bound"
        ? "Writer renewal could not inspect the retained prune-plan inventory within its supported bound; keep every plan and request a reviewed bounded inventory procedure before retrying amem migrate --sync-placement --dry-run."
      :causeClass==="selector-history-bound"
        ? "Writer renewal could not inspect selector history within its supported bound; keep the retained history and request a reviewed bounded history procedure before retrying amem migrate --sync-placement --dry-run."
      :causeClass==="unreadable-prune-plans"
        ? "Writer renewal could not verify retained prune-plan evidence; preserve it, restore any missing or unreadable evidence, then rerun amem migrate --sync-placement --dry-run."
      :causeClass==="unreadable-journal"
        ? "Writer renewal could not read the placement journal; preserve the active epoch, restore verified journal evidence or request reviewed recovery, then rerun amem migrate --sync-placement --dry-run."
      :causeClass==="candidate"
        ? "Writer renewal requires an explicit complete --writer-root inventory of 0.22.0-or-later installs; upgrade the CLI/host pins, refresh managed setup receipts and run amem migrate --sync-placement --dry-run before applying."
        :causeClass==="capacity"
          ? `Writer renewal metadata capacity is exhausted ${details}; retain this epoch and request a separately reviewed archival/checkpoint protocol before another renewal.`
          :causeClass==="authorization"
            ? "Writer renewal requires approval of this exact inventory; preview it with amem migrate --sync-placement --dry-run, then apply after the exact command is approved."
            : "Writer renewal frozen inventory or binding changed; restore it and run amem migrate --sync-placement --resume, or use --abandon before commit append starts and review a new dry-run.");
    this.name="WriterRenewalError";
  }
}
export type PlacementSourceBlocker =
  | { kind: "bound"; bound: InspectionBound; nextStep: string }
  | { kind: "unreadable-source"; nextStep: string }
  | { kind: "prune-plans-bound"; nextStep: string }
  | { kind: "selector-history-bound"; nextStep: string }
  | { kind: "unreadable-prune-plans"; nextStep: string }
  | { kind: "unreadable-journal"; nextStep: string }
  | { kind: "pending-intent"; nextStep: string };

function placementSourceBlocker(error: unknown): PlacementSourceBlocker {
  if (error instanceof PlacementSourceBoundError && error.bound) return { kind: "bound", bound: error.bound, nextStep: error.nextStep };
  if (error instanceof PlacementPendingSourceError) return { kind: "pending-intent", nextStep: error.nextStep };
  if (error instanceof WriterRenewalError) {
    if (error.causeClass === "pending") return { kind: "pending-intent", nextStep: error.message };
    if (error.causeClass === "prune-plans-bound" || error.causeClass === "selector-history-bound"
      || error.causeClass === "unreadable-prune-plans" || error.causeClass === "unreadable-journal")
      return { kind: error.causeClass, nextStep: error.message };
  }
  return { kind: "unreadable-source", nextStep: new WriterRenewalError("source").message };
}
function active(home:string):ActivePlacementBinding{
  const markers=readPlacementRuntimeMarkers(home),value=readActivePlacementBinding(home,markers.profile,markers.shards);if(!value)throw new WriterRenewalError("changed");return value;
}
const binding=(a:ActivePlacementBinding)=>({epochHash:a.profile.placementHead,activationHash:a.activation.seal,homeHash:a.epoch.homeHash,generation:a.epoch.generation});
function list(dir:string,maximum:number):string[]{
  const out:string[]=[],reader=opendirSync(dir);try{for(;;){const e=reader.readSync();if(!e)break;if(out.length>=maximum)throw new SharedWriterRevisionError("bound");out.push(e.name);}}finally{reader.closeSync();}return out.sort();
}
/** The fenced directories of one active placement: the home, every activated realm and every admitted project shard. */
export function placementFenceDirectories(home:string,a:ActivePlacementBinding):string[]{return directories(home,a);}
function directories(home:string,a:ActivePlacementBinding):string[]{
  const out=[home];for(const r of a.activation.realms)out.push(r.scope==="user"?join(home,"user"):join(home,"projects",r.keyHash.slice(0,16)));
  const checked=(dir:string)=>{const s=lstatSync(dir);if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==process.getuid?.()||(s.mode&0o022)!==0)throw new WriterRenewalError("changed");};
  const projects=join(home,"projects");
  let snapshot: ReturnType<typeof projectDirectorySnapshot>;
  try { snapshot=projectDirectorySnapshot(projects); }
  catch(error){if(error instanceof ProjectDirectoryBoundError)throw new PlacementSourceBoundError({kind:error.kind,limit:error.limit,observed:error.observed});throw error;}
  const realmCount = snapshot.entries.filter(entry => entry.hasGeneration).length + (a.activation.realms.some(realm => realm.scope === "user") ? 1 : 0);
  if (realmCount > PLACEMENT_REALM_LIMIT) throw new PlacementSourceBoundError({ kind: "source-files", limit: PLACEMENT_REALM_LIMIT, observed: realmCount });
  for(const entry of snapshot.entries)if(entry.hasGeneration)out.push(entry.dir);
  snapshot.assertUnchanged();
  for(const dir of out)checked(dir);
  return[...new Set(out)].sort();
}
// The direct namespace check covers plan files and the history directory, but an in-place
// edit of an existing nested selector does not change its parent directory's stamp.
function selectorStamp(file: string): string {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.uid !== BigInt(process.getuid!())
    || (stat.mode & 0o077n) !== 0n || stat.size > 262144n) throw new WriterRenewalError("unreadable-prune-plans");
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function capturePrunes(dirs: string[], missing: Set<string>): () => void {
  const checks = dirs.map(captureInspectionPendingPrunes);
  const selectors = new Map<string, string>();
  for (const dir of dirs) {
    const history = join(dir, "prune-plans", "selector-history");
    if (!lstatSync(history, { throwIfNoEntry: false })) continue;
    const seen = new Set<string>();
    for (const name of list(history, 128)) {
      const m = /^([a-f0-9]{64})\.json(\.pending)?$/.exec(name);
      if (!m) throw new WriterRenewalError("unreadable-prune-plans");
      if (m[2]) throw new WriterRenewalError("pending");
      seen.add(m[1]!);
      if (seen.size > 64) throw new WriterRenewalError("selector-history-bound");
      const file = join(history, name);
      selectors.set(file, selectorStamp(file));
      const plan = validatePrunePlan(readProfileJSON(join(dir, "prune-plans", name)));
      if (plan.seal !== m[1] || plan.rows.length !== 1) throw new WriterRenewalError("unreadable-prune-plans");
      const prior = readProfileJSON(file);
      if (!prior || typeof prior !== "object" || hashJSON(prior) !== plan.selectorRevision) throw new WriterRenewalError("unreadable-prune-plans");
      if ((prior as {schema?: unknown}).schema === "agent-mem.profile/v3") validatePlacementProfile(prior);
      else if (!legacyProfileMarkerShape(prior)) throw new WriterRenewalError("unreadable-prune-plans");
      const row = plan.rows[0]!.payload;
      missing.add(canonicalJSON([dir, row.id, hashJSON(row)]));
    }
  }
  return () => {
    for (const check of checks) check();
    for (const [file, stamp] of selectors) if (selectorStamp(file) !== stamp) throw new WriterRenewalError("changed");
  };
}

function pendingSources(home: string, owner?: PlacementActivationOwner): () => void {
  // Preload only requested witnesses (at most 64 per directory). Defer errors so source
  // refusals still win, followed by an earlier unmatched witness before a later bad plan.
  const missing = new Set<string>();
  let sourceCheck: () => void, pruneCheck: (() => void) | undefined, pruneError: unknown;
  try {
    sourceCheck = verifyRenewalSources(home, owner, {
      prepare(dirs) {
        try { pruneCheck = capturePrunes(dirs, missing); }
        catch (error) { pruneError = error; }
      },
      witness(dir, key) {
        if (!missing.size) return;
        missing.delete(canonicalJSON([home, key.id, key.rowHash]));
        missing.delete(canonicalJSON([dir, key.id, key.rowHash]));
      },
    });
  } catch (error) {
    if (error instanceof PlacementSourceBoundError || error instanceof PlacementPendingSourceError) throw error;
    throw new WriterRenewalError("source");
  }
  try {
    if (missing.size) throw new WriterRenewalError("unreadable-prune-plans");
    if (!pruneCheck) throw pruneError;
    const check = pruneCheck;
    check();
    return () => { sourceCheck(); check(); };
  } catch (error) {
    if (error instanceof WriterRenewalError) throw error;
    if (error instanceof SharedWriterRevisionError && error.code === "bound") throw new WriterRenewalError("selector-history-bound");
    if (error instanceof SyncPlacementJournalError) {
      if (error.code === "bound") throw new WriterRenewalError("prune-plans-bound");
      if (error.code === "pending") throw new WriterRenewalError("pending");
    }
    throw new WriterRenewalError("unreadable-prune-plans");
  }
}
function journalClear(home:string,epochHash:string):void{
  let journal: ReturnType<typeof readPlacementJournal>;
  try{journal=readPlacementJournal(home,epochHash);}catch(error){
    if(error instanceof SyncPlacementJournalError&&error.code==="pending")throw new WriterRenewalError("pending");
    throw new WriterRenewalError("unreadable-journal");
  }
  if(journal.pending||journal.publicationReservation)throw new WriterRenewalError("pending");
}
function supported(version:string):boolean{const p=version.split(".").map(Number);return p[0]!>0||p[0]===0&&p[1]!>=22;}
function person(options:PlacementActivationOptions,intent:WriterRenewalIntent):void{
  let okay=false;try{okay=options.authorize(Object.freeze({seal:intent.revision.seal,generation:intent.revision.generation,homeHash:intent.revision.homeHash}))===true;}catch{}
  if(!okay)throw new WriterRenewalError("authorization");
}
export async function renewSyncPlacementWriters(options:PlacementActivationOptions):Promise<Record<string,unknown>|undefined>{
  const home=realPath(options.memoryDir),initial=active(home),b=binding(initial);
  let history:WriterHistoryRead;
  try{history=readWriterHistory(home,b,{allowPending:true});}catch(error){
    if(options.mode!=="abandon"||!error||typeof error!=="object"||types.isProxy(error)||!(error instanceof SharedWriterRevisionError)||Object.getOwnPropertyDescriptor(error,"code")?.value!=="staging")throw error;
    requireWriterRenewalHomeFloor(home);
    return withPlacementMutationFences(home,directories(home,initial),async(mutation,owner)=>{
      const locator=readInitialSyncPlacementWriterLocator(home),seal=hashJSON({action:"abandon-unpublished-writer-staging",...b,initialLocatorHash:locator.seal});
      let authorized=false;try{authorized=options.authorize(Object.freeze({seal,generation:b.generation,homeHash:b.homeHash}))===true;}catch{}
      if(!authorized)throw new WriterRenewalError("authorization");
      const assertCurrent=()=>{assertPlacementActivationOwner(owner);requireWriterRenewalHomeFloor(home);if(canonicalJSON(binding(active(home)))!==canonicalJSON(b)||readInitialSyncPlacementWriterLocator(home).seal!==locator.seal)throw new WriterRenewalError("changed");};
      const assertCommittedHistory=(history:WriterHistoryRead)=>{
        assertCurrent();const journal=readPlacementWriterJournalAnchors(home,b.epochHash);
        for(const anchor of history.anchors)if(anchor.sequence>journal.sequence||(anchor.sequence===0?b.epochHash:journal.seals[anchor.sequence-1])!==anchor.headHash)throw new WriterRenewalError("changed");
      };
      const cleared=abandonUnpublishedWriterStaging(home,{...b,initialLocatorHash:locator.seal},{mutation,assertCurrent,assertCommittedHistory});
      return{mode:options.mode,active:true,abandoned:true,unpublishedStagingRemoved:cleared.removed,nextStep:"amem migrate --sync-placement --dry-run"};
    }, { surface: "renewal" });
  }
  if(!history.pending&&(options.mode==="resume"||options.mode==="abandon")&&history.sequence===0)return undefined;
  if(options.mode==="dry-run"){
    if(history.pending){const blocker:PlacementSourceBlocker={kind:"pending-intent",nextStep:new WriterRenewalError("pending").message};return{mode:options.mode,active:true,renewalSupported:true,pending:true,commitStarted:history.appendStarted,abandonable:!history.appendStarted,sequence:history.sequence,remainingRevisions:WRITER_REVISION_LIMIT-history.sequence,sourceBlocker:blocker,nextStep:blocker.nextStep};}
    const expected=readEffectiveSyncPlacementWriters(home);let floorReady=true;try{requireWriterRenewalHomeFloor(home);}catch{floorReady=false;}
    let recoveryReady=true,objectSlotsRemaining:number|undefined,journalObjects:PlacementJournalObjectComposition|undefined,sourceBlocker:PlacementSourceBlocker|undefined;
    // The preview's own composition (#288 step 1), read without a plan: `newPlan` is null here, and the epoch's one
    // active.json slot is included exactly as the counted total includes it. A pending renewal intent lives outside the
    // epoch directory, so `objectSlotsRemaining` can be smaller than the composition suggests.
    let sourceCheck: (() => void) | undefined;
    try{journalClear(home,b.epochHash);sourceCheck=pendingSources(home);objectSlotsRemaining=256-readPlacementJournal(home,b.epochHash).objects;
      journalObjects=readPlacementPublicationMetadata(home,b.epochHash,io=>placementJournalObjectComposition({names:io.names()}));}catch(error){recoveryReady=false;sourceBlocker=placementSourceBlocker(error);}
    let writers = previewActivePlacementWriters(home, options.ownRoot, options.writerRoots);
    if (!options.writerRoots.length) {
      try {
        const listing = listPlacementWriters(home, options.ownRoot, options.writerDiscovery, { measure: false });
        const outside = omittedLiveRoots(listing, expected.roots ?? []);
        if (!writers.matches || outside.some(root => !isAdmittedPlacementWriter(home, root))) {
          writers = previewActivePlacementWriters(home, options.ownRoot, listing.suggestedRoots);
        }
      } catch { /* Keep the original diagnostic if discovery cannot prove a candidate. */ }
    }
    if (recoveryReady) {
      try {
        if (!sourceCheck) throw new WriterRenewalError("source");
        sourceCheck();
        if (lstatSync(join(home, "profile.lock"), { throwIfNoEntry: false })) throw new WriterRenewalError("pending");
      } catch (error) { recoveryReady = false; sourceBlocker = placementSourceBlocker(error); }
    }
    const remaining = WRITER_REVISION_LIMIT - history.sequence;
    const candidatesSupported = writers.complete && writers.roots.every(row => supported(row.version));
    let applyCommand: string | undefined;
    if (floorReady && recoveryReady && remaining > 0 && candidatesSupported
      && !writers.matches && !writers.missingCategories.length) {
      try {
        writerRenewalCapacity(home, b.epochHash, history.sequence + 1);
        applyCommand = placementWriterRenewalCommands(writers.roots.map(row => row.root), home).apply;
      } catch { /* The existing capacity fields describe the window. */ }
    }
    return{mode:options.mode,active:true,renewalSupported:true,forwardOnly:true,sequence:history.sequence,revisionHash:history.headHash,remainingRevisions:WRITER_REVISION_LIMIT-history.sequence,
      quiescence:"deferred-to-apply",floorReady,requiredHomeFloor:"0.22.0",recoveryReady,...(sourceBlocker?{sourceBlocker,nextStep:sourceBlocker.nextStep}:{}),
      ...(objectSlotsRemaining===undefined?{}:{objectSlotsRemaining}),...(journalObjects?{journalObjects}:{}),...(remaining<=4?{capacityNotice:`${remaining} renewals remain before the 64-revision ceiling; the shared object budget may refuse earlier. Archival/checkpointing requires a separate reviewed protocol.`}:{}),
      writers,...(applyCommand ? { applyCommand } : {}),candidateMinimumVersion:"0.22.0",candidatesSupported,expectedWriterCount:expected.writers.length};
  }
  requireWriterRenewalHomeFloor(home);
  if(history.pending&&options.mode==="apply")throw new SharedWriterRevisionError("pending");
  if(!history.pending&&options.mode==="abandon")throw new WriterRenewalError("changed");
  if(!history.pending&&options.mode==="apply"&&!options.writerRoots.length)throw new WriterRenewalError("candidate");
  // No new intent is written before every pre-existing recovery obligation has been rejected.
  // An unlocked refusal stays entirely passive; crashed owners must first be reclaimed by the real fences below.
  const passivePreflight=options.mode==="apply"||options.mode==="resume"&&history.pending&&!history.appendStarted&&!lstatSync(join(home,"profile.lock"),{throwIfNoEntry:false});
  let sourceCheck=passivePreflight?(journalClear(home,b.epochHash),pendingSources(home)):undefined;
  const fenced = directories(home, initial);
  return withPlacementMutationFences(home,fenced,async(mutation,owner)=>{
    if (options.mode === "resume" && history.pending && !history.appendStarted) {
      journalClear(home, b.epochHash);
      const lockedCheck = pendingSources(home, owner);
      sourceCheck?.();
      sourceCheck = lockedCheck;
      if (canonicalJSON(directories(home, initial)) !== canonicalJSON(fenced)) throw new WriterRenewalError("changed");
    }
    let intent=history.pending;
    const cleanupOnly=!intent&&options.mode==="resume"&&!!history.current;
    if(cleanupOnly){
      // #288: the live window's own log: commits before it belong to frozen windows.
      const local=history.commits.slice(history.commits.length-history.sequence),prefix=Buffer.from(local.slice(0,-1).map(row=>canonicalJSON(row)+"\n").join(""));
      intent=createWriterRenewalIntent({schema:WRITER_RENEWAL_INTENT_SCHEMA,home,revision:history.current!,commit:history.commits.at(-1)!,previousLogBytes:prefix.length,previousLogHash:createHash("sha256").update(prefix).digest("hex")},history.genesis);
    }
    const locator=readInitialSyncPlacementWriterLocator(home);
    const metadata=()=>{
      assertPlacementActivationOwner(owner);requireWriterRenewalHomeFloor(home);
      const now=active(home);if(canonicalJSON(binding(now))!==canonicalJSON(b)||readInitialSyncPlacementWriterLocator(home).seal!==locator.seal)throw new WriterRenewalError("changed");
      if(intent){const journal=readPlacementWriterJournalAnchors(home,b.epochHash),anchor=intent.revision.journal;
        if(anchor.sequence>journal.sequence||(anchor.sequence===0?b.epochHash:journal.seals[anchor.sequence-1])!==anchor.headHash)throw new WriterRenewalError("changed");}
    };
    metadata();
    if(cleanupOnly){
      person(options,intent!);clearWriterRenewalIntent(home,intent!,{mutation,assertCurrent:metadata});
      return{mode:options.mode,active:true,renewed:false,alreadyCommitted:true,sequence:history.sequence,remainingRevisions:WRITER_REVISION_LIMIT-history.sequence};
    }
    if(!intent){
      journalClear(home,b.epochHash);sourceCheck?.();
      const current=readWriterHistory(home,{...b,initialLocatorHash:locator.seal});
      if(current.sequence>=WRITER_REVISION_LIMIT)throw new SharedWriterRevisionError("cap");
      const candidate=initialPlacementWriterContext(home,options.writerRoots,options.ownRoot);if(candidate.measurement.roots.some(r=>!supported(r.version)))throw new WriterRenewalError("candidate");
      candidate.attest();const previous=current.current?writerRevisionWriters(current.current,current.current.sequence===1?current.current.previousHash:undefined):initial.activation.writers;
      if(canonicalJSON(previous)===canonicalJSON(candidate.measurement.writers))return{mode:options.mode,active:true,renewed:false,sequence:current.sequence,remainingRevisions:WRITER_REVISION_LIMIT-current.sequence};
      const journal=readPlacementJournal(home,b.epochHash),revision=createWriterRevision({schema:WRITER_REVISION_SCHEMA,...b,initialLocatorHash:locator.seal,sequence:current.sequence+1,previousHash:current.headHash,
        journal:{sequence:journal.sequence,headHash:journal.headHash},roots:candidate.measurement.roots,requestId:randomBytes(32).toString("hex")},current.genesis);
      intent=createWriterRenewalIntent({schema:WRITER_RENEWAL_INTENT_SCHEMA,home,revision,commit:createWriterCommit(revision,current.genesis),previousLogBytes:current.logBytes,previousLogHash:current.logHash},current.genesis);
    }
    const fixed=intent;person(options,fixed);
    const log=join(resolvePlacementWindow(home,b.epochHash).dir,WRITER_COMMIT_LOG);
    const started=()=>{const s=lstatSync(log,{throwIfNoEntry:false});return!!s&&s.isFile()&&!s.isSymbolicLink()&&s.size>fixed.previousLogBytes;};
    const check=()=>{
      metadata();
      try{writerRenewalCapacity(home,b.epochHash,fixed.revision.sequence);}catch{throw new WriterRenewalError("capacity",`(remaining ${WRITER_REVISION_LIMIT-history.sequence} revision slots before the independent 64-revision ceiling)`);}
      if(!started()&&options.mode!=="abandon"){
        journalClear(home,b.epochHash);sourceCheck?.();
        const candidate=initialPlacementWriterContext(home,fixed.revision.roots.map(r=>r.root),options.ownRoot);candidate.attest();
        if(canonicalJSON(candidate.measurement.roots)!==canonicalJSON(fixed.revision.roots))throw new WriterRenewalError("changed");
        const j=readPlacementJournal(home,b.epochHash);if(j.sequence!==fixed.revision.journal.sequence||j.headHash!==fixed.revision.journal.headHash)throw new WriterRenewalError("changed");
      }
    };
    const storage={mutation,assertCurrent:check,phase:(phase:WriterHistoryPhase)=>options.renewalCheckpoint?.(phase)};
    if(options.mode==="abandon"){
      abandonWriterRenewal(home,fixed,{...storage,assertCurrent:metadata});
      return{mode:options.mode,active:true,abandoned:true,sequence:history.sequence,remainingRevisions:WRITER_REVISION_LIMIT-history.sequence};
    }
    check();writeWriterRenewalIntent(home,fixed,storage);writeWriterRevision(home,fixed,storage);appendWriterCommit(home,fixed,storage);
    clearWriterRenewalIntent(home,fixed,{...storage,assertCurrent:metadata});
    return{mode:options.mode,active:true,renewed:true,epochHash:b.epochHash,sequence:fixed.revision.sequence,revisionHash:fixed.commit.seal,remainingRevisions:WRITER_REVISION_LIMIT-fixed.revision.sequence};
  }, { surface: "renewal" });
}
