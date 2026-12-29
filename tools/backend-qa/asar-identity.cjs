"use strict";
// 只读取存量与候选 ASAR 的声明和入口文本。不 import 或执行包中任何脚本。
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { pathToFileURL } = require("node:url");

async function main() {
  const [rootDir, historical, previous, candidate] = process.argv.slice(2);
  const root = fs.realpathSync.native(rootDir);
  const {extractFile} = await import(pathToFileURL(
    require.resolve("@electron/asar", {paths: [root]})).href);
  const project = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const details = [];
  for (const dir of [historical, previous, candidate].filter(Boolean)) {
    const archive = path.join(dir, "resources", "app.asar");
    const pkg = JSON.parse(extractFile(archive, "package.json").toString("utf8"));
    assert.equal(pkg.name, "chatcoder");
    assert.equal(pkg.main, "electron/main.cjs");
    const entry = extractFile(archive, pkg.main);
    const source = entry.toString("utf8");
    assert(source.includes('requestSingleInstanceLock('));
    assert(source.includes('setAppUserModelId("' + project.build.appId + '")'));
    assert(source.includes('getPath("userData")'));
    assert(!/setPath\(\s*["']userData["']/.test(source));
    const item = {name: pkg.name, version: pkg.version,
      display: pkg.productName || pkg.name,
      mainSha: crypto.createHash("sha256").update(entry).digest("hex")};
    if (dir === candidate) {
      assert.equal(pkg.version, project.version);
      assert(entry.equals(fs.readFileSync(path.join(root, "electron/main.cjs"))));
      assert(source.includes("if (!app.requestSingleInstanceLock())"));
      assert(source.indexOf("requestSingleInstanceLock()") < source.indexOf("createBackendRuntime"));
      assert(source.includes("if (!windowPresented || !mainWindow || mainWindow.isDestroyed())"));
    }
    details.push(item);
  }
  assert(details.every(item => item.display === "chatcoder"));
  const { UUID } = require(require.resolve("builder-util-runtime", {paths:[root]}));
  const guid = project.build.nsis.guid || UUID.v5(project.build.appId,
    UUID.parse("50e065bc-3134-11e6-9bab-38c9862bdaf3"));
  console.log(JSON.stringify({guid, historical:details[0], previous:details[1], candidate:details[2]}));
}
main().catch(e => {console.error(e.message); process.exitCode=1;});
