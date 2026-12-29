import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const {buildSync}=createRequire(new URL("../../client/package.json",import.meta.url))("esbuild");
const {outputFiles}=buildSync({bundle:true,platform:"node",format:"esm",write:false,nodePaths:[fileURLToPath(new URL("../../client/node_modules",import.meta.url))],
  stdin:{resolveDir:fileURLToPath(new URL("../src",import.meta.url)),contents:
    'export * from "./kernel/scope";export * from "./core-plugins/hooks";export * from "./core-plugins/manager";export * from "./core-plugins/bootProfile";export {boot,events,viewChanged} from "./app/runtime";'}});
const {Scope,token,Manager,Hooks,hook,bootProfile,boot,events,viewChanged}=await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));
const entry=(id,activate,requires=[],capabilities=[])=>({
  manifest:{id,version:"1.0.0",scope:"window",engineRange:"^1",capabilities,requires:requires.map(id=>({id,major:1}))},activate,
});

test("会话不向兄弟泄露服务，代次与旧回执同时失效",()=>{
  const app=new Scope(),win=app.child("window","A"),project=win.child("workspace","P");
  const a=project.child("session","1"),b=project.child("session","2"),service=token("model");
  const stack=[];
  a.provide(service,1);a.defer(()=>stack.push(1));a.defer(()=>stack.push(2));
  assert.equal(a.use(service),1);assert.equal(b.find(service),undefined);
  assert.equal(a.find(token("model")),undefined);
  a.close();a.close();assert.deepEqual(stack,[2,1]);assert.throws(()=>a.use(service));
  assert.notEqual(project.child("session","1").snapshot.generation,a.snapshot.generation);
  app.close();assert.equal(b.signal.aborted,true);
});
test("依赖预检无副作用，失败反序释放，核心入口不可替换",async()=>{
  const scope=new Scope("window"),manager=new Manager(scope),service=token("x"),log=[];
  const init=()=>{log.push("init");};
  await assert.rejects(manager.start([entry("a",init,["b"]),entry("b",init,["a"])]),/循环/);
  await assert.rejects(manager.start([entry("a",init,["other"])]),/缺少/);
  assert.deepEqual(log,[]);
  await manager.start([entry("core",ctx=>ctx.provide(service,42),[],[service])],true);
  assert.throws(()=>manager.stop("core"),/核心/);
  await assert.rejects(manager.start([
    entry("late",ctx=>{ctx.defer(()=>log.push(2));ctx.use(service);},["early"]),
    entry("early",ctx=>{assert.equal(ctx.use(service),42);return ()=>log.push(1);},["core"],[service]),
  ]),/未授予/);
  assert.deepEqual(log,[2,1]);assert.deepEqual(manager.list().map(x=>x.id),["core"]);
  scope.close();assert.deepEqual(manager.list(),[]);
});
test("取消异步激活后迟到释放不影响同名新实例，升级失败恢复旧版",async()=>{
  const scope=new Scope("window"),manager=new Manager(scope),signal=Promise.withResolvers(),log=[];
  const pending=manager.start([entry("view",async()=>{await signal.promise;return ()=>log.push("old");})]);
  manager.stop("view");
  await manager.start([entry("view",()=>{log.push("new");return ()=>log.push("off");})]);
  signal.resolve();await assert.rejects(pending,/关闭/);
  assert.deepEqual(log,["new","old"]);assert.equal(manager.list().length,1);
  await assert.rejects(manager.replace(entry("view",()=>{throw Error("升级失败");})),/升级失败/);
  assert.equal(manager.list().length,1);scope.close();
  assert.deepEqual(log,["new","old","off","new","off"]);
});
test("钩子优先级、唯一性、超时、解绑和异常隔离",async()=>{
  const bus=new Hooks(),chain=hook("test","chain"),one=hook("request","single"),broadcast=hook("notice","broadcast");
  bus.on(chain,"b",n=>n*2);bus.on(chain,"a",n=>n+1);
  bus.on(chain,"slow",()=>new Promise(()=>{}),1);
  const off=bus.on(chain,"first",n=>n+2,-1);
  assert.deepEqual(await bus.emit(chain,1,10),{value:8,errors:["slow"]});
  off();off();assert.equal((await bus.emit(chain,1,10)).value,4);
  const remove=bus.on(one,"one",()=>2);
  assert.throws(()=>bus.on(one,"other",()=>0));remove();
  await assert.rejects(bus.emit(one,0));
  let received=0;
  bus.on(broadcast,"broken",()=>{throw Error();});
  bus.on(broadcast,"ok",()=>{received++;});
  assert.deepEqual((await bus.emit(broadcast,1)).errors,["broken"]);assert.equal(received,1);
});

test("不同批次不能在整组提交前依赖尚可回滚的入口",async()=>{
  const scope=new Scope("window"),m=new Manager(scope),ready=Promise.withResolvers(),gate=Promise.withResolvers();
  const log=[];
  const batch=m.start([entry("A",()=>()=>log.push("A")),entry("B",async ctx=>{
    ctx.defer(()=>log.push("B"));ready.resolve();await gate.promise;throw Error("fail");
  })]);
  await ready.promise;
  const external=m.start([entry("C",()=>{log.push("C");},["A"])]);
  const done=Promise.allSettled([batch,external]);gate.resolve();
  const results=await done;
  assert.deepEqual(results.map(x=>x.status),["rejected","rejected"]);
  assert.deepEqual(m.list(),[]);assert.deepEqual(log,["B","A"]);scope.close();
});

test("核心激活中不可停，整批预占编号，普通待激活插件可以取消",async()=>{
  const s=new Scope("window"),m=new Manager(s),gate=Promise.withResolvers();
  const core=m.start([entry("core",async()=>{await gate.promise;}),entry("after",()=>{},["core"])],true);
  try{
    assert.throws(()=>m.stop("core"),/核心/);
    assert.throws(()=>m.stop("after"),/核心/);
    await assert.rejects(m.start([entry("after",()=>{})]),/重复/);
  }finally{gate.resolve();await core.catch(()=>{});}
  assert.deepEqual(m.list().map(p=>p.id),["core","after"]);s.close();
});

test("临时服务仅本批可见；失败发布不泄漏，也不能顶掉已登记实例",async()=>{
  const s=new Scope("window"),m=new Manager(s),key=token("sample"),ready=Promise.withResolvers(),gate=Promise.withResolvers();
  const staged=m.start([entry("origin",async ctx=>{
    ctx.provide(key,17);ready.resolve();await gate.promise;throw Error("回滚");
  },[],[key])]);
  await ready.promise;
  const during=s.find(key);
  const other=m.start([entry("reader",ctx=>{ctx.use(key);},[],[key])]);
  const done=Promise.allSettled([staged,other]);gate.resolve();const results=await done;
  assert.equal(during,undefined);assert.deepEqual(results.map(x=>x.status),["rejected","rejected"]);assert.equal(s.find(key),undefined);
  await m.start([entry("read",ctx=>assert.equal(ctx.use(key),23),["provide"],[key]),
    entry("provide",ctx=>ctx.provide(key,23),[],[key])]);
  assert.equal(s.use(key),23);
  await assert.rejects(m.start([entry("again",ctx=>ctx.provide(key,500),[],[key])]),/重复/);
  assert.equal(s.use(key),23);m.stop("read");m.stop("provide");assert.equal(s.find(key),undefined);s.close();
});

test("装配中的消费者保护其既有必需依赖，取消后释放占用",async()=>{
  const s=new Scope("window"),m=new Manager(s),gate=Promise.withResolvers();
  await m.start([entry("dep",()=>{})]);
  const consumer=m.start([entry("later",async()=>{await gate.promise;},["dep"])]);
  const ended=Promise.allSettled([consumer]);let locked=false;
  try{m.stop("dep");}catch{locked=true;}
  m.stop("later");gate.resolve();await ended;
  assert.equal(locked,true);m.stop("dep");assert.deepEqual(m.list(),[]);s.close();
});

test("同期同能力冲突仅提交一方，无半批服务和重复清理",async()=>{
  const s=new Scope("window"),m=new Manager(s),a=token("a"),b=token("b"),gate=Promise.withResolvers();
  const log=[];
  const pending=m.start([entry("delayed",async ctx=>{
    ctx.provide(a,1);ctx.provide(b,2);ctx.defer(()=>log.push("off"));await gate.promise;
  },[],[a,b])]);
  const done=Promise.allSettled([pending]);
  try{await m.start([entry("winner",ctx=>ctx.provide(b,3),[],[b])]);}finally{gate.resolve();await done;}
  assert.equal(s.find(a),undefined);assert.equal(s.use(b),3);assert.deepEqual(log,["off"]);s.close();
});

test("用户在升级期间显式停用，不因旧升级回执失败而复活已撤销插件",async()=>{
  for(const relaunch of [false,true]){
    const s=new Scope("window"),m=new Manager(s),gate=Promise.withResolvers(),log=[];
    await m.start([entry("item",()=>{log.push("origin");return ()=>log.push("off");})]);
    const op=m.replace(entry("item",async()=>{await gate.promise;}));
    const result=Promise.allSettled([op]);m.stop("item");
    if(relaunch)await m.start([entry("item",()=>{log.push("manual");})]);
    gate.resolve();assert.equal((await result)[0].status,"rejected");
    assert.deepEqual(m.list().map(x=>x.id),relaunch?["item"]:[]);
    assert.deepEqual(log,relaunch?["origin","off","manual"]:["origin","off"]);s.close();
  }
});

test("启动配置：可选组失败撤回同组全部登记，后续可选组与核心继续可用",async()=>{
  const scope=new Scope("window"),m=new Manager(scope),calls=[];
  const fail=entry("settings",ctx=>{ctx.defer(()=>calls.push("off"));throw Error("fixture");},["render"]);
  const errors=await bootProfile(m,[entry("render",()=>{})],[
    {name:"prefs",entries:[entry("catalog",()=>()=>calls.push("catalog-off"),["render"]),fail]},
    {name:"inspector",entries:[entry("inspector",()=>()=>calls.push("inspector-off"),["render"])]},
  ],()=>!scope.signal.aborted);
  assert.deepEqual(errors,["prefs"]);assert.deepEqual(m.list().map(x=>x.id),["render","inspector"]);
  assert.deepEqual(calls,["off","catalog-off"]);scope.close();assert.deepEqual(calls,["off","catalog-off","inspector-off"]);
});
test("必需组失败不尝试可选入口；回收中的窗口不再启动后续组",async()=>{
  const s=new Scope("window"),m=new Manager(s);let n=0;
  const opt=[{name:"other",entries:[entry("other",()=>{n++;})]}];
  await assert.rejects(bootProfile(m,[entry("shell",()=>{throw Error("fixture");})],opt,()=>true));
  assert.equal(n,0);assert.deepEqual(m.list(),[]);
  await bootProfile(m,[entry("shell",()=>{})],opt,()=>false);
  assert.equal(n,0);s.close();
});

test("旧视图失效后中止运行中的钩子，迟到结果不进入后续消费者",async()=>{
  const s=new Scope("window"),view=s.child("view","A"),bus=new Hooks(),key=hook("changed","chain");
  const started=Promise.withResolvers(),late=Promise.withResolvers();let forwarded=0,signal;
  bus.on(key,"first",async(v,active)=>{signal=active;started.resolve();await late.promise;return v+1;});
  bus.on(key,"next",()=>{forwarded++;});
  const result=bus.emit(key,1,100,view.signal);
  await started.promise;view.close();late.resolve();
  assert.equal(signal.aborted,true);assert.equal((await result).cancelled,true);assert.equal(forwarded,0);
  s.close();
});
test("窗口释放钩子注册和进行中的调用；重复释放安全，关闭后不接新注册",async()=>{
  const bus=new Hooks(),key=hook("external","single"),started=Promise.withResolvers();
  const off=bus.on(key,"worker",(_,signal)=>{started.resolve(signal);return new Promise(()=>{});});
  const call=bus.emit(key,1,1000);const signal=await started.promise;
  const rejected=assert.rejects(call);bus.close();bus.close();off();await rejected;
  assert.equal(signal.aborted,true);assert.throws(()=>bus.on(key,"late",()=>{}));
  await assert.rejects(bus.emit(key,1));
});
test("runtime 切视图中止旧 viewChanged 钩子，关闭窗口同步释放总线",async()=>{
  const rt=await boot();
  let bus;
  await rt.install("test-probe",[entry("probe",ctx=>{bus=ctx.use(events);},["core.hooks"],[events])]);
  const seen=[];let firstSignal,secondSignal;
  const firstStarted=Promise.withResolvers(),firstGate=Promise.withResolvers(),secondStarted=Promise.withResolvers();
  bus.on(viewChanged,"first",async(snap,sig)=>{
    if(snap.key==="chat"){firstSignal=sig;firstStarted.resolve();await firstGate.promise;}
    else{secondSignal=sig;secondStarted.resolve();await new Promise(()=>{});}
  },0);
  bus.on(viewChanged,"after",snap=>{seen.push(snap.key);},1);
  rt.select("p1","s1","chat");
  await firstStarted.promise;
  rt.select("p1","s1","settings");
  firstGate.resolve();
  await secondStarted.promise;
  assert.equal(firstSignal.aborted,true);
  assert.deepEqual(seen,[]);
  rt.close();rt.close();
  assert.equal(secondSignal.aborted,true);
  assert.throws(()=>bus.on(viewChanged,"late",()=>{}));
  await assert.rejects(bus.emit(viewChanged,{level:"view",key:"x",generation:999}));
});
test("已取消信号调用 emit 直接短路，不执行处理器",async()=>{
  const s=new Scope("window"),v=s.child("view","A"),bus=new Hooks(),key=hook("short","chain");
  let ran=0;
  bus.on(key,"h",()=>{ran++;return 2;});
  v.close();
  const res=await bus.emit(key,1,100,v.signal);
  assert.equal(ran,0);assert.deepEqual(res,{value:1,errors:[],cancelled:true});
  s.close();
});
