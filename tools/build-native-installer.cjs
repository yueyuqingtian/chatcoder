"use strict";
// plan-20261219-native-master：独立纯 Vue 3 + Rust Electron 目录包与 NSIS 安装包构建器。
// 铁律：严禁混入 React (client/dist) 或 Python (server/dist/chatcoder-server)；
// 严禁覆盖判退旧包 A、仓库 package.json 或任何用户真实数据库。
// 用法：node tools/build-native-installer.cjs [--dir-only] <outTag>
// 整会话停止只接收附带证据的构建时选项 --enable-exact-session-stop=<二进制SHA>:<Cargo消息SHA>。
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const {protocol,cargoFeature,exactStopReleaseEnabled}=require("../electron/native-stop-release.cjs");

// plan-auth23-2 仅明确构建 UN8 时复用该渠道，通用隔离包不接触 UN8 档案。
const {modes}=require("../electron/native-identity.cjs");
const root = path.resolve(__dirname, "..");
const sha256File = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function parseArgs(argv) {
  let dirOnly = false, un8 = false, release = false;
  let tag = "", stopEvidence = null, outputDir = "", releaseNotes = "";
  for (const arg of argv) {
    if (arg === "--dir-only") dirOnly = true;
    else if (arg === "--un8" && !un8 && !release) un8 = true;
    else if (arg === "--release" && !release && !un8) release = true;
    else if (arg.startsWith("--output-dir=")) outputDir = arg.slice("--output-dir=".length);
    else if (arg.startsWith("--release-notes=")) releaseNotes = arg.slice("--release-notes=".length);
    else if(arg.startsWith("--enable-exact-session-stop=")){
      const match=/^--enable-exact-session-stop=([a-f0-9]{64}):([a-f0-9]{64})$/.exec(arg);
      if(stopEvidence||!match)throw Error("停止发布证明必须显式提供一次，并钉住实际构建两处 SHA");
      stopEvidence={backendRevision:match[1],cargoEvidenceSha256:match[2]};
    }
    else if (!tag && /^[a-z0-9][a-z0-9._-]{2,48}$/i.test(arg)) tag = arg;
    else throw new Error("无效参数：" + arg);
  }
  if (!tag && !release) throw new Error("请提供唯一输出标签，例如：node tools/build-native-installer.cjs v2-m1-r3");
  if ((un8 || release) && stopEvidence) throw Error("正式/UN8 通道不使用预览渠道发布证明");
  return { dirOnly, tag: tag || "release", stopEvidence, ...(un8 ? { un8: true } : {}), ...(release ? { release: true } : {}), outputDir, releaseNotes };
}

const pathKey=p=>{const x=path.resolve(p);return process.platform==="win32"?x.toLowerCase():x;};
const validSha=x=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x);
function verifyStopRelease(exePath,exeSha,frontendSource,stopEvidence){
  if(!stopEvidence)return undefined;
  const fail=()=>{throw Error("整会话停止未封装：所选 Rust release 与原始同版 Cargo 功能证据不匹配。");};
  const actual=fs.lstatSync(exePath);
  const tracePath=exePath+".cargo-messages.json", trace=fs.lstatSync(tracePath);
  if(!actual.isFile()||!trace.isFile()||trace.size>32*1024*1024||
    pathKey(fs.realpathSync.native(exePath))!==pathKey(exePath)||
    pathKey(fs.realpathSync.native(tracePath))!==pathKey(tracePath)||
    path.basename(exePath).toLowerCase()!=="chatcoder-server-rs.exe"||
    path.basename(path.dirname(exePath)).toLowerCase()!=="release"||
    !validSha(frontendSource)||stopEvidence.backendRevision!==exeSha||sha256File(exePath)!==exeSha)fail();
  const bytes=fs.readFileSync(tracePath), cargoEvidenceSha256=createHash("sha256").update(bytes).digest("hex");
  if(cargoEvidenceSha256!==stopEvidence.cargoEvidenceSha256)fail();
  let messages;
  try{messages=bytes.toString("utf8").replace(/^\uFEFF/,"").split(/\r?\n/u).filter(x=>x.length).map(x=>JSON.parse(x));}
  catch{fail();}
  const done=messages.filter(x=>x?.reason==="build-finished");
  const records=messages.filter(x=>x?.reason==="compiler-artifact"&&x.target?.name==="chatcoder-server-rs"&&
    Array.isArray(x.target.kind)&&x.target.kind.includes("bin"));
  if(done.length!==1||messages.at(-1)!==done[0]||done[0].success!==true||records.length!==1)fail();
  const record=records[0];
  // 当前唯一整合席的 fresh、全优化本尊二进制；查得到目标的正向 Cargo feature，不信名称标签。
  if(record.fresh!==false||typeof record.executable!=="string"||pathKey(record.executable)!==pathKey(exePath)||
    !Array.isArray(record.features)||!record.features.includes(cargoFeature)||
    String(record.profile?.opt_level)!=="3"||record.profile.debug_assertions!==false||record.profile.test!==false)fail();
  return {protocol,backendRevision:exeSha,frontendSource,cargoEvidenceSha256};
}

function copyTree(src, dst, filterFn = () => true) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (/^\.env/i.test(entry.name)) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (/^(auth|settings)\.json$|\.(?:db3?|sqlite3?)(?:-(?:shm|wal))?$/i.test(entry.name))continue;
    if (entry.isSymbolicLink()) throw new Error("拒绝拷贝符号链接：" + from);
    if (!filterFn(from, entry)) continue;
    if (entry.isDirectory()) copyTree(from, to, filterFn);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

const FRONTEND_RECEIPT = "frontend-integrity.json";
const frontendEntryNames = { "index.html": "main", "microapp.html": "microapp", "pet.html": "pet" };
const reactRuntime = /__SECRET_INTERNALS_DO_NOT_USE|Symbol\.for\(["']react\.(?:transitional\.)?element|react-dom\/client|react-jsx-runtime/;
const reactVendor = /(^|\/)(?:react(?:-dom|-is|-refresh|-reconciler)?|preact|@vitejs\/plugin-react|@radix-ui\/react-[^/]*)(?:\/|$)/;
const digest = value => createHash("sha256").update(value).digest("hex");
const compareName = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function safeFrontendPath(name) {
  return typeof name === "string" && name.length > 0 && !name.startsWith("/") &&
    name.split("/").every(part => part && part !== "." && part !== ".." &&
      !/[\\:\x00-\x1f<>*?|"]/.test(part) && !/[. ]$/.test(part));
}

function inspectFrontendTree(dir) {
  const base = path.resolve(dir);
  if (!fs.lstatSync(base).isDirectory() || pathKey(fs.realpathSync.native(base)) !== pathKey(base)) {
    throw Error("前端产物根不是实际目录：" + base);
  }
  const rows = [], html = new Map(), seen = new Set();
  function walk(folder, rel = "") {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const name = rel ? rel + "/" + entry.name : entry.name;
      const full = path.join(folder, entry.name);
      const key = name.toLowerCase(); // Windows package paths must remain case-insensitively unique.
      if (!safeFrontendPath(name) || seen.has(key) || entry.isSymbolicLink() ||
          pathKey(fs.realpathSync.native(full)) !== pathKey(full)) {
        throw Error("前端产物含不安全、重复或链接路径：" + name);
      }
      seen.add(key);
      if (/^\.env/i.test(entry.name) || /\.(?:py[cdw]?|exe|dll|sqlite3?|db3?|env)(?:-(?:wal|shm))?$/i.test(entry.name)) {
        throw Error("前端目录发现非法文件：" + name);
      }
      if (entry.isDirectory()) walk(full, name);
      else if (entry.isFile()) {
        const bytes = fs.readFileSync(full);
        if (/\.(?:[cm]?js|html)$/i.test(name)) {
          const source = bytes.toString("utf8");
          if (reactRuntime.test(source)) throw Error("前端实物含 React 运行时标识：" + name);
          if (/\.html$/i.test(name)) html.set(name, source);
        }
        rows.push([name, digest(bytes)]);
      } else throw Error("前端产物不是普通文件：" + name);
    }
  }
  walk(base);
  rows.sort(([a], [b]) => compareName(a, b));
  return { rows, files: new Map(rows), html };
}

function htmlAttribute(tag, name) {
  const match = new RegExp("(?:^|\\s)" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s\"'<>]+))", "i").exec(tag);
  return match ? (match[1] ?? match[2] ?? match[3]) : undefined;
}

function checkFrontendProjection(tree, projection) {
  if (!Array.isArray(projection.chunks) || !projection.chunks.length ||
      !Array.isArray(projection.workerEntries) || !projection.workerEntries.length) {
    throw Error("前端证据缺少 chunk 或 Worker 图");
  }
  const chunks = new Map();
  for (const row of projection.chunks) {
    if (!row || !safeFrontendPath(row.file) || !/^assets\/[^/]+\.js$/i.test(row.file) ||
        !validSha(row.sha) || typeof row.entry !== "boolean" || chunks.has(row.file) ||
        tree.files.get(row.file) !== row.sha) {
      throw Error("前端 chunk 与构建图不一致：" + (row?.file || "未知"));
    }
    chunks.set(row.file, row);
  }
  const workers = new Set();
  for (const file of projection.workerEntries) {
    if (!safeFrontendPath(file) || !/^assets\/[^/]+\.js$/i.test(file) ||
        workers.has(file) || chunks.has(file) || !tree.files.has(file)) {
      throw Error("Worker 证据与实物不一致：" + file);
    }
    workers.add(file);
  }
  // Vite writes these PDF.js runtime resources as assets, not Rollup chunks.
  // All other executable frontend assets must belong to the chunk/worker graph.
  for (const [file] of tree.rows) {
    if (/\.[cm]?js$/i.test(file) && !chunks.has(file) && !workers.has(file) &&
        !/^assets\/pdf\.worker\.min-[\w-]+\.mjs$/.test(file) &&
        !/^pdf-assets\/wasm\/[\w.-]+\.js$/.test(file)) {
      throw Error("前端存在未登记的可执行脚本：" + file);
    }
  }
  if (tree.html.size !== Object.keys(frontendEntryNames).length ||
      [...chunks.values()].filter(row => row.entry).length !== Object.keys(frontendEntryNames).length) {
    throw Error("前端 HTML/入口 chunk 的数量不符");
  }
  const entries = [];
  for (const [page, prefix] of Object.entries(frontendEntryNames)) {
    const html = tree.html.get(page);
    if (!html) throw Error("缺少前端入口：" + page);
    const sources = [...html.matchAll(/<script\b[^>]*>/gi)]
      .map(([tag]) => ({ src: htmlAttribute(tag, "src"), type: htmlAttribute(tag, "type") }))
      .filter(tag => tag.src !== undefined);
    const script = sources[0], file = script?.src?.startsWith("./") ? script.src.slice(2) : "";
    if (sources.length !== 1 || script.type?.toLowerCase() !== "module" ||
        !new RegExp("^assets/" + prefix + "-[\\w-]+\\.js$").test(file) ||
        !chunks.get(file)?.entry) {
      throw Error("前端 HTML 未指向对应构建入口：" + page);
    }
    for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
      if (htmlAttribute(tag, "rel")?.toLowerCase() !== "modulepreload") continue;
      const href = htmlAttribute(tag, "href");
      if (!href?.startsWith("./") || !chunks.has(href.slice(2))) {
        throw Error("HTML 预加载脚本不在构建图：" + page);
      }
    }
    entries.push([page, file]);
  }
  return entries;
}

// The executable graph is explicitly checked before recording the complete
// frontend byte tree. The receipt intentionally excludes private source paths.
function createFrontendIntegrity(distDir, graph) {
  if (graph.kind !== "desktop-vue" || !Array.isArray(graph.react) || graph.react.length !== 0 ||
      !Array.isArray(graph.files) || !graph.files.length || !validSha(graph.sourceSha256) ||
      digest(JSON.stringify(graph.files)) !== graph.sourceSha256 ||
      !Array.isArray(graph.vendors) || graph.vendors.some(file => typeof file !== "string" || reactVendor.test(file)) ||
      !graph.vendors.some(file => file.startsWith("@vue/runtime-dom/")) ||
      !graph.vendors.some(file => file.startsWith("naive-ui/"))) {
    throw Error("前端构建图谱不是可信的纯 desktop-vue");
  }
  const tree = inspectFrontendTree(distDir);
  const entries = checkFrontendProjection(tree, graph);
  const chunks = graph.chunks.map(({ file, sha, entry }) => ({ file, sha, entry }))
    .sort((a, b) => compareName(a.file, b.file));
  return {
    version: 1, kind: graph.kind, sourceSha256: graph.sourceSha256, entries, chunks,
    workerEntries: [...graph.workerEntries].sort(compareName), files: tree.rows,
  };
}

function verifyFrontendIntegrity(distDir, bytes, metadata) {
  if (!metadata || !validSha(metadata.frontendIntegritySha256) ||
      !validSha(metadata.sourceSha256) || digest(bytes) !== metadata.frontendIntegritySha256) {
    throw Error("缺少或不匹配的正式前端完整性证明（旧包需要重新打包）");
  }
  const receipt = JSON.parse(bytes.toString("utf8"));
  if (receipt.version !== 1 || receipt.kind !== "desktop-vue" ||
      receipt.sourceSha256 !== metadata.sourceSha256) {
    throw Error("正式前端证明的版本、类型或源码指纹不匹配");
  }
  const tree = inspectFrontendTree(distDir);
  if (!Array.isArray(receipt.files) || JSON.stringify(tree.rows) !== JSON.stringify(receipt.files)) {
    throw Error("前端随包文件集合或 SHA-256 不匹配");
  }
  if (JSON.stringify(checkFrontendProjection(tree, receipt)) !== JSON.stringify(receipt.entries)) {
    throw Error("前端随包 HTML 入口与构建证明不一致");
  }
  return { files: tree.rows.length, chunks: receipt.chunks.length, workers: receipt.workerEntries.length };
}

function main() {
  const { dirOnly, tag, stopEvidence, un8, release, outputDir: customOutputDir, releaseNotes } = parseArgs(process.argv.slice(2));
  const mode = release ? modes.release : un8 ? modes.un8 : modes.preview;
  const fullRuntimeDeps = !!(un8 || release);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const frontendBuild = process.env.CHATCODER_NATIVE_FRONTEND_BUILD
    ? path.resolve(process.env.CHATCODER_NATIVE_FRONTEND_BUILD)
    : path.join(root,"frontend","build");
  const frontendDist = path.join(frontendBuild, "dist");
  const graphPath = path.join(frontendBuild, "native-graph.json");
  const graph = JSON.parse(fs.readFileSync(graphPath, "utf8"));
  const frontendIntegrity = createFrontendIntegrity(frontendDist, graph);
  const integrityBytes = Buffer.from(JSON.stringify(frontendIntegrity, null, 2) + "\n");
  const frontendIntegritySha256 = digest(integrityBytes);
  if(fullRuntimeDeps){
    for(const [name,hash] of graph.files){
      const input=path.resolve(root,name);
      if(!input.startsWith(root+path.sep)||!fs.statSync(input).isFile()||sha256File(input)!==hash)
        throw Error("前端产物与当前源码不匹配，请先重新构建。");
    }
  }

  const cargoTarget = process.env.CARGO_TARGET_DIR
    ? path.resolve(process.env.CARGO_TARGET_DIR)
    : path.join(os.tmpdir(), "target");
  const exePath = process.env.CHATCODER_NATIVE_EXE
    ? path.resolve(process.env.CHATCODER_NATIVE_EXE)
    : path.join(cargoTarget, "release", "chatcoder-server-rs.exe");
  if (!fs.existsSync(exePath)) throw new Error("缺少 Rust release 二进制：" + exePath);
  const desktopCore = fs.existsSync(path.join(root,"tools","desktop-core","bin","desktop-core.exe"))
    ? path.join(root,"tools","desktop-core","bin","desktop-core.exe")
    : path.join(root,"server","vendor","desktop-core","desktop-core.exe");
  if (!fs.existsSync(desktopCore)) throw new Error("缺少电脑操控内核，请先构建 tools/desktop-core");
  const exeSha = sha256File(exePath);
  const stopRelease=verifyStopRelease(exePath,exeSha,graph.sourceSha256,stopEvidence);

  const outBase = release
    ? fs.mkdtempSync(path.join(os.tmpdir(), `chatcoder-release-${pkg.version}-`))
    : path.join(path.dirname(cargoTarget), "native-dist-" + tag);
  const appStage = path.join(outBase, "app-stage");
  const backendStage = path.join(outBase, "backend-stage");
  const outputDir = customOutputDir ? path.resolve(customOutputDir) : path.join(outBase, "release");
  if (!release && fs.existsSync(outBase)) throw new Error("输出目录已存在，请换新标签：" + outBase);

  fs.mkdirSync(appStage, { recursive: true });
  fs.mkdirSync(backendStage, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });
  const integrityPath = path.join(outBase, FRONTEND_RECEIPT);
  fs.writeFileSync(integrityPath, integrityBytes);

  // plan-align23-2 打包与验包使用同一份保留、退役及独有接口集合。
  const routesRaw = spawnSync(exePath, ["--routes"], { encoding: "utf8", windowsHide: true });
  if (routesRaw.status !== 0) throw new Error("--routes 调用失败：" + routesRaw.stderr);
  const registry = JSON.parse(routesRaw.stdout);
  const gate = require("./native-contract-gate.cjs");
  const coverage = gate.coverage(registry, exeSha);
  fs.copyFileSync(exePath, path.join(backendStage, "chatcoder-server-rs.exe"));
  gate.verify(coverage, path.join(backendStage, "chatcoder-server-rs.exe"));
  fs.writeFileSync(path.join(backendStage, "coverage.json"), JSON.stringify(coverage, null, 2) + "\n");

  // 组装纯 Vue + Rust 独立 app 根目录（避免污染仓库根 package.json）
  const nativePkg = {
    name: mode.packageName,
    productName: mode.name,
    version: pkg.version,
    description: release ? pkg.description : "ChatCoder 新版（纯 Vue 3 + Rust）独立隔离验收包",
    author: pkg.author,
    license: pkg.license,
    main: "electron/native-main.cjs",
    ...(fullRuntimeDeps?{dependencies:pkg.dependencies,optionalDependencies:pkg.optionalDependencies}:{}),
    chatcoderNative: {
      ...(fullRuntimeDeps?{profile:mode.profile}:{}),
      revision: exeSha,
      sourceSha256: graph.sourceSha256,
      frontendIntegritySha256,
      ...(stopRelease?{releaseFeatures:{exactSessionStop:stopRelease}}:{}),
    },
  };
  fs.writeFileSync(path.join(appStage, "package.json"), JSON.stringify(nativePkg, null, 2) + "\n");
  copyTree(
    path.join(root, "electron"),
    path.join(appStage, "electron"),
    (_full, entry) => !/\.(test|harness)\.cjs$/.test(entry.name) && entry.name !== "build",
  );
  // 拷贝 Electron 可选原生依赖（若存在）
  const nmStage = path.join(appStage, "node_modules");
  fs.mkdirSync(nmStage, { recursive: true });
  if(fullRuntimeDeps){
    const lock=JSON.parse(fs.readFileSync(path.join(root,"package-lock.json"),"utf8"));
    const packages={"":{name:mode.packageName,version:pkg.version,dependencies:pkg.dependencies,optionalDependencies:pkg.optionalDependencies}};
    for(const [name,entry] of Object.entries(lock.packages)){
      if(!name||entry.dev)continue;
      if(!/^node_modules\/[\w./@-]+$/.test(name)||name.includes("..")||entry.link)throw Error("无效的依赖路径");
      const src=path.join(root,name);
      if(JSON.parse(fs.readFileSync(path.join(src,"package.json"),"utf8")).version!==entry.version)throw Error("依赖版本与锁文件不一致："+name);
      copyTree(src,path.join(appStage,name),(_,item)=>item.name!=="node_modules"&&!/\.(?:db3?|sqlite3?|py[cd]?)$/i.test(item.name));
      packages[name]=entry;
    }
    fs.writeFileSync(path.join(appStage,"package-lock.json"),JSON.stringify({name:mode.packageName,version:pkg.version,lockfileVersion:lock.lockfileVersion,requires:true,packages}));
  }else for (const mod of ["node-pty", "koffi", "@hicccc77/electron-liquid-glass"]) {
    const srcMod = path.join(root, "node_modules", mod);
    // plan-core4-1228：原生依赖含上游维护者的代码生成脚本，预览包同样只需运行时文件。
    if (fs.existsSync(srcMod)) copyTree(srcMod, path.join(nmStage, mod),
      (_,entry)=>!/\.(?:db3?|sqlite3?|py[cdow]?)$/i.test(entry.name));
  }

  const builderCfg = {
    appId: mode.appId,
    productName: mode.name,
    copyright: pkg.build.copyright,
    ...(process.env.CHATCODER_ELECTRON_DIST?{electronDist:path.resolve(process.env.CHATCODER_ELECTRON_DIST)}:{}),
    publish: release ? (pkg.build.publish || []) : [],
    ...(release && releaseNotes ? { releaseInfo: { releaseNotesFile: path.resolve(releaseNotes) } } : {}),
    electronVersion: require(path.join(root, "node_modules", "electron", "package.json")).version,
    directories: {
      app: appStage,
      output: outputDir,
      buildResources: path.join(root, "electron", "build"),
    },
    npmRebuild: false,
    asar: true,
    asarUnpack: [
      "node_modules/node-pty/**",
      "node_modules/koffi/**",
      "node_modules/@hicccc77/electron-liquid-glass/**/*",
    ],
    // plan-core4-1228：构建器会另行遍历依赖目录，必须让依赖收集器一并排除开发文件。
    files: ["**/*", "!**/.[eE][nN][vV]*","!**/*.{py,pyw,pyc,pyo,pyd,db,db3,sqlite,sqlite3}",...(fullRuntimeDeps?["!electron/vendor{,/**/*}",{from:"electron",to:"electron",filter:["vendor/**/*","!**/.[eE][nN][vV]*"]}]:[])],
    extraResources: [
      { from: frontendDist, to: "frontend", filter: ["**/*", "!**/.[eE][nN][vV]*"] },
      { from: integrityPath, to: FRONTEND_RECEIPT },
      { from: desktopCore, to: "server/chatcoder-native/desktop-core/desktop-core.exe" },
      { from: backendStage, to: "server/chatcoder-native", filter: ["chatcoder-server-rs.exe", "coverage.json"] },
      ...(fs.existsSync(path.join(root, "server", "vendor", "ripgrep", "rg.exe"))
        ? [{ from: path.join(root, "server", "vendor", "ripgrep", "rg.exe"), to: "server/chatcoder-native/ripgrep/rg.exe" }]
        : []),
      { from: path.join(root, "CHANGELOG.md"), to: "CHANGELOG.md" },
      { from: path.join(root, "electron", "build", "icon.png"), to: "icon.png" },
    ],
    win: {
      icon: path.join(root, "electron", "build", "icon.png"),
      target: [{ target: dirOnly ? "dir" : "nsis", arch: ["x64"] }],
      signAndEditExecutable: release ? true : false,
      forceCodeSigning: false,
    },
    nsis: release ? {
      oneClick: false,
      perMachine: false,
      allowToChangeInstallationDirectory: true,
      allowElevation: true,
      createDesktopShortcut: true,
      createStartMenuShortcut: true,
      shortcutName: mode.name,
      deleteAppDataOnUninstall: false,
      displayLanguageSelector: false,
      language: "2052",
      runAfterFinish: true,
      artifactName: "${productName}-Setup-${version}.${ext}",
    } : {
      oneClick: false,
      perMachine: false,
      allowToChangeInstallationDirectory: true,
      createDesktopShortcut: false,
      createStartMenuShortcut: false,
      shortcutName: mode.name,
      deleteAppDataOnUninstall: false,
      runAfterFinish:false,
      ...(process.env.CHATCODER_INSTALLER_ICON?{installerIcon:path.resolve(process.env.CHATCODER_INSTALLER_ICON),uninstallerIcon:path.resolve(process.env.CHATCODER_INSTALLER_ICON)}:{}),
      artifactName: `ChatCoder-Native-${pkg.version}-${tag}-Setup.\${ext}`,
    },
  };
  const cfgPath = path.join(outBase, "electron-builder.native.json");
  fs.writeFileSync(cfgPath, JSON.stringify(builderCfg, null, 2) + "\n");

  const args = [
    ...require("./run-desktop-builder.cjs").compatibility(),
    require.resolve("electron-builder/cli.js"),
    "--win","--publish","never",
    ...(dirOnly ? ["--dir"] : []),
    "--config",
    cfgPath,
  ];
  const res = spawnSync(process.execPath, args, {
    cwd: root,
    stdio: "inherit",
    windowsHide: true,
    env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: "false" },
  });
  if (res.error) throw res.error;
  if (res.status !== 0) process.exit(res.status ?? 1);

  // 严格复核零 React / 零 Python 残留
  const unpacked = path.join(outputDir, "win-unpacked");
  const resources = path.join(unpacked, "resources");
  const packaged = JSON.parse(require("@electron/asar").extractFile(path.join(resources, "app.asar"), "package.json").toString("utf8"));
  if (packaged.chatcoderNative?.frontendIntegritySha256 !== frontendIntegritySha256 ||
      packaged.chatcoderNative?.sourceSha256 !== graph.sourceSha256) {
    throw Error("打包后 ASAR 前端证明锚点不一致");
  }
  verifyFrontendIntegrity(path.join(resources, "frontend"),
    fs.readFileSync(path.join(resources, FRONTEND_RECEIPT)), packaged.chatcoderNative);
  if(stopRelease){
    const assert=require("node:assert/strict");
    const packed=require("@electron/asar").extractFile(path.join(resources,"app.asar"),"package.json");
    const meta=JSON.parse(packed.toString("utf8")).chatcoderNative;
    assert.deepEqual(meta,nativePkg.chatcoderNative,"NSIS 前置 ASAR 的实际许可不一致");
    assert(exactStopReleaseEnabled(meta,{packaged:true}),"ASAR 未找到可核对的整会话停止配置");
    assert.equal(sha256File(path.join(resources,"server","chatcoder-native","chatcoder-server-rs.exe")),stopRelease.backendRevision);
  }
  const unexpected = require("@electron/asar").listPackage(path.join(resources, "app.asar")).filter(item =>
    /(?:^|[\\/])node_modules[\\/](?:react|react-dom)(?:[\\/]|$)|\.(?:py[cdow]?|sqlite3?|db3?)$|[\\/]python(?:w|[\d._]+)?\.(?:dll|exe)$/i.test(item));
  if (unexpected.length) throw Error("封装中混入非目标依赖或数据文件：" + unexpected.slice(0,5).join("、"));
  const forbidden = [
    path.join(resources, "server", "chatcoder-server"),
    path.join(resources, "server", "chatcoder-index-worker"),
  ];
  for (const p of forbidden) {
    if (fs.existsSync(p)) throw new Error("严禁混入 Python 目录：" + p);
  }
  const summary = {
    tag,
    kind: "pure-vue-rust-isolated",
    profile: mode.profile??mode.name, appId:mode.appId, dbInPackage:false,
    python: false,
    react: false,
    version: pkg.version,
    dirOnly,
    outputDir,
    unpacked,
    exeSha256: exeSha,
    frontendSourceSha256: graph.sourceSha256,
    frontendIntegritySha256,
    ...(stopRelease?{releaseFeatures:{exactSessionStop:stopRelease}}:{}),
    coverage: {
      http: coverage.legacyHTTP,
      ws: coverage.legacyWS,
      extensions: coverage.extensions.length - 1,
      retired: coverage.pending.length,
    },
  };
  fs.writeFileSync(path.join(outBase, "NATIVE-PACKAGE-MANIFEST.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify(summary, null, 2));
}

if(require.main===module)main();
else module.exports={parseArgs,verifyStopRelease,FRONTEND_RECEIPT,createFrontendIntegrity,verifyFrontendIntegrity};
