import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {outputFiles}=require("esbuild").buildSync({entryPoints:[fileURLToPath(new URL("../src/core/navigationActions.ts",import.meta.url))],
  bundle:true,write:false,platform:"node",format:"esm",target:"es2022"});
const {PANEL_MODULE,PANEL_ACTIONS,panelOutlet,navigationProps,readNavPins}
    =await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));

test("DSH rc.2：左导航模块与槽匹配，不复用右栏，卸载归还动作",()=>{
  let clean=0;
  function registration(module,name=PANEL_ACTIONS){
    return {id:"navigation",manifest:{name:"@local/navigation",exports:{"./client":"./client.js"},
      dsh:{client:{platform:"web",inject:[module]}}},factory:()=>({inject:["slots"],apply({slots}){
        slots.inject(name,()=>slots.register({name,id:"navigation"},"left"));
        return ()=>clean++;
      }})};
  }
  assert.equal(PANEL_ACTIONS,"sidebar.panellist.actions");
  assert.equal(PANEL_MODULE,"@deepseek-ai/dsh-client-ui-sidebar");
  const outlet=panelOutlet([registration(PANEL_MODULE)]);
  assert.deepEqual(outlet.rows(),[{id:"navigation",view:"left"}]);
  outlet.dispose();outlet.dispose();
  assert.deepEqual(outlet.rows(),[]);
  assert.equal(clean,1);
  assert.throws(()=>panelOutlet([registration("@deepseek-ai/dsh-client-ui-sidebar-right")]),/依赖/);
  assert.throws(()=>panelOutlet([registration(PANEL_MODULE,"sidebar.right.tab.guide.actions")]),/越出/);
  assert.deepEqual(panelOutlet([]).rows(),[]);
});
test("列表不含插件和新任务；隐藏仍可打开，关闭后无权重放，活跃页与固定状态独立",()=>{
  const clicks=[];
  let live=true;
  let source=["chat","search","scheduled","skills"].map(key=>({key,label:key,selected:key==="scheduled",run:()=>clicks.push(key)}));
  let pins=readNavPins('["chat","skills","scheduled","scheduled","other",0,null]');
  assert.deepEqual(pins,["scheduled"]);
  assert.deepEqual(readNavPins("x".repeat(512)),[]);
  assert.deepEqual(readNavPins("{}"),[]);
  assert.deepEqual(readNavPins("not JSON"),[]);
  const actions=navigationProps(()=>source,()=>pins,next=>pins=next,()=>live=false,()=>live);
  assert.deepEqual(actions.entries,[
    {id:"search",label:"search",pinned:true,active:false},
    {id:"scheduled",label:"scheduled",pinned:false,active:true}]);
  assert(Object.isFrozen(actions)&&Object.isFrozen(actions.entries)&&Object.isFrozen(actions.entries[0]));
  actions.onOpen("chat");actions.onOpen("skills");
  actions.onPinnedChange("scheduled","true");
  actions.onPinnedChange("skills",false);
  assert.deepEqual(pins,["scheduled"]);
  actions.onPinnedChange("search",false);
  assert.deepEqual(pins,["scheduled","search"]);
  source=source.filter(x=>x.key!=="search");
  actions.onOpen("search");
  actions.onOpen("scheduled");
  assert(!live);
  assert.deepEqual(clicks,["scheduled"]);
  actions.onPinnedChange("scheduled",true);
  actions.onOpen("scheduled");
  assert.deepEqual(pins,["scheduled","search"]);
  assert.deepEqual(clicks,["scheduled"]);
});
