"use strict";
// 固定 Windows 单件后端。先对隔离快照编译和验活，最后才创建 dist 与清单。
// node tools/stage-rust-backend.cjs <1217-rust-final> （参数为唯一标签，不接受路径）
const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const {spawnSync}=require("node:child_process");
const {createHash}=require("node:crypto");
const assert=require("node:assert/strict");
const {performance}=require("node:perf_hooks");
const sha=data=>createHash("sha256").update(data).digest("hex");
const tag=process.argv[2];
assert.equal(process.platform,"win32");
assert(process.argv.length===3 && /^\d{4}-rust-[a-z0-9-]{1,23}$/.test(tag));
const base=path.resolve(__dirname,"..");
const source=path.join(base,"server-rs");
const tmp=path.resolve(os.tmpdir());
const target=path.resolve(process.env.CARGO_TARGET_DIR);
const output=path.join(tmp,"backend-resources-"+tag);
const cargo=path.join(process.env.CARGO_HOME,"bin","cargo.exe");
const compiler=path.join(process.env.CARGO_HOME,"bin","rustc.exe");
const binary="chatcoder-server-rs.exe";
const relative="chatcoder-native/"+binary;

function folder(p){
  assert(path.isAbsolute(p));
  for(let dir=p;dir!==path.dirname(dir);dir=path.dirname(dir)){
    const stat=fs.lstatSync(dir);
    assert(stat.isDirectory() && !stat.isSymbolicLink(),"非普通目录");
  }
}
function read(p){
  const stat=fs.lstatSync(p);
  assert(stat.isFile() && !stat.isSymbolicLink());
  return fs.readFileSync(p);
}
function fresh(p,data){
  fs.writeFileSync(p,data,{flag:"wx"});
  assert.equal(sha(read(p)),sha(data));
}
const manifestText=obj=>JSON.stringify(obj,null,2)+"\n";
function ensureNew(p){
  try {fs.lstatSync(p);} catch (e) {if(e.code==="ENOENT")return;throw e;}
  throw Error("标签已使用；请用新标签，不覆盖产物。");
}

function inventory(root,copyTo) {
  const names=["Cargo.lock","Cargo.toml","contracts.tsv"];
  function scan(key,allowed,optional=false) {
    const dir=path.join(root,key);
    if(optional && !fs.existsSync(dir)) return;
    folder(dir);
    if(copyTo)fs.mkdirSync(path.join(copyTo,key));
    for(const name of fs.readdirSync(dir)){
      assert(/^[\w.-]+$/.test(name) && !name.startsWith("."),"意外输入名");
      const sub=key+"/"+name;
      const stat=fs.lstatSync(path.join(root,sub));
      if(stat.isDirectory() && !stat.isSymbolicLink())scan(sub,allowed);
      else {
        const ok = Array.isArray(allowed) ? allowed.some(ext=>name.endsWith(ext)) : name.endsWith(allowed);
        assert(stat.isFile() && !stat.isSymbolicLink() && ok,sub);
        names.push(sub);
      }
    }
  }
  scan("src",".rs");
  scan("crates",[".rs","Cargo.toml",".sql",".json"],true);
  scan("assets",".json");
  scan("sql",".sql");
  assert(!fs.existsSync(path.join(root,"build.rs")),"需要显式纳入构建脚本");
  const lines=names.sort().map(rel=>{
    const content=read(path.join(root,rel));
    if(rel.endsWith(".rs")) {
      const n=content.toString("utf8").replace(/\r?\n$/,"").split("\n").length;
      assert(n<=800,rel+" > 800 lines");
    }
    if(copyTo)fresh(path.join(copyTo,rel),content);
    return sha(content)+"  "+rel+"\n";
  }).join("");
  return {lines,count:names.length,hash:sha(lines)};
}
function run(program,args,cwd,env,timeout=90000) {
  const child=spawnSync(program,args,{cwd,env,windowsHide:true,encoding:"utf8",
    input:"",timeout,maxBuffer:4*1024*1024});
  if(child.error)throw child.error;
  if(child.status!==0){
    console.error(child.stderr.slice(-1500));
    throw Error(path.basename(program)+" 验证不通过");
  }
  return child.stdout.trim();
}
function safeEnv() {
  const env={};
  for(const key of ["SystemRoot","WINDIR","SystemDrive","PATH","PATHEXT","TEMP","TMP","TMPDIR",
    "PROGRAMFILES","PROGRAMFILES(X86)","PROGRAMW6432","CommonProgramFiles","ComSpec",
    "CARGO_HOME","RUSTUP_HOME","CARGO_TARGET_DIR","NUMBER_OF_PROCESSORS","PROCESSOR_ARCHITECTURE"]){
    if(process.env[key])env[key]=process.env[key];
  }
  return {...env,CARGO_NET_OFFLINE:"true",CARGO_INCREMENTAL:"0"};
}
function main(){
  assert.equal(path.basename(tmp),"chatcoder_rust_1216");
  assert.equal(path.basename(target),"target");
  assert.equal(path.dirname(target),path.dirname(process.env.CARGO_HOME));
  assert.equal(path.basename(path.dirname(target)),"chatcoder_rust_1216");
  for(const p of [tmp,source,target,path.dirname(cargo)])folder(p);
  ensureNew(output);
  const scratch=fs.mkdtempSync(path.join(tmp,"native-build-"));
  const tree=path.join(scratch,"server-rs");
  fs.mkdirSync(tree);
  // trae_wire.rs 通过 include_str!("../../package.json") 读取根元数据，需同步拷入隔离快照并校验指纹。
  const rootPkg=read(path.join(base,"package.json"));
  const rootPkgHash=sha(rootPkg);
  fresh(path.join(scratch,"package.json"),rootPkg);
  const before=inventory(source,tree);
  assert.equal(inventory(tree).hash,before.hash);
  console.log("INPUT",before.count,before.hash);
  const args=["build","--release","--locked","--offline","-j","2"];
  const env=safeEnv();
  const rust=run(compiler,["--version"],tree,env);
  const start=performance.now();
  run(cargo,args,tree,env,1200000);
  const buildMs=Math.round(performance.now()-start);
  const built=path.join(target,"release",binary);
  const copy=path.join(scratch,binary);
  fresh(copy,read(built));
  const hash=sha(read(copy));
  console.log("BUILT",hash,buildMs);
  const qaEnv={SystemRoot:env.SystemRoot,WINDIR:env.WINDIR,TEMP:tmp,TMP:tmp,PATH:scratch};
  const qa=Object.fromEntries(["bench-native-only.cjs","backend-qa/native-text-paths.cjs",
    "backend-qa/native-selected-refs.cjs","backend-qa/native-capabilities.cjs",
    "backend-qa/native-restart.cjs","backend-qa/native-turn-selection.cjs","backend-qa/native-model-boundaries.cjs",
    "backend-qa/native-protocols.cjs","bench-native-schema.cjs","report-rust-matrix.cjs","stage-rust-backend.cjs"]
    .map(k=>[k,sha(read(path.join(__dirname,k)))]));
  const check=(script,params=[],flags=[])=>JSON.parse(run(process.execPath,
    [...flags,path.join(__dirname,script),copy,hash,...params],scratch,qaEnv));
  const matrix=check("report-rust-matrix.cjs");
  const live=check("bench-native-only.cjs",["--flows"]);
  const selected=check("bench-native-only.cjs",["--refs"]);
  const capabilities=check("bench-native-only.cjs",["--capabilities"]);
  assert.equal(capabilities.checks.capabilities.cases,27);
  const protocols=check("bench-native-only.cjs",["--protocols"]);
  assert.equal(protocols.checks.protocols.turns,20);
  const schema=check("bench-native-schema.cjs",[],["--experimental-sqlite"]);
  const nativeBranch=name=>check("bench-native-schema.cjs",[name],["--experimental-sqlite"]);
  const restart=nativeBranch("--restart");
  for(const key of ["cleanRestart","leaseRejected","idempotent","refsResumeRefused","manualResume","newTurn"]){
    assert.equal(restart[key],true,key);
  }
  assert.equal(restart.unsolicited,0);
  assert.equal(restart.foreignKeyViolations,0);
  const turns=nativeBranch("--turn-selection");
  assert.equal(turns.turnSelection.count,12000);
  assert.equal(turns.turnSelection.concurrent,32);
  const boundary=nativeBranch("--model-boundaries");
  assert.equal(boundary.models.denied,12);
  assert.equal(boundary.models.noPersistence,true);
  for(const report of [matrix,live,selected,capabilities,protocols,schema,restart,turns,boundary]) {
    assert.equal(report.sha256,hash);
  }
  const {http,ws,extra}=live.registry;
  assert.equal(http+ws+(matrix.stats["未注册_无回退"]||0),406);
  assert.equal(matrix.rows,406+extra);
  assert.equal(sha(read(copy)),hash);
  for(const [k,file] of Object.entries(qa))assert.equal(sha(read(path.join(__dirname,k))),file);
  assert.equal(inventory(tree).hash,before.hash,"构建快照变更");
  assert.equal(inventory(source).hash,before.hash,"源文件变化，重新冻结");
  assert.equal(sha(read(path.join(base,"package.json"))),rootPkgHash,"根 package.json 变化，重新冻结");
  const envelope={kind:"rust-only",python:false,source_count:before.count,
    source_fingerprint:before.hash,files:{[relative]:hash},http,ws,extra_http:extra,pending:406-ws-http};
  const evidence=manifestText({version:process.version,rust,args,buildMs,qa,matrix,live,selected,capabilities,protocols,schema,restart,turns,boundary});
  const manifest=manifestText(envelope);
  fs.mkdirSync(output);
  const dist=path.join(output,"dist");
  fs.mkdirSync(dist);
  const native=path.join(dist,"chatcoder-native");
  fs.mkdirSync(native);
  fresh(path.join(native,binary),read(copy));
  assert.equal(sha(read(path.join(native,binary))),hash);
  fresh(path.join(output,"backend-sources.sha256"),before.lines);
  fresh(path.join(output,"backend-evidence.json"),evidence);
  fresh(path.join(output,"backend-manifest.json"),manifest);
  console.log(JSON.stringify({tag,sha256:hash,manifest:sha(manifest),evidence:sha(evidence),inputs:before.hash}));
}
main();
