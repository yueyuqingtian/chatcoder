"use strict";
/** 只读校验现有候选。禁止根据环境加载插件、执行候选中的脚本或改写已核的软件包。 */
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const digest = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const pin = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const backend = "resources/server/chatcoder-native/";
const ordinary = "staging/win-unpacked/resources/frontend";
const fixed = ["electron/main.cjs", "electron/preload.cjs", "electron/backend-runtime.cjs",
  "electron/native-preview.cjs", "electron/loading.html", "electron/vendor/gsap.min.js"];

function directory(folder) {
  const p = path.resolve(folder);
  assert(fs.lstatSync(p).isDirectory() && !p.startsWith("\\\\") && fs.realpathSync.native(p) === p,
    "要求本机物理目录，不能用链接或网络共享");
  return p;
}

function names(folder, prefix = "", collected = []) {
  for (const file of fs.readdirSync(folder, { withFileTypes: true })) {
    assert(!file.name.startsWith(".") && !file.isSymbolicLink(), "前端资源不得含隐含配置或链接");
    const absolute = path.join(folder, file.name);
    const key = prefix + file.name;
    if (file.isDirectory()) names(directory(absolute), key + "/", collected);
    else {
      assert(file.isFile() && fs.realpathSync.native(absolute) === absolute);
      collected.push(key);
    }
  }
  return collected.sort();
}

function checked(file, expected) {
  assert(pin(expected) && fs.lstatSync(file).isFile() && fs.realpathSync.native(file) === file);
  const bytes = fs.readFileSync(file);
  assert.equal(digest(bytes), expected, "未匹配锁定指纹：" + path.basename(file));
  return bytes;
}

function verify(root, temp, dist, candidateSha, rustSha) {
  assert(pin(candidateSha) && pin(rustSha), "需要候选与 Rust 主程序的独立 SHA-256");
  const unpacked = path.resolve(dist, "../..");
  const folder = path.resolve(unpacked, "../..");
  assert.equal(path.dirname(directory(folder)), directory(temp), "候选必须在独立临时根内");
  assert(/^chatcoder-candidate-[a-z0-9-]+$/i.test(path.basename(folder)));
  assert.equal(directory(dist), path.join(folder, ordinary));
  const item = JSON.parse(checked(path.join(folder, "candidate.json"), candidateSha));
  assert.equal(item.type, "unsigned-win-unpacked");
  assert.equal(item.format, 1);
  assert(item.backend.checked && pin(item.backend.manifestSha256));
  assert(item.frontend.count > 0 && pin(item.frontend.sourceSha256));
  const files = item.desktop.files;
  assert.equal(item.desktop.sha256, digest(JSON.stringify(files)), "桌面主进程清单不一致");
  const modules = fs.readdirSync(path.join(root, "electron")).filter(file =>
    /^[\w.-]+\.cjs$/.test(file) && !/\.(?:test|harness)\./.test(file)).sort();
  assert.deepEqual(item.modules, modules, "主进程模块清单已变化");
  for (const key of new Set([...fixed, ...modules.map(name => "electron/" + name),
      "package.json", "package-lock.json", "electron/vendor/package.json",
      "electron/vendor/package-lock.json", "electron/vendor/integrity.json", "electron/vendor/NOTICE.md"])) {
    checked(path.join(root, key), files[key]);
  }
  checked(path.join(root, "tools/check-desktop-resources.cjs"), files["./tools/check-desktop-resources.cjs"]);
  const frontend = JSON.parse(checked(path.join(folder, "frontend-manifest.json"), item.frontend.manifestSha256));
  assert.equal(frontend.audit.fixture, false);
  assert.equal(frontend.files.length, item.frontend.count);
  function checkWeb(web) {
    assert.deepEqual(names(directory(web)), frontend.files.map(i => i.file).sort(), "预览前端文件集合不一致");
    for (const row of frontend.files) {
      assert.equal(checked(path.join(web, row.file), row.sha256).length, row.bytes, row.file);
    }
  }
  checkWeb(dist);
  const archive = path.join(unpacked, "resources/app.asar");
  checked(archive, item.files["resources/app.asar"].sha256);
  const native = ["chatcoder-server-rs.exe", "coverage.json"];
  assert.equal(item.files[backend + native[0]].sha256, rustSha, "Rust 预览程序不是指定版本");
  function checkServer(target) {
    for (const name of native) checked(path.join(target, backend, name), item.files[backend + name].sha256);
  }
  checkServer(unpacked);
  function copyNative(write) {
    for (const name of native) {
      const file = backend + name;
      write("server/dist/chatcoder-native/" + name, checked(path.join(unpacked, file), item.files[file].sha256));
    }
  }
  function compare(asar, probe, target, vendor) {
    const compareEntry = name => {
      const bytes = asar.extractFile(archive, path.normalize(name));
      assert.equal(digest(bytes), files[name], name);
      assert(bytes.equals(asar.extractFile(probe, path.normalize(name))), "预览主进程变化：" + name);
    };
    for (const name of new Set([...fixed, ...modules.map(name => "electron/" + name)])) compareEntry(name);
    assert.deepEqual(vendor, item.vendor, "厂商锁或运行时不一致");
    checkWeb(path.join(target, "resources/frontend"));
    checkServer(target);
    checked(archive, item.files["resources/app.asar"].sha256);
    checked(path.join(folder, "candidate.json"), candidateSha);
  }
  return {copyNative, compare, summary: {candidateSha, rustSha, sourceSha: item.frontend.sourceSha256,
    uiFiles: item.frontend.count, desktopModules: modules.length, renderer: "rust-synthetic"}};
}

module.exports = {verify, pin};
