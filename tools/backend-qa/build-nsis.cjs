"use strict";
// 仅由 bench-nsis-payload.py 调用。在预打包目录的私有副本离线构建；不签名、不发布、不安装。
const { build, Platform, Arch } = require("electron-builder");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const ROOT = path.resolve(__dirname, "../..");
const work = fs.realpathSync.native(process.cwd());
const input = path.join(work, "win-unpacked");
assert(process.platform === "win32" && /^nsis-qa-[a-z0-9-]+$/i.test(path.basename(work)));
assert.equal(path.basename(path.dirname(work)), "chatcoder_rust_1216");
assert(fs.existsSync(path.join(input, "resources/app.asar")));
assert.equal(process.env.CSC_IDENTITY_AUTO_DISCOVERY, "false");
assert(!process.env.CSC_LINK && !process.env.GH_TOKEN);
const original = require("../../package.json");
const cfg = original.build;
assert.equal(cfg.appId, "com.chatcoder.desktop");
assert.equal(cfg.nsis.perMachine, false);
assert(!cfg.nsis.script && !cfg.nsis.include && !cfg.nsis.customNsisBinary);
const lib = path.dirname(require.resolve("app-builder-lib/package.json"));
const template = fs.readFileSync(path.join(lib, "templates/nsis/installer.nsi"), "utf8");
// 当前 electron-builder 构建工具会在 BUILD_UNINSTALLER 模式发出卸载器生成器。
// 它只生成卸载器并退出；安装区段不在此模式编译，最终安装包不得运行。
assert(/!ifdef BUILD_UNINSTALLER\s+WriteUninstaller\s+"\$\{UNINSTALLER_OUT_FILE\}"\s+!insertmacro quitSuccess/.test(template));
assert(/Section "install" INSTALL_SECTION_ID\s+!ifndef BUILD_UNINSTALLER/.test(template));
const project = {name: original.name, version: original.version, description: original.description,
  main: original.main, author: original.author, license: original.license};
fs.writeFileSync(path.join(work, "package.json"), JSON.stringify(project), {flag: "wx"});
const art = path.join(work, "art");
fs.mkdirSync(art);
fs.copyFileSync(path.join(ROOT, "electron/build/icon.ico"), path.join(art, "icon.ico"));
const config = {
  appId: cfg.appId, productName: cfg.productName, copyright: cfg.copyright,
  electronVersion: require("electron/package.json").version,
  directories: {output: "output", buildResources: "art"},
  npmRebuild: false, forceCodeSigning: false, publish: null,
  win: {icon: "art/icon.ico", target: ["nsis"], signAndEditExecutable: false, signExecutable: false},
  nsis: {...cfg.nsis, artifactName: "ChatCoder-QA-Setup-" + project.version + ".exe"},
};
let nsisIdentity;
// 只留公开的身份字段；不记录构建命令、主机路径或本机环境。
function captureSettings(input) {
  if (!Array.isArray(input) || !input[0]?.APP_GUID) return false;
  const [defines] = input;
  const enabled = name => Object.hasOwn(defines, name);
  nsisIdentity = {
    appId: defines.APP_ID, guid: defines.APP_GUID, uninstallKey: defines.UNINSTALL_APP_KEY,
    filename: defines.PRODUCT_FILENAME, installDir: defines.APP_FILENAME,
    oneClick: enabled("ONE_CLICK"), perMachine: enabled("INSTALL_MODE_PER_ALL_USERS"),
    selectPerMachineByDefault: enabled("INSTALL_MODE_PER_ALL_USERS_DEFAULT"),
    allowElevation: enabled("MULTIUSER_INSTALLMODE_ALLOW_ELEVATION"),
    chooseDirectory: enabled("allowToChangeInstallationDirectory"),
  };
  assert.equal(nsisIdentity.appId, cfg.appId);
  assert.equal(nsisIdentity.guid, nsisIdentity.uninstallKey);
  assert.equal(nsisIdentity.filename, cfg.productName);
  assert.equal(nsisIdentity.installDir, cfg.productName);
  assert(!nsisIdentity.oneClick && !nsisIdentity.perMachine && !nsisIdentity.selectPerMachineByDefault);
  assert(nsisIdentity.allowElevation && nsisIdentity.chooseDirectory);
  return false;
}

(async () => {
  const files = await build({projectDir:work, prepackaged:input, config, publish:"never",
    effectiveOptionComputed:captureSettings,
    targets:Platform.WINDOWS.createTarget(["nsis"], Arch.x64)});
  const setup = path.join(work,"output",config.nsis.artifactName);
  assert(files.map(f => path.resolve(f)).includes(setup));
  assert(fs.statSync(setup).size > 1024 * 1024);
  assert(nsisIdentity, "没有取得实际 NSIS 构建参数");
  fs.writeFileSync(path.join(work,"nsis-effective.json"), JSON.stringify(nsisIdentity, null, 2), {flag:"wx"});
  console.log("NSIS built (not installed): " + path.basename(setup));
})().catch(e=>{console.error(e.message);process.exitCode=1;});
