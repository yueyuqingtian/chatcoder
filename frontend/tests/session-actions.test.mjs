import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
const require = createRequire(new URL("../../client/package.json", import.meta.url));
const { buildSync } = require("esbuild");
const root = fileURLToPath(new URL("../src/core/", import.meta.url));
const {outputFiles} = buildSync({stdin:{ contents: 'export * from "./slots"; export * from "./sessionActions";',
  resolveDir:root }, bundle:true, write:false, format:"esm", platform:"node", target:"es2022"});
const {WebKernel, Slots, createHeaderOutlet, headerLinker, HEADER_ACTIONS, HEADER_UTILITIES, CONVERSATION_MODULE, SESSION_MODULE} =
  await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));

const ids = [CONVERSATION_MODULE, SESSION_MODULE];
function action(id="inspect", order=120, install, inject = ids) {
  return {
    id,
    manifest:{ name:"@local/"+id, exports:{"./client":"./lib/client.js"}, dsh:{client:{platform:"web",inject}} },
    factory:()=>({inject:["slots"],apply(ctx,options){
      assert(Object.isFrozen(options));
      if(install)return install(ctx);
      ctx.slots.inject(HEADER_ACTIONS,()=>ctx.slots.register({name:HEADER_ACTIONS,id,order},id));
    }}),
  };
}

test("sessionId/running only: immutable selected snapshot, ordered actions, old room closes",()=>{
  const state={currentSessionId:22,isRunning:false,draft:"not a projected field"};
  const outlet=createHeaderOutlet(()=>state,[action("later",100),action("first",10),action("same",100)]);
  assert.equal(outlet.bind(21),null);
  const room=outlet.bind(22);
  assert.deepEqual(room.entries().map(e=>e.id),["first","later","same"]);
  const before=room.read();
  assert.deepEqual(before,{sessionId:"22",running:false});
  assert(Object.isFrozen(before));
  for(let i=0;i<10000;i++){state.draft="t"+i;assert.equal(room.read(),before);}
  state.isRunning=true;
  const running=room.read();
  assert.notEqual(running,before);
  assert.equal(running.running,true);
  state.currentSessionId=23;state.isRunning=false;
  assert.deepEqual(room.entries(),[]);
  assert.equal(room.current(),false);
  assert.equal(room.read(),running);
  room.close();
  assert.equal(outlet.bind(23).sessionId,"23");
  state.currentSessionId=22;
  assert.equal(room.current(),false);
  const rebound=outlet.bind(22);
  outlet.dispose();outlet.dispose();
  assert.equal(rebound.current(),false);
  assert.equal(outlet.bind(22),null);
  assert.deepEqual(rebound.entries(),[]);
});

test("session child requires explicit provider, live owner and actual binding after keyed cache is warm",()=>{
  const key={id:"X"}, spec={kind:"keyed",scope:"session"};
  const header={slot:"root",id:"header",component:"header",children:{results:spec}};
  const plain=new Slots();
  plain.declare("root","single");
  assert.throws(()=>plain.register(header),/会话作用域/);
  assert.deepEqual(plain.resolve("root"),[]);
  const slots=new Slots({supports:name=>name==="results",live:k=>k===key});
  slots.declare("root","single");
  const off=slots.register(header);
  const owner=slots.resolve("root")[0];
  spec.scope="root";
  slots.register({slot:"results",id:"copy",key:"summary",component:"local"});
  assert.equal(slots.resolveSessionChild(owner,"results",key,"summary")[0].component,"local");
  assert.equal(slots.component("results","summary"),undefined);
  assert.deepEqual(slots.resolveChild(owner,"results","summary"),[]);
  assert.deepEqual(slots.resolveSessionChild(owner,"results",{id:"X"},"summary"),[]);
  off();
  assert.throws(()=>slots.resolveSessionChild(owner,"results",key,"summary"),/已失效/);
});

test("rc.2 reviewed identity, id and dependencies; effects reverse on disable and re-enable",()=>{
  const binding={};
  const kernel=new WebKernel({}, {supports:name=>name===HEADER_ACTIONS,live:k=>k===binding});
  let installs=0, stops=0;
  const addon=action("test",5,({slots})=>slots.inject(HEADER_ACTIONS,()=>{
    installs++;
    const off=slots.register({name:HEADER_ACTIONS,id:"test"},"entry");
    return ()=>{stops++;off();};
  }));
  const link=headerLinker([addon]);
  assert.throws(()=>link({...addon}),/未审核/);
  const plugin=link(addon);
  assert.throws(()=>kernel.boot([plugin]),/缺失/);
  const provider=(name,activate=()=>{})=>({
    manifest:{name,exports:{"./client":"./provider.js"},dsh:{client:{platform:"web"}}},activate});
  const session=provider(SESSION_MODULE);
  const header=provider(CONVERSATION_MODULE,({slots})=>{
    slots.declare("root","single");
    slots.register({slot:"root",id:"header",component:"header",children:{[HEADER_ACTIONS]:{kind:"list",scope:"session"}}});
  });
  const current=()=>kernel.slots.resolveSessionChild(kernel.slots.resolve("root")[0],HEADER_ACTIONS,binding);
  const stop=kernel.boot([plugin,session,header]);
  assert.equal(current().length,1);
  kernel.unmount(SESSION_MODULE);
  assert.equal(current().length,0);
  const stopNext=kernel.boot([plugin,session]);
  assert.equal(current().length,1);
  stopNext();stop();
  assert.deepEqual([installs,stops],[2,2]);
  const other=action("no",10,undefined,[SESSION_MODULE]);
  assert.throws(()=>headerLinker([other])(other),/依赖/);
  const bad=action("granted",10,({slots})=>slots.register({name:HEADER_ACTIONS,id:"other"},"wrong"));
  assert.throws(()=>createHeaderOutlet(()=>({currentSessionId:9,isRunning:false}),[bad]),/未审核/);
});

test("rc.2 同一会话菜单与常驻工具独立排序、授权、销毁，不串槽",()=>{
  const state={currentSessionId:35,isRunning:true};
  let stops=0;
  const tool=(id,order)=>({...action(id,order,({slots})=>slots.inject(HEADER_UTILITIES,()=>{
    const off=slots.register({name:HEADER_UTILITIES,id,order},"item-"+id);
    return ()=>{off();stops++;};
  })),slot:HEADER_UTILITIES});
  const outlet=createHeaderOutlet(()=>state,[action("read"),tool("a",60),tool("b",10)]);
  const a=outlet.bind(35);
  assert.deepEqual(a.entries(),[{id:"read",view:"read"}]);
  assert.deepEqual(a.entries(HEADER_UTILITIES),[{id:"b",view:"item-b"},{id:"a",view:"item-a"}]);
  assert.deepEqual(a.entries("root"),[]);
  state.currentSessionId=36;
  assert.deepEqual(a.entries(HEADER_UTILITIES),[]);
  a.close();
  const b=outlet.bind(36);
  assert.equal(b.entries(HEADER_UTILITIES).length,2);
  assert.equal(outlet.version(),outlet.version(HEADER_ACTIONS));
  const release=outlet.subscribe(()=>{},HEADER_UTILITIES);
  release();release();outlet.dispose();outlet.dispose();
  assert.equal(stops,2);
  assert.deepEqual(b.entries(HEADER_UTILITIES),[]);
  const mismatch=action("wrong",1,({slots})=>slots.inject(HEADER_UTILITIES,()=>{}));
  assert.throws(()=>createHeaderOutlet(()=>state,[mismatch]),/越出/);
  const forged={...action("grant",1,({slots})=>slots.register({name:HEADER_ACTIONS,id:"grant"},1)),
    slot:HEADER_UTILITIES};
  assert.throws(()=>createHeaderOutlet(()=>state,[forged]),/未审核/);
  const unrelated={...action("bad"),slot:"unrelated"};
  assert.throws(()=>createHeaderOutlet(()=>state,[unrelated]),/未审核/);
});
