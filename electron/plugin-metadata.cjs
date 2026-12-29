// 只暴露描述性字段，不加载脚本、不检查 entry 文件、不转发原始 manifest。
// 清单来自用户插件目录，独立于内置的静态注册表和 Cordis。
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const LIMIT = 64 * 1024;
const MAX_SCAN = 512;
const MAX_ROWS = 128;

function clean(value, max) {
  if (typeof value !== "string" || value.length > max) return "";
  return value.replace(/[\x00-\x1f\x7f]/g, " ").trim();
}
function metadata(value) {
  const id = clean(value?.id, 120);
  const slot = clean(value?.slot, 80);
  if (!id || !slot || /[\\:]/.test(id) || /[/\\:]/.test(slot)) return null;
  if (id.startsWith("builtin.")) return null;
  return {
    id,
    name: clean(value.name, 120) || id,
    slot,
    description: clean(value.description, 1024),
  };
}

async function plainDirectory(dir) {
  const stat = await fs.lstat(dir);
  return stat.isDirectory() && !stat.isSymbolicLink();
}
async function one(root, dir) {
  const base = path.join(root, dir);
  if (path.dirname(base) !== root || !(await plainDirectory(base))) return null;
  const real = await fs.realpath(base);
  if (path.dirname(real) !== root) return null;
  const file = path.join(real, "plugin.json");
  const info = await fs.lstat(file);
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || info.size > LIMIT) return null;
  const resolved = await fs.realpath(file);
  if (path.dirname(resolved) !== real || path.basename(resolved).toLowerCase() !== "plugin.json") return null;
  const handle = await fs.open(resolved, "r");
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev || opened.size > LIMIT) return null;
    const bytes = Buffer.alloc(opened.size);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length) return null;
    return metadata(JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")));
  } finally {
    await handle.close();
  }
}

async function scanMetadata(home = os.homedir()) {
  const results = [];
  const ids = new Set();
  try {
    const parent = path.join(home, ".chatcoder");
    const dir = path.join(parent, "plugins");
    if (!(await plainDirectory(parent)) || !(await plainDirectory(dir))) return results;
    const root = await fs.realpath(dir);
    const names = [];
    let seen = 0;
    for await (const entry of await fs.opendir(root)) {
      if (++seen > MAX_SCAN) break;
      if (entry.isDirectory() && !entry.isSymbolicLink()) names.push(entry.name);
    }
    // 小批量异步读取；不为每个目录并发启动一次 IO。
    names.sort();
    for (let i = 0; i < names.length && results.length < MAX_ROWS; i += 4) {
      const batch = await Promise.all(names.slice(i, i + 4).map(name => one(root, name).catch(() => null)));
      for (const row of batch) {
        if (!row || ids.has(row.id)) continue;
        ids.add(row.id);
        results.push(row);
        if (results.length === MAX_ROWS) break;
      }
    }
  } catch { /* 目录不存在或不可读，不影响首页 */ }
  return results;
}

let work;
function listUserPluginMetadata() {
  if (!work) work = scanMetadata().finally(() => { work = undefined; });
  return work;
}
module.exports = { listUserPluginMetadata, scanMetadata };
