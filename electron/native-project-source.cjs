"use strict";
const {randomBytes}=require("node:crypto");

const maxFrame=8192;
const nonce=/^[a-f0-9]{32}$/;
const digest=/^[a-f0-9]{64}$/;
function localRoot(value){
  if(typeof value!=="string"||Buffer.byteLength(value,"utf8")>4096||
      /[\x00-\x1f\x7f-\x9f/]/.test(value)|| !/^[A-Za-z]:\\[^\\]/.test(value))return false;
  const parts=value.slice(3).split("\\");
  return parts.length<=64&&parts.every(p=>p&&p!=="."&&p!==".."&&!/[.: ]$/.test(p)&&!p.includes(":"));
}
function decodeReply(bytes,id){
  const data=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));
  if(!data||Array.isArray(data)||data.event!=="project_root_probe"||data.request_id!==id)throw Error("unexpected reply");
  const keys=Object.keys(data).sort().join(",");
  if((data.status==="unavailable"||data.status==="not_matched")&&keys==="event,request_id,status")return null;
  if(keys!=="event,project_id,request_id,root_fingerprint,status"||data.status!=="matched"||
     !Number.isSafeInteger(data.project_id)||data.project_id<=0||
     typeof data.root_fingerprint!=="string"||!digest.test(data.root_fingerprint))throw Error("invalid reply");
  return Object.freeze({projectId:data.project_id,fingerprint:data.root_fingerprint});
}

function sealedReceipt(bytes,id){
  const text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);
  // This fixed vocabulary never needs escapes or a colon in a key/value.
  // With the exact four parsed keys this also rejects duplicate JSON keys.
  if(text.includes("\\")||(text.match(/:/g)?.length??0)!==4)return false;
  const data=JSON.parse(text);
  return !!data&&Object.keys(data).sort().join(",")==="event,request_id,status,version"&&
    data.event==="host_shutdown"&&data.version===1&&data.request_id===id&&data.status==="sealed";
}

// The already verified child's inherited channel. Only the existing project
// observation and a one-way retirement toward that same process are supported.
function projectSourcePipe(child,{newId=()=>randomBytes(16).toString("hex"),timeoutMs=4500,onUnavailable,
    projectEnabled=true,shutdownProof}={}){
  let current=null,retirement=null,retired=false,tail=Buffer.alloc(0),closed=false;
  const {stdin,stdout}=child;
  if(!stdin||!stdout)throw Error("未建立目录核验通道");
  function end(req,receipt){
    if(current!==req)return;
    current=null;
    clearTimeout(req.timer);
    req.signal?.removeEventListener("abort",req.abort);
    if(!req.abandoned)req.resolve(receipt);
  }
  function close(){
    if(closed)return;
    closed=true;
    if(current)end(current,null);
    if(retirement){retirement.resolve(false);retirement=null;}
    tail=Buffer.alloc(0);
    stdout.off("data",receive);
    child.off("exit",processExit);
    child.off("close",processClose);
    child.off("error",close);
    // Leave stream error listeners attached: an already queued EPIPE cannot
    // become a process-level unhandled error during shutdown.
    try{if(!stdin.destroyed)stdin.destroy();}
    finally{try{onUnavailable?.();}catch{}}
  }
  function receive(chunk){
    if(closed)return;
    const bytes=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
    if(bytes.length===0)return;
    if((!current&&!retirement)||retirement?.sealed||tail.length+bytes.length>maxFrame+1){close();return;}
    tail=Buffer.concat([tail,bytes]);
    const lf=tail.indexOf(10);
    if(lf<0)return;
    if(lf!==tail.length-1||lf===0){close();return;}
    const line=tail.subarray(0,lf);
    tail=Buffer.alloc(0);
    try{
      if(retirement){
        if(!sealedReceipt(line,retirement.id)){close();return;}
        retirement.sealed=true;
      }else end(current,decodeReply(line,current.id));
    }catch{close();}
  }
  function processExit(){if(!retired)close();}
  function processClose(code,signal){
    // "exit" may precede buffered stdout. "close" is for this exact Child
    // after stdio closes; a seal receipt isn't itself a completed drain.
    if(retirement?.sealed&&code===0&&signal===null&&child.exitCode===0&&child.signalCode===null){
      retirement.resolve(true);
      retirement=null;
    }
    close();
  }
  function outputEnded(){if(!retirement?.sealed)close();}
  function inputClosed(){if(!retired)close();}
  child.once("exit",processExit);
  child.once("close",processClose);
  child.on("error",close);
  stdout.once("end",outputEnded);
  stdout.once("close",outputEnded);
  stdout.on("error",close);
  stdin.on("error",close);
  stdin.once("close",inputClosed);
  stdout.on("data",receive);
  function connected(){
    return !closed&&!retired&&!stdout.destroyed&&!stdin.destroyed&&stdin.writable&&
      child.exitCode===null&&child.signalCode===null;
  }
  // An abandoned probe still owns its physical lane until its exact reply
  // is drained. Do not advertise readiness just because the pipe is connected.
  function available(){return projectEnabled&&connected()&&!current;}
  function supportsHostShutdown(){return connected()&&typeof shutdownProof==="string"&&digest.test(shutdownProof);}
  function beginHostShutdown(){
    // A cancelled project picker can still have a physical frame outstanding.
    // Never queue a shutdown operation behind it or replay any request.
    if(!supportsHostShutdown()||current)return null;
    const id=newId();
    if(typeof id!=="string"||!nonce.test(id))return null;
    retired=true;
    const data=JSON.stringify({op:"host_shutdown",version:1,request_id:id,proof:shutdownProof})+"\n";
    return new Promise(resolve=>{
      retirement={id,resolve,sealed:false};
      try{stdin.write(data,error=>{if(error)close();});}
      catch{close();}
    });
  }
  function probe(root,signal){
    if(!available()||current||signal?.aborted||!localRoot(root))return Promise.resolve(null);
    const id=newId();
    if(typeof id!=="string"||!nonce.test(id))return Promise.resolve(null);
    const data=JSON.stringify({op:"project_root_probe",request_id:id,root})+"\n";
    if(Buffer.byteLength(data,"utf8")>maxFrame+1)return Promise.resolve(null);
    return new Promise(resolve=>{
      const req={id,resolve,signal,abandoned:false};
      req.abort=()=>{
        if(current!==req||req.abandoned)return;
        // Do not cancel arbitrary work or send a new op. Drain only this reply;
        // it cannot authorize this or a subsequent request.
        req.abandoned=true;
        resolve(null);
      };
      current=req;
      req.timer=setTimeout(close,timeoutMs);
      signal?.addEventListener("abort",req.abort,{once:true});
      try{stdin.write(data,error=>{if(error)close();});}
      catch{close();}
    });
  }
  return {available,connected,probe,supportsHostShutdown,beginHostShutdown,close};
}

function watchOwner(win,abort){
  const wc=win.webContents;
  const top=(event,_url,legacySame,legacyMain)=>{
    if((event.isMainFrame??legacyMain)!==false&&(event.isSameDocument??legacySame)!==true)abort();
  };
  const listeners=[["did-start-navigation",top],["will-navigate",top],["will-redirect",top],
    ["did-navigate",abort],["destroyed",abort],["render-process-gone",abort]];
  for(const [name,fn] of listeners)wc.on(name,fn);
  win.once("closed",abort);
  return ()=>{
    for(const [name,fn] of listeners)wc.removeListener(name,fn);
    win.removeListener("closed",abort);
  };
}

// Native-only advisory state. No API returns this record to a renderer.
// A trusted host consumer must explicitly opt in at construction; the product
// currently doesn't. Even then a binding permits only a fresh private read.
function nativeProjectSource({dialog,capture,probe,available=()=>true,now=()=>performance.now(),
    enableReadOnlyBinding=false}){
  const ttl=120_000;
  const bindings=enableReadOnlyBinding===true?new WeakMap():null;
  let active=null,verified=null,disposed=false;
  function forget(record=verified){
    if(!record||verified!==record)return;
    verified=null;
    if(record.readOnlyToken)bindings.delete(record.readOnlyToken);
    clearTimeout(record.timer);
    try{record.unwatch?.();}catch{}
  }
  function invalidate(){
    forget();
    active?.abort();
  }
  function remember(win,root,receipt,lease){
    forget();
    const record={win,root,receipt,lease,until:now()+ttl};
    record.unwatch=watchOwner(win,()=>forget(record));
    verified=record;
    record.timer=setTimeout(()=>forget(record),ttl);
    record.timer.unref?.();
    if(bindings){
      // No serializable credential or closure over a path/record. Only this
      // factory's private map can recognize the frozen function identity.
      const token=Object.freeze(()=>{});
      bindings.set(token,record);
      record.readOnlyToken=token;
    }
    return record;
  }
  const matches=(check,previous)=>check?.projectId===previous.projectId&&check.fingerprint===previous.fingerprint;
  const live=(record,win)=>!!record&&verified===record&&record.win===win&&record.lease()&&now()<record.until;

  async function scoped(win,work,noticeOnFailure=true){
    if(disposed||active)return;
    let lease;
    try{lease=capture(win);}catch{return;}
    if(!lease)return;
    const controller=new AbortController();
    active=controller;
    const signal=controller.signal,abort=()=>controller.abort();
    const current=()=>!disposed&&!signal.aborted&&lease();
    let unwatch=()=>{};
    async function notice(message){
      if(current())await dialog.showMessageBox(win,{type:"info",message,buttons:["好"],signal,noLink:true});
    }
    try{
      unwatch=watchOwner(win,abort);
      if(current())return await work({current,notice,lease,signal});
    }catch{
      if(noticeOnFailure)try{await notice("无法完成目录核验。未授予任何权限。");}catch{}
    }finally{
      try{unwatch();}catch{}
      if(active===controller)active=null;
    }
  }

  function choose(win){
    return scoped(win,async({current,notice,lease,signal})=>{
      // A new picker replaces old state even if the user then cancels.
      forget();
      const unavailable="目录核验通道当前不可用。未授予任何权限。";
      if(!available()){await notice(unavailable);return;}
      const chosen=await dialog.showOpenDialog(win,{title:"选择已登记的项目目录",
        properties:["openDirectory","dontAddToRecent"]});
      if(!current()||chosen.canceled)return;
      const root=chosen.filePaths?.length===1?chosen.filePaths[0]:undefined;
      if(!localRoot(root)){await notice("无法核对这个项目目录。未授予任何权限。");return;}
      if(!available()){await notice(unavailable);return;}
      const first=await probe(root,signal);
      if(!current())return;
      if(!first){await notice("未能确认目录属于当前资料库中的唯一活跃项目。未授予任何权限。");return;}
      const choice=await dialog.showMessageBox(win,{type:"question",message:"确认核验这个项目目录？",
        detail:root+"\n这里只核验，不会切换项目、打开目录内容或授权终端。",
        buttons:["确认核验","取消"],defaultId:1,cancelId:1,noLink:true,signal});
      if(!current()||choice.response!==0)return;
      const final=await probe(root,signal);
      if(!current())return;
      if(!available()||!matches(final,first)){
        await notice("项目或目录已变动，或无法再次核验。未授予任何权限。");
        return;
      }
      const remembered=remember(win,root,final,lease);
      try{await notice("已核验：此目录对应当前资料库中的一个活跃项目。未授予任何权限。");}
      finally{if(!current())forget(remembered);}
    });
  }
  function show(win){
    return scoped(win,async({current,notice,signal})=>{
      const record=verified;
      if(!available()){
        forget(record);
        await notice("目录核验通道当前不可用。未授予任何权限。");
        return;
      }
      const none="本窗口没有有效的目录核验记录。请从菜单重新核验。";
      if(!live(record,win)){
        forget(record);
        await notice(none);
        return;
      }
      let fresh;
      try{fresh=await probe(record.root,signal);}catch{/* uncertainty fails closed */}
      if(!current())return;
      if(!available()||!live(record,win)||!matches(fresh,record.receipt)){
        forget(record);
        await notice("本窗口的目录核验已失效或无法回读。请重新核验。");
        return;
      }
      // It was checked again now, without refreshing the original expiry.
      await notice("本窗口最近一次核验的目录与项目刚刚复核仍一致。未授予任何权限。");
    });
  }
  const result={choose,show,invalidate,dispose(){disposed=true;invalidate();}};
  if(bindings){
    function bound(token,win){
      const record=bindings.get(token);
      return !disposed&&live(record,win)?record:null;
    }
    result.readOnlyBinding=Object.freeze({
      acquire(win){
        const token=verified?.readOnlyToken;
        return !active&&available()&&token&&bound(token,win)?token:null;
      },
      async observe(token,win){
        const record=bound(token,win);
        if(!record||!available())return null;
        const projectId=await scoped(win,async({current,signal})=>{
          if(!available()||bound(token,win)!==record)return;
          let fresh;
          try{fresh=await probe(record.root,signal);}catch{/* fail closed */}
          if(!current()||bound(token,win)!==record)return;
          if(!available()||!matches(fresh,record.receipt)){forget(record);return;}
          return fresh.projectId;
        },false);
        // This is a point-in-time identifier, not a path, handle, lease
        // extension or a capability for any other operation.
        return projectId&&available()&&bound(token,win)===record?Object.freeze({projectId}):null;
      },
    });
  }
  return result;
}
module.exports={projectSourcePipe,nativeProjectSource};
