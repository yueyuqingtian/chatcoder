"use strict";
// 只用给定 Rust 进程与本地测试宿主。永不拿卡片预检代替模型真实连接验证。
const assert=require("node:assert/strict");

module.exports=async function check({request,api,auth,env,checks,stop,launch,project,modelCalls,base}) {
  const health="/api/health";
  const limited={service:"chatcoder",status:"ok",engine:"rust",version:"0.4.0"};
  const signed=auth();
  for(const headers of [{},{Origin:signed.Origin}]) {
    const anon=await request("GET",health+"?desktop=1",null,200,headers);
    assert.deepEqual(anon.json,limited);
    assert.equal(anon.headers["cache-control"],"no-store");
  }
  await request("HEAD",health,null,403,{});
  const head=await request("HEAD",health);
  assert.equal(head.json,null);
  assert.equal(head.headers["cache-control"],"no-store");
  const reject=[{Origin:"null"},{Host:"localhost"},{...signed,Origin:"https://invalid.example"},
    {"x-chatcoder-desktop":"invalid"},{...signed,"x-chatcoder-desktop":["bad","wrong"]}];
  for(const bad of reject)await request("GET",health,null,403,bad);
  await request("GET","/api/models?desktop=1",null,403,{});
  const info=async protocols=>{
    const h=await request("GET",health);
    assert.equal(h.headers["cache-control"],"no-store");
    const caps=h.json.desktop_capabilities;
    assert.equal(caps.profile,"isolated");
    assert.equal(caps.git,false);
    assert.equal(caps.key_storage,true);
    assert.deepEqual(caps.model_protocols,protocols);
    for(const k of ["codex_accounts","antigravity_accounts","trae_accounts"]){
      assert.equal(typeof caps[k],"boolean",k);
    }
    assert.deepEqual(Object.keys(caps).sort(),["antigravity_accounts","codex_accounts","git","key_storage","model_protocols","profile","trae_accounts"]);
    assert(!JSON.stringify(h.json).includes(base));
    assert.equal(modelCalls(),0);
  };
  await info(["openai"]);
  const id=(await api("POST","providers",{name:"local-qa",base_url:base})).id;
  const specs=[
    [{name:"direct",base_url:base},null],
    [{name:"trailing",base_url:base+"/"},null],
    [{name:"exact",base_url:base+"/chat/completions"},null],
    [{name:"inherited",provider_id:id},null],
    [{name:"inherited-empty",provider_id:id,base_url:""},null],
    [{name:"override",provider_id:id,base_url:base+"/other"},"unmatched"],
    [{name:"disabled",base_url:base,is_active:false},"inactive"],
    [{name:"unset"},"unmatched"],
    [{name:"bad-format",base_url:base,api_format:"anthropic"},"unmatched"]
  ];
  const expected=new Map();
  for(const [cfg,reason] of specs)expected.set((await api("POST","models",cfg)).id,reason);
  assert.equal(expected.size,specs.length);
  const verify=async (disabled,noHost)=>{
    const original=await api("GET","models");
    assert.deepEqual(await api("GET","models?desktop=0"),original);
    const {json:list,headers}=await request("GET","/api/models?desktop=1");
    assert.equal(headers["cache-control"],"no-store");
    assert.equal(list.length,original.length);
    let seen=0;
    for(const [i,{desktop_compatible,desktop_reason,provider_authorized,...row}] of list.entries()) {
      assert.equal(typeof provider_authorized,"boolean",row.name);
      assert.deepEqual(row,original[i]);
      assert(!("api_key" in row) && !("effective_base" in row));
      if(!expected.has(row.id))continue;
      const reason=noHost?"no_host":disabled&&row.provider_id===id?"inactive":expected.get(row.id);
      assert.equal(desktop_reason,reason,row.name);
      assert.equal(desktop_compatible,reason===null,row.name);
      if(row.name.startsWith("inherited"))assert(!JSON.stringify(row).includes(base));
      seen++;
    }
    assert.equal(seen,specs.length);
    assert.equal(modelCalls(),0);
  };
  await verify(false,false);
  await api("PATCH","providers/"+id,{is_active:false});
  await verify(true,false);
  await stop();
  delete env.CHATCODER_LOCAL_CHAT_URL;
  await launch("--writable");
  await request("GET",health,null,403,signed);
  await info([]);
  await verify(true,true);
  const direct=Array.from(expected.keys())[0];
  const p=await api("POST","projects",{name:"本机测试",path:project});
  const sid=(await api("POST","sessions",{project_id:p.id,title:"无宿主",model_id:direct})).id;
  const before=await api("GET","turns/sessions/"+sid);
  await request("POST","/api/turns",{session_id:sid,content:"不可发出"},409);
  assert.deepEqual(await api("GET","turns/sessions/"+sid),before);
  assert.equal(modelCalls(),0);
  checks.capabilities={anonymous:2,blocked:reject.length+3,head:true,snapshots:3,
    cases:specs.length*3,protocols:["openai"],noHost:true,modelCalls:modelCalls(),signedHealth:true};
};
