"use strict";
// This module runs only through native-decisions with a fresh isolated Rust profile.
// It never launches a JVM, browser target, shell, external app, or model.
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {setTimeout:delay}=require("node:timers/promises");
const rebuild="/api/symbol-index/rebuild";
const area="[data-native-background]";
const start="[data-native-background-start]:not(:disabled):not([aria-disabled=true])";
const stop="[data-native-background-stop]:not(:disabled):not([aria-disabled=true])";
const draft=".native-composer textarea";
const debugPrefix="/api/debug/";
const eventNames=new Set(["bg.process.started","bg.process.exited"]);
const shellPattern=/^idx-[0-9a-f]{32}$/;

function syntheticFiles(dir){
  assert(path.isAbsolute(dir)&&path.basename(dir)==="managed-symbol-source");
  for(let i=0;i<1280;i++){
    const body=Array.from({length:82},(_,n)=>"export function fixture_"+i+"_"+n+"(x:number){return x+"+n+";}\n").join("");
    fs.writeFileSync(path.join(dir,"fixture_"+i+".ts"),body,{flag:"wx"});
  }
}
function recorder(win){
  const cd=win.webContents.debugger,paths=new Map(),posts=new Set(),recv=[],http=new Map();
  const listener=(_event,verb,p)=>{
    if(verb==="Network.webSocketCreated"){
      const path=new URL(p.url).pathname;
      if(/^\/ws\/sessions\/\d+$/.test(path))paths.set(p.requestId,path);
    }else if(verb==="Network.webSocketFrameReceived"&&paths.has(p.requestId)){
      if(p.response.payloadData.length>16000)return;
      let event;
      try{event=JSON.parse(p.response.payloadData);}catch{return;}
      if(!eventNames.has(event.event))return;
      const proto=event.payload;
      if(proto&&Number.isSafeInteger(proto.session_id)&&shellPattern.test(proto.shell_id))
        recv.push({name:event.event,...{session:proto.session_id,shell:proto.shell_id},socket:paths.get(p.requestId),
          kind:proto.kind,code:Object.hasOwn(proto,"returncode")?proto.returncode:undefined});
    }else if(verb==="Network.requestWillBeSent"&&p.request.method==="POST"){
      const file=new URL(p.request.url).pathname;
      if(file===rebuild||/^\/api\/sessions\/\d+\/bg-processes\/[^/]+\/stop$/.test(file))posts.add(p.requestId);
    }else if(verb==="Network.responseReceived"&&posts.has(p.requestId)){
      const file=new URL(p.response.url).pathname;
      if(file===rebuild||/^\/api\/sessions\/\d+\/bg-processes\/[^/]+\/stop$/.test(file))
        http.set(p.requestId,{id:p.requestId,path:file,status:p.response.status,done:false});
    }else if(verb==="Network.loadingFinished"&&http.has(p.requestId))http.get(p.requestId).done=true;
  };
  return {
    recv,http,
    async attach(){
      cd.attach("1.3");cd.on("message",listener);
      await cd.sendCommand("Network.enable");
    },
    done(){
      cd.removeListener("message",listener);
      if(cd.isAttached())cd.detach();
    },
    async body(request){
      const out=await cd.sendCommand("Network.getResponseBody",{requestId:request.id});
      assert(!out.base64Encoded,"expected JSON response");
      return JSON.parse(out.body);
    }
  };
}
async function until(fn,label,ms=6500){
  const end=Date.now()+ms;
  while(Date.now()<end){
    const r=await fn();
    if(r!==undefined&&r!==false)return r;
    await delay(45);
  }
  throw Error("not observed: "+label);
}
async function verify({evalUi,check,typeInto,api,trace,ids,result}){
  const a=ids.managed,b=ids.other;
  const select=".desk-task[data-session-id='"+a+"'] .desk-open";
  const locator=s=>"document.querySelector("+JSON.stringify(s)+")";
  const click=async(s)=>evalUi(locator(s)+".click()");
  const seen=(frame,kind)=>frame.name==="bg.process."+kind&&frame.session===a&&frame.socket==="/ws/sessions/"+a;
  const endpoint=id=>"sessions/"+id+"/bg-processes";
  const reads=()=>result.responses.filter(r=>r[0]==="GET"&&r[1]==="/api/"+endpoint(a)&&r[2]===200);
  const stopA=id=>endpoint(a)+"/"+id+"/stop";
  await check("fixture-owner-listed","!!"+locator(select));
  await click(select);
  await check("fixture-owner-visible","!!document.querySelector('.native-chat .ntr-flow[aria-busy=false]')");
  assert.deepEqual((await api("GET",endpoint(a))).items,[]);
  assert.deepEqual((await api("GET",endpoint(b))).items,[]);
  assert.deepEqual(await api("GET","turns/sessions/"+a),[]);
  assert.deepEqual(await api("GET","turns/sessions/"+b),[]);
  await typeInto(draft,"本轮不发送的合成草稿");
  await click(".wc-slot-panel button");
  await check("fixture-task-summary","!!"+locator('.rp-launch [data-panel-key="task-summary"]'));
  await click('.rp-launch [data-panel-key="task-summary"]');
  await check("fixture-background-list","!!"+locator(area));
  await until(()=>reads().length>0,"real owner task list");
  await check("fixture-symbol-rebuild","!!"+locator(start));
  await click(start);
  const started=await until(()=>trace.recv.find(e=>seen(e,"started")),"real started WS");
  const shell=started.shell;
  assert.equal(started.kind,"symbol-index");
  const submit=await until(()=>[...trace.http.values()].find(e=>e.path===rebuild&&e.done),"real rebuild HTTP");
  assert.equal(submit.status,200);
  assert.equal((await trace.body(submit)).shell_id,shell);
  const live=(await api("GET",endpoint(a))).items;
  assert(live.some(row=>row.shell_id===shell&&row.session_id===a&&row.kind==="symbol-index"&&row.turn_id===null&&row.phase==="process"&&Number.isFinite(row.elapsed)),
    "real worker did not stay in the owner list long enough");
  assert((await api("GET",endpoint(b))).items.every(row=>row.shell_id!==shell));
  const foreign=await api("POST",endpoint(b)+"/"+shell+"/stop",undefined,404);
  assert(foreign.error&&!foreign.stopped,"other session must not stop an owned task");
  result.checks.push("started-ws-owner-list-and-foreign-404");
  const out="/api/"+stopA(shell);
  await check("fixture-stop-enabled","!!"+locator(stop));
  // Both gestures happen before the next render; only one write can escape.
  await evalUi("(()=>{const b="+locator(stop)+";b.focus();b.click();b.click();})()");
  const stopped=await until(()=>[...trace.http.values()].find(e=>e.path===out&&e.done),"real stop HTTP");
  assert.equal(stopped.status,200);
  const terminal=await trace.body(stopped);
  assert.equal(terminal.ok,true);
  assert.equal(terminal.stopped,true,"no positive claim for a naturally exited worker");
  assert.equal(terminal.phase,"process");
  assert.equal(terminal.returncode,0x2a11,"queued cancellation does not prove a real worker exit");
  const event=await until(()=>trace.recv.find(e=>seen(e,"exited")&&e.shell===shell),"real exit WS");
  assert.equal(event.kind,"symbol-index");
  assert.equal(event.code,terminal.returncode);
  await check("fixture-row-disappears","!"+locator("[data-native-background-stop]"));
  await check("fixture-focus-after-removal","document.activeElement?.matches(\"[data-native-background] .ni-bg-head strong\")");
  assert(!(await api("GET",endpoint(a))).items.some(row=>row.shell_id===shell));
  const gone=await api("POST",stopA(shell),undefined,404);
  assert(gone.error&&!gone.stopped);
  await check("fixture-draft-stays",locator(draft)+"?.value==='本轮不发送的合成草稿'");
  for(const sid of [a,b]){
    assert.deepEqual(await api("GET","turns/sessions/"+sid),[]);
    assert(!(await api("GET","turns/sessions/"+sid+"/messages/page")).items.some(m=>m.sender_type==="user"));
  }
  assert.equal(result.responses.filter(r=>r[0]==="POST"&&r[1]===out).length,1);
  assert(!result.responses.some(r=>r[0]==="POST"&&r[1]==="/api/turns"));
  assert.equal(result.calls,0);
  result.checks.push("managed-owned-worker-stopped","expired-stop-404","no-send-or-new-turn-on-managed-stop");
  // Boundary only: settings can be read but opening the inspector cannot attach to a process or run expressions.
  const panel=".ni-frame:not([hidden]) .ni-debug";
  const before=result.responses.filter(r=>r[1].startsWith(debugPrefix)).length;
  await click(".rp-anchor button");
  const entry="[role=option],.n-dropdown-option";
  await check("debug-menu","Array.from(document.querySelectorAll("+JSON.stringify(entry)+")).some(e=>e.innerText.trim()==='调试')");
  await evalUi("Array.from(document.querySelectorAll("+JSON.stringify(entry)+")).find(e=>e.innerText.trim()==='调试').click()");
  await check("debug-boundary","!!"+locator(panel)+"&&/暂不支持|尚不支持|未启用/.test("+locator(panel)+".innerText)");
  await until(()=>result.responses.filter(r=>r[1].startsWith(debugPrefix)).length>before,"debug settings read");
  const debug=result.responses.filter(r=>r[1].startsWith(debugPrefix)).slice(before);
  assert(debug.every(r=>r[0]==="GET"&&r[1]==="/api/debug/settings"&&r[2]===200),"unexpected live debugger action");
  result.checks.push("debug-settings-only-not-a-live-debugger");
}
module.exports={syntheticFiles,recorder,verify};

