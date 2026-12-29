// 由主进程在原初始化阶段安装；所有窗口与端口引用均在调用时解析。
const { app, ipcMain, Notification } = require("electron");



// Native capabilities are owned by the current BrowserWindow and its exact index document.
// The ordinary desktop entry has neither native hook and retains its established behavior.
function currentNativeMain(host,event) {
  try {
    const win=host.mainWindow;
    const wc=event?.sender,frame=event?.senderFrame;
    if(!win||win.isDestroyed()||!wc||win.webContents!==wc||!frame||wc.mainFrame!==frame)return;
    const document=host.captureSender?.(event,"index.html");
    if(!document)return;
    const current=()=>host.mainWindow===win&&document();
    if(current())return {win,wc,frame,current};
  } catch { /* An unavailable or replaced window has no authority. */ }
}

function registerNativePty({ipc,app,host,resolveProject,onExit=()=>{},logErr=()=>{}}) {
  const pending=new Map(), groups=new Map();
  let next=0,quitting=false;
  // resolveProject is private to the host, currently not wired in the product. A
  // renderer cwd, working-tree hint, file-picker receipt or shell is not authorization.
  const unavailable={id:0,error:"终端不可用：本机尚未验证此窗口的项目目录。"};
  function valid(record) {
    try { return !quitting&&record.owner.current()&&record.project.current()===true; }
    catch { return false; }
  }
  function detach(record,stop) {
    if(pending.get(record.id)!==record)return;
    pending.delete(record.id);
    record.group.records.delete(record);
    if(record.group.records.size===0)record.group.detach();
    for(const off of [record.offData,record.offExit])try{off?.();}catch{}
    // This is a best-effort stop of the original owned handle, not a process
    // tree exit acknowledgement. No later client can adopt it or get its data.
    if(stop)try{record.handle.kill();}catch{logErr("本机终端停止请求失败");}
  }
  function acquireGroup(owner) {
    const existing=groups.get(owner.wc);
    if(existing)return existing;
    const {win,wc}=owner;
    const group={records:new Set(),detach:()=>{
      if(groups.get(wc)!==group)return;
      groups.delete(wc);
      for(const [name,listener] of events)wc.removeListener(name,listener);
      win.removeListener("closed",stop);
    }};
    const stop=()=>{for(const rec of [...group.records])detach(rec,true);};
    const start=(event,_url,legacySame,legacyMain)=>{
      if((event.isMainFrame??legacyMain)===true&&(event.isSameDocument??legacySame)!==true)stop();
    };
    const top=(event,_url,_same,legacyMain)=>{if((event.isMainFrame??legacyMain)!==false)stop();};
    const events=[
      ["did-start-navigation",start],["will-navigate",top],["will-redirect",top],["did-navigate",stop],
      ["destroyed",stop],["render-process-gone",stop],
    ];
    groups.set(wc,group);
    for(const [name,listener] of events)wc.on(name,listener);
    win.once("closed",stop);
    return group;
  }
  function stopAll(){
    quitting=true;
    for(const rec of [...pending.values()])detach(rec,true);
  }
  app.once("before-quit",stopAll);
  app.once("will-quit",stopAll);
  onExit(stopAll);

  function owned(event,id){
    const rec=pending.get(id);
    if(!rec||event?.sender!==rec.owner.wc||event?.senderFrame!==rec.owner.frame)return;
    if(!valid(rec)){detach(rec,true);return;}
    return rec;
  }
  function shape(n,fallback,max){return Number.isSafeInteger(n)&&n>0&&n<=max?n:fallback;}
  ipc.handle("pty:spawn",(event,opts)=>{
    const owner=currentNativeMain(host,event);
    if(!owner||quitting)return {id:0,error:"终端不可用：请求不属于当前工作台。"};
    // Only a private pre-bound factory may start a terminal. No resolver is
    // injected by native-main. The legacy shell factory inherits the environment
    // and is deliberately not used here, even after a renderer lease is verified.
    // plan-ui9fix23：cwd/shell 仅交给宿主私有解析器做目录存在性与白名单校验，
    // project.spawn 仍仅接收尺寸参数，保持既有安全契约。
    let project;
    try {project=resolveProject?.({window:owner.win,contents:owner.wc,frame:owner.frame,cwd:opts?.cwd,shell:opts?.shell});}catch{return unavailable;}
    if(!project||typeof project.spawn!=="function"||typeof project.current!=="function"||
        !valid({owner,project}))return unavailable;
    const id=++next;
    let record,handle;
    try{
      handle=project.spawn({id,cols:shape(opts?.cols,80,1000),rows:shape(opts?.rows,24,500)});
      if(!handle?.pid){handle?.kill();return {id:0,error:"无法启动终端进程"};}
      const group=acquireGroup(owner);
      record={id,owner,project,group,handle};
      group.records.add(record);
      pending.set(id,record);
      if(!valid(record)){detach(record,true);return unavailable;}
      function subscribe(key,register,callback){
        const off=register.call(handle,callback);
        if(pending.get(id)===record)record[key]=off;
        else off?.();
      }
      subscribe("offData",handle.onData,chunk=>{
        if(pending.get(id)!==record)return;
        if(!valid(record)){detach(record,true);return;}
        try{owner.frame.send("pty:data",id,chunk);}catch{detach(record,true);}
      });
      subscribe("offExit",handle.onExit,code=>{
        if(pending.get(id)!==record)return;
        const deliver=valid(record);
        detach(record,false);
        if(deliver&&valid(record))try{owner.frame.send("pty:exit",id,code);}catch{}
      });
      if(pending.get(id)!==record)return {id:0,error:"终端进程已退出"};
      return {id,pid:handle.pid,isPty:handle.isPty};
    }catch{
      if(record)detach(record,true);
      else try{handle?.kill();}catch{}
      return {id:0,error:"无法启动终端进程"};
    }
  });
  function act(e,id,effect){
    const rec=owned(e,id);
    if(!rec)return;
    try{effect(rec.handle);}catch{detach(rec,true);}
  }
  ipc.on("pty:write",(e,id,data)=>{if(typeof data==="string")act(e,id,h=>h.write(data));});
  ipc.on("pty:resize",(e,id,cols,rows)=>act(e,id,h=>h.resize(shape(cols,80,1000),shape(rows,24,500))));
  ipc.on("pty:kill",(e,id)=>{const rec=owned(e,id);if(rec)detach(rec,true);});
}
module.exports = function registerWindowIpc(host) {
  const { log, logErr, effects } = host;
  const native = typeof host.captureSender === "function" || typeof host.openUI === "function";
  // ── IPC:窗口控制 ──
  const canControlWindow=event=>!native||!!currentNativeMain(host,event);
  ipcMain.on("window:minimize", event => { if (canControlWindow(event)&&host.mainWindow) host.mainWindow.minimize(); });
  ipcMain.on("window:maximizeToggle", event => {
    if(!canControlWindow(event))return;
    // plan-31-151 S2：统一走系统原生 maximize/unmaximize（含玻璃开启）。
    // plan-31-152 S5-2：加日志——"点缩放没反应"需要区分「IPC 未到达」与「maximize 被忽略」，
    //   这条日志让两种情况在 main.log 里可判定。
    if (!host.mainWindow) { log("[chatcoder] window:maximizeToggle 收到，但 mainWindow 为空"); return; }
    let before = false;
    try { before = host.mainWindow.isMaximized(); } catch { /* ignore */ }
    log("[chatcoder] window:maximizeToggle → isMaximized =", before, "→", before ? "unmaximize" : "maximize");
    effects.togglePseudoMaximize(host.mainWindow);
  });
  ipcMain.on("window:close", event => { if (canControlWindow(event)&&host.mainWindow) host.mainWindow.close(); });

  // ── plan-31-151 S3：自研标题栏拖拽（_dragSession / pumpWindowDrag / startWindowDrag /
  //   endWindowDrag / window:dragStart / window:dragMove / window:dragEnd）已整体删除 ──
  //   标题栏改回 -webkit-app-region:drag（系统原生拖拽/双击/右键菜单），
  //   不再需要从渲染层 IPC 上报坐标逐帧 setBounds。

  // 渲染层查询当前窗口**实际**玻璃状态（保留通道：渲染层据此决定是否降级不透明度）。
  ipcMain.handle("window:getGlassActive", () => effects._glassActive === true);

  // ── IPC:修复文本输入状态（输入框"能删不能输"卡死的兜底）──
  // 保留 API 兼容与节流，但不再触碰任何焦点：调用 webContents.focus() 会与
  // <webview> guest 协商焦点并反复重置 Windows TSF/IME 关联（卡死根因之一）。
  let _lastFixTextTime = 0;
  ipcMain.handle("window:fixTextInput", () => {
    if (!host.mainWindow || host.mainWindow.isDestroyed()) return false;
    const now = Date.now();
    if (now - _lastFixTextTime < 300) return true; // 300ms 节流防风暴
    _lastFixTextTime = now;
    log("[chatcoder] fixTextInput: requested (no-op: focus managed by OS/Chromium)");
    return true;
  });

  // ── IPC：毛玻璃模式（plan-546 / plan-548 / plan-308-1542 / plan-26-126 P1）──
  // plan-26-126 P1（用户明确要求）：**开启毛玻璃不再直接生效，改为下次重启后生效**。
  //
  // 为何改成重启生效（三个已确定的根因，均有实测依据）：
  //   ① 运行期翻转 Win11 窗口底色（setBackgroundColor）会让 DWM 合成状态与渲染层缓存失步
  //      → 左侧面板出现异常色块、从设置页返回后残留上一页浅残影，**重启后即正常**（用户实测）；
  //   ② applyUiVars 在**每次偏好变更**时都会调这个 IPC（拖滑杆 / 提交面板宽度 / 切语言…），
  //      于是"即时生效"在高频偏好写入下变成持续重创合成管线 → 界面无响应数秒；
  //   ③ 窗口底色只能在构造期可靠生效（transparent 也是构造参数）。
  // 因此这里只做**落盘**：材质与窗口底色都交由下次 createWindow 一次性决定，
  // 返回 needRestart=true，由设置页提示用户重启（不再做任何运行期材质/底色变更）。
  ipcMain.handle("window:setGlass", (_e, on) => {
    const want = !!on;
    const applied = effects.readGlassPref(); // 当前窗口**实际**采用的材质状态
    effects.writeGlassPref(want);           // 仅落盘：供下次启动建窗时读取
    effects._glassWanted = want;            // 同步内存态（供伪最大化/还原时的材质补偿使用）
    const needRestart = want !== applied;
    log("[chatcoder] glass: setGlass =", want, JSON.stringify({ needRestart, appliedBefore: applied }));
    return {
      ok: true,
      backend: effects.blurBackend().backend,
      // 与本次窗口实际生效状态不一致 ⇒ 需重启才能看到变化
      needRestart,
      applied,
      wanted: want,
    };
  });

  /** plan-26-126 P1：一键重启（设置页提示条上的按钮）。
   *  用 app.relaunch + app.exit：比让渲染层刷新页面更彻底（窗口会按新偏好重建）。 */
  ipcMain.handle("app:relaunch", (event) => {
    if(!canControlWindow(event))return {ok:false,reason:"仅允许主工作台重启"};
    try {
      // plan-73-344：重启前先落盘再退出——flush 挂起的偏好备份 + 刷 DOMStorage 未提交数据，
      // 延时 150ms 让异步提交完成。此前直接 app.exit(0)（强退），「改完设置立刻重启」会丢
      // 最后一次写入（用户实测：消息行距改 2.2，重启回到默认 1.7）。
      effects.flushUiPrefsBackup();
      effects.flushDomStorage();
      app.relaunch();
      setTimeout(() => app.exit(0), 150);
      return { ok: true };
    } catch (err) {
      logErr("[chatcoder] 重启失败:", err && err.message);
      return { ok: false, reason: err && err.message };
    }
  });

  // ── plan-26-116：能力探测 / 折射 / 自检 IPC 已移除 ──
  // window:glassCapability、window:liquidGlassCapability、window:setLiquidGlass、
  // window:glassSelfCheck 整体删去：设置页不再展示「系统模糊后端」「折射面板」「需重启」
  // 「玻璃诊断/自检」等提示性信息，只留一个「毛玻璃效果」开关 + 「玻璃强度」三档。

  // ── IPC:保持唤醒（对齐 zcode「运行会话时保持电脑唤醒」）──
  // S3（plan-41-197）：语义修正——原实现用 prevent-app-suspension，它只阻止系统
  // 挂起应用（App Nap 类），**不阻止显示器/系统睡眠**，与界面上“保持电脑唤醒”的
  // 描述不符（用户反馈“配置确认一下是否真的有效，假开关的话请完善”）。
  // 改为 prevent-display-sleep：阻止显示器休眠，这才是用户对“保持唤醒”的真实预期。
  // 一个原生锁，按窗口持有；离开路由没有销毁文档，不能因此释放。
  const activeWindows = new Map();
  let blocker = null;
  function release(sender) {
    const listener = activeWindows.get(sender);
    if (listener) {
      activeWindows.delete(sender);
      for (const event of ["destroyed", "render-process-gone", "did-navigate"]) {
        sender.removeListener(event, listener);
      }
    }
    if (activeWindows.size === 0 && blocker !== null) {
      try { require("electron").powerSaveBlocker.stop(blocker); }
      catch (err) { logErr("[chatcoder] 唤醒锁释放失败", err); return; }
      blocker = null;
    }
  }
  ipcMain.handle("power:setKeepAwake", (event, on) => {
    if(!canControlWindow(event))return false;
    const {sender}=event;
    if (on === true && !sender.isDestroyed()) {
      if (blocker === null) blocker = require("electron").powerSaveBlocker.start("prevent-display-sleep");
      if (!activeWindows.has(sender)) {
        const done = () => release(sender);
        activeWindows.set(sender, done);
        sender.on("destroyed", done);
        sender.on("render-process-gone", done);
        sender.on("did-navigate", done);
      }
    } else {
      release(sender);
    }
    return blocker !== null;
  });
  app.once("will-quit", () => {
    for (const sender of activeWindows.keys()) release(sender);
    if (blocker !== null) release(null);
  });

  // ── IPC:任务完成系统通知（R4）──
  // 三档语义由渲染层按全局设置（task_notify_mode）传入：
  //   always     始终弹；
  //   unfocused  仅主窗未聚焦/不可见/已最小化时弹（默认）——用户正看着窗口就不打扰；
  //   off        不弹。
  // 点击通知：还原/聚焦主窗，并通过 app:focusSession 让渲染层切回对应会话
  // （App.tsx 已监听该通道，与宠物面板「查看会话」同一路径）。
  ipcMain.handle("app:notifyTask", (event, payload) => {
    if(!canControlWindow(event))return false;
    try {
      const owner=native?currentNativeMain(host,event):undefined;
      if(native&&!owner)return false;
      const mode = String(payload?.mode || "unfocused");
      if (mode === "off") return false;
      if (mode !== "always") {
        const focused = !!host.mainWindow && !host.mainWindow.isDestroyed()
          && host.mainWindow.isVisible() && !host.mainWindow.isMinimized() && host.mainWindow.isFocused();
        if (focused) return false;
      }
      if (!Notification.isSupported()) return false;
      const sessionId = Number(payload?.sessionId ?? 0) || null;
      const notification = new Notification({
        title: String(payload?.title || "chatcoder"),
        body: String(payload?.body || ""),
      });
      notification.on("click", () => {
        try {
          if(owner&&!owner.current())return;
          const win=owner?.win??host.mainWindow;
          if(!win||win.isDestroyed())return;
          if(win.isMinimized())win.restore();
          win.show();
          win.focus();
          if(sessionId&&(!owner||owner.current()))(owner?.frame??win.webContents).send("app:focusSession",sessionId);
        } catch (err) {
          logErr("[chatcoder] 通知点击跳转失败:", err && err.message);
        }
      });
      notification.show();
      return true;
    } catch (err) {
      logErr("[chatcoder] 任务完成通知失败:", err && err.message);
      return false;
    }
  });

  // ── IPC:窗口 chrome 状态（plan-114-450）──
  // preload 在**文档解析前**同步读取，写入 <html> 的 data-maximized / data-native-corners——
  // 这两个属性决定「窗口四角由 DWM 原生圆角裁剪，还是由 CSS 自绘圆角」。
  // 为什么必须新增同步通道：原有注入走 executeJavaScript 且只覆盖"窗口状态变化"，
  //   页面导航换掉整个文档后属性丢失却不补发（见 syncWindowChromeState 的下发缓存），
  //   渲染层便会退回自绘 12px 圆角，与系统圆角错位成双层弧线。
  ipcMain.on("window:chrome-sync-get", (e) => {
    try {
      e.returnValue = {
        maximized: effects.isMaximizedLike(host.mainWindow),
        nativeCorners: effects.supportsNativeRoundedCorners(),
        inset: effects.clientInsetOf(host.mainWindow),
      };
    } catch {
      e.returnValue = { maximized: false, nativeCorners: false, inset: { top: 0, left: 0, right: 0 } };
    }
  });

  // ── IPC:主题偏好落盘（渲染进程切主题时同步，下次启动 loading 页按此适配深浅色）──
  ipcMain.on("theme:setTone", (e, tone) => { if(canControlWindow(e))effects.writeTonePref(tone); });
  ipcMain.on("theme:setPref", (e, theme) => {
    if(!canControlWindow(e))return;
    effects.writeThemePref(theme);
    // plan-387-1825 A10：切换主题后立即同步窗口**非客户区**（WS_CAPTION 边框 / 系统标题栏 /
    // 系统菜单）的深浅渲染。不同步的话，「深色应用 + 浅色系统」在小窗下会一直留一圈白边，
    // 而底色其实已经跟着主题变了——这正是用户看到的"覆盖不全的白底"。
    // 注：这里只改 DWM 的非客户区配色，不动窗口底色（运行期改底色会与 DWM 合成失步，
    // 见下方 glass IPC 的历史结论），因此不会引发色块/残影问题。
    try {
      if (host.mainWindow && !host.mainWindow.isDestroyed()) effects.syncWindowChromeState(host.mainWindow);
    } catch { /* 窗口未就绪时忽略 */ }
  });

  // ── IPC:UI 偏好备份（plan-73-344）──
  // 写入做 250ms 合并（拖滑杆高频变更不逐次写盘；退出前由 flushUiPrefsBackup 强制写完），
  // 读取走同步通道（启动时要与 localStorage 比对、决定用哪份，异步会让首帧闪默认值）。
  ipcMain.on("ui-prefs:save", (e, payload) => {
    if(!canControlWindow(e))return;
    if (!payload || typeof payload !== "object") return;
    effects._uiPrefsPending = payload;
    if (effects._uiPrefsTimer) return;
    effects._uiPrefsTimer = setTimeout(() => {
      effects._uiPrefsTimer = null;
      const p = effects._uiPrefsPending;
      effects._uiPrefsPending = null;
      if (p) effects.writeUiPrefsBackup(p);
    }, 250);
  });
  ipcMain.on("ui-prefs:load", (e) => { e.returnValue = canControlWindow(e)?effects.readUiPrefsBackup():null; });
  ipcMain.handle("app:getUsername", (e) => {
    if (!canControlWindow(e)) return "";
    try { return require("node:os").userInfo().username || ""; } catch { return ""; }
  });

  // ── IPC:终端 PTY（v2.2: node-pty 真 PTY，支持 resize/全屏程序；加载失败回退 spawn）──
  if(native)registerNativePty({ipc:ipcMain,app,host,resolveProject:host.resolveNativePtyProject,logErr,onExit:stop=>process.once("exit",stop)});
  else registerLegacyPty(ipcMain,host,log);

  // Legacy PTY is registered only by the ordinary desktop entry.
  function registerLegacyPty(ipcMain,host,log){
  const { createPty } = require("./pty.cjs");
  const ptyProcs = new Map(); // id -> pty handle
  let ptySeq = 0;
  ipcMain.handle("pty:spawn", (_event, opts) => {
    const id = ++ptySeq;
    const pty = createPty({
      id,
      cwd: (opts && opts.cwd) || process.cwd(),
      cols: (opts && opts.cols) || 80,
      rows: (opts && opts.rows) || 24,
      shell: opts && opts.shell,
    });
    if (!pty.pid) {
      log("pty spawn failed, no pid");
      return { id: 0, error: "无法启动终端进程" };
    }
    ptyProcs.set(id, pty);
    pty.onData((chunk) => {
      if (host.mainWindow && !host.mainWindow.isDestroyed()) {
        host.mainWindow.webContents.send("pty:data", id, chunk);
      }
    });
    pty.onExit((code) => {
      if (host.mainWindow && !host.mainWindow.isDestroyed()) {
        host.mainWindow.webContents.send("pty:exit", id, code);
      }
      ptyProcs.delete(id);
    });
    log("[pty] spawn id=" + id + " pid=" + pty.pid + " nodePty=" + pty.isPty + " shell=" + ((opts && opts.shell) || "auto"));
    return { id, pid: pty.pid, isPty: pty.isPty };
  });

  ipcMain.on("pty:write", (_event, id, data) => {
    const pty = ptyProcs.get(id);
    if (pty) pty.write(data);
  });

  ipcMain.on("pty:resize", (_event, id, cols, rows) => {
    const pty = ptyProcs.get(id);
    if (pty) {
      pty.resize(Number(cols) || 80, Number(rows) || 24);
    }
  });

  ipcMain.on("pty:kill", (_event, id) => {
    const pty = ptyProcs.get(id);
    if (pty) {
      try { pty.kill(); } catch {}
      ptyProcs.delete(id);
    }
  });

  }

  // ── 内置浏览器 · 本地加密凭据库与 AI 驱动（plan-771-3177 / plan-20261015-browser-agent）──
  // safeStorage 加密凭据仅服务用户侧 IPC，不暴露给后端或 AI 工具；同时向 browser-agent 提供右键菜单自动填充能力。
  const boundary=require("./native-operations.cjs").browserBoundary(host,require("electron"));
  const browserVaultApi = require("./browser-vault.cjs")({ getMainWindow: () => host.mainWindow, logErr, boundary });
  browserVaultApi.registerIpc();

  // 面板 webview 的后台节流、CDP 网络/弹窗接管、隐藏态截图、原生右键菜单与新窗口转标签，详见 browser-agent.cjs。
  // plan-693-2868 · docs/app1/11-host-bridge-protocol.md：微应用宿主桥（uid 映射 / 上行转发 /
  // 下行推送）也在同一模块里，建窗时通过返回的 hookMainWindow 挂上。
  host.browserAgentApi = require("./browser-agent.cjs")({
    getMainWindow: () => host.mainWindow,
    browserVault: browserVaultApi, boundary,
    log,
    logErr,
  });

  // ── IPC:浏览器工作台 ──
  ipcMain.handle("browser:writeImage", (event, data) => {
    if (!boundary.current(event) || typeof data !== "string" || data.length > 40_000_000
        || !data.startsWith("data:image/png;base64,")) return false;
    const { clipboard, nativeImage } = require("electron");
    const image = nativeImage.createFromDataURL(data);
    if (image.isEmpty()) return false;
    clipboard.writeImage(image);
    return true;
  });

  ipcMain.handle("browser:openDevTools", (event,id)=>{
    try{
      const target=boundary.target(event,id);
      if(!target?.current())return false;
      target.wc.openDevTools({mode:"detach"});
      return true;
    }catch(err){logErr("[chatcoder] 浏览器调试窗口打开失败",err);return false;}
  });
  ipcMain.handle("browser:capturePage",async(event,id)=>{
    try{
      const target=boundary.target(event,id);
      if(!target?.current())return null;
      const image=await target.wc.capturePage();
      return target.current()&&!image.isEmpty()?image.toDataURL():null;
    }catch(err){logErr("[chatcoder] 浏览器截图失败",err);return null;}
  });
};
module.exports.registerNativePty=registerNativePty;
