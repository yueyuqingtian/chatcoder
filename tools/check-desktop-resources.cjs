"use strict";
// 构建钩子核查资源路径、链接与已锁厂商入口，不读取用户配置，不执行包内模块。
const path = require("node:path");
const fs = require("node:fs/promises");
const asar = require("@electron/asar");

const exclude = ["!**/.[eE][nN][vV]*", "!**/.[eE][nN][vV]*/**/*"];
const roots = new Map([
  ["client/dist", "frontend"],
  ["server/dist/chatcoder-server", "server/chatcoder-server"],
  ["server/dist/chatcoder-index-worker", "server/chatcoder-server"],
]);
function checkName(name) {
  if (String(name).split(/[\\/]+/).some(piece => /^\.env/i.test(piece))) {
    throw new Error("禁止把环境配置放入安装包");
  }
}
async function beforePack({ packager }) {
  const config = packager.config;
  for (const group of [config.extraResources, config.extraFiles, config.extraDistFiles]) {
    for (const item of group || []) {
      if (typeof item === "string") {
        checkName(item);
        continue;
      }
      checkName(item.from);
      checkName(item.to);
      const from = String(item.from || "").replaceAll("\\", "/").replace(/^\.\//, "");
      if (roots.has(from) && (!exclude.every(pattern => item.filter?.includes(pattern)) ||
          roots.get(from) !== item.to)) {
        throw new Error("资源目录未设置环境配置排除规则");
      }
    }
  }
}
async function inspectDirectory(dir) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    checkName(entry.name);
    if (entry.isSymbolicLink()) throw new Error("安装包资源目录不能包含外部链接");
    if (entry.isDirectory()) await inspectDirectory(path.join(dir, entry.name));
  }
}
// 直接 require 扫描无法发现 Cordis 的运行时目录。逐个检查实际 ASAR，不执行第三方脚本。
// 新增、升级运行时依赖时一并复核入口；@standard-schema/spec 的 ESM 入口是上游空文件。
const vendorEntries = {
  "@deepseek-ai/cordis": ["lib/index.js"],
  "@deepseek-ai/cordis-plugin-include": ["lib/index.js"],
  "@deepseek-ai/cordis-plugin-loader": ["lib/index.js"],
  "@deepseek-ai/cosmokit": ["lib/index.js"],
  "@deepseek-ai/schemastery": ["lib/index.cjs", "lib/index.mjs"],
  "@standard-schema/spec": ["dist/index.js", "dist/index.cjs"],
  "argparse": ["argparse.js"],
  "js-yaml": ["index.js", "dist/js-yaml.mjs"],
  "semver": ["index.js"],
};
function checkVendorArchive(archive) {
  const fs = require("node:fs"), assert = require("node:assert/strict");
  const sha = data => require("node:crypto").createHash("sha256").update(data).digest("hex");
  const read = (file,allowEmpty = false) => {
    let data;
    try { data = asar.extractFile(archive,path.normalize(file)); }
    catch { throw new Error("厂商运行时缺少：" + file); }
    assert(allowEmpty || data.length, "厂商运行时为空：" + file);
    return data;
  };
  const source = path.resolve(__dirname,"../electron/vendor");
  const exact = (file) => {
    const data = read("electron/vendor/" + file);
    assert(data.equals(fs.readFileSync(path.join(source,file))), "厂商文件与源不符：" + file);
    return data;
  };
  read("electron/cordis-host.cjs");
  exact("NOTICE.md");
  const declaration = JSON.parse(exact("package.json"));
  const evidence = JSON.parse(exact("integrity.json"));
  const lock = JSON.parse(fs.readFileSync(path.join(source,"package-lock.json"), "utf8"));
  assert.equal(sha(JSON.stringify(lock)), evidence.lock, "厂商锁与包内指纹不一致");
  assert.equal(sha(JSON.stringify(declaration)), evidence.manifest, "厂商清单与指纹不一致");
  assert.deepEqual(Object.keys(evidence.units).sort(), Object.keys(vendorEntries).sort(), "厂商依赖集合需要重新审查");
  let entries = 0;
  for (const [name,paths] of Object.entries(vendorEntries)) {
    const base = "node_modules/" + name + "/";
    const info = JSON.parse(read("electron/vendor/" + base + "package.json"));
    assert.equal(info.name, name);
    assert.equal(info.version, evidence.units[name].version);
    exact(base + "LICENSE");
    for (const file of paths) {
      const rel = base + file;
      const data = read("electron/vendor/" + rel, name === "@standard-schema/spec" && file === "dist/index.js");
      assert(data.equals(fs.readFileSync(path.join(source,rel))), "厂商入口字节不一致：" + rel);
      entries++;
    }
  }
  return { packages: Object.keys(vendorEntries).length, entries };
}

async function afterPack({ appOutDir, packager }) {
  if (packager.platform?.nodeName && packager.platform.nodeName !== "win32") return;
  const resources = packager.getResourcesDir(appOutDir);
  await inspectDirectory(appOutDir);
  const archive = path.join(resources, "app.asar");
  asar.uncache(archive);
  const names = asar.listPackage(archive);
  for (const name of names) checkName(name);
  // 空白资源夹具不含宿主。只要构建输入或输出声明了真实宿主，就不允许缺少运行时。
  if (require("node:fs").existsSync(path.resolve(__dirname,"../electron/cordis-host.cjs"))
      || names.some(name => /(?:^|[\\/])electron[\\/]cordis-host\.cjs$/.test(name))) {
    checkVendorArchive(archive);
  }
}
module.exports = { beforePack, afterPack, checkVendorArchive };
