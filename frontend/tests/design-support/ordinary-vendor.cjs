"use strict";
// 只解析候选 ASAR 里的 package.json 文本与目录结构。绝不 require 压缩包或用户插件中的模块。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const asar = require("@electron/asar");
const semver = require("semver");
const prefix = "electron/vendor/";
const namePattern = /^(?:@[A-Za-z0-9_-]+\/)?[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const roots = [
  "@deepseek-ai/cordis", "@deepseek-ai/cordis-plugin-loader", "@deepseek-ai/cordis-plugin-include",
  "js-yaml", "semver",
];

function resolve(packages, dir, name) {
  assert(namePattern.test(name), "不支持的依赖名称");
  const paths = dir ? dir.split("/") : [];
  // 从导入方所在的最近 node_modules 开始；绝不向外借用开发机未打包的库。
  do {
    if (paths.at(-1) === "node_modules") continue;
    const key = [...paths, "node_modules", name].join("/");
    if (packages.has(key)) return key;
  } while (paths.pop() !== undefined);
  return null;
}

function project(packages, entry = roots) {
  const seen = new Set();
  const links = [];
  const skipped = [];
  const pending = entry.map(name => {
    const dir = resolve(packages, "", name);
    assert(dir, "缺少厂商运行时入口：" + name);
    return dir;
  });
  while (pending.length) {
    const dir = pending.shift();
    if (seen.has(dir)) continue;
    seen.add(dir);
    const pkg = packages.get(dir);
    for (const kind of ["dependencies", "peerDependencies", "optionalDependencies"]) {
      for (const [name, spec] of Object.entries(pkg[kind] || {})) {
        if (kind === "dependencies" && Object.hasOwn(pkg.optionalDependencies || {}, name)) continue;
        const optional = kind === "optionalDependencies" ||
          kind === "peerDependencies" && pkg.peerDependenciesMeta?.[name]?.optional === true;
        const target = resolve(packages, dir, name);
        if (!target && optional) {
          skipped.push([dir, name]);
          continue;
        }
        assert(target, pkg.name + " 缺少 " + kind + "：" + name);
        const installed = packages.get(target);
        const alias = /^npm:((?:@[^/]+\/)?[^@]+)@(.+)$/.exec(spec);
        assert.equal(installed.name, alias?.[1] || name, "包名和导入声明不符：" + name);
        const range = alias?.[2] || spec;
        assert(semver.validRange(range) && semver.satisfies(installed.version, range),
          pkg.name + " 解析到 " + name + "@" + installed.version + " 不在 " + range);
        links.push([dir, kind, name, spec, target, installed.version]);
        pending.push(target);
      }
    }
  }
  return {roots: entry.length, resolved: seen.size, links: links.length,
    peers: links.filter(row => row[1] === "peerDependencies").length, optionalMissing: skipped.length,
    graphSha256: hash(JSON.stringify(links.sort()))};
}

function entrypoints(pkg) {
  const paths = new Set();
  function collect(file) {
    if (!file) return;
    if (typeof file === "string") {
      const clean = file.replace(/^\.\//, "");
      assert(/^[\w./-]+\.[cm]?js$/.test(clean) && !clean.includes("..") && !clean.startsWith("/"));
      paths.add(clean);
      return;
    }
    for (const kind of ["import","require","default","node"]) collect(file[kind]);
  }
  collect(pkg.main);
  collect(pkg.module);
  collect(pkg.exports?.["."]);
  if (!paths.size) paths.add("index.js");
  return paths;
}

function baseline(folder) {
  const root = path.resolve(folder || path.join(__dirname, "../../../electron/vendor"));
  function file(rel) {
    const src = path.join(root, rel);
    const real = fs.realpathSync.native(src);
    assert(path.relative(fs.realpathSync.native(root), real) === path.normalize(rel), "依赖文件不能跳转");
    assert(fs.lstatSync(src).isFile());
    return fs.readFileSync(src);
  }
  const bytes = file("package-lock.json");
  const lock = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/,""));
  const manifest = JSON.parse(file("package.json").toString("utf8"));
  const ledger = JSON.parse(file("integrity.json").toString("utf8"));
  const normalizedLock = hash(JSON.stringify(lock));
  assert.equal(ledger.lock, normalizedLock, "构建输入清单锁摘要不一致");
  assert.equal(ledger.manifest, hash(JSON.stringify(manifest)), "构建输入包清单摘要不一致");
  assert.deepEqual(manifest.dependencies, lock.packages[""].dependencies);
  const direct = Object.keys(lock.packages[""].dependencies).sort();
  assert.deepEqual(direct, [...roots].sort());
  const packages = new Map();
  const artifacts = new Map();
  const licenses = {};
  for (const [dir, record] of Object.entries(lock.packages)) {
    if (!dir || record.dev) continue;
    const parts = dir.slice("node_modules/".length).split("/node_modules/");
    assert(dir.startsWith("node_modules/") && parts.every(k=>namePattern.test(k)) && !record.link);
    const pkg = JSON.parse(file(dir+"/package.json").toString("utf8"));
    assert(pkg.version === record.version && pkg.name === parts.at(-1) && semver.valid(pkg.version));
    packages.set(dir, pkg);
    const license = file(dir+"/LICENSE");
    assert(pkg.license && pkg.license === record.license && license.length>100, "许可说明丢失或与锁不一致：" + dir);
    licenses[dir] = pkg.license;
    artifacts.set(prefix+dir+"/LICENSE", hash(license));
    for(const entry of entrypoints(pkg)) {
      const bytes = file(dir+"/"+entry);
      // 此版本的纯类型 ESM 入口在发布 tarball 中本来就是零字节。保留记录和文件存在性检查。
      const emptyTypeStub = pkg.name === "@standard-schema/spec" && pkg.version === "1.1.0"
        && entry === "dist/index.js" && record.integrity ===
          "sha512-l2aFy5jALhniG5HgqrD6jXLi/rUWrKvqN/qJx6yoJsgKhblVd+iqqU4RCXavm/jPityDo5TCvKMnpjKnOriy0w==";
      assert(emptyTypeStub ? bytes.length === 0 : bytes.length > 0, "模块内容长度与发布记录不符：" + dir);
      artifacts.set(prefix+dir+"/"+entry, hash(bytes));
    }
  }
  const graph = project(packages);
  assert.equal(graph.resolved, packages.size, "存在无法从宿主入口到达的额外依赖");
  const metadata = new Map();
  for (const key of ["package.json", "NOTICE.md", "integrity.json"]) {
    metadata.set(prefix + key, hash(file(key)));
  }
  return { artifacts, packages, metadata, summary: { ...graph, licenses, lockSha256:hash(bytes), normalizedLock,
      entries:artifacts.size - packages.size, licenseFiles:packages.size,
      contentSha256:hash(JSON.stringify([...artifacts].sort())) } };
}

function inspect(archive, folder) {
  assert(fs.lstatSync(archive).isFile(), "只读验收仅接受普通 ASAR");
  const all = asar.listPackage(archive).map(p => p.replace(/\\/g, "/").replace(/^\/+/, ""));
  const packages = new Map();
  const files = new Set(all);
  const names = [];
  for (const file of all) {
    if (!file.startsWith(prefix + "node_modules/") || !file.endsWith("/package.json")) continue;
    const dir = file.slice(prefix.length, -"/package.json".length);
    const parts = dir.slice("node_modules/".length).split("/node_modules/");
    if (!parts.every(name => namePattern.test(name))) continue; // 子路径的模块类型标记不是真正的包目录。
    const pkg = JSON.parse(asar.extractFile(archive,path.normalize(file)).toString("utf8"));
    assert(!packages.has(dir) && semver.valid(pkg.version) && parts.at(-1) === pkg.name, "清单与文件夹不一致");
    packages.set(dir, pkg);
    names.push([dir,pkg.version]);
  }
  const graph = project(packages);
  for (const name of roots) {
    const dir = resolve(packages, "", name);
    const entry = name.startsWith("@") ? "lib/index.js" : "index.js";
    const filename = prefix + dir + "/" + entry;
    assert(files.has(filename) && asar.extractFile(archive,path.normalize(filename)).length > 0, "厂商入口为空：" + name);
  }
  const source = baseline(folder);
  assert.equal(packages.size, source.packages.size);
  assert.equal(graph.graphSha256, source.summary.graphSha256);
  for (const [dir, expected] of source.packages) {
    assert.equal(packages.get(dir)?.version, expected.version);
    assert.equal(packages.get(dir)?.license, expected.license);
  }
  for (const [name,digest] of [...source.metadata, ...source.artifacts]) {
    assert(files.has(name), "ASAR 未包含运行入口或许可：" + name);
    assert.equal(hash(asar.extractFile(archive,path.normalize(name))), digest, "ASAR 运行入口或许可被替换：" + name);
  }
  const ledger = JSON.parse(asar.extractFile(archive,path.normalize(prefix + "integrity.json")).toString("utf8"));
  assert.equal(ledger.lock, source.summary.normalizedLock, "归档清单指向其他锁");
  return { ...source.summary, metadata: Object.fromEntries(source.metadata), scope:"static dependency and peer resolution; no execution", packages:names.length,
    versions:Object.fromEntries(names.sort()), archive:hash(fs.readFileSync(archive)) };
}

function selftest() {
  const data = new Map([
    ["node_modules/p", {name:"p",version:"1.0.0",dependencies:{q:"^1.2.0"}, peerDependencies:{r:"~2.1.0"}}],
    ["node_modules/q", {name:"q",version:"1.2.1",peerDependencies:{p:"1",z:"*"},peerDependenciesMeta:{z:{optional:true}}}],
    ["node_modules/r", {name:"r",version:"2.1.9"}],
  ]);
  assert.equal(project(data,["p"]).optionalMissing, 1);
  assert.equal(project(data,["p"]).resolved, 3);
  assert.equal(project(data,["p"]).peers, 2);
  data.set("node_modules/p/node_modules/q", {name:"q",version:"2.0.0"});
  assert.throws(() => project(data,["p"]), /不在/);
  data.delete("node_modules/p/node_modules/q");
  data.delete("node_modules/r");
  assert.throws(() => project(data,["p"]), /缺少 peerDependencies/);
  data.delete("node_modules/q");
  assert.throws(() => project(data,["p"]), /缺少 dependencies/);
  assert.throws(() => project(new Map(),roots), /缺少厂商运行时入口/);
  return {passed:true};
}

if (require.main===module) {
  const file = process.argv[2];
  assert(file, "node ordinary-vendor.cjs 路径/app.asar 或 --selftest");
  const value = file === "--selftest" ? selftest()
    : file === "--staged" ? { ...baseline(process.argv[3]).summary, scope:"staged inputs only" }
    : inspect(path.resolve(file), process.argv[3]);
  console.log(JSON.stringify(value));
}
module.exports = { inspect, project };
