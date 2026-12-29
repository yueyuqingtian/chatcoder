import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {transformSync}=require("esbuild");
const source=readFileSync(new URL("../../client/src/store/inputReceipt.ts",import.meta.url),"utf8");
const {code}=transformSync(source,{loader:"ts",format:"esm",target:"es2022"});
const {receipt,inputRequestId}=await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));

test("发送回执：只有显式 turn_not_running 才能安全另找一轮，含糊或旧形态不得自动重发",()=>{
  const values=[true,false,null,0,1,"true","false",undefined];
  for(const ok of values)for(const queued of values)for(const error of ["turn_not_running","unknown",null,undefined]){
    const actual=receipt({ok,queued,error});
    if(ok===true&&queued===true)assert.equal(actual,"accepted");
    else if(ok===false&&queued===false&&error==="turn_not_running")assert.equal(actual,"stopped");
    else assert.equal(actual,"unknown");
  }
  assert.equal(receipt(undefined),"unknown");
  assert.equal(receipt(null),"unknown");
  const ids=new Set(Array.from({length:1000},()=>inputRequestId()));
  assert.equal(ids.size,1000);
});
