"use strict";
// plan-20261217-kernel：只能打开已核对的本次第三方登录请求。此测试不拉起系统浏览器。
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {codexLoginUrl}=require("./native-runtime.cjs");
const id="a".repeat(32);
test("TRAE 的登录标识、客户端和回调地址不能替换",()=>{
  const {traeUrl}=require("./native-runtime.cjs");
  const client="test-client";
  const params={client_id:client,auth_callback_url:"http://127.0.0.1:47633/authorize",login_version:"1",auth_from:"solo",
    login_channel:"native_ide",auth_type:"local",redirect:"0",login_trace_id:id,device_id:id,machine_id:id+id,
    plugin_version:"0.10.7",code_challenge:"a".repeat(43),code_challenge_method:"S256",state:id+id};
  const url=(patch={})=>"https://www.trae.cn/authorization?"+new URLSearchParams({...params,...patch});
  const row={provider:"trae",provider_id:7,status:"pending",expires_in:100,login_id:id,state:id+id,authorize_url:url()};
  assert.equal(traeUrl(row,7,id,client),url());
  for(const patch of [{provider_id:4},{login_id:id+"a"},{expires_in:0},{state:id},
    {authorize_url:url({auth_callback_url:"http://example.invalid:47633/authorize"})},
    {authorize_url:url({client_id:"other"})},{authorize_url:url({target:"https://example.invalid"})},
    {authorize_url:url().replace("www.trae.cn","www.trae.cn.invalid")}]){
    assert.throws(()=>traeUrl({...row,...patch},7,id,client));
  }
});
test("Google 回调绑定本次桌面登录和所属入口，阻止额外参数与非回环地址",()=>{
  const {antigravityUrl}=require("./native-runtime.cjs");
  const client="example.apps.googleusercontent.com";
  const params={client_id:client,redirect_uri:"http://127.0.0.1:42113/callback",response_type:"code",
    scope:"https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile openid",
    prompt:"consent",code_challenge:"a".repeat(43),code_challenge_method:"S256",state:id+id};
  const url=(patch={})=>"https://accounts.google.com/o/oauth2/auth?"+new URLSearchParams({...params,...patch});
  const row={provider:"antigravity",provider_id:null,login_id:id,status:"pending",expires_in:100,auth_url:url()};
  assert.equal(antigravityUrl(row,null,id,client),url());
  assert.equal(antigravityUrl({...row,provider_id:4},4,id,client),url());
  for(const patch of [{provider_id:4},{login_id:id+"a"},{status:"completed"},{expires_in:0},
    {auth_url:url({redirect_uri:"http://localhost:42113/callback"})},{auth_url:url({state:"a"})},
    {auth_url:url({scope:"openid"})},{auth_url:url({next:"https://example.invalid"})},
    {auth_url:url().replace("accounts.google.com","accounts.google.com.invalid")}]){
    assert.throws(()=>antigravityUrl({...row,...patch},null,id,client));
  }
});
test("Ta+3 授权复查回调和挑战，管理页禁止携带账号参数",()=>{
  const {ta3Url}=require("./native-runtime.cjs");
  const host="https://newcoder-inner.yinhaiyun.com";
  const query=new URLSearchParams({state:id+id,code_challenge:"X".repeat(43),code_challenge_method:"SM3",
    redirect_uri:"http://localhost:11223/callback",response_type:"code",client_id:"ide-vscode"});
  const authorize_url=host+"/ta3api/api/oauth/authorize?"+query;
  const row={provider:"ta3",provider_id:7,status:"pending",expires_in:80,login_id:id,authorize_url};
  assert.equal(ta3Url(row,7,id),authorize_url);
  for(const patch of [{expires_in:0},{provider_id:8},{authorize_url:authorize_url.replace("localhost","other")},
    {authorize_url:authorize_url+"&state=x"},{authorize_url:authorize_url.replace("SM3","plain")}]){
    assert.throws(()=>ta3Url({...row,...patch},7,id));
  }
  const url=host+"/newcoder/index.html";
  assert.equal(ta3Url({ok:true,url},7,null),url);
  assert.throws(()=>ta3Url({ok:true,url:url+"?token=denied"},7,null));
});
test("WorkBuddy 只打开本次供应商仍在等待的固定登录站点",()=>{
  const {workbuddyLoginUrl}=require("./native-runtime.cjs");
  const data={status:"pending",provider:"workbuddy",provider_id:2,login_id:id,expires_in:10,auth_url:"https://copilot.tencent.com/login?state=test"};
  assert.equal(workbuddyLoginUrl(data,2,id),data.auth_url);
  for(const patch of [{provider:"codex"},{provider_id:1},{login_id:"old"},{expires_in:0},{status:"cancelled"},
    {auth_url:"https://copilot.tencent.com.invalid"},{auth_url:"https://me@copilot.tencent.com"},{auth_url:"https://copilot.tencent.com:8080"}]){
    assert.throws(()=>workbuddyLoginUrl({...data,...patch},2,id));
  }
});
const state={login_id:id,status:"pending",provider:"codex",auth_url:"https://auth.openai.com/authorize?state=test"};

test("只接受对应的待处理 Codex 账号授权",()=>{
  assert.equal(codexLoginUrl(state,id),state.auth_url);
  const device="https://chatgpt.com/device";
  assert.equal(codexLoginUrl({...state,verification_url:device},id),device);
  for(const patch of [{provider:"other"},{login_id:"old"},{status:"completed"},{status:"cancelled"}]){
    assert.throws(()=>codexLoginUrl({...state,...patch},id));
  }
});
test("授权地址拒绝错误协议、主机、端口及用户信息",()=>{
  for(const auth_url of ["http://auth.openai.com","https://auth.openai.com:1234",
    "https://auth.openai.com.example.invalid","https://user@auth.openai.com","file:///login"]){
    assert.throws(()=>codexLoginUrl({...state,auth_url},id));
  }
});
