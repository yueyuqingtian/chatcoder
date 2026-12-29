"use strict";
// 只针对成品的隔离启动证明；普通桌面失败提示及原生停止权限不改变。
const preflightProbeRequested=process.argv.includes("--chatcoder-native-check");
const quietProbeBootFailure=error=>{
  try {
    const text=String(error?.message||error||"probe early failure").replace(/[\x00-\x1f\x7f]/g," ").slice(0,180);
    require("node:fs").writeSync(2,"[native-check] early exit: "+text+"\n");
  }catch{}
  // 尚未开启正式 App 时，直接退出，绝不经 Electron 默认的 Windows 异常对话框。
  process.exit(72);
};
if(preflightProbeRequested){
  process.prependOnceListener("uncaughtException",quietProbeBootFailure);
  process.prependOnceListener("unhandledRejection",quietProbeBootFailure);
}

// Vue 桌面目录包唯一入口。启动身份、数据目录与本地服务一一绑定；不探测旧端口或用户旧库。
const path=require("node:path");
const fs=require("node:fs");
const electron=require("electron");
const {app,BrowserWindow,dialog,Menu,MenuItem}=electron;
const {createNativeRuntime,ensure,origin}=require("./native-runtime.cjs");
const {scheme,mountNative}=require("./native-assets.cjs");
const {nativeProjectSource}=require("./native-project-source.cjs");
const {installWorkflowViewRevocation}=require("./native-workflow-lens.cjs");
const {installOwnedWorkbench}=require("./native-workbench-owner.cjs");
const {exactStopReleaseEnabled}=require("./native-stop-release.cjs");
let workflowViewRevocation,ownedWorkbench;
const {modes,bindUn8Profile,profileSpec,isLocalUserValidation,bindDailyProfile}=require("./native-identity.cjs");
const meta=require("../package.json").chatcoderNative||{};
const {revision,sourceSha256}=meta;
const identity=profileSpec(meta.profile);
if(!app.isPackaged||!revision||!sourceSha256)throw new Error("请从完整的 Vue + Rust 目录包启动");
const localUserValidation=isLocalUserValidation(identity);
const isRelease=identity===modes.release;
const probeRequested=preflightProbeRequested;
if(localUserValidation&&(meta.qualification!=="not_runtime_qualified"||probeRequested))
  throw new Error("本地用户验证包必须标记为未运行验证，且不提供正式运行证明入口");
const probe=probeRequested?
  require("./native-check.cjs").prepare(app,{revision,sourceSha256},identity.folder||modes.preview.name):null;
const userParent=probe?.root||app.getPath("appData");
// plan-r0108-1：正式发布版沿用 %APPDATA%\chatcoder，继承旧版更新状态、外观偏好、浏览器凭据与日志目录。
const user=isRelease&&!probe
  ? ensure(path.join(userParent,"chatcoder"))
  : identity===modes.un8&&!probe
    ? bindUn8Profile(ensure(path.join(app.getPath("home"),"ChatCoder Local Data")))
    : identity.profile
      ? bindDailyProfile(userParent,meta)
      : ensure(path.join(userParent,identity.name));
// plan-20261223-batch8：在隔离覆盖 process.env 前保存真实宿主环境，仅用于本机 CLI 可执行文件定位（不传账号目录）。
const hostCliEnv={
  LOCALAPPDATA:process.env.LOCALAPPDATA,
  USERPROFILE:process.env.USERPROFILE,
  HOME:process.env.HOME,
  APPDATA:process.env.APPDATA,
  PATH:process.env.PATH,
  ProgramFiles:process.env.ProgramFiles,
};
if(identity.profile&&!isRelease){
  // 宠物、下载及部分插件过去用 os.homedir()/.chatcoder；日用候选不能读到任一旧档。
  // 只改本进程及子进程的目录，不要求用户配置环境变量，也不修改系统环境。
  const home=ensure(path.join(user,"home"));
  const roaming=ensure(path.join(user,"roaming")),local=ensure(path.join(user,"local")),tmp=ensure(path.join(user,"tmp"));
  app.setPath("home",home);app.setPath("appData",roaming);app.setPath("temp",tmp);
  if(!probe){
    app.setAppLogsPath(ensure(path.join(user,"logs")));
    app.setPath("crashDumps",ensure(path.join(user,"crashes")));
  }
  Object.assign(process.env,{USERPROFILE:home,HOME:home,APPDATA:roaming,LOCALAPPDATA:local,TMP:tmp,TEMP:tmp});
}
app.setPath("userData",user);
app.setPath("sessionData",ensure(path.join(user,"chromium")));
if(!app.requestSingleInstanceLock()){app.quit();return;}
const backendHome=ensure(path.join(user,"engine"));
process.env.CHATCODER_MICROAPP_ROOT=ensure(path.join(backendHome,"apps"));
process.env.CHATCODER_MICROAPP_EXT_ROOT=ensure(path.join(backendHome,"extensions"));
process.env.CHATCODER_PLUGIN_ROOT=ensure(path.join(user,"plugins"));
const pet=require("./pet.cjs");
const microApp=require("./microapp-root.cjs");
let mainWindow=null,assets=null,backend=null,projectSource=null,desktopOverlay=null,memoryReclaimer=null,quitting=false,pendingActivation=false,windowPresented=false,quitFault;
const logFile=probe?null:path.join(ensure(path.join(user,"logs")),"main.log");
// plan-r0108-13：主进程日志改非阻塞异步写入 + 10MB 轮转，消除主事件循环同步 fs.appendFileSync 阻塞与磁盘膨胀。
const MAX_MAIN_LOG_BYTES = 10 * 1024 * 1024;
let logQueue = [];
let logFlushing = false;
function flushMainLog() {
  if (logFlushing || !logFile || logQueue.length === 0) return;
  logFlushing = true;
  const chunk = logQueue.splice(0, logQueue.length).join("");
  fs.stat(logFile, (stErr, st) => {
    const write = () => fs.appendFile(logFile, chunk, () => {
      logFlushing = false;
      if (logQueue.length > 0) flushMainLog();
    });
    if (!stErr && st && st.size > MAX_MAIN_LOG_BYTES) {
      fs.rename(logFile, `${logFile}.old`, () => write());
    } else {
      write();
    }
  });
}
const writeMainLog=(level,msg)=>{
  if(!logFile)return;
  if(logQueue.length<512)logQueue.push(`[${new Date().toISOString()}] [${level}] ${String(msg).slice(0,2000)}\n`);
  flushMainLog();
};
const log=(msg)=>writeMainLog("INFO",msg);
const logErr=(tag)=>{const s=String(tag).slice(0,200);console.error("[native]",s);writeMainLog("ERROR",s);};
const resolveIconPath=()=>path.join(process.resourcesPath,"icon.png");
const resolveFrontendDir=()=>path.join(process.resourcesPath,"frontend");
function activate(){
  if(probe||quitting)return;
  if(!windowPresented||!mainWindow||mainWindow.isDestroyed()){pendingActivation=true;return;}
  pendingActivation=false;
  if(mainWindow.isMinimized())mainWindow.restore();
  if(!mainWindow.isVisible())mainWindow.show();
  mainWindow.focus();
}
function presentWindow(win){
  if(windowPresented||probe||quitting||win!==mainWindow||win.isDestroyed())return;
  win.show();windowPresented=true;
  if(pendingActivation)activate();
}
app.on("second-instance",activate);
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("disable-component-update");
app.commandLine.appendSwitch("disable-sync");
// plan-r0108-15：移除 force_high_performance_gpu、enable-gpu-rasterization、enable-zero-copy、disable-gpu-process-crash-limit
// 及全局禁用 CalculateNativeWinOcclusion——实测它们会让 gpu-process 在静态设置页持续膨胀至 1.2GB+ 且永不回收。
// 截图/AI 操控期间仍由 browser-agent.cjs 的 holdFrames() 按需短暂保帧。
app.commandLine.appendSwitch("disk-cache-size","104857600");
app.commandLine.appendSwitch("media-cache-size","52428800");

const MICROAPP_CSP =
  // plan-20261116-review-fixes：共享库与应用不同源，只放行本地 vendor，不开放外网。
  "default-src 'self'; img-src 'self' app://vendor data: blob:; media-src 'self' blob:; " +
  "style-src 'self' app://vendor 'unsafe-inline'; script-src 'self' app://vendor; " +
  "font-src 'self' app://vendor data:; connect-src 'none'; " +
  "frame-src 'none'; object-src 'none'; base-uri 'none'";
// style-src 保留 'unsafe-inline' 是方案 D25 的明文决策：antd 5 走 CSS-in-JS 运行时插 <style>，
// 去掉内联就等于所有第三方组件库不可用（§5.4 最后一行）。
// connect-src 'none' 是微应用断网的唯一手段：即便页面里有 fetch/XHR/WebSocket 也会被浏览器拦下。

// 微应用 webview 的独立 partition（方案 §6.2）。P0-6 的 <webview partition="persist:microapp">
// 必须与此常量一致；协议按 session 注册，默认 session 上注册的 handler 不会自动继承到别的 partition。
const MICROAPP_PARTITION = "persist:microapp";

// 宿主桥 preload 的绝对路径（plan-693-2868 · docs/app1/11-host-bridge-protocol.md §3）。
// **只**注入给 src 以 app://microapp/ 开头的 webview，普通网页使用独立的登录监听脚本。
// 见 createWindow 里 will-attach-webview 的条件注入与那里的越权警告注释。
const MICROAPP_PRELOAD_PATH = path.join(__dirname, "microapp-preload.cjs");

/** `will-attach-webview` 的统一加固（主窗口 **与** 微应用独立窗口共用这一份口径）。
 *
 *  为什么抽成模块级函数：微应用可以在独立窗口里打开（microapp:openWindow），那个窗口里同样
 *  有一个 `<webview>`。如果只有主窗口挂这个钩子，独立窗口里的 webview 就拿不到宿主桥 preload
 *  （AI 调 microapp_call 会报 bridge-missing），同时它也绕过了 sandbox / 不注入 preload 的收敛。
 *  两条路径必须逐字同一份规则，所以只能有一处实现。
 */
function hardenWebviewAttach(event, webPreferences, params) {
  // plan-693-2868：微应用桥只按受信来源注入，渲染层传入的 preload 始终丢弃。
  // 顺序是先无条件 delete、再按来源决定是否注入——这样 <webview preload="..."> 属性
  // （渲染层/页面都可控）在任何情况下都不会生效。
  const src=String(params?.src||"");
  const isLocalFileUrl=(raw)=>{
    if(!/^file:\/\//i.test(raw))return false;
    try{const u=new URL(raw);return u.protocol==="file:"&&!u.host&&u.pathname.length>1&&!/^\/\//.test(u.pathname);}catch{return false;}
  };
  if(src.startsWith("app://microapp/")){
    if(params.partition!==MICROAPP_PARTITION)return event.preventDefault();
  }else if(probe||params?.partition!=="persist:native-browser"||(!/^https?:\/\//i.test(src)&&!isLocalFileUrl(src))){
    return event.preventDefault();
  }
  delete webPreferences.preload;
  webPreferences.nodeIntegration = false;
  webPreferences.nodeIntegrationInSubFrames = false;
  webPreferences.contextIsolation = true;
  // plan-r0108-13：默认开启 webview 后台节流省内存；AI 活跃操控期间由 browser-agent.cjs 按需动态关闭并在空闲后自动恢复。
  webPreferences.backgroundThrottling = true;
  // plan-693-2868 §6.2 / §7 P0-4 / D24：webview 一律进 Chromium 渲染器沙箱。
  // 微应用是无审核来源的第三方页面（§4 D22），除 CSP 断网外还需要进程级隔离兜底；
  // 普通网页没有 Node 能力，登录监听脚本在沙箱内的隔离世界运行。
  webPreferences.sandbox = true;

  // ⚠ 高危判定（写错即越权，务必保持原样）：
  // 只认**严格前缀、区分大小写**的 app://microapp/。
  // 不要改成 includes / 正则 / toLowerCase 之类：那样
  //   src = "http://evil.example/app://microapp/x"（includes 命中）
  //   src = "APP://MICROAPP/x"（忽略大小写命中）
  // 这类普通网页也会走到下面的注入分支，浏览器面板里的任意 http 站点就直接拿到
  // window.microapp（exec / 读文件全通），宿主通道等于对公网开放。
  if (String((params && params.src) || "").startsWith("app://microapp/")) {
    // 微应用：注入只暴露 window.microapp 四项能力的 preload（electron/microapp-preload.cjs）。
    // 上面已设置的 sandbox / contextIsolation / nodeIntegration 全部保留，注入不放宽任何一条。
    webPreferences.preload = MICROAPP_PRELOAD_PATH;
  } else if (event.sender === mainWindow?.webContents && /^https?:\/\//i.test(String(params?.src || ""))) {
    // plan-771-3177：固定的登录监听脚本没有 contextBridge，也不接受网页调用。
    webPreferences.preload = path.join(__dirname, "browser-login-preload.cjs");
  }
}

const { registerMicroAppProtocol } = require("./desktop-protocol.cjs")({
  log, logErr, microApp, MICROAPP_CSP, MICROAPP_PARTITION, preview:{scheme},
});
const effects=require("./window-effects.cjs")({log,logErr});
function openUI(win,entry,params={}){
  if(!assets||!["pet.html","index.html","microapp.html"].includes(entry))
    return Promise.reject(new Error("桌面资源不可用"));
  assets.trust(win,entry);
  if(entry==="index.html"&&win===mainWindow)workflowViewRevocation?.watch(win);
  const q=new URLSearchParams(params).toString();
  return win.loadURL(origin+"/"+entry+(q?"?"+q:""));
}
async function backendRequest(url,init={}){
  const u=new URL(url);
  if(!backend?.getPort()||u.origin!=="http://127.0.0.1:"+backend.getPort()||
      !u.pathname.startsWith("/api/")||u.username||u.password)throw new Error("仅允许当前桌面服务");
  return fetch(u,{...init,redirect:"error",headers:{...init.headers,Origin:origin,...backend.headers()}});
}
const ALLOWED_PTY_SHELLS=new Set(["auto","pwsh","powershell","cmd","git-bash"]);
function resolveNativePtyProject({window,contents,frame,cwd,shell}){
  if(probe||!window||window!==mainWindow||window.isDestroyed()||contents!==window.webContents||frame!==contents.mainFrame)return null;
  const {createPty}=require("./pty.cjs");
  // plan-ui9fix23：宿主在此统一校验项目目录与 shell 白名单，避免终端回退到 engine 目录。
  let safeCwd=backendHome;
  if(typeof cwd==="string"&&cwd.trim()&&!cwd.includes("\0")&&path.isAbsolute(cwd)){
    try{
      const resolved=fs.realpathSync(cwd);
      if(fs.statSync(resolved).isDirectory())safeCwd=resolved;
    }catch{}
  }
  const safeShell=typeof shell==="string"&&ALLOWED_PTY_SHELLS.has(shell)?shell:undefined;
  return {
    current:()=>!quitting&&mainWindow===window&&!window.isDestroyed()&&contents.mainFrame===frame,
    spawn:({id,cols,rows})=>createPty({id,cols,rows,cwd:safeCwd,shell:safeShell}),
  };
}
const host={
  log,logErr,effects,resolveIconPath,resolveFrontendDir,hardenWebviewAttach,openUI,backendRequest,hostCliEnv,
  resolveNativePtyProject:probe?undefined:resolveNativePtyProject,
  allowedSender:(e,entry)=>assets?.allowedSender(e,entry)===true,backend:{ready:()=>!!backend?.getPort()},
  captureSender:(e,entry)=>assets?.captureSender(e,entry),
  get mainWindow(){return mainWindow;},get port(){return backend?.getPort()||0;},browserAgentApi:null,
};
const {closeAllMicroAppWindows,cordisHost,syncPluginConnector,externalMicroapps}=require("./desktop-plugins.cjs")(host);
require("./external-apps.cjs")(host);
require("./window-ipc.cjs")(host);
require("./community-ipc.cjs")(host);
// 正式发布版接入自动更新；无签名隔离候选仅保留更新状态与说明 IPC。
const desktopUpdates=require("./desktop-updates.cjs")(host);

function createWindow(){
  try{effects.clearLegacyLiquidPref?.();}catch{}
  const glassPref=effects.readGlassPref();
  const win11=effects.isWin11Plus();
  const backendName=typeof effects.blurBackend==="function"?effects.blurBackend():(win11?"dwm-acrylic":"none");
  const glass=win11&&glassPref;
  effects._glassWanted=!!glassPref;
  effects._glassActive=!!glass;
  const win=mainWindow=new BrowserWindow({
    width:1280,height:820,minWidth:960,minHeight:640,frame:true,titleBarStyle:"hidden",
    thickFrame:true,roundedCorners:true,show:false,autoHideMenuBar:true,icon:resolveIconPath(),
    transparent:!win11,backgroundMaterial:win11?(glass?"acrylic":"none"):undefined,
    backgroundColor:glass?"#00000000":(win11?(effects.isAppDarkTheme()?"#1c1c1c":"#f2f3f7"):undefined),
    webPreferences:{preload:path.join(__dirname,"preload.cjs"),sandbox:true,contextIsolation:true,
      webviewTag:true,nodeIntegration:false,backgroundThrottling:!probe,additionalArguments:["--chatcoder-isolated-profile"]},
  });
  // 显示前先去掉系统 DWM 边框，避免先闪一圈边框
  try{const gd0=effects.glassDiag?.();if(gd0?.setWindowBorder)gd0.setWindowBorder(win,true);}catch{}
  let settle=0;
  windowPresented=false;
  const chrome=()=>{
    if(win.isDestroyed())return;
    effects.syncWindowGlass(win);effects.syncWindowChromeState(win);
    win.webContents.send("window:maximize-change",effects.isMaximizedLike(win),effects.clientInsetOf(win));
  };
  win.webContents.on("will-attach-webview",hardenWebviewAttach);
  win.webContents.on("dom-ready",()=>{effects._lastChromeState=null;chrome();});
  win.webContents.on("did-fail-load",(_e,code,desc,url)=>logErr(`did-fail-load ${code} ${desc} ${url}`));
  win.webContents.on("console-message",(_e,level,msg)=>{if(level>=2)logErr(`renderer: ${String(msg).slice(0,500)}`);});
  win.webContents.on("render-process-gone",()=>quit(new Error("工作台意外结束")));
  win.webContents.setWindowOpenHandler(({url})=>{
    if(/^https?:\/\//i.test(url)){void electron.shell.openExternal(url);return {action:"deny"};}
    return {action:"deny"};
  });
  host.browserAgentApi?.hookMainWindow(win.webContents);
  win.once("ready-to-show",()=>{
    if(!probe&&!win.isDestroyed()){
      presentWindow(win);
      try{if(typeof win.setOpacity==="function")win.setOpacity(1);}catch{}
      if(glass&&backendName!=="dwm-acrylic")effects.applyGlass(win,true);
      chrome();
    }
  });
  if(!probe)setTimeout(()=>{
    if(!win.isDestroyed()){
      try{presentWindow(win);if(typeof win.setOpacity==="function")win.setOpacity(1);}catch{}
    }
  },8000).unref();
  for(const event of ["maximize","unmaximize","restore","show","enter-full-screen","leave-full-screen"]){
    win.on(event,()=>{chrome();if(event==="maximize"||event==="unmaximize")setTimeout(()=>{if(!win.isDestroyed())chrome();},400).unref();});
  }
  if(electron.screen){
    const onScreen=()=>{if(!win.isDestroyed()){effects._lastChromeState=null;chrome();}};
    electron.screen.on("display-metrics-changed",onScreen);
    electron.screen.on("display-removed",onScreen);
    win.once("closed",()=>{
      electron.screen.off("display-metrics-changed",onScreen);
      electron.screen.off("display-removed",onScreen);
    });
  }
  win.on("resize",()=>{
    effects.noteWindowGeometryEvent(win);clearTimeout(settle);
    settle=setTimeout(()=>{if(!win.isDestroyed()){if(effects._motionSettleTimer){clearTimeout(effects._motionSettleTimer);effects._motionSettleTimer=null;}effects.setWindowMotion(win,false);if(backendName!=="dwm-acrylic")chrome();}},125);
  });
  win.on("resized",()=>{if(!win.isDestroyed()){if(effects._motionSettleTimer){clearTimeout(effects._motionSettleTimer);effects._motionSettleTimer=null;}effects.setWindowMotion(win,false);}});
  win.on("move",()=>{
    effects.noteWindowGeometryEvent(win);clearTimeout(settle);
    settle=setTimeout(()=>{if(!win.isDestroyed()){if(effects._motionSettleTimer){clearTimeout(effects._motionSettleTimer);effects._motionSettleTimer=null;}effects.setWindowMotion(win,false);if(backendName!=="dwm-acrylic")chrome();}},125);
  });
  win.on("moved",()=>{if(!win.isDestroyed()){if(effects._motionSettleTimer){clearTimeout(effects._motionSettleTimer);effects._motionSettleTimer=null;}effects.setWindowMotion(win,false);}});
  win.on("close",()=>{effects.flushUiPrefsBackup();effects.flushDomStorage();});
  win.on("closed",()=>{
    clearTimeout(settle);closeAllMicroAppWindows();mainWindow=null;
    pet.destroyPetWindow();void quit();
  });
  return win;
}
// On ordinary quit, retain ownership of the in-flight profile preparation until its
// own shutdown/cleanup logic settles. Auto-upgrade has a 15m worker limit plus a
// 30s exit-confirmation watchdog; collab-profile copy has a 5m worker limit.
let startupProfileTask=null;
async function trackStartupProfile(task){
  startupProfileTask=task;
  try{return await task;}finally{if(startupProfileTask===task)startupProfileTask=null;}
}
async function finishStartupProfile(task,limit=16*60*1000){
  if(!task)return true;
  let timer;
  try{
    return await Promise.race([
      Promise.resolve(task).then(()=>true,()=>true),
      new Promise(resolve=>{timer=setTimeout(()=>resolve(false),limit);}),
    ]);
  }finally{clearTimeout(timer);}
}
function cleanup(){
  try{cordisHost.unload();}catch{}
  try{externalMicroapps.stopAll();}catch{}
}
function flushSafeQuitPreferences(){
  try{effects.flushUiPrefsBackup();}catch{}
  try{effects.flushDomStorage();}catch{}
}
async function quit(error,graceful=false,menuWindow=null){
  if(quitting){
    // A window normally closing during Safe Quit is not a crash. An actual
    // failure may interrupt the graceful wait only by stopping our own child.
    if(error){
      quitFault??=error;
      try{backend?.emergencyStop();}catch{}
    }
    return;
  }
  quitting=true;
  const pendingProfile=startupProfileTask;
  try{ownedWorkbench?.dispose();workflowViewRevocation?.dispose();desktopOverlay?.dispose();memoryReclaimer?.dispose();}catch{}
  desktopOverlay=null;memoryReclaimer=null;
  const source=projectSource;projectSource=null;
  const sameMenuWindow=()=>graceful===true&&menuWindow&&menuWindow===mainWindow&&!menuWindow.isDestroyed();
  const menuOwned=!!sameMenuWindow();
  // Stop retires the advertised endpoint synchronously; the attempted child
  // handshake is deferred until this stack has cleaned up the local owners.
  const stopped=backend?.stop({graceful:!error&&menuOwned});
  // app.exit bypasses our regular BrowserWindow "close" preferences flush.
  flushSafeQuitPreferences();
  try{source?.dispose();}catch{}
  cleanup();
  try{await stopped;}catch{error??=new Error("本地服务未正常退出");}
  if(!await finishStartupProfile(pendingProfile)){
    // Never clean an unconfirmed working directory or terminate another process.
    logErr("退出时未能确认本次资料准备结束；保留暂存目录，不冒充成功。");
  }
  if(sameMenuWindow())flushSafeQuitPreferences();
  error??=quitFault;
  if(probe)probe.finish(error);
  else if(error)dialog.showErrorBox(identity.name,String(error?.message||"启动异常").slice(0,200));
  app.exit(error?1:0);
}
// Window/preload close and re-launch are not evidence of a native menu click.
// The final app.exit does not run before-quit again.
app.on("before-quit",event=>{event.preventDefault();void quit();});
app.on("window-all-closed",()=>void quit());
process.on("exit",()=>{try{backend?.emergencyStop();}catch{/* only synchronous best effort at process exit */}});
if(probe){
  // 从这个节点起保留正式工具已有的异步现场报告和安全回收。
  process.removeListener("uncaughtException",quietProbeBootFailure);
  process.removeListener("unhandledRejection",quietProbeBootFailure);
  process.once("uncaughtException",e=>void quit(e));
  process.once("unhandledRejection",e=>void quit(e));
  setTimeout(()=>void quit(new Error("桌面启动检查超时")),45000).unref();
}else{
  process.on("uncaughtException",e=>logErr("uncaughtException: "+(e?.stack||e?.message||e)));
  process.on("unhandledRejection",e=>logErr("unhandledRejection: "+(e?.stack||e?.message||e)));
}
async function run(){
  app.setAppUserModelId(identity.appId);
  registerMicroAppProtocol();
  // 先创建主窗口并加载 v5 嗒嗒启动动画页（非探针模式）
  const win=createWindow();
  // Native inventory overlaps splash loading; never inspect host packages for probes or validation profiles.
  const normalInventory=!probe&&!localUserValidation&&identity!==modes.userValidation;
  const storeInstall=normalInventory?require("./native-cli.cjs").registeredCodex():undefined;
  let splashStart=0;
  let splashLoaded=false;
  if(!probe){
    const loadingPath=path.join(__dirname,"loading.html");
    if(fs.existsSync(loadingPath)){
      const lightStart=!effects.isAppDarkTheme();
      const glassQuery=effects.readGlassPref()?"1":"0";
      const matQuery=(typeof effects.blurBackend==="function"?effects.blurBackend():"none")!=="none"?"1":"0";
      try{
        await win.loadFile(loadingPath,{query:{theme:lightStart?"light":"dark",tone:effects.readTonePref?.()||"graphite",glass:glassQuery,mat:matQuery}});
        splashStart=Date.now();
        splashLoaded=true;
      }catch{}
    }
  }
  const updateSplash=text=>{
    if(splashLoaded&&!win.isDestroyed()){
      void win.webContents.executeJavaScript(`window.__chatcoderLoading?.update(${JSON.stringify(text)})`).catch(()=>{});
    }
  };
  updateSplash("正在启动服务…");
  // This selected package must not inherit the regular desktop's optional
  // external account adapter configuration from the launching environment.
  const inheritAccountAdapters=!probe&&!localUserValidation&&identity!==modes.userValidation;
  // 只接受真正打包时、经实际同版 Rust 和 Vue 核定的 ASAR 内配置。
  const releaseExactStop=exactStopReleaseEnabled(meta,{packaged:app.isPackaged,probe:!!probe,localUserValidation});
  const cli=probe?{}:require("./native-cli.cjs").discover(hostCliEnv,normalInventory);
  if(normalInventory&&cli.installed){
    const registered=await storeInstall;
    if(registered===true)cli.installed.codex=true;
    cli.installed.codexInventoryIncomplete=registered===undefined;
  }
  if(quitting||win.isDestroyed())return;
  const exe=path.join(process.resourcesPath,"server","chatcoder-native","chatcoder-server-rs.exe");
  let allowEmptyProfile=!isRelease||!!probe;
  if(isRelease&&!probe){
    const upgradeOutcome=await trackStartupProfile(require("./native-profile-upgrade.cjs").autoUpgradeLegacyProfile({
      exePath:exe,revision,backendHome,userData:user,hostCliEnv,updateSplash,log,logErr,
    }));
    if(quitting||win.isDestroyed())return;
    if(upgradeOutcome?.error){
      if(!win.isDestroyed())await dialog.showMessageBox(win,{
        type:"warning",title:"旧版数据自动升级未完成",
        message:"升级未完成，已停止启动，不会创建空白新版资料库。",
        detail:`原因：${upgradeOutcome.error}\n\n${upgradeOutcome.legacyDb? "原旧版数据库："+upgradeOutcome.legacyDb+"\n":""}原资料保持不动。请关闭旧版，处理提示的问题后重新打开新版，程序将自动重试；不会覆盖任何已有新版资料。`,
      });
      await quit();
      return;
    }
    allowEmptyProfile=upgradeOutcome?.reason==="no_legacy_db";
    const omitted=upgradeOutcome?.resStats?.skipped_details?.filter(item=>item.reason!=="excluded_secret_or_database")||[];
    const settingsInfo=upgradeOutcome?.receipt?.settings_import;
    const settingsOmitted=settingsInfo?.excluded||0,settingsRestricted=settingsInfo?.restricted||0;
    const repoCount=settingsInfo?.skill_repos||0;
    if((omitted.length||settingsOmitted||settingsRestricted||repoCount)&&!win.isDestroyed()){
      await dialog.showMessageBox(win,{
        type:omitted.length||settingsOmitted||settingsRestricted?"warning":"info",title:"旧版资料迁移安全提示",
        message:`数据库已复制。按安全规则排除资源 ${omitted.length} 项、设置条目 ${settingsOmitted} 项，限制内置模式 ${settingsRestricted} 项。`,
        detail:`旧版资料仍保留；请查阅新版资料目录内的 upgrade-receipt.json 和 supplemental-resources-receipt.json 核对。${omitted.length?"\n排除项（包括疑似数据库/凭据附件、重复资源与旧插件）仍在原位置；不覆盖已有新版内容，须按清单核对后手动处理。本次不会自动迁入或启动这些旧插件。":""}${repoCount?"\n已恢复 "+repoCount+" 个公开技能仓库登记，不复制旧仓库缓存、不自动联网，请按需手动同步。":""}`,
      });
    }
  }
  if(quitting)return;
  if(!probe)void cordisHost.load().catch(e=>logErr("[cordis] "+(e?.message||"")));
  const profileName=probe?"rust-profile":await trackStartupProfile(require("./native-collab-profile.cjs").chooseProfile({
    home:backendHome,exe,expected:revision,dialog,owner:win}));
  if(quitting||win.isDestroyed())return;
  backend=createNativeRuntime({exe,profileName,allowEmptyProfile,
    hostHome:isRelease&&!probe?(hostCliEnv.USERPROFILE||hostCliEnv.HOME||""):"",
    voiceModelsDir:isRelease&&!probe?ensure(path.join(user,"voice-models")):"",
    antigravity:inheritAccountAdapters?{id:process.env.CHATCODER_ANTIGRAVITY_CLIENT_ID,secret:process.env.CHATCODER_ANTIGRAVITY_CLIENT_SECRET}:undefined,
    trae:inheritAccountAdapters?{client:process.env.CHATCODER_TRAE_CLIENT_ID,app:process.env.CHATCODER_TRAE_APP_ID}:undefined,
    installedCli:cli.installed,agy:cli.agy,
    // plan-wbagy23：仅向用户安装的 agy.exe 透传宿主目录以读取现有 agy login 登录态，Rust 服务自身环境仍完全隔离。
    agyHostEnv:inheritAccountAdapters&&cli.agy?{HOME:hostCliEnv.HOME||hostCliEnv.USERPROFILE,USERPROFILE:hostCliEnv.USERPROFILE||hostCliEnv.HOME,LOCALAPPDATA:hostCliEnv.LOCALAPPDATA,APPDATA:hostCliEnv.APPDATA}:undefined,
    codex:inheritAccountAdapters&&process.env.CHATCODER_CODEX_EXE?{exe:process.env.CHATCODER_CODEX_EXE,sha256:process.env.CHATCODER_CODEX_SHA256}:cli.codex,
    home:backendHome,expected:revision,projectSource:!probe,hostShutdown:!probe,
    nativeWorkbench:!probe&&!localUserValidation,
    nativeWorkbenchStop:releaseExactStop&&!probe&&!localUserValidation,
    projectSourceUnavailable:()=>projectSource?.invalidate(),
    closed:()=>void quit(new Error("Rust 本地服务已意外停止"))});
  const ready=await backend.start();
  if(quitting)return;
  updateSplash("正在准备界面…");
  assets=mountNative({electron,runtime:backend,frontend:resolveFrontendDir(),observe:probe?.observe});
  const captureMain=e=>{
    const win=mainWindow;
    if(quitting||!win||e.sender!==win.webContents)return;
    const sameDocument=assets.captureSender(e,"index.html");
    if(sameDocument)return ()=>!quitting&&mainWindow===win&&sameDocument();
  };
  require("./native-collab-picker.cjs").installCollabPicker({ipcMain:electron.ipcMain,dialog,captureMain,
    mainWindow:()=>mainWindow,save:backend.saveCli,load:async()=>{
      const result=await backendRequest("http://127.0.0.1:"+backend.getPort()+"/api/settings/global");
      if(!result.ok)throw Error("设置读取失败");
      return result.json();
    }});
  const workbenchPipe=backend.workbenchPrivate();
  if(workbenchPipe?.connected())ownedWorkbench=installOwnedWorkbench({ipcMain:electron.ipcMain,
    dialog,BrowserWindow,captureMain,mainWindow:()=>mainWindow,pipe:workbenchPipe,
    canRequestStop:()=>backend.canRequestNativeStop()});
  workflowViewRevocation=installWorkflowViewRevocation({ipcMain:electron.ipcMain,captureMain,
    mainWindow:()=>mainWindow,onRevoked:observed=>ownedWorkbench?.revoke(observed)});
  // Renderer may only discard advisory state, never inspect, choose or authorize it.
  electron.ipcMain.on("project-source:invalidate",(e,...args)=>{
    if(args.length===0&&captureMain(e))projectSource?.invalidate();
  });
  // plan-r0108-2：电脑操控全屏蓝光覆盖层 + 顶栏状态与实时语音通道（探针模式不启用）。
  if(!probe){
    desktopOverlay=require("./desktop-overlay.cjs").createDesktopOverlay({
      electron,getMainWindow:()=>mainWindow,getBackendPort:()=>backend?.getPort?.()||0,backendRequest,log,
    });
  }
  electron.ipcMain.on("desktopOverlay:update",(e,payload)=>{
    if(captureMain(e))desktopOverlay?.update(payload);
  });
  electron.ipcMain.on("desktopOverlay:voicePrefs",(e,prefs)=>{
    if(captureMain(e))desktopOverlay?.setVoicePrefs(prefs);
  });
  // plan-r0108-15：全局内存巡检、自动回收与诊断面板实时进程树遥测（探针模式不启用）。
  if(!probe){
    memoryReclaimer=require("./memory-reclaimer.cjs").createMemoryReclaimer({
      getMainWindow:()=>mainWindow,
      getBackendPid:()=>backend?.getPid?.()||0,
      isBusy:()=>host.browserAgentApi?.isBusy?.()===true,
      log,logErr,
    });
    memoryReclaimer.watchWindow(win);
    memoryReclaimer.start();
  }
  electron.ipcMain.handle("diagnostics:memory",e=>{
    if(!captureMain(e)||!memoryReclaimer)return null;
    return memoryReclaimer.snapshot();
  });
  electron.ipcMain.handle("diagnostics:reclaimMemory",async(e,level)=>{
    if(!captureMain(e)||!memoryReclaimer)return null;
    const mode=level==="soft"?"soft":"deep";
    return memoryReclaimer.reclaim(mode,"manual",true);
  });
  electron.ipcMain.handle("backend:getNativeCapabilities",e=>{
    if(!captureMain(e))throw Error("不可用");
    // plan-r0108-2：正式发布版向渲染层透传 release 标记，避免显示预览期「独立工作区」提示，同时不影响探针模式键集契约。
    return isRelease && !probe ? { ...ready.capabilities, release: true } : ready.capabilities;
  });
  electron.ipcMain.handle("backend:openTraeLogin",async(e,providerId,id)=>{
    const current=captureMain(e);
    if(!ready.capabilities.traeAccounts||!current)return false;
    try{
      const url=await backend.traeLogin(providerId,id);
      if(!current())return false;
      await electron.shell.openExternal(url);
      return true;
    }catch{return false;}
  });
  electron.ipcMain.handle("backend:openAntigravityLogin",async(e,providerId,id)=>{
    const current=captureMain(e);
    if(!ready.capabilities.antigravityAccounts||!current)return false;
    try{
      const url=await backend.googleLogin(providerId,id);
      if(!current())return false;
      await electron.shell.openExternal(url);
      return true;
    }catch{return false;}
  });
  electron.ipcMain.handle("backend:openTa3Page",async(e,providerId,id)=>{
    const current=captureMain(e);
    if(!ready.capabilities.keyStorage||!current)return false;
    try{
      const url=await backend.ta3Page(providerId,id);
      if(!current())return false;
      await electron.shell.openExternal(url);
      return true;
    }catch{return false;}
  });
  electron.ipcMain.handle("backend:openWorkbuddyLogin",async(e,providerId,id)=>{
    // plan-20261217-kernel：渲染进程只交编号，授权地址由主进程从当前受信服务重新取得。
    const current=captureMain(e);
    if(!ready.capabilities.keyStorage||!current)return false;
    try{
      const url=await backend.workbuddyUrl(providerId,id);
      if(!current())return false;
      await electron.shell.openExternal(url);
      return true;
    }catch{return false;}
  });
  electron.ipcMain.handle("backend:openCodexLogin",async(e,id)=>{
    const current=captureMain(e);
    if(!ready.capabilities.codexAccounts||!current)return false;
    try{
      const url=await backend.loginUrl(id);
      if(!current())return false;
      await electron.shell.openExternal(url);
      return true;
    }catch{return false;}
  });
  try{
    pet.registerPetIpc({log,logErr,nativeHost:host,getMainWindow:()=>mainWindow,getBackendPort:backend.getPort});
    pet.hookMainWindow();
  }catch(e){logErr("[pet] "+(e?.message||e));}
  probe?.listen(win,ready);
  if(splashLoaded&&!win.isDestroyed()){
    // 保证入场动画完整呈现后再执行离场，避免冷启动过快时闪屏
    const minWait=Math.max(0,1100-(Date.now()-splashStart));
    if(minWait>0)await new Promise(r=>setTimeout(r,minWait));
    if(!quitting&&!win.isDestroyed()){
      try{await win.webContents.executeJavaScript("window.__chatcoderLoading?.leave()");}catch{}
      // plan-ui02-1 与 loading.html 同步，角色退场延迟 220ms 后页面再淡出 360ms。
      await new Promise(r=>setTimeout(r,580));
    }
  }
  if(quitting||mainWindow!==win||win.isDestroyed())return;
  await openUI(win,"index.html");
  if(probe){await probe.run(win,backend);return quit();}
  if(isRelease)desktopUpdates.initAutoUpdater();
  void syncPluginConnector();
  if(quitting||mainWindow!==win||win.isDestroyed())return;
  if(ownedWorkbench)try{
    const menu=Menu.getApplicationMenu()??new Menu();
    menu.append(new MenuItem({label:"桌面工作台(&W)",submenu:[
      {label:"在桌面打开当前会话候选…",click:(_item,focused)=>void ownedWorkbench?.open(focused)},
      {label:"查看已打开的桌面工作台",click:(_item,focused)=>void ownedWorkbench?.show(focused)},
      {label:"返工一个本地校验步骤…",click:(_item,focused)=>void ownedWorkbench?.rework(focused)},
      {label:"核对上一笔返工回执",click:(_item,focused)=>void ownedWorkbench?.receipt(focused)},
      ...(backend.canRequestNativeStop()?[
        {label:"核对整会话停止范围…",click:(_item,focused)=>void ownedWorkbench?.requestStop(focused)},
        {label:"只读核对本次停止请求",click:(_item,focused)=>void ownedWorkbench?.stopReceipt(focused)},
      ]:[]),
      {label:"关闭桌面工作台",click:(_item,focused)=>ownedWorkbench?.close(focused)},
    ]}));
    Menu.setApplicationMenu(menu);
  }catch{ownedWorkbench.dispose();ownedWorkbench=undefined;}
  if(backend.canHostShutdown())try{
    const menu=Menu.getApplicationMenu()??new Menu();
    menu.append(new MenuItem({label:"应用",submenu:[
      {label:"安全退出",click:(_item,focused)=>{
        if(focused!==win||mainWindow!==win||win.isDestroyed()||!backend.getPort())return;
        const wc=win.webContents;
        // Electron supplies the focused main window. No renderer/IPC argument
        // can create this capture or invoke this native menu command.
        const current=captureMain({sender:wc,senderFrame:wc.mainFrame});
        if(current?.())void quit(undefined,true,win);
      }},
    ]}));
    Menu.setApplicationMenu(menu);
  }catch{/* The optional menu cannot change the existing window-close flow. */}
  if(backend.canProbeProjectRoot())try{
    projectSource=nativeProjectSource({dialog,probe:backend.probeProjectRoot,available:backend.canProbeProjectRoot,capture:focused=>{
      const win=mainWindow;
      if(!win||win!==focused||win.isDestroyed())return;
      const wc=win.webContents;
      // Only Electron supplies this native menu window. No IPC arguments are used.
      return captureMain({sender:wc,senderFrame:wc.mainFrame});
    }});
    const menu=Menu.getApplicationMenu()??new Menu();
    menu.append(new MenuItem({label:"项目目录",submenu:[
      {label:"核验已登记项目目录…",click:(_item,focused)=>void projectSource?.choose(focused)},
      {label:"查看本窗核验状态",click:(_item,focused)=>void projectSource?.show(focused)},
    ]}));
    Menu.setApplicationMenu(menu);
  }catch{
    projectSource?.dispose();projectSource=null;
  }
  require("./native-profile-upgrade.cjs").registerUpgradeMenuItem({
    dialog,Menu,MenuItem,getMainWindow:()=>mainWindow,
    currentProfile:probe?null:path.join(backendHome,profileName),revision,
    exePath:path.join(process.resourcesPath,"server","chatcoder-native","chatcoder-server-rs.exe"),
  });
  if(pet.isEnabled()){pet.createPetWindow();pet.syncVisibility();}
}
app.whenReady().then(run).catch(e=>{
  if(!quitting)void quit(e);
  else logErr("退出中的启动准备已结束："+String(e?.message||e));
});
