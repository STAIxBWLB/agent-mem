import { afterEach, expect, spyOn, test } from "bun:test";
import { appendFileSync, renameSync, truncateSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { activationOwnRoot, placementActivationFixture } from "./fakes/sync-placement-activation.ts";
import { createMemoryMcp } from "../src/mcp-memory.ts";
import { runCli } from "../src/cli.ts";
import { resolvePlacementWindow } from "../src/memory/sync-placement-checkpoint-storage.ts";
import { activateSyncPlacement } from "../src/memory/sync-placement-activation.ts";
import * as activationModule from "../src/memory/sync-placement-activation.ts";
import { WriterRenewalError } from "../src/memory/sync-placement-writer-renewal.ts";
import { entryId, openShardStore } from "../src/memory/store.ts";
import { syncMemory } from "../src/memory/sync.ts";
import { inspectSyncPlacement } from "../src/memory/sync-placement-inspection.ts";
import { activePlacementWriterContext } from "../src/sync-placement-writer-context.ts";
import { readPlacementJournal } from "../src/memory/sync-placement-journal-storage.ts";
import { SYNC_SCREEN_MAX_ROWS } from "../src/memory/sync-screen.ts";
import { readPlacementProjection, holdPlacementRow, releasePlacementHold } from "../src/memory/sync-placement-journal.ts";
import { readEffectiveSyncPlacementWriters } from "../src/memory/sync-placement-effective-writers.ts";
import { readSyncPlacementWriterRoots } from "../src/memory/sync-placement-writer-roots.ts";
import { createInspectionRemote, reachableInspectionRowIds } from "./fakes/sync-placement-inspection.ts";
import { inspectionFilesystemSnapshot } from "./fakes/sync-placement-inspection.ts";
import { syncPlacementMemory } from "../src/memory/sync-placement-transport.ts";
import { acquireMutation } from "../src/memory/mutation.ts";
import { appendPlacementEvent } from "../src/memory/sync-placement-journal-storage.ts";
import { captureSyncPlacementContext, placementCaptureContextHash, previewSyncPlacementSources, previewOwnedSyncPlacementSources, verifyRenewalSources, PlacementSourceBoundError } from "../src/memory/sync-placement-capture.ts";
import { withPlacementActivationFences } from "../src/memory/sync-placement-activation-locks.ts";
import type { PlacementActivationOwner } from "../src/memory/sync-placement-activation-proof.ts";
import { canonicalJSON, hashJSON } from "../src/memory/generation.ts";
import { SegmentReader } from "../src/memory/bridge.ts";
import { pruneId, type PruneRow } from "../src/memory/prune.ts";
import * as writerContext from "../src/sync-placement-writer-context.ts";
import { shardKeyHash } from "../src/memory/shard.ts";
import { measureSyncPlacementWriters } from "../src/memory/sync-placement-writers.ts";
import { realPath } from "../src/memory/platform.ts";
import { PLACEMENT_PROJECT_ENTRY_LIMIT } from "../src/memory/sync-placement-project-directories.ts";

const cleanup:(()=>void)[]=[];
afterEach(()=>{for(const close of cleanup.splice(0).reverse())close();});
function install(root:string,name:string){
  const dir=join(root,name);for(const p of [dir,join(dir,"src"),join(dir,"bin")])mkdirSync(p,{mode:0o755});
  writeFileSync(join(dir,"package.json"),JSON.stringify({name:"@staix/agent-mem",version:"0.22.0"}),{mode:0o644});
  writeFileSync(join(dir,"src","index.ts"),"// measured fixture\n",{mode:0o644});writeFileSync(join(dir,"bin","amem.js"),"// not executed\n",{mode:0o755});return dir;
}
async function fixture(){
  const f=await placementActivationFixture();cleanup.push(f.close);const extra=install(f.root,"initial writer");
  const initial=f.options("apply");initial.writerRoots=[activationOwnRoot,extra];await activateSyncPlacement(initial);
  const profile=JSON.parse(readFileSync(join(f.base,"profile.json"),"utf8")),epoch=profile.placementHead as string;
  return{...f,extra,epoch};
}
function floor(home:string){writeFileSync(join(home,"formats.json"),JSON.stringify([{surface:"home",minReader:"0.22.0",since:"2026-11-06"}])+"\n",{mode:0o600});}
function records(home:string,epoch:string){const dir=join(home,"sync-placement","epochs",epoch);return Object.fromEntries(readdirSync(dir).filter(n=>!n.startsWith("writer-")).map(n=>[n,readFileSync(join(dir,n)).toString("base64")]));}

test("#658: initial activation fences readers, and CLI renewal leaves the live checkpoint window unchanged", async () => {
  const f = await placementActivationFixture();
  cleanup.push(f.close);
  const openMcp = () => createMemoryMcp({ cwd: f.root, base: f.base, project: f.project });
  const initial = openMcp();
  try { await expect(activateSyncPlacement(f.options("apply"))).rejects.toMatchObject({ causeClass: "readers" }); }
  finally { initial.close(); }

  await activateSyncPlacement(f.options("apply"));
  floor(f.base);
  const epoch = JSON.parse(readFileSync(join(f.base, "profile.json"), "utf8")).placementHead as string;
  const before = resolvePlacementWindow(f.base, epoch);
  const previousWriters = readEffectiveSyncPlacementWriters(f.base);
  const next = install(f.root, "new writer");
  const mcp = openMcp();
  const prior = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.base;
  try {
    await runCli(["migrate", "--sync-placement", "--apply", "--writer-root", activationOwnRoot, "--writer-root", next], { cwd: f.root, env: {} });
    const after = resolvePlacementWindow(f.base, epoch);
    expect(after.window).toBe(before.window);
    expect(after.archived).toEqual(before.archived);
    expect(() => previousWriters.assertCurrent()).toThrow();
    expect(readEffectiveSyncPlacementWriters(f.base).roots).toContain(realPath(next));
    expect(await mcp.tools.amem_search({ query: "inventory" })).toHaveProperty("hits");
  } finally {
    mcp.close();
    if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior;
  }
}, 60_000);

test("root retirement renews the same epoch and resumes publication with unchanged holds/receipts",async()=>{
  const f=await fixture(),remote=createInspectionRemote(f.root);let store=openShardStore({memoryDir:f.base,project:f.project,deferPromotions:true});
  const attest=()=>activePlacementWriterContext(f.base,activationOwnRoot).attest();
  let beforeInspection:Awaited<ReturnType<typeof inspectSyncPlacement>>;
  try{
    const first=await syncMemory(store,{remote,visibility:async()=>"private",placementAttestation:attest});expect(first.ok,JSON.stringify(first)).toBe(true);
    beforeInspection=await inspectSyncPlacement(store,{placementAttestation:attest});expect(beforeInspection.complete).toBe(true);
  }finally{store.close();}
  const old=records(f.base,f.epoch),initialMap=readFileSync(join(f.base,"sync-placement-writer-roots.json")),fence=readFileSync(join(f.base,"sync-placement","active.json"));
  const previousJournal=readPlacementJournal(f.base,f.epoch),previousProjection=readPlacementProjection(f.base,f.epoch),sealedWriters=readEffectiveSyncPlacementWriters(f.base);
  const next=install(f.root,"upgraded writer");rmSync(f.extra,{recursive:true});
  const carried=activePlacementWriterContext(f.base,activationOwnRoot);
  expect(carried.measurement.roots.map(row=>row.root)).toEqual([realPath(activationOwnRoot)]);
  expect(carried.measurement.writers).toEqual([...sealedWriters.writers]);
  expect(carried.attest().writers).toEqual([...sealedWriters.writers]);
  floor(f.base);const options=f.options("apply");options.writerRoots=[activationOwnRoot,next];
  expect(await activateSyncPlacement(options)).toMatchObject({active:true,renewed:true,epochHash:f.epoch,sequence:1,remainingRevisions:63});
  expect(records(f.base,f.epoch)).toEqual(old);expect(readPlacementJournal(f.base,f.epoch).records).toEqual(previousJournal.records);expect(readPlacementProjection(f.base,f.epoch)).toEqual(previousProjection);
  expect(readFileSync(join(f.base,"sync-placement-writer-roots.json"))).toEqual(initialMap);expect(readFileSync(join(f.base,"sync-placement","active.json"))).toEqual(fence);
  expect(readSyncPlacementWriterRoots(f.base)).toContain(f.extra);expect(readEffectiveSyncPlacementWriters(f.base).roots).toEqual([realPath(activationOwnRoot),next].sort());
  store=openShardStore({memoryDir:f.base,project:f.project,deferPromotions:true});
  try{
    const after=await inspectSyncPlacement(store,{placementAttestation:attest});expect(after.complete).toBe(true);expect(after).toEqual(beforeInspection!);
    const fresh=store.note({op:"note",project:f.project,scope:"project",tier:"long",kind:"finding",peer:"person",source:"person",text:"permitted after renewal",about:[]});
    const result=await syncMemory(store,{remote,visibility:async()=>"private",placementAttestation:attest});expect(result.ok,JSON.stringify(result)).toBe(true);
    expect(reachableInspectionRowIds(remote)).toEqual([f.allowed,fresh].sort());expect(store.get(f.declined,f.project)?.text).toBe("NEVER_PUBLIC_ACTIVATION_BODY");
    expect(readPlacementJournal(f.base,f.epoch).records.slice(0,previousJournal.records.length)).toEqual(previousJournal.records);
    const proof=readEffectiveSyncPlacementWriters(f.base);proof.assertCurrent();
    const dir=join(f.base,"sync-placement","epochs",f.epoch),chunk=readdirSync(dir).filter(n=>/^records-/.test(n)).sort()[0]!;
    const file=join(dir,chunk),original=readFileSync(file,"utf8"),changed=original.replace(/"effectHash":"([a-f0-9])/,(_,first:string)=>'"effectHash":"'+(first==="a"?"b":"a"));
    expect(changed.length).toBe(original.length);expect(changed).not.toBe(original);
    writeFileSync(file,changed,{mode:0o600});expect(()=>proof.assertCurrent()).toThrow();writeFileSync(file,original,{mode:0o600});
  }finally{store.close();}
},120_000); // Two actual publications and two retained-history inspections, with fresh package pins at every boundary.

test("renewal requires the person floor and explicit complete roots without creating another epoch",async()=>{
  const f=await fixture(),before=records(f.base,f.epoch);
  const options=f.options("apply");options.writerRoots=[activationOwnRoot,f.extra];
  await expect(activateSyncPlacement(options)).rejects.toThrow("0.22.0");expect(records(f.base,f.epoch)).toEqual(before);
  floor(f.base);await expect(activateSyncPlacement({...options,writerRoots:[]})).rejects.toThrow("explicit complete --writer-root");
  expect(readdirSync(join(f.base,"sync-placement","epochs"))).toEqual([f.epoch]);expect(existsSync(join(f.base,"sync-placement-writer-renewal.json"))).toBe(false);
},60_000);

test("a precommit renewal can be abandoned after pin drift and retried explicitly",async()=>{
  const f=await fixture();floor(f.base);const next=install(f.root,"next writer"),options=f.options("apply");options.writerRoots=[activationOwnRoot,next];
  options.renewalCheckpoint=phase=>{if(phase==="revision-fsync")throw Error("isolated precommit interruption");};
  await expect(activateSyncPlacement(options)).rejects.toThrow();
  const ordinary=openShardStore({memoryDir:f.base,project:f.project,deferPromotions:true});try{expect(ordinary.get(f.allowed,f.project)).toBeDefined();}finally{ordinary.close();}
  writeFileSync(join(next,"src","index.ts"),"// moved again\n",{mode:0o644});await expect(activateSyncPlacement(f.options("resume"))).rejects.toThrow();
  expect(await activateSyncPlacement(f.options("abandon"))).toMatchObject({active:true,abandoned:true,sequence:0});
  const reviewed=f.options("apply");reviewed.writerRoots=[activationOwnRoot,next];expect(await activateSyncPlacement(reviewed)).toMatchObject({renewed:true,sequence:1});
},60_000);

test("renewal source preview requires the exact live owner and preserves ordinary lock refusal",async()=>{
  const f=await fixture(),other=await fixture();
  expect(()=>previewOwnedSyncPlacementSources(f.base,{} as PlacementActivationOwner)).toThrow();
  let retired:PlacementActivationOwner|undefined;
  await withPlacementActivationFences(f.base,[],async(_mutation,owner)=>{
    retired=owner;expect(()=>previewSyncPlacementSources(f.base)).toThrow();
    expect(previewOwnedSyncPlacementSources(f.base,owner).activeHead).toBe(f.epoch);
    expect(()=>previewOwnedSyncPlacementSources(other.base,owner)).toThrow();
  });
  expect(()=>previewOwnedSyncPlacementSources(f.base,retired!)).toThrow();
},60_000);

test("precommit resume refuses a source-recovery intent introduced after interruption",async()=>{
  const f=await fixture();floor(f.base);const next=install(f.root,"resume writer"),options=f.options("apply");options.writerRoots=[activationOwnRoot,next];
  options.renewalCheckpoint=phase=>{if(phase==="revision-fsync")throw Error("precommit interruption");};
  await expect(activateSyncPlacement(options)).rejects.toThrow();
  const dir=join(f.base,"projects",shardKeyHash(f.project),"prune-plans");mkdirSync(dir,{mode:0o700});
  const pending=join(dir,"pending-log-"+"a".repeat(16)+".json");writeFileSync(pending,"{}",{mode:0o600});
  const before=inspectionFilesystemSnapshot(f.base);
  await expect(activateSyncPlacement(f.options("resume"))).rejects.toThrow("--abandon first. Then restore the inventoried install");
  expect(inspectionFilesystemSnapshot(f.base)).toEqual(before);
  rmSync(pending);expect(await activateSyncPlacement(f.options("resume"))).toMatchObject({renewed:true,sequence:1});
},60_000);

test("an irreversible renewal finishes only its frozen pins and requires another review after a second upgrade",async()=>{
  const f=await fixture();floor(f.base);const next=install(f.root,"irreversible next"),options=f.options("apply");options.writerRoots=[activationOwnRoot,next];
  options.renewalCheckpoint=phase=>{if(phase==="commit-started")throw Error("one commit byte retained");};
  await expect(activateSyncPlacement(options)).rejects.toThrow();writeFileSync(join(next,"src","index.ts"),"// later upgrade\n",{mode:0o644});
  await expect(activateSyncPlacement(f.options("abandon"))).rejects.toThrow();
  expect(await activateSyncPlacement(f.options("resume"))).toMatchObject({renewed:true,sequence:1});expect(()=>activePlacementWriterContext(f.base,activationOwnRoot)).toThrow();
  const reviewed=f.options("apply");reviewed.writerRoots=[activationOwnRoot,next];expect(await activateSyncPlacement(reviewed)).toMatchObject({renewed:true,sequence:2});
},60_000);

test("returning pins to A still binds a distinct committed inventory head",async()=>{
  const f=await fixture();floor(f.base);const attest=()=>activePlacementWriterContext(f.base,activationOwnRoot).attest();
  const initial=captureSyncPlacementContext(f.base,{attest}),file=join(f.extra,"src","index.ts"),original=readFileSync(file);
  const options=f.options("apply");options.writerRoots=[activationOwnRoot,f.extra];
  writeFileSync(file,"// B pin\n",{mode:0o644});expect(await activateSyncPlacement(options)).toMatchObject({sequence:1});
  writeFileSync(file,original,{mode:0o644});expect(await activateSyncPlacement(options)).toMatchObject({sequence:2});
  const restored=captureSyncPlacementContext(f.base,{attest});expect(canonicalJSON(restored.context)).toBe(canonicalJSON(initial.context));
  expect(placementCaptureContextHash(restored)).not.toBe(placementCaptureContextHash(initial));expect(()=>initial.assertUnchanged()).toThrow();
},60_000);

test("inventory tampering at the final CAS boundary never publishes the candidate",async()=>{
  const f=await fixture();floor(f.base);const next=install(f.root,"CAS writer"),options=f.options("apply");options.writerRoots=[activationOwnRoot,next];await activateSyncPlacement(options);
  const remote=createInspectionRemote(f.root),store=openShardStore({memoryDir:f.base,project:f.project,deferPromotions:true});let injected=false;
  try{
    const result=await syncPlacementMemory(store,{remote,visibility:async()=>"private",placementAttestation:()=>activePlacementWriterContext(f.base,activationOwnRoot).attest()},phase=>{
      if(phase==="before-cas"){const file=join(f.base,"sync-placement","epochs",f.epoch,"writer-revisions.jsonl");writeFileSync(file,readFileSync(file,"utf8")+"\n",{mode:0o600});injected=true;}
    });
    expect(injected).toBe(true);expect(result.ok).toBe(false);expect(result.placementPublication?.outcome).toBe("unknown");expect(reachableInspectionRowIds(remote)).toEqual([]);
  }finally{store.close();}
},60_000);

for(const pending of ["publication","append","source"] as const)test("renewal refuses existing "+pending+" recovery before any effect",async()=>{
  const f=await fixture();floor(f.base);
  if(pending==="publication"){
    const store=openShardStore({memoryDir:f.base,project:f.project,deferPromotions:true});
    try{
      const result=await syncPlacementMemory(store,{remote:createInspectionRemote(f.root),visibility:async()=>"private",placementAttestation:()=>activePlacementWriterContext(f.base,activationOwnRoot).attest()},phase=>{if(phase==="plan-fsynced")throw Error("isolated retained publication");});
      expect(result.ok).toBe(false);expect(readPlacementJournal(f.base,f.epoch).publicationReservation).toBeDefined();
    }finally{store.close();}
  }else if(pending==="append"){
    const capture=captureSyncPlacementContext(f.base,{attest:()=>activePlacementWriterContext(f.base,activationOwnRoot).attest()}),row=[...capture.rows.values()].find(r=>r.key.id===f.declined)!;
    const mutation=acquireMutation(f.base, f.base);if(!mutation)throw Error("fixture mutation unavailable");
    try{expect(()=>appendPlacementEvent(f.base,f.epoch,{kind:"hold",requestId:"a".repeat(64),effectHash:"b".repeat(64),key:row.key,sourcePlacement:"synced",reason:"personal-data"},f.epoch,{mutation,assertCurrent(){},phase(stage){if(stage==="intent-fsync")throw Error("isolated retained append");}})).toThrow();}finally{mutation();}
    expect(readPlacementJournal(f.base,f.epoch).pending).toBe(true);
  }else{
    const dir=join(f.base,"projects",shardKeyHash(f.project),"prune-plans");mkdirSync(dir,{mode:0o700});writeFileSync(join(dir,"pending-log-"+"a".repeat(16)+".json"),"{}",{mode:0o600});
  }
  const before=inspectionFilesystemSnapshot(f.base),options=f.options("apply");options.writerRoots=[activationOwnRoot,f.extra];
  await expect(activateSyncPlacement(options)).rejects.toThrow("restore the inventoried install");expect(inspectionFilesystemSnapshot(f.base)).toEqual(before);
  expect(existsSync(join(f.base,"sync-placement-writer-renewal.json"))).toBe(false);
},60_000);

for(const phase of ["intent-started","intent-written","intent-fsync","intent-published","revision-written","revision-fsync","commit-started","commit-written","commit-fsync","intent-cleared"] as const)
test("native renewal SIGKILL recovers the same epoch: "+phase,async()=>{
  const f=await fixture();floor(f.base);const next=install(f.root,"native next writer"),old=records(f.base,f.epoch);
  const child=Bun.spawnSync([process.execPath,join(import.meta.dir,"fakes/sync-placement-renewal-crash.ts"),f.base,activationOwnRoot,phase,JSON.stringify([activationOwnRoot,next])],{cwd:f.cwd,env:f.env,stdout:"pipe",stderr:"pipe",timeout:30_000});
  expect(child.exitCode).not.toBe(0);expect(child.stdout.toString(),child.stderr.toString()).toContain(phase);
  let result:Awaited<ReturnType<typeof activateSyncPlacement>>;
  if(["intent-started","intent-written","intent-fsync"].includes(phase)){
    await expect(activateSyncPlacement(f.options("resume"))).rejects.toThrow("--abandon");
    expect(await activateSyncPlacement(f.options("abandon"))).toMatchObject({abandoned:true});
    const reopened=openShardStore({memoryDir:f.base,project:f.project,deferPromotions:true});try{expect(reopened.get(f.allowed,f.project)).toBeDefined();}finally{reopened.close();}
    const reviewed=f.options("apply");reviewed.writerRoots=[activationOwnRoot,next];result=await activateSyncPlacement(reviewed);
  }else result=await activateSyncPlacement(f.options("resume"));
  expect(result?.active).toBe(true);
  expect(readEffectiveSyncPlacementWriters(f.base).revisionSequence).toBe(1);expect(records(f.base,f.epoch)).toEqual(old);
  expect(readdirSync(join(f.base,"sync-placement","epochs"))).toEqual([f.epoch]);expect(existsSync(join(f.base,"sync-placement-writer-renewal.json"))).toBe(false);
},60_000);

test("unpublished staging preserves ordinary reads but names the explicit cleanup for placement effects",async()=>{
  const f=await fixture();floor(f.base);const next=install(f.root,"staging next");
  const source=captureSyncPlacementContext(f.base,{attest:()=>activePlacementWriterContext(f.base,activationOwnRoot).attest()}),key=[...source.rows.values()].find(r=>r.key.id===f.declined)!.key;
  const options=f.options("apply");options.writerRoots=[activationOwnRoot,next];options.renewalCheckpoint=stage=>{if(stage==="intent-started")throw Error("returned lock after unpublished staging interruption");};
  await expect(activateSyncPlacement(options)).rejects.toThrow();expect(existsSync(join(f.base,"profile.lock"))).toBe(false);
    const attest=()=>({writers:measureSyncPlacementWriters([activationOwnRoot,f.extra]).writers,legacySyncQuiesced:true as const});
    const normal=openShardStore({memoryDir:f.base,project:f.project,deferPromotions:true});
    try{
      const blocked=await syncMemory(normal,{remote:createInspectionRemote(f.root),visibility:async()=>"private",placementAttestation:attest});expect(blocked.ok).toBe(false);expect(blocked.error).toContain("--abandon");
      const report=await inspectSyncPlacement(normal,{placementAttestation:attest});expect(report.complete).toBe(false);if(!report.complete)expect(report.nextStep).toContain("--abandon");
      const request={epochHash:f.epoch,expectedHead:f.epoch,requestId:"b".repeat(64),key},port={attest,authorize:()=>true};
      expect(()=>holdPlacementRow(f.base,request,port)).toThrow("--abandon");expect(()=>releasePlacementHold(f.base,request,port)).toThrow("--abandon");
    }finally{normal.close();}
  expect(await activateSyncPlacement(f.options("abandon"))).toMatchObject({abandoned:true});
  expect(readPlacementJournal(f.base,f.epoch).records).toHaveLength(0);
},60_000);

test("#702 AC1/AC2: the renewal dry-run returns a typed writer bound instead of an empty, all-unverified preview", async () => {
  const f=await fixture();floor(f.base);
  const big=install(f.root,"oversized writer");for(let i=0;i<4100;i++)writeFileSync(join(big,"src",`file-${i}.ts`),"",{mode:0o644});
  const before=inspectionFilesystemSnapshot(f.base);
  const preview=await activateSyncPlacement({...f.options("dry-run"),writerRoots:[activationOwnRoot,f.extra,big]}) as {writers:Record<string,unknown>};
  expect(preview.writers).toMatchObject({complete:false,refusal:{category:"declared writer",cause:"bound",kind:"files",limit:4096,observed:4097,rootIndex:2},differences:[]});
  expect(String(preview.writers.message)).toContain("measured position 2");expect(String(preview.writers.message)).toContain("files bound (observed 4097, limit 4096)");
  expect(String(preview.writers.message)).toContain("amem migrate --sync-placement --dry-run");expect(String(preview.writers.message)).not.toContain(big);
  expect(inspectionFilesystemSnapshot(f.base)).toEqual(before);
  // Human output names the bound on the line after the headline, before the full result.
  const prior = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.base;
  try {
    const text = await runCli(["migrate","--sync-placement","--dry-run","--writer-root",activationOwnRoot,"--writer-root",f.extra,"--writer-root",big], { cwd: f.root, env: {} });
    expect(text.split("\n")[1]).toContain("the writer root at measured position 2 (counting from 0 in the measured --writer-root list or stored inventory; amem migrate --sync-placement --writers marks the over-bound root by path) exceeds its files bound (observed 4097, limit 4096)");
  } finally { if (prior === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = prior; }
});

test("#896 AC2: marked renewal apply preserves the fixed source-bound refusal", async () => {
  const f = await fixture();
  floor(f.base);
  const projects = join(f.base, "projects");
  for (let i = 0, added = 0; added < PLACEMENT_PROJECT_ENTRY_LIMIT; i++) {
    const dir = join(projects, `f${i.toString(16).padStart(15, "0")}`);
    if (existsSync(dir)) continue;
    mkdirSync(dir, { mode: 0o700 }); added++;
  }
  const before = inspectionFilesystemSnapshot(f.base);
  const previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.base;
  cleanup.push(() => { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; });
  const expected = new PlacementSourceBoundError({ kind: "source-files", observed: PLACEMENT_PROJECT_ENTRY_LIMIT + 1, limit: PLACEMENT_PROJECT_ENTRY_LIMIT }).message;
  for (const env of [{ PATH: "" }, { PATH: "", CLAUDECODE: "1" }]) {
    const error = await runCli(["migrate", "--sync-placement", "--apply", "--writer-root", activationOwnRoot, "--writer-root", f.extra], { cwd: f.root, env })
      .then(() => undefined, caught => caught as Error);
    expect(error?.message).toBe(expected);
    expect(error?.message).not.toContain(f.root);
    expect(error?.message).not.toContain(f.project);
  }
  expect(inspectionFilesystemSnapshot(f.base)).toEqual(before);
});

test("#896 AC2/AC3: marked apply passes only fixed renewal refusal text", async () => {
  const f = await fixture(), previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.base;
  cleanup.push(() => { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; });
  const activation = spyOn(activationModule, "activateSyncPlacement");
  cleanup.push(() => activation.mockRestore());
  const causes = ["pending", "source", "prune-plans-bound", "selector-history-bound", "unreadable-prune-plans", "unreadable-journal", "candidate", "changed", "capacity", "authorization"] as const;
  for (const cause of causes) {
    const expected = new WriterRenewalError(cause, cause === "capacity" ? "(remaining 63 revision slots before the independent 64-revision ceiling)" : "");
    activation.mockImplementation(async () => { throw expected; });
    for (const env of [{ PATH: "" }, { PATH: "", CLAUDECODE: "1" }]) for (const jsonMode of [false, true]) {
      const error = await runCli(["migrate", "--sync-placement", "--apply", "--writer-root", activationOwnRoot, "--writer-root", f.extra, ...(jsonMode ? ["--json"] : [])], { cwd: f.root, env })
        .then(() => undefined, caught => caught as Error);
      expect(error?.message).toBe(expected.message);
      expect(error?.message).not.toContain(f.root);
      expect(error?.message).not.toContain(f.project);
      expect(error?.message).not.toContain("NEVER_PUBLIC_ACTIVATION_BODY");
    }
  }
  const composed = [
    Object.assign(new WriterRenewalError("source"), { message: `Writer renewal source refusal ${f.root} ${f.project} PRIVATE_ROW_TEXT` }),
    Object.assign(new PlacementSourceBoundError({ kind: "source-files", observed: 2049, limit: 2048 }), { message: `Source bound ${f.root} ${f.project} PRIVATE_ROW_TEXT` }),
    Error(`Metadata fault ${f.root} ${f.project} PRIVATE_ROW_TEXT`),
  ];
  for (const expected of composed) {
    activation.mockImplementation(async () => { throw expected; });
    for (const jsonMode of [false, true]) {
      const error = await runCli(["migrate", "--sync-placement", "--apply", "--writer-root", activationOwnRoot, "--writer-root", f.extra, ...(jsonMode ? ["--json"] : [])], { cwd: f.root, env: { PATH: "", CLAUDECODE: "1" } })
        .then(() => undefined, caught => caught as Error);
      expect(error?.message).toBe("Memory operation unavailable or refused; no partial result is shown.");
      expect(error?.message).not.toContain("PRIVATE_ROW_TEXT");
    }
  }
});

test("#863 S4: renewal dry-run distinguishes a project-entry bound in JSON and human output", async () => {
  const f = await fixture(), projects = join(f.base, "projects");
  // One project realm is already present; add exactly the limit so the observed count is limit + 1.
  for (let i = 0, added = 0; added < PLACEMENT_PROJECT_ENTRY_LIMIT; i++) {
    const name = `f${i.toString(16).padStart(15, "0")}`, dir = join(projects, name);
    if (existsSync(dir)) continue;
    mkdirSync(dir, { mode: 0o700 }); added++;
  }
  const previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.base;
  cleanup.push(() => { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; });
  const jsonText = await runCli(["migrate", "--sync-placement", "--dry-run", "--json"], { cwd: f.root, env: { PATH: "" } });
  const result = JSON.parse(jsonText) as { recoveryReady?: boolean; sourceBlocker?: { kind?: string; bound?: { kind?: string; observed?: number; limit?: number }; nextStep?: string } };
  expect(result.recoveryReady).toBe(false);
  expect(result.sourceBlocker).toMatchObject({ kind: "bound", bound: { kind: "source-files", observed: PLACEMENT_PROJECT_ENTRY_LIMIT + 1, limit: PLACEMENT_PROJECT_ENTRY_LIMIT } });
  expect(result.sourceBlocker?.nextStep).toContain("amem gc --empty-shards");
  expect(jsonText).not.toContain("outstanding append");

  const human = await runCli(["migrate", "--sync-placement", "--dry-run"], { cwd: f.root, env: { PATH: "" } });
  expect(human).toContain('"kind": "bound"');
  expect(human).toContain(`"observed": ${PLACEMENT_PROJECT_ENTRY_LIMIT + 1}`);
  expect(human).toContain("amem gc --empty-shards");
  expect(human).not.toContain("outstanding append");
});

test("#863 S4: renewal dry-run reports unreadable source separately with a repair step", async () => {
  const f = await fixture();
  writeFileSync(join(f.base, "projects", shardKeyHash(f.project), "project.json"), "{not json\n", { mode: 0o600 });
  const previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.base;
  cleanup.push(() => { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; });
  for (const env of [{ PATH: "" }, { PATH: "", CLAUDECODE: "1" }]) for (const jsonMode of [false, true]) {
    const output = await runCli(["migrate", "--sync-placement", "--dry-run", ...(jsonMode ? ["--json"] : [])], { cwd: f.root, env });
    expect(output).toContain('"kind": "unreadable-source"');
    expect(output).toContain("inspect project descriptors and generation markers");
  }
});

test("#863 S4: renewal dry-run reports a pending intent separately with its recovery step", async () => {
  const f = await fixture();
  floor(f.base);
  const next = install(f.root, "pending writer"), options = f.options("apply");
  options.writerRoots = [activationOwnRoot, f.extra, next];
  options.renewalCheckpoint = phase => { if (phase === "revision-fsync") throw Error("isolated pending renewal"); };
  await expect(activateSyncPlacement(options)).rejects.toThrow();
  const previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.base;
  cleanup.push(() => { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; });
  const jsonText = await runCli(["migrate", "--sync-placement", "--dry-run", "--json"], { cwd: f.root, env: { PATH: "" } });
  const result = JSON.parse(jsonText) as { sourceBlocker?: { kind?: string; nextStep?: string } };
  expect(result.sourceBlocker).toMatchObject({ kind: "pending-intent" });
  expect(result.sourceBlocker?.nextStep).toContain("--abandon first");
  const human = await runCli(["migrate", "--sync-placement", "--dry-run"], { cwd: f.root, env: { PATH: "" } });
  expect(human).toContain('"kind": "pending-intent"');
  expect(human).toContain("--abandon first");
});

test("#863 S4: renewal reports a prune-plan inventory bound separately from pending intent", async () => {
  const f = await fixture(), plans = join(f.base, "projects", shardKeyHash(f.project), "prune-plans");
  mkdirSync(plans, { mode: 0o700 });
  for (let i = 0; i <= SYNC_SCREEN_MAX_ROWS; i++) mkdirSync(join(plans, `d${i.toString(16).padStart(5, "0")}`), { mode: 0o700 });
  const previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.base;
  cleanup.push(() => { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; });
  const result = JSON.parse(await runCli(["migrate", "--sync-placement", "--dry-run", "--json"], { cwd: f.root, env: { PATH: "" } })) as { sourceBlocker?: { kind?: string; nextStep?: string } };
  expect(result.sourceBlocker).toMatchObject({ kind: "prune-plans-bound" });
  expect(result.sourceBlocker?.nextStep).toContain("keep every plan");
  expect(result.sourceBlocker?.nextStep).not.toContain("outstanding append");
  const human = await runCli(["migrate", "--sync-placement", "--dry-run"], { cwd: f.root, env: { PATH: "" } });
  expect(human).toContain('"kind": "prune-plans-bound"');
  expect(human).toContain("keep every plan");
});

test("#863 S4: renewal reports selector-history capacity separately", async () => {
  const f = await fixture(), history = join(f.base, "projects", shardKeyHash(f.project), "prune-plans", "selector-history");
  mkdirSync(history, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 129; i++) writeFileSync(join(history, `${i.toString(16).padStart(64, "0")}.json`), "{}\n", { mode: 0o600 });
  const previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.base;
  cleanup.push(() => { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; });
  const result = JSON.parse(await runCli(["migrate", "--sync-placement", "--dry-run", "--json"], { cwd: f.root, env: { PATH: "" } })) as { sourceBlocker?: { kind?: string; nextStep?: string } };
  expect(result.sourceBlocker).toMatchObject({ kind: "selector-history-bound" });
  expect(result.sourceBlocker?.nextStep).toContain("selector history");
  expect(result.sourceBlocker?.nextStep).not.toContain("project source inventory");
  const human = await runCli(["migrate", "--sync-placement", "--dry-run"], { cwd: f.root, env: { PATH: "" } });
  expect(human).toContain('"kind": "selector-history-bound"');
  expect(human).toContain("selector history");
});

test("#863 S4: renewal reports an unreadable placement journal with a journal-specific next step", async () => {
  const f = await fixture(), journal = resolvePlacementWindow(f.base, f.epoch).dir;
  writeFileSync(join(journal, "records-00000.jsonl"), "not-json\n", { mode: 0o600 });
  const previous = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.base;
  cleanup.push(() => { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; });
  const result = JSON.parse(await runCli(["migrate", "--sync-placement", "--dry-run", "--json"], { cwd: f.root, env: { PATH: "" } })) as { sourceBlocker?: { kind?: string; nextStep?: string } };
  expect(result.sourceBlocker).toMatchObject({ kind: "unreadable-journal" });
  expect(result.sourceBlocker?.nextStep).toContain("placement journal");
  expect(result.sourceBlocker?.nextStep).not.toContain("project descriptors");
  const human = await runCli(["migrate", "--sync-placement", "--dry-run"], { cwd: f.root, env: { PATH: "" } });
  expect(human).toContain('"kind": "unreadable-journal"');
  expect(human).toContain("placement journal");
});


test("#804: suite upgrades keep the sealed writer revision and refuse unproven or below-floor installs", async () => {
  const f = await fixture();
  floor(f.base);
  const home = join(f.root, "suite");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(join(home, "bin"));
  writeFileSync(join(home, "bin", ".asuite-launcher"), "#!/bin/sh\n", { mode: 0o755 });
  const previousMemory = process.env.AMEM_HOME;
  process.env.AMEM_HOME = f.base;
  cleanup.push(() => { if (previousMemory === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previousMemory; });
  const previousHome = process.env.AGENT_SUITE_HOME;
  process.env.AGENT_SUITE_HOME = home;
  cleanup.push(() => { if (previousHome === undefined) delete process.env.AGENT_SUITE_HOME; else process.env.AGENT_SUITE_HOME = previousHome; });
  const suiteWriter = (slot: string, version: string) => {
    const host = join(home, "pkgs", "arev", slot);
    const parent = join(host, "node_modules", "@staix");
    mkdirSync(parent, { recursive: true });
    const root = install(parent, "agent-mem");
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@staix/agent-mem", version }));
    writeFileSync(join(host, ".suite.json"), JSON.stringify({ source: "@staix/agent-review", version: slot,
      tree_sha256: "a".repeat(64), resolved_versions: { "node_modules/@staix/agent-mem": version } }));
    return { root, receipt: join(host, ".suite.json") };
  };
  const first = suiteWriter("1.0.0", "0.22.0");
  const newer = suiteWriter("1.0.1", "0.23.0");
  const older = suiteWriter("1.0.2", "0.21.0");
  const outside = install(f.root, "outside");
  const doctor = async (root: string) => JSON.parse(await runCli(["doctor", "--json"], {
    cwd: f.root, env: { PATH: "" }, processTable: () => `4242 bun ${join(root, "bin/amem.js")} sync`,
  })).sections.writers;
  expect(await doctor(newer.root)).toMatchObject({ status: "ok" });
  expect(await doctor(older.root)).toMatchObject({ status: "attention", liveOutside: [older.root] });
  const before = await activateSyncPlacement({ ...f.options("dry-run"), writerRoots: [] }) as Record<string, unknown>;
  const store = openShardStore({ memoryDir: f.base, project: f.project, deferPromotions: true });
  try {
    const remote = createInspectionRemote(f.root);
    for (const root of [first.root, newer.root]) {
      const context = activePlacementWriterContext(f.base, root);
      expect(context.measurement.roots.map(row => row.root)).not.toContain(root);
      const result = await syncMemory(store, { remote, visibility: async () => "private", placementAttestation: context.attest });
      expect(result.ok, JSON.stringify(result)).toBe(true);
    }
    for (const root of [older.root, outside]) {
      expect(() => activePlacementWriterContext(f.base, root)).toThrow("running CLI");
    }
    const suitePreview = await activateSyncPlacement({ ...f.options("dry-run"), ownRoot: newer.root, writerRoots: [] });
    expect(suitePreview).not.toHaveProperty("applyCommand");
    const stale = activePlacementWriterContext(f.base, newer.root);
    unlinkSync(newer.receipt);
    expect(() => stale.attest()).toThrow("running CLI");
    const after = await activateSyncPlacement({ ...f.options("dry-run"), writerRoots: [] });
    expect(after).toMatchObject({ sequence: before.sequence, revisionHash: before.revisionHash, remainingRevisions: before.remainingRevisions });
  } finally { store.close(); }
});

test("#804: dry-run supplies a quote-safe exact renewal command and spends no revision", async () => {
  const f = await fixture();
  floor(f.base);
  const additional = install(f.root, "next writer's install");
  const preview = await activateSyncPlacement({ ...f.options("dry-run"), ownRoot: additional, writerRoots: [] }) as Record<string, unknown>;
  expect(preview.applyCommand).toContain("AMEM_HOME=");
  expect(preview.applyCommand).toContain("next writer'\\''s install");
  expect(preview).toMatchObject({ sequence: 0, remainingRevisions: 64 });
  const applied = await activateSyncPlacement({ ...f.options("apply"), writerRoots: [activationOwnRoot, f.extra, additional] });
  expect(applied).toMatchObject({ sequence: 1, remainingRevisions: 63 });
});

// Activate first. The six original physical rows remain in the five legacy project logs.
async function splitRenewal(rows: number) {
  const f = await placementActivationFixture(4, 0);
  cleanup.push(f.close);
  await activateSyncPlacement(f.options("apply"));
  floor(f.base);
  const seeds = [...previewSyncPlacementSources(f.base).rows.values()].map(s => s.row).filter(row => row.op === "note");
  expect(seeds).toHaveLength(6);
  const projects = [...new Set(seeds.map(s => s.project))].sort();
  expect(projects).toHaveLength(5);
  const files: string[] = [];
  let remaining = rows - seeds.length;
  for (const [i, project] of projects.entries()) {
    const { id: _id, ...template } = seeds.find(s => s.project === project)!;
    const file = join(f.base, "projects", shardKeyHash(project), "log", template.machine + ".jsonl");
    const count = Math.ceil(remaining / (projects.length - i));
    const lines: string[] = [];
    for (let n = 0; n < count; n++) {
      const row = { ...template, text: "synthetic renewal " + n + " " + "x".repeat(1500) };
      lines.push(canonicalJSON({ ...row, id: entryId(row) }));
    }
    appendFileSync(file, lines.join("\n") + "\n", { mode: 0o600 });
    files.push(file);
    remaining -= count;
  }
  const options = f.options("apply");
  options.writerRoots = [activationOwnRoot, install(f.root, "replacement")];
  return { ...f, files, optionsForApply: options };
}

for (const rows of [20_000, 20_001]) test("#1276 split renewal " + rows, async () => {
  const f = await splitRenewal(rows);
  const sample = (phase: string) => {
    if (!process.env.AMEM_TEST_RENEWAL_RSS) return;
    Bun.gc(true);
    const { heapUsed, arrayBuffers, rss } = process.memoryUsage();
    console.info(JSON.stringify({ rows, phase, heapUsed, arrayBuffers, rss, peakKiB: process.resourceUsage().maxRSS }));
  };
  sample("before");
  f.optionsForApply.authorize = () => { sample("proof retained"); return true; };
  try {
    expect(await activateSyncPlacement(f.optionsForApply)).toMatchObject({ renewed: true, sequence: 1 });
  } finally { sample("after"); }
}, 90_000);

test("#1276 passive preview, precommit resume and frozen commit above the aggregate limit", async () => {
  const f = await splitRenewal(20_001);
  const epoch = readEffectiveSyncPlacementWriters(f.base).epochHash;
  const preview = { ...f.optionsForApply, mode: "dry-run" as const };
  const before = inspectionFilesystemSnapshot(f.base);
  expect(await activateSyncPlacement(preview)).toMatchObject({ recoveryReady: true, applyCommand: expect.any(String) });
  expect(inspectionFilesystemSnapshot(f.base)).toEqual(before);
  expect(() => previewSyncPlacementSources(f.base)).toThrow("rows bound (observed 20001, limit 20000)");
  const preserved = () => ({
    epoch: records(f.base, epoch),
    journal: readPlacementJournal(f.base, epoch).records,
    projection: readPlacementProjection(f.base, epoch),
    machine: readFileSync(join(f.base, "machine.json")),
    head: readFileSync(join(f.base, "profile.json")),
    sources: f.files.map(file => Bun.SHA256.hash(readFileSync(file), "hex")),
  });
  const original = preserved();
  f.optionsForApply.renewalCheckpoint = phase => { if (phase === "revision-fsync") throw Error("before commit"); };
  await expect(activateSyncPlacement(f.optionsForApply)).rejects.toThrow();
  const pending = join(f.base, "user", "prune-plans", "pending-local-" + "b".repeat(16) + ".json");
  mkdirSync(join(f.base, "user", "prune-plans"), { recursive: true, mode: 0o700 });
  writeFileSync(pending, "{}", { mode: 0o600 });
  await expect(activateSyncPlacement(f.options("resume"))).rejects.toMatchObject({ causeClass: "pending" });
  unlinkSync(pending);
  let started = false;
  const resume = f.options("resume");
  resume.renewalCheckpoint = phase => {
    if (phase === "commit-started") { started = true; throw Error("one commit byte"); }
  };
  await expect(activateSyncPlacement(resume)).rejects.toThrow();
  expect(started).toBe(true);
  writeFileSync(pending, "{}", { mode: 0o600 });
  expect(await activateSyncPlacement(f.options("resume"))).toMatchObject({ renewed: true, epochHash: epoch, sequence: 1 });
  expect(existsSync(pending)).toBe(true);
  expect(preserved()).toEqual(original);
}, 120_000);

test("#1276 physical row budget spans both legacy halves and generation before coalescing", async () => {
  const f = await fixture();
  floor(f.base);
  const dir = join(f.base, "projects", shardKeyHash(f.project)), main = join(dir, "legacy-main");
  const row = [...previewSyncPlacementSources(f.base).rows.values()][0]!.row;
  const line = canonicalJSON(row) + "\n";
  mkdirSync(join(main, "log"), { recursive: true, mode: 0o700 });
  writeFileSync(join(main, "machine.json"), readFileSync(join(dir, "machine.json")), { mode: 0o600 });
  writeFileSync(join(main, "log", row.machine + ".jsonl"), line, { mode: 0o600 });
  const log = join(dir, "log", row.machine + ".jsonl");
  writeFileSync(log, "\n" + line.repeat(19_997), { mode: 0o600 });
  expect(await activateSyncPlacement(f.options("dry-run"))).toMatchObject({ recoveryReady: true });
  appendFileSync(log, line);
  const bound = { kind: "rows", observed: 20_001, limit: 20_000 };
  const before = inspectionFilesystemSnapshot(f.base);
  const result = await activateSyncPlacement(f.options("dry-run"));
  expect(result).toMatchObject({ recoveryReady: false, sourceBlocker: { kind: "bound", bound } });
  expect(result).not.toHaveProperty("applyCommand");
  await expect(activateSyncPlacement(f.options("apply"))).rejects.toMatchObject({ bound });
  expect(inspectionFilesystemSnapshot(f.base)).toEqual(before);
}, 60_000);

test("#1276 empty entries and bytes are charged across realms before any write", async () => {
  const f = await fixture();
  floor(f.base);
  const early = join(f.base, "user", "log", "early.jsonl");
  writeFileSync(early, "\n".repeat(8192), { mode: 0o600 });
  const large = join(f.base, "projects", shardKeyHash(f.project), "log", "large.jsonl");
  writeFileSync(large, "", { mode: 0o600 });
  truncateSync(large, 64 * 1024 * 1024 - 4096);
  await expect(activateSyncPlacement(f.options("apply"))).rejects.toMatchObject({ bound: { kind: "bytes", limit: 64 * 1024 * 1024 } });
  unlinkSync(large);
  for (const dir of [join(f.base, "user"), join(f.base, "projects", shardKeyHash(f.project))]) {
    for (let i = 0; i < 10_000; i++) writeFileSync(join(dir, "log", "empty-" + i), "", { mode: 0o600 });
  }
  await expect(activateSyncPlacement(f.options("apply"))).rejects.toMatchObject({
    bound: { kind: "source-files", limit: 20_000, observed: 20_001 },
  });
  expect(existsSync(join(f.base, "sync-placement-writer-renewal.json"))).toBe(false);
  expect(readEffectiveSyncPlacementWriters(f.base).revisionSequence).toBe(0);
}, 60_000);

for (const change of ["append", "replace", "remove", "legacy-main", "inventory", "alias", "pending"] as const)
test("#1276 later project read invalidates earlier evidence on " + change, async () => {
  const f = await fixture();
  floor(f.base);
  const user = join(f.base, "user"), early = join(user, "log", "early.jsonl");
  writeFileSync(early, "\n", { mode: 0o600 });
  const read = SegmentReader.prototype.read;
  let injected = false;
  const spy = spyOn(SegmentReader.prototype, "read").mockImplementation(function(this: SegmentReader, file, ...args) {
    const segment = read.call(this, file, ...args);
    if (!injected && file.startsWith(join(f.base, "projects") + "/")) {
      injected = true;
      switch (change) {
        case "append": appendFileSync(early, "\n"); break;
        case "replace":
          writeFileSync(early + ".new", "\n", { mode: 0o600 });
          renameSync(early + ".new", early);
          break;
        case "remove": unlinkSync(early); break;
        case "legacy-main": mkdirSync(join(user, "legacy-main"), { mode: 0o700 }); break;
        case "inventory": mkdirSync(join(f.base, "projects", "f".repeat(16)), { mode: 0o700 }); break;
        case "alias": appendFileSync(join(f.base, "aliases.jsonl"), "\n", { mode: 0o600 }); break;
        case "pending":
          mkdirSync(join(user, "prune-plans"), { recursive: true, mode: 0o700 });
          writeFileSync(join(user, "prune-plans", "pending-log-new.json"), "{}", { mode: 0o600 });
      }
    }
    return segment;
  });
  try {
    await expect(activateSyncPlacement(f.options("apply"))).rejects.toThrow();
    expect(injected).toBe(true);
    expect(existsSync(join(f.base, "sync-placement-writer-renewal.json"))).toBe(false);
    expect(readEffectiveSyncPlacementWriters(f.base).revisionSequence).toBe(0);
  } finally { spy.mockRestore(); }
}, 60_000);

test("#1276 dry run rechecks completed groups after writer measurement and rejects a forged owner", async () => {
  const f = await fixture();
  floor(f.base);
  const visitor = { prepare() {}, witness() {} };
  expect(() => verifyRenewalSources(f.base, {} as PlacementActivationOwner, visitor)).toThrow();
  const measure = writerContext.previewActivePlacementWriters;
  const spy = spyOn(writerContext, "previewActivePlacementWriters").mockImplementation((...args) => {
    const result = measure(...args);
    appendFileSync(join(f.base, "aliases.jsonl"), "\n", { mode: 0o600 });
    return result;
  });
  try {
    const result = await activateSyncPlacement(f.options("dry-run"));
    expect(spy).toHaveBeenCalled();
    expect(result).toMatchObject({ recoveryReady: false, sourceBlocker: { kind: "unreadable-source" } });
    expect(result).not.toHaveProperty("applyCommand");
  } finally { spy.mockRestore(); }
}, 60_000);

// A valid sealed one-row plan and its prior selector. Only the project has the corresponding witness.
function selectorHistory(f: Awaited<ReturnType<typeof fixture>>, dir: string) {
  const prior = JSON.parse(readFileSync(join(f.base, "profile.json"), "utf8"));
  const machine = JSON.parse(readFileSync(join(f.base, "machine.json"), "utf8")).id;
  const at = "2026-10-01T00:00:00.000Z", id = "a".repeat(32), rowHash = "b".repeat(64);
  const body: Omit<PruneRow, "id"> = {
    schema: "agent-mem.prune/v1", op: "prune", actor: "person", generation: prior.generation, machine,
    at, cutoff: at, placement: "synced", targets: [{ id, rowHash, expiredAt: at, basis: { kind: "note", id, rowHash } }],
  };
  const payload = { ...body, id: pruneId(body) };
  const plan = {
    schema: "agent-mem.prune-plan/v1", generation: prior.generation, project: f.project,
    selectorRevision: hashJSON(prior), policyRevision: "synthetic", rows: [{ placement: "synced", payload }],
    counts: { eligible: 1, selected: 1, local: 0, synced: 1 }, hasMore: false,
  };
  const plans = join(dir, "prune-plans"), seal = hashJSON(plan);
  mkdirSync(join(plans, "selector-history"), { recursive: true, mode: 0o700 });
  const selector = join(plans, "selector-history", seal + ".json");
  writeFileSync(join(plans, seal + ".json"), canonicalJSON({ ...plan, seal }), { mode: 0o600 });
  writeFileSync(selector, canonicalJSON(prior), { mode: 0o600 });
  return { selector, payload };
}

test("#1276 home witnesses can match a later project, realm witnesses cannot cross it", async () => {
  const f = await fixture();
  floor(f.base);
  const { payload } = selectorHistory(f, f.base);
  const dir = join(f.base, "projects", shardKeyHash(f.project));
  expect(await activateSyncPlacement(f.options("dry-run"))).toMatchObject({ sourceBlocker: { kind: "unreadable-prune-plans" } });
  appendFileSync(join(dir, "log", payload.machine + ".jsonl"), canonicalJSON(payload) + "\n", { mode: 0o600 });
  selectorHistory(f, dir);
  expect(await activateSyncPlacement(f.options("dry-run"))).toMatchObject({ recoveryReady: true });
  selectorHistory(f, join(f.base, "user"));
  await expect(activateSyncPlacement(f.options("apply"))).rejects.toMatchObject({ causeClass: "unreadable-prune-plans" });
  writeFileSync(join(dir, "generation.json"), "{}", { mode: 0o600 });
  await expect(activateSyncPlacement(f.options("apply"))).rejects.toMatchObject({ causeClass: "source" });
}, 60_000);

test("#1276 in-place nested history drift after the scan blocks the first intent", async () => {
  const f = await fixture();
  floor(f.base);
  const { selector, payload } = selectorHistory(f, f.base);
  appendFileSync(join(f.base, "projects", shardKeyHash(f.project), "log", payload.machine + ".jsonl"),
    canonicalJSON(payload) + "\n", { mode: 0o600 });
  const apply = f.options("apply");
  let changed = false;
  apply.authorize = () => { appendFileSync(selector, "\n"); changed = true; return true; };
  await expect(activateSyncPlacement(apply)).rejects.toThrow();
  expect(changed).toBe(true);
  expect(existsSync(join(f.base, "sync-placement-writer-renewal.json"))).toBe(false);
}, 60_000);

test("#1276 reader keeps cumulative file and double-read allowances across row resets", async () => {
  const f = await fixture();
  const file = join(f.root, "one.jsonl");
  writeFileSync(file, "1\n", { mode: 0o600 });
  const reader = new SegmentReader(8, { maxRows: 1, maxFiles: 2 });
  for (let i = 0; i < 2; i++) {
    reader.reserveSourceFiles(1);
    expect(reader.read(file).offset).toBe(2);
    reader.resetRealmRows();
  }
  expect(reader.inspectionMetrics()).toEqual({ sourceBytes: 4, rows: 0 });
  expect(reader.metrics().bytesRead).toBe(8);
  expect(() => reader.reserveSourceFiles(1)).toThrow();
  expect(() => reader.read(file)).toThrow();
}, 60_000);
