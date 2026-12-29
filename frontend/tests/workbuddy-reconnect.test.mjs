import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import ts from "../node_modules/typescript/lib/typescript.js";
const source=readFileSync(new URL("../src/features/settings/WorkBuddyAccounts.vue",import.meta.url),"utf8");
const section=(a,b)=>source.slice(source.indexOf(a),source.indexOf(b,source.indexOf(a)));
const logic=section("async function reconcileAttempt(","async function poll(")+section("async function checkPending()","async function stop()");
const tsBuild=ts.transpileModule(logic,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
function fake(phase0, untilOffset, count, response={}){
  const state={checks:0,schedule:0,readiness:[],remembered:[]};
  const phase={value:phase0},nonce={value:"a".repeat(32)},task={value:""},failed={value:false},ready={value:true},message={value:""};
  const end=Date.now()+untilOffset,id=42;
  const seed={state,phase,nonce,task,failed,ready,message,id,end,count,response};
  const fn=Function("fx","let {state,phase,nonce,task,failed,ready,message,id,end,count,response}=fx;"
  +"let until=end,polls=count,MAX_POLL_ATTEMPTS=145,controller=new AbortController();"
  +"const locked={value:false},current=()=>true,begin=()=>1,newStatus=()=>({status:'pending',login_id:nonce.value,expires_in:90,...response});"
  +"const api={reconcile:async()=>{state.checks++;return newStatus()}};"
  +"const schedulePoll=()=>state.schedule++,remember=(...x)=>state.remembered.push(x);"
  +"const holdPending=(v,p,msg)=>{until=Date.now()+v.expires_in*1000;polls=0;phase.value=p;message.value=msg;task.value='';};"
  +"const confirmCommitted=()=>{throw Error('Unexpected commit')},finishCommitted=async()=>{};"
  +"const clearAttempt=()=>{nonce.value='';},ApiError=class extends Error{},fail=()=>{};"+tsBuild
  +"return {checkPending,continueWaiting,get:()=>({until,polls,phase:phase.value,nonce:nonce.value})};");
  return {...fn(seed),state,end};
}
test("manual check continues the same WorkBuddy grant within the same budget",async()=>{
  const f=fake("waiting",30_000,40);
  await f.checkPending();
  assert.equal(f.state.checks,1);
  assert.equal(f.state.schedule,1);
  assert.deepEqual(f.get(),{until:f.end,polls:40,phase:"waiting",nonce:"a".repeat(32)});
});
test("network-paused grant uses read-only check until user explicitly continues",async()=>{
  const f=fake("unconfirmed",30_000,40);
  await f.checkPending();
  assert.equal(f.state.schedule,0);
  await f.continueWaiting();
  assert.equal(f.state.schedule,1);
  assert.equal(f.get().polls,40);
  assert.equal(f.get().until,f.end);
});
test("at deadline, manually checking this grant cannot reset the budget",async()=>{
  const f=fake("waiting",-1,145);
  await f.checkPending();
  assert.equal(f.state.schedule,0);
  assert.equal(f.get().until,f.end);
  assert.equal(f.get().polls,145);
  assert.equal(f.get().phase,"unconfirmed");
});
