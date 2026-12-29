"use strict";
// 普通压缩版隐藏窗口验收：新建独立的测试主进程，绝不运行生产主进程、安装程序、更新器或用户后端。
// node frontend/tests/design-support/ordinary-package.cjs DIST [win-unpacked [--static]]
// 带候选目录时，必须先逐字节比对正式前端与 ASAR 预加载脚本；所有运行时文件均复制至一次性目录。
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const hash = require("node:crypto");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const asar = require("@electron/asar");

const repo = path.resolve(__dirname, "../../..");
const sha = v => hash.createHash("sha256").update(v).digest("hex");
function regular(p) {
  const s = fs.lstatSync(p);
  assert(!s.isSymbolicLink() && (s.isDirectory() || s.isFile()), "验收目录不接受链接和特殊文件");
  return s;
}
function manifest(root) {
  const files = new Map();
  function add(rel) {
    const file = path.join(root, rel);
    if (regular(file).isDirectory()) {
      for (const key of fs.readdirSync(file).sort()) add(path.join(rel, key));
    } else {
      assert(!/(?:^|[\\/])performance\.html$|\.map$/i.test(rel), "检测到非普通构建资源");
      files.set(rel.replaceAll("\\", "/"), sha(fs.readFileSync(file)));
    }
  }
  add("");
  for (const e of ["index.html", "microapp.html", "pet.html"]) assert(files.has(e), "缺少 " + e);
  return files;
}

// 正式 exe 带资源定制，不作为测试入口。逐项核对共同的渲染运行库和语言包。
function checkRuntime(folder) {
  const source=path.dirname(require("electron"));
  const support=fs.readdirSync(source).filter(name=>/\.(?:pak|bin|dat|dll|json)$/.test(name));
  const locales=fs.readdirSync(path.join(folder,"locales")).filter(name=>name.endsWith(".pak")).sort();
  for (const lang of ["zh-CN.pak","en-US.pak"]) assert(locales.includes(lang),"缺少语言包："+lang);
  const digest={};
  for (const rel of ["version",...support.sort(),...locales.map(s=>"locales/"+s)]) {
    const a=path.join(source,rel), b=path.join(folder,rel);
    regular(a); regular(b);
    const value=sha(fs.readFileSync(a));
    assert.equal(sha(fs.readFileSync(b)),value,"缺少对应的 Electron 运行库："+rel);
    digest[rel]=value;
  }
  return { version:fs.readFileSync(path.join(source,"version"),"utf8").trim(),
    files:Object.keys(digest).length,locales:locales.length,sha256:sha(JSON.stringify(digest)) };
}

function checkPackage(folder, original, preload) {
  const archive = path.join(folder, "resources/app.asar");
  regular(archive);
  const meta = JSON.parse(asar.extractFile(archive, "package.json").toString("utf8"));
  assert.equal(meta.main.replace(/^\.\//, ""), "electron/main.cjs");
  const srcMeta=JSON.parse(fs.readFileSync(path.join(repo,"package.json"),"utf8"));
  assert.equal(meta.version, srcMeta.version, "包内版本与工程不一致");
  assert.equal(meta.name, srcMeta.name, "包名与工程不一致");
  const main = asar.extractFile(archive, "electron/main.cjs");
  assert.equal(sha(main), sha(fs.readFileSync(path.join(repo, "electron/main.cjs"))), "主进程源码不匹配");
  const packed = asar.extractFile(archive, "electron/preload.cjs");
  assert.equal(sha(packed), sha(preload), "预加载脚本不匹配");
  const entries = asar.listPackage(archive).map(p => p.replaceAll("\\","/"));
  assert(!entries.some(e=>/\/(ordinary-(electron|package)\.cjs|performance\.html)$/.test(e)));
  // 与根 package.json 的正式文件规则一致：不把测试程序当作主进程代码。
  const modules = fs.readdirSync(path.join(repo,"electron")).filter(name =>
    name.endsWith(".cjs") && !/\.(?:harness|test)\.cjs$/i.test(name)).sort();
  const included = entries.filter(s=>/^\/electron\/[^/]+\.cjs$/i.test(s)).map(s=>path.basename(s)).sort();
  assert.deepEqual(included, modules, "打包的 Electron 模块有遗漏或混入测试文件");
  const hashes = {};
  for (const name of [...modules,"loading.html","vendor/gsap.min.js"]) {
    const source=path.join(repo,"electron",name);
    regular(source);
    const digest=sha(asar.extractFile(archive,path.join("electron",name)));
    assert.equal(digest,sha(fs.readFileSync(source)),"打包的桌面模块已变化："+name);
    hashes[name]=digest;
  }
  // 资源一致不等于宿主能解析依赖。独立核对 Cordis 的运行入口、依赖闭包及许可文件。
  const vendor = require("./ordinary-vendor.cjs").inspect(archive);
  const frontend = path.join(folder, "resources/frontend");
  assert.deepEqual(manifest(frontend), original, "解包前端内容与指定基线不一致");
  return { frontend, preload:packed, evidence:{ version:meta.version, main:sha(main),
    runtime:checkRuntime(folder), moduleCount:modules.length, desktopFiles:Object.keys(hashes).length,
    desktopDigest:sha(JSON.stringify(hashes)), archive:vendor.archive, vendor } };
}

async function run() {
  assert(process.platform==="win32" && process.argv[2], "Windows: 必须指定普通 DIST");
  const dist = path.resolve(process.argv[2]);
  const original = manifest(dist);
  const preload = fs.readFileSync(path.join(repo, "electron/preload.cjs"));
  const candidate = process.argv[3] ? checkPackage(path.resolve(process.argv[3]),original,preload)
    : {frontend:dist,preload,evidence:null};
  const evidence = { localRendererHarness:true, productionMainLaunched:false, installerLaunched:false,
    ordinaryFiles:original.size, index:original.get("index.html"), manifest:sha(JSON.stringify([...original])),
    treeSha256:sha(JSON.stringify(Object.fromEntries([...original.keys()].sort().map(k=>[k,original.get(k)])))),
    preload:sha(candidate.preload), candidate:candidate.evidence };
  if (process.argv[4]==="--static") {
    assert(candidate.evidence,"仅静态检查需要指定 win-unpacked 目录");
    console.log(JSON.stringify({...evidence,localRendererHarness:false}));
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chatcoder-ordinary-"));
  console.log("独立目录",root);
  const app = path.join(root,"app");
  const resources = path.join(app,"resources");
  const staging = path.join(root,"fixture");
  const runtime = require("electron");
  const userData = path.join(root,"profile");
  fs.mkdirSync(userData);
  fs.mkdirSync(staging);
  // 只取项目已安装的标准 Electron，避免执行候选目录中的任何应用程序。
  const launcher = path.join(app,"ChatCoder Ordinary QA.exe");
  fs.cpSync(path.dirname(runtime), app, {recursive:true, filter:p=>{
    regular(p); return p!==runtime && path.basename(p)!=="default_app.asar";
  }});
  fs.copyFileSync(runtime, launcher);
  assert(!fs.existsSync(path.join(resources,"app.asar")));
  fs.writeFileSync(path.join(staging,"package.json"),JSON.stringify({
    name:"chatcoder-isolated-renderer",private:true,version:"1.0.0",main:"ordinary-electron.cjs"
  }));
  fs.copyFileSync(path.join(__dirname,"ordinary-electron.cjs"),path.join(staging,"ordinary-electron.cjs"));
  fs.writeFileSync(path.join(staging,"preload.cjs"),candidate.preload);
  await asar.createPackage(staging,path.join(resources,"app.asar"));
  const output = path.join(resources,"frontend");
  for (const key of new Set([...original.keys()].map(file=>path.dirname(file)))) {
    fs.mkdirSync(path.join(output,key),{recursive:true});
  }
  await Promise.all([...original.keys()].map(file=>fs.promises.copyFile(
    path.join(candidate.frontend,file),path.join(output,file),fs.constants.COPYFILE_EXCL)));
  assert.deepEqual(manifest(output),original);
  fs.writeFileSync(path.join(root,"fingerprints.json"),JSON.stringify(evidence,null,2));
  const env = { SYSTEMROOT:process.env.SYSTEMROOT, WINDIR:process.env.WINDIR,
    TEMP:root, TMP:root, HOME:root, USERPROFILE:root, APPDATA:root, LOCALAPPDATA:root, CC_ORDINARY_ROOT:root };
  const child = spawn(launcher,[
    "--user-data-dir="+userData,"--no-first-run","--noerrdialogs","--disable-background-networking","--disable-component-update",
  ],{ cwd:root,windowsHide:true,stdio:["ignore","pipe","pipe"],env });
  let stderr="";
  child.stdout.resume();
  child.stderr.on("data",s=>{ stderr=(stderr+s.toString("utf8")).slice(-850); });
  const guard = setTimeout(()=>{ if (child.exitCode===null && child.signalCode===null) child.kill(); },70000);
  let status;
  try {
    status=await new Promise((resolve,reject)=>{
      child.once("error",reject);
      child.once("close",resolve);
    });
  } finally { clearTimeout(guard); }
  const report = path.join(root,"renderer-results.json");
  assert(fs.existsSync(report),"隔离窗口没有产出结果: "+String(status)+" "+stderr);
  const result=JSON.parse(fs.readFileSync(report,"utf8"));
  console.log(JSON.stringify({evidence,result}));
  assert(status===0 && result.passed,"离线渲染器验收未通过");
}
module.exports={manifest,checkPackage};
if (require.main===module) run().catch(e=>{ console.error(e.message.slice(0,1300));process.exitCode=1; });
