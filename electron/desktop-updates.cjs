// 由主进程在原初始化阶段安装；所有窗口与端口引用均在调用时解析。
const { app, ipcMain, session } = require("electron");
const path = require("path");
const fs = require("fs");

// Keep version comparison available in isolated builds without electron-updater.
function releaseVersion(value) {
  if (typeof value !== "string" || value.length > 256) return null;
  const m = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  if (!m) return null;
  const pre = m[4] ? m[4].split(".") : [];
  if (pre.some(id => /^0\d+$/.test(id))) return null;
  return { core: m.slice(1, 4), pre };
}
const order = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const numericOrder = (a,b) => order(a.length,b.length) || order(a,b);
function compareRelease(a,b) {
  for (let i=0;i<3;i++) { const c=numericOrder(a.core[i],b.core[i]); if(c) return c; }
  if (!a.pre.length || !b.pre.length) return order(!a.pre.length,!b.pre.length);
  for (let i=0;i<Math.min(a.pre.length,b.pre.length);i++) {
    const x=a.pre[i], y=b.pre[i], nx=/^\d+$/.test(x), ny=/^\d+$/.test(y);
    const c=nx && ny ? numericOrder(x,y) : nx === ny ? order(x,y) : nx ? -1 : 1;
    if(c) return c;
  }
  return order(a.pre.length,b.pre.length);
}
function notesInRange(rows,from,to) {
  const start=from ? releaseVersion(from) : null, end=releaseVersion(to);
  if ((from && !start) || !end) return [];
  return rows.map(row=>({row, v:releaseVersion(row.version)}))
    .filter(({row,v}) => v && (end.pre.length || (!v.pre.length && !row.prerelease)) &&
      (!start || compareRelease(v,start)>0) && compareRelease(v,end)<=0)
    .sort((a,b)=>compareRelease(b.v,a.v)).map(({row})=>row);
}

module.exports = function registerUpdates(host) {
  const { log, logErr } = host;
  // ── 自动更新（electron-updater + 自建源 / GitHub Releases）──
  // 仅打包版启用：dev 模式无 app-update.yml，检查会直接失败。
  // 状态机与下载编排在 update-manager.cjs（可单独做端到端验证）；这里只负责接线与「更新历史」。
  // plan-230-1144 M4.2: 透传 releaseNotes / releaseDate；支持按版本区间拉取更新历史；
  // 记录 lastSeenVersion 供升级后首启"本次更新"弹窗判定。
  // plan-20261021-usage-update：
  //  - 点击下载 / 静默自动下载都先切到 downloading(phase=connecting)，不再等第一个数据块才有反馈；
  //  - 全量安装包改走自带的断点续传下载器（多连接分块、每块重试、多源切换），断网后接着下而不是重下；
  //  - 发现新版本默认自动下载（设置里可关）。
  const { createUpdateManager, normalizeReleaseNotes } = require("./update-manager.cjs");

  const UPDATE_STATE_FILE = () => path.join(app.getPath("userData"), "update-state.json");

  function readUpdateMeta() {
    try {
      return JSON.parse(fs.readFileSync(UPDATE_STATE_FILE(), "utf-8")) || {};
    } catch { return {}; }
  }

  function writeUpdateMeta(patch) {
    try {
      const cur = readUpdateMeta();
      fs.writeFileSync(UPDATE_STATE_FILE(), JSON.stringify({ ...cur, ...patch }, null, 2), "utf-8");
    } catch (e) { logErr("[updater] 写入 update-state.json 失败:", e && e.message); }
  }

  function pushUpdateState(state) {
    if (host.mainWindow && !host.mainWindow.isDestroyed()) {
      try { host.mainWindow.webContents.send("app:updateStatus", state); } catch {}
    }
  }

  /** plan-20261024-update-channel：下载通道测速 / 优选结果推给渲染进程（关于页的通道卡片） */
  function pushUpdateChannels(snapshot) {
    if (host.mainWindow && !host.mainWindow.isDestroyed()) {
      try { host.mainWindow.webContents.send("app:updateChannels", snapshot); } catch {}
    }
  }

  /** 本地打包的 CHANGELOG.md 路径（打包后位于 resources 或应用根） */
  function localChangelogPath() {
    const candidates = [
      path.join(process.resourcesPath || "", "CHANGELOG.md"),
      path.join(app.getAppPath(), "..", "CHANGELOG.md"),
      path.join(app.getAppPath(), "CHANGELOG.md"),
    ];
    for (const p of candidates) {
      try { if (p && fs.existsSync(p)) return p; } catch {}
    }
    return "";
  }

  /** GitHub Releases（owner/repo 来自 package.json build.publish）：发布通道 + 自动更新备源 */
  const UPDATER_REPO = { owner: "yueyuqingtian", repo: "chatcoder" };

  /** 自建更新源（主源，plan-90-390）：nginx 静态文件，国内实测 8MB/s+；
   *  useMultipleRangeRequest=false —— 差分下载各段用单区间请求，兼容性最稳。 */
  const UPDATES_BASE_URL = "https://service.guyueyu.asia/updates/";
  const MIRROR_FEED = { provider: "generic", url: UPDATES_BASE_URL, useMultipleRangeRequest: false };
  const GITHUB_FEED = { provider: "github", owner: UPDATER_REPO.owner, repo: UPDATER_REPO.repo };

  async function fetchReleases(limit = 20) {
    const url = `https://api.github.com/repos/${UPDATER_REPO.owner}/${UPDATER_REPO.repo}/releases?per_page=${limit}`;
    const resp = await fetch(url, {
      signal: AbortSignal.timeout(5000),
      headers: { "Accept": "application/vnd.github+json", "User-Agent": "chatcoder-updater" },
    });
    if (!resp.ok) throw new Error(`GitHub API HTTP ${resp.status}`);
    return await resp.json();
  }

  /** 自建源更新历史：发布时生成的静态 releases.json（结构与下方 GitHub 映射一致：
   *  {version,name,date,notes,prerelease}），毫秒级返回；失败由调用方回落 GitHub。 */
  async function fetchReleasesMirror(limit = 30) {
    const resp = await fetch(`${UPDATES_BASE_URL}releases.json`, {
      signal: AbortSignal.timeout(5000),
      headers: { "Accept": "application/json", "User-Agent": "chatcoder-updater" },
    });
    if (!resp.ok) throw new Error(`mirror HTTP ${resp.status}`);
    const data = await resp.json();
    if (!Array.isArray(data) || data.length === 0) throw new Error("mirror payload invalid");
    return data.slice(0, limit);
  }

  /** 镜像线路专用的直连会话：setProxy({mode:"direct"}) 绕过系统代理（plan-20261022-update-route）。
   *  gh-proxy 是境外 CDN，本机代理绕一圈反而更慢；会话在首次下载时才创建，不影响启动。
   *  返回函数形态供下载器按源选择 fetch：镜像走这里，自建源与 GitHub 仍用 net.fetch（继承系统代理）。 */
  let updateDirectSessionPromise = null;
  function updateDirectFetch(url, init) {
    if (!updateDirectSessionPromise) {
      try {
        const ses = session.fromPartition("chatcoder-update-direct");
        updateDirectSessionPromise = ses.setProxy({ mode: "direct" }).then(() => ses).catch(() => ses);
      } catch {
        return require("electron").net.fetch(url, init);
      }
    }
    return updateDirectSessionPromise.then((ses) => (
      typeof ses.fetch === "function" ? ses.fetch(url, init) : require("electron").net.fetch(url, init)
    ));
  }

  const updateManager = createUpdateManager({
    pushState: pushUpdateState,
    pushChannels: pushUpdateChannels,
    meta: { read: readUpdateMeta, write: writeUpdateMeta },
    feeds: { mirror: MIRROR_FEED, github: GITHUB_FEED },
    updatesBaseUrl: UPDATES_BASE_URL,
    repo: UPDATER_REPO,
    currentVersion: app.getVersion(),
    net: host.captureSender ? {fetch:(url,init)=>session.fromPartition("native-update-probes").fetch(url,init)} : require("electron").net,
    directFetch: updateDirectFetch,
    log: (...a) => log(...a),
    logErr: (...a) => logErr(...a),
  });

  function initAutoUpdater() {
    if (!app.isPackaged) return;
    let updater;
    try {
      ({ autoUpdater: updater } = require("electron-updater"));
    } catch (e) {
      logErr("[updater] require electron-updater 失败:", e && e.message);
      return;
    }
    updateManager.attach(updater);
    updateManager.startTimers();
  }

  // ── IPC:更新操作（手动检查 / 立即安装 / 查询状态 / 当前版本 / 更新历史）──
  ipcMain.handle("app:checkForUpdates", () => updateManager.checkForUpdates());
  ipcMain.handle("app:getUpdateState", () => updateManager.getState());
  // 不等下载完成：立即进入 downloading(connecting) 并返回，后续进度靠 app:updateStatus 推送
  ipcMain.handle("app:downloadUpdate", () => updateManager.downloadNow());
  // plan-20261022-update-route：取消后回到「发现新版本」，断点保留；切换自建源 = 停下后从自建源重新开始
  ipcMain.handle("app:cancelUpdateDownload", () => updateManager.cancelDownload());
  ipcMain.handle("app:switchUpdateSource", () => updateManager.switchToPrimary());
  ipcMain.handle("app:getUpdateSettings", () => updateManager.getSettings());
  ipcMain.handle("app:setUpdateSettings", (_e, patch) => updateManager.setSettings(patch));
  // plan-20261024-update-channel：关于页的下载通道（查测速结果 / 重新测速 / 手动指定）
  ipcMain.handle("app:getUpdateChannels", () => updateManager.getChannels());
  ipcMain.handle("app:measureUpdateChannels", () => updateManager.measureChannels({ force: true }));
  ipcMain.handle("app:setUpdateChannel", (_e, id) => updateManager.setChannel(id));
  ipcMain.handle("app:installUpdate", () => updateManager.install());
  ipcMain.handle("app:getVersion", () => app.getVersion());

  // plan-230-1144 M4.2 / plan-90-390: 更新历史 —— 自建源静态数据 → GitHub API → 本地 CHANGELOG.md 三级回落
  ipcMain.handle("app:getReleaseNotes", async (_e, opts) => {
    const limit = (opts && opts.limit) || 20;
    // 1) 自建源 releases.json（国内毫秒级）
    try {
      const releases = await fetchReleasesMirror(limit);
      return {
        ok: true,
        source: "mirror",
        releases: releases.map((r) => ({
          version: String(r.version || "").replace(/^v/, ""),
          name: r.name || "",
          date: r.date || "",
          notes: normalizeReleaseNotes(r.notes),
          prerelease: !!r.prerelease,
        })),
      };
    } catch (e) {
      log("[updater] releases.json 不可用，回落 GitHub:", e && e.message);
    }
    // 2) GitHub Releases API（联网）
    try {
      const releases = await fetchReleases(limit);
      return {
        ok: true,
        source: "github",
        releases: releases.map((r) => ({
          version: String(r.tag_name || "").replace(/^v/, ""),
          name: r.name || r.tag_name || "",
          date: r.published_at || "",
          notes: normalizeReleaseNotes(r.body),
          prerelease: !!r.prerelease,
        })),
      };
    } catch (e) {
      // 3) 网络不可用：回落本地打包 changelog（保证离线可看）
      try {
        const p = localChangelogPath();
        if (p) {
          return { ok: true, source: "local", releases: [{ version: "", name: "本地更新日志", date: "", notes: fs.readFileSync(p, "utf-8") }] };
        }
      } catch {}
      return { ok: false, source: "none", error: String((e && e.message) || e), releases: [] };
    }
  });

  // plan-230-1144 M4.2: 升级后首启判定 —— lastSeenVersion < 当前版本时返回 true（弹"本次更新"）
  ipcMain.handle("app:consumeWhatsNew", () => {
    const cur = app.getVersion();
    const meta = readUpdateMeta();
    const lastSeen = meta.lastSeenVersion || "";
    const prior=releaseVersion(lastSeen), now=releaseVersion(cur);
    if (!now || (prior && compareRelease(now,prior)<=0)) return { show:false, version:cur };
    writeUpdateMeta({ lastSeenVersion: cur });
    if (!prior) return { show:false, version:cur };
    return { show: true, version: cur, from: lastSeen };
  });

  // plan-230-1144 M4.2 / plan-90-390: 拉取"从 fromVersion 到当前"之间各版本的更新说明（汇总展示）
  ipcMain.handle("app:getWhatsNew", async (_e, opts) => {
    const from = (opts && opts.from) || "";
    const to = (opts && opts.to) || app.getVersion();
    // 数据源：自建 releases.json 优先，失败回落 GitHub API
    let releases = null;
    let source = "mirror";
    try {
      releases = await fetchReleasesMirror(30);
    } catch (e) {
      log("[updater] releases.json 不可用，回落 GitHub:", e && e.message);
      source = "github";
      try {
        releases = await fetchReleases(30);
      } catch (e2) {
        return { ok: false, source: "none", error: String((e2 && e2.message) || e2), releases: [] };
      }
    }
    const picked = notesInRange(releases.map(r => ({
      version: String(r.version || r.tag_name || "").replace(/^v/, ""),
      name: r.name || "",
      date: r.date || r.published_at || "",
      notes: normalizeReleaseNotes(r.notes || r.body),
      prerelease: !!r.prerelease,
    })), from, to);
    return { ok: true, source, releases: picked };
  });

  return { initAutoUpdater };
};

module.exports.releaseOrdering = {releaseVersion,compareRelease,notesInRange};
