/** Source-only regression for the real native queue controller, with an in-memory Vue host. */
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {test} from "node:test";
import {computed,createRenderer,h,nextTick,ref,shallowReactive,shallowRef} from "vue";

const {build}=createRequire(import.meta.resolve("vite"))("esbuild");
const {outputFiles}=await build({
  entryPoints:[fileURLToPath(new URL("../src/native-stream/queue.ts",import.meta.url))],
  bundle:true,write:false,platform:"node",format:"esm",target:"es2022",
  plugins:[{name:"offline-queue-host",setup(esbuild){
    esbuild.onResolve({filter:/^vue$/},()=>({path:import.meta.resolve("vue"),external:true}));
    esbuild.onResolve({filter:/queueView$/},()=>({path:"view",namespace:"queue-test"}));
    esbuild.onResolve({filter:/client\/src\/api\/client$/},()=>({path:"api",namespace:"queue-test"}));
    esbuild.onLoad({filter:/.*/,namespace:"queue-test"},({path})=>({contents:path==="view"
      ? "export const NativeQueue = null;"
      : "export const api = {getGlobalSettings: async () => ({queue_message_mode:'queue'}), injectTurnInput: async () => {throw Error('direct input must not run');}};"}));
  }}],
});
const {useNativeQueue}=await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));
const shell=createRenderer({
  createElement:()=>({}),createText:()=>({}),createComment:()=>({}),
  insert:(node,parent)=>{node.parent=parent;},
  remove:node=>{node.parent=null;},parentNode:node=>node.parent??null,nextSibling:()=>null,
  setText(){},setElementText(){},patchProp(){},
});
const turn=(id,status,session_id=1)=>({id,status,session_id});
const blank=()=>({text:"",refs:[],attachments:[]});
const drain=async()=>{await nextTick();await Promise.resolve();await nextTick();};

function scenario(t,send=async()=>true) {
  const previousWindow=Object.getOwnPropertyDescriptor(globalThis,"window");
  Object.defineProperty(globalThis,"window",{value:new EventTarget(),configurable:true});
  const state=shallowReactive({sessionId:1,runId:11,running:true,turns:[turn(11,"running")]});
  const draft=shallowRef(blank()), blocked=ref(false), model=ref(41), calls=[], notices=[];
  const host={
    state,draft,setDraft:value=>{draft.value={...draft.value,...value};},
    send:async item=>{calls.push(item.text);return send(item);},
    busy:ref(false),stopping:ref(false),waiting:ref(false),uploading:ref(false),decisionPending:ref(false),
    en:()=>false,modelId:()=>model.value,notify:v=>notices.push(v),syncBlocked:()=>blocked.value,
  };
  let queue;
  const app=shell.createApp({setup(){queue=useNativeQueue(host);return ()=>h("div");}});
  app.mount({});
  t.after(()=>{
    app.unmount();
    if(previousWindow)Object.defineProperty(globalThis,"window",previousWindow);
    else delete globalThis.window;
  });
  function append(text,attachments=[]){
    draft.value={text,attachments,refs:[]};
    queue.submit();
    return queue.view.value.items.find(item=>item.draft.text===text)?.key;
  }
  function status(id, value){
    state.running=value==="running";
    state.runId=state.running?id:null;
    state.turns=[turn(id,value)];
  }
  return {state,draft,blocked,model,calls,queue,append,status};
}

for(const pause of ["ended","away"]){
  test("calling resume before W04 finishes never clears a known "+pause+" pause",async t=>{
    const {state,blocked,calls,queue,append,status}=scenario(t);
    const key=append("known");
    assert.ok(key);
    status(11,"failed");
    await drain();
    if(pause==="away"){
      state.sessionId=2;
      state.sessionId=1;
      await drain();
    }
    assert.equal(queue.view.value.pause,pause);
    const uiSync=computed(()=>queue.syncBlocked());
    assert.equal(uiSync.value,false);
    blocked.value=true;
    assert.equal(uiSync.value,true);
    queue.resume(key);
    assert.deepEqual(calls,[]);
    assert.equal(queue.view.value.pause,pause);
    blocked.value=false;
    assert.equal(uiSync.value,false);
    status(11,"completed"); // resync's later reactive history update is not a user confirmation
    await drain();
    assert.deepEqual(calls,[]);
    assert.equal(queue.view.value.pause,pause);
    queue.resume(key);
    await drain();
    assert.deepEqual(calls,["known"]);
    assert.equal(queue.view.value.items.length,0);
  });
}

test("unknown send survives a model change in flight, navigation, a new turn and removing an unrelated item", async t=>{
  let receipt;
  const {state,draft,model,calls,queue,append,status}=scenario(t,()=>new Promise(resolve=>{receipt=resolve;}));
  const unsure=append("maybe delivered",[{name:"example.txt"}]), other=append("other");
  status(11,"failed");
  await drain();
  queue.resume(unsure);
  assert.deepEqual(calls,["maybe delivered"]);
  model.value=42; // cannot downgrade unknown to the proven pre-send model refusal
  receipt(false);
  await drain();
  assert.equal(queue.view.value.pause,"unknown");
  state.sessionId=2;
  state.sessionId=1;
  await drain();
  assert.equal(queue.view.value.pause,"unknown");
  status(12,"running");
  const newest=append("newly queued");
  assert.ok(newest);
  status(12,"completed");
  await drain();
  queue.alter(other,"remove");
  assert.equal(queue.view.value.pause,"unknown");
  queue.resume(unsure);
  queue.resume(newest);
  assert.deepEqual(calls,["maybe delivered"]);
  queue.alter(unsure,"restore");
  assert.equal(draft.value.text,"maybe delivered");
  assert.equal(queue.view.value.pause,"away");
  status(13,"running");
  await drain();
  status(13,"completed");
  await drain();
  assert.deepEqual(calls,["maybe delivered"]);
  queue.resume(newest);
  assert.deepEqual(calls,["maybe delivered","newly queued"]);
  receipt(true);
  await drain();
  assert.equal(queue.view.value.items.length,0);
});

test("a confirmed first message without a verified successor turn keeps the remaining lane paused",async t=>{
  const {state,calls,queue,append,status}=scenario(t);
  append("first");
  const remaining=append("requires review");
  status(11,"completed");
  await drain();
  assert.deepEqual(calls,["first"]); // the existing ordinary same-turn advancement is intact
  assert.equal(queue.view.value.pause,"unknown");
  assert.equal(queue.view.value.items[0].key,remaining);
  state.sessionId=2;
  state.sessionId=1;
  queue.resume(remaining);
  await drain();
  assert.equal(queue.view.value.pause,"unknown");
  assert.deepEqual(calls,["first"]);
});

test("a detected model mismatch before dispatch still offers explicit restore and never calls send",async t=>{
  const {draft,model,calls,queue,append,status}=scenario(t);
  const key=append("model specific file",[{name:"sample.txt"}]);
  status(11,"failed");
  await drain();
  model.value=42;
  assert.equal(queue.view.value.pause,"model");
  assert.equal(queue.view.value.items[0].changed,true);
  queue.resume(key);
  assert.equal(queue.view.value.pause,"model");
  assert.deepEqual(calls,[]);
  queue.alter(key,"restore");
  assert.equal(draft.value.text,"model specific file");
});

test("the native tray reuses the legacy queue list and never offers a flush for unconfirmed or unsynced sends",()=>{
  // 新版托盘 1:1 复用老版 QueueList（frontend/src/plugins/queue）；unknown 由 deliveryUnknown 隐藏立即发送，
  // 同步未完成由控制器 resume() 的 syncBlocked 守卫拦住，两层都不能回退。
  const view=readFileSync(new URL("../src/native-stream/NativeQueue.vue",import.meta.url),"utf8");
  assert.match(view,/from "\.\.\/plugins\/queue"/);
  assert.match(view,/deliveryUnknown: index === 0 && lane\.pause === "unknown"/);
  const legacy=readFileSync(new URL("../src/plugins/queue.ts",import.meta.url),"utf8");
  assert.match(legacy,/!q\.deliveryUnknown&&action\(q\.id,"flush"/);
  const controller=readFileSync(new URL("../src/native-stream/queue.ts",import.meta.url),"utf8");
  assert.match(controller,/list\.pause==="unknown"\|\|syncBlocked\(\)\)return;/);
});
