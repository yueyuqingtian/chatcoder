"use strict";
// plan-20261219-native-master：自动化验证纯 Vue + Rust 独立目录包（双次启动：冷空库 + 重开）。
// 严格遵循 electron/native-check.cjs 隔离约束：零接触 %USERPROFILE%、真实数据库或判退旧包 A。
// 用法：node tools/verify-native-package.cjs <win-unpacked目录> <NATIVE-PACKAGE-MANIFEST.json>
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function main() {
  const unpacked = path.resolve(process.argv[2] || "");
  const manifestPath = path.resolve(process.argv[3] || "");
  if (!fs.existsSync(unpacked) || !fs.existsSync(manifestPath)) {
    throw new Error("请提供 win-unpacked 目录与 NATIVE-PACKAGE-MANIFEST.json 路径");
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const exe = path.join(unpacked, "ChatCoder Native.exe");
  if (!fs.existsSync(exe)) throw new Error("缺少打包可执行文件：" + exe);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chatcoder-native-check-"));
  try {
    const userDir = path.join(root, "user");
    const roamingDir = path.join(root, "roaming");
    const localDir = path.join(root, "local");
    for (const d of [userDir, roamingDir, localDir]) fs.mkdirSync(d, { recursive: true });
    const identity = { revision: manifest.exeSha256, sourceSha256: manifest.frontendSourceSha256 };
    fs.writeFileSync(path.join(root, "check.json"), JSON.stringify(identity, null, 2) + "\n");

    const env = {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      SystemDrive: process.env.SystemDrive,
      COMSPEC: process.env.COMSPEC,
      PATHEXT: process.env.PATHEXT,
      PATH: path.join(process.env.SystemRoot, "System32") + ";" + process.env.SystemRoot,
      USERPROFILE: userDir,
      HOME: userDir,
      APPDATA: roamingDir,
      LOCALAPPDATA: localDir,
      TMP: root,
      TEMP: root,
      TMPDIR: root,
    };

    const runPass = (args, outFile) => {
      // plan-core4-1228：辅助进程可能继承管道，文件重定向使启动判据只取本次主进程退出码和验收报告。
      const record=path.join(root,outFile+".log");
      const fd=fs.openSync(record,"wx");
      let res;
      try{
        res = spawnSync(exe, [...args,"--disable-background-networking","--disable-component-update","--no-first-run",
          "--disable-sync","--user-data-dir="+path.join(root,"bootstrap")],
          { cwd: root, env, timeout: 60000, windowsHide: true, stdio:["ignore",fd,fd] });
      }finally{fs.closeSync(fd);}
      const log=fs.readFileSync(record,"utf8").slice(-1400);
      if (res.error) throw Error(outFile+" 进程检查失败 "+res.error.message+" "+log);
      const reportPath = path.join(root, outFile);
      if (!fs.existsSync(reportPath)) {
        throw new Error(outFile+" 未生成，退出码 "+res.status+" "+log);
      }
      const data = JSON.parse(fs.readFileSync(reportPath, "utf8"));
      if (res.status !== 0 || !data.pass) {
        throw new Error(`${outFile} 未通过 (exit=${res.status}): ${JSON.stringify(data)}`);
      }
      return data;
    };

    const first = runPass(["--chatcoder-native-check"], "first.json");
    const second = runPass(["--chatcoder-native-check", "--chatcoder-reopen"], "second.json");
    console.log(JSON.stringify({ ok: true, exe, first, second }, null, 2));
  } finally {
    // 清理本次临时隔离测试目录（严禁误删其他目录）
    if (path.basename(root).startsWith("chatcoder-native-check-")) {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    }
  }
}

main();
