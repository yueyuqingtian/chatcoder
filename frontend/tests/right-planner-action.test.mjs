import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const source=readFileSync(new URL("../src/features/inspector/workflowPlannerAction.ts",import.meta.url),"utf8");
const js=require("esbuild").transformSync(source,{loader:"ts",format:"esm"}).code;
const {workflowPlannerAction}=await import("data:text/javascript;base64,"+Buffer.from(js).toString("base64"));

test("右栏仅显式规划一次：会话变更、回执晚到不发往别的会话",async()=>{
  let visible=true,sid=13,release,unconfirmed=0;const calls=[],pending=[];
  const ask=workflowPlannerAction({session:13,owns:()=>visible&&sid===13,send:()=>async(id,prompt)=>{
    calls.push([id,prompt]);return new Promise(r=>release=r);
  },pending:v=>pending.push(v),notConfirmed:()=>unconfirmed++});
  assert.equal(calls.length,0);visible=false;await ask();assert.equal(calls.length,0);
  visible=true;const first=ask();await ask();
  assert.deepEqual(calls,[[13,"请为当前任务规划工作流：先说明拆分思路，再用 plan_workflow 给出计划。"]]);
  sid=17;release(false);await first;await ask();
  assert.equal(calls.length,1);assert.equal(unconfirmed,0);assert.deepEqual(pending,[true,false]);
});
test("宿主未提供会话发送能力时不伪造成功",async()=>{
  let note=0;const ask=workflowPlannerAction({session:23,owns:()=>true,send:()=>undefined,pending:()=>{},notConfirmed:()=>note++});
  await ask();assert.equal(note,1);
});
