/** Source-only cases for V77's copied, read-only thread projection. */
import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
const raw=readFileSync(new URL("../src/features/inspector/inheritedSubagentHistory.ts",import.meta.url),"utf8");
const {code}=require("esbuild").transformSync(raw,{loader:"ts",format:"esm",target:"es2022"});
const {inheritedOwner,inheritedAgents,inheritedPage,inheritedPagePath,inheritedRosterReady}
  =await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));

const born="2026-12-21 09:10:11";
const scope={projectId:3,sessionId:40};
const project={id:3,archived:false,path:"D:/synthetic",created_at:born,parent_project_id:null};
const child={id:40,project_id:3,created_at:born,status:"active",side_kind:null,side_parent_id:null,worktree_path:null,
  fork_parent_id:12,fork_info:{version:1,source_session_id:12,source_created_at:born,created_at:born}};
const source=()=>inheritedOwner(scope,[project],[child]); // Parent may be archived or no longer registered.
const record={agent_id:-3,name:"Historical helper",inherited:true,turn_status:"completed",status:"done",
  turn_id:null,task_id:null,task_title:null,workflow:null,created_at:null,message_count:9};
const agent=()=>inheritedAgents([record])[0];
const message=(id,patch={},content={})=>({id,session_id:40,thread_id:-3,msg_type:"text",sender_type:"agent",
  content:{fork_history:true,text:"saved "+id,...content},...patch});
const page=(items,patch={})=>({items,context:[message(99,{session_id:80},{text:"context not owned"})],
  before_id:items[0]?.id??null,after_id:items.at(-1)?.id??null,has_before:false,has_after:false,revision:1,...patch});

test("returns an exact registered branch with both births, not a parent lookup or sid-only identity",()=>{
  assert.equal(source().session,40);
  assert.equal(inheritedOwner(scope,[{...project,created_at:"2026-12-21 09:10:11.123456"}],
    [{...child,created_at:"2026-12-21T09:10:11.123456+00:00"}]).session,40);
  for(const bad of ["None","2026-12","2026-02-29 00:00:00","2026-12-21T09:10:11+99:00"]){
    assert.equal(inheritedOwner(scope,[project],[{...child,created_at:bad}]),undefined);
  }
  assert.notEqual(inheritedOwner(scope,[{...project,path:"D:/changed"}],[child]).stamp,source().stamp);
  assert.notEqual(inheritedOwner(scope,[project],[{...child,created_at:"2026-12-22 09:10:11"}]).stamp,source().stamp);
  assert.notEqual(inheritedOwner(scope,[{...project,created_at:"2026-12-23 09:10:11"}],[child]).stamp,source().stamp);
  assert.equal(inheritedOwner(scope,[project,{...project}],[child]),undefined);
  assert.equal(inheritedOwner(scope,[project],[child,{...child}]),undefined);
  assert.equal(inheritedOwner(scope,[project],[{...child,project_id:9}]),undefined);
  assert.equal(inheritedOwner(scope,[project],[{...child,fork_parent_id:40}]),undefined);
  assert.equal(inheritedOwner(scope,[project],[{...child,side_kind:"side"}]),undefined);
  assert.equal(inheritedOwner(scope,[project],[{...child,fork_info:{...child.fork_info,source_session_id:90}}]),undefined);
});

test("an exact roster proof may certify empty; a hidden/replaced scope cannot inherit it",()=>{
  const own=source();
  assert.equal(inheritedRosterReady(own,undefined),false);
  assert.equal(inheritedRosterReady(own,own.stamp),true);
  assert.equal(inheritedRosterReady(undefined,own.stamp),false);
  assert.equal(inheritedRosterReady(inheritedOwner(scope,[project],[{...child,created_at:"2026-12-22 09:10:11"}]),own.stamp),false);
});

test("only unique confirmed negative terminal history with no control metadata is eligible",()=>{
  assert.equal(inheritedAgents([{...record,agent_id:4,inherited:false},record])[0].thread,-3);
  for(const replacement of [{inherited:false},{agent_id:"-3"},{agent_id:0},{workflow:{}},{task_id:4},
    {turn_status:"running"},{status:"running"},{message_count:0.5},{turn_id:-2}]){
    assert.equal(inheritedAgents([{...record,...replacement}]),null);
  }
  assert.equal(inheritedAgents([record,{...record,name:"same negative key"}]),null);
  assert.deepEqual(inheritedAgents([{...record,message_count:0}]),[]);
});

test("reads exact archived body alone; tool-only pages still keep proven pagination",()=>{
  const own=source(), member=agent();
  assert.equal(inheritedPagePath(own,member,19),"/turns/sessions/40/messages/page?thread_id=-3&limit=40&before_id=19");
  assert.equal(inheritedPagePath(own,{...member,thread:3},null),undefined);
  assert.equal(inheritedPagePath(own,member,-1),undefined);
  const response=page([message(21,{},{text:"literal [link](https://invalid.example)"}),
    message(22,{},{thinking:true}),message(23,{},{private:true}),message(24,{sender_type:"system"}),
    message(25,{msg_type:"tool_result"},{output:"do not show"}),message(26,{},{text:"a".repeat(4200)})],{has_before:true});
  const result=inheritedPage(response,own,member,null);
  assert.deepEqual(result.rows.map(row=>row.id),[21,26]);
  assert.equal(result.rows[0].text,"literal [link](https://invalid.example)");
  assert.equal(result.rows[1].text.length,4000);
  assert.equal(result.clipped,true);
  assert.equal(result.before,21);
  const older=inheritedPage(page([message(18,{msg_type:"tool_result"})],{has_before:true,has_after:true}),own,member,21,1);
  assert.deepEqual(older.rows,[]);
  assert.equal(older.before,18);
});

test("wrong child, negative thread, marker, cursor, order or revision cannot establish a page",()=>{
  const own=source(), member=agent();
  for(const response of [
    page([message(10,{session_id:41})]),page([message(10,{thread_id:-4})]),
    page([message(10,{thread_id:null})]),page([message(10,{},{fork_history:false})]),
    page([message(10),message(10)]),page([message(10),message(9)]),
    page([message(10)],{before_id:9}),page([message(10)],{after_id:11}),
    page([message(10)],{revision:2}),page([message(10)],{has_after:true})
  ]) assert.equal(inheritedPage(response,own,member,null,1),null);
  assert.equal(inheritedPage(page([message(19)],{has_after:true}),own,member,19,1),null);
  assert.equal(inheritedPage(page([],{}),own,member,null),null);
});

test("WS disconnect emits same-session sync.local_disconnect without touching normal subagents",async()=>{
  const {readFileSync:read}=await import("node:fs");
  const conv=read(new URL("../src/native/conversation.ts",import.meta.url),"utf8");
  const panel=read(new URL("../src/features/inspector/SubagentPanel.vue",import.meta.url),"utf8");
  assert.match(conv,/ws\.connect\(sid,\{onDisconnect:\(\)=>\{\s*if\(!current\(\)\)return;[\s\S]*?notify\("sync\.local_disconnect",\{session_id:sid\}\)/);
  assert.match(panel,/event==="sync\.local_disconnect"&&payload\.session_id===sid\)\)retireHistorical\(\)/);
});
