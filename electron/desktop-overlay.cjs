"use strict";
// plan-r0108-2：全屏蓝光流光透明覆盖层 + 顶部状态胶囊 + AI 屏幕回复浮窗 + 边操控边语音纠偏与双向播报。
// 关键安全特性：setContentProtection(true) 映射到 Windows WDA_EXCLUDEFROMCAPTURE，人眼清晰可见、AI 截屏完全穿透不遮挡画面；
// setIgnoreMouseEvents(true, { forward: true }) 保持全屏鼠标穿透，仅光标停在顶栏胶囊或 AI 回复浮窗上时临时响应点击。
const path = require("node:path");

function createDesktopOverlay({ electron, getMainWindow, getBackendPort, backendRequest, onAction, log }) {
  const { BrowserWindow, screen, ipcMain, globalShortcut } = electron;
  let win = null;
  let active = false;
  let actionLock = false;
  let actionLockTimer = null;
  let hideTimer = null;
  let endFadeTimer = null;
  let destroyTimer = null;
  let shortcutsBound = false;
  let currentSessionId = null;
  let currentTurnId = null;
  let voicePrefs = {
    desktopVoiceCall: true,
    bargeIn: true,
    silenceEndpointMs: 450,
    vadSensitivity: 3,
    desktopTts: true,
    voiceName: "",
    ttsRate: 1.08,
    preferSimplified: true,
    voiceRefineEnabled: false,
    voiceRefineModelId: 0,
    overlayTextLines: 2,
    overlayTextDurationSec: 5,
    mediaBleedGuard: true,
    pauseVoiceOnMedia: false,
  };

  function primaryBounds() {
    try {
      const pt = screen.getCursorScreenPoint();
      const disp = screen.getDisplayNearestPoint(pt) || screen.getPrimaryDisplay();
      return disp.bounds;
    } catch {
      return screen.getPrimaryDisplay().bounds;
    }
  }

  function bindShortcuts() {
    if (shortcutsBound) return;
    shortcutsBound = true;
    try {
      globalShortcut.register("Alt+V", () => {
        if (win && !win.isDestroyed() && active) {
          win.webContents.send("overlay:toggle-voice");
        }
      });
    } catch { /* 热键已被占用时静默降级为按钮点击 */ }
  }

  function unbindShortcuts() {
    if (!shortcutsBound) return;
    shortcutsBound = false;
    try { globalShortcut.unregister("Alt+V"); } catch { /* ignore */ }
  }

  function ensureWindow() {
    if (win && !win.isDestroyed()) return win;
    const b = primaryBounds();
    win = new BrowserWindow({
      x: b.x,
      y: b.y,
      width: b.width,
      height: b.height,
      transparent: true,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      closable: false,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      show: false,
      alwaysOnTop: true,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: false,
        preload: path.join(__dirname, "overlay-preload.cjs"),
      },
    });
    // Windows 10 2004+ / Windows 11：对截屏 API 完全隐身（WDA_EXCLUDEFROMCAPTURE），AI 不会拍到蓝光和浮窗
    try { win.setContentProtection(true); } catch { /* ignore */ }
    try { win.setAlwaysOnTop(true, "screen-saver"); } catch { /* ignore */ }
    try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch { /* ignore */ }
    win.setIgnoreMouseEvents(true, { forward: true });
    win.loadFile(path.join(__dirname, "overlay.html")).catch((err) => {
      log?.("[desktop-overlay] 加载覆盖层失败:", err && err.message);
    });
    win.on("closed", () => { win = null; active = false; unbindShortcuts(); });
    return win;
  }

  function sendToOverlay(channel, payload) {
    const w = ensureWindow();
    const push = () => {
      if (w && !w.isDestroyed()) {
        if (active && !w.isVisible()) {
          try { w.showInactive(); w.setAlwaysOnTop(true, "screen-saver"); } catch { /* ignore */ }
        }
        w.webContents.send(channel, payload);
      }
    };
    if (w.webContents.isLoading()) w.webContents.once("did-finish-load", push);
    else push();
  }

  function show(payload) {
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    if (endFadeTimer) { clearTimeout(endFadeTimer); endFadeTimer = null; }
    // plan-r0108-13：若上次隐藏后正等待空闲销毁，重新展示时立即取消销毁。
    if (destroyTimer) { clearTimeout(destroyTimer); destroyTimer = null; }
    const w = ensureWindow();
    const b = primaryBounds();
    try { w.setBounds(b, false); } catch { /* ignore */ }
    if (!active) {
      active = true;
      w.showInactive();
      bindShortcuts();
    }
    if (payload.session_id != null) currentSessionId = payload.session_id;
    if (payload.turn_id != null) currentTurnId = payload.turn_id;
    sendToOverlay("overlay:state", {
      ...payload,
      voicePrefs,
      port: typeof getBackendPort === "function" ? getBackendPort() : 0,
    });
  }

  function setVoicePrefs(prefs) {
    if (!prefs || typeof prefs !== "object") return;
    voicePrefs = { ...voicePrefs, ...prefs };
    if (win && !win.isDestroyed()) {
      sendToOverlay("overlay:voice-prefs", voicePrefs);
    }
  }

  function setActionLock(locked) {
    if (actionLockTimer) { clearTimeout(actionLockTimer); actionLockTimer = null; }
    actionLock = !!locked;
    if (actionLock && win && !win.isDestroyed()) {
      // plan-r0108-5：AI 操控鼠标期间强制系统级点击穿透（WS_EX_TRANSPARENT），彻底杜绝误点顶部提示胶囊。
      win.setIgnoreMouseEvents(true, { forward: false });
      actionLockTimer = setTimeout(() => {
        actionLockTimer = null;
        actionLock = false;
        if (active && win && !win.isDestroyed()) {
          win.setIgnoreMouseEvents(true, { forward: true });
        }
      }, 2500);
    } else if (active && win && !win.isDestroyed()) {
      win.setIgnoreMouseEvents(true, { forward: true });
    }
  }

  function scheduleIdleDestroy() {
    if (destroyTimer) { clearTimeout(destroyTimer); destroyTimer = null; }
    // plan-r0108-13：全屏透明覆盖层隐藏 15 秒后真正 destroy 释放独立 Chromium 渲染进程与 4K RGBA 显存（~150-250MB）。
    destroyTimer = setTimeout(() => {
      destroyTimer = null;
      if (!active && win && !win.isDestroyed()) {
        try { win.destroy(); } catch { /* ignore */ }
        win = null;
      }
    }, 15000);
  }

  function hide(delayMs = 450, lingerMs = 0) {
    if (!active && (!win || win.isDestroyed())) return;
    active = false;
    setActionLock(false);
    unbindShortcuts();
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    if (endFadeTimer) { clearTimeout(endFadeTimer); endFadeTimer = null; }
    if (destroyTimer) { clearTimeout(destroyTimer); destroyTimer = null; }
    if (win && !win.isDestroyed()) {
      win.setIgnoreMouseEvents(true, { forward: true });
      if (lingerMs > 0) {
        sendToOverlay("overlay:state", { phase: "call-end" });
        endFadeTimer = setTimeout(() => {
          endFadeTimer = null;
          if (!active && win && !win.isDestroyed()) sendToOverlay("overlay:state", { phase: "end" });
        }, lingerMs);
        hideTimer = setTimeout(() => {
          hideTimer = null;
          if (!active && win && !win.isDestroyed()) {
            win.hide();
            scheduleIdleDestroy();
          }
        }, lingerMs + delayMs);
      } else {
        sendToOverlay("overlay:state", { phase: "end" });
        hideTimer = setTimeout(() => {
          hideTimer = null;
          if (!active && win && !win.isDestroyed()) {
            win.hide();
            scheduleIdleDestroy();
          }
        }, delayMs);
      }
    }
  }

  const onInteractive = (e, interactive) => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
    if (actionLock) {
      win.setIgnoreMouseEvents(true, { forward: false });
      return;
    }
    if (interactive) win.setIgnoreMouseEvents(false);
    else win.setIgnoreMouseEvents(true, { forward: true });
  };
  ipcMain.on("overlay:interactive", onInteractive);

  const onOverlayAction = (e, action) => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
    const enriched = { ...action, sessionId: currentSessionId, turnId: currentTurnId };
    if (action?.kind === "stop") hide(200);
    if (typeof onAction === "function") onAction(enriched);
    const mw = typeof getMainWindow === "function" ? getMainWindow() : null;
    if (mw && !mw.isDestroyed()) {
      if (action?.kind === "open-voice-models") {
        try { if (mw.isMinimized()) mw.restore(); mw.show(); mw.focus(); } catch {}
      }
      mw.webContents.send("desktopOverlay:action", enriched);
    }
  };
  ipcMain.on("overlay:action", onOverlayAction);

  // plan-r0108-2：语音转写走主进程 backendRequest，覆盖层渲染进程不持有后端令牌且无跨域问题。
  ipcMain.handle("overlay:transcribe", async (e, payload) => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents) {
      return { ok: false, status: 403, data: { message: "未授权调用" } };
    }
    const port = typeof getBackendPort === "function" ? getBackendPort() : 0;
    if (!port || typeof backendRequest !== "function") {
      return { ok: false, status: 503, data: { message: "后端服务未就绪" } };
    }
    try {
      const res = await backendRequest(`http://127.0.0.1:${port}/api/audio/transcribe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload || {}),
      });
      const data = await res.json().catch(() => ({}));
      // plan-r0108-13：桌面实时语音通话直接返回本地常驻引擎识别文本，取消每句同步阻塞调 /api/audio/refine。
      return { ok: res.ok, status: res.status, data };
    } catch (err) {
      return { ok: false, status: 500, data: { message: String(err?.message || "语音识别请求失败") } };
    }
  });

  function update(payload) {
    if (!payload || typeof payload !== "object") return;
    if (payload.phase === "end") {
      const dur = Number(voicePrefs.overlayTextDurationSec);
      if (payload.hasReply) {
        const linger = dur > 0 ? Math.max(1500, Math.min(15000, dur * 1000)) : 6500;
        hide(380, linger);
      } else {
        hide(450, 0);
      }
      return;
    }
    if (payload.actionLock === true || payload.phase === "acting") {
      setActionLock(true);
    } else if (payload.actionLock === false) {
      setActionLock(false);
    }
    show(payload);
  }

  function dispose() {
    if (actionLockTimer) { clearTimeout(actionLockTimer); actionLockTimer = null; }
    unbindShortcuts();
    try { ipcMain.removeListener("overlay:interactive", onInteractive); } catch { /* ignore */ }
    try { ipcMain.removeListener("overlay:action", onOverlayAction); } catch { /* ignore */ }
    try { ipcMain.removeHandler("overlay:transcribe"); } catch { /* ignore */ }
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    if (endFadeTimer) { clearTimeout(endFadeTimer); endFadeTimer = null; }
    if (destroyTimer) { clearTimeout(destroyTimer); destroyTimer = null; }
    if (win && !win.isDestroyed()) {
      win.setClosable(true);
      win.destroy();
    }
    win = null;
    active = false;
  }

  return { update, hide, dispose, setVoicePrefs };
}

module.exports = { createDesktopOverlay };
