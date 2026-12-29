/**
 * dsh 第三方插件宿主（plan-20261017-side-session 第 12 点，按用户收窄的范围：只兼容第三方插件协议）。
 *
 * 协议依据（对照 DeepSeek Harness 源码核实）：
 *   - 插件是 npm 包，`package.json` 含 `name`、`version`；
 *   - 宿主（host）半：`dsh.bundle.patch` 为一个或有序列表的 Cordis 组合文件（YAML，相对包根）；
 *   - 客户端（client）半：`dsh.client = { platform: 'web', inject?, immediately? }`，配套 `exports["./client"]`；
 *     本软件运行宿主半；客户端半依赖 dsh 自己的 slot / boot 体系，不在此运行，状态里明确标注；
 *   - `dsh.profile.bundles` 是 dsh profile 自身的层列表，第三方包无需声明；
 *   - `dsh.manifestVersion` 在 dsh 中不存在（历史字段），这里仅保留可选兼容；
 *   - 组合文件中的 `name` 为插件模块（相对路径或包名，包名从插件目录的 node_modules 解析）。
 *
 * 运行时：vendor/ 下的 Cordis 4.0.4 及其 loader / include 插件（MIT，原样拷贝，见 vendor/README.md），
 * 与 dsh 的加载语义一致（`inject`、`insert`、`!!js` 表达式等由 Cordis 负责）。
 * 每个插件包使用独立的根 Context，单个包失败只影响它自己。
 *
 * 安装目录：`~/.chatcoder/plugins/<包名安全化>/`；启停状态记录在同目录的 `registry.json`。
 */
const fs = require("fs");
const path = require("path");
const os = require("os");
const { pathToFileURL } = require("url");
const { spawn } = require("child_process");
const lifecycle = require("./cordis-install.cjs");

/** 本软件实现的 dsh 协议版本：插件 `engines.dsh` 不满足时拒绝安装 */
const HOST_DSH_VERSION = "0.2.0-rc.2";
/** 支持的清单格式版本（`dsh.manifestVersion`，dsh 已无此字段，仅兼容旧包） */
const MANIFEST_VERSION = 1;
const VENDOR_DIR = path.join(__dirname, "vendor", "node_modules");
const REGISTRY_FILE = "registry.json";
const TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;
const TOOL_RISKS = new Set(["low", "medium", "high"]);

function defaultRoot() {
  return process.env.CHATCODER_PLUGIN_ROOT || path.join(os.homedir(), ".chatcoder", "plugins");
}

/** 懒加载 vendor 的 Cordis 运行时（同一进程只加载一次）。 */
let runtimePromise = null;
function loadRuntime() {
  if (!runtimePromise) {
    const url = (rel) => pathToFileURL(path.join(VENDOR_DIR, rel)).href;
    runtimePromise = Promise.all([
      import(url("@deepseek-ai/cordis/lib/index.js")),
      import(url("@deepseek-ai/cordis-plugin-loader/lib/index.js")),
      import(url("@deepseek-ai/cordis-plugin-include/lib/index.js")),
    ]).then(([cordis, loader, include]) => ({
      Context: cordis.Context,
      Loader: loader.default || loader.Loader,
      Include: include.default || include.Include,
    }));
  }
  return runtimePromise;
}

function semver() {
  return require(path.join(VENDOR_DIR, "semver"));
}

/**
 * 找出组合文件中声明了 inject、但宿主与插件根上下文都不提供的服务名（插件会因此不会运行）。
 * 只做静态检查（解析组合文件 + 检查根上下文上的服务），不依赖 loader 的内部结构。
 * 局限：由同一插件包内其它插件提供的服务，在根上下文上不可见，会被报告为缺失。
 */
function findMissingServices(patchFiles, ctx) {
  const yaml = require(path.join(VENDOR_DIR, "js-yaml"));
  const required = new Set();
  const ids = new Set();
  const visit = (node) => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== "object") return;
    if (typeof node.id === "string") ids.add(node.id);
    const inj = node.inject;
    if (typeof inj === "string") required.add(inj);
    else if (Array.isArray(inj)) inj.forEach((n) => typeof n === "string" && required.add(n));
    if (node.insert) visit(node.insert);
  };
  for (const file of patchFiles) {
    try {
      // 组合文件中的 !!js 表达式不在此求值，只读取声明结构
      visit(yaml.load(fs.readFileSync(file, "utf-8"), { schema: yaml.JSON_SCHEMA }));
    } catch {
      // 解析失败会在加载阶段以插件错误的形式报告，这里不重复
    }
  }
  return [...required].filter((n) => !ids.has(n) && ctx[n] === undefined).sort();
}

/** 包名 → 安装目录名（scope 与分隔符替换为双下划线，避免路径穿越） */
function safeDirName(pkgName) {
  return String(pkgName).replace(/^@/, "").replace(/[\\/]+/g, "__").replace(/[^A-Za-z0-9._-]/g, "_");
}

/**
 * 校验 dsh 第三方插件的包清单，返回组合文件的绝对路径列表。
 * 任一项不满足都抛出中文错误，安装与加载共用同一套规则。
 */
function validatePackage(pkg, dir) {
  if (!pkg || typeof pkg !== "object") throw new Error("package.json 不是有效的对象");
  if (typeof pkg.name !== "string" || !pkg.name.trim()) throw new Error("package.json 缺少 name");
  if (typeof pkg.version !== "string" || !pkg.version.trim()) throw new Error("package.json 缺少 version");

  const range = pkg.engines && pkg.engines.dsh;
  if (range !== undefined) {
    if (typeof range !== "string" || !semver().validRange(range)) {
      throw new Error(`engines.dsh 不是有效的版本范围：${range}`);
    }
    if (!semver().satisfies(HOST_DSH_VERSION, range, { includePrerelease: true })) {
      throw new Error(`插件要求 dsh ${range}，本软件兼容 dsh ${HOST_DSH_VERSION}`);
    }
  }

  const dsh = pkg.dsh || {};
  if (dsh.manifestVersion !== undefined && dsh.manifestVersion !== MANIFEST_VERSION) {
    throw new Error(`不支持的插件清单版本 ${dsh.manifestVersion}（本软件支持 ${MANIFEST_VERSION}）`);
  }

  const patch = dsh.bundle && dsh.bundle.patch;
  if (patch === undefined) throw new Error("缺少 dsh.bundle.patch（Cordis 组合文件）");
  const list = Array.isArray(patch) ? patch : [patch];
  if (list.length === 0) throw new Error("dsh.bundle.patch 不能为空");
  const root = path.resolve(dir);
  return list.map((rel) => {
    if (typeof rel !== "string" || !rel.trim()) throw new Error("dsh.bundle.patch 含无效路径");
    const abs = path.resolve(root, rel);
    if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error(`组合文件超出插件目录：${rel}`);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`找不到组合文件：${rel}`);
    return abs;
  });
}

function readPackage(dir) {
  const file = path.join(dir, "package.json");
  if (!fs.existsSync(file)) throw new Error("目录中没有 package.json");
  return JSON.parse(fs.readFileSync(file, "utf-8"));
}

/**
 * 读取并校验 `dsh.client`（dsh 的客户端半声明）。
 * dsh 的合法形态：`{ platform: 'web', inject?: string[], immediately?: boolean }`，
 * 且必须配套 `exports["./client"]`（字符串或带字符串 default 的对象）。
 * 返回 null 表示该包没有客户端模块；声明不合法时抛错，与 dsh 的安装期校验一致。
 */
function readClientDecl(pkg) {
  const decl = pkg && pkg.dsh && pkg.dsh.client;
  if (decl === undefined) return null;
  if (!decl || typeof decl !== "object" || Array.isArray(decl)) throw new Error("dsh.client 必须是对象");
  if (typeof decl.platform !== "string" || !decl.platform.trim()) {
    throw new Error("dsh.client.platform 缺失（dsh 当前只支持 web）");
  }
  if (decl.inject !== undefined && (!Array.isArray(decl.inject) || decl.inject.some((n) => typeof n !== "string"))) {
    throw new Error("dsh.client.inject 必须是字符串数组");
  }
  if (decl.immediately !== undefined && typeof decl.immediately !== "boolean") {
    throw new Error("dsh.client.immediately 必须是布尔值");
  }
  const exp = pkg.exports && pkg.exports["./client"];
  const hasExport = typeof exp === "string" || Boolean(exp && typeof exp === "object" && typeof exp.default === "string");
  if (!hasExport) throw new Error('dsh.client 需要配套 exports["./client"]（客户端模块入口）');
  return {
    platform: decl.platform,
    inject: Array.isArray(decl.inject) ? decl.inject : [],
    immediately: Boolean(decl.immediately),
  };
}

function listPackageDirs(root) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(root, d.name, "package.json")))
    .map((d) => path.join(root, d.name))
    .sort();
}

function readRegistry(root) {
  const file = path.join(root, REGISTRY_FILE);
  if (!fs.existsSync(file)) return { disabled: [] };
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (data && Array.isArray(data.disabled) && data.disabled.every(item => typeof item === "string")) return data;
  } catch { /* 禁用状态不明时保留原记录，不按全启用处理。 */ }
  throw Error("插件启停记录读取失败，请先核对 " + file);
}

function writeRegistry(root, registry) {
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, REGISTRY_FILE);
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(registry, null, 2), "utf-8");
  fs.renameSync(tmp, file);
}

/** 工具执行结果统一为 { text, data }：字符串直接作为文本，对象若带 text 则保留，其余序列化为 JSON。 */
function normalizeToolResult(out) {
  if (typeof out === "string") return { text: out };
  if (out && typeof out === "object" && typeof out.text === "string") return { text: out.text, data: out.data };
  return { text: JSON.stringify(out === undefined ? null : out) };
}

/** Cordis 没有可用的内部 ESM loader 时，裸模块名默认相对 loader 自身解析。
 * 对安装包自带依赖，优先查插件自己的 node_modules，保留相对路径和 cordis: 的原解析。
 * 兼容直接导出、明确子路径的 import/default 条件及 Node 默认的 CommonJS 入口。
 */
function installedEntry(dir, name) {
  const match = /^(?:(@[a-zA-Z0-9_.-]+)\/)?([a-zA-Z0-9_-][a-zA-Z0-9_.-]*)(?:\/([a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*))?$/.exec(name);
  if (!match) return;
  const folder = path.resolve(dir, "node_modules", match[1] || "", match[2]);
  const manifest = path.join(folder, "package.json");
  if (!fs.existsSync(manifest)) return;
  const pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
  const key = match[3] ? "./" + match[3] : ".";
  let item = pkg.exports;
  if (item && typeof item === "object" && !Array.isArray(item) && Object.keys(item).some(k => k.startsWith("."))) {
    item = item[key];
  } else if (key !== ".") item = undefined;
  while (item && typeof item === "object" && !Array.isArray(item)) {
    const condition = Object.keys(item).find(k => k === "node" || k === "import" || k === "default");
    item = condition && item[condition];
  }
  const file = typeof item === "string" && item.startsWith("./")
    ? path.resolve(folder, item)
    : require("node:module").createRequire(path.join(path.resolve(dir), "package.json")).resolve(name);
  if (!path.isAbsolute(file) || !file.startsWith(folder + path.sep) || !fs.statSync(file).isFile()) {
    throw Error("找不到插件的本地依赖入口：" + name);
  }
  return pathToFileURL(file).href;
}

function createHost(options = {}) {
  const log = options.log || (() => {});
  const logErr = options.logErr || log;
  const sendToRenderer = options.sendToRenderer || (() => {});

  /** 已加载（或失败、停用）的插件包状态，供设置页展示；_fibers 仅内部用于卸载。 */
  let loaded = [];
  const registryIO = { read: readRegistry, write: writeRegistry };
  let generation = 0;
  let queue = Promise.resolve();
  function serialize(operation) {
    const started = generation;
    const guard = () => {
      if (started !== generation) throw Error("插件宿主已关闭，未提交新的操作。");
    };
    const task = queue.then(() => { guard(); return operation(guard); });
    queue = task.then(() => {}, () => {});
    return task;
  }
  // 桌面启动不阻塞建窗，但首个目录 IPC 需要等待正在加载的快照。
  let opening = null;
  let openError = null;
  function open(root) {
    const task = serialize(guard => load(root, guard));
    opening = task;
    task.then(() => {
      if (task === opening) { opening = null; openError = null; }
    }, error => {
      if (task === opening) { opening = null; openError = error; }
    });
    return task;
  }

  async function readStatus() {
    if (opening) await opening;
    if (openError) throw openError;
    return status();
  }

  function emit(st, channel, data) {
    if (st._pending) st._pending.push([channel, data]);
    else if (loaded.includes(st)) sendToRenderer(channel, data);
  }
  function activate(st) {
    const messages = st._pending || [];
    st._pending = null;
    if (st.status === "loaded") for (const [channel, data] of messages) {
      try { sendToRenderer(channel, data); } catch { /* 窗口可能刚刚关闭。 */ }
    }
  }

  /** 注入给插件的宿主服务（服务名 chatcoderHost）：界面通知与消息推送。 */
  function hostServices(st) {
    const pluginName = st.name;
    return {
      name: pluginName,
      notify(message, level = "info") {
        emit(st, "cordis:notify", { plugin: pluginName, level, message: String(message) });
      },
      send(channel, payload) {
        emit(st, "cordis:message", { plugin: pluginName, channel: String(channel), payload });
      },
      /** 注册一个模型可调用的工具（经连接器「第三方插件」暴露给 Agent）。
       *  spec: { name, description, parameters (JSON Schema), risk: low|medium|high, execute(args) => string | {text, data} }
       *  返回注销函数。风险默认 medium（需要审批），与内置 MCP 工具的默认一致。 */
      registerTool(spec) {
        if (!spec || typeof spec !== "object") throw new Error("registerTool 需要传入对象");
        const name = String(spec.name || "");
        if (!TOOL_NAME_RE.test(name)) throw new Error(`工具名不合法：${name}（需字母开头，仅含字母、数字与下划线，最长 48）`);
        if (typeof spec.execute !== "function") throw new Error(`工具 ${name} 缺少 execute 函数`);
        const bucket = st._tools;
        bucket.set(name, {
          name,
          description: String(spec.description || name),
          parameters: spec.parameters && typeof spec.parameters === "object" ? spec.parameters : { type: "object", properties: {} },
          risk: TOOL_RISKS.has(spec.risk) ? spec.risk : "medium",
          execute: spec.execute,
        });
        const token = bucket.get(name);
        return () => { if (bucket.get(name) === token) bucket.delete(name); };
      },
    };
  }

  /** 当前已注册的全部工具（供桥接层给连接器列出）。 */
  function listTools() {
    const out = [];
    for (const st of loaded) {
      if (st.status !== "loaded") continue;
      const plugin = st.name;
      for (const t of st._tools.values()) {
        out.push({ plugin, name: t.name, description: t.description, parameters: t.parameters, risk: t.risk });
      }
    }
    return out;
  }

  /** 执行一个插件工具；插件抛错原样返回给调用方（由桥接层转为工具错误）。 */
  async function callTool(plugin, name, args) {
    const tool = loaded.find(st => st.status === "loaded" && st.name === String(plugin))?._tools.get(String(name));
    if (!tool) throw new Error(`插件工具不存在：${plugin}/${name}`);
    return normalizeToolResult(await tool.execute(args && typeof args === "object" ? args : {}));
  }


  async function loadPackage(dir, registry) {
    const dirName = path.basename(dir);
    const st = { id: dirName, dir: dirName, name: dirName, version: null, description: "", status: "loading", error: null, warnings: [], hasClient: false, clientPlatform: null, _fibers: [] };
    st._tools = new Map();
    st._pending = [];
    try {
      const pkg = readPackage(dir);
      st.name = pkg.name || dirName;
      st.version = pkg.version || null;
      st.description = typeof pkg.description === "string" ? pkg.description : "";
      const patches = validatePackage(pkg, dir);
      // 客户端半只做识别与告知：它依赖 dsh 自己的 slot / boot 体系，本软件不运行它
      const client = readClientDecl(pkg);
      st.hasClient = Boolean(client);
      st.clientPlatform = client ? client.platform : null;
      if (client) {
        st.warnings.push(
          `含 dsh 客户端模块（platform: ${client.platform}）：本软件只运行其宿主半，dsh 的界面扩展不会显示；命令与工具不受影响。`,
        );
      }
      if (registry.disabled.includes(st.name)) {
        st.status = "disabled";
        return st;
      }
      lifecycle.remember(dir);
      const { Context, Loader, Include } = await loadRuntime();
      const ctx = new Context();
      ctx.baseUrl = pathToFileURL(dir + path.sep).href;
      ctx.provide("chatcoderHost", hostServices(st));
      const loader = ctx.plugin(Loader, { baseUrl: ctx.baseUrl });
      st._fibers.push(loader);
      await loader;
      const trees = [];
      // 手动挂接的 Include 不是 loader 根目录的子项；只等待 loader.await 会漏掉其导入失败。
      class CheckedInclude extends Include {
        constructor(context, config) {
          super(context, config);
          trees.push(this);
        }
        import(name, stack) {
          const local = typeof name === "string" && installedEntry(dir, name);
          return local ? import(local) : super.import(name, stack);
        }
      }
      for (const abs of patches) {
        const fiber = ctx.plugin(CheckedInclude, { path: pathToFileURL(abs).href, initial: [] });
        st._fibers.push(fiber);
        await fiber;
      }
      await ctx.loader.await();
      for (const tree of trees) {
        await tree.await();
        for (const entry of tree.entries()) {
          if (entry.disabled) continue;
          if (!entry.fiber) throw Error("未载入插件模块：" + entry.options.name);
          await entry.fiber.await();
        }
      }
      const missing = findMissingServices(patches, ctx);
      if (missing.length) st.warnings.push(`缺少服务：${missing.join("、")}（依赖它们的插件功能不会生效）`);
      st.status = "loaded";
      log(`[cordis] 已加载插件 ${st.name}@${st.version}`);
    } catch (e) {
      st.status = "failed";
      await dispose([st]);
      st.error = String(e && e.message ? e.message : e);
      logErr(`[cordis] 插件 ${st.name}（${dirName}）加载失败：${st.error}`);
    }
    return st;
  }

  /** 释放旧实例只影响各自注册的工具；晚到清理不得清掉新实例的同名工具。 */
  async function dispose(items) {
    for (const st of items.slice().reverse()) {
      st._pending = null;
      st._tools.clear();
      for (const fiber of st._fibers.splice(0).reverse()) {
        try { await fiber.dispose(); }
        catch (e) { logErr(`[cordis] 卸载 ${st.name} 失败：${e && e.message}`); }
      }
    }
  }
  function unload() {
    generation++;
    opening = openError = null;
    const old = loaded;
    loaded = [];
    const cleanup = dispose(old);
    queue = Promise.all([queue, cleanup]).then(() => {});
    return cleanup;
  }
  function publish(st) {
    const old = loaded.filter(item => item.name === st.name);
    loaded = [...loaded.filter(item => item.name !== st.name), st].sort((a,b) =>
      a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0);
    activate(st);
    return dispose(old);
  }
  async function load(root, guard) {
    lifecycle.recover(root, registryIO);
    const registry = readRegistry(root);
    const dirs = listPackageDirs(root);
    const next = [];
    try {
      for (const dir of dirs) {
        guard();
        next.push(await loadPackage(dir, registry));
      }
      guard();
    } catch (e) {
      await dispose(next);
      throw e;
    }
    const old = loaded;
    loaded = next;
    for (const st of next) activate(st);
    await dispose(old);
    return status();
  }

  function publicView({ _fibers, _tools, _pending, ...rest }) {
    return rest;
  }

  function status() {
    return loaded.map(publicView);
  }

  /** 把 npm pack 的 tgz 解到临时目录，返回包根（npm 约定为 package/ 子目录）。 */
  function extractTarball(file) {
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), "chatcoder-plugin-"));
    return new Promise((resolve, reject) => {
      const p = spawn("tar", ["-xzf", file, "-C", stage], { windowsHide: true });
      let err = "";
      p.stderr.on("data", (d) => { err += d; });
      p.on("error", (e) => reject(new Error(`无法解压插件包：${e.message}`)));
      p.on("close", (code) => {
        if (code !== 0) return reject(new Error(`无法解压插件包：${err.trim() || "tar 退出码 " + code}`));
        const inner = path.join(stage, "package");
        resolve({ stage, pkgDir: fs.existsSync(path.join(inner, "package.json")) ? inner : stage });
      });
    });
  }

  function npmInstall(cwd) {
    return new Promise((resolve, reject) => {
      const isWin = process.platform === "win32";
      const p = spawn(isWin ? "npm.cmd" : "npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd, windowsHide: true, shell: false });
      let out = "";
      p.stdout.on("data", (d) => { out += d; });
      p.stderr.on("data", (d) => { out += d; });
      p.on("error", (e) => reject(new Error(`无法运行 npm 安装插件依赖：${e.message}`)));
      p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`插件依赖安装失败：${out.trim().slice(-400) || "npm 退出码 " + code}`))));
    });
  }

  function locate(root, name) {
    const matches = listPackageDirs(root).filter(dir => {
      try { return readPackage(dir).name === name; } catch { return false; }
    });
    if (matches.length > 1) throw Error("存在多份同名插件，请先核对安装目录。");
    return matches[0];
  }
  function validate(dir) {
    const pkg = readPackage(dir);
    validatePackage(pkg, dir);
    readClientDecl(pkg);
    return pkg;
  }
  async function installPackage(root, src, guard) {
    lifecycle.recover(root, registryIO);
    const abs = path.resolve(String(src || ""));
    if (!fs.existsSync(abs)) throw new Error(`找不到插件：${abs}`);
    const isTar = /\.tgz$|\.tar\.gz$/i.test(abs) && fs.statSync(abs).isFile();
    const extracted = isTar ? await extractTarball(abs) : null;
    let tx, candidate;
    try {
      guard();
      const source = extracted ? extracted.pkgDir : abs;
      if (!fs.statSync(source).isDirectory()) throw new Error("插件源必须是目录或 .tgz 包");
      const pkg = validate(source);
      const registry = readRegistry(root);
      const previous = locate(root, pkg.name);
      tx = await lifecycle.prepare(root, source, pkg, safeDirName(pkg.name), previous, npmInstall);
      guard();
      tx.promote();
      const actual = validate(tx.active);
      if (actual.name !== pkg.name || actual.version !== pkg.version) throw Error("插件来源发生变化，请重新选择。");
      candidate = await loadPackage(tx.active, registry);
      guard();
      if (candidate.status === "failed") throw Error(candidate.error || "插件初始化失败");
      tx.commit();
    } catch (e) {
      if (candidate) await dispose([candidate]);
      if (tx) tx.rollback();
      throw e;
    } finally {
      if (extracted) {
        try { fs.rmSync(extracted.stage, { recursive: true, force: true }); }
        catch (e) { logErr("[cordis] 临时安装包需要手工清理：" + e.message); }
      }
    }
    if (tx.backup) candidate.warnings.push("更新前的插件保留在 " + tx.backup);
    await publish(candidate);
    return publicView(candidate);
  }

  /** 只有用户确认的活动目录进入卸载事务；保留其他插件和旧升级备份。 */
  async function uninstallPackage(root, name, guard) {
    lifecycle.recover(root, registryIO);
    const dir = locate(root, name);
    if (!dir) throw Error(`未安装插件：${name}`);
    guard();
    const cleanup = lifecycle.remove(root, dir, name, registryIO);
    const old = loaded.filter(item => item.name === name);
    loaded = loaded.filter(item => item.name !== name);
    await dispose(old);
    try { cleanup(); }
    catch (e) { throw Error("已从插件列表移除，但安装文件未完全清理，请核对：" + e.message); }
    return true;
  }

  async function setPackageEnabled(root, name, enabled, guard) {
    lifecycle.recover(root, registryIO);
    const dir = locate(root, name);
    if (!dir) throw Error(`未安装插件：${name}`);
    const registry = readRegistry(root);
    const disabled = new Set(registry.disabled);
    if (enabled) disabled.delete(name); else disabled.add(name);
    const next = { ...registry, disabled: Array.from(disabled).sort() };
    const candidate = await loadPackage(dir, next);
    try {
      guard();
      if (candidate.status === "failed") throw Error(candidate.error || "插件初始化失败");
      writeRegistry(root, next);
    } catch (e) {
      await dispose([candidate]);
      throw e;
    }
    await publish(candidate);
    return publicView(candidate);
  }

  return {
    load: (root = defaultRoot()) => open(root),
    readStatus,
    unload,
    status,
    listTools,
    callTool,
    root: defaultRoot,
    install: (src, root = defaultRoot()) => serialize(guard => installPackage(root, src, guard)),
    uninstall: (name, root = defaultRoot()) => serialize(guard => uninstallPackage(root, name, guard)),
    setEnabled: (name, enabled, root = defaultRoot()) =>
      serialize(guard => setPackageEnabled(root, name, enabled, guard)),
  };
}

module.exports = { createHost, validatePackage, readClientDecl, safeDirName, defaultRoot, HOST_DSH_VERSION, MANIFEST_VERSION };
