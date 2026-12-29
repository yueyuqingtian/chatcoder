"use strict";
// 新桌面独立入口。只启本版本附带的、逐字节核过的 Rust 进程；不探测常用端口，不导入旧数据。
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");
const { randomBytes, createHash } = require("node:crypto");
const { once } = require("node:events");
const {projectSourcePipe}=require("./native-project-source.cjs");
const {connectWorkbench}=require("./native-workbench-pipe.cjs");
const origin="chatcoder-ui://workspace";
const sha=(file)=>createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function ensure(dir){
  if(!path.isAbsolute(dir)||path.resolve(dir)!==dir)throw Error("目录必须为独立绝对路径");
  fs.mkdirSync(dir,{recursive:true});
  const stat=fs.lstatSync(dir);
  if(stat.isSymbolicLink()||!stat.isDirectory()||fs.realpathSync.native(dir).toLowerCase()!==dir.toLowerCase())
    throw Error("桌面配置目录不可使用链接");
  return dir;
}

function backendJson(port,key,route,method="GET"){
  return new Promise((resolve,reject)=>{
    const req=http.request({hostname:"127.0.0.1",port,path:route,method,headers:{"x-chatcoder-desktop":key},agent:false},resp=>{
      if(resp.statusCode!==200){resp.resume();reject(Error("当前后端未就绪"));return;}
      let data="";
      resp.setEncoding("utf8");
      resp.on("data",buf=>{data+=buf;if(data.length>65536)req.destroy(Error("异常健康回执"));});
      resp.on("error",reject);
      resp.on("end",()=>{try{resolve(JSON.parse(data));}catch{reject(Error("无效健康回执"));}});
    });
    req.on("error",reject);
    req.setTimeout(5000,()=>req.destroy(Error("后端检查超时")));
    req.end();
  });
}
function ready(child){
  return new Promise((resolve,reject)=>{
    let line=Buffer.alloc(0),settled=false;
    const finish=(value,error)=>{
      if(settled)return;
      settled=true;
      clearTimeout(timeout);
      child.stdout.off("data",receive);
      child.stdout.off("end",fail);
      child.stdout.off("error",fail);
      child.off("error",fail);
      child.off("exit",fail);
      child.stdout.resume();
      if(error)reject(error);else resolve(value);
    };
    const fail=()=>finish(undefined,new Error("Rust 启动失败，未加载其他服务"));
    const timeout=setTimeout(fail,20000);
    function receive(chunk){
      const bytes=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
      const lf=bytes.indexOf(10);
      const part=lf<0?bytes:bytes.subarray(0,lf);
      if(line.length+part.length>65536){fail();return;}
      line=Buffer.concat([line,part]);
      if(lf<0)return;
      try{finish(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(line)));}
      catch{fail();}
    }
    child.stdout.on("data",receive);
    child.stdout.once("end",fail);
    child.stdout.once("error",fail);
    child.once("error",fail);
    child.once("exit",fail);
    child.stderr.resume();
  });
}
function codexLoginUrl(result,id){
  if(!result||result.provider!=="codex"||result.status!=="pending"||result.login_id!==id)throw Error("授权请求已结束");
  const url=new URL(result.verification_url||result.auth_url);
  if(url.protocol!=="https:"||url.username||url.password||url.port||
    !["auth.openai.com","chatgpt.com","auth0.openai.com"].includes(url.hostname))throw Error("授权地址不可用");
  return url.href;
}
function workbuddyLoginUrl(result,providerId,id){
  if(!result||result.provider!=="workbuddy"||result.provider_id!==providerId||result.login_id!==id||
      result.status!=="pending"||!Number.isSafeInteger(result.expires_in)||result.expires_in<1)throw Error("授权请求已结束");
  const url=new URL(result.auth_url);
  if(url.origin!=="https://copilot.tencent.com"||url.protocol!=="https:"||url.username||url.password)
    throw Error("授权地址不可用");
  return url.href;
}
function ta3Url(result,providerId,id){
  const admin=id===null;
  if(admin?result?.ok!==true:!result||result.provider!=="ta3"||result.provider_id!==providerId||
    result.login_id!==id||result.status!=="pending"||!Number.isSafeInteger(result.expires_in)||result.expires_in<1)
    throw Error("当前授权无效");
  const u=new URL(admin?result.url:result.authorize_url);
  // 兼容默认站点、自定义 HTTP/HTTPS 站点以及 browser_entry 重写后的 :8080 登录页
  if(!["http:","https:"].includes(u.protocol)||u.username||u.password||u.hash)throw Error("站点无效");
  if(admin){
    if(!u.pathname.endsWith("/newcoder/index.html")||u.search)throw Error("管理页地址无效");
  }else{
    const q=u.searchParams;
    const isAuthorize=u.pathname.endsWith("/api/oauth/authorize")&&q.size===6&&q.get("response_type")==="code"&&
      q.get("client_id")==="ide-vscode"&&q.get("code_challenge_method")==="SM3"&&
      /^[a-f0-9]{64}$/.test(q.get("state"))&&/^[A-Za-z0-9_-]{43}$/.test(q.get("code_challenge"))&&
      /^http:\/\/(localhost|127\.0\.0\.1):[1-9]\d{0,4}\/callback$/.test(q.get("redirect_uri"));
    const isPortalRedirect=u.port==="8080"&&q.has("oauth_authorize");
    if(!isAuthorize&&!isPortalRedirect)throw Error("授权参数无效");
  }
  return u.href;
}
// plan-20261217-kernel：主进程只打开服务端按本次授权重新构造的链接，协作与供应商分开匹配。
function antigravityUrl(result,providerId,id,clientId){
  if(result?.provider!=="antigravity"||result.provider_id!==providerId||result.status!=="pending"||
    result.login_id!==id||!Number.isInteger(result.expires_in)||result.expires_in<=0)throw Error("登录已失效");
  const u=new URL(result.auth_url),q=u.searchParams;
  const scope="https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile openid";
  const redirect=q.get("redirect_uri")||"";
  if(u.origin!=="https://accounts.google.com"||u.pathname!=="/o/oauth2/auth"||u.hash||u.username||u.password||
    !(q.size===8||(q.size===9&&q.get("access_type")==="offline"))||!clientId||q.get("client_id")!==clientId||q.get("scope")!==scope||q.get("response_type")!=="code"||
    q.get("prompt")!=="consent"||q.get("code_challenge_method")!=="S256"||!/^[a-f0-9]{64}$/.test(q.get("state")||"")||
    !/^[\w-]{43}$/.test(q.get("code_challenge")||"")||!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/callback$/.test(redirect)||
    Number(new URL(redirect).port)<1024)throw Error("授权地址无效");
  return u.href;
}
function traeUrl(result,providerId,id,clientId){
  if(result?.provider!=="trae"||result.provider_id!==providerId||result.status!=="pending"||
    result.login_id!==id||!Number.isInteger(result.expires_in)||result.expires_in<=0)throw Error("登录已失效");
  const u=new URL(result.authorize_url),q=u.searchParams;
  const callback=q.get("auth_callback_url")||"";
  if(u.origin!=="https://www.trae.cn"||u.pathname!=="/authorization"||u.hash||u.username||u.password||q.size!==14||
    !clientId||q.get("client_id")!==clientId||q.get("login_version")!=="1"||q.get("auth_from")!=="solo"||
    q.get("login_channel")!=="native_ide"||q.get("auth_type")!=="local"||q.get("redirect")!=="0"||
    !/^\d+\.\d+\.\d+$/.test(q.get("plugin_version")||"")||q.get("code_challenge_method")!=="S256"||
    !/^[\w-]{43}$/.test(q.get("code_challenge")||"")||q.get("state")!==result.state||
    !["state","machine_id"].every(k=>/^[0-9a-f]{64}$/.test(q.get(k)||""))||
    !["device_id","login_trace_id"].every(k=>/^[0-9a-f]{32}$/.test(q.get(k)||""))||
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/authorize$/.test(callback)||Number(new URL(callback).port)<1024)
    throw Error("TRAE 授权地址无效");
  return u.href;
}
const hostShutdownBudget=8500;
function createNativeRuntime({exe,expected,home,profileName="rust-profile",allowEmptyProfile=true,hostHome="",voiceModelsDir="",offlineModel,offlineTextUploads=false,closed,codex,agy,agyHostEnv,installedCli,antigravity,trae,
    projectSource=false,projectSourceUnavailable,hostShutdown=false,nativeWorkbench=false,nativeWorkbenchStop=false}){
  if(!/^[a-f0-9]{64}$/.test(expected)||!path.isAbsolute(exe)||path.basename(exe)!=="chatcoder-server-rs.exe")
    throw Error("后端身份不明");
  if(!fs.lstatSync(exe).isFile()||fs.realpathSync.native(exe).toLowerCase()!==exe.toLowerCase()||sha(exe)!==expected)
    throw Error("后端与发布清单不符");
  ensure(home);
  const subdir=n=>ensure(path.join(home,n));
  if(!["rust-profile","rust-profile-collab-v2"].includes(profileName))throw Error("桌面资料目录无效");
  const profile=path.join(home,profileName),db=path.join(profile,"chatcoder.sqlite3");
  if(!allowEmptyProfile&&!fs.existsSync(db))throw Error("升级资料库未就绪，禁止初始化空白资料库");
  ensure(profile);
  const tmp=subdir("tmp");
  const mode=fs.existsSync(db)?"--writable":"--init-empty";
  if(mode==="--init-empty"&&fs.readdirSync(profile).length)throw Error("请使用空白独立工作区");
  const key=randomBytes(32).toString("hex");
  const pickerProof=randomBytes(32).toString("hex");
  const shutdownProof=hostShutdown===true?randomBytes(32).toString("hex"):undefined;
  const safeSystemDirs=[
    process.env.SystemRoot?path.join(process.env.SystemRoot,"System32"):"",
    process.env.SystemRoot||"",
    process.env.SystemRoot?path.join(process.env.SystemRoot,"System32","WindowsPowerShell","v1.0"):"",
    process.env.ProgramFiles?path.join(process.env.ProgramFiles,"PowerShell","7"):"",
    process.env.ProgramFiles?path.join(process.env.ProgramFiles,"Git","cmd"):"",
    process.env["ProgramFiles(x86)"]?path.join(process.env["ProgramFiles(x86)"],"Git","cmd"):"",
  ].filter(d=>{try{return d&&fs.existsSync(d);}catch{return false;}});
  const nativePath=safeSystemDirs.length?safeSystemDirs.join(path.delimiter):subdir("runtime-empty-bin");
  const env={
    SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot,PATH:nativePath,
    PATHEXT:process.env.PATHEXT||".COM;.EXE;.BAT;.CMD",
    SystemDrive:process.env.SystemDrive||"C:",
    COMSPEC:process.env.COMSPEC||(process.env.SystemRoot?path.join(process.env.SystemRoot,"System32","cmd.exe"):"cmd.exe"),
    PROCESSOR_ARCHITECTURE:process.env.PROCESSOR_ARCHITECTURE||"AMD64",
    NUMBER_OF_PROCESSORS:process.env.NUMBER_OF_PROCESSORS||"4",
    ProgramFiles:process.env.ProgramFiles||"",
    "ProgramFiles(x86)":process.env["ProgramFiles(x86)"]||"",
    HOME:subdir("home"),USERPROFILE:subdir("user"),APPDATA:subdir("roaming"),LOCALAPPDATA:subdir("local"),
    TEMP:tmp,TMP:tmp,UPLOADS_DIR:subdir("uploads"),CHATCODER_MICROAPP_ROOT:subdir("apps"),
    CHATCODER_MICROAPP_EXT_ROOT:subdir("extensions"),CHATCODER_SQLITE:db,
    CHATCODER_VOICE_MODELS_DIR:voiceModelsDir||subdir("voice-models"),
    CHATCODER_USER_CONFIG:path.join(profile,"settings.json"),CHATCODER_DESKTOP_PROFILE:profile,
    CHATCODER_CLI_PICKER_HASH:createHash("sha256").update(pickerProof).digest("hex"),
    CHATCODER_DESKTOP_TOKEN:key,CHATCODER_DESKTOP_ORIGIN:origin,CHATCODER_BUILD_REVISION:expected,SERVER_PORT:"0",
    CHATCODER_DESKTOP_INTERACTIVE:"1",
    CHATCODER_AGENT_TOOLS:"1",
    CHATCODER_LOCAL_WORKFLOWS:"1",
    CHATCODER_WORKTREE_COMMIT:"1",
    CHATCODER_WORKTREE_SUGGEST:"1",
    CHATCODER_WORKTREE_MERGE:"1",
    CHATCODER_WORKTREE_RETIRE:"1",
    CHATCODER_GIT_FETCH:"1",
    // plan-fix21-1 / plan-fix24-10：离线测试固定根目录；交互桌面由后端逐项目核验（此前误将 CHATCODER_UNDO_ROOT 留在外层导致真实项目撤销全报「仅能自动恢复当前工作区…」）。
    ...(offlineModel ? {
      CHATCODER_UNDO_ROOT:subdir("undo"),
      CHATCODER_LOCAL_PLAN_ROOT:subdir("plans"),
      CHATCODER_CHECKPOINT_ROOT:subdir("checkpoints"),
    } : {}),
    CHATCODER_LOCAL_QUESTIONS:"1",
    CHATCODER_LOCAL_STEP_RETRY:"1",
  };
  // plan-20261219-full：按本机常见位置探测 git.exe 并固定 SHA-256，解锁打包态 Git/工作树能力
  const gitCandidates=[
    "C:\\Program Files\\Git\\cmd\\git.exe",
    "C:\\Program Files (x86)\\Git\\cmd\\git.exe",
    process.env.LOCALAPPDATA?path.join(process.env.LOCALAPPDATA,"Programs","Git","cmd","git.exe"):"",
    "D:\\environment\\Git\\cmd\\git.exe",
    "D:\\Git\\cmd\\git.exe",
  ].filter(Boolean);
  for(const candidate of gitCandidates){
    try{
      if(fs.lstatSync(candidate).isFile()){
        env.CHATCODER_DESKTOP_GIT=candidate;
        env.CHATCODER_DESKTOP_GIT_SHA256=sha(candidate);
        break;
      }
    }catch{}
  }
  if(!env.CHATCODER_DESKTOP_GIT&&process.env.PATH){
    for(const dir of process.env.PATH.split(path.delimiter)){
      if(!dir)continue;
      const candidate=path.join(dir,"git.exe");
      try{
        if(fs.lstatSync(candidate).isFile()){
          env.CHATCODER_DESKTOP_GIT=candidate;
          env.CHATCODER_DESKTOP_GIT_SHA256=sha(candidate);
          break;
        }
      }catch{}
    }
  }
  const localGitDir=env.CHATCODER_DESKTOP_GIT?path.dirname(env.CHATCODER_DESKTOP_GIT):"";
  const mergedPath=[localGitDir,...safeSystemDirs].filter(Boolean).join(path.delimiter);
  if(mergedPath)env.PATH=mergedPath;
  const stopPolicy=nativeWorkbench===true&&nativeWorkbenchStop===true&&!offlineModel;
  if(nativeWorkbench===true&&!offlineModel)env.CHATCODER_NATIVE_WORKBENCH="1";
  if(stopPolicy)env.CHATCODER_NATIVE_EXACT_STOP="1"; // 只由受核发布策略传入，不继承环境值。
  if(projectSource===true)env.CHATCODER_DESKTOP_PROJECT_PROBE="1";
  // plan-flow22-1 仅传递用户安装的编辑器位置，不继承用户 PATH。
  if(!offlineModel&&projectSource===true){
    env.CHATCODER_DESKTOP_OPEN_PROJECT="1";
    if(process.env.LOCALAPPDATA){
      const code=path.join(process.env.LOCALAPPDATA,"Programs","Microsoft VS Code","Code.exe");
      if(path.isAbsolute(code)&&fs.existsSync(code))env.CHATCODER_DESKTOP_CODE_EXE=code;
    }
  }
  if(shutdownProof)env.CHATCODER_DESKTOP_SHUTDOWN_PROOF=shutdownProof;
  // plan-20261217-kernel：调用路径只能来自启动宿主，Rust 还会核对文件并保持只读句柄。
  if(!offlineModel){
    env.CHATCODER_ADDON_PLUGIN_ROOT=ensure(path.join(ensure(path.join(env.USERPROFILE,".chatcoder")),"plugins"));
    // plan-r0108-2：正式版透传宿主真实 ~/.chatcoder/plugins 目录，使 / 菜单与拓展页可直接读取已安装插件。
    if(hostHome && path.isAbsolute(hostHome)){
      const hostPlugins=path.join(hostHome,".chatcoder","plugins");
      try{
        if(fs.existsSync(hostPlugins)&&!fs.lstatSync(hostPlugins).isSymbolicLink()){
          env.CHATCODER_HOST_PLUGINS_ROOT=hostPlugins;
        }
      }catch{}
    }
    env.CHATCODER_MARKET_DIR=subdir("market");
    env.CHATCODER_SKILLS_DIR=subdir("skills");
    // 仅将当前隔离 profile 的本机缓存路径交给已有手动匿名仓库同步路由。
    // 新库必须空目录初始化，先提供路径，后端就绪后再创建缓存目录。
    env.CHATCODER_SKILL_REPO_DIR=path.join(profile,"skill-repos");
    env.CHATCODER_MARKET_ONLINE="1";
    env.CHATCODER_CHECKPOINT_INVENTORY="projects";
    if(installedCli?.codex===true)env.CHATCODER_DETECTED_CODEX="1";
    if(installedCli?.codexInventoryIncomplete===true)env.CHATCODER_CODEX_INVENTORY_INCOMPLETE="1";
    if(installedCli?.antigravity===true)env.CHATCODER_DETECTED_ANTIGRAVITY="1";
    if(agy&&path.isAbsolute(agy)&&path.basename(agy).toLowerCase()==="agy.exe")env.CHATCODER_AGY_EXE=agy;
    if(agyHostEnv&&typeof agyHostEnv==="object"){
      const setDir=(key,val)=>{
        if(typeof val==="string"&&path.isAbsolute(val)){
          try{if(fs.statSync(val).isDirectory())env[key]=val;}catch{}
        }
      };
      setDir("CHATCODER_AGY_HOME",agyHostEnv.HOME||agyHostEnv.USERPROFILE);
      setDir("CHATCODER_AGY_USERPROFILE",agyHostEnv.USERPROFILE||agyHostEnv.HOME);
      setDir("CHATCODER_AGY_LOCALAPPDATA",agyHostEnv.LOCALAPPDATA);
      setDir("CHATCODER_AGY_APPDATA",agyHostEnv.APPDATA);
    }
  }
  if(codex&&typeof codex.exe==="string"&&path.isAbsolute(codex.exe)&&path.basename(codex.exe)==="codex.exe"&&
    typeof codex.sha256==="string"&&/^[a-f0-9]{64}$/.test(codex.sha256)){
    env.CHATCODER_CODEX_EXE=codex.exe;
    env.CHATCODER_CODEX_SHA256=codex.sha256;
  }
  if(!offlineModel&&typeof antigravity?.id==="string"&&/^[A-Za-z0-9_-]{1,200}\.apps\.googleusercontent\.com$/.test(antigravity.id)&&
    typeof antigravity.secret==="string"&&/^[!-~]{1,512}$/.test(antigravity.secret)){
    env.CHATCODER_ANTIGRAVITY_CLIENT_ID=antigravity.id;
    env.CHATCODER_ANTIGRAVITY_CLIENT_SECRET=antigravity.secret;
  }
  if(!offlineModel&&trae&&[trae.client,trae.app].every(s=>typeof s==="string"&&/^[\w.-]{1,128}$/.test(s))){
    env.CHATCODER_TRAE_CLIENT_ID=trae.client;
    env.CHATCODER_TRAE_APP_ID=trae.app;
  }
  // plan-ui07-1 正式桌面只把已创建的隔离上传目录交给本次后端，合成夹具仍走原有证明。
  if(!offlineModel)env.CHATCODER_SESSION_UPLOAD_ROOT=env.UPLOADS_DIR;
  if(offlineModel){
    if(!/^http:\/\/127\.0\.0\.1:\d{1,5}\/v1\/chat\/completions$/.test(offlineModel))
      throw Error("离线联调只能连接本地合成模型");
    env.CHATCODER_LOCAL_CHAT_URL=offlineModel;
    if(offlineTextUploads){
      // 只有开发态的独立合成夹具提供证明；主程序不接受开关或转发外部环境。
      if(!process.versions.electron||require("electron").app.isPackaged||typeof offlineTextUploads!=="function")
        throw Error("仅允许本地开发态隔离联调");
      const proof=offlineTextUploads(key,offlineModel);
      if(typeof proof!=="string"||!/^[a-f0-9]{64}$/.test(proof))throw Error("合成附件验证失败");
      env.CHATCODER_LOCAL_TEXT_UPLOAD_ROOT=env.UPLOADS_DIR;
      env.CHATCODER_SYNTHETIC_UPLOAD_TOKEN=proof;
    }
  }
  let port=0,child=null,stopping=false,exited,sourcePipe=null,retiringPipe=null,stopPromise=null,forceSent=false;
  function getPort(){return port;}
  const live=owned=>owned&&owned.exitCode===null&&owned.signalCode===null;
  let workbench=null,allowNativeStop=false;
  const stopWorkbench=()=>{const old=workbench;workbench=null;allowNativeStop=false;old?.close();};
  function emergencyStop(){
    stopWorkbench();stopping=true;port=0;
    const pipe=sourcePipe??retiringPipe;
    sourcePipe=retiringPipe=null;
    try{pipe?.close();}
    finally{
      // Retain the original OS Child object; never signal a PID or an alternate process.
      if(!forceSent&&live(child)){forceSent=true;child.kill();}
    }
  }
  function stop({graceful=false}={}){
    if(stopPromise)return stopPromise;
    stopWorkbench();stopping=true;port=0;
    const owned=child,pipe=retiringPipe=sourcePipe;
    sourcePipe=null;
    const deadline=performance.now()+hostShutdownBudget;
    stopPromise=Promise.resolve().then(async()=>{
      if(graceful===true&&live(owned)&&pipe&&retiringPipe===pipe&&performance.now()<deadline){
        let timer;
        try{
          const wait=pipe.beginHostShutdown();
          if(wait){
            const expired=new Promise(resolve=>{
              timer=setTimeout(()=>resolve(false),Math.max(0,deadline-performance.now()));
            });
            if(await Promise.race([wait,expired])&&performance.now()<deadline&&
                retiringPipe===pipe&&child===owned&&owned.exitCode===0&&owned.signalCode===null){
              retiringPipe=null;
              return "sealed_exit";
            }
          }
        }catch{/* A failed handshake never prevents the original local fallback. */}
        finally{clearTimeout(timer);}
      }
      const hadChild=!!live(owned)||forceSent;
      emergencyStop();
      if(hadChild)await exited;
      return hadChild?"forced":"unverified_exit";
    });
    return stopPromise;
  }
  async function start(){
    if(child||stopping)throw Error("不能重复启动");
    child=spawn(exe,[mode],{cwd:home,windowsHide:true,env,stdio:[projectSource===true||shutdownProof?"pipe":"ignore","pipe","pipe"]});
    // Keep lifetime sinks: child/pipes may report errors during negotiation or forced close.
    child.on("error",()=>{});
    child.stdin?.on("error",()=>{});
    child.stdout.on("error",()=>{});
    exited=once(child,"exit").catch(()=>{});
    child.once("exit",(code,signal)=>{
      const published=port!==0;
      stopWorkbench();port=0;sourcePipe?.close();sourcePipe=null;
      // Abnormal process exit has no valid receipt. Normal exit still needs
      // the pipe's complete close event to collect any buffered seal.
      if(retiringPipe&&(code!==0||signal!==null))emergencyStop();
      if(published&&!stopping)closed?.();
    });
    try{
      const r=await ready(child);
      if(r.pid!==child.pid||r.event!=="ready"||r.engine!=="rust"||r.writable!==true||
        !Number.isInteger(r.port)||r.port<=0||r.port>65535)throw Error("错误的启动回执");
      const h=await backendJson(r.port,key,"/api/health");
      if(child.exitCode!==null||child.signalCode!==null||stopping||h.pid!==child.pid||h.service!=="chatcoder"||h.status!=="ok"||
        h.engine!=="rust"||h.database?.path!==db||h.build_revision!==expected)throw Error("后端身份复核失败");
      if(env.CHATCODER_SKILL_REPO_DIR){
        // 缓存目录是可选功能；若存在危险链接或权限异常，不停止其余工作台。
        try{ensure(env.CHATCODER_SKILL_REPO_DIR);}
        catch{console.warn("[skill-repos] 本机隔离缓存目录不可用");}
      }
      port=r.port;
      if(nativeWorkbench===true&&env.CHATCODER_NATIVE_WORKBENCH==="1"&&r.native_workbench)
        try {
          const stopLaunchAllowed=stopPolicy&&h.desktop_capabilities?.profile==="isolated";
          const candidate=await connectWorkbench(r.native_workbench,{allowStop:stopLaunchAllowed});
          if(stopping||!live(child))candidate.close();
          else {workbench=candidate;allowNativeStop=stopLaunchAllowed;}
        }catch{/* 正常桌面继续；无单连线证明则不开放原生工作台。 */}
      if(r.native_workbench)delete r.native_workbench;
      const projectEnabled=projectSource===true&&r.project_source_probe===1;
      const shutdownEnabled=!!shutdownProof&&r.host_shutdown===1&&h.desktop_capabilities?.profile==="isolated";
      if(projectEnabled||shutdownEnabled){
        try{
          const pipe=projectSourcePipe(child,{projectEnabled,onUnavailable:projectSourceUnavailable,
            shutdownProof:shutdownEnabled?shutdownProof:undefined});
          if(pipe.connected())sourcePipe=pipe;else pipe.close();
        }catch{/* Optional private controls cannot stop the verified ordinary backend. */}
      }
      if(!sourcePipe)child.stdin?.destroy();
      // 只映射协议名与可用性。原始探活中的路径、构建环境、端口和凭据不加入前端能力清单。
      const details=h.desktop_capabilities;
      const known=details?.profile==="isolated"&&Array.isArray(details.model_protocols);
      const supported=["openai","openai-responses","anthropic","ollama","gemini"];
      const protocols=known?supported.filter(p=>details.model_protocols.includes(p)):(offlineModel?["openai"]:[]);
      const capabilities={isolated:true,protocols,git:known&&details.git===true,checkModels:known,
        ...(known&&details.key_storage===true?{keyStorage:true}:{}),
        ...(known&&details.antigravity_accounts===true&&env.CHATCODER_ANTIGRAVITY_CLIENT_ID?{antigravityAccounts:true}:{}),
        ...(known&&details.trae_accounts===true&&env.CHATCODER_TRAE_CLIENT_ID?{traeAccounts:true}:{}),
        ...(known&&details.codex_accounts===true?{codexAccounts:true}:{}),
        textUploads:known&&(offlineModel?!!offlineTextUploads&&details.text_uploads===true:details.session_uploads===true),
        ...(known&&!offlineModel&&details.session_uploads===true?{imageUploads:true}:{})};
      return {port,pid:child.pid,mode,engine:h.engine,revision:h.build_revision,capabilities};
    }catch(e){await stop();throw e;}
  }
  function headers(){
    if(!port)throw Error("后端未就绪");
    return {"x-chatcoder-desktop":key};
  }
  async function loginUrl(id){
    if(!port||typeof id!=="string"||!/^[0-9a-f]{32}$/.test(id))throw Error("授权编号无效");
    const state=await backendJson(port,key,"/api/collaboration/accounts/login/"+id);
    return codexLoginUrl(state,id);
  }
  async function workbuddyUrl(providerId,id){
    if(!port||!Number.isSafeInteger(providerId)||providerId<=0||typeof id!=="string"||!/^[0-9a-f]{32}$/.test(id))
      throw Error("授权编号无效");
    const state=await backendJson(port,key,"/api/providers/"+providerId+"/workbuddy/login/status?inspect=true&login_id="+id);
    return workbuddyLoginUrl(state,providerId,id);
  }
  async function traeLogin(providerId,id){
    if(!port||!Number.isSafeInteger(providerId)||providerId<=0||typeof id!=="string"||!/^[0-9a-f]{32}$/.test(id))
      throw Error("授权编号无效");
    const path="/api/providers/"+providerId+"/trae/login/status?inspect=true&login_id="+id;
    return traeUrl(await backendJson(port,key,path),providerId,id,env.CHATCODER_TRAE_CLIENT_ID);
  }
  async function googleLogin(providerId,id){
    if(!port||providerId!==null&&(!Number.isSafeInteger(providerId)||providerId<=0)||typeof id!=="string"||!/^[0-9a-f]{32}$/.test(id))
      throw Error("授权编号无效");
    const path=providerId===null?"/api/collaboration/accounts/login/"+id+"?inspect=true":
      "/api/providers/"+providerId+"/antigravity/login/status?inspect=true&login_id="+id;
    return antigravityUrl(await backendJson(port,key,path),providerId,id,env.CHATCODER_ANTIGRAVITY_CLIENT_ID);
  }
  async function ta3Page(providerId,id){
    if(!port||!Number.isSafeInteger(providerId)||providerId<=0||id!==null&&(typeof id!=="string"||!/^[0-9a-f]{32}$/.test(id)))
      throw Error("授权编号无效");
    const base="/api/providers/"+providerId+"/ta3/";
    const data=id===null?await backendJson(port,key,base+"admin-web","POST"):
      await backendJson(port,key,base+"login/status?inspect=true&login_id="+id);
    return ta3Url(data,providerId,id);
  }
  const canHostShutdown=()=>!!port&&sourcePipe?.supportsHostShutdown()===true;
  const canProbeProjectRoot=()=>!!port&&sourcePipe?.available()===true;
  const probeProjectRoot=(root,signal)=>canProbeProjectRoot()?sourcePipe.probe(root,signal):Promise.resolve(null);
  async function saveCli(tool,path,previous){
    const reply=await fetch("http://127.0.0.1:"+getPort()+"/api/settings/collaboration-cli",{
      method:"PUT",redirect:"error",signal:AbortSignal.timeout(10000),
      headers:{Origin:origin,...headers(),"Content-Type":"application/json"},
      body:JSON.stringify({tool,path,previous,proof:pickerProof}),
    });
    if(!reply.ok)return {status:reply.status===422?"invalid":"failed"};
    return reply.json();
  }
  return {saveCli,getPort,getPid:()=>child&&child.exitCode===null?(child.pid||0):0,start,stop,emergencyStop,headers,workbenchPrivate:()=>workbench,canRequestNativeStop:()=>allowNativeStop&&workbench?.connected()===true,loginUrl,workbuddyUrl,ta3Page,googleLogin,traeLogin,canHostShutdown,canProbeProjectRoot,probeProjectRoot};
}
module.exports={origin,createNativeRuntime,sha,ensure,codexLoginUrl,workbuddyLoginUrl,ta3Url,antigravityUrl,traeUrl};
