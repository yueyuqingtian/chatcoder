import {test} from "node:test";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {transformSync}=require("esbuild");
async function load(name){
  const file=new URL("../src/core/"+name+".ts",import.meta.url);
  const {code}=transformSync(readFileSync(file,"utf8"),{loader:"ts",format:"esm",target:"es2022"});
  return import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));
}

const {WebKernel}=await load("slots");
const {createChoices}=await load("choicePlugins");
const base=(slot,replaceable=true)=>({id:"builtin."+slot,slot,component:slot,builtin:true,replaceable});
const choice=(slot,id)=>({id,slot,component:id,builtin:false,replaceable:true});

test("旧组件注册在实际 WebKernel 下，切换仅影响目标槽位并能卸载回退",()=>{
  const app=new WebKernel({});
  const catalog=createChoices(app);
  const counts={history:0,home:0,catalog:0};
  catalog.register(base("history"));
  catalog.register(base("home"));
  const before=catalog.read("history");
  const offs=[
    catalog.observe("history",()=>counts.history++),
    catalog.observe("home",()=>counts.home++),
    catalog.subscribe(()=>counts.catalog++),
  ];
  const alt=choice("home","reviewed.classic");
  catalog.register(alt);
  assert.equal(catalog.all().length,3);
  assert.deepEqual(counts,{history:0,home:0,catalog:1});
  assert.equal(app.slots.component("workbench.surface.home.choices",alt.id).id,alt.id);
  assert.equal(catalog.select("home",alt.id),true);
  assert.equal(catalog.select("home",alt.id),true);
  assert.equal(catalog.read("home").component,alt.id);
  assert.equal(counts.home,1);
  assert.equal(catalog.select("history",alt.id),false);
  catalog.remove(alt.id);
  assert.equal(catalog.read("home").id,"builtin.home");
  assert.equal(catalog.read("history"),before);
  assert.deepEqual(counts,{history:0,home:2,catalog:3});
  catalog.register(alt);
  assert.equal(catalog.select("home",alt.id),true);
  assert.equal(catalog.select("home","builtin.home"),true);
  assert.equal(counts.home,4);
  offs.forEach(stop=>stop());
  catalog.dispose();
  assert.equal(app.slots.resolve("workbench.surface.home.choices").length,0);
  assert.equal(catalog.read("home"),null);
  const next=createChoices(app);
  next.register(base("home"));
  assert.equal(next.read("home").id,"builtin.home");
  next.dispose();
});

test("未审核标识不遮盖内置登记，重复登记与不存在的偏好不生效",()=>{
  const app=new WebKernel({});
  const catalog=createChoices(app);
  catalog.register(choice("before","late"));
  catalog.register(base("fixed",false));
  catalog.register(choice("fixed","alt"));
  catalog.register(base("home"));
  catalog.register(base("home"));
  catalog.register(choice("home","builtin.replacement"));
  catalog.register(choice("home","ok"));
  catalog.register(choice("home","ok"));
  assert.equal(catalog.all().length,3);
  assert.equal(catalog.select("before","late"),false);
  assert.equal(catalog.select("fixed","alt"),false);
  assert.equal(catalog.select("home","builtin.replacement"),false);
  catalog.remove("builtin.home");
  assert.equal(catalog.read("home").id,"builtin.home");
  catalog.dispose();
});
