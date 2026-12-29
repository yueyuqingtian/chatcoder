// 真实 Electron 主进程 + ASAR 模块解析。除免联网的固定样例外不加载用户设置或桌面窗口。
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const asar = require("@electron/asar");
const electron = require("electron");

async function testArchive() {
  const root=path.resolve(__dirname,"../../..");
  const work=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"cc-cordis-archive-")));
  const source=path.join(work,"source");
  const archive=path.join(work,"app.asar");
  function copy(file) {
    const out=path.join(source,file);
    fs.mkdirSync(path.dirname(out),{recursive:true});
    fs.copyFileSync(path.join(root,file),out,fs.constants.COPYFILE_EXCL);
  }
  for (const file of ["electron/cordis-host.cjs","electron/cordis-install.cjs","electron/preload.cjs","electron/desktop-plugins.cjs",
    "frontend/tests/installed/reading-sample.cjs",
    "frontend/tests/installed/cordis-host.fixture.cjs"]) copy(file);
  const runtime="electron/vendor/node_modules";
  fs.cpSync(path.join(root,runtime),path.join(source,runtime),{recursive:true,errorOnExist:true,force:false});
  fs.writeFileSync(path.join(source,"package.json"),JSON.stringify({
    name:"chatcoder-cordis-isolated-check",version:"0.0.0",main:"main.cjs",
  }),{flag:"wx"});
  fs.writeFileSync(path.join(source,"main.cjs"),[
    'const {app}=require("electron");',
    'const path=require("node:path");',
    'const fs=require("node:fs");',
    'const out=path.dirname(app.getAppPath());',
    'function end(error) {',
    '  fs.writeFileSync(path.join(out,"electron-result.json"),JSON.stringify({',
    '    version:process.versions.electron,asar:app.getAppPath().endsWith(".asar"),',
    '    issue:error ? String(error?.stack||error):process.exitCode?"fixture failed":"",',
    '  }),{flag:"wx"});',
    '  app.exit(error||process.exitCode ? 1 : 0);',
    '}',
    'process.once("uncaughtException",end);',
    'app.setPath("userData",path.join(out,"profile"));',
    'app.setPath("sessionData",path.join(out,"cache"));',
    'app.disableHardwareAcceleration();',
    'app.whenReady().then(()=>require("./frontend/tests/installed/cordis-host.fixture.cjs")).then(()=>end(),end);',
  ].join("\n"),{flag:"wx"});
  await asar.createPackage(source,archive);
  const env={...process.env};
  delete env.ELECTRON_RUN_AS_NODE;
  const child=spawnSync(electron,[archive,"--user-data-dir="+path.join(work,"profile")],{
    cwd:work,windowsHide:true,timeout:50000,encoding:"utf8",env,
  });
  if(child.error) throw child.error;
  const file=path.join(work,"electron-result.json");
  if(child.status!==0||!fs.existsSync(file)) {
    console.error("Electron fixture",child.status,(child.stderr||"").slice(-1400));
  }
  const result=JSON.parse(fs.readFileSync(file,"utf8"));
  assert.equal(result.issue,"",result.issue);
  assert.equal(child.status,0);
  assert.ok(result.asar && result.version);
  console.log(JSON.stringify(result));
}
testArchive().catch(err=>{console.error(err);process.exitCode=1;});
