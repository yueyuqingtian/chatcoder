"use strict";
// 固定离线检查：只允许本进程专用的临时桌面配置；拒绝页面、脚本、网址参数。
// 生产窗口加载的是同一入口、预加载和服务，测试不开放调试端口，不接受外部指令。
const fs=require("node:fs");
const os=require("node:os");
const path=require("node:path");
const assert=require("node:assert/strict");
const {setTimeout:delay}=require("node:timers/promises");
const {ensure}=require("./native-runtime.cjs");
const {modes}=require("./native-identity.cjs");
function prepare(app,identity,folder=modes.preview.name){
  // The main process passes the fixed folder from packaged metadata, not argv.
  const mode=Object.values(modes).find(spec=>(spec.folder||spec.name)===folder);
  assert(mode,"未知的封装档案检查目录");
  const root=fs.realpathSync.native(os.tmpdir());
  assert(/^chatcoder-native-check-[a-zA-Z0-9]{6}$/.test(path.basename(root)));
  const canonical=s=>fs.realpathSync.native(s).toLowerCase();
  const same=(a,b)=>assert.equal(canonical(a),canonical(b));
  same(os.homedir(),path.join(root,"user"));
  same(process.env.APPDATA,path.join(root,"roaming"));
  same(process.env.LOCALAPPDATA,path.join(root,"local"));
  same(process.cwd(),root);
  const token=path.join(root,"check.json");
  assert(fs.lstatSync(token).isFile());
  assert.deepEqual(JSON.parse(fs.readFileSync(token,"utf8")),identity);
  const second=process.argv.includes("--chatcoder-reopen");
  if(second){
    const first=JSON.parse(fs.readFileSync(path.join(root,"first.json"),"utf8"));
    assert(first.pass&&first.sourceSha256===identity.sourceSha256&&first.revision===identity.revision);
    if(mode===modes.userValidation)assert.equal(first.packageProfile,mode.profile);
  }else assert(!fs.existsSync(path.join(root,folder)));
  const file=path.join(root,second?"second.json":"first.json");
  assert(!fs.existsSync(file));
  app.setPath("home",path.join(root,"user"));
  app.setPath("appData",path.join(root,"roaming"));
  app.setAppLogsPath(ensure(path.join(root,"logs")));
  app.setPath("crashDumps",ensure(path.join(root,"crashes")));
  const legacy=!mode.profile?[]:[
    path.join(root,"roaming",modes.preview.name),path.join(root,"roaming","chatcoder"),path.join(root,"user",".chatcoder"),
  ];
  if(mode===modes.userValidation)legacy.push(path.join(root,modes.daily.folder));
  const sentinel="旧档合成标记：不应进入\n";
  if(!second)for(const item of legacy)fs.writeFileSync(path.join(ensure(item),"not-for-candidate.txt"),sentinel,{flag:"wx"});
  function assertLegacy(){
    for(const item of legacy){
      assert.deepEqual(fs.readdirSync(item),["not-for-candidate.txt"]);
      assert.equal(fs.readFileSync(path.join(item,"not-for-candidate.txt"),"utf8"),sentinel);
    }
  }
  const result={...identity,...(mode===modes.userValidation?{packageProfile:mode.profile}:{}),
    entry:"app.asar/native-main",electron:process.versions.electron,pass:false,
    profile:second?"reopen":"empty",checks:[],blocked:0,status:[],consoleErrors:0};
  function observe(type){if(type==="blocked")result.blocked++;}
  let expectedCapabilities;
  function listen(win,ready){
    expectedCapabilities={...ready.capabilities};
    result.engine=ready.engine;result.mode=ready.mode;result.pid=ready.pid;
    assert.equal(ready.engine,"rust");
    assert.equal(ready.revision,identity.revision);
    assert.equal(ready.mode,second?"--writable":"--init-empty");
    win.webContents.on("console-message",e=>{if(e.level==="error")result.consoleErrors++;});
    win.webContents.session.webRequest.onCompleted(d=>{
      const url=new URL(d.url);
      if(/^https?:|^wss?:/.test(url.protocol))result.status.push([d.method,url.pathname,d.statusCode]);
    });
  }
  async function run(win,backend){
    assert(!win.isVisible());
    assert.equal(app.getPath("userData"),path.join(root,folder));
    if(mode.profile){
      const key=JSON.parse(fs.readFileSync(path.join(root,folder,"profile-identity.json"),"utf8"));
      assert.deepEqual(key,{profile:mode.profile,...identity});
      assert.equal(os.homedir(),path.join(root,folder,"home"));
      assert.equal(app.getPath("home"),path.join(root,folder,"home"));
      assert.equal(app.getPath("appData"),path.join(root,folder,"roaming"));
      assert.equal(os.tmpdir(),path.join(root,folder,"tmp"));
      assertLegacy();
      result.checks.push(mode===modes.daily?"daily-profile-binding":"user-validation-profile-binding","legacy-fixture-unchanged");
    }
    const system=path.join(process.env.SystemRoot,"System32");
    const kernel=require("koffi").load(path.join(system,"kernel32.dll"));
    assert.equal(kernel.func("unsigned long __stdcall GetCurrentProcessId(void)")(),process.pid);
    result.checks.push("koffi-current-process");
    await new Promise((resolve,reject)=>{
      let output="";
      const proc=require("node-pty").spawn(path.join(system,"cmd.exe"),["/d","/q","/c","echo CHATCODER_PTY_OK"],
        {cwd:root,env:{PATH:system,WINDIR:process.env.SystemRoot,SystemRoot:process.env.SystemRoot,TMP:root,TEMP:root},
          name:"xterm-256color",cols:88,rows:20,useConpty:true});
      const timer=setTimeout(()=>{proc.kill();reject(Error("PTY 未及时退出"));},6500);
      proc.onData(text=>{output=(output+text).slice(-8192);});
      proc.onExit(({exitCode})=>{
        clearTimeout(timer);
        if(exitCode!==0||!output.includes("CHATCODER_PTY_OK"))return reject(Error("PTY 不可用"));
        resolve();
      });
    });
    result.checks.push("pty-isolated-echo");
    assert.equal(win.webContents.getURL(),"chatcoder-ui://workspace/index.html");
    const ui=js=>win.webContents.executeJavaScript(js);
    const check=async(name,condition)=>{
      for(let i=0;i<120;i++){
        if(await ui(condition)){result.checks.push(name);return;}
        await delay(70);
      }
      throw Error("未通过 "+name);
    };
    await check("vue-home","!!document.querySelector('[data-native-shell=vue][data-route=home] .native-composer textarea')");
    assert.equal(await ui("window.chatcoderAPI.getBackendPort()"),backend.getPort());
    assert.equal(await ui("window.chatcoderAPI.getAppVersion()"),app.getVersion());
    result.checks.push("ipc-port","ipc-version");
    const profile=await ui("window.chatcoderAPI.getNativeCapabilities()");
    const optionalCaps=["keyStorage","antigravityAccounts","traeAccounts","codexAccounts","imageUploads"]
      .filter(k=>profile[k]===true);
    assert.deepEqual(Object.keys(profile).sort(),["checkModels","git","isolated",...optionalCaps,"protocols","textUploads"].sort());
    // plan-core4-1228：当前内核在隔离目录内支持附件，逐项核验宿主能力，零授权时仍禁止发送。
    assert.deepEqual(profile,expectedCapabilities,"渲染进程与当前内核能力不一致");
    assert.equal(profile.textUploads,true);
    assert.equal(profile.imageUploads,true);
    result.checks.push("isolated-attachment-capabilities");
    assert.equal(profile.isolated,true);assert.equal(typeof profile.git,"boolean");assert.deepEqual(profile.protocols,[]);
    await check("isolated-notice","!!document.querySelector('.native-profile-pill')");
    await check("profile-visible","("+function(){
      const el=document.querySelector(".native-profile-pill");
      if(!el)return false;
      const b=el.getBoundingClientRect(),text=el.innerText;
      return b.width>0&&b.height>0&&b.top>=0&&b.bottom<=innerHeight&&b.left>=0&&b.right<=innerWidth&&
        el.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2))&&
        /独立工作区|Separate workspace/.test(text)&&/模型不可用|No model access/.test(text);
    }.toString()+")()");
    await ui("document.querySelector('.native-profile-pill').click()");
    await check("profile-details","("+function(){
      const el=document.querySelector(".native-profile-pop");
      return !!el&&/授权发送|authorized model|本机模型服务/.test(el.innerText)&&
        /旧版会话|previous workspace/.test(el.innerText);
    }.toString()+")()");
    await ui("document.querySelector('.native-profile-pop-close')?.click()");
    result.checks.push("ipc-profile");
    // plan-20261217-frontcore：用专属目录中的固定空文件夹复验界面、真实写入与重启回读。
    const example=path.join(root,"ChatCoder-probe-folder");
    const project=".desk-folder .desk-open";
    const fill=(selector,text)=>ui("("+function(query,value){
      const input=document.querySelector(query);
      input.focus();input.value=value;input.dispatchEvent(new Event("input",{bubbles:true}));
    }.toString()+")("+JSON.stringify(selector)+","+JSON.stringify(text)+")");
    if(!second){
      fs.mkdirSync(example);
      await check("no-projects","/还没有项目|暂无项目|No projects/.test(document.querySelector('.sb-empty')?.innerText||'')");
      await ui("document.querySelector('.desk-project-picker').click()");
      await check("project-dialog-open","!!document.querySelector('.pd-body .pd-drop')");
      await check("project-dialog-icons","document.querySelectorAll('.pd-icon-cell').length>=20");
      await check("project-dialog-colors","document.querySelectorAll('.pd-color').length>=10");
      const port=backend.getPort();
      const created=await ui("("+async function(url,dir){
        const r=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({path:dir,name:'ChatCoder-probe-folder',icon:'code',color:'blue'})});
        return r.status;
      }.toString()+")("+JSON.stringify("http://127.0.0.1:"+port+"/api/projects")+","+JSON.stringify(example)+")");
      assert(created>=200&&created<300,"POST /api/projects "+created);
      await ui("document.querySelector('.n-modal .n-card-header__close')?.click()");
      await delay(250);
      await ui("location.reload()");
      await check("vue-home-reloaded","!!document.querySelector('[data-native-shell=vue][data-route=home] .native-composer textarea')");
    }else assert.equal(ensure(example),example);
    await check(second?"project-reopen":"project-created",
      "!document.querySelector('.pd-body')&&document.querySelector("+JSON.stringify(project)+")?.innerText.includes('ChatCoder-probe-folder')");
    const writes=result.status.filter(([m,k])=>m==="POST"&&k==="/api/projects");
    assert.equal(writes.length,second?0:1);
    assert(writes.every(([, ,status])=>status>=200&&status<300));
    await fill(".native-composer textarea","本地合成草稿");
    await check("draft-ready","!!document.querySelector('.native-composer .cc-send:not(:disabled)')");
    await ui("document.querySelector('.native-composer .cc-send').click()");
    await check("send-denied","/未授权|授权发送/.test(document.querySelector('.native-toast')?.innerText||'')");
    await ui("document.querySelector('.sb-user-settings:not(.sb-archived-toggle)').click()");
    await check("settings","!!document.querySelector('[data-active-setting=general] .ui-page-title')");
    const pages=["general","appearance","pets","about","models","voice","desktop","extensions","subagents","workflows",
      "collaboration","memory","rules","hooks","policy","scheduled","usage","index","worktrees","diagnostics","archive","playground"];
    await check("settings-catalog","document.querySelectorAll('.wb-settings button[data-page]').length==="+pages.length);
    assert.deepEqual(await ui("[...document.querySelectorAll('.wb-settings button[data-page]')].map(b=>b.dataset.page).sort()"),pages.sort());
    await delay(420);
    await ui("document.querySelector('.wb-nav-cluster [aria-label=退出设置]').click()");
    await check("return","!!document.querySelector('[data-route=home] .native-composer textarea')");
    await check("draft-returned","document.querySelector('.native-composer textarea')?.value==='本地合成草稿'");
    await delay(500);
    assert(!result.status.some(([m,k])=>m==="POST"&&["/api/sessions","/api/turns","/api/upload"].includes(k)));
    result.checks.push("untrusted-no-post");
    // plan-core4-1228：首页合并了部分只读请求，独立验证这三条真实路由及本次空库的项目归属。
    const endpoints=["projects","sessions","models"];
    const reads=await ui("("+async function(port,keys){
      return Promise.all(keys.map(async key=>{
        const r=await fetch("http://127.0.0.1:"+port+"/api/"+key,{cache:"no-store"});
        const rows=await r.json();
        return {status:r.status,list:Array.isArray(rows),count:rows.length,
          found:key==="projects"&&rows.some(p=>p.name==="ChatCoder-probe-folder")};
      }));
    }.toString()+")("+backend.getPort()+","+JSON.stringify(endpoints)+")");
    for(const [i,endpoint] of endpoints.entries()){
      assert.equal(reads[i].status,200,"HTTP "+endpoint);
      assert(reads[i].list,"数据格式 "+endpoint);
      assert(result.status.some(([m,k,c])=>m==="GET"&&k==="/api/"+endpoint&&c===200),"须实际发起 HTTP "+endpoint);
    }
    assert.equal(reads[0].count,1);assert(reads[0].found,"合成项目不在当前工作区");
    assert.equal(reads[1].count,0,"未授权发送不能生成会话");
    result.checks.push("isolated-project-and-empty-sessions");
    assert(result.status.some(([m,k,c])=>m==="GET"&&k==="/ws/global"&&c===101),"全局 WS");
    result.checks.push("http-200","ws-101");
    assert.equal(result.blocked,0);
    assert.equal(result.consoleErrors,0);
    assertLegacy();
  }
  function finish(error){
    result.pass=!error&&result.blocked===0&&result.consoleErrors===0;
    if(error)result.failure=String(error.message||error).replaceAll(root,"<QA>").slice(0,240);
    fs.writeFileSync(file,JSON.stringify(result,null,2),{flag:"wx"});
  }
  return {root,observe,listen,run,finish};
}
module.exports={prepare};
