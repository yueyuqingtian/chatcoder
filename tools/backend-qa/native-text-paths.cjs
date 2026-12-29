"use strict";
// 桌面外部驱动：仅用应用 API 创建项目和工作流；不用 SQL 填充步骤，不连接外部模型。
const assert = require("node:assert/strict");
const {WebSocket} = require("undici");
const {setTimeout:delay}=require("node:timers/promises");
const {performance}=require("node:perf_hooks");

async function wait(check,stage) {
  const deadline=performance.now()+12500;
  do {
    const value=await check();
    if(value)return value;
    await delay(15);
  } while(performance.now()<deadline);
  throw Error("deadline: "+stage);
}
async function events(port,sid,auth,run) {
  const tape=[];
  const ws=new WebSocket("ws://127.0.0.1:"+port+"/ws/sessions/"+sid,{headers:auth()});
  let error=false;
  ws.onmessage=event=>tape.push(JSON.parse(event.data));
  ws.onerror=()=>{error=true;};
  try {
    await wait(()=>{assert(!error,"WS connection rejected");return ws.readyState===WebSocket.OPEN;},"open");
    const send=(event,payload)=>ws.send(JSON.stringify({event,payload}));
    const seen=event=>wait(()=>tape.find(e=>e.event===event),event);
    send("sync.request",{last_seq:0});
    const sync=await seen("sync.response");
    assert.equal(sync.payload.reset_required,false);
    tape.length=0;
    return await run({tape,send,seen});
  }finally{ws.close();}
}

function textPaths() {
  const captured=[];
  let live=0,peak=0,cancellations=0,held;
  const note="只保留已经公开的部分";
  const checkPayload=async(q,res)=>{
    if(q.messages.at(-1).content==="QA-CANCEL") {
      cancellations++;
      res.writeHead(200,{"content-type":"text/event-stream"});
      res.write('data: {"choices":[{"delta":{"reasoning_content":"并非公开正文"}}]}\n\n');
      res.write("data: "+JSON.stringify({choices:[{delta:{content:note}}]})+"\n\n");
      const finish=()=>{if(!res.destroyed)res.end("data: [DONE]\n\n")};
      const fallback=setTimeout(finish,7000);
      held=()=>{clearTimeout(fallback);finish();};
      res.once("close",()=>clearTimeout(fallback));
      return true;
    }
    if(!q.messages[1]?.content?.startsWith('{"goal"')) return false;
    assert(!q.tools,"unexpected tool request");
    const source=JSON.parse(q.messages[1].content);
    assert(q.stream && source.task);
    captured.push(source);
    live++;peak=Math.max(peak,live);
    try{
      const label=source.task.match(/方向 ([ABC])/)?.[1];
      const text=label?"要点 "+label+"，只读。":"综合三路";
      await delay(label==="A"?120:label==="C"?30:70);
      res.writeHead(200,{"content-type":"application/json"});
      res.end(JSON.stringify({choices:[{message:{content:text},finish_reason:"stop"}],
        usage:{prompt_tokens:9,completion_tokens:7}}));
    }finally{live--;}
    return true;
  };
  async function run({port,api,request,auth,project,model,stats}) {
    const session=async title=>(await api("POST","sessions",{title,project_id:project,model_id:model})).id;
    const results={};
    for(const mode of ["http","session","ws"]) {
      const sid=await session("取消部分结果 "+mode);
      await events(port,sid,auth,async({tape,send,seen})=>{
        const started=await api("POST","turns",{session_id:sid,content:"QA-CANCEL"});
        const tid=started.id;
        const partial=await seen("token.delta");
        assert.equal(partial.payload.delta,note);
        await request("POST","/api/turns",{session_id:sid,content:"切勿开始"},409);
        const t=performance.now();
        try {
          if(mode==="http") assert((await api("POST","turns/"+tid+"/cancel?source=main")).ok);
          if(mode==="session") assert.equal((await api("POST","sessions/"+sid+"/stop")).turns,1);
          if(mode==="ws") {
            send("cancel",{turn_id:tid});
            const ack=await seen("ack");assert.equal(ack.payload.ok,true);
          }
          await seen("session.completed");
          const elapsed=performance.now()-t;
          const labels=tape.map(e=>e.event).filter(x=>x!=="ack");
          assert.deepEqual(labels.slice(-3),["turn.updated","turn.interrupted","session.completed"]);
          assert.deepEqual(tape.filter(e=>e.event==="token.delta").map(e=>e.payload.delta),[note]);
          const route="turns/sessions/"+sid;
          const records=await api("GET",route+"/messages");
          const text=records.filter(r=>r.msg_type==="text"&&r.sender_type==="agent");
          assert.deepEqual(text.map(r=>r.content.text),[note]);
          assert.equal((await api("GET",route))[0].status,"cancelled");
          assert.equal(started.user_message_id,records[0].id);
          results[mode]={events:labels.length,interruptMs:Math.round(elapsed*10)/10};
        }finally{held?.();}
      });
    }
    assert.equal(cancellations,3);
    stats.interrupted=results;
    const sid=await session("工作流三路汇总");
    await api("PUT","settings/global",{workflow_isolation_default:"shared",
      workflow_max_concurrent_global:3,workflow_max_concurrent_per_session:3,
      workflow_max_parallel_nodes_per_flow:1});
    const draft=await api("POST","sessions/"+sid+"/workflows/draft",{preset:"parallel_research"});
    assert.equal(draft.run.status,"draft");
    const route="workflows/"+draft.run.id;
    const offset=draft.run.last_seq;
    await events(port,sid,auth,async({tape})=>{
      const first=await api("POST",route+"/start",{});
      assert.equal(first.run.status,"running");
      await request("POST","/api/"+route+"/start",{},409);
      const result=await wait(async()=>{
        const data=await api("GET",route);
        if(data.run.status==="failed") throw Error("native workflow failed");
        return data.run.status==="done"?data:null;
      },"workflow.done");
      assert.equal(result.run.token_used,64);
      assert.equal(result.flows.length,4);
      assert.equal(result.flows[3].nodes[0].output.summary,"综合三路");
      assert.equal(captured.length,4);
      assert(peak>=2);
      assert(captured.slice(0,3).every(row=>row.inputs.length===0));
      const input=captured[3].inputs;
      assert.deepEqual(input.map(x=>x.flow),["research_a","research_b","research_c"]);
      assert.deepEqual(input.map(x=>x.output.summary),["要点 A，只读。","要点 B，只读。","要点 C，只读。"]);
      const persisted=await api("GET",route+"/events?after_seq="+offset);
      assert.equal(persisted.length,result.run.last_seq-offset);
      const changes=()=>tape.filter(e=>e.payload.run_id===draft.run.id);
      await wait(()=>changes().length>=persisted.length,"workflow ws replay");
      assert.deepEqual(changes().map(e=>[e.event,e.payload.run_seq]),persisted.map(e=>[e.type,e.seq]));
      assert(tape.every(e=>!["token.delta","message.created"].includes(e.event)));
      assert.deepEqual(persisted.map(e=>e.seq),persisted.map((_,i)=>i+offset+1));
      const attempts=await api("GET",route+"/nodes/synthesis/summarize/attempts");
      assert.equal(attempts.length,1);
      assert.equal(attempts[0].status,"done");
      stats.workflow={eventCount:persisted.length,calls:captured.length,peak,upstream:input.length,
        usage:result.run.token_used};
    });
    return async()=>{
      const reopened=await api("GET",route);
      assert.equal(reopened.run.status,"done");
      assert.equal(reopened.flows[3].nodes[0].output.summary,"综合三路");
      assert.equal(captured.length,4);
      stats.workflow.reopened=true;
    };
  }
  return {checkPayload,run};
}
module.exports=textPaths;

module.exports.events=events;
