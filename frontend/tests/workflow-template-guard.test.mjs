/** Synthetic proof over the actual workflow/transport modules. All fetches are intercepted. */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {build}=require("esbuild");

test("history validates after base resolution, attempts one fetch, and distinguishes local veto",async t=>{
  const originalWindow=globalThis.window,originalFetch=globalThis.fetch;
  t.after(()=>{globalThis.window=originalWindow;globalThis.fetch=originalFetch;});
  let release,checks=0,current=true,mode="ok";
  const port=new Promise(resolve=>release=resolve);
  globalThis.window={chatcoderAPI:{getBackendPort:()=>port}};
  const requests=[];
  globalThis.fetch=async(url,init)=>{
    requests.push([url,init.method??"GET",init.body?JSON.parse(init.body):undefined]);
    if(mode==="lost")throw new Error("delivery not known");
    return new Response(JSON.stringify({key:"template-1"}),{status:200});
  };
  const {outputFiles}=await build({
    entryPoints:[fileURLToPath(new URL("../../client/src/api/client.workflows.ts",import.meta.url))],
    bundle:true,write:false,format:"esm",platform:"node",target:"es2022",
  });
  const {workflowsApi}=await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));
  const delayed=workflowsApi.saveWorkflowTemplateCurrent(7,"模板","说明",()=>{checks++;return current;});
  await Promise.resolve();
  assert.equal(checks,0);
  current=false;
  release(14401);
  assert.deepEqual(await delayed,{sent:false});
  assert.equal(checks,1);
  assert.equal(requests.length,0);
  assert.deepEqual(await workflowsApi.saveWorkflowTemplateCurrent(7,"模板","说明",()=>{throw new Error("stale");}),
    {sent:false});
  assert.equal(requests.length,0);
  current=true;
  assert.deepEqual(await workflowsApi.saveWorkflowTemplateCurrent(7,"模板","说明",()=>current),
    {sent:true,template:{key:"template-1"}});
  assert.deepEqual(requests,[["http://127.0.0.1:14401/api/workflows/7/template","POST",{name:"模板",description:"说明"}]]);
  mode="lost";
  await assert.rejects(workflowsApi.saveWorkflowTemplateCurrent(7,"模板","说明",()=>current),/delivery not known/);
  assert.equal(requests.length,2);
  mode="ok";
  assert.deepEqual(await workflowsApi.saveWorkflowTemplate(8,"旧入口"),{key:"template-1"});
  assert.equal(requests.length,3);
  const ticket={version:1,program_id:7,session_id:4,project_id:2,token:"a".repeat(64)};
  await workflowsApi.getWorkflowTemplateSourceGuard(7);
  await workflowsApi.getWorkflow(7);
  assert.deepEqual(requests.slice(3),[
    ["http://127.0.0.1:14401/api/workflows/7?include_template_source_guard=1","GET",undefined],
    ["http://127.0.0.1:14401/api/workflows/7","GET",undefined],
  ]);
  current=false;
  assert.deepEqual(await workflowsApi.saveWorkflowTemplateGuarded(ticket,"模板","说明",()=>current),{sent:false});
  assert.equal(requests.length,5);
  current=true;
  assert.deepEqual(await workflowsApi.saveWorkflowTemplateGuarded(ticket,"模板","说明",()=>current),{sent:true,template:{key:"template-1"}});
  assert.deepEqual(requests.at(-1),["http://127.0.0.1:14401/api/workflows/7/template","POST",{
    guarded_template_save:{version:1,source:ticket,name:"模板",description:"说明"},
  }]);
});
