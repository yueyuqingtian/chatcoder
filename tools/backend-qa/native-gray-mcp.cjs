"use strict";
// #18 future empty-profile QA helper. No CLI, listener, network, data access, or approval dispatch.
const assert = require("node:assert/strict");
const TOOL = "mcp_grayfixture_fixed_evidence";
const RAW = "fixed_evidence";
const MARKER = "CHATCODER_GRAY_FIXTURE_V1:MCP_FIXED_EVIDENCE";
const DENIED = "用户拒绝了此次工具调用";
const MODES = Object.freeze({
  deny: {prompt:"合成 MCP 取证：拒绝这一轮",callId:"gray_mcp_deny_1",approved:false,final:"合成拒绝回执已收到"},
  allow: {prompt:"合成 MCP 取证：仅测试本次允许",callId:"gray_mcp_allow_1",approved:true,final:"合成 MCP 回执已收到"},
});
const pos = n => Number.isSafeInteger(n)&&n>0;
const row = mode => {assert(Object.hasOwn(MODES,mode),"未知合成场景");return MODES[mode];};
function config(endpoint){
  assert(typeof endpoint==="string"&&/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/mcp$/.test(endpoint),"只接受实际合成回环地址");
  const {port}=new URL(endpoint);
  assert(Number(port)>=1024&&Number(port)<=65535,"需要高位回环端口");
  return {name:"grayfixture",display_name:"Synthetic MCP fixture",source:"manual",transport:"http",url:endpoint,is_active:true,args:[]};
}
function event(step){
  return "data: "+JSON.stringify({choices:[{index:0,...step}]})+"\n\ndata: [DONE]\n\n";
}
function modelCase(mode){
  const spec=row(mode);let phase=0;
  const handle=q=>{
    assert(q?.stream===true&&Array.isArray(q.tools)&&Array.isArray(q.messages),"实际模型请求缺工具集");
    const mcp=q.tools.filter(t=>t?.function?.name?.startsWith("mcp_"));
    assert.deepEqual(mcp.map(t=>t.function.name),[TOOL]);
    assert.deepEqual(mcp[0].function.parameters,{type:"object",properties:{},additionalProperties:false});
    assert.equal(q.messages.filter(m=>m.role==="user").at(-1)?.content,spec.prompt,"超出合成提示范围");
    const latest=q.messages.at(-1);
    if(phase===0){
      assert.equal(latest?.role,"user");
      phase=1;
      return event({delta:{tool_calls:[{index:0,id:spec.callId,type:"function",function:{name:TOOL,arguments:"{}"}}]},finish_reason:"tool_calls"});
    }
    assert.equal(phase,1,"模型请求重复");
    const pair=q.messages.at(-2)?.tool_calls;
    assert.equal(pair?.length,1);
    assert.equal(pair[0].id,spec.callId);
    assert.equal(pair[0].function.name,TOOL);
    assert.equal(latest?.role,"tool");
    assert.equal(latest.tool_call_id,spec.callId);
    assert.equal(latest.name,TOOL);
    assert.equal(latest.content,spec.approved?MARKER:DENIED);
    phase=2;
    // The ordinary reply never contains the MCP fixture marker.
    return event({delta:{content:spec.final},finish_reason:"stop"});
  };
  return {prompt:spec.prompt,handle,finished:()=>phase===2};
}
// Caller captures only the exact live session WS and measured fixture method counts.
// observedUi is from the real rendered isolated workspace, not a substitute for it.
function prove({mode,session,turn,events,messages,counters,observedUi,provider}){
  const spec=row(mode);assert(pos(session)&&pos(turn)&&provider.finished());
  const singleton=(items,label)=>{assert.equal(items.length,1,label);return items[0];};
  const scoped=events.filter(e=>e?.payload?.session_id===session&&!e.replay&&!e.payload.replay);
  const select=(kind,filter)=>singleton(scoped.filter(e=>e.event===kind&&filter(e.payload)),kind);
  const call=select("tool.call",p=>p.turn_id===turn&&p.tool===TOOL);
  assert(typeof call.payload.call_key==="string"&&call.payload.call_key.length>0);
  const result=select("tool.result",p=>p.turn_id===turn&&p.tool===TOOL);
  assert.equal(result.payload.call_key,call.payload.call_key);
  const request=select("approval.request",p=>p.detail?.kind==="tool_call"&&p.detail?.tool===TOOL&&p.detail?.session_id===session);
  const id=request.payload.approval_id;assert(typeof id==="string"&&/^ap_[0-9a-f]{32}$/.test(id));
  const decision=select("approval.response",p=>p.approval_id===id);
  singleton(events.filter(e=>e?.event==="ack"&&e.payload?.ref===id&&e.payload?.resolved===true),"审批确认");
  assert.equal(decision.payload.approved,spec.approved);
  assert([call,request,decision,result].every(e=>pos(e.seq)));
  assert(call.seq<request.seq&&request.seq<decision.seq&&decision.seq<result.seq);
  assert.equal(result.payload.ok,spec.approved);
  assert.equal(result.payload.output_preview,spec.approved?MARKER:DENIED);
  const refs=messages.filter(m=>m.session_id===session&&m.turn_id===turn&&m.thread_id===null&&m.sender_type==="agent"&&m.content?.tool===TOOL);
  const savedCall=singleton(refs.filter(m=>m.msg_type==="tool_call"),"完整归档调用");
  const savedReply=singleton(refs.filter(m=>m.msg_type==="tool_result"),"完整归档结果");
  assert(pos(savedCall.id)&&pos(savedReply.id)&&savedCall.id<savedReply.id);
  assert.equal(savedCall.content.call_key,call.payload.call_key);
  assert.equal(savedReply.content.call_key,call.payload.call_key);
  assert.equal(savedReply.content.ok,spec.approved);
  if(spec.approved){
    assert.equal(savedReply.content.output,MARKER);
    assert.equal(savedReply.content.data?.mcp_server,"grayfixture");
    assert.equal(savedReply.content.data?.tool,RAW);
  }else assert.equal(savedReply.content.error,DENIED);
  assert(pos(counters.before.lists));
  assert.equal(counters.before.calls,0);
  assert.equal(counters.before.errors,0);
  assert(Number.isSafeInteger(counters.after.lists)&&counters.after.lists>=counters.before.lists);
  assert.equal(counters.after.calls,spec.approved?1:0);
  assert.equal(counters.after.errors,0);
  assert.equal(observedUi.sameTurn,true);
  assert.equal(observedUi.explicitOnce,spec.approved);
  if(spec.approved)assert.equal(observedUi.resultMessageId,savedReply.id);
  else assert.equal(observedUi.deniedIndicator,true);
  return {kind:"native-gray-mcp-evidence-v1",lane:"ordinary Agent / HTTP synthetic",mode,session,turn,
    callMessageId:savedCall.id,resultMessageId:savedReply.id,toolsListCount:counters.after.lists,
    toolsCallCount:counters.after.calls,callSeq:call.seq,requestSeq:request.seq,decisionSeq:decision.seq,resultSeq:result.seq};
}
module.exports={config,modelCase,prove};
