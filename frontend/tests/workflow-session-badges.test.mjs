import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { loadPureTS } from "./load-pure-ts.mjs";

const {workflowSessionBadges}=await loadPureTS("native/workflowSessionBadges.ts");
const {positiveWireId}=await loadPureTS("native-stream/sessionActivity.ts");
const stamp="2026-02-01T08:00:00Z";
const row=(id,project,extra={})=>({id,project_id:project,created_at:stamp,title:"original "+id,status:"active",
  side_parent_id:null,side_kind:null,has_running:false,workflow_state:"running",workflow_running:true,...extra});
const frame=(run_seq,extra={})=>({session_id:30,run_id:81,run_seq,status:"paused",node_key:null,...extra});
const paused=(id,project,extra={})=>row(id,project,{workflow_state:"paused",workflow_running:false,...extra});
const done=(id,project,extra={})=>row(id,project,{workflow_state:null,workflow_running:false,...extra});
async function until(where, cond) {
  for(let n=0;n<160;n++){if(cond())return;await delay(5);}
  assert.fail(where);
}
function env(t){
  let rows=[row(30,1,{has_running:true}),row(29,1),row(41,2)],rev=0;
  const pending=[], commits=[], start=()=>++rev;
  const badge=workflowSessionBadges({delayMs:7,parseId:positiveWireId,rawRow:r=>r,readRows:()=>rows,
    replaceRows:r=>{rows=r;commits.push(r);},list:(project,signal)=>new Promise((resolve,reject)=>pending.push({project,signal,resolve,reject}))});
  t.after(()=>badge.dispose());
  return {badge, pending, commits, get:()=>rows, start, swap:r=>{rows=r;}, read:r=>{badge.resetRoster();rows=r;}};
}
test("one project read coalesces precise repeat and only patches affected workflow fields",async t=>{
  const w=env(t),neighbor=w.get()[1],separate=w.get()[2];
  for(let i=0;i<12;i++)w.badge.invalidate(30,frame(22));
  await until("read expected",()=>w.pending.length===1);
  assert.equal(w.pending[0].project,1);
  w.pending[0].resolve([paused(30,1,{title:"fresh must not replace",has_running:false}),done(29,1),done(41,2)]);
  await until("workflow patch expected",()=>w.commits.length===1);
  assert.equal(w.get()[0].title,"original 30");assert.equal(w.get()[0].has_running,true);
  assert.equal(w.get()[0].workflow_state,"paused");assert.equal(w.get()[0].workflow_running,false);
  assert.equal(w.get()[1],neighbor);assert.equal(w.get()[2],separate);
  w.badge.invalidate(30,frame(21));w.badge.invalidate(30,frame(22));await delay(30);
  assert.equal(w.pending.length,1);
});
test("newer same-row done skips stale pause and merges another same-project row in one follow-up",async t=>{
  const w=env(t);w.badge.invalidate(30,frame(22));
  await until("first scope GET",()=>w.pending.length===1);
  w.badge.invalidate(30,frame(23,{status:"done"}));
  w.badge.invalidate(29,frame(14,{session_id:29,run_id:82,status:"done"}));
  w.pending[0].resolve([paused(30,1)]);
  await until("one follow-up GET",()=>w.pending.length===2);
  assert.equal(w.commits.length,0);
  w.pending[1].resolve([done(30,1),done(29,1)]);
  await until("done projection",()=>w.commits.length===1);
  assert.equal(w.get()[0].workflow_state,null);assert.equal(w.get()[1].workflow_state,null);
  assert.equal(w.get()[0].has_running,true);
});
test("different projects serialize and late old entity/reused numeric id cannot update new row",async t=>{
  const w=env(t);w.badge.invalidate(30,frame(12));
  await until("first project GET",()=>w.pending.length===1);
  w.badge.invalidate(41,frame(21,{session_id:41,run_id:71}));
  const newRow=row(30,1,{created_at:"2026-02-01T08:02:00Z",title:"new same number"});
  w.swap([newRow,w.get()[1],w.get()[2]]);
  w.pending[0].resolve([paused(30,1)]);
  await until("different project read",()=>w.pending.length===2);
  assert.equal(w.pending[1].project,2);assert.equal(w.get()[0],newRow);assert.equal(w.commits.length,0);
  w.pending[1].resolve([paused(41,2)]);
  await until("different project updated",()=>w.get()[2].workflow_state==="paused");
  assert.equal(w.get()[0],newRow);
  // A formally new entity may start its own run sequence; do not inherit run dedup from its predecessor.
  w.badge.invalidate(30,frame(12));
  await until("new entity read",()=>w.pending.length===3);
  w.pending[2].resolve([paused(30,1,{created_at:newRow.created_at})]);
  await until("new entity updated",()=>w.get()[0].workflow_state==="paused");
});
test("entire roster load invalidates the prior read even when an older load reuses the same row object",async t=>{
  const w=env(t),oldMain=w.start();w.badge.invalidate(30,frame(18));
  await until("scoped read",()=>w.pending.length===1);
  const same=w.get()[0];w.read([same,...w.get().slice(1)],oldMain);
  assert.equal(w.pending[0].signal.aborted,true);
  w.pending[0].resolve([paused(30,1)]);
  await delay(25);
  assert.equal(w.get()[0],same);assert.equal(w.commits.length,0);
  w.badge.invalidate(30,frame(19,{status:"done"}));
  await until("new scoped read",()=>w.pending.length===2);
  w.pending[1].resolve([done(30,1)]);
  await until("new roster result",()=>w.get()[0].workflow_state===null);
  w.read([done(30,1),...w.get().slice(1)],w.start());
  for(const seq of [18,19,14])w.badge.invalidate(30,frame(seq,{status:"paused"}));
  await delay(28);assert.equal(w.pending.length,2);assert.equal(w.get()[0].workflow_state,null);
});
test("raw record replacement with identical session/project/created_at causes no stale commit",async t=>{
  const w=env(t);w.badge.invalidate(30,frame(11));
  await until("scoped read",()=>w.pending.length===1);
  const replacement=done(30,1,{title:"same number and same date new raw object"});
  w.swap([replacement,...w.get().slice(1)]);
  w.pending[0].resolve([paused(30,1)]);
  await delay(27);assert.equal(w.get()[0],replacement);assert.equal(w.commits.length,0);
  w.badge.invalidate(30,frame(12,{status:"running"}));
  await until("fresh after replacement",()=>w.pending.length===2);
  w.pending[1].resolve([row(30,1)]);
  await until("fresh status on new object",()=>w.get()[0].workflow_state==="running");
  assert.equal(w.get()[0].title,replacement.title);
});
test("a known ordinary display patch preserves the row version and retains its separate live turn",async t=>{
  const w=env(t);w.badge.invalidate(30,frame(11));
  await until("scoped read",()=>w.pending.length===1);
  const ordinary=w.badge.keepRowVersion(w.get()[0],{...w.get()[0],has_running:true,title:"kept ordinary live turn"});
  w.swap([ordinary,...w.get().slice(1)]);
  w.pending[0].resolve([paused(30,1,{has_running:false,title:"read cannot replace title"})]);
  await until("two workflow fields only",()=>w.get()[0].workflow_state==="paused");
  assert.equal(w.get()[0].has_running,true);assert.equal(w.get()[0].title,ordinary.title);
});
test("invalid targets and duplicate or malformed list rows never drive new badge state",async t=>{
  const w=env(t);
  for(const f of [frame(6,{project_id:2}),frame(7,{is_subagent:true}),frame(8,{thread_id:7}),
    frame(9,{node_key:"inner"}),frame(10,{run_seq:0}),frame(11,{status:"not-workflow"})])w.badge.invalidate(30,f);
  w.badge.invalidate(99,frame(12));await delay(32);assert.equal(w.pending.length,0);
  for(let i=0;i<5;i++){
    for(const p of [{session_id:30,run_id:81,status:"paused",node_key:null},{session_id:30,run_seq:1,status:"paused",node_key:null},
      {session_id:30,run_id:null,run_seq:null,status:"paused",node_key:null},{session_id:30,status:"paused",node_key:null},
      {session_id:30,run_id:81,run_seq:1,status:"paused"}])w.badge.invalidate(30,p);
    await delay(9);
  }
  assert.equal(w.pending.length,0);
  w.badge.invalidate(30,frame(18,{status:"succeeded"}));
  await until("legacy sequenced completion reads",()=>w.pending.length===1);
  w.pending[0].resolve([paused(30,1),done(30,1)]);await delay(20);
  assert.equal(w.commits.length,0);
  w.badge.invalidate(30,frame(20));
  await until("another valid read",()=>w.pending.length===2);
  w.pending[1].resolve([paused(30,2),paused(29,1,{workflow_running:undefined})]);
  await delay(20);assert.equal(w.commits.length,0);
});
test("disposal aborts the only request, and prior delayed data never updates the UI",async t=>{
  const w=env(t);w.badge.invalidate(30,frame(8));
  await until("in flight",()=>w.pending.length===1);
  w.badge.invalidate(41,frame(9,{session_id:41,run_id:57}));
  w.badge.dispose();assert(w.pending[0].signal.aborted);
  w.pending[0].resolve([paused(30,1)]);await delay(36);
  assert.equal(w.pending.length,1);assert.equal(w.commits.length,0);
});

test("scoped confirmation rejects an older full roster and rechecks a fresh launch without leaking previous badges",async t=>{
  const w=env(t),first=w.badge.beginRosterRead(),old=w.get()[0];
  w.badge.invalidate(30,frame(31,{status:"done"}));
  await until("scoped request",()=>w.pending.length===1);
  w.pending[0].resolve([done(30,1)]);
  await until("confirmed done",()=>w.get()[0].workflow_state===null);
  assert.equal(w.badge.rosterReadState(first),"stale");
  const fresh=w.badge.beginRosterRead();
  assert.equal(w.badge.rosterReadState(fresh),"current");
  // 新整表自己决定状态；同 ID 同时间戳也不继承上一个实体的 done。
  const changed=row(30,1,{title:"new entity"}),neighbor=row(29,1,{title:"new title"});
  assert.notEqual(changed,old);w.read([changed,neighbor,w.get()[2]]);
  assert.equal(w.badge.rosterReadState(fresh),"superseded");
  assert.equal(w.get()[0],changed);assert.equal(w.get()[1],neighbor);
});

test("same-value confirmation fences older full state, but replacing a raw row removes the old overlay",async t=>{
  const w=env(t),first=w.badge.beginRosterRead(),row0=w.get()[0];
  w.badge.invalidate(30,frame(36,{status:"running"}));
  await until("scoped request",()=>w.pending.length===1);
  w.pending[0].resolve([row(30,1)]);
  await until("same value confirms",()=>w.badge.rosterReadState(first)==="stale");
  assert.equal(w.commits.length,0);assert.equal(w.get()[0],row0);
  const localLabel=w.badge.keepRowVersion(row0,{...row0,title:"valid local display clone"});
  w.swap([localLabel,...w.get().slice(1)]);
  assert.equal(w.badge.rosterReadState(first),"stale");
  w.swap([{...row0},...w.get().slice(1)]);
  assert.equal(w.badge.rosterReadState(first),"current");
});

test("navigation reset invalidates both full and scoped reads; new valid frame does not inherit stale projection",async t=>{
  const w=env(t),before=w.badge.beginRosterRead();
  w.badge.invalidate(30,frame(51));
  await until("old scope started",()=>w.pending.length===1);
  w.badge.resetRoster();
  assert.equal(w.badge.rosterReadState(before),"superseded");
  assert.equal(w.pending[0].signal.aborted,true);
  const current=w.badge.beginRosterRead();
  w.pending[0].resolve([paused(30,1)]);
  await delay(30);
  assert.equal(w.badge.rosterReadState(current),"current");
  assert.equal(w.get()[0].workflow_state,"running");
  assert.equal(w.commits.length,0);
  w.badge.invalidate(30,frame(52,{status:"done"}));
  await until("current scope",()=>w.pending.length===2);
  w.pending[1].resolve([done(30,1)]);
  await until("new confirmation",()=>w.badge.rosterReadState(current)==="stale");
});
