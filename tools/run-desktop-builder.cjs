"use strict";
// 本机 Node 22.10 的 require(ESM) 尚需显式开关。只作用于本次构建，不修改全局 Node。
function compatibility() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (process.features.require_module || major > 22 || (major === 22 && minor >= 12)) return [];
  if (major === 22 || (major === 20 && minor >= 17)) return ["--experimental-require-module"];
  throw new Error("桌面构建请使用 Node 22.12+；本机亦兼容 22.10");
}
// 根 package.json 的旧资源清单仅供历史验收夹具参考，禁止直接构建成正式安装包。
function beforePack() {
  throw new Error("请使用 npm run dist 或 build-release.ps1 构建 Vue + Rust 正式版。");
}
module.exports = { compatibility, beforePack };
if (require.main === module) {
  console.error("此旧打包入口已停用。请运行 npm run dist（仅目录包：npm run dist:dir）。");
  process.exitCode = 1;
}
