"use strict";
// plan-ui02-1 在隔离目录验证工具调用、结果续答、历史回读。运行 node frontend/tests/native-agent-loop.cjs <本机服务路径> <SHA256>。
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const {spawn} = require("node:child_process");
const {once} = require("node:events");
const {randomBytes,createHash} = require("node:crypto");
const assert = require("node:assert/strict");
const {setTimeout:delay} = require("node:timers/promises");
const {performance} = require("node:perf_hooks");

const [, , input, expected, ...flags] = process.argv;
const childMode=flags.length===2&&flags[0]==="--child"&&flags[1]==="--allow-one-fixture-spawn";
const metadataMode=flags.length===1&&flags[0]==="--model-metadata";
const safeToolsMode=flags.length===1&&flags[0]==="--safe-tools";
assert(!flags.length||childMode||metadataMode||safeToolsMode,"unknown QA flags (child requires both explicit fixture arguments)");
let childContract,safeToolsContract;
assert.equal(process.platform, "win32");
const exe = fs.realpathSync(input);
assert.equal(path.basename(exe), "chatcoder-server-rs.exe");
const sha = data => createHash("sha256").update(data).digest("hex");
assert.equal(sha(fs.readFileSync(exe)), expected.toLowerCase());
function strictFixtureTemp(){
  // The supervisor independently verifies the protected DACL and OS egress fence.
  // This flag refuses default profile TEMP, relative paths and remapped ancestry.
  const canonical=(raw,label)=>{
    assert(typeof raw==="string"&&/^[A-Za-z]:\\[^\\]/.test(raw),label+" must be an absolute drive path");
    assert.equal(path.resolve(raw).toLowerCase(),raw.toLowerCase(),label+" must be an exact normalized path");
    const resolved=fs.realpathSync.native(raw);
    assert.equal(resolved.toLowerCase(),raw.toLowerCase(),label+" must not follow renamed or redirected ancestors");
    assert(fs.lstatSync(resolved).isDirectory(),label+" must be a directory");
    for(let at=resolved;path.dirname(at)!==at;at=path.dirname(at))
      assert(!fs.lstatSync(at).isSymbolicLink(),label+" ancestor must not be redirected");
    return resolved;
  };
  const a=canonical(process.env.TEMP,"TEMP"),b=canonical(process.env.TMP,"TMP");
  const lower=v=>v.toLowerCase();
  const related=(x,y)=>lower(x)===lower(y)||lower(x).startsWith(lower(y).replace(/\\$/,"")+"\\" )||
    lower(y).startsWith(lower(x).replace(/\\$/,"")+"\\" );
  assert.equal(lower(a),lower(b),"TEMP and TMP must identify the same protected fixture root");
  assert.equal(lower(canonical(os.tmpdir(),"os.tmpdir()")),lower(a),"effective Node temp root differs");
  assert.equal(lower(path.basename(a)),"chatcoder-dec22-isolated","dedicated protected fixture TEMP required");
  const checkout=fs.realpathSync.native(path.resolve(__dirname,"..",".."));
  const candidate=path.dirname(fs.realpathSync.native(exe));
  assert(!related(a,checkout),"fixture TEMP must be separate from checkout and its ancestors");
  assert(!related(a,candidate),"fixture TEMP must be separate from candidate and its ancestors");
  return a;
}
const tmp = childMode||metadataMode||safeToolsMode?strictFixtureTemp():fs.realpathSync.native(os.tmpdir());
const root = fs.mkdtempSync(path.join(tmp,"chatcoder-native-check-"));
assert.equal(path.dirname(fs.realpathSync(root)),tmp);
function folder(name) {
  const p = path.join(root,name);
  fs.mkdirSync(p);
  return p;
}
const profile = folder("profile");
const project = metadataMode?null:folder("合成项目");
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
const out = {sha256:env.CHATCODER_BUILD_REVISION,method:"empty PATH; no Python env or worker",checks:{}};
const checks = out.checks;
let port, token, child, closed, requests=0, modelCalls=0;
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
const model=metadataMode?null:http.createServer(async(req,res)=>{
  try {
    assert.equal(req.url,"/v1/chat/completions");
    assert.equal(req.method,"POST");
    assert(!req.headers.authorization && !req.headers["x-chatcoder-desktop"]);
    if(safeToolsMode){
      const local=model.address();
      assert(safeToolsContract&&req.socket.remoteAddress==="127.0.0.1"&&req.socket.localAddress==="127.0.0.1"&&
        req.socket.localPort===local.port&&req.headers.host==="127.0.0.1:"+local.port);
      assert.equal(req.headers["content-type"]?.split(";")[0],"application/json");
      assert(!req.headers.cookie&&!req.headers["proxy-authorization"]&&!req.headers.forwarded&&!req.headers.origin);
      assert(!Object.keys(req.headers).some(k=>k.startsWith("x-forwarded-")));
    }
    const parts=[];
    let bodyBytes=0;
    for await (const b of req) {
      if((childMode||safeToolsMode)&&(bodyBytes+=b.length)>512*1024)throw Error("合成模型请求超出上限");
      parts.push(b);
    }
    const q=JSON.parse(Buffer.concat(parts));
    if(childMode){
      const local=model.address();
      assert(childContract&&req.socket.remoteAddress==="127.0.0.1"&&req.socket.localAddress==="127.0.0.1"&&
        req.socket.localPort===local.port&&req.headers.host==="127.0.0.1:"+local.port);
      assert(!req.headers.cookie&&!req.headers["proxy-authorization"]&&!req.headers.forwarded&&!req.headers.origin);
      assert(!Object.keys(req.headers).some(k=>k.startsWith("x-forwarded-")));
      modelCalls++;
      const body=await childContract.handle(q);
      res.writeHead(200,{"content-type":"text/event-stream","cache-control":"no-store"});
      res.end(body);
      return;
    }
    if(safeToolsMode){
      modelCalls++;
      const body=safeToolsContract.handle(q);
      res.writeHead(200,{"content-type":"text/event-stream","cache-control":"no-store"});
      res.end(body);
      return;
    }
    assert(q.stream && q.messages.some(m=>JSON.stringify(m).includes("本地合成提问")));
    modelCalls++;
    res.writeHead(200,{"content-type":"text/event-stream"});
    const last=q.messages.at(-1);
    if(last.role==="user" && last.content==="本地合成提问（普通协作）") {
      assert(!q.tools);
      res.end('data: {"choices":[{"finish_reason":"stop","delta":{"content":"普通协作"}}]}\n\ndata: [DONE]\n\n');
      return;
    }
    if(last.role==="user") {
      if(last.content.includes("只读协作")) {
        assert.deepEqual(q.tools.map(t=>t.function.name).sort(),["fs_list","fs_read"]);
        checks.roomToolCount=q.tools.length;
      } else {
        checks.toolCount=q.tools.length;
      }
      assert(q.tools.some(t=>t.function.name==="fs_list"));
      const data={choices:[{delta:{reasoning_content:"检索工作区",tool_calls:[{index:0,id:"call001",type:"function",function:{name:"fs_list",arguments:'{"path":"."}'}}]},finish_reason:"tool_calls"}]};
      res.end("data: "+JSON.stringify(data)+"\n\ndata: [DONE]\n\n");
      return;
    }
    assert.equal(last.role,"tool");assert.equal(last.tool_call_id,"call001");
    assert(last.content.includes("only-in-fixture.md"),JSON.stringify(last));
    assert.equal(q.messages.at(-2).reasoning_content,"检索工作区");
    for(const delta of [{reasoning_content:"隐藏推理"},{content:"林"},{content:"海🧩"}]) {
      const line=Buffer.from("data: "+JSON.stringify({choices:[{delta}]})+"\r\n\r\n");
      const idx=line.indexOf("林")+1;
      if(idx>0){res.write(line.subarray(0,idx));await delay(4);}
      res.write(line.subarray(idx));
    }
    res.end('data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\ndata: [DONE]\n\n');
  } catch(e) {
    console.error(childMode?"普通子代理合成模型契约未通过":safeToolsMode?"Read-only fixture model contract rejected: "+e.name:e.stack);
    res.destroy();
  }
});
async function eventually(probe) {
  for(let i=0;i<85;i++) { const x=await probe(); if(x)return x; await delay(150); }
  throw Error("state timeout");
}
async function runChildFixture(modelId,projectId) {
  const {WebSocket}=require("undici");
  const {contract,guardApproval,prove}=require("./native-agent-child.cjs");
  assert.equal(env.CHATCODER_AGENT_TOOLS,"1");
  const session=await api("POST","sessions",{project_id:projectId,title:"普通子代理合成夹具",model_id:modelId,
    permission_mode:"agent",approval_mode:"ask"});
  const sibling=await api("POST","sessions",{project_id:projectId,title:"相邻人工隔离夹具",model_id:modelId,
    permission_mode:"agent",approval_mode:"ask"});
  assert(session.id>0&&sibling.id>0&&sibling.id!==session.id&&session.approval_mode==="ask"&&session.permission_mode==="agent");
  const route="turns/sessions/"+session.id;
  let turn=0,wsError=false;
  const events=[];
  const ws=new WebSocket("ws://127.0.0.1:"+port+"/ws/sessions/"+session.id,{headers:auth()});
  ws.onmessage=e=>{
    try{assert(events.length<256);events.push(JSON.parse(e.data));}catch{wsError=true;}
  };
  ws.onerror=()=>{wsError=true;};
  const event=(kind,predicate=()=>true)=>events.find(e=>e.event===kind&&predicate(e.payload));
  const waited=fn=>eventually(()=>{assert(!wsError,"当前合成 WS 不可用");return fn();});
  const marker="GRAY-CHILD-"+fresh().slice(0,24).toUpperCase();
  childContract=contract({marker,async waitUntilChildCommitted(aid){
    await waited(()=>event("subagent.wakeup",p=>p.session_id===session.id&&p.turn_id===turn&&p.agent_id===aid&&p.status==="completed"));
    await eventually(async()=>(await api("GET",route+"/subagents?turn_id="+turn)).find(r=>r.agent_id===aid&&r.status==="completed"));
  }});
  const inside=path.join(project,childContract.fixtureName);
  fs.writeFileSync(inside,childContract.insideDocument,{encoding:"utf8",flag:"wx"});
  try{
    await waited(()=>ws.readyState===WebSocket.OPEN);
    const send=(event,payload)=>ws.send(JSON.stringify({event,payload}));
    send("sync.request",{last_seq:0});
    const sync=await waited(()=>event("sync.response"));
    assert.equal(sync.payload.reset_required,false);
    events.length=0;
    const started=await api("POST","turns",{session_id:session.id,content:childContract.parentPrompt});
    turn=started.id;assert(Number.isSafeInteger(turn)&&turn>0);
    await waited(()=>event("approval.request"));
    const approvalId=guardApproval(events,{session:session.id,turn});
    const before=await api("GET",route+"/subagents?turn_id="+turn);
    assert.equal(before.length,0);assert.equal(childContract.childStarted(),false);
    // Explicit opt-in flags below authorize this one synthetic read-only spawn. This is not desktop UI approval evidence.
    send("approval.response",{approval_id:approvalId,approved:true,remember:false,remember_scope:"session"});
    await waited(()=>event("ack",p=>p.ref===approvalId&&p.resolved===true));
    const p=await waited(()=>event("subagent.pending",p=>p.turn_id===turn&&p.session_id===session.id));
    const aid=p.payload.agent_id;assert(Number.isSafeInteger(aid)&&aid>0);
    const status=await eventually(async()=>(await api("GET",route)).find(t=>t.id===turn&&["completed","cancelled","failed","interrupted"].includes(t.status)));
    assert.equal(status.status,"completed");
    const roster=await api("GET",route+"/subagents?turn_id="+turn);
    const page=await api("GET",route+"/messages/page?thread_id="+aid+"&limit=80");
    const mainPage=await api("GET",route+"/messages/page?limit=80");
    const otherRoute="turns/sessions/"+sibling.id;
    const siblingRoster=await api("GET",otherRoute+"/subagents");
    const siblingPage=await api("GET",otherRoute+"/messages/page?thread_id="+aid+"&limit=80");
    assert.deepEqual(siblingPage.items,[]);
    const receipt=prove({events,session:session.id,turn,aid,approvalId,roster,page,mainPage,siblingRoster,provider:childContract});
    assert.equal(modelCalls,5,"只允许两个父请求和三个子请求");
    assert.equal(fs.readFileSync(inside,"utf8"),childContract.insideDocument);
    assert.deepEqual(fs.readdirSync(project),[childContract.fixtureName]);
    checks.ordinaryChild=receipt;
  }finally{ws.close();}
}

async function runSafeToolsFixture(contract,helper,modelId,projectId) {
  const {events}=require("../../tools/backend-qa/native-text-paths.cjs");
  const session=async title=>api("POST","sessions",{project_id:projectId,title,model_id:modelId,
    permission_mode:"readonly",approval_mode:"ask"});
  const owner=await session(helper.title),neighbor=await session(helper.siblingTitle);
  assert([owner.id,neighbor.id,projectId,modelId].every(x=>Number.isSafeInteger(x)&&x>0));
  assert.notEqual(owner.id,neighbor.id);
  for(const s of [owner,neighbor]){
    assert.equal(s.project_id,projectId);assert.equal(s.model_id,modelId);
    assert.equal(s.permission_mode,"readonly");assert.equal(s.approval_mode,"ask");
  }
  const turns=sid=>"turns/sessions/"+sid;
  const history=sid=>api("GET",turns(sid)+"/messages/page?limit=40");
  let before,neighborBefore,tid,receipt;
  await events(port,owner.id,auth,async({tape,seen})=>{
    const t=await api("POST","turns",{session_id:owner.id,mode:"readonly",content:helper.prompt});
    tid=t.id;assert(Number.isSafeInteger(tid)&&tid>0);
    const completed=await seen("turn.completed");
    assert.equal(completed.payload.turn_id,tid);
    const record=(await api("GET",turns(owner.id))).find(v=>v.id===tid);
    assert.equal(record?.status,"completed");
    before=await history(owner.id);neighborBefore=await history(neighbor.id);
    receipt=contract.prove({sid:owner.id,tid,pid:projectId,sibling:neighbor.id,tape,page:before,siblingPage:neighborBefore});
  });
  assert.equal(modelCalls,4);
  const pid=child.pid,old=token;
  await stop();
  assert(child.exitCode!==null||child.signalCode!==null);
  out.reopenReadyMs=await launch("--writable");
  assert.notEqual(child.pid,pid);
  await request("GET","/api/projects",null,403,{Origin:origin,"x-chatcoder-desktop":old});
  assert.deepEqual(await history(owner.id),before);
  assert.deepEqual(await history(neighbor.id),neighborBefore);
  assert.equal((await api("GET",turns(owner.id))).find(v=>v.id===tid)?.status,"completed");
  assert.equal(modelCalls,4,"restart contacted the scripted model");
  assert.deepEqual(fs.readdirSync(project),[helper.folder]);
  const inside=path.join(project,helper.folder);
  assert.equal(fs.realpathSync.native(inside).toLowerCase(),inside.toLowerCase());
  assert(!fs.lstatSync(inside).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(inside).sort(),Object.keys(contract.docs).map(v=>path.basename(v)).sort());
  for(const [file,content] of Object.entries(contract.docs)){
    const target=path.join(project,file);
    assert(fs.lstatSync(target).isFile()&&!fs.lstatSync(target).isSymbolicLink());
    assert.equal(sha(fs.readFileSync(target)),sha(Buffer.from(content,"utf8")));
  }
  checks.safeTools={...receipt,coldRestart:true,originalFixtureUnchanged:true,osIsolationVerifiedByFixture:false};
}

async function main() {
  if(metadataMode){
    const helper=require("../../tools/backend-qa/native-model-metadata.cjs");
    const withRust=async(mode,consume)=>{
      assert(mode==="--init-empty"||mode==="--writable");
      assert(!child||child.exitCode!==null||child.signalCode!==null,"previous QA Rust process still active");
      if(mode==="--init-empty")assert.deepEqual(fs.readdirSync(profile),[]);
      try{
        await launch(mode);
        await consume({pid:child.pid,request});
      }finally{await stop();}
    };
    checks.modelMetadata=await helper.run({withRust,expectedBuild:out.sha256,expectedDb:db});
    out.httpRequests=requests;
    assert.equal(modelCalls,0);
    assert.equal(sha(fs.readFileSync(exe)),out.sha256);
    console.log(JSON.stringify(out));
    return;
  }
  let safe;
  if(safeToolsMode){
    safe=require("../../tools/backend-qa/native-agent-safe-tools.cjs");
    assert.deepEqual(fs.readdirSync(profile),[]);
    assert.equal(fs.realpathSync.native(project).toLowerCase(),project.toLowerCase());
    assert(!fs.lstatSync(project).isSymbolicLink());
    assert.deepEqual(fs.readdirSync(project),[]);
    safeToolsContract=safe.contract("DEC22-SAFE-"+fresh().slice(0,24).toUpperCase());
    fs.mkdirSync(path.join(project,safe.folder));
    for(const [file,content] of Object.entries(safeToolsContract.docs))
      fs.writeFileSync(path.join(project,file),content,{encoding:"utf8",flag:"wx"});
    env.CHATCODER_COMMAND_HOOK_TURN="0";
  }
  model.listen(0,"127.0.0.1");
  await once(model,"listening");
  const base="http://127.0.0.1:"+model.address().port+"/v1";
  env.CHATCODER_AGENT_TOOLS="1";env.CHATCODER_LOCAL_CHAT_URL=base+"/chat/completions";
  out.coldReadyMs=await launch("--init-empty");
  const m=await api("POST","models",{name:safe?.model??"deepseek-flash",base_url:base,context_window:16000});
  const p=await api("POST","projects",{name:"合成",path:project});
  if(safe){
    await runSafeToolsFixture(safeToolsContract,safe,m.id,p.id);
    await stop();
    out.httpRequests=requests;
    assert.equal(sha(fs.readFileSync(exe)),out.sha256);
    console.log(JSON.stringify(out));
    return;
  }
  if(childMode){
    await runChildFixture(m.id,p.id);
    await stop();
    out.httpRequests=requests;
    assert.equal(sha(fs.readFileSync(exe)),out.sha256);
    console.log(JSON.stringify(out));
    return;
  }
  const s=await api("POST","sessions",{project_id:p.id,title:"中文合成会话",model_id:m.id});
  fs.writeFileSync(path.join(project,"only-in-fixture.md"),"test");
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
  assert.equal(modelCalls,2);
  checks.loopbackTextTurn=true;
  const evidence=await api("GET",pathTurns+"/messages");
  assert(evidence.some(m=>m.msg_type==="tool_call"&&m.content.tool==="fs_list"));
  assert(evidence.some(m=>m.msg_type==="tool_result"&&m.content.ok&&m.content.output.includes("only-in-fixture.md")));
  checks.toolResult=true;
  const projects=(await api("GET","projects")).map(({id,name,path})=>({id,name,path}));
  assert.equal(projects.length,1);
  assert(projects.some(row=>row.id===p.id&&row.name===p.name&&row.path===p.path));
  const room=await api("POST","collaboration/rooms",{project:p.id,title:"只读协作",members:[
    {agent:"chatcoder",model:String(m.id),effort:""}],default_mode:"relay"});
  const route="collaboration/rooms/"+room.id;
  const grant={project:p.id,model:m.id};
  const body={prompt:"本地合成提问（只读协作）",targets:["chatcoder"],mode:"relay"};
  await request("POST","/api/"+route+"/send",{...body,project_read:{...grant,project:p.id+1}},409);
  await request("POST","/api/"+route+"/queue",{...body,project_read:grant},409);
  assert.equal(modelCalls,2);
  async function waitRoom(sent) {
    const result=await eventually(async()=>(await api("GET",route)).rounds.find(r=>r.id===sent.id&&!r.running));
    const [job]=result.jobs;
    assert.equal(job.state,"done",job.error);
    return job;
  }
  const sent=await api("POST",route+"/send",{...body,project_read:grant});
  const verifyRoom=async()=>{
    const job=await waitRoom(sent);
    assert.equal(job.tools.length,1);
    assert.equal(job.tools[0].state,"done");
    assert(job.tools[0].output.includes("only-in-fixture.md"));
    assert.equal(job.timeline.find(e=>e.kind==="tool").key,job.tools[0].key);
    assert.equal(job.text,"林海🧩");
  };
  await verifyRoom();
  assert.equal(modelCalls,4);
  const plain=await waitRoom(await api("POST",route+"/send",{...body,prompt:"本地合成提问（普通协作）"}));
  assert.equal(plain.text,"普通协作");
  assert.equal(plain.tools.length,0);
  checks.roomOneTurnOnly=true;
  const old=token;
  await stop();
  out.reopenReadyMs=await launch("--writable");
  await request("GET","/api/projects",null,403,{Origin:origin,"x-chatcoder-desktop":old});
  assert.deepEqual((await api("GET","projects")).map(({id,name,path})=>({id,name,path})),projects);
  assert.equal(await read(),checks.messages);
  await verifyRoom();
  assert.equal(modelCalls,5);
  checks.persistedAndTokenRotated=true;
  await stop();
  out.httpRequests=requests;
  assert.equal(sha(fs.readFileSync(exe)),out.sha256);
  console.log(JSON.stringify(out));
}
main().catch(err=>{console.error(err.stack);process.exitCode=1;}).finally(async()=>{
  await stop();
  model?.closeAllConnections();
  model?.close();
});
