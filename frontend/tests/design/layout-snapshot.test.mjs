import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

const require=createRequire(new URL("../../../client/package.json",import.meta.url));
const {transformSync}=require("esbuild");
const source=readFileSync(new URL("../../src/core/layout.ts",import.meta.url),"utf8");
const js=transformSync(source,{loader:"ts",format:"esm",target:"es2022"}).code;
const {widthSource,layoutSnapshot}=await import("data:text/javascript;base64,"+Buffer.from(js).toString("base64"));

test("回退入口：首进窄窗临时侧栏不破坏展开偏好或显式工具全屏",()=>{
  let width=0;
  for(const left of [240,260,308,390,480,640]) for(const collapsed of [true,false]){
    const normal=layoutSnapshot(()=>width,left,400,collapsed,true,false,true);
    const full=layoutSnapshot(()=>width,left,400,collapsed,true,true,true);
    for(width=320;width<1680;width++){
      const f=normal();
      assert.equal(f.navDrawer,width<Math.max(640,left+328),String(width));
      assert.equal(f.fits,!f.navDrawer&&width>=724+(collapsed?0:left));
      if(f.navDrawer)assert.ok(f.left<=width-32&&f.left<=308);
      else if(!collapsed)assert.ok(width-left-8>=320);
      assert.equal(full().full,true);
      assert.equal(f.full,false);
      assert.strictEqual(normal(),f);
    }
    width=320;
    assert.equal(normal().left,288);
    width=1360;
    assert.equal(normal().navDrawer,false);
  }
});

test("分栏边界在通知前提交；0 宽和同侧宽度变化不干扰编辑",t=>{
  const prev=Object.fromEntries(["window","document","requestAnimationFrame","cancelAnimationFrame","ResizeObserver"]
    .map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  t.after(()=>{for(const [name,desc] of Object.entries(prev)) {
    if(desc)Object.defineProperty(globalThis,name,desc);else delete globalThis[name];
  }});
  let observer,scheduled;
  Object.assign(globalThis,{
    window:{innerWidth:1024},
    document:{addEventListener(){},removeEventListener(){}},
    requestAnimationFrame:f=>{scheduled=f;return 1;},cancelAnimationFrame:()=>{scheduled=undefined;},
    ResizeObserver:class {constructor(f){observer=f;} observe(){} disconnect(){}},
  });
  const events=[];
  const root={clientWidth:1360};
  const source=widthSource(root,narrow=>events.push([narrow,source.value()]));
  const stop=source.subscribe(()=>events.push(source.value()));
  const send=(...sizes)=>{
    for(const size of sizes){
      root.clientWidth=size;
      observer([{contentRect:{width:size}}]);
    }
    scheduled?.();scheduled=undefined;
  };
  send(960,724);send(0);send(723);send(719,640);send(725,710);send(724);send(1280);
  assert.deepEqual(events,[724,[true,723],723,640,710,[false,724],724,1280]);
  stop();
  send(320);
  assert.equal(source.value(),1280);
});
