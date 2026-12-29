import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {buildSync}=require("esbuild");
const source=buildSync({
  stdin:{resolveDir:fileURLToPath(new URL("../src/",import.meta.url)),contents:`
    export {cardGeometry} from "./center/card";
    export {workSections,rememberProcess} from "./native-stream/workSections";
    export {liveSteps,liveBlocks} from "./native-stream/liveSteps";
    export {clusterToolGroups} from "./native-stream/tools";
    export {createStreamReducer} from "./native-stream/stream";
  `},platform:"node",format:"esm",loader:{".vue":"empty"},bundle:true,write:false,
});
const {cardGeometry,workSections,rememberProcess,liveSteps,liveBlocks,clusterToolGroups,createStreamReducer}=
  await import("data:text/javascript;base64,"+Buffer.from(source.outputFiles[0].contents).toString("base64"));

function fixture(t){
  const state={sessionId:1,runId:8,turns:[],messages:[],running:true,live:"",thinking:""};
  const reducer=createStreamReducer({read:()=>state,write:p=>Object.assign(state,p),refresh(){}});
  t.after(()=>reducer.dispose());
  const send=(event,payload)=>reducer.receive({event,payload:{session_id:1,turn_id:8,...payload}});
  const call=(call_key,text_end=0,thinking_end=0,args_preview="{}")=>
    send("tool.call",{call_key,tool:"fs_edit",args_preview,text_end,thinking_end});
  return {state,send,call,flush:reducer.flush};
}

const timeline=state=>liveSteps(state).flatMap(s=>[s.thinking,s.text,s.user?.id,...s.groups.map(g=>g.key)].filter(Boolean));
const user=id=>({session_id:1,turn_id:8,id,sender_type:"user",msg_type:"text",content:{text:"补充"}});

test("同帧追加与连续调用按到达顺序分隔，归档换号和重复回执不移动消息",t=>{
  const {state,send,call,flush}=fixture(t);
  send("message.created",user(1));
  send("thinking.delta",{delta:"计划"});
  send("token.delta",{delta:"甲😊"});
  call("9",3,2);
  send("message.created",user(2));
  call("2",3,2);
  send("message.created",user(3));
  send("message.created",user(4));
  send("token.delta",{delta:"乙"});
  send("message.created",user(2));
  send("tool.result",{call_key:"9",ok:true});
  flush();
  assert.deepEqual(timeline(state),["计划","甲😊","9",2,"2",3,4,"乙"]);
  send("message.created",{msg:user(5),replaces_id:2});
  assert.deepEqual(timeline(state),["计划","甲😊","9",5,"2",3,4,"乙"]);
  assert.deepEqual(state.liveMarks.map(m=>m.id).sort(),[3,4,5]);
  send("message.created",{msg:user(6),replaces_id:3});
  assert.deepEqual(timeline(state),["计划","甲😊","9",5,"2",6,4,"乙"]);
  send("turn.completed",{});
  assert.deepEqual(state.liveMarks,[]);
});

test("冷重连快照恢复数字调用键、追加位置和后续增量",t=>{
  const {state,send,flush}=fixture(t);
  state.messages=[user(1),user(2)];
  const tool={tool:"fs_edit",text_end:1,thinking_end:0};
  send("session.live",{rev:5,live:"甲乙",tool_events:{"2":tool,"9":tool},tool_order:["9","2"],
    user_marks:[{id:2,text_end:1,thinking_end:0,tool_count:1}]});
  send("token.delta",{delta:"丙",live_rev:6});
  flush();
  assert.deepEqual(timeline(state),["甲","9",2,"2","乙丙"]);
});

test("多轮文本和思考按 UTF-16 分段，同一段调用合并，结果乱序不改变调用顺序",t=>{
  const {state,send,call,flush}=fixture(t);
  send("thinking.delta",{delta:"检查"});
  send("token.delta",{delta:"甲😊"});
  call("a",3,2);
  call("b",3,2);
  send("tool.result",{call_key:"b",ok:false});
  send("tool.result",{call_key:"a",ok:true});
  send("token.delta",{delta:"乙"});
  call("c",4,2);
  send("thinking.delta",{delta:"核对"});
  send("token.delta",{delta:"结束"});
  flush();
  assert.deepEqual(liveSteps(state).map(x=>[x.thinking,x.text,x.groups.map(g=>g.key)]),
    [["检查","甲😊",["a","b"]],["","乙",["c"]],["核对","结束",[]]]);
  assert.equal(state.toolEvents.b.ok,false);
});

test("异步归档前缀只移动对应通道边界，重复归档不吞尾段",t=>{
  const {state,send,call,flush}=fixture(t);
  send("token.delta",{delta:"前段中段尾段"});
  send("thinking.delta",{delta:"思考"});
  call("a",2,2);
  call("b",4,2);
  const saved={id:9,sender_type:"agent",msg_type:"text",content:{text:"前段"}};
  send("message.created",saved);
  send("message.created",saved);
  send("message.created",{...saved,id:10,msg_type:"tool_result",content:{call_key:"a"}});
  flush();
  assert.equal(state.messages.length,2);
  assert.equal(state.toolEvents.a,undefined);
  assert.deepEqual(liveSteps(state).map(x=>[x.thinking,x.text]),[["思考","中段"],["","尾段"]]);
});

test("实时参数按文件连续合并，截断的预览和跨会话消息不污染分组",t=>{
  const {state,send,call,flush}=fixture(t);
  call("x",0,0,'{"path":"a.ts"}');
  call("y",0,0,'{"path":"a.ts"}');
  call("z",0,0,'{"path":"b.ts"}');
  call("partial",0,0,'{"path":"b.ts",');
  send("tool.call",{session_id:2,call_key:"foreign"});
  send("token.delta",{turn_id:7,delta:"旧回复"});
  flush();
  const [step]=liveSteps(state);
  assert.deepEqual(clusterToolGroups(step.groups).map(x=>[x.path,x.groups.length]),[["a.ts",2],["b.ts",1],[undefined,1]]);
  assert.equal(state.live,"");
  assert.equal(state.toolEvents.partial.args_preview,'{"path":"b.ts",');
});

test("综合卡片在宽窗不挪动正文，中等窗口只避让必要距离，窄窗退让为浮层",()=>{
  assert.equal(cardGeometry(1600,720).shift,0);
  assert.equal(cardGeometry(1200,720).shift,70);
  assert.equal(cardGeometry(1200,720).expandedShortfall,0);
  assert.ok(cardGeometry(800,720).expandedShortfall>0);
  assert.equal(cardGeometry(440,720).capsuleShortfall,0);
  assert.ok(cardGeometry(439,720).capsuleShortfall>0);
});

test("完成轮只默认折叠最终回复前的过程，异常轮、注入提问和独立卡片保持可见",()=>{
  const msg=(id,sender_type="agent")=>({kind:"item",key:String(id),item:{id,msg_type:"text",sender_type,content:{text:"正文"}}});
  const list=[msg(1,"user"),msg(2),{kind:"tools",key:"3",flat:true},msg(4),msg(5)];
  const row={turn:{status:"completed"}};
  assert.deepEqual(workSections(row,list).sections.map(s=>[s.process,s.blocks.length]),
    [[false,1],[true,1],[false,1],[true,1],[false,1]]);
  assert.equal(workSections(row,list).collapsed,true);
  assert.equal(workSections(row,[...list,msg(6,"user")]).collapsed,false);
  rememberProcess(row,false);
  assert.equal(workSections(row,list).collapsed,false);
  for(const status of ["interrupted","failed","running","rolled_back","awaiting_confirmation"]){
    assert.equal(workSections({turn:{status}},list).canCollapse,false);
  }
});

test("完成轮按原时序统一折叠工具调用、子代理派发、压缩行与已定案计划卡",()=>{
  const row={turn:{status:"completed"}};
  const user={kind:"item",key:"u1",item:{id:1,msg_type:"text",sender_type:"user",content:{text:"开始"}}};
  const think={kind:"item",key:"t2",item:{id:2,msg_type:"thinking",sender_type:"agent",content:{text:"思考"}}};
  const tool={kind:"tools",key:"k3",groups:[{first:{content:{tool:"fs_read"}}}]};
  const compact={kind:"item",key:"c4",item:{id:4,msg_type:"summary",sender_type:"system",content:{checkpoint:true,compaction_id:"cmp-1",text:"摘要"}}};
  const plan={kind:"item",key:"p5",item:{id:5,msg_type:"plan",sender_type:"agent",content:{plan_status:"confirmed",plan_doc_path:"ai/plan.md"}}};
  const sub={kind:"tools",key:"s6",flat:true,groups:[{first:{content:{tool:"spawn_subagent"}}}]};
  const wf={kind:"tools",key:"w7",flat:true,groups:[{first:{content:{tool:"plan_workflow"}}}]};
  const final={kind:"item",key:"a8",item:{id:8,msg_type:"text",sender_type:"agent",content:{text:"已完成"}}};
  const folded=workSections(row,[user,think,tool,compact,plan,sub,wf,final],new Map([["s6",{}]]),{foldPlan:true});
  assert.equal(folded.canCollapse,true);
  assert.equal(folded.collapsed,true);
  assert.deepEqual(folded.sections.map(s=>[s.process,s.blocks.map(b=>b.key)]),[
    [false,["u1"]],
    [true,["t2","k3","c4","p5","s6","w7"]],
    [false,["a8"]],
  ]);
  assert.equal(folded.lastProcessKey,"w7");
  const awaiting=workSections(row,[user,think,plan,final],undefined,{foldPlan:false});
  assert.deepEqual(awaiting.sections.map(s=>[s.process,s.blocks.map(b=>b.key)]),[
    [false,["u1"]],
    [true,["t2"]],
    [false,["p5","a8"]],
  ]);
});

test("运行中的思考与连续工具共用预览，派发和正文保留原位置",t=>{
  const {state,send,call,flush}=fixture(t);
  call("a");
  send("thinking.delta",{delta:"核对"});
  call("b",0,2);
  send("tool.call",{tool:"spawn_subagent",call_key:"c",text_end:0,thinking_end:2});
  send("tool.result",{tool:"spawn_subagent",call_key:"c",output_preview:"已派发子代理 #26",ok:true});
  send("token.delta",{delta:"已派发"});
  call("d",3,2);
  flush();
  const blocks=liveBlocks(liveSteps(state),state);
  assert.deepEqual(blocks.map(b=>b.kind),["mixed","tools","item","tools"]);
  assert.deepEqual(blocks[0].parts.map(p=>p.kind),["tools","thought","tools"]);
  assert.equal(blocks[1].groups[0].reply.content.output,"已派发子代理 #26");
  assert.equal(blocks[2].item.content.text,"已派发");
  assert.deepEqual(state.messages,[]);
});
