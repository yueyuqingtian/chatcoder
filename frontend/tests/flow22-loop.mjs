// plan-flow22-1 用隔离服务和本机模型验证长任务的自然结束、停止和项目目录归属。
// node frontend/tests/flow22-loop.mjs <本次编译的 chatcoder-server-rs.exe>
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {createHash,randomBytes} from "node:crypto";
import {once} from "node:events";
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,writeFileSync} from "node:fs";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {basename,join} from "node:path";
import {createInterface} from "node:readline";
import {setTimeout as delay} from "node:timers/promises";

assert.equal(process.platform,"win32");
const exe=realpathSync.native(process.argv[2]);
assert.equal(basename(exe),"chatcoder-server-rs.exe");
const revision=createHash("sha256").update(readFileSync(exe)).digest("hex");
const root=mkdtempSync(join(realpathSync.native(tmpdir()),"cc-flow22-loop-"));
const dir=name=>{const p=join(root,name);mkdirSync(p);return p;};
const profile=dir("profile"),project=dir("合成工作区"),empty=dir("empty");
const token=randomBytes(32).toString("hex"),origin="chatcoder-ui://workspace";
writeFileSync(join(project,"only-in-fixture.md"),"隔离样例");
let calls=0,stop=false,error;
const model=createServer(async(req,res)=>{
  try{
    assert.equal(req.socket.remoteAddress,"127.0.0.1");
    assert.equal(req.url,"/v1/chat/completions");
    assert(!req.headers.authorization&&!req.headers["x-chatcoder-desktop"]);
    const blocks=[];
    for await(const part of req)blocks.push(part);
    const body=JSON.parse(Buffer.concat(blocks));
    assert(body.tools.some(t=>t.function.name==="fs_list"));
    const last=body.messages.at(-1);
    if(calls){
      assert.equal(last.role,"tool");
      assert.equal(last.tool_call_id,"list_"+calls);
      assert(last.content.includes("only-in-fixture.md"));
    }else assert.equal(last.role,"user");
    calls++;
    assert(calls<=27);
    if(stop&&calls===27)return; // 等待应用主动停止正在进行的请求。
    const done=calls===27;
    const delta=done?{content:"已完成 26 次目录核对"}:{
      reasoning_content:"核对第 "+calls+" 次",
      tool_calls:[{index:0,id:"list_"+calls,type:"function",function:{name:"fs_list",arguments:'{"path":"."}'}}],
    };
    res.writeHead(200,{"content-type":"text/event-stream"});
    res.end("data: "+JSON.stringify({choices:[{delta,finish_reason:done?"stop":"tool_calls"}]})+"\n\ndata: [DONE]\n\n");
  }catch(e){error=e;res.destroy();}
});
model.listen(0,"127.0.0.1");
await once(model,"listening");
const base="http://127.0.0.1:"+model.address().port+"/v1";
const env={
  SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot,PATH:empty,ProgramFiles:empty,
  HOME:dir("home"),USERPROFILE:dir("user"),TEMP:root,TMP:root,APPDATA:dir("roaming"),LOCALAPPDATA:dir("local"),
  UPLOADS_DIR:dir("uploads"),CHATCODER_MICROAPP_ROOT:dir("apps"),CHATCODER_MICROAPP_EXT_ROOT:dir("extensions"),
  CHATCODER_DESKTOP_PROFILE:profile,CHATCODER_SQLITE:join(profile,"chatcoder.sqlite3"),
  CHATCODER_USER_CONFIG:join(profile,"settings.json"),CHATCODER_DESKTOP_ORIGIN:origin,
  CHATCODER_DESKTOP_TOKEN:token,CHATCODER_BUILD_REVISION:revision,SERVER_PORT:"0",
  CHATCODER_LOCAL_CHAT_URL:base+"/chat/completions",CHATCODER_AGENT_TOOLS:"1",
  CHATCODER_DESKTOP_INTERACTIVE:"1",CHATCODER_DESKTOP_OPEN_PROJECT:"1",
};
const child=spawn(exe,["--init-empty"],{cwd:root,env,windowsHide:true,stdio:["ignore","pipe","pipe"]});
const closed=once(child,"exit");
let stderr="";
child.stderr.on("data",bytes=>{stderr+=bytes.toString().slice(0,256);});
async function until(probe){
  for(let i=0;i<240;i++){
    if(error)throw error;
    const value=await probe();
    if(value)return value;
    await delay(100);
  }
  throw Error("等待回执超时，模型请求次数 "+calls);
}
try{
  const info=createInterface({input:child.stdout});
  const [line]=await Promise.race([once(info,"line",{signal:AbortSignal.timeout(15000)}),
    closed.then(()=>{throw Error("启动失败 "+stderr.replaceAll(token,"***"));})]);
  const ready=JSON.parse(line);
  assert(ready.pid===child.pid&&ready.writable&&ready.engine==="rust");
  async function api(route,body,status=200){
    const r=await fetch("http://127.0.0.1:"+ready.port+"/api/"+route,{
      method:body?"POST":"GET",headers:{origin,"x-chatcoder-desktop":token,"content-type":"application/json"},
      body:body&&JSON.stringify(body),signal:AbortSignal.timeout(6000),
    });
    const data=await r.json();
    assert.equal(r.status,status,route+" "+r.status+" "+(data.message||""));
    return data;
  }
  const health=await api("health");
  assert.equal(health.database.path,env.CHATCODER_SQLITE);
  assert.equal(health.build_revision,revision);
  const m=await api("models",{name:"deepseek-flash",base_url:base,context_window:64000});
  const p=await api("projects",{name:"临时项目",path:project});
  for(const cancel of [false,true]){
    stop=cancel;calls=0;
    const s=await api("sessions",{project_id:p.id,title:cancel?"停止测试":"连续调用测试",model_id:m.id});
    const t=await api("turns",{session_id:s.id,content:"本地合成提问"});
    const route="turns/sessions/"+s.id;
    const state=async()=>(await api(route)).find(r=>r.id===t.id);
    if(cancel){
      await until(async()=>calls===27||(await state())?.status!=="running");
      assert.equal(calls,27);
      assert.equal((await api("turns/"+t.id+"/cancel?source=main",{})).ok,true);
    }
    const done=await until(async()=>{const v=await state();return v&&v.status!=="running"&&v;});
    assert.equal(calls,27);
    assert.equal(done.status,cancel?"cancelled":"completed");
    if(!cancel){
      const items=await api(route+"/messages");
      for(const type of ["tool_call","tool_result"]){
        const rows=items.filter(r=>r.msg_type===type);
        assert.equal(rows.length,26);
        assert.equal(new Set(rows.map(r=>r.content.call_key)).size,26);
      }
      assert(items.some(r=>r.content.text==="已完成 26 次目录核对"));
      // 空搜索目录让合法请求止于发现编辑器，不能拉起用户的应用。
      const request={path:project,project_id:p.id,session_id:s.id,target:"vscode"};
      await api("utils/open-path",{...request,path:root},403);
      await api("utils/open-path",{...request,session_id:s.id+100},403);
      const receipt=await api("utils/open-path",request);
      assert.equal(receipt.ok,false);
      assert.match(receipt.error,/未找到 VS Code/);
      console.log("已核验当前项目目录，跨项目路径与无效会话均被拒绝");
    }
    console.log("工具调用 26 次，模型请求",calls,"次，状态",done.status);
  }
}finally{
  if(child.exitCode===null&&child.signalCode===null)child.kill();
  await closed;
  model.closeAllConnections();
  model.close();
}
