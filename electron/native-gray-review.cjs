"use strict";
// Own entry for scoped, read-only review; never require native-main,
// native-runtime, normal preload, plugins, updater, browser host, or pet here.
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),http=require("node:http");
const {createHash,randomBytes}=require("node:crypto"),{spawn}=require("node:child_process"),{once}=require("node:events");
const {app,BrowserWindow,ipcMain,protocol,session}=require("electron");
const ENTRY="chatcoder-ui://workspace/index.html",ORIGIN="chatcoder-ui://workspace", SCHEMA="chatcoder-gray-review-host-v1";
const HIDDEN="--chatcoder-gray-review-hidden-synthetic-v1";
const HIDDEN_SUPERVISED="--chatcoder-gray-review-hidden-synthetic-supervised-v1";
const VISIBLE_SUPERVISED="--chatcoder-gray-review-synthetic-supervised-v1";
const LEASE_SCHEMA="chatcoder-gray-review-synthetic-engine-lease-v1";
const LEASE_FILE="synthetic-engine-lease.json";
const SUPERVISED_ENGINE="1a509a3d926bdeaa612ddd72048c1e40fad3c94ce7a5a5c47651ba5a7db9e360";
const SYNTHETIC="synthetic",HISTORY="authorized_projection",AUTHORIZED_PROJECT="chatcoderChat";
const reviewIds=Object.freeze({
  [SYNTHETIC]:{exe:"ChatCoder Gray Review.exe",name:"chatcoder-gray-review",appId:"com.chatcoder.grayreview.synthetic.v1"},
  [HISTORY]:{exe:"ChatCoder History Review.exe",name:"chatcoder-history-review",appId:"com.chatcoder.grayreview.history.v1"},
});
const EXPECTED_FIXTURE_MANIFEST="68053ec19c66ed9bff0e49a8008f6360691d6408837e0828a68aa618c207eb1d";
const EXPECTED_FIXTURE_DB="3b9d9203957a42c37b50b193381fb3bb9435bb0af0fb842b4aa8e2bdea83cbf5";
const sha=b=>createHash("sha256").update(b).digest("hex");
const SH=/^[a-f0-9]{64}$/;
const fail=message=>new Error(message);
function ordinary(p,isDir){
  const st=fs.lstatSync(p);
  assert(isDir?st.isDirectory():st.isFile(), "non-ordinary package path");
  assert.equal(fs.realpathSync.native(p).toLowerCase(),p.toLowerCase(),"indirect package path");
  return st;
}
let stage="bootstrap_runtime";
function bootstrap(){
const fixtureOnlyAction=process.argv.slice(1);
assert(process.platform==="win32"&&app.isPackaged&&process.versions.electron==="44.4.5","isolated packaged Electron required");
stage="bootstrap_args";
const name=path.basename(process.execPath).toLowerCase();
const mode=Object.keys(reviewIds).find(k=>reviewIds[k].exe.toLowerCase()===name);
assert(mode,"unrecognized review executable");
const history=mode===HISTORY,identity=reviewIds[mode];
const option=!history&&fixtureOnlyAction.length===1?fixtureOnlyAction[0]:null;
const supervised=option===HIDDEN_SUPERVISED||option===VISIBLE_SUPERVISED;
const hidden=option===HIDDEN||option===HIDDEN_SUPERVISED;
assert(fixtureOnlyAction.length===0||hidden||supervised,"no input path or runtime option");
if(history)for(const flag of [HIDDEN,HIDDEN_SUPERVISED,VISIBLE_SUPERVISED])
  assert(!app.commandLine.hasSwitch(flag.slice(2)),"history cannot launch a synthetic supervisor");
stage="bootstrap_paths";
const root=path.dirname(path.dirname(path.dirname(process.execPath)));
const resources=path.join(root,"bundle","win-unpacked","resources"), appFolder=path.join(resources,"app");
const names=["ui-home","ui-roaming","ui-temp","ui-userdata","ui-session","ui-logs","ui-crash"];
const paths=Object.fromEntries(names.map(n=>[n,path.join(root,n)]));
const keyNames=["schema","engineSha256","frontendSourceSha256","assetTreeSha256","scope",
  "capsuleManifestSha256","sqliteSha256",...(history?["projectId","parentBackupSha256"]:["fixtureId"])];
assert(/^ChatCoder-Gray-Review-[A-Za-z0-9_-]{8,80}$/.test(path.basename(root)), "invalid private review root");
assert(typeof process.env.LOCALAPPDATA==="string"&&path.isAbsolute(process.env.LOCALAPPDATA));
assert.equal(path.dirname(root).toLowerCase(),path.join(path.resolve(process.env.LOCALAPPDATA),"Temp").toLowerCase(),"private review root must be directly in local app data Temp");
assert.equal(process.execPath.toLowerCase(),path.join(root,"bundle","win-unpacked",identity.exe).toLowerCase());
for(const p of [path.dirname(root),root,path.join(root,"bundle"),path.join(root,"bundle","win-unpacked"),resources,appFolder,...Object.values(paths)])
  ordinary(p,true);
assert.equal(path.resolve(app.getAppPath()).toLowerCase(),appFolder.toLowerCase(),"incorrect application root");
stage="bootstrap_manifest";
const config=JSON.parse(fs.readFileSync(path.join(appFolder,"package.json"),"utf8"));
const meta=config.chatcoderGrayReview;
assert(config.name===identity.name&&config.main==="native-gray-review.cjs"&&!Object.hasOwn(config,"chatcoderNative"));
assert(meta&&Object.keys(meta).length===keyNames.length&&keyNames.every(k=>Object.hasOwn(meta,k))&&meta.schema===SCHEMA&&meta.scope===mode);
if(history){
  assert(Number.isSafeInteger(meta.projectId)&&meta.projectId>0,"missing authorized project");
  // History cannot be reclassified into a hidden fixture by reusing launch files.
  for(const marker of ["hidden-launch.key","hidden-synthetic-launch-used",LEASE_FILE]){
    try{fs.lstatSync(path.join(root,marker));throw fail("history contains synthetic marker");}
    catch(e){if(e.code!=="ENOENT")throw e;}
  }
}else{
  assert.equal(meta.fixtureId,"dec22-gray-review-fixture-v1");
  if(hidden||supervised)assert(meta.capsuleManifestSha256===EXPECTED_FIXTURE_MANIFEST&&meta.sqliteSha256===EXPECTED_FIXTURE_DB,
    "synthetic supervisor requires the exact synthetic fixture");
}
for(const k of ["engineSha256","frontendSourceSha256","assetTreeSha256","capsuleManifestSha256","sqliteSha256",...(history?["parentBackupSha256"]:[])])
  assert(typeof meta[k]==="string"&&SH.test(meta[k]),k);
stage="bootstrap_profile";
for(const [k,n] of [["home","ui-home"],["appData","ui-roaming"],["temp","ui-temp"],["userData","ui-userdata"],
  ["sessionData","ui-session"],["crashDumps","ui-crash"]])app.setPath(k,paths[n]);
app.setAppLogsPath(paths["ui-logs"]);
app.setAppUserModelId(identity.appId);
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("disable-component-update");
app.commandLine.appendSwitch("disable-sync");
app.commandLine.appendSwitch("no-pings");
stage="bootstrap_protocol";
protocol.registerSchemesAsPrivileged([{scheme:"chatcoder-ui",privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true}}]);
if(supervised)assert(meta.engineSha256===SUPERVISED_ENGINE,"supervised fixture engine mismatch");
return {hidden,history,supervised,root,resources,appFolder,meta};
}
let boot;
try{boot=bootstrap()}catch{
  console.log(JSON.stringify({event:"gray-review-exit",code:1,reason:"review_start_rejected",stage,childPid:null,
    childExitCode:null,childSignal:null,sameReadyChild:false,childExitedCleanly:false,shutdownTimedOut:false}));
  app.exit(1);
  return;
}
const {hidden,history,supervised,root,resources,appFolder,meta}=boot;
const front=path.join(resources,"frontend"), sidecarDir=path.join(resources,"gray-engine"), exe=path.join(sidecarDir,"chatcoder-gray-review.exe");
let assets=null;
function verifyPackageAssets(){
ordinary(front,true);ordinary(sidecarDir,true);ordinary(exe,false);
assert.equal(sha(fs.readFileSync(exe)),meta.engineSha256,"review sidecar hash");
const manifestPath=path.join(appFolder,"gray-assets.json");
ordinary(manifestPath,false);
assets=JSON.parse(fs.readFileSync(manifestPath,"utf8"));
const items=Object.entries(assets);
assert.equal(items.length,601);
assert.equal(sha(items.sort(([a],[b])=>a<b?-1:a>b?1:0).map(([f,h])=>f+"\0"+h+"\n").join("")),meta.assetTreeSha256,"frontend tree");
}
const cap=path.join(root,"capsule"), capManifest=path.join(cap,"review-manifest.json");
function verifyCapsuleBinding(){
  ordinary(cap,true);
  assert(ordinary(capManifest,false).size<=4096);
  const b=fs.readFileSync(capManifest);
  assert.equal(sha(b),meta.capsuleManifestSha256,"different synthetic capsule manifest");
  const v=JSON.parse(b.toString("utf8"));
  const keys=["schema","source_kind","sqlite_sha256","sqlite_bytes","project_id",...(history?["parent_backup_sha256"]:[])];
  assert(Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k))&&v.schema==="chatcoder-gray-review-capsule-v1"&&
    v.source_kind===meta.scope&&v.sqlite_sha256===meta.sqliteSha256&&v.project_id===(history?meta.projectId:11),
    "different review capsule identity");
  if(history)assert(v.parent_backup_sha256===meta.parentBackupSha256,"different projection cohort");
}
const CAPS=Object.freeze({isolated:true,protocols:[],git:false,checkModels:false,textUploads:false,keyStorage:false});
const safePort=n=>Number.isInteger(n)&&n>0&&n<=65535;
const positive=n=>Number.isSafeInteger(n)&&n>0;
let childKey=supervised?null:randomBytes(32).toString("hex");
const viewKey=randomBytes(32).toString("hex");
const running={child:null,exit:null,childDiagnostic:null,server:null,win:null,ui:null,viewPort:0,childPort:0,readyChildPid:null,externalEnginePid:null,reviewConfirmed:false,done:false};
const transport={httpProjects:null,httpSessions:null,batch405:false,wsAllowed:false,mutationsAllowed:false};
const timestamp="2000-01-01T00:00:00Z";
let windowAllowance=0, contentsAllowance=0;
app.on("browser-window-created",(_e,w)=>{if(windowAllowance!==1){w.destroy();void end(1,"unexpected_window");return;}windowAllowance=0;});
app.on("web-contents-created",(_e,w)=>{if(contentsAllowance!==1||w.getType()!=="window"){void end(1,"unexpected_webcontents");return;}contentsAllowance=0;});
const itype=Object.freeze({".html":"text/html; charset=utf-8",".css":"text/css; charset=utf-8",".js":"text/javascript; charset=utf-8",
  ".mjs":"text/javascript; charset=utf-8",".json":"application/json",".svg":"image/svg+xml",".png":"image/png",".gif":"image/gif",
  ".webp":"image/webp",".jpeg":"image/jpeg",".jpg":"image/jpeg",".ico":"image/x-icon",".ttf":"font/ttf",".woff":"font/woff",
  ".woff2":"font/woff2",".wasm":"application/wasm"});
function parseUrl(s){try{return new URL(s)}catch{return null}}
function exactPage(s){
  const u=parseUrl(s);
  return !!u&&u.protocol==="chatcoder-ui:"&&u.host==="workspace"&&u.pathname==="/index.html"&&!u.search&&!u.username&&!u.password;
}
function senderOwned(e){
  const w=running.win;
  return !!w&&!w.isDestroyed()&&e.sender===w.webContents&&e.senderFrame===w.webContents.mainFrame&&exactPage(e.senderFrame.url);
}
function readAuthority(d){
  const w=running.win;
  return !!w&&!w.isDestroyed()&&(d.webContents===w.webContents||d.webContentsId===w.webContents.id)&&
    (d.frame==null||d.frame===w.webContents.mainFrame);
}
function allowed(d,s) {
  if(s!==running.ui||!readAuthority(d))return false;
  const u=parseUrl(d.url);
  if(!u||u.username||u.password)return false;
  if(u.protocol==="chatcoder-ui:")return u.host==="workspace"&&d.method==="GET";
  if(u.protocol!=="http:"||u.host!=="127.0.0.1:"+running.viewPort||!exactPage(running.win.webContents.mainFrame.url))return false;
  // Any non-GET except preflight and the batch 405 is blocked before transport.
  return u.pathname.startsWith("/api/")&&["GET","OPTIONS"].includes(d.method) ||
    u.pathname==="/api/batch"&&d.method==="POST"&&!u.search;
}
const fenced=new WeakSet();
function fence(s){
  if(fenced.has(s))return;
  fenced.add(s);
  s.setPermissionCheckHandler(()=>false);
  s.setPermissionRequestHandler((_wc,_permission,done)=>done(false));
  s.on("will-download",e=>e.preventDefault());
  s.webRequest.onBeforeRequest((d,done)=>done({cancel:!allowed(d,s)}));
  s.webRequest.onBeforeSendHeaders((d,done)=>{
    if(!allowed(d,s))return done({cancel:true});
    const u=parseUrl(d.url);
    if(u.protocol!=="http:")return done({});
    const h={...d.requestHeaders};
    for(const k of Object.keys(h))if(["authorization","cookie","proxy-authorization","x-chatcoder-gray-review-token","x-gray-view-token"].includes(k.toLowerCase()))delete h[k];
    if(d.method!=="OPTIONS")h["x-gray-view-token"]=viewKey;
    done({requestHeaders:h});
  });
}
app.on("session-created",fence);
function asset(req){
  try{
    const u=new URL(req.url);
    assert(req.method==="GET"&&u.host==="workspace"&&!u.search&&!u.username&&!u.password);
    const f=u.pathname.slice(1);
    assert(f==="index.html"||/^(assets|pdf-assets)\/[a-zA-Z0-9_~.-]+(?:\/[a-zA-Z0-9_~.-]+)*$/.test(f));
    assert(!f.split("/").some(x=>x==="."||x===".."||x.startsWith("."))&&Object.hasOwn(assets,f));
    let here=front;
    const bits=f.split("/");
    for(let i=0;i<bits.length;i++){here=path.join(here,bits[i]);ordinary(here,i<bits.length-1)}
    const content=fs.readFileSync(here);
    assert.equal(sha(content),assets[f],"frontend asset mismatch");
    const inline=f==="index.html"?[...content.toString("utf8").replace(/\r\n?/g,"\n").matchAll(/<script>([\s\S]*?)<\/script>/g)].map(r=>r[1]):[];
    if(f==="index.html")assert.equal(inline.length,2,"frozen boot script policy");
    const inlinePolicy=inline.map(script=>"'sha256-"+createHash("sha256").update(script).digest("base64")+"'").join(" ");
    const v="http://127.0.0.1:"+running.viewPort;
    const csp="default-src 'none'; base-uri 'none'; object-src 'none'; form-action 'none'; frame-src 'none'; "+
      "script-src 'self' "+inlinePolicy+"; style-src 'self' 'unsafe-inline'; font-src 'self' data:; "+
      "img-src 'self' data: blob:; worker-src 'self' blob:; connect-src "+v+";";
    return new Response(content,{headers:{"content-type":itype[path.extname(here)]||"application/octet-stream",
      "content-security-policy":csp,"x-content-type-options":"nosniff","referrer-policy":"no-referrer","cache-control":"no-store"}});
  }catch{return new Response(null,{status:404})}
}
function childJson(route){
  assert(route==="/api/health"||route==="/api/gray-review"||/^\/api\/gray-review\/sessions\/[1-9]\d{0,14}$/.test(route));
  return new Promise((yes,no)=>{
    const req=http.request({host:"127.0.0.1",port:running.childPort,path:route,method:"GET",agent:false,
      headers:{Accept:"application/json","x-chatcoder-gray-review-token":childKey}},res=>{
      if(res.statusCode===404){res.resume();yes(null);return;}
      if(res.statusCode!==200||!String(res.headers["content-type"]).startsWith("application/json")){
        res.resume();no(fail("invalid review response"));return;
      }
      let n=0;const parts=[];
      res.on("data",b=>{n+=b.length;if(n>1024*1024)req.destroy(fail("review response exceeds bound"));else parts.push(b)});
      res.on("error",no);res.on("aborted",()=>no(fail("review response aborted")));
      res.on("end",()=>{try{
        const body=Buffer.concat(parts).toString("utf8");
        assert(!body.includes(childKey)&&!body.includes(viewKey));
        yes(JSON.parse(body));
      }catch(e){no(e)}});
    });
    req.on("error",no);req.setTimeout(6000,()=>req.destroy(fail("review response timeout")));req.end();
  });
}
// Rust emits fixed local errors only. Do not log stderr, unknown JSON, or
// fields other than an exact known engine code. Bound retained bytes.
const engineCodes=new Set([
  "authorized_projection_owner_mismatch","cannot_read_projection_metadata","cannot_read_projection",
  "dedicated_supervisor_pipes_required","exact_gray_review_switch_required","installation_not_under_private_temp","invalid_installation_layout",
  "invalid_installation_path","invalid_or_unreadable_projection","invalid_private_root","invalid_projection_manifest",
  "gray_review_not_authorized","gray_review_not_found",
  "local_fixed_installation_required","local_http_failed","local_listener_failed","missing_scoped_http_token",
  "noncanonical_installation","private_temp_unavailable","production_projection_not_admitted","project_not_in_projection",
  "projection_catalog_not_allowed","projection_columns_not_allowed","projection_digest_mismatch","projection_file_changed",
  "projection_file_limit","projection_has_sidecar_or_unknown_state","projection_not_single_finalized_database","projection_unavailable",
  "sqlite_readonly_config_unavailable","supervisor_receipt_pipe_closed","supervisor_thread_failed",
  "unavailable_installation_identity","unavailable_private_path_or_sharing","untrusted_private_path_identity","windows_only",
]);
function engineDiagnostic(stream){
  const summary={bytesSeen:false,completeJsonLine:false,errorCode:null};
  const done=new Promise(done=>{
    let parts=[],n=0,invalid=false;
    stream.on("data",b=>{
      if(Buffer.isBuffer(b)&&b.length)summary.bytesSeen=true;
      if(invalid)return;
      if(!Buffer.isBuffer(b)||(n+=b.length)>512){parts=[];invalid=true;return;}
      parts.push(b);
    });
    stream.once("error",()=>done());
    stream.once("end",()=>{
      if(!invalid&&n){
        const line=Buffer.concat(parts).toString("utf8");
        if(/^[^\r\n]+\r?\n$/.test(line)){
          try{
            const v=JSON.parse(line);
            summary.completeJsonLine=true;
            if(v&&Object.keys(v).length===2&&v.event==="error"&&typeof v.error==="string"&&
              /^[a-z_]{1,90}$/.test(v.error)&&engineCodes.has(v.error))summary.errorCode=v.error;
          }catch{}
        }
      }
      done();
    });
  });
  return {summary,done};
}
function line(child){
  return new Promise((yes,no)=>{
    const timer=setTimeout(()=>stop(fail("review engine readiness timeout")),9000);
    let buffer=Buffer.alloc(0);
    const early=()=>stop(fail("review engine exited before readiness"));
    child.once("exit",early);child.once("error",early);
    function stop(err,result){
      clearTimeout(timer);child.stdout.off("data",more);child.off("exit",early);child.off("error",early);
      if(err)no(err);else yes(result);
    }
    function more(b){
      buffer=Buffer.concat([buffer,b]);
      if(buffer.length>4096)return stop(fail("excess startup output"));
      const i=buffer.indexOf(10);if(i<0)return;
      try{stop(null,JSON.parse(buffer.subarray(0,i).toString("utf8")))}catch(e){stop(e)}
    }
    child.stdout.on("data",more);
  });
}
function leaseFields(bytes,now){
  const text=bytes.toString("utf8"),keys=["schema","root_nonce","capsule_manifest_sha256","sqlite_sha256","engine_sha256",
    "engine_ready_pid","engine_loopback_port","engine_token","issued_unix_ms","expires_unix_ms"];
  assert(Buffer.from(text,"utf8").equals(bytes));
  const v=JSON.parse(text),spelled=[...text.matchAll(/"([a-z][a-z0-9_]+)"\s*:/g)].map(m=>m[1]);
  assert(v&&Object.keys(v).length===keys.length&&spelled.length===keys.length&&new Set(spelled).size===keys.length&&
    keys.every(k=>Object.hasOwn(v,k))&&v.schema===LEASE_SCHEMA,"invalid synthetic lease shape");
  assert(typeof v.root_nonce==="string"&&/^[a-f0-9]{32}$/.test(v.root_nonce)&&
    path.basename(root)==="ChatCoder-Gray-Review-"+v.root_nonce,"different synthetic lease scope");
  assert(v.capsule_manifest_sha256===EXPECTED_FIXTURE_MANIFEST&&v.capsule_manifest_sha256===meta.capsuleManifestSha256&&
    v.sqlite_sha256===EXPECTED_FIXTURE_DB&&v.sqlite_sha256===meta.sqliteSha256&&
    v.engine_sha256===SUPERVISED_ENGINE&&v.engine_sha256===meta.engineSha256,"different synthetic lease bytes");
  assert(positive(v.engine_ready_pid)&&v.engine_ready_pid<=0xffffffff&&v.engine_ready_pid!==process.pid&&
    safePort(v.engine_loopback_port)&&typeof v.engine_token==="string"&&SH.test(v.engine_token),"invalid synthetic lease engine");
  assert(positive(v.issued_unix_ms)&&positive(v.expires_unix_ms)&&v.issued_unix_ms<=now&&now<v.expires_unix_ms&&
    v.expires_unix_ms-v.issued_unix_ms<=20000,"invalid synthetic lease deadline");
  return v;
}
function readSyntheticLease(){
  assert(supervised&&!history&&meta.scope===SYNTHETIC&&running.child===null);
  const file=path.join(root,LEASE_FILE);
  ordinary(file,false);
  const named=fs.lstatSync(file,{bigint:true}),same=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs;
  const fd=fs.openSync(file,"r");
  try{
    const held=fs.fstatSync(fd,{bigint:true});
    assert(held.isFile()&&held.nlink===1n&&held.size>0n&&held.size<=4096n&&same(named,held),"invalid synthetic lease file");
    const raw=Buffer.alloc(4097);let n=0;
    while(n<raw.length){const more=fs.readSync(fd,raw,n,raw.length-n,n);if(!more)break;n+=more;}
    assert(n===Number(held.size)&&same(held,fs.fstatSync(fd,{bigint:true}))&&
      same(held,fs.lstatSync(file,{bigint:true})),"unstable synthetic lease");
    return leaseFields(raw.subarray(0,n),Date.now());
  }finally{fs.closeSync(fd)}
}
async function attachSyntheticEngine(){
  const lease=readSyntheticLease();
  childKey=lease.engine_token;
  running.childPort=lease.engine_loopback_port;
  stage="supervised_engine_health";
  const h=await childJson("/api/health");
  assert(h&&h.status==="ok"&&h.engine==="gray-review"&&h.read_only===true&&h.scope===SYNTHETIC,"invalid synthetic peer");
  assert(Date.now()<lease.expires_unix_ms,"expired synthetic peer");
  // The managed external supervisor, not this GUI, validates the real PID
  // against the exact launched sidecar and owns its shutdown proof.
  running.externalEnginePid=lease.engine_ready_pid;
}
async function startChild(){
  assert(!supervised,"external review does not spawn Rust");
  const sys=process.env.SystemRoot;
  assert(typeof sys==="string"&&path.isAbsolute(sys),"Windows system root missing");
  const child=running.child=spawn(exe,["--chatcoder-gray-review-v1"],{cwd:sidecarDir,windowsHide:true,
    env:{SystemRoot:sys,WINDIR:sys,CHATCODER_GRAY_REVIEW_TOKEN:childKey},stdio:["pipe","pipe","pipe"]});
  child.stdin.on("error",()=>{});
  child.on("error",()=>{});
  running.exit=once(child,"exit").catch(()=>{});
  running.childDiagnostic=engineDiagnostic(child.stderr);
  const r=await line(child);
  child.stdout.resume();
  assert(r.event==="ready"&&r.engine==="gray-review"&&r.pid===child.pid&&r.read_only===true&&r.scope===meta.scope&&safePort(r.port),"unexpected engine receipt");
  running.childPort=r.port;
  const h=await childJson("/api/health");
  assert(h&&h.status==="ok"&&h.engine==="gray-review"&&h.read_only===true&&h.scope===meta.scope&&child.exitCode===null,"review health mismatch");
  running.readyChildPid=r.pid;
  child.once("exit",()=>{if(!running.done)void end(1,"sidecar_exit")});
}
let roster=null;
function shapeRoster(r) {
  assert(r&&positive(r.project?.id)&&typeof r.project.name==="string"&&r.project.name.length<=500&&Array.isArray(r.sessions)&&r.sessions.length<=(history?100:300));
  const pid=r.project.id;
  const projects=[{id:pid,name:r.project.name,path:"",icon:"folder",archived:false,pinned:false,created_at:timestamp,updated_at:timestamp}];
  const sessions=r.sessions.map(s=>{
    assert(s&&positive(s.id)&&typeof s.title==="string"&&s.title.length<=500&&typeof s.status==="string");
    return {id:s.id,project_id:pid,title:s.title,status:s.status,model_id:null,side_parent_id:null,
      permission_mode:"readonly",approval_mode:"ask",pinned:false,created_at:timestamp,updated_at:timestamp};
  });
  assert(new Set(sessions.map(s=>s.id)).size===sessions.length);
  if(history)assert(typeof r.truncated==="boolean","invalid projected roster receipt");
  return {pid,projects,sessions,truncated:r.truncated===true};
}
function authorisedSession(id){return positive(id)&&roster.sessions.some(s=>s.id===id)}
function json(res,status,v,extra={}){
  res.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store",
    "Access-Control-Allow-Origin":ORIGIN,"Access-Control-Allow-Methods":"GET, POST, OPTIONS",
    "Access-Control-Allow-Headers":"content-type,x-chatcoder-snapshot","X-Content-Type-Options":"nosniff",...extra});
  res.end(JSON.stringify(v));
}
const httpError=(res,n)=>json(res,n,{error:{code:"http_"+n,message:"Read-only review"}},n===405?{Allow:"GET, OPTIONS"}:{});
async function serve(req,res){
  try{
    if(req.socket.remoteAddress!=="127.0.0.1"||req.socket.localAddress!=="127.0.0.1"||
      req.headers.host!=="127.0.0.1:"+running.viewPort||req.headers.origin!==ORIGIN)return httpError(res,403);
    if(typeof req.url!=="string"||req.url.length>512||!req.url.startsWith("/api/")||/[%#\\]/.test(req.url))return httpError(res,404);
    if(req.method==="OPTIONS")return json(res,204,null);
    if(req.headers["x-gray-view-token"]!==viewKey)return httpError(res,403);
    if(req.method!=="GET"){
      if(req.method==="POST"&&req.url==="/api/batch")res.once("finish",()=>{transport.batch405=res.statusCode===405;});
      return httpError(res,405);
    } // /api/batch deliberately falls back to a finite GET list.
    const u=new URL(req.url,"http://127.0.0.1");
    if(u.pathname!==req.url.split("?",1)[0])return httpError(res,404);
    const leaf=u.pathname;
    if(!u.search){
      if(leaf==="/api/projects"){
        res.once("finish",()=>{transport.httpProjects=res.statusCode;});return json(res,200,roster.projects);
      }
      if(leaf==="/api/sessions"){
        res.once("finish",()=>{transport.httpSessions=res.statusCode;});return json(res,200,roster.sessions);
      }
      if(leaf==="/api/models"||leaf==="/api/skills"||leaf==="/api/approvals/pending")return json(res,200,[]);
      if(leaf==="/api/settings/global"||leaf==="/api/usage/stats")return json(res,200,{});
      if(leaf==="/api/sessions/subsession-index")return json(res,200,{items:[]});
    }
    const own=/^\/api\/turns\/sessions\/([1-9]\d{0,14})(\/messages\/page|\/usage)?$/.exec(leaf);
    if(own&&authorisedSession(Number(own[1]))){
      const id=Number(own[1]),part=own[2]||"";
      if(!part&&(!u.search||u.search==="?with_change_hint=true"))return json(res,200,[]);
      if(part==="/usage"&&!u.search)return json(res,200,{total:0});
      if(part==="/messages/page"&&(!u.search||u.search==="?limit=100")){
        const r=await childJson("/api/gray-review/sessions/"+id);
        if(!r||r.project_id!==roster.pid||r.session_id!==id)return httpError(res,404);
        assert(Array.isArray(r.messages)&&r.messages.length<=(history?80:200)&&typeof r.truncated==="boolean");
        if(history)assert(Number.isSafeInteger(r.omitted)&&r.omitted>=0&&r.omitted<=80);
      const mapped=r.messages.map(m=>{
          assert(positive(m.id)&&typeof m.sender==="string"&&typeof m.text==="string");
          const sender=m.sender==="assistant"?"agent":m.sender;
          assert(["user","agent","system"].includes(sender));
          return {id:m.id,session_id:id,turn_id:null,thread_id:null,sender_type:sender,sender_id:null,
            msg_type:"text",content:{text:m.text},deleted:false,created_at:timestamp};
        });
        assert(new Set(mapped.map(m=>m.id)).size===mapped.length);
        mapped.sort((a,b)=>a.id-b.id);
        return json(res,200,{items:mapped,context:[],before_id:mapped[0]?.id??null,after_id:mapped.at(-1)?.id??null,
          has_before:false,has_after:false,revision:1,boundary_turn_ids:[],review_truncated:r.truncated,
          ...(history?{review_omitted:r.omitted}:{})});
      }
    }
    const side=/^\/api\/sessions\/([1-9]\d{0,14})\/(suggestions\/latest|workflows|bg-processes)$/.exec(leaf);
    if(side&&!u.search&&authorisedSession(Number(side[1])))return json(res,200,side[2]==="suggestions/latest"?null:[]);
    return httpError(res,404);
  }catch{if(!res.headersSent)httpError(res,502);else res.end();}
}
async function proveSyntheticFixture() {
  assert(roster.pid===11&&roster.projects[0].name==="Gray Fixture Primary");
  assert.deepEqual(roster.sessions.map(s=>[s.id,s.title]).sort((a,b)=>a[0]-b[0]),
    [[31,"Gray Fixture First"],[32,"Gray Fixture Second"]]);
  for(const [sid,n] of [[31,1],[32,2]]){
    const word=n===1?"first":"second",id=n*100;
    const r=await childJson("/api/gray-review/sessions/"+sid);
    assert(r.project_id===11&&r.session_id===sid&&r.truncated===false&&Array.isArray(r.messages));
    assert.deepEqual(r.messages.map(m=>[m.id,m.sender,m.text]),[
      [id+1,"user","Gray "+word+" user marker "+(id+1)],
      [id+2,"agent","Gray "+word+" reply marker "+(id+2)]]);
  }
  assert.equal(await childJson("/api/gray-review/sessions/33"),null,"outside synthetic session was visible");
}
async function start(){
  if(hidden||supervised){
    // Visibility only, not a grant or production/test authorization. Hidden
    // mode requires the frozen synthetic identity above. Consume before any
    // capsule access, child start or socket bind and never reset on failure.
    stage="hidden_consume";
    const taken=fs.openSync(path.join(root,"hidden-synthetic-launch-used"),"wx");
    fs.closeSync(taken);
  }
  stage="package_assets";
  verifyPackageAssets();
  stage="capsule_before_engine";
  verifyCapsuleBinding();
  if(supervised){
    stage="supervised_lease";
    await attachSyntheticEngine();
  }else{
    stage="engine_readiness";
    await startChild();
  }
  stage="capsule_after_engine";
  verifyCapsuleBinding();
  stage="fixture_read_contract";
  roster=shapeRoster(await childJson("/api/gray-review"));
  if(history){
    assert(roster.pid===meta.projectId&&roster.projects.length===1&&roster.projects[0].name===AUTHORIZED_PROJECT,
      "different authorized projection owner");
  }else await proveSyntheticFixture();
  stage="electron_session";
  await app.whenReady();
  fence(session.defaultSession);
  const s=running.ui=session.fromPartition("gray-review-"+randomBytes(16).toString("hex"),{cache:false});
  fence(s);
  stage="facade_bind";
  const server=running.server=http.createServer((req,res)=>{void serve(req,res)});
  server.on("upgrade",(_req,sock)=>sock.destroy());
  server.requestTimeout=6000;
  server.headersTimeout=6000;
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  running.viewPort=server.address().port;
  stage="renderer_isolation";
  s.protocol.handle("chatcoder-ui",asset);
  ipcMain.handle("gray-review:facade-port",e=>{assert(senderOwned(e));return running.viewPort;});
  ipcMain.handle("gray-review:capabilities",e=>{assert(senderOwned(e));return CAPS;});
  ipcMain.handle("gray-review:version",e=>{assert(senderOwned(e));return app.getVersion();});
  windowAllowance=1;contentsAllowance=1;
  const win=running.win=new BrowserWindow({width:1200,height:780,show:false,title:history?"ChatCoder 历史只读・模型及工具关闭":supervised?"ChatCoder 合成只读，模型/工具关闭":"ChatCoder 只读灰测（合成）",
    webPreferences:{preload:path.join(appFolder,"native-gray-review-preload.cjs"),session:s,sandbox:true,
      contextIsolation:true,nodeIntegration:false,webviewTag:false,devTools:false}});
  assert(windowAllowance===0&&contentsAllowance===0,"unexpected Chromium lifecycle");
  win.webContents.setWindowOpenHandler(()=>({action:"deny"}));
  for(const event of ["will-navigate","will-redirect","will-attach-webview"])win.webContents.on(event,e=>e.preventDefault());
  win.on("page-title-updated",e=>e.preventDefault());
  win.webContents.on("render-process-gone",()=>{void end(1,"renderer_exit")});
  win.on("closed",()=>{void end(0,supervised&&!hidden?"synthetic_supervised_visible_closed":"user_closed")});
  stage="renderer_navigation";
  await win.loadURL(ENTRY);
  stage="vue_readonly_roster";
  const ui=await workbenchPresence(win);
  if(!running.done){
    running.reviewConfirmed=true;
    if(!hidden)win.show();
    if(history){
      console.log(JSON.stringify({event:"gray-review-ready",source:HISTORY,readOnly:true,hidden:false,
        osEgressVerified:false,modelEnabled:false,toolsEnabled:false,ws:false,
        ui:{coldVue:ui.coldVue,rootReady:ui.rootReady,projectCount:ui.projectCount,renderedSessionCount:ui.renderedSessionCount,
          projectedSessionCount:roster.sessions.length,projectedRosterTruncated:roster.truncated,sessionHistoryUiChecked:false},
        transport,childPid:running.readyChildPid}));
    }else console.log(JSON.stringify({event:"gray-review-ready",source:SYNTHETIC,readOnly:true,hidden,
      frontendSourceSha256:meta.frontendSourceSha256,engineSha256:meta.engineSha256,osEgressVerified:false,ws:false,ui,transport,childPid:running.readyChildPid,
      ...(supervised?{supervision:"external_synthetic",externalEnginePid:running.externalEnginePid}:{})}));
    stage=supervised&&!hidden?"visible_wait_for_user":"shutdown";
    if(hidden)await end(0,supervised?"synthetic_supervised_renderer_checked":"synthetic_hidden_checked");
  }
}
async function workbenchPresence(win){
  // Internal fixed read-only DOM observation, not supplied by the caller.
  const expression="("+function(includeLabels){
    const root=!!document.querySelector('[data-native-shell="vue"]');
    const projects=Array.from(document.querySelectorAll(".desk-sidebar .sb-project[data-project-id]"))
      .map(e=>[Number(e.dataset.projectId),includeLabels?(e.querySelector(".desk-open")?.textContent?.trim()??""):""]);
    const sessions=Array.from(document.querySelectorAll(".desk-sidebar .sb-session[data-session-id]"))
      .map(e=>[Number(e.dataset.sessionId),includeLabels?(e.querySelector(".desk-open")?.textContent?.trim()??""):""]);
    return {root,projects,sessions};
  }.toString()+")("+(history?"false":"true")+")";
  for(let n=0;n<75;n++){
    if(running.done||win.isDestroyed()||!exactPage(win.webContents.mainFrame.url))throw fail("UI document lost");
    const trace=await win.webContents.executeJavaScript(expression,false);
    if(trace.root&&transport.httpProjects===200&&transport.httpSessions===200){
      const projectIds=[...new Set(trace.projects.map(x=>x[0]))].sort((a,b)=>a-b);
      const sessionIds=[...new Set(trace.sessions.map(x=>x[0]))].sort((a,b)=>a-b);
      if(history){
        assert(projectIds.every(x=>x===meta.projectId)&&sessionIds.every(authorisedSession),"unexpected visible projection owner");
        if(projectIds.length===1)return {coldVue:true,rootReady:true,projectCount:1,renderedSessionCount:sessionIds.length};
        await new Promise(r=>setTimeout(r,80));
        continue;
      }
      assert(projectIds.every(x=>x===11)&&sessionIds.every(x=>x===31||x===32),"unexpected visible synthetic owner");
      if((!hidden&&!supervised)|| (projectIds.length===1&&sessionIds.length===2)){
        return {url:ENTRY,rootReady:true,coldVue:true,projectIds,sessionIds,
          visibleProject:trace.projects.find(x=>x[0]===11)?.[1]??null,
          visibleSessions:sessionIds.map(id=>trace.sessions.find(x=>x[0]===id)[1]),sessionHistoryUiChecked:false};
      }
    }
    await new Promise(r=>setTimeout(r,80));
  }
  throw fail("Vue workbench or synthetic roster did not mount");
}
async function end(code,reason){
  if(running.done)return;
  running.done=true;running.viewPort=0;running.childPort=0;
  const w=running.win;
  if(w&&!w.isDestroyed())w.destroy();
  const server=running.server;
  if(server){server.closeAllConnections();server.close();}
  const child=running.child;
  let shutdownTimedOut=false;
  if(child&&child.exitCode===null&&child.signalCode===null){
    try{child.stdin.end("shutdown\n")}catch{}
    const timeout=ms=>new Promise(r=>{const t=setTimeout(()=>r(false),ms);t.unref()});
    const done=await Promise.race([running.exit.then(()=>true),timeout(1700)]);
    if(!done){shutdownTimedOut=true;child.kill();await Promise.race([running.exit,timeout(1700)]);code=1;}
  }
  const sameReadyChild=!!child&&child.pid===running.readyChildPid;
  const childExitedCleanly=sameReadyChild&&child.exitCode===0&&child.signalCode===null&&!shutdownTimedOut;
  if(hidden&&!supervised&&!childExitedCleanly)code=1;
  if(supervised){
    const expected=hidden?"synthetic_supervised_renderer_checked":"synthetic_supervised_visible_closed";
    if(!running.externalEnginePid||!running.reviewConfirmed||reason!==expected)code=1;
  }
  let diagnostics={};
  if(code&&running.childDiagnostic){
    const {done,summary}=running.childDiagnostic;
    await Promise.race([done,new Promise(r=>setTimeout(r,175).unref())]);
    diagnostics={childStderrBytesSeen:summary.bytesSeen,childStderrCompleteJsonLine:summary.completeJsonLine,
      ...(summary.errorCode?{childErrorCode:summary.errorCode}:{})};
  }
  console.log(JSON.stringify({event:"gray-review-exit",code,reason,...(code?{stage}:{}),...diagnostics,childPid:child?.pid??null,
    childExitCode:child?.exitCode??null,childSignal:child?.signalCode??null,sameReadyChild,childExitedCleanly,shutdownTimedOut,
    ...(supervised?{supervision:"external_synthetic",externalEnginePid:running.externalEnginePid,externalEngineShutdownVerifiedByHost:false}:{})}));
  app.exit(code);
}
app.on("before-quit",event=>{if(!running.done){event.preventDefault();void end(0,supervised&&!hidden?"synthetic_supervised_visible_closed":"quit")}});
start().catch(()=>{void end(1,"review_start_rejected")});
