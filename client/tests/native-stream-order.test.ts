/** 原生会话事件顺序；无 UI、网络、持久化和模拟授权。 */
import assert from "node:assert/strict";
import { createStreamReducer, mergeHistoryTurns } from "../../frontend/src/native-stream/stream";
import { retrySource,collectRows } from "../../frontend/src/native-stream/records";
import type { NativeTranscriptModel } from "../../frontend/src/native-stream/types";

const s:NativeTranscriptModel={
  sessionId:30,messages:[],turns:[],live:"",thinking:"",running:false,loading:false,more:false,
  onEarlier:()=>{},onAction:()=>{},
};
let writes=0,threads=0,refreshes=0;
const r=createStreamReducer({
  read:()=>s,write:patch=>{writes++;Object.assign(s,patch);},
  thread:()=>{threads++;},refresh:()=>{refreshes++;},
});
const owner={session_id:30,turn_id:42};
const newestFirst=[3,2,1].map(id=>({id,session_id:30,status:"running"})) as NativeTranscriptModel["turns"];
assert.deepEqual(mergeHistoryTurns([],newestFirst).map(t=>t.id),[1,2,3]);
const mergedOrder=mergeHistoryTurns([{...newestFirst[0],status:"completed"}],newestFirst);
assert.equal(mergedOrder.at(-1)?.status,"completed");
assert.deepEqual(newestFirst.map(t=>t.id),[3,2,1]);
const call={...owner,call_key:"one",tool:"fs_read"};
function send(event:string,payload:Record<string,unknown>,seq=0,replay=false){ r.receive({event,payload,seq,replay}); }
function archive(id:number,type:string,text:string,extra:Record<string,unknown>={}){
  send("message.created",{msg:{...owner,id,sender_type:"agent",sender_id:1,msg_type:type,content:{text},...extra}});
}
send("turn.started",owner);
const at=writes;
for (let n=0;n<50;n++)send("token.delta",{...owner,delta:String(n%10)},n+1);
send("token.delta",{...owner,delta:"重复"},7);
send("token.delta",{...owner,delta:"重放"},52,true);
send("token.delta",{...owner,delta:"别的线程",thread_id:4});
send("token.delta",{...owner,delta:"外部会话",session_id:31});
send("thinking.delta",{...owner,delta:"过程"});
send("tool.call",call);
send("tool.output",{...call,chunk:"第一段"});
send("tool.output",{...call,chunk:"第二段"});
for (let n=0;n<84;n++) send("tool.result",{...call,output_preview:"QA"+n,ok:true});
assert.equal(writes,at);
r.flush();
assert.equal(writes,at+1);
assert.equal(threads,1);
assert.equal(s.live,"0123456789".repeat(5));
assert.equal(s.thinking,"过程");
assert.equal(s.toolOutput?.one,"第一段第二段");
assert.equal(s.toolEvents?.one?.output_preview,"QA83");
archive(1,"tool_result","归档",{content:{call_key:"one",output:"QA83"}});
assert.equal(s.toolOutput?.one,undefined);
assert.equal(s.toolEvents?.one,undefined);
send("token.done",{...owner,full_text:"只有公开正文"});
send("token.delta",{...owner,delta:"已封口"});
send("turn.updated",{...owner,status:"cancelled"});
assert.equal(s.preview?.text,"只有公开正文");
assert.equal(s.running,false);
assert.equal(s.thinking,"");
assert.equal(s.live,"");
assert.equal(refreshes,1);
const terminal=s.turns[0];
assert.equal(mergeHistoryTurns(s.turns,[{...terminal,status:"running"}])[0],terminal);
assert.equal(mergeHistoryTurns(s.turns,[{...terminal,status:"running",session_id:42}])[0].status,"running");
send("turn.interrupted",owner);
send("turn.updated",{...owner,status:"running"});
send("token.delta",{...owner,delta:"不复活"});
r.flush();
assert.equal(s.running,false);
assert.equal(refreshes,1);

const plan={session_id:30,turn_id:43};
send("turn.started",plan);
send("turn.updated",{...plan,status:"awaiting_confirmation"});
assert.equal(s.running,false);
const requested=s.turns.at(-1)!;
assert.equal(requested.status,"awaiting_confirmation");
assert.notEqual(requested.plan_status,"proposed");
assert.equal(mergeHistoryTurns(s.turns,[{...requested,status:"running"}])[0],requested);
const accepted={...requested,status:"running",plan_status:"confirmed"};
assert.equal(mergeHistoryTurns(s.turns,[accepted])[0],accepted);
send("turn.updated",{...plan,status:"running"});
send("token.delta",{...plan,delta:"同轮继续"});
r.flush();
assert.equal(s.live,"同轮继续");
assert.equal(s.running,true);
assert.equal(mergeHistoryTurns(s.turns,[requested])[0].status,"running");
send("turn.updated",{...plan,status:"completed"});
assert.equal(s.running,false);

const failure={session_id:30,turn_id:44};
send("turn.started",failure);
archive(9,"text","原始输入",{turn_id:44,sender_type:"user"});
send("turn.updated",{...failure,status:"failed"});
send("turn.failed",{...failure,error:"出错"});
assert.equal(s.error,"出错");
assert.equal(retrySource(collectRows(s,[]).at(-1),s)?.text,"原始输入");
archive(10,"text","不得发送",{turn_id:44,sender_type:"user"});
assert.equal(retrySource(collectRows(s,[]).at(-1),s),undefined);
const pending={approval_id:"q",detail:{kind:"question",session_id:30,questions:[{question:"问题"}]}};
send("approval.request",pending,0,true);
send("approval.request",{...pending,session_id:31});
assert.equal(s.approvals?.length??0,0);
send("approval.request",pending);
send("approval.request",pending);
assert.equal(s.approvals?.length,1);
send("ack",{ref:"q",resolved:false,error:"重新回答"});
assert.equal(s.approvals?.[0].error,"重新回答");
send("approval.response",{approval_id:"q",approved:false});
r.replaceApprovals([pending]);
assert.equal(s.approvals?.length,0);
send("turn.started",{session_id:30,turn_id:45});
send("token.delta",{session_id:30,turn_id:45,delta:"旧会话"});
r.reset();s.sessionId=31;
r.flush();
assert.equal(s.live,"");
r.dispose();
console.log("native reducer: batches, channel isolation, sealed states, plan resume, stale GET, owner & acknowledgements pass");
