"use strict";
// plan-co2d-1 只使用空白临时桌面档案，不读取用户 CLI、浏览器记录、模型与项目。
const electron=require("electron");
const {app,protocol,BrowserWindow,ipcMain}=electron;
const {scheme,mountNative}=require("../electron/native-assets.cjs");
const {createNativeRuntime,origin,sha}=require("../electron/native-runtime.cjs");
const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),http=require("node:http");
const {DatabaseSync}=require("node:sqlite");
const assert=require("node:assert/strict");
const {randomUUID}=require("node:crypto");
const {once}=require("node:events");
const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"chatcoder-co2d-desktop-")));
const output=path.resolve(__dirname,"../ai/co2d");
fs.mkdirSync(output,{recursive:true});
app.setPath("userData",root);
app.setPath("sessionData",root);
protocol.registerSchemesAsPrivileged([scheme]);
for(const arg of ["disable-renderer-backgrounding","disable-backgrounding-occluded-windows","disable-background-timer-throttling"])app.commandLine.appendSwitch(arg);
const delay=ms=>new Promise(ok=>setTimeout(ok,ms));
const exe=path.join(root,"chatcoder-server-rs.exe");
fs.copyFileSync(path.resolve(process.env.COLLAB_TEST_BINARY||"server-rs/target/debug/chatcoder-server-rs.exe"),exe);
const home=path.join(root,"engine");
let runtime,win,calls=0,active=0,peak=0;
const model=http.createServer(async(req,res)=>{
  for await(const _ of req){}
  active++;peak=Math.max(peak,active);calls++;
  try{
    res.writeHead(200,{"Content-Type":"text/event-stream"});
    for(let i=1;i<=270;i++){
      res.write("data: "+JSON.stringify({choices:[{delta:{content:"分析片段 "+i+" "}}]})+"\n\n");
      await delay(18);
    }
    res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  }finally{active--;}
});
async function run(){
  model.listen(0,"127.0.0.1");await once(model,"listening");
  const base="http://127.0.0.1:"+model.address().port+"/v1";
  const options={exe,expected:sha(exe),home,offlineModel:base+"/chat/completions"};
  async function begin(){
    runtime=createNativeRuntime(options);
    const ready=await runtime.start();runtime.capabilities=ready.capabilities;
  }
  await begin();
  async function api(route,body){
    const result=await fetch("http://127.0.0.1:"+runtime.getPort()+"/api/"+route,{
      method:body?"POST":"GET",headers:{Origin:origin,...runtime.headers(),"Content-Type":"application/json"},body:body?JSON.stringify(body):undefined});
    const data=await result.json();
    assert.equal(result.status,200,route+" "+JSON.stringify(data).slice(0,180));
    return data;
  }
  const project=path.join(root,"project");
  fs.mkdirSync(project);
  const pid=(await api("projects",{name:"协作验证",path:project})).id;
  const mid=(await api("models",{name:"local-chat",base_url:base,context_window:64000})).id;
  const room=await api("collaboration/rooms",{contract_version:2,request_id:randomUUID(),project:pid,lead_ref:"m0",title:"工作台联调",default_strategy:"parallel",
    members:["研究","设计","评审","测试"].map((display_name,i)=>({ref:"m"+i,display_name,avatar:String(i),agent:"chatcoder",model:String(mid),access:"readonly"}))});
  const route="collaboration/rooms/"+room.id;
  await runtime.stop();
  const db=new DatabaseSync(path.join(home,"rust-profile/chatcoder.sqlite3"));
  const put=db.prepare("INSERT INTO collaboration_rounds(room_id,prompt,jobs,started,running,mode,plan) VALUES(?,?,?,?,0,'parallel',?)");
  db.exec("BEGIN");
  for(let i=0;i<420;i++){
    const text=i%4===0?"\n\n~~~ts\nconst count = "+i+";\n~~~\n":i%3===0?"\n\n|列|说明|\n|---|---|\n|A|示例|":"\n\n- 检查资料\n- 反馈进度";
    put.run(room.id,"任务 "+i,JSON.stringify(room.members.map(m=>({...m,dispatch:"team-v2",kind:"opinion",state:"done",tools:[],job_id:randomUUID(),text:m.display_name+" 的答复"+text}))),Date.now()-100000+i,JSON.stringify({v2:true,state:"completed",used:0,calls:4,target_member_ids:room.members.map(m=>m.member_id)}));
  }
  db.exec("COMMIT");db.close();
  await begin();
  const cliFile=path.join(root,"中文 程序");
  fs.mkdirSync(cliFile);
  const selected=path.join(cliFile,"codex.exe");
  fs.writeFileSync(selected,"坏文件");
  assert.equal((await runtime.saveCli("codex",selected,"")).status,"invalid");
  assert.equal((await api("settings/global")).collab_codex_path,"");
  // plan-co2d-1 使用专门编译的空程序验证路径传输与条件写，绝不探测或启动所选程序。
  if(process.env.COLLAB_TEST_CLI){
    const {installCollabPicker}=require("../electron/native-collab-picker.cjs");
    const ipc={},owner={isDestroyed:()=>false};
    let choice;
    installCollabPicker({
      ipcMain:{handle:(key,f)=>{ipc[key]=f;}},captureMain:()=>()=>true,mainWindow:()=>owner,
      dialog:{showOpenDialog:async(win,o)=>{
        assert.equal(win,owner);assert.deepEqual(o.properties,["openFile"]);return {filePaths:[choice]};
      }},load:()=>api("settings/global"),save:runtime.saveCli,
    });
    for(const [tool,name] of [["codex","codex"],["antigravity","agy"]]){
      choice=path.join(cliFile,name+".exe");
      fs.copyFileSync(process.env.COLLAB_TEST_CLI,choice);
      const picked=await ipc["collab:chooseProgram"](owner,tool);
      assert.equal(picked.status,"selected",JSON.stringify(picked));
      assert.equal(path.normalize(picked.path),path.normalize(choice));
      const key="collab_"+name+"_path";
      assert.equal((await api("settings/global"))[key],picked.path);
      assert.equal((await runtime.saveCli(tool,"","")).status,"failed");
      assert.equal((await ipc["collab:resetProgram"](owner,tool)).status,"selected");
      assert.equal((await api("settings/global"))[key],"");
    }
    console.log("通过 两种 CLI 中文路径的选择、回读、冲突保护与恢复自动查找");
  }
  const original=await api("settings/global");
  assert.equal(original.collab_handoff_rounds,20);
  ipcMain.handle("backend:getPort",()=>runtime.getPort());
  ipcMain.handle("backend:getNativeCapabilities",()=>runtime.capabilities);
  ipcMain.handle("app:getVersion",()=>require("../package.json").version);
  ipcMain.on("window:chrome-sync-get",e=>{e.returnValue={maximized:false,nativeCorners:true,inset:{}};});
  ipcMain.on("ui-prefs:load",e=>{e.returnValue=null;});
  ipcMain.on("ui-prefs:save",()=>{});
  for(const [k,v] of Object.entries({"window:getGlassActive":false,"plugins:list":[],"cordis:status":{plugins:[]},"pet:getPref":{enabled:false},
    "app:getUpdateState":{state:"idle"},"app:getUpdateSettings":{autoDownload:false},"app:getUpdateChannels":{mode:"auto",effective:"auto",labels:{},report:null},"app:consumeWhatsNew":null}))
    ipcMain.handle(k,()=>v);
  const assets=mountNative({electron,runtime,frontend:path.resolve(__dirname,"../frontend/build/dist")});
  win=new BrowserWindow({show:false,width:1440,height:900,skipTaskbar:true,webPreferences:{
    preload:path.resolve(__dirname,"../electron/preload.cjs"),sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false,additionalArguments:["--chatcoder-isolated-profile"]}});
  win.setOpacity(0);win.setIgnoreMouseEvents(true);win.setFocusable(false);win.showInactive();
  assets.trust(win,"index.html");
  let errs=[];
  win.webContents.on("console-message",e=>{if(e.level==="error")errs.push(e.message.slice(0,160));});
  await win.loadURL(origin+"/index.html");
  const ui=code=>win.webContents.executeJavaScript(code);
  async function until(code){
    for(let n=0;n<120;n++){if(await ui(code))return;await delay(100);}
    throw Error(code+" "+await ui('document.body.innerText.slice(0,500)')+" "+errs.slice(0,4));
  }
  await until('!!document.querySelector(".wb-mode-switch")');
  await ui('document.querySelector(".wb-mode-switch").click()');
  await until('document.querySelectorAll(".mode-switch-option").length===2');
  await ui('document.querySelectorAll(".mode-switch-option")[1].click()');
  await until('!!document.querySelector(".co-sb-room-row .co-sb-hit")');
  await ui('document.querySelector(".co-sb-room-row .co-sb-hit").click()');
  await until('!!document.querySelector(".co2-answer")');
  console.log("已打开隔离协作");
  for(let i=0;i<8;i++){
    const before=await ui('document.querySelectorAll("[data-slot]").length');
    await ui('[...document.querySelectorAll(".co2-log>button")].find(b=>b.textContent.includes("更早"))?.click()');
    await until('document.querySelectorAll("[data-slot]").length>'+before);console.log("分页",before);
  }
  const loaded=await ui('document.querySelectorAll("[data-slot]").length');
  assert.equal(loaded,420);
  const body={contract_version:2,request_id:randomUUID(),generation:room.generation,roster_rev:room.roster_rev,strategy:"parallel",prompt:"并发分析",
    target_member_ids:room.members.map(m=>m.member_id),bindings:room.members.map(({member_id,binding_revision})=>({member_id,binding_revision}))};
  let peakRendererKB=0;
  const mem=setInterval(()=>{
    for(const x of app.getAppMetrics())if(x.type==="Tab")peakRendererKB=Math.max(peakRendererKB,x.memory.workingSetSize);
  },300);
  const job=await api(route+"/send",body);
  console.log("四路任务",job.id);
  const timing=await Promise.race([delay(15000).then(()=>{throw Error("等待隐藏窗口帧超时");}),ui('new Promise(resolve=>{const flow=document.querySelector(".co2-chat .co-flow");const data=[];let last=0;function frame(now){if(last)data.push(now-last);last=now;flow.scrollTop=Math.max(0,flow.scrollHeight-flow.clientHeight-13*data.length);if(data.length<240)requestAnimationFrame(frame);else{data.sort((a,b)=>a-b);resolve({frames:data.length,p95:data[Math.floor(data.length*.95)],over33:data.filter(n=>n>33.4).length,mounted:document.querySelectorAll(".co2-round").length});}}requestAnimationFrame(frame);})')]);
  clearInterval(mem);
  console.log("帧时间",timing);
  for(let i=0;i<120;i++){
    const row=(await api(route)).rounds.find(r=>r.id===job.id);
    if(row&&!row.running){assert(row.jobs.every(j=>j.state==="done"));break;}
    if(i===119)throw Error("并发流未结束");
    await delay(100);
  }
  assert.equal(peak,4);
  assert(timing.mounted<50);
  await delay(350);
  const frame=await Promise.race([win.webContents.capturePage(),delay(1500)]);
  if(frame&&!frame.isEmpty())fs.writeFileSync(path.join(output,"desktop.png"),frame.toPNG());
  console.log(JSON.stringify({loaded,messages:loaded*5,calls,peak,peakRendererKB,timing,errors:errs},null,2));
  assert.deepEqual(errs,[]);
}
const deadline=setTimeout(()=>{console.error("隔离窗口超时");void finish(1);},75000);
app.whenReady().then(run).then(()=>finish(0),e=>{console.error(e);return finish(1);});
async function finish(rc){clearTimeout(deadline);if(win&&!win.isDestroyed())win.destroy();if(runtime)await runtime.stop();model.close();app.exit(rc);}
