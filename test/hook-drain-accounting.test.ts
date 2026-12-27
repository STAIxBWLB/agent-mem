import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { budgetFailureAdvisory } from "../scripts/hook-timing-check.ts";
import { hookFixture } from "./fakes/hooks-fixture.ts";
import { CaptureStore } from "../src/memory/capture.ts";
import { hookCaptureScope, stageHookCapture } from "../src/hook-spool.ts";
import { normalizeCaptureFields } from "../src/memory/capture-input.ts";
import { accountWorkload, inspectWorkloadAccounting, readWorkloadDatabase, workloadInvocation } from "../scripts/hook-drain-accounting.ts";

const row=(id:number)=>({agent:"claude",event:"PostToolUse",excerpt:`src/public.ts\nbudget public result ${id}`,tool:"Read",paths:["src/public.ts"]});
async function fixture(total:number,dbIds:number[],hookIds:number[],captureIds:number[]) {
  const f=hookFixture();await f.seed();const store=new CaptureStore({memoryDir:f.base,project:f.project,busyTimeoutMs:0});const captureDir=store.dir;
  for(const id of dbIds)if(!hookIds.includes(id)&&!captureIds.includes(id))store.append({...row(id),project:f.project});
  const previous=process.env.HOME;let scope:string|undefined;
  const committed=new Set<number>();
  try {process.env.HOME=f.env.HOME;scope=hookCaptureScope(f.cwd,f.base);
    for(const id of hookIds){
      const pending=await stageHookCapture("PostToolUse",{tool_name:"Read",tool_input:{file_path:"src/public.ts"},tool_response:`budget public result ${id}`},{cwd:f.cwd,base:f.base});
      if(dbIds.includes(id)&&!committed.has(id)){
        committed.add(id);
        const raw=readFileSync(join(f.base,"hook-spool",pending!.name)),capture=JSON.parse(raw.toString()).capture;
        store.append({...capture,project:f.project},{receipt:createHash("sha256").update(raw).digest("hex")});
      }
    }
  }finally{if(previous===undefined)delete process.env.HOME;else process.env.HOME=previous;}
  const holder=new Database(join(captureDir,"capture.db"));
  try{holder.run("BEGIN IMMEDIATE");for(const id of captureIds)expect(store.append({...row(id),project:f.project})).toEqual({spooled:true});}
  finally{holder.run("ROLLBACK");holder.close();}
  store.close();const database=readWorkloadDatabase(captureDir);expect(scope).toBeDefined();
  const options={expected:total,workload:new Map(Array.from({length:total},(_,i)=>[i+1,row(i+1)])),baselineRows:1,database,base:f.base,captureDir,cwd:f.cwd,project:f.project,scope:scope!,countedRetirements:0};
  return {f,options,inspect:()=>inspectWorkloadAccounting(options),spool:join(captureDir,"spool"),hooks:join(f.base,"hook-spool")};
}

test("per-id union accounts retirement-pending overlap but rejects real duplicates, loss and retirements",()=>{
  expect(accountWorkload(3,[1],[2],[3],0).accountingComplete).toBe(true);
  for(const proof of [accountWorkload(3,[1],[2],[],0),accountWorkload(3,[1,1],[2],[3],0),accountWorkload(3,[1],[1,2],[1,3],0),
    accountWorkload(3,[1],[2],[2,3],0),accountWorkload(3,[1],[2],[3],1),accountWorkload(3,[1],[2],[4],0)])expect(proof.accountingComplete).toBe(false);
  expect(accountWorkload(3,[1],[1,2],[3],0)).toMatchObject({accountingComplete:true,accountedInvocations:3,acknowledgedPendingRows:1});
  expect(workloadInvocation({event:"PostToolUse",excerpt:"src/public.ts\nbudget public result 1\n"})).toBe(0);
});

test("55 accepted invocations are proved across actual DB, hook and multi-row capture publications without replay",async()=>{
  const state=await fixture(55,Array.from({length:40},(_,i)=>i+1),Array.from({length:11},(_,i)=>i+41),[52,53,54,55]);
  try {
    const names=readdirSync(state.spool).filter(name=>name.startsWith("spool-"));const bytes=names.map(name=>readFileSync(join(state.spool,name)));
    for(const name of names)rmSync(join(state.spool,name));const file=join(state.spool,"spool-abcd.jsonl.draining-abcd");writeFileSync(file,Buffer.concat(bytes),{mode:0o600});
    const db=join(state.options.captureDir,"capture.db"),before=readFileSync(db),stamp=statSync(db).mtimeMs,pending=readFileSync(file);
    expect(state.inspect()).toMatchObject({accountingComplete:true,databaseRows:40,hookPendingRows:11,capturePendingRows:4,duplicateItems:0,unaccountedItems:0});
    expect(readFileSync(db)).toEqual(before);expect(statSync(db).mtimeMs).toBe(stamp);expect(readFileSync(file)).toEqual(pending);
  }finally{state.f.close();}
});

test("acknowledged capture prefixes are not pending, but their suffix must be parseable and on a line boundary",async()=>{
  const state=await fixture(2,[1],[],[2]);
  try {
    const original=readdirSync(state.spool).find(name=>name.startsWith("spool-"))!,tail=readFileSync(join(state.spool,original));rmSync(join(state.spool,original));
    const prior=state.options.database.find(value=>workloadInvocation(value)===1)!;
    const prefix=Buffer.from(JSON.stringify({...normalizeCaptureFields({...row(1),at:prior.at}),project:state.f.project,nonce:"a".repeat(24)})+"\n");
    const file=join(state.spool,`spool-abcd.jsonl.offset-${prefix.length}.draining-abcd`);writeFileSync(file,Buffer.concat([prefix,tail]),{mode:0o600});
    expect(state.inspect()).toMatchObject({accountingComplete:true,databaseRows:1,capturePendingRows:1});
    const database=state.options.database;state.options.database=database.filter(row=>workloadInvocation(row)!==1);
    expect(state.inspect()).toMatchObject({accountingComplete:false,missingInvocations:[1]});state.options.database=database;
    renameSync(file,join(state.spool,"spool-abcd.jsonl.offset-1"));expect(()=>state.inspect()).toThrow("pending workload evidence");
  }finally{state.f.close();}
});

test("unreadable, unsafe, unknown, wrong-bound or duplicate pending input never becomes positive evidence",async()=>{
  for(const mutate of [
    (s:Awaited<ReturnType<typeof fixture>>)=>writeFileSync(join(s.spool,"spool-bad.jsonl"),"{",{mode:0o600}),
    (s:Awaited<ReturnType<typeof fixture>>)=>writeFileSync(join(s.spool,"spool-bad.jsonl"),"",{mode:0o600}),
    (s:Awaited<ReturnType<typeof fixture>>)=>{const name=readdirSync(s.spool).find(name=>name.startsWith("spool-"))!;symlinkSync(join(s.spool,name),join(s.spool,"spool-bad.jsonl"));},
    (s:Awaited<ReturnType<typeof fixture>>)=>{const name=readdirSync(s.spool).find(name=>name.startsWith("spool-"))!;chmodSync(join(s.spool,name),0o644);},
    (s:Awaited<ReturnType<typeof fixture>>)=>{const name=readdirSync(s.spool).find(name=>name.startsWith("spool-"))!;truncateSync(join(s.spool,name),256*1024+1);},
    (s:Awaited<ReturnType<typeof fixture>>)=>{const name=readdirSync(s.spool).find(name=>name.startsWith("spool-"))!;renameSync(join(s.spool,name),join(s.spool,"spool-abcd.jsonl.offset-0-skip"));},
    (s:Awaited<ReturnType<typeof fixture>>)=>{const name=readdirSync(s.hooks).find(name=>name.startsWith("hook-"))!;const file=join(s.hooks,name),value=JSON.parse(readFileSync(file,"utf8"));value.schema="unknown";writeFileSync(file,JSON.stringify(value));},
    (s:Awaited<ReturnType<typeof fixture>>)=>{s.options.scope="0".repeat(64);},
    (s:Awaited<ReturnType<typeof fixture>>)=>{s.options.workload.set(2,{...row(2),agent:"jcode"});},
  ]) {const state=await fixture(2,[],[1],[2]);try{mutate(state);expect(()=>state.inspect()).toThrow("pending workload evidence");}finally{state.f.close();}}
  const ack=await fixture(2,[1],[1],[2]);try{expect(ack.inspect()).toMatchObject({accountingComplete:true,acknowledgedPendingRows:1,duplicateItems:0});}finally{ack.f.close();}
});


test("capture pending accepts complete EOF JSON but rejects a torn multi-row tail and hardlinks",async()=>{
  const state=await fixture(1,[],[],[1]);
  try {
    const name=readdirSync(state.spool).find(name=>name.startsWith("spool-"))!,file=join(state.spool,name),data=readFileSync(file);
    writeFileSync(file,data.subarray(0,data.length-1));expect(state.inspect().accountingComplete).toBe(true);
    writeFileSync(file,Buffer.concat([data,Buffer.from("{\n")]));expect(()=>state.inspect()).toThrow("pending workload evidence");
    writeFileSync(file,data);linkSync(file,join(state.spool,"spool-abcd.jsonl"));expect(()=>state.inspect()).toThrow("pending workload evidence");
  }finally{state.f.close();}
});
test("an incomplete directory inventory is never a positive proof",async()=>{
  const state=await fixture(1,[1],[],[]);
  try {
    for(let index=0;index<513;index++)writeFileSync(join(state.spool,`spool-${index.toString(16)}.jsonl`),"{}",{mode:0o600});
    expect(()=>state.inspect()).toThrow("pending workload evidence");
  }finally{state.f.close();}
});


test("already-acknowledged baseline prefix is outside the pending workload window",async()=>{
  const state=await fixture(1,[],[],[1]);
  try {
    const name=readdirSync(state.spool).find(name=>name.startsWith("spool-"))!,tail=readFileSync(join(state.spool,name));rmSync(join(state.spool,name));
    const seed=state.options.database[0]!;
    const prefix=Buffer.from(JSON.stringify({...normalizeCaptureFields({at:seed.at,agent:seed.agent,event:seed.event,excerpt:seed.excerpt,paths:seed.paths}),project:state.f.project,nonce:"a".repeat(24)})+"\n");
    writeFileSync(join(state.spool,`spool-abcd.jsonl.offset-${prefix.length}`),Buffer.concat([prefix,tail]),{mode:0o600});
    expect(state.inspect()).toMatchObject({accountingComplete:true,databaseRows:0,capturePendingRows:1});
  }finally{state.f.close();}
});


test("DB commit with the same hook receipt still pending is one accounted capture, including its draining alias",async()=>{
  const state=await fixture(1,[1],[1],[]);
  try {
    expect(state.inspect()).toMatchObject({accountingComplete:true,databaseRows:1,hookPendingRows:1,acknowledgedPendingRows:1});
    const name=readdirSync(state.hooks).find(name=>name.startsWith("hook-"))!,raw=readFileSync(join(state.hooks,name));
    writeFileSync(join(state.hooks,name+".draining-"+"a".repeat(24)),raw,{mode:0o600});
    expect(state.inspect()).toMatchObject({accountingComplete:true,hookPendingRows:1,acknowledgedPendingRows:1,pendingAliases:1});
    const claimed=join(state.hooks,name+".draining-"+"a".repeat(24)),changed=JSON.parse(raw.toString());changed.capture.status="different";
    writeFileSync(claimed,JSON.stringify(changed));expect(state.inspect().accountingComplete).toBe(false);writeFileSync(claimed,raw);
    state.options.database[1]!.spoolId=null;expect(state.inspect().accountingComplete).toBe(false);
  }finally{state.f.close();}
});
test("one receipt across repeated hook, segment and SQLite copies earns one workload credit", async () => {
  const state = await fixture(1, [], [1], []);
  const { hooks, spool, options, f } = state;
  try {
    const name = readdirSync(hooks).find(file => file.startsWith("hook-"))!;
    const active = join(hooks, name), raw = readFileSync(active);
    const reserve = join(hooks, ".capacity", name), suffix = ".draining-" + "a".repeat(24);
    mkdirSync(join(hooks, ".capacity"), { recursive: true, mode: 0o700 });
    rmSync(active);
    // Snapshot the same native capture before and after replay. Exercise the
    // actual serialized bytes because even a whitespace change alters spool_id.
    const writer = new CaptureStore({ memoryDir: f.base, project: f.project, busyTimeoutMs: 0 });
    const holder = new Database(join(options.captureDir, "capture.db"));
    let line: Buffer;
    try {
      holder.run("BEGIN IMMEDIATE");
      const receipt = createHash("sha256").update(raw).digest("hex");
      expect(writer.append({ ...JSON.parse(raw.toString()).capture, project: f.project }, { receipt })).toEqual({ spooled: true });
      holder.run("ROLLBACK");
      line = readFileSync(join(spool, readdirSync(spool).find(file => file.startsWith("spool-"))!));
      writer.drain();
    } finally { holder.close(); writer.close(); }
    const before = options.database, after = readWorkloadDatabase(options.captureDir);
    expect(after).toHaveLength(2);
    const segment = join(spool, "spool-a.jsonl"), offset = `${segment}.offset-${line.length}`;
    const retry = join(spool, "spool-b.jsonl");
    for (const [location, files] of [
      [undefined, []], ["active", [active]], ["reserve", [reserve]], ["claimed", [active + suffix]],
      ["claimed", [reserve + suffix]], ["claimed", [active, reserve, active + suffix]],
    ] as const) {
      for (const file of files) writeFileSync(file, raw, { mode: 0o600 });
      for (const segments of [[], [segment], [segment + suffix], [offset], [offset + suffix], [offset + suffix, retry]]) {
        for (const file of segments) writeFileSync(file, file.startsWith(offset) ? Buffer.concat([line, line]) : line, { mode: 0o600 });
        for (const database of [before, after]) {
          const saved = database === after, durable = segments.length > 0, copies = files.length + segments.length;
          const proof = inspectWorkloadAccounting({ ...options, database });
          expect(proof).toMatchObject({
            accountingComplete: saved || copies > 0, accountedInvocations: Number(saved || copies > 0),
            databaseRows: Number(saved), duplicateItems: 0, pendingAliases: Math.max(0, copies - 1),
            acknowledgedPendingRows: Number(saved && copies > 0),
            hookPendingRows: Number(!!location && !durable), capturePendingRows: Number(durable),
          });
          expect(proof.pendingRecords).toHaveLength(Number(copies > 0));
          expect(proof.pendingRecords[0]?.location).toBe(durable ? "capture" : location);
          expect(proof.pendingRecords[0]?.handoffFrom).toBe(durable ? location : undefined);
          expect(budgetFailureAdvisory("contended-drain", { ...proof, drainPass: 4, telemetryValid: true, survivors: 0 },
            { CI: "true", GITHUB_ACTIONS: "true", RUNNER_OS: "Linux" })).toBe(!saved && copies > 0);
        }
        for (const file of segments) rmSync(file);
      }
      for (const file of files) rmSync(file);
    }
    // Matching pending publications cannot excuse a duplicate DB row or a
    // change to either half of the database identity.
    writeFileSync(active, raw, { mode: 0o600 });
    for (const file of [segment, retry]) writeFileSync(file, line, { mode: 0o600 });
    const saved = after[1]!;
    for (const database of [[...after, saved], [...before, { ...saved, status: "different" }], [...before, { ...saved, spoolId: null }]]) {
      const proof = inspectWorkloadAccounting({ ...options, database });
      expect(proof.accountingComplete).toBeFalse();
      expect(proof.duplicateItems).toBeGreaterThan(0);
    }
  } finally { f.close(); }
});

test("capture-spool receipt uses its exact raw line hash when a committed row awaits retirement",async()=>{
  const state=await fixture(1,[],[],[1]);
  try {
    const name=readdirSync(state.spool).find(name=>name.startsWith("spool-"))!,raw=readFileSync(join(state.spool,name));
    const writer=new CaptureStore({memoryDir:state.f.base,project:state.f.project});try{writer.drain();}finally{writer.close();}
    writeFileSync(join(state.spool,name),raw,{mode:0o600});state.options.database=readWorkloadDatabase(state.options.captureDir);
    expect(state.inspect()).toMatchObject({accountingComplete:true,acknowledgedPendingRows:1,capturePendingRows:1});
    const parsed=JSON.parse(raw.toString());writeFileSync(join(state.spool,name),JSON.stringify(parsed,null,0)+" \n");
    expect(state.inspect().accountingComplete).toBe(false); // Same fields, different raw receipt cannot ACK the DB row.
  }finally{state.f.close();}
});
test("two DB rows, distinct pending captures, and mismatched identities stay hard",async()=>{
  for(const build of [()=>fixture(1,[1,1],[],[]),()=>fixture(1,[],[1,1],[]),()=>fixture(1,[1],[1,1],[])]){
    const state=await build();try{expect(state.inspect().accountingComplete).toBe(false);expect(state.inspect().duplicateItems).toBeGreaterThan(0);}finally{state.f.close();}
  }
  const state=await fixture(1,[1],[1],[]);try{state.options.database[1]!.status="different";expect(state.inspect().accountingComplete).toBe(false);}finally{state.f.close();}
});
