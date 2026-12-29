#!/usr/bin/env node
"use strict";
/**
 * 打包产物自检（build-release.ps1 在 electron-builder 之后调用；本地与 GitHub Actions 同一份）。
 *
 * 为什么需要：package.json 的 build.files 是白名单，新增的 electron 模块忘了登记时，
 * 打包照样成功，装好的应用却在启动时报 Cannot find module——0.9.1 的 update-source-policy.cjs
 * 就差点这样漏掉。这里直接读 app.asar，把「主进程模块的相对 require 都能解析」
 * 「随包资源都在」变成发布前的硬性检查。
 *
 * 用法: node tools/verify-package.cjs --release [win-unpacked 目录]
 * 默认目录也必须是当前 Vue+Rust 正式版；仅显式指定目录、不传 --release 时保留历史及隔离包检查。
 */
const fs = require("fs");
const path = require("path");
const asar = require("@electron/asar");

const root = path.resolve(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const outDir = (pkg.build && pkg.build.directories && pkg.build.directories.output) || "dist";
const args = process.argv.slice(2);
const paths = args.filter(arg => !arg.startsWith("--"));
if (args.some(arg => arg.startsWith("--") && arg !== "--release") || paths.length > 1) {
  throw new Error("用法: node tools/verify-package.cjs [--release] [win-unpacked 目录]");
}
const strictRelease = args.includes("--release") || paths.length === 0;
const unpacked = path.resolve(paths[0] || path.join(root, outDir, "win-unpacked"));
const resources = path.join(unpacked, "resources");
const archive = path.join(resources, "app.asar");

const problems = [];
const fail = (msg) => problems.push(msg);

if (!fs.existsSync(archive)) {
  console.error(`[verify-package] 找不到 ${archive}，请先完成 electron-builder 打包`);
  process.exit(1);
}

// asar 内的路径统一成 a/b/c 形式
const entries = new Set(asar.listPackage(archive).map((p) => p.replace(/\\/g, "/").replace(/^\//, "")));
const unpackedDir = archive + ".unpacked";
const exists = (rel) => entries.has(rel) || fs.existsSync(path.join(unpackedDir, rel));

/** 解析相对 require：按 Node 规则补全扩展名 / index */
function resolveRel(fromRel, spec) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  const candidates = [base, `${base}.cjs`, `${base}.js`, `${base}.json`, `${base}/index.js`, `${base}/index.cjs`];
  return candidates.find(exists) || null;
}

// 1. 主进程模块：每个静态相对 require 都必须在包里
const appPkg = JSON.parse(asar.extractFile(archive, "package.json").toString("utf8"));
const isNative = appPkg.main === "electron/native-main.cjs";
const validSha256 = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
if (strictRelease && (!isNative || appPkg.name !== pkg.name || appPkg.version !== pkg.version ||
    appPkg.chatcoderNative?.profile !== "release" ||
    !validSha256(appPkg.chatcoderNative.revision) ||
    !validSha256(appPkg.chatcoderNative.sourceSha256))) {
  console.error("[verify-package] 正式版身份不匹配：必须为当前版本 Vue + Rust、profile=release、完整指纹。");
  process.exit(1);
}
const expectedMain = isNative ? "electron/native-main.cjs" : "electron/main.cjs";
const mainModules = [...entries].filter((p) => /^electron\/[^/]+\.cjs$/.test(p));
if (!mainModules.includes(expectedMain)) fail(`app.asar 缺少 ${expectedMain}`);
for (const rel of mainModules) {
  if (/\.(test|harness)\.cjs$/.test(rel)) fail(`测试文件被打进了安装包：${rel}`);
  const src = asar.extractFile(archive, rel).toString("utf8");
  for (const m of src.matchAll(/require\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g)) {
    if (!resolveRel(rel, m[1])) fail(`${rel} 依赖的 ${m[1]} 不在安装包里（检查 package.json build.files）`);
  }
}

// 2. 运行期必需的第三方模块
for (const mod of ["electron-updater", "builder-util-runtime"]) {
  if (!exists(`node_modules/${mod}/package.json`)) fail(`安装包缺少依赖 ${mod}`);
}

// 2b. Cordis 的目录动态解析无法靠静态 require 扫描证明，读实际 ASAR 的清单、模块与许可。
try {
  const {packages,entries} = require("./check-desktop-resources.cjs").checkVendorArchive(archive);
  console.log(`[verify-package] 已核对厂商运行时：${packages} 个包、${entries} 个运行入口`);
} catch (error) {
  fail("厂商依赖核验失败：" + error.message);
}

// 3. 随包资源（extraResources）
if (isNative) {
  const requiredNative = [
    ["frontend/index.html", "Vue 主入口页面"],
    ["frontend/microapp.html", "微应用窗口入口"],
    ["frontend/pet.html", "桌面宠物入口"],
    ["server/chatcoder-native/chatcoder-server-rs.exe", "Rust 后端主程序"],
    ["server/chatcoder-native/coverage.json", "后端契约覆盖清单"],
    ["server/chatcoder-native/desktop-core/desktop-core.exe", "桌面操控内核"],
    ["CHANGELOG.md", "更新历史"],
    ["icon.png", "应用图标"],
  ];
  for (const [rel, label] of requiredNative) {
    if (!fs.existsSync(path.join(resources, rel))) fail(`缺少${label}：resources/${rel}`);
  }
  const { FRONTEND_RECEIPT, verifyFrontendIntegrity } = require("./build-native-installer.cjs");
  const proofPath = path.join(resources, FRONTEND_RECEIPT);
  const hasProof = fs.existsSync(proofPath) || appPkg.chatcoderNative?.frontendIntegritySha256 !== undefined;
  let frontendVerified = false;
  if (strictRelease || hasProof) {
    try {
      const proof = verifyFrontendIntegrity(path.join(resources, "frontend"), fs.readFileSync(proofPath), appPkg.chatcoderNative);
      frontendVerified = true;
      console.log("[verify-package] 前端整树与构建图核对：" + proof.files + " 个文件、" + proof.chunks + " 个 chunk、" + proof.workers + " 个 Worker");
    } catch (error) {
      fail("正式前端完整性校验失败（旧包必须重新打包）：" + error.message);
    }
  } else {
    console.warn("[verify-package] 历史原生目录仅作结构核验；缺少新前端完整性证明，不能宣称纯 Vue 实物已完整核验。");
  }
  const nativeDir = path.join(resources, "server", "chatcoder-native");
  if (fs.existsSync(path.join(nativeDir, "chatcoder-server-rs.exe")) && fs.existsSync(path.join(nativeDir, "coverage.json"))) {
    try {
      const detail = JSON.parse(fs.readFileSync(path.join(nativeDir, "coverage.json"), "utf8"));
      const exe = path.join(nativeDir, "chatcoder-server-rs.exe");
      require("./native-contract-gate.cjs").verify(detail, exe);
      if (strictRelease && require("node:crypto").createHash("sha256").update(fs.readFileSync(exe)).digest("hex") !== appPkg.chatcoderNative.revision) {
        fail("正式版 Rust 实物指纹与 ASAR 中的 revision 不一致");
      }
    } catch (e) { fail("Rust 后端契约核对失败：" + e.message); }
  }
  for (const forbidden of ["server/chatcoder-server", "server/chatcoder-index-worker"]) {
    if (fs.existsSync(path.join(resources, forbidden))) fail(`新版 Vue+Rust 包严禁混入旧 Python 目录：resources/${forbidden}`);
  }
  if (strictRelease) {
    // Do not accept a relocated Python runtime merely because the old directory names are absent.
    const pythonRuntime = /(?:^|\/)(?:[^/]+\.(?:py|pyc|pyd|pyw)|python(?:\d+(?:\.\d+)?)?w?\.(?:exe|dll|zip)|base_library\.zip)$/i;
    for (const name of entries) {
      if (pythonRuntime.test(name)) fail("正式 ASAR 含旧 Python 文件：" + name);
    }
    function inspectResources(folder, prefix = "") {
      for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
        const name = prefix ? prefix + "/" + item.name : item.name;
        if (item.isSymbolicLink()) fail("正式随包资源禁止链接：" + name);
        else if (item.isDirectory()) inspectResources(path.join(folder, item.name), name);
        else if (pythonRuntime.test(name)) fail("正式随包资源含旧 Python 文件：" + name);
      }
    }
    inspectResources(resources);
  }
  if (!appPkg.chatcoderNative || !appPkg.chatcoderNative.revision || !appPkg.chatcoderNative.sourceSha256) {
    fail("app.asar package.json 缺少 chatcoderNative 校验元数据");
  }
  if (problems.length) {
    console.error("[verify-package] 安装包自检未通过：\n" + problems.map((p) => "  - " + p).join("\n"));
    process.exit(1);
  }
  const qualification = frontendVerified ? "结构与前端实物完整性核验" : "仅历史目录结构核验";
  console.log("[verify-package] " + qualification + "通过（profile=" + (appPkg.chatcoderNative.profile || "preview") + "）：" + mainModules.length + " 个主进程模块与随包资源齐全");
  process.exit(0);
}

const required = [
  ["frontend/index.html", "前端页面"],
  ["server/chatcoder-server/chatcoder-server.exe", "后端主程序"],
  ["server/chatcoder-server/chatcoder-index-worker.exe", "索引 worker"],
  ["server/chatcoder-server/_internal/base_library.zip", "主服务 Python 运行库"],
  ["server/chatcoder-server/_index_runtime/base_library.zip", "索引 worker 独立运行库"],
  ["server/chatcoder-server/_internal/desktop-core/desktop-core.exe", "桌面操控内核"],
  ["CHANGELOG.md", "更新历史"],
  ["icon.png", "应用图标"],
];
for (const [rel, label] of required) {
  if (!fs.existsSync(path.join(resources, rel))) fail(`缺少${label}：resources/${rel}`);
}
// 原生候选是独立验收包。若携带则必须附注册覆盖清单，不能把半套构建混入桌面。
const nativeDir = path.join(resources,"server","chatcoder-native");
if (fs.existsSync(nativeDir)) {
  if (!fs.existsSync(path.join(nativeDir,"chatcoder-server-rs.exe"))) fail("原生候选包缺少服务程序");
  try {
    const detail = JSON.parse(fs.readFileSync(path.join(nativeDir,"coverage.json"),"utf8"));
    require("./native-contract-gate.cjs").verify(detail,path.join(nativeDir,"chatcoder-server-rs.exe"));
  } catch(e) { fail("原生候选契约核对失败，"+e.message); }
}
const browsers = path.join(resources, "server", "chatcoder-server", "_internal", "ms-playwright");
const chromium = fs.existsSync(browsers)
  ? fs.readdirSync(browsers).find((d) => d.startsWith("chromium-")
      && fs.existsSync(path.join(browsers, d, "INSTALLATION_COMPLETE"))
      && fs.existsSync(path.join(browsers, d, "chrome-win64", "chrome.exe")))
  : null;
if (!chromium) fail("缺少内置 Chromium（resources/server/chatcoder-server/_internal/ms-playwright）");

if (problems.length) {
  console.error("[verify-package] 安装包自检未通过：\n" + problems.map((p) => "  - " + p).join("\n"));
  process.exit(1);
}
console.log(`[verify-package] 自检通过：${mainModules.length} 个主进程模块的相对依赖齐全，内置浏览器 ${chromium}`);
