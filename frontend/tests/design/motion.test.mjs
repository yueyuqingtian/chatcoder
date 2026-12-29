import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
const require=createRequire(new URL("../../../client/package.json",import.meta.url));
const {transformSync}=require("esbuild");
const source=readFileSync(new URL("../../src/core/motion.ts",import.meta.url),"utf8");
const js=transformSync(source,{loader:"ts",format:"esm",target:"es2022"}).code;
const {minimalMotion,watchMotion}=await import("data:text/javascript;base64,"+Buffer.from(js).toString("base64"));

function fixture(t) {
  const previous = Object.fromEntries(["window","document","MutationObserver"].map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  t.after(()=>{
    for (const [name,descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis,name,descriptor);
      else delete globalThis[name];
    }
  });
  const root={dataset:{motion:"full"}};
  const mediaEvents=new Set(), roots=new Set();
  const media={
    matches:false,
    addEventListener(key,fn) {assert.equal(key,"change");mediaEvents.add(fn);},
    removeEventListener(key,fn) {assert.equal(key,"change");mediaEvents.delete(fn);},
  };
  class MockRoot {
    constructor(listener){this.listener=listener;}
    observe(node,options){
      assert.equal(node,root);
      assert.deepEqual(options,{attributeFilter:["data-motion"]});
      roots.add(this.listener);
    }
    disconnect(){roots.delete(this.listener);}
  }
  Object.assign(globalThis,{
    window:{matchMedia:query=>{assert.equal(query,"(prefers-reduced-motion: reduce)");return media;}},
    document:{documentElement:root},MutationObserver:MockRoot,
  });
  return {
    root,counts:()=>[mediaEvents.size,roots.size],
    setSystem(value){media.matches=value;for(const notify of mediaEvents)notify();},
    setApp(value){root.dataset.motion=value;for(const notify of roots)notify();},
  };
}

test("动效只在有效偏好变化时刷新，系统减少动态优先，不触发无关刷新",t=>{
  const f=fixture(t), out=[];
  assert.equal(minimalMotion(),false);
  assert.deepEqual(f.counts(),[0,0]);
  const stop=watchMotion(value=>out.push(value));
  assert.deepEqual(out,[false]);
  f.setApp("full");f.setApp("reduced");f.setApp("off");
  f.setSystem(true);f.setApp("full");
  assert.equal(minimalMotion(),true);
  assert.deepEqual(out,[false,true]);
  f.setSystem(false);
  assert.deepEqual(out,[false,true,false]);
  stop();
  assert.deepEqual(f.counts(),[0,0]);
});

test("流式卡、首页独立挂载共享监听；重复释放不影响仍在工作的视图",t=>{
  const f=fixture(t);
  const seen=[];
  const update=value=>seen.push(value);
  const a=watchMotion(update),b=watchMotion(update);
  assert.deepEqual(f.counts(),[1,1]);
  assert.deepEqual(seen,[false,false]);
  a();a();
  f.setApp("off");
  assert.deepEqual(f.counts(),[1,1]);
  assert.deepEqual(seen,[false,false,true]);
  b();
  assert.deepEqual(f.counts(),[0,0]);
  f.setApp("full");
  assert.equal(seen.length,3);
  const c=watchMotion(update);
  assert.deepEqual(seen,[false,false,true,false]);
  a();b();
  assert.deepEqual(f.counts(),[1,1]);
  c();
  assert.deepEqual(f.counts(),[0,0]);
});

test("同一批根变化后再挂载的视图立即使用最新值，未提供媒介查询时应用偏好仍有效",t=>{
  const f=fixture(t),a=[],b=[];
  delete window.matchMedia;
  const endA=watchMotion(value=>a.push(value));
  f.root.dataset.motion="reduced";
  const endB=watchMotion(value=>b.push(value));
  f.setApp("reduced");
  assert.deepEqual(a,[false,true]);
  assert.deepEqual(b,[true]);
  assert.deepEqual(f.counts(),[0,1]);
  endA();endB();
  assert.deepEqual(f.counts(),[0,0]);
});
