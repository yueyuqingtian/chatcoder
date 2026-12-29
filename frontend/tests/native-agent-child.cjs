"use strict";
// #18 ordinary-child synthetic protocol. Pure assertions and output generation, no runtime IO.
const assert=require("node:assert/strict");
const {createHash}=require("node:crypto");
const digest=v=>createHash("sha256").update(v).digest("hex");
const positive=v=>Number.isSafeInteger(v)&&v>0;
const whitelist=["fs_list","fs_read"];
const childPrompt="合成子代理：查看隔离夹具中的一份源码记录";
const parentPrompt="本地合成提问（普通子代理只读验证）";
const parentId="qa_parent_spawn_1";
const fixtureName="child-fixture.md";
const batches=[
  [
    {id:"qa_child_list_1",tool:"fs_list",args:{path:"."},label:"fs_list",state:"succeeded"},
    {id:"qa_child_read_1",tool:"fs_read",args:{path:fixtureName,offset:2,limit:1},label:"fs_read",state:"succeeded"}
  ],
  [
    {id:"qa_child_no_shell",tool:"terminal_exec",args:{},label:"unsupported",state:"denied"},
    {id:"qa_child_no_write",tool:"fs_write",args:{},label:"unsupported",state:"denied"},
    {id:"qa_child_read_limit",tool:"fs_read",args:{path:fixtureName,limit:121},label:"fs_read",state:"denied"}
  ]
];
const calls=batches.flat();
const toCall=(c,index)=>({index,id:c.id,type:"function",function:{name:c.tool,arguments:JSON.stringify(c.args)}});
const reply=(delta,finish_reason)=>"data: "+JSON.stringify({choices:[{index:0,delta,finish_reason}]})+"\n\ndata: [DONE]\n\n";
function contract({marker,waitUntilChildCommitted}){
  assert(typeof waitUntilChildCommitted==="function");
  assert(typeof marker==="string"&&/^GRAY-CHILD-[A-F0-9]{24}$/.test(marker));
  let parents=0,children=0,reportedAgent=0;
  function prior(q,step){
    const tail=q.messages.slice(-step.length);
    assert.equal(tail.length,step.length);
    for(let i=0;i<tail.length;i++){
      assert.equal(tail[i].role,"tool");
      assert.equal(tail[i].tool_call_id,step[i].id);
      assert.equal(tail[i].name,step[i].tool);
      assert.equal(typeof tail[i].content,"string");
    }
    if(step===batches[0]){
      assert(tail[0].content.split(/\r?\n/).includes(fixtureName),"目录列表不是实际夹具");
      assert.equal(tail[1].content,"2: "+marker+"\n","不是本轮合成文件的实际指定行");
    }else assert(tail.every(r=>r.content==="未授予此工具或参数超出项目只读范围"),"未收到真实拒绝回执");
  }
  async function handle(q){
    assert(q?.stream===true&&Array.isArray(q.messages)&&Array.isArray(q.tools));
    const names=q.tools.map(t=>t.function?.name).sort();
    const text=q.messages.filter(x=>x.role==="user").at(-1)?.content;
    if(text===childPrompt){
      assert.deepEqual(names,whitelist,"子代理工具并非确切的只读白名单");
      assert(q.messages[0]?.content?.includes("没有 Shell、写入或网络工具"));
      const phase=children++;
      if(phase===0){
        assert(!q.messages.some(m=>m.role==="tool"||typeof m.content==="string"&&m.content.includes(marker)));
        return reply({tool_calls:batches[0].map(toCall)},"tool_calls");
      }
      if(phase===1){
        prior(q,batches[0]);
        return reply({tool_calls:batches[1].map(toCall)},"tool_calls");
      }
      assert.equal(phase,2,"子代理重复模型调用");
      prior(q,batches[1]);
      return reply({content:"合成子代理完成：两项只读成功，三项未授权或超范围请求均被拒绝"},"stop");
    }
    assert.equal(text,parentPrompt,"出现非本轮父/子合成提示");
    assert(whitelist.every(n=>names.includes(n))&&names.includes("spawn_subagent"));
    const phase=parents++;
    if(phase===0){
      assert(q.messages.at(-1).role==="user");
      return reply({tool_calls:[toCall({id:parentId,tool:"spawn_subagent",args:{
        name:"只读合成子代理",role:"fixture-reader",mode:"readonly",prompt:childPrompt
      }},0)]},"tool_calls");
    }
    assert.equal(phase,1,"父模型重复调用");
    const last=q.messages.at(-1);
    assert.equal(last.role,"tool");assert.equal(last.tool_call_id,parentId);assert.equal(last.name,"spawn_subagent");
    const aid=Number(/^已派发子代理 #(\d+)。/.exec(last.content)?.[1]);
    assert(positive(aid));reportedAgent=aid;
    // Holding the second parent response is essential: tool adoption checks the real parent is still running.
    await waitUntilChildCommitted(aid);
    assert.equal(children,3);
    return reply({content:"合成父轮完成：已核对普通子代理只读回执"},"stop");
  }
  return {handle,childStarted:()=>children>0,complete:()=>parents===2&&children===3,agent:()=>reportedAgent,parentPrompt,childPrompt,fixtureName,
    insideDocument:"fixture line one\n"+marker+"\nfixture line three\n"};
}
const single=(a,why)=>{assert.equal(a.length,1,why);return a[0];};
function guardApproval(events,{session,turn}){
  assert(positive(session)&&positive(turn));
  const mine=e=>e?.payload?.session_id===session&&!e.replay&&!e.payload.replay;
  const call=single(events.filter(e=>mine(e)&&e.event==="tool.call"&&e.payload.turn_id===turn&&e.payload.tool==="spawn_subagent"),"唯一实际父调用");
  const request=single(events.filter(e=>mine(e)&&e.event==="approval.request"),"唯一待批");
  const p=request.payload, d=p.detail;
  assert(p?.approval_id&&/^ap_[0-9a-f]{32}$/.test(p.approval_id));
  assert(positive(call.seq)&&positive(request.seq)&&call.seq<request.seq);
  assert.equal(d.kind,"tool_call");assert.equal(d.tool,"spawn_subagent");assert.equal(d.session_id,session);
  assert.equal(d.is_subagent,false);
  assert.deepEqual(d.args,{name:"只读合成子代理",role:"fixture-reader",mode:"readonly",prompt:childPrompt});
  assert(!events.some(e=>mine(e)&&e.event==="subagent.pending"),"未经明确批准不得启动子代理");
  return p.approval_id;
}
function prove({events,session,turn,aid,approvalId,roster,page,mainPage,siblingRoster,provider}){
  assert(positive(session)&&positive(turn)&&positive(aid)&&provider.complete()&&provider.agent()===aid);
  const mine=events.filter(e=>e?.payload?.session_id===session&&!e.replay&&!e.payload.replay);
  const approval=single(mine.filter(e=>e.event==="approval.response"&&e.payload.approval_id===approvalId),"同会话明确决定");
  assert.equal(approval.payload.approved,true);
  single(events.filter(e=>e?.event==="ack"&&e.payload?.ref===approvalId&&e.payload?.resolved===true),"同会话确认");
  const pending=single(mine.filter(e=>e.event==="subagent.pending"&&e.payload.turn_id===turn),"唯一子派发");
  assert.equal(pending.payload.agent_id,aid);assert.deepEqual([...pending.payload.offered_tools].sort(),whitelist);
  const done=single(mine.filter(e=>e.event==="subagent.wakeup"&&e.payload.turn_id===turn&&e.payload.agent_id===aid),"实际子终态事件");
  assert.equal(done.payload.status,"completed");assert.equal(done.payload.error,null);
  assert(positive(approval.seq)&&approval.seq<pending.seq&&pending.seq<done.seq);
  const entry=single(roster.filter(r=>r.agent_id===aid&&r.turn_id===turn),"实际只读 roster");
  assert.equal(entry.status,"completed");assert.equal(entry.subagent_mode,"readonly");assert(entry.workflow==null);
  assert.equal(siblingRoster.length,0,"无关合成会话不应包含子代理");
  assert(page.items.length>=calls.length*2&&page.items.every(m=>m.session_id===session&&m.thread_id===aid));
  const tool=m=>m?.msg_type==="tool_call"||m?.msg_type==="tool_result";
  const child=page.items.filter(tool);
  assert.equal(child.length,calls.length*2);
  assert(!mainPage.items.some(m=>m.thread_id===aid||String(m.content?.call_key??"").startsWith("child:")));
  const eventsFor=mine.filter(e=>e.event==="message.created"&&e.payload.thread_id===aid&&tool(e.payload.msg));
  assert.equal(eventsFor.length,calls.length*2);
  const records=[];
  for(const c of calls){
    const pair=child.filter(m=>m.content?.provider_call_id_digest===digest(c.id));
    const a=single(pair.filter(m=>m.msg_type==="tool_call"),"已提交子调用");
    const b=single(pair.filter(m=>m.msg_type==="tool_result"),"已提交子结果");
    assert.equal(a.content.state,"requested");assert.equal(b.content.state,c.state);
    assert.equal(b.content.ok,c.state==="succeeded");
    const key=a.content.call_key;
    assert.equal(key,b.content.call_key);assert(key.startsWith("child:"+aid+":"+turn+":"));assert(key.endsWith(":"+digest(c.id)));
    assert(positive(a.id)&&positive(b.id)&&a.id<b.id);
    const linked=[a,b].map(row=>{
      assert.equal(row.turn_id,turn);assert.equal(row.sender_id,aid);assert.equal(row.sender_type,"agent");
      assert.equal(row.content.agent_id,aid);assert.equal(row.content.tool,c.label);assert.equal(row.content.id_source,"provider");
      assert(!Object.hasOwn(row.content,"args")&&!Object.hasOwn(row.content,"path"),"持久 trace 不该存工具路径/原参数");
      const ws=single(eventsFor.filter(e=>e.payload.msg?.id===row.id),"已提交消息须有实际 WS");
      assert.equal(ws.payload.turn_id,turn);assert.equal(ws.payload.agent_id,aid);assert.equal(ws.payload.is_subagent,true);
      assert.deepEqual(ws.payload.msg,row);return ws.seq;
    });
    assert(positive(linked[0])&&pending.seq<linked[0]&&linked[0]<linked[1]&&linked[1]<done.seq);
    records.push({displayTool:c.label,case:c.id,callMessageId:a.id,resultMessageId:b.id,callSeq:linked[0],resultSeq:linked[1],status:c.state});
  }
  assert.equal(new Set(records.map(x=>x.callMessageId)).size,calls.length);
  return {kind:"ordinary-child-synthetic-v1",session,turn,child:aid,receiptCount:records.length,records,uiVerified:false};
}
module.exports={contract,guardApproval,prove};
