/** V69 source-only cases. All readers and writes below are fakes. */
import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {transformSync}=require("esbuild");
const raw=readFileSync(new URL("../src/core/memoryManual.ts",import.meta.url),"utf8");
const {code}=transformSync(raw,{loader:"ts",format:"esm",target:"es2022"});
const {createManualMemoryLedger,createManualMemoryScope,makeManualMemoryIntent,memoryManualAck,prepareManualMemory,verifyManualMemory}=
  await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));
const original={id:23,session_id:19,turn_id:31,project_id:null,scope:"session",text:"old",
  kind:"fact",candidate:true,generated_at:"2026-11-20T08:00:00Z",expires_at:"2026-12-20T08:00:00Z",superseded_by:null};
const ctl=new AbortController(), active=()=>true;
const edit=makeManualMemoryIntent(original,{kind:"edit",text:"   <new>  "});
const probe=(sets,origins=[])=>
  ({calls:[],write(){throw Error("readback must not write");},
    async list(pin,signal,current){
      assert.ok(signal===ctl.signal&&current());
      this.calls.push(["list",pin]);
      const reply=sets.shift();
      if(reply instanceof Error)throw reply;
      return reply;
    },
    async session(id,signal,current){
      assert.ok(signal===ctl.signal&&current());this.calls.push(["session",id]);return origins.shift();
    },
  });

test("edit uses exact same origin and body, confirms even a hidden old candidate, never sends body in pin",async()=>{
  assert.ok(memoryManualAck({ok:true}));
  assert.ok(!memoryManualAck({ok:1}));
  const newRow={...original,text:"<new>",candidate:false};
  const io=probe([[original],[newRow]]);
  const plan=await prepareManualMemory(edit,io,ctl.signal,active);
  assert.ok(await verifyManualMemory(plan,io,ctl.signal,active));
  assert.deepEqual(io.calls,[["list",{scope:"session",sessionId:19,projectId:undefined}],
    ["list",{scope:"session",sessionId:19,projectId:undefined}]]);
  for(const partial of [[], [newRow,newRow], [{...newRow,candidate:true}],[{...newRow,kind:"decision"}],
      [{...newRow,session_id:20}],[{...newRow,turn_id:null}],[{...newRow,project_id:88}],
      [{...newRow,scope:"project"}],[{...newRow,generated_at:null}],[{...newRow,expires_at:null}],
      [{...newRow,text:"old"}],new Array(501)]){
    assert.equal(await verifyManualMemory(plan,probe([partial]),ctl.signal,active),false);
  }
  await assert.rejects(()=>verifyManualMemory(plan,probe([new Error("503")]),ctl.signal,active));
});

test("project upper scope comes from before/after exact session lookup; no current UI or old row project guess",async()=>{
  const request=makeManualMemoryIntent(original,{kind:"move",scope:"project"});
  const after={...original,scope:"project",project_id:7,expires_at:null,candidate:false};
  const io=probe([[original],[after]],[{id:19,project_id:7},{id:19,project_id:7}]);
  const plan=await prepareManualMemory(request,io,ctl.signal,active);
  assert.equal(plan.project,7);
  assert.ok(await verifyManualMemory(plan,io,ctl.signal,active));
  assert.deepEqual(io.calls,[["list",{scope:"session",sessionId:19,projectId:undefined}],["session",19],
    ["list",{scope:"project",sessionId:19,projectId:7}],["session",19]]);
  assert.equal(await verifyManualMemory(plan,probe([[after]],[{id:19,project_id:8}]),ctl.signal,active),false);
  assert.equal(await verifyManualMemory(plan,probe([[{...after,project_id:8}]],[]),ctl.signal,active),false);
  for(const owner of [{id:20,project_id:7},{id:19,project_id:null},{id:19,project_id:0},{id:19}]){
    assert.equal(await prepareManualMemory(request,probe([[original]],[owner]),ctl.signal,active),undefined);
  }
});

test("null source keeps existing edit/global but cannot masquerade as a live target session",async()=>{
  const noOrigin={...original,scope:"project",project_id:7,session_id:null,turn_id:null,expires_at:null};
  assert.ok(makeManualMemoryIntent(noOrigin,{kind:"edit",text:"new"}));
  assert.equal(makeManualMemoryIntent(noOrigin,{kind:"move",scope:"session"}),undefined);
  assert.equal(makeManualMemoryIntent({...original,session_id:null},{kind:"move",scope:"project"}),undefined);
  const after={...noOrigin,scope:"global",project_id:null,candidate:false};
  const io=probe([[noOrigin],[after]]);
  const plan=await prepareManualMemory(makeManualMemoryIntent(noOrigin,{kind:"move",scope:"global"}),io,ctl.signal,active);
  assert.ok(await verifyManualMemory(plan,io,ctl.signal,active));
  assert.deepEqual(io.calls,[["list",{scope:"project",sessionId:undefined,projectId:7}],
    ["list",{scope:"global",sessionId:undefined,projectId:undefined}]]);
  assert.equal(await verifyManualMemory(plan,probe([[{...after,project_id:7}]]),ctl.signal,active),false);
  const legacy={...original,scope:null};
  const legacyIO=probe([[legacy]]);
  assert.ok(await prepareManualMemory(makeManualMemoryIntent(legacy,{kind:"edit",text:"new"}),legacyIO,ctl.signal,active));
  assert.equal(legacyIO.calls[0][1].scope,undefined);
});

test("session target clears project, retains the original existing source, and needs a real expiry",async()=>{
  const from={...original,scope:"project",project_id:7,expires_at:null};
  const after={...original,candidate:false};
  const io=probe([[from],[after]],[{id:19,project_id:null},{id:19,project_id:null}]);
  const plan=await prepareManualMemory(makeManualMemoryIntent(from,{kind:"move",scope:"session"}),io,ctl.signal,active);
  assert.ok(await verifyManualMemory(plan,io,ctl.signal,active));
  assert.equal(await verifyManualMemory(plan,probe([[{...after,project_id:7}]]),ctl.signal,active),false);
  assert.equal(await verifyManualMemory(plan,probe([[{...after,expires_at:"invalid"}]]),ctl.signal,active),false);
  assert.equal(await verifyManualMemory(plan,probe([[after]],[{id:20,project_id:null}]),ctl.signal,active),false);
});

test("an applied search is optional evidence; changing matches only falls back without q, never to body q",async()=>{
  const inSearch=makeManualMemoryIntent(original,{kind:"edit",text:"user's replacement body"},"applied query");
  const after={...original,text:"user's replacement body",candidate:false};
  const io=probe([[original],[],[after]]);
  const plan=await prepareManualMemory(inSearch,io,ctl.signal,active);
  assert.ok(await verifyManualMemory(plan,io,ctl.signal,active));
  assert.deepEqual(io.calls.map(([kind,pin])=>[kind,pin.q]),[
    ["list","applied query"],["list","applied query"],["list",undefined],
  ]);
  const contradiction=probe([[{...after,session_id:100}],[after]]);
  assert.equal(await verifyManualMemory(plan,contradiction,ctl.signal,active),false);
  assert.equal(contradiction.calls.length,1);
  const missing=probe([new Array(500).fill({id:1}),[]]);
  assert.equal(await verifyManualMemory(plan,missing,ctl.signal,active),false);
  assert.equal(missing.calls.length,2);
  assert.equal(makeManualMemoryIntent(original,{kind:"edit",text:"new"}).hint,undefined);
});

test("same settings workspace A→B→A cannot restore an open intent, even before component remount",async()=>{
  let allowed=true;const scope=createManualMemoryScope(()=>allowed);
  const first=scope.capture();
  assert.ok(first());
  allowed=false;scope.invalidate();
  assert.equal(scope.capture(),undefined);
  allowed=true;scope.invalidate();
  assert.ok(!first());
  assert.ok(scope.capture()());
  const io=probe([[original]]);
  assert.equal(await prepareManualMemory(edit,io,ctl.signal,first),undefined);
  assert.deepEqual(io.calls,[]);
});

test("only one in-flight write per ID across mounts; exact settle frees only the appropriate marker",()=>{
  const ledger=createManualMemoryLedger();
  const oldest=ledger.reserve(23);
  assert.ok(oldest&&ledger.owns(oldest));
  assert.equal(ledger.reserve(23),undefined);
  const other=ledger.reserve(24);
  assert.ok(other&&ledger.owns(other));
  ledger.release(oldest);
  const newest=ledger.reserve(23);
  assert.ok(newest&&ledger.owns(newest));
  ledger.release(oldest);
  assert.ok(ledger.owns(newest)&&ledger.owns(other));
  for(let id=25;id<=30;id++)assert.ok(ledger.reserve(id));
  assert.equal(ledger.reserve(31),undefined);
  assert.equal(ledger.reserve(0),undefined);
  assert.ok(ledger.full());
  ledger.release(other);
  assert.ok(ledger.reserve(31));
});

test("readback and source checks discarded on stale completion; no follow-up or write occurs",async()=>{
  let owned=true,finish;
  const io={list:()=>new Promise(resolve=>{finish=resolve;}),session:()=>assert.fail("stale source"),
    write:()=>assert.fail("replay")};
  const staged=prepareManualMemory(edit,io,ctl.signal,()=>owned);
  owned=false;finish([original]);
  assert.equal(await staged,undefined);
  const intent=await prepareManualMemory(edit,probe([[original]]),ctl.signal,active);
  owned=true;
  const checked=verifyManualMemory(intent,io,ctl.signal,()=>owned);
  owned=false;finish([{...original,text:"<new>",candidate:false}]);
  assert.equal(await checked,false);
});
