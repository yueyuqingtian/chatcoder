"use strict";
/**
 * 单个插件的目录切换。先在同卷隔离目录准备和检查，在新路径启动；
 * 成功标记是整个事务目录的同卷改名。进程在它之前退出时，下次加载先还原旧目录。
 * 不重用已经 import 过的模块 URL；首次安装和原有插件目录名不变。
 */
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const storeName = ".chatcoder-cordis-state";
const receipt = "install.json";
const pending = /^pending-[a-zA-Z0-9]{6}$/;
const imported = new Set();

function exists(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}
function direct(parent, child) {
  const target = path.resolve(parent, child);
  if (path.dirname(target) !== parent || path.basename(target) !== child ||
      /[\\/:]/.test(child) || /[ .]$/.test(child)) throw Error("无法确认插件目录，请核对安装位置。");
  return target;
}
function plain(dir) {
  if (!fs.lstatSync(dir).isDirectory()) throw Error("插件目录不是普通目录，请核对安装位置。");
}
function check(dir, name) {
  plain(dir);
  const file = direct(dir, "package.json");
  if (!fs.lstatSync(file).isFile() || JSON.parse(fs.readFileSync(file, "utf8")).name !== name) {
    throw Error("安装位置已被占用或插件名称已变化，未替换其他目录。");
  }
}
function remember(dir) {
  imported.add(path.resolve(dir));
}

function transaction(root, folder, data) {
  const { name, release, prior } = data;
  if (data.format !== 1 || typeof name !== "string" || !name || typeof release !== "string" ||
      (prior !== null && typeof prior !== "string") || prior === release) throw Error("切换记录不完整。");
  const active = direct(root, release);
  const old = prior && direct(root, prior);
  const backup = direct(folder, "previous");
  const next = direct(folder, "incoming");
  const archive = direct(path.dirname(folder), path.basename(folder).replace(/^pending-/, "saved-"));
  let saved = false;
  function promote() {
    if (exists(active)) throw Error("插件安装位置已变化，请重新读取。");
    check(next, name);
    fs.renameSync(next, active);
  }
  function commit() {
    check(active, name);
    if (old) {
      check(old, name);
      fs.renameSync(old, backup);
    }
    if (exists(archive)) throw Error("该保留目录已存在。");
    fs.renameSync(folder, archive);
    saved = true;
  }
  function rollback() {
    if (saved || !exists(folder)) return;
    if (exists(active) && !exists(next)) {
      check(active, name);
      fs.renameSync(active, next);
    }
    if (old && exists(backup)) {
      if (exists(old)) throw Error("原目录已被占用，旧版保留在 " + backup);
      check(backup, name);
      fs.renameSync(backup, old);
    } else if (old) check(old, name);
    if (old || exists(next)) {
      const retired = direct(path.dirname(folder), path.basename(folder).replace(/^pending-/, "aborted-"));
      if (exists(retired)) throw Error("中断记录已存在，请核对 " + folder);
      fs.renameSync(folder, retired);
    } else throw Error("插件切换状态不明确，请核对 " + folder);
  }
  return { promote, commit, rollback, active, backup: old && path.join(archive, "previous") };
}

function prepareFolder(root) {
  fs.mkdirSync(root, { recursive: true });
  plain(root);
  const state = direct(root, storeName);
  if (!exists(state)) fs.mkdirSync(state);
  plain(state);
  return fs.mkdtempSync(path.join(state, "pending-"));
}
function persist(folder, data) {
  const tmp = direct(folder, "draft.json");
  fs.writeFileSync(tmp, JSON.stringify(data), { encoding: "utf8", flag: "wx", flush: true });
  fs.renameSync(tmp, direct(folder, receipt));
}

// 只恢复升级或卸载中断前真实存在的副本，不能依据记录直接删除目录。
function restoreRemoval(root, folder, data, registry) {
  const { prior, name, disabled } = data;
  if (data.format !== 1 || typeof prior !== "string" || typeof disabled !== "boolean" ||
      typeof name !== "string" || !name) throw Error("卸载记录不完整。");
  const active = direct(root, prior);
  const old = direct(folder, "previous");
  if (exists(old)) {
    if (exists(active)) throw Error("原目录已占用，原插件保留在 " + old);
    check(old, name);
    // 先恢复原有停用标记，避免崩溃后意外启用。
    if (disabled) {
      const current = registry.read(root);
      if (!current.disabled.includes(name)) {
        registry.write(root, { ...current, disabled: [...current.disabled, name].sort() });
      }
    }
    fs.renameSync(old, active);
  } else check(active, name);
  const stopped = direct(path.dirname(folder), path.basename(folder).replace(/^pending-/, "aborted-"));
  if (exists(stopped)) throw Error("卸载记录已存在，请核对 " + folder);
  fs.renameSync(folder, stopped);
}

function remove(location, dir, name, registry) {
  const root = path.resolve(location);
  const prior = path.basename(dir);
  const active = direct(root, prior);
  check(active, name);
  const current = registry.read(root);
  const folder = prepareFolder(root);
  const data = { format: 1, operation: "remove", prior, name, disabled: current.disabled.includes(name) };
  persist(folder, data);
  const retired = direct(path.dirname(folder), path.basename(folder).replace(/^pending-/, "removed-"));
  try {
    fs.renameSync(active, direct(folder, "previous"));
    if (data.disabled) {
      registry.write(root, { ...current, disabled: current.disabled.filter(item => item !== name) });
    }
    if (exists(retired)) throw Error("卸载记录已存在。");
    fs.renameSync(folder, retired);
  } catch (e) {
    restoreRemoval(root, folder, data, registry);
    throw e;
  }
  // 只清理这次明确卸载且刚完成退役的副本；不自动清理上次升级所留旧版或其他历史记录。
  return () => {
    const previous = direct(retired, "previous");
    plain(retired);
    check(previous, name);
    fs.rmSync(previous, { recursive: true });
  };
}

function recover(location, registry) {
  const root = path.resolve(location);
  const state = direct(root, storeName);
  if (!exists(state)) return;
  plain(state);
  for (const key of fs.readdirSync(state)) {
    if (!pending.test(key)) continue;
    const dir = direct(state, key);
    const manifest = direct(dir, receipt);
    try {
      plain(dir);
      if (!exists(manifest)) continue; // 准备阶段中断，未切换任何正式目录。
      if (!fs.lstatSync(manifest).isFile()) throw Error("不完整的切换记录。");
      const data = JSON.parse(fs.readFileSync(manifest, "utf8"));
      if (data.operation === "remove") restoreRemoval(root, dir, data, registry);
      else transaction(root, dir, data).rollback();
    } catch (e) {
      throw Error("插件切换待恢复，请保留 " + dir + " 并核对原目录：" + e.message);
    }
  }
}

async function prepare(location, source, pkg, base, previous, installDependencies) {
  const root = path.resolve(location);
  const initial = direct(root, base);
  const prior = previous ? path.basename(previous) : null;
  if (prior) check(direct(root, prior), pkg.name);
  if (!prior && exists(initial)) throw Error("目录已被占用，未替换，请核对原插件。");
  const release = prior || imported.has(initial) ? base + "~" + randomUUID() : base;
  const folder = prepareFolder(root);
  const next = direct(folder, "incoming");
  const relative = path.relative(path.resolve(source), next);
  if (!path.isAbsolute(relative) && !relative.startsWith(".." + path.sep)) {
    throw Error("请选择独立的插件源目录。");
  }
  await fs.promises.cp(source, next, { recursive: true, errorOnExist: true, force: false });
  check(next, pkg.name);
  if (Object.keys(pkg.dependencies || {}).length && !exists(path.join(next, "node_modules"))) {
    await installDependencies(next);
  }
  const data = { format: 1, name: pkg.name, release, prior };
  persist(folder, data);
  return transaction(root, folder, data);
}

module.exports = { prepare, recover, remember, remove };
