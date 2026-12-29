import test from "node:test";
import assert from "node:assert/strict";
import {loadPureTS} from "./load-pure-ts.mjs";
const {historyTemplateWrites,workbookHistoryTemplateWrites,historyTemplateMode,guardedTemplateCandidate,guardedTemplateReceipt,displayedWorkflowGraph}=
  await loadPureTS("core/workflowTemplateReadback.ts");
const scope={projectId:2,sessionId:7,runId:12};
const graph={title:"原计划",flows:[{key:"draft",title:"草稿",nodes:[]},
  {title:"集成验收",nodes:[{key:"verify",kind:"review",acceptance:["核对"],commands:[]}]}]};
const fresh={run:{id:12,session_id:7,kind:"program",status:"done",graph}};
const template={key:"template-42",name:"核对模板",description:"",source:"user",enabled:true,
  plan:{after:{commands:[],acceptance:["核对"]},flows:graph.flows.slice(0,1),title:graph.title}};
function fixture(){
  const ledger=historyTemplateWrites(), calls={source:0,reads:0,writes:0};
  let view=true, next=fresh, catalog=[], written=template;
  const o={current:()=>view,ownsSource:r=>r.status==="done",
    source:async()=>{calls.source++;return next;},
    catalog:async()=>{calls.reads++;if(catalog instanceof Error)throw catalog;return catalog;},
    write:async()=>{calls.writes++;if(written instanceof Error)throw written;return {sent:true,template:written};}};
  return {ledger,calls,o,stale:()=>view=false,source:v=>next=v,rows:v=>catalog=v,reply:v=>written=v,
    save:()=>ledger.save(scope,template.name,"",o),read:()=>ledger.recheck(scope,o)};
}

test("source ticket is exact and transient; a failed native handshake is not ordinary mode",()=>{
  const proof={version:1,program_id:12,session_id:7,project_id:2,token:"a".repeat(64)};
  assert.equal(historyTemplateMode(undefined,false),"ordinary");
  assert.equal(historyTemplateMode(undefined,true),"unavailable");
  assert.equal(historyTemplateMode({isolated:true,checkModels:false},true),"unavailable");
  assert.equal(historyTemplateMode({isolated:true,checkModels:true},true),"guarded");
  assert.equal(historyTemplateMode({isolated:true,checkModels:true},false),"unavailable");
  assert.equal(guardedTemplateCandidate(fresh,scope),null);
  for(const failed of [{...proof,token:"A".repeat(64)},{...proof,token:"0".repeat(64)},
    {...proof,session_id:99},{...proof,extra:"not allowed"},{...proof,version:2}]){
    assert.equal(guardedTemplateCandidate({...fresh,template_source_guard:failed},scope),null);
  }
  const current=guardedTemplateCandidate({...fresh,template_source_guard:proof},scope);
  assert.deepEqual(current.snapshot,fresh);
  assert.deepEqual(current.guard,proof);
  assert.deepEqual(guardedTemplateReceipt({...template,saved_source_guard:proof},current.guard),template);
  assert.equal(guardedTemplateReceipt(template,current.guard),null);
  assert.equal(guardedTemplateReceipt({...template,saved_source_guard:{...proof,project_id:9}},current.guard),null);
});

test("guarded save uses a fresh ticket, original source/catelogues for independent readback, and never falls back",async()=>{
  const missing=fixture();
  missing.o.prepare=async()=>null;
  const failed=await missing.save();
  assert.equal(failed.kind,"not-submitted");
  assert.match(failed.message,/有效的源核验票/);
  assert.equal(missing.calls.writes,0);
  assert.equal(missing.ledger.status(scope),null);
  const f=fixture();
  let guardedPosts=0;
  f.o.prepare=async()=>{
    assert.equal(f.calls.reads,1);
    assert.equal(f.calls.source,0);
    return {snapshot:fresh,write:async()=>{
      guardedPosts++;
      f.rows([template]);return {sent:true,template};
    }};
  };
  assert.equal((await f.save()).kind,"verified");
  assert.deepEqual(f.calls,{source:1,reads:2,writes:0});
  assert.equal(guardedPosts,1);
  const mismatched=fixture();
  mismatched.o.prepare=async()=>({snapshot:fresh,write:async()=>{
    // The store must pass null for any missing or mismatched echo.
    mismatched.rows([template]);
    return {sent:true,template:null};
  }});
  assert.deepEqual(await mismatched.save(),{kind:"pending",name:template.name,canVerify:false,busy:false});
  await mismatched.read();
  assert.deepEqual(mismatched.calls,{source:0,reads:1,writes:0});
});

test("a changed raw graph with the same run stamps cannot qualify for a guarded write",async()=>{
  // These graphs normalize to the same stored template. The raw Review node
  // changed, so the graph originally shown to the user is a distinct source.
  const changed={...graph,flows:[graph.flows[0],{
    ...graph.flows[1],nodes:[{...graph.flows[1].nodes[0],title:"unseen change"}],
  }]};
  const shown=displayedWorkflowGraph(graph);
  assert.notEqual(displayedWorkflowGraph(changed),shown);
  assert.equal(displayedWorkflowGraph({flows:graph.flows,title:graph.title}),shown);
  assert.equal(displayedWorkflowGraph({untitled:"鸢".repeat(350_000)}),null);
  const sameMetadata={run:{...fresh.run,graph:changed}};
  const preread=fixture();
  let guardedPosts=0;
  preread.o.ownsSource=row=>row.status==="done"&&displayedWorkflowGraph(row.graph)===shown;
  preread.o.prepare=async()=>({snapshot:sameMetadata,write:async()=>{
    guardedPosts++;return {sent:true,template};
  }});
  assert.equal((await preread.save()).kind,"not-submitted");
  assert.equal(guardedPosts,0);
  assert.equal(preread.calls.writes,0);
  const refresh=fixture();
  let visible=fresh.run;
  refresh.o.current=()=>displayedWorkflowGraph(visible.graph)===shown;
  refresh.o.prepare=async()=>{
    visible=sameMetadata.run;
    return {snapshot:fresh,write:async()=>{guardedPosts++;return {sent:true,template};}};
  };
  assert.equal((await refresh.save()).kind,"not-submitted");
  assert.equal(guardedPosts,0);
  assert.equal(refresh.calls.writes,0);
});

test("exact fresh key and structurally matching plan are required in a separate catalog GET",async()=>{
  const f=fixture();
  f.o.write=async()=>{f.calls.writes++;f.rows([template]);return {sent:true,template};};
  assert.deepEqual(await f.save(),{kind:"verified",name:template.name});
  assert.deepEqual(f.calls,{source:2,reads:2,writes:1});
  assert.equal(f.ledger.status({...scope,projectId:999}),null);
  const old=fixture();
  old.rows([template]); // Prior key is never evidence of a new save.
  assert.deepEqual(await old.save(),{kind:"pending",name:template.name,canVerify:false,busy:false});
  await old.read();
  assert.equal(old.calls.writes,1);
});

test("confirmed write + GET failure becomes pending, and explicit readback never sends another POST",async()=>{
  const f=fixture();
  f.o.write=async()=>{f.calls.writes++;f.rows(new Error("read failed"));return {sent:true,template};};
  assert.deepEqual(await f.save(),{kind:"pending",name:template.name,canVerify:true,busy:false});
  await f.save();
  assert.equal(f.calls.writes,1);
  f.rows([{...template,key:"same-content-other-key"}]);
  assert.equal((await f.read()).kind,"pending");
  f.rows([template,template]);
  assert.equal((await f.read()).kind,"pending");
  f.rows([{...template,plan:{...template.plan,title:"incorrect"}}]);
  assert.equal((await f.read()).kind,"pending");
  f.rows([template]);
  assert.equal((await f.read()).kind,"verified");
  assert.equal(f.calls.writes,1);
});

test("unable to read source before writing, and stale scope, cannot produce success",async()=>{
  const f=fixture();
  f.source({run:{...fresh.run,session_id:99}});
  assert.equal((await f.save()).kind,"not-submitted");
  assert.equal(f.calls.writes,0);
  assert.equal(f.ledger.status(scope),null);
  f.source(fresh);
  f.o.write=async()=>{f.calls.writes++;f.stale();f.rows([template]);return {sent:true,template};};
  assert.equal((await f.save()).kind,"pending");
  assert.deepEqual(f.calls,{source:2,reads:2,writes:1});
  assert.equal((await f.read()).kind,"pending");
  assert.equal(f.calls.writes,1);
});

test("explicit local pre-send veto does not leave an ambiguous POST receipt",async()=>{
  const f=fixture();
  f.o.write=async()=>({sent:false});
  assert.equal((await f.save()).kind,"not-submitted");
  assert.equal(f.ledger.status(scope),null);
  f.o.write=async()=>{f.calls.writes++;f.rows([template]);return {sent:true,template};};
  assert.equal((await f.save()).kind,"verified");
  assert.equal(f.calls.writes,1);
});

test("transport loss or malformed receipt has no trusted key and cannot replay",async()=>{
  for(const reply of [new Error("unknown delivery"),null,{...template,source:"preset"},{...template,plan:{}}]){
    const f=fixture();
    f.reply(reply);
    const pending=await f.save();
    assert.deepEqual(pending,{kind:"pending",name:template.name,canVerify:false,busy:false});
    await f.read();
    await f.save();
    assert.deepEqual(f.calls,{source:1,reads:1,writes:1});
  }
});

test("a re-opened panel can observe its own late trusted key but no other scope",async()=>{
  const f=fixture();
  const start=Promise.withResolvers(), reply=Promise.withResolvers(), seen=[];
  f.o.write=async()=>{f.calls.writes++;start.resolve();return reply.promise;};
  const pending=f.save();
  await start.promise;
  f.stale(); // old view closed
  const stopOther=f.ledger.subscribe({...scope,projectId:3},()=>seen.push("other"));
  const stopOwn=f.ledger.subscribe(scope,()=>seen.push(f.ledger.status(scope)));
  assert.deepEqual(f.ledger.status(scope),{kind:"pending",name:template.name,canVerify:false,busy:true});
  reply.resolve({sent:true,template});
  const result=await pending;
  assert.deepEqual(result,{kind:"pending",name:template.name,canVerify:true,busy:false});
  assert.deepEqual(seen,[result]);
  stopOwn();stopOther();
  assert.equal(f.calls.writes,1);
});

test("busy and uncertain cases remain scoped and bounded; mounted workbenches do not share state",async()=>{
  const f=fixture(),ledger=historyTemplateWrites(1),other={...scope,runId:13};
  const first=ledger.save(scope,template.name,"",f.o);
  assert.equal((await ledger.save(scope,template.name,"",f.o)).kind,"pending");
  assert.equal((await first).kind,"pending");
  assert.equal((await ledger.save(other,template.name,"",f.o)).kind,"not-submitted");
  assert.equal(f.calls.writes,1);
  const owner={};
  assert.equal(workbookHistoryTemplateWrites(owner),workbookHistoryTemplateWrites(owner));
  assert.notEqual(workbookHistoryTemplateWrites(owner),workbookHistoryTemplateWrites({}));
});
