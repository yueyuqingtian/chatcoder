"use strict";
const assert=require("node:assert/strict");
const test=require("node:test");
const {EventEmitter}=require("node:events");
const {projectSourcePipe,nativeProjectSource}=require("./native-project-source.cjs");

const local="D:\\fixture\\project";
const digest="a".repeat(64);
const matched={projectId:7,fingerprint:digest};
function fakeChild({onUnavailable}={}){
  const writes=[];
  const stdout=new EventEmitter(),stdin=Object.assign(new EventEmitter(),{
    writable:true,destroyed:false,write(raw,cb){writes.push(JSON.parse(raw));cb();},
    destroy(){this.destroyed=true;this.emit("close");},
  });
  const child=Object.assign(new EventEmitter(),{stdout,stdin,signalCode:null,exitCode:null});
  let next=0;
  const pipe=projectSourcePipe(child,{newId:()=>((++next).toString(16).padStart(32,"0")),onUnavailable});
  function reply(index,data={}){
    const message={event:"project_root_probe",request_id:writes[index].request_id,status:"matched",
      project_id:7,root_fingerprint:digest,...data};
    const raw=Buffer.from(JSON.stringify(message)+"\n");
    stdout.emit("data",raw.subarray(0,13));
    stdout.emit("data",raw.subarray(13));
  }
  return {writes,stdout,child,pipe,reply};
}
test("fixed inherited request, bounded shape and exact reply; no other operation is accepted",async t=>{
  const f=fakeChild();t.after(f.pipe.close);
  assert.equal(await f.pipe.probe("\\\\shared\\project"),null);
  assert.equal(await f.pipe.probe("D:\\temp\\..\\unknown"),null);
  assert.equal(await f.pipe.probe("D:/fixture/project"),null);
  assert.equal(await f.pipe.probe("D:\\fixture\\project\u0085"),null);
  assert.equal(await f.pipe.probe("D:\\"+"a".repeat(5000)),null);
  assert.equal(f.writes.length,0);
  const waiting=f.pipe.probe(local);
  assert.deepEqual(f.writes[0],{op:"project_root_probe",request_id:"1".padStart(32,"0"),root:local});
  assert.equal(await f.pipe.probe(local),null);
  f.reply(0);
  assert.deepEqual(await waiting,matched);
  const pending=f.pipe.probe(local);
  f.reply(1,{request_id:"a".repeat(32)});
  assert.equal(await pending,null);
  assert.equal(f.pipe.available(),false);
});

test("abort cannot apply an ACK to a new request; child exit closes the channel",async t=>{
  const f=fakeChild();t.after(f.pipe.close);
  const stop=new AbortController();
  const first=f.pipe.probe(local,stop.signal);
  stop.abort();
  assert.equal(await first,null);
  assert.equal(await f.pipe.probe(local),null); // same request still owns the lane until its ACK
  f.reply(0);
  const second=f.pipe.probe(local);
  f.reply(1);
  assert.deepEqual(await second,matched);
  const third=f.pipe.probe(local);
  f.child.signalCode="SIGTERM";f.child.emit("exit");
  assert.equal(await third,null);
  assert.equal(f.pipe.available(),false);
});

function dialogs({receipts=[matched,matched],response=0,select,available,readProbe,now}={}){
  const wc=new EventEmitter(),win=Object.assign(new EventEmitter(),{webContents:wc});
  const notes=[],roots=[],calls=[];
  let authorized=true;
  const action=nativeProjectSource({
    available,now,
    capture:candidate=>candidate===win&&authorized?()=>authorized:undefined,
    probe:async(root,signal)=>{if(!signal.aborted)roots.push(root);return readProbe?readProbe(root,signal):receipts.shift();},
    dialog:{
      async showOpenDialog(owner,options){
        calls.push([owner,options]);
        return select?select():{canceled:false,filePaths:[local]};
      },
      async showMessageBox(owner,options){
        assert.equal(owner,win);
        assert.equal(options.signal.aborted,false);
        notes.push(options);
        return {response};
      },
    },
  });
  return {win,wc,action,notes,roots,calls,release:()=>authorized=false};
}
test("only one explicit native action and a second identical probe can report a read-only result",async ()=>{
  const f=dialogs();
  await f.action.choose({});
  assert.equal(f.calls.length,0);
  await Promise.all([f.action.choose(f.win),f.action.choose(f.win)]);
  assert.equal(f.calls.length,1);
  assert.deepEqual(f.calls[0][1].properties,["openDirectory","dontAddToRecent"]);
  assert.deepEqual(f.roots,[local,local]);
  assert.match(f.notes.at(-1).message,/已核验/);
  assert.match(f.notes.at(-1).message,/未授予/);
  const changed=dialogs({receipts:[matched,{projectId:8,fingerprint:digest}]});
  await changed.action.choose(changed.win);
  assert.match(changed.notes.at(-1).message,/变动/);
  const cancel=dialogs({response:1});
  await cancel.action.choose(cancel.win);
  assert.deepEqual(cancel.roots,[local]);
  const unavailable=dialogs({available:()=>false});
  await unavailable.action.choose(unavailable.win);
  assert.equal(unavailable.calls.length,0);
  assert.match(unavailable.notes[0].message,/通道当前不可用/);
});

test("no initial status; a status read re-probes and never renews the original two-minute expiry",async t=>{
  let clock=0;
  const f=dialogs({receipts:[matched,matched,matched],now:()=>clock});t.after(f.action.dispose);
  assert.equal(await f.action.show(f.win),undefined);
  assert.match(f.notes.at(-1).message,/没有有效/);
  assert.equal(f.roots.length,0);
  await f.action.choose(f.win);
  clock=119_000;
  assert.equal(await f.action.show(f.win),undefined);
  assert.match(f.notes.at(-1).message,/复核仍一致/);
  assert.deepEqual(f.roots,[local,local,local]);
  clock=120_000;
  await f.action.show(f.win);
  assert.match(f.notes.at(-1).message,/没有有效/);
  assert.equal(f.roots.length,3);
  assert.equal(f.notes.at(-1).detail,undefined);
});

test("drift, native navigation, retried-and-cancelled picker, and transport death discard only advisory state",async t=>{
  const drift=dialogs({receipts:[matched,matched,{projectId:7,fingerprint:"b".repeat(64)}]});
  t.after(drift.action.dispose);
  await drift.action.choose(drift.win);
  await drift.action.show(drift.win);
  assert.match(drift.notes.at(-1).message,/已失效/);
  await drift.action.show(drift.win);
  assert.match(drift.notes.at(-1).message,/没有有效/);
  assert.equal(drift.roots.length,3);
  let first=true;
  const nav=dialogs({select:()=>first?(first=false,{canceled:false,filePaths:[local]}):{canceled:true,filePaths:[]}});
  t.after(nav.action.dispose);
  await nav.action.choose(nav.win);
  await nav.action.choose(nav.win);
  await nav.action.show(nav.win);
  assert.equal(nav.roots.length,2);
  assert.match(nav.notes.at(-1).message,/没有有效/);
  const death=dialogs();
  t.after(death.action.dispose);
  await death.action.choose(death.win);
  const pipe=fakeChild({onUnavailable:death.action.invalidate});t.after(pipe.pipe.close);
  pipe.child.emit("exit");
  await death.action.show(death.win);
  assert.match(death.notes.at(-1).message,/没有有效/);
  const reload=dialogs();
  t.after(reload.action.dispose);
  await reload.action.choose(reload.win);
  reload.wc.emit("did-start-navigation",{isMainFrame:true,isSameDocument:false});
  await reload.action.show(reload.win);
  assert.equal(reload.roots.length,2);
  assert.match(reload.notes.at(-1).message,/没有有效/);
});

test("invalidation cancels status during re-probe and stale callback cannot recreate it",async t=>{
  let n=0,answer,marked;
  const f=dialogs({readProbe:(_root,signal)=>{
    if(++n<=2)return matched;
    marked=signal;
    return new Promise(resolve=>answer=resolve);
  }});
  t.after(f.action.dispose);
  await f.action.choose(f.win);
  const pending=f.action.show(f.win);
  const prior=f.notes.length;
  f.action.invalidate();
  assert.equal(marked.aborted,true);
  answer(matched);
  await pending;
  assert.equal(f.notes.length,prior);
  await f.action.show(f.win);
  assert.match(f.notes.at(-1).message,/没有有效/);
  assert.equal(f.roots.length,3);
});

test("a late folder dialog result after navigation never starts the probe",async ()=>{
  let returnFolder;
  const f=dialogs({select:()=>new Promise(resolve=>returnFolder=resolve)});
  const waiting=f.action.choose(f.win);
  f.wc.emit("did-start-navigation",{isMainFrame:true,isSameDocument:false});
  returnFolder({canceled:false,filePaths:[local]});
  await waiting;
  assert.equal(f.roots.length,0);
  assert.equal(f.notes.length,0);
  assert.equal(f.wc.listenerCount("did-start-navigation"),0);
});
