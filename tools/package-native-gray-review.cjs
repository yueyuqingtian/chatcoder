"use strict";
// Offline stock Electron assembly from one approved, bounded capsule. Does not execute
// Electron, Rust sidecar, Probe, an installer or an existing desktop package.
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const {createHash}=require("node:crypto"),{spawnSync}=require("node:child_process");
const repo=path.resolve(__dirname,".."),branch=path.join(repo,".pack-chatcoder-dec22-20261222-0248-rc1","vue-rc4");
const knownSource="ec7ce399c1f9e586f56c4ea12ff7e183de5fdbc6f0e9a14e588773e5658b9afd";
const knownTree="5898043e476a9263f6dfa74e9ea59fe17fb2438013e4dde3dbe5855f65fb7806";
const graphSha="def2ddf533e6eca0e3860fd212619e74dfdbb0c0efb8dd0e55dea2d1c579b1e8";
const zipSha="11c395820a5aaa8ebcc0686b476d0ac98a730274ebfbdc8cf5538a7c2815cb5d";
const zip=path.join(repo,".pack-chatcoder-focus22-20261222-0110-hotfix1","build-env","appdata-local","electron","Cache",
  "bfa62fe1b54e5e709b522b5f731c7644136b8ab3a8123f8d2facc4ecf2b925fe","electron-v44.4.5-win32-x64.zip");
const tool=path.join(repo,".pack-chatcoder-s17-20261221-155802-976cd2","qa-env","builder-cache","7zip@1.0.0","7zip-win-x64-1nrf7","bin","7za.exe");
const toolSha="223b873c50380fe9a39f1a22b6abf8d46db506e1c08d08312902f6f3cd1f7ac3";
const hashes=/^[a-f0-9]{64}$/;
const sha=b=>createHash("sha256").update(b).digest("hex");
const slash=v=>v.replace(/\\/g,"/");
const metadata=p=>JSON.parse(fs.readFileSync(p,"utf8"));
const save=(f,v)=>fs.writeFileSync(f,JSON.stringify(v,null,2)+"\n",{flag:"wx"});
function plain(p,dir){
  assert(path.isAbsolute(p)&&path.resolve(p)===p);
  const st=fs.lstatSync(p);
  assert(dir?st.isDirectory():st.isFile(),"missing/nonordinary: "+p);
  assert.equal(fs.realpathSync.native(p).toLowerCase(),p.toLowerCase(),"indirect path: "+p);
  return st;
}
function checked(p,expected){
  plain(p,false);
  const actual=sha(fs.readFileSync(p));
  if(expected!==undefined)assert.equal(actual,expected,p);
  return actual;
}
function pe(p){
  const b=fs.readFileSync(p),offset=b.readUInt32LE(0x3c);
  assert(b.subarray(0,2).toString()==="MZ"&&b.readUInt32LE(offset)===0x4550&&b.readUInt16LE(offset+4)===0x8664,p);
  return {bytes:b.length,sha256:sha(b)};
}
function descendants(base){
  plain(base,true);
  const all=[];
  function walk(dir){
    for(const item of fs.readdirSync(dir,{withFileTypes:true})){
      const file=path.join(dir,item.name),rel=slash(path.relative(base,file));
      assert(!item.isSymbolicLink()&&!/(^|\/)\.(?:env|git)|\.(?:py[cd]?|sqlite3?|db3?)$/i.test(rel),rel);
      if(item.isDirectory()){plain(file,true);walk(file);}
      else{assert(item.isFile(),rel);all.push([rel,checked(file)]);}
    }
  }
  walk(base);
  return all.sort(([a],[b])=>a<b?-1:a>b?1:0);
}
const cli=process.argv.slice(2);
const history=cli[0]==="--authorized-projection";
const scope=history?"authorized_projection":"synthetic";
assert(process.platform==="win32"&&cli.length===(history?6:3),
  "Usage: package-native-gray-review.cjs [--authorized-projection] <new-root-nonce> <repo-engine-exe> <engine-sha> [approved-projection-manifest-sha verified-backup-sha]");
const [nonce,input,engineSha,expectedCapsule,expectedBackup]=history?cli.slice(1):cli;
if(history)assert(hashes.test(expectedCapsule)&&hashes.test(expectedBackup),"exact approved projection and backup receipts required");
assert(/^[a-f0-9]{32}$/.test(nonce)&&hashes.test(engineSha));
const engine=path.resolve(input);
assert.equal(engine,input,"engine path must be exact absolute");
const engineParts=path.relative(repo,engine).split(path.sep);
assert(engineParts.length>=2&&/^\.pack-chatcoder-gray-engine-[\w.-]+$/.test(engineParts[0])&&engineParts.at(-1)==="chatcoder-gray-review.exe"&&
  !engineParts.includes(".."),"engine must come from an explicit, repository-only fresh build output");
checked(engine,engineSha);
assert.equal(pe(engine).sha256,engineSha);
const lad=process.env.LOCALAPPDATA;
assert(typeof lad==="string"&&path.isAbsolute(lad)&&path.resolve(lad)===lad);
const parent=path.join(lad,"Temp"),root=path.join(parent,"ChatCoder-Gray-Review-"+nonce);
for(const p of [lad,parent,root,path.join(root,"capsule")])plain(p,true);
assert.deepEqual(fs.readdirSync(root).sort(),["capsule"],"review root already has other data; no overwrite");
const capsule=path.join(root,"capsule");
assert.deepEqual(fs.readdirSync(capsule).sort(),["review-manifest.json","review.sqlite3"],"only the producer-created capsule is accepted");
const capsuleMeta=path.join(capsule,"review-manifest.json");
const cap=plain(capsuleMeta,false);
assert(cap.size>0&&cap.size<=4096);
// The approved projection binds to external receipts by digest only. Never
// accept the source archive path or open either database as a pack operation.
const capsuleBytes=fs.readFileSync(capsuleMeta),capsuleManifestSha=sha(capsuleBytes);
assert.equal(capsuleManifestSha,history?expectedCapsule:"68053ec19c66ed9bff0e49a8008f6360691d6408837e0828a68aa618c207eb1d","unexpected capsule receipt");
const c=JSON.parse(capsuleBytes.toString("utf8"));
const keys=["schema","source_kind","sqlite_sha256","sqlite_bytes","project_id",...(history?["parent_backup_sha256"]:[])];
assert(Object.keys(c).length===keys.length&&keys.every(k=>Object.hasOwn(c,k))&&c.schema==="chatcoder-gray-review-capsule-v1"&&
  c.source_kind===scope,"unexpected capsule scope");
assert(Number.isSafeInteger(c.sqlite_bytes)&&c.sqlite_bytes>=512&&c.sqlite_bytes<=64*1024*1024&&
  plain(path.join(capsule,"review.sqlite3"),false).size===c.sqlite_bytes&&
  typeof c.sqlite_sha256==="string"&&hashes.test(c.sqlite_sha256)&&Number.isSafeInteger(c.project_id)&&c.project_id>0);
if(history)assert.equal(c.parent_backup_sha256,expectedBackup,"different projection cohort");
else assert(c.project_id===11&&c.sqlite_sha256==="3b9d9203957a42c37b50b193381fb3bb9435bb0af0fb842b4aa8e2bdea83cbf5","unexpected synthetic fixture");
const rootsForAcl=[root,capsule, capsuleMeta,path.join(capsule,"review.sqlite3")];
function verifyAcl(){
  // Windows system PowerShell in pack-time only. Query security descriptors,
  // never open SQLite, launch the app, change permissions or execute from PATH.
  const sys=process.env.SystemRoot;
  assert(typeof sys==="string"&&path.isAbsolute(sys)&&path.resolve(sys)===sys);
  const ps=path.join(sys,"System32","WindowsPowerShell","v1.0","powershell.exe");
  plain(ps,false);
  const q=p=>"'"+p.replace(/'/g,"''")+"'";
  const args=rootsForAcl.map(q).join(",");
  const program=
    "$ErrorActionPreference='Stop';$paths=@("+args+");"+
    "$self=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;"+
    "$sys='S-1-5-18';$full=[Security.AccessControl.FileSystemRights]::FullControl;"+
    "for($i=0;$i -lt $paths.Count;$i++){$p=$paths[$i];$item=Get-Item -LiteralPath $p;"+
    "if($item.Attributes -band [IO.FileAttributes]::ReparsePoint){exit 21};"+
    "$acl=Get-Acl -LiteralPath $p;"+
    "if($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -cne $self){exit 22};"+
    "if($i -eq 0 -and !$acl.AreAccessRulesProtected){exit 23};"+
    "$rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]));"+
    "if($rules.Count -ne 2){exit 24};$sids=@($rules|ForEach-Object{$_.IdentityReference.Value});"+
    "if($sids -notcontains $self -or $sids -notcontains $sys){exit 25};"+
    "foreach($r in $rules){if($r.AccessControlType -ne 'Allow' -or (($r.FileSystemRights -band $full) -ne $full)){exit 26};"+
    "if($i -eq 0 -and ($r.IsInherited -or $r.InheritanceFlags -ne 'ContainerInherit, ObjectInherit' -or $r.PropagationFlags -ne 'None')){exit 27}}};"+
    "[Console]::Write('CHATCODER_PRIVATE_REVIEW_ACL_V1');";
  const got=spawnSync(ps,["-NoProfile","-NonInteractive","-EncodedCommand",Buffer.from(program,"utf16le").toString("base64")],
    {windowsHide:true,encoding:"utf8",timeout:12000,cwd:root,
      env:{SystemRoot:sys,WINDIR:sys,PATH:path.join(sys,"System32")}});
  assert.equal(got.status,0,"private root/capsule DACL verification declined ("+got.status+")");
  assert.equal(got.stdout,"CHATCODER_PRIVATE_REVIEW_ACL_V1");
}
verifyAcl();
checked(zip,zipSha);checked(tool,toolSha);
checked(path.join(branch,"native-graph.json"),graphSha);
const graph=metadata(path.join(branch,"native-graph.json"));
assert.equal(graph.sourceSha256,knownSource);
assert.equal(graph.kind,"desktop-vue");
assert.deepEqual(graph.react,[]);
const sourceFrontend=path.join(branch,"dist");
const frontend=descendants(sourceFrontend);
const assets=Object.fromEntries(frontend);
assert.equal(frontend.length,601);
assert.equal(sha(frontend.map(([r,h])=>r+"\0"+h+"\n").join("")),knownTree);
assert.deepEqual(frontend.filter(([r])=>r.endsWith(".html")).map(([r])=>r),["index.html","microapp.html","pet.html"]);
assert(graph.workerEntries.length===2&&graph.workerEntries.every(w=>Object.hasOwn(assets,w)));
for(const row of graph.chunks)assert.equal(assets[row.file],row.sha);
const dest=path.join(root,"bundle","win-unpacked"),res=path.join(dest,"resources");
fs.mkdirSync(path.dirname(dest));fs.mkdirSync(dest);
const sys=process.env.SystemRoot;
const e=spawnSync(tool,["x",zip,"-o"+dest,"-y"],{cwd:root,env:{SystemRoot:sys,WINDIR:sys,PATH:""},
  timeout:80000,windowsHide:true,encoding:"utf8"});
assert.equal(e.status,0,e.stderr||e.error?.message);
const productName=history?"ChatCoder History Review":"ChatCoder Gray Review";
const stock=path.join(dest,"electron.exe"),appExe=path.join(dest,productName+".exe");
plain(dest,true);plain(res,true);plain(stock,false);assert(!fs.existsSync(appExe)&&!fs.existsSync(path.join(res,"app.asar")));
const rawElectron=pe(stock);
fs.renameSync(stock,appExe);
assert.deepEqual(pe(appExe),rawElectron,"only stock executable rename allowed");
const fallback=path.join(res,"default_app.asar");
if(fs.existsSync(fallback)){plain(fallback,false);fs.unlinkSync(fallback);}
const appRoot=path.join(res,"app"),engineRoot=path.join(res,"gray-engine"),web=path.join(res,"frontend");
for(const q of [appRoot,engineRoot,web])fs.mkdirSync(q);
for(const n of ["ui-home","ui-roaming","ui-temp","ui-userdata","ui-session","ui-logs","ui-crash"])fs.mkdirSync(path.join(root,n));
const targetEngine=path.join(engineRoot,"chatcoder-gray-review.exe");
fs.copyFileSync(engine,targetEngine,fs.constants.COPYFILE_EXCL);checked(targetEngine,engineSha);
const hosts={};
for(const n of ["native-gray-review.cjs","native-gray-review-preload.cjs"]){
  const src=path.join(repo,"electron",n),dest=path.join(appRoot,n);
  hosts[n]=checked(src);
  fs.copyFileSync(src,dest,fs.constants.COPYFILE_EXCL);checked(dest,hosts[n]);
}
for(const [rel,h] of frontend){
  const target=path.join(web,rel);
  fs.mkdirSync(path.dirname(target),{recursive:true});
  fs.copyFileSync(path.join(sourceFrontend,rel),target,fs.constants.COPYFILE_EXCL);
  checked(target,h);
}
assert.deepEqual(descendants(web),frontend);
save(path.join(appRoot,"gray-assets.json"),assets);
save(path.join(appRoot,"package.json"),{
  name:history?"chatcoder-history-review":"chatcoder-gray-review",productName,version:"0.10.7",private:true,
  main:"native-gray-review.cjs",chatcoderGrayReview:{schema:"chatcoder-gray-review-host-v1",scope,
    engineSha256:engineSha,frontendSourceSha256:knownSource,assetTreeSha256:knownTree,
    ...(history?{projectId:c.project_id,parentBackupSha256:expectedBackup}:{fixtureId:"dec22-gray-review-fixture-v1"}),
    capsuleManifestSha256:capsuleManifestSha,sqliteSha256:c.sqlite_sha256},
});
assert.deepEqual(fs.readdirSync(res).sort(),["app","frontend","gray-engine"],"unexpected runtime resources");
verifyAcl();
const proof={schema:"chatcoder-gray-review-pack-v1",scope,qualification:"static_only",
  appExe,appExecutable:pe(appExe),engine:pe(targetEngine),hosts,assets:{count:frontend.length,tree:knownTree,source:knownSource},
  capsuleManifestSha256:capsuleManifestSha,capsuleOpenedByPacker:false,noInstallation:true,
  hiddenLaunch:history?false:{syntheticOnly:true,oneUse:true,visibilityOnly:true,authorization:false,
    externalSupervisor:{schema:"chatcoder-gray-review-synthetic-engine-lease-v1",leaseFile:"synthetic-engine-lease.json",
      engineSha256:"1a509a3d926bdeaa612ddd72048c1e40fad3c94ce7a5a5c47651ba5a7db9e360",leaseCreatedByPacker:false,shutdownEvidence:"external_supervisor_required"}},
  ...(history?{authorizedProjection:{cohortBackupSha256:expectedBackup,rawBackupCarried:false},normalProduct:false}:{}),
  profileAclVerifiedByPacker:true,osEgressVerified:false,hiddenSupervisorVerified:false,
  launchVerified:false,installer:false,originalDataAccessed:false};
save(path.join(root,"gray-review-package.json"),proof);
console.log(JSON.stringify(proof));
