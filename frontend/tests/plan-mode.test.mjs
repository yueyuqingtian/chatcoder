import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {transformSync}=require("esbuild");
const moduleText=readFileSync(new URL("../src/core/planMode.ts",import.meta.url),"utf8");
const {code}=transformSync(moduleText,{loader:"ts",format:"esm",target:"es2022"});
const {planMode}=await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));

test("计划确认：仅当同一计划仍未变更且成功的有效响应明确返回 agent 才切换",()=>{
  const modes=["agent","plan","readonly","custom",undefined,null];
  const returned=[...modes,"default","accept_edits"];
  let escalations=0;
  for(const before of modes)for(const now of modes)for(const permission_mode of returned){
    for(const ok of [true,false])for(const accepted of [true,false])for(const mode of ["confirmed","cancelled",undefined]){
      const state=planMode(before,now,accepted,{ok,mode,permission_mode});
      if(state==="agent"){
        escalations++;
        assert.equal(before,"plan");
        assert.equal(now,"plan");
        assert.equal(permission_mode,"agent");
        assert.ok(ok&&accepted&&mode==="confirmed");
      }
      if(now==="readonly"&&state)assert.equal(state,"readonly");
      if(!accepted||!ok||mode!=="confirmed"||now!==before)assert.equal(state,undefined);
      if(permission_mode==null)assert.equal(state,undefined);
    }
  }
  assert.equal(escalations,1);
  assert.equal(planMode("plan","plan",true,{ok:true,mode:"confirmed",permission_mode:"readonly"}),"readonly");
});
