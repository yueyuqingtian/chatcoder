"use strict";
// 仅由 bench-desktop-instance.py 复制至临时包。没有窗口、业务入口、网络或用户库。
const {app} = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const root = fs.realpathSync.native(path.dirname(__dirname));
const role = process.env.CHATCODER_FIXTURE_ROLE;
const roles = ["primary", "secondary", "separate", "reopen"];
const data = path.join(root, "roaming", role === "separate" ? "preview" : "chatcoder");
const check = (value, code) => {if (!value) app.exit(code);};
check(roles.includes(role) && path.basename(root).startsWith("chatcoder-synthetic-lock-"), 30);
check(["TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"].every(name => {
  const p = fs.realpathSync.native(process.env[name]);
  return p === root || p.startsWith(root + path.sep);
}), 31);
app.disableHardwareAcceleration();
// Chromium 的命令行隔离参数和应用自身路径必须同时限定在这次生成的根目录。
check(app.commandLine.getSwitchValue("user-data-dir") === data, 32);
app.setPath("home", path.join(root, "profile"));
app.setPath("appData", path.join(root, "roaming"));
app.setPath("userData", data);
for (const name of ["sessionData", "logs", "crashDumps"]) {
  // 对同一普通用户，Chromium 会话目录也应相同；隔离预览同时使用独立会话。
  const dir = name === "sessionData" ? path.join(data, name) : path.join(root, role, name);
  fs.mkdirSync(dir, {recursive: true});
  app.setPath(name, dir);
}
check(fs.realpathSync.native(app.getPath("userData")) === data, 33);
const stamp = (tag, values) => fs.writeFileSync(path.join(root, tag + ".json"),
  JSON.stringify({role, ...values}), {flag: "wx"});
const got = app.requestSingleInstanceLock({run: path.basename(root), role});
stamp(role + "-lock", {got, name: app.getName() === path.basename(root)});
check(got === (role !== "secondary"), 34);
if (!got) {
  stamp(role, {got});
  app.quit();
  return;
}
if (role === "primary") {
  const watchdog = setTimeout(() => app.exit(37), 60000);
  app.on("second-instance", (_event, _argv, _cwd, extra) => {
    check(extra && extra.run === path.basename(root) && extra.role === "secondary", 35);
    stamp("handover", {received: true});
    // 主实例必须持续持有锁，直到调用者从 requestSingleInstanceLock 返回。
    const release = setInterval(() => {
      if (!fs.existsSync(path.join(root, "release"))) return;
      clearInterval(release);
      clearTimeout(watchdog);
      app.quit();
    }, 30);
  });
}
app.whenReady().then(() => {
  check(fs.realpathSync.native(app.getPath("userData")) === data, 36);
  stamp(role, {got, ready: true});
  if (role !== "primary") app.quit();
});
