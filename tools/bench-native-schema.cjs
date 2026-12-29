"use strict";
// External black-box verifier. Node 22.10 --experimental-sqlite is test-only.
// Run: node --experimental-sqlite tools/bench-native-schema.cjs <binary> <pinned sha256>
// No ambient ChatCoder paths, tokens, proxy settings, executables or user files.
const fs = require("node:fs");
const {isUtf8}=require("node:buffer");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const assert = require("node:assert/strict");
const {spawn, spawnSync} = require("node:child_process");
const {once} = require("node:events");
const {randomBytes, createHash} = require("node:crypto");
const {DatabaseSync} = require("node:sqlite");
const {performance} = require("node:perf_hooks");

const [, , input, expected] = process.argv;
assert.equal(process.platform,"win32");
const exe = fs.realpathSync(input);
const sha = p => createHash("sha256").update(fs.readFileSync(p)).digest("hex");
assert.equal(path.basename(exe),"chatcoder-server-rs.exe");
assert.equal(sha(exe), expected.toLowerCase());
const tmp = fs.realpathSync.native(os.tmpdir());
const root = fs.mkdtempSync(path.join(tmp,"chatcoder-schema-"));
assert.equal(path.dirname(fs.realpathSync.native(root)),tmp);
function newDir(name) {
  const p = path.join(root,name);
  assert.equal(path.dirname(p),root);
  fs.mkdirSync(p);
  return p;
}
const profile = newDir("档案");
const project = newDir("合成项目");
const marker = ".chatcoder-rust-profile";
const database = "chatcoder.sqlite3";
const config = "settings.json";
const db = path.join(profile,database);
const cfg = path.join(profile,config);
const origin = "chatcoder-ui://workspace";
const system = process.env.SystemRoot;
const env = {
  SystemRoot:system,WINDIR:system,PATH:newDir("empty"),TEMP:root,TMP:root,
  USERPROFILE:newDir("user"),HOME:newDir("home"),APPDATA:newDir("app"),LOCALAPPDATA:newDir("local"),
  UPLOADS_DIR:newDir("uploads"),CHATCODER_MICROAPP_ROOT:newDir("apps"),
  CHATCODER_MICROAPP_EXT_ROOT:newDir("extensions"),SERVER_PORT:"0",
  CHATCODER_DESKTOP_ORIGIN:origin,CHATCODER_BUILD_REVISION:expected.toLowerCase(),
};
function options(dir,token=randomBytes(32).toString("hex")) {
  assert.equal(path.dirname(fs.realpathSync.native(dir)),root);
  assert.equal(fs.readdirSync(env.PATH).length,0);
  return {cwd:root,windowsHide:true,env:{...env,CHATCODER_DESKTOP_PROFILE:dir,
    CHATCODER_DESKTOP_TOKEN:token,CHATCODER_SQLITE:path.join(dir,database),
    CHATCODER_USER_CONFIG:path.join(dir,config)}};
}
const out = {sha256:sha(exe),node:process.version,requests:0,readyMs:[],rejected:[]};

async function withRust(mode,run) {
  assert.equal(sha(exe),out.sha256);
  const started=performance.now(), token=randomBytes(32).toString("hex");
  const child=spawn(exe,[mode],{...options(profile,token),stdio:["ignore","pipe","pipe"]});
  const closed=once(child,"close");
  try {
    child.stderr.resume();
    const ready = await new Promise((resolve,reject)=>{
      let stdout="";
      const timeout=setTimeout(()=>reject(Error("readiness timeout")),15000);
      child.once("error",error=>{clearTimeout(timeout);reject(error)});
      child.once("exit",()=>{clearTimeout(timeout);reject(Error("startup rejected "+mode))});
      child.stdout.on("data", b=>{
        stdout+=b.toString();
        if(stdout.includes("\n")){clearTimeout(timeout);resolve(stdout.split("\n")[0])}
      });
    });
    assert(!ready.includes(token));
    const announcement=JSON.parse(ready);
    assert(announcement.event==="ready" && announcement.pid===child.pid);
    assert(announcement.engine==="rust" && announcement.writable);
    const port=announcement.port;
    assert(Number.isInteger(port) && port>0 && port<65536);
    const api=(method,route,body=null,status=200,capture=false)=>new Promise((resolve,reject)=>{
      out.requests++;
      const data=body===null?null:Buffer.from(JSON.stringify(body));
      const headers={Origin:origin,"x-chatcoder-desktop":token};
      if(data) Object.assign(headers,{"content-type":"application/json","content-length":data.length});
      const req=http.request({host:"127.0.0.1",port,path:"/api/"+route,method,agent:false,headers},res=>{
        const parts=[];
        res.on("error",reject).on("data",p=>parts.push(p)).on("end",()=>{
          try {
            const bytes=Buffer.concat(parts);
            assert(isUtf8(bytes),"invalid response encoding");
            const raw=bytes.toString("utf8");
            assert(!raw.includes(token),"desktop token leaked");
            assert.equal(res.statusCode,status,method+" "+route+" returned "+res.statusCode);
            resolve(capture?raw:JSON.parse(raw));
          }catch(e){reject(e)}
        });
      });
      req.setTimeout(7000,()=>req.destroy(Error("HTTP timeout")));
      req.on("error",reject);
      req.end(data);
    });
    const health=await api("GET","health");
    assert(health.engine==="rust" && health.database.path===db);
    assert(health.pid===child.pid && health.build_revision===out.sha256);
    out.readyMs.push(Math.round(performance.now()-started));
    await run(api);
  } finally {
    if(child.pid && child.exitCode===null && child.signalCode===null) child.kill();
    await closed;
  }
}

// Only open a generated database while the service is stopped.
function local(file,fn) {
  assert.equal(path.dirname(path.dirname(fs.realpathSync.native(file))),root);
  assert.equal(fs.statSync(file).nlink,1);
  const c=new DatabaseSync(file);
  try {
    return fn(c);
  } finally {
    c.close();
  }
}
function checkpoint(c) {
  const result=c.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  assert.equal(Object.values(result)[0],0);
}
function inspect(c) {
  checkpoint(c);
  const scalar=q=>Object.values(c.prepare(q).get())[0];
  assert.equal(scalar("PRAGMA application_id"),0x43435231);
  assert.equal(scalar("PRAGMA integrity_check"),"ok");
  assert.deepEqual(c.prepare("PRAGMA foreign_key_check").all(),[]);
  assert.equal(scalar("SELECT count(*) FROM db_policies"),1);
  assert.equal(scalar("SELECT count(*) FROM debug_settings"),0);
  assert.equal(scalar("SELECT count(*) FROM projects"),1);
  out.integrity="ok";
  out.foreignKeyViolations=0;
  out.catalogObjects=scalar("SELECT count(*) FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'");
}
const layoutError="资料库结构不匹配";
const linkError="指向链接";
function rejectCopy(name,message,alter) {
  const dir=newDir(name), file=path.join(dir,database);
  for(const child of [database,marker,config]) {
    fs.copyFileSync(path.join(profile,child),path.join(dir,child),fs.constants.COPYFILE_EXCL);
  }
  if(typeof alter==="string") {
    local(file,c=>{c.exec(alter); checkpoint(c)});
  }else{
    alter(dir);
  }
  const snapshot=()=>[database,marker,config].map(child=>sha(path.join(dir,child)));
  const before=snapshot();
  const run=spawnSync(exe,["--writable"],{...options(dir),timeout:7000,encoding:"utf8",input:""});
  assert(!run.error && run.status!==0 && !run.stdout.includes('"ready"') &&
    run.stderr.includes(message),"unexpected result: "+name);
  assert.deepEqual(snapshot(),before,"fixture changed on rejection: "+name);
  // Shared-memory sidecars may be created for a read-only WAL database.
  // Rejected copies must never accumulate a WAL write or a recovery journal.
  for(const suffix of ["-wal","-journal"]) {
    const sidecar=file+suffix;
    assert(!fs.existsSync(sidecar) || fs.statSync(sidecar).size===0,"write on refusal: "+name);
  }
  out.rejected.push(name);
}
function boundaries() {
  const original=[sha(db),sha(cfg)];
  const fixtures=[
    ["drop-index","DROP INDEX ix_memory_entries_project"],
    ["drop-hot","DROP INDEX idx_rs_memory_rank"],
    ["reorder-index","DROP INDEX ix_memory_entries_project; CREATE INDEX ix_memory_entries_project ON memory_entries(session_id,project_id)"],
    ["extra-column","ALTER TABLE sessions ADD COLUMN fixture_note TEXT"],
    ["extra-trigger","CREATE TRIGGER synthetic AFTER UPDATE ON sessions BEGIN SELECT 1; END"],
    ["extra-view","CREATE VIEW synthetic AS SELECT 1"],
  ];
  for(const [name,sql] of fixtures) rejectCopy(name,layoutError,sql);
  rejectCopy("foreign-app","非本机 Rust 桌面资料库","PRAGMA application_id=42");
  rejectCopy("foreign-marker","标记不匹配",dir=>fs.writeFileSync(path.join(dir,marker),"other-fixture\n"));
  for(const [i,name] of [database,marker,config].entries()) {
    rejectCopy("linked-"+name,linkError,dir=>{
      fs.linkSync(path.join(dir,name),path.join(root,"alias-"+i));
      assert.equal(fs.statSync(path.join(dir,name)).nlink,2);
    });
  }
  assert.deepEqual([sha(db),sha(cfg)],original);
}
async function main() {
  if(process.argv[4]==="--provider-clock"){
    const data=await require("./backend-qa/native-model-boundaries.cjs").clock(withRust);
    assert.equal(sha(exe),out.sha256);
    console.log(JSON.stringify({...out,...data}));
    return;
  }
  if(process.argv[4]==="--model-boundaries"){
    const data=await require("./backend-qa/native-model-boundaries.cjs")({db,local,withRust,checkpoint});
    assert.equal(sha(exe),out.sha256);
    console.log(JSON.stringify({...out,...data}));
    return;
  }

  if(process.argv[4]==="--turn-selection"){
    const data=await require("./backend-qa/native-turn-selection.cjs")({db,local,withRust,checkpoint});
    assert.equal(sha(exe),out.sha256);
    console.log(JSON.stringify({...out,...data}));
    return;
  }

  if(["--restart","--restart-baseline-rc2"].includes(process.argv[4])){
    const old=process.argv[4]==="--restart-baseline-rc2";
    if(old)assert.equal(out.sha256,"62493f87dbb4f50166970f54bbb9d267ec1f946f9509690e1685cb81a35696bd");
    const rejectSecondOwner=()=>{
      const other=spawnSync(exe,["--writable"],{...options(profile),timeout:7000,encoding:"utf8",input:""});
      assert(!other.error && other.status!==0 && !other.stdout.includes('"ready"') &&
        other.stderr.includes("资料库已由其他桌面实例打开"),"expected an exclusive profile lease");
    };
    const data=await require("./backend-qa/native-restart.cjs")({db,env,project,local,withRust,checkpoint,old,rejectSecondOwner});
    assert.equal(sha(exe),out.sha256);
    console.log(JSON.stringify({...out,...data}));
    return;
  }


  if(process.argv[4]==="--persistence"){
    const p=await require("./backend-qa/native-persistence.cjs")({out,db,cfg,project,local,withRust,checkpoint});
    const legacy=require("./backend-qa/native-legacy.cjs")({out,root,env,exe,sha,newDir,local,ddlFile:path.join(__dirname,"../server-rs/sql/tables.sql")});
    assert.equal(sha(exe),out.sha256);
    console.log(JSON.stringify({...out,...p,legacy}));
    return;
  }

  if(["--panels","--messages","--usage"].includes(process.argv[4])){
    return require("./backend-qa/native-panels.cjs")({out,db,local,withRust,checkpoint,mode:process.argv[4]});
  }
  const global="settings/global", debug="debug/settings";
  const configFields={terminal_font:"Synthetic Sans"};
  const policy={allow_read:true,allow_write:false,allow_ddl:false,require_approval:true,row_limit:123,timeout_s:9};
  let savedGlobal,route,projectId;
  await withRust("--init-empty",async api=>{
    assert.deepEqual(await api("GET","projects"),[]);
    projectId=(await api("POST","projects",{name:"合成",path:project})).id;
    assert(Number.isSafeInteger(projectId));
    route="db/policy?project_id="+projectId;
    savedGlobal=await api("PUT",global,configFields);
    assert.equal(savedGlobal.terminal_font,configFields.terminal_font);
    // 已退役调试路由必须保持 404，禁止复活或回落。
    await api("GET",debug,null,404);
    await api("PUT",debug,{web_port:"not a number"},404);
    const expectedPolicy={project_id:projectId,...policy};
    assert.deepEqual(await api("PUT",route,policy),expectedPolicy);
    await api("PUT",route,{allow_read:false,row_limit:"bad"},422);
    assert.deepEqual(await api("GET",route),expectedPolicy);
  });
  assert.equal(JSON.parse(fs.readFileSync(cfg,"utf8")).terminal_font,configFields.terminal_font);
  await withRust("--writable",async api=>{
    assert.equal((await api("GET","projects"))[0].id,projectId);
    assert.deepEqual(await api("GET",global),savedGlobal);
    await api("GET",debug,null,404);
    assert.deepEqual(await api("GET",route),{project_id:projectId,...policy});
    policy.row_limit=71;
    assert.deepEqual(await api("PUT",route,{row_limit:71}),{project_id:projectId,...policy});
  });
  local(db,inspect);
  boundaries();
  await withRust("--writable",async api=>{
    assert.deepEqual(await api("GET",route),{project_id:projectId,...policy});
    await api("GET",debug,null,404);
    assert.deepEqual(await api("GET",global),savedGlobal);
  });
  local(db,inspect);
  out.persisted=["projects","settings/global","db/policy"];
  out.retiredDebug404=true;
  out.failedWritesRolledBack=1;
  assert.equal(sha(exe),out.sha256);
  console.log(JSON.stringify(out));
}
main().catch(e=>{console.error(e.stack);process.exitCode=1;}).finally(()=>{
  assert.equal(path.dirname(fs.realpathSync.native(root)),tmp);
  assert.equal(fs.realpathSync.native(root),root);
  assert(path.basename(root).startsWith("chatcoder-schema-"));
  fs.rmSync(root,{recursive:true,force:false,maxRetries:5,retryDelay:200});
});
