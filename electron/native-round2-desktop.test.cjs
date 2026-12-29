"use strict";
const test=require("node:test"), assert=require("node:assert/strict");
const fs=require("node:fs"), path=require("node:path"), vm=require("node:vm");
// Isolate the actual native entry's two window activation handlers without starting Electron.
const source=fs.readFileSync(path.join(__dirname,"native-main.cjs"),"utf8");
test("only a new external activation restores hidden/minimized workbench after initial presentation",()=>{
  const start=source.indexOf("function activate(){");
  const end=source.indexOf('app.on("second-instance",activate);',start);
  assert.ok(start>=0 && end>start);
  const calls=[];
  let visible=false, minimized=false;
  const win={isDestroyed:()=>false,isVisible:()=>visible,isMinimized:()=>minimized,
    show(){calls.push("show");visible=true;},restore(){calls.push("restore");minimized=false;visible=true;},
    focus(){calls.push("focus");}};
  const ctx={probe:false,quitting:false,pendingActivation:false,windowPresented:false,mainWindow:win};
  vm.runInNewContext(source.slice(start,end),ctx);
  ctx.activate();assert.deepEqual(calls,[]);
  ctx.presentWindow(win);assert.deepEqual(calls,["show","focus"]);
  calls.length=0;visible=false;
  ctx.presentWindow(win);assert.deepEqual(calls,[]);
  ctx.activate();assert.deepEqual(calls,["show","focus"]);
  calls.length=0;visible=false;minimized=true;
  ctx.activate();assert.deepEqual(calls,["restore","focus"]);
});

test("normal close waits for the owned startup operation, with a bounded fallback",async()=>{
  const start=source.indexOf("let startupProfileTask=null;");
  const end=source.indexOf("function cleanup(){",start);
  assert.ok(start>=0 && end>start);
  const ctx={setTimeout,clearTimeout,Promise};
  vm.runInNewContext(source.slice(start,end),ctx);
  let finish,settled=false;
  const worker=new Promise(resolve=>{finish=resolve;});
  const prepared=ctx.trackStartupProfile(worker);
  const wait=ctx.finishStartupProfile(worker).then(result=>{settled=true;return result;});
  await Promise.resolve();assert.equal(settled,false);
  finish("ok");assert.equal(await prepared,"ok");assert.equal(await wait,true);
  assert.equal(await ctx.finishStartupProfile(Promise.reject(new Error("closed"))),true);
  assert.equal(await ctx.finishStartupProfile(new Promise(()=>{}),1),false);
});
