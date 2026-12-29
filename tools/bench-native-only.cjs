"use strict";
// 只执行给定哈希的本机 Rust 候选。Node 是外部黑盒驱动和临时 SSE 替身，不进入候选。
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const {spawn, spawnSync} = require("node:child_process");
const {once} = require("node:events");
const {randomBytes,createHash} = require("node:crypto");
const assert = require("node:assert/strict");
const {setTimeout:delay} = require("node:timers/promises");
const {performance} = require("node:perf_hooks");

const [, , input, expected] = process.argv;
assert.equal(process.platform, "win32");
const workflowGoal=process.argv[4]==="--workflow-goal"?require("./backend-qa/native-workflow-goal.cjs")():null;
if(workflowGoal)assert.equal(process.argv.length,5,"no fixture path or override options");
const flows=process.argv[4]==="--flows"?require("./backend-qa/native-text-paths.cjs")():
  process.argv[4]==="--refs"?require("./backend-qa/native-selected-refs.cjs")():null;
const exe = fs.realpathSync(input);
assert.equal(path.basename(exe), "chatcoder-server-rs.exe");
const sha = data => createHash("sha256").update(data).digest("hex");
assert.equal(sha(fs.readFileSync(exe)), expected.toLowerCase());
const inputTmp=path.resolve(os.tmpdir());
const tmp = fs.realpathSync(inputTmp);
if(workflowGoal){
  assert.equal(tmp.toLowerCase(),inputTmp.toLowerCase(),"fixture TEMP cannot be indirect");
  assert.equal(path.basename(tmp).toLowerCase(),"chatcoder-dec22-isolated","requires dedicated protected fixture TEMP");
  const checkout=fs.realpathSync(path.join(__dirname,"..")).toLowerCase()+path.sep;
  assert(!tmp.toLowerCase().startsWith(checkout),"fixture TEMP cannot be the checkout or a child");
  assert(!exe.toLowerCase().startsWith(tmp.toLowerCase()+path.sep),"candidate cannot be inside fixture TEMP");
}
const root = fs.mkdtempSync(path.join(tmp,"chatcoder-native-check-"));
assert.equal(path.dirname(fs.realpathSync(root)),tmp);
function folder(name) {
  const p = path.join(root,name);
  fs.mkdirSync(p);
  return p;
}
const profile = folder("profile");
const project = folder("合成项目");
const db = path.join(profile,"chatcoder.sqlite3");
const origin = "chatcoder-ui://workspace";
const windows = process.env.SystemRoot;
const fresh = () => randomBytes(32).toString("hex");
const env = {
  SystemRoot:windows,WINDIR:windows,PATH:folder("empty-path"),TEMP:root,TMP:root,
  HOME:folder("home"),USERPROFILE:folder("user"),APPDATA:folder("roaming"),LOCALAPPDATA:folder("local"),
  UPLOADS_DIR:folder("uploads"),CHATCODER_MICROAPP_ROOT:folder("apps"),
  CHATCODER_MICROAPP_EXT_ROOT:folder("extensions"),
  CHATCODER_SQLITE:db,CHATCODER_USER_CONFIG:path.join(profile,"settings.json"),
  CHATCODER_DESKTOP_ORIGIN:origin,CHATCODER_DESKTOP_PROFILE:profile,
  CHATCODER_BUILD_REVISION:expected.toLowerCase(), SERVER_PORT:"0",
};
assert.equal(fs.readdirSync(env.PATH).length,0);
if(process.argv[4]==="--flows"||workflowGoal)env.CHATCODER_LOCAL_WORKFLOWS="1";
if(workflowGoal){env.CHATCODER_AGENT_TOOLS="1";env.CHATCODER_COMMAND_HOOK_TURN="0";}
const out = {sha256:env.CHATCODER_BUILD_REVISION,method:"empty PATH; no Python env or worker",checks:{}};
const checks = out.checks;
let port, token, child, closed, requests=0, modelCalls=0;
function refuse(mode, patch, message) {
  const run = spawnSync(exe,[mode],{cwd:root,env:{...env,CHATCODER_DESKTOP_TOKEN:fresh(),...patch},
    windowsHide:true,timeout:6000,encoding:"utf8",input:""});
  assert(!run.error && run.status!==0 && run.stderr.includes(message), "unexpected rejection mode: "+message);
}
async function launch(mode) {
  const started=performance.now();
  token = fresh();
  child=spawn(exe,[mode],{cwd:root,windowsHide:true,stdio:["ignore","pipe","pipe"],
    env:{...env,CHATCODER_DESKTOP_TOKEN:token}});
  closed = once(child,"exit");
  let stdout="",stderr="";
  child.stderr.on("data", b=>{stderr+=b.toString()});
  const connected = await new Promise((resolve,reject)=>{
    const deadline=setTimeout(()=>reject(Error("readiness timeout")),15000);
    child.once("error",e=>{clearTimeout(deadline);reject(e)});
    child.once("exit",()=>{clearTimeout(deadline);reject(Error("startup rejected "+mode+
      (stderr.includes(token)?" [redacted]":" "+stderr.replaceAll(root,"<qa>").slice(0,160))))});
    child.stdout.on("data", b=>{
      stdout+=b.toString();
      if (stdout.includes("\n")) {clearTimeout(deadline);resolve(stdout.split("\n")[0]);}
    });
  });
  assert(!connected.includes(token));
  const ready=JSON.parse(connected);
  assert(ready.pid===child.pid && ready.event==="ready" && ready.engine==="rust" && ready.writable);
  port=ready.port;
  const {json:health}=await request("GET","/api/health");
  assert.equal(health.pid,child.pid);
  assert.equal(health.version,"0.4.0");
  assert.equal(health.engine,"rust");
  assert.equal(health.status,"ok");
  assert.equal(health.service,"chatcoder");
  assert.equal(health.build_revision,out.sha256);
  assert.equal(health.database.path,db);
  assert.equal(health.index_worker_mode,"native-process");
  return Math.round(performance.now()-started);
}
async function stop() {
  if(child && child.exitCode===null && child.signalCode===null) {
    child.kill();
    await closed;
  }
}
const auth = ()=>({Origin:origin,"x-chatcoder-desktop":token});
function request(method,route,body=null,status=200,headers=auth()) {
  requests++;
  return new Promise((resolve,reject)=>{
    const data=body===null ? null : Buffer.from(JSON.stringify(body));
    const req=http.request({host:"127.0.0.1",port,path:route,method,agent:false,
      headers:{...headers,...(data?{"content-type":"application/json","content-length":data.length}:{})}},
    res=>{
      const parts=[];
      res.on("data",v=>parts.push(v)).on("end",()=>{
        try {
          const raw=Buffer.concat(parts).toString();
          assert(!raw.includes(token),"private token reached wire body");
          assert.equal(res.statusCode,status,method+" "+route+" returned "+res.statusCode);
          resolve({json:raw?JSON.parse(raw):null,headers:res.headers});
        }catch(e){reject(e)}
      });
    });
    req.setTimeout(9000,()=>req.destroy(Error("HTTP timeout")));
    req.on("error",reject);
    req.end(data);
  });
}
const api=async(method,route,body)=> (await request(method,"/api/"+route,body)).json;
function ws(route,allowed) {
  const nonce=randomBytes(16).toString("base64");
  return new Promise((resolve,reject)=>{
    const req=http.request({host:"127.0.0.1",port,path:route,agent:false,headers:{
      ...(allowed?auth():{Origin:origin}),Upgrade:"websocket",Connection:"Upgrade",
      "Sec-WebSocket-Version":"13","Sec-WebSocket-Key":nonce,
    }});
    req.on("upgrade",(res,socket)=>{
      socket.destroy();
      if(!allowed || res.statusCode!==101 || res.headers["sec-websocket-accept"]!==createHash("sha1")
        .update(nonce+"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64")) return reject(Error("bad websocket"));
      resolve();
    });
    req.on("response",res=>{
      res.resume();
      if(allowed || res.statusCode!==403) return reject(Error("WS did not follow host policy"));
      resolve();
    });
    req.on("error",reject).setTimeout(5000,()=>req.destroy(Error("WS timeout"))).end();
  });
}
async function denyAndAllow() {
  const route="/api/projects";
  for(const headers of [{},{Origin:origin},{...auth(),Origin:"https://invalid.example"},
    {...auth(),Host:"localhost:"+port},{"x-chatcoder-desktop":fresh()}]) {
    await request("GET",route,null,403,headers);
  }
  await request("POST",route,{path:project,name:"不应落库"},403,{Origin:origin});
  const preflight={Origin:origin,"access-control-request-method":"POST",
    "access-control-request-headers":"content-type,x-chatcoder-desktop"};
  const {headers}=await request("OPTIONS",route,null,200,preflight);
  assert.equal(headers["access-control-allow-origin"],origin);
  assert(headers["access-control-allow-headers"].includes("x-chatcoder-desktop"));
  await request("OPTIONS",route,null,403,{...preflight,Origin:"null"});
  await ws("/ws/global",false);
  assert.deepEqual(await api("GET","projects"),[]);
  checks.rejected=8;
  checks.trustedPreflight=true;
}
const protocols=process.argv[4]==="--protocols"?require("./backend-qa/native-protocols.cjs")():null;
const model=http.createServer(async(req,res)=>{
  if(protocols)return protocols.serve(req,res);
  try {
    assert.equal(req.url,"/v1/chat/completions");
    assert.equal(req.method,"POST");
    assert(!req.headers.authorization && !req.headers["x-chatcoder-desktop"]);
    const parts=[];
    for await (const b of req) parts.push(b);
    const q=JSON.parse(Buffer.concat(parts));
    if(workflowGoal)return workflowGoal.checkPayload(q,res);
    if(flows && await flows.checkPayload(q,res))return;
    assert(q.stream && q.messages.some(m=>JSON.stringify(m).includes("本地合成提问")));
    modelCalls++;
    res.writeHead(200,{"content-type":"text/event-stream"});
    for(const delta of [{reasoning_content:"隐藏推理"},{content:"林"},{content:"海🧩"}]) {
      const line=Buffer.from("data: "+JSON.stringify({choices:[{delta}]})+"\r\n\r\n");
      const idx=line.indexOf("林")+1;
      if(idx>0){res.write(line.subarray(0,idx));await delay(4);}
      res.write(line.subarray(idx));
    }
    res.end('data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\ndata: [DONE]\n\n');
  } catch {res.writeHead(500);res.end();}
});
async function eventually(probe) {
  for(let i=0;i<85;i++) { const x=await probe(); if(x)return x; await delay(150); }
  throw Error("state timeout");
}
async function main() {
  model.listen(0,"127.0.0.1");
  await once(model,"listening");
  const base="http://127.0.0.1:"+model.address().port+"/v1";
  env.CHATCODER_LOCAL_CHAT_URL=base+"/chat/completions";
  if(protocols)protocols.configure(env,"http://127.0.0.1:"+model.address().port);
  const raw=spawnSync(exe,["--routes"],{cwd:root,windowsHide:true,env,timeout:8000});
  assert.equal(raw.status,0);
  const routes=JSON.parse(raw.stdout);
  out.registry={http:routes.routes.filter(x=>x.method!=="WS").length,
    ws:routes.routes.filter(x=>x.method==="WS").length,extra:routes.extensions.length};
  refuse("--init-empty",{CHATCODER_DESKTOP_TOKEN:"bad"},"授权格式");
  refuse("--init-empty",{CHATCODER_DESKTOP_PROFILE:project},"路径或启动");
  assert.equal(fs.readdirSync(profile).length,0);
  out.coldReadyMs=await launch("--init-empty");
  refuse("--writable",{},"其他桌面实例");
  checks.duplicateRefused=true;
  await denyAndAllow();
  if (protocols || process.argv[4]==="--capabilities") {
    const verify=protocols?protocols.run:require("./backend-qa/native-capabilities.cjs");
    await verify({port,
      request,api,auth,env,checks,stop,launch,project,modelCalls:()=>modelCalls,base
    });
    await stop();
    out.httpRequests=requests;
    assert.equal(sha(fs.readFileSync(exe)),out.sha256);
    console.log(JSON.stringify(out));
    return;
  }
  if(workflowGoal){
    const m=await api("POST","models",{name:"offline-mock",base_url:base,context_window:32768});
    const p=await api("POST","projects",{name:"isolated fixture",path:project});
    assert(p.id>0&&m.id>0);
    const verifyReopened=await workflowGoal.run({port,api,request,auth,folder:project,project:p.id,model:m.id,stats:checks});
    await stop();
    out.reopenReadyMs=await launch("--writable");
    await verifyReopened();
    await stop();
    out.httpRequests=requests;
    assert.equal(out.sha256,sha(fs.readFileSync(exe)));
    console.log(JSON.stringify(out));
    return;
  }
  const m=await api("POST","models",{name:"offline-mock",base_url:base,context_window:16000});
  const p=await api("POST","projects",{name:"合成",path:project});
  const s=await api("POST","sessions",{project_id:p.id,title:"中文合成会话",model_id:m.id});
  const room=await api("POST","collaboration/rooms",{project:p.id,title:"合成协作房间",members:[{agent:"chatcoder",model:String(m.id)}]});
  assert(p.id>0 && s.id>0 && m.id>0 && room.id>0);
  for(const route of ["/ws/global","/ws/sessions/"+s.id,"/ws/collaboration","/ws/collaboration/"+room.id]) await ws(route,true);
  checks.wsHandshakes=4;
  const turn=await api("POST","turns",{session_id:s.id,content:"本地合成提问"});
  const pathTurns="turns/sessions/"+s.id;
  const done=await eventually(async()=>(await api("GET",pathTurns)).find(t=>t.id===turn.id && ["completed","failed"].includes(t.status)));
  assert.equal(done.status,"completed");
  const read=async()=>{
    const records=await api("GET",pathTurns+"/messages");
    const page=await api("GET",pathTurns+"/messages/page");
    assert(records.some(r=>r.content.text==="林海🧩"));
    assert(!records.some(r=>r.msg_type==="text" && r.content.text?.includes("隐藏推理")));
    assert(JSON.stringify(page).includes("林海🧩"));
    return records.length;
  };
  checks.messages=await read();
  assert.equal(modelCalls,1);
  checks.loopbackTextTurn=true;
  fs.writeFileSync(path.join(project,"demo.py"),"def synthetic_native_symbol():\n    return 23\n",{flag:"wx"});
  await api("POST","symbol-index/enable",{workspace:project});
  const index=await eventually(async()=>(await api("GET","symbol-index/workspaces")).workspaces
    .find(r=>r.workspace===project && r.status==="ready"));
  assert(index.symbols>=1);
  const hits=await api("GET","symbol-index/search?"+new URLSearchParams({workspace:project,query:"synthetic_native_symbol"}));
  assert(JSON.stringify(hits).includes("synthetic_native_symbol"));
  checks.nativeSymbolReadback=true;
  const restart=flows?await flows.run({port,api,request,auth,project:p.id,model:m.id,stats:checks,apps:env.CHATCODER_MICROAPP_ROOT,folder:project,parent:s.id}):null;
  const projects=(await api("GET","projects")).map(({id,name,path})=>({id,name,path}));
  assert.equal(projects.length,checks.selected?2:1);
  assert(projects.some(row=>row.id===p.id&&row.name===p.name&&row.path===p.path));
  const old=token;
  await stop();
  refuse("--init-empty",{},"空白专用目录");
  out.reopenReadyMs=await launch("--writable");
  await request("GET","/api/projects",null,403,{Origin:origin,"x-chatcoder-desktop":old});
  assert.deepEqual((await api("GET","projects")).map(({id,name,path})=>({id,name,path})),projects);
  assert.equal(await read(),checks.messages);
  assert.equal(modelCalls,1);
  checks.persistedAndTokenRotated=true;
  if(restart)await restart();
  await stop();
  out.httpRequests=requests;
  assert.equal(sha(fs.readFileSync(exe)),out.sha256);
  console.log(JSON.stringify(out));
}
main().catch(err=>{console.error(err.stack);process.exitCode=1;}).finally(async()=>{
  await stop();
  model.closeAllConnections();
  model.close();
});
