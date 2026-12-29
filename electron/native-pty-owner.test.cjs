"use strict";
// Source-only fixture: VM loads the real registrar with fake Electron, process and PTY handle.
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");
const assert=require("node:assert/strict");
const {EventEmitter}=require("node:events");
const test=require("node:test");
const source=fs.readFileSync(path.join(__dirname,"window-ipc.cjs"),"utf8");

function setup({legacy=false}={}){
  const registry=new Map(),ipc=Object.assign(new EventEmitter(),{handle:(name,fn)=>registry.set(name,fn)});
  const app=new EventEmitter(),process=Object.assign(new EventEmitter(),{cwd:()=>"/legacy"});
  const notifications=[],sent=[],motions=[],handles=[],specs=[];
  class Notification extends EventEmitter{
    static isSupported(){return true;}
    constructor(){super();notifications.push(this);}
    show(){}
  }
  const makeWin=()=>{
    const frame={send:(...args)=>sent.push(["frame",...args])};
    const wc=Object.assign(new EventEmitter(),{id:1,mainFrame:frame,send:(...args)=>sent.push(["wc",...args])});
    const win=Object.assign(new EventEmitter(),{webContents:wc,isDestroyed:()=>false,isMinimized:()=>false,
      show:()=>motions.push("show"),focus:()=>motions.push("focus"),close:()=>motions.push("close"),
      minimize:()=>motions.push("minimize"),isMaximized:()=>false});
    return {win,wc,frame,event:{sender:wc,senderFrame:frame}};
  };
  const original=makeWin();
  let selected=original,generation=0,projectCurrent=true;
  const host={
    get mainWindow(){return selected.win;},
    log(){},logErr(){},
    effects:{togglePseudoMaximize:()=>motions.push("toggle")},
    ...(!legacy?{captureSender(e,entry){
      if(entry!=="index.html"||e?.sender!==selected.wc||e?.senderFrame!==selected.frame)return;
      const until=generation;
      return ()=>until===generation&&e.sender===selected.wc;
    }}:{}),
  };
  const makeProcess=spec=>{
    specs.push({...spec});
    let data,exit;
    const ops=[];
    const handle={pid:120+spec.id,isPty:true,ops,
      onData(fn){data=fn;return ()=>ops.push("offData");},
      onExit(fn){exit=fn;return ()=>ops.push("offExit");},
      write:text=>ops.push(["write",text]),resize:(c,r)=>ops.push(["resize",c,r]),
      kill(){ops.push("kill");exit?.(2);},
      data:x=>data?.(x),exit:x=>exit?.(x)};
    handles.push(handle);
    return handle;
  };
  const mod={exports:{}};
  vm.runInNewContext(source,{module:mod,process,require(id){
    switch(id){
      case "electron":return {app,ipcMain:ipc,Notification};
      case "./browser-vault.cjs":return ()=>({registerIpc(){}});
      case "./browser-agent.cjs":return ()=>({});
      case "./pty.cjs":
        assert.equal(legacy,true,"Native must never load the ordinary PTY factory");
        return {createPty:makeProcess};
      case "./native-operations.cjs":return require(id);
      default:throw new Error("No external runtime in this fixture");
    }
  }},{timeout:1000});
  const children=()=>({...original.event,senderFrame:{...original.frame}});
  return {original,makeWin,host,notifications,sent,motions,handles,specs,app,process,children,
    choose:item=>{selected=item;generation++;},rotate:()=>generation++,
    revokeProject:()=>projectCurrent=false,call:(name,...args)=>registry.get(name)(...args),
    post:(name,...args)=>ipc.emit(name,...args),
    real:()=>mod.exports(host),fake:()=>mod.exports.registerNativePty({ipc,app,host,
      resolveProject:({window,frame})=>window===selected.win&&frame===selected.frame
        ? {current:()=>projectCurrent,spawn:makeProcess}:undefined,onExit:stop=>process.once("exit",stop)}),
  };
}

test("production Native terminal is unavailable without the private factory; ordinary desktop is unchanged",()=>{
  const n=setup();n.real();
  const refused=n.call("pty:spawn",n.original.event,{cwd:"untrusted",shell:"untrusted"});
  assert.equal(refused.id,0);
  assert.match(refused.error,/未验证/);
  assert.equal(n.handles.length,0);
  assert.match(n.call("pty:spawn",n.children(),{}).error,/当前工作台/);
  const l=setup({legacy:true});l.real();
  const allowed=l.call("pty:spawn",{}, {cwd:"caller-config",shell:"auto"});
  assert.ok(allowed.id>0);
  assert.equal(l.specs[0].cwd,"caller-config");
  assert.equal(l.specs[0].shell,"auto");
  l.handles[0].data("normal");
  assert.deepEqual(l.sent,[["wc","pty:data",allowed.id,"normal"]]);
});

test("private fixture factory receives dimensions only; lifecycle does not transfer ownership",()=>{
  const t=setup();t.fake();
  const id=t.call("pty:spawn",t.original.event,{cols:90,rows:30,cwd:"unused",shell:"unused"}).id;
  assert.deepEqual(t.specs,[{id,cols:90,rows:30}]);
  t.post("pty:write",t.children(),id,"ignored");
  t.post("pty:resize",t.children(),id,100,10);
  t.post("pty:kill",t.children(),id);
  t.post("pty:write",t.original.event,id,"owned");
  t.post("pty:resize",t.original.event,id,100,24);
  t.handles[0].data("bound");
  assert.deepEqual(t.handles[0].ops,[["write","owned"],["resize",100,24]]);
  assert.deepEqual(t.sent,[["frame","pty:data",id,"bound"]]);
  t.original.wc.emit("did-start-navigation",{isMainFrame:false,isSameDocument:false});
  t.original.wc.emit("did-start-navigation",{isMainFrame:true,isSameDocument:true});
  assert.equal(t.handles[0].ops.includes("kill"),false);
  t.original.wc.emit("did-start-navigation",{isMainFrame:true,isSameDocument:false});
  assert.equal(t.handles[0].ops.filter(m=>m==="kill").length,1);
  t.handles[0].data("late");
  t.handles[0].exit(0);
  assert.equal(t.sent.length,1);
  const replaced=t.makeWin();t.choose(replaced);
  t.post("pty:write",replaced.event,id,"not-adopted");
  const next=t.call("pty:spawn",replaced.event,{}).id;
  assert.notEqual(next,id);
  t.original.wc.emit("destroyed");
  t.handles[1].exit(0);
  assert.deepEqual(t.sent.at(-1),["frame","pty:exit",next,0]);
});

test("close, crash, replacement and shutdown affect the exact live PTY records",()=>{
  const t=setup();t.fake();
  const old=t.call("pty:spawn",t.original.event,{}).id;
  const next=t.makeWin();t.choose(next);
  t.post("pty:write",next.event,old,"no");
  t.handles[0].data("late old");
  assert.equal(t.handles[0].ops.filter(m=>m==="kill").length,1);
  assert.equal(t.sent.length,0);
  t.call("pty:spawn",next.event,{});
  next.wc.emit("render-process-gone");
  assert.equal(t.handles[1].ops.filter(m=>m==="kill").length,1);
  t.call("pty:spawn",next.event,{});
  next.win.emit("closed");
  assert.equal(t.handles[2].ops.filter(m=>m==="kill").length,1);
  const fresh=t.makeWin();t.choose(fresh);
  t.call("pty:spawn",fresh.event,{});
  t.revokeProject();
  t.handles[3].data("not carried after project changes");
  assert.equal(t.handles[3].ops.filter(m=>m==="kill").length,1);
  t.app.emit("before-quit");
  assert.equal(t.call("pty:spawn",fresh.event,{}).id,0);
});

test("one throwing native handle is isolated; exit disposer cannot notify a stale document",()=>{
  const t=setup();t.fake();
  const origin=t.original.event;
  const writer=t.call("pty:spawn",origin,{}).id;
  const resizer=t.call("pty:spawn",origin,{}).id;
  t.handles[0].write=()=>{throw new Error("closed write");};
  t.handles[1].resize=()=>{throw new Error("closed resize");};
  assert.doesNotThrow(()=>t.post("pty:write",origin,writer,"test"));
  assert.doesNotThrow(()=>t.post("pty:resize",origin,resizer,120,30));
  for(const handle of t.handles)assert.equal(handle.ops.filter(m=>m==="kill").length,1);
  // A host-provided validated-project lease can end inside one of the callbacks
  // removed during exit; the exact source frame must be checked after unlinking.
  const retiring=t.call("pty:spawn",origin,{}).id;
  const owner=t.handles.at(-1);
  owner.ops.push=(...xs)=>{if(xs.includes("offData"))t.rotate(); return 0;};
  owner.exit(0);
  assert.ok(retiring>0);
  assert.deepEqual(t.sent,[]);
});

test("Native notifications and window controls are same-document only; old entry has no new check",()=>{
  const t=setup();t.real();
  const note={mode:"always",sessionId:12};
  assert.equal(t.call("app:notifyTask",t.children(),note),false);
  t.post("window:minimize",t.children());
  t.post("window:maximizeToggle",t.children());
  t.post("window:close",t.children());
  assert.deepEqual(t.motions,[]);
  assert.equal(t.call("app:notifyTask",t.original.event,note),true);
  t.rotate();
  t.notifications[0].emit("click");
  assert.deepEqual(t.motions,[]);
  assert.equal(t.call("app:notifyTask",t.original.event,note),true);
  t.notifications[1].emit("click");
  assert.deepEqual(t.sent,[["frame","app:focusSession",12]]);
  assert.equal(t.call("app:notifyTask",t.original.event,note),true);
  t.choose(t.makeWin());
  t.notifications[2].emit("click");
  assert.equal(t.sent.length,1);
  const l=setup({legacy:true});l.real();
  l.post("window:minimize",{});
  assert.equal(l.call("app:notifyTask",{},note),true);
  l.notifications[0].emit("click");
  assert.deepEqual(l.sent,[["wc","app:focusSession",12]]);
});
