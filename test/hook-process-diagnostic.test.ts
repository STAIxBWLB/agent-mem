import { expect, test } from "bun:test";
import { hookProcessDiagnostic } from "../scripts/hook-process-diagnostic.ts";
import type { HookLifecycleReceipt } from "./fakes/hooks-process-observer.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";
import { hookProcessObserver } from "./fakes/hooks-process-observer.ts";
import { readMetrics } from "../src/memory/metrics.ts";
import type { MetricSample } from "../src/memory/metrics.ts";
import { readFileSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";

const row=(phase:HookLifecycleReceipt["phase"],atMs:number,extra:Partial<HookLifecycleReceipt>={}):HookLifecycleReceipt=>({phase,atMs,parentPid:10,childPid:20,kind:"worker",...extra});
function input(lifecycle:HookLifecycleReceipt[]){return{event:"Stop" as const,run:12,logicalRun:32,parentPid:10,expectedOwnedChildren:1,expectation:"fixture-contract" as const,
  workers:[{pid:20,kind:"worker" as const,detached:true,argv:["/private/canary-runtime","private row body"]}],evidence:[],lifecycle};}

test("a late worker exit and the actual failed reap are distinct receipts at the unchanged 10ms window",()=>{
  const diagnostic=hookProcessDiagnostic(input([row("spawn-attempt",100,{childPid:0}),row("spawn",101),row("kill-request",120),row("reap-start",121,{boundMs:10}),
    row("reap-end",132,{reaped:0}),row("output-end",132,{late:1}),row("exit",134)]));
  expect(diagnostic).toMatchObject({event:"Stop",run:12,logicalRun:32,expectedOwnedChildren:1,observedOwnedChildren:1,abandonedChildren:null,
    workerExitedWindow:{boundMs:10,startMs:21,observedBoundMs:10,present:true}});
  expect(diagnostic.children[0]).toMatchObject({pid:20,reaped:false,outputLate:true,exitPromiseMs:34,relativeToWorkerExitedWindowMs:{exitPromise:13,reapEnd:11}});
});
test("reaped exit with late output does not become an abandoned worker",()=>{
  const diagnostic=hookProcessDiagnostic(input([row("spawn-attempt",100,{childPid:0}),row("spawn",101),row("exit",120),row("reap-start",121,{boundMs:10}),row("reap-end",121,{reaped:1}),row("output-end",132,{late:1})]));
  expect(diagnostic.children[0]).toMatchObject({reaped:true,outputLate:true,relativeToWorkerExitedWindowMs:{exitPromise:-1}});
});
test("child-specific RSS and missing output identify the image without inventing a known peak",()=>{
  const diagnostic=hookProcessDiagnostic(input([row("spawn-attempt",100,{childPid:0}),row("spawn",101),row("output-end",130,{late:0,outputAvailable:0}),row("rss-finish",131,{unavailable:2,vmhwm:0,vmpeakBound:0,platformRusage:0,rawFallback:0,kb:0,rawKB:0})]));
  expect(diagnostic.children[0]).toMatchObject({outputAvailable:false,rss:{known:null,counters:{unavailable:2,vmhwm:0}}});
});
test("missing observer or metric receipts remain unknown, never fabricated exit or zero abandonment",()=>{
  const diagnostic=hookProcessDiagnostic(input([]));
  expect(diagnostic).toMatchObject({lifecyclePresent:false,abandonedChildren:null,rssSources:null,workerExitedWindow:{present:false,startMs:null}});
  expect(diagnostic.children[0]).toMatchObject({reaped:null,exitPromiseMs:null,receiptComplete:false});
});
test("a present hook metric's omitted abandoned field means zero under the existing producer contract",()=>{
  expect(hookProcessDiagnostic({...input([]),metric:{kind:"hook",at:"2026-11-06T00:00:00Z"} as MetricSample}).abandonedChildren).toBe(0);
});
test("native receipts share the parent's clock but do not invent a worker window",()=>{
  const diagnostic=hookProcessDiagnostic({...input([row("spawn-attempt",100,{childPid:0,kind:"native"}),row("spawn",101,{kind:"native"}),row("exit",120,{kind:"native"}),row("reap-end",122,{kind:"native",reaped:1})]),
    workers:[{pid:20,kind:"native",detached:true,argv:[]}],event:"SessionStart",expectedOwnedChildren:3});
  expect(diagnostic).toMatchObject({expectedOwnedChildren:3,observedOwnedChildren:1,workerExitedWindow:{present:false}});
  expect(diagnostic.children[0]).toMatchObject({kind:"native",reaped:true,relativeToWorkerExitedWindowMs:{exitPromise:null}});
});
test("a reap receipt identifies its child even when the spawn observer missed it",()=>{
  const diagnostic=hookProcessDiagnostic({...input([row("reap-start",100,{boundMs:10}),row("reap-end",111,{reaped:0})]),workers:[]});
  expect(diagnostic).toMatchObject({observedOwnedChildren:0,lifecycleChildren:1});expect(diagnostic.children[0]).toMatchObject({pid:20,kind:"worker",spawnMs:null,reaped:false,receiptComplete:false});
});
test("failure metadata projects no argv, source body, path or unexpected properties",()=>{
  const value=input([row("spawn-attempt",100,{childPid:0}),row("spawn",101),row("rss-finish",102)]);
  Object.assign(value,{text:"PRIVATE_CANARY",path:"PRIVATE_CANARY"});Object.assign(value.workers[0]!,{text:"PRIVATE_CANARY"});Object.assign(value.lifecycle[0]!,{path:"PRIVATE_CANARY"});
  Object.assign(value.lifecycle[2]!,{source:"PRIVATE_CANARY"});
  expect(JSON.stringify(hookProcessDiagnostic(value))).not.toMatch(/PRIVATE_CANARY|private\/canary|private row body/);
});
test("diagnostic overflow is explicit and bounded rather than silently claiming complete observation",()=>{
  const value=input([row("truncated",100,{childPid:0})]);
  value.workers=Array.from({length:129},(_,i)=>({pid:i+20,kind:"worker",detached:true,argv:[]}));
  const diagnostic=hookProcessDiagnostic(value);expect(diagnostic.truncated).toBe(true);expect(diagnostic.children).toHaveLength(128);expect(diagnostic.observedOwnedChildren).toBe(129);
});
test("the default observer retains the preload template except the timeout receipt markers and worker precheck guard",()=>{
  const before=Bun.spawnSync(["git","show","265f509557b1aca4f08f015724595c94641de47e:test/fakes/hooks-process-observer.ts"],
    {cwd:resolve(import.meta.dir,".."),stdout:"pipe",stderr:"pipe",env:{...process.env,GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_SYSTEM:"/dev/null"}});
  expect(before.exitCode,before.stderr.toString()).toBe(0);
  const original=before.stdout.toString().split("  writeFileSync(preload, `")[1]!.split("`, { mode: 0o600 });")[0]!;
  const current=readFileSync(join(import.meta.dir,"fakes/hooks-process-observer.ts"),"utf8").split("  let rendered = `")[1]!.split("`;\n  if(lifecycleEnabled)")[0]!;
  const oldSleeper=original.split("\n").find(line=>line.includes("const sleeper='sleep 30 &"))!;
  const newSleeper=current.split("\n").find(line=>line.includes("const sleeper='sleep 30 &"))!;
  expect(newSleeper).toContain("$leader"); expect(newSleeper).toContain("$child.before"); expect(newSleeper).toContain("$child.after");
  const markerLines=current.split("\n").filter(line=>line.includes("sleeper.pid+'.before'") || line.includes("sleeper.pid+'.after'"));
  expect(markerLines).toHaveLength(2);
  // #1146 moved the return into a block. Leave that block's evidence and return to the hook.
  const oldGuard=original.split("\n").find(line=>line.includes(",guard='  if (options.policy?.host"))!;
  const oldReplacement=original.split("\n").find(line=>line.includes(".replace(guard,'  const observedRemaining"))!;
  const newGuard=oldGuard.replace("return { context: unavailable, rssKB: 0, rawRssKB: 0, captured: false, valid: false };","{");
  const newReplacement=oldReplacement.replace("return {context:unavailable,rssKB:0,rawRssKB:0,captured:false,valid:false};}","");
  expect(current.split("\n")).toContain(newGuard);
  expect(current.split("\n")).toContain(newReplacement);
  const normalized=current.replace(newSleeper,oldSleeper).replace(newGuard,oldGuard).replace(newReplacement,oldReplacement)
    .split("\n").filter(line=>!markerLines.includes(line)).join("\n");
  expect(normalized).toBe(original);
  const f=hookFixture();try{const observer=hookProcessObserver(f.root);expect(readFileSync(observer.preload,"utf8")).not.toContain("__hookChildLife");}finally{f.close();}
});
test("the real preload records spawn, native and worker exit/reap receipts without changing hook assertions",async()=>{
  const f=hookFixture(),alias=join(f.root,"source-root-alias");symlinkSync(resolve(import.meta.dir,".."),alias);
  const observer=hookProcessObserver(f.root,false,alias,true);
  try{
    await f.seed();const result=f.runFunctional("Stop",{prompt:"numeric observer fixture"},{BUN_OPTIONS:`--preload=${observer.preload}`});
    expect(result.exitCode,result.stderr.toString()).toBe(0);
    const receipts=observer.lifecycle(result.pid),workers=observer.read();
    expect(workers.some(worker=>worker.kind==="worker")).toBe(true);expect(workers.some(worker=>worker.kind==="native")).toBe(true);
    for(const worker of workers){const events=receipts.filter(row=>row.childPid===worker.pid);expect(events.some(row=>row.phase==="spawn")).toBe(true);expect(events.some(row=>row.phase==="exit")).toBe(true);expect(events.some(row=>row.phase==="reap-end")).toBe(true);expect(events.some(row=>row.phase==="rss-finish")).toBe(true);}
    expect(receipts.find(row=>row.phase==="reap-start"&&row.kind==="worker")?.boundMs).toBe(10);
    const diagnostic=hookProcessDiagnostic({event:"Stop",run:1,logicalRun:1,parentPid:result.pid,workers,evidence:observer.evidence(),lifecycle:receipts,
      expectedOwnedChildren:null,expectation:"observed-spawn-attempts",metric:readMetrics(f.base).filter(row=>row.kind==="hook").at(-1)});
    expect(diagnostic.children.every(child=>child.receiptComplete)).toBe(true);
  }finally{f.close();}
});

test("the lifecycle observer distinguishes malformed wire telemetry from forced abandonment invalidation", () => {
  const f=hookFixture();
  try {
    const observer=hookProcessObserver(f.root,false,undefined,true),file=resolve(import.meta.dir,"../src/hook-rss-wire.ts");
    for(const malformed of [false,true]) {
      const code=`import {HookWorkerRss} from ${JSON.stringify(file)};const tracker=new HookWorkerRss(process.pid);tracker.frame([0]);${malformed?"tracker.frame(['bad']);":"tracker.invalidate();"}console.log(JSON.stringify({telemetryValid:globalThis.__hookRssWireValid!==false,sources:tracker.finish(0,'darwin').rssSources}));`;
      const result=Bun.spawnSync([process.execPath,"--preload",observer.preload,"-e",code],{stdout:"pipe",stderr:"pipe",timeout:3000});
      expect(result.exitCode,result.stderr.toString()).toBe(0);
      const parsed=JSON.parse(result.stdout.toString());
      expect(parsed.telemetryValid).toBe(!malformed);expect(parsed.sources.unavailable).toBe(2);
    }
  }finally{f.close();}
});

test("native telemetry validity is the final pipe-drained receipt, not the earlier usage snapshot", () => {
  const diagnostic=hookProcessDiagnostic(input([row("spawn",100,{kind:"native"}),
    row("rss-finish",101,{kind:"native",telemetryValid:1,known:1,source:"platform-rusage"}),
    row("reap-end",102,{kind:"native",reaped:1,telemetryValid:0})]));
  expect(diagnostic.children[0]!.rss!.telemetryValid).toBe(0);
});
