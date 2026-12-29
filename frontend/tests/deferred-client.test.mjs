import {test} from "node:test";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {transformSync}=require("esbuild");
async function load(name){
  const file=new URL("../src/core/"+name+".ts",import.meta.url);
  const {code}=transformSync(readFileSync(file,"utf8"),{loader:"ts",format:"esm",target:"es2022"});
  return import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));
}

const {createDeferredClient}=await load("deferredClient");
const tick=()=>new Promise(r=>setImmediate(r));

test("view groups load once on first live subscription; a late fill reaches only current slots",async()=>{
  let calls=0, finish;
  const group=createDeferredClient(()=>{ calls++; return new Promise(ok=>{finish=ok;}); });
  const before=group.read();
  assert.equal(before.phase,"idle");
  assert.equal(group.read(),before);
  assert.equal(calls,0);
  const a=[],b=[];
  const drop=group.subscribe(()=>a.push(group.read().phase));
  group.subscribe(()=>b.push(group.read().phase));
  group.retry();
  drop();
  await tick();
  assert.equal(calls,1);
  const views={A(){},B(){}};
  finish(views);
  await tick();
  assert.deepEqual(a,["loading"]);
  assert.deepEqual(b,["ready"]);
  const selected=group.read();
  assert.equal(selected.views,views);
  group.subscribe(()=>assert.fail("loaded module subscribed again"))();
  group.retry();
  assert.equal(group.read(),selected);
  assert.equal(calls,1);
});

test("failed import remains inert across navigation, unmounted retries and duplicate button clicks",async()=>{
  let attempts=0;
  const group=createDeferredClient(()=>{ if(++attempts===1) throw Error("not visible"); return Promise.resolve("ok"); });
  const drop=group.subscribe(()=>{});
  await tick();
  assert.deepEqual(group.read(),{phase:"failed"});
  drop();
  group.retry();
  const calls=[];
  group.subscribe(()=>calls.push(group.read().phase));
  await tick();
  assert.equal(attempts,1);
  group.retry(); group.retry();
  await tick();
  assert.equal(attempts,2);
  assert.deepEqual(calls,["loading","ready"]);
  assert.deepEqual(group.read(),{phase:"ready",views:"ok"});
});
