import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {build}=require("esbuild");
const {outputFiles}=await build({
  stdin:{contents:'export * from "./workflow"; export * from "../../../frontend/src/core/workflowDrafts";export {api,ApiError} from "../api/client";export {chat} from "./chat"',
    resolveDir:fileURLToPath(new URL("../../client/src/store/",import.meta.url))},
  bundle:true,format:"esm",write:false,platform:"node",target:"es2022",
  plugins:[{name:"offline-workflow",setup(b){
    b.onResolve({filter:/^\.\/chat$/},()=>({path:"chat",namespace:"forbidden"}));
    b.onLoad({filter:/.*/,namespace:"forbidden"},()=>({contents:'export const chat={};export const useChatStore={getState:()=>chat}'}));
    b.onResolve({filter:/^\.\.\/api\/client$/},()=>({path:"transport",namespace:"fake"}));
    b.onLoad({filter:/.*/,namespace:"fake"},()=>({contents:"export const api={};export class ApiError extends Error{}"}));
  }}]
});
const {api,chat,ApiError,useWorkflowStore:store,draftIssue,acceptsDraft,acceptsSavedTemplate}=
  await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));

const snapshot={run:{id:7,session_id:15,kind:"program",status:"planned"},flows:[
  {run:{id:8,session_id:15,parent_run_id:7},nodes:[{id:9,key:"prepare",status:"pending"}]}
]};
const saved={source:"user",key:"record",name:"资料",description:"说明",plan:{flows:[]}};
test("与服务端字符计数一致，不把代理对当作两字；不接受跨会话或另一模板的回执",()=>{
  assert.equal(draftIssue(" 🐧".trim().repeat(80),"样".repeat(300)),"");
  assert.match(draftIssue(" ",""),/名称/);
  assert.match(draftIssue("名".repeat(81),""),/80/);
  assert.match(draftIssue("名","样".repeat(301)),/300/);
  assert.ok(acceptsDraft(snapshot,15));
  assert.ok(!acceptsDraft(snapshot,14));
  assert.ok(!acceptsDraft({...snapshot,run:{...snapshot.run,kind:"generic"}},15));
  assert.ok(!acceptsDraft({...snapshot,run:{...snapshot.run,id:8}},15));
  assert.ok(!acceptsDraft({...snapshot,flows:[{run:{},nodes:null}]},15));
  assert.ok(acceptsSavedTemplate(saved," 资料 "," 说明 "));
  for (const value of [null,[],{}, {...saved,source:"preset"},{...saved,name:"其他"},{...saved,plan:null}])
    assert.equal(acceptsSavedTemplate(value,"资料","说明"),false);
});

test("离开草稿归属页后保留原会话快照，但不改新焦点；重复创建只提交一次、补读一次",async()=>{
  const pending=Promise.withResolvers();
  let current=true,writes=0,reads=0;
  api.startWorkflowFromPreset=()=>{writes++;return pending.promise};
  api.listWorkflows=async()=>{reads++;return [snapshot.run]};
  api.workflowPool=async()=>({});
  const draft=store.getState().startFromPreset;
  const first=draft(15,"demo",()=>current);
  const second=draft(15,"other");
  current=false;
  store.getState().focus(89);
  pending.resolve(snapshot);
  assert.deepEqual(await Promise.all([first,second]),[7,null]);
  assert.equal(store.getState().focusId,89);
  assert.equal(store.getState().snapshots[7].run.session_id,15);
  assert.deepEqual([reads,writes],[1,1]);
  assert.equal(await draft(16,"demo",()=>false),null);
  assert.equal(await draft(16,"demo"),null);
  assert.equal(store.getState().focusId,89);
  assert.match(store.getState().error,/核对/);
  assert.deepEqual([reads,writes],[1,2]);
});

test("保存跨挂载互斥；并发读取合并；刷新后迟到的旧目录或失败不回写",async()=>{
  const old=Promise.withResolvers();
  const save=Promise.withResolvers();
  let reads=0,writes=0;
  api.listWorkflowTemplates=()=>++reads===1?old.promise:Promise.resolve([saved]);
  api.saveWorkflowTemplate=()=>{writes++;return save.promise};
  const {loadTemplates,saveTemplate}=store.getState();
  const slow=loadTemplates();
  assert.equal(loadTemplates(),slow);
  const first=saveTemplate(7,"资料","说明");
  assert.equal(await saveTemplate(7,"资料","说明"),null);
  save.resolve(saved);
  assert.equal(await first,saved);
  old.reject(new Error("旧错误"));
  await slow;
  assert.deepEqual([reads,writes],[2,1]);
  assert.deepEqual(store.getState().templates,[saved]);
  assert.equal(store.getState().templateError,null);
  assert.equal(await saveTemplate(7,"别的","说明"),null);
  assert.deepEqual([reads,writes],[2,2]);
});

function seed(status="paused"){
  const run={...snapshot.run,status,plan_rev:1,last_seq:2};
  const base={...snapshot,run};
  store.setState({ snapshots:{7:base},bySession:{15:[run]},busy:{},error:null,
    localChanges:null,drift:null,driftDiff:null,notices:{} });
  return base;
}

test("同一程序多个入口发生在同一帧：写一次、忙态持续到首份回执，并拒绝会话或目标不符的回执",async()=>{
  const base=seed("running");
  const result=Promise.withResolvers();
  let writes=0;
  api.workflowAction=()=>++writes===1?result.promise:Promise.resolve(base);
  const {act}=store.getState();
  const first=act(7,"pause");
  await act(7,"pause");
  const during=store.getState().busy[7];
  result.resolve({...base,run:{...base.run,id:18,status:"paused"}});
  await first;
  assert.deepEqual([writes,during,store.getState().busy[7]],[1,true,false]);
  assert.equal(store.getState().snapshots[18],undefined);
  assert.equal(store.getState().snapshots[7],base);
  assert.match(store.getState().error,/核对/);
  api.workflowAction=async()=>({...base,run:{...base.run,session_id:16}});
  await act(7,"pause");
  assert.equal(store.getState().snapshots[7],base);
  assert.equal(store.getState().bySession[16],undefined);
});

test("会话、详情和资源池的重复读取合并，旧详情和摘要不能回滚刚确认的状态", async()=>{
  const base=seed("running");
  const get=Promise.withResolvers(),list=Promise.withResolvers();
  const saved={...base,run:{...base.run,status:"paused",last_seq:4}};
  let n=0,s=0,p=0;
  api.getWorkflow=()=>{n++;return get.promise};
  api.listWorkflows=()=>{s++;return list.promise};
  api.workflowPool=async()=>{p++;return {}};
  api.workflowAction=async()=>saved;
  const {loadProgram,loadSession,act}=store.getState();
  const pending=Array.from({length:30},()=>[loadProgram(7),loadSession(15)]).flat();
  await act(7,"pause");
  list.resolve([base.run]);get.resolve(base);
  await Promise.all(pending);
  assert.deepEqual([n,s,p],[1,1,1]);
  assert.equal(store.getState().snapshots[7],saved);
  assert.equal(store.getState().bySession[15][0].status,"paused");
  await loadProgram(7);
  await loadSession(15);
  assert.equal(store.getState().snapshots[7],saved);
  assert.equal(store.getState().bySession[15][0].status,"paused");
});

test("查看两个变更：慢响应或失败不能抢占当前文件、关窗后不能复活；确认时清除旧差异", async()=>{
  const base=seed();
  const first=Promise.withResolvers(),last=Promise.withResolvers();
  let reads=0,writes=0;
  api.workflowDrift=async()=>({head:null,files:["a","b","c"]});
  api.workflowDriftDiff=async(_,path)=>{
    reads++;
    if(path==="a")return first.promise;
    if(path==="c")return last.promise;
    return {path,diff:"B"};
  };
  api.workflowAction=async()=>{writes++;return {...base,run:{...base.run,status:"running",last_seq:4}}};
  const {requestResume,openDriftDiff,confirmDrift}=store.getState();
  await requestResume(7);
  const wait=openDriftDiff("a");
  await openDriftDiff("b");
  first.resolve({path:"a",diff:"A"});
  await wait;
  const current=store.getState().driftDiff?.path;
  const late=openDriftDiff("c");
  await confirmDrift();
  last.reject(new Error("迟到"));
  await late;
  assert.deepEqual([reads,current,writes,store.getState().drift,store.getState().driftDiff,store.getState().error],
    [3,"b",1,null,null,null]);
});

test("同程序从聊天卡和面板同时请求继续仅核对一次；中途另一个状态已经生效时不能自动继续",async()=>{
  const base=seed();
  const wait=Promise.withResolvers();
  let n=0,writes=0;
  api.workflowDrift=async()=>{n++;return wait.promise};
  api.workflowAction=async()=>{writes++;return base};
  const {requestResume}=store.getState();
  const first=requestResume(7);
  const another=requestResume(7);
  store.setState({snapshots:{7:{...base,run:{...base.run,status:"succeeded",last_seq:8}}}});
  wait.resolve({files:[],head:null});
  await Promise.all([first,another]);
  assert.deepEqual([n,writes,store.getState().busy[7]],[1,0,false]);
  assert.equal(store.getState().snapshots[7].run.status,"succeeded");
});

test("调整草稿不串会话，排队以实际回调为准，触发确认而非推断忙态，错序取消不影响另一会话",async()=>{
  const base=seed("draft");
  let messages=0,cancels=0;
  chat.currentSessionId=42;
  chat.isRunning=true;
  chat.sendTurn=async()=>{messages++;return null};
  api.cancelWorkflowRun=async()=>{cancels++;return {...base,run:{...base.run,status:"cancelled",last_seq:8}}};
  const {adjustDraft}=store.getState();
  assert.equal(await adjustDraft(7,"不能发给 42"),false);
  assert.deepEqual([messages,cancels],[0,0]);
  chat.currentSessionId=15;
  assert.equal(await adjustDraft(7,"无回执"),false);
  assert.deepEqual([messages,cancels],[1,0]);
  chat.isRunning=false;
  chat.sendTurn=async(...args)=>{messages++;args[7]();return null};
  assert.deepEqual(await Promise.all([adjustDraft(7,"分两步"),adjustDraft(7,"分两步")]),[true,false]);
  assert.deepEqual([messages,cancels],[2,1]);
});

test("工作区确认依附程序版本，已失效确认不能继续旧授权",async()=>{
  const base=seed("draft");
  let n=0;
  api.workflowAction=async()=>{
    if(n++===0){
      const err=new ApiError("工作区有修改");
      err.detail={code:"local_changes",files:["sample.txt"]};throw err;
    }
    return base;
  };
  const {startProgram,confirmLocalChanges}=store.getState();
  await startProgram(7);
  assert.equal(store.getState().localChanges.programId,7);
  store.setState({snapshots:{7:{...base,run:{...base.run,plan_rev:2}}}});
  await confirmLocalChanges(false);
  assert.equal(n,1);
  assert.equal(store.getState().localChanges,null);
  assert.match(store.getState().error,/核对/);
});

test("大量更新事件碰到在途读取，仅再取尾态一次；写入完成和过期失败都不吞掉它",async()=>{
  const base=seed("running");
  let calls=0;
  const old=Promise.withResolvers();
  api.getWorkflow=async()=>++calls===1?old.promise:{...base,run:{...base.run,last_seq:6,status:"succeeded"}};
  api.workflowAction=async()=>({...base,run:{...base.run,last_seq:4,status:"paused"}});
  const {loadProgram,act}=store.getState();
  const one=loadProgram(7);
  for(let i=0;i<80;i++)assert.equal(loadProgram(7,true),one);
  await act(7,"pause");
  old.reject(new Error("过期"));
  await one;
  assert.deepEqual([calls,store.getState().snapshots[7].run.status,store.getState().error],[2,"succeeded",null]);
});

test("状态已提交、旧计划取消失败时不能再要求用户重复发消息",async()=>{
  seed("draft");
  let n=0;
  chat.currentSessionId=15;
  chat.sendTurn=async()=>++n;
  api.cancelWorkflowRun=async()=>{throw new Error("模拟未确认")};
  assert.equal(await store.getState().adjustDraft(7,"分三步"),true);
  assert.match(store.getState().error,/已提交/);
  assert.equal(n,1);
});

test("确认窗里查看含错误文件名的差异时，丢弃回执并就地提示",async()=>{
  seed();
  api.workflowDrift=async()=>({files:["a","b"],head:null});
  let diff=0;
  api.workflowDriftDiff=async()=>{diff++;return {path:"other",diff:"不展示"}};
  const {requestResume,openDriftDiff}=store.getState();
  await requestResume(7);
  await openDriftDiff("不在目录内");
  await openDriftDiff("a");
  assert.equal(diff,1);
  assert.equal(store.getState().driftDiff,null);
  assert.match(store.getState().error,/路径/);
});
