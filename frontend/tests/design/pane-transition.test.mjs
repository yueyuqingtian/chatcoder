/** 使用真实 PerfBus、面板过渡、收尾队列。测试页只替换浏览器时钟、偏好和指标采集。 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";

const client = new URL("../../../client/", import.meta.url);
const { transformSync } = createRequire(new URL("package.json",client))("esbuild");
const sources = ["bus","reconcile","paneTransition"].map(name => {
  const source = readFileSync(new URL("src/perf/"+name+".ts",client),"utf8");
  return [name,transformSync(source,{loader:"ts",format:"cjs",target:"es2022"}).code];
});

function browser() {
  const classes=new Set(), callbacks=[], frames=new Map(), notifications=[], edges=[], tasks=[];
  let frameId=0;
  const body={classList:{
    add:cls=>classes.add(cls), remove:cls=>classes.delete(cls), contains:cls=>classes.has(cls),
  }};
  const settings={motionLevel:"full",system:false};
  const modules=new Map([
    ["./metrics",{recordReconcile:()=>{}}],
    ["../store/ui",{useUiStore:{getState:()=>settings}}],
  ]);
  const globals={
    performance:{now:()=>0}, document:{body,documentElement:{getAttribute:()=>null}},
    getComputedStyle:()=>({getPropertyValue:key=>key==="--dur-pane"?"calc(260ms * 1)":"1"}),
    CustomEvent:class {constructor(type){this.type=type;}},
    window:{
      matchMedia:()=>({matches:settings.system}), dispatchEvent:e=>edges.push(e.type),
      setTimeout:(fn,ms)=>{callbacks.push({fn,ms});return callbacks.length;},
    },
    requestAnimationFrame:fn=>{frames.set(++frameId,fn);return frameId;},
    cancelAnimationFrame:id=>frames.delete(id),
    require:id=>{assert.ok(modules.has(id),id);return modules.get(id);},
  };
  for (const [name,js] of sources) {
    const module={exports:{}};
    runInNewContext(js,{...globals,module},{filename:name+".ts"});
    modules.set("./"+name,module.exports);
  }
  const bus=modules.get("./bus"), reconcile=modules.get("./reconcile");
  bus.subscribe(b=>notifications.push([b,classes.has("panel-animating")]));
  reconcile.registerReconcileTask("layout",20,"核对最终几何",()=>tasks.push("layout"));
  return {bus,reconcile,settings,notifications,callbacks,edges,tasks,frames,
    apply:modules.get("./paneTransition").applyPaneUpdate,
    marked:()=>classes.has("panel-animating"),
    flush() { for (const [id,fn] of frames) { frames.delete(id); fn(); } },
  };
}
const pair=["chatcoder:pane-change-start","chatcoder:panel-drag-end"];

test("最后一帧先摘 DOM 再发 idle，下一次开合仍会通知",()=>{
  const b=browser();
  for(let n=0;n<2;n++) {
    b.apply(()=>{assert.ok(b.marked());assert.ok(b.bus.isBusy());});
    const end=b.callbacks.shift();
    assert.equal(end.ms,300);
    end.fn();end.fn();
    assert.deepEqual(b.notifications.slice(-2),[[true,false],[false,false]]);
    assert.equal(b.bus.isBusy(),false);
    assert.equal(b.frames.size,1);
    b.flush();
  }
  assert.deepEqual(b.edges,[...pair,...pair]);
  assert.deepEqual(b.tasks,["layout","layout"]);
});

test("左右栏交错、定时器乱序和重复回调：只捕获一次，最后才收尾",()=>{
  const b=browser();
  for (let i=0;i<3;i++) b.apply(()=>{});
  assert.equal(b.bus.debugState().counts["panel-anim"],3);
  for (const n of [1,0,1]) {
    b.callbacks[n].fn();
    assert.ok(b.marked());
    assert.ok(b.bus.isBusy());
    assert.equal(b.notifications.length,1);
    assert.equal(b.frames.size,0);
  }
  b.callbacks[2].fn();
  assert.equal(b.bus.isBusy(),false);
  assert.equal(b.marked(),false);
  assert.deepEqual(b.edges,pair);
  b.flush();
  assert.deepEqual(b.tasks,["layout"]);
});

test("系统减弱、应用减弱和关闭动效：不启动定时器，也不漏掉结束信号",()=>{
  for(const [motionLevel,system] of [["full",true],["reduced",false],["off",false]]){
    const b=browser();
    Object.assign(b.settings,{motionLevel,system});
    b.apply(()=>{});
    assert.equal(b.callbacks.length,0);
    assert.deepEqual(b.notifications,[[true,false],[false,false]]);
    assert.deepEqual(b.edges,pair);
    b.flush();
    assert.deepEqual(b.tasks,["layout"]);
  }
});

test("分隔条仍在拖动时，不把面板结束当作全局静止",()=>{
  const b=browser();
  b.bus.acquire("panel-drag");
  b.apply(()=>{});
  b.callbacks[0].fn();
  assert.ok(b.bus.isBusy());
  assert.equal(b.marked(),false);
  assert.equal(b.frames.size,0);
  assert.equal(b.notifications.length,1);
  assert.ok(b.reconcile.isReconcilePending());
  b.bus.release("panel-drag");
  b.flush();
  assert.deepEqual(b.tasks,["layout"]);
  assert.deepEqual(b.notifications.at(-1),[false,false]);
});

test("布局提交异常原样抛出，单次和嵌套都不泄漏忙状态",()=>{
  const b=browser();
  const fault=new Error("synthetic");
  assert.throws(()=>b.apply(()=>{throw fault;}),e=>e===fault);
  assert.equal(b.callbacks.length,0);
  assert.equal(b.bus.isBusy(),false);
  assert.equal(b.marked(),false);
  b.apply(()=>assert.throws(()=>b.apply(()=>{throw fault;}),e=>e===fault));
  assert.equal(b.callbacks.length,1);
  assert.ok(b.marked());
  b.callbacks[0].fn();
  assert.equal(b.bus.debugState().counts["panel-anim"],0);
  assert.equal(b.marked(),false);
  assert.deepEqual(b.edges,[...pair,...pair]);
});
