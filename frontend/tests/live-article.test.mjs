import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {outputFiles}=require("esbuild").buildSync({
  entryPoints:[fileURLToPath(new URL("../src/core/liveArticle.ts",import.meta.url))],
  bundle:true,platform:"node",format:"esm",target:"es2022",write:false,
});
const {createArticleQueue}=await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));

function sample(){
  let handle=0,next,release,fail;
  let now=0;
  const timers=new Map(),parsed=[],views=[];
  const blocked=new Promise((resolve,reject)=>{release=resolve;fail=reject;});
  const draw=frame=>{views.push(frame);next=frame;};
  const clock={
    now:()=>now,
    delay(fn,value){assert.equal(value,40);const token=handle++;timers.set(token,fn);return token;},
    clear(key){timers.delete(key);},
  };
  const queue=createArticleQueue(clock,()=>blocked,draw);
  return {...queue,fail,views,parsed,timers,read:()=>next,
    unlock:()=>release(value=>{parsed.push(value);return value.startsWith("超限")?null:{sealed:[]};}),
    advance(){now+=40;for(const fn of Array.from(timers.values()))fn();},
  };
}
test("静态解析器加载期间只认最后一个来源，覆盖、清空和卸载不回填",async()=>{
  const x=sample();
  x.write("**第一条**");x.write("**第二条**");
  assert.deepEqual(x.read(),{value:"**第二条**",kind:"loading"});
  x.unlock();await Promise.resolve();
  assert.deepEqual(x.parsed,["**第二条**"]);
  x.write("**第二条** 甲");x.write("**第二条** 乙");
  assert.equal(x.timers.size,1);x.advance();
  assert.equal(x.read().value,"**第二条** 乙");
  x.write("**第二条** 乙新增");
  x.write("改写**第三条**");
  assert.equal(x.read().value,"改写**第三条**");
  assert.equal(x.timers.size,0);
  x.write("改写**第三条** 更多");
  x.close();x.advance();x.write("**已销毁**");
  assert.equal(x.timers.size,0);
  assert.equal(x.read().value,"改写**第三条**");
});
test("资源语法和专有节点不经过二次节流；加载失败保留兼容显示",async()=>{
  const x=sample();
  x.write("**正文**");x.unlock();await Promise.resolve();
  x.write("**正文** [本地链接]");
  assert.equal(x.read().kind,"original");assert.equal(x.timers.size,0);
  x.write("超限规则");assert.equal(x.read().kind,"original");
  const y=sample();y.write("**内容**");y.fail(new Error("模拟网络失败"));
  await Promise.resolve();
  assert.deepEqual(y.read(),{value:"**内容**",kind:"original"});
  const z=sample();z.write("**已切走**");z.close();z.unlock();await Promise.resolve();
  assert.equal(z.parsed.length,0);assert.equal(z.views.length,1);
});

test("长回答可分段时保留计划通道，单段、超长及交互标记直接回退",async()=>{
  const x=sample();
  const value="段落\n\n".repeat(4000);
  x.write(value);x.unlock();await Promise.resolve();
  assert.equal(x.read().kind,"native");
  for(const invalid of ["文".repeat(12001),value.repeat(7),value+"[链接]",value+"\n~~~",value+"https://local.ui"]){
    x.write(invalid);assert.equal(x.read().kind,"original");
  }
  assert.deepEqual(x.parsed,[value]);
});
