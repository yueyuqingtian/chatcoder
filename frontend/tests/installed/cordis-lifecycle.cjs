"use strict";
/** 仅限自动生成的计数样例、独立目录和本脚本自己的子进程。无真实用户插件、服务或 npm。 */
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const runtime = require("../../../electron/cordis-host.cjs");
const sample = require("./reading-sample.cjs");
const prefix = "cc-cordis-life-";
const points = ["prepared", "active", "savedOriginal", "committed"];
const name = "@chatcoder-qa/chapter-count";

function isolated(dir) {
  assert.equal(path.dirname(dir), fs.realpathSync(os.tmpdir()));
  assert(path.basename(dir).startsWith(prefix));
  assert.equal(fs.realpathSync(dir), dir);
  const plugins = path.join(dir, "isolated");
  assert.equal(fs.realpathSync(plugins), plugins);
  process.env.CHATCODER_PLUGIN_ROOT = plugins;
  assert.equal(runtime.defaultRoot(), plugins);
  return plugins;
}
async function setup() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  fs.mkdirSync(path.join(dir, "isolated"));
  const plugins = isolated(dir);
  const { pkg, target } = sample(dir, plugins, runtime);
  const host = runtime.createHost();
  await host.install(pkg);
  assert.equal(fs.realpathSync(target), target);
  await check(host, false);
  const file = path.join(pkg, "package.json");
  const meta = JSON.parse(fs.readFileSync(file, "utf8"));
  meta.version = "1.3.0";
  fs.writeFileSync(file, JSON.stringify(meta));
  const module = path.join(pkg, "reading.mjs");
  const updated = fs.readFileSync(module, "utf8").replace("config.unit", "config.unit+'（复核）'");
  fs.writeFileSync(module, updated);
  return { host, dir, plugins, pkg, target, module, updated };
}
async function check(host, upgraded) {
  const rows = host.status();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, name);
  assert.equal(rows[0].status, "loaded", rows[0].error);
  assert.equal(rows[0].version, upgraded ? "1.3.0" : "1.2.3");
  assert.equal(host.listTools().length, 1);
  assert.equal((await host.callTool(name, "chapterCount", { headers: ["山", "海"] })).text,
    upgraded ? "2章（复核）" : "2章");
}

function observe(plugins, callback) {
  const rename = fs.renameSync;
  fs.renameSync = (from, to, ...args) => {
    assert(from.startsWith(plugins + path.sep) && to.startsWith(plugins + path.sep));
    let point;
    if (path.basename(to) === "install.json") point = "prepared";
    if (path.basename(from) === "incoming" && path.dirname(to) === plugins) point = "active";
    if (path.basename(to) === "previous") point = "savedOriginal";
    if (path.basename(to).startsWith("saved-")) point = "committed";
    if (path.basename(to) === "registry.json") point = "registry";
    if (path.basename(to).startsWith("removed-")) point = "removed";
    if (point) callback(point, false);
    const result = rename(from, to, ...args);
    if (point) callback(point, true);
    return result;
  };
  return () => { fs.renameSync = rename; };
}

async function abrupt(point) {
  assert(points.includes(point));
  const { host, dir, plugins, pkg } = await setup();
  observe(plugins, (stage, after) => {
    if (stage === point && after) {
      fs.writeSync(1, JSON.stringify(dir) + "\n");
      process.exit(73);
    }
  });
  await host.install(pkg);
  assert.fail("没有发生预期中断：" + point);
}
async function recover(point) {
  const child = spawnSync(process.execPath, [__filename, "--interrupt", point],
    { windowsHide: true, encoding: "utf8", timeout: 20000 });
  assert.equal(child.status, 73, child.stderr);
  const dir = JSON.parse(child.stdout.trim());
  isolated(dir);
  const host = runtime.createHost();
  await host.load();
  await check(host, point === "committed");
  await host.load();
  await check(host, point === "committed");
  await host.unload();
}

async function failures() {
  const { host, plugins, pkg, target, module, updated } = await setup();
  for (const point of points) {
    const stop = observe(plugins, (stage, after) => {
      if (stage === point && !after) throw Error("模拟切换失败：" + stage);
    });
    try { await assert.rejects(host.install(pkg), /模拟切换失败/); }
    finally { stop(); }
    assert.equal(fs.realpathSync(target), target);
    await check(host, false);
    await host.load();
    await check(host, false);
  }
  const cp = fs.promises.cp;
  fs.promises.cp = async (from, to) => {
    assert.equal(from, pkg);
    assert(to.startsWith(plugins + path.sep));
    throw Error("模拟复制失败");
  };
  try { await assert.rejects(host.install(pkg), /模拟复制失败/); }
  finally { fs.promises.cp = cp; }
  await check(host, false);
  for (const broken of [
    "export default { apply(){ throw Error('测试启动失败') } };",
    "export const x=1;",
  ]) {
    fs.writeFileSync(module, broken);
    await assert.rejects(host.install(pkg));
    await check(host, false);
    await host.load();
    await check(host, false);
  }
  fs.writeFileSync(module, updated);
  await host.install(pkg);
  await check(host, true);
  await host.load();
  await check(host, true);
  await host.unload();
}
async function closeDuringUpdate() {
  const { host, plugins, pkg } = await setup();
  let signal, resume;
  const ready = new Promise(resolve => { signal = resolve; });
  const gate = new Promise(resolve => { resume = resolve; });
  const cp = fs.promises.cp;
  fs.promises.cp = async function(from, to, ...args) {
    assert.equal(from, pkg);
    assert(to.startsWith(plugins + path.sep));
    await cp(from, to, ...args);
    signal();
    await gate;
  };
  try {
    const active = host.install(pkg);
    await ready;
    await check(host, false);
    const queued = host.setEnabled(name, false);
    await host.unload();
    resume();
    const results = await Promise.allSettled([active, queued]);
    assert.deepEqual(results.map(row => row.status), ["rejected", "rejected"]);
  } finally { fs.promises.cp = cp; }
  assert.deepEqual(host.status(), []);
  assert.deepEqual(host.listTools(), []);
  await host.load();
  await check(host, false);
  await host.unload();
}
async function togglesAndArchive() {
  const { host, dir, pkg, plugins } = await setup();
  const states = Array.from({length: 24}, (_, i) => i % 2 === 1);
  const rows = await Promise.all(states.map(value => host.setEnabled(name, value)));
  assert.deepEqual(rows.map(row => row.status), states.map(x => x ? "loaded" : "disabled"));
  await check(host, false);
  const source = path.join(dir, "package");
  const archive = path.join(dir, "reading.tgz");
  fs.cpSync(pkg, source, { recursive: true, force: false, errorOnExist: true });
  const tar = spawnSync("tar", ["-czf", archive, "package"], {cwd:dir, windowsHide:true, timeout:15000});
  assert.equal(tar.status, 0, String(tar.error || tar.stderr));
  await host.setEnabled(name, false);
  assert.equal((await host.install(archive)).status, "disabled");
  assert.equal(host.listTools().length, 0);
  await host.load();
  assert.equal(host.status()[0].status, "disabled");
  await host.setEnabled(name, true);
  await check(host, true);
  const registry = path.join(plugins, "registry.json");
  const original = fs.readFileSync(registry);
  fs.writeFileSync(registry, '{"disabled":');
  await assert.rejects(host.setEnabled(name, false), /启停记录/);
  assert.equal(fs.readFileSync(registry, "utf8"), '{"disabled":');
  await check(host, true);
  fs.writeFileSync(registry, original);
  await host.uninstall(name);
  assert.deepEqual(host.listTools(), []);
  await host.load();
  assert.deepEqual(host.status(), []);
  await host.unload();
}
const removalPoints = ["prepared", "savedOriginal", "registry", "removed"];

async function interruptRemoval(point) {
  assert(removalPoints.includes(point));
  const { host, dir, plugins } = await setup();
  await host.setEnabled(name, false);
  observe(plugins, (stage, after) => {
    if (stage === point && after) {
      fs.writeSync(1, JSON.stringify(dir) + "\n");
      process.exit(73);
    }
  });
  await host.uninstall(name);
  assert.fail("没有发生预期卸载中断：" + point);
}
async function recoverRemoval(point) {
  const child = spawnSync(process.execPath, [__filename, "--remove", point],
    { windowsHide: true, encoding: "utf8", timeout: 20000 });
  assert.equal(child.status, 73, child.stderr);
  const dir = JSON.parse(child.stdout.trim());
  const plugins = isolated(dir);
  const host = runtime.createHost();
  for (let i = 0; i < 2; i++) {
    await host.load();
    const disabled = JSON.parse(fs.readFileSync(path.join(plugins, "registry.json"), "utf8")).disabled;
    assert.deepEqual(disabled, point === "removed" ? [] : [name]);
    assert.deepEqual(host.status().map(row => row.status), point === "removed" ? [] : ["disabled"]);
    assert.deepEqual(host.listTools(), []);
  }
  if (point !== "removed") {
    await host.setEnabled(name, true);
    await check(host, false);
  }
  await host.unload();
}
async function localModuleStartup() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  fs.mkdirSync(path.join(dir, "isolated"));
  const plugins = isolated(dir);
  const { pkg } = sample(dir, plugins, runtime);
  const chooseSubpath = sample.useLocalModule(pkg);
  const host = runtime.createHost();
  await host.install(pkg);
  await check(host, false);
  chooseSubpath();
  await host.install(pkg);
  await check(host, false);
  await host.unload();
  const fresh = runtime.createHost();
  const opening = fresh.load();
  const snapshot = fresh.readStatus();
  assert.deepEqual(fresh.status(), []);
  const loaded = await snapshot;
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].status, "loaded");
  await opening;
  await check(fresh, false);
  await fresh.setEnabled(name, false);
  await fresh.unload();
  const registry = path.join(plugins, "registry.json");
  const original = fs.readFileSync(registry);
  fs.writeFileSync(registry, "{");
  const unavailable = runtime.createHost();
  const results = await Promise.allSettled([unavailable.load(), unavailable.readStatus()]);
  assert.deepEqual(results.map(row => row.status), ["rejected", "rejected"]);
  assert.deepEqual(unavailable.listTools(), []);
  fs.writeFileSync(registry, original);
  await unavailable.load();
  const rows = await unavailable.readStatus();
  assert.equal(rows[0].status, "disabled");
  assert.deepEqual(unavailable.listTools(), []);
  await unavailable.unload();
}
async function suite() {
  if (process.argv[2] === "--remove") return interruptRemoval(process.argv[3]);
  if (process.argv[2] === "--interrupt") return abrupt(process.argv[3]);
  await failures();
  await closeDuringUpdate();
  await togglesAndArchive();
  await localModuleStartup();
  for (const point of points) await recover(point);
  for (const point of removalPoints) await recoverRemoval(point);
  console.log(JSON.stringify({ localNamedEntries: 2, startupSnapshot: true, archive: true, removalPoints, startupFailures: 2, abrupt: points, toggles: 24,
    closeWhilePending: true, diskFailures: points.length + 1, oldRetained: true, registryPreserved: true }));
}
suite().catch(error => {console.error(error); process.exitCode = 1;});
