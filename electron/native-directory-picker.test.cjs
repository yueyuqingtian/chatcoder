"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const vm=require("node:vm");
const path=require("node:path");

// Load the production IPC registration with only fake Electron/plugin dependencies.
const source=fs.readFileSync(path.join(__dirname,"desktop-plugins.cjs"),"utf8");
function harness(native=true){
  const handlers=new Map(),calls=[];
  let resolve;
  const module={exports:{}};
  const stubs={
    electron:{ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},dialog:{showOpenDialog:(...args)=>{
      calls.push(args);return new Promise(r=>{resolve=r;});
    }}},
    path,fs,
    // plan-flow22-1 桌面插件初始化也会导入随机数模块，目录选择不应触发其他窗口操作。
    "node:crypto":{randomBytes:()=>{throw Error("目录选择不需要窗口令牌");}},
    "./plugin-metadata.cjs":{listUserPluginMetadata:()=>[]},
    "./external-microapps.cjs":{createExternalMicroapps:()=>({})},
    "./cordis-host.cjs":{createHost:()=>({})},
    "./plugin-bridge.cjs":{startPluginBridge:()=>{throw Error("not used");}},
  };
  vm.runInNewContext("(function(require,module){"+source+"\n})")(k=>{
    assert.ok(Object.hasOwn(stubs,k),k);return stubs[k];
  },module);
  let live=true;
  const win={webContents:{},isDestroyed:()=>false};
  const good={sender:win.webContents,top:true};
  const host={mainWindow:win};
  if(native)Object.assign(host,{
    allowedSender:(event,entry)=>event===good&&entry==="index.html",
    captureSender:(event,entry)=>event===good&&entry==="index.html"?()=>live:undefined,
  });
  module.exports(host);
  return {host,win,good,calls,closeDocument:()=>{live=false;},
    pick:handlers.get("dialog:selectDirectory"),
    finish:(dir)=>resolve({canceled:false,filePaths:[dir]})};
}
test("native workbench owns directory dialog and receives only the path",async()=>{
  const h=harness();const p=h.pick(h.good);
  assert.equal(h.calls[0][0],h.win);
  h.finish("C:/fixture/workspace");assert.equal(await p,"C:/fixture/workspace");
  assert.equal(await h.pick({sender:h.win.webContents,top:false}),null);
  assert.equal(h.calls.length,1);
});
test("old dialog result cannot reach a new native window or document",async()=>{
  for(const mode of ["reload","replace"]){
    const h=harness();const p=h.pick(h.good);
    if(mode==="reload")h.closeDocument();
    else h.host.mainWindow={...h.win};
    h.finish("C:/fixture/stale");assert.equal(await p,null);
  }
});
test("legacy dialog path still does not require main-side window identity",async()=>{
  const h=harness(false);const p=h.pick({});
  assert.equal(h.calls[0].length,1);
  h.finish("C:/fixture/legacy");assert.equal(await p,"C:/fixture/legacy");
});
