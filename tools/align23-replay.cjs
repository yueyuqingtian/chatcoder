"use strict";
// plan-align23-1 只启动参数指定并经指纹核验的本批本机程序。模型和项目均由测试临时创建。
const fs=require("node:fs"), path=require("node:path"), os=require("node:os"), http=require("node:http");
const assert=require("node:assert/strict");
const {spawn,execFileSync}=require("node:child_process");
const {randomBytes,createHash}=require("node:crypto");
const {once}=require("node:events");
const {setTimeout:delay}=require("node:timers/promises");
const {createInterface}=require("node:readline");
const exe=fs.realpathSync.native(process.argv[2]);
const sha=createHash("sha256").update(fs.readFileSync(exe)).digest("hex");
assert.equal(sha,process.argv[3]?.toLowerCase());
assert.equal(path.basename(exe),"chatcoder-server-rs.exe");
const temp=fs.realpathSync.native(os.tmpdir());
const root=fs.mkdtempSync(path.join(temp,"align23-replay-"));
const office=process.argv[4]==="--office";
const folder=name=>{const p=path.join(root,name);fs.mkdirSync(p);return p;};
const profile=folder("rust-profile"), project=folder("project"), other=folder("other");
const target=path.join(project,"only-selected-project.txt");
fs.writeFileSync(target,"合成项目内容",{flag:"wx"});
const origin="chatcoder-ui://workspace";
const env={SystemRoot:process.env.SystemRoot,WINDIR:process.env.SystemRoot,PATH:folder("empty"),
  TEMP:root,TMP:root,HOME:folder("home"),USERPROFILE:folder("user"),APPDATA:folder("roaming"),LOCALAPPDATA:folder("local"),
  CHATCODER_SQLITE:path.join(profile,"chatcoder.sqlite3"),CHATCODER_DESKTOP_PROFILE:profile,
  CHATCODER_USER_CONFIG:path.join(profile,"settings.json"),CHATCODER_DESKTOP_ORIGIN:origin,
  CHATCODER_BUILD_REVISION:sha,UPLOADS_DIR:folder("uploads"),CHATCODER_MICROAPP_ROOT:folder("apps"),
  CHATCODER_MICROAPP_EXT_ROOT:folder("ext"),SERVER_PORT:"0",CHATCODER_AGENT_TOOLS:"1"};
env.CHATCODER_SESSION_UPLOAD_ROOT=env.UPLOADS_DIR;
env.CHATCODER_LOCAL_QUESTIONS="1";
let child,port,token,round=0,toolReplies=0,requests=0,selected=false,modelError,documentRead=false;
const model=http.createServer(async(req,res)=>{
  try{
    assert.equal(req.url,"/v1/chat/completions");
    const buf=[];for await(const part of req)buf.push(part);
    const request=JSON.parse(Buffer.concat(buf).toString());
    requests++;
    const rows=request.messages.filter(m=>!(m.role==="system"&&m.content.startsWith("[子代理并发额度]")));
    const last=rows.at(-1);
    assert(!JSON.stringify(request).includes(token));
    const finish=(delta,reason="stop")=>{
      res.writeHead(200,{"content-type":"text/event-stream"});
      res.end("data: "+JSON.stringify({choices:[{delta,finish_reason:reason}]})+"\n\ndata: [DONE]\n\n");
    };
    if(last.content==="ARCHIVE_SOURCE")return finish({content:"唯一的归档正文代号 ARCHIVE-ACK"});
    if(last.content==="SETTINGS_TEST"||last.content==="SETTINGS_REOPEN"){
      assert.equal(request.temperature,0.25);
      const names=request.tools.map(t=>t.function.name);
      assert(names.includes("suggest_next_task"));
      assert(!names.includes("spawn_subagent")&&!names.includes("resume_subagent")&&!names.includes("plan_workflow"));
      for(const rule of ["GLOBAL-RULE-FIXTURE","WORKDIR-RULE-FIXTURE"]){
        assert(rows.some(m=>m.role==="system"&&m.content.includes(rule)),rule);
      }
      return finish({content:"已核对工具轮配置"});
    }
    if(last.content==="TEXT_SETTINGS"){
      assert.equal(request.temperature,0.55);
      assert(!request.tools?.length);
      return finish({content:"已核对纯文本配置"});
    }
    if(last.content==="QUESTION_TEST"){
      assert(request.tools.some(t=>t.function.name==="ask_user_question"));
      return finish({tool_calls:[{index:0,id:"ask01",type:"function",function:{name:"ask_user_question",
        arguments:JSON.stringify({questions:[{question:"第一题"},{question:"第二题"}]})}}]},"tool_calls");
    }
    if(last.role==="tool"&&last.tool_call_id==="ask01"){
      const result=JSON.parse(last.content);
      assert.deepEqual(result.answer,{"0":"甲","1":"乙"});
      assert.equal(result.answer_attachments["0"][0].filename,"one.md");
      assert.equal(result.answer_attachments["1"][0].filename,"two.md");
      assert(result.attachment_context["0"].includes("question-one")&&!result.attachment_context["0"].includes("question-two"));
      assert(result.attachment_context["1"].includes("question-two")&&!result.attachment_context["1"].includes("question-one"));
      return finish({content:"两题附件核对完毕"});
    }
    if(typeof last.content==="string"&&last.content.startsWith("DOCUMENT_TEST")){
      for(const needle of ["CSV-MARKER","MD-MARKER","PDF-MARKER","第 2 / 2 页"])assert(last.content.includes(needle),needle);
      if(office)for(const needle of ["DOCX-MARKER","DOCX-TABLE","PPTX-MARKER","XLSX-MARKER","R2C2"])assert(last.content.includes(needle),needle);
      assert(!last.content.includes(root));
      documentRead=true;
      return finish({content:"合成文件已读"});
    }
    if(last.content==="SELECTED_TARGET"){
      assert(JSON.stringify(rows).includes("ARCHIVE-ACK"),"模型未收到用户指定的归档正文");
      selected=true;
      return finish({content:"已核对归档"});
    }
    assert(!JSON.stringify(rows).includes("ARCHIVE-ACK"),"未引用的内容进入了本轮请求");
    if(last.role==="user"){
      assert.equal(last.content,"合成任务-"+round);
      assert.equal(rows.filter(m=>m.role==="tool").length,round-1,"跨轮工具结果数量不一致");
      assert.equal(rows.filter(m=>m.content===last.content).length,1);
      for(let j=0;j<rows.length;j++){
        if(rows[j].role!=="tool")continue;
        const call=rows[j-1];
        assert.equal(call.role,"assistant");
        assert.equal(call.tool_calls.length,1);
        assert.equal(call.tool_calls[0].id,rows[j].tool_call_id);
        assert.equal(call.tool_calls[0].function.name,"fs_list");
        assert(rows[j].content.includes("only-selected-project.txt"));
      }
      assert(request.tools.some(t=>t.function.name==="fs_list"));
      return finish({reasoning_content:"合成思考-"+round,tool_calls:[{index:0,id:"call-"+round,type:"function",
        function:{name:"fs_list",arguments:'{"path":"."}'}}]},"tool_calls");
    }
    assert.equal(last.role,"tool");
    assert(last.content.includes("only-selected-project.txt"));
    toolReplies++;
    finish({content:"合成结果-"+round});
  }catch(e){modelError=e;res.writeHead(422);res.end("合成协议不符");}
});
async function api(method,route,body,expect=200){
  const response=await fetch("http://127.0.0.1:"+port+"/api/"+route,{
    method,headers:{Origin:origin,"x-chatcoder-desktop":token,"content-type":"application/json"},
    body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(9000)});
  const raw=await response.text();
  assert(!raw.includes(token));
  assert.equal(response.status,expect,method+" "+route+" "+response.status+" "+raw.slice(0,250));
  return raw?JSON.parse(raw):null;
}
async function boot(mode){
  token=randomBytes(32).toString("hex");
  child=spawn(exe,[mode],{cwd:root,windowsHide:true,env:{...env,CHATCODER_DESKTOP_TOKEN:token},stdio:["ignore","pipe","pipe"]});
  let stderr="";
  child.stderr.on("data",v=>{stderr=(stderr+v).slice(-1000);});
  const lines=createInterface({input:child.stdout});
  const controller=new AbortController();
  const deadline=setTimeout(()=>controller.abort(),15000);
  try{
    const [line]=await Promise.race([once(lines,"line",{signal:controller.signal}),once(child,"exit").then(()=>{
      throw Error("隔离启动失败 "+stderr.replaceAll(token,"<已隐藏>"));
    })]);
    const ready=JSON.parse(line);
    assert(ready.event==="ready"&&ready.pid===child.pid&&ready.writable);
    port=ready.port;
    const health=await api("GET","health");
    assert.equal(health.pid,child.pid);
    assert.equal(health.build_revision,sha);
    assert.equal(health.database.path,env.CHATCODER_SQLITE);
  }finally{clearTimeout(deadline);}
}
async function stop(){
  if(child&&child.exitCode===null&&child.signalCode===null){
    const done=once(child,"exit");
    child.kill();await done;
  }
}
async function send(session,content,extra={}){
  const turn=await api("POST","turns",{session_id:session.id,content,...extra});
  for(let i=0;i<150;i++){
    if(modelError)throw modelError;
    const item=(await api("GET","turns/sessions/"+session.id)).find(t=>t.id===turn.id);
    if(item&&item.status!=="running"){
      assert.equal(item.status,"completed",JSON.stringify(item));return;
    }
    await delay(100);
  }
  throw Error("合成模型未按期结束");
}
async function upload(sid,mid,name,content){
  const data=new FormData();
  data.append("file",new Blob([content]),name);
  const response=await fetch("http://127.0.0.1:"+port+"/api/upload?turn_session_id="+sid+"&turn_model_id="+mid,
    {method:"POST",headers:{Origin:origin,"x-chatcoder-desktop":token},body:data,signal:AbortSignal.timeout(9000)});
  const result=await response.json();
  assert.equal(response.status,200,JSON.stringify(result));
  assert.equal(result.filename,name);
  return result;
}
async function questionTest(sid,mid){
  const ws=new WebSocket("ws://127.0.0.1:"+port+"/ws/sessions/"+sid,{headers:{Origin:origin,"x-chatcoder-desktop":token}});
  const events=[];let failure;
  ws.onmessage=e=>events.push(JSON.parse(e.data));
  ws.onerror=()=>{failure=Error("提问通道异常");};
  const wait=async fn=>{
    for(let i=0;i<160;i++){
      if(modelError||failure)throw modelError||failure;
      const v=await fn();if(v)return v;
      await delay(50);
    }
    throw Error("未收到预期事件 "+JSON.stringify(events.map(x=>x.event)));
  };
  const event=(name,filter=()=>true)=>wait(()=>events.find(x=>x.event===name&&filter(x.payload)));
  try{
    await wait(()=>ws.readyState===WebSocket.OPEN);
    ws.send(JSON.stringify({event:"sync.request",payload:{last_seq:0}}));
    await event("sync.response");
    const started=await api("POST","turns",{session_id:sid,content:"QUESTION_TEST"});
    const approval_id=(await event("approval.request")).payload.approval_id;
    const a=await upload(sid,mid,"one.md","question-one"),b=await upload(sid,mid,"two.md","question-two");
    const answer=files=>ws.send(JSON.stringify({event:"approval.response",payload:{
      approval_id,approved:true,answer:{"0":"甲","1":"乙"},...files}}));
    answer({attachments:[a,b]});
    await event("ack",x=>x.ref===approval_id&&x.resolved===false);
    answer({answer_attachments:{"0":[a],"1":[b]}});
    await event("ack",x=>x.ref===approval_id&&x.resolved===true);
    const path="turns/sessions/"+sid;
    const final=await wait(async()=>(await api("GET",path)).find(t=>t.id===started.id&&t.status!=="running"));
    assert.equal(final.status,"completed");
    const history=await api("GET",path+"/messages");
    assert(history.some(m=>m.msg_type==="tool_result"&&m.content.output.includes("question-two")));
  }finally{ws.close();}
}
async function rollbackTest(sid){
  const {DatabaseSync}=require("node:sqlite");
  const turns=await api("GET","turns/sessions/"+sid);
  const turn=Math.max(...turns.map(t=>t.id));
  const changed=path.join(project,"rollback-check.txt");
  const created=path.join(project,"rollback-new.txt");
  const sha1=text=>createHash("sha1").update(text).digest("hex");
  await stop();
  fs.writeFileSync(changed,"手动修改",{flag:"wx"});
  fs.writeFileSync(created,"本轮新建",{flag:"wx"});
  // 用临时资料的真实快照构造已写盘链，只在进程已结束且测试目录归本脚本所有时写入。
  assert.equal(path.dirname(env.CHATCODER_SQLITE),profile);
  const db=new DatabaseSync(env.CHATCODER_SQLITE);
  try{
    const add=db.prepare("INSERT INTO rollback_writes(session_id,turn_id,tool,path,old_content,new_content,binary,op,before_hash,after_hash) VALUES(?,?,'fs_write',?,?,?,0,?,?,?)");
    add.run(sid,turn,"rollback-check.txt","初始正文","最后写入","modify",sha1("初始正文"),sha1("最后写入"));
    add.run(sid,turn,"rollback-new.txt",null,"本轮新建","create",null,sha1("本轮新建"));
    assert.equal(db.prepare("UPDATE turn_snapshots SET file_list=?,new_files=? WHERE turn_id=? AND session_id=?")
      .run('["rollback-check.txt"]','["rollback-new.txt"]',turn,sid).changes,1);
  }finally{db.close();}
  env.CHATCODER_UNDO_ROOT=project;
  await boot("--writable");
  const pathTurn="turns/"+turn;
  const preview=await api("GET",pathTurn+"/rollback_preview");
  assert.deepEqual(preview.conflicts.map(f=>f.path),["rollback-check.txt"]);
  await api("POST",pathTurn+"/rollback",{},409);
  assert.equal(fs.readFileSync(changed,"utf8"),"手动修改");
  assert.equal(fs.readFileSync(created,"utf8"),"本轮新建");
  const reply=await api("POST",pathTurn+"/rollback?allow_partial=true",{});
  assert.equal(reply.ok,true);
  assert.equal(reply.user_message,"SETTINGS_REOPEN");
  assert.equal(reply.file_recovery.deleted,1);
  assert.deepEqual(reply.file_recovery.conflicts,["rollback-check.txt"]);
  assert(!fs.existsSync(created));
  assert.equal(fs.readFileSync(changed,"utf8"),"手动修改");
  await stop();await boot("--writable");
  const after=await api("GET","turns/sessions/"+sid+"/messages");
  assert(!after.some(m=>m.turn_id===turn));
  assert(after.some(m=>m.content?.text==="SETTINGS_TEST"));
  assert(!fs.existsSync(created));
  assert.equal(fs.readFileSync(changed,"utf8"),"手动修改");
}
async function run(){
  model.listen(0,"127.0.0.1");await once(model,"listening");
  const base="http://127.0.0.1:"+model.address().port+"/v1";
  env.CHATCODER_LOCAL_CHAT_URL=base+"/chat/completions";
  await boot("--init-empty");
  const m=await api("POST","models",{name:"deepseek-flash",base_url:base,context_window:131072});
  const p=await api("POST","projects",{name:"合成",path:project});
  const foreign=await api("POST","projects",{name:"另一个项目",path:other});
  const s=await api("POST","sessions",{project_id:p.id,title:"主会话",model_id:m.id});
  const ref=await api("POST","sessions",{project_id:foreign.id,title:"参考会话",model_id:m.id});
  await send(ref,"ARCHIVE_SOURCE");
  const archived=await api("PATCH","sessions/"+ref.id,{title:"归档资料",status:"archived"});
  assert.equal(archived.status,"archived");
  for(round=1;round<=20;round++){
    if(round===11){await stop();await boot("--writable");}
    await send(s,"合成任务-"+round);
  }
  assert.equal(toolReplies,20);
  const refItem={kind:"session",value:String(ref.id),label:archived.title,project_label:foreign.name,
    archived:true,target_project_id:foreign.id};
  await api("POST","turns",{session_id:s.id,content:"拒绝过期状态",refs:[{...refItem,archived:false}]},409);
  await send(s,"SELECTED_TARGET",{refs:[refItem]});
  assert(selected);assert.equal(requests,42);
  const messages=await api("GET","turns/sessions/"+s.id+"/messages");
  assert.equal(messages.filter(m=>m.msg_type==="tool_result").length,20);
  assert(!JSON.stringify(messages).includes("ARCHIVE-ACK"));
  const docs=await api("POST","sessions",{project_id:p.id,title:"文件",model_id:m.id});
  const csv=await upload(docs.id,m.id,"a.csv","列名\nCSV-MARKER");
  const md=await upload(docs.id,m.id,"b.md","MD-MARKER");
  const pdf=await upload(docs.id,m.id,"c.pdf","%PDF-1.5\n% 模拟前端提供的可选取正文");
  pdf.pdf_excerpt={pages:["","PDF-MARKER"],total:2};
  await api("POST","turns",{session_id:s.id,content:"拒绝他人附件",attachments:[csv]},422);
  const attachments=[csv,md,pdf];
  if(office){
    // Python 仅作为测试文件生成器，不进入后端进程环境及产品交付。
    execFileSync("python",["-I","-B","-c",[
      "from docx import Document","from openpyxl import Workbook","from pptx import Presentation",
      "d=Document()","d.add_heading('DOCX-MARKER',1)","d.add_table(1,1).cell(0,0).text='DOCX-TABLE'","d.save('word.docx')",
      "w=Workbook()","w.active['A1']='header'","w.active['B2']='XLSX-MARKER'","w.save('book.xlsx')",
      "p=Presentation()","s=p.slides.add_slide(p.slide_layouts[0])","s.shapes.title.text='PPTX-MARKER'","p.save('slides.pptx')"
    ].join("\n")],{cwd:root,windowsHide:true,timeout:30000});
    for(const file of ["word.docx","book.xlsx","slides.pptx"]){
      attachments.push(await upload(docs.id,m.id,file,fs.readFileSync(path.join(root,file))));
    }
  }
  await send(docs,"DOCUMENT_TEST",{attachments});
  assert(documentRead);
  await api("POST","turns",{session_id:docs.id,content:"拒绝重放票据",attachments:[csv]},422);
  const history=await api("GET","turns/sessions/"+docs.id+"/messages");
  assert.equal(history.find(r=>r.sender_type==="user").content.attachments.length,attachments.length);
  assert(!JSON.stringify(history).includes("PDF-MARKER"));
  assert.equal(requests,43);
  await questionTest(docs.id,m.id);
  assert.equal(requests,45);
  const prefs={agent_tool_temperature:0.25,agent_text_temperature:0.55,subagent_enabled:false,
    workflow_enabled:false,suggestion_enabled:true};
  await api("PUT","settings/global",prefs);
  await api("PUT","settings/ai-rules",{project_path:project,global_rules:"GLOBAL-RULE-FIXTURE",
    workdir_rules:"WORKDIR-RULE-FIXTURE"});
  await send(docs,"SETTINGS_TEST");
  await send(docs,"TEXT_SETTINGS",{mode:"chat"});
  await api("POST","turns",{session_id:docs.id,mode:"workflow",content:"不允许创建流程"},409);
  await stop();await boot("--writable");
  const saved=await api("GET","settings/global");
  for(const key of Object.keys(prefs))assert.equal(saved[key],prefs[key]);
  await send(docs,"SETTINGS_REOPEN");
  await rollbackTest(docs.id);
  assert.equal(requests,48);
  console.log(JSON.stringify({sha,rounds:20,requests,toolReplies,restarted:true,selected,archived:true,staleRejected:true,documentRead,office,foreignUploadRejected:true,answerGroups:2,settingsReloaded:true,rollbackReopened:true}));
}
run().catch(e=>{console.error(e.stack);process.exitCode=1;}).finally(async()=>{
  await stop();model.closeAllConnections();model.close();
  const actual=fs.realpathSync.native(root);
  assert.equal(path.dirname(actual),temp);assert.equal(actual,root);
  assert(path.basename(actual).startsWith("align23-replay-"));
  fs.rmSync(actual,{recursive:true,force:false,maxRetries:3});
});
