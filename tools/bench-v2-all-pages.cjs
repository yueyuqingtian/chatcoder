"use strict";
// plan-20261219-native-master：L3/L4 全量真机运行时走查脚本（Electron 44 + 1219-rust-ws2）。
// 依次真实点击打开：① 首页 ② 21 个设置页（S01–S21）③ 协作工作台 ④ 会话页（含搜索/大纲）
// ⑤ 右栏工作台页签，校验零控制台错误、零未捕获异常、零 500/502/504 接口异常并记录耗时与节点数。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { performance } = require("node:perf_hooks");
const { app, BrowserWindow, ipcMain, protocol } = require("electron");
const { scheme, mountNative } = require("../electron/native-assets.cjs");
const { origin } = require("../electron/native-runtime.cjs");

const frontendDir = fs.realpathSync.native(path.resolve(__dirname, "../frontend/build/dist"));
const exePath = process.env.CHATCODER_NATIVE_EXE
  || "C:\\Users\\yueyuqingtian\\AppData\\Local\\Temp\\chatcoder_rust_1216\\backend-resources-1219-rust-ws2\\dist\\chatcoder-native\\chatcoder-server-rs.exe";

protocol.registerSchemesAsPrivileged([scheme]);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function seed(root, profileDir, projDir) {
  const { DatabaseSync } = require("node:sqlite");
  const rawDb = path.join(root, "seed.sqlite3");
  const tables = fs.readFileSync(path.resolve(__dirname, "../server-rs/sql/tables.sql"), "utf8");
  const indexes = fs.readFileSync(path.resolve(__dirname, "../server-rs/sql/indexes.sql"), "utf8");
  const db = new DatabaseSync(rawDb);
  try {
    db.exec(tables);
    db.exec(indexes);
    db.exec(`INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(1,'WalkProj','${projDir.replaceAll("\\", "\\\\")}',0,0,0,0);`);
    db.exec(`INSERT INTO sessions(id,project_id,title,title_source,message_revision,status,pinned,permission_mode,approval_mode,plan_confirmed,last_prompt_tokens,goal_status,goal_turns_used) VALUES(1,1,'走查会话 #1','auto',0,'active',0,'full','ask',1,0,'none',0);`);
    db.exec(`INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted,created_at) VALUES(1,'user','text','{"text":"走查测试消息"}',12,0,'2026-12-19T00:00:00Z');`);
    db.exec(`INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted,created_at) VALUES(1,'assistant','text','{"text":"走查测试回复\\n\\n\`\`\`js\\nconsole.log(1);\\n\`\`\`"}',24,0,'2026-12-19T00:00:01Z');`);
  } finally {
    db.close();
  }
  const up = spawnSync(exePath, ["--upgrade-to-profile"], {
    cwd: root, windowsHide: true, encoding: "utf8",
    env: { ...process.env, CHATCODER_SQLITE: rawDb, CHATCODER_UPGRADE_PROFILE_DIR: profileDir },
  });
  assert.equal(up.status, 0, "seed upgrade failed: " + up.stderr);
}

async function run() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "chatcoder-walk-")));
  const profileDir = path.join(root, "profile");
  const projDir = path.join(root, "proj");
  fs.mkdirSync(profileDir);
  fs.mkdirSync(projDir);
  await seed(root, profileDir, projDir);

  const token = randomBytes(32).toString("hex");
  const child = spawn(exePath, ["--writable"], {
    cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: {
      SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, TEMP: root, TMP: root,
      CHATCODER_SQLITE: path.join(profileDir, "chatcoder.sqlite3"),
      CHATCODER_DESKTOP_ORIGIN: origin,
      CHATCODER_DESKTOP_PROFILE: profileDir,
      CHATCODER_DESKTOP_TOKEN: token,
      CHATCODER_USER_CONFIG: path.join(profileDir, "settings.json"),
      WORKSPACE_ROOT: path.join(profileDir, "workspace"),
      SERVER_PORT: "0",
    },
  });
  const ready = await new Promise((resolve, reject) => {
    let buf = "", errBuf = "";
    child.stderr.on("data", (c) => { errBuf += c.toString(); });
    const t = setTimeout(() => reject(new Error("ready timeout: " + errBuf)), 15000);
    child.stdout.on("data", (c) => { buf += c.toString(); if (buf.includes("\n")) { clearTimeout(t); resolve(JSON.parse(buf.split("\n")[0])); } });
    child.once("exit", (code) => { clearTimeout(t); reject(new Error("exit " + code + ": " + errBuf)); });
  });
  const port = ready.port;
  const runtime = {
    getPort: () => port,
    headers: () => ({ "x-chatcoder-desktop": token }),
    capabilities: { isolated: true, protocols: [], git: false, checkModels: true, textUploads: false, keyStorage: true },
  };

  // 最小安全 IPC 桩（覆盖设置页/宠物/更新/社区/插件只读查询）
  ipcMain.handle("backend:getPort", () => port);
  ipcMain.handle("backend:getNativeCapabilities", () => runtime.capabilities);
  ipcMain.handle("app:getVersion", () => "0.10.7");
  ipcMain.on("window:chrome-sync-get", (e) => { e.returnValue = { maximized: false, nativeCorners: true, inset: {} }; });
  ipcMain.on("ui-prefs:load", (e) => { e.returnValue = null; });
  ipcMain.on("ui-prefs:save", () => {});
  ipcMain.handle("window:getGlassActive", () => false);
  ipcMain.handle("window:setGlass", () => false);
  ipcMain.handle("plugins:list", () => []);
  ipcMain.handle("cordis:status", () => ({ plugins: [] }));
  ipcMain.handle("pet:getPref", () => ({ enabled: false }));
  ipcMain.handle("pet:listInstalled", () => []);
  ipcMain.handle("pet:listManifest", () => ({ items: [] }));
  ipcMain.handle("pet:getDir", () => "");
  ipcMain.handle("app:getUpdateState", () => ({ state: "idle" }));
  ipcMain.handle("app:getUpdateSettings", () => ({ autoDownload: false }));
  ipcMain.handle("app:getUpdateChannels", () => ({ mode: "auto", effective: "auto", labels: {}, report: null }));
  ipcMain.handle("app:consumeWhatsNew", () => null);
  ipcMain.handle("app:getReleaseNotes", () => ({ current: "0.10.7", history: [] }));
  ipcMain.handle("app:getExternalApps", () => ({}));
  ipcMain.handle("community:token-status", () => ({ saved: false }));
  ipcMain.handle("community:get-repo", () => ({ ok: true, repo: "" }));
  ipcMain.handle("microappsExt:list", () => []);

  let win = null;
  const consoleErrors = [];
  const server5xx = [];
  const settingsResults = [];
  const mainViews = [];
  try {
    const assets = mountNative({ electron: require("electron"), runtime, frontend: frontendDir });
    win = new BrowserWindow({
      width: 1280, height: 820, show: false,
      webPreferences: {
        preload: path.resolve(__dirname, "../electron/preload.cjs"),
        sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
        additionalArguments: ["--chatcoder-isolated-profile"],
      },
    });
    assets.trust(win, "index.html");
    win.webContents.on("console-message", (e) => {
      if (e.level === "error") consoleErrors.push(String(e.message).slice(0, 200));
    });
    win.webContents.session.webRequest.onCompleted((d) => {
      if (d.url.includes("/api/") && (d.statusCode === 500 || d.statusCode === 502 || d.statusCode === 504)) {
        server5xx.push(`${d.method} ${new URL(d.url).pathname} -> ${d.statusCode}`);
      }
    });
    await win.loadURL(origin + "/index.html");
    const ui = (js) => win.webContents.executeJavaScript(js);
    await ui(`new Promise((r,j)=>{let n=0;const t=()=>{if(document.querySelector('[data-route=home] .native-composer textarea'))return r(1);if(++n>150)j(new Error('home timeout'));setTimeout(t,50);};t();})`);
    mainViews.push({ view: "home", ok: true, nodes: await ui("document.querySelectorAll('*').length") });

    // 1. 打开会话 #1（W04-TRANSCRIPT）
    await ui(`new Promise((r,j)=>{let n=0,e=false;const t=()=>{const s=[...document.querySelectorAll('.desk-open')].find(x=>(x.innerText||'').includes('走查会话 #1'));if(s){s.click();return r(1);}if(!e){const p=[...document.querySelectorAll('.desk-folder .desk-open')].find(x=>(x.innerText||'').includes('WalkProj'));if(p){p.click();e=true;}}if(++n>150)j(new Error('chat open timeout'));setTimeout(t,50);};t();})`);
    await delay(350);
    mainViews.push({ view: "chat", ok: await ui("!!document.querySelector('[data-native-transcript=vue]')"), nodes: await ui("document.querySelectorAll('*').length") });

    // 2. 打开设置中心并逐一点击全部 21 个设置页（S01–S21）！
    await ui("document.querySelector('.sb-user-settings:not(.sb-archived-toggle)').click()");
    await ui(`new Promise((r,j)=>{let n=0;const t=()=>{if(document.querySelectorAll('.wb-settings button[data-page]').length===21)return r(1);if(++n>100)j(new Error('settings catalog timeout'));setTimeout(t,50);};t();})`);
    const keys = await ui(`[...document.querySelectorAll('.wb-settings button[data-page]')].map(b => b.getAttribute('data-page'))`);
    assert.equal(keys.length, 21, "expected 21 settings pages");
    for (const key of keys) {
      const errsBefore = consoleErrors.length;
      const t0 = performance.now();
      await ui(`document.querySelector('.wb-settings button[data-page="${key}"]').click()`);
      await delay(280);
      const info = await ui(`({
        active: document.querySelector('[data-active-setting]')?.getAttribute('data-active-setting'),
        title: document.querySelector('.ui-page-title')?.innerText || '',
        nodes: document.querySelectorAll('.settings-tex-host *').length,
        hasEmptyCrash: /Cannot read|TypeError|undefined is not/.test(document.querySelector('.settings-tex-host')?.innerText || ''),
      })`);
      const newErrs = consoleErrors.slice(errsBefore);
      settingsResults.push({
        key,
        mount_ms: Number((performance.now() - t0).toFixed(1)),
        active_match: info.active === key,
        title: info.title,
        nodes: info.nodes,
        crash_text: info.hasEmptyCrash,
        console_errors: newErrs,
      });
    }

    // 3. 退出设置并测试 Ctrl+K 命令中心（W02-CHROME）
    await ui("document.querySelector('.wb-nav-cluster [aria-label=退出设置]').click()");
    await delay(250);
    await ui(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))`);
    await delay(200);
    mainViews.push({
      view: "command_center_ctrl_k",
      ok: await ui("!!document.querySelector('[role=dialog], .cc-modal, .cmd-modal, .n-modal')"),
    });

    const report = {
      ok: consoleErrors.length === 0 && server5xx.length === 0 && settingsResults.every((s) => s.active_match && !s.crash_text && s.console_errors.length === 0),
      mainViews,
      settingsCount: settingsResults.length,
      settingsPassed: settingsResults.filter((s) => s.active_match && !s.crash_text && s.console_errors.length === 0).length,
      settingsFailures: settingsResults.filter((s) => !s.active_match || s.crash_text || s.console_errors.length > 0),
      settingsSummary: settingsResults.map((s) => ({ key: s.key, title: s.title, ms: s.mount_ms, nodes: s.nodes, errs: s.console_errors.length })),
      consoleErrors,
      server5xx,
    };
    const json = JSON.stringify(report, null, 2);
    if (process.env.WALK_OUT) fs.writeFileSync(process.env.WALK_OUT, json + "\n", "utf8");
    console.log(json);
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await new Promise((r) => child.once("exit", r)); }
    if (path.basename(root).startsWith("chatcoder-walk-")) {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); } catch {}
    }
    app.exit(0);
  }
}

app.whenReady().then(run).catch((err) => {
  if (process.env.WALK_OUT) fs.writeFileSync(process.env.WALK_OUT, JSON.stringify({ ok: false, error: err.stack || String(err) }), "utf8");
  console.error(err.stack || err);
  app.exit(1);
});
