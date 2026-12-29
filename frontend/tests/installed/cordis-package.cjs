"use strict";
// 只运行独立的隔离入口，不执行正式主进程、安装器或候选 exe。
// 来源同 design-support/ordinary-package；复用其完整普通包与 Electron 资源核验。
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

const {manifest, checkPackage}=require("../design-support/ordinary-package.cjs");
const vendor=require("../../scripts/vendor-evidence.cjs");

async function stageRuntime(staging, candidateFolder) {
  const archive=candidateFolder && path.join(candidateFolder,"resources/app.asar");
  const extract=name=>archive ? asar.extractFile(archive,path.normalize(name)) : fs.readFileSync(path.join(repo,name));
  const write=(name,bytes)=>{
    const target=path.resolve(staging,name);
    assert.ok(target.startsWith(staging+path.sep));
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.writeFileSync(target,bytes,{flag:"wx"});
  };
  const modules={};
  for (const file of ["electron/cordis-host.cjs","electron/cordis-install.cjs","electron/desktop-plugins.cjs"]) {
    const bytes=extract(file);
    assert.equal(sha(bytes),sha(fs.readFileSync(path.join(repo,file))));
    write(file,bytes);
    modules[file]=sha(bytes);
  }
  const source=vendor.input(path.join(repo,"electron/vendor"),()=>{});
  const accepted=archive?await vendor.forBuilder(source,repo,require("../../../package.json").build):source;
  const evidence=vendor.packed(accepted,extract);
  for (const [name,expected] of accepted.required) {
    const bytes=extract(name);
    assert.equal(sha(bytes),expected);
    write(name,bytes);
  }
  fs.copyFileSync(path.join(__dirname,"reading-sample.cjs"),path.join(staging,"reading-sample.cjs"));
  return {...evidence,modules};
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
  const launcher = path.join(app,"ChatCoder Cordis QA.exe");
  fs.cpSync(path.dirname(runtime), app, {recursive:true, filter:p=>{
    regular(p); return p!==runtime && path.basename(p)!=="default_app.asar";
  }});
  fs.copyFileSync(runtime, launcher);
  assert(!fs.existsSync(path.join(resources,"app.asar")));
  fs.writeFileSync(path.join(staging,"package.json"),JSON.stringify({
    name:"chatcoder-isolated-renderer",private:true,version:"1.0.0",main:"cordis-electron.cjs"
  }));
  fs.copyFileSync(path.join(__dirname,"cordis-electron.cjs"),path.join(staging,"cordis-electron.cjs"));
  fs.writeFileSync(path.join(staging,"preload.cjs"),candidate.preload);

  evidence.cordis=await stageRuntime(staging,process.argv[3]&&path.resolve(process.argv[3]));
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
  console.log(JSON.stringify({index:evidence.index,host:evidence.cordis,hasCandidate:!!evidence.candidate,
    passed:result.passed,connector:result.connector,states:result.states,blocked:result.blocked,failures:result.failures}));
  assert(status===0 && result.passed,"离线渲染器验收未通过");
}
run().catch(e=>{ console.error(e.message.slice(0,1300));process.exitCode=1; });

