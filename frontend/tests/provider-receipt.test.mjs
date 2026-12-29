import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {transformSync}=require("esbuild");
const raw=readFileSync(new URL("../src/native-desk/providerReceipt.ts",import.meta.url),"utf8");
const code=transformSync(raw,{loader:"ts",format:"esm",target:"es2022"}).code;
const {ackId,receiptState}=await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));
const intent={name:"A",base_url:"https://a.invalid/v1",api_format:"openai",proxy_mode:"inherit",proxy_url:""};
const previousIds=new Set([1,2,9]);
const published={id:3,name:"A",base_url:intent.base_url,api_format:"openai",proxy_mode:"global",proxy_url:null,is_active:true,has_api_key:false};
const a={intent,previousIds};
test("写回执须匹配正整数编号与字段，新增不得归属于已有供应商",()=>{
  assert.equal(ackId(published,a),3);
  assert.equal(ackId({...published,id:1},a),undefined);
  assert.equal(ackId({...published,id:1},{...a,existingId:1}),1);
  for(const bad of [null,{},false,...["3",-4,1.5,NaN,Number.MAX_SAFE_INTEGER+1].map(id=>({...published,id})),
    {...published,name:"B"},{...published,api_format:"ollama"},{...published,base_url:intent.base_url+"/"},{...published,proxy_mode:"direct"},
    {...published,proxy_url:"http://127.0.0.1:7888"},{...published,is_active:1},{...published,has_api_key:null}]){
    assert.equal(ackId(bad,a),undefined);
  }
  assert.equal(ackId(published,{...a,existingId:7}),undefined);
});
test("回执丢失时同名新记录不算确认，拒绝重复编号及错误目录",()=>{
  assert.equal(receiptState([published],a),"found");
  assert.equal(receiptState([{...published,id:9}],{...a,id:3}),"found");
  assert.equal(receiptState([published],{...a,id:3}),"confirmed");
  assert.equal(receiptState([],{...a,id:3}),"missing");
  assert.equal(receiptState([published,published],{...a,id:3}),"invalid");
  assert.equal(receiptState([null,published],{...a,id:3}),"invalid");
  assert.equal(receiptState({items:[published]},{...a,id:3}),"invalid");
  assert.equal(receiptState([{...published,name:"B"}],{...a,id:3}),"missing");
});
test("协议规范化与密钥存在标记不涉及密钥正文",()=>{
  const ta3={...a,intent:{...intent,api_format:"ta3",base_url:"https://a.invalid/v1/"}};
  assert.equal(ackId({...published,api_format:"ta3"},ta3),3);
  const key={...a,intent:{...intent,requiresStoredKey:true}};
  assert.equal(ackId(published,key),undefined);
  assert.equal(ackId({...published,has_api_key:true},key),3);
  assert.equal(receiptState([published],{...key,id:3}),"missing");
  assert.equal(receiptState([{...published,has_api_key:true}],{...key,id:3}),"confirmed");
});