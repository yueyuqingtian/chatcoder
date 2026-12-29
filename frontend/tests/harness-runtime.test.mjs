// 两个版本的官方源码只当带指纹的文本，不 require、不 import、不执行。
// 编译下面的本地适配器，真实 Vue 模板和 Ctrl+K 在 harness-entry.browser.py 另验。
import {test} from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {createHash} from "node:crypto";
import {setImmediate as turn} from "node:timers/promises";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {buildSync}=require("esbuild");
const {outputFiles}=buildSync({
  stdin:{contents:[
    'export * from "./plugins/harness/resources";',
    'export * from "./plugins/harness/actions";',
    'export * from "./plugins/harness/entry";',
    'export * from "./plugins/harness/bridge";',
    'export * from "./plugins/harness/inspect";',
    'export * from "./plugins/harness/file";',
    'export * from "./core/pinnedActions";',
    'export * from "./core-plugins/render";',
    'export * from "./core-plugins/manager";',
    'export * from "./kernel/scope";',
  ].join("\n"),resolveDir:fileURLToPath(new URL("../src",import.meta.url))},
  bundle:true,write:false,platform:"browser",format:"esm",target:"es2022",loader:{".vue":"empty"},
  define:{"process.env.NODE_ENV":'"production"'},
});
const api=await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));
const {readManifest,reportResources,reportAddress,reportProtocol,commandScope,inspectorIn,harness}=api;
const inspect=data=>readManifest(JSON.stringify(data));

test("版本：空白、只含 workspace 的 engines、非法版本不放行；未指定范围不代表原包可运行",()=>{
  const data={name:"custom",dsh:{bundle:{patch:"./local.yml",platforms:["linux","win32"]}}};
  for(const dsh of [" ","","workspace:*","not-ranged"]){
    assert.deepEqual(inspect({...data,engines:{dsh}}).compatibility.map(row=>row.missing.length),[1,1]);
  }
  assert.equal(inspect({...data,peerDependencies:{unrelated:""}}).rules.length,0);
  for(const invalid of [{engines:null},{peerDependencies:null},{engines:{dsh:42}},
    {peerDependencies:{"@deepseek-ai/dsh":null}},{peerDependencies:{other:{}}}]){
    assert.throws(()=>inspect({...data,...invalid}));
  }
  assert.deepEqual(inspect(data).platforms,["linux","win32"]);
  assert.throws(()=>inspect({...data,note:"界".repeat(180000)}),/512/);
  const names={name:"@deepseek-ai/dsh-client-ui-commands",scripts:{postinstall:"never"},dsh:data.dsh};
  assert.deepEqual(inspect(names).contracts,[]);
});
test("纯数据：不把 external 当成已注入模块，不执行同名脚本或依赖，也不混排 profile 与 patch",()=>{
  const data={name:"sample",dsh:{profile:{bundles:["a","b"]},bundle:{patch:["./01.yml","./02.yml"]},
    client:{platform:"web",inject:["@deepseek-ai/dsh-client-resources"],external:["@deepseek-ai/dsh-client-ui-sidebar","react/jsx-runtime"]}},
    exports:{"./client":"./client.js"},scripts:{postinstall:"DO_NOT_RUN"}};
  const report=inspect(data);
  assert.equal(report.react,true);
  assert.deepEqual(report.slots,[]);
  assert.deepEqual(report.contracts.map(row=>row.area),["资源订阅"]);
  assert.deepEqual(report.patches,["./01.yml","./02.yml"]);
  assert.deepEqual(report.bundles,["a","b"]);
  assert.ok(!JSON.stringify(report).includes("DO_NOT_RUN"));
  data.dsh.client.inject=Array(513).fill("x");
  assert.throws(()=>inspect(data));
});

test("客户端 action：登记、同名拒绝、宿主名称冲突、最小投影、作用域失效与撤回后重授",()=>{
  const lifetime=new AbortController();
  let allowed=true,valid=true;
  const calls=[];
  const item={name:"reviewed",label:()=>"本机操作",available:()=>allowed,
    ui:{kind:"action",run:session=>calls.push(session)}};
  assert.throws(()=>commandScope(lifetime.signal,item,["reviewed"]));
  assert.throws(()=>commandScope(lifetime.signal,{...item,ui:{kind:"popupSelect"}},[]));
  const registry=commandScope(lifetime.signal,item,[]);
  const view=()=>registry.candidate("session-7",()=>valid);
  assert.equal(view(),undefined);
  assert.throws(()=>registry.register({...item}));
  const off=registry.register(item);
  assert.throws(()=>registry.register(item));
  const first=view();
  assert.equal(first.label,"本机操作");
  assert.equal(first.invoke(),true);
  assert.deepEqual(calls,[{sessionId:"session-7"}]);
  assert.ok(Object.isFrozen(calls[0]));
  allowed=false;
  assert.equal(first.invoke(),false);
  assert.equal(view(),undefined);
  allowed=true;valid=false;
  assert.equal(first.invoke(),false);
  valid=true;
  off();
  registry.register(item);
  off();
  assert.equal(first.invoke(),false);
  const second=view();
  assert.equal(second.invoke(),true);
  lifetime.abort();
  assert.equal(second.invoke(),false);
  assert.equal(registry.enabled,false);
  assert.throws(()=>registry.register(item));
  assert.equal(calls.length,2);
});
test("插件过滤、命令和按钮回调报错均被隔离",()=>{
  const lifetime=new AbortController();
  const fail=()=>{throw Error("synthetic");};
  for(const member of [{available:fail},{label:fail},{description:fail},{}]){
    const item={name:"reviewed",available:()=>true,ui:{kind:"action",run:fail},...member};
    const registry=commandScope(lifetime.signal,item,[]);
    registry.register(item);
    const row=registry.candidate("1",()=>true);
    if(Object.keys(member).length)assert.equal(row,undefined);
    else assert.equal(row.invoke(),false);
  }
  lifetime.abort();
});

test("资源：订阅才启动、同一地址复用、其它地址无能力、撤订可重开、重复取消不误伤",async()=>{
  const lifetime=new AbortController(),pin=new AbortController(),dead=new AbortController();
  const handles=[];
  const resources=reportResources(lifetime.signal),source=resources.source(reportAddress);
  assert.equal(resources.source(reportAddress),source);
  assert.deepEqual(source.getSnapshot(),{status:"none",value:undefined,failure:undefined});
  const item={protocol:reportProtocol,async *open(address,{signal}){
    assert.equal(address,reportAddress);handles.push(signal);yield {ok:true,value:handles.length};
  }};
  assert.throws(()=>resources.register({...item,protocol:"plan"}));
  const off=resources.register(item);
  assert.equal(source.getSnapshot().status,"loading");
  assert.throws(()=>resources.register(item));
  for(const address of ["dsh-resource://plan/secret","https://example.invalid","file:///tmp/a",reportAddress+"?path=x"]){
    resources.pin(address,pin.signal);
    const other=resources.source(address);
    assert.equal(other.getSnapshot().status,"none");
    other.subscribe(()=>assert.fail())();
  }
  dead.abort();resources.pin(reportAddress,dead.signal);
  await turn();
  assert.equal(handles.length,0);
  resources.pin(reportAddress,pin.signal);resources.pin(reportAddress,pin.signal);
  const states=[];
  const unsubscribe=source.subscribe(()=>states.push(source.getSnapshot().status));
  await turn();
  assert.deepEqual(states,["live"]);assert.equal(handles.length,1);
  unsubscribe();unsubscribe();
  assert.ok(!handles[0].aborted);
  pin.abort();
  assert.ok(handles[0].aborted);
  assert.equal(source.getSnapshot().status,"loading");
  const end=source.subscribe(()=>{});
  await turn();
  assert.equal(source.getSnapshot().value,2);
  off();
  assert.equal(source.getSnapshot().status,"none");
  assert.ok(handles[1].aborted);
  resources.register(item);off();await turn();
  assert.equal(source.getSnapshot().value,3);
  lifetime.abort();
  assert.ok(handles[2].aborted);assert.equal(source.getSnapshot().status,"none");
  end();end();
  assert.throws(()=>resources.register(item));
});

test("资源：先失败后恢复、保留最后成功值、隔离订阅错误并丢弃替换提供者的迟到结果",async()=>{
  const lifetime=new AbortController(),resources=reportResources(lifetime.signal);
  const source=resources.source(reportAddress),frames=[];
  source.subscribe(()=>{throw Error("subscription");});
  source.subscribe(()=>frames.push(source.getSnapshot()));
  let proceed;
  const wait=new Promise(resolve=>proceed=resolve);
  const off=resources.register({protocol:reportProtocol,async *open(){
    yield {ok:false,error:{message:"offline"}};
    yield {ok:true,value:7};
    yield {ok:false,error:{message:"again"}};
    await wait;
    yield {ok:true,value:999};
  }});
  await turn();
  assert.deepEqual(frames.map(({status,value})=>[status,value]),[
    ["loading",undefined],["failed",undefined],["live",7],["failed",7],
  ]);
  assert.equal(source.getSnapshot().failure.message,"again");
  off();
  const fail=resources.register({protocol:reportProtocol,open(){throw Error("sensitive path");}});
  await turn();
  assert.equal(source.getSnapshot().status,"failed");
  assert.ok(!JSON.stringify(source.getSnapshot()).includes("sensitive path"));
  fail();
  resources.register({protocol:reportProtocol,async *open(){yield {ok:true,value:42};}});
  await turn();
  proceed();
  await turn();
  assert.equal(source.getSnapshot().value,42);
  assert.ok(frames.every(row=>row.value!==999));
  lifetime.abort();
});

test("清单文件：切换、撤权同步中断底层读取；旧结果不复活，已撤权和超限不开始读",async t=>{
  const readers=[],states=[];
  // plan-20261217-kernel：只让合成读取器延后回执，文件资源、订阅与撤销仍由实际适配器处理。
  class ControlledReader{
    constructor(){this.aborted=0;readers.push(this);}
    readAsArrayBuffer(file){this.file=file;}
    abort(){this.aborted++;this.onloadend?.();}
    deliver(){
      this.result=new TextEncoder().encode(JSON.stringify({name:this.file.name,dsh:{profile:{bundles:[]}}})).buffer;
      this.onload?.();this.onloadend?.();
    }
  }
  const original=Object.getOwnPropertyDescriptor(globalThis,"FileReader");
  Object.defineProperty(globalThis,"FileReader",{configurable:true,value:ControlledReader});
  t.after(()=>{
    if(original)Object.defineProperty(globalThis,"FileReader",original);
    else delete globalThis.FileReader;
  });
  const owner=new AbortController();
  const inspect=(name,size=80)=>api.inspectFile({name,size},owner.signal,state=>{
    states.push([state.status,state.value?.name]);
  });
  const first=inspect("old");
  assert.equal(readers.length,1);
  first();first();
  assert.equal(readers[0].aborted,1);
  assert.deepEqual(states.at(-1),["none",undefined]);
  const second=inspect("new");
  readers[1].deliver();await turn();
  readers[0].deliver();await turn();
  assert.deepEqual(states.at(-1),["live","new"]);
  second();
  assert.deepEqual(states.at(-1),["none",undefined]);
  const over=inspect("large",api.manifestLimit+1);
  await turn();
  assert.equal(states.at(-1)[0],"failed");
  assert.equal(readers.length,2);
  over();
  const revoked=inspect("revoked");
  owner.abort();
  assert.equal(readers[2].aborted,1);
  assert.deepEqual(states.at(-1),["none",undefined]);
  const count=states.length;
  readers[2].deliver();revoked();inspect("not-started")();
  await turn();
  assert.equal(states.length,count);
  assert.equal(readers.length,3);
  assert.deepEqual(states.filter(([status])=>status==="live"),[["live","new"]]);
});

async function host(){
  const root=new api.Scope();
  const win=root.child("window","local");
  const manager=new api.Manager(win);
  const render=api.renderAdapter();
  await manager.start([{
    manifest:{id:"core.render",version:"1.0.0",scope:"window",engineRange:"^1",capabilities:[api.renderer]},
    activate(ctx){ctx.provide(api.renderer,render);},
  }],true);
  return {manager,render,close:()=>root.close()};
}
test("真实 Manager：窗口隔离、按钮排序、关停立即失效、重复 40 轮、内置入口保留、父级关闭",async()=>{
  const a=await host(),b=await host();
  const builtIn={};
  a.render.contribute("other",builtIn);
  await b.manager.start([harness]);
  for(let i=0;i<40;i++){
    await a.manager.start([harness]);
    const current=inspectorIn(a.render);
    const other=inspectorIn(b.render);
    assert.equal(current.enabled,false);
    assert.equal(current.requested,false);
    assert.ok(a.render.view("harness.manifest"));
    assert.deepEqual(current.toolbar.rows.map(row=>row.id),["pick","clear"]);
    assert.equal(current.toolbar.run("another",{another:()=>assert.fail()}),false);
    let count=0;
    const actions={pick:()=>{count++;},clear:()=>{throw Error("button");}};
    assert.equal(current.toolbar.run("clear",actions),false);
    assert.equal(current.toolbar.run("pick",actions),true);
    assert.equal(count,1);
    current.setShortcut(true);
    const cmd=current.candidate("8",()=>true);
    assert.equal(cmd.name,"harness");
    assert.equal(cmd.invoke(),true);
    assert.equal(current.requested,true);
    assert.equal(other.requested,false);assert.equal(other.enabled,false);
    current.dismiss();
    assert.equal(current.requested,false);
    current.setShortcut(false);
    current.setShortcut(true);
    assert.equal(cmd.invoke(),false);
    const reopened=current.candidate("8",()=>true);
    a.manager.stop(harness.manifest.id);
    assert.equal(current.signal.aborted,true);
    assert.equal(current.setShortcut(true),false);
    assert.equal(reopened.invoke(),false);
    assert.deepEqual(current.toolbar.rows,[]);
    assert.equal(current.toolbar.run("pick",actions),false);
    assert.equal(count,1);
    assert.equal(inspectorIn(a.render),undefined);
    assert.equal(a.render.view("other"),builtIn);
    assert.equal(a.render.view("harness.manifest"),undefined);
    assert.equal(a.manager.list().length,1);
  }
  a.close();
  const current=inspectorIn(b.render);
  current.setShortcut(true);
  b.close();
  assert.equal(current.enabled,false);
  assert.equal(inspectorIn(b.render),undefined);
});
test("真实 Manager：重复入口装配失败时回滚，不替换已有窗口的登记",async()=>{
  const owner=await host(),existing={};
  owner.render.contribute("harness.manifest",existing);
  await assert.rejects(owner.manager.start([harness]),/重复界面入口/);
  assert.equal(inspectorIn(owner.render),undefined);
  assert.equal(owner.render.view("harness.manifest"),existing);
  assert.equal(owner.manager.list().length,1);
  owner.close();
});

const original=process.env.CHATCODER_HARNESS_SAMPLES;
const additional=process.env.CHATCODER_HARNESS_CONTRACTS;
if(additional){
  const lock=JSON.parse(readFileSync(new URL("harness-sources.json",import.meta.url),"utf8"));
  const base=JSON.parse(readFileSync(new URL("../../docs/refactor-handoffs/kernel/harness-sources.json",import.meta.url),"utf8"));
  assert.deepEqual(lock.commits,base.commits);
  assert.equal(lock.files.length,28);
  const cache=new Map();
  for(const [rc,path,sha,blob] of lock.files){
    const bytes=readFileSync(resolve(additional,"dsh-"+rc,path+".txt"));
    assert.equal(createHash("sha256").update(bytes).digest("hex"),sha,path);
    assert.equal(createHash("sha1").update("blob "+bytes.length+"\0").update(bytes).digest("hex"),blob,path);
    cache.set(rc+"/"+path,bytes.toString("utf8"));
  }
  for(const rc of [2,3]){
    const source=path=>cache.get(rc+"/packages/client/"+path);
    test("固定 rc."+rc+"：真实依赖、命令、资源、设置槽位的文本契约和版本矩阵",()=>{
      const checks=[
        ["ui-commands","客户端命令"],["resources","资源订阅"],["ui-settings","设置操作"],["ui-plan","资源订阅"],
      ];
      for(const [folder,area] of checks){
        const report=readManifest(source(folder+"/package.json"));
        assert.equal(report.version,"0.3.0-rc."+rc);
        assert.deepEqual(report.compatibility.map(c=>c.missing.length),[0,0]);
        assert.equal(report.contracts.find(row=>row.area===area)?.relation,folder==="ui-plan"?"声明依赖":"同名模块");
      }
      // plan-20261217-kernel：上游用带类型标记的 SessionId，锁定它的来源和最小投影，不能只匹配任意字符串字段。
      const session=source("ui-input-trigger/src/types.ts");
      assert.ok(session.includes("import type { SessionId } from '@deepseek-ai/dsh-session/types'"));
      assert.match(session,/export interface ClientSessionContext\s*\{\s*readonly sessionId: SessionId\s*\}/);
      const sample=source("ui-commands/tests/service.client.spec.ts");
      assert.ok(sample.includes("const sid = (k: string): SessionId => k as SessionId"));
      assert.ok(sample.includes("const proj = (id: string): ClientSessionContext => ({ sessionId: sid(id) })"));
      const commands=source("ui-commands/src/client/contract.ts");
      assert.match(commands,/register\(contribution: CommandContribution\): \(\) => void/);
      assert.match(commands,/run\(session: ClientSessionContext\): void/);
      const resources=source("resources/src/client/contract.ts");
      assert.match(resources,/pin\(address: string, signal: AbortSignal\): void/);
      assert.match(resources,/source\(address: string\): ObservableSnapshot/);
      assert.match(resources,/open\(address: string, ctx: ResourceOpenContext\): AsyncIterable/);
      assert.ok(source("ui-settings/src/client/contract/slots.ts").includes("'settings.action': { kind: 'list'; scope: 'root'"));
    });
    if(original)test("固定 rc."+rc+"：侧栏两槽声明和本机受审列表适配器逐个对应",()=>{
      for(const [slot,provider] of Object.entries(api.providers)){
        const pkg=provider.slice("@deepseek-ai/dsh-client-".length);
        const dir=resolve(original,"dsh-"+rc,"packages/client/"+pkg);
        const report=readManifest(readFileSync(resolve(dir,"package.json"),"utf8"));
        assert.equal(report.name,provider);
        assert.equal(report.version,"0.3.0-rc."+rc);
        assert.deepEqual(report.slots,[slot]);
        assert.ok(readFileSync(resolve(dir,"src/client/contract/slots.ts"),"utf8").includes("'"+slot+"': { kind: 'list'; scope: 'root'"));
        const action=(id,order)=>({
          id,manifest:{name:"@local/"+id,exports:{"./client":"./static.js"},dsh:{client:{platform:"web",inject:[provider]}}},
          factory:()=>({inject:["slots"],apply({slots}){
            slots.inject(slot,()=>slots.register({name:slot,id,order},id));
          }}),
        });
        const outlet=api.actionOutlet(slot,[action("second",100),action("first",5)]);
        assert.deepEqual(outlet.rows().map(row=>row.id),["first","second"]);
        outlet.dispose();assert.deepEqual(outlet.rows(),[]);
      }
    });
  }
}
