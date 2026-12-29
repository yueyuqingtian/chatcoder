"use strict";
// plan-r0108-15：全局内存巡检与自动回收器。
// 实测高峰期 gpu-process 与闲置渲染进程/缓存会累积至 1.7~2.0GB+；
// 本模块在「定期巡检超阈值 / 窗口最小化或隐藏 15 秒 / 用户手动点击回收」三个时机：
// 1) 通知主渲染进程回收冷缓存、闲置 Worker 与非活跃后台 <webview>；
// 2) 清理 Chromium 会话 HTTP/代码缓存（绝不清理 Cookie、localStorage、IndexedDB 与登录态）；
// 3) 在 Windows 下按需通过 SetProcessWorkingSetSize(-1,-1) 优雅回吐冷内存页到系统。
const { app, session } = require("electron");

const CHECK_INTERVAL_MS = 60_000;
const MINIMIZED_RECLAIM_DELAY_MS = 15_000;
const COOLDOWN_SOFT_MS = 90_000;
const COOLDOWN_DEEP_MS = 120_000;
const SOFT_TOTAL_MB = 650;
const DEEP_TOTAL_MB = 1100;
const SOFT_GPU_MB = 350;
const DEEP_GPU_MB = 600;
const TRIM_WS_THRESHOLD_MB = 520;
const CACHE_PARTITIONS = [null, "persist:native-browser", "persist:microapp"];

let winApiCache;
function loadWinTrimApi(logErr) {
  if (winApiCache !== undefined) return winApiCache;
  if (process.platform !== "win32") {
    winApiCache = null;
    return null;
  }
  try {
    const koffi = require("koffi");
    const kernel32 = koffi.load("kernel32.dll");
    const OpenProcess = kernel32.func("void* __stdcall OpenProcess(uint32 desiredAccess, bool inheritHandle, uint32 pid)");
    const CloseHandle = kernel32.func("bool __stdcall CloseHandle(void* handle)");
    // PROCESS_QUERY_LIMITED_INFORMATION (0x1000) | PROCESS_SET_QUOTA (0x0100)
    const SetProcessWorkingSetSize = kernel32.func("bool __stdcall SetProcessWorkingSetSize(void* handle, intptr minSize, intptr maxSize)");
    winApiCache = { OpenProcess, CloseHandle, SetProcessWorkingSetSize, access: 0x1100 };
  } catch (err) {
    logErr?.("[memory] koffi 内存裁剪不可用，仅执行缓存回收:", err && err.message);
    winApiCache = null;
  }
  return winApiCache;
}

function trimWorkingSets(pids, logErr) {
  const api = loadWinTrimApi(logErr);
  if (!api) return 0;
  let trimmed = 0;
  const seen = new Set();
  for (const pid of pids) {
    const n = Number(pid);
    if (!Number.isInteger(n) || n <= 0 || seen.has(n)) continue;
    seen.add(n);
    let handle = null;
    try {
      handle = api.OpenProcess(api.access, false, n);
      if (handle && api.SetProcessWorkingSetSize(handle, -1, -1)) {
        trimmed++;
      }
    } catch {
      /* 忽略已退出或无权限子进程 */
    } finally {
      if (handle) {
        try { api.CloseHandle(handle); } catch { /* ignore */ }
      }
    }
  }
  return trimmed;
}

function toMb(kb) {
  const n = Number(kb);
  return Number.isFinite(n) && n > 0 ? Math.round((n / 1024) * 10) / 10 : 0;
}

function createMemoryReclaimer({ getMainWindow, getBackendPid, isBusy, log, logErr }) {
  let checkTimer = null;
  let hideTimer = null;
  let lastReclaimAt = 0;
  let lastReason = "";
  let totalReclaims = 0;
  let reclaiming = false;
  let disposed = false;

  function collectSnapshot() {
    const metrics = app.getAppMetrics();
    const backendPid = typeof getBackendPid === "function" ? Number(getBackendPid() || 0) : 0;
    const rows = metrics.map((m) => {
      const wsMb = toMb(m.memory?.workingSetSize);
      const pmMb = toMb(m.memory?.privateBytes);
      let kind = "other";
      let label = m.type || "进程";
      if (m.type === "Browser") { kind = "main"; label = "Electron 主进程"; }
      else if (m.type === "GPU") { kind = "gpu"; label = "GPU 图形进程"; }
      else if (m.type === "Tab") { kind = "renderer"; label = "界面/网页渲染进程"; }
      else if (m.type === "Utility") {
        kind = "utility";
        const svc = String(m.serviceName || m.name || "");
        if (/network/i.test(svc)) label = "网络服务";
        else if (/audio/i.test(svc)) label = "音频服务";
        else label = svc ? `辅助服务 (${svc})` : "辅助服务";
      }
      return { pid: m.pid, kind, label, wsMb, pmMb };
    });
    const wsTotalMb = Math.round(rows.reduce((s, r) => s + r.wsMb, 0) * 10) / 10;
    const pmTotalMb = Math.round(rows.reduce((s, r) => s + r.pmMb, 0) * 10) / 10;
    const gpuMb = Math.round(rows.filter((r) => r.kind === "gpu").reduce((s, r) => s + Math.max(r.wsMb, r.pmMb), 0) * 10) / 10;
    const gpuWsMb = Math.round(rows.filter((r) => r.kind === "gpu").reduce((s, r) => s + r.wsMb, 0) * 10) / 10;
    const gpuPmMb = Math.round(rows.filter((r) => r.kind === "gpu").reduce((s, r) => s + r.pmMb, 0) * 10) / 10;
    return {
      wsTotalMb,
      pmTotalMb,
      gpuMb,
      gpuWsMb,
      gpuPmMb,
      backendPid,
      processCount: rows.length,
      processes: rows.sort((a, b) => Math.max(b.pmMb, b.wsMb) - Math.max(a.pmMb, a.wsMb)),
      lastReclaimAt,
      lastReason,
      totalReclaims,
      autoEnabled: true,
    };
  }

  async function clearHttpCaches() {
    let cleared = 0;
    for (const part of CACHE_PARTITIONS) {
      try {
        const ses = part ? session.fromPartition(part) : session.defaultSession;
        if (ses && typeof ses.clearCache === "function") {
          await ses.clearCache();
          cleared++;
        }
      } catch {
        /* 分区未初始化或销毁中 */
      }
    }
    return cleared;
  }

  async function reclaim(level = "soft", reason = "auto", force = false) {
    if (disposed || reclaiming) return { ok: false, skipped: true, reason: "busy" };
    const now = Date.now();
    const cooldown = level === "deep" ? COOLDOWN_DEEP_MS : COOLDOWN_SOFT_MS;
    if (!force && lastReclaimAt && now - lastReclaimAt < cooldown) {
      return { ok: false, skipped: true, reason: "cooldown" };
    }
    if (!force && typeof isBusy === "function" && isBusy()) {
      return { ok: false, skipped: true, reason: "agent-active" };
    }
    reclaiming = true;
    try {
      const before = collectSnapshot();
      const mw = typeof getMainWindow === "function" ? getMainWindow() : null;
      if (mw && !mw.isDestroyed()) {
        try { mw.webContents.send("memory:reclaim", { level, reason, at: now }); } catch { /* ignore */ }
      }
      const clearedCaches = await clearHttpCaches();
      // 给渲染层一个短窗口完成 worker 释放与冷缓存清空后再裁剪物理工作集。
      await new Promise((r) => setTimeout(r, 120));
      let trimmedProcesses = 0;
      const shouldTrimWs = force || reason === "minimized" || reason === "hidden" || before.wsTotalMb >= TRIM_WS_THRESHOLD_MB;
      if (shouldTrimWs) {
        const pids = before.processes.map((p) => p.pid);
        if (before.backendPid > 0) pids.push(before.backendPid);
        pids.push(process.pid);
        trimmedProcesses = trimWorkingSets(pids, logErr);
      }
      const after = collectSnapshot();
      lastReclaimAt = Date.now();
      lastReason = reason;
      totalReclaims++;
      const reclaimedWsMb = Math.max(0, Math.round((before.wsTotalMb - after.wsTotalMb) * 10) / 10);
      log?.(`[memory] 回收完成 level=${level} reason=${reason} caches=${clearedCaches} trimmed=${trimmedProcesses} WS ${before.wsTotalMb}->${after.wsTotalMb}MB PM ${before.pmTotalMb}->${after.pmTotalMb}MB`);
      return {
        ok: true,
        level,
        reason,
        clearedCaches,
        trimmedProcesses,
        reclaimedWsMb,
        before,
        after,
      };
    } finally {
      reclaiming = false;
    }
  }

  function tick() {
    if (disposed || reclaiming) return;
    const snap = collectSnapshot();
    const peakMb = Math.max(snap.wsTotalMb, snap.pmTotalMb);
    if (peakMb >= DEEP_TOTAL_MB || snap.gpuMb >= DEEP_GPU_MB) {
      void reclaim("deep", "pressure", false);
    } else if (peakMb >= SOFT_TOTAL_MB || snap.gpuMb >= SOFT_GPU_MB) {
      void reclaim("soft", "threshold", false);
    }
  }

  function cancelHideTimer() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  }

  function scheduleHideReclaim(reason) {
    cancelHideTimer();
    hideTimer = setTimeout(() => {
      hideTimer = null;
      const mw = typeof getMainWindow === "function" ? getMainWindow() : null;
      if (disposed || !mw || mw.isDestroyed()) return;
      if (mw.isMinimized() || !mw.isVisible()) {
        void reclaim("deep", reason, true);
      }
    }, MINIMIZED_RECLAIM_DELAY_MS);
    hideTimer.unref?.();
  }

  function watchWindow(win) {
    if (!win || win.isDestroyed()) return;
    win.on("minimize", () => scheduleHideReclaim("minimized"));
    win.on("hide", () => scheduleHideReclaim("hidden"));
    win.on("restore", cancelHideTimer);
    win.on("show", cancelHideTimer);
    win.once("closed", cancelHideTimer);
  }

  function start() {
    if (checkTimer || disposed) return;
    checkTimer = setInterval(tick, CHECK_INTERVAL_MS);
    checkTimer.unref?.();
  }

  function dispose() {
    disposed = true;
    cancelHideTimer();
    if (checkTimer) {
      clearInterval(checkTimer);
      checkTimer = null;
    }
  }

  return { start, watchWindow, snapshot: collectSnapshot, reclaim, dispose };
}

module.exports = { createMemoryReclaimer };
