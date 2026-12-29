"use strict";
// plan-20261219-native-master：L3 全量窗口与三入口（index / microapp / pet）真机走查。
// 覆盖：W03-CHAT-EXT（输入法/@//触发）、W05-COLLAB（协作壳）、W06-MARKET（市场）、
// W08-WINDOWS（microapp.html & pet.html 独立入口隔离加载）、W09-INSPECTOR（右栏工作台切换）。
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
    db.exec(`INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(1,'L3Proj','${projDir.replaceAll("\\", "\\\\")}',0,0,0,0);`);
    db.exec(`INSERT INTO models(id,tenant_id,name,base_url,intelligence_level,source_type,is_active,is_multimodal,api_format,context_window) VALUES(1,1,'l3-mock','https://example.invalid/v1',2,'byok',1,0,'openai',32000);`);
    db.exec(`INSERT INTO sessions(id,project_id,title,title_source,message_revision,model_id,status,pinned,permission_mode,approval_mode,plan_confirmed,last_prompt_tokens,goal_status,goal_turns_used) VALUES(1,1,'L3走查会话','auto',0,1,'active',0,'full','ask',1,0,'none',0);`);
    db.exec(`INSERT INTO collaboration_rooms(id,project_id,title,members,contexts,updated,archived,pinned,default_mode,roles_config) VALUES(1,1,'L3协作房间','[{"agent":"chatcoder","model":"1","name":"l3-mock"}]','{}',1760000000,0,0,'relay','{}');`);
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
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "chatcoder-l3-")));
  const profileDir = path.join(root, "profile");
  const projDir = path.join(root, "proj");
  fs.mkdirSync(profileDir);
  fs.mkdirSync(projDir);
  fs.writeFileSync(path.join(projDir, "demo.ts"), "export const hello = 1;\n");
  await seed(root, profileDir, projDir);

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
  const port = ready.port;
  const runtime = {
    getPort: () => port,
    headers: () => ({ "x-chatcoder-desktop": token }),
    capabilities: { isolated: true, protocols: [], git: false, checkModels: true, textUploads: false, keyStorage: true },
  };
  ipcMain.handle("backend:getPort", () => port);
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
  const server5xx = [];
  const checks = {};
  const wins = [];
  const makeWin = (entry, w = 1280, h = 820) => {
    const bw = new BrowserWindow({
      width: w, height: h, show: false,
      webPreferences: {
        preload: path.resolve(__dirname, "../electron/preload.cjs"),
        sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
        additionalArguments: ["--chatcoder-isolated-profile"],
      },
    });
    wins.push(bw);
    bw.webContents.on("console-message", (e) => { if (e.level === "error") errors.push(`${entry}: ${String(e.message).slice(0, 180)}`); });
    return bw;
  };

  try {
    const assets = mountNative({ electron: require("electron"), runtime, frontend: frontendDir });
    const main = makeWin("index.html");
    assets.trust(main, "index.html");
    main.webContents.session.webRequest.onCompleted((d) => {
      if (d.url.includes("/api/") && [500, 502, 504].includes(d.statusCode)) server5xx.push(`${d.method} ${new URL(d.url).pathname} -> ${d.statusCode}`);
    });
    await main.loadURL(origin + "/index.html");
    const ui = (js) => main.webContents.executeJavaScript(js);
    await ui(`new Promise((r,j)=>{let n=0;const t=()=>{if(document.querySelector('[data-route=home] .native-composer textarea'))return r(1);if(++n>150)j(new Error('home timeout'));setTimeout(t,50);};t();})`);

    // 1. W03-CHAT-EXT: 打开会话后在输入法安全状态下触发 '@' 内联候选菜单、'/' 命令面板与 '@' 弹窗兜底
    await ui(`new Promise((r,j)=>{let n=0,e=false;const t=()=>{const s=[...document.querySelectorAll('.desk-open')].find(x=>(x.innerText||'').includes('L3走查会话'));if(s){s.click();return r(1);}if(!e){const p=[...document.querySelectorAll('.desk-folder .desk-open')].find(x=>(x.innerText||'').includes('L3Proj'));if(p){p.click();e=true;}}if(++n>150)j(new Error('chat timeout'));setTimeout(t,50);};t();})`);
    await delay(350);
    await ui(`(()=>{
      const ta=document.querySelector('.native-composer textarea');
      if(!ta)return false;
      ta.focus();
      const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;
      setter.call(ta,'@');
      ta.selectionStart=ta.selectionEnd=1;
      ta.dispatchEvent(new Event('input',{bubbles:true}));
      ta.dispatchEvent(new KeyboardEvent('keyup',{key:'@',bubbles:true}));
      return true;
    })()`);
    await delay(420);
    const atInlineOpen = await ui(`({
      textareaOk:!!document.querySelector('.native-composer textarea'),
      inlineMention:!!document.querySelector('.native-inline-mention'),
      inlineRoleListbox:!!document.querySelector('.native-inline-mention [role=listbox], .native-inline-mention .mention-pop, .native-inline-mention .cc-mention-list'),
      inlineText:(document.querySelector('.native-inline-mention')?.innerText||'').slice(0,120)
    })`);
    await ui(`(()=>{
      const ta=document.querySelector('.native-composer textarea');
      if(ta) ta.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
    })()`);
    await delay(150);
    const atModalInfo = await ui(`(async()=>{
      const btn=document.querySelector('.native-refer');
      if(!btn)return {btnOk:false};
      btn.click();
      await new Promise(r=>setTimeout(r,260));
      const open=!!document.querySelector('.native-ref-sheet');
      const note=(document.querySelector('.native-ref-note')?.innerText||'').slice(0,100);
      document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
      return {btnOk:true,open,note};
    })()`);
    await delay(150);
    checks.w03_chat_ext = { ...atInlineOpen, atModal: atModalInfo };
    // 清空草稿
    await ui(`(()=>{const ta=document.querySelector('.native-composer textarea');if(!ta)return;const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;setter.call(ta,'');ta.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await delay(120);

    // 2. W09-INSPECTOR: 通过顶栏 .wc-slot-panel .wc-btn 打开右栏工作台并逐一挂载全部 9 个页签 + 全屏 MiniChat
    const panelOpened = await ui(`(()=>{const b=document.querySelector('.wc-slot-panel .wc-btn');if(b){b.click();return b.getAttribute('aria-label')||'clicked';}return '';})()`);
    await delay(350);
    const hubInfo = await ui(`({
      rpShown:!!document.querySelector('.app-shell.rp-shown'),
      launchCards:[...document.querySelectorAll('.rp-launch .rp-card, .rp-launch button')].map(el=>(el.innerText||'').trim().split('\\n')[0]).filter(Boolean).slice(0,16)
    })`);
    const tabResults = [];
    // 通过 Naive UI 的 .n-dropdown-option-body 点击触发全部 9 个页签挂载（跳过「选择工具」hub 项）
    const tabLabels = await ui(`(async()=>{
      const add=document.querySelector('.rp-anchor button');
      if(!add)return [];
      add.click();
      await new Promise(r=>setTimeout(r,200));
      const opts=[...document.querySelectorAll('.n-dropdown-option-body')].map(o=>(o.innerText||'').trim()).filter(Boolean);
      document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
      await new Promise(r=>setTimeout(r,120));
      return opts;
    })()`);
    for (const label of tabLabels) {
      if (/^选择工具|^打开|^工作台|^恢复|^Open|^Restore/.test(label)) continue;
      const res = await ui(`(async(lbl)=>{
        const add=document.querySelector('.rp-anchor button');
        if(!add)return {label:lbl,ok:false,reason:'no add btn'};
        add.click();
        await new Promise(r=>setTimeout(r,180));
        const opt=[...document.querySelectorAll('.n-dropdown-option-body')].find(o=>(o.innerText||'').trim()===lbl);
        if(!opt)return {label:lbl,ok:false,reason:'opt missing'};
        opt.click();
        await new Promise(r=>setTimeout(r,450));
        const visiblePanel=[...document.querySelectorAll('.ni-frame')].find(p=>!p.hidden);
        const txt=(visiblePanel?.innerText||'').replace(/\\s+/g,' ').trim().slice(0,120);
        const hasCrash=/Cannot read|TypeError|undefined is not/.test(txt);
        return {
          label:lbl,
          aria:visiblePanel?.getAttribute('aria-label')||'',
          htmlLen:visiblePanel?.innerHTML.length||0,
          sampleText:txt.slice(0,60),
          hasCrash,
          ok:!!visiblePanel && (visiblePanel.innerHTML.length > 0) && !hasCrash
        };
      })(${JSON.stringify(label)})`);
      tabResults.push(res);
    }
    const allTabsOk = tabResults.length === 9 && tabResults.every(t => t.ok);
    const miniChat = await ui(`(async()=>{
      const fsBtn=document.querySelector('.wc-slot-fs .wc-btn');
      if(!fsBtn)return {btnOk:false};
      fsBtn.click();
      await new Promise(r=>setTimeout(r,300));
      const rpFull=!!document.querySelector('.app-shell.rp-full');
      const miniMounted=!!document.querySelector('.mc-shell,.mini-chat,[data-mini-chat],.rp-chat-dock');
      fsBtn.click();
      await new Promise(r=>setTimeout(r,150));
      return {btnOk:true,rpFull,miniMounted};
    })()`);
    checks.w09_inspector = { panelOpened, hubInfo, dropdownCount: tabLabels.length, tabsCount: tabResults.length, allTabsOk, tabsTested: tabResults, miniChat };

    // 3. W05-COLLAB: 通过顶栏模式切换菜单进入协作工作台
    const collabRes = await ui(`(async()=>{
      const sw=document.querySelector('.wb-mode-switch');
      if(!sw)return {switchOk:false};
      sw.click();
      await new Promise(r=>setTimeout(r,180));
      const opts=[...document.querySelectorAll('.mode-switch-menu [role="menuitemradio"]')];
      if(opts.length<2)return {switchOk:true,optsCount:opts.length};
      opts[1].click();
      await new Promise(r=>setTimeout(r,650));
      return {
        switchOk:true,
        route:document.querySelector('[data-native-shell]')?.getAttribute('data-route')||'',
        shellMounted:!!document.querySelector('.co-shell,.co-sb,[data-route=collaboration]'),
        sidebarMounted:!!document.querySelector('.co-sb'),
        bodyHasRoom:(document.body.innerText||'').includes('L3协作房间'),
        nodeCount:document.querySelectorAll('*').length
      };
    })()`);
    checks.w05_collab = collabRes;

    // 4. W06-MARKET: 切回常规模式并点击左侧导航拓展/市场入口
    const marketRes = await ui(`(async()=>{
      const sw=document.querySelector('.wb-mode-switch');
      if(sw){
        sw.click();
        await new Promise(r=>setTimeout(r,180));
        const opts=[...document.querySelectorAll('.mode-switch-menu [role="menuitemradio"]')];
        if(opts[0]) opts[0].click();
        await new Promise(r=>setTimeout(r,350));
      }
      const btn=document.querySelector('button[data-nav="skills"]');
      if(!btn)return {btnOk:false};
      btn.click();
      await new Promise(r=>setTimeout(r,550));
      return {
        btnOk:true,
        route:document.querySelector('[data-native-shell]')?.getAttribute('data-route')||'',
        nodeCount:document.querySelectorAll('*').length,
        hasCrash:/Cannot read|TypeError|undefined is not/.test(document.body.innerText||''),
        titleText:(document.querySelector('.titlebar')?.innerText||'').trim().slice(0,80),
        sampleHeading:(document.querySelector('main h1,main h2,.mk-title,.mkt-title')?.innerText||'').trim().slice(0,80)
      };
    })()`);
    checks.w06_market = marketRes;

    // 5. W08-WINDOWS: 验证独立入口 microapp.html 与 pet.html 在隔离窗口下无报错加载
    for (const entry of ["microapp.html", "pet.html"]) {
      const sub = makeWin(entry, 420, 420);
      assets.trust(sub, entry);
      await sub.loadURL(origin + "/" + entry);
      await delay(300);
      const info = await sub.webContents.executeJavaScript(`({
        url: location.href,
        rootHtmlLen: (document.querySelector('#app') || document.body).innerHTML.length,
        hasCrash: /Cannot read|TypeError|undefined is not/.test(document.body.innerText || ''),
      })`);
      checks["w08_" + entry.replace(".html", "")] = { ...info, ok: info.url.endsWith("/" + entry) && !info.hasCrash };
    }

    const report = { ok: errors.length === 0 && server5xx.length === 0, checks, consoleErrors: errors, server5xx };
    const json = JSON.stringify(report, null, 2);
    if (process.env.L3_OUT) fs.writeFileSync(process.env.L3_OUT, json + "\n", "utf8");
    console.log(json);
  } finally {
    for (const bw of wins) if (bw && !bw.isDestroyed()) bw.destroy();
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await new Promise((r) => child.once("exit", r)); }
    if (path.basename(root).startsWith("chatcoder-l3-")) {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); } catch {}
    }
    app.exit(0);
  }
}

app.whenReady().then(run).catch((err) => {
  if (process.env.L3_OUT) fs.writeFileSync(process.env.L3_OUT, JSON.stringify({ ok: false, error: err.stack || String(err) }), "utf8");
  console.error(err.stack || err);
  app.exit(1);
});
