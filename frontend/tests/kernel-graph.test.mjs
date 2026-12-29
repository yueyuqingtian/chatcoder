/** plan-20261216：只使用本地合成声明，核对依赖图与实例隔离。不调用实际插件代码。 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
const require = createRequire(new URL("../../client/package.json", import.meta.url));
const { transformSync } = require("esbuild");
const source = readFileSync(new URL("../src/core/slots.ts", import.meta.url), "utf8");
const js = transformSync(source,{loader:"ts",format:"esm",target:"es2022"}).code;
const {WebKernel} = await import("data:text/javascript;base64,"+Buffer.from(js).toString("base64"));

function pkg(name, needs, activate, extra={}) {
  return {manifest:{name,exports:{"./client":"./client.js"},
    dsh:{client:{platform:"web",inject:needs,...extra}}},activate};
}

test("每个已审模块只持有显式依赖和平台默认导入；释放后不再持有旧组件",()=>{
  const react={}, value={palette: "demo"}, app=new WebKernel({react,unusedPlatform:{}});
  let held,late,closing;
  const stop=app.boot([
    pkg("private",[],()=>({})),
    {...pkg("theme",[],()=>value),provides:["face","face/narrow"]},
    pkg("display",["face"],({modules,effect,slots})=>{
      held=modules;
      assert.equal(modules.get("face"),value);
      assert.equal(modules.get("face/narrow"),value);
      assert.equal(modules.get("slots"),slots);
      assert.equal(modules.get("react"),react);
      effect(()=>{closing=modules.get("face");});
      late=()=>modules.get("face");
    },{external:["face","face/narrow"]}),
  ]);
  assert.deepEqual([...held.keys()].sort(),["face","face/narrow","react","slots"]);
  app.unmount("theme");
  assert.equal(closing,value);
  assert.equal(held.size,0);
  assert.equal(late(),undefined);
  stop();stop();
});

test("撤销过程中不得向即将释放的声明添加依赖；逆序停用只影响下游",()=>{
  const app=new WebKernel({});
  const ended=[];
  let error="";
  const stop=app.boot([
    pkg("room",[],({effect})=>effect(()=>ended.push("room"))),
    pkg("live",["room"],({effect})=>effect(()=>{
      ended.push("live");
      try { app.boot([pkg("late",["room"],()=>ended.push("bad"))]); }
      catch(e) { error=e.message; }
    })),
    pkg("title",["live","room"],({effect})=>effect(()=>ended.push("title"))),
    pkg("other",[],({effect})=>effect(()=>ended.push("other"))),
  ]);
  app.unmount("room");
  assert.deepEqual(ended,["title","live","room"]);
  assert.match(error,/卸载|释放|缺失/);
  const second=app.boot([pkg("room",[],()=>42),pkg("late",["room"],({modules})=>
    assert.equal(modules.get("room"),42))]);
  stop();
  assert.deepEqual(ended,["title","live","room","other"]);
  second();
});

test("声明缺失或循环时不激活可达的无关局部批次；激活中失败仍逆序回退",()=>{
  const app=new WebKernel({});
  const updates=[];
  const first=pkg("local",[],({effect})=>{updates.push("+");effect(()=>updates.push("-"));});
  assert.throws(()=>app.boot([first,pkg("wait",["missing"],()=>{})]),/缺失/);
  assert.throws(()=>app.boot([first,pkg("a",["b"],()=>{}),pkg("b",["a"],()=>{})]),/循环/);
  assert.deepEqual(updates,[]);
  let stale;
  assert.throws(()=>app.boot([first,pkg("fail",["local"],({modules})=>{stale=modules;throw Error("故障");})]),/故障/);
  assert.equal(stale.size,0);
  assert.deepEqual(updates,["+","-"]);
  app.boot([first])();
  assert.deepEqual(updates,["+","-","+","-"]);
});

test("声明顺序、优先到达、外部别名及新近就绪打破平手，与原贪心参考等价",()=>{
  let seed=112358;
  const rand=n=>((seed=Math.imul(seed,1664525)+1013904223>>>0)%n);
  for(let i=0;i<64;i++) {
    const input=[],wanted=[],actual=[],stopped=[],app=new WebKernel({});
    for(let j=0;j<40;j++) {
      const key="s"+j, deps=Array.from({length: j ? rand(4) : 0},()=>"s"+rand(j));
      input.splice(rand(input.length+1),0,pkg(key,deps,({effect})=>{
        actual.push(key);
        effect(()=>stopped.push(key));
      },{immediately:rand(3)===0,external:deps.slice(0,1)}));
    }
    const pending=input.map(row=>row.manifest).sort((a,b)=>Number(b.dsh.client.immediately)-Number(a.dsh.client.immediately));
    while(pending.length) {
      const next=pending.findIndex(m=>m.dsh.client.inject.every(dep=>wanted.includes(dep)));
      wanted.push(pending.splice(next,1)[0].name);
    }
    const stop=app.boot(input);
    assert.deepEqual(actual,wanted);
    stop();
    assert.deepEqual(stopped,wanted.reverse());
  }
});

test("512 层逆序链接：不复制整张已装模块表；停止后清空活跃引用",()=>{
  const app=new WebKernel({}),views=[],closed=[];
  const chain=Array.from({length:512},(_,n)=>pkg("p"+n,n?["p"+(n-1)]:[],({effect,modules})=>{
    views.push(modules);
    effect(()=>closed.push(n));
    return n;
  })).reverse();
  const stop=app.boot(chain);
  const active=views.reduce((sum,v)=>sum+v.size,0);
  app.unmount("p0");
  const retired=views.reduce((sum,v)=>sum+v.size,0);
  console.log("512 graph records",JSON.stringify({active,retired,closed:closed.length}));
  assert.equal(active,1023);
  assert.equal(retired,0);
  assert.deepEqual(closed,Array.from({length:512},(_,i)=>511-i));
  stop();stop();
});
