import {readFileSync} from "node:fs";
import {test} from "node:test";
import assert from "node:assert/strict";
import ts from "../node_modules/typescript/lib/typescript.js";

const settings=(file)=>readFileSync(new URL("../src/features/settings/"+file,import.meta.url),"utf8");
function compile(text){
  return ts.transpileModule(text,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
}

test("WorkBuddy 暂停使用的账号仍可见，合计不计入停用或冷却账号",()=>{
  const src=settings("WorkBuddyAccounts.vue");
  const part=src.slice(src.indexOf("const stateLabel="),src.indexOf("async function checkinAll"));
  const rows={value:[{credential_id:11,state:"ok"},{credential_id:12,state:"cooldown"},{credential_id:13,state:"disabled"},{credential_id:14,state:"needs_reauth"}]};
  const balances={value:new Map([[11,12],[12,50],[13,-1],[14,3]])};
  const result=Function("rows","balances","computed",compile(part)+";return [rows.value.map(stateLabel),usable.value,totalCredits.value,needsLogin.value]")(rows,balances,fn=>({get value(){return fn();}}));
  assert.deepEqual(result,[["已登录","暂时冷却","已停用","需要重新授权"],[rows.value[0]],12,true]);
});
test("Ta+3 目录无权限只展示组织切换入口，显式点击后才切换",async()=>{
  const src=settings("useBrowserAccount.ts");
  const part=src.slice(src.indexOf("const alternativeOrg="),src.indexOf("async function receive("));
  const run=Function("ApiError","remote","post","readableError",
    "const ref=value=>({value}),locked=ref(false),message=ref(''),session=ref({status:'logged_in'}),p={complete(){}},kind='ta3',id=3,live=()=>true,begin=()=>1,fail=text=>message.value=text,busy=ref(false),name='Ta+3',controller=new AbortController(),ta3={status:async()=>({status:'logged_in',account:{orgId:'org2'}})};"
    +compile(part)+";return {sync,alternativeOrg,message,session};");
  class ApiError extends Error{constructor(status,msg="模拟拒绝"){super(msg);this.status=status;}}
  let status=403,changes=0;
  const result=run(ApiError,{sync:async()=>{throw new ApiError(status,status===403?"":status===401?"":status===503?"":"模拟拒绝");}},async path=>{
    changes++;assert.equal(path,"/providers/3/ta3/sync?alternative_org=1");return {synced:1,models:[{}]};
  },(err,fallback)=>err instanceof Error&&err.message?err.message:fallback);
  await result.sync();
  assert.equal(changes,0);assert.equal(result.alternativeOrg.value,true);
  assert.equal(result.session.value.status,"logged_in");
  await result.sync(false,true);
  assert.equal(changes,1);assert.equal(result.alternativeOrg.value,false);
  assert.equal(result.session.value.account.orgId,"org2");
  status=401;await result.sync();assert.match(result.message.value,/续期/);
  status=503;await result.sync();assert.doesNotMatch(result.message.value,/重新登录/);
  assert.equal(result.session.value.status,"logged_in");
});
