"use strict";
// 开发态桌面联调：本地磁盘前端 + 真实 Rust 进程 + 本机 SSE。外网、系统用户数据和安装目录均不参与。
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const http=require("node:http");
const {once}=require("node:events");
const {spawn}=require("node:child_process");
const {setTimeout:delay}=require("node:timers/promises");
const {createNativeRuntime,sha,ensure,origin}=require("../../electron/native-runtime.cjs");
const {mountNative,scheme}=require("../../electron/native-assets.cjs");
const projectRoot=path.resolve(__dirname,"../..");

if(!process.versions.electron){
  const [, , dir,source,exe,revision,flag]=process.argv;
  assert(flag===undefined||flag==="--references"||flag==="--divider"||flag==="--attachments"||flag==="--closed"||flag==="--goal");
  const temp=fs.realpathSync(os.tmpdir());
  assert(!temp.toLowerCase().startsWith(projectRoot.toLowerCase()+path.sep));
  const home=fs.mkdtempSync(path.join(temp,"native-window-"));
  const env={WINDIR:process.env.SystemRoot,SystemRoot:process.env.SystemRoot,TMP:home,TEMP:home,
    PATH:path.join(process.env.SystemRoot,"System32"),USERPROFILE:ensure(path.join(home,"user")),
    APPDATA:ensure(path.join(home,"roaming")),LOCALAPPDATA:ensure(path.join(home,"local"))};
  const electron=require("electron");
  const child=spawn(electron,[__filename,"--disable-background-networking","--disable-component-update",
    "--disable-sync","--no-first-run","--user-data-dir="+ensure(path.join(home,"chromium")),
    "--chatcoder-native-test",fs.realpathSync(dir),source,fs.realpathSync(exe),revision,...(flag?[flag]:[])],
    {cwd:home,windowsHide:true,stdio:"inherit",env});
  child.on("exit",code=>{process.exitCode=code??1;});
  return;
}
const electron=require("electron");
const {app,BrowserWindow,protocol,ipcMain}=electron;
process.once("uncaughtException",error=>{console.error("QA halted",error.message.slice(0,180));app.exit(1);});
const at=process.argv.indexOf("--chatcoder-native-test");
assert(at>0&&!app.isPackaged&&process.platform==="win32");
const [stage,source,exe,revision,flag]=process.argv.slice(at+1);
const references=flag==="--references", attachments=flag==="--attachments",closed=flag==="--closed";
const home=fs.realpathSync(os.tmpdir());
assert(/^native-window-[a-zA-Z0-9]+$/.test(path.basename(home)));
assert.equal(fs.realpathSync(process.cwd()),home);
for(const name of ["home","appData","userData","sessionData","logs","crashDumps"])
  app.setPath(name,ensure(path.join(home,"cc-"+name)));
app.disableHardwareAcceleration();
protocol.registerSchemesAsPrivileged([scheme]);
const dist=path.join(stage,"dist");
const graph=JSON.parse(fs.readFileSync(path.join(stage,"native-graph.json"),"utf8"));
assert.equal(graph.sourceSha256,source);
assert.deepEqual(graph.react,[]);
for(const row of graph.chunks)assert.equal(sha(path.join(dist,row.file)),row.sha);
const result={entry:"development-electron",source,revision,electron:process.versions.electron,
  model:"isolated-local-sse",calls:0,allowed:[],blocked:[],responses:[],checks:[],errors:[]};
const api=async(method,resource,body)=>{
  const response=await fetch("http://127.0.0.1:"+runtime.getPort()+"/api/"+resource,{
    method,headers:{Origin:origin,...runtime.headers(),...(body?{"Content-Type":"application/json"}:{})},
    body:body?JSON.stringify(body):undefined,
  });
  assert(response.ok,method+" "+resource+" "+response.status);
  return response.json();
};
const server=http.createServer(async(req,res)=>{
  try{
    assert.equal(req.method,"POST");
    assert.equal(req.url,"/v1/chat/completions");
    const input=[];
    for await(const part of req)input.push(part);
    const q=JSON.parse(Buffer.concat(input));
    assert(q.stream&&q.messages.some(m=>JSON.stringify(m).includes("本地合成提问")));
    if(attachments&&result.calls){
      const context=JSON.stringify(q.messages);
      assert(context.includes("检查附件")&&context.includes("山中书桌■489")&&context.includes("home-note-51"));
      assert(!context.includes("abs_path")&&!context.includes(path.basename(home)));
      result.localFile=true;
    }
    if(references&&result.calls){
      const context=JSON.stringify(q.messages);
      assert(context.includes("仅验证引用")&&context.includes("引用元数据"));
      assert(!context.includes("云际山海"),"不应包含被引用的正文");
      result.metadataOnly=true;
    }
    result.calls++;
    res.writeHead(200,{"content-type":"text/event-stream"});
    for(const delta of [{content:"云际"},{content:"山海🧭"}]){
      res.write("data: "+JSON.stringify({choices:[{delta}]})+"\r\n\r\n");
      await delay(140);
    }
    res.end('data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\ndata: [DONE]\n\n');
  }catch{res.writeHead(500);res.end();}
});
let runtime,win,ending=false;
async function end(error){
  if(ending)return;ending=true;
  if(error)result.failure=String(error.message).replaceAll(home,"<QA>").slice(0,240);
  if(win&&!win.isDestroyed()){
    await Promise.race([win.webContents.capturePage().then(img=>fs.writeFileSync(path.join(home,"last.png"),img.toPNG())),delay(1500)]).catch(()=>{});
    win.destroy();
  }
  await runtime?.stop();
  server.closeAllConnections();
  server.close();
  result.pass=!error&&result.blocked.length===0&&result.errors.length===0;
  fs.writeFileSync(path.join(home,"receipt.json"),JSON.stringify(result,null,2));
  console.log("receipt",home,JSON.stringify(result));
  app.exit(result.pass?0:1);
}
app.on("window-all-closed",()=>{});
const evalUi=code=>win.webContents.executeJavaScript(code);
async function check(label,condition){
  for(let n=0;n<110;n++){
    if(await evalUi(condition)){result.checks.push(label);return;}
    await delay(70);
  }
  throw Error("未通过："+label);
}
async function run(){
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const base="http://127.0.0.1:"+server.address().port+"/v1";
  runtime=createNativeRuntime({exe,expected:revision,home:path.join(home,"runtime"),offlineModel:closed?undefined:base+"/chat/completions",offlineTextUploads:attachments?fileProof:false});
  const note=await runtime.start();
  assert.equal(note.engine,"rust");
  result.checks.push("new-isolated-rust-profile");
  const project=await api("POST","projects",{name:"本地合成工作区",path:ensure(path.join(home,"sample"))});
  const model=await api("POST","models",{name:"offline-mock",base_url:base,context_window:16000});
  assert(project.id>0&&model.id>0);
  const ports=mountNative({electron,runtime,frontend:dist,observe:(state,d)=>{
    const u=new URL(d.url);
    result[state].push([d.method,u.pathname,d.resourceType,!!d.webContents,d.frame?.parent?"child":"main"]);
  }});
  ipcMain.on("window:chrome-sync-get",e=>{e.returnValue={maximized:win?.isMaximized()??false,nativeCorners:false};});
  ipcMain.handle("backend:getNativeCapabilities",e=>{
    assert(ports.allowedSender(e)&&e.sender===win.webContents);
    return note.capabilities;
  });
  ipcMain.handle("backend:getPort",e=>{
    assert(ports.allowedSender(e));return runtime.getPort();
  });
  win=new BrowserWindow({width:1360,height:822,show:false,webPreferences:{
    preload:path.join(projectRoot,"electron/preload.cjs"),sandbox:true,contextIsolation:true,nodeIntegration:false,
    backgroundThrottling:false,webviewTag:false,additionalArguments:["--chatcoder-isolated-profile"],
  }});
  if(flag==="--divider"){
    const wc=win.webContents;
    assert(!win.isVisible()&&wc.getType()==="window");
    wc.setBackgroundThrottling(false);
    wc.beginFrameSubscription(true,()=>{});
  }
  ports.trust(win);
  win.webContents.session.webRequest.onCompleted(d=>{
    const u=new URL(d.url);
    if(d.method==="POST"&&u.pathname==="/api/upload")
      (result.uploads??=[]).push([u.searchParams.get("turn_session_id"),u.searchParams.get("turn_model_id"),d.statusCode]);
    if(/^https?:|^wss?:/.test(u.protocol))result.responses.push([d.method,u.pathname,d.statusCode]);
  });
  win.webContents.on("console-message",(_e,level,message)=>{
    if(level===3||level==="error"||_e.level==="error")result.errors.push(String(message??_e.message??"renderer error").slice(0,160));
  });
  await win.loadURL(origin+"/index.html");
  await check("vue-home","!!document.querySelector('[data-native-shell=vue][data-route=home] .native-composer textarea')");
  await check("profile-access","!!document.querySelector('.native-profile-notice')");
  await check("rust-project-list","document.body.innerText.includes('本地合成工作区')");
  await check("rust-model-list","document.body.innerText.includes('offline-mock')");
  await checkStartup(note);
  await evalUi("(()=>{const el=document.querySelector('.native-composer textarea');el.focus();el.value='本地合成提问';el.dispatchEvent(new Event('input',{bubbles:true}));})()");
  await check("compose-ready","!!document.querySelector('.composer-send:not(:disabled)')");
  await evalUi("document.querySelector('.composer-send').click()");
  if(closed){await checkClosed();return;}
  await check("chat","!!document.querySelector('[data-route=chat] .native-chat')");
  await check("read-rust-message","document.querySelector('.message-flow')?.innerText.includes('云际山海🧭')");
  assert.equal(result.calls,1);
  const sessions=await api("GET","sessions");
  assert.equal(sessions.length,1);
  // 可见的最后一个 delta 早于 SSE [DONE]；验收以服务端封存和客户端停止接收为准。
  let turns;
  for(let n=0;n<80;n++){
    turns=await api("GET","turns/sessions/"+sessions[0].id);
    assert.equal(turns.length,1);
    if(turns[0].status!=="running")break;
    await delay(70);
  }
  assert.equal(turns[0].status,"completed");
  await check("live-controls-released","!!document.querySelector('.composer-send')&&!document.querySelector('.composer-stop')");
  const page=await api("GET","turns/sessions/"+sessions[0].id+"/messages/page");
  assert(page.items.some(x=>x.content?.text==="云际山海🧭"));
  result.checks.push("exactly-one-completed-turn-and-message");
  await evalUi("document.querySelector('.sb-user-settings').click()");
  await check("settings","!!document.querySelector('[data-active-setting=general] .ui-page-title')");
  await delay(420);
  await evalUi("document.querySelector('.wb-nav-cluster [aria-label=退出设置]').click()");
  await check("return-chat","document.querySelector('.message-flow')?.innerText.includes('云际山海🧭')");
  assert(result.allowed.some(v=>v[1].startsWith("/ws/sessions/")));
  await delay(200);
  if(references)await chooseReference(sessions[0]);
  if(attachments)await syntheticFiles(sessions[0],model);
  if(flag==="--goal")await checkGoal(sessions[0]);
  if(flag==="--divider"){
    try{result.divider=await require("./native-divider.cjs").drag(win);}
    finally{win.webContents.endFrameSubscription();}
    result.checks.push("electron-hidden-divider-positions-cancel-focus");
  }
  noHiddenServices();
}
async function checkGoal(session){
  const endpoint="sessions/"+session.id+"/goal";
  const open=async()=>{
    await evalUi("document.querySelector('.native-title .titlebar-more-btn').click()");
    const item="[...document.querySelectorAll('.n-dropdown-option-body')].find(b=>b.innerText.trim().startsWith('任务目标'))";
    await check("goal-entry","!!"+item);
    await evalUi(item+".click()");
    await check("goal-editor","!!document.querySelector('.native-goal textarea')");
  };
  await evalUi("(()=>{const el=document.querySelector('.native-chat .native-composer textarea');el.value='仍在编辑的草稿';el.dispatchEvent(new Event('input',{bubbles:true}));})()");
  assert.equal((await api("GET",endpoint)).status,"none");
  for(const next of ["completed","cancelled"]){
    await open();
    await check("goal-no-autosend","document.querySelector('.native-goal').innerText.includes('不会发送消息')");
    const text="核对合成任务目标 "+next;
    await evalUi("("+function(v){
      const t=document.querySelector(".native-goal textarea");
      t.value=v;t.dispatchEvent(new Event("input",{bubbles:true}));
    }.toString()+")("+JSON.stringify(text)+")");
    await check("goal-ready","!!document.querySelector('.native-goal-active:not(:disabled)')");
    await evalUi("document.querySelector('.native-goal-active').click()");
    await check("goal-screen-closed","!document.querySelector('.native-goal')");
    const active=await api("GET",endpoint);
    assert.equal(active.status,"active");
    assert.equal(active.text,text);
    await open();
    assert.equal(await evalUi("document.querySelector('.native-goal textarea').value"),text);
    await evalUi("document.querySelector('.native-goal-"+next+"').click()");
    await check("goal-"+next,"!document.querySelector('.native-goal')");
    const ended=await api("GET",endpoint);
    assert.equal(ended.status,next);
    assert.equal(ended.text,text);
  }
  assert.equal(await evalUi("document.querySelector('.native-chat .native-composer textarea').value"),"仍在编辑的草稿");
  assert.equal(result.calls,1);
  assert.equal((await api("GET","turns/sessions/"+session.id)).length,1);
  result.checks.push("goal-no-extra-turn","goal-rest-match","goal-draft-intact");
}
async function checkStartup(note){
  assert.equal(note.capabilities.isolated,true);
  assert.equal(note.capabilities.git,false);
  assert.equal(note.capabilities.textUploads,attachments);
  await check("visible-profile-boundary","(()=>{const el=document.querySelector('.native-profile-notice summary');if(!el)return false;const b=el.getBoundingClientRect();return el.innerText.includes('独立工作区')&&b.width>0&&b.top>=0&&b.bottom<=innerHeight;})()");
  const guide=await evalUi("document.querySelectorAll('.wb-steps > button').length");
  if(guide){
    assert.equal(guide,3);
    const expected=closed?1:3;
    await check("ready-guide-step-"+expected,
      "document.querySelector('.wb-steps > button:nth-child("+expected+")')?.getAttribute('aria-current')==='step'");
    assert.equal(await evalUi("document.querySelector('.wb-steps > button')?.dataset.ready"),String(!closed));
  }
  if(closed){
    assert.deepEqual(note.capabilities.protocols,[]);
    await check("unavailable-model","document.querySelector('.native-profile-notice summary').innerText.includes('模型不可用')");
    await evalUi("document.querySelector('.native-profile-notice summary').click()");
    await check("local-service-explained","document.querySelector('.native-profile-notice[open]')?.innerText.includes('授权本机服务')");
    await evalUi("document.querySelector('.native-profile-notice summary').click()");
  }else assert(note.capabilities.protocols.includes("openai"));
}
function noHiddenServices(){
  assert(!result.allowed.some(([,p])=>/\/api\/(?:collaboration\/agents\/(?:codex|antigravity)|providers\/[^/]+\/login)(?:\/|$)/.test(p)));
  result.checks.push("no-automatic-external-login");
}
async function checkClosed(){
  await check("blocked-before-post","document.querySelector('.native-toast')?.innerText.includes('未授权')");
  await delay(250);
  assert.equal(result.calls,0);
  assert(!result.allowed.some(([m,p])=>m==="POST"&&["/api/upload","/api/sessions","/api/turns"].includes(p)));
  assert.equal(await evalUi("document.querySelector('.native-composer textarea').value"),"本地合成提问");
  assert.deepEqual(await api("GET","sessions"),[]);
  noHiddenServices();
  result.checks.push("untrusted-model-zero-send","draft-unmodified");
}
function fileProof(key,url){
  assert(attachments&&!app.isPackaged);
  return require("node:crypto").createHmac("sha256",key)
    .update("chatcoder-synthetic-only:v1\n"+url).digest("hex");
}
async function syntheticFiles(session,model){
  const draft="本地合成提问：检查附件";
  const attach=async name=>{
    assert(name==="演练.md"||name==="禁用.jpg");
    await evalUi("("+function(name){
      const input=document.querySelector(".native-chat .native-composer input[type=file]");
      const dt=new DataTransfer();
      dt.items.add(new File(["山中书桌■489",String.fromCharCode(10),"home-note-51"],name,{type:"text/markdown"}));
      input.files=dt.files;
      input.dispatchEvent(new Event("change",{bubbles:true}));
    }.toString()+")("+JSON.stringify(name)+")");
  };
  await attach("禁用.jpg");
  await delay(120);
  assert(!await evalUi("!!document.querySelector('.native-files')"));
  await attach("演练.md");
  await check("file-chosen","document.querySelector('.native-files')?.innerText.includes('演练.md')");
  await check("file-disclosure","document.querySelector('.native-composer small')?.innerText.includes('本机模型')");
  await delay(250);
  assert.equal(result.uploads?.length||0,0);
  assert.equal(result.calls,1);
  await evalUi("(()=>{const el=document.querySelector('.native-composer textarea');el.value="+JSON.stringify(draft)+";el.dispatchEvent(new Event('input',{bubbles:true}));})()");
  await evalUi("document.querySelector('.composer-send').click()");
  await check("with-file-message","document.querySelector('.message-flow')?.innerText.includes('检查附件')&&!document.querySelector('.native-files')");
  await check("single-use-released","!!document.querySelector('.composer-send:not(.composer-stop)')");
  assert.deepEqual(result.uploads,[[String(session.id),String(model.id),200]]);
  assert.equal(result.calls,2);
  assert.equal(result.localFile,true);
  const page=await api("GET","turns/sessions/"+session.id+"/messages/page");
  const item=page.items.find(x=>x.sender_type==="user"&&x.content.text===draft);
  assert.equal(item.content.attachments.length,1);
  const record=item.content.attachments[0];
  assert.equal(record.filename,"演练.md");
  assert.deepEqual(Object.keys(record).sort(),["file_id","filename","mime_type","path","size","type","url"]);
  assert(!JSON.stringify(item).includes("山中书桌■489"));
  result.checks.push("reject-wrong-file-kind","deferred-upload","correct-owner","contents-only-to-local-model","metadata-roundtrip");
}
async function chooseReference(first){
  await evalUi("window.dispatchEvent(new KeyboardEvent('keydown',{key:'n',ctrlKey:true,bubbles:true,cancelable:true}))");
  await check("new-chat","!!document.querySelector('[data-route=home] .native-refer')");
  await evalUi("document.querySelector('.native-refer').click()");
  await check("real-mention","document.querySelector('.native-ref-results [role=option]')?.innerText.includes('本地合成提问')");
  await evalUi("document.querySelector('.native-ref-results [role=option]').click()");
  await check("reference-chip","document.querySelector('.native-files')?.innerText.includes('本地合成提问')&&!document.querySelector('.native-ref-sheet')");
  assert.equal(result.calls,1);
  await evalUi("(()=>{const el=document.querySelector('.native-composer textarea');el.focus();el.value='本地合成提问，仅验证引用';el.dispatchEvent(new Event('input',{bubbles:true}));})()");
  await evalUi("document.querySelector('.composer-send').click()");
  await check("separate-conversation","document.querySelector('.message-flow')?.innerText.includes('仅验证引用')");
  await check("reference-reply","document.querySelector('.message-flow')?.innerText.includes('云际山海🧭')&&!!document.querySelector('.composer-send')");
  assert.equal(result.calls,2);
  assert.equal(result.metadataOnly,true);
  const sessions=await api("GET","sessions");
  assert.equal(sessions.length,2);
  const owner=sessions.find(item=>item.id!==first.id);
  assert(owner&&owner.project_id===first.project_id);
  const page=await api("GET","turns/sessions/"+owner.id+"/messages/page");
  const message=page.items.find(x=>x.sender_type==="user");
  assert.deepEqual(message.content.refs,[{kind:"session",label:first.title,value:String(first.id)}]);
  result.checks.push("reference-metadata-only","reference-persistence");
}
setTimeout(()=>void end(Error("联调超时")),65000);
app.whenReady().then(run).then(()=>end(),e=>end(e));
