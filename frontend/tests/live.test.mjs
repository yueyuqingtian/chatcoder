import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const require = createRequire(new URL("../../client/package.json", import.meta.url));
const source = readFileSync(new URL("../src/core/live.ts", import.meta.url), "utf8");
const { code } = require("esbuild").transformSync(source,{loader:"ts",format:"esm",target:"es2022"});
const {advance,liveClock}=await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));

function create(initial={text:"",thinking:""}){
  let tick=0,now=0,motion=false,current=initial;
  const queue=new Map(),all=[];
  const schedule=(fn,ms=16)=>{const id=tick++;queue.set(id,{fn,time:ms+now});return id;};
  const cancel=id=>queue.delete(id);
  const clock=liveClock(initial,{frame:schedule,cancel,clear:cancel,delay:schedule,
    busy:()=>motion,now:()=>now},frame=>{all.push(frame);current=frame;});
  return {
    ...clock,queue,all,read:()=>current,busy:v=>{motion=v;},
    step(ms){
      const end=now+ms;
      while(queue.size){
        const [id,task]=queue.entries().next().value;
        if(task.time>end)break;
        queue.delete(id);now=task.time;task.fn();
      }
      now=end;
    },
  };
}
test("150 次写入不反复取消帧，长正文最终精确一致，代理对不截断",()=>{
  assert.equal(advance("","甲乙🍋汁"),"甲乙🍋");
  const clock=create();
  let text="";
  for(let i=0;i<150;i++){
    text+="预览🍋";clock.write({text,thinking:"核对"});
    assert.equal(clock.queue.size,1);clock.step(6.67);
  }
  clock.step(1000);
  assert.ok(clock.all.length<=80);
  assert.ok(clock.all.every(f=>f.text.isWellFormed()&&text.startsWith(f.text)));
  assert.deepEqual(clock.read(),{text,thinking:"核对"});
  assert.equal(clock.queue.size,0);
});
test("运动中重写、清空立即撤掉旧文，卸载停止所有调度，迟到写入失效",()=>{
  const x=create({text:"老内容",thinking:"旧"});x.busy(true);
  x.write({text:"新正文",thinking:""});
  assert.equal(x.read().text,"新正文");
  x.write({text:"新正文拉长",thinking:"明白"});x.step(160);
  assert.equal(x.read().text,"新正文");
  x.write({text:"",thinking:""});
  assert.deepEqual(x.read(),{text:"",thinking:""});
  x.write({text:"排队中",thinking:""});x.step(32);
  x.close();x.write({text:"迟到",thinking:""});x.wake();x.step(4000);
  assert.equal(x.queue.size,0);assert.equal(x.read().text,"");
});
test("窗口运动滞留不饿死已停止到达的正文；结束后思考独立追平",()=>{
  const x=create();x.busy(true);
  const text="新正文".repeat(1200);
  for(let i=1;i<=40;i++){x.write({text,thinking:"甲".repeat(i)});x.step(20);}
  assert.deepEqual(x.read(),{text,thinking:""});
  x.busy(false);x.wake();x.step(300);
  assert.deepEqual(x.read(),{text,thinking:"甲".repeat(40)});
  assert.equal(x.queue.size,0);
});

test("减动效保留一帧合并，切换时不丢最后一批，恢复后继续平滑",()=>{
  const x=create();
  const chunks="甲🍏".repeat(4000);
  x.write({text:chunks,thinking:chunks});
  x.step(16);
  assert.ok(x.read().text.length<chunks.length);
  x.reduce(true);
  for(let i=1;i<=150;i++)x.write({text:chunks+i,thinking:chunks+i});
  assert.equal(x.queue.size,1);
  assert.equal(x.all.length,1);
  x.step(16);
  assert.deepEqual(x.read(),{text:chunks+150,thinking:chunks+150});
  assert.equal(x.queue.size,0);
  x.reduce(false);
  x.write({text:chunks+150+chunks,thinking:chunks+150});
  x.step(16);
  assert.ok(x.read().text.length<chunks.length*2);
  x.close();
  assert.equal(x.queue.size,0);
});

test("减动效不抢占拖拽中的挂起，恢复后一步追平",()=>{
  const x=create();
  x.reduce(true);
  x.busy(true);
  x.write({text:"归档".repeat(400),thinking:"核对".repeat(500)});
  x.step(120);
  assert.equal(x.read().text,"");
  x.busy(false);x.wake();
  x.step(16);
  assert.deepEqual(x.read(),{text:"归档".repeat(400),thinking:"核对".repeat(500)});
  assert.equal(x.queue.size,0);
});

test("前台代码尾部停写后不再拖数百毫秒；另一通道持续增长不延长正文期限",()=>{
  const x=create();
  const text="段落🍏".repeat(600);
  x.write({text,thinking:""});
  x.step(16);
  assert.ok(x.read().text.length>0&&x.read().text.length<text.length);
  for(let i=1;i<=6;i++){
    x.write({text,thinking:"思考".repeat(i*20)});
    x.step(16);
  }
  assert.equal(x.read().text,text);
  assert.ok(x.read().thinking.length<240);
  x.step(110);
  assert.equal(x.read().thinking,"思考".repeat(120));
  assert.equal(x.queue.size,0);
  assert.ok(x.all.every(f=>f.text.isWellFormed()&&text.startsWith(f.text)));
});
