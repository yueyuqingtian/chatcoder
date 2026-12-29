import {loadPureTS} from "./load-pure-ts.mjs";
import assert from "node:assert/strict";
import {test} from "node:test";
const {positiveWireId,projectSessionActivity:step,subsessionRunningOf}=await loadPureTS("native-stream/sessionActivity.ts");
const {canForkActive,checkForkReceipt,newForkId}=await loadPureTS("native-stream/forkSession.ts");

const frame=(turn_id,extra={})=>({session_id:2,turn_id,...extra});
test("late events for a previous turn and background exits cannot unlock current chat",()=>{
  const live=step(undefined,"turn.started",frame(21),17).activity;
  assert.equal(live.phase,"running");
  assert.equal(step(live,"session.completed",frame(20),18,true),undefined);
  assert.equal(step(live,"turn.updated",frame(20,{status:"cancelled"}),19,true),undefined);
  assert.equal(step(live,"bg.process.exited",frame(21,{kind:"symbol-index"}),20,true),undefined);
  assert.equal(step(live,"turn.updated",frame(21,{status:"completed",thread_id:8}),21,true),undefined);
  assert.deepEqual(step(live,"session.completed",frame(21),22,true),{verify:true});
});
test("a plan can resume after a waiting status and its session completion is not a terminal turn",()=>{
  const first=step(undefined,"turn.started",frame(21),17).activity;
  const waiting=step(first,"turn.updated",frame(21,{status:"awaiting_confirmation"}),18);
  assert.equal(waiting.running,false);
  assert.equal(waiting.activity.phase,"waiting");
  assert.equal(step(waiting.activity,"session.completed",frame(21),19),undefined);
  const later=step(waiting.activity,"turn.updated",frame(21,{status:"running"}),20);
  assert.equal(later.running,true);
  assert.equal(step(later.activity,"turn.updated",frame(21,{status:"awaiting_confirmation"}),18),undefined);
});
test("cancel alias does not turn a stopped task into resumable; real interrupted resume is allowed",()=>{
  const first=step(undefined,"turn.started",frame(21),17).activity;
  const cancelled=step(first,"turn.updated",frame(21,{status:"cancelled"}),18).activity;
  assert.equal(step(cancelled,"turn.interrupted",frame(21),19),undefined);
  assert.equal(step(cancelled,"turn.started",frame(21),20),undefined);
  const broken=step(first,"turn.updated",frame(21,{status:"interrupted"}),18).activity;
  assert.equal(step(broken,"turn.started",frame(21),19).running,true);
});
test("old snapshot activity without a turn identity is reconciled with actual status read",()=>{
  assert.deepEqual(step(undefined,"turn.updated",frame(21,{status:"cancelled"}),30,true),{
    activity:{turnId:21,phase:"ended",status:"cancelled",seq:30},running:false,verify:true,
  });
  assert.equal(step(undefined,"turn.updated",frame(21,{turn:{id:21,session_id:99,status:"running"}}),30),undefined);
  assert.equal(step(undefined,"turn.started",{session_id:2},30),undefined);
  for(const n of [true,[],{},0,-1,"00","12 ","1e2","9007199254740992"])assert.equal(positiveWireId(n),null);
  assert.equal(positiveWireId("21"),21);
});
const row={id:31,project_id:3,status:"active",model_id:9,side_parent_id:null,worktree_path:null};
const child={...row,id:50,fork_parent_id:31,fork_info:{version:1,source_session_id:31,copied_turns:0,
  excluded_incomplete:false,source_turn_id:null}};
test("fork of an active main task accepts only a genuinely owned new idle branch",()=>{
  assert.equal(canForkActive(row,3),true);
  for(const x of [{has_running:true},{workflow_running:true},{status:"archived"},{side_parent_id:7},
    {side_kind:"sub"},{project_id:99},{worktree_path:"synthetic"}])assert.equal(canForkActive({...row,...x},3),false);
  assert.equal(checkForkReceipt(row,child,new Set([31,32])),true);
  assert.equal(checkForkReceipt(row,child,new Set([50])),false);
  for(const x of [{id:31},{project_id:99},{model_id:99},{has_running:true},{workflow_running:true},
    {fork_parent_id:6},{status:"archived"},{fork_info:{...child.fork_info,source_session_id:88}},{fork_info:null}])
    assert.equal(checkForkReceipt(row,{...child,...x},new Set()),false);
});
test("a new explicit operation uses an opaque id, reusable only by that operation",()=>{
  const ids=Array.from({length:30},newForkId);
  assert.equal(new Set(ids).size,30);
  assert(ids.every(id=>/^[0-9a-f]{32}$/.test(id)));
});

test("child session rows leave the running state on terminal events like the legacy sidebar",()=>{
  const p=(extra={})=>({session_id:9,turn_id:31,subagent_pending:0,node_key:null,...extra});
  assert.equal(subsessionRunningOf("turn.started",p()),true);
  assert.equal(subsessionRunningOf("turn.updated",p({status:"running"})),true);
  for(const status of ["completed","failed","interrupted","cancelled","awaiting_confirmation"])
    assert.equal(subsessionRunningOf("turn.updated",p({status})),false);
  assert.equal(subsessionRunningOf("turn.completed",p()),false);
  assert.equal(subsessionRunningOf("turn.failed",p()),false);
  assert.equal(subsessionRunningOf("session.completed",p({subagent_pending:2})),true);
  assert.equal(subsessionRunningOf("session.completed",p()),false);
  assert.equal(subsessionRunningOf("message.created",p()),null);
  assert.equal(subsessionRunningOf("subagent.wakeup",p()),true);
  assert.equal(subsessionRunningOf("session.updated",p()),null);
});

test("W08/W09 windows and terminal render unavailable/restricted states cleanly without pre-spawn gaps",async()=>{
  const {readFileSync:read}=await import("node:fs");
  const term=read(new URL("../src/features/inspector/TerminalPanel.vue",import.meta.url),"utf8");
  const surface=read(new URL("../src/features/inspector/TerminalSurface.vue",import.meta.url),"utf8");
  const maw=read(new URL("../src/features/windows/MicroAppWindow.vue",import.meta.url),"utf8");
  const pet=read(new URL("../src/native/pet.ts",import.meta.url),"utf8");
  const spawnAt=term.indexOf("pty.spawn(");
  assert(spawnAt>0);
  assert(term.indexOf("pty.onData(")>=0&&term.indexOf("pty.onData(")<spawnAt);
  assert(term.indexOf("pty.onExit(")>=0&&term.indexOf("pty.onExit(")<spawnAt);
  assert.match(term,/终端不可用\|尚未验证\|不属于当前工作台\|权限/);
  assert.match(surface,/v-else-if="denied"/);
  assert.match(maw,/addEventListener\("did-fail-load",onFailLoad\)/);
  assert.match(maw,/addEventListener\("render-process-gone",onGone\)/);
  assert.match(maw,/v-if="src&&!loadError&&canFull"\s+class="maw-tools"/);
  assert.match(maw,/未接入宿主窗口自动恢复/);
  assert.match(pet,/RestrictedPet[\s\S]*?data-native-pet-unavailable/);
  const micro=read(new URL("../src/native-inspector/micro.ts",import.meta.url),"utf8");
  const usePet=read(new URL("../src/native/usePet.ts",import.meta.url),"utf8");
  assert.match(micro,/未接入宿主自动恢复/);
  assert.match(usePet,/后端连接尚未就绪/);
});

