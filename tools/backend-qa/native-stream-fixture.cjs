"use strict";
// DEC22 flow synthetic provider plan. No renderer changes, I/O, listeners or authorization actions.
const assert=require("node:assert/strict");
const PROMPT="本地合成提问：只读流式分组与一次固定文件变更";
const PATH="stream-added.md", WRITE="STREAM-FIXTURE-APPROVED-ONLY\n";
const PHASE=Object.freeze({
  INITIAL:"流式首行",
  WIDE:"流式长行",
  NEXT:"新行接续",
  JOIN:"工具后思考即时归入",
  TEXT_A:"顺序正文甲",
  THINK_B:"顺序思考乙",
  TEXT_C:"顺序正文丙",
});
const names=Array.from({length:25},(_,i)=>"stream-read-"+String(i+1).padStart(2,"0")+".md");
const markers=names.map((_,i)=>"STREAM-REAL-READ-"+String(i+1).padStart(2,"0"));
const call=(id,tool,args)=>Object.freeze({id,tool,args:Object.freeze(args)});
const read=Object.freeze(names.map((path,i)=>call("qa_stream_read_"+(i+1),"fs_read",{path,offset:1,limit:i===24?24:1})));
const WRITE_CALL=call("qa_stream_write_1","fs_write",{path:PATH,content:WRITE,mode:"overwrite"});
const providerGroups=[read.slice(0,16),read.slice(16),[WRITE_CALL]];
const valid=s=>Number.isSafeInteger(s)&&s>0;
function expectWriteClaim(d,sid){
  return !!d&&d.kind==="tool_call"&&d.tool===WRITE_CALL.tool&&d.session_id===sid&&d.is_subagent===false&&
    d.args?.path===PATH&&d.args?.mode==="overwrite"&&d.args?.content===WRITE&&Object.keys(d.args).length===3;
}
function event(delta,finish_reason=null){
  return "data: "+JSON.stringify({choices:[{index:0,delta,finish_reason}]})+"\n\n";
}
const done="data: [DONE]\n\n";
const tools=rows=>event({tool_calls:rows.map((call,index)=>({index,id:call.id,type:"function",
  function:{name:call.tool,arguments:JSON.stringify(call.args)}}))},"tool_calls");
function persona({gate}){
  assert.equal(typeof gate,"function");
  let step=0;
  async function* reply(q){
    assert(q?.stream===true&&Array.isArray(q.messages)&&Array.isArray(q.tools));
    assert(q.tools.some(s=>s.function?.name==="fs_read")&&q.tools.some(s=>s.function?.name==="fs_write"));
    assert.equal(q.messages.filter(m=>m.role==="user").at(-1)?.content,PROMPT);
    const index=step++;
    assert(index>=0&&index<=providerGroups.length,"超出合成模型轮次");
    if(index>0){
      const prior=providerGroups[index-1];
      const result=q.messages.slice(-prior.length);
      assert.deepEqual(result.map(m=>m.tool_call_id),prior.map(c=>c.id));
      for(const [i,m] of result.entries()){
        const c=prior[i];
        assert.equal(m.role,"tool");assert.equal(m.name,c.tool);
        assert(typeof m.content==="string"&&m.content.length<=40_000);
        if(c.tool==="fs_read"){
          const fileIndex=names.indexOf(c.args.path);
          assert(m.content.includes(markers[fileIndex]),"未收到真实夹具文件内容");
          if(fileIndex===24)assert(m.content.length>8192,"大输出分页样本不足");
        }else assert(m.content.includes(PATH)&&m.content.startsWith("已创建"),"未收到真实写入结果");
      }
    }
    if(index===0){
      assert.equal(q.messages.at(-1).role,"user");
      yield event({reasoning_content:PHASE.INITIAL});
      await gate("natural-short-line");
      yield event({reasoning_content:PHASE.WIDE+"宽度追踪".repeat(240)});
      await gate("natural-horizontal");
      yield event({reasoning_content:"\n"+PHASE.NEXT});
      await gate("natural-vertical");
    }
    if(index===2){
      yield event({reasoning_content:PHASE.JOIN});
      await gate("live-thinking-joins-tools");
    }
    if(index<providerGroups.length){yield tools(providerGroups[index]);yield done;return;}
    await gate("recorded-before-terminal-card-hidden");
    yield event({content:PHASE.TEXT_A});
    await gate("real-first-text");
    yield event({reasoning_content:PHASE.THINK_B});
    await gate("real-interleaved-thought");
    yield event({content:PHASE.TEXT_C});
    await gate("real-final-text-after-thought");
    yield event({},"stop");yield done;
  }
  return {reply,complete:()=>step===4};
}
const files=()=>Object.fromEntries(names.map((name,i)=>[name,i===24
  ? Array.from({length:24},(_,x)=>markers[i]+" "+("large bounded fixture "+x+" ").repeat(20)).join("\n")+"\n"
  : markers[i]+"\n"]));

const single=(rows,description)=>{assert.equal(rows.length,1,description);return rows[0];};
const unique=a=>new Set(a).size===a.length;
function manifestPath({sid,pid,tid}){
  assert([sid,pid,tid].every(valid));
  return "/api/turns/"+tid+"/changes/saved-call?scope=turn_manifest&session_id="+sid+"&project_id="+pid;
}
function verifyMotion(samples){
  assert.equal(samples?.normalMotion,true,"系统减少动效时不能声称横纵动画通过");
  for(const a of [samples.x,samples.y])assert(Array.isArray(a)&&a.length>=2&&a.length<=64&&a.every(Number.isFinite));
  assert.equal(samples.overflow,true,"横移动画必须来自真实截断行");
  assert(samples.x.some(x=>x< -2)&&Math.max(...samples.x)-Math.min(...samples.x)>1,"未观察到真实横向移动");
  assert(samples.y.some(y=>y< -1)&&Math.max(...samples.y)-Math.min(...samples.y)>1,"未观察到真实换行动画");
}
// Adapter inputs must be actual isolated renderer/CDP/HTTP observations. This code never creates a WebSocket
// frame, changes DOM state, approves a tool, or reports a result absent those observations.
function prove({sid,pid,tid,frames,history,manifest,ui,provider}){
  assert([sid,pid,tid].every(valid)&&frames.length<=512&&provider.complete());
  const received=frames.filter(e=>!e.replay&&!e.payload?.replay);
  const scoped=received.filter(e=>e.payload?.session_id===sid);
  const turn=scoped.filter(e=>e.payload?.turn_id===tid||e.payload?.msg?.turn_id===tid);
  const started=single(turn.filter(e=>e.event==="turn.started"),"独立真实开始");
  const terminal=single(turn.filter(e=>e.event==="turn.completed"),"独立真实终态");
  const requests=scoped.filter(e=>e.event==="approval.request");
  const request=single(requests,"只允许一个写入申请");
  assert(expectWriteClaim(request.payload.detail,sid));
  const aid=request.payload.approval_id;
  assert(typeof aid==="string"&&/^ap_[0-9a-f]{32}$/.test(aid));
  single(received.filter(e=>e.event==="ack"&&e.payload?.ref===aid&&e.payload?.resolved===true),"真实写入确认");
  const allow=single(scoped.filter(e=>e.event==="approval.response"&&e.payload.approval_id===aid),"真实写入决定");
  assert.equal(allow.payload.approved,true);
  assert.deepEqual(ui.approvals,[{id:aid,approved:true,remember:false,scope:"session"}],"必须从候选 UI 观察到仅允许本次");
  const emitCall=turn.filter(e=>e.event==="tool.call"),emitResult=turn.filter(e=>e.event==="tool.result");
  const expected=[...read,WRITE_CALL];
  assert.equal(emitCall.length,expected.length);
  assert.equal(emitResult.length,expected.length);
  const expectedNames=expected.map(c=>c.tool);
  assert.deepEqual(emitCall.map(e=>e.payload.tool),expectedNames);
  assert.deepEqual(emitResult.map(e=>e.payload.tool),expectedNames);
  assert(unique(emitCall.map(e=>e.payload.call_key)),"工具 occurrence 重复");
  // Actual REST pages of the same turn, oldest page last. Compact status alone is not historical proof.
  assert(Array.isArray(history)&&history.length>=2&&history.length<=12);
  const archived=[];
  for(const [i,item] of history.entries()){
    assert.equal(item.before??null,i?history[i-1].response.before_id:null);
    assert(i===0||history[i-1].response.has_before);
    assert(item.response.items.every((m,j,rows)=>valid(m.id)&&(!j||rows[j-1].id<m.id)&&m.session_id===sid&&m.thread_id==null));
    archived.push(...item.response.items.filter(m=>m.turn_id===tid));
  }
  assert(unique(archived.map(m=>m.id)));
  assert.equal(history.at(-1).response.has_before,false);
  const toolRows=archived.filter(m=>["tool_call","tool_result"].includes(m.msg_type));
  assert.equal(toolRows.length,2*expected.length);
  const pairs=[];
  for(const [i,c] of expected.entries()){
    const a=emitCall[i],b=emitResult[i],k=a.payload.call_key;
    assert(typeof k==="string"&&k&&b.payload.call_key===k&&b.payload.ok===true);
    assert([a.seq,b.seq,terminal.seq].every(valid)&&a.seq<b.seq&&b.seq<terminal.seq);
    if(i>0)assert(emitResult[i-1].seq<a.seq,"后一个调用提前摆到了前一个结果之前");
    const match=type=>single(toolRows.filter(m=>m.msg_type===type&&m.content?.call_key===k),"归档 "+type);
    const am=match("tool_call"),bm=match("tool_result");
    assert(am.id<bm.id&&am.content.tool===c.tool&&bm.content.tool===c.tool&&bm.content.ok===true);
    assert(am.sender_type==="agent"&&bm.sender_type==="agent"&&am.content.args?.path===c.args.path);
    for(const m of [am,bm]){
      const ws=single(turn.filter(e=>e.event==="message.created"&&e.payload.msg?.id===m.id),"归档消息 WS");
      assert(valid(ws.seq)&&b.seq<ws.seq&&ws.seq<terminal.seq);
      assert(ws.payload.msg.content?.call_key===k&&ws.payload.msg.msg_type===m.msg_type);
    }
    if(c.tool==="fs_write"){
      assert([request.seq,allow.seq].every(valid)&&a.seq<request.seq&&request.seq<allow.seq&&allow.seq<b.seq);
      const change=single(turn.filter(e=>e.event==="file.change"&&e.payload.call_key===k),"独立文件记录事件");
      assert(allow.seq<change.seq&&change.seq<b.seq&&change.payload.change_recorded===true);
      assert(change.payload.path===PATH&&bm.content.change_recorded===true);
    }else assert(bm.content.output.includes(markers[i]));
    pairs.push({callMessageId:am.id,resultMessageId:bm.id});
  }
  // Deltas are not durable and may lack seq: compare the actual received tape order, not synthesized indices.
  const startAt=received.indexOf(started),endAt=received.indexOf(terminal),agent=emitCall[0].payload.agent_id;
  assert(valid(agent)&&startAt>=0&&startAt<endAt);
  const delta=(kind,text)=>{
    const e=single(received.slice(startAt+1,endAt).filter(x=>x.event===kind&&x.payload?.session_id===sid&&
      x.payload.agent_id===agent&&(x.payload.turn_id==null||x.payload.turn_id===tid)&&x.payload.delta===text),"未得到唯一的原始 "+text);
    return received.indexOf(e);
  };
  const join=delta("thinking.delta",PHASE.JOIN);
  assert(received.indexOf(emitResult[24])<join&&join<received.indexOf(emitCall[25]));
  const ordinal=[delta("token.delta",PHASE.TEXT_A),delta("thinking.delta",PHASE.THINK_B),delta("token.delta",PHASE.TEXT_C)];
  assert(ordinal[0]<ordinal[1]&&ordinal[1]<ordinal[2],"实时序不同，原样失败，不重排证据");
  assert.deepEqual(ui.interleavedOrder,[PHASE.TEXT_A,PHASE.THINK_B,PHASE.TEXT_C]);
  assert.equal(ui.liveJoin?.running,true);
  assert.equal(ui.liveJoin?.groupCollapsed,true);
  assert.equal(ui.liveJoin?.ownerCount,1);
  assert.equal(ui.liveJoin?.detachedCount,0);
  verifyMotion(ui.motion);
  assert.deepEqual(ui.cluster?.pageLeafCounts,[24,1]);
  assert.equal(ui.cluster?.lastRenderedResultId,pairs[24].resultMessageId);
  assert(ui.output?.firstChars>0&&ui.output.firstChars<=8193&&ui.output.secondChars>0&&ui.output.secondChars<=8193);
  assert.equal(ui.output?.messageId,pairs[24].resultMessageId);
  assert.equal(ui.change?.hiddenWhileRecorded,true);
  assert.equal(ui.change?.defaultCollapsed,true);
  assert.equal(ui.change?.rendererPath,manifestPath({sid,pid,tid}));
  assert.equal(ui.change?.rendererStatus,200);
  assert.deepEqual(ui.change?.expandedFiles,[{path:PATH,label:"新增"}]);
  assert.deepEqual(manifest,{kind:"saved-turn-changes-v1",turn_id:tid,session_id:sid,project_id:pid,complete:true,
    unrecorded:false,record_count:1,files:[{path:PATH,action:"added"}]});
  return {kind:"native-stream-synthetic-evidence-v1",sid,pid,tid,readOccurrences:read.length,writeOccurrences:1,pairs,
    checks:{collapsedHorizontal:true,collapsedVertical:true,liveThoughtHasOneOwner:true,actualFrameOrder:true,
      exactArchivedPages:history.length,visibleToolPages:[24,1],rawOutputPaginated:true,
      reportedAddedOnlyAfterTerminal:true,releaseInstall:false,olderViewportScroll:false,deleted:false,modified:false}};
}

module.exports={persona,files,expectWriteClaim,manifestPath,prove,PHASE,prompt:PROMPT,outputPath:PATH,outputContents:WRITE,
  read,write:WRITE_CALL};
