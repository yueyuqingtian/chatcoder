"use strict";
// Windows 本地正式前端 + 实际 main.cjs/preload + Rust 候选。仅合成独立包、无更新、无签名发布。
const assert=require("node:assert/strict");
const fs=require("node:fs");
const child=require("node:child_process");
const os=require("node:os");
const path=require("node:path");
const net=require("node:net");
const crypto=require("node:crypto");
const root=path.resolve(__dirname,"..");
const frozenPreview=require("./backend-qa/frozen-preview.cjs");
// --frozen 要求传入候选内的正式资源目录、候选清单哈希与独立核对的 Rust 哈希。
// 观察器只进新建的 QA 包；不修改候选，不启动现有安装或用户档案。
const sha=file=>crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");


async function drive(dist){
  const cwd=process.cwd();
  assert(path.basename(cwd).startsWith("chatcoder-offline-")&&root!==cwd);
  assert(fs.statSync(path.join(dist,"index.html")).isFile()&&!fs.existsSync(path.join(dist,"performance.html")));
  const frozen=process.argv.includes("--frozen");
  const input=frozen?frozenPreview.verify(root,path.dirname(cwd),dist,process.argv[7],process.argv[8]):null;
  const {build,Platform,Arch}=require("electron-builder");
  const asar=require("@electron/asar");
  const pkg=JSON.parse(fs.readFileSync(path.join(root,"package.json"),"utf8"));
  const config=structuredClone(pkg.build);
  function write(name,value){
    const nameInStage=path.resolve(cwd,name);
    assert(!path.relative(cwd,nameInStage).startsWith("..")&&!fs.existsSync(nameInStage));
    fs.mkdirSync(path.dirname(nameInStage),{recursive:true});
    fs.writeFileSync(nameInStage,value,{flag:"wx"});
  }
  const copy=name=>write(name,fs.readFileSync(path.join(root,name)));
  for(const name of fs.readdirSync(path.join(root,"electron"))){
    if (/^[\w.-]+\.cjs$/.test(name)&&!/\.(test|harness)\./.test(name))copy("electron/"+name);
  }
  for(const name of ["tools/check-desktop-resources.cjs","electron/loading.html","electron/vendor/gsap.min.js",
      "electron/build/icon.png","CHANGELOG.md"])copy(name);
  if(input) input.copyNative(write);
  else for(const name of ["server/dist/chatcoder-native/chatcoder-server-rs.exe",
      "server/dist/chatcoder-native/coverage.json"])copy(name);
  const vendor=require("../frontend/scripts/vendor-evidence.cjs");
  const inputs=vendor.input(path.join(root,"electron/vendor"),(file,to)=>write(to,fs.readFileSync(file)));
  // 保留资源映射，但这里不打包 Python 或旧安装产物。
  config.extraResources=config.extraResources.filter(x=>!x.from.startsWith("server/")||x.from.endsWith("chatcoder-native"));
  config.directories.output="staging";
  config.win={target:["dir"],signAndEditExecutable:false};
  delete config.nsis;delete config.publish;
  config.electronVersion=require("electron/package.json").version;
  config.electronDist=path.dirname(require("electron"));
  config.executableName="ChatCoderCold";
  assert.equal(config.npmRebuild,false);
  const evidence=await vendor.forBuilder(inputs,cwd,config);
  const main="electron/observe.cjs";
  write(main,fs.readFileSync(path.join(root,"tools/backend-qa/observe-desktop.cjs")));
  write("package.json",JSON.stringify({name:"chatcoder-offline",version:pkg.version,description:"QA",main,author:"QA",build:config}));
  fs.cpSync(dist,path.join(cwd,"client/dist"),{recursive:true,filter:p=>!path.basename(p).startsWith(".")&&!fs.lstatSync(p).isSymbolicLink()});
  const canary="QA_NOT_A_SETTING_"+crypto.randomUUID();
  write("server/.env",canary);write("client/dist/.env.local",canary);
  await build({projectDir:cwd,targets:Platform.WINDOWS.createTarget("dir",Arch.x64),publish:"never"});
  const target=path.join(cwd,"staging","win-unpacked"),res=path.join(target,"resources");
  const archive=path.join(res,"app.asar");
  assert(!asar.listPackage(archive).some(x=>/[\\/]\.env/i.test(x)));
  assert(!fs.readFileSync(archive).includes(canary));
  for(const name of ["electron/main.cjs","electron/preload.cjs","electron/backend-runtime.cjs","electron/native-preview.cjs"]){
    assert(asar.extractFile(archive,name).equals(fs.readFileSync(path.join(root,name))));
  }
  const verified=vendor.packed(evidence,file=>asar.extractFile(archive,file));
  assert.equal(sha(path.join(res,"frontend/index.html")),sha(path.join(dist,"index.html")));
  input?.compare(asar,archive,target,verified);
  const engine="chatcoder-server-rs.exe",native="server/chatcoder-native";
  assert.equal(sha(path.join(res,native,engine)),sha(path.join(cwd,"server/dist/chatcoder-native",engine)));
  assert(!fs.existsSync(path.join(res,"frontend/.env.local")));
  const runs=Number(process.argv[4]??1);
  const paint=process.argv[5]==="--paint";
  assert(Number.isInteger(runs)&&runs>=1&&runs<=12);
  for(let run=0; run<runs; run++){
  const profile=fs.mkdtempSync(path.join(cwd,"chatcoder-offline-"));
  const out=path.join(profile,"preview-result.json");
  const app=fs.readdirSync(target).filter(x=>x.endsWith(".exe"));
  assert.equal(app.length,1);
  const busy=net.createServer(s=>{s.destroy();});
  await new Promise(ok=>busy.listen(0,"127.0.0.1",ok));
  const port=busy.address().port;
  try{
    const env={...process.env,CHATCODER_PORT:String(port),CHATCODER_DESKTOP_PREVIEW:"rust-synthetic",
      CHATCODER_QA_RESULT:out,CHATCODER_QA_PAINT:paint?"1":"0"};
    delete env.NODE_PATH;
    const proc=child.spawn(path.join(target,app[0]),["--chatcoder-native-preview",
      "--disable-background-networking","--disable-component-update","--disable-sync",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
      "--user-data-dir="+path.join(profile,"profile")],
      {cwd,env,windowsHide:true,stdio:"ignore"});
    const timer=setTimeout(()=>{if(proc.exitCode===null)require("../electron/backend-runtime.cjs").stopOwned(proc);},50000);
    const code=await new Promise((resolve,reject)=>{
      proc.once("error",reject);proc.once("exit",resolve);
    });
    clearTimeout(timer);
    assert(fs.existsSync(out),"missing observer result: "+code);
    const v=JSON.parse(fs.readFileSync(out,"utf8"));
    const addr=v.port,pid=v.pid;
    const shutdown=addr&&pid?!(await require("../electron/backend-runtime.cjs").checkHealth(addr,350)):false;
    const result={...v,closed:shutdown,notOwnPortIntact:busy.listening&&port!==addr,
      rendererMatches:!!pid&&v.rendererHealth===pid,sha256:sha(path.join(res,native,engine)),index:sha(path.join(dist,"index.html"))};
    for (const k of ["port","pid","rendererHealth"])delete result[k];
    input?.compare(asar,archive,target,verified);
    if(input)result.frozen=input.summary;
    console.log(JSON.stringify(result));
    assert.equal(code,0);
    assert(!v.problem && v.packaged && v.opened && v.fresh && v.engine==="rust" && v.empty);
    assert(v.composer > 0 && v.live===1 && v.globalUpgrade===1 && !v.consoleErrors && v.view.widgets>0 && v.view.overflow<=1 && !v.visible);
    for (const p of ["projects","sessions","settings/global","models","providers","skills","approvals/pending"]){
      assert(v.observed.includes("/api/"+p),"missing startup API: "+p);
    }
    assert(v.nullOrigin===403 && v.otherOrigin===403 && v.goodOrigin==="chatcoder-ui://workspace");
    if(paint){
      const current=v.prepaint;
      assert(current.editor && current.released && current.valid && current.defaultWorld && current.rendererStored && current.mirrorMatch);
      assert(v.loading?.valid && v.loading.defaultWorld && v.loading.light===current.light);
    }
    assert(result.rendererMatches && shutdown && result.notOwnPortIntact && !v.failed.length);
  }finally{busy.close();}
  }
}

const arg=process.argv[2];
if(arg==="--stage"){
  drive(path.resolve(process.argv[3])).then(()=>process.exit(0)).catch(e=>{console.error(e);process.exit(1);});
}else{
  assert(process.platform==="win32"&&arg,"provide a trusted, compressed dist directory on Windows");
  const extra=[];
  if(process.argv.includes("--frozen")){
    assert(process.argv.length===8 && process.argv[4]==="--paint" && process.argv[5]==="--frozen",
      "需要：候选资源目录 1 --paint --frozen 候选清单SHA256 已核RustSHA256");
    assert.equal(process.argv[3],"1","正式候选只进行一次隐藏启动");
    frozenPreview.verify(root,os.tmpdir(),arg,process.argv[6],process.argv[7]);
    extra.push("--frozen",process.argv[6],process.argv[7]);
  }
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),"chatcoder-offline-"));
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
    /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PROCESSOR_ARCHITECTURE|PROGRAMFILES|PROGRAMFILES\(X86\))$/i.test(key)));
  Object.assign(env,{HOME:cwd,USERPROFILE:cwd,APPDATA:cwd,LOCALAPPDATA:cwd,TMP:cwd,TEMP:cwd,
    NODE_PATH:path.join(root,"node_modules"),NODE_ENV:"test",CSC_IDENTITY_AUTO_DISCOVERY:"false",npm_config_offline:"true"});
  const runs=Number(process.argv[3]??1);
  assert(Number.isInteger(runs)&&runs>=1&&runs<=12);
  const r=child.spawnSync(process.execPath,[...require("./run-desktop-builder.cjs").compatibility(),__filename,"--stage",path.resolve(arg),String(runs),...(process.argv[4]==="--paint"?["--paint"]:[]),...extra],
    {cwd,env,stdio:"inherit",windowsHide:true,timeout:210000+runs*50000});
  if(r.error)throw r.error;
  process.exitCode=r.status??1;
}
