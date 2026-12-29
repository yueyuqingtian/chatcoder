// 由主进程在原初始化阶段安装；所有窗口与端口引用均在调用时解析。
const { BrowserWindow, ipcMain, dialog, shell } = require("electron");
const path = require("path");
const fs = require("fs");
const { randomBytes } = require("node:crypto");

module.exports = function registerPlugins(host) {
  const { backend, resolveIconPath, resolveFrontendDir, hardenWebviewAttach, log, logErr } = host;
  // Only the formal native entry has this signal; do not replace the legacy adapter.
  const fromEntry = (event, entry) => !host.allowedSender || host.allowedSender(event, entry);
  const guardSender = (event) => {
    if (host.allowedSender && (event.sender!==host.mainWindow?.webContents||!host.allowedSender(event,"index.html"))) throw new Error("未知请求来源");
  };
  // ── IPC:目录选择 ──
  ipcMain.handle("dialog:selectDirectory", async event => {
    const options = { properties: ["openDirectory", "createDirectory"], title: "选择工作目录" };
    // Other main-workbench settings also use this dialog. Its result is a path for
    // display/input, not a project grant and never a terminal launch credential.
    if (host.allowedSender) {
      const win=host.mainWindow;
      const current=win && !win.isDestroyed() && win.webContents===event.sender &&
        host.captureSender?.(event,"index.html");
      if (!current || !current()) return null;
      const result=await dialog.showOpenDialog(win,options);
      if (!current() || host.mainWindow!==win || win.isDestroyed() || result.canceled || !result.filePaths.length)
        return null;
      return result.filePaths[0];
    }
    const result = await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  // ── IPC:多选 md 文件（v1.1: 本地技能导入；v19: 支持目录+文件混合选择）──
  ipcMain.handle("dialog:selectFiles", async (e, filters, opts) => {
    guardSender(e);
    const properties = ["openFile", "multiSelections"];
    if (opts && opts.allowDirectories) properties.push("openDirectory");
    const options={properties,filters:Array.isArray(filters)&&filters.length?filters:[{name:"Markdown",extensions:["md"]}]};
    if(!host.allowedSender){
      const result=await dialog.showOpenDialog(options);
      return result.canceled?[]:result.filePaths;
    }
    const win=host.mainWindow,current=host.captureSender?.(e,"index.html");
    if(!current?.()||!win||win.isDestroyed())return [];
    const result=await dialog.showOpenDialog(win,options);
    if(!current()||win.isDestroyed()||host.mainWindow!==win||result.canceled)return [];
    return result.filePaths;
  });

  // ── IPC:后端端口透传（v2.1: 前端 BASE 去硬编码）──
  ipcMain.handle("backend:getPort", event => {
    guardSender(event);
    return host.port;
  });

  // ── plan-26-116：毛玻璃诊断 IPC（window:glassDiagnostics）已移除 ──
  // 诊断/回读/自检属「提示性信息」体系，本轮从用户可见面（设置页 + IPC）整体撤下；
  // electron/glass-diagnostics.cjs 仍保留（它提供 DWM FFI 与启动日志，属主进程内部依赖）。

  // 旧入口和新版入口都只展示清单，不将任何脚本文本带到渲染层。
  const { listUserPluginMetadata } = require("./plugin-metadata.cjs");
  ipcMain.handle("plugins:list", (e) => {
    guardSender(e);
    return listUserPluginMetadata();
  });

  // ── plan-external-microapps · docs/app1/13-external-microapps.md ──
  // 外置微应用宿主：扫描 ~/.chatcoder/microapps-ext/<appId>/microapp.json，按声明拉起进程、
  // 轮询 health 判定就绪，并提供一条 HTTP 调用通道给 AI。与内置微应用（app:// + 宿主桥）并存。
  const { createExternalMicroapps } = require("./external-microapps.cjs");
  const externalMicroapps = createExternalMicroapps({
    log: (...args) => log("[microapps-ext]", ...args),
    logErr: (...args) => logErr("[microapps-ext]", ...args),
  });

  ipcMain.handle("microappsExt:list", (e) => {
    guardSender(e);
    try { return { ok: true, apps: externalMicroapps.list() }; }
    catch (err) { return { ok: false, error: (err && err.message) || String(err) }; }
  });
  ipcMain.handle("microappsExt:start", async (event, id) => {
    guardSender(event);
    try { return await externalMicroapps.start(id); }
    catch (err) { return { ok: false, error: (err && err.message) || String(err) }; }
  });
  ipcMain.handle("microappsExt:stop", (event, id) => {
    guardSender(event);
    try { return externalMicroapps.stop(id); }
    catch (err) { return { ok: false, error: (err && err.message) || String(err) }; }
  });
  ipcMain.handle("microappsExt:status", (event, id) => {
    guardSender(event);
    try { return { ok: true, status: externalMicroapps.statusOf(id) }; }
    catch (err) { return { ok: false, error: (err && err.message) || String(err) }; }
  });
  ipcMain.handle("microappsExt:call", async (event, id, method, args) => {
    guardSender(event);
    try { return await externalMicroapps.call(id, method, args); }
    catch (err) { return { ok: false, error: (err && err.message) || String(err) }; }
  });

  // ── 微应用独立窗口（拓展页 / 已安装列表 / 右侧面板「在新窗口打开」）──
  //
  // 为什么需要独立窗口：微应用此前只能开在右侧面板的标签里，而右侧面板按会话分桶——
  // 用户不在任何会话里（首页 / 设置页）时就看不到它，表现为「点了没反应」。
  // 独立窗口是应用级窗口，与会话解耦：打开就能看到界面。
  //
  // 两种承载方式，按来源分流：
  //  · 外置微应用（自带前后端）：直接 loadURL 它自己的 http 地址，不注入宿主桥——它有自己的后端；
  //  · 内置微应用（app:// + 宿主桥）：加载本应用前端里的 microapp.html 外壳，外壳里放一个
  //    `<webview partition="persist:microapp">`，与右侧面板里的承载方式逐字一致（同一份
  //    hardenWebviewAttach 规则、同一个分区），所以宿主桥照常工作。
  //    窗口里的实例 uid 由渲染层派生为 `<标签uid>-w`（见 client/src/utils/microappWindow.ts），
  //    它与面板里的那个标签是两个独立实例，互不抢地址；上行请求仍由**主窗口**渲染层转后端
  //    （uid → sessionId 的绑定在那边，会话上下文因此不丢）。
  const microAppWindows = new Map(); // `builtin:<appId>` / `external:<appId>` → BrowserWindow

  // Formal built-in close reconciliation v1. The grouping key is never a
  // receipt. An opaque receipt is solely for close bookkeeping, not a UID,
  // session binding, window-opening right or capability to call a microapp.
  const closeReceipts = new Map(), openingCloseReceipts = new Map(), watchedOwners = new WeakSet();
  const closeReceiptLimit = 128;
  const unavailableReceipt = () => ({ ok: false, error: "微应用窗口回执已失效" });
  function ownerCurrent(owner) {
    try {
      return host.mainWindow === owner.win && !owner.win.isDestroyed() &&
        owner.win.webContents === owner.sender && owner.isCurrent();
    } catch { return false; }
  }
  function closeOwner(event) {
    try {
      const win = host.mainWindow;
      if (typeof host.openUI !== "function" || !win || win.isDestroyed() || win.webContents !== event.sender)
        return null;
      const isCurrent = host.captureSender?.(event, "index.html");
      const frame = event.senderFrame;
      if (!isCurrent || !isCurrent() || typeof frame?.send !== "function") return null;
      return { win, sender: event.sender, frame, isCurrent };
    } catch { return null; }
  }
  function dropRevokedCloseReceipts() {
    for (const [key, receipt] of closeReceipts)
      if (!ownerCurrent(receipt.owner)) closeReceipts.delete(key);
  }
  function watchCloseOwner(owner) {
    const { win, sender } = owner;
    if (watchedOwners.has(sender)) return;
    watchedOwners.add(sender);
    const forget = () => {
      for (const [key, receipt] of closeReceipts)
        if (receipt.owner.sender === sender) closeReceipts.delete(key);
    };
    // native-assets has already installed its identity/epoch hooks. Query that
    // exact document lease after navigation; do not infer it from a URL.
    for (const event of ["will-navigate", "will-redirect", "did-start-navigation", "did-navigate"])
      sender.on(event, dropRevokedCloseReceipts);
    sender.once("render-process-gone", forget);
    sender.once("destroyed", forget);
    win.once("closed", forget);
  }
  function settleCloseReceipt(key, receipt) {
    if (closeReceipts.get(key) !== receipt) return;
    if (!ownerCurrent(receipt.owner)) {
      closeReceipts.delete(key);
      return;
    }
    receipt.closed = true;
    // Until the renderer explicitly acknowledges its local registration,
    // record the close with no event. A later exact ACK consumes this result.
    if (!receipt.acked) return;
    try {
      receipt.owner.frame.send("microapp:windowClosed", { key, appId: receipt.appId });
      closeReceipts.delete(key);
    } catch {
      // If this exact document is still present it can reconcile by ACK.
      if (!ownerCurrent(receipt.owner)) closeReceipts.delete(key);
    }
  }

  function microAppWindowKey(kind, appId) {
    return (kind === "external" ? "external:" : "builtin:") + String(appId || "");
  }

  /** 已经开着就唤醒它（最小化时先还原），符合「重复打开要聚焦已有窗口」的预期。 */
  function focusMicroAppWindow(win) {
    if (!win || win.isDestroyed()) return false;
    try {
      if (win.isMinimized()) win.restore();
      if (!win.isVisible()) win.show();
      win.focus();
    } catch { return false; }
    return true;
  }

  function closeAllMicroAppWindows() {
    closeReceipts.clear();
    openingCloseReceipts.clear();
    for (const win of Array.from(microAppWindows.values())) {
      try { if (!win.isDestroyed()) win.close(); } catch { /* 退出路径尽力而为 */ }
    }
    microAppWindows.clear();
  }

  /** 打开（或聚焦）一个微应用独立窗口。opts 形状见 client/src/types/global.d.ts 的 MicroAppWindowOpts。 */
  function openMicroAppWindow(opts, owner = null) {
    const o = opts && typeof opts === "object" ? opts : {};
    const external = o.kind === "external";
    const appId = String(o.appId || "").trim();
    if (!appId) return { ok: false, error: "缺少 appId" };
    if (external && !/^https?:\/\//i.test(String(o.url || ""))) {
      return { ok: false, error: "外置微应用地址无效：" + String(o.url || "") };
    }
    const key = microAppWindowKey(external ? "external" : "builtin", appId);
    // An opted-in construction is hidden until its exact owner is admitted.
    // A reentrant open must not focus a still-pending physical window.
    if (openingCloseReceipts.has(key)) return unavailableReceipt();
    const existing = microAppWindows.get(key);
    if (!external && typeof host.openUI === "function" && typeof host.captureSender === "function"
        && existing && !existing.isDestroyed()) {
      // Do not focus a dead native shell. Let the ordinary window close release
      // its binding; host IPC has no acknowledgement of renderer-side binding.
      const unavailable = { ok: false, error: "微应用窗口不可用，请关闭旧窗口后重新打开" };
      try {
        const wc = existing.webContents;
        if (!wc || wc.isDestroyed() || wc.isCrashed()) return unavailable;
      } catch { return unavailable; }
    }
    if (focusMicroAppWindow(existing)) return { ok: true, key, reused: true };

    let receiptKey, receipt;
    if (owner) {
      if (existing && !existing.isDestroyed())
        return { ok: false, error: "微应用窗口不可用，请关闭旧窗口后重新打开" };
      dropRevokedCloseReceipts();
      if (!ownerCurrent(owner)) return unavailableReceipt();
      // Do not evict a live window or an early close that the exact caller
      // still has to reconcile. Capacity only refuses new v1 admissions.
      if (closeReceipts.size >= closeReceiptLimit)
        return { ok: false, error: "微应用窗口回执过多，请先关闭或核对现有窗口" };
      receiptKey = "close-v1-" + randomBytes(24).toString("hex");
      if (closeReceipts.has(receiptKey)) return unavailableReceipt();
      watchCloseOwner(owner);
      receipt = { owner, appId, admitted: false, acked: false, closed: false };
      closeReceipts.set(receiptKey, receipt);
      openingCloseReceipts.set(key, receipt);
    }

    let name, win, observedClose = false, readyToShow = false;
    const pendingReceiptCurrent = () => ownerCurrent(owner) &&
      closeReceipts.get(receiptKey) === receipt && openingCloseReceipts.get(key) === receipt;
    try {
      name = String(o.name || appId).trim() || appId;
      try {
        win = new BrowserWindow({
          width: 1100,
          height: 780,
          minWidth: 480,
          minHeight: 360,
          title: name + " · 微应用",
          autoHideMenuBar: true,
          // 全屏是用户明确要求的（F11 切换，Esc 退出；见下方 before-input-event）
          fullscreenable: true,
          backgroundColor: "#16181d",
          show: false,
          icon: resolveIconPath(),
          webPreferences: external
            // 外置微应用是第三方页面：不给 preload、不开 Node，与面板 webview 同等沙箱
            ? { contextIsolation: true, nodeIntegration: false, sandbox: true }
            // plan-align23-2 新版窗口外壳只控制自身全屏，页面桥仍按受信任的 webview 来源注入。
            : { preload: path.join(__dirname, host.allowedSender?"native-microapp-preload.cjs":"preload.cjs"),
                contextIsolation:true,nodeIntegration:false,sandbox:!!host.allowedSender,webviewTag:true },
        });
      } catch (err) {
        return { ok: false, error: "创建窗口失败：" + ((err && err.message) || err) };
      }

      try {
        if (!receipt || !win.isDestroyed()) startWindow();
      } catch (err) {
        if (!receipt || (!observedClose && !win.isDestroyed())) throw err;
      }
      if (!receipt) return { ok: true, key, reused: false };

      const closed = observedClose || win.isDestroyed();
      if (!pendingReceiptCurrent() || (!closed && microAppWindows.get(key) !== win))
        return unavailableReceipt();
      receipt.closed = closed;
      receipt.admitted = true;
      if (readyToShow) showWindow();
      return { ok: true, key: receiptKey, reused: false, closeReconciliation: 1 };
    } finally {
      if (receipt) {
        if (openingCloseReceipts.get(key) === receipt) openingCloseReceipts.delete(key);
        if (!receipt.admitted) {
          if (closeReceipts.get(receiptKey) === receipt) closeReceipts.delete(receiptKey);
          if (win && microAppWindows.get(key) === win) microAppWindows.delete(key);
          // Compensation applies only to this construction's never-admitted
          // child. Do not look a window up by key or close an established one.
          try { if (win && !win.isDestroyed()) win.destroy(); } catch { /* never reveal it */ }
        }
      }
    }

    function showWindow() {
      try {
        if (!win.isDestroyed() && (!receipt || microAppWindows.get(key) === win)) win.show();
      } catch { /* 已销毁 */ }
    }
    function startWindow() {
      microAppWindows.set(key, win);

      // 与主窗口同一份 webview 加固：内置窗口里的 webview 必须拿到宿主桥 preload，
      // 外置窗口里没有 webview，挂了也无副作用。
      win.webContents.on("will-attach-webview", hardenWebviewAttach);
      win.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https?:\/\//i.test(String(url || ""))) shell.openExternal(url);
        return { action: "deny" };
      });
      win.webContents.on("did-fail-load", (_e, code, desc, url, isMainFrame) => {
        // Opt-in uses only its exact close receipt; never broadcast an old
        // window key or its URL/query to whichever main document is current.
        if (receipt) return;
        logErr("[chatcoder] 微应用窗口加载失败:", code, desc, url);
        // 外置微应用的前端地址来自 15s TTL 的清单：进程若在这段时间里退出，窗口就会拿到一个
        // 已经死掉的地址。这里必须让用户看见，否则只剩一个白窗口。
        //  -3 = ERR_ABORTED（正常导航被打断），子框架失败也不算窗口失败，两种情况都不提示。
        if (!isMainFrame || code === -3) return;
        try {
          if (host.mainWindow && !host.mainWindow.isDestroyed()) {
            host.mainWindow.webContents.send("microapp:windowLoadFailed", { key, appId, name, code, desc, url });
          }
        } catch { /* 主窗口已关：应用正在退出，没人需要这条提示 */ }
      });
      // 全屏：F11 切换；已全屏时 Esc 退出（外置微应用页面没有宿主 UI，快捷键是唯一通用入口）。
      // 内置窗口里 `<webview>` 铺满整个窗口，键盘事件进的是**guest** 而不是宿主 webContents，
      // 所以同一个处理函数必须挂在两处：宿主（焦点在页面其它区域时）+ 每个 guest
      // （`did-attach-webview` 补挂，焦点进了微应用页面才算覆盖到）。
      const onFullscreenKey = (event, input) => {
        if (!input || input.type !== "keyDown") return;
        try {
          if (input.key === "F11") {
            event.preventDefault();
            win.setFullScreen(!win.isFullScreen());
          } else if (input.key === "Escape" && win.isFullScreen()) {
            event.preventDefault();
            win.setFullScreen(false);
          }
        } catch { /* 窗口销毁竞态 */ }
      };
      win.webContents.on("before-input-event", onFullscreenKey);
      win.webContents.on("did-attach-webview", (_e, guest) => {
        // guest 销毁时它的监听随之失效，不需要手动解绑
        try { guest.on("before-input-event", onFullscreenKey); } catch { /* guest 已分离 */ }
      });
      // 全屏态回传：内置窗口的外壳据此切换按钮图标与说明（外置页面没有渲染层可收）
      const pushFullscreen = () => {
        try { if (!win.isDestroyed()) win.webContents.send("microapp:windowFullscreen", win.isFullScreen()); } catch { /* 未就绪忽略 */ }
      };
      win.on("enter-full-screen", pushFullscreen);
      win.on("leave-full-screen", pushFullscreen);

      if (!external && typeof host.openUI === "function" && typeof host.captureSender === "function") {
        const wc = win.webContents;
        wc.once("render-process-gone", () => {
          try {
            if ((receipt && !receipt.admitted) || microAppWindows.get(key) !== win ||
                win.isDestroyed() || wc.isDestroyed() || win.webContents !== wc || !win.isFullScreen()) return;
            // The dead outer renderer cannot handle Esc. Restore the native
            // frame for manual close; do not restore or replace the renderer.
            win.setFullScreen(false);
          } catch { /* the physical window may already be closing */ }
        });
      }

      win.on("closed", () => {
        const ownsGroup = microAppWindows.get(key) === win;
        if (ownsGroup) microAppWindows.delete(key);
        if (receipt) {
          // Don't fall back to the old aggregate key, even after revoked
          // receipts or app shutdown. Another instance may own that key now.
          observedClose = true;
          settleCloseReceipt(receiptKey, receipt);
          return;
        }
        if (!ownsGroup) return; // a stale close cannot detach a replacement window
        // 通知主窗口渲染层释放该窗口实例的宿主桥绑定（uid 绑定不释放会一直占着那张表）
        try {
          if (host.mainWindow && !host.mainWindow.isDestroyed()) host.mainWindow.webContents.send("microapp:windowClosed", { key, appId });
        } catch { /* 主窗口已关：应用正在退出，无需清理 */ }
      });

      if (!external) {
        // 登记为微应用宿主窗口：它里面的 webview 也是微应用 guest，AI 的 microapp_call 要能找到它
        try { if (host.browserAgentApi) host.browserAgentApi.hookMicroappHostWindow(win.webContents); }
        catch (err) { logErr("[chatcoder] 微应用窗口宿主登记失败:", (err && err.message) || err); }
      }

      const query = {
        appId,
        version: String(o.version || ""),
        entry: String(o.entry || ""),
        uid: String(o.uid || ""),
        sessionId: o.sessionId == null ? "" : String(o.sessionId),
        name,
      };
      if (receipt) {
        if (!pendingReceiptCurrent() || observedClose || win.isDestroyed()) return;
        win.once("ready-to-show", () => {
          readyToShow = true;
          if (receipt.admitted) showWindow();
        });
      }
      if (external) {
        win.loadURL(String(o.url));
      } else if(host.openUI){
        void host.openUI(win,"microapp.html",query).catch(()=>{if(!win.isDestroyed())win.close();});
      } else {
        const file = path.join(resolveFrontendDir(), "microapp.html");
        if (fs.existsSync(file)) {
          win.loadFile(file, { query });
        } else {
          // 开发态（未跑过 build）：与主窗口同一套降级——走 vite dev server
          win.loadURL("http://localhost:5173/microapp.html?" + new URLSearchParams(query).toString());
        }
      }
      if (!receipt) win.once("ready-to-show", showWindow);
    }
  }

  ipcMain.handle("microapp:openWindow", (event, opts) => {
    if (!fromEntry(event, "index.html") || host.allowedSender && event.sender !== host.mainWindow?.webContents)
      return { ok: false, error: "未知请求来源" };
    try {
      if (opts && typeof opts === "object" && opts.kind !== "external" && Object.hasOwn(opts, "closeReconciliation")) {
        const owner = opts.kind === "builtin" && opts.closeReconciliation === 1 && closeOwner(event);
        if (!owner) return { ok: false, error: "此工作台不支持请求的微应用关闭回执" };
        return openMicroAppWindow(opts, owner);
      }
      return openMicroAppWindow(opts);
    } catch (err) { return { ok: false, error: (err && err.message) || String(err) }; }
  });

  ipcMain.handle("microapp:ackWindowClose", (event, key) => {
    const owner = closeOwner(event);
    if (!owner || typeof key !== "string" || !/^close-v1-[a-f0-9]{48}$/.test(key))
      return unavailableReceipt();
    dropRevokedCloseReceipts();
    const receipt = closeReceipts.get(key);
    if (!receipt?.admitted || receipt.owner.win !== owner.win || receipt.owner.sender !== owner.sender ||
        receipt.owner.frame !== owner.frame || !ownerCurrent(receipt.owner)) return unavailableReceipt();
    if (receipt.closed) {
      closeReceipts.delete(key);
      return { ok: true, key, closed: true };
    }
    receipt.acked = true;
    return { ok: true, key, closed: false };
  });

  /** 内置微应用窗口外壳的「全屏」按钮（外置页面没有渲染层，走 F11）。 */
  ipcMain.handle("microapp:windowFullscreenToggle", (event) => {
    if (!fromEntry(event, "microapp.html")) return { ok: false, fullscreen: false };
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed() || host.allowedSender && ![...microAppWindows.values()].includes(win))
      return { ok: false, fullscreen: false };
    win.setFullScreen(!win.isFullScreen());
    return { ok: true, fullscreen: win.isFullScreen() };
  });

  // ── plan-20261017-goal12 项 12：Cordis 兼容插件宿主（dsh 插件协议）──
  const { createHost: createCordisHost } = require("./cordis-host.cjs");
  const { startPluginBridge } = require("./plugin-bridge.cjs");
  // 第三方插件安装在 ~/.chatcoder/plugins/<包名安全化>/（dsh 包格式，组合文件由 dsh.bundle.patch 指定）；
  // 安装、加载、启停与卸载都在主进程完成，界面通过 IPC 发起操作并读取状态。
  const cordisHost = createCordisHost({
    log: (...args) => log("[cordis]", ...args),
    logErr: (...args) => logErr("[cordis]", ...args),
    sendToRenderer: (channel, payload) => {
      try { if (host.mainWindow && !host.mainWindow.isDestroyed()) host.mainWindow.webContents.send(channel, payload); } catch { /* 渲染层未就绪时忽略 */ }
    },
  });
  ipcMain.handle("cordis:status", (e) => { guardSender(e); return cordisHost.readStatus(); });
  /** 插件集合变化（安装 / 启停 / 卸载 / 重载）后广播给所有窗口：设置页与插件界面即时刷新，无需重开页面。 */
  function broadcastCordisChanged() {
    const plugins = cordisHost.status();
    for (const win of BrowserWindow.getAllWindows()) {
      try { if (!win.isDestroyed()) win.webContents.send("cordis:changed", plugins); } catch { /* 未就绪窗口忽略 */ }
    }
  }
  ipcMain.handle("cordis:reload", async (e) => {
    guardSender(e);
    const r = await cordisHost.load();
    void syncPluginConnector();
    broadcastCordisChanged();
    return r;
  });

  // 第三方插件的工具经本机桥接暴露给 Agent：桥接在主进程启动，连接器（MCP 桥）登记在后端。
  const PLUGIN_CONNECTOR = "dsh-plugins";
  let pluginBridge = null;
  async function ensurePluginBridge() {
    if (!pluginBridge) {
      pluginBridge = await startPluginBridge({ host: cordisHost, root: cordisHost.root(), log: (...a) => log("[cordis]", ...a) });
    }
    return pluginBridge;
  }
  function backendApi(pathname, init = {}) {
    if (!backend.ready()) return Promise.reject(new Error('本地服务未就绪'));
    const request=host.backendRequest||fetch;
    return request(`http://127.0.0.1:${host.port}/api${pathname}`, {
      ...init,
      headers: { "content-type": "application/json", ...(init.headers || {}) },
    }).then(async (r) => {
      if (!r.ok) throw new Error(`后端返回 ${r.status}`);
      return r.status === 204 ? null : r.json();
    });
  }
  const listing = "/mcp-servers?source=plugin";
  function requireRow(row, id, active) {
    if (row?.name !== PLUGIN_CONNECTOR || row.source !== "plugin" || row.transport !== "stdio"
        || !Number.isSafeInteger(row.id) || row.id <= 0 || typeof row.is_active !== "boolean"
        || (id !== undefined && row.id !== id) || (active !== undefined && row.is_active !== active)) {
      throw new Error("第三方插件连接器的标识、来源或状态不一致，请在设置中核对。");
    }
    return row;
  }
  async function indexRow() {
    // 只读取摘要。启动时不再把其他连接器的命令、工具定义或账户信息一并拉到桌面进程。
    const rows = await backendApi(listing + "&summary=true");
    if (!Array.isArray(rows) || rows.some(r => typeof r?.name !== "string" || !r.name.trim())) {
      throw new Error("连接器清单不完整。");
    }
    const own = rows.filter(row => row.name === PLUGIN_CONNECTOR);
    if (own.length > 1) throw new Error("发现多个同名的第三方插件连接器，未自动更改。");
    return own.length ? requireRow(own[0]) : null;
  }
  async function readRow(entry) {
    const rows = await backendApi(listing + "&id=" + entry.id);
    if (!Array.isArray(rows) || rows.length !== 1) throw new Error("第三方插件连接器已变化。");
    return requireRow(rows[0], entry.id, entry.is_active);
  }
  function packageLine(row, want) {
    if (!Array.isArray(row.args) || row.args.length !== 2 || typeof row.command !== "string" || !row.command
        || row.args.some(v => typeof v !== "string" || !v) || row.url
        || path.basename(row.args[0]) !== "plugin-mcp.cjs"
        || path.basename(row.args[1]) !== path.basename(want.args[1])) {
      throw new Error("同名连接器不符合桌面插件入口约定，未自动更改。");
    }
    // 只核对本机桥所需的固定开关，保留用户的其他字段，不重复提交整个配置。
    if (row.env != null && (typeof row.env !== "object" || Array.isArray(row.env))) {
      throw new Error("连接器配置不完整。");
    }
    const patch = {};
    if (row.command !== want.command) patch.command = want.command;
    if (row.args.some((v, i) => v !== want.args[i])) patch.args = want.args;
    if (row.env?.ELECTRON_RUN_AS_NODE !== "1") {
      if (Object.keys(row.env || {}).length) throw new Error("连接器含自定义环境，请手动核对设置。");
      patch.env = want.env;
    }
    return Object.keys(patch).length ? patch : null;
  }

  async function synchronize() {
    if (!backend.ready()) return;
    let selected = await indexRow();
    const bridge = await ensurePluginBridge();
    const want = {
      command: process.execPath,
      args: [path.join(__dirname, "plugin-mcp.cjs"), bridge.file],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    };
    let changed = false;
    if (!selected) {
      // 首次登记只有关闭一种状态，启用由用户在连接器目录明确操作。
      const created = await backendApi("/mcp-servers", {
        method: "POST",
        body: JSON.stringify({
          name: PLUGIN_CONNECTOR,
          display_name: "第三方插件",
          description: "在应用内安装的 dsh 第三方插件提供的工具。插件安装后，在此启用连接器即可让 AI 调用。",
          source: "plugin", transport: "stdio", ...want, is_active: false,
        }),
      });
      selected = requireRow(created, undefined, false);
      changed = true;
    } else {
      const patch = packageLine(await readRow(selected), want);
      if (patch) {
        const update = await backendApi("/mcp-servers/" + selected.id, {
          method: "PATCH", body: JSON.stringify(patch),
        });
        requireRow(update, selected.id, selected.is_active);
        changed = true;
      }
    }
    if (changed) {
      const registered = requireRow(await indexRow(), selected.id, selected.is_active);
      if (packageLine(await readRow(registered), want)) throw new Error("未能核对第三方插件连接器的登记结果。");
    }
    if (selected.is_active && !requested) {
      await backendApi("/mcp-servers/" + selected.id + "/refresh-tools", { method: "POST" });
    }
  }

  // 多个窗口及启动、安装、重载可能同时触发。相同轮次只建一个桥，进行中的变更并入下一轮。
  let requested = false, inFlight = null;
  function syncPluginConnector() {
    requested = true;
    if (!inFlight) {
      inFlight = Promise.resolve().then(async () => {
        try {
          do {
            requested = false;
            await synchronize();
          } while (requested);
        } catch (e) {
          // 回执不明时不重复写入。下一次真实的插件变更或手动重载会重新核对目录。
          requested = false;
          logErr("[cordis] 同步第三方插件连接器失败：", e && e.message);
        } finally {
          inFlight = null;
        }
      });
    }
    return inFlight;
  }
  // 安装：选择插件目录或 npm pack 生成的 .tgz；校验失败时把原因原样返回给界面
  ipcMain.handle("cordis:install", async (e) => { guardSender(e);
    const result = await dialog.showOpenDialog(host.mainWindow, {
      title: "选择 dsh 插件",
      properties: ["openFile", "openDirectory"],
      filters: [{ name: "插件包", extensions: ["tgz"] }],
    });
    if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true };
    try {
      const plugin = await cordisHost.install(result.filePaths[0]);
      void syncPluginConnector();
      broadcastCordisChanged();
      return { ok: true, plugin, plugins: cordisHost.status() };
    } catch (e) {
      return { ok: false, error: String(e && e.message ? e.message : e) };
    }
  });
  ipcMain.handle("cordis:uninstall", async (e, name) => { guardSender(e);
    try {
      await cordisHost.uninstall(String(name));
      void syncPluginConnector();
      broadcastCordisChanged();
      return { ok: true, plugins: cordisHost.status() };
    } catch (e) {
      return { ok: false, error: String(e && e.message ? e.message : e) };
    }
  });
  ipcMain.handle("cordis:setEnabled", async (e, name, enabled) => { guardSender(e);
    try {
      const plugin = await cordisHost.setEnabled(String(name), Boolean(enabled));
      void syncPluginConnector();
      broadcastCordisChanged();
      return { ok: true, plugin, plugins: cordisHost.status() };
    } catch (e) {
      return { ok: false, error: String(e && e.message ? e.message : e) };
    }
  });

  return { closeAllMicroAppWindows, cordisHost, syncPluginConnector, externalMicroapps };
};
