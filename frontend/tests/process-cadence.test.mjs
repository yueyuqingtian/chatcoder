import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {transformSync}=require("esbuild");
const source=readFileSync(new URL("../src/core/processCadence.ts",import.meta.url),"utf8");
const {code}=transformSync(source,{loader:"ts",format:"esm",target:"es2022"});
const {makePreviewClock,pulseText}=await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));

function harness(){
  let now=0,uid=0;
  const timers=new Map(),steps=[];
  const cursor=makePreviewClock(value=>steps.push([now,value]),{
    schedule(fn,ms){
      const id=++uid;
      timers.set(id,{at:now+ms,fn});
      assert.equal(timers.size,1);
      return id;
    },
    cancel(id){timers.delete(id);},
  });
  const until=time=>{
    assert(time>=now);
    while(timers.size){
      const [key,{at,fn}]=timers.entries().next().value;
      if(at>time)break;
      now=at;
      timers.delete(key);
      fn();
    }
    now=time;
  };
  return {cursor,steps,timers,until};
}
const row=n=>({key:"item"+n,text:"读取 note-"+n});

test("20 次/秒持续到达，首条不受新数据续期，所有新增量都有归属，静止归零",()=>{
  const {cursor,timers,steps,until}=harness();
  const calls=[row(0)];
  cursor.sync("a",calls,true);
  for(let i=1;i<=600;i++){
    until((i-1)*50);
    calls.push(row(i));
    cursor.sync("a",calls,true);
    cursor.sync("a",calls,true);
  }
  until(33000);
  assert.equal(steps[1][0],1000);
  assert.equal(steps[0][1].text,"读取 note-1");
  assert.match(pulseText(steps[1][1]),/^新增 19 项 · 最近：读取 note-20$/);
  assert.equal(steps.at(-2)[1].text,"读取 note-600");
  assert.equal(steps.at(-1)[1],undefined);
  assert.equal(steps.reduce((n,[,p])=>n+(p?.count??0),0),600);
  assert.equal(timers.size,0);
  cursor.dispose();
});
test("展开、换桶、首次挂载和旧页插入不重放，卸载后旧计时回调也无作用",()=>{
  const {cursor,timers,steps,until}=harness();
  const a=[row(5),row(6)];
  cursor.sync("a",a,true);
  cursor.sync("a",[row(4),...a],true);
  cursor.sync("a",a,true);
  assert.equal(steps.length,0);
  cursor.sync("a",[...a,row(7)],true);
  cursor.sync("a",[...a,row(7),row(8)],true);
  const old=[...timers.values()][0].fn;
  cursor.sync("b",a,true);
  assert.equal(timers.size,0);
  assert.equal(steps.at(-1)[1],undefined);
  cursor.sync("b",[...a,row(7)],true);
  old();
  assert.equal(steps.at(-1)[1].group,"b");
  cursor.sync("b",[...a,row(7)],false);
  assert.equal(steps.at(-1)[1],undefined);
  cursor.sync("b",[...a,row(7),row(8)],true);
  assert.equal(timers.size,0);
  cursor.sync("b",[...a,row(7),row(8),row(9)],true);
  assert.equal(pulseText(steps.at(-1)[1]),"读取 note-9");
  const count=steps.length;
  cursor.dispose();
  until(4000);
  assert.equal(timers.size,0);
  assert.equal(steps.length,count);
});
