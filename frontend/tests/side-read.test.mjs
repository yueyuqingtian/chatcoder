import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {transformSync}=require("esbuild");
const source=readFileSync(new URL("../src/core/sideRead.ts",import.meta.url),"utf8");
const {code}=transformSync(source,{loader:"ts",format:"esm",target:"es2022"});
const {restoreTail,resultRefresh,appendDeltas,sideDeltas,closedSide}=await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));


test("每个侧聊最多一次工具回读在途：千次重叠只补一次，关闭后不复活",async()=>{
  let reads=0,resolve;
  const timers=new Map();
  const gate=resultRefresh(()=>new Promise(done=>{reads++;resolve=done;}),{
    arm(fn,delay){assert.equal(timers.size,0);assert.equal(delay,450);timers.set(0,fn);return 0;},
    clear(id){timers.delete(id);},
  });
  const tick=()=>{
    const fn=timers.get(0);
    timers.delete(0);
    assert(fn);
    return fn();
  };
  gate.poke();
  gate.cancel();
  assert.equal(timers.size,0);
  gate.poke();
  const first=tick();
  for(let i=0;i<1000;i++)gate.poke();
  assert.equal(reads,1);
  assert.equal(timers.size,0);
  resolve();
  await first;
  const next=tick();
  assert.equal(reads,2);
  gate.poke();
  gate.close();
  resolve();
  await next;
  gate.poke();
  assert.equal(timers.size,0);
});

test("只保留读取期间的增量：不复活原删除项、去重、跨会话隔离、保留后发草稿",()=>{
  const row=(id,session_id=1)=>({id,session_id});
  const start=[row(1),row(2)];
  const next=[...start,row(3),row(4),row(5,2),row(-1),row(4)];
  const updated={...row(3),text:"已入库"};
  const saved=[row(2),updated,row(6,2)];
  assert.deepEqual(restoreTail(1,start,next,saved),[row(2),updated,row(4),row(-1)]);
  assert.deepEqual(restoreTail(1,start,start,saved),[row(2),updated]);
  const empty=[];
  assert.equal(restoreTail(1,start,start,empty),empty);
});

test("侧聊两条流每帧合并、保留顺序、完成同步冲刷、关闭后不复活", () => {
  const pending = new Map();
  let body = { 9: "上文" }, thought = {}, writes = 0;
  const queue = sideDeltas((a, b) => {
    body = appendDeltas(body, a);
    thought = appendDeltas(thought, b);
    writes++;
  }, {
    arm(fn) { assert.equal(pending.size, 0); pending.set(0, fn); return 0; },
    cancel(id) { pending.delete(id); },
  });
  for (let i = 0; i < 100; i++) {
    queue.push(9, String(i));
    queue.push(10, "思", true);
  }
  assert.equal(writes, 0);
  assert.equal(pending.size, 1);
  const tick = pending.get(0);
  pending.clear();
  tick();
  assert.equal(writes, 1);
  assert.equal(body[9], "上文" + Array.from({ length: 100 }, (_, i) => i).join(""));
  assert.deepEqual(thought, { 10: "思".repeat(100) });
  const unchanged = thought;
  queue.push(11, "新轮");
  queue.flush();
  assert.equal(writes, 2);
  assert.equal(body[11], "新轮");
  assert.equal(thought, unchanged);
  assert.equal(pending.size, 0);
  for (let i = 0; i < 1024; i++) queue.push(11, "字");
  assert.equal(writes, 6);
  assert.equal(body[11], "新轮" + "字".repeat(1024));
  queue.push(11, "过期");
  const expired = pending.get(0);
  queue.close();
  expired();
  queue.push(11, "另一轮");
  assert.equal(pending.size, 0);
  assert.equal(writes, 6);
});

test("已关闭的历史只保留引用；发送、审批、错误、未结束轮次和临时消息不能回收", () => {
  const c = {
    loaded: true, isRunning: false, runningTurnId: null, turnStatus: null, modeReceipt: undefined,
    error: null, pendingApproval: null, approvalQueue: [], thinkingBuffers: {}, streamingBuffers: {},
    contextDraft: "", messages: Array.from({ length: 5000 }, (_, i) => ({ id: i + 1 })),
    turns: [{ status: "completed" }],
  };
  assert.equal(closedSide(c), null);
  const next = closedSide({ ...c, contextDraft: "保留引用" });
  assert.equal(next.contextDraft, "保留引用");
  assert.equal(next.loaded, false);
  assert.deepEqual([next.messages.length, next.turns.length], [0, 0]);
  assert.equal(c.messages.length, 5000);
  for (const pending of [
    { loaded: false }, { isRunning: true }, { runningTurnId: 1 }, { turnStatus: "待输入" },
    { pendingApproval: {} }, { approvalQueue: [{}] }, { modeReceipt: { turnId: 1 } },
    { thinkingBuffers: { 1: "内容" } }, { streamingBuffers: { 1: "内容" } },
    { error: "失败" }, { turns: [{ status: "queued" }] }, { messages: [{ id: -1 }] },
  ]) {
    const entry = { ...c, ...pending };
    assert.equal(closedSide(entry), entry);
  }
});
