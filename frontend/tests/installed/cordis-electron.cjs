"use strict";
// 仅由 cordis-package.cjs 生成的隔离 ASAR 使用。真实 Electron 通道与预载、Cordis 宿主，
// 固定的模拟选目录、元数据和内存后端；没有真实服务、凭据或用户插件，不启动连接器。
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
    "app:getUpdateChannels":[], "app:getExternalApps":[], "plugins:list":[],
    "microappsExt:list":[], "pet:getPref":{enabled:false}, "pet:listInstalled":[],
  };
  for (const [channel,response] of Object.entries(replies)) ipcMain.handle(channel,()=>{
    record.ipc.push(channel);return response;
  });
}
// 将本地登记和渲染层目录接在同一份内存 DTO 上；所有地址都只是断言，不调用全局 fetch。
let registration;
const checks=record.connector={created:0,bridges:0,hostReads:0,viewerDetails:0,reviewed:false};
const nameOfConnector="dsh-plugins";
function summary() {
  if (!registration) return [];
  const {id,name,display_name,description,source,transport,is_active}=registration;
  return [{id,name,display_name,description,source,transport,is_active}];
}
async function registerOnly(local,init={}) {
  const route=new URL(local);
  assert.equal(route.origin,origin);
  const method=init.method || "GET";
  const url=route.pathname+route.search;
  const reply=value=>({ok:true,status:200,json:async()=>structuredClone(value)});
  if (method==="GET" && url==="/api/mcp-servers?source=plugin&summary=true") {
    checks.hostReads++;
    return reply(summary());
  }
  if (method==="POST" && url==="/api/mcp-servers") {
    assert(!registration,"重复登记");
    const created=JSON.parse(init.body);
    assert.equal(created.is_active,false);
    assert.equal(created.transport,"stdio");
    assert.equal(created.name,nameOfConnector);
    assert.equal(created.source,"plugin");
    assert.equal(created.command,"disabled-count.invalid");
    registration={...created,id:61,tools:[]};
    checks.created++;
    return reply(registration);
  }
  if (method==="GET" && url==="/api/mcp-servers?source=plugin&id=61") {
    checks.hostReads++;
    assert.equal(registration.is_active,false);
    return reply([registration]);
  }
  throw Error("超出合成登记范围");
}
function data(pathname,search) {
  if (pathname==="/api/mcp-servers") {
    if (search==="?summary=true") return summary();
    if (search==="?id=61" && registration) {
      checks.viewerDetails++;
      return [{...summary()[0],command:"disabled-count.invalid",tools:[]}];
    }
    record.failures.push("渲染器意外读取连接器");
    return [];
  }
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
    return new Response(JSON.stringify(data(u.pathname,u.search)),{headers});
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

const vm=require("node:vm");
function register(win) {
  const desktop=path.join(__dirname,"electron");
  const source=fs.readFileSync(path.join(desktop,"desktop-plugins.cjs"),"utf8");
  const runtime=require(path.join(desktop,"cordis-host.cjs"));
  const fixture=folder("isolated");
  process.env.CHATCODER_PLUGIN_ROOT=fixture;
  assert.equal(runtime.defaultRoot(),fixture);
  const createSample=require("./reading-sample.cjs");
  const sample=createSample(root,fixture,runtime);
  createSample.useLocalModule(sample.pkg);
  const allowed=new Set(["cordis:status","cordis:reload","cordis:install","cordis:uninstall","cordis:setEnabled"]);
  // 只注册测试需要的五个通道，不把读写任意项目、对话框、外部微应用等服务带入验收。
  const ipc={
    handle(name,handler) {
      if (!allowed.has(name)) return;
      ipcMain.handle(name, async (event,...args)=>{
        assert.equal(event.sender,win.webContents);
        record.ipc.push(name);
        if(name==="cordis:setEnabled"||name==="cordis:uninstall") {
          assert.equal(args[0],sample.name);
          assert.equal(fs.realpathSync(sample.target),sample.target);
          assert.equal(path.dirname(sample.target),fixture);
        }
        if(name==="cordis:install") assert.equal(fs.existsSync(sample.target),false);
        return handler(event,...args);
      });
    },
  };
  const mod={exports:{}};
  const modules={
    electron:{ BrowserWindow,ipcMain:ipc,dialog:{
      showOpenDialog:async (_w,options)=>{
        assert.equal(options.title,"选择 dsh 插件");
        return {canceled:false,filePaths:[sample.pkg]};
      },
    }},
    path,fs,
    "./cordis-host.cjs":runtime,
    "./plugin-metadata.cjs":{listUserPluginMetadata:async()=>[]},
    "./external-microapps.cjs":{createExternalMicroapps:()=>({})},
    "./plugin-bridge.cjs":{startPluginBridge:async()=>{checks.bridges++;return {file:"isolated-only"};}},
  };
  vm.runInNewContext(source,{
    module:mod,__dirname:desktop,process:{execPath:"disabled-count.invalid"},fetch:registerOnly,
    require:id=>{assert.ok(Object.hasOwn(modules,id),id);return modules[id];},
  },{timeout:4000,filename:"desktop-plugins.cjs"});
  const {cordisHost:host}=mod.exports({mainWindow:win,port,backend:{ready:()=>true},log:()=>{},
    logErr:label=>{if (String(label).includes("同步第三方插件连接器失败")) record.failures.push("工具登记失败");}});
  return {sample,host};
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

  const {sample,host}=register(win);
  const name=sample.name;
  await host.load();
  assert.deepEqual(host.status(),[]);
  await win.loadFile(path.join(frontend,"index.html"));
  await until("首页",()=>!!document.querySelector(".wb-home .wb-steps [aria-current=step]"));
  await js(()=>document.querySelector(".wb-home .wb-steps [aria-current=step]").click());
  await until("设置",()=>!!document.querySelector(".wb-models"));
  await js(()=>document.querySelector('.wb-settings [data-page="extensions"]').click());
  await until("桌面插件目录",()=>!!document.querySelector(".wb-dsh"));
  const click=async (scope,label)=>{
    const code="(()=>{const b=[...document.querySelectorAll("+JSON.stringify(scope+" button")+
      ")].reverse().find(e=>e.innerText.trim()==="+JSON.stringify(label)+"&&!e.disabled);if(!b)return false;b.click();return true;})()";
    const deadline=Date.now()+8500;
    do {
      if(await wc.executeJavaScript(code))return;
      await sleep(80);
    } while(Date.now()<deadline);
    throw Error("未找到可用按钮："+label);
  };
  const check=async(status)=>{
    const on=status==="loaded";
    await until(status,on?
      ()=>!!document.querySelector('.wb-dsh [role=switch][aria-checked=true]:not([disabled]):not([aria-disabled=true])'):
      ()=>!!document.querySelector('.wb-dsh [role=switch][aria-checked=false]:not([disabled]):not([aria-disabled=true])'));
    const rows=await host.status();
    assert.equal(rows.length,1);
    assert.equal(rows[0].status,status);
    assert.equal(rows[0].hasClient,true);
    assert.equal(rows[0].name,name);
    const tools=host.listTools();
    assert.equal(tools.length,on?1:0);
    let result=null;
    if(on) {
      result=(await host.callTool(name,"chapterCount",{headers:["山","海"]})).text;
      assert.equal(result,"2章");
    }
    record.states.push({status,tools:tools.length,result});
  };
  const toggle=()=>js(()=>document.querySelector('.wb-dsh [role=switch]').click());
  await click(".wb-dsh","安装插件");
  await check("loaded");
  await until("插件通知",()=>document.querySelector(".wb-dsh [role=log]")?.innerText.includes("已读入计数工具"));
  // 安装后宿主已能列出样本，服务刚完成关闭登记；显式核对后只打开详情，不启动连接器。
  assert.equal(checks.created,1);
  await until("目录尚未核对",()=>!!document.querySelector('.cc-dsh-connector[data-state=missing]'));
  await click(".cc-dsh-connector","重新核对");
  await until("已登记但关闭",()=>!!document.querySelector('.cc-dsh-connector[data-state=inactive]'));
  await click(".cc-dsh-connector","查看工具连接器");
  await until("工具连接器明细",()=>document.querySelector(".wb-ins-modal")?.innerText.includes("disabled-count.invalid"));
  await click(".wb-ins-modal","启用");
  await until("单独确认",()=>document.querySelector(".wb-ins-modal [role=alert]")?.innerText.includes("确认启用"));
  await click(".wb-ins-modal","取消");
  await click(".wb-ins-modal","关闭");
  await until("返回第三方插件",()=>!document.querySelector(".wb-ins-modal"));
  assert.equal(checks.viewerDetails,1);
  checks.reviewed=true;
  await click(".wb-dsh","列表设置");
  await click("[data-slot-item]","24 条");
  await until("受审目录设置",()=>document.querySelector("[data-slot-item] [role=status]")?.innerText.includes("已保存"));
  await click("[data-slot-item]","完成");
  record.states.push({catalog:await js(()=>localStorage.getItem("chatcoder.dsh.catalog-size.v1"))});
  assert.equal(record.states.at(-1).catalog,"24");
  await toggle();
  await check("disabled");
  await click(".wb-dsh","重新加载");
  for (let i=0;i<100&&!record.ipc.includes("cordis:reload");i++) await sleep(30);
  await check("disabled");
  await toggle();
  await check("loaded");
  await js(()=>document.querySelector('.wb-dsh [aria-label^="查看插件"]').click());
  await until("宿主与客户端区分",()=>document.querySelector("[role=dialog]")?.innerText.includes("不自动运行"));
  const image=await wc.capturePage();
  assert(!image.isEmpty());
  fs.writeFileSync(path.join(root,"details.png"),image.toPNG());
  await click("[role=dialog]","卸载");
  await until("确认移除",()=>document.body.innerText.includes("卸载插件"));
  await click(":is([role=alertdialog],[role=dialog])","卸载");
  await until("卸载完成",()=>document.querySelector(".wb-dsh")?.innerText.includes("已卸载"));
  assert(!fs.existsSync(sample.target));
  assert.deepEqual(host.status(),[]);
  assert.deepEqual(host.listTools(),[]);
  record.states.push({status:"removed",tools:0});
  const writes=record.ipc.filter(k=>k.startsWith("cordis:")&&k!=="cordis:status");
  assert.deepEqual(writes,["cordis:install","cordis:setEnabled","cordis:reload","cordis:setEnabled","cordis:uninstall"]);
  assert.equal(checks.created,1);
  assert.equal(checks.bridges,1);
  assert.equal(registration.is_active,false);
  assert(checks.hostReads>=10);
  assert(!record.blocked.length && !record.failures.length);
  host.unload();
  record.passed=true;
}
function finish(e) {
  if (e) record.failures.push(String(e.stack||e).slice(0,560));
  fs.writeFileSync(path.join(root,"renderer-results.json"),JSON.stringify(record,null,2));
  app.exit(record.passed ? 0 : 1);
}
app.whenReady().then(run).then(()=>finish()).catch(finish);

