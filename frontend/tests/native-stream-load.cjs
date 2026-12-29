"use strict";
// plan-ui02-1 基于 bench-v2-4streams，滚动和拖栏时同步检查实际在途流数与面板宽度。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { performance } = require("node:perf_hooks");
const { app, BrowserWindow, ipcMain, protocol } = require("electron");
const { scheme, mountNative } = require("../../electron/native-assets.cjs");
const { origin } = require("../../electron/native-runtime.cjs");

const frontendDir = fs.realpathSync.native(path.resolve(__dirname, "../../frontend/build/dist"));
const exePath = process.env.CHATCODER_NATIVE_EXE;
assert(exePath && fs.existsSync(exePath),"请指定隔离 Rust 可执行文件");
app.setPath("userData",fs.mkdtempSync(path.join(os.tmpdir(),"ui03-load-")));
const sessions=Array.from({length:16},(_,i)=>i+1);

protocol.registerSchemesAsPrivileged([scheme]);
app.commandLine.appendSwitch("enable-gpu-rasterization");
app.commandLine.appendSwitch("enable-zero-copy");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");

function pct(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return Number(s[Math.min(s.length - 1, Math.ceil((s.length * p) / 100) - 1)].toFixed(2));
}
function summarize(phase, deltas) {
  const gt16 = deltas.filter((d) => d > 16.7).length;
  const gt33 = deltas.filter((d) => d > 33.4).length;
  return {
    phase,
    frames: deltas.length,
    p50_ms: pct(deltas, 50),
    p95_ms: pct(deltas, 95),
    p99_ms: pct(deltas, 99),
    max_ms: Number(Math.max(0, ...deltas).toFixed(2)),
    over_16ms_pct: Number(((gt16 * 100) / Math.max(1, deltas.length)).toFixed(1)),
    over_33ms_pct: Number(((gt33 * 100) / Math.max(1, deltas.length)).toFixed(1)),
  };
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function reqJson(port, token, method, route, body = null) {
  return new Promise((resolve, reject) => {
    const data = body === null ? null : Buffer.from(JSON.stringify(body));
    const h = { Origin: origin, "x-chatcoder-desktop": token };
    if (data) { h["content-type"] = "application/json"; h["content-length"] = data.length; }
    const req = http.request({ host: "127.0.0.1", port, path: route, method, headers: h, agent: false }, (res) => {
      const parts = [];
      res.on("data", (c) => parts.push(c));
      res.on("error", reject);
      res.on("end", () => {
        const raw = Buffer.concat(parts).toString("utf8");
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, json, raw });
      });
    });
    req.setTimeout(15000, () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(data);
  });
}

async function seedDatabase(root, profileDir, projDir, mockBaseUrl) {
  const { DatabaseSync } = require("node:sqlite");
  const rawDb = path.join(root, "seed.sqlite3");
  const tables = fs.readFileSync(path.resolve(__dirname, "../../server-rs/sql/tables.sql"), "utf8");
  const indexes = fs.readFileSync(path.resolve(__dirname, "../../server-rs/sql/indexes.sql"), "utf8");
  const db = new DatabaseSync(rawDb);
  try {
    db.exec(tables);
    db.exec(indexes);
    db.exec(`INSERT INTO models(id,tenant_id,name,base_url,intelligence_level,source_type,is_active,is_multimodal,api_format,context_window) VALUES(1,1,'stream-mock','${mockBaseUrl}',2,'byok',1,0,'openai',32000);`);
    db.exec(`INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) VALUES(1,'Perf4S','${projDir.replaceAll("\\", "\\\\")}',0,0,0,0);`);
    const insS = db.prepare(`INSERT INTO sessions(id,project_id,title,title_source,message_revision,model_id,status,pinned,permission_mode,approval_mode,plan_confirmed,last_prompt_tokens,goal_status,goal_turns_used) VALUES(?,1,?,'auto',0,1,'active',0,'full','ask',1,0,'none',0)`);
    const insM = db.prepare(`INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted,created_at) VALUES(?,?,'text',?,96,0,?)`);
    db.exec("BEGIN IMMEDIATE;");
    for (let s = 1; s <= sessions.length; s++) insS.run(s, `并发流式会话 #${s}`);
    db.exec("UPDATE sessions SET pinned=1 WHERE id=1");
    for (let i = 1; i <= 2000; i++) {
      const text = i % 4 === 0
        ? `第 ${i} 条消息：\n\n\`\`\`ts\nexport const v${i} = ${i};\n\`\`\`\n`
        : `第 ${i} 条历史消息正文，模拟 2000+ 条会话与 16 路并发流式输出重负载。`;
      insM.run(1, i % 2 === 0 ? "agent" : "user", JSON.stringify({ text }), new Date(1760000000000 + i * 1000).toISOString());
    }
    db.exec("COMMIT;");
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
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "chatcoder-4streams-")));
  const profileDir = path.join(root, "profile");
  const projDir = path.join(root, "proj");
  fs.mkdirSync(profileDir);
  fs.mkdirSync(projDir);

  let activeStreams = 0, peakStreams = 0, totalChunksSent = 0;
  const mockModel = http.createServer(async (req, res) => {
    try {
      for await (const _ of req) {}
      activeStreams++;
      peakStreams = Math.max(peakStreams, activeStreams);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      for (let i = 1; i <= 480; i++) {
        const chunk = { choices: [{ delta: { content: `流式片段-${i} ` } }] };
        res.write("data: " + JSON.stringify(chunk) + "\r\n\r\n");
        totalChunksSent++;
        await delay(12);
      }
      res.end('data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\ndata: [DONE]\n\n');
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    } finally {
      activeStreams = Math.max(0, activeStreams - 1);
    }
  });
  await new Promise((r) => mockModel.listen(0, "127.0.0.1", r));
  const mockBaseUrl = `http://127.0.0.1:${mockModel.address().port}/v1`;
  await seedDatabase(root, profileDir, projDir, mockBaseUrl);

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
      CHATCODER_LOCAL_CHAT_URL: mockBaseUrl + "/chat/completions",
      SERVER_PORT: "0",
    },
  });
  const ready = await new Promise((resolve, reject) => {
    let buf = "", errBuf = "";
    child.stderr.on("data", (c) => { errBuf += c.toString(); });
    const t = setTimeout(() => reject(new Error("backend ready timeout: " + errBuf)), 15000);
    child.stdout.on("data", (c) => { buf += c.toString(); if (buf.includes("\n")) { clearTimeout(t); resolve(JSON.parse(buf.split("\n")[0])); } });
    child.once("exit", (code) => { clearTimeout(t); reject(new Error("backend exit " + code + ": " + errBuf)); });
  });
  const port = ready.port;

  const runtime = {
    getPort: () => port,
    headers: () => ({ "x-chatcoder-desktop": token }),
    capabilities: { isolated: true, protocols: ["openai"], git: false, checkModels: true, textUploads: false, keyStorage: true },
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

  let win = null;
  try {
    const assets = mountNative({ electron: require("electron"), runtime, frontend: frontendDir });
    win = new BrowserWindow({
      width: 1280, height: 820, show: false, skipTaskbar: true,
      webPreferences: {
        preload: path.resolve(__dirname, "../../electron/preload.cjs"),
        sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
        additionalArguments: ["--chatcoder-isolated-profile"],
      },
    });
    // plan-ui02-1 完全隐藏的窗口会停止送帧，透明、穿透且不激活以免截获用户操作。
    win.setOpacity(0);
    win.setIgnoreMouseEvents(true);
    win.showInactive();
    assets.trust(win, "index.html");
    let consoleErrors = 0;
    win.webContents.on("console-message", (e) => { if (e.level === "error") { consoleErrors++; console.error(e.message); } });
    console.log("await win.loadURL",activeStreams);
    await win.loadURL(origin + "/index.html");
    const ui = async(js) => {
      let timer;
      try{return await Promise.race([win.webContents.executeJavaScript(js),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(new Error("页面未响应 "+js.slice(0,70))),20000);
      })]);}finally{clearTimeout(timer);}
    };

    // 展开项目并打开 2000 消息会话 #1
    await ui(`new Promise((resolve, reject) => {
      let tries = 0, expanded = false;
      const tick = () => {
        const s = [...document.querySelectorAll('button,span,div')].reverse().find(x => /^并发流式会话 #1(?!\\d)/.test(x.innerText || ''));
        if (s) { s.click(); return resolve(true); }
        if (!expanded) {
          const p = [...document.querySelectorAll('.desk-folder .desk-open')].find(x => (x.innerText || '').includes('Perf4S'));
          if (p) { p.click(); expanded = true; }
        }
        if (++tries > 150) return reject(new Error('session #1 not found '+document.body.innerText.slice(0,280)));
        setTimeout(tick, 50);
      };
      tick();
    })`);
    console.log("await delay(850)",activeStreams);
    await delay(850);
    assert(await ui("document.querySelector('.ntr')?.innerText.includes('历史消息')"),"未打开历史消息");

    // **同时启动 16 路并发真实 SSE 流式回合（会话 1–16）！**
    const tTurns0 = performance.now();
    console.log("const turns =",activeStreams);
    const turns = await Promise.all(sessions.map((sid) =>
      reqJson(port, token, "POST", "/api/turns", { session_id: sid, content: `并发流式压测 #${sid}` })
    ));
    for (const t of turns) assert.equal(t.status, 200, "start turn failed: " + t.raw);

    // 在 16 路流式输出并发进行的同时采集真实滚动 + 缩放 rAF！
    await delay(150);
    console.log("const scrollDeltas =",activeStreams);
    const scrollDeltas = await ui(`new Promise(resolve => {
      const scroller = [...document.querySelectorAll('*')].find(el => {
        const s = getComputedStyle(el);
        return (s.overflowY === 'auto' || s.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 200 && el.clientWidth > 400;
      }) || document.scrollingElement;
      const deltas = [];
      let last = performance.now(), step = 0;
      function frame(now) {
        deltas.push(now - last); last = now; step++;
        if (scroller) scroller.scrollTop = Math.floor((scroller.scrollHeight - scroller.clientHeight) * (step / 50));
        if (step >= 50) return resolve(deltas.slice(2));
        requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    })`);

    const drag = async (side) => ui(`new Promise((resolve,reject)=>{
      const grip=document.querySelector(".resize-handle-"+${JSON.stringify(side)});
      if(!grip)return reject(new Error("缺少拖动手柄"));
      const start=grip.getBoundingClientRect().x+2;
      const initial=Number(grip.ariaValueNow);
      const deltas=[];let last,step=0;
      grip.dispatchEvent(new PointerEvent("pointerdown",{clientX:start,clientY:330,isPrimary:true,pointerId:3,bubbles:true}));
      function frame(now){
        if(last)deltas.push(now-last);
        last=now;
        document.dispatchEvent(new PointerEvent("pointermove",{clientX:start+step*1.5,clientY:330,pointerId:3,bubbles:true}));
        if(++step<42)return requestAnimationFrame(frame);
        document.dispatchEvent(new PointerEvent("pointerup",{pointerId:3,bubbles:true}));
        setTimeout(()=>resolve({initial,final:Number(grip.ariaValueNow),deltas:deltas.slice(1)}),100);
      }
      requestAnimationFrame(frame);
    })`);
    console.log("const left=",activeStreams);
    const left=await drag("left");
    await ui("document.querySelector('.wc-slot-panel button')?.click()");
    await delay(550);
    console.log("const right=",activeStreams);
    const right=await drag("right");
    const activeDuringDrag=activeStreams;
    console.log("const resizeProm =",activeStreams);
    const resizeProm = ui(`new Promise(resolve => {
      const deltas = [];
      let last = performance.now(), c = 0;
      function frame(now) { deltas.push(now - last); last = now; if (++c >= 45) return resolve(deltas.slice(2)); requestAnimationFrame(frame); }
      requestAnimationFrame(frame);
    })`);
    for (const [w, h] of [[1120, 760], [980, 680], [920, 640], [1080, 740], [1280, 820]]) {
      win.setSize(w, h);
      await delay(80);
    }
    const resizeDeltas = await resizeProm;

    const domStats = await ui(`({
      totalNodes: document.querySelectorAll('*').length,
      articleCount: document.querySelectorAll('[data-message-id], .msg-row, .msg-item, .tr-row, .tr-item').length,
    })`);

    // 等待全部 16 路并发流式回合完成并核对终态
    console.log("const completed =",activeStreams);
    const completed = [];
    for (let i = 0; i < sessions.length; i++) {
      const sid = i + 1;
      const tid = turns[i].json.id;
      let done = null;
      for (let k = 0; k < 100; k++) {
        const list = (await reqJson(port, token, "GET", `/api/turns/sessions/${sid}`)).json;
        const found = Array.isArray(list) && list.find((x) => x.id === tid && ["completed", "failed"].includes(x.status));
        if (found) { done = found; break; }
        await delay(100);
      }
      assert(done && done.status === "completed", `session ${sid} turn did not complete: ${JSON.stringify(done)}`);
      completed.push({ session_id: sid, turn_id: tid, status: done.status });
    }
    const diag = (await reqJson(port, token, "GET", "/api/diagnostics/performance")).json;
    const report = {
      ok: peakStreams===sessions.length && activeDuringDrag===sessions.length && !consoleErrors &&
        left.initial!==left.final && right.initial!==right.final,
      activeDuringDrag,
      drag:[left,right].map(({initial,final,deltas},i)=>({initial,final,...summarize(i?"right":"left",deltas)})),
      elapsed_ms: Math.round(performance.now() - tTurns0),
      streams: { concurrent: sessions.length, peak_active_sse: peakStreams, total_chunks_sent: totalChunksSent, completed },
      domStats,
      scroll_under_16_streams: summarize("scroll_2000_msgs_plus_16_streams", scrollDeltas),
      resize_under_16_streams: summarize("resize_sweep_plus_16_streams", resizeDeltas),
      health_pressure: diag.health_controller.global_pressure ?? diag.health_controller.under_pressure ?? false,
      ws_connections: diag.websocket.connections,
      consoleErrors,
    };
    const json = JSON.stringify(report, null, 2);
    if (process.env.FEPERF_OUT) fs.writeFileSync(process.env.FEPERF_OUT, json + "\n", "utf8");
    console.log(json);
    if(!report.ok) process.exitCode=1;
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await new Promise((r) => child.once("exit", r)); }
    mockModel.close();
    if (path.basename(root).startsWith("chatcoder-4streams-")) {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); } catch {}
    }

  }
}

app.whenReady().then(run).then(()=>app.exit(process.exitCode??0)).catch((err) => {
  if (process.env.FEPERF_OUT) fs.writeFileSync(process.env.FEPERF_OUT, JSON.stringify({ ok: false, error: err.stack || String(err) }), "utf8");
  console.error(err.stack || err);
  app.exit(1);
});
