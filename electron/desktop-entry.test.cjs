// 不读取用户数据：使用真实入口和七个注册器，不启动窗口、网络、插件、PTY 或外部进程。
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const registrars = ["main", "desktop-protocol", "window-effects", "desktop-plugins",
  "external-apps", "window-ipc", "desktop-updates", "community-ipc"];

test("桌面主进程入口：首次初始化完整、IPC 唯一、端口更新不读旧值", () => {
  const calls = new Map();
  let ready, onPort;
  const noop = () => {};
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true, getVersion: () => "0.0.0", getPath: () => "qa", commandLine: { appendSwitch: noop },
    requestSingleInstanceLock: () => true,
    whenReady: () => ({ then: (fn) => { ready = fn; } }),
  });
  const ipcMain = Object.assign(new EventEmitter(), {
    handle(key, handler) {
      assert.equal(calls.has(key), false, "IPC 注册重复: " + key);
      calls.set(key, handler);
    },
  });
  const fake = {
    "node:crypto":require("node:crypto"), "./native-operations.cjs":require("./native-operations.cjs"),
    electron: { app, ipcMain, protocol: {registerSchemesAsPrivileged: noop} },
    fs: { mkdirSync: noop, appendFileSync: noop, existsSync: () => false },
    os: { release: () => "10.0.22621" }, path,
    "./plugin-metadata.cjs": {listUserPluginMetadata: async () => []},
    "./pet.cjs": {}, "./microapp-root.cjs": {},
    "./backend-runtime.cjs": { createBackendRuntime: () => ({stop: noop}) },
    "./external-microapps.cjs": {createExternalMicroapps: () => ({stopAll: noop})},
    "./cordis-host.cjs": {createHost: () => ({unload: noop})},
    "./plugin-bridge.cjs": {}, "./pty.cjs": {},
    "./browser-vault.cjs": () => ({registerIpc: noop}),
    "./browser-agent.cjs": () => ({}), "./update-manager.cjs": {createUpdateManager: () => ({})},
    "./community-github.cjs": {},
  };
  const tested = new Set();
  const proc = Object.assign(new EventEmitter(), {
    env: { CHATCODER_PORT: "20481" }, platform: "win32", resourcesPath: "mock",
  });
  function load(id) {
    if (Object.hasOwn(fake, id)) return fake[id];
    const name = path.basename(id, ".cjs");
    assert.ok(registrars.includes(name), "测试中禁止载入外部依赖：" + id);
    const source = fs.readFileSync(path.join(__dirname, name + ".cjs"), "utf8");
    const mod = {exports: {}};
    const body = name === "main" ? source +
      "\nmodule.exports = {setWindow: win => { mainWindow = win; }, markWindowPresented};" : source;
    vm.runInNewContext("(function(){\n" + body + "\n})();", {
      module: mod, __dirname, process: proc, require: load, URL, Buffer,
    }, {filename: name + ".cjs", timeout: 1000});
    tested.add(name);
    if (name !== "desktop-plugins") return mod.exports;
    return host => {
      // 验证 handler 是动态读取，而不是注册时捕获。
      const dynamic = Object.create(host);
      let selected = host.port;
      Object.defineProperty(dynamic, "port", {get: () => selected});
      onPort = port => { selected = port; };
      return mod.exports(dynamic);
    };
  }
  const {setWindow, markWindowPresented} = load("./main.cjs");
  const seen = [];
  app.emit("second-instance");  // 首次建窗之前的交接不能抛错
  setWindow({
    isDestroyed: () => false, isMinimized: () => true, isVisible: () => false,
    restore: () => seen.push("restore"), show: () => seen.push("show"), focus: () => seen.push("focus"),
  });
  app.emit("second-instance");
  assert.deepEqual(seen, []); // 未就绪不能显示空白窗口
  markWindowPresented();
  assert.deepEqual(seen, ["restore", "show", "focus"]);
  markWindowPresented(); // 超时兜底不能重复抢焦点
  assert.equal(seen.length, 3);
  app.emit("second-instance");
  assert.deepEqual(seen.slice(3), ["restore", "show", "focus"]);
  setWindow({isDestroyed: () => true});
  app.emit("second-instance");
  assert.equal(seen.length, 6);
  setWindow(null);
  assert.deepEqual(tested, new Set(registrars));
  assert.equal(typeof ready, "function");
  assert.equal(typeof calls.get("dialog:selectDirectory"), "function");
  assert.equal(typeof calls.get("plugins:list"), "function");
  assert.equal(typeof calls.get("cordis:status"), "function");
  assert.equal(typeof calls.get("microappsExt:list"), "function");
  assert.equal(ipcMain.listenerCount("window:minimize"), 1);
  const port = calls.get("backend:getPort");
  assert.equal(port(), 20481);
  onPort(21481);
  assert.equal(port(), 21481);
  // 注册器持有一个原生锁；另一个窗口 off / 崩溃不能解除仍有请求的窗口。
  const locks = [];
  fake.electron.powerSaveBlocker = {
    start: mode => { assert.equal(mode, "prevent-display-sleep"); locks.push("on"); return 0; },
    stop: id => { assert.equal(id, 0); locks.push("off"); },
  };
  const awake = calls.get("power:setKeepAwake");
  const make = () => ({ sender: Object.assign(new EventEmitter(), { isDestroyed: () => false }) });
  const a = make(), b = make();
  assert.equal(awake(a, true), true);
  assert.equal(awake(b, false), true);
  assert.equal(awake(a, true), true);
  assert.equal(awake(b, true), true);
  assert.equal(a.sender.listenerCount("destroyed"), 1);
  a.sender.emit("did-navigate-in-page");
  assert.equal(a.sender.listenerCount("destroyed"), 1);
  b.sender.emit("render-process-gone");
  assert.equal(b.sender.listenerCount("did-navigate"), 0);
  assert.deepEqual(locks, ["on"]);
  a.sender.emit("did-navigate");
  assert.equal(a.sender.listenerCount("destroyed"), 0);
  assert.deepEqual(locks, ["on", "off"]);
  assert.equal(awake(b, true), true);
  b.sender.emit("destroyed");
  assert.deepEqual(locks, ["on", "off", "on", "off"]);
  assert.equal(awake(a, true), true);
  assert.equal(awake(a, false), false);
  assert.equal(awake(b, true), true);
  assert.equal(awake(a, true), true);
  app.emit("will-quit");
  assert.deepEqual(locks, ["on", "off", "on", "off", "on", "off", "on", "off"]);
});

test("次实例在读取普通用户目录和启动模块前退出；预览先设置隔离目录", () => {
  const source = fs.readFileSync(path.join(__dirname, "main.cjs"), "utf8");
  for (const preview of [false, true]) {
    const steps = [];
    const app = {
      requestSingleInstanceLock: () => { steps.push("lock"); return false; },
      quit: () => steps.push("quit"),
    };
    const proc = {env: {}, argv: preview ? ["--chatcoder-native-preview"] : []};
    const load = id => {
      if (id === "electron") return {app};
      if (id === "path") return path;
      if (id === "./native-preview.cjs") return {create: () => {steps.push("isolated"); return {};}};
      assert.fail("未取得锁不应加载模块：" + id);
    };
    vm.runInNewContext("(function(){\n" + source + "\n})();", {
      process: proc, require: load, __dirname,
    }, {filename: "main.cjs", timeout: 1000});
    assert.deepEqual(steps, preview ? ["isolated", "lock", "quit"] : ["lock", "quit"]);
  }
});
