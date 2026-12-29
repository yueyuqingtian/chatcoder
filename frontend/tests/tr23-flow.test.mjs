/** plan-tr23-1 使用真实分组、滚动及历史窗口代码，隔离网络与浏览器时钟。 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import * as vue from "vue";

const require = createRequire(import.meta.url);
const { build } = require("esbuild");
const api = {};
const {outputFiles} = await build({
  stdin: { resolveDir:fileURLToPath(new URL("../src/",import.meta.url)), contents:[
    "native/historyWindow","features/inspector/subagentStream","native-stream/liveReadOwner",
    "native-stream/processBlocks","native-stream/tools","native-stream/scroll","native-stream/retryStatus",
  ].map(f=>"export * from './"+f+"';").join("\n") },
  external:["vue"],loader:{".vue":"text"},format:"cjs",bundle:true,write:false,platform:"node",
  plugins:[{name:"isolated",setup(b){
    b.onResolve({filter:/\/api\/client(?:\.transport)?$/},()=>({path:"test-api",external:true}));
    b.onResolve({filter:/\/core-plugins\/(?:motion|scheduler)$/},()=>({path:"frames",external:true}));
  }}],
});
const scope={exports:{}};
const stubVue={...vue,onMounted(){},onBeforeUnmount(){},useTemplateRef:()=>vue.shallowRef(null)};
new Function("module","exports","require",outputFiles[0].text)(scope,scope.exports,
  name=>name==="vue"?stubVue:name==="test-api"?{api}:name==="frames"?{frames:{pressure:()=>false}}:require(name));
const {useHistoryWindow,useReading,childTailOwner,canAttachThought,threadToolResult,
  extractThreadToolRequest,processBlocks,split,retryStatus}=scope.exports;
const msg=(id,turn=id)=>({id,session_id:9,turn_id:turn,thread_id:null,msg_type:"text",
  sender_type:"user",content:{text:String(id)}});
const page=(items,more=true,newer=true)=>({items,has_before:more,has_after:newer,
  before_id:items[0]?.id,after_id:items.at(-1)?.id,context:[]});

test("左侧定位跨越 2000 条稀疏消息，一次补齐到原页且保留阅读期间到达的新消息",async()=>{
  const all=Array.from({length:2104},(_,i)=>msg((i+1)*3));
  const state=vue.shallowReactive({sessionId:9,messages:all.slice(-20)});
  const calls=[],direct=[];
  let head=state.messages[0].id;
  const h=useHistoryWindow(state,assert.fail,rows=>direct.push(...rows),undefined,undefined,
    {head:()=>head,prepend:value=>head=value});
  api.messagePage=async(sid,options)=>{
    assert.equal(sid,9);calls.push(options);
    const from=options.around_id?0:all.findIndex(m=>m.id===options.after_id)+1;
    const result=page(all.slice(from,from+options.limit),from>0,from+options.limit<all.length);
    if(from)result.context=[all[0]];
    if(calls.length===2)state.messages=[...state.messages,msg(99999)];
    return result;
  };
  assert.equal(await h.locate(30),true);
  assert.equal(calls.length,11);
  assert.equal(calls[0].around_id,30);
  assert.deepEqual(state.messages.map(m=>m.id),[...all.map(m=>m.id),99999]);
  assert.equal(head,3);
  assert.equal(h.gap.value,false);
  assert.equal(h.slice.value,null);
  assert.equal(direct.length,all.length);
});

test("跨页游标卡住、切会话或取消时不能把未取到的历史拼进原页",async()=>{
  const original=[msg(100)];
  for(const mode of ["stalled","switch","abort","foreign"]){
    const state={sessionId:9,messages:original},errors=[],signal=new AbortController();
    const h=useHistoryWindow(state,e=>errors.push(e));
    api.messagePage=async(_,options)=>{
      if(options.around_id)return page([msg(3),msg(5)]);
      if(mode==="switch")state.sessionId=10;
      if(mode==="abort")signal.abort();
      if(mode==="foreign")return page([{...msg(100),thread_id:7}]);
      return page([msg(5)]);
    };
    assert.equal(await h.locate(3,signal.signal),false);
    assert.equal(state.messages,original);
    assert.equal(h.later.value,false);
    assert.equal(errors.length,["switch","abort"].includes(mode)?0:1);
  }
});

test("到顶后滚轮仍可加载，短页继续取，重复滚动不并发",async t=>{
  const queued=new Map();let seq=0,calls=0;
  const old=[globalThis.requestAnimationFrame,globalThis.cancelAnimationFrame];
  globalThis.requestAnimationFrame=cb=>{queued.set(++seq,cb);return seq;};
  globalThis.cancelAnimationFrame=k=>queued.delete(k);
  t.after(()=>{[globalThis.requestAnimationFrame,globalThis.cancelAnimationFrame]=old;});
  const el={scrollTop:0,scrollHeight:200,clientHeight:500,querySelector:()=>null};
  const model=vue.shallowReactive({sessionId:9,turns:[],messages:[msg(100)],more:true,
    live:"",thinking:"",running:false,onEarlier:async()=>{
      calls++;model.messages=[msg(100-calls),...model.messages];
      if(calls===2)el.scrollHeight=1400;
    }});
  const read=useReading(()=>model,{});
  await vue.nextTick();
  read.flow.value=el;
  const wheel=()=>read.events.onWheelPassive({deltaY:-30,isTrusted:true});
  const tick=async()=>{const jobs=[...queued.values()];queued.clear();for(const job of jobs)await job();};
  wheel();wheel();wheel();
  await tick();
  assert.equal(calls,1);
  await tick();
  assert.equal(calls,2);
  el.scrollTop=740;
  wheel();await tick();
  assert.equal(calls,2);
  el.scrollTop=0;
  read.events.onKeydown({target:el,key:"Home",isTrusted:true});await tick();
  assert.equal(calls,3);
  model.loadingEarlier=true;wheel();await tick();
  assert.equal(calls,3);
});

for(const workflow of [false,true]) test((workflow?"工作流":"普通")+"子代理实时配对、合并思考并隔离乱序或跨线程回执",()=>{
  const turn=workflow?null:31;
  const common={session_id:9,thread_id:7,agent_id:7,turn_id:turn,is_subagent:true};
  const base={tool:"fs_read",call_key:"read:7",agent_id:7,
    ...(workflow?{workflow_run_id:3,workflow_node_id:4,workflow_attempt_no:2}:{})};
  const frame=(id,msg_type,fields)=>({...common,msg:{...msg(id,turn),thread_id:7,sender_type:"agent",
    sender_id:7,msg_type,content:{...base,...fields}}});
  const request=extractThreadToolRequest(frame(1,"tool_call",{args:{path:"src/a.ts"},state:"requested"}),9,7,turn??0);
  const call={...request.raw,thread_id:null};
  const owner={session_id:9,id:turn??0,identity:m=>m.sender_id===7?"7":undefined};
  const result=frame(2,"tool_result",{state:"succeeded",ok:true,output:"第 1 行"});
  const extract=(r,rows=[call])=>threadToolResult(r,9,7,turn??0,rows,owner.identity);
  const reply={...extract(result),thread_id:null};
  assert.equal(reply.content.output,"第 1 行");
  assert.equal(extract({...result,thread_id:8}),undefined);
  assert.equal(extract(frame(2,"tool_result",{ok:false,state:"succeeded"})),undefined);
  assert.equal(extract(result,[call,call]),undefined);
  assert.equal(extract(result,[call,reply]),undefined);
  if(workflow)assert.equal(extract(frame(2,"tool_result",{ok:true,state:"succeeded",workflow_attempt_no:3})),undefined);
  const model={sessionId:9,embedded:true,childThreadReader:true,childTrace:owner,running:true,
    runId:turn??0,live:"",thinking:"正在核对",messages:[call,reply]};
  assert.equal(childTailOwner(model).last,reply);
  assert.equal(canAttachThought(model),true);
  assert.equal(childTailOwner({...model,messages:[call,reply,msg(3,turn)]}),undefined);
  assert.equal(childTailOwner({...model,running:false}),undefined);
  assert.equal(canAttachThought({...model,live:"正文"}),false);
  const blocks=processBlocks(model.messages,owner,x=>split(x,model),true);
  assert.equal(blocks.length,1);
  assert.equal(blocks[0].groups[0].reply,reply);
});

test("读取旧回执只在调用键明确且代理一致时配对，重试提示不泄露错误原文",()=>{
  const call={...msg(1,3),sender_id:6,sender_type:"agent",msg_type:"tool_call",content:{tool:"fs_read",call_key:"a"}};
  const reply={...call,id:2,msg_type:"tool_result",content:{call_key:"a",ok:true}};
  const groups=last=>processBlocks([call,last],{id:3,session_id:9},rows=>split(rows,{}))[0].groups;
  assert.equal(groups(reply)[0].reply,reply);
  assert.equal(groups({...reply,sender_id:8})[0].reply,undefined);
  assert.equal(groups({...reply,content:{...reply.content,tool:"grep"}})[0].reply,undefined);
  assert.equal(retryStatus("retry.waiting",{wait_secs:2.5,attempt:1,max_retries:3,reason:"敏感信息"}),"请求暂时失败，2.5 秒后重试（1/3）");
  assert.equal(retryStatus("retry.waiting",{wait_secs:1,attempt:4,max_retries:3}),undefined);
});
