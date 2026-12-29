import {test} from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";

const {buildSync}=createRequire(new URL("../../client/package.json",import.meta.url))("esbuild");
const result=buildSync({bundle:true,platform:"node",format:"esm",write:false,
  stdin:{resolveDir:fileURLToPath(new URL("../src",import.meta.url)),
    contents:'export * from "./adapters/petSettings";export * from "./core/releaseProjection";'}});
const {makePetHost,releaseUrl,projectRelease}=await import("data:text/javascript;base64,"+Buffer.from(result.outputFiles[0].contents).toString("base64"));
const deferred=()=>Promise.withResolvers();
function fixture(changes={}){
  let saved={enabled:true,visible:false,slug:"",scale:1};
  const writes=[];
  const api={petGetPref:async()=>saved,
    petSetPref:async patch=>{writes.push(patch);return saved={...saved,...patch};},
    petGetDir:async()=>({dir:"old",custom:true}),petListInstalled:async()=>[],...changes};
  const open=()=>{
    const ctl=new AbortController(),host=makePetHost(api,ctl.signal);
    return {read:host.read,close:()=>ctl.abort()};
  };
  return {...open(),open,writes,api};
}

test("更新说明只接受不带身份的 HTTPS，图片、脚本、相对地址不会变入口",()=>{
  for(const url of ["javascript:alert(1)","file:///C:/x","./x","https://a@host/path","https://user:p@host",
    "https://@host","http://example.invalid","data:text/html,1","https://x\\y.invalid","https://x\n.invalid"]){
    assert.equal(releaseUrl(url),"");
  }
  assert.equal(releaseUrl("https://example.invalid/notes"),"https://example.invalid/notes");
  const label=value=>({type:"text",value});
  const tree=projectRelease("demo",()=>({type:"root",children:[
    {type:"link",url:"./bad",children:[label("本地")]},{type:"image",url:"https://example.invalid/x",alt:"预览"},
    {type:"html",value:"<img src=x>"},{type:"linkReference",identifier:"link",children:[label("说明")]},
    {type:"definition",identifier:"link",url:"https://example.invalid/doc"},
  ]}));
  assert.deepEqual(tree,["本地","预览",{href:"https://example.invalid/doc",children:["说明"]}]);
  assert.deepEqual(projectRelease("原文",()=>{throw Error();}),["原文"]);
});

test("目录的迟到读取不得覆盖已确认迁移，错误归属和错误计数拒绝",async()=>{
  const old=deferred(),f=fixture({petGetDir:()=>old.promise,
    petSetDir:async dir=>({dir,custom:true,moved:2,skipped:1})});
  const reading=f.read().loadPetsDir();
  assert.deepEqual(await f.read().setPetsDir("new"),{moved:2,skipped:1});
  old.resolve({dir:"old",custom:true});await reading;
  assert.equal(f.read().petsDir.dir,"new");
  for(const result of [{dir:"wrong",custom:true,moved:1,skipped:0},{dir:"other",custom:true,moved:-1,skipped:0}]){
    f.api.petSetDir=async()=>result;
    assert.equal(await f.read().setPetsDir("other"),null);assert.equal(f.read().petsDir.dir,"new");
  }
});
test("重新显示必须有真确认；已更新的偏好广播不能被旧回执覆盖",async()=>{
  const f=fixture({petShowPet:async()=>false});
  await f.read().init();await f.read().showPet();
  assert.equal(f.read().pref.visible,false);assert.ok(f.read().actionError);
  const gate=deferred();f.api.petShowPet=()=>gate.promise;
  const action=f.read().showPet();
  f.read().syncPref({...f.read().pref,visible:false,scale:1.4});
  gate.resolve(true);await action;
  assert.equal(f.read().pref.visible,false);assert.equal(f.read().pref.scale,1.4);
});
test("错编号、漏装、损坏、重复和清单错误不能启用桌宠",async()=>{
  for(const [reply,list] of [[{slug:"wrong"},[]],[{slug:"x"},[]],[{slug:"x"},[{slug:"x",broken:true}]],
    [{slug:"x"},[{slug:"x"},{slug:"x"}]],[{slug:"x"},null],[false,[]]]){
    const f=fixture({petInstall:async()=>reply});
    await f.read().init();f.api.petListInstalled=async()=>list;
    assert.equal(await f.read().install("x"),false);assert.deepEqual(f.writes,[]);
    assert.equal(f.read().busySlug,null);assert.ok(f.read().actionError);
  }
});
test("导入和移除核对取消、编号、本机回读，不根据可点击状态伪造成功",async()=>{
  const f=fixture({petImportLocal:async()=>({canceled:true}),petRemove:async()=>({slug:"wrong"}),
    petListInstalled:async()=>[{slug:"x"}]});
  await f.read().init();assert.equal(await f.read().importLocal(),false);
  assert.equal(f.read().actionError,null);
  assert.equal(await f.read().remove("x"),false);assert.deepEqual(f.read().installed,[{slug:"x"}]);
  f.api.petRemove=async()=>({slug:"x"});assert.equal(await f.read().remove("x"),false);
  f.api.petImportLocal=async()=>({ok:true,slug:"missing"});
  assert.equal(await f.read().importLocal(),false);assert.deepEqual(f.writes,[]);
});
test("旧桥无正文时，只有本机清单独立回读通过才确认，图库旧标志不覆盖新结果",async()=>{
  const gate=deferred();let installed=false;
  const f=fixture({petInstall:async()=>{installed=true;},petListManifest:()=>gate.promise,
    petListInstalled:async()=>installed?[{slug:"x"}]:[]});
  await f.read().init();const query=f.read().loadGallery();
  assert.equal(await f.read().install("x"),true);assert.deepEqual(f.writes,[{slug:"x",enabled:true}]);
  gate.resolve({pets:[{slug:"x",installed:false}]});await query;
  assert.equal(f.read().gallery[0].installed,true);
});
test("窗口离页再入不能重复投递安装；旧写完成只允许新页读回，不自动启用",async()=>{
  const gate=deferred();let calls=0,done=false;
  const f=fixture({petInstall:async()=>{calls++;await gate.promise;done=true;return {slug:"x"};},
    petListInstalled:async()=>done?[{slug:"x"}]:[]});
  await f.read().init();const first=f.read().install("x");f.close();
  const b=f.open();const ready=b.read().init();
  const second=b.read().install("x");gate.resolve();await Promise.all([first,second,ready]);
  assert.equal(calls,1);assert.deepEqual(f.writes,[]);assert.equal(b.read().installed[0]?.slug,"x");
});
test("同窗跨页调整连续偏好，旧页面最后一个待写值不会覆盖新页选择",async()=>{
  const gate=deferred(),started=deferred(),trace=[];
  let saved={slug:"",enabled:true,scale:1};
  const f=fixture({petGetPref:async()=>saved,petSetPref:async patch=>{
    trace.push(patch.scale);if(trace.length===1){started.resolve();await gate.promise;}
    return saved={...saved,...patch};
  }});
  await f.read().init();const p=f.read().setPref({scale:1.1});await started.promise;
  const q=f.read().setPref({scale:1.2});f.close();
  const b=f.open();await b.read().init();const r=b.read().setPref({scale:1.3});
  gate.resolve();await Promise.all([p,q,r]);
  assert.equal(saved.scale,1.3);assert.equal(b.read().pref.scale,1.3);
  assert.equal(trace.at(-1),1.3);assert.ok(trace.length<=3);
});
