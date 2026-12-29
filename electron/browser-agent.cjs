// 内置浏览器 · 主进程能力（plan-20261015-browser-agent）
//
// 右侧面板里的每个 <webview> 标签挂载后，渲染层调用 browserAgent:prepare 把它交给这里：
//   ① 关闭后台节流：面板折叠 / 切到别的标签 / 窗口最小化时页面照常运行，AI 可在后台操作；
//      （实测：节流不关时隐藏页的 rAF 停摆、CDP 鼠标事件等不到回执）
//   ② 挂 CDP 调试器：记录网络请求、接管网页 JS 弹窗——webview 默认会弹**系统原生对话框**
//      并卡住页面（实测），AI 操作期间由 AI 按策略应答，用户操作触发的转给渲染层用应用内对话框询问；
//   ③ 网页打开新窗口（target=_blank / window.open）一律转成面板里的新标签，不再静默失败。
// 截图走 capturePage(stayHidden)：webview 停泊在视口内时，即使面板隐藏也能截（实测 7–12 ms）。
// plan-20261015-browser-perf：主窗口被遮挡/最小化时合成器不出帧，capturePage 会一直等；
// 此时限时后改走 CDP 截图兜底，仍失败就在几秒内给出可读原因，而不是卡满 15 秒。
// 同样因为宿主页面此时被判为 hidden、定时器被节流到 1 秒级，宿主的等待一律走这里的 sleep（主进程计时不受影响）。
//
// plan-20261018-operator-boost：
//   ① AI 浏览器动作期间整段关闭主窗口后台节流（每次动作续期，空闲 AGENT_IDLE_MS 后恢复）。此前每个动作
//      各自临时开关一次（截图兜底、导航后补帧），窗口最小化时一次点击要多付约 1.5 s；截图 / 补帧与动作窗口
//      共用一个引用计数，互不提前恢复节流。
//   ② 面板网页的下载一律保存到「浏览器下载目录」（设置可改，默认安装目录下的 downloads，不存在自动创建），
//      不再弹系统保存框（常被主窗口挡住，用户与 AI 都不知道文件去哪了）；进度与结果作为页面事件回报给 AI。
//
// plan-693-2868 P0-4：微应用方法调用（op = microappCall）
//   微应用界面是右侧面板里另一个 <webview>（partition = persist:microapp），没有「浏览器标签」概念，
//   因此这条 op 不走 panelGuest(wcId)，而是按 appId + version 在 persist:microapp 分区里找它的 guest，
//   在 guest 里执行 window.__MICROAPP_METHODS__[method](args) 并把返回值 JSON 化后带回。
//   之所以放在这个模块：它和浏览器面板共用同一条「渲染层 → 主进程」的 IPC 与同一套 guest 校验口径，
//   另起一条通道只会多一处「谁有权限操作 guest」的分叉。
//
// 只接受「宿主是主窗口」的 webview guest，任何其它 webContents 一律拒绝。
//
// plan-693-2868 · docs/app1/11-host-bridge-protocol.md（宿主桥 v2）：
//   微应用页面里的 window.microapp.invoke 走「页面 preload →（sendToHost）主进程 → 渲染层 → 后端」
//   三跳。本模块负责中间那一跳：记录 uid → guest 映射（§6 的实例寻址）、把上行请求转给渲染层、
//   把下行事件（含 stream.log 的 100 ms / 200 行聚批，§5）按 uid 投递给正确的 guest。
//   渲染层只需要认识三个 IPC 频道（见下方 MICROAPP_REQ/REPLY/PUSH），别的都是主进程内部的事。
const { app, ipcMain, webContents, session, clipboard, nativeImage, shell, Menu } = require("electron");
const fs = require("fs");
const path = require("path");
const os = require("os");

const NET_MAX = 400;
// 动作结果里回报的接口：只看页面脚本发起的请求（图片、样式等资源的失败不算业务报错）
const API_TYPES = new Set(["XHR", "Fetch"]);
const BODY_MAX = 300;

function withTimeout(promise, ms, msg) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(msg || "操作超时")), ms)),
  ]);
}

function clampInt(v, lo, hi, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

// AI 动作窗口：最后一次动作之后多久恢复主窗口节流
const AGENT_IDLE_MS = 20000;

// 不算「AI 在操作网页」的原语：设置页读写下载目录、剪贴板、纯等待、读下载记录
const PASSIVE_OPS = new Set(["downloadDir", "downloads", "clipboard", "sleep"]);
const DOWNLOAD_PREF_FILE = () => path.join(app.getPath("userData"), "browser-download-pref.json");
const DOWNLOADS_MAX = 50;

/** 默认下载目录：用户目录下（plan-693-2868 D23）。
 *  此前打包态落在安装目录，升级时随 $INSTDIR 一起被删；与宠物同一处缺陷，同一轮修掉。
 */
function defaultDownloadDir() {
  return path.join(os.homedir(), ".chatcoder", "downloads");
}

function writableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch { return false; }
}

function readDownloadPref() {
  try { return String(JSON.parse(fs.readFileSync(DOWNLOAD_PREF_FILE(), "utf8")).dir || ""); } catch { return ""; }
}

/** 实际使用的下载目录：用户配置 → 默认目录 → 用户数据目录（安装在只读位置时的回落），并确保已创建。 */
function effectiveDownloadDir() {
  const custom = readDownloadPref();
  if (custom && writableDir(custom)) return { dir: custom, custom: true, fallback: false };
  const dflt = defaultDownloadDir();
  if (writableDir(dflt)) return { dir: dflt, custom: false, fallback: !!custom };
  const alt = path.join(app.getPath("userData"), "downloads");
  writableDir(alt);
  return { dir: alt, custom: false, fallback: true };
}

/** 同名文件不覆盖：report.xlsx → report (1).xlsx */
function uniquePath(dir, name) {
  const safe = String(name || "download").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 180) || "download";
  const ext = path.extname(safe);
  const base = safe.slice(0, safe.length - ext.length);
  let p = path.join(dir, safe);
  for (let i = 1; fs.existsSync(p) && i < 1000; i++) p = path.join(dir, `${base} (${i})${ext}`);
  return p;
}

module.exports = function setupBrowserAgent({ getMainWindow, browserVault, log, logErr, boundary }) {
  /** wcId → { wc, attached, net: [], netById: Map, seq, aiUntil, accept, promptText, events: [], pendingDialog } */
  const guests = new Map();
  // ── 主窗口出帧保持（plan-20261018-operator-boost）──
  // holds：截图 / 补帧这类「这一刻必须出帧」的临时需求；agentActive：AI 动作窗口。任一存在即关闭主窗口节流。
  // 只恢复「我们关掉的」节流：本来就关着的不去动。
  let frameHolds = 0;
  let agentTimer = null;
  let agentActive = false;
  let throttleOwned = false;
  // plan-r0108-13：后台标签默认恢复 Chromium 节流省内存/CPU，仅在 AI 动作或截帧窗口期间临时解除。
  function applyThrottle() {
    const need = frameHolds > 0 || agentActive;
    const mw = getMainWindow();
    if (!mw || mw.isDestroyed()) {
      throttleOwned = false;
    } else {
      try {
        const wc = mw.webContents;
        const current = typeof wc.getBackgroundThrottling === "function" ? wc.getBackgroundThrottling() : !throttleOwned;
        if (need && current) { wc.setBackgroundThrottling(false); throttleOwned = true; }
        else if (!need && throttleOwned) { wc.setBackgroundThrottling(true); throttleOwned = false; }
      } catch { /* 窗口销毁竞态 */ }
    }
    for (const [id, st] of guests.entries()) {
      const g = webContents.fromId(id);
      if (!g || g.isDestroyed()) continue;
      try {
        if (need) {
          g.setBackgroundThrottling(false);
          st.throttleReleased = true;
        } else if (st.throttleReleased) {
          g.setBackgroundThrottling(true);
          st.throttleReleased = false;
        }
      } catch { /* 忽略已销毁 guest */ }
    }
  }
  function holdFrames() {
    frameHolds++;
    applyThrottle();
    let released = false;
    return () => { if (released) return; released = true; frameHolds = Math.max(0, frameHolds - 1); applyThrottle(); };
  }
  function markAgentActive() {
    agentActive = true;
    applyThrottle();
    if (agentTimer) clearTimeout(agentTimer);
    agentTimer = setTimeout(() => { agentTimer = null; agentActive = false; applyThrottle(); }, AGENT_IDLE_MS);
  }

  // ── 下载（plan-20261018-operator-boost）──
  /** 最近的下载记录（新的在后），供 downloads 原语查看 */
  const downloads = [];
  const downloadWaiters = new Set();
  let downloadSeq = 0;
  const hookedSessions = new WeakSet();
  function hookDownloads(ses) {
    if (!ses || hookedSessions.has(ses)) return;
    hookedSessions.add(ses);
    ses.on("will-download", (_event, item, wc) => {
      // 只接管面板网页的下载；主窗口自身（如设置页导出 JSON）保持系统默认行为
      const guest = wc && !wc.isDestroyed() ? panelGuest(wc.id) : null;
      if (!guest) return;
      const { dir } = effectiveDownloadDir();
      const savePath = uniquePath(dir, item.getFilename());
      try { item.setSavePath(savePath); } catch (err) { logErr("[browser-agent] 设置下载路径失败:", err && err.message); }
      const rec = {
        id: ++downloadSeq, wcId: guest.id, filename: path.basename(savePath), path: savePath,
        url: String(item.getURL() || "").slice(0, 300), mime: String(item.getMimeType() || ""),
        total: item.getTotalBytes() || 0, received: 0, state: "progressing", startedAt: Date.now(), endedAt: 0,
        protected: browserVault?.isProtected(guest) === true,
      };
      downloads.push(rec);
      if (downloads.length > DOWNLOADS_MAX) downloads.shift();
      const st = guests.get(guest.id);
      if (st) st.events.push({ type: "download", state: "started", filename: rec.filename, path: rec.path, url: rec.url, id: rec.id });
      const notify = () => emit({ type: "download", ...rec });
      notify();
      let lastNotice = 0;
      item.on("updated", () => {
        rec.received = item.getReceivedBytes() || rec.received; rec.total = item.getTotalBytes() || rec.total;
        if (Date.now() - lastNotice >= 250) { lastNotice = Date.now(); notify(); }
      });
      item.once("done", (_e, state) => {
        rec.state = state; // completed / cancelled / interrupted
        rec.received = item.getReceivedBytes() || rec.received;
        rec.endedAt = Date.now();
        const st2 = guests.get(guest.id);
        if (st2) st2.events.push({ type: "download", state, filename: rec.filename, path: rec.path, bytes: rec.received, id: rec.id });
        notify();
        for (const w of Array.from(downloadWaiters)) w();
      });
    });
  }

  /** downloads 原语：列出最近下载；wait_ms>0 时等到进行中的下载结束（或超时）再返回 */
  async function listDownloads(a) {
    const since = Number(a.since_id) || 0;
    const waitMs = clampInt(a.wait_ms, 0, 120000, 0);
    const deadline = Date.now() + waitMs;
    const pick = () => downloads.filter((d) => d.id > since && (a.user_interface || !d.protected));
    while (waitMs && pick().some((d) => d.state === "progressing") && Date.now() < deadline) {
      await new Promise((resolve) => {
        const done = () => { clearTimeout(t); downloadWaiters.delete(done); resolve(); };
        const t = setTimeout(done, Math.min(1000, Math.max(0, deadline - Date.now())));
        downloadWaiters.add(done);
      });
    }
    const limit = clampInt(a.limit, 1, DOWNLOADS_MAX, 10);
    return { dir: effectiveDownloadDir().dir, items: pick().slice(-limit).map((d) => ({ ...d })) };
  }

  /** 设置页：读取 / 修改 / 打开浏览器下载目录（dir 为空 = 恢复默认） */
  async function downloadDirOp(a) {
    const action = String(a.action || "get");
    if (action === "set") {
      const dir = String(a.dir || "").trim();
      if (dir && !writableDir(dir)) throw new Error("该目录不可写，请换一个目录");
      try { fs.writeFileSync(DOWNLOAD_PREF_FILE(), JSON.stringify({ dir }), "utf8"); } catch (err) { throw new Error("保存下载目录失败：" + ((err && err.message) || err)); }
    } else if (action === "open") {
      const { dir } = effectiveDownloadDir();
      const err = await shell.openPath(dir);
      if (err) throw new Error(err);
    }
    const eff = effectiveDownloadDir();
    return { ...eff, default_dir: defaultDownloadDir(), configured: readDownloadPref() };
  }

  function emit(payload) {
    const mw = getMainWindow();
    if (!mw || mw.isDestroyed()) return;
    try { mw.webContents.send("browserAgent:event", payload); } catch { /* 渲染层未就绪时丢弃 */ }
  }

  function panelGuest(wcId) {
    const mw = getMainWindow();
    const wc = webContents.fromId(Number(wcId));
    if (!wc || wc.isDestroyed() || !mw || mw.isDestroyed()) return null;
    if (wc.getType() !== "webview") return null;
    const host = wc.hostWebContents;
    if (!host || host.id !== mw.webContents.id || boundary&&!boundary.allowedGuest(wc)) return null;
    return wc;
  }

  const nap=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const { isMicroappSrc, microappHostPush, microappHostReply, ensureMainHooked, hookMainWindow, hookMicroappHostWindow, microappInstances, microappProbe, microappCall, MICROAPP_PUSH_CHANNEL, MICROAPP_REPLY_CHANNEL } = require("./browser-agent-microapps.cjs")({
    session,webContents,getMainWindow,logErr,withTimeout
  });
  const { isOccluded, pumpFrame, netSince, settle, capture, netLogs, finishFailedRequest } = require("./browser-agent-observe.cjs")({
    withTimeout,nap,clampInt,cdp,nativeImage,log,getMainWindow,holdFrames,API_TYPES,BODY_MAX,startScreencast
  });
  const { exec } = require("./browser-agent-input.cjs")({
    clipboard,browserVault,clampInt,downloadDirOp,listDownloads,microappProbe,microappCall,microappHostPush,panelGuest,guests,prepare,markAgentActive,cdp,emit,netSince,settle,capture,withTimeout,netLogs,getMainWindow,isOccluded,pumpFrame,nap
  });
  function cdp(st, method, params) {
    if (!st.attached) return Promise.reject(new Error("调试通道不可用"));
    return st.wc.debugger.sendCommand(method, params || {});
  }

  // plan-r0108-6：按需开启 CDP Page.startScreencast 轻量事件驱动帧流（空闲 AGENT_IDLE_MS 自动停采），让 settle 直接复用新鲜帧并感知 CSS/Canvas 动画静止。
  function startScreencast(st) {
    if (!st || !st.attached) return;
    if (st.scStopTimer) { clearTimeout(st.scStopTimer); st.scStopTimer = null; }
    st.scStopTimer = setTimeout(() => { stopScreencast(st); }, AGENT_IDLE_MS);
    if (st.scActive) return;
    st.scActive = true;
    cdp(st, "Page.startScreencast", {
      format: "jpeg",
      quality: 58,
      maxWidth: 1120,
      maxHeight: 720,
      everyNthFrame: 2,
    }).catch(() => { st.scActive = false; });
  }
  function stopScreencast(st) {
    if (!st) return;
    if (st.scStopTimer) { clearTimeout(st.scStopTimer); st.scStopTimer = null; }
    if (!st.scActive) return;
    st.scActive = false;
    if (st.attached) cdp(st, "Page.stopScreencast").catch(() => {});
  }

  function onCdp(st, method, params) {
    if (method === "Page.screencastFrame") {
      if (params && params.sessionId !== undefined) {
        cdp(st, "Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
      }
      if (params && params.data) {
        const meta = params.metadata || {};
        st.scFrames.push({
          seq: ++st.scFrameSeq,
          ts: Date.now(),
          data: params.data,
          w: Number(meta.deviceWidth) || 0,
          h: Number(meta.deviceHeight) || 0,
        });
        if (st.scFrames.length > 8) st.scFrames.shift();
        st.scLastAt = Date.now();
        if (st.wakers.size) { for (const w of Array.from(st.wakers)) w(); }
      }
      return;
    }
    if (method === "Network.requestWillBeSent") {
      const entry = {
        seq: ++st.seq, id: params.requestId, method: (params.request && params.request.method) || "GET",
        url: String((params.request && params.request.url) || "").slice(0, 500), type: params.type || "", status: null,
        startedAt: Date.now(), done: false,
      };
      st.net.push(entry);
      st.netById.set(params.requestId, entry);
      if (st.net.length > NET_MAX) {
        const old = st.net.shift();
        if (old) st.netById.delete(old.id);
      }
    } else if (method === "Network.responseReceived") {
      const e = st.netById.get(params.requestId);
      if (e && params.response) { e.status = params.response.status; e.mime = String(params.response.mimeType || "").slice(0, 80); }
    } else if (method === "Network.loadingFinished") {
      const e = st.netById.get(params.requestId);
      if (e) e.done = true;
    } else if (method === "Network.loadingFailed") {
      const e = st.netById.get(params.requestId);
      if (e) finishFailedRequest(e,params);
    } else if (method === "Page.javascriptDialogOpening") {
      const dlg = { type: params.type, message: String(params.message || "").slice(0, 500), defaultPrompt: params.defaultPrompt || "" };
      if (Date.now() < st.aiUntil) {
        // AI 操作期间触发：按 AI 指定的策略应答（alert / 离开确认只能确认），结果随下一次动作回报
        const accept = dlg.type === "alert" || dlg.type === "beforeunload" ? true : st.accept;
        cdp(st, "Page.handleJavaScriptDialog", accept ? { accept: true, promptText: st.promptText || dlg.defaultPrompt } : { accept: false })
          .catch(() => {});
        st.events.push({ type: "dialog", dialog_type: dlg.type, message: dlg.message, accepted: accept });
      } else {
        st.pendingDialog = dlg;
        emit({ type: "dialog", wcId: st.wc.id, dialogType: dlg.type, message: dlg.message, defaultPrompt: dlg.defaultPrompt });
      }
    } else if (method === "Page.javascriptDialogClosed") {
      if (st.pendingDialog) { st.pendingDialog = null; emit({ type: "dialog-closed", wcId: st.wc.id }); }
    }
    // 动作后的稳定判定在等这些事件：请求开始 / 结束、网页弹窗都要立刻唤醒重判，而不是等下一轮轮询
    if (st.wakers.size && (method === "Network.requestWillBeSent" || method === "Network.loadingFinished"
      || method === "Network.loadingFailed" || method === "Page.javascriptDialogOpening")) {
      for (const w of Array.from(st.wakers)) w();
    }
  }

  function attachContextMenu(wc) {
    if (!wc || wc.isDestroyed() || typeof wc.on !== "function") return;
    wc.on("context-menu", (_event, params) => {
      if (wc.isDestroyed() || isMicroappSrc(wc.getURL())) return;
      const p = params || {};
      const x = Number(p.x) || 0;
      const y = Number(p.y) || 0;
      const selectionText = String(p.selectionText || "").trim();
      const linkURL = String(p.linkURL || "").trim();
      const srcURL = String(p.srcURL || "").trim();
      const mediaType = String(p.mediaType || "");
      const isEditable = !!p.isEditable;
      const inputFieldType = String(p.inputFieldType || "").toLowerCase();
      const pageURL = String(p.pageURL || wc.getURL() || "");
      const editFlags = p.editFlags || {};
      const protectedLogin = browserVault?.isProtected(wc) === true;

      const navCanGoBack = () => {
        try {
          if (wc.navigationHistory && typeof wc.navigationHistory.canGoBack === "function") return wc.navigationHistory.canGoBack();
          return typeof wc.canGoBack === "function" ? wc.canGoBack() : false;
        } catch { return false; }
      };
      const navCanGoForward = () => {
        try {
          if (wc.navigationHistory && typeof wc.navigationHistory.canGoForward === "function") return wc.navigationHistory.canGoForward();
          return typeof wc.canGoForward === "function" ? wc.canGoForward() : false;
        } catch { return false; }
      };
      const navGoBack = () => {
        try {
          if (wc.navigationHistory && typeof wc.navigationHistory.goBack === "function") wc.navigationHistory.goBack();
          else if (typeof wc.goBack === "function") wc.goBack();
        } catch { /* ignore */ }
      };
      const navGoForward = () => {
        try {
          if (wc.navigationHistory && typeof wc.navigationHistory.goForward === "function") wc.navigationHistory.goForward();
          else if (typeof wc.goForward === "function") wc.goForward();
        } catch { /* ignore */ }
      };

      const template = [];

      if (selectionText) {
        template.push(
          { label: "复制", enabled: editFlags.canCopy !== false, click: () => { try { wc.copy(); } catch {} } },
          {
            label: "问 AI（解释选中内容）",
            click: () => emit({
              type: "context-action",
              action: "ask-ai-selection",
              wcId: wc.id,
              text: selectionText.slice(0, 4000),
              pageUrl: pageURL,
            }),
            enabled: !protectedLogin && inputFieldType !== "password",
          },
          {
            label: "在页面中查找",
            click: () => emit({
              type: "context-action",
              action: "find-in-page",
              wcId: wc.id,
              text: selectionText.slice(0, 200),
            }),
          },
          { type: "separator" },
        );
      }

      if (isEditable) {
        template.push(
          { label: "剪切", enabled: !!editFlags.canCut, click: () => { try { wc.cut(); } catch {} } },
          { label: "复制", enabled: !!editFlags.canCopy, click: () => { try { wc.copy(); } catch {} } },
          { label: "粘贴", enabled: !!editFlags.canPaste, click: () => { try { wc.paste(); } catch {} } },
          { label: "全选", enabled: editFlags.canSelectAll !== false, click: () => { try { wc.selectAll(); } catch {} } },
        );
        if (browserVault && typeof browserVault.list === "function" && /^https?:\/\//i.test(pageURL)) {
          const vaultRes = browserVault.list(pageURL);
          const creds = (vaultRes && vaultRes.ok && Array.isArray(vaultRes.items)) ? vaultRes.items : [];
          if (creds.length > 0) {
            template.push({
              label: "自动填充保存的密码",
              submenu: creds.map((item) => ({
                label: item.label ? `${item.username}（${item.label}）` : item.username,
                click: () => {
                  Promise.resolve(browserVault.autofill(wc.id, item.id)).then((res) => {
                    if (!res || !res.ok) {
                      emit({
                        type: "context-action",
                        action: "autofill-failed",
                        wcId: wc.id,
                        error: (res && res.error) || "自动填充失败",
                      });
                    }
                  }).catch(() => {});
                },
              })),
            });
          } else if (inputFieldType === "password") {
            template.push({
              label: "管理保存的密码…",
              click: () => emit({ type: "context-action", action: "open-vault", wcId: wc.id, pageUrl: pageURL }),
            });
          }
        }
        template.push({ type: "separator" });
      }

      if (linkURL && /^https?:|^file:/i.test(linkURL)) {
        template.push(
          {
            label: "在新标签页打开链接",
            click: () => emit({ type: "context-action", action: "open-new-tab", wcId: wc.id, url: linkURL }),
          },
          {
            label: "复制链接地址",
            click: () => { try { clipboard.writeText(linkURL); } catch {} },
          },
          { type: "separator" },
        );
      }

      if (mediaType === "image" && srcURL) {
        template.push(
          { label: "复制图片", click: () => { try { wc.copyImageAt(x, y); } catch {} } },
          { label: "图片另存为…", click: () => { try { wc.downloadURL(srcURL); } catch {} } },
          {
            label: "将图片发送给 AI",
            enabled: !protectedLogin,
            click: () => emit({
              type: "context-action",
              action: "send-image-ai",
              wcId: wc.id,
              srcUrl: srcURL,
              pageUrl: pageURL,
              x,
              y,
            }),
          },
          { type: "separator" },
        );
      }

      template.push(
        { label: "后退", enabled: navCanGoBack(), click: navGoBack },
        { label: "前进", enabled: navCanGoForward(), click: navGoForward },
        { label: "刷新", click: () => { try { wc.reload(); } catch {} } },
        { type: "separator" },
        {
          label: "保存为书签",
          enabled: /^https?:\/\//i.test(pageURL),
          click: () => emit({
            type: "context-action",
            action: "bookmark-page",
            wcId: wc.id,
            pageUrl: pageURL,
            title: String(wc.getTitle() || ""),
          }),
        },
        {
          label: "截图标注",
          click: () => emit({ type: "context-action", action: "screenshot-annotate", wcId: wc.id, pageUrl: pageURL }),
        },
        { type: "separator" },
        {
          label: "检查元素",
          click: () => {
            try {
              if (!wc.isDevToolsOpened()) wc.openDevTools({ mode: "detach" });
              wc.inspectElement(x, y);
            } catch (err) {
              logErr("[browser-agent] 检查元素失败:", err && err.message);
            }
          },
        },
      );

      try {
        const mw = getMainWindow();
        const menu = Menu.buildFromTemplate(template);
        menu.popup(mw && !mw.isDestroyed() ? { window: mw } : undefined);
      } catch (err) {
        logErr("[browser-agent] 弹出右键菜单失败:", err && err.message);
      }
    });
  }

  function prepare(wcId) {
    const wc = panelGuest(wcId);
    if (!wc) return { ok: false, error: "不是面板内的网页" };
    const existing = guests.get(wc.id);
    if (existing) return { ok: true, debugger: existing.attached };
    const st = { wc, attached: false, net: [], netById: new Map(), seq: 0, pageStartSeq: 0, aiUntil: 0, accept: true, promptText: "", events: [], pendingDialog: null, wakers: new Set(), needFrame: true, scActive: false, scFrames: [], scLastAt: 0, scFrameSeq: 0, scStopTimer: null };
    guests.set(wc.id, st);
    try { hookDownloads(wc.session); } catch (err) { logErr("[browser-agent] 挂载下载处理失败:", err && err.message); }
    try { attachContextMenu(wc); } catch (err) { logErr("[browser-agent] 挂载右键菜单失败:", err && err.message); }
    wc.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || input.isAutoRepeat || input.alt || isMicroappSrc(wc.getURL())) return;
      const key = String(input.key || "").toLowerCase();
      const chord = input.control || input.meta;
      const paste = (chord && key === "v") || (input.shift && key === "insert");
      if (paste && browserVault?.isAgentGuest(wc) && browserVault.isClipboardProtected(clipboard.readText())) {
        event.preventDefault();
        return;
      }
      const action = key === "f12" ? "devtools" : key === "f5" ? "reload"
        : chord && key === "t" ? (input.shift ? "restore-tab" : "new-tab")
        : chord && !input.shift ? ({
          l: "address", w: "close-tab", r: "reload", f: "find", "=": "zoom-in", "+": "zoom-in",
          "-": "zoom-out", "0": "zoom-reset", d: "bookmark",
        })[key] : null;
      if (!action) return;
      event.preventDefault();
      emit({ type: "browser-shortcut", wcId: wc.id, action });
    });
    // 新文档提交后、出第一帧前，输入事件会被丢弃（见 pumpFrame）
    wc.on("did-start-navigation", (details, _url, inPlace, mainFrame) => {
      const isMainFrame = details.isMainFrame ?? mainFrame;
      const isInPlace = details.isInPlace ?? inPlace;
      // plan-core4-1228：页面切换可能插在聚焦、清空、输入和回车之间，宿主也要逐段核对。
      if (isMainFrame) st.inputEpoch = (st.inputEpoch || 0) + 1;
      if (isMainFrame && !isInPlace) st.pageStartSeq = st.seq;
    });
    wc.on("did-navigate", () => { st.needFrame = true; });
    // plan-20261018-operator-boost：AI 操作期间、应用窗口在后台时，新文档一就绪就先补一帧——
    // 否则紧接着的第一次点击会落在「新页面尚未出帧」的窗口里被丢弃，要靠送达校验失败后重派（多花约 0.5 s）
    wc.on("dom-ready", () => {
      if (!agentActive || !st.needFrame) return;
      const mw = getMainWindow();
      if (!mw || mw.isDestroyed() || (!mw.isMinimized() && mw.isVisible() && !isOccluded(mw))) return;
      pumpFrame(wc, st).then((ok) => { if (ok) st.needFrame = false; }, () => {});
    });
    try {
      const activeNow = frameHolds > 0 || agentActive;
      wc.setBackgroundThrottling(!activeNow);
      st.throttleReleased = activeNow;
    } catch { /* 旧版本无此 API 时忽略 */ }
    try {
      wc.setWindowOpenHandler(({ url, disposition }) => {
        if (/^https?:|^file:|^about:blank/i.test(url || "")) emit({ type: "popup", wcId: wc.id, url, disposition });
        return { action: "deny" };
      });
    } catch { /* 忽略 */ }
    try {
      if (!wc.debugger.isAttached()) wc.debugger.attach("1.3");
      st.attached = true;
      wc.debugger.on("message", (_e, method, params) => {
        try { onCdp(st, method, params || {}); } catch (err) { logErr("[browser-agent] CDP 事件处理失败:", err && err.message); }
      });
      wc.debugger.on("detach", () => { st.attached = false; stopScreencast(st); });
      cdp(st, "Page.enable").catch(() => {});
      cdp(st, "Network.enable", { maxTotalBufferSize: 20000000, maxResourceBufferSize: 4000000 }).catch(() => {});
    } catch (err) {
      // 用户已用其它调试客户端独占时会失败：降级为无网络日志、弹窗走原生路径
      st.attached = false;
      log("[browser-agent] 调试器附着失败（降级运行）:", err && err.message);
    }
    wc.once("destroyed", () => { stopScreencast(st); guests.delete(wc.id); });
    return { ok: true, debugger: st.attached };
  }


  ipcMain.handle("browserAgent:prepare", (event, wcId) => {
    if(boundary&&!boundary.current(event))return {ok:false,error:"浏览器来源无效"};
    try { return prepare(wcId); } catch (err) { return { ok: false, error: (err && err.message) || String(err) }; }
  });
  ipcMain.handle("browserAgent:exec", async (event, wcId, op, args) => {
    const current=boundary?boundary.current(event):()=>true;
    if(!current?.())return {ok:false,error:"浏览器来源无效"};
    const target=wcId?panelGuest(wcId):null;
    // AI 正在操作网页：动作窗口续期（期间主窗口不节流，后台 / 最小化时也照常出帧、计时）
    if (!PASSIVE_OPS.has(String(op || ""))) markAgentActive();
    try {
      const result=await exec(wcId,String(op||""),args||{});
      if(!current()||target&&panelGuest(wcId)!==target)return {ok:false,error:"浏览器窗口或标签已失效"};
      return {ok:true,result};
    } catch (err) {
      return {
        ok: false,
        error: (err && err.message) || String(err),
        notDispatched: !!(err && err.notDispatched === true),
      };
    }
  });

  // ── 宿主桥的三条渲染层频道（plan-693-2868 · docs/app1/11-host-bridge-protocol.md §4-§6）──
  // 渲染层只认这三个名字；上行结果走 hostReply（ipcMain.on，不回值），下行推送走 hostPush（handle）。
  ipcMain.handle(MICROAPP_PUSH_CHANNEL, (event, payload) => {
    if(boundary&&!boundary.current(event))return {ok:false,error:"微应用消息来源无效"};
    try { return { ok: true, result: microappHostPush(payload || {}) }; }
    catch (err) { return { ok: false, error: (err && err.message) || String(err) }; }
  });
  ipcMain.on(MICROAPP_REPLY_CHANNEL, (event, payload) => {
    if(boundary&&!boundary.current(event))return;
    try {
      const r = microappHostReply(payload || {}, event && event.sender);
      if (!r.ok) logErr("[microapp-host] hostReply 未投递:", r.error);
    } catch (err) {
      logErr("[microapp-host] hostReply 处理异常:", (err && err.message) || err);
    }
  });

  // 主窗口已存在就立刻挂 did-attach-webview（正常路径是 main.cjs 建窗后调用 hookMainWindow；
  // 这里兜住「main.cjs 尚未改到 / 窗口在模块加载前就已建好」的顺序差异）
  ensureMainHooked();

  return {
    /** 由 main.cjs 在建窗后调用：挂 did-attach-webview，记录 uid → guest（协议 §6） */
    hookMainWindow,
    /** 由 main.cjs 在创建微应用独立窗口后调用：把它登记为宿主，里面的 webview 也算微应用 guest */
    hookMicroappHostWindow,
    /** 下行推送（与 op = microappHostPush 同一实现），供主进程内部/测试直接调用 */
    microappHostPush,
    /** 诊断：当前记录到的微应用实例列表 */
    microappInstances,
    /** 供全局内存回收器判断是否正在执行截图或 AI 浏览器操作 */
    isBusy: () => frameHolds > 0 || agentActive,
  };
};
