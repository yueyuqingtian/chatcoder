import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
const raw=readFileSync(new URL("../../client/src/store/queuePause.ts",import.meta.url),"utf8");
const {code}=require("esbuild").transformSync(raw,{loader:"ts",format:"esm",target:"es2022"});
const {pauseEnded,pauseRecovered}=await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));

const active={id:30050,session_id:30,status:"running"};
const other={id:29050,session_id:29,status:"running"};
function state(){
  return {
    currentSessionId:30, runningTurnId:active.id, turns:[active,{...active,id:30049,status:"failed"}],
    queuedInputs:[{id:"A",content:"提问"},{id:"B",content:"排队中",flushing:true},
      {id:"C",content:"未知回执",deliveryUnknown:true}],
    sessionState:{29:{runningTurnId:other.id,turns:[other],queuedInputs:[{id:"D",content:"另一条"}]}},
  };
}

test("结束信号只暂停目标会话的当前轮队列；不改变问题、来源和在途标记",()=>{
  for(const status of ["cancelled","interrupted","failed","blocked"]){
    const s=state();
    const stopped=pauseEnded(s,30,30050,status);
    assert.deepEqual(stopped,{queuedInputs:s.queuedInputs.map(item=>({...item,paused:true}))});
    assert.equal(s.queuedInputs[0].paused,undefined);
    const away=pauseEnded(s,29,29050,status);
    assert.equal(away.queuedInputs,undefined);
    assert.ok(away.sessionState[29].queuedInputs[0].paused);
    assert.equal(s.sessionState[29].queuedInputs[0].paused,undefined);
    assert.deepEqual(pauseEnded(s,30,30049,status),{});
    assert.deepEqual(pauseEnded(s,31,30050,status),{});
    assert.deepEqual(pauseEnded(s,29,30050,status),{});
  }
});

test("消息乱序、心跳补查和会话恢复不允许绕过暂停；完成与运行中不干预",()=>{
  const s={...state(),runningTurnId:null};
  assert.equal(pauseRecovered(s,30),null);
  assert.deepEqual(pauseEnded(s,30,30049,"failed"),{});
  for(const status of ["running","completed","awaiting_confirmation"]){
    assert.deepEqual(pauseEnded(s,30,30050,status),{});
  }
  for(const status of ["cancelled","failed","interrupted","blocked"]){
    const refreshed={...s,turns:[{...other,id:30056},{...active,status},{...active,id:30049,status:"completed"}]};
    const queued=pauseRecovered(refreshed,30);
    assert.equal(queued.length,3);
    assert.ok(queued.every(item=>item.paused));
    assert.deepEqual(pauseEnded(refreshed,30,active.id,status),{queuedInputs:queued});
  }
});
