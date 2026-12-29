// 仅打包到独立回归夹具；生产入口不会导入此文件。
const { app, BrowserWindow, session }=require("electron");
const path=require("node:path");
const fs=require("node:fs");
const assert=require("node:assert/strict");
const { run, deadline }=require("./bench-live-replay.cjs");
const root=process.env.REPLAY_ROOT;
const profile=path.join(root,"profile");
fs.mkdirSync(profile,{recursive:true});
app.setPath("userData",profile);
app.setPath("sessionData",profile);

async function renderStream(url,data) {
  const sleep=ms=>new Promise(r=>setTimeout(r,ms));
  const qa=window.QA;
  if (!qa?.seed || !qa.event || !qa.finish) throw Error("缺少统一回放入口");
  if (qa.seed(data)!==2000) throw Error("初始消息数量不符");
  await sleep(900);
  const reader = new URL(location.href).searchParams.get("reader") === "1";
  const flow=document.querySelector(reader ? ".reader-scroll.message-flow" : ".perf-main .message-flow");
  if(!flow) throw Error("未挂载消息流");
  flow.dispatchEvent(new WheelEvent("wheel",{deltaY:-450,bubbles:true}));
  flow.scrollTop-=3500;
  await sleep(600);
  function anchor(){
    const top=flow.getBoundingClientRect().top;
    const node=Array.from(flow.querySelectorAll(".message-flow-virtual-item[data-index]"))
      .find(el=>el.getBoundingClientRect().bottom>top);
    return node && {index:node.dataset.index,offset:node.getBoundingClientRect().top-top};
  }
  const before=anchor();
  let n=0,start=0,last=0,painting=false,frameId=0;
  const intervals=[],tasks=[];
  const observer=new PerformanceObserver(list=>tasks.push(...list.getEntries().map(t=>t.duration)));
  function frame(){
    if(!painting)return;
    const now=performance.now();
    intervals.push(now-last); last=now;
    frameId=requestAnimationFrame(frame);
  }
  let done,bad;
  window.qaDone=new Promise((ok,fail)=>{done=ok;bad=fail});
  const ws=new WebSocket(url);
  return new Promise((ready,reject)=>{
    const fail=e=>{reject(e);bad(e);ws.close()};
    ws.onerror=()=>fail(Error("渲染器 WS 错误"));
    ws.onopen=()=>ws.send(JSON.stringify({event:"sync.request",payload:{last_seq:0}}));
    ws.onmessage=async evt=>{
      try{
        const {event,payload}=JSON.parse(evt.data);
        if(event==="sync.response"){ready(true);return}
        if(event==="token.delta"||event==="tool.result"){
          if(!n){
            if(PerformanceObserver.supportedEntryTypes.includes("longtask"))observer.observe({type:"longtask"});
            painting=true;start=last=performance.now();frameId=requestAnimationFrame(frame);
          }
          const at_ms=data.events[n].at_ms;
          qa.event({seq:++n,at_ms,event,payload});
        }
        if(event==="session.completed"){
          const duration=performance.now()-start;
          painting=false;cancelAnimationFrame(frameId);observer.disconnect();
          ws.close();
          const result=await qa.finish();
          await sleep(450);
          const after=anchor();
          intervals.sort((a,b)=>a-b);
          done({...result,events:n,duration,frames:intervals.length,visibility:document.visibilityState,
            fps:1000*intervals.length/duration,p95:intervals[Math.floor(.95*intervals.length)],
            max:intervals.at(-1),longTasks:tasks.length,longFrames:intervals.filter(ms=>ms>50).length,
            mounted:flow.querySelectorAll(".message-flow-virtual-item").length,
            overflow:flow.scrollWidth-flow.clientWidth,before,after,
            drift:before&&after&&before.index===after.index?Math.abs(before.offset-after.offset):null});
        }
      }catch(e){fail(e)}
    };
  });
}

async function bench(){
  assert.equal(app.isPackaged,true);
  const entry=path.join(process.resourcesPath,"frontend/performance.html");
  let permitted="";
  session.defaultSession.webRequest.onBeforeRequest((r,cb)=>{
    cb({cancel:!(/^(file|blob|data):/.test(r.url)||r.url===permitted)});
  });
  const win=new BrowserWindow({show:false,width:1440,height:925,
    webPreferences:{offscreen:true,sandbox:true,nodeIntegration:false,contextIsolation:true,backgroundThrottling:false}});
  win.webContents.setFrameRate(60);
  win.webContents.on("paint",()=>{});
  win.webContents.setWindowOpenHandler(()=>({action:"deny"}));
  win.webContents.on("will-navigate",e=>e.preventDefault());
  const js=src=>deadline(win.webContents.executeJavaScript(src),"渲染进程");
  const reader = process.env.REPLAY_READER === "1";
  await win.loadFile(entry, reader ? {query:{reader:"1"}} : {});
  await new Promise(resolve=>setTimeout(resolve,900));
  const summary=await run(path.join(process.resourcesPath,"bench-rs.exe"),root,{
    async prepare(url,data) {
      permitted=url;
      await js("("+renderStream.toString()+")("+JSON.stringify(url)+","+JSON.stringify(data)+")");
    },
    async finish(){return js("window.qaDone")},
  });
  const ui=summary.ui;
  const passed=ui.events===714&&ui.matches&&ui.ordered&&ui.finalDigest===summary.afterRestart&&
    ui.eventDigest===summary.eventDigest&&ui.digest===summary.digest&&ui.counts.final===2002&&
    ui.drift!==null&&ui.drift<=1&&ui.overflow<=1&&ui.frames>=120&&ui.p95<=33.4;
  return {passed,packaged:app.isPackaged,electron:process.versions.electron,entry:reader?"performance.html?reader=1":"performance.html",...summary};
}
function complete(result) {
  fs.writeFileSync(path.join(root,"package-result.json"),JSON.stringify(result,null,2)+"\n");
  app.exit(result.passed?0:1);
}
app.whenReady().then(bench).then(complete).catch(e=>complete({passed:false,error:String(e.stack||e).slice(0,700)}));
