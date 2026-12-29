// plan-auth23-2 双构建延续同一资料身份，不读取真实桌面目录。
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const {bindUn8Profile,bindDailyProfile,modes}=require("./native-identity.cjs");
const {parseArgs}=require("../tools/build-native-installer.cjs");
const {registerUpgradeMenuItem,autoUpgradeLegacyProfile}=require("./native-profile-upgrade.cjs");
const {createHash}=require("node:crypto");
const {sha256File}=require("./native-profile-files.cjs");

test("检测到旧库时失败不创建空白新版，重启可重试，且永不覆盖已有库",async t=>{
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"migration-retry-")));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const local=path.join(root,"local"),legacyDir=path.join(local,"chatcoder");
  const backendHome=path.join(root,"engine"),userData=path.join(root,"user");
  fs.mkdirSync(legacyDir,{recursive:true});fs.mkdirSync(backendHome);fs.mkdirSync(userData);
  const legacy=path.join(legacyDir,"chatcoder.db"),exePath=path.join(root,"fake.exe");
  fs.writeFileSync(legacy,"legacy-fixture");fs.writeFileSync(exePath,"fake-binary");
  const revision=createHash("sha256").update("fake-binary").digest("hex");
  const args={exePath,revision,backendHome,userData,hostCliEnv:{LOCALAPPDATA:local,USERPROFILE:root}};
  let called=0;
  const fakeRun=async(_exe,source,stage)=>{
    assert.equal(source,legacy);called++;
    if(called===1)throw new Error("snapshot_timed_out");
    fs.writeFileSync(path.join(stage,".chatcoder-rust-profile"),"fixture");
    const db=path.join(stage,"chatcoder.sqlite3");
    fs.writeFileSync(db,"upgraded-fixture");
    const receipt={sessions_copied:1,messages_copied:1,target_sha256:sha256File(db)};
    fs.writeFileSync(path.join(stage,"upgrade-receipt.json"),JSON.stringify(receipt));
    return receipt;
  };
  const first=await autoUpgradeLegacyProfile({...args,run:fakeRun});
  assert.equal(first.migrated,false);assert.match(first.error,/snapshot_timed_out/);
  assert.equal(fs.existsSync(path.join(backendHome,"rust-profile")),false);
  assert.equal(fs.readFileSync(legacy,"utf8"),"legacy-fixture");
  const second=await autoUpgradeLegacyProfile({...args,run:fakeRun});
  assert.equal(second.migrated,true);assert.equal(called,2);
  const liveDb=path.join(backendHome,"rust-profile","chatcoder.sqlite3");
  assert.equal(fs.readFileSync(liveDb,"utf8"),"upgraded-fixture");
  assert.equal(fs.existsSync(path.join(backendHome,"rust-profile","supplemental-resources-receipt.json")),true);
  fs.writeFileSync(liveDb,"new-user-data");
  const third=await autoUpgradeLegacyProfile({...args,run:fakeRun});
  assert.equal(third.reason,"already_initialized");assert.equal(called,2);
  assert.equal(fs.readFileSync(liveDb,"utf8"),"new-user-data");
});

test("首次升级发现任一非空或未完成目标档案时，不运行复制、不发布附件",async t=>{
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"migration-preflight-")));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const local=path.join(root,"local"),legacyDir=path.join(local,"chatcoder"),backendHome=path.join(root,"engine");
  fs.mkdirSync(path.join(legacyDir,"uploads"),{recursive:true});
  fs.mkdirSync(path.join(backendHome,"rust-profile"),{recursive:true});
  fs.writeFileSync(path.join(legacyDir,"chatcoder.db"),"fixture");
  fs.writeFileSync(path.join(legacyDir,"uploads","note.txt"),"old");
  const existing=path.join(backendHome,"rust-profile","preserve.txt");
  fs.writeFileSync(existing,"existing");
  const exePath=path.join(root,"fake.exe");
  fs.writeFileSync(exePath,"fake");
  let called=0;
  const result=await autoUpgradeLegacyProfile({exePath,revision:sha256File(exePath),backendHome,
    hostCliEnv:{LOCALAPPDATA:local,USERPROFILE:root},run:async()=>{called++;throw Error("must-not-run");}});
  assert.equal(result.migrated,false);assert.ok(result.error);assert.equal(called,0);
  assert.equal(fs.readFileSync(existing,"utf8"),"existing");
  assert.equal(fs.existsSync(path.join(backendHome,"uploads")),false);
  assert.equal(fs.readFileSync(path.join(legacyDir,"uploads","note.txt"),"utf8"),"old");
});
test("两个 UN8 构建使用相同资料标记，预览和验收仍各自隔离",t=>{
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"ar23-test-")));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=bindUn8Profile(root);
  assert.notEqual(dir,path.join(root,modes.preview.name));
  const marker=path.join(dir,"profile-identity.json");
  const initial=fs.readFileSync(marker,"utf8");
  assert.equal(JSON.parse(initial).profile,"native-un8-20261222-1140");
  assert.equal(bindUn8Profile(root),dir);
  assert.equal(fs.readFileSync(marker,"utf8"),initial);
  const meta={profile:modes.daily.profile,sourceSha256:"a".repeat(64),revision:"b".repeat(64)};
  assert.notEqual(bindDailyProfile(root,meta),dir);
  assert.throws(()=>bindDailyProfile(root,{...meta,revision:"c".repeat(64)}));
  fs.writeFileSync(marker,"{}");
  assert.throws(()=>bindUn8Profile(root));
  assert.equal(fs.readFileSync(marker,"utf8"),"{}");
});
test("只有明确选择 UN8 的构建才携带该渠道身份",()=>{
  assert.equal(parseArgs(["--un8","first"]).un8,true);
  assert.equal(parseArgs(["second","--un8","--dir-only"]).un8,true);
  assert.equal(parseArgs(["other"]).un8,undefined);
  assert.throws(()=>parseArgs(["--un8","--un8","other"]));
});
test("补迁前要求明确确认且拒绝其他窗口",async()=>{
  let menu,opened=0,asked=0;
  const win={isDestroyed:()=>false};
  registerUpgradeMenuItem({
    dialog:{async showOpenDialog(){opened++;return {filePaths:["demo.db"]};},
      async showMessageBox(opt,options){asked++;assert.equal(options.defaultId,0);return {response:0};}},
    Menu:{getApplicationMenu(){return {append(item){menu=item;}};},setApplicationMenu(){}},
    MenuItem:class{constructor(opts){return opts;}},
    getMainWindow:()=>win,exePath:"disabled",currentProfile:"demo",
  });
  const click=menu.submenu.find(x=>x.label.includes("补迁")).click;
  click({},{});assert.equal(opened,0);
  click({},win);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(opened,1);assert.equal(asked,1);
});
