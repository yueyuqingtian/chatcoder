"use strict";
// 仅准备项目声明的 Cordis 库。禁止吸收 PATH 上的用户插件、运行安装脚本或覆盖已有依赖。
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { spawnSync } = require("node:child_process");

const vendor = path.resolve(__dirname, "..", "electron", "vendor");
const read = (root, rel) => JSON.parse(fs.readFileSync(path.join(root, rel), "utf8"));
const hash = data => createHash("sha256").update(data).digest("hex");
const canonical = data => hash(JSON.stringify(data));

function inventory(root) {
  const manifest = read(root, "package.json");
  const lock = read(root, "package-lock.json");
  assert.equal(lock.lockfileVersion, 3, "Cordis 需要独立 npm lockfile v3");
  assert.equal(manifest.private, true);
  assert.deepEqual(lock.packages[""].dependencies, manifest.dependencies);
  const units = {};
  const expected = new Set(["node_modules"]);
  for (const [dir, spec] of Object.entries(lock.packages)) {
    if (!dir) continue;
    assert(/^node_modules\/(?:@[a-z0-9-]+\/)?[a-z0-9][a-z0-9.-]*$/.test(dir));
    assert(!spec.link && !spec.hasInstallScript && !spec.dev);
    assert(/^sha512-[a-z0-9+/]+=*$/i.test(spec.integrity));
    assert.equal(new URL(spec.resolved).origin, "https://registry.npmjs.org");
    const name = dir.slice("node_modules/".length);
    if (name.startsWith("@")) expected.add(dir.slice(0, dir.lastIndexOf("/")));
    expected.add(dir);
    const full = path.join(root, dir);
    assert(fs.lstatSync(full).isDirectory(), dir + " 必须是本地普通目录");
    const meta = read(full, "package.json");
    assert.equal(meta.name, name);
    assert.equal(meta.version, spec.version);
    assert.equal(meta.license, spec.license);
    assert(fs.lstatSync(path.join(full, "LICENSE")).isFile(), dir + " 未包含原始授权文件");
    const files = [];
    function visit(folder, base) {
      for (const name of fs.readdirSync(folder).sort()) {
        const file = path.join(folder, name);
        const stat = fs.lstatSync(file);
        assert(!stat.isSymbolicLink(), "依赖不接受链接");
        if (stat.isDirectory()) visit(file, base + name + "/");
        else {
          assert(stat.isFile());
          files.push([base + name, hash(fs.readFileSync(file))]);
        }
      }
    }
    visit(full, "");
    units[name] = { version: spec.version, files: files.length, sha256: canonical(files) };
  }
  // 只允许 npm 自己写入的隐藏索引，其他文件必须来自锁定的依赖。
  for (const rootPath of expected) {
    if (Object.hasOwn(lock.packages, rootPath)) continue;
    const folder = path.join(root, rootPath);
    assert(fs.lstatSync(folder).isDirectory());
    for (const name of fs.readdirSync(folder)) {
      if (name === ".package-lock.json" && rootPath === "node_modules") {
        assert(fs.lstatSync(path.join(folder, name)).isFile());
        continue;
      }
      assert(expected.has(rootPath + "/" + name), "存在未锁定的额外依赖：" + name);
    }
  }
  return { manifest:canonical(manifest), lock:canonical(lock), units };
}

function check(root = vendor) {
  const report = inventory(root);
  assert.deepEqual(report, read(vendor, "integrity.json"),
    "Cordis 运行时与审核清单不一致。请先保留本地改动，再在干净目录准备依赖。");
  return report;
}

function prepare() {
  const modules = path.join(vendor, "node_modules");
  if (fs.existsSync(modules)) return check();
  const expected = read(vendor, "integrity.json");
  assert.equal(canonical(read(vendor, "package.json")), expected.manifest);
  assert.equal(canonical(read(vendor, "package-lock.json")), expected.lock);
  const npm = process.env.npm_execpath || path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
  assert.equal(path.basename(npm), "npm-cli.js", "请使用 npm run prepare:cordis");
  assert(fs.lstatSync(vendor).isDirectory());
  const stage = fs.mkdtempSync(path.join(vendor, ".cordis-"));
  const manifests = ["package.json", "package-lock.json"];
  for (const file of manifests) fs.copyFileSync(path.join(vendor, file), path.join(stage, file), fs.constants.COPYFILE_EXCL);
  const result = spawnSync(process.execPath, [npm, "ci", "--ignore-scripts", "--no-bin-links",
    "--no-audit", "--no-fund", "--omit=optional", "--registry=https://registry.npmjs.org"], {
    cwd:stage, windowsHide:true, stdio:"inherit",
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, "Cordis 安装未完成，未覆盖原目录");
  check(stage);
  assert(!fs.existsSync(modules));
  assert.equal(path.dirname(path.resolve(stage)), vendor);
  fs.renameSync(path.join(stage, "node_modules"), modules);
  for (const file of manifests) fs.unlinkSync(path.join(stage, file));
  fs.rmdirSync(stage);
  return check();
}

if (require.main === module) {
  const result = process.argv.includes("--prepare") ? prepare() : check();
  const units = Object.values(result.units);
  console.log("Cordis 已核对 %d 个包、%d 个文件。", units.length, units.reduce((n, p) => n + p.files, 0));
}
module.exports = { check, inventory };
