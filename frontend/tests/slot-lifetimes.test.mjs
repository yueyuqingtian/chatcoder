import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

const require = createRequire(new URL("../../client/package.json", import.meta.url));
const { transformSync } = require("esbuild");
const source = readFileSync(new URL("../src/core/slots.ts", import.meta.url), "utf8");
const js = transformSync(source, { loader: "ts", format: "esm", target: "es2022" }).code;
const { WebKernel, Slots } = await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
const client = (name, activate, deps = []) => ({
  manifest: { name, exports: { "./client": "./index.js" }, dsh: { client: { platform: "web", inject: deps } } },
  activate,
});

test("同一批次不唤醒无关渲染器，清空重挂也只通知一次", () => {
  const app = new WebKernel({});
  const s = app.slots;
  const stats = { all: 0, live: 0, other: 0 };
  const a = s.subscribe(() => stats.all++);
  const b = s.subscribeTo("live", () => stats.live++);
  const c = s.subscribeTo("other", () => stats.other++);
  const stop = app.boot([client("live", ({ slots }) => {
    slots.declare("live", "keyed");
    for (let i = 0; i < 42; i++) slots.register({slot:"live",id:"e"+i,key:"k"+i,component:i});
  })]);
  assert.deepEqual(stats, { all: 1, live: 1, other: 0 });
  assert.equal(s.component("live", "k41"), 41);
  stop(); stop();
  assert.deepEqual(stats, { all: 2, live: 2, other: 0 });
  a(); b(); c();
  s.declare("other", "single"); s.register({slot:"other",id:"x",component:1});
  assert.deepEqual(stats, { all: 2, live: 2, other: 0 });
});

test("已脱离的父项不再能渲染子项；同名重建运行新一轮注入和销毁", () => {
  const app = new WebKernel({});
  const s = app.slots;
  s.declare("root", "single");
  const calls = [];
  const removeTools = app.boot([client("tools", ({ slots, effect }) => {
    slots.inject("panel", () => {
      calls.push("panel");
      effect(() => calls.push("close-panel"));
      slots.register({slot:"panel",id:"group",component:"group",
        children: {menu:{kind:"list",scope:"root"}}});
    });
    slots.inject("menu", () => {
      calls.push("menu");
      slots.register({slot:"menu",id:"copy",component:"copy"});
      return () => calls.push("close-menu");
    });
  })]);
  const add = () => s.register({slot:"root",id:"base",component:"settings",
    children: {panel:{kind:"single",scope:"root"}}});
  for (let i = 0; i < 30; i++) {
    const off = add();
    const [owner] = s.resolve("root");
    const [panel] = s.resolveChild(owner, "panel");
    assert.equal(s.resolveChild(panel, "menu")[0].owner, "tools");
    assert.throws(() => s.resolveChild(owner, "menu"), /未声明/);
    assert.equal(s.resolve("menu").length, 1);
    off(); off();
    assert.throws(() => s.resolveChild(owner, "panel"), /失效/);
    assert.deepEqual(s.resolve("menu"), []);
    assert.deepEqual(s.resolve("panel"), []);
    assert.deepEqual(calls.slice(-4), ["panel","menu","close-menu","close-panel"]);
  }
  removeTools();
  const off = add();
  assert.equal(s.resolve("panel").length, 0);
  assert.equal(calls.length, 120);
  off();
});

test("注入失败只撤销刚刚建立的资源，错误回调不会影响下一次挂载", () => {
  const app = new WebKernel({});
  const s = app.slots;
  s.declare("root","single");
  let fail = true;
  let stopped = 0;
  const unbind = app.boot([client("deferred", ({slots,effect}) => {
    slots.inject("a", () => {
      effect(() => stopped++);
      slots.registerFactory("repeat", () => "ok");
      if (fail) throw new Error("注入回退");
    });
  })]);
  const add = () => s.register({slot:"root",id:"provider",component:"ok",
    children: {a:{kind:"single",scope:"root"},b:{kind:"list",scope:"root"}}});
  assert.throws(add, /注入回退/);
  assert.equal(stopped,1);
  assert.equal(s.resolve("root").length,0);
  assert.throws(() => s.renderFactorySlot("repeat",{}));
  fail = false;
  const occupied = s.declare("b","keyed");
  assert.throws(add,/重复/);
  assert.throws(() => s.renderFactorySlot("repeat",{}));
  occupied();
  const off = add();
  assert.equal(s.renderFactorySlot("repeat",{}),"ok");
  unbind();
  assert.throws(() => s.renderFactorySlot("repeat",{}));
  assert.equal(s.resolve("root").length,1);
  off();
});

test("注册表只缓存候选，不缓存责任链或高阶组件的运行时输入", () => {
  const s = new Slots();
  const dispose = s.declare("keys","keyed");
  const remove = s.register({slot:"keys",id:"base",key:"k",component:1,priority:10});
  const a = s.resolve("keys"); a.length = 0;
  assert.equal(s.component("keys","k"),1);
  const override = s.register({slot:"keys",id:"override",key:"k",component:2});
  assert.equal(s.component("keys","k"),2);
  override();
  assert.equal(s.component("keys","k"),1);
  dispose();
  s.declare("keys","keyed");
  s.register({slot:"keys",id:"base",key:"k",component:3});
  const version = s.version("keys");
  remove();
  assert.equal(s.version("keys"),version);
  assert.equal(s.component("keys","k"),3);
  s.declare("c","chain");
  s.register({slot:"c",id:"match",component:"match",select:p=>p.hit});
  assert.equal(s.resolve("c",undefined,{hit:0})[0].matched,0);
  assert.deepEqual(s.resolve("c",undefined,{hit:null}),[]);
  s.declare("h","hoc");
  s.register({slot:"h",id:"a",component:c=>"all("+c+")"});
  s.register({slot:"h",id:"a",key:"x",component:c=>"x("+c+")",priority:30});
  assert.equal(s.wrap("h","x",1),"x(1)");
  assert.equal(s.wrap("h","y",2),"all(2)");
});

test("插件退场时注销订阅和工厂，故障监听者不阻断其他更新或导致残留", () => {
  const s = new Slots();
  let notified = 0;
  const err = console.error, errors = [];
  console.error = (...args) => errors.push(args[0]);
  try {
    const off = s.subscribe(() => { throw new Error("监听失败"); });
    const watch = s.subscribeTo("f", () => notified++);
    const release = s.registerFactory("f", () => 7);
    assert.equal(s.renderFactorySlot("f",{}),7);
    release(); release(); off(); watch();
    assert.equal(notified,2);
    assert.equal(errors.length,2);
    assert.throws(() => s.renderFactorySlot("f",{}));
  } finally { console.error = err; }
});

test("污染调用方的提供标识数组也不会破坏卸载依赖", () => {
  const app = new WebKernel({});
  const log = [];
  const producer = client("provider", () => 10);
  producer.provides = ["num"];
  const consumer = client("user", ({effect}) => effect(() => log.push("done")), ["num"]);
  const stop = app.boot([producer,consumer]);
  producer.provides[0] = "slots";
  app.unmount("provider");
  assert.deepEqual(log,["done"]);
  stop();
  assert.throws(()=>app.boot([consumer]),/缺失/);
  app.boot([client("ok",()=>{},["slots"])])();
});

const dsh = transformSync(readFileSync(new URL("../src/core/dsh.ts", import.meta.url), "utf8"), {
  loader: "ts", format: "esm", target: "es2022",
}).code;
const { reviewedSettingsLinker, SETTINGS_MODULE, PLUGIN_MANAGER_MODULE, DSH_RELEASE } =
  await import("data:text/javascript;base64," + Buffer.from(dsh).toString("base64"));

const section = {name:"settings.section",id:"display-text"};
const bundle = {name:"plugins.bundle.config",key:"@local/sample"};
const row = {name:"plugins.row.config",key:"@local/sample#header"};
const makeSettings = factory => ({
  manifest: client("@local/sample", null, [SETTINGS_MODULE,PLUGIN_MANAGER_MODULE]).manifest,
  grants:[{...section},{...bundle},{...row}],
  factory,
});
const providers = [
  client(SETTINGS_MODULE, ({slots})=>slots.declare(section.name,"list")),
  client(PLUGIN_MANAGER_MODULE, ({slots})=>{
    slots.declare(bundle.name,"keyed"); slots.declare(row.name,"keyed");
  }),
];

test("rc.2 已审核的设置与配置按明确 id/key 装卸，标题延迟求值，开关复用无残留", () => {
  assert.equal(DSH_RELEASE, "dsh-v0.3.0-rc.2");
  const app = new WebKernel({react:{}});
  let labels=0, closed=0;
  const addon=makeSettings(req=>{
    assert.throws(()=>req("unknown"),/未提供/);
    return {inject:["slots"],apply(ctx,config){
      assert.deepEqual(config,{});
      ctx.slots.inject(section.name,()=>ctx.slots.register({
        ...section, order:30, label:()=>String(++labels),
      },"section"));
      ctx.slots.inject(bundle.name,()=>ctx.slots.register(bundle,"bundle"));
      ctx.slots.inject(row.name,()=>ctx.slots.register(row,"row"));
      assert.throws(()=>ctx.slots.inject("assets",()=>{}),/未授权/);
      assert.throws(()=>ctx.slots.register({...section,id:"other",order:10,label:"错误"},"bad"),/未授权/);
      assert.throws(()=>ctx.slots.register({...row,key:"@local/sample#other"},"bad"),/未授权/);
      assert.throws(()=>ctx.slots.register({...section,order:0},"bad"),/缺少/);
      return ()=>closed++;
    }};
  });
  const link=reviewedSettingsLinker([addon]);
  assert.throws(()=>link({...addon}),/未审核/);
  addon.grants[0].id="other";
  addon.factory=()=>{ throw new Error("不得执行未审核工厂"); };
  const plugin=link(addon);
  assert.throws(()=>app.boot([plugin]),/缺失/);
  for(let i=0;i<3;i++){
    const off=app.boot([plugin,...providers]);
    const [item]=app.slots.resolve(section.name);
    assert.equal(item.owner,"@local/sample");
    assert.equal(labels,i);
    assert.equal(item.metadata.label(),String(i+1));
    assert.equal(app.slots.component(bundle.name,bundle.key),"bundle");
    assert.equal(app.slots.component(row.name,row.key),"row");
    assert.equal(app.slots.component(row.name,bundle.key),undefined);
    app.unmount(PLUGIN_MANAGER_MODULE);
    assert.equal(app.slots.resolve(section.name).length,0);
    off(); off(); assert.equal(closed,i+1);
  }
});

test("rc.2 未声明宿主依赖、重复授权、类型与地址不符时在调用工厂前终止",()=>{
  const addon=makeSettings(()=>{ throw new Error("不应执行"); });
  addon.manifest.dsh.client.inject=[SETTINGS_MODULE];
  const link=reviewedSettingsLinker([addon]);
  assert.throws(()=>link(addon),/依赖/);
  for(const grant of [section, {...row,key:"a"}, {...row,key:"a#b#c"}, {...bundle,key:"a#b"}, {name:"unavailable",id:"a"}])
    assert.throws(()=>reviewedSettingsLinker([{...addon,grants:[section,grant]}]),/授权/);
});
