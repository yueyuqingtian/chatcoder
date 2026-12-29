import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {outputFiles}=require("esbuild").buildSync({entryPoints:[fileURLToPath(new URL("../src/core/guideActions.ts",import.meta.url))],
  bundle:true,write:false,platform:"node",format:"esm",target:"es2022"});
const {GUIDE_ACTIONS,RIGHT_MODULE,guideLinker,guideOutlet,readPreferences,visibleGuide,reorderGuide,guideProps}
  =await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));

function registration(name,id,priority=50,order=100,after=()=>{}){
  return {id,manifest:{name:"@local/"+name,exports:{"./client":"./guide.js"},dsh:{client:{platform:"web",inject:[RIGHT_MODULE]}}},
    factory:()=>({inject:["slots"],apply(ctx,opts){
      assert(Object.isFrozen(opts));
      ctx.slots.inject(GUIDE_ACTIONS,()=>ctx.slots.register({name:GUIDE_ACTIONS,id,priority,order},name));
      return after;
    }})};
}
test("DSH rc.2 右栏根列表：同 ID 较低优先值胜，不同 ID 按 order，重复释放不重复清理",()=>{
  const done=[];
  const result=guideOutlet([
    registration("regular","open",100,10,()=>done.push("regular")),
    registration("other","choose",60,5,()=>done.push("other")),
    registration("replace","open",10,20,()=>done.push("replace")),
  ]);
  assert.deepEqual(result.rows(),[{id:"choose",view:"other"},{id:"open",view:"replace"}]);
  let changes=0;
  const stop=result.subscribe(()=>changes++);
  result.dispose();result.dispose();stop();
  assert.equal(changes,1);assert.deepEqual(result.rows(),[]);
  assert.deepEqual(done,["replace","other","regular"]);
  const empty=guideOutlet([]);assert.deepEqual(empty.rows(),[]);empty.dispose();
});
test("审核时锁定原工厂与声明；拒绝同名复制、其他模块和越权槽，安装失败必须清理前项",()=>{
  const first=registration("safe","open");
  const link=guideLinker([first]);
  assert.throws(()=>link({...first}),/未审核/);
  first.manifest.name="@local/other";
  first.factory=()=>assert.fail("不能调用替换工厂");
  assert.equal(link(first).manifest.name,"@local/safe");
  const bad=registration("bad","attempt");
  bad.manifest.dsh.client.inject.push("other");
  assert.throws(()=>guideOutlet([bad]),/依赖/);
  let disposed=0;
  const wrong={...registration("wrong","bad"),factory:()=>({inject:["slots"],apply({slots}){
    slots.inject("conversation.session.header.actions",()=>{});
  }})};
  assert.throws(()=>guideOutlet([registration("safe","safe",100,5,()=>disposed++),wrong]),/越出/);
  assert.equal(disposed,1);
  const foreign={...registration("wrong-id","x"),factory:()=>({inject:["slots"],apply({slots}){
    slots.register({name:GUIDE_ACTIONS,id:"y"},"forged");
  }})};
  assert.throws(()=>guideOutlet([foreign]),/未审核/);
});
test("只向受审项提供根列表的最小投影；不会暴露文件、已失效动作或隐藏项的额外权限",()=>{
  const picks=[],changes=[];
  let active=true,closed=0;
  let items=["files","terminal","git","debug"].map(id=>({id,title:id,onPick:()=>picks.push(id)}));
  const prefs=readPreferences('{"hidden":["terminal","files"]}');
  const props=guideProps(()=>items,prefs,(next,id)=>changes.push([id,next.hidden]),()=>{closed++;},()=>active);
  assert.deepEqual(props.entries.map(x=>x.id),["terminal:builtin","git:builtin"]);
  assert.deepEqual(props.entries.map(x=>x.pinned),[false,true]);
  assert(Object.isFrozen(props.entries)&&Object.isFrozen(props.entries[0]));
  props.onOpen("files:builtin");props.onOpen("terminal:builtin");
  props.onPinnedChange("terminal:builtin",true);props.onPinnedChange("git:builtin",true);
  props.onPinnedChange("git:builtin","false");items=items.slice(0,3);
  // plan-20261217-kernel：退役调试项即使仍在旧列表，也不能重新获得读写能力。
  props.onOpen("debug:builtin");props.onPinnedChange("debug:builtin",false);
  items=items.filter(x=>x.id!=="git");
  props.onOpen("git:builtin");props.onPinnedChange("git:builtin",false);
  active=false;props.onOpen("git:builtin");props.onPinnedChange("git:builtin",false);props.onDismiss();
  assert.deepEqual(picks,["terminal"]);assert.equal(closed,1);assert.deepEqual(changes,[["terminal",[]]]);
  assert.deepEqual(prefs.hidden,["terminal"]);
});
test("显示顺序只影响可移动入口，不改原数组；坏配置不吞入口",()=>{
  const items=["browser","terminal","files","workflow","git"].map(id=>({id,title:id}));
  const prefs=readPreferences('{"hidden":["git","git","files","missing"],"order":[null,"missing"]}');
  assert.deepEqual(prefs,{hidden:["git"],order:[]});
  assert.deepEqual(visibleGuide(items,prefs).map(x=>x.id),["browser","terminal","files","workflow"]);
  const edited=reorderGuide(items,prefs,"workflow",-1);
  assert.deepEqual(visibleGuide(items,edited).map(x=>x.id),["browser","workflow","files","terminal"]);
  assert.equal(reorderGuide(items,prefs,"files",-1),prefs);
  assert.equal(reorderGuide(items,prefs,"browser",-1),prefs);
  assert.equal(reorderGuide(items,prefs,"terminal",2),prefs);
  for(const raw of ["","{",null,'{"hidden":[{}]}',"[".repeat(4200)])assert.deepEqual(visibleGuide(items,readPreferences(raw)),items);
});
