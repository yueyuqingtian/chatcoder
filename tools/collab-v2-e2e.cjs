"use strict";
// plan-co2d-1 全程使用临时目录和本地回环模型，记录实际出站材料，不读取日用配置。
const {mkdtempSync,createWriteStream,existsSync}=require("node:fs");
const {tmpdir}=require("node:os");
const {join,resolve}=require("node:path");
const {spawn}=require("node:child_process");
const http=require("node:http");
const {once}=require("node:events");
const assert=require("node:assert/strict");
const {randomUUID}=require("node:crypto");
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const root=mkdtempSync(join(tmpdir(),"chatcoder-collab2-"));
const exe=resolve(process.argv[2]||"server-rs/target/debug/chatcoder-server-rs.exe");
const calls=[];
let people=[],counter=0,inflight=0,peak=0;
const llm=http.createServer(async(req,res)=>{
  let raw="";
  req.setEncoding("utf8");
  for await(const chunk of req)raw+=chunk;
  const data=JSON.parse(raw);
  assert(!req.headers.authorization);
  const messages=data.messages;
  const prompt=messages.at(-1).content;
  const system=messages[0].content;
  const who=people.find(x=>system.includes("你的名字是"+x.display_name+"，"));
  const index=people.indexOf(who);
  calls.push({name:who?.display_name,model:data.model,messages});
  let value="答复-"+(who?.display_name??"旧房间")+"-"+data.model;
  if(prompt.includes("长问答")&&system.includes("ask_member")&&(index===0&&prompt==="长问答"||prompt.includes("定向交流记录"))&&counter<77){
    value=JSON.stringify({action:"ask_member",answer:value,requests:[{to_member_id:people[1-index].member_id,question:"请验证条件 "+ ++counter}]});
  }else if(prompt.includes("你是规划负责人")){
    value=JSON.stringify({summary:"先检查再复核",steps:people.slice(0,2).map((m,i)=>({id:"s"+i,title:"检查"+i,agent:m.member_id,instructions:"复核",depends_on:i?["s0"]:[]}))});
  }
  if(prompt.includes("后段证据")&&index===1)value="甲".repeat(33500)+"🧩尾部证据";
  if(prompt.includes("离线阅读"))value=[
    "**按文章缓存**\n\n先保存正文和标题，图片在有网络时补齐。\n\n- 以文章 ID 和版本做缓存键\n- 打开时优先读本地副本\n- 恢复网络后检查更新",
    "**先明确离线边界**\n\n只缓存用户主动收藏的内容，退出账号时清理对应副本。\n\n可以在阅读页保留一个轻量提示，显示上次同步时间。",
    "**验证三个场景**\n\n1. 断网重启后仍能打开文章\n2. 弱网下旧内容保持可读\n3. 删除收藏后不再占用空间\n\n建议先覆盖第三项的回归测试。"
  ][index]||"已记录建议";
  if(prompt.includes("慢任务"))await sleep(650);
  if(prompt.startsWith("并发采样")){
    inflight++;peak=Math.max(peak,inflight);
    await sleep(36);inflight--;
  }
  if(prompt.includes("仅乙失败")&&index===1){res.writeHead(200,{"Content-Type":"text/event-stream"});res.end("data: "+JSON.stringify({choices:[{delta:{content:"中断"}}]})+"\n\n");return;}
  res.writeHead(200,{"Content-Type":"text/event-stream"});
  for(const frame of [{choices:[{delta:{content:value}}]},{choices:[{delta:{},finish_reason:"stop"}]},{choices:[],usage:{prompt_tokens:131,completion_tokens:35}}]){
    res.write("data: "+JSON.stringify(frame)+"\n\n");
  }
  res.end("data: [DONE]\n\n");
});
let child,base,api;
async function boot(){
  const env={};
  for(const k of ["PATH","SystemRoot","WINDIR","PATHEXT","SystemDrive"])if(process.env[k])env[k]=process.env[k];
  const file=join(root,"isolated.db");
  Object.assign(env,{CHATCODER_SQLITE:file,CHATCODER_LOCAL_CHAT_URL:base+"/chat/completions",SERVER_PORT:"0",TEMP:root,TMP:root,USERPROFILE:root,HOME:root});
  child=spawn(exe,[existsSync(file)?"--writable":"--init-empty"],{windowsHide:true,cwd:root,env,stdio:["ignore","pipe","pipe"]});
  child.stderr.pipe(createWriteStream(join(root,"server.log"),{flags:"a"}));
  const ready=await Promise.race([once(child.stdout,"data").then(v=>JSON.parse(v[0].toString().split("\n")[0])),once(child,"exit").then(()=>{throw Error("启动失败 "+root)})]);
  const origin="http://127.0.0.1:"+ready.port;
  api=async(path,body,method=body?"POST":"GET",expected=200)=>{
    const res=await fetch(origin+"/api/"+path,{method,body:body?JSON.stringify(body):undefined,headers:{"content-type":"application/json"},signal:AbortSignal.timeout(15000)});
    const raw=await res.text();
    assert.equal(res.status,expected,path+" "+raw.slice(0,400));
    return JSON.parse(raw);
  };
  return origin;
}
async function restart(){
  const done=once(child,"exit");child.kill();await done;return boot();
}
async function run(){
  llm.listen(0,"127.0.0.1");await once(llm,"listening");
  base="http://127.0.0.1:"+llm.address().port+"/v1";
  console.log("隔离目录",root);
  let origin=await boot();
  const cap=await api("collaboration/capabilities");assert.equal(cap.contract_version,2);
  const fresh=await api("settings/global",{agent_max_output_tokens:4096},"PUT");
  assert.equal(fresh.collab_handoff_rounds,20);
  assert.equal((await api("settings/global")).collab_handoff_max_chars,32000);
  const settings={collab_exchange_limit:75,collab_handoff_rounds:180,collab_handoff_max_chars:250000,collab_auto_summarize:true,collab_allow_member_chat:true};
  const prefs=await api("settings/global",settings,"PUT");
  for(const k in settings)assert.equal(prefs[k],settings[k]);
  await api("settings/global",{collab_revision:fresh.collab_revision,collab_exchange_limit:27},"PUT",409);
  await api("settings/global",{collab_exchange_limit:10001},"PUT",422);
  await api("settings/global",{collab_codex_path:"x"},"PUT",403);
  const mids=[];
  for(const name of ["model-a","model-b"])mids.push(String((await api("models",{name,base_url:base,context_window:256000})).id));
  const pid=(await api("projects",{name:"隔离协作",path:root})).id;
  const roster=["甲","乙","丙"].map((display_name,i)=>({display_name,agent:"chatcoder",model:mids[i%2],ref:"m"+i,avatar:String(i),role_name:["架构师","审查员","测试"][i],instructions:"独立判断",access:"readonly"}));
  const teams="collaboration/teams";
  const team=await api(teams,{name:"研发组",members:roster,lead_ref:"m0",request_id:randomUUID()});
  assert.equal(team.members.length,3);
  const rooms="collaboration/rooms";
  const create={project:pid,contract_version:2,request_id:randomUUID(),members:team.members,lead_ref:team.lead_ref,default_strategy:"auto",team_origin:{id:team.id,revision:1}};
  let room=await api(rooms,create);
  assert.equal(room.id,(await api(rooms,create)).id);
  people=room.members;
  assert(people.every(m=>m.auth_stamp===undefined));
  assert.deepEqual(room.contexts,{});
  const path=rooms+"/"+room.id;
  const build=(prompt,strategy="parallel",targets=people)=>({request_id:randomUUID(),generation:room.generation,contract_version:2,roster_rev:room.roster_rev,strategy,prompt,target_member_ids:targets.map(m=>m.member_id),bindings:targets.map(({member_id,binding_revision})=>({member_id,binding_revision}))});
  const wait=async id=>{
    for(let i=0;i<500;i++){
      const row=(await api(path)).rounds.find(r=>r.id===id);
      if(row&&!row.running)return row;
      await sleep(22);
    }
    throw Error("等待轮次超时 "+id);
  };
  const send=async(...args)=>wait((await api(path+"/send",build(...args))).id);
  console.log("通过 设置精确往返、程序路径保护、模板、同源三人、创建幂等");
  await api(path+"/send",{prompt:"误用",targets:["chatcoder"]},"POST",409);
  const body=build("起始任务");
  const first=await api(path+"/send",body);
  let row=await wait(first.id);
  assert.deepEqual(row.jobs.map(j=>j.text),["答复-甲-model-a","答复-乙-model-b","答复-丙-model-a"],JSON.stringify(row.jobs).slice(0,1100));
  assert.equal((await api(path+"/send",body)).id,first.id);
  assert.equal(calls.length,3);
  await api(path+"/send",{...body,prompt:"换文"},"POST",409);
  let reply=await send("单独追问","auto",[people[1]]);
  assert.equal(reply.jobs.length,1);
  assert.equal(calls.at(-1).name,"乙");
  assert(!JSON.stringify(calls.at(-1)).includes("答复-甲"));
  assert(JSON.stringify(calls.at(-1)).includes("答复-乙"));
  console.log("通过 实际出站模型、独立上下文、单人追问和幂等");
  await send("后段证据","relay",people.slice(0,2));
  await send("核对长历史","parallel",[people[0]]);
  assert(JSON.stringify(calls.at(-1)).includes("🧩尾部证据"));
  const preview=await api(path+"/handoff/preview",{member_id:people[0].member_id});
  assert.equal(preview.members[0].requested_rounds,180);
  assert.equal(preview.members[0].handoff_max_chars,250000);
  row=await send("长问答","discuss",people.slice(0,2));
  assert.equal(row.plan.state,"paused_limit",JSON.stringify(row.plan));
  assert.equal(row.plan.used,75);
  console.log("通过 后段证据、75 轮暂停",row.plan.calls);
  origin=await restart();
  assert.equal((await api("settings/global")).collab_handoff_rounds,180);
  const op={action:"extend",request_id:randomUUID(),expected_rev:row.plan.rev,add_rounds:25};
  const cont=path+"/rounds/"+row.id+"/continue";
  assert.equal((await api(cont,op)).plan.limit_total,100);
  assert.equal((await api(cont,op)).plan.limit_total,100);
  row=await wait(row.id);
  assert.equal(row.plan.state,"completed");
  assert.equal(row.plan.used,77);assert.equal(row.jobs.at(-1).kind,"summary");
  const events=await api(path+"/events?limit=100");
  assert(events.more);
  const next=await api(path+"/events?after_seq="+events.next_cursor+"&limit=100");
  assert.equal(next.items.length,54);assert.equal(next.items[0].seq,101);
  console.log("通过 重启续跑、追加幂等、77 轮提前完成、154 条交流");
  row=await send("按计划分工","orchestrated");
  assert.equal(row.plan.state,"waiting_user");
  await api(path+"/rounds/"+row.id+"/continue",{action:"confirm",request_id:randomUUID(),expected_rev:row.plan.rev});
  row=await wait(row.id);
  assert.equal(row.plan.state,"completed",JSON.stringify(row.plan));
  assert.equal(row.jobs[2].member_id,people[1].member_id);
  let cancelledPlan=await send("取消待确认分工","orchestrated");
  assert.equal(cancelledPlan.plan.state,"waiting_user");
  await api(path+"/stop?round_id="+cancelledPlan.id,{});
  cancelledPlan=await wait(cancelledPlan.id);
  assert.equal(cancelledPlan.plan.state,"stopped");
  assert(!cancelledPlan.jobs.some(j=>j.state==="queued"||j.state==="running"));
  const refs={...build("资料分发","parallel",people.slice(0,2)),project_paths:["server.log"],resource_member_ids:[people[1].member_id]};
  const scoped=await api(path+"/send",refs);
  await wait(scoped.id);
  assert(!JSON.stringify(calls.slice(-2).find(c=>c.name==="甲").messages.at(-1)).includes("server.log"));
  assert(JSON.stringify(calls.slice(-2).find(c=>c.name==="乙").messages.at(-1)).includes("server.log"));
  await api(path+"/send",{...refs,request_id:randomUUID(),strategy:"discuss"},"POST",403);
  await api(path+"/send",{...build("错误绑定"),bindings:[]},"POST",422);
  const failed=await send("仅乙失败","parallel");
  assert.deepEqual(failed.jobs.map(j=>j.state),["done","failed","done"]);
  const beforeRetry=calls.length;
  assert.equal((await send("再次复核","parallel",[people[1]])).jobs[0].state,"done");
  assert.equal(calls.length,beforeRetry+1);
  console.log("通过 文件定向投递、拒绝未授权分享、部分失败和单人重试");
  const slow=await api(path+"/send",build("慢任务"));
  const queued=await api(path+"/queue",build("队列追问","parallel",[people[2]]));assert(queued.queued);
  await api(path+"/stop?round_id="+slow.id,{});row=await wait(slow.id);
  assert.equal(row.plan.state,"stopped");
  assert.equal((await api(path)).queue.length,1);
  assert.equal((await api(path)).queue[0].frozen,undefined);
  await api(path+"/queue/"+queued.item.id,undefined,"DELETE");
  if(!process.env.COLLAB_UI_FIXTURE){
    const midflight=build("中断慢任务","parallel",[people[0]]);
    const start=calls.length;
    const interrupted=await api(path+"/send",midflight);
    for(let n=0;n<100&&calls.length===start;n++)await sleep(8);
    assert.equal(calls.length,start+1);
    const at=performance.now();
    origin=await restart();
    const previous=await wait(interrupted.id);
    assert.equal(previous.plan.state,"interrupted",JSON.stringify(previous.plan));
    assert(previous.plan.error.includes("核对"));
    assert.equal((await api(path+"/send",midflight)).id,interrupted.id);
    assert.equal(calls.length,start+1);
    console.log("通过 在途退出后重启，不重复派发，恢复毫秒",Math.round(performance.now()-at));
  }
  const old=people[1].member_id;
  const legacy=await api(rooms,{project:pid,members:[{agent:"chatcoder",model:mids[0]}],default_mode:"relay",title:"旧会话"});
  const upgrade={contract_version:2,upgrade:true,expected_updated:legacy.updated,roster_rev:0,members:roster,lead_ref:"m0",default_strategy:"relay"};
  const upgraded=await api(rooms+"/"+legacy.id,upgrade,"PATCH");
  assert.equal(upgraded.contract_version,2);
  assert.equal(upgraded.title,"旧会话");
  await api(rooms+"/"+legacy.id,upgrade,"PATCH",409);
  await api(rooms+"/"+legacy.id,undefined,"DELETE");
  const change=async members=>api(path,{contract_version:2,members,roster_rev:room.roster_rev,lead_ref:members[0].member_id,default_strategy:"relay"},"PATCH");
  room=await change([{...people[2],display_name:"新丙"},people[0]]);
  room=await change([...room.members,roster[1]]);
  assert.notEqual(room.members.at(-1).member_id,old);
  assert.equal((await api(path)).rounds[0].jobs[2].display_name,"丙");
  console.log("通过 计划确认、依赖、停止、队列、移除重加与历史署名");
  if(process.env.COLLAB_MATRIX){
    for(const total of [1,4,8,16]){
      const group=Array.from({length:total},(_,i)=>({...roster[i%3],ref:"m"+i,display_name:"成员"+(i+1)}));
      const s=await api(rooms,{project:pid,contract_version:2,request_id:randomUUID(),members:group,lead_ref:"m0",default_strategy:"parallel"});
      const slot=rooms+"/"+s.id;
      const rows=[];
      for(const label of ["A","B","B","A"]){
        const start=performance.now(),count=calls.length;peak=0;
        const res=await api(slot+"/send",{contract_version:2,request_id:randomUUID(),roster_rev:s.roster_rev,generation:s.generation,prompt:"并发采样 "+label,
          strategy:"parallel",target_member_ids:s.members.map(m=>m.member_id),bindings:s.members.map(({member_id,binding_revision})=>({member_id,binding_revision}))});
        const sent=performance.now();
        let row;
        for(let n=0;n<200;n++){
          row=(await api(slot)).rounds.find(r=>r.id===res.id);
          if(row&&!row.running)break;
          await sleep(14);
        }
        assert.equal(row?.plan?.state,"completed",JSON.stringify(row?.jobs?.map(j=>j.error)));
        assert.equal(calls.length-count,total);
        assert(row.jobs.every(j=>j.state==="done"));
        const bytes=calls.slice(count).reduce((sum,c)=>sum+Buffer.byteLength(JSON.stringify(c.messages)),0);
        rows.push({label,acceptedMs:Math.round(sent-start),totalMs:Math.round(performance.now()-start),peak,calls:total,bytes});
      }
      console.log("并发验证",total,JSON.stringify(rows));
    }
  }
  if(process.env.COLLAB_UI_FIXTURE){
    console.log("联调",origin,root,room.id);
    const ui=spawn(process.env.COLLAB_UI_FIXTURE,["-X","utf8","frontend/tests/collab-v2.browser.py",origin],{windowsHide:true,stdio:"inherit"});
    const [code]=await once(ui,"exit");assert.equal(code,0);
  }
}
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{child?.kill();llm.close();llm.closeAllConnections();});
