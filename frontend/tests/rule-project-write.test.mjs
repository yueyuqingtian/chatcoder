/** Source-only V55 regression: real Rule PUT + exact membership; all transport is fake. */
import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {build}=require("esbuild");
const root=fileURLToPath(new URL("../..",import.meta.url));
const {outputFiles}=await build({
  stdin:{contents:`
    export * from "./frontend/src/core/rules.ts";
    export {ruleSave} from "./frontend/src/features/settings/ruleReceipt.ts";
  `,resolveDir:root,sourcefile:"rule-project-v55-fixture.ts",loader:"ts"},
  bundle:true,write:false,format:"esm",platform:"node",target:"es2022",
});
const {draftBuffer,hostProjectIntent,projectMembership,ruleProject,ruleSave,writeQueue,RuleNotSent}
  =await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));
const rootA={id:1,path:"D:/fixture/A",name:"A"};
const rootB={id:2,path:"D:/fixture/B",name:"B"};
const rootC={id:3,path:"D:/fixture/C",name:"C"};

test("a disappeared member cannot reuse id/path even while its original PUT awaits the base",async()=>{
  const roster=projectMembership();
  roster.accept([rootA,rootB,rootC]);
  const original=roster.capture(rootA);
  const requests=[];
  let release;
  const base=new Promise(resolve=>release=resolve);
  const save=ruleSave(()=>base,async(url,init)=>{requests.push([url,init]);throw Error("unexpected network");});
  const drafts=draftBuffer(writeQueue(save).save);
  drafts.edit("workdir_rules","only A",rootA.path,original);
  const inQueue=drafts.flush();
  assert.equal(drafts.discardUnconfirmed(),false);
  await Promise.resolve();
  roster.accept([rootB,rootC]);
  roster.accept([rootA,rootB,rootC]);
  assert.ok(!original() && roster.capture(rootA)());
  release("http://synthetic.invalid/api");
  assert.equal(await inQueue,false);
  assert.ok(drafts.dirty && drafts.notSent);
  assert.equal(await drafts.flush(),false);
  assert.equal(await drafts.flush(true),false);
  assert.equal(drafts.discardUnconfirmed(),true);
  assert.equal(drafts.dirty,false);
  assert.deepEqual(requests,[]);
});

test("unknown emitted PUT waits for an explicit retry of exactly the same owner",async()=>{
  const roster=projectMembership();
  roster.accept([rootA,rootB,rootC]);
  const original=roster.capture(rootA), requests=[];
  let available=false;
  const save=ruleSave(async()=>"http://synthetic.invalid/api",async(url,init)=>{
    requests.push([url,init.method,JSON.parse(init.body)]);
    if(!available)throw new Error("response lost");
    return new Response("{}");
  });
  const drafts=draftBuffer(writeQueue(save).save);
  drafts.edit("workdir_rules","same original draft",rootA.path,original);
  assert.equal(await drafts.flush(),false);
  assert.equal(drafts.notSent,false);
  const waitingB=hostProjectIntent([rootA,rootB,rootC],2);
  const latestC=hostProjectIntent([rootA,rootB,rootC],3);
  assert.equal(ruleProject([rootA,rootC],waitingB.target),undefined);
  assert.equal(ruleProject([rootA,rootC],latestC.target),rootC);
  assert.deepEqual(hostProjectIntent([rootA,rootC],2),{waitFor:2});
  available=true;
  assert.equal(await drafts.flush(),false);
  assert.equal(requests.length,1);
  assert.equal(await drafts.flush(true),true);
  assert.equal(drafts.dirty,false);
  assert.deepEqual(requests,[1,2].map(()=>["http://synthetic.invalid/api/settings/ai-rules","PUT",
    {project_path:rootA.path,workdir_rules:"same original draft"}]));
  await assert.rejects(save({project_path:rootC.path,workdir_rules:"blocked"},()=>false),RuleNotSent);
  assert.equal(requests.length,2);
});
