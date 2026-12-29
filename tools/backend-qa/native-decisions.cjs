"use strict";
// 开发态桌面联调：本地磁盘前端 + 真实 Rust 进程 + 本机 SSE。外网、系统用户数据和安装目录均不参与。
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const http=require("node:http");
const {once}=require("node:events");
const {spawn}=require("node:child_process");
const {setTimeout:delay}=require("node:timers/promises");
const {createHash,randomBytes}=require("node:crypto");
const {sha,ensure,origin}=require("../../electron/native-runtime.cjs");
const {mountNative,scheme}=require("../../electron/native-assets.cjs");
const projectRoot=path.resolve(__dirname,"../..");
const resolverRules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost";
const fixtureSwitches=["--disable-background-networking","--disable-component-update","--disable-sync","--no-first-run",
  "--no-proxy-server","--disable-quic","--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--host-resolver-rules="+resolverRules];

// 隔离启动器只用于测试。继承白名单环境，不读取桌面账号、旧目录或外部配置。
function health(port,key){
  return new Promise((resolve,reject)=>{
    const req=http.get({hostname:"127.0.0.1",port,path:"/api/health",agent:false,
      headers:{"x-chatcoder-desktop":key}},resp=>{
      if(resp.statusCode!==200){resp.resume();reject(Error("当前后端未就绪"));return;}
      let data="";
      resp.setEncoding("utf8");
      resp.on("data",buf=>{data+=buf;if(data.length>65536)req.destroy(Error("异常健康回执"));});
      resp.on("error",reject);
      resp.on("end",()=>{try{resolve(JSON.parse(data));}catch{reject(Error("无效健康回执"));}});
    });
    req.on("error",reject);
    req.setTimeout(5000,()=>req.destroy(Error("后端检查超时")));
  });
}
function ready(child){
  return new Promise((resolve,reject)=>{
    let data="";
    const fail=()=>{clearTimeout(timeout);reject(new Error("Rust 启动失败，未加载其他服务"));};
    const timeout=setTimeout(fail,20000);
    function receive(chunk){
      data+=chunk.toString("utf8");
      if(data.length>65536){fail();return;}
      if(!data.includes("\n"))return;
      clearTimeout(timeout);
      child.stdout.off("data",receive);
      child.stdout.resume();
      child.off("exit",fail);
      try{resolve(JSON.parse(data.split("\n",1)[0]));}catch{fail();}
    }
    child.stdout.on("data",receive);
    child.once("error",fail);
    child.once("exit",fail);
    child.stderr.resume();
  });
}
function offlineRuntime({exe,expected,home,offlineModel,closed,fixtureAgent=false}){
  if(!/^[a-f0-9]{64}$/.test(expected)||!path.isAbsolute(exe)||path.basename(exe)!=="chatcoder-server-rs.exe")
    throw Error("后端身份不明");
  if(!fs.lstatSync(exe).isFile()||fs.realpathSync.native(exe).toLowerCase()!==exe.toLowerCase()||sha(exe)!==expected)
    throw Error("后端与发布清单不符");
  ensure(home);
  const subdir=n=>ensure(path.join(home,n));
  const profile=subdir("rust-profile"),db=path.join(profile,"chatcoder.sqlite3");
  const tmp=subdir("tmp");
  const mode="--init-empty";
  if(fs.readdirSync(profile).length)throw Error("只允许全新合成 Rust 数据目录，不加载已有档案");
  const key=randomBytes(32).toString("hex");
  const env={
    SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot,PATH:subdir("runtime-empty-bin"),
    HOME:subdir("home"),USERPROFILE:subdir("user"),APPDATA:subdir("roaming"),LOCALAPPDATA:subdir("local"),
    TEMP:tmp,TMP:tmp,UPLOADS_DIR:subdir("uploads"),CHATCODER_MICROAPP_ROOT:subdir("apps"),
    CHATCODER_MICROAPP_EXT_ROOT:subdir("extensions"),CHATCODER_SQLITE:db,
    CHATCODER_USER_CONFIG:path.join(profile,"settings.json"),CHATCODER_DESKTOP_PROFILE:profile,
    CHATCODER_DESKTOP_TOKEN:key,CHATCODER_DESKTOP_ORIGIN:origin,CHATCODER_BUILD_REVISION:expected,SERVER_PORT:"0",
  };
  if(offlineModel){
    if(!/^http:\/\/127\.0\.0\.1:\d{1,5}\/v1\/chat\/completions$/.test(offlineModel))
      throw Error("离线联调只能连接本地合成模型");
    env.CHATCODER_LOCAL_CHAT_URL=offlineModel;
    if(fixtureAgent)env.CHATCODER_AGENT_TOOLS="1";
    else{
      env.CHATCODER_LOCAL_QUESTIONS="1";
      env.CHATCODER_LOCAL_PLAN_ROOT=ensure(path.join(path.dirname(home),"sample"));
      ensure(path.join(env.CHATCODER_LOCAL_PLAN_ROOT,"ai"));
    }
  }
  let port=0,child=null,stopping=false,exited;
  function getPort(){return port;}
  async function stop(){
    stopping=true;port=0;
    if(child&&child.exitCode===null&&child.signalCode===null){
      child.kill();
      await exited;
    }
  }
  async function start(){
    if(child||stopping)throw Error("不能重复启动");
    child=spawn(exe,[mode],{cwd:home,windowsHide:true,env,stdio:["ignore","pipe","pipe"]});
    exited=once(child,"exit").catch(()=>{});
    child.once("exit",()=>{
      const live=port!==0;
      port=0;
      if(live&&!stopping)closed?.();
    });
    try{
      const r=await ready(child);
      if(r.pid!==child.pid||r.event!=="ready"||r.engine!=="rust"||r.writable!==true||
        !Number.isInteger(r.port)||r.port<=0||r.port>65535)throw Error("错误的启动回执");
      const h=await health(r.port,key);
      if(child.exitCode!==null||stopping||h.pid!==child.pid||h.service!=="chatcoder"||h.status!=="ok"||
        h.engine!=="rust"||h.database?.path!==db||h.build_revision!==expected)throw Error("后端身份复核失败");
      port=r.port;
      const details=h.desktop_capabilities;
      const known=details?.profile==="isolated"&&Array.isArray(details.model_protocols);
      const protocols=known?["openai"].filter(p=>details.model_protocols.includes(p)):(offlineModel?["openai"]:[]);
      const capabilities={isolated:true,protocols,git:known&&details.git===true,checkModels:known,textUploads:false};
      return {port,pid:child.pid,mode,engine:h.engine,revision:h.build_revision,capabilities};
    }catch(e){await stop();throw e;}
  }
  function headers(){
    if(!port)throw Error("后端未就绪");
    return {"x-chatcoder-desktop":key};
  }
  return {getPort,start,stop,headers};
}

if(!process.versions.electron){
  const [, , dir,source,exe,revision,selected="all"]=process.argv;
  assert(["all","plan","question","queue","find","outline","replay","ownership","retry","managed","mcp","stream","models","workflow-panel","modify"].includes(selected));
  const temp=fs.realpathSync(os.tmpdir());
  assert(!temp.toLowerCase().startsWith(projectRoot.toLowerCase()+path.sep));
  const home=fs.mkdtempSync(path.join(temp,"native-decisions-"));
  const env={WINDIR:process.env.SystemRoot,SystemRoot:process.env.SystemRoot,TMP:home,TEMP:home,
    PATH:path.join(process.env.SystemRoot,"System32"),USERPROFILE:ensure(path.join(home,"user")),
    APPDATA:ensure(path.join(home,"roaming")),LOCALAPPDATA:ensure(path.join(home,"local"))};
  const electron=require("electron");
  const child=spawn(electron,[__filename,...fixtureSwitches,"--user-data-dir="+ensure(path.join(home,"chromium")),
    "--chatcoder-native-test",fs.realpathSync(dir),source,fs.realpathSync(exe),revision,selected],
    {cwd:home,windowsHide:true,stdio:"inherit",env});
  child.on("exit",code=>{process.exitCode=code??1;});
  return;
}
const electron=require("electron");
const {app,BrowserWindow,protocol,ipcMain}=electron;
process.once("uncaughtException",error=>{console.error("QA halted",error.message.slice(0,180));app.exit(1);});
const at=process.argv.indexOf("--chatcoder-native-test");
assert(at>0&&!app.isPackaged&&process.platform==="win32");
assert.equal(app.commandLine.getSwitchValue("host-resolver-rules"),resolverRules);
for(const name of ["disable-background-networking","disable-component-update","disable-sync","no-proxy-server","disable-quic"])
  assert(app.commandLine.hasSwitch(name),"missing fixture Chromium switch: "+name);
const [stage,source,exe,revision,selected]=process.argv.slice(at+1);
const home=fs.realpathSync(os.tmpdir());
assert(/^native-decisions-[a-zA-Z0-9]+$/.test(path.basename(home)));
assert.equal(fs.realpathSync(process.cwd()),home);
for(const name of ["home","appData","userData","sessionData","logs","crashDumps"])
  app.setPath(name,ensure(path.join(home,"cc-"+name)));
app.disableHardwareAcceleration();
protocol.registerSchemesAsPrivileged([scheme]);
const dist=path.join(stage,"dist");
const graph=JSON.parse(fs.readFileSync(path.join(stage,"native-graph.json"),"utf8"));
assert.equal(graph.sourceSha256,source);
assert.deepEqual(graph.react,[]);
for(const row of graph.chunks)assert.equal(sha(path.join(dist,row.file)),row.sha);
const result={entry:"development-electron-decisions",selected,source,revision,electron:process.versions.electron,
  model:"isolated-local-sse",networkPolicy:"fixture-electron-scope-numeric-loopback-only",osEgressVerified:false,
  calls:0,allowed:[],blocked:[],responses:[],checks:[],errors:[]};
const api=async(method,resource,body,expected,signal)=>{
  const response=await fetch("http://127.0.0.1:"+runtime.getPort()+"/api/"+resource,{
    method,headers:{Origin:origin,...runtime.headers(),...(body?{"Content-Type":"application/json"}:{})},
    body:body?JSON.stringify(body):undefined,signal,
  });
  if(expected!=null)assert.equal(response.status,expected,method+" "+resource);
  else assert(response.ok,method+" "+resource+" "+response.status);
  return response.json();
};
const fault=()=>{result.errors.push("unexpected isolated model request");};
const replayAnswer="公式已核对 $x^2+y^2$\n\n$$\n\\frac{1}{2}+\\frac{1}{2}=1\n$$";
const planBody="# 合成计划\n\n1. 核对条件\n2. 返回结果\n\n**GRAY_PLAN_MARKDOWN_V1**";
const planSha=createHash("sha256").update(planBody,"utf8").digest("hex");
const planPreviewReads=[];
let scenario="",resumeModel;
const mcpQa=selected==="mcp"?require("./native-gray-mcp.cjs"):null;
let mcpFixture,mcpModel;
const streamQa=selected==="stream"?require("./native-stream-ui.cjs"):null;
const modelQa=selected==="models"?require("./native-model-panel-ui.cjs"):null;
const workflowQa=selected==="workflow-panel"?require("./native-workflow-panel-ui.cjs"):null;
const modifyQa=selected==="modify"?require("./native-change-modify-ui.cjs"):null;
let workflowFixture,modifyFixture;
if(modelQa)result.modelPanel={stage:"new-isolated-model-metadata",providerCalls:0};
let streamFixture;
if(mcpQa)result.mcpModelAttempts=[];
async function mcpStage(label,work,ms=6_000){
  if(!mcpQa)return work(undefined);
  result.mcpStage=label;
  const controller=new AbortController();
  let timer;
  try{
    const value=await Promise.race([Promise.resolve().then(()=>work(controller.signal)),new Promise((_,reject)=>{
      timer=setTimeout(()=>{
        reject(Error("MCP synthetic stage timed out: "+label));
        controller.abort();
      },ms);
    })]);
    result.checks.push("mcp-stage-"+label);
    return value;
  }finally{clearTimeout(timer);}
}
const server=http.createServer(async(req,res)=>{
  if(modelQa){result.modelPanel.providerCalls++;res.writeHead(403);res.end();return;}
  const diagnostic=mcpQa?{case:scenario,category:"model-http-envelope",counts:mcpFixture?.counts()}:null;
  if(diagnostic&&result.mcpModelAttempts.length<8)result.mcpModelAttempts.push(diagnostic);
  try{
    assert.equal(req.method,"POST");
    assert.equal(req.url,"/v1/chat/completions");
    assert.equal(req.socket.remoteAddress,"127.0.0.1");
    assert.equal(req.headers.host,"127.0.0.1:"+server.address().port);
    assert(!req.headers.authorization&&!req.headers.cookie&&!req.headers.origin);
    const input=[];
    let size=0;
    for await(const part of req){size+=part.length;assert(size<=1024*1024);input.push(part);}
    if(diagnostic)diagnostic.category="model-json";
    const q=JSON.parse(Buffer.concat(input));
    if(diagnostic)diagnostic.category="model-identity";
    assert.equal(q.model,"offline-mock");
    if(modifyQa){
      assert(modifyFixture&&scenario==="modify","modify provider only in its isolated explicit case");
      await modifyFixture.handle(q,res);result.calls++;
      return;
    }
    if(workflowQa){
      assert(scenario==="workflow-panel"&&workflowFixture,"workflow mock available only in its explicit case");
      if(workflowFixture.handle(q,res))result.calls++;
      return;
    }
    if(streamQa){
      assert(streamFixture&&scenario==="stream","stream provider used outside the fixed fixture");
      const series=streamFixture.provider.reply(q);
      const first=await series.next();
      assert(!first.done);
      result.calls++;
      res.writeHead(200,{"content-type":"text/event-stream"});
      res.write(first.value);
      for await(const chunk of series){
        if(res.destroyed)return;
        res.write(chunk);
      }
      res.end();
      return;
    }
    if(mcpQa){
      diagnostic.category="no-selected-model-case";
      assert(mcpModel,"MCP fixture got a model request outside its exact case");
      const tools=Array.isArray(q.tools)?q.tools:null, messages=Array.isArray(q.messages)?q.messages:null;
      const mcp=tools?.filter(t=>typeof t?.function?.name==="string"&&t.function.name.startsWith("mcp_"))??[];
      const parameters=mcp[0]?.function?.parameters;
      const schemaExact=!!parameters&&Object.keys(parameters).length===3&&parameters.type==="object"&&
        parameters.additionalProperties===false&&!!parameters.properties&&
        typeof parameters.properties==="object"&&!Array.isArray(parameters.properties)&&
        Object.keys(parameters.properties).length===0;
      const role=messages?.at(-1)?.role;
      Object.assign(diagnostic,{stream:q.stream===true,hasMessages:!!messages,tools:tools?.length??null,mcpTools:mcp.length,
        fixtureIdentity:mcp.length===1&&mcp[0].function.name==="mcp_grayfixture_fixed_evidence",
        fixtureSchema:schemaExact,lastRole:["user","tool","system","assistant"].includes(role)?role:"other",
        promptMatches:messages?.filter(m=>m?.role==="user").at(-1)?.content===mcpModel.prompt});
      diagnostic.category=!diagnostic.stream||!messages||!tools?"agent-request-shape":
        !diagnostic.fixtureIdentity?"fixture-tool-not-sole-mcp":!schemaExact?"fixture-schema-shape":
        !diagnostic.promptMatches?"synthetic-prompt-identity":role==="tool"?"continuation-contract":"initial-call-contract";
      const body=mcpModel.handle(q);
      diagnostic.category="accepted";
      result.calls++;
      res.writeHead(200,{"content-type":"text/event-stream"});
      res.end(body);
      return;
    }
    assert(q.stream && q.messages.some(m=>JSON.stringify(m).includes("本地合成提问")));
    result.calls++;
    let stop="stop";
    const delta=value=>res.write("data: "+JSON.stringify({choices:[{delta:value}]})+"\r\n\r\n");
    if(scenario==="retry"){
      assert.equal(q.messages.at(-1).content,"本地合成提问 retry");
      if(result.calls===1){
        res.writeHead(502,{"content-type":"application/json"});
        res.end(JSON.stringify({error:"synthetic unavailable"}));
        return;
      }
      assert.equal(result.calls,2);
      result.checks.push("retry-only-original-request");
    }
    res.writeHead(200,{"content-type":"text/event-stream"});
    if(scenario==="retry"){
      delta({content:"恢复成功"});
    }else if(scenario==="find"){
      const prompt=q.messages.at(-1).content;
      assert(/^本地合成提问 记录\d{2}$/.test(prompt));
      if(selected==="replay"&&result.calls>54){
        assert.equal(prompt,"本地合成提问 记录01");
        result.checks.push("model-exact-first-question");
        delta({content:replayAnswer});
      }else delta({content:"回答"+prompt.slice(-2)});
    }else if(["queue","cancelQueue","inject"].includes(scenario)){
      const prompt=q.messages.at(-1).content;
      if(prompt==="本地合成提问 "+scenario){
        delta({content:"第一段等待中"});
        await Promise.race([new Promise(resolve=>{resumeModel=resolve;}),delay(12500)]);
        resumeModel=null;
        if(res.destroyed)return;
      }else{
        assert(["排队一","排队二","同轮补充"].includes(prompt));
        result.checks.push("model-"+scenario+"-"+prompt);
        delta({content:"收到："+prompt});
      }
    }else if(scenario.startsWith("plan")){
      const resumed=q.messages.at(-1).content.startsWith("原始任务：");
      assert(!q.tools);
      if(resumed){
        assert.equal(scenario,"plan");
        assert(q.messages.at(-1).content.includes(planBody));
        result.checks.push("plan-body-verified-after-confirmation");
      }
      delta({content:resumed?"执行回执":planBody});
    }else if(q.messages.at(-1)?.role==="tool"){
      assert.equal(q.messages.at(-1).tool_call_id,"call_qa");
      const content=q.messages.at(-1).content;
      if(scenario==="skip")assert(content.includes("未批准"));
      else assert.deepEqual(JSON.parse(content.slice(content.indexOf("\n")+1)),{"0":["红","蓝"],"1":"竹林"});
      result.checks.push(scenario+"-tool-response-verified");
      delta({content:"交互已结束"});
    }else{
      assert.equal(scenario==="question"||scenario==="skip",true);
      assert.equal(q.tools?.length,1);
      assert.equal(q.tools[0].function.name,"ask_user_question");
      assert.equal(q.parallel_tool_calls,false);
      delta({content:"请确认"});
      const args=JSON.stringify({questions:[
        {question:"选择颜色",options:["红","蓝","绿"],multiple:true,allow_custom:false},
        {question:"项目代号",allow_custom:true},
      ]});
      delta({tool_calls:[{index:0,id:"call_qa",type:"function",
        function:{name:"ask_user_question",arguments:args.slice(0,20)}}]});
      delta({tool_calls:[{index:0,function:{arguments:args.slice(20)}}]});
      stop="tool_calls";
    }
    if(scenario!=="find")await delay(180);
    res.write("data: "+JSON.stringify({choices:[{finish_reason:stop,delta:{}}]})+"\n\n");
    res.write('data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":8}}\n\n');
    res.end("data: [DONE]\n\n");
  }catch{fault();if(!res.headersSent)res.writeHead(500);res.end();}
});
let runtime,win,trace,ending=false;
async function end(error){
  if(ending)return;ending=true;
  if(error)result.failure=String(error.message).replaceAll(home,"<QA>").slice(0,240);
  trace?.done();
  if(win&&!win.isDestroyed()){
    await Promise.race([win.webContents.capturePage().then(img=>fs.writeFileSync(path.join(home,"last.png"),img.toPNG())),delay(1500)]).catch(()=>{});
    win.destroy();
  }
  streamFixture?.close();
  modifyFixture?.close();
  await runtime?.stop();
  if(mcpFixture)result.mcpFixtureCounts=mcpFixture.counts();
  await mcpFixture?.close();
  server.closeAllConnections();
  server.close();
  result.pass=!error&&result.blocked.length===0&&result.errors.length===0;
  fs.writeFileSync(path.join(home,"receipt.json"),JSON.stringify(result,null,2));
  console.log("receipt",home,JSON.stringify(result));
  app.exit(result.pass?0:1);
}
app.on("window-all-closed",()=>{});
const evalUi=code=>win.webContents.executeJavaScript(code);
async function check(label,condition){
  for(let n=0;n<110;n++){
    if(await evalUi(condition)){result.checks.push(label);return;}
    await delay(70);
  }
  throw Error("未通过："+label);
}
const typeInto=async(selector,value)=>{
  await evalUi("(()=>{const el=document.querySelector("+JSON.stringify(selector)+");"+
    "el.focus();el.value="+JSON.stringify(value)+";el.dispatchEvent(new Event('input',{bubbles:true}));})()");
};
async function save(name){
  await delay(120);
  fs.writeFileSync(path.join(home,name+".png"),(await win.webContents.capturePage()).toPNG());
}
async function choose(label){
  const find="Array.from(document.querySelectorAll('.ntr-decision button')).find(b=>b.textContent.trim()==="+
    JSON.stringify(label)+"&&!b.disabled)";
  await check("ready-"+label,"!!"+find);
  await evalUi("("+find+").click()");
}
async function trustedFixtureClick(expression, mcpCapture=false, archive){
  const wc=win?.webContents;
  const attached=mcpCapture&&["mcp","stream","workflow-panel","modify"].includes(selected)&&trace?.owns(wc);
  assert(wc&&!win.isDestroyed()&&wc.getURL()===origin+"/index.html"&&
    (mcpCapture?attached:!wc.debugger.isAttached()));
  let box;
  if(archive){
    assert(selected==="stream"&&mcpCapture&&Number.isSafeInteger(archive.turnId)&&archive.turnId>0&&/^[a-z-]{3,40}$/.test(archive.label));
    const owner=".native-chat .ntr-turn[data-turn-id='"+archive.turnId+"']";
    const deep=/^read-(?:process-toggle|cluster-(?:toggle|next)|result-(?:toggle|next))$/.test(archive.label);
    if(deep){
      const query=(fn,...args)=>evalUi("("+fn.toString()+")(("+expression+"),"+args.map(a=>JSON.stringify(a)).join(",")+")");
      const probeDeep=(b,sel)=>{
        const rows=document.querySelectorAll(sel),row=rows.length===1?rows[0]:null;
        if(!row||!b||b.closest(sel)!==row||b.disabled||b.getAttribute("aria-disabled")==="true")
          return {kind:"owned control unavailable"};
        const work=b.closest(".ntr-work-steps"),flow=row.closest(".ntr-flow");
        if(!flow||!work||work.closest(sel)!==row||b.closest("[hidden],[inert],[aria-hidden=true]")||
          getComputedStyle(b).visibility!=="visible")return {kind:"owned WorkSection not open"};
        const r=b.getBoundingClientRect(),f=flow.getBoundingClientRect();
        const viewTop=Math.max(1,f.top+flow.clientTop),viewBottom=Math.min(innerHeight-1,f.top+flow.clientTop+flow.clientHeight);
        const viewLeft=Math.max(1,f.left+flow.clientLeft),viewRight=Math.min(innerWidth-1,f.left+flow.clientLeft+flow.clientWidth);
        let x0=Math.max(1,r.left),x1=Math.min(innerWidth-1,r.right),y0=Math.max(1,r.top),y1=Math.min(innerHeight-1,r.bottom);
        const clips=[];
        const clip=v=>/^(?:auto|scroll|hidden|clip)$/.test(v);
        for(let p=b.parentElement;p&&p!==document.documentElement;p=p.parentElement){
          const cs=getComputedStyle(p);
          if(!clip(cs.overflowX)&&!clip(cs.overflowY))continue;
          const q=p.getBoundingClientRect(),left=q.left+p.clientLeft,top=q.top+p.clientTop;
          const right=left+p.clientWidth,bottom=top+p.clientHeight;
          if(clip(cs.overflowX)){x0=Math.max(x0,left);x1=Math.min(x1,right);}
          if(clip(cs.overflowY)){
            if(r.bottom<=top||r.top>=bottom||p.clientHeight<2){
              const fixedToContent=p!==flow&&flow.contains(p);
              if(clips.length<10)clips.push({kind:p===flow?"flow":fixedToContent?"inner":"outer",overflow:cs.overflowY,
                visibleHeight:p.clientHeight,scrollHeight:p.scrollHeight});
            }
            y0=Math.max(y0,top);y1=Math.min(y1,bottom);
          }
        }
        const width=Math.max(0,Math.round(x1-x0)),height=Math.max(0,Math.round(y1-y0));
        const state={width,height,clips,scrollTop:flow.scrollTop,maxScroll:flow.scrollHeight-flow.clientHeight,
          controlY:[Math.round(r.top),Math.round(r.bottom)],viewportY:[Math.round(viewTop),Math.round(viewBottom)]};
        if(width>1&&height>1){
          for(const v of [.5,.25,.75])for(const u of [.5,.25,.75]){
            const x=x0+(x1-x0)*u,y=y0+(y1-y0)*v;
            if(b.contains(document.elementFromPoint(x,y)))return {...state,kind:"hit",x,y,hit:true};
          }
          return {...state,kind:"occluded"};
        }
        const direction=r.bottom<=viewTop+1?-1:r.top>=viewBottom-1?1:0;
        if(width<2||r.height<2||viewBottom-viewTop<8||viewRight-viewLeft<8||!direction||
          clips.some(c=>c.kind==="inner")||
          (direction<0?flow.scrollTop<=1:state.maxScroll-flow.scrollTop<=1))return {...state,kind:"non-scrollable clip"};
        const distance=direction<0?viewTop-r.bottom:r.top-viewBottom;
        // Avoid a nested scrolling pane or an unrelated overlay: wheel's nearest
        // scrolling ancestor must be the actual current transcript viewport.
        for(const v of [.48,.3,.66])for(const u of [.38,.62,.18,.82]){
          const x=Math.round(viewLeft+(viewRight-viewLeft)*u),y=Math.round(viewTop+(viewBottom-viewTop)*v);
          const dest=document.elementFromPoint(x,y);
          if(!dest||!flow.contains(dest)||dest.closest("[inert],[hidden]"))continue;
          let nested=false;
          for(let p=dest;p&&p!==flow;p=p.parentElement){
            const v=getComputedStyle(p).overflowY;
            if((v==="auto"||v==="scroll")&&p.scrollHeight>p.clientHeight+1){nested=true;break;}
          }
          if(!nested)return {...state,kind:"flow clip",wheel:{x,y,deltaY:direction*Math.min(250,Math.max(64,distance+55))}};
        }
        return {...state,kind:"no owned viewport wheel point"};
      };
      const record={label:archive.label,hit:false,attempts:[],wheels:[]};
      (result.streamArchiveClicks??=[]).push(record);
      // Native collapse transitions can briefly clip a freshly opened child;
      // observe real geometry, never alter style/scrollTop or synthesize a click.
      let empty=0;
      for(let i=0;i<10;i++){
        box=await query(probeDeep,owner);
        const {wheel,...details}=box;
        record.attempts.push(details);
        if(box.hit)break;
        if(!wheel){
          if(++empty>=5)break;
          await delay(120);
          continue;
        }
        empty=0;
        if(record.wheels.length>=5)break;
        const token=archive.turnId+":"+archive.label+":"+i;
        const arm=(b,sel,id,w)=>{
          const row=b?.closest(sel),flow=row?.closest(".ntr-flow");
          const dest=document.elementFromPoint(w.x,w.y);
          if(!flow||!dest||!flow.contains(dest)||!b.closest(".ntr-work-steps:not([inert])")||
            globalThis.__dec22ArchiveWheel)return null;
          const start=flow.scrollTop,ctl=new AbortController(),events=[];
          const stop=()=>{clearTimeout(timer);ctl.abort();delete globalThis.__dec22ArchiveWheel;};
          flow.addEventListener("wheel",e=>{
            if(e.isTrusted&&e.deltaY&&Math.sign(e.deltaY)===Math.sign(w.deltaY)&&
              Math.abs(e.clientX-w.x)<=2&&Math.abs(e.clientY-w.y)<=2&&flow.contains(e.target)&&events.length<3)
              events.push({trusted:true,deltaY:e.deltaY});
          },{passive:true,capture:true,signal:ctl.signal});
          const timer=setTimeout(stop,2300);
          globalThis.__dec22ArchiveWheel={id,b,row,flow,start,events,stop};
          return start;
        };
        const snapshot=(b,id)=>{
          const v=globalThis.__dec22ArchiveWheel;
          return v?.id===id&&v.b===b&&v.row.isConnected&&v.flow.isConnected&&v.row.contains(b)&&
            b.closest(".ntr-flow")===v.flow?{top:v.flow.scrollTop,events:[...v.events]}:null;
        };
        assert(!win.isDestroyed()&&!win.isVisible()&&win.webContents===wc&&
          wc.getURL()===origin+"/index.html"&&trace.owns(wc),"archive wheel window changed");
        const start=await query(arm,owner,token,wheel);
        assert(Number.isFinite(start),"archive wheel lost its exact viewport");
        let after=null,settled=null;
        try{
          assert(!win.isDestroyed()&&!win.isVisible()&&win.webContents===wc&&
            wc.getURL()===origin+"/index.html"&&trace.owns(wc),"archive wheel window changed after arming");
          await Promise.race([wc.debugger.sendCommand("Input.dispatchMouseEvent",
            {type:"mouseWheel",...wheel,deltaX:0,button:"none",buttons:0}),
            delay(1700).then(()=>{throw Error("archive wheel input timed out");})]);
          for(let n=0;n<8;n++){
            after=await query(snapshot,token);
            if(after?.events.length&&Math.sign(wheel.deltaY)*(after.top-start)>1)break;
            await delay(45);
          }
          await delay(110);settled=await query(snapshot,token);
        }finally{
          if(!win.isDestroyed()&&win.webContents===wc&&wc.getURL()===origin+"/index.html")
            await evalUi("(()=>{const v=globalThis.__dec22ArchiveWheel;if(v?.id==="+JSON.stringify(token)+")v.stop();})()").catch(()=>{});
        }
        record.wheels.push({start,after:after?.top??null,settled:settled?.top??null,
          events:settled?.events??after?.events??[],requestedDelta:wheel.deltaY});
        assert(after?.events.length&&settled?.events.length&&
          Math.sign(wheel.deltaY)*(after.top-start)>1&&Math.sign(wheel.deltaY)*(settled.top-start)>1,
          "archive trusted wheel did not move and retain the same transcript viewport: "+archive.label);
      }
      record.hit=!!box?.hit;
      assert(box?.hit,"fixture archive deep control still clipped or unavailable: "+archive.label);
      assert(await query((b,sel,x,y)=>!!b&&b.closest(sel)&&b.closest(".ntr-work-steps:not([inert])")&&
        !b.closest("[hidden],[inert]")&&b.contains(document.elementFromPoint(x,y)),owner,box.x,box.y),
        "archive deep target lost exact hit after native wheel");
    }else{
    const probe=(b,owner,scroll)=>{
      if(!b||b.disabled||b.getAttribute("aria-disabled")==="true"||b.closest("[inert],[hidden]")||!b.closest(owner))return {kind:"control-unavailable"};
      if(scroll){b.scrollIntoView({block:scroll,inline:"nearest",behavior:"instant"});return {kind:"scroll-requested"};}
      const r=b.getBoundingClientRect();
      let x0=Math.max(1,r.left),x1=Math.min(innerWidth-1,r.right),y0=Math.max(1,r.top),y1=Math.min(innerHeight-1,r.bottom);
      for(let p=b.parentElement;p&&p!==document.documentElement;p=p.parentElement){
        const style=getComputedStyle(p);
        const clipX=/^(?:auto|scroll|hidden|clip)$/.test(style.overflowX),clipY=/^(?:auto|scroll|hidden|clip)$/.test(style.overflowY);
        if(!clipX&&!clipY)continue;
        const q=p.getBoundingClientRect(),l=q.left+p.clientLeft,t=q.top+p.clientTop;
        if(clipX){x0=Math.max(x0,l);x1=Math.min(x1,l+p.clientWidth);}
        if(clipY){y0=Math.max(y0,t);y1=Math.min(y1,t+p.clientHeight);}
      }
      const width=Math.round(x1-x0),height=Math.round(y1-y0);
      if(width<2||height<2)return {kind:"clipped",width,height};
      for(const v of [0.5,0.25,0.75,0.1,0.9])for(const u of [0.5,0.25,0.75,0.1,0.9]){
        const x=x0+(x1-x0)*u,y=y0+(y1-y0)*v;
        if(b.contains(document.elementFromPoint(x,y)))return {kind:"hit",x,y,width,height,hit:true};
      }
      return {kind:"occluded",width,height};
    };
    const read=block=>evalUi("("+probe.toString()+")(("+expression+"),"+JSON.stringify(owner)+","+JSON.stringify(block)+")");
    const attempts=[];
    for(const block of [null,"center","nearest","start"]){
      if(block){await read(block);await delay(100);}
      box=await read(null);
      attempts.push({block,kind:box?.kind,width:box?.width,height:box?.height});
      if(box?.hit)break;
    }
    (result.streamArchiveClicks??=[]).push({label:archive.label,hit:!!box?.hit,attempts});
    assert(box?.hit,"fixture archive control not at a visible viewport point: "+archive.label);
    assert(await evalUi("(()=>{const b="+expression+";return !!b&&b.closest("+JSON.stringify(owner)+")&&"+
      "b.contains(document.elementFromPoint("+box.x+","+box.y+"));})()"),"archive settled hit no longer belongs to the exact control");
    }
  }else{
    box=await evalUi("(()=>{const b="+expression+";if(!b||b.disabled)return null;"+
      "b.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});const r=b.getBoundingClientRect();"+
      "const x=r.left+r.width/2,y=r.top+r.height/2;return {x,y,hit:r.width>0&&r.height>0&&"+
      "x>0&&y>0&&x<innerWidth&&y<innerHeight&&b.contains(document.elementFromPoint(x,y))};})()");
    assert(box?.hit,"fixture preview control is not at the selected point");
  }
  const dbg=wc.debugger;
  if(!attached)dbg.attach("1.3");
  try{
    for(const [type,buttons] of [["mousePressed",1],["mouseReleased",0]]){
      assert(!win.isDestroyed()&&win.webContents===wc&&wc.getURL()===origin+"/index.html");
      await Promise.race([dbg.sendCommand("Input.dispatchMouseEvent",{type,x:box.x,y:box.y,button:"left",buttons,clickCount:1}),
        delay(2500).then(()=>{throw Error("fixture pointer input timed out");})]);
    }
  }finally{if(!attached&&dbg.isAttached())dbg.detach();}
}
async function verifyPlanPreview(project,id,turn){
  assert.equal(turn.session_id,id);
  assert.equal(turn.plan_status,"proposed");
  assert(Number.isSafeInteger(turn.id)&&turn.id>0);
  const relative="ai/chatcoder-plan-"+id+"-"+turn.id+".md";
  assert.equal(turn.plan_doc_path,relative);
  const page=await api("GET","turns/sessions/"+id+"/messages/page");
  const proposal=page.items.filter(m=>m.session_id===id&&m.turn_id===turn.id&&m.thread_id==null&&
    m.sender_type==="system"&&m.msg_type==="plan"&&m.content?.plan_status==="proposed");
  assert.equal(proposal.length,1);
  assert.equal(proposal[0].content.plan_doc_path,relative);
  assert.equal(proposal[0].content.plan_project_id,project);
  assert.equal(proposal[0].content.plan_sha256,planSha);
  // Read only the fixture's just-generated plan, never disk data based on an
  // unbounded path from a model/renderer/API receipt.
  const workspace=path.join(home,"sample"),file=path.join(workspace,...relative.split("/"));
  const stat=fs.lstatSync(file);
  assert(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1);
  assert.equal(fs.realpathSync.native(file).toLowerCase(),file.toLowerCase());
  assert.equal(stat.size,Buffer.byteLength(planBody));
  assert.equal(sha(file),planSha);
  const owner=".native-chat .ntr-turn[data-turn-id='"+turn.id+"'] .ntr-plan";
  const open="(()=>{const a=[...document.querySelectorAll("+JSON.stringify(owner+" button span[title]")+")].filter(s=>"+
    "s.title==="+JSON.stringify(relative)+").map(s=>s.closest('button')).filter(b=>b&&!b.disabled&&b.getClientRects().length>0);"+
    "return a.length===1?a[0]:null;})()";
  await check("own-plan-preview-control","!!"+open);
  const started=planPreviewReads.length,calls=result.calls;
  await trustedFixtureClick(open);
  await check("right-pane-real-markdown",`(()=>{
    const host=document.querySelector('[data-region=right] .ft-preview');
    const el=host?.querySelector('.resource-preview');
    if(host?.querySelector('.ft-ph-name')?.textContent.trim()!==${JSON.stringify(path.posix.basename(relative))})return false;
    return !!el?.getClientRects().length&&el.querySelector('.ni-md-view h1')?.textContent.trim()==='合成计划'&&
      JSON.stringify([...el.querySelectorAll('.ni-md-view ol li')].map(li=>li.textContent.trim()))==='["核对条件","返回结果"]'&&
      el.querySelector('.ni-md-view strong')?.textContent.trim()==='GRAY_PLAN_MARKDOWN_V1'&&
      el.querySelector('.ni-notice[role=status]')?.textContent.trim().startsWith('已核对：下方正文来自与本轮提案摘要一致的完整 Markdown 文件。');
  })()`);
  const paths=new Set();
  for(let n=0;n<12;n++){
    for(const r of planPreviewReads.slice(started))
      if(r.project===project&&r.session===id&&r.file===relative)paths.add(r.resource);
    if(paths.has("resource")&&paths.has("content"))break;
    await delay(60);
  }
  assert.deepEqual([...paths].sort(),["content","resource"]);
  const stillPending=await api("GET","turns/sessions/"+id);
  assert.equal(stillPending.length,1);
  assert.equal(stillPending[0].id,turn.id);
  assert.equal(stillPending[0].status,"awaiting_confirmation");
  assert.equal(result.calls,calls);
  result.checks.push("plan-owner-file-digest-and-right-render-before-confirm");
}
async function verifyQuestionUi(){
  const card="document.querySelector('.ntr-decision[data-question-pending]')";
  const legend=card+"?.querySelector('legend')?.textContent";
  const option=value=>"Array.from(("+card+")?.querySelectorAll('.ntr-choices button')||[]).find(b=>"+
    "b.querySelector('.ntr-choice-label')?.textContent.trim()==="+JSON.stringify(value)+")";
  const hasLabel=(name,disabled)=>"Array.from(("+card+")?.querySelectorAll('footer button')||[]).some(b=>"+
    "b.textContent.trim()==="+JSON.stringify(name)+"&&b.disabled==="+disabled+")";
  const custom=card+"?.querySelector('textarea[aria-label=项目代号]')";
  await check("question-first-multi-no-custom",legend+"?.includes('1 / 2')&&"+legend+"?.includes('选择颜色')&&"+
    legend+"?.includes('多选')&&!"+card+"?.querySelector('.ntr-custom')");
  await check("question-empty-first-no-next",hasLabel("下一题",true));
  for(const color of ["红","蓝"]){
    await check("question-choice-"+color,"!!"+option(color));
    await evalUi("("+option(color)+").click()");
  }
  const pressed=color=>"("+option(color)+")?.getAttribute('aria-pressed')";
  await check("question-exact-multi-selection",pressed("红")+"==='true'&&"+pressed("蓝")+"==='true'&&"+pressed("绿")+"==='false'");
  await choose("下一题");
  await check("question-second-custom-required",legend+"?.includes('2 / 2')&&!!("+custom+")&&"+hasLabel("提交回答",true));
  await typeInto(".ntr-decision textarea[aria-label=项目代号]","竹林");
  await choose("上一题");
  await check("question-back-keeps-first-draft",pressed("红")+"==='true'&&"+pressed("蓝")+"==='true'");
  await choose("下一题");
  await check("question-next-keeps-custom-draft",custom+"?.value==='竹林'&&"+hasLabel("提交回答",false));
  await choose("提交回答");
}
async function verifyOwnership(a,b){
  scenario="queue";
  const draft=".native-composer textarea";
  const pick=async(id,step)=>{
    const selector=".desk-task[data-session-id='"+id+"'] .desk-open";
    await check(step+"-listed","!!document.querySelector("+JSON.stringify(selector)+")");
    await evalUi("document.querySelector("+JSON.stringify(selector)+").click()");
    await check(step+"-opened","!!document.querySelector('.native-chat .ntr-flow[aria-busy=false]')");
  };
  const checkDraft=async(label,text)=>check(label,"document.querySelector('.native-composer textarea')?.value==="+JSON.stringify(text));
  const turns=id=>api("GET","turns/sessions/"+id);
  await pick(a,"source");
  await typeInto(draft,"本地合成提问 queue");
  await check("source-send","!!document.querySelector('.cc-send.is-send:not(:disabled)')");
  await evalUi("document.querySelector('.cc-send.is-send').click()");
  await check("source-partial","document.querySelector('.ntr-flow').innerText.includes('第一段等待中')");
  await typeInto(draft,"排队一");
  await check("source-queue-ready","!!document.querySelector('.cc-send.is-queue:not(:disabled)')");
  await evalUi("document.querySelector('.native-composer textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))");
  await check("source-queue-once","document.querySelectorAll('.nq-item').length===1");
  await typeInto(draft,"甲的未发草稿");
  await pick(b,"secondary");
  await checkDraft("other-draft-empty","");
  await typeInto(draft,"乙的未发草稿");
  assert.equal((await turns(a))[0].status,"running");
  assert.equal(result.calls,1);
  assert(resumeModel);
  resumeModel();
  await evalUi("document.querySelector('.sb-user-settings:not(.sb-archived-toggle)').click()");
  await check("settings-open","!!document.querySelector('[data-active-setting=general] .ui-page-title')");
  await delay(500);
  await evalUi("document.querySelector('.wb-nav-cluster [aria-label=退出设置]').click()");
  await checkDraft("other-draft-preserved","乙的未发草稿");
  await check("other-focus-restored","document.activeElement===document.querySelector('.native-composer textarea')");
  await check("other-no-leak","!document.querySelector('.nq,.cc-send.is-stop')&&!document.querySelector('.ntr-flow').innerText.includes('第一段等待中')");
  assert.equal((await turns(a))[0].status,"completed");
  assert.equal((await turns(b)).length,0);
  await pick(a,"restored-source");
  await checkDraft("original-draft-preserved","甲的未发草稿");
  await check("paused-not-auto","document.querySelector('.nq-status')?.innerText.includes('排队已暂停')&&!document.querySelector('.cc-send.is-stop')");
  await delay(500);
  assert.equal(result.calls,1);
  assert.equal((await turns(a)).length,1);
  await evalUi("(()=>{const b=document.querySelector('.nq-line .n-button');b.click();b.click()})()");
  await check("owner-delivered-once","!document.querySelector('.nq,.cc-send.is-stop')&&document.querySelector('.ntr-flow').innerText.includes('收到：排队一')");
  await checkDraft("original-draft-after-resume","甲的未发草稿");
  await pick(b,"return-other");
  await checkDraft("other-draft-after-resume","乙的未发草稿");
  assert.equal(result.calls,2);
  assert.equal((await turns(b)).length,0);
  const list=await turns(a);
  assert.equal(list.length,2);
  assert(list.every(t=>t.session_id===a&&t.status==="completed"));
  const page=await api("GET","turns/sessions/"+a+"/messages/page");
  assert.deepEqual(page.items.filter(m=>m.sender_type==="user").map(m=>m.content.text),["本地合成提问 queue","排队一"]);
  assert.equal(result.responses.filter(r=>r[0]==="POST"&&r[1]==="/api/turns").length,2);
  result.checks.push("two-drafts-one-owner-no-implicit-messages");
}
async function verifyQueue(name,id,before){
  const add=async(text,immediate)=>{
    await typeInto(".native-composer textarea",text);
    await check("queue-enabled-"+text,"!!document.querySelector('.native-composer .cc-send.is-queue:not(:disabled)')");
    await evalUi("document.querySelector('.native-composer textarea').dispatchEvent(new KeyboardEvent('keydown',"+
      "{key:'Enter',bubbles:true,cancelable:true,altKey:"+!!immediate+"}))");
    await check("cleared-"+text,"!document.querySelector('.native-composer textarea').value");
  };
  await check("gated-"+name,"document.querySelector('.ntr-flow').innerText.includes('第一段等待中')");
  await add(name==="inject"?"同轮补充":"排队一",name==="inject");
  if(name==="queue")await add("排队二");
  await typeInto(".native-composer textarea","待续草稿");
  const rows=name==="queue"?2:name==="inject"?0:1;
  assert.equal(await evalUi("document.querySelectorAll('.nq-item').length"),rows);
  const turns=()=>api("GET","turns/sessions/"+id);
  assert.equal((await turns()).length,1);
  assert.equal(result.calls,before+1);
  if(name==="cancelQueue"){
    await evalUi("document.querySelector('.cc-send.is-stop').click()");
    await check("paused","document.querySelector('.nq-status')?.innerText.includes('排队已暂停')&&!document.querySelector('.cc-send.is-stop')");
    assert.equal((await turns()).length,1);
    resumeModel?.();
    await delay(300);
    assert.equal(result.calls,before+1);
    await evalUi("(()=>{const b=document.querySelector('.nq-line .n-button');b.click();b.click()})()");
  }else resumeModel?.();
  const expected=name==="inject"?"同轮补充":name==="queue"?"排队二":"排队一";
  await check("delivered-"+name,"!document.querySelector('.nq,.cc-send.is-stop')&&"+
    "document.querySelector('.ntr-flow').innerText.includes("+JSON.stringify("收到："+expected)+")");
  await delay(300);
  await save(name);
  const list=await turns();
  assert.equal(list.length,rows+1);
  assert.equal(list.filter(t=>t.status==="cancelled").length,Number(name==="cancelQueue"));
  assert.equal(list.filter(t=>t.status==="completed").length,list.length-Number(name==="cancelQueue"));
  assert.equal(result.calls,before+(name==="queue"?3:2));
  const page=await api("GET","turns/sessions/"+id+"/messages/page");
  const users=page.items.filter(m=>m.sender_type==="user");
  const expectedText=["本地合成提问 "+name,...(name==="queue"?["排队一","排队二"]:[expected])];
  assert.deepEqual(users.map(m=>m.content?.text),expectedText);
  assert.equal(new Set(users.map(m=>m.turn_id)).size,rows+1);
  assert.equal(await evalUi("document.querySelector('.native-composer textarea').value"),"待续草稿");
  result.checks.push(name+"-owners-draft-order");
}
const seeded=[],lookups=[];
async function seedHistory(id){
  scenario="find";
  for(let i=1;i<=54;i++){
    const question="本地合成提问 记录"+String(i).padStart(2,"0");
    const row=await api("POST","turns",{session_id:id,content:question,mode:"agent"});
    assert.equal(row.session_id,id);
    seeded.push(row.id);
    for(let n=0;n<150;n++){
      const current=(await api("GET","turns/sessions/"+id)).find(t=>t.id===row.id);
      if(current?.status==="completed")break;
      assert(!["failed","cancelled","blocked"].includes(current?.status));
      assert(n<149);
      await delay(15);
    }
  }
  assert.equal(result.calls,54);
  const page=await api("GET","turns/sessions/"+id+"/messages/page?limit=100");
  assert(page.has_before);
  assert.equal(page.items.length,100);
  assert(!page.items.some(m=>m.content?.text?.includes("记录01")));
  result.checks.push("history-54-turns-with-real-gap");
}

async function verifyReplay(id){
  const button="document.activeElement.closest('.ntr-turn')?.querySelector('.scope-ai [aria-label=重新生成此回复]')";
  await check("replay-available","!!"+button+"&&!("+button+").disabled");
  await evalUi("(()=>{const b="+button+"; b.click(); b.click();})()");
  await check("replay-live-scrolled","document.querySelector('.ntr-flow').innerText.includes('公式已核对')");
  await check("replay-math-rendered","document.querySelectorAll('.ntr-reply .ntr-formula[data-math=ready] math').length===2");
  await check("replay-math-font","Array.from(document.fonts).some(f=>f.family.startsWith('KaTeX')&&f.status==='loaded')");
  await check("replay-draft-preserved","document.querySelector('.native-composer textarea').value==='历史窗口之外的草稿'");
  await check("replay-at-tail","(()=>{const e=document.querySelector('.ntr-flow');return Math.abs(e.scrollHeight-e.scrollTop-e.clientHeight)<=2;})()");
  const data=await api("GET","turns/sessions/"+id+"/messages/page?limit=100");
  assert.equal(data.items.at(-2)?.content?.text,"本地合成提问 记录01");
  assert.equal(data.items.at(-1)?.content?.text,replayAnswer);
  const turns=await api("GET","turns/sessions/"+id);
  // 默认只读最新 50；另外按 ID 确认全部 55 轮，不把两种契约混淆。
  const newest=data.items.at(-2);
  assert.equal(newest.session_id,id);
  assert.equal(newest.turn_id,data.items.at(-1).turn_id);
  assert(!seeded.includes(newest.turn_id));
  const expected=[...seeded,newest.turn_id].reverse();
  assert.deepEqual(turns.map(t=>t.id),expected.slice(0,50));
  const full=await api("GET","turns/sessions/"+id+"?turn_ids="+expected.join(","));
  assert.deepEqual(full.map(t=>t.id),expected);
  assert(full.every(t=>t.status==="completed"&&t.session_id===id&&t.inherited===false));
  assert.equal(full[0].user_message_id,newest.id);
  assert.equal(new Set(full.map(t=>t.user_message_id)).size,55);
  assert(lookups.some(t=>t.id===id&&t.ids.includes(seeded[0])));
  result.checks.push("renderer-explicit-first-turn","default-50-explicit-55-owners");
  assert(turns.every(t=>t.status==="completed"));
  assert.equal(result.responses.filter(v=>v[0]==="POST"&&v[1]==="/api/turns"&&v[2]===200).length,1);
  assert.equal(result.calls,55);
  result.checks.push("replay-once-original-content");
  await save("replay-return");
}
async function verifyOutline(id){
  const calls=()=>result.responses.filter(v=>v[0]==="GET"&&v[1]==="/api/turns/sessions/"+id+"/outline"&&v[2]===200);
  await check("outline-mounted","!!document.querySelector('.ntr-outline .jump-tick-btn')");
  assert.equal(calls().length,0);
  await evalUi("document.querySelector('.ntr-outline').dispatchEvent(new MouseEvent('mouseenter'))");
  await check("outline-visible","[...document.querySelectorAll('.ntr-outline .jump-tick-btn')].at(-1)?.ariaLabel?.includes('54')");
  for(let i=0;i<8;i++){
    const ready=await evalUi("(()=>{const b=document.querySelector('.ntr-outline .is-prev:not(:disabled)');if(!b)return false;b.click();return true;})()");
    if(!ready)break;
    await delay(20);
  }
  await check("outline-first-available","document.querySelector('.ntr-outline .jump-tick-btn').ariaLabel.includes('第 1 ')");
  await evalUi("document.querySelector('.ntr-outline .jump-tick-btn').click()");
  await check("outline-first-focus","document.activeElement?.matches('.ntr-user')&&document.activeElement.innerText.includes('记录01')");
  await save("outline-first");
  if(selected==="replay")return verifyReplay(id);
  await evalUi("document.querySelector('.ntr-back').click()");
  await check("outline-tail","document.querySelector('.ntr-flow').innerText.includes('记录54')&&"+
    "document.querySelector('.native-composer textarea').value==='历史窗口之外的草稿'");
  assert.equal(calls().length,1);
  assert.equal(result.calls,54);
  result.checks.push("outline-on-demand-no-extra-model");
}
async function withFixtureFindKeyboard(work){
  const wc=win?.webContents, url=origin+"/index.html";
  assert(["find","outline","replay"].includes(selected)&&wc&&!win.isDestroyed()&&wc.getURL()===url&&!wc.debugger.isAttached());
  const cd=wc.debugger;
  const valid=()=>!win.isDestroyed()&&win.webContents===wc&&wc.getURL()===url&&cd.isAttached();
  const command=async(method,params)=>{
    assert(valid(),"search QA target changed");
    let timer;
    try{
      return await Promise.race([cd.sendCommand(method,params),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error("fixture CDP search command timed out")),2500);
      })]);
    }finally{clearTimeout(timer);}
  };
  async function state(selector){
    return evalUi("(()=>{const area=document.querySelector('.native-chat .ntr-flow'),target="+
      (selector?"document.querySelector("+JSON.stringify(selector)+")":"null")+";return {"+
      "visible:document.visibilityState==='visible',focused:document.hasFocus(),"+
      "surface:!!area?.isConnected&&!area.closest('[hidden],[inert],[aria-hidden=true]'),"+
      "active:!!target&&document.activeElement===target&&!target.closest('[hidden],[inert],[aria-hidden=true]')};})()");
  }
  result.findFocus={emulation:false,states:{}};
  try{
    cd.attach("1.3");
    try{await command("Emulation.setFocusEmulationEnabled",{enabled:true});}
    catch{throw Error("HOLD: this hidden Electron target did not enable CDP focus emulation");}
    result.findFocus.emulation=true;
    let ready;
    for(let n=0;n<26;n++){
      ready=await state();
      if(ready.visible&&ready.focused&&ready.surface)break;
      await delay(60);
    }
    result.findFocus.states.afterEmulation=ready;
    if(!ready?.visible||!ready.focused||!ready.surface)
      throw Error("HOLD: hidden search document is not actually visible/focused and mounted");
    async function key(which){
      const opening=which==="open-find";
      assert(opening||which==="close-find");
      const selector=opening?".native-composer textarea":".ntr-search input";
      const focus=await state(selector);
      result.findFocus.states[which]=focus;
      if(!focus.visible||!focus.focused||!focus.surface||!focus.active)
        throw Error("HOLD: hidden search keyboard target lacks active focus ("+which+")");
      const event=opening?{key:"f",code:"KeyF",windowsVirtualKeyCode:70,nativeVirtualKeyCode:70,modifiers:2}:
        {key:"Escape",code:"Escape",windowsVirtualKeyCode:27,nativeVirtualKeyCode:27,modifiers:0};
      await command("Input.dispatchKeyEvent",{type:"rawKeyDown",...event});
      await command("Input.dispatchKeyEvent",{type:"keyUp",...event});
    }
    await work(key);
  }finally{
    if(valid())await command("Emulation.setFocusEmulationEnabled",{enabled:false}).catch(()=>{});
    if(cd.isAttached())cd.detach();
  }
}
async function verifyFind(id){
  await check("newest-visible","document.querySelector('.ntr-flow').innerText.includes('记录54')");
  await withFixtureFindKeyboard(key=>verifyFocusedFind(id,key));
}
async function verifyFocusedFind(id,key){
  await typeInto(".native-composer textarea","历史窗口之外的草稿");
  await key("open-find");
  await check("find-focused","document.activeElement===document.querySelector('.ntr-search input')");
  await typeInto(".ntr-search input","记录01");
  await check("first-hit","document.querySelector('[data-find-hit=true]')?.innerText.includes('记录01')");
  await check("first-focus","document.activeElement===document.querySelector('.ntr-search input')");
  await save("first-hit");
  await typeInto(".ntr-search input","记录54");
  await check("last-hit","document.querySelector('[data-find-hit=true]')?.innerText.includes('记录54')");
  await typeInto(".ntr-search input","记录02");
  await check("second-hit","document.querySelector('[data-find-hit=true]')?.innerText.includes('记录02')");
  await key("close-find");
  await check("focus-restored","!document.querySelector('.ntr-search')&&document.activeElement===document.querySelector('.native-composer textarea')");
  await check("latest-button","!!document.querySelector('.ntr-back')");
  await evalUi("document.querySelector('.ntr-back').click()");
  await check("live-tail-restored","document.querySelector('.ntr-flow').innerText.includes('记录54')&&"+
    "document.querySelector('.native-composer textarea').value==='历史窗口之外的草稿'");
  const count=result.responses.filter(v=>v[0]==="GET"&&v[1]==="/api/turns/sessions/"+id+"/messages/search"&&v[2]===200).length;
  assert.equal(count,3);
  assert.equal(result.calls,54);
  result.checks.push("search-3-queries-no-extra-model");
  if(selected==="outline"||selected==="replay")await verifyOutline(id);
}
async function verify(name,id,project){
  scenario=name;
  const before=result.calls;
  const turnPosts=()=>result.responses.filter(r=>r[0]==="POST"&&r[1]==="/api/turns");
  const beforePosts=turnPosts().length;
  const selector=".desk-task[data-session-id='"+id+"'] .desk-open";
  await check("session-"+name,"!!document.querySelector("+JSON.stringify(selector)+")");
  await evalUi("document.querySelector("+JSON.stringify(selector)+").click()");
  const current=".desk-task.is-current[data-session-id='"+id+"']";
  await check("active-"+name,"!!document.querySelector("+JSON.stringify(current)+")&&"+
    "!!document.querySelector('.native-chat .ntr-flow[aria-busy=false]')");
  if(name==="find")return verifyFind(id);
  const composer=".native-chat .native-composer";
  const prompt="本地合成提问 "+name;
  const send=composer+" button.cc-send.is-send:not(:disabled)";
  await typeInto(composer+" textarea",prompt);
  try{
    await check("ready-"+name,"(()=>{const b=[...document.querySelectorAll("+JSON.stringify(send)+")];"+
      "return b.length===1&&b[0].getClientRects().length>0&&b[0].closest('.native-composer').querySelector('textarea')?.value==="+
      JSON.stringify(prompt)+";})()");
  }catch(error){
    result.actionDiagnostics=await evalUi("(()=>{const c=document.querySelector("+JSON.stringify(composer)+"),"+
      "b=c?.querySelector('.cc-send');return {composer:!!c,draftAsExpected:c?.querySelector('textarea')?.value==="+JSON.stringify(prompt)+
      ",buttons:c?.querySelectorAll('.cc-send').length??0,mode:b?.querySelector('[data-mode]')?.getAttribute('data-mode')??null,"+
      "disabled:b?.disabled??null,visible:!!b?.getClientRects().length,pending:document.querySelectorAll('.native-chat .ntr-decision').length};})()");
    throw error;
  }
  assert.equal(await evalUi("(()=>{const b=document.querySelector("+JSON.stringify(send)+");"+
    "if(!b||!b.getClientRects().length)return false;b.click();return true;})()"),true);
  if(selected==="retry"){
    const retry=".ntr-error [aria-label=重试]:not(:disabled)";
    await check("error-with-identity","!!document.querySelector("+JSON.stringify(retry)+")");
    await typeInto(".native-composer textarea","保留失败后的新草稿");
    assert.equal(result.calls,1);
    const list=await api("GET","turns/sessions/"+id);
    assert.equal(list.length,1);
    assert.equal(list[0].status,"failed");
    await evalUi("(()=>{const b=document.querySelector("+JSON.stringify(retry)+");b.click();b.click()})()");
    await check("retry-reply","!document.querySelector('.nq,.cc-send.is-stop,.ntr-error-text')&&document.querySelector('.ntr-flow').innerText.includes('恢复成功')");
    await check("retry-draft-kept","document.querySelector('.native-composer textarea').value==='保留失败后的新草稿'");
    await delay(420);
    const now=await api("GET","turns/sessions/"+id);
    assert.deepEqual(now.map(t=>t.status),["completed","failed"]);
    assert.equal(now[1].id,list[0].id);
    const page=await api("GET","turns/sessions/"+id+"/messages/page");
    assert.deepEqual(page.items.filter(m=>m.sender_type==="user").map(m=>m.content.text),["本地合成提问 retry","本地合成提问 retry"]);
    assert.equal(result.responses.filter(r=>r[0]==="POST"&&r[1]==="/api/turns").length,2);
    assert.equal(result.calls,2);
    result.checks.push("retry-failed-first-recovered-once");
    return;
  }
  if(selected==="queue")return verifyQueue(name,id,before);
  await check("wait-"+name,"!!document.querySelector('.ntr-decision')");
  await save(name+"-pending");
  assert.equal(result.calls,before+1);
  const beforeConfirm=await api("GET","turns/sessions/"+id);
  assert.equal(beforeConfirm.length,1);
  if(name.startsWith("plan")){
    assert.equal(beforeConfirm[0].status,"awaiting_confirmation");
    await verifyPlanPreview(project,id,beforeConfirm[0]);
    await save(name+"-verified-preview");
    await choose(name==="plan"?"确认方案":"取消方案");
  }else{
    const pending=await api("GET","approvals/pending");
    assert.equal(pending.total,1);
    assert.equal(pending.items[0].session_id,id);
    assert.equal(pending.items[0].detail.kind,"question");
    if(name==="skip") await choose("跳过");
    else await verifyQuestionUi();
  }
  const marker=name==="plan"?"执行回执":name==="planCancel"?"方案已取消":"交互已结束";
  await check("completion-"+name,"!document.querySelector('.ntr-decision,.native-composer .cc-send.is-stop')&&"+
    "document.querySelector('.ntr-flow').innerText.includes("+JSON.stringify(marker)+")");
  await save(name+"-after");
  const turns=await api("GET","turns/sessions/"+id);
  assert.equal(turns.length,1);
  assert.equal(turns[0].id,beforeConfirm[0].id);
  assert.equal(turns[0].status,name==="planCancel"?"cancelled":"completed");
  assert.equal(result.calls,before+(name==="planCancel"?1:2));
  const page=await api("GET","turns/sessions/"+id+"/messages/page");
  assert.equal(page.items.filter(m=>m.content?.text?.includes(marker)).length,1);
  assert.equal((await api("GET","approvals/pending")).total,0);
  const sent=turnPosts().slice(beforePosts);
  assert.equal(sent.length,1,name+" renderer turn POST count");
  assert(sent[0][2]>=200&&sent[0][2]<300,name+" renderer turn POST receipt");
  result.checks.push(name+"-one-turn-no-pending");
}

function captureMcpUi(win,port,ids){
  const wc=win.webContents, cd=wc.debugger, sockets=new Map(), connected=new Set(), byId=new Map();
  for(const id of Object.values(ids))byId.set(id,{events:[],sent:[]});
  const approvals=/^ap_[0-9a-f]{32}$/;
  const tool="mcp_grayfixture_fixed_evidence";
  const requestedTurns=[];
  const listener=(_e,verb,d)=>{
    if(verb==="Network.requestWillBeSent"&&d.request?.method==="POST"){
      const u=new URL(d.request.url);
      if(u.protocol==="http:"&&u.hostname==="127.0.0.1"&&Number(u.port)===port&&u.pathname==="/api/turns"){
        let p;try{p=JSON.parse(d.request.postData);}catch{/* No post body is used as an approval receipt. */}
        const mode=p?.mode;
        if(requestedTurns.length<4)requestedTurns.push({
          session:byId.has(p?.session_id)?p.session_id:null,
          mode:["agent","chat","default","readonly","plan","workflow"].includes(mode)?mode:mode==null?"omitted":"other",
        });
      }
      return;
    }
    if(verb==="Network.webSocketCreated"){
      const u=new URL(d.url),match=/^\/ws\/sessions\/(\d+)$/.exec(u.pathname);
      const sid=match?Number(match[1]):0;
      if(u.protocol==="ws:"&&u.hostname==="127.0.0.1"&&Number(u.port)===port&&byId.has(sid))
        sockets.set(d.requestId,sid);
      return;
    }
    if(verb==="Network.webSocketHandshakeResponseReceived"){
      if(sockets.has(d.requestId)&&d.response?.status===101)connected.add(d.requestId);
      return;
    }
    if(verb==="Network.webSocketClosed"){sockets.delete(d.requestId);connected.delete(d.requestId);return;}
    if(verb!=="Network.webSocketFrameReceived"&&verb!=="Network.webSocketFrameSent")return;
    const sid=sockets.get(d.requestId), out=byId.get(sid),body=d.response?.payloadData;
    if(!out||d.response.opcode!==1||typeof body!=="string"||body.length>16_000)return;
    let e;try{e=JSON.parse(body);}catch{return;}
    const p=e?.payload;
    if(!p||e.replay||p.replay)return;
    if(verb==="Network.webSocketFrameSent"){
      if(e.event==="approval.response"&&approvals.test(p.approval_id))
        out.sent.push({id:p.approval_id,approved:p.approved,remember:p.remember,scope:p.remember_scope});
      return;
    }
    let payload;
    if(e.event==="ack"&&approvals.test(p.ref))payload={ref:p.ref,resolved:p.resolved};
    else if(p.session_id===sid){
      if((e.event==="tool.call"||e.event==="tool.result")&&p.tool===tool)
        payload={session_id:sid,turn_id:p.turn_id,tool,call_key:p.call_key,ok:p.ok,output_preview:p.output_preview};
      else if(e.event==="approval.request"&&approvals.test(p.approval_id)&&p.detail?.tool===tool)
        payload={session_id:sid,approval_id:p.approval_id,detail:{kind:p.detail.kind,tool,session_id:p.detail.session_id}};
      else if(e.event==="approval.response"&&approvals.test(p.approval_id))
        payload={session_id:sid,approval_id:p.approval_id,approved:p.approved};
    }
    if(payload)out.events.push({event:e.event,seq:e.seq,payload});
  };
  return {
    data:id=>byId.get(id),
    requestedTurns,
    ready:id=>[...connected].some(key=>sockets.get(key)===id),
    owns:target=>wc===target&&cd.isAttached(),
    async attach(){
      assert(!cd.isAttached());
      cd.attach("1.3");
      cd.on("message",listener);
      await cd.sendCommand("Network.enable");
    },
    done(){
      cd.removeListener("message",listener);
      if(cd.isAttached())cd.detach();
    },
  };
}

async function verifyMcp(mode,id){
  const tool="mcp_grayfixture_fixed_evidence", marker="CHATCODER_GRAY_FIXTURE_V1:MCP_FIXED_EVIDENCE";
  const expectedDenial="用户拒绝了此次工具调用";
  const beforeCalls=result.calls, approved=mode==="allow";
  scenario="mcp-"+mode;
  const provider=mcpModel=mcpQa.modelCase(mode);
  const ui=trace.data(id);
  const row=".desk-task[data-session-id='"+id+"']";
  await check(scenario+"-listed","!!document.querySelector("+JSON.stringify(row+" .desk-open")+")");
  await evalUi("document.querySelector("+JSON.stringify(row+" .desk-open")+").click()");
  await check(scenario+"-opened","!!document.querySelector("+JSON.stringify(row+".is-current")+")&&"+
    "!!document.querySelector('.native-chat .ntr-flow[aria-busy=false]')");
  await mcpStage(scenario+"-target-ws-101-before-input",async signal=>{
    while(!trace.ready(id)&&!signal.aborted)await delay(50);
    assert(trace.ready(id),"exact fixture session WS is not connected");
  });
  const composer=".native-chat .native-composer";
  await typeInto(composer+" textarea",provider.prompt);
  const send="document.querySelector("+JSON.stringify(composer+" .cc-send.is-send:not(:disabled)")+")";
  await check(scenario+"-ready-send","!!"+send+"&&"+send+".getClientRects().length>0&&document.querySelector("+
    JSON.stringify(composer+" textarea")+")?.value==="+JSON.stringify(provider.prompt));
  assert(trace.ready(id),"fixture session WS closed before submit");
  await trustedFixtureClick(send,true);
  const card=".native-chat .writing-surface .ntr-decision:not([data-question-pending])";
  const choice=label=>"(()=>{const cards=[...document.querySelectorAll("+JSON.stringify(card)+")];"+
    "if(cards.length!==1||cards[0].querySelector('.ntr-decision-tool-name')?.textContent.trim()!=="+JSON.stringify(tool)+")return null;"+
    "const bs=[...cards[0].querySelectorAll('footer button:not(:disabled)')].filter(b=>b.textContent.trim()==="+
    JSON.stringify(label)+"&&b.getClientRects().length>0);return bs.length===1?bs[0]:null;})()";
  const control=choice(approved?"仅允许这一次":"拒绝");
  await check(scenario+"-real-choice","!!"+control);
  const [turns,pending]=await Promise.all([api("GET","turns/sessions/"+id),api("GET","approvals/pending")]);
  assert.equal(turns.length,1);
  assert(turns[0].session_id===id&&Number.isSafeInteger(turns[0].id)&&turns[0].id>0);
  assert.equal(pending.total,1);
  const claim=pending.items[0],turn=turns[0].id;
  assert(claim.session_id===id&&claim.kind==="tool_call"&&claim.tool===tool&&/^ap_[0-9a-f]{32}$/.test(claim.approval_id));
  assert.equal(result.calls,beforeCalls+1);
  const before=mcpFixture.counts();
  assert(before.lists>0&&before.calls===0&&before.errors===0,"MCP fixture used before approval");
  assert.equal(ui.sent.length,0);
  await trustedFixtureClick(control,true);
  const area=".native-chat .ntr-turn[data-turn-id='"+turn+"']";
  await check(scenario+"-decision-removed","!document.querySelector("+JSON.stringify(card)+")&&"+
    "!!document.querySelector("+JSON.stringify(area)+")&&!document.querySelector("+JSON.stringify(composer+" .cc-send.is-stop")+")");
  let completed;
  for(let i=0;i<50;i++){
    completed=await api("GET","turns/sessions/"+id);
    if(completed.length===1&&completed[0].id===turn&&completed[0].status==="completed")break;
    await delay(70);
  }
  assert.equal(completed.length,1);
  assert.deepEqual([completed[0].session_id,completed[0].id,completed[0].status],[id,turn,"completed"]);
  assert.equal(result.calls,beforeCalls+2);
  assert.deepEqual(ui.sent,[{id:claim.approval_id,approved,remember:false,scope:"session"}]);
  assert.equal((await api("GET","approvals/pending")).total,0);
  const page=await api("GET","turns/sessions/"+id+"/messages/page");
  const replies=page.items.filter(m=>m.session_id===id&&m.turn_id===turn&&m.thread_id===null&&m.msg_type==="tool_result"&&m.content?.tool===tool);
  assert.equal(replies.length,1);
  const replyId=replies[0].id;
  assert(Number.isSafeInteger(replyId)&&replyId>0);
  const display=approved?area+" pre[data-message-id='"+replyId+"']":area+" .tc-error-output";
  const rendered="(()=>{const a=[...document.querySelectorAll("+JSON.stringify(display)+")].filter(e=>"+
    "e.getClientRects().length>0&&!e.closest('[inert]')&&e.textContent.trim()==="+JSON.stringify(approved?marker:expectedDenial)+
    ");return a.length===1?a[0]:null;})()";
  // A single tool in this exact synthetic turn may be folded by the generic action/section controls.
  const turnsOpen=area+" :is([data-process-renderer=vue],.ntr-step [data-renderer=vue-action])[aria-expanded=false]";
  for(let n=0;n<5&&!(await evalUi("!!"+rendered));n++){
    const expand="Array.from(document.querySelectorAll("+JSON.stringify(turnsOpen)+")).find(e=>e.getClientRects().length&&!e.closest('[inert]'))";
    if(await evalUi("!!"+expand))await trustedFixtureClick(expand,true);
    await delay(160);
  }
  await check(scenario+"-visible-result-in-same-turn","!!"+rendered+"&&!!document.querySelector("+JSON.stringify(row+".is-current")+")");
  const observed=await evalUi("(()=>{const e="+rendered+";return {sameTurn:e?.closest('.ntr-turn')?.dataset.turnId==="+JSON.stringify(String(turn))+
    ",resultMessageId:e?.dataset.messageId?Number(e.dataset.messageId):null,deniedIndicator:e?.classList.contains('tc-error-output')===true};})()");
  const counters={before,after:mcpFixture.counts()};
  const proof=mcpQa.prove({mode,session:id,turn,events:ui.events,messages:page.items,counters,
    observedUi:{...observed,explicitOnce:approved&&ui.sent[0]?.remember===false},provider});
  result.mcpEvidence.push(proof);
  mcpModel=null;
}

async function run(){
  await electron.session.defaultSession.setProxy({mode:"direct"});
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const base="http://127.0.0.1:"+server.address().port+"/v1";
  const managed=selected==="managed"?require("./native-managed.cjs"):null;
  const workspace=ensure(path.join(home,managed?"managed-symbol-source":streamQa?"stream-fixture":workflowQa?"workflow-panel-fixture":modifyQa?"modify-fixture":"sample"));
  if(streamQa)streamFixture=streamQa.prepare(workspace,home);
  if(workflowQa)workflowFixture=workflowQa.fixture(workspace);
  if(modifyQa)modifyFixture=modifyQa.prepare(workspace,home);
  if(managed)managed.syntheticFiles(workspace);
  runtime=offlineRuntime({exe,expected:revision,home:path.join(home,"runtime"),
    offlineModel:managed||modelQa?undefined:base+"/chat/completions",fixtureAgent:!!(mcpQa||streamQa||workflowQa||modifyQa)});
  const note=await runtime.start();
  assert.equal(note.engine,"rust");
  assert.equal(note.mode,"--init-empty");
  result.checks.push("new-isolated-rust-profile");
  const project=await mcpStage("project-create",signal=>api("POST","projects",{name:"本地合成工作区",path:workspace},undefined,signal));
  const model=managed||modelQa?null:await mcpStage("model-create",signal=>api("POST","models",{name:"offline-mock",base_url:base,context_window:16000},undefined,signal));
  assert(project.id>0&&(managed?note.capabilities.protocols.length===0:modelQa||model.id>0));
  const modelOwner=modelQa?await modelQa.seed(api,base):null;
  if(mcpQa){
    const baseline=await mcpStage("catalog-baseline",signal=>api("GET","mcp-servers",undefined,undefined,signal));
    assert(Array.isArray(baseline)&&baseline.every(r=>r.is_active===false),"fixture profile has existing active MCP configuration");
    mcpFixture=await mcpStage("fixture-listen",()=>require("../native-gray-fixture.cjs").startMcpFixture());
    const config=mcpQa.config(mcpFixture.base+"/mcp");
    const created=await mcpStage("catalog-create",signal=>api("POST","mcp-servers",config,undefined,signal));
    const active=(await mcpStage("catalog-readback",signal=>api("GET","mcp-servers",undefined,undefined,signal))).filter(r=>r.is_active!==false);
    assert(active.length===1&&active[0].id===created.id&&Number.isSafeInteger(created.id)&&created.id>0&&
      created.is_active===true&&created.source==="manual"&&created.name===config.name&&
      created.transport==="http"&&created.url===config.url&&!created.command);
    result.mcpEvidence=[];

    result.mcpSetup={activeConnectorCount:active.length,exactFixtureReadback:true};
  }
  const cases=modelQa?[]:modifyQa?["modify"]:workflowQa?["workflow"]:streamQa?["stream"]:mcpQa?["deny","allow"]:managed?["managed","other"]:selected==="retry"?["retry"]:selected==="ownership"?["queue","empty"]:(selected==="find"||selected==="outline"||selected==="replay")?["find"]:selected==="queue"?["queue","cancelQueue","inject"]:selected==="all"?["plan","planCancel","question","skip"]:selected==="plan"?["plan","planCancel"]:["question","skip"];
  const ids={};
  for(const name of cases){
    const row=await mcpStage("session-"+name+"-create",signal=>api("POST","sessions",{
      title:"本地合成 "+name,project_id:project.id,model_id:model?.id,
      permission_mode:workflowQa?"workflow":name.startsWith("plan")?"plan":"agent",...((mcpQa||streamQa||workflowQa||modifyQa)?{approval_mode:"ask"}:{})},undefined,signal));
    ids[name]=row.id;
    if(name==="find")await seedHistory(row.id);
  }
  let streamReloadEpoch=0;
  const streamReloadPending=new Map(),streamReloadSeen=[];
  function streamDocumentRequest(stage,d){
    if(!streamQa||streamReloadEpoch!==1||!win||win.isDestroyed()||d.method!=="GET"||
      (d.webContents!==win.webContents&&d.webContentsId!==win.webContents.id))return;
    const u=new URL(d.url);
    if(u.hostname!=="127.0.0.1"||u.port!==String(runtime.getPort())||u.username||u.password)return;
    const history=u.protocol==="http:"&&u.pathname==="/api/turns/sessions/"+ids.stream+"/messages/page"&&
      !["before_id","around_id","thread_id","turn_id"].some(k=>u.searchParams.has(k));
    const sessionSocket=u.protocol==="ws:"&&u.pathname==="/ws/sessions/"+ids.stream&&!u.search;
    if(!history&&!sessionSocket)return;
    const detail={kind:history?"history":"session-websocket",path:u.pathname,query:u.search,status:history?200:101};
    if(stage==="allowed"&&streamReloadPending.size<32)streamReloadPending.set(d.id,detail);
    if(stage==="completed"){
      const prior=streamReloadPending.get(d.id);
      if(prior?.kind===detail.kind&&prior.path===detail.path&&prior.query===detail.query&&d.statusCode===detail.status){
        streamReloadPending.delete(d.id);streamReloadSeen.push(detail);
      }
    }
  }
  if(mcpQa)result.mcpStage="mount-native";
  const ports=mountNative({electron,runtime,frontend:dist,fixtureLocalOnly:true,observe:(state,d)=>{
    const u=new URL(d.url);
    result[state].push([d.method,u.pathname,d.resourceType,!!d.webContents,d.frame?.parent?"child":"main"]);
    if(state==="allowed")streamDocumentRequest(state,d);
  }});
  ipcMain.on("window:chrome-sync-get",e=>{e.returnValue={maximized:win?.isMaximized()??false,nativeCorners:false};});
  ipcMain.handle("backend:getNativeCapabilities",e=>{
    assert(ports.allowedSender(e)&&e.sender===win.webContents);
    return note.capabilities;
  });
  ipcMain.handle("backend:getPort",e=>{
    assert(ports.allowedSender(e));return runtime.getPort();
  });
  if(mcpQa)result.mcpStage="create-window";
  if(streamQa)result.streamStartup={stage:"create-native-hidden-window",offscreenEligible:false};
  win=new BrowserWindow({width:1360,height:822,show:false,webPreferences:{
    preload:path.join(projectRoot,"electron/preload.cjs"),sandbox:true,contextIsolation:true,nodeIntegration:false,
    backgroundThrottling:false,webviewTag:false,additionalArguments:["--chatcoder-isolated-profile"],
  }});
  if(streamQa){
    result.streamStartup.stage="register-native-window";
    result.streamStartup.windowType=win.webContents.getType();
    assert(!win.isVisible()&&!win.webContents.isOffscreen()&&result.streamStartup.windowType==="window");
  }
  ports.trust(win);
  if(managed){trace=managed.recorder(win);await trace.attach();}

  win.webContents.session.webRequest.onCompleted(d=>{
    streamDocumentRequest("completed",d);
    const u=new URL(d.url);
    const selected=/^\/api\/turns\/sessions\/(\d+)$/.exec(u.pathname);
    if(selected&&d.method==="GET"&&d.statusCode===200&&u.searchParams.has("turn_ids"))
      lookups.push({id:Number(selected[1]),ids:u.searchParams.get("turn_ids").split(",").map(Number)});
    if(u.protocol==="http:"&&u.hostname==="127.0.0.1"&&u.port===String(runtime.getPort())&&
      (d.webContents===win.webContents||d.webContentsId===win.webContents.id)&&d.method==="GET"&&d.statusCode===200&&
      /^\/api\/preview\/(resource|content)$/.test(u.pathname)&&u.searchParams.get("source")==="project"&&
      /^ai\/chatcoder-plan-\d+-\d+\.md$/.test(u.searchParams.get("path")||""))
      planPreviewReads.push({resource:u.pathname.split("/").at(-1),project:Number(u.searchParams.get("project_id")),
        session:Number(u.searchParams.get("session_id")),file:u.searchParams.get("path")});
    if(/^https?:|^wss?:/.test(u.protocol))result.responses.push([d.method,u.pathname,d.statusCode]);
  });
  win.webContents.on("console-message",(_e,level,message,_line,sourceId)=>{
    if(level===3||level==="error"||_e.level==="error"){
      const note=String(message??_e.message??"renderer error");
      if(modelQa&&trace?.expectConsole?.(_e,note,sourceId))return;
      result.errors.push({step:result.checks.at(-1),case:scenario,message:note.slice(0,160)});
    }
  });
  if(streamQa)result.streamStartup.stage="load-native-vue";
  await mcpStage("load-vue",()=>win.loadURL(origin+"/index.html"),12_000);
  await check("vue-home","!!document.querySelector('[data-native-shell=vue][data-route=home] .native-composer textarea')");
  await check("rust-project-list","document.body.innerText.includes('本地合成工作区')");
  if(modelQa){
    scenario="models";
    assert(result.calls===0&&result.modelPanel.providerCalls===0&&modelOwner&&Object.keys(ids).length===0);
    trace=modelQa.recorder({win,origin,port:runtime.getPort(),owner:modelOwner,api,result});
    try{
      await trace.attach();
      await modelQa.verify({win,evalUi,check,api,owner:modelOwner,trace,result});
      assert(result.calls===0&&result.modelPanel.providerCalls===0&&!result.responses.some(r=>r[0]==="POST"&&r[1]==="/api/turns"));
      assert(!result.allowed.some(v=>/^\/ws\/sessions\/\d+$/.test(v[1])));
      result.checks.push("model-panel-zero-provider-and-turn-requests");
    }finally{trace.report();}
    return;
  }
  if(streamQa){
    result.streamStartup.stage="verify-native-vue-baseline";
    const connectors=await api("GET","mcp-servers");
    assert(Array.isArray(connectors)&&connectors.every(r=>r.is_active===false),"stream fixture may not load a connector");
    const originalRules=await api("GET","exec-policy");
    assert(Array.isArray(originalRules)&&originalRules.length===0,"stream fixture requires no standing approval");
    assert.equal(await evalUi("document.querySelectorAll('.desk-task.is-current').length"),0);
    assert(!result.allowed.some(row=>/^\/ws\/sessions\/\d+$/.test(row[1])));
    assert.equal(result.calls,0);
    result.streamStartup.stage="attach-home-cdp";
    trace=streamQa.record(win,runtime.getPort(),ids.stream);
    await Promise.race([trace.attach(),delay(6000).then(()=>{throw Error("stream CDP attach timed out after home");})]);
    result.streamStartup.stage="native-vue-probe-ready";
    scenario="stream";
    async function reloadStreamWindow(){
      const wc=win.webContents;
      assert(!win.isDestroyed()&&!win.isVisible()&&trace.owns(wc)&&wc.getType()==="window"&&!wc.isOffscreen()&&wc.getURL()===origin+"/index.html");
      await evalUi("globalThis.__dec22FixtureBeforeReload=true");
      assert.equal(streamReloadEpoch,0);
      trace.beginReload();streamReloadEpoch=1;
      await Promise.race([win.loadURL(origin+"/index.html"),delay(9_000).then(()=>{throw Error("hidden stream fixture reload timed out");})]);
      assert(!win.isDestroyed()&&!win.isVisible()&&win.webContents===wc&&wc.getType()==="window"&&!wc.isOffscreen()&&wc.getURL()===origin+"/index.html");
      assert(await evalUi("typeof globalThis.__dec22FixtureBeforeReload==='undefined'"),"stream reload did not replace the document");
      try{
        await Promise.race([trace.rearm(),delay(2400).then(()=>{throw Error("CDP rearm timed out");})]);
        return {renewedDocument:true,cdpRearmed:true};
      }catch{return {renewedDocument:true,cdpRearmed:false};}
    }
    await streamQa.verify({fixture:streamFixture,trace,id:ids.stream,pid:project.id,api,check,evalUi,typeInto,
      click:expression=>trustedFixtureClick(expression,true),archiveClick:(expression,turnId,label)=>trustedFixtureClick(expression,true,{turnId,label}),
      result,reload:reloadStreamWindow,reloadNetwork:()=>streamReloadSeen.slice()});
    assert.deepEqual(await api("GET","exec-policy"),originalRules);
    assert.equal(result.calls,4,"stream fixture provider rounds");
    assert.equal(result.responses.filter(r=>r[0]==="POST"&&r[1]==="/api/turns"&&r[2]===200).length,1);
    result.checks.push("stream-one-turn-no-standing-approval");
  }
  else if(modifyQa){
    scenario="modify";
    const rules=await api("GET","exec-policy");
    const connectors=await api("GET","mcp-servers");
    assert(Array.isArray(rules)&&rules.length===0&&Array.isArray(connectors)&&connectors.every(r=>r.is_active===false));
    assert(result.calls===0&&!result.allowed.some(r=>/^\/ws\/sessions\/\d+$/.test(r[1])));
    trace=modifyQa.record(win,runtime.getPort(),ids.modify);
    await Promise.race([trace.attach(),delay(5000).then(()=>{throw Error("modify CDP attach failed after home");})]);
    await modifyQa.verify({fixture:modifyFixture,trace,sid:ids.modify,pid:project.id,api,check,evalUi,typeInto,
      click:expression=>trustedFixtureClick(expression,true),result});
    assert.equal(result.calls,2);
    assert.equal(result.responses.filter(r=>r[0]==="POST"&&r[1]==="/api/turns"&&r[2]===200).length,1);
  }
  else if(workflowQa){
    scenario="workflow-panel";
    const before=await api("GET","exec-policy");
    assert(Array.isArray(before)&&before.length===0&&result.calls===0&&!result.allowed.some(r=>/^\/ws\/sessions\/\d+$/.test(r[1])));
    trace=workflowQa.recorder(win,origin,runtime.getPort(),ids.workflow);
    await Promise.race([trace.attach(),delay(5000).then(()=>{throw Error("workflow CDP attach failed after home");})]);
    await workflowQa.verify({api,win,evalUi,check,click:expression=>trustedFixtureClick(expression,true),typeInto,trace,
      proof:workflowFixture,sid:ids.workflow,pid:project.id,result});
    assert.deepEqual(await api("GET","exec-policy"),before);
    assert.equal(result.calls,2);
  }
  else if(managed)await managed.verify({evalUi,check,typeInto,api,trace,ids,result});
  else if(mcpQa){
    result.mcpStage="validate-inert-home-before-capture";
    assert.equal(win.webContents.getURL(),origin+"/index.html");
    assert.equal(await evalUi("document.querySelectorAll('.desk-task.is-current').length"),0);
    const beforeCapture=result.allowed.filter(row=>/^\/ws\/sessions\/\d+$/.test(row[1]));
    assert.equal(beforeCapture.length,0,"home connected a session before fixture capture");
    assert.equal(result.responses.filter(row=>row[0]==="POST"&&row[1]==="/api/turns").length,0);
    assert.equal(result.calls,0);
    result.checks.push("mcp-home-no-session-ws-before-capture");
    trace=captureMcpUi(win,runtime.getPort(),ids);
    result.mcpUiRequests=trace.requestedTurns;
    await mcpStage("enable-cdp-after-home-before-selection",()=>trace.attach());
    const originalRules=await mcpStage("policy-baseline",signal=>api("GET","exec-policy",undefined,undefined,signal));
    assert(Array.isArray(originalRules)&&originalRules.length===0,"MCP test requires no saved approval rules");
    assert(ids.deny!==ids.allow);
    for(const mode of cases){
      result.mcpStage=mode+"-real-ui";
      await verifyMcp(mode,ids[mode]);
    }
    assert.deepEqual(await mcpStage("policy-readback",signal=>api("GET","exec-policy",undefined,undefined,signal)),originalRules);
    assert.deepEqual(result.mcpEvidence.map(x=>x.toolsCallCount),[0,1]);
    assert.equal(result.calls,4);
    assert.equal(result.responses.filter(r=>r[0]==="POST"&&r[1]==="/api/turns"&&r[2]>=200&&r[2]<300).length,2);
    result.checks.push("mcp-deny-then-allow-once-no-saved-approval");
    result.mcpStage="verified";
  }
  else if(selected==="ownership")await verifyOwnership(ids.queue,ids.empty);
  else for(const name of cases)await verify(name,ids[name],project.id);
  assert(result.allowed.some(v=>v[1].startsWith("/ws/sessions/")));
  await delay(200);
}
setTimeout(()=>void end(Error("联调超时")),65000);
app.whenReady().then(run).then(()=>end(),e=>end(e));
