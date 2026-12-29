// Source-only regression for the registered IPC handlers; fake Electron, backend, clock and storage.
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const { petCancellation } = require("./pet-cancel.cjs");

const petUrl = "chatcoder-ui://workspace/pet.html";
const makeWindow = (url = petUrl) => ({ isDestroyed: () => false, webContents: { mainFrame: {}, url } });
const eventOf = win => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
function load({legacy = false, reply, missingLease = false} = {}) {
  const handlers = new Map(), calls = [], diskWrites = [], focus = [];
  let revision = 0, diskReads = 0;
  const win = makeWindow(), main = makeWindow("chatcoder-ui://workspace/index.html");
  Object.assign(main, {isMinimized: () => false, show: () => {}, focus: () => {}});
  main.webContents.send = (...values) => focus.push(values);
  const response = async (url, init) => {
    calls.push({url, init});
    const body = url.includes("/cancel?") ? {ok:true,session_id:7,turn_id:13} : [{id:7,title:"Synthetic"}];
    return reply ? reply(body) : {ok:true, json:async () => body};
  };
  const memory = {
    constants: {W_OK:2}, mkdirSync(){}, accessSync(){}, readdirSync:()=>[],
    readFileSync(){diskReads++; throw Error("no synthetic data"); },
    writeFileSync(file,data){diskWrites.push({file,data});},
  };
  const electron = {app:{getPath:()=>"/test-synthetic",isPackaged:false},net:{fetch:response},
    ipcMain:{handle:(name, handler)=>handlers.set(name,handler)}};
  const imports = {electron,fs:memory,path,os:{homedir:()=>"/test-synthetic-home"},
    "./glass-diagnostics.cjs":{},"./pet-cancel.cjs":{petCancellation}};
  const module = {exports:{}};
  const source = fs.readFileSync(path.join(__dirname,"pet.cjs"),"utf8");
  // Replace only the BrowserWindow creation boundary; the real registration and handlers stay intact.
  vm.runInNewContext(source + "\nmodule.exports.setTestWindow = next => { petWindow = next; };", {
    module, require:name=>imports[name], __dirname, AbortSignal, process:{env:{}},
    setInterval:()=>({unref(){}}), setTimeout, clearTimeout,
  }, {filename:"pet.cjs"});
  const nativeHost = legacy ? undefined : {backendRequest:response};
  if (nativeHost && !missingLease) nativeHost.captureSender = (e, entry) => {
    if (!e || entry!=="pet.html" || e.sender.url!==petUrl || e.senderFrame!==e.sender.mainFrame) return;
    const at = revision;
    return () => at===revision && e.sender.url===petUrl && e.senderFrame===e.sender.mainFrame;
  };
  module.exports.registerPetIpc({nativeHost, getMainWindow:()=>main, getBackendPort:()=>12973});
  module.exports.setTestWindow(win);
  return {win, main, calls, diskWrites, focus, diskReads:()=>diskReads,
    revoke:()=>{revision++;}, replace: next=>module.exports.setTestWindow(next),
    invoke: (name,...args)=>handlers.get("pet:"+name)(...args)};
}

test("all five native pet channels reject stale/wrong main frame before reading or effecting", async () => {
  for (const options of [{}, {missingLease:true}]) {
    const h=load(options);
    const foreign=makeWindow(), sameWindowWrongPath=eventOf(h.win);
    if(!options.missingLease)h.win.webContents.url="chatcoder-ui://workspace/index.html";
    const before=h.diskReads();
    for (const e of [eventOf(foreign),sameWindowWrongPath,{...eventOf(h.win),senderFrame:{}},undefined]) {
      assert.throws(()=>h.invoke("getBoot",e), /来源已失效/);
      await assert.rejects(h.invoke("snapshot",e), /来源已失效/);
      await assert.rejects(h.invoke("tasks",e,7), /来源已失效/);
      assert.equal((await h.invoke("cancelTurn",e,{sessionId:7,turnId:13})).error,"invalid_sender");
      assert.equal(h.invoke("focusSession",e,7),false);
    }
    assert.equal(h.diskReads(),before);
    assert.equal(h.calls.length,0);
    assert.equal(h.focus.length,0);
  }
});
test("valid pet: fixed host routes and exact native stop; no latest-turn resolution",async()=>{
  const h=load(),e=eventOf(h.win);
  assert.equal(h.invoke("getBoot",e).backendPort,12973);
  assert.equal((await h.invoke("snapshot",e))[0].id,7);
  assert.equal((await h.invoke("tasks",e,7))[0].id,7);
  assert.equal((await h.invoke("tasks",e,"7")).length,0);
  assert.equal(h.invoke("focusSession",e,"7"),false);
  assert.equal(h.invoke("focusSession",e,7),true);
  const stop=await h.invoke("cancelTurn",e,{sessionId:7,turnId:13});
  assert.equal(stop.ok,true);assert.equal(stop.turnId,13);
  assert.deepEqual(h.calls.map(v=>v.url.replace("http://127.0.0.1:12973","")),[
    "/api/sessions","/api/turns/sessions/7/tasks","/api/turns/13/cancel?source=pet&session_id=7",
  ]);
  assert.equal(h.calls[2].init.method,"POST");
  assert.deepEqual(h.focus,[["app:focusSession",7]]);
});
test("navigation A→B→A or pet-window replacement suppresses delayed data, cache writes and stop acknowledgement",async()=>{
  for (const name of ["snapshot","tasks","cancelTurn"]) {
    let release;
    const h=load({reply:async body=>({ok:true,json:()=>new Promise(resolve=>{release=()=>resolve(body);})})});
    const e=eventOf(h.win);
    const pending=h.invoke(name,e,name==="cancelTurn"?{sessionId:7,turnId:13}:7);
    for(let i=0;i<5&&!release;i++)await Promise.resolve();
    assert.equal(typeof release,"function");
    if(name==="tasks")h.replace(makeWindow());
    else {h.revoke();h.revoke();}
    release();
    if(name==="cancelTurn") {
      const result=await pending;
      assert.equal(result.ok,false);assert.equal(result.error,"not_confirmed");
    } else await assert.rejects(pending,/来源已失效/);
    assert.equal(h.calls.length,1);
    assert.equal(h.diskWrites.length,0);
  }
});
test("lost pet lease before headers suppresses body opening and any disk cache writes",async()=>{
  let release, opened=0;
  const h=load({reply:()=>new Promise(resolve=>{release=()=>resolve({
    ok:true,json:async()=>{opened++;return [{id:7,title:"Synthetic"}];},
  });})});
  const pending=h.invoke("snapshot",eventOf(h.win));
  h.revoke();
  release();
  await assert.rejects(pending,/来源已失效/);
  assert.equal(opened,0);assert.equal(h.diskWrites.length,0);
});
test("legacy keeps original boot/read/focus APIs and the old exact-window stop check",async()=>{
  const h=load({legacy:true}),unbound={};
  assert.equal(h.invoke("getBoot",unbound).backendPort,12973);
  assert.equal((await h.invoke("snapshot",unbound))[0].id,7);
  assert.equal((await h.invoke("tasks",unbound,"7"))[0].id,7);
  assert.equal(h.invoke("focusSession",unbound,"7"),true);
  assert.equal((await h.invoke("cancelTurn",unbound,{sessionId:7,turnId:13})).error,"invalid_sender");
  assert.equal(h.calls.length,2);
});
