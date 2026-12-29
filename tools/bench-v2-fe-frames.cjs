"use strict";
// plan-20261219-native-master：L6-PERF-FE 真实 Electron 44 渲染帧率基准（2000 消息会话）。
// 通过 node_modules/electron/dist/electron.exe 运行（仅隔离合成数据库，零碰用户数据）。
// 测量：① 冷切 2000 消息会话耗时与实际 DOM 节点数 ② 连续滚动 rAF 帧时间 P50/P95/P99/>33ms
// ③ 窗口连续缩放（1280x820 -> 960x680 -> 1280x820）rAF 帧时间分布。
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

const frontendDir = path.resolve(__dirname, "../frontend/build/dist");
const exePath = process.env.CHATCODER_NATIVE_EXE
  || "C:\\Users\\yueyuqingtian\\AppData\\Local\\Temp\\chatcoder_rust_1216\\backend-resources-1219-rust-ws1\\dist\\chatcoder-native\\chatcoder-server-rs.exe";

protocol.registerSchemesAsPrivileged([scheme]);
app.commandLine.appendSwitch("enable-gpu-rasterization");
app.commandLine.appendSwitch("enable-zero-copy");

function pct(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return Number(s[Math.min(s.length - 1, Math.ceil((s.length * p) / 100) - 1)].toFixed(2));
}

function summarize(name, deltas) {
  const gt16 = deltas.filter((d) => d > 16.7).length;
  const gt33 = deltas.filter((d) => d > 33.4).length;
  return {
    phase: name,
    frames: deltas.length,
    p50_ms: pct(deltas, 50),
    p95_ms: pct(deltas, 95),
    p99_ms: pct(deltas, 99),
    max_ms: Number(Math.max(0, ...deltas).toFixed(2)),
    over_16ms_pct: Number(((gt16 * 100) / Math.max(1, deltas.length)).toFixed(1)),
    over_33ms_pct: Number(((gt33 * 100) / Math.max(1, deltas.length)).toFixed(1)),
  };
}

async function seedDatabase(root, profileDir, projDir) {
  const { DatabaseSync } = require("node:sqlite");
  const rawDb = path.join(root, "seed.sqlite3");
  const tables = fs.readFileSync(path.resolve(__dirname, "../server-rs/sql/tables.sql"), "utf8");
  const indexes = fs.readFileSync(path.resolve(__dirname, "../server-rs/sql/indexes.sql"), "utf8");
  const db = new DatabaseSync(rawDb);
  try {
    db.exec(tables);
    db.exec(indexes);
    db.exec(`INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(1,'PerfDemo','${projDir.replaceAll("\\", "\\\\")}',0,0,0,0);`);
    const insS = db.prepare(`INSERT INTO sessions(id,project_id,title,title_source,message_revision,status,pinned,permission_mode,approval_mode,plan_confirmed,last_prompt_tokens,goal_status,goal_turns_used) VALUES(?,1,?,'auto',0,'active',0,'full','ask',1,0,'none',0)`);
    const insM = db.prepare(`INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted,created_at) VALUES(?,?,'text',?,96,0,?)`);
    db.exec("BEGIN IMMEDIATE;");
    for (let s = 1; s <= 4; s++) insS.run(s, `并发性能会话 #${s}`);
    for (let i = 1; i <= 2000; i++) {
      const text = i % 3 === 0
        ? `第 ${i} 条消息：验证 120Hz 虚拟滚动与 Markdown 代码块渲染性能。\n\n\`\`\`ts\nexport function item${i}(x: number) { return x * 2; }\n\`\`\`\n`
        : `第 ${i} 条合成消息正文：保持流畅帧率与低 DOM 节点数，避免回流抖动。`;
      insM.run(1, i % 2 === 0 ? "assistant" : "user", JSON.stringify({ text }), new Date(1760000000000 + i * 1000).toISOString());
    }
    db.exec("COMMIT;");
  } finally {
    db.close();
  }
  const up = spawnSync(exePath, ["--upgrade-to-profile"], {
    cwd: root,
    windowsHide: true,
    encoding: "utf8",
    env: { ...process.env, CHATCODER_SQLITE: rawDb, CHATCODER_UPGRADE_PROFILE_DIR: profileDir },
  });
  assert.equal(up.status, 0, "seed upgrade failed: " + up.stderr);
}

async function run() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "chatcoder-feperf-")));
  const profileDir = path.join(root, "profile");
  const projDir = path.join(root, "proj");
  fs.mkdirSync(profileDir);
  fs.mkdirSync(projDir);
  await seedDatabase(root, profileDir, projDir);

  const token = randomBytes(32).toString("hex");
  const child = spawn(exePath, ["--writable"], {
    cwd: root,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      TEMP: root,
      TMP: root,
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
    let buf = "";
    const t = setTimeout(() => reject(new Error("backend ready timeout")), 15000);
    child.stdout.on("data", (c) => {
      buf += c.toString();
      if (buf.includes("\n")) { clearTimeout(t); resolve(JSON.parse(buf.split("\n")[0])); }
    });
    child.once("exit", (code) => { clearTimeout(t); reject(new Error("backend exited " + code)); });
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

  let win = null;
  try {
    const assets = mountNative({ electron: require("electron"), runtime, frontend: fs.realpathSync.native(frontendDir) });
    win = new BrowserWindow({
      width: 1280,
      height: 820,
      show: true,
      skipTaskbar: true,
      webPreferences: {
        preload: path.resolve(__dirname, "../electron/preload.cjs"),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        additionalArguments: ["--chatcoder-isolated-profile"],
      },
    });
    assets.trust(win, "index.html");
    let consoleErrors = 0;
    win.webContents.on("console-message", (e) => {
      if (e.level === "error") { consoleErrors++; console.error("CONSOLE:", e.message); }
    });
    win.webContents.session.webRequest.onCompleted((d) => {
      if (d.url.includes("/api/") && d.statusCode >= 400) console.error("HTTP", d.statusCode, d.url);
    });
    await win.loadURL(origin + "/index.html");

    const ui = (js) => win.webContents.executeJavaScript(js);
    // 等待侧栏会话列表出现并点击 2000 消息会话 #1
    const tSwitch0 = performance.now();
    await ui(`new Promise((resolve, reject) => {
      let tries = 0, expanded = false;
      const tick = () => {
        const sess = [...document.querySelectorAll('.desk-open')].find(x => (x.innerText || '').includes('并发性能会话 #1'));
        if (sess) { sess.click(); return resolve(true); }
        if (!expanded) {
          const proj = [...document.querySelectorAll('.desk-folder .desk-open, .sb-project-toggle')].find(x => (x.innerText || '').includes('PerfDemo'));
          if (proj) { proj.click(); expanded = true; }
        }
        if (++tries > 150) return reject(new Error('session #1 not found; body=' + (document.body.innerText || '').slice(0, 200)));
        setTimeout(tick, 50);
      };
      tick();
    })`);
    await ui(`new Promise((resolve, reject) => {
      let tries = 0;
      const tick = () => {
        if (document.querySelector('.transcript, .native-transcript, [data-route="chat"] .desk-scroll, .msg-list')) return resolve(true);
        if (++tries > 150) return reject(new Error('chat transcript not mounted'));
        setTimeout(tick, 50);
      };
      tick();
    })`);
    await new Promise((r) => setTimeout(r, 600));
    const switchMs = Number((performance.now() - tSwitch0).toFixed(1));

    const domStats = await ui(`({
      totalNodes: document.querySelectorAll('*').length,
      chatNodes: (document.querySelector('[data-route="chat"]') || document.body).querySelectorAll('*').length,
      articleCount: document.querySelectorAll('[data-message-id], .msg-row, .msg-item, .tr-row, .tr-item').length,
    })`);

    // 1. 连续滚动 rAF 采样
    const scrollDeltas = await ui(`new Promise(resolve => {
      const scroller = [...document.querySelectorAll('*')].find(el => {
        const s = getComputedStyle(el);
        return (s.overflowY === 'auto' || s.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 200 && el.clientWidth > 400;
      }) || document.scrollingElement;
      const deltas = [];
      let last = performance.now(), step = 0;
      const maxSteps = 50;
      function frame(now) {
        deltas.push(now - last);
        last = now;
        step++;
        if (scroller) {
          const frac = step / maxSteps;
          scroller.scrollTop = Math.floor((scroller.scrollHeight - scroller.clientHeight) * frac);
        }
        if (step >= maxSteps) return resolve(deltas.slice(2));
        requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    })`);

    // 2. 连续窗口缩放 rAF 采样
    const resizeProm = ui(`new Promise(resolve => {
      const deltas = [];
      let last = performance.now(), count = 0;
      function frame(now) {
        deltas.push(now - last);
        last = now;
        if (++count >= 45) return resolve(deltas.slice(2));
        requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    })`);
    const sizes = [[1120, 760], [980, 680], [900, 640], [1080, 740], [1280, 820]];
    for (const [w, h] of sizes) {
      win.setSize(w, h);
      await new Promise((r) => setTimeout(r, 90));
    }
    const resizeDeltas = await resizeProm;

    const report = {
      ok: true,
      note: "visible BrowserWindow real VSync rAF sample (2000 messages in session #1)",
      switchTo2000MsgSessionMs: switchMs,
      domStats,
      scroll: summarize("scroll_2000_msgs", scrollDeltas),
      resize: summarize("resize_sweep", resizeDeltas),
      consoleErrors,
    };
    const json = JSON.stringify(report, null, 2);
    if (process.env.FEPERF_OUT) fs.writeFileSync(process.env.FEPERF_OUT, json + "\n", "utf8");
    console.log(json);
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await new Promise((r) => child.once("exit", r));
    }
    if (path.basename(root).startsWith("chatcoder-feperf-")) {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); } catch {}
    }
    app.exit(0);
  }
}

app.whenReady().then(run).catch((err) => {
  console.error(err.stack || err);
  app.exit(1);
});
