import {loadPureTS} from "./load-pure-ts.mjs";
import {test} from "node:test";
import assert from "node:assert/strict";
const {frameBudget}=await loadPureTS("core-plugins/scheduler.ts");
const {solveLayout,layoutReasons,sameLayout}=await loadPureTS("core/layout.ts");

test("窄窗直接降级，恢复停靠有滞回，不写回期望宽度",()=>{
  const solve=(width,previous)=>solveLayout(width,300,410,false,true,false,previous);
  let view=solve(1360);
  assert.deepEqual(layoutReasons(view),[]);
  assert.equal(sameLayout(view,solve(1361,view)),true);
  for(const w of [963,964,965,963,974]){
    view=solve(w,view);
    assert.equal(view.navDrawer,true);
  }
  view=solve(976,view);
  assert.equal(view.navDrawer,false);
  for(const w of [723,724,725,723,734]){
    view=solve(w,view);
    assert.equal(view.toolDrawer,true);
    assert.deepEqual(layoutReasons(view).map(x=>x.region),["start","end"]);
  }
  view=solve(736,view);
  assert.equal(view.toolDrawer,false);
  view=solve(1360,view);
  assert.deepEqual([view.left,view.right],[300,410]);
});

test("同帧只保留最新显示通知，拖动暂停后台，过期后不饥饿",()=>{
  let now=0,step,scheduled=0;
  const engine=frameBudget(fn=>{step=fn;return ++scheduled;},()=>{},()=>now);
  const order=[],key=Symbol();
  engine.interact(true);
  engine.enqueue(Symbol(),3,()=>order.push("idle"));
  const cancel=engine.enqueue(key,1,()=>order.push("old"));
  engine.enqueue(key,1,()=>order.push("new"));cancel();
  assert.equal(scheduled,1);
  step(16);
  assert.deepEqual(order,["new"]);
  now=1100;step(1100);
  assert.deepEqual(order,["new","idle"]);
  assert.equal(engine.stats().pending,0);
  for(let i=0;i<96;i++)engine.enqueue(Symbol(),2,()=>{});
  assert.equal(engine.enqueue(Symbol(),3,()=>{}),null);
  engine.enqueue(Symbol(),1,()=>order.push("visible"));
  assert.equal(order.at(-1),"visible");
  engine.dispose();assert.equal(engine.stats().pending,0);
});
