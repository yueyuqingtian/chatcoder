"use strict";
// plan-20261219-native-master：L6-MIG-001/002 安全宿主侧 Copy-on-Upgrade 菜单向导。
// 原则：仅通过原生菜单触发系统文件选择框（渲染层无权传路径或执行 CLI），
// 严格调用附带且通过 SHA-256 校验的 chatcoder-server-rs.exe --upgrade-to-profile；
// 源库严格只读，完成后弹窗展示真实回执计数、需重填/重登密钥提示与回退指引。
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

function runUpgradeChild(exe, sourceDb, targetDir, options = false) {
  const supplement = typeof options === "boolean" ? options : options?.supplement === true;
  const resealKeys = typeof options === "object" && options?.resealKeys === true;
  const args = supplement
    ? ["--supplement-accounts"]
    : resealKeys
      ? ["--upgrade-to-profile", "--reseal-keys"]
      : ["--upgrade-to-profile"];
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        SystemRoot: process.env.SystemRoot,
        WINDIR: process.env.WINDIR,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        CHATCODER_SQLITE: sourceDb,
        CHATCODER_UPGRADE_PROFILE_DIR: targetDir,
      },
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let killWatchdog;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch {}
      // 不在子进程尚未确认退出时清理暂存目录；原库仍只读。
      killWatchdog = setTimeout(() => {
        const err = new Error("拷贝升级超时，未确认迁移进程已退出。请待其退出后重试。");
        err.preserveStage = true;
        reject(err);
      }, 30000);
    }, supplement?120000:900000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (stdout.length < 256 * 1024) stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 32 * 1024) stderr += chunk;
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      clearTimeout(killWatchdog);
      // kill 失败也可能触发 error，此时绝不回收仍可能由子进程使用的暂存。
      if(timedOut)err.preserveStage=true;
      reject(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      clearTimeout(killWatchdog);
      if (timedOut) {
        reject(new Error("拷贝升级超时，迁移进程已退出，原老版数据库未被修改。"));
        return;
      }
      if (code !== 0) {
        let reason = stderr.trim();
        try { reason = JSON.parse(reason).error || reason; } catch {}
        reject(new Error(`升级未完成（${reason || "exit " + code}）。原老版数据库未被修改。`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error("无法解析升级回执，原老版数据库未被修改。"));
      }
    });
  });
}

function registerUpgradeMenuItem({ dialog, Menu, MenuItem, getMainWindow, exePath,currentProfile,revision }) {
  let working=false;
  function verified(){
    if(!revision||!fs.existsSync(exePath))return false;
    return require("node:crypto").createHash("sha256").update(fs.readFileSync(exePath)).digest("hex")===revision;
  }
  async function supplement(focused){
    const win=getMainWindow();
    if(working||!currentProfile||!win||win!==focused||win.isDestroyed())return;
    working=true;
    try{
      const pick=await dialog.showOpenDialog(win,{
        title:"选择可信的旧版数据库或完整备份",properties:["openFile"],
        filters:[{name:"SQLite 数据库",extensions:["db","sqlite3","sqlite","db3"]}]
      });
      if(pick.canceled||!pick.filePaths[0])return;
      const source=pick.filePaths[0];
      const choice=await dialog.showMessageBox(win,{
        type:"question",title:"补迁供应商账号",message:"仅为当前资料库补齐 Ta+3 和 WorkBuddy 账号",
        detail:[source,"","请先关闭旧版。仅选择自己的可信数据库，旧版和新版同时续期可能使彼此的登录失效。",
          "仅匹配编号、名称和地址相同的供应商，保留新版已有账号和会话。原库只读，授权在当前 Windows 用户下加密保存。",
          "重启后将为缺少授权的 Ta+3 模型请求官方目录。"].join("\n"),
        buttons:["取消","确认补迁"],defaultId:0,cancelId:0
      });
      if(choice.response!==1||getMainWindow()!==win||win.isDestroyed())return;
      if(!verified())throw Error("后端文件与当前安装包不一致，已停止补迁。");
      const result=await runUpgradeChild(exePath,source,currentProfile,true);
      if(![result.ta3,result.workbuddy,result.skipped].every(n=>Number.isSafeInteger(n)&&n>=0))throw Error("补迁结果无法核对，请重新核对账号。");
      await dialog.showMessageBox(win,{type:"info",title:"账号补迁结果",
        message:`新增 Ta+3 账号 ${result.ta3} 个，WorkBuddy 账号 ${result.workbuddy} 个，跳过 ${result.skipped} 项`,
        detail:result.ta3+result.workbuddy?"请正常重启应用以重新载入账号和模型。":"没有可补迁的匹配授权。已有账号、已退出账号和不匹配的供应商会跳过。"});
    }catch(err){
      if(!win.isDestroyed())await dialog.showMessageBox(win,{type:"error",title:"账号补迁未完成",message:String(err?.message||"请检查所选数据库。")});
    }finally{working=false;}
  }
  async function runInteractive(focused) {
    if (working) return;
    working = true;
    try { await exportInteractive(focused); }
    finally { working = false; }
  }
  async function exportInteractive(focused) {
    const win = getMainWindow();
    if (!win || win !== focused || win.isDestroyed()) return;
    if (!verified()) {
      await dialog.showMessageBox(win, {
        type: "error",
        title: "迁移旧版数据",
        message: "未找到附带的原生后端服务，已取消操作。",
      });
      return;
    }
    const pickSrc = await dialog.showOpenDialog(win, {
      title: "选择老版 ChatCoder 数据库文件（只读读取，不会修改原文件）",
      properties: ["openFile"],
      filters: [{ name: "SQLite 数据库", extensions: ["sqlite3", "db", "sqlite", "db3"] }],
    });
    if (pickSrc.canceled || !pickSrc.filePaths[0]) return;
    const sourceDb = pickSrc.filePaths[0];

    const pickDst = await dialog.showOpenDialog(win, {
      title: "选择用于存放新版隔离资料库的空白文件夹",
      properties: ["openDirectory", "createDirectory"],
    });
    if (pickDst.canceled || !pickDst.filePaths[0]) return;
    const targetDir = pickDst.filePaths[0];

    if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length > 0) {
      await dialog.showMessageBox(win, {
        type: "warning",
        title: "目标目录非空",
        message: "新版隔离升级要求目标文件夹完全为空，不会覆盖已有数据。",
      });
      return;
    }

    const confirm = await dialog.showMessageBox(win, {
      type: "question",
      buttons: ["取消", "开始只读拷贝升级"],
      defaultId: 1,
      cancelId: 0,
      title: "确认只读拷贝升级",
      message: "将以只读方式复制老版数据并生成独立的新版资料库：",
      detail: [
        `源库（保持只读不动）：${sourceDb}`,
        `新隔离目录：${targetDir}`,
        "",
        "请关闭旧版并选择自己的可信来源。将转换可恢复的 Ta+3、WorkBuddy 授权并在本机加密保存，普通明文 Key 需重填。",
        "此操作只导出独立副本，不切换当前运行中的资料库。已有新版历史时，请用「仅补迁供应商账号」。",
        "如曾因旧版升级失败而启动空白新版，请先退出软件，保留并备份所有现有新版资料目录，确认后另行恢复；不会自动替换任何已有资料。",
      ].join("\n"),
    });
    if (confirm.response !== 1) return;

    try {
      const receipt = await runUpgradeChild(exePath, sourceDb, targetDir);
      await dialog.showMessageBox(win, {
        type: "info",
        title: "独立副本导出已完成",
        message: `已生成独立副本，当前资料库未切换（源库 SHA-256 前后一致：${receipt.source_untouched ? "是" : "否"}）`,
        detail: [
          `已复制会话：${receipt.sessions_copied} 条｜消息：${receipt.messages_copied} 条`,
          `新增表：${receipt.added_tables.length} 个｜列：${receipt.added_columns.length} 个｜索引：${receipt.added_indexes.length} 个`,
          `已剥离明文供应商 Key：${receipt.legacy_plaintext_provider_keys_cleared} 项`,
          `需重新登录/重填凭据：${receipt.credentials_requiring_reentry} 项`,
          `检测到带引号模型名：${receipt.quoted_model_names_detected} 个（未自动改写）`,
          `模式 ${receipt.settings_import?.permission_profiles||0} 个、技能仓库登记 ${receipt.settings_import?.skill_repos||0} 个；安全排除设置 ${receipt.settings_import?.excluded||0} 项、限制模式 ${receipt.settings_import?.restricted||0} 项`,
          "技能仓库仅保留安全登记，旧缓存不迁入、不自动联网。",
          `回执文件：${path.join(targetDir, "upgrade-receipt.json")}`,
          "",
          `已迁入 Ta+3 账号 ${receipt.accounts.ta3} 个，WorkBuddy 账号 ${receipt.accounts.workbuddy} 个，跳过 ${receipt.accounts.skipped} 项`,
          receipt.rollback_guide,
        ].join("\n"),
      });
    } catch (err) {
      await dialog.showMessageBox(win, {
        type: "error",
        title: "拷贝升级未完成",
        message: String(err?.message || "操作失败"),
      });
    }
  }

  try {
    const menu = Menu.getApplicationMenu() ?? new Menu();
    menu.append(new MenuItem({
      label: "数据迁移",
      submenu: [
        ...(currentProfile?[{label:"仅补迁供应商账号…",click:(_item,focused)=>void supplement(focused)}]:[]),
        { label: "从老版只读导出独立副本（不切换当前资料）…", click: (_item, focused) => void runInteractive(focused) },
      ],
    }));
    Menu.setApplicationMenu(menu);
  } catch {
    // 菜单挂载失败不影响主工作台正常启动
  }
}

function assertFirstUpgradeTarget(rustProfile,collabProfile) {
  for(const dir of [collabProfile,rustProfile]){
    let st;
    try{st=fs.lstatSync(dir);}
    catch(err){if(err?.code==="ENOENT")continue;throw err;}
    if(dir===collabProfile||!st.isDirectory()||st.isSymbolicLink()||
        fs.realpathSync.native(dir).toLowerCase()!==dir.toLowerCase()||
        fs.readdirSync(dir).length!==0){
      throw new Error("新版资料目录已存在或不安全，未写入附件或覆盖资料；请先保留备份并核对，禁止自动替换");
    }
  }
}

// plan-r0108-1：正式发布版首次启动时自动探测老版 %LOCALAPPDATA%\chatcoder\chatcoder.db，
// 走只读 Copy-on-Upgrade + DPAPI 重封 + 资源校验拷贝 + 原子激活，原旧库保持只读完全不动。
async function autoUpgradeLegacyProfile({ exePath, revision, backendHome, userData, hostCliEnv, updateSplash, log, logErr, run = runUpgradeChild }) {
  const rustProfile = path.join(backendHome, "rust-profile");
  const collabProfile = path.join(backendHome, "rust-profile-collab-v2");
  if (
    fs.existsSync(path.join(rustProfile, "chatcoder.sqlite3")) ||
    fs.existsSync(path.join(collabProfile, "chatcoder.sqlite3"))
  ) {
    return { migrated: false, reason: "already_initialized" };
  }
  const localAppData = hostCliEnv?.LOCALAPPDATA || process.env.LOCALAPPDATA;
  if (!localAppData || !path.isAbsolute(localAppData)) {
    return { migrated: false, error: "无法确定旧版资料所在的位置，禁止初始化空白新版资料库。" };
  }
  const legacyDataDir = path.join(localAppData, "chatcoder");
  const legacyDb = path.join(legacyDataDir, "chatcoder.db");
  try {
    if (!fs.lstatSync(legacyDb).isFile()) {
      return { migrated: false, legacyDb, error: "旧版数据库不是普通文件。" };
    }
  } catch (err) {
    if (err?.code === "ENOENT") return { migrated: false, reason: "no_legacy_db" };
    return { migrated: false, legacyDb, error: "无法核对旧版数据库，禁止初始化空白新版资料库。" };
  }
  let stageDir;
  const { verifyStagedProfile, stageReleaseSupplementalResources } = require("./native-profile-files.cjs");
  try {
    if (!revision || !fs.existsSync(exePath)) throw new Error("缺少已核定的新版后端。");
    const exeSha = require("node:crypto").createHash("sha256").update(fs.readFileSync(exePath)).digest("hex");
    if (exeSha !== revision) throw new Error("新版后端指纹与发布清单不一致。");
    assertFirstUpgradeTarget(rustProfile,collabProfile);
    updateSplash?.("检测到旧版数据，正在无损升级数据库…");
    log?.(`[auto-upgrade] 发现老版数据库，开始只读拷贝升级：${legacyDb}`);
    stageDir = fs.mkdtempSync(path.join(backendHome, ".upgrade-stage-"));
    const receipt = await run(exePath, legacyDb, stageDir, { resealKeys: true });
    verifyStagedProfile(stageDir);
    // 升级过程中可能有其他进程建立目标资料；先核对再发布任何附件。
    assertFirstUpgradeTarget(rustProfile,collabProfile);
    updateSplash?.("正在迁移旧版附件与扩展资源…");
    const homeDir = hostCliEnv?.USERPROFILE || hostCliEnv?.HOME || process.env.USERPROFILE || process.env.HOME;
    const legacyDotDir = homeDir && path.isAbsolute(homeDir) ? path.join(homeDir, ".chatcoder") : null;
    const resStats = stageReleaseSupplementalResources({
      legacyDataDir,
      legacyDotDir,
      backendHome,
    });
    if (resStats.failed > 0) {
      const sample = resStats.failed_details.slice(0, 5).map(({path,reason}) => `${path}: ${reason}`).join("；");
      logErr?.(`[auto-upgrade] 附加资源失败 ${resStats.failed} 项：${JSON.stringify(resStats.failed_details)}`);
      throw new Error(`附加资源迁移有 ${resStats.failed} 项未完成。若新版目标存在不同内容，请先退出并单独保留新版冲突文件，再决定如何处理；不要修改旧版来源。已核对的文件保留。待处理：${sample}`);
    }
    // 在独立资料库内保存审核清单，不让遗漏的符号链接或排除项消失在日志中。
    fs.writeFileSync(path.join(stageDir, "supplemental-resources-receipt.json"),
      JSON.stringify(resStats,null,2)+"\n",{flag:"wx"});
    assertFirstUpgradeTarget(rustProfile,collabProfile);
    if(fs.existsSync(rustProfile))fs.rmdirSync(rustProfile);
    fs.renameSync(stageDir, rustProfile);
    log?.(
      `[auto-upgrade] 升级完成：会话 ${receipt.sessions_copied}，消息 ${receipt.messages_copied}，` +
      `重封密钥 ${receipt.credentials_resealed || 0}，需重填 ${receipt.credentials_requiring_reentry || 0}，` +
      `附加资源 ${resStats.total_files} 个已核对、${resStats.skipped} 个按安全规则排除（原旧库保持只读不动）`,
    );
    return { migrated: true, receipt, resStats };
  } catch (err) {
    try {
      if (stageDir && !err?.preserveStage && path.dirname(stageDir)===backendHome &&
          path.basename(stageDir).startsWith(".upgrade-stage-") &&
          fs.lstatSync(stageDir).isDirectory() &&
          fs.realpathSync.native(stageDir).toLowerCase()===stageDir.toLowerCase()) {
        fs.rmSync(stageDir,{recursive:true,force:true});
      }
    } catch {}
    const msg = String(err?.message || err || "自动升级失败");
    logErr?.(`[auto-upgrade] 失败（原旧库未改动）：${msg}`);
    return { migrated: false, error: msg, legacyDb };
  }
}

module.exports = { registerUpgradeMenuItem, runUpgradeChild, autoUpgradeLegacyProfile };
