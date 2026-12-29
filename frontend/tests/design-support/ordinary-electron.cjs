"use strict";
// 仅由 ordinary-package.cjs 在临时目录生成的回归夹具导入。只加载普通 index.html 和原始 preload。
// 无生产主进程、真实 IPC、实际网络监听、WebView、外部导航、数据库、注册表或安装器操作。
const { app, BrowserWindow, session, ipcMain } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { fileURLToPath } = require("node:url");
const root=process.env.CC_ORDINARY_ROOT;
if (!root || root!==process.cwd() || !path.basename(root).startsWith("chatcoder-ordinary-")
    || path.resolve(root,"app/resources")!==process.resourcesPath) throw Error("非独立测试目录，取消");
function folder(name) {
  const dir=path.join(root,name);fs.mkdirSync(dir,{recursive:true});return dir;
}
for (const key of ["home","appData","userData","sessionData","temp","logs","crashDumps"]) {
  app.setPath(key,folder(key==="userData"?"profile":key));
}
app.disableHardwareAcceleration();

const frontend = path.join(process.resourcesPath,"frontend");
const port=34169; // 只是传给预加载层的合成编号。没有端口监听，也不向本机服务发请求。
const origin="http://127.0.0.1:"+port;
const record={ passed:false, packaged:app.isPackaged, electron:process.versions.electron, http:[], wsDenied:0,
  ipc:[], failures:[], blocked:[], states:[] };
function ipc() {
  ipcMain.on("ui-prefs:load", e=>{record.ipc.push("ui-prefs:load");e.returnValue=null;});
  ipcMain.on("window:chrome-sync-get", e=>{
    record.ipc.push("window:chrome-sync-get");
    e.returnValue={maximized:false,nativeCorners:true,inset:{}};
  });
  const replies={
    "backend:getPort":port, "window:getGlassActive":false, "window:setGlass":false, "power:setKeepAwake":false,
    "app:getVersion":"0.0.0-qa", "app:getWhatsNew":null, "app:consumeWhatsNew":null,
    "app:getUpdateState":{state:"idle"}, "app:getUpdateSettings":{enabled:false,autoDownload:false},
    "app:getUpdateChannels":[], "app:getExternalApps":[], "plugins:list":[], "cordis:status":{plugins:[]},
    "microappsExt:list":[], "pet:getPref":{enabled:false}, "pet:listInstalled":[],
  };
  for (const [channel,response] of Object.entries(replies)) ipcMain.handle(channel,()=>{
    record.ipc.push(channel);return response;
  });
}
function data(pathname) {
  if (pathname==="/api/projects") return [];
  if (pathname==="/api/usage/stats") return {daily_all:[]};
  if (pathname==="/api/settings") return {};
  if (pathname==="/api/settings/ai-rules") return {sources:[],global_rules:"",workdir_rules:""};
  if (pathname.startsWith("/api/collaboration/agents/")) return {models:[],enabled:false,available:false};
  if (pathname==="/api/workflows/pool") return {global:{in_use:0,limit:2},queued:0,sessions:[]};
  if (pathname==="/api/symbol-index/workspaces") return {workspaces:[]};
  if (pathname.endsWith("/status")) return {ok:true,enabled:false};
  return [];
}
function guard() {
  const s=session.defaultSession;
  s.setPermissionRequestHandler((_wc,_p,done)=>done(false));
  s.setPermissionCheckHandler(()=>false);
  s.on("will-download",e=>e.preventDefault());
  s.protocol.handle("http", req=>{
    const u=new URL(req.url);
    if (u.origin!==origin || !u.pathname.startsWith("/api/") || !["OPTIONS","GET"].includes(req.method)) {
      record.failures.push("unexpected request: "+req.method+" "+u.pathname);
      return new Response(null,{status:403});
    }
    const headers={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"*",
      "Access-Control-Allow-Methods":"GET, OPTIONS","Content-Type":"application/json"};
    if(req.method==="OPTIONS") return new Response(null,{status:204,headers});
    record.http.push(u.pathname+u.search);
    return new Response(JSON.stringify(data(u.pathname)),{headers});
  });
  assert(s.protocol.isProtocolHandled("http"),"HTTP 拦截未注册");
  s.webRequest.onBeforeRequest((d,done)=>{
    const u=new URL(d.url);
    if (u.protocol==="file:") {
      const file=path.resolve(fileURLToPath(u));
      if (file.startsWith(frontend+path.sep) && fs.existsSync(file)) return done({});
    }
    if (u.protocol==="data:" || u.protocol==="blob:" ||
        (u.origin===origin && u.pathname.startsWith("/api/") && ["GET","OPTIONS"].includes(d.method))) return done({});
    if (u.protocol==="ws:" && u.hostname==="127.0.0.1" && u.port===String(port)) record.wsDenied++;
    else record.blocked.push(u.protocol+" "+d.resourceType);
    done({cancel:true});
  });
}
async function run() {
  assert(app.isPackaged);
  assert.equal(app.getPath("userData"),path.join(root,"profile"));
  ipc();guard();
  const win=new BrowserWindow({show:false,width:1400,height:860,useContentSize:true,frame:false,
    webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,webviewTag:false,
      preload:path.join(__dirname,"preload.cjs"),offscreen:true,backgroundThrottling:false}});
  const wc=win.webContents;
  wc.on("paint",()=>{});
  wc.on("preload-error",(_,___,err)=>record.failures.push("preload: "+err.message));
  wc.on("render-process-gone",(_,d)=>record.failures.push("renderer: "+d.reason));
  wc.on("will-navigate",e=>e.preventDefault());
  wc.setWindowOpenHandler(()=>({action:"deny"}));
  wc.on("console-message",(_e,msg)=>{
    if (msg.level==="error" && !/WebSocket|ERR_BLOCKED_BY_CLIENT/.test(msg.message)) {
      record.failures.push(msg.message.slice(0,180));
    }
  });
  const js=fn=>wc.executeJavaScript("("+String(fn)+")()");
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  async function until(label,fn) {
    const expire=Date.now()+13500;
    while (Date.now()<expire) {
      if (await js(fn)) return;
      await sleep(85);
    }
    throw Error("等待超时："+label);
  }
  async function snapshot(name) {
    await sleep(280);
    const row=await js(()=>({
      mode:location.protocol, width:innerWidth, height:innerHeight,
      overflow:document.documentElement.scrollWidth-innerWidth,
      home:!!document.querySelector(".wb-home"), settings:!!document.querySelector(".wb-models"),
      focus:document.activeElement.tagName, corners:document.documentElement.dataset.nativeCorners,
      text:document.querySelector(".es-composer textarea")?.value.length||0,
      homeLayout:(()=>{
        const box=document.querySelector(".es-composer .composer-main");
        if(!box)return null;
        const send=box.querySelector(".cc-send"), starters=[...document.querySelectorAll(".es-starters button")];
        const editor=box.getBoundingClientRect(), action=send.getBoundingClientRect();
        const visible=button=>{
          const b=button.getBoundingClientRect(), target=document.elementFromPoint(b.x+b.width/2,b.y+b.height/2);
          return b.x>=editor.left-1 && b.right<=editor.right+1 && b.bottom<=innerHeight
            && b.width>=24 && b.height>=24 && button.contains(target);
        };
        return {
          start:editor.left, end:editor.right, send:action.right, width:action.width,
          fit:action.left>editor.left && action.right<editor.right && editor.right<=innerWidth,
          quick:starters.length, complete:starters.every(visible),
        };
      })(),
      bridge:typeof window.chatcoderAPI?.getBackendPort==="function",
      texture:(()=>{ const canvas=document.querySelector(".wb-home canvas[data-plugin=home-texture]");
        return !!canvas && getComputedStyle(canvas).pointerEvents==="none" && canvas.clientWidth<=innerWidth; })(),
      qa:typeof window.QA!=="undefined",
      action:document.querySelector(".nav-cluster .sb-nav-arrow:nth-of-type(3)")?.ariaLabel,
    }));
    const activity=record.http.filter(p=>p.startsWith("/api/usage/stats?")).length;
    const permission=record.http.filter(p=>p==="/api/permission-profiles").length;
    record.states.push({name,...row,activity,permission});
    assert.equal(row.mode,"file:");
    assert(!row.home || row.texture, "首页纹理缺失或撑出视口");
    if (row.home) {
      assert(row.homeLayout?.fit && row.homeLayout.width>=32,"发送键被裁切");
      assert(row.homeLayout.quick===3 && row.homeLayout.complete,"快捷任务未完整显示");
    }
    assert(row.bridge && row.corners==="1" && !row.qa && row.overflow<2);
    const image=await wc.capturePage();
    assert(!image.isEmpty());
    fs.writeFileSync(path.join(root,name+".png"),image.toPNG());
  }
  await win.loadFile(path.join(frontend,"index.html"));
  await until("首页与活动",()=>!!document.querySelector('.wb-home [data-plugin="home-activity"][data-activity="empty"]'));
  await snapshot("home");
  assert.equal(await js(()=>window.chatcoderAPI.getBackendPort()),port);
  await js(()=>document.querySelector(".wb-home .wb-steps [aria-current=step]")?.click());
  await until("模型设置",()=>!!document.querySelector(".wb-models"));
  await snapshot("models");
  win.setContentSize(640,660);
  await until("小窗设置",()=>innerWidth===640);
  await snapshot("compact");
  const back=await js(()=>{
    const button=document.querySelectorAll(".nav-cluster .sb-nav-arrow")[1];
    if (!button || button.disabled) return null;
    const label=button.ariaLabel;button.click();return label;
  });
  assert.equal(back,"退出设置");
  await until("回首页",()=>document.activeElement?.matches(".es-composer textarea"));
  await snapshot("returned");
  await js(()=>document.querySelector(".es-starters button")?.click());
  await until("填入示例",()=>document.querySelector(".es-composer textarea")?.value.length>0);
  await snapshot("draft");
  assert.equal(record.states.at(-1).focus,"TEXTAREA");
  const draft=()=>document.querySelector(".es-composer textarea")?.value;
  const value=await js(draft);
  for(const [name,width,height] of [["narrow",320,740],["restored",1360,820]]) {
    win.setContentSize(width,height);
    await until(name, width===320 ? ()=>innerWidth===320 : ()=>innerWidth===1360);
    await snapshot(name);
    assert.equal(await js(draft),value,"跨断点丢失草稿");
    assert.equal(record.states.at(-1).focus,"TEXTAREA","跨断点丢失焦点");
  }
  assert(record.ipc.includes("backend:getPort") && record.ipc.includes("window:chrome-sync-get"));
  assert(record.http.includes("/api/usage/stats?days=371&view=activity"));
  assert.equal(record.states.at(-1).activity,2,"首页用量重复加载");
  assert.equal(record.states.at(-1).permission,2,"首页权限重复加载");
  assert(!record.blocked.length && !record.failures.length);
  record.passed=true;
}
function finish(e) {
  if (e) record.failures.push(String(e.stack||e).slice(0,560));
  fs.writeFileSync(path.join(root,"renderer-results.json"),JSON.stringify(record,null,2));
  app.exit(record.passed ? 0 : 1);
}
app.whenReady().then(run).then(()=>finish()).catch(finish);
