// 由主进程在原初始化阶段安装；所有窗口与端口引用均在调用时解析。
const { app, ipcMain, dialog, shell, clipboard } = require("electron");
const path = require("path");
const fs = require("fs");

module.exports = function registerExternalApps(host) {
  const { log, logErr } = host;
  const ops=require("./native-operations.cjs");
  const guardSender = (event) => {
    if(!host.allowedSender)return ()=>true;
    const win=host.mainWindow;
    const same=win&&event.sender===win.webContents&&host.captureSender?.(event,"index.html");
    if(!same?.())throw new Error("未知请求来源");
    return ()=>host.mainWindow===win&&!win.isDestroyed()&&same();
  };
  async function openDefault(p,same){
    const {file,folder}=ops.existing(p);
    if(!folder&&!/\.(?:txt|md|json|csv|pdf|docx|xlsx|pptx|jpg|jpeg|png|webp|gif|bmp|log)$/i.test(file)){
      const pick=await dialog.showMessageBox(host.mainWindow,{type:"warning",buttons:["取消","用系统应用打开"],
        defaultId:0,cancelId:0,message:"此文件可能会启动外部程序，请确认来源可信。",detail:file});
      if(pick.response!==1)return {ok:false,canceled:true};
    }
    if(!same())return {ok:false,error:"操作窗口已失效"};
    const error=await shell.openPath(file);
    return error?{ok:false,error}:{ok:true};
  }
  ipcMain.handle("shell:openPath", async (event, p) => {
    const same=guardSender(event);
    try{return await openDefault(p,same);}catch(err){return {ok:false,error:err.message};}
  });
  ipcMain.handle("shell:showItemInFolder", async (event, p) => {
    guardSender(event);
    if (!p) return { ok: false, error: "路径为空" };
    try {
      const target = ops.normalizeLocal(p);
      if (fs.existsSync(target)) {
        shell.showItemInFolder(target);
        return { ok: true };
      }
      // 文件已被删除（变更卡片的「已删除」行）或路径失效时，showItemInFolder
      // 在 Windows 上静默无效，用户会以为「点了没反应」。回退打开最近存在的父目录。
      let dir = path.dirname(target);
      while (dir && !fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
      if (dir && fs.existsSync(dir)) {
        const reason=await shell.openPath(dir);
        if(reason)return {ok:false,error:reason};
        return { ok: true, fallback: "dir" };
      }
      return { ok: false, error: "路径不存在" };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  });
  // plan-align23-2 外部应用用确定的可执行文件接收路径参数，配置与启动失败分别回传。
  const EXTERNAL_APPS_FILE = path.join(app.getPath("userData"), "external-apps.json");

  function readExternalApps() {
    try {
      const raw = JSON.parse(fs.readFileSync(EXTERNAL_APPS_FILE, "utf8"));
      return raw && typeof raw === "object" ? raw : {};
    } catch { return {}; }
  }

  function writeExternalApps(data) {
    try { fs.writeFileSync(EXTERNAL_APPS_FILE, JSON.stringify(data, null, 2)); } catch (e) {
      logErr("[chatcoder] 写入 external-apps.json 失败:", e && e.message);
      throw e;
    }
  }

  const hostEnv = host.hostCliEnv || {};
  const externalProcEnv = () => {
    const patch = {};
    for (const k of ["USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA", "PATH"]) {
      if (hostEnv[k]) patch[k] = hostEnv[k];
    }
    return Object.keys(patch).length ? patch : undefined;
  };
  ipcMain.handle("app:copyText", (event, text) => {
    guardSender(event);
    try {
      clipboard.writeText(String(text ?? ""));
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e && e.message) || String(e) };
    }
  });

  const _APP_CANDIDATES = {
    idea: process.platform==="win32"?["idea64.exe","idea.exe"]:["idea"],
    vscode: process.platform==="win32"?["Code.exe","code.exe"]:["code"],
  };
  const _PATH_SHIMS = {
    idea: process.platform==="win32"?["idea64.exe","idea.exe","idea.bat","idea.cmd","idea"]:["idea"],
    vscode: process.platform==="win32"?["Code.exe","code.exe","code.cmd","code"]:["code"],
  };
  const _APP_DISPLAY = { idea: "IntelliJ IDEA", vscode: "VS Code" };

  function realExeFromShim(appName, hitPath) {
    if (process.platform !== "win32") return hitPath;
    if (/\.exe$/i.test(hitPath)) return hitPath;
    const dir = path.dirname(hitPath);
    const parent = path.dirname(dir);
    if (appName === "vscode") {
      // bin/code.cmd -> ../Code.exe（跳过 Qoder 等第三方 fork 的 code.cmd 时优先真实 VS Code 目录）
      for (const candidate of [path.join(parent, "Code.exe"), path.join(dir, "Code.exe")]) {
        try { if (fs.existsSync(candidate)) return candidate; } catch { /* ignore */ }
      }
    }
    if (appName === "idea") {
      for (const name of ["idea64.exe", "idea.exe"]) {
        const candidate = path.join(dir, name);
        try { if (fs.existsSync(candidate)) return candidate; } catch { /* ignore */ }
      }
    }
    return null;
  }

  /** 在真实宿主 PATH 与当前 PATH 中解析可执行文件（大小写不敏感 + shim 反推 .exe）。 */
  function whichInPath(appName) {
    const rawPath = [hostEnv.PATH, process.env.PATH].filter(Boolean).join(path.delimiter);
    const dirs = [...new Set(rawPath.split(path.delimiter).filter(Boolean))];
    const names = _PATH_SHIMS[appName] || [];
    const hits = [];
    for (const d of dirs) {
      for (const n of names) {
        const full = path.join(d, n);
        try {
          if (!fs.existsSync(full)) continue;
          const exe = realExeFromShim(appName, full);
          if (exe) hits.push(exe);
        } catch { /* ignore */ }
      }
    }
    if (!hits.length) return null;
    if (appName === "vscode") {
      const official = hits.find((p) => /microsoft\s+vs\s+code/i.test(p));
      if (official) return official;
    }
    if (appName === "idea") {
      const sorted = [...hits].sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      return sorted[0];
    }
    return hits[0];
  }

  /** 扫描常见安装目录（使用真实宿主 LOCALAPPDATA / ProgramFiles + 常见 D/C/E 盘工具目录）。 */
  function scanCommonInstallPaths(appName) {
    const found = [];
    const namesLower = (_APP_CANDIDATES[appName] || []).map((n) => n.toLowerCase());
    const roots = [];
    if (process.platform === "win32") {
      const local = hostEnv.LOCALAPPDATA || process.env.LOCALAPPDATA || "";
      const pf = hostEnv.ProgramFiles || process.env.ProgramFiles || "C:\\Program Files";
      const pf86 = hostEnv["ProgramFiles(x86)"] || process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
      roots.push(
        path.join(local, "JetBrains", "Toolbox", "apps"),
        path.join(local, "Programs"),
        path.join(pf, "JetBrains"),
        path.join(pf86, "JetBrains"),
        path.join(pf, "Microsoft VS Code"),
        "D:\\environment",
        "D:\\aiTools",
        "D:\\Programs",
        "D:\\javaEnvironment",
        "D:\\Tools",
        "C:\\environment",
        "C:\\javaEnvironment",
        "C:\\Programs",
        "E:\\environment",
        "E:\\Programs",
      );
    }
    for (const root of [...new Set(roots)]) {
      try {
        if (!root || !fs.existsSync(root)) continue;
        const hits = _searchLauncher(root, namesLower, 4);
        found.push(...hits);
      } catch { /* ignore */ }
    }
    if (appName === "vscode") {
      const official = found.find((p) => /microsoft\s+vs\s+code/i.test(p));
      if (official) return [official, ...found.filter((p) => p !== official)];
    }
    if (appName === "idea" && found.length > 1) {
      return [...found].sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    }
    return found;
  }

  /** 限深目录搜索：大小写不敏感匹配可执行文件。 */
  function _searchLauncher(dir, namesLower, depth) {
    const out = [];
    if (depth < 0) return out;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
    for (const ent of entries) {
      if (ent.name === "node_modules" || ent.name === ".git") continue;
      const full = path.join(dir, ent.name);
      if (ent.isFile() && namesLower.includes(ent.name.toLowerCase())) {
        out.push(full);
      } else if (ent.isDirectory()) {
        out.push(..._searchLauncher(full, namesLower, depth - 1));
      }
      if (out.length >= 6) break;
    }
    return out;
  }

  /** 查注册表 App Paths 与 Uninstall（HKCU + HKLM）。 */
  function lookupAppPaths(appName) {
    if (process.platform !== "win32") return null;
    const { execFileSync } = require("child_process");
    const names = [...new Set((_APP_CANDIDATES[appName] || []).filter((n) => n.endsWith(".exe")).map((n) => n.toLowerCase()))];
    for (const hive of ["HKCU", "HKLM"]) {
      for (const exe of names) {
        try {
          const out = execFileSync("reg", [
            "query",
            `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`,
            "/ve",
          ], { encoding: "utf8", timeout: 3000, windowsHide: true });
          const m = /REG_SZ\s+(.+)/.exec(out || "");
          const p = m ? m[1].trim().replace(/^"|"$/g, "") : "";
          if (p && fs.existsSync(p)) return p;
        } catch { /* 继续 */ }
      }
    }
    const keyword = appName === "vscode" ? "Microsoft Visual Studio Code" : "IntelliJ IDEA";
    for (const keyPath of [
      "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
      "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
      "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    ]) {
      try {
        const out = execFileSync("reg", ["query", keyPath, "/s", "/v", "DisplayIcon"], {
          encoding: "utf8", timeout: 4000, windowsHide: true,
        });
        for (const block of out.split(/\r?\n\r?\n/)) {
          if (!block.toLowerCase().includes(keyword.toLowerCase())) continue;
          const m = /DisplayIcon\s+REG_SZ\s+([^,\r\n]+)/i.exec(block);
          const exe = m ? m[1].trim().replace(/^"|"$/g, "") : "";
          if (exe && /\.exe$/i.test(exe) && fs.existsSync(exe)) return exe;
        }
      } catch { /* 继续 */ }
    }
    return null;
  }

  /** 解析某外部应用的启动器路径（命中且文件存在才缓存）。 */
  const _launcherCache = {};
  function resolveLauncher(appName) {
    if (_launcherCache[appName] && fs.existsSync(_launcherCache[appName])) return _launcherCache[appName];
    delete _launcherCache[appName];
    // ① 用户显式配置优先
    const cfg = readExternalApps();
    if (cfg[appName] && fs.existsSync(cfg[appName]) && (process.platform!=="win32"||/\.exe$/i.test(cfg[appName]))) {
      _launcherCache[appName] = cfg[appName];
      return cfg[appName];
    }
    // ② 真实宿主 PATH（含 .cmd/.bat 反推 .exe）
    const pathHit = whichInPath(appName);
    if (pathHit) { _launcherCache[appName] = pathHit; return pathHit; }
    // ③ 注册表（比扫盘更快更准）
    const reg = lookupAppPaths(appName);
    if (reg) { _launcherCache[appName] = reg; return reg; }
    // ④ 常见安装路径
    const scanned = scanCommonInstallPaths(appName);
    if (scanned.length > 0) {
      _launcherCache[appName] = scanned[0];
      return scanned[0];
    }
    return null;
  }

  ipcMain.handle("shell:openInApp", async (event,target,projectPath)=>{
    const current=guardSender(event);
    try{
      const {dir,file}=ops.existing(projectPath);
      if(target==="explorer")return await openDefault(file,current);
      if(target==="terminal"){
        const wtHost=hostEnv.LOCALAPPDATA&&path.join(hostEnv.LOCALAPPDATA,"Microsoft","WindowsApps","wt.exe");
        const runWt=(exe,args,cwd,vis,_spawn,extraEnv)=>ops.launch(exe,args,cwd,vis,undefined,{...externalProcEnv(),...extraEnv});
        if(process.platform==="win32"&&wtHost){
          // plan-fix24-7：WindowsApps\wt.exe 在 Node 中 existsSync 会因重解析点 EACCES 返回 false，直接尝试启动。
          const wtRes=await runWt(wtHost,["-d",path.normalize(dir)],path.normalize(dir),true);
          if(wtRes.ok||!current())return wtRes;
        }
        return await ops.terminal(dir,current,runWt);
      }
      if(!Object.hasOwn(_APP_CANDIDATES,target))return {ok:false,error:"未识别的应用"};
      const launcher=resolveLauncher(target);
      if(!launcher)return {ok:false,error:"未找到应用，请选择其可执行文件"};
      if(!current())return {ok:false,error:"窗口已失效"};
      const args=target==="vscode"?["-g",file]:[file];
      return await ops.launch(launcher,args,path.dirname(launcher),false,undefined,externalProcEnv());
    }catch(e){return {ok:false,error:e.message};}
  });

  // plan-308-1542 需求5：用户手动指定外部应用可执行文件（自动探测失败时的兜底）。
  ipcMain.handle("app:selectApp", async (event, appName, currentPath) => {
    const current=guardSender(event);
    if(!Object.hasOwn(_APP_CANDIDATES,appName))return {ok:false,error:"未识别的应用"};
    const display = _APP_DISPLAY[appName] || appName;
    const res = await dialog.showOpenDialog(host.mainWindow, {
      title: `选择 ${display} 可执行文件`,
      properties: ["openFile"],
      defaultPath: currentPath || undefined,
      filters: [{ name: "可执行文件", extensions: process.platform==="win32"?["exe"]:["*"] }],
    });
    if (!current() || res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
    const chosen = ops.existing(res.filePaths[0]).file;
    if(!fs.statSync(chosen).isFile()||process.platform==="win32"&&!/\.exe$/i.test(chosen))return {ok:false,error:"请选择应用程序可执行文件"};
    const cfg = readExternalApps();
    cfg[appName] = chosen;
    writeExternalApps(cfg);
    delete _launcherCache[appName];
    return { ok: true, path: chosen };
  });

  // 查询已解析/已配置的启动器（前端可展示"当前将用哪个"）。
  ipcMain.handle("app:getExternalApps", (event) => {
    guardSender(event);
    const cfg = readExternalApps();
    const out = {};
    for (const name of Object.keys(_APP_CANDIDATES)) {
      out[name] = { configured: cfg[name] || null, resolved: resolveLauncher(name) };
    }
    return out;
  });
  // v23: 打开外部 URL（ta3 登录授权跳转，走系统默认浏览器）
  ipcMain.handle("shell:openExternal", async (event, url) => {
    guardSender(event);
    try {
      const u=new URL(url);
      if(!["http:","https:"].includes(u.protocol)||u.username||u.password)throw Error("链接无效");
      await shell.openExternal(u.href);
      return {ok:true};
    }catch(e){return {ok:false,error:e.message};}
  });
};
