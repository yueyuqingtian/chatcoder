/** 运行中直接发送（立即补充）遇到原轮次已结束时，按老版 chat.submission 的逻辑回落新建轮次，
 *  而不是把消息退给用户报「该轮已结束」。 */
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {test} from "node:test";
import {createRenderer,h,nextTick,ref,shallowReactive,shallowRef} from "vue";

const {build}=createRequire(import.meta.resolve("vite"))("esbuild");
const {outputFiles}=await build({
  entryPoints:[fileURLToPath(new URL("../src/native-stream/queue.ts",import.meta.url))],
  bundle:true,write:false,platform:"node",format:"esm",target:"es2022",
  plugins:[{name:"offline-queue-api",setup(esbuild){
    esbuild.onResolve({filter:/^vue$/},()=>({path:import.meta.resolve("vue"),external:true}));
    esbuild.onResolve({filter:/queueView$/},()=>({path:"view",namespace:"queue-test"}));
    esbuild.onResolve({filter:/client\/src\/api\/client$/},()=>({path:"api",namespace:"queue-test"}));
    esbuild.onLoad({filter:/.*/,namespace:"queue-test"},({path})=>({contents:path==="view"
      ? "export const NativeQueue = null;"
      : `export const api = {
          getGlobalSettings: async () => ({queue_message_mode:'immediate'}),
          injectTurnInput: (...a) => globalThis.__queueApi.inject(...a),
          listTurns: (...a) => globalThis.__queueApi.listTurns(...a),
        };`}));
  }}],
});
const {useNativeQueue}=await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));
const shell=createRenderer({
  createElement:()=>({}),createText:()=>({}),createComment:()=>({}),
  insert:(node,parent)=>{node.parent=parent;},
  remove:node=>{node.parent=null;},parentNode:node=>node.parent??null,nextSibling:()=>null,
  setText(){},setElementText(){},patchProp(){},
});
const blank=()=>({text:"",refs:[],attachments:[]});
const drain=async()=>{for(let i=0;i<6;i++){await nextTick();await Promise.resolve();}};

function scenario(t,api,send=async()=>true){
  const previousWindow=Object.getOwnPropertyDescriptor(globalThis,"window");
  Object.defineProperty(globalThis,"window",{value:new EventTarget(),configurable:true});
  globalThis.__queueApi=api;
  const state=shallowReactive({sessionId:1,runId:11,running:true,turns:[{id:11,status:"running",session_id:1}]});
  const draft=shallowRef(blank()),blocked=ref(false),calls=[],notices=[];
  const host={
    state,draft,setDraft:value=>{draft.value={...draft.value,...value};},
    send:async item=>{calls.push(item.text);return send(item);},
    busy:ref(false),stopping:ref(false),waiting:ref(false),uploading:ref(false),decisionPending:ref(false),
    en:()=>false,modelId:()=>41,notify:v=>notices.push(v),syncBlocked:()=>blocked.value,
  };
  let queue;
  const app=shell.createApp({setup(){queue=useNativeQueue(host);return ()=>h("div");}});
  app.mount({});
  t.after(()=>{
    app.unmount();
    delete globalThis.__queueApi;
    if(previousWindow)Object.defineProperty(globalThis,"window",previousWindow);
    else delete globalThis.window;
  });
  function append(text){
    draft.value={text,attachments:[],refs:[]};
    queue.submit(true);
    const key=queue.view.value.items.find(item=>item.draft.text===text)?.key;
    assert.ok(key);
    return key;
  }
  function status(id,value){
    state.running=value==="running";
    state.runId=state.running?id:null;
    state.turns=[{id,status:value,session_id:1}];
  }
  return {state,draft,calls,notices,queue,append,status,blocked};
}

test("an already-finished turn falls back to a fresh turn instead of rejecting the message",async t=>{
  const injected=[];
  const {draft,calls,notices,queue}=scenario(t,{
    inject:async(turn,body)=>{
      injected.push({turn,content:body.content});
      return {ok:false,queued:false,error:"turn_not_running"};
    },
    listTurns:async()=>[], // 后端已无运行中的轮次
  });
  await drain(); // 让 getGlobalSettings 把队列模式置成立即补充
  draft.value={text:"现在就要做这件事",attachments:[],refs:[]};
  queue.submit();
  await drain();
  assert.equal(injected.length,1);
  assert.deepEqual(calls,["现在就要做这件事"]); // 回落新建轮次立即发出
  assert.deepEqual(notices,[]);
  assert.equal(draft.value.text,"");
});

test("a switched running turn is retried once on the new turn",async t=>{
  const injected=[];
  const {draft,calls,notices,queue}=scenario(t,{
    inject:async(turn,body)=>{
      injected.push({turn,content:body.content});
      return turn===12?{ok:true,queued:true}:{ok:false,queued:false,error:"turn_not_running"};
    },
    listTurns:async()=>[{id:12,status:"running",session_id:1}],
  });
  await drain();
  draft.value={text:"继续",attachments:[],refs:[]};
  queue.submit();
  await drain();
  assert.deepEqual(injected.map(x=>x.turn),[11,12]);
  assert.deepEqual(calls,[]);
  assert.deepEqual(notices,[]);
});

test("an unchanged running turn reports the syncing state without sending",async t=>{
  const {draft,calls,notices,queue}=scenario(t,{
    inject:async()=>({ok:false,queued:false,error:"turn_not_running"}),
    listTurns:async()=>[{id:11,status:"running",session_id:1}],
  });
  await drain();
  draft.value={text:"别重复发",attachments:[],refs:[]};
  queue.submit();
  await drain();
  assert.deepEqual(calls,[]);
  assert.deepEqual(notices,["任务状态正在同步，请先核对会话再发送。"]);
});

test("a lost queued-injection receipt pauses the actual job, survives navigation and never advances it",async t=>{
  const attempts=[];
  let rejectReceipt;
  const {state,draft,calls,queue,append,status,blocked}=scenario(t,{
    inject:(turn,body)=>{
      attempts.push({turn,body});
      return new Promise((_,reject)=>{rejectReceipt=reject;});
    },
    listTurns:async()=>{throw Error("unknown receipt must not check another turn");},
  });
  await drain();
  const other=append("first"),uncertain=append("maybe accepted");
  queue.resume(uncertain);
  assert.equal(attempts.length,1);
  assert.equal(queue.view.value.pending,uncertain);
  status(11,"completed");
  await drain();
  assert.deepEqual(calls,[]);
  state.sessionId=2;
  rejectReceipt(Error("response lost after possible persistence"));
  await drain();
  state.sessionId=1;
  await drain();
  assert.equal(queue.view.value.pause,"unknown");
  assert.equal(queue.view.value.pending,"");
  assert.deepEqual(queue.view.value.items.map(x=>x.key),[uncertain,other]);
  queue.alter(uncertain,"down");
  queue.alter(other,"up");
  assert.deepEqual(queue.view.value.items.map(x=>x.key),[uncertain,other]);
  blocked.value=true;
  status(11,"completed");
  await drain();
  blocked.value=false;
  status(12,"running");
  await drain();
  status(12,"completed");
  await drain();
  queue.resume(uncertain);
  queue.resume(other);
  await drain();
  assert.deepEqual(calls,[]);
  assert.equal(attempts.length,1);
  queue.alter(uncertain,"restore");
  assert.equal(draft.value.text,"maybe accepted"); // explicit review, not delivery
  assert.equal(queue.view.value.pause,"away");
  assert.equal(queue.view.value.items[0].key,other);
  await drain();
  assert.deepEqual(calls,[]);
  queue.resume(other);
  await drain();
  assert.deepEqual(calls,["first"]); // only a deliberate user action continues the remaining queue
  assert.equal(queue.view.value.items.length,0);
});

test("an unconfirmed replacement-turn receipt cannot be resubmitted by queue completion",async t=>{
  const attempts=[];
  const {calls,queue,append,status}=scenario(t,{
    inject:async(turn)=>{
      attempts.push(turn);
      return turn===11?{ok:false,queued:false,error:"turn_not_running"}:{ok:true,queued:false};
    },
    listTurns:async()=>[{id:12,status:"running",session_id:1}],
  });
  await drain();
  const key=append("maybe accepted in another turn");
  queue.resume(key);
  await drain();
  assert.deepEqual(attempts,[11,12]);
  assert.equal(queue.view.value.pause,"unknown");
  status(11,"completed");
  await drain();
  assert.deepEqual(calls,[]);
  assert.equal(queue.view.value.items[0].key,key);
});

test("a failed fresh-turn fallback after a known stop pauses rather than retrying",async t=>{
  const {calls,queue,append,status}=scenario(t,{
    inject:async()=>({ok:false,queued:false,error:"turn_not_running"}),
    listTurns:async()=>[],
  },async()=>false);
  await drain();
  const key=append("ambiguous fresh send");
  queue.resume(key);
  await drain();
  assert.deepEqual(calls,["ambiguous fresh send"]);
  assert.equal(queue.view.value.pause,"unknown");
  status(11,"completed");
  await drain();
  queue.resume(key);
  await drain();
  assert.deepEqual(calls,["ambiguous fresh send"]);
});

test("a definite stopped receipt retains normal completion-driven delivery",async t=>{
  const {calls,queue,append,status}=scenario(t,{
    inject:async()=>({ok:false,queued:false,error:"turn_not_running"}),
    listTurns:async()=>[{id:11,status:"running",session_id:1}],
  });
  await drain();
  const key=append("known unsent");
  queue.resume(key);
  await drain();
  assert.equal(queue.view.value.pause,"");
  assert.deepEqual(calls,[]);
  status(11,"completed");
  await drain();
  assert.deepEqual(calls,["known unsent"]);
  assert.equal(queue.view.value.items.length,0);
});

test("an accepted queued injection is removed without a new turn",async t=>{
  const {calls,queue,append,status}=scenario(t,{
    inject:async()=>({ok:true,queued:true}),
    listTurns:async()=>{throw Error("accepted must not retry");},
  });
  await drain();
  const key=append("confirmed");
  queue.resume(key);
  await drain();
  assert.equal(queue.view.value.items.length,0);
  status(11,"completed");
  await drain();
  assert.deepEqual(calls,[]);
});

test("a manual retry of the same draft through an old stopped turn reuses both target tickets",async t=>{
  const attempts=[];
  let retry=0;
  const {draft,calls,queue}=scenario(t,{
    inject:async(turn,body)=>{
      attempts.push([turn,body.request_id]);
      if(turn===11)return {ok:false,queued:false,error:"turn_not_running"};
      if(retry++===0)throw Error("unknown replacement receipt");
      return {ok:true,queued:true};
    },
    listTurns:async()=>[{id:12,status:"running",session_id:1}],
  });
  await drain();
  draft.value={text:"review then retry",attachments:[],refs:[]};
  queue.submit();
  await drain();
  assert.equal(draft.value.text,"review then retry");
  assert.equal(attempts.length,2);
  queue.submit(); // deliberate user action after review, not a queue advance
  await drain();
  assert.deepEqual(attempts.slice(2),attempts.slice(0,2));
  assert.deepEqual(calls,[]);
  assert.equal(draft.value.text,"");
});

test("a successful replacement-turn receipt in a different visible session consumes only its original draft",async t=>{
  const attempts=[];
  let acknowledge;
  const {state,draft,calls,queue}=scenario(t,{
    inject:(turn,body)=>{
      attempts.push([turn,body.request_id]);
      if(turn===11)return Promise.resolve({ok:false,queued:false,error:"turn_not_running"});
      return new Promise(resolve=>{acknowledge=resolve;});
    },
    listTurns:async()=>[{id:12,status:"running",session_id:1}],
  });
  await drain();
  const original={text:"from first session",attachments:[],refs:[]};
  draft.value=original;
  queue.submit();
  await drain();
  assert.equal(attempts.length,2);
  const neighbor={text:"neighbor",attachments:[],refs:[]};
  state.sessionId=2;
  draft.value=neighbor;
  acknowledge({ok:true,queued:true});
  await drain();
  assert.equal(draft.value,neighbor);
  state.sessionId=1;
  draft.value=original;
  await drain();
  assert.equal(draft.value.text,"");
  assert.deepEqual(calls,[]);
  assert.equal(attempts.length,2);
});

test("removing the unconfirmed head leaves its unrelated successor paused until explicitly sent",async t=>{
  const {calls,queue,append,status}=scenario(t,{
    inject:async()=>{throw Error("lost receipt");},
    listTurns:async()=>{throw Error("must not retry");},
  });
  await drain();
  const unknown=append("reviewed uncertain"),next=append("safe successor");
  queue.resume(unknown);
  await drain();
  assert.equal(queue.view.value.pause,"unknown");
  queue.alter(unknown,"remove");
  assert.equal(queue.view.value.pause,"away");
  assert.equal(queue.view.value.items[0].key,next);
  status(11,"completed");
  await drain();
  assert.deepEqual(calls,[]);
  queue.resume(next);
  await drain();
  assert.deepEqual(calls,["safe successor"]);
  assert.equal(queue.view.value.items.length,0);
});

test("立即补充和排队后立即发送都保留引用，失败回执保留草稿",async t=>{
  const refs=[{kind:"file",label:"a.ts",value:"src/a.ts"},{kind:"session",value:"22",label:"旧会话"}];
  const sent=[];
  const {draft,queue,notices}=scenario(t,{inject:async(turn,body)=>{
    sent.push({turn,body});
    if(sent.length===3)throw Object.assign(Error("引用已失效"),{status:409});
    return {ok:true,queued:true};
  }});
  await drain();
  draft.value={...blank(),text:"补充",refs};queue.submit();await drain();
  assert.deepEqual(sent[0].body.refs,refs);
  assert.deepEqual(draft.value,{...blank(),browserRefs:[]});
  draft.value={...blank(),text:"排队",refs};queue.submit(true);await drain();
  queue.resume(queue.view.value.items[0].key);await drain();
  assert.deepEqual(sent[1].body.refs,refs);
  assert.equal(queue.view.value.items.length,0);
  draft.value={...blank(),text:"失败",refs};queue.submit();await drain();
  assert.deepEqual(draft.value.refs,refs);
  assert.deepEqual(notices,["引用已失效"]);
});
