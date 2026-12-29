/** 内存事件回放，所有请求走替身，不执行命令或接触任何会话。 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const require=createRequire(new URL("../../client/package.json", import.meta.url));
const { transformSync }=require("esbuild");
const source=readFileSync(new URL("../../client/src/store/bgTasks.ts", import.meta.url),"utf8");
const code=transformSync(source,{loader:"ts", format:"cjs",target:"es2022"}).code;
function deferred() {
  let resolve,reject;
  const promise=new Promise((done,fail)=>{resolve=done;reject=fail;});
  return {promise,resolve,reject};
}
function harness() {
  const reads=[],writes=[];
  const request=(list,args)=>{
    const item=deferred();list.push({...item,args});return item.promise;
  };
  const api={
    listBgProcesses:(...args)=>request(reads,args),
    stopBgProcess:(...args)=>request(writes,args),
  };
  const mod={exports:{}};
  new Function("module","require",code)(mod,id=>{
    if(id==="zustand") return require(id);
    if(id==="../api/client") return {api};
    throw new Error(id);
  });
  const state=mod.exports.useBgTaskStore.getState;
  const actions=state();
  const rows=(sid=3)=>(state().bySession[sid] ?? []).map(t=>[t.shellId,t.stopping]);
  const event=(id,action="started",sid=3)=>actions.applyEvent("bg.process."+action,{session_id:sid,shell_id:id,command:"假数据"});
  return { ...actions, reads, writes, event, rows };
}
const items=(...ids)=>({items:ids.map(shell_id=>({shell_id,command:"演示项",cwd:"",elapsed:6}))});

test("快照中途新增和退出不能被抹掉或复活，仍需补齐快照内其它行",async()=>{
  const h=harness();
  const loading=h.load(3);
  h.event("A");
  h.event("B","exited");
  h.event("C","started",4);
  h.reads[0].resolve(items("B","D"));
  await loading;
  assert.deepEqual(h.rows(),[["D",false],["A",false]]);
  assert.deepEqual(h.rows(4),[["C",false]]);
});
test("后发读取胜出。两次停止和快照晚到时仅发一次、结束后不重新出现",async()=>{
  const h=harness();
  const first=h.load(3),second=h.load(3);
  h.reads[1].resolve(items("A"));
  await second;
  h.reads[0].resolve(items("old"));
  await first;
  assert.deepEqual(h.rows(),[["A",false]]);
  const third=h.load(3);
  const stop=h.stop(3,"A");
  await h.stop(3,"A");
  assert.deepEqual(h.rows(),[["A",true]]);
  assert.deepEqual(h.writes.map(r=>r.args),[[3,"A"]]);
  h.writes[0].resolve({ok:true,stopped:true});
  await stop;
  h.reads[2].resolve(items("A","B"));
  await third;
  await h.stop(3,"A");
  assert.deepEqual(h.rows(),[["B",false]]);
  assert.equal(h.writes.length,1);
});
test("空/错误停止回执不冒充成功；快照刷新保留在途状态，失败后可以再次尝试",async()=>{
  const h=harness();
  h.event("A");
  const stop=h.stop(3,"A");
  const loading=h.load(3);
  h.reads[0].resolve(items("A"));
  await loading;
  assert.deepEqual(h.rows(),[["A",true]]);
  h.writes[0].resolve({ok:false});
  await Promise.resolve();
  assert.equal(h.reads.length,2);
  h.reads[1].resolve(items("A"));
  await stop;
  assert.deepEqual(h.rows(),[["A",false]]);
  const retry=h.stop(3,"A");
  h.event("A","exited");
  h.writes[1].resolve({ok:true,stopped:true});
  await retry;
  assert.deepEqual(h.rows(),[]);
});
