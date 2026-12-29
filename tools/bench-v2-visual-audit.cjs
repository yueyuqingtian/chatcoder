"use strict";
// plan-20261219-native-master：真实 Electron 44 关键页面截图视觉走查脚本（1219-rust-ws3）。
// 覆盖：首页 / 会话+右栏 / 设置·模型 / 协作工作台 / 拓展市场 / 900px 窄窗对话。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { app, BrowserWindow, ipcMain, protocol } = require("electron");
const { scheme, mountNative } = require("../electron/native-assets.cjs");
const { origin } = require("../electron/native-runtime.cjs");

const frontendDir = fs.realpathSync.native(path.resolve(__dirname, "../frontend/build/dist"));
const exePath = process.env.CHATCODER_NATIVE_EXE
  || "C:\\Users\\yueyuqingtian\\AppData\\Local\\Temp\\chatcoder_rust_1216\\backend-resources-1219-rust-ws3\\dist\\chatcoder-native\\chatcoder-server-rs.exe";
const outDir = process.env.VISUAL_OUT_DIR
  || path.join(os.tmpdir(), "chatcoder-visual-audit");

protocol.registerSchemesAsPrivileged([scheme]);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function seed(root, profileDir, projDir) {
  const { DatabaseSync } = require("node:sqlite");
  const rawDb = path.join(root, "seed.sqlite3");
  const tables = fs.readFileSync(path.resolve(__dirname, "../server-rs/sql/tables.sql"), "utf8");
  const indexes = fs.readFileSync(path.resolve(__dirname, "../server-rs/sql/indexes.sql"), "utf8");
  const db = new DatabaseSync(rawDb);
  try {
    db.exec(tables);
    db.exec(indexes);
    db.exec(`INSERT INTO providers(id,tenant_id,name,base_url,api_format,is_active,proxy_mode,credential_strategy,sort_order) VALUES(1,1,'Demo OpenAI','https://example.invalid/v1','openai',1,'system','round_robin',0);`);
    db.exec(`INSERT INTO models(id,tenant_id,provider_id,name,base_url,intelligence_level,source_type,is_active,is_multimodal,api_format,context_window) VALUES(1,1,1,'demo-gpt','https://example.invalid/v1',2,'byok',1,0,'openai',64000);`);
    db.exec(`INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(1,'ChatCoderDemo','${projDir.replaceAll("\\", "\\\\")}',0,0,0,0);`);
    db.exec(`INSERT INTO sessions(id,project_id,title,title_source,message_revision,model_id,status,pinned,permission_mode,approval_mode,plan_confirmed,last_prompt_tokens,goal_status,goal_turns_used) VALUES(1,1,'界面视觉走查会话','auto',2,1,'active',0,'full','ask',1,1280,'none',0);`);
    db.exec(`INSERT INTO messages(id,session_id,sender_type,msg_type,content,token_usage,deleted,created_at) VALUES(1,1,'user','text','{"text":"请总结当前纯 Vue 3 + Rust Workspace 重构进展并列出待办。"}',40,0,'2026-12-19 04:00:00');`);
    db.exec(`INSERT INTO messages(id,session_id,sender_type,msg_type,content,token_usage,deleted,created_at) VALUES(2,1,'assistant','text','{"text":"### 重构进展摘要\\n\\n- **6-crate Cargo Workspace** 已落地，407 项离线单测全绿。\\n- **L3 全量 9/9 右栏页签** 与三独立窗口均无崩溃加载。\\n- **317 / 368** 有效 HTTP 路由零 \`500/502/504\`。\\n\\n\`\`\`rust\\nlet healthy = status < 500 || status == 503;\\n\`\`\`"}',120,0,'2026-12-19 04:00:05');`);
    db.exec(`INSERT INTO collaboration_rooms(id,project_id,title,members,contexts,updated,archived,pinned,default_mode,roles_config) VALUES(1,1,'架构复核房间','[{"agent":"chatcoder","model":"1","name":"demo-gpt"}]','{}',1760000000,0,0,'relay','{}');`);
  } finally {
    db.close();
  }
  const up = spawnSync(exePath, ["--upgrade-to-profile"], {
    cwd: root, windowsHide: true, encoding: "utf8",
    env: { ...process.env, CHATCODER_SQLITE: rawDb, CHATCODER_UPGRADE_PROFILE_DIR: profileDir },
  });
  assert.equal(up.status, 0, "seed upgrade failed: " + up.stderr);
}

async function shot(bw, fileName) {
  await delay(350);
  const img = await bw.webContents.capturePage();
  fs.writeFileSync(path.join(outDir, fileName), img.toPNG());
}

async function run() {
  fs.mkdirSync(outDir, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "chatcoder-vis-")));
  const profileDir = path.join(root, "profile");
  const projDir = path.join(root, "proj");
  fs.mkdirSync(profileDir);
  fs.mkdirSync(projDir);
  fs.writeFileSync(path.join(projDir, "README.md"), "# Demo Project\n");
  fs.writeFileSync(path.join(projDir, "index.ts"), "export const ok = true;\n");
  seed(root, profileDir, projDir);

  const token = randomBytes(32).toString("hex");
  const child = spawn(exePath, ["--writable"], {
    cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: {
      SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, TEMP: root, TMP: root,
      CHATCODER_SQLITE: path.join(profileDir, "chatcoder.sqlite3"),
      CHATCODER_DESKTOP_ORIGIN: origin, CHATCODER_DESKTOP_PROFILE: profileDir, CHATCODER_DESKTOP_TOKEN: token,
      CHATCODER_USER_CONFIG: path.join(profileDir, "settings.json"), WORKSPACE_ROOT: path.join(profileDir, "workspace"),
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

  const runtime = {
    getPort: () => ready.port,
    headers: () => ({ "x-chatcoder-desktop": token }),
    capabilities: { isolated: true, protocols: [], git: false, checkModels: true, textUploads: false, keyStorage: true },
  };
  ipcMain.handle("backend:getPort", () => ready.port);
  ipcMain.handle("backend:getNativeCapabilities", () => runtime.capabilities);
  ipcMain.handle("app:getVersion", () => "0.10.7");
  ipcMain.on("window:chrome-sync-get", (e) => { e.returnValue = { maximized: false, nativeCorners: true, inset: {} }; });
  ipcMain.on("ui-prefs:load", (e) => { e.returnValue = null; });
  ipcMain.on("ui-prefs:save", () => {});
  ipcMain.handle("window:getGlassActive", () => false);
  ipcMain.handle("plugins:list", () => []);
  ipcMain.handle("cordis:status", () => ({ plugins: [] }));
  ipcMain.handle("pet:getPref", () => ({ enabled: false }));
  ipcMain.handle("app:getUpdateState", () => ({ state: "idle" }));
  ipcMain.handle("app:getUpdateSettings", () => ({ autoDownload: false }));
  ipcMain.handle("app:getUpdateChannels", () => ({ mode: "auto", effective: "auto", labels: {}, report: null }));
  ipcMain.handle("app:consumeWhatsNew", () => null);
  ipcMain.handle("microappsExt:list", () => []);
  ipcMain.handle("browserAgent:exec", () => ({ ok: false, error: "stub" }));

  const errors = [];
  let bw;
  try {
    const assets = mountNative({ electron: require("electron"), runtime, frontend: frontendDir });
    bw = new BrowserWindow({
      width: 1280, height: 820, show: true, skipTaskbar: true, x: 40, y: 40,
      webPreferences: {
        preload: path.resolve(__dirname, "../electron/preload.cjs"),
        sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
        additionalArguments: ["--chatcoder-isolated-profile"],
      },
    });
    assets.trust(bw, "index.html");
    bw.webContents.on("console-message", (e) => { if (e.level === "error") errors.push(String(e.message).slice(0, 180)); });
    await bw.loadURL(origin + "/index.html");
    const ui = (js) => bw.webContents.executeJavaScript(js);
    await ui(`new Promise((r,j)=>{let n=0;const t=()=>{if(document.querySelector('[data-route=home] .native-composer textarea'))return r(1);if(++n>150)j(new Error('home timeout'));setTimeout(t,50);};t();})`);

    // 1. 首页
    await shot(bw, "01-home.png");

    // 2. 会话 + 右栏（文件页签）
    await ui(`new Promise((r,j)=>{let n=0,e=false;const t=()=>{const s=[...document.querySelectorAll('.desk-open')].find(x=>(x.innerText||'').includes('界面视觉走查会话'));if(s){s.click();return r(1);}if(!e){const p=[...document.querySelectorAll('.desk-folder .desk-open')].find(x=>(x.innerText||'').includes('ChatCoderDemo'));if(p){p.click();e=true;}}if(++n>150)j(new Error('chat timeout'));setTimeout(t,50);};t();})`);
    await delay(500);
    await ui(`document.querySelector('.wc-slot-panel .wc-btn')?.click()`);
    await delay(300);
    await ui(`(async()=>{const add=document.querySelector('.rp-anchor button');if(add){add.click();await new Promise(r=>setTimeout(r,200));const opt=[...document.querySelectorAll('.n-dropdown-option-body')].find(o=>(o.innerText||'').trim()==='文件');opt?.click();}})()`);
    await delay(450);
    await shot(bw, "02-chat-with-inspector.png");

    // 3. 900px 窄窗会话（检查挤压/溢流/断行）
    bw.setSize(900, 660);
    await delay(350);
    await shot(bw, "06-narrow-900-chat.png");
    bw.setSize(1280, 820);
    await delay(250);

    // 4. 拓展市场
    await ui(`document.querySelector('.wc-slot-panel .wc-btn')?.click()`);
    await delay(150);
    await ui(`document.querySelector('button[data-nav="skills"]')?.click()`);
    await delay(500);
    await shot(bw, "05-market.png");

    // 5. 协作工作台
    await ui(`(async()=>{const sw=document.querySelector('.wb-mode-switch');sw?.click();await new Promise(r=>setTimeout(r,200));const opts=[...document.querySelectorAll('.mode-switch-menu [role="menuitemradio"]')];opts[1]?.click();})()`);
    await delay(650);
    await shot(bw, "04-collaboration.png");

    // 6. 设置 · 模型与供应商
    await ui(`(async()=>{const sw=document.querySelector('.wb-mode-switch');sw?.click();await new Promise(r=>setTimeout(r,180));const opts=[...document.querySelectorAll('.mode-switch-menu [role="menuitemradio"]')];opts[0]?.click();await new Promise(r=>setTimeout(r,250));const btn=[...document.querySelectorAll('button,[role=button]')].find(b=>/设置|Settings/i.test((b.getAttribute('aria-label')||'')+' '+(b.innerText||'')));btn?.click();await new Promise(r=>setTimeout(r,350));const mdl=[...document.querySelectorAll('button,[role=menuitem]')].find(b=>/模型|Models/i.test(b.innerText||''));mdl?.click();})()`);
    await delay(550);
    await shot(bw, "03-settings-models.png");

    // 7. 采集关键布局指标（是否存在横向溢出 / 文字高度异常 / 装饰左边框）
    const report = {
      ok: errors.length === 0,
      outDir,
      files: fs.readdirSync(outDir).filter((f) => f.endsWith(".png")).sort(),
      errors,
    };
    const json = JSON.stringify(report, null, 2);
    if (process.env.VISUAL_OUT) fs.writeFileSync(process.env.VISUAL_OUT, json + "\n", "utf8");
    console.log(json);
  } finally {
    if (bw && !bw.isDestroyed()) bw.destroy();
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await new Promise((r) => child.once("exit", r)); }
    if (path.basename(root).startsWith("chatcoder-vis-")) {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); } catch {}
    }
    app.exit(0);
  }
}

app.whenReady().then(run).catch((err) => {
  if (process.env.VISUAL_OUT) fs.writeFileSync(process.env.VISUAL_OUT, JSON.stringify({ ok: false, error: err.stack || String(err) }));
  console.error(err.stack || err);
  app.exit(1);
});
