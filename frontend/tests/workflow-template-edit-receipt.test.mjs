import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {test} from "node:test";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {build}=require("esbuild");
const {outputFiles}=await build({
  stdin:{contents:'export {flowDraftHost} from "./flowDraftHost"; export {matchesSavedDraft} from "./flowPlan";',
    resolveDir:fileURLToPath(new URL("../src/core/",import.meta.url))},
  bundle:true,write:false,platform:"node",format:"esm",target:"es2022",
});
const bundle="data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64");
const patchUrl="http://127.0.0.1:23456/api/workflows/templates/example-a9f2";
const catalogUrl="http://127.0.0.1:23456/api/workflows/templates";
const key="example-a9f2";
const expected={name:"我的模板",description:"确认计划",plan:{keep:{flag:true,list:[2,1]},flows:[{
  key:"a",nodes:[{key:"a",kind:"explore",extra:{a:1,b:null}},{key:"b",kind:"execute",inputs:["a"]}],
}]}};
const item={key,source:"user",enabled:true,...expected};
const copy=structuredClone;
const response=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{"Content-Type":"application/json"}});
const body=error=>({error});
let generation=0;

async function setup(t,calls,answer){
  const prior={fetch:globalThis.fetch,window:globalThis.window};
  const port=Promise.withResolvers();
  globalThis.window={chatcoderAPI:{getBackendPort:()=>port.promise}};
  globalThis.fetch=async(url,init)=>{
    const method=init?.method??"GET";
    assert.ok(url===patchUrl||url===catalogUrl,"unexpected network target: "+url);
    assert.equal(url,method==="PATCH"?patchUrl:catalogUrl);
    assert.equal(init.redirect,"error");
    if(method==="PATCH"){
      assert.deepEqual(JSON.parse(init.body),expected);
      assert.equal(init.headers["Content-Type"],"application/json");
    }else{
      assert.equal(method,"GET");
      assert.equal(init.cache,"no-store");
    }
    calls.push(method);
    return answer(method);
  };
  t.after(()=>{
    globalThis.fetch=prior.fetch;
    if(prior.window===undefined)delete globalThis.window;else globalThis.window=prior.window;
  });
  const mod=await import(bundle+"#"+(++generation));
  return {mod,port};
}

test("accepts only the complete unique stored user template; order of object keys is irrelevant",async t=>{
  const calls=[];
  const {mod}=await setup(t,calls,()=>{throw new Error("matching is pure");});
  const actual=copy(item);
  actual.plan.keep={list:[2,1],flag:true};
  actual.plan.flows[0].nodes[0].extra={b:null,a:1};
  const matches=rows=>mod.matchesSavedDraft(rows,key,expected);
  assert.equal(matches([actual]),true);
  const changed=edit=>{const value=copy(item);edit(value);return value;};
  for(const rows of [
    [item,item],[item,{...item,source:"preset"}],[item,null],[{...item,source:"preset"}],
    [{...item,key:"other-99ff"}],[{...item,description:""}],[{...item,description:undefined}],
    [{...item,name:"我的模板 "}],[{...item,enabled:undefined}],[{key}],
    [changed(row=>row.plan.keep.flag="true")],[changed(row=>row.plan.keep.list.reverse())],
    [changed(row=>row.plan.flows[0].nodes.reverse())],
    [changed(row=>delete row.plan.flows[0].nodes[0].extra.b)],
    [changed(row=>row.plan.flows[0].nodes[0].extra.additional=0)],
  ]) assert.equal(matches(rows),false);
  assert.deepEqual(calls,[]);
});

test("guards the actual PATCH after async port resolution, including same-tab ABA",async t=>{
  const calls=[];
  const {mod,port}=await setup(t,calls,()=>{throw new Error("stale edits must not fetch");});
  let epoch=1;
  let shown=true;
  const old=epoch;
  const active=()=>shown&&epoch===old;
  const host=mod.flowDraftHost(()=>active);
  const submit=host.commit(key,expected,active,new AbortController().signal);
  shown=false;epoch++;
  shown=true;epoch++;
  port.resolve(23456);
  assert.deepEqual(await submit,{kind:"inactive"});
  assert.deepEqual(calls,[]);
});

test("PATCH 200 is not a receipt; manual verification must use the same snapshot and GET only",async t=>{
  const calls=[];
  let latest=[{...item,plan:{flows:[]}}];
  const {mod,port}=await setup(t,calls,method=>method==="PATCH"?response({ok:true}):response(latest));
  const active=()=>true;
  const host=mod.flowDraftHost(()=>active);
  const signal=new AbortController().signal;
  port.resolve(23456);
  assert.deepEqual(await host.commit(key,expected,active,signal),{kind:"mismatch"});
  assert.deepEqual(calls,["PATCH","GET"]);
  latest=[{...item,source:"preset"}];
  assert.deepEqual(await host.verify(key,expected,active,signal),{kind:"mismatch"});
  latest=[item,{...item,key:"other-99ff"}];
  assert.deepEqual(await host.verify(key,expected,active,signal),{kind:"verified"});
  assert.deepEqual(calls,["PATCH","GET","GET","GET"]);
});

test("validation stays editable; an ambiguous write or a failed fresh read does not retry",async t=>{
  const calls=[];
  const diagnostics=[{code:"bad_kind",path:"flows[0].nodes[1].kind",message:"检查模板"}];
  let patchStatus=422;
  let readFails=true;
  const {mod,port}=await setup(t,calls,method=>{
    if(method==="PATCH"){
      if(patchStatus===422)return response(body({code:"http_422",message:"请求参数错误",detail:{errors:diagnostics}}),422);
      if(patchStatus===409)return response(body({code:"http_409",message:"冲突"}),409);
      throw new TypeError("posting outcome unknown");
    }
    if(readFails)throw new TypeError("read failure");
    return response([item]);
  });
  const active=()=>true;
  const host=mod.flowDraftHost(()=>active);
  const signal=new AbortController().signal;
  port.resolve(23456);
  const invalid=await host.commit(key,expected,active,signal);
  assert.equal(invalid.kind,"invalid");
  assert.equal(invalid.issues[0].path,diagnostics[0].path);
  patchStatus=409;
  assert.deepEqual(await host.commit(key,expected,active,signal),{kind:"unknown"});
  patchStatus=0;
  assert.deepEqual(await host.commit(key,expected,active,signal),{kind:"unknown"});
  assert.deepEqual(calls,["PATCH","PATCH","PATCH"]);
  assert.deepEqual(await host.verify(key,expected,active,signal),{kind:"unreadable"});
  assert.deepEqual(calls,["PATCH","PATCH","PATCH","GET"]);
  readFails=false;
  assert.deepEqual(await host.verify(key,expected,active,signal),{kind:"verified"});
  assert.deepEqual(calls,["PATCH","PATCH","PATCH","GET","GET"]);
});

test("discard a full read response when the original editor no longer owns it",async t=>{
  const started=Promise.withResolvers();
  const reply=Promise.withResolvers();
  const calls=[];
  const {mod,port}=await setup(t,calls,method=>{
    assert.equal(method,"GET");
    started.resolve();
    return reply.promise;
  });
  let owner=true;
  const active=()=>owner;
  const host=mod.flowDraftHost(()=>active);
  port.resolve(23456);
  const result=host.verify(key,expected,active,new AbortController().signal);
  await started.promise;
  owner=false;
  reply.resolve(response([item]));
  assert.deepEqual(await result,{kind:"inactive"});
  assert.deepEqual(calls,["GET"]);
});
