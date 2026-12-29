"use strict";
// 不是应用安装或打包。只在 Python 驱动的新目录、一次性端口与内存会话上运行。
const { app, BrowserWindow, ipcMain, session } = require("electron");
const fs=require("node:fs");
const path=require("node:path");
const {fileURLToPath}=require("node:url");
const assert=require("node:assert/strict");
const { petCancellation }=require("../../electron/pet-cancel.cjs");
const profile=process.env.QA_PROFILE, dist=process.env.QA_DIST;
const port=Number(process.env.QA_PORT), sid=Number(process.env.QA_A), tid=Number(process.env.QA_TURN);
const other=Number(process.env.QA_B), live=Number(process.env.QA_LIVE);
assert(profile===path.join(process.cwd(),"profile")&&process.env.USERPROFILE===profile);
assert(Number.isInteger(port)&&port>0&&port<=65535&&[sid,tid,other,live].every(n=>Number.isSafeInteger(n)&&n>0));
for(const key of ["appData","userData","sessionData","temp","crashDumps"])app.setPath(key,profile);
app.disableHardwareAcceleration();
const origin="http://127.0.0.1:"+port;
const report={passed:false,blocked:[],sent:[],version:process.versions.electron,visible:false};
async function run(){
  const isolated=session.fromPartition("qa-pet",{cache:false});
  isolated.setPermissionRequestHandler((_wc,_permission,cb)=>cb(false));
  isolated.setPermissionCheckHandler(()=>false);
  isolated.webRequest.onBeforeRequest((info,done)=>{
    const url=new URL(info.url);
    if(url.protocol==="file:"){
      const file=fileURLToPath(url);
      const rel=path.relative(dist,file);
      if(!rel.startsWith("..")&&!path.isAbsolute(rel))return done({cancel:false});
    }
    if(url.protocol==="data:")return done({cancel:false});
    report.blocked.push(url.protocol);
    done({cancel:true});
  });
  const win=new BrowserWindow({show:false,width:384,height:520,frame:false,
    webPreferences:{session:isolated,contextIsolation:true,sandbox:true,nodeIntegration:false,
      backgroundThrottling:false,preload:path.resolve(__dirname,"../../electron/pet-preload.cjs")}});
  win.webContents.setWindowOpenHandler(()=>({action:"deny"}));
  win.webContents.on("will-navigate",event=>event.preventDefault());
  win.on("show",()=>{report.visible=true;});
  const get=async endpoint=>{
    const res=await fetch(origin+"/api/"+endpoint,{redirect:"error",signal:AbortSignal.timeout(4000)});
    assert.equal(res.status,200);
    return res.json();
  };
  ipcMain.handle("pet:getBoot",()=>({pref:{showCapsule:true,blockOrder:[sid,other],scale:1,showBadge:true,
    blockTheme:"light"},backendPort:0,titles:{},pet:null}));
  ipcMain.handle("pet:snapshot",()=>get("sessions"));
  ipcMain.handle("pet:tasks",(_e,id)=>[sid,other].includes(id)?get("turns/sessions/"+id+"/tasks"):[]);
  for(const key of ["cursorClient","heartbeat","setInteractive"])ipcMain.handle("pet:"+key,()=>null);
  const cancel=petCancellation({getWindow:()=>win,getPort:()=>port,request:(url,init)=>{
    assert.equal(new URL(url).origin,origin);
    report.sent.push([init.method,new URL(url).pathname+new URL(url).search]);
    return fetch(url,init);
  }});
  ipcMain.handle("pet:cancelTurn",async(event,pair)=>{
    const reply=await cancel(event,pair);
    if(reply.ok)report.accepted=reply;
    return reply;
  });
  await win.loadFile(path.join(dist,"pet.html"));
  const evaluate=script=>win.webContents.executeJavaScript(script);
  // 先验证有权限的真实预载也不能通过错会话或空目标停掉另一轮。
  assert.equal((await evaluate("window.petAPI.cancelTurn(null,"+sid+")")).ok,false);
  assert.equal(report.sent.length,0);
  const mismatch=await evaluate("window.petAPI.cancelTurn("+live+","+sid+")");
  assert.equal(mismatch.ok,false);
  assert.equal(mismatch.error,"expired");
  report.crossRejected=true;
  const wait=async check=>{
    const end=Date.now()+6500;
    while(Date.now()<end){if(await check())return;await new Promise(r=>setTimeout(r,40));}
    throw Error("未等到真实桌宠卡片或匹配回执");
  };
  const selector="document.querySelector('.pet-block [data-pet-turn=\""+tid+"\"]')";
  await wait(()=>evaluate("!!"+selector));
  assert.equal(await evaluate(selector+".closest('.pet-block').querySelector('.pet-block-title').innerText.trim()"),"A");
  await evaluate(selector+".click()");
  await wait(()=>!!report.accepted);
  assert.deepEqual(report.accepted,{ok:true,sessionId:sid,turnId:tid});
  assert.equal(report.sent.length,2);
  win.webContents.send("pet:systemResume");
  await wait(()=>evaluate("!!document.querySelector('.pet-block [data-pet-turn=\""+live+"\"]')"));
  assert.equal(await evaluate("!!"+selector),false);
  assert.equal(win.isVisible(),false);
  assert(!report.visible&&!report.blocked.length);
  report.passed=true;
  win.destroy();
}
function end(code,error){
  if(error){report.failure=String(error.message||error).slice(0,220);console.error(report.failure);}
  fs.writeFileSync(path.join(profile,"ui.json"),JSON.stringify(report,null,2),{flag:"wx"});
  app.exit(code);
}
app.on("window-all-closed",()=>{});
app.whenReady().then(run).then(()=>end(0),e=>end(1,e));
