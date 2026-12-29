// preload:通过 contextBridge 暴露受限 API 给前端
const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("chatcoderAPI", {
  // 选择工作目录(返回绝对路径或 null)
  selectDirectory: () => ipcRenderer.invoke("dialog:selectDirectory"),
  // plan-20261009-ui U1：拖入文件夹取绝对路径（Electron 32+ 移除了 File.path，只能经 webUtils；
  // 非磁盘文件（JS 构造的 File）返回空串，调用方据此提示「请拖入文件夹」）
  getPathForFile: (file) => {
    try { return webUtils.getPathForFile(file) || ""; } catch { return ""; }
  },
  // 多选 md 文件（v1.1: 本地技能导入；v19: opts.allowDirectories 支持目录+文件混合选择）
  chooseCollaborationCli: (tool) => ipcRenderer.invoke("collab:chooseProgram",tool),
  resetCollaborationCli: (tool) => ipcRenderer.invoke("collab:resetProgram",tool),
  selectFiles: (filters, opts) => ipcRenderer.invoke("dialog:selectFiles", filters, opts),
  // 后端端口（主进程探活后选定的实际端口，前端去硬编码）
  getBackendPort: () => ipcRenderer.invoke("backend:getPort"),
  ...(process.argv.includes("--chatcoder-isolated-profile")
    ? {getNativeCapabilities: () => ipcRenderer.invoke("backend:getNativeCapabilities"),
       // v1 caller ACKs the close receipt only after registering its own binding/subscription.
       ackMicroAppWindowClose: (key) => ipcRenderer.invoke("microapp:ackWindowClose", key),
       // Drop-only: no path, identity or receipt crosses the bridge.
       invalidateProjectSource: () => ipcRenderer.send("project-source:invalidate"),
       // 回到同一会话也不恢复过期的宿主绑定；没有授权或读取方法。
       invalidateWorkflowView: () => ipcRenderer.send("workflow-view:invalidate"),
       suggestWorkbenchSession: (project,session) => ipcRenderer.send("workbench-view:candidate",project,session),
       openWorkbuddyLogin: (providerId,id) => ipcRenderer.invoke("backend:openWorkbuddyLogin",providerId,id),
       openAntigravityLogin: (providerId,id) => ipcRenderer.invoke("backend:openAntigravityLogin",providerId,id),
       openTraeLogin: (providerId,id) => ipcRenderer.invoke("backend:openTraeLogin",providerId,id),
       openTa3Page: (providerId,id) => ipcRenderer.invoke("backend:openTa3Page",providerId,id),
       openCodexLogin: (id) => ipcRenderer.invoke("backend:openCodexLogin",id)} : {}),
  // 系统集成
  copyText: (text) => ipcRenderer.invoke("app:copyText", text),
  openPath: (p) => ipcRenderer.invoke("shell:openPath", p),
  showItemInFolder: (p) => ipcRenderer.invoke("shell:showItemInFolder", p),
  // plan-308-1542 需求5：在外部应用中打开目录（返回 { ok, launcher?, error? }，失败可提示）
  openInApp: (target, p) => ipcRenderer.invoke("shell:openInApp", target, p),
  // plan-308-1542：手动指定外部应用可执行文件（自动探测失败兼底）
  selectApp: (appName, currentPath) => ipcRenderer.invoke("app:selectApp", appName, currentPath),
  // plan-308-1542：查询已解析/已配置的启动器
  getExternalApps: () => ipcRenderer.invoke("app:getExternalApps"),
  // v23: 打开外部 URL（ta3 登录授权跳转，走系统默认浏览器）
  openExternal: (url) => ipcRenderer.invoke("shell:openExternal", url),
  // 终端 PTY
  ptySpawn: (opts) => ipcRenderer.invoke("pty:spawn", opts),
  ptyWrite: (id, data) => ipcRenderer.send("pty:write", id, data),
  ptyResize: (id, cols, rows) => ipcRenderer.send("pty:resize", id, cols, rows),
  ptyKill: (id) => ipcRenderer.send("pty:kill", id),
  onPtyData: (cb) => {
    const handler = (_e, id, data) => cb(id, data);
    ipcRenderer.on("pty:data", handler);
    return () => ipcRenderer.removeListener("pty:data", handler);
  },
  onPtyExit: (cb) => {
    const handler = (_e, id, code) => cb(id, code);
    ipcRenderer.on("pty:exit", handler);
    return () => ipcRenderer.removeListener("pty:exit", handler);
  },
  // webview 元素标注回传与 DevTools/截图
  writeBrowserImage: (png) => ipcRenderer.invoke("browser:writeImage", png),
  openBrowserDevTools: (webContentsId) => ipcRenderer.invoke("browser:openDevTools", webContentsId),
  captureBrowserPage: (webContentsId) => ipcRenderer.invoke("browser:capturePage", webContentsId),
  // plan-20261015-browser-agent：AI 驱动内置浏览器（节流 / CDP / 隐藏态截图 / 弹窗与新窗口事件）
  browserAgentPrepare: (webContentsId) => ipcRenderer.invoke("browserAgent:prepare", webContentsId),
  browserAgentExec: (webContentsId, op, args) => ipcRenderer.invoke("browserAgent:exec", webContentsId, op, args || {}),
  onBrowserAgentEvent: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on("browserAgent:event", handler);
    return () => ipcRenderer.removeListener("browserAgent:event", handler);
  },
  // plan-r0108-2：电脑操控全屏蓝光流光 HUD + 屏幕回复浮窗 + 实时语音纠偏事件桥
  updateDesktopOverlay: (payload) => ipcRenderer.send("desktopOverlay:update", payload || {}),
  syncVoicePrefs: (prefs) => ipcRenderer.send("desktopOverlay:voicePrefs", prefs || {}),
  onDesktopOverlayAction: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on("desktopOverlay:action", handler);
    return () => ipcRenderer.removeListener("desktopOverlay:action", handler);
  },
  // plan-r0108-15：全局内存监控与自动/手动回收通道
  getMemorySnapshot: () => ipcRenderer.invoke("diagnostics:memory"),
  reclaimMemory: (level) => ipcRenderer.invoke("diagnostics:reclaimMemory", level === "soft" ? "soft" : "deep"),
  onMemoryReclaim: (cb) => {
    const handler = (_e, payload) => cb(payload || {});
    ipcRenderer.on("memory:reclaim", handler);
    return () => ipcRenderer.removeListener("memory:reclaim", handler);
  },
  // plan-771-3177：内置浏览器安全密码库（safeStorage 加密存储；列表不返回明文密码）
  browserVaultList: (origin) => ipcRenderer.invoke("browserVault:list", origin),
  browserVaultSave: (entry) => ipcRenderer.invoke("browserVault:save", entry),
  browserVaultDelete: (id) => ipcRenderer.invoke("browserVault:delete", id),
  browserVaultCopyPassword: (id) => ipcRenderer.invoke("browserVault:copyPassword", id),
  browserVaultAutofill: (webContentsId, id) => ipcRenderer.invoke("browserVault:autofill", webContentsId, id),
  browserVaultSetNever: (origin, never) => ipcRenderer.invoke("browserVault:setNever", origin, never),
  browserVaultResolveLogin: (id, action) => ipcRenderer.invoke("browserVault:resolveLogin", id, action),
  // ── plan-693-2868 · docs/app1/11-host-bridge-protocol.md §4-§6：微应用宿主桥的渲染层入口 ──
  // 页面（微应用 webview）的 window.microapp.invoke 由主进程接住，转成这里的 hostRequest；
  // 渲染层拿到后转发后端，结果用 hostReply 回包（主进程再原样回给发起方页面）。
  // 下行推送（流式日志等）用 hostPush，按 uid 直达目标 guest。
  // 这三条就是协议里渲染层需要认识的全部频道，不要为了「顺手」再加旁路。
  onMicroappHostRequest: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on("microapp:hostRequest", handler);
    return () => ipcRenderer.removeListener("microapp:hostRequest", handler);
  },
  microappHostReply: (payload) => ipcRenderer.send("microapp:hostReply", payload || {}),
  microappHostPush: (payload) => ipcRenderer.invoke("microapp:hostPush", payload || {}),
  /* ── plan-external-microapps · docs/app1/13-external-microapps.md ──
     外置微应用宿主（主进程 electron/external-microapps.cjs）。外置微应用自带前后端与进程，
     不需要宿主桥；渲染层只负责「列清单 / 启停 / 查状态 / 调方法」这四件事。 */
  microappsExtList: () => ipcRenderer.invoke("microappsExt:list"),
  microappsExtStart: (id) => ipcRenderer.invoke("microappsExt:start", id),
  microappsExtStop: (id) => ipcRenderer.invoke("microappsExt:stop", id),
  microappsExtStatus: (id) => ipcRenderer.invoke("microappsExt:status", id),
  microappsExtCall: (id, method, args) => ipcRenderer.invoke("microappsExt:call", id, method, args || {}),
  /* 微应用**独立窗口**（拓展页 / 已安装列表 / 右侧面板「在新窗口打开」）：
     同一 appId 重复打开由主进程聚焦已有窗口，不再开第二个。窗口承载方式见 main.cjs 的
     openMicroAppWindow：外置微应用直接加载它自己的 http 地址，内置微应用加载 microapp.html 外壳。 */
  openMicroAppWindow: (opts) => ipcRenderer.invoke("microapp:openWindow", opts || {}),
  /** 内置微应用窗口外壳的全屏按钮（外置微应用页面走 F11 / Esc，主进程处理） */
  toggleMicroAppWindowFullscreen: () => ipcRenderer.invoke("microapp:windowFullscreenToggle"),
  onMicroAppWindowFullscreen: (cb) => {
    const handler = (_e, on) => cb(on === true);
    ipcRenderer.on("microapp:windowFullscreen", handler);
    return () => ipcRenderer.removeListener("microapp:windowFullscreen", handler);
  },
  /** 某个微应用独立窗口被关掉（主窗口据此释放该窗口实例的宿主桥 uid 绑定） */
  onMicroAppWindowClosed: (cb) => {
    const handler = (_e, payload) => cb(payload || {});
    ipcRenderer.on("microapp:windowClosed", handler);
    return () => ipcRenderer.removeListener("microapp:windowClosed", handler);
  },
  /** 微应用独立窗口加载失败（外置进程可能已退出 / 页面 404）：主窗口据此给用户一条可见提示 */
  onMicroAppWindowLoadFailed: (cb) => {
    const handler = (_e, payload) => cb(payload || {});
    ipcRenderer.on("microapp:windowLoadFailed", handler);
    return () => ipcRenderer.removeListener("microapp:windowLoadFailed", handler);
  },
  // 窗口控制
  minimizeWindow: () => ipcRenderer.send("window:minimize"),
  toggleMaximize: () => ipcRenderer.send("window:maximizeToggle"),
  closeWindow: () => ipcRenderer.send("window:close"),
  // plan-31-151 S2：主进程在 maximize/unmaximize 时通知渲染层——修复 frame:true +
  //   titleBarStyle:"hidden" 最大化时客户区外扩 8px 非客户区导致的边缘内容裁切。
  // plan-20261016-ux（问题 6）：第二个参数为客户区真实外扩量 { top, left, right }（正常为 0）
  onMaximizeChange: (cb) => {
    const handler = (_e, isMax, inset) => cb(isMax === true, inset && typeof inset === "object" ? inset : null);
    ipcRenderer.on("window:maximize-change", handler);
    return () => ipcRenderer.removeListener("window:maximize-change", handler);
  },
  // plan-31-151 S3：自研拖拽通道已移除（标题栏改回系统 -webkit-app-region:drag）。
  relaunchApp: () => ipcRenderer.invoke("app:relaunch"),
  // 修复文本输入状态（输入框"能删不能输"卡死的兜底：主进程重新同步焦点）
  fixTextInput: () => ipcRenderer.invoke("window:fixTextInput"),
  // 主进程完成 WebContents 焦点同步后通知渲染层重试 DOM 输入框聚焦。
  onRendererFocus: (cb) => {
    const handler = () => cb();
    ipcRenderer.on("window:renderer-focus", handler);
    return () => ipcRenderer.removeListener("window:renderer-focus", handler);
  },
  // 窗口几何运动：主进程在改尺寸前同步通知，渲染层据此暂停消息流重测。
  onWindowMotion: (cb) => {
    const handler = (_e, payload) => cb(payload || { active: false });
    ipcRenderer.on("window:motion", handler);
    return () => ipcRenderer.removeListener("window:motion", handler);
  },
  // 外部穿透开关（透桌面/其他软件颜色）
  setExternalBackdrop: (on) => ipcRenderer.send("window:setExternalBackdrop", !!on),
  // plan-546/plan-308-1542: 毛玻璃模式（Win11 acrylic / Win10 ACCENT 系统模糊 / mac vibrancy）
  setGlassMode: (on) => ipcRenderer.invoke("window:setGlass", !!on),
  // 查询当前窗口实际玻璃状态（false = 毛玻璃已关，标题栏/最大化走 Windows 原生行为）
  getGlassActive: () => ipcRenderer.invoke("window:getGlassActive"),
  // plan-26-116：液态玻璃（折射版）/玻璃诊断/自检的渲染层入口已全部移除（只保留毛玻璃）。
  // 当前系统用户名（侧栏底部用户条展示，对齐 zcode；经 IPC 获取以兼容 sandbox: true）
  getUsername: () => ipcRenderer.invoke("app:getUsername").catch(() => ""),
  // 保持唤醒开关（powerSaveBlocker）
  setKeepAwake: (on) => ipcRenderer.invoke("power:setKeepAwake", !!on),
  // R4：任务完成系统通知（三档：always / unfocused / off；点击通知回到对应会话）
  notifyTaskFinished: (payload) => ipcRenderer.invoke("app:notifyTask", payload || {}),
  // 主题偏好同步（主进程落盘，下次启动 loading 页按此适配深浅色）
  setTonePref: (tone) => ipcRenderer.send("theme:setTone", String(tone)),
  setThemePref: (theme) => ipcRenderer.send("theme:setPref", theme === "light" ? "light" : "dark"),
  // UI 偏好备份（plan-73-344）：localStorage 之外的第二落盘通道；读取为同步调用
  // （启动时须与 localStorage 比对取较新者，异步会让首帧闪默认值）
  setUiPrefs: (payload) => ipcRenderer.send("ui-prefs:save", payload),
  getUiPrefs: () => {
    try { return ipcRenderer.sendSync("ui-prefs:load"); } catch { return null; }
  },
  // 外挂插件：只读元数据，保留原 API 名称以兼容旧列表。
  listUserPluginMetadata: () => ipcRenderer.invoke("plugins:list"),
  listUserPlugins: () => ipcRenderer.invoke("plugins:list"),
  // Cordis 兼容插件（dsh 协议）：状态查询、重新加载、插件发来的界面通知
  cordisStatus: () => ipcRenderer.invoke("cordis:status"),
  cordisReload: () => ipcRenderer.invoke("cordis:reload"),
  cordisInstall: () => ipcRenderer.invoke("cordis:install"),
  cordisUninstall: (name) => ipcRenderer.invoke("cordis:uninstall", name),
  cordisSetEnabled: (name, enabled) => ipcRenderer.invoke("cordis:setEnabled", name, enabled),
  onCordisNotify: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on("cordis:notify", handler);
    return () => ipcRenderer.removeListener("cordis:notify", handler);
  },
  // 插件集合变化（安装 / 启停 / 卸载）后主进程主动推送，界面据此即时刷新
  onCordisChanged: (cb) => {
    const handler = (_event, plugins) => cb(plugins);
    ipcRenderer.on("cordis:changed", handler);
    return () => ipcRenderer.removeListener("cordis:changed", handler);
  },
  // 自动更新（electron-updater + GitHub Releases）
  checkForUpdates: () => ipcRenderer.invoke("app:checkForUpdates"),
  getUpdateState: () => ipcRenderer.invoke("app:getUpdateState"),
  downloadUpdate: () => ipcRenderer.invoke("app:downloadUpdate"),
  installUpdate: () => ipcRenderer.invoke("app:installUpdate"),
  // plan-20261022-update-route：取消下载 / 切回自建源（重置线路优先级后接着下）
  cancelUpdateDownload: () => ipcRenderer.invoke("app:cancelUpdateDownload"),
  switchUpdateSourceToPrimary: () => ipcRenderer.invoke("app:switchUpdateSource"),
  // plan-20261021-usage-update：更新设置（发现新版本自动静默下载等）
  getUpdateSettings: () => ipcRenderer.invoke("app:getUpdateSettings"),
  setUpdateSettings: (patch) => ipcRenderer.invoke("app:setUpdateSettings", patch || {}),
  // plan-20261024-update-channel：下载通道（镜像1 / 镜像2 / github）的测速与选择
  getUpdateChannels: () => ipcRenderer.invoke("app:getUpdateChannels"),
  measureUpdateChannels: () => ipcRenderer.invoke("app:measureUpdateChannels"),
  setUpdateChannel: (id) => ipcRenderer.invoke("app:setUpdateChannel", id),
  onUpdateChannels: (cb) => {
    const handler = (_e, snapshot) => cb(snapshot);
    ipcRenderer.on("app:updateChannels", handler);
    return () => ipcRenderer.removeListener("app:updateChannels", handler);
  },
  getAppVersion: () => ipcRenderer.invoke("app:getVersion"),
  onUpdateStatus: (cb) => {
    const handler = (_e, state) => cb(state);
    ipcRenderer.on("app:updateStatus", handler);
    return () => ipcRenderer.removeListener("app:updateStatus", handler);
  },
  // plan-230-1144 M4.2: 更新内容可见
  getReleaseNotes: (opts) => ipcRenderer.invoke("app:getReleaseNotes", opts || {}),
  getWhatsNew: (opts) => ipcRenderer.invoke("app:getWhatsNew", opts || {}),
  consumeWhatsNew: () => ipcRenderer.invoke("app:consumeWhatsNew"),
  // plan-73-323：宠物系统（设置页入口；偏好真相在主进程 userData/pet-pref.json）
  petGetPref: () => ipcRenderer.invoke("pet:getPref"),
  petSetPref: (patch) => ipcRenderer.invoke("pet:setPref", patch),
  petListInstalled: () => ipcRenderer.invoke("pet:listInstalled"),
  petListManifest: (opts) => ipcRenderer.invoke("pet:listManifest", opts || {}),
  petInstall: (slug) => ipcRenderer.invoke("pet:install", slug),
  petRemove: (slug) => ipcRenderer.invoke("pet:remove", slug),
  petImportLocal: () => ipcRenderer.invoke("pet:importLocal"),
  petOpenPetPage: (slug) => ipcRenderer.invoke("pet:openPetPage", slug),
  petRevealPet: (slug) => ipcRenderer.invoke("pet:revealPet", slug),
  // plan-387-1825 A2：右键菜单「隐藏宠物」后唯一的恢复入口。此前只声明未暴露，
  // 设置页「重新显示」按钮（store/pets.ts 的 showPet）恒拿到 undefined 静默早退，
  // 隐藏后彻底无法恢复。
  petShowPet: () => ipcRenderer.invoke("pet:showPet"),
  // 宠物安装目录：查询 / 修改（自动迁移）/ 打开
  petGetDir: () => ipcRenderer.invoke("pet:getDir"),
  petSetDir: (dir) => ipcRenderer.invoke("pet:setDir", dir),
  petOpenDir: () => ipcRenderer.invoke("pet:openDir"),
  onPetPrefChanged: (cb) => {
    const handler = (_e, pref) => cb(pref);
    ipcRenderer.on("pet:prefChanged", handler);
    return () => ipcRenderer.removeListener("pet:prefChanged", handler);
  },
  onPetFocusSession: (cb) => {
    const handler = (_e, sessionId) => cb(sessionId);
    ipcRenderer.on("app:focusSession", handler);
    return () => ipcRenderer.removeListener("app:focusSession", handler);
  },
  onPetOpenSettings: (cb) => {
    const handler = () => cb();
    ipcRenderer.on("app:openPetSettings", handler);
    return () => ipcRenderer.removeListener("app:openPetSettings", handler);
  },

  // ── plan-693-2868 §3.4 / §6.4 / D20：微应用社区发布与撤回 ──
  // 只转发 IPC：PAT 的加密存储、中转上传、issue 提交与轮询全在主进程（community-github.cjs），
  // 渲染层既拿不到 token 原文（set-token 只回 {saved, encrypted}），也不需要知道 GitHub 细节。
  // 所有方法都返回 {ok:true, ...} 或 {ok:false, code, message}，不抛异常，便于界面直接判断。
  community: {
    tokenStatus: () => ipcRenderer.invoke("community:token-status"),
    setToken: (token) => ipcRenderer.invoke("community:set-token", token),
    clearToken: () => ipcRenderer.invoke("community:clear-token"),
    getRepo: () => ipcRenderer.invoke("community:get-repo"),
    setRepo: (repo) => ipcRenderer.invoke("community:set-repo", repo),
    publish: (opts) => ipcRenderer.invoke("community:publish", opts),
    withdraw: (opts) => ipcRenderer.invoke("community:withdraw", opts),
    pollIssue: (issueNumber, opts) => ipcRenderer.invoke("community:poll-issue", issueNumber, opts),
    /** 订阅发布进度（stage/percent/attempt/issueUrl 等）；返回取消订阅函数。 */
    onProgress: (cb) => {
      const handler = (_event, payload) => cb(payload);
      ipcRenderer.on("community:publish-progress", handler);
      return () => ipcRenderer.removeListener("community:publish-progress", handler);
    },
  },
});

// 注入平台到 <html data-platform>，供 CSS 平台感知样式（如 Win11 微圆角+四角透桌面）使用
try {
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.setAttribute("data-platform", process.platform);
  }
} catch { /* 非浏览器环境忽略 */ }

// plan-114-450：文档解析前同步窗口 chrome 状态属性（与 data-platform 同一最早时机）。
//   为什么必须前置：data-native-corners 决定窗口四角由 DWM 原生圆角裁剪、还是由 CSS 自绘。
//   若等主进程在导航后注入，首帧已按自绘圆角渲染 → 与系统圆角错位成双层弧线，
//   即用户看到的「刚打开软件时四角弧度与边框不一致」。故此处同步（sendSync）取实时值。
function applyWindowChromeAttrs() {
  const root = document.documentElement;
  if (!root) return false;
  try {
    const s = ipcRenderer.sendSync("window:chrome-sync-get") || {};
    root.setAttribute("data-maximized", s.maximized ? "1" : "0");
    root.setAttribute("data-native-corners", s.nativeCorners ? "1" : "0");
    // plan-20261016-ux（问题 6）：首帧即按真实外扩量补偿标题栏（正常为 0，不再假定 8px）
    const inset = s.inset || {};
    root.style.setProperty("--win-inset-top", `${Number(inset.top) || 0}px`);
    root.style.setProperty("--win-inset-left", `${Number(inset.left) || 0}px`);
    root.style.setProperty("--win-inset-right", `${Number(inset.right) || 0}px`);
  } catch { /* 通道不可用：CSS 默认不自绘窗口圆角，不会出现双层弧线 */ }
  return true;
}
try {
  if (typeof document !== "undefined" && !applyWindowChromeAttrs()) {
    // documentElement 尚未创建：等 DOM 树一出现就写入（早于 DOMContentLoaded 与首帧）
    const mo = new MutationObserver(() => { if (applyWindowChromeAttrs()) mo.disconnect(); });
    mo.observe(document, { childList: true });
  }
} catch { /* 非浏览器环境忽略 */ }
