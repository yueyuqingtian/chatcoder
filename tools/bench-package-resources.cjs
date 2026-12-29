"use strict";
// 使用全新沙盒、伪资源和本地 Electron 创建 win-unpacked；不签名、不发布、不启动安装和用户应用。
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const child = require("node:child_process");
const root = path.resolve(__dirname, "..");

async function drive() {
  const cwd = process.cwd();
  assert(path.basename(cwd).startsWith("chatcoder-package-") && cwd !== root);
  const { build, Platform, Arch } = require("electron-builder");
  const asar = require("@electron/asar");
  const source = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const code = "CHATCODER_FIXTURE_" + crypto.randomBytes(18).toString("hex");
  const write = (name, value) => {
    const out = path.resolve(cwd, name);
    assert(!path.relative(cwd, out).startsWith(".."));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, value);
  };
  const config = structuredClone(source.build);
  assert.equal(config.beforePack,"./tools/run-desktop-builder.cjs");
  assert.throws(() => require("./run-desktop-builder.cjs").beforePack(), /npm run dist/);
  assert.equal(config.afterPack,"./tools/check-desktop-resources.cjs");
  // 仅在合成 fixture 中恢复历史资源守卫，不能通过根目录产出旧正式包。
  config.beforePack = config.afterPack;
  delete config.directories.app;
  delete config.publish;
  config.win = { target: ["dir"], signAndEditExecutable: false };
  delete config.nsis;
  config.directories.output = "staging";
  config.electronVersion = require("electron/package.json").version;
  config.electronDist = path.dirname(require("electron"));
  write("package.json", JSON.stringify({
    name: "chatcoder-synthetic", description: "local QA", version: "0.0.0", author: "qa",
    main: "electron/main.cjs", build: config,
  }));
  const hook = "tools/check-desktop-resources.cjs";
  write(hook, fs.readFileSync(path.join(root, hook)));
  for (const item of [
    "electron/main.cjs", "electron/loading.html", "electron/vendor/gsap.min.js", "CHANGELOG.md",
    "electron/build/icon.png", "server/dist/chatcoder-server/chatcoder-server.exe",
    "server/dist/chatcoder-index-worker/worker.exe", "client/dist/index.html",
    "server/dist/chatcoder-native/chatcoder-server-rs.exe", "server/dist/chatcoder-native/coverage.json",
  ]) write(item, "fixture-resource");
  const canaries = [
    "server/.env", "server/dist/chatcoder-server/.env", "client/dist/.env.production",
    "client/dist/assets/.ENV.LOCAL", "server/dist/chatcoder-index-worker/_internal/.env",
    "server/dist/chatcoder-native/.env", "server/dist/chatcoder-native/unrelated.txt",
    "server/dist/chatcoder-server/nested/.Env.stage/cache.ini",
    "electron/vendor/node_modules/demo/.env.development", "electron/.env.cjs",
    "staging/win-unpacked/resources/server/chatcoder-server/.env",
  ];
  for (const item of canaries) write(item, code);
  const guards = require(path.join(cwd, hook));
  await assert.rejects(guards.beforePack({ packager: { config: {
    extraResources: [{ from: "server/.env", to: "renamed" }],
  } } }), /环境配置/);
  await build({ projectDir: cwd, targets: Platform.WINDOWS.createTarget("dir", Arch.x64), publish: "never" });
  const output = path.join(cwd, "staging", "win-unpacked");
  const resources = path.join(output, "resources");
  const archive = path.join(resources, "app.asar");
  const names = asar.listPackage(archive);
  assert(names.some(n => /electron[\\/]main\.cjs$/.test(n)));
  assert(!names.some(n => /[\\/]\.env/i.test(n)));
  for (const item of ["frontend/index.html", "server/chatcoder-server/chatcoder-server.exe",
    "server/chatcoder-server/worker.exe", "server/chatcoder-native/chatcoder-server-rs.exe",
    "server/chatcoder-native/coverage.json"]) {
    assert.equal(fs.readFileSync(path.join(resources, item), "utf8"), "fixture-resource");
  }
  let count = 0;
  async function visit(folder) {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      assert(!entry.isSymbolicLink() && !/^\.env/i.test(entry.name));
      const filename = path.join(folder, entry.name);
      if (entry.isDirectory()) { await visit(filename); continue; }
      count++;
      let tail = Buffer.alloc(0);
      for await (const data of fs.createReadStream(filename)) {
        const current = Buffer.concat([tail, data]);
        assert(!current.includes(code), "标记进入安装目录");
        tail = current.subarray(-code.length);
      }
    }
  }
  await visit(output);
  const context = { appOutDir: output, packager: { getResourcesDir: () => resources } };
  await guards.afterPack(context);
  // 在额外的假输出目录模拟残留，确认构建钩子会阻断，绝不污染前述已验收的 staging。
  const control = path.join(cwd, "blocked");
  write("blocked/resources/server/.ENV.old", code);
  await assert.rejects(guards.afterPack({ appOutDir: control, packager: context.packager }), /环境配置/);
  const badDir = path.join(cwd, "bad-asar-source");
  write("bad-asar-source/sub/.env", code);
  write("bad-asar-source/main.cjs", "fixture");
  const fake = path.join(cwd, "bad-asar-target");
  fs.mkdirSync(fake);
  await asar.createPackage(badDir, path.join(fake, "app.asar"));
  await assert.rejects(guards.afterPack({ appOutDir: fake, packager: { getResourcesDir: () => fake } }), /环境配置/);
  console.log(JSON.stringify({ stage: "win-unpacked", files: count, asarPaths: names.length,
    syntheticMarkers: canaries.length, leaked: 0, rejected: 3, signed: false, published: false }));
}

if (process.argv[2] === "--fixture") {
  drive().catch(e => { console.error(e); process.exitCode = 1; });
} else {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "chatcoder-package-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PROCESSOR_ARCHITECTURE|PROGRAMFILES|PROGRAMFILES\(X86\))$/i.test(k)));
  Object.assign(env, { HOME: cwd, USERPROFILE: cwd, APPDATA: cwd, LOCALAPPDATA: cwd,
    TMP: cwd, TEMP: cwd, NODE_PATH: path.join(root, "node_modules"), NODE_ENV: "test",
    CSC_IDENTITY_AUTO_DISCOVERY: "false", npm_config_offline: "true" });
  const result = child.spawnSync(process.execPath, [...require("./run-desktop-builder.cjs").compatibility(), __filename, "--fixture"], {
    env, cwd, stdio: "inherit", windowsHide: true, timeout: 180000,
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
