"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {installCollabPicker}=require("./native-collab-picker.cjs");
function setup(pick){
  const calls=[],handlers={},owner={isDestroyed:()=>false};
  let current=true;
  installCollabPicker({ipcMain:{handle:(id,fn)=>handlers[id]=fn},mainWindow:()=>owner,
    captureMain:e=>e===owner?()=>current:undefined,
    dialog:{showOpenDialog:async(win,opt)=>{assert.equal(win,owner);assert.deepEqual(opt.properties,["openFile"]);return pick(()=>current=false);}},
    load:async()=>({}),save:(...args)=>{calls.push(args);return {status:"selected"};}});
  return {choose:handlers["collab:chooseProgram"].bind(null,owner),reset:handlers["collab:resetProgram"].bind(null,owner),calls,handlers};
}
test("只接受当前主窗口的工具枚举，取消与重载不提交",async()=>{
  for(const pick of [()=>({canceled:true}),invalidate=>{invalidate();return {filePaths:["codex.exe"]};}]){
    const {choose,calls,handlers}=setup(pick);
    assert.equal((await handlers["collab:chooseProgram"]({},"codex")).status,"unsupported");
    assert.equal((await choose("codex","C:/x")).status,"unsupported");
    assert.equal((await choose("codex")).status,"cancelled");
    assert.deepEqual(calls,[]);
  }
});
test("多选、错误程序和手输命令均拒绝，恢复自动查找只提交单个工具",async()=>{
  for(const files of [[process.execPath],["cmd.exe /c x"],["a","b"]]){
    const {choose,reset,calls}=setup(()=>({filePaths:files}));
    assert.equal((await choose("antigravity")).status,"invalid");
    await reset("codex");
    assert.deepEqual(calls,[["codex","",""]]);
  }
});
