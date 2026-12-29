/** Source-only V59 regression: real transport module under fully synthetic fetch. */
import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
const {build}=require("esbuild");
const root=fileURLToPath(new URL("../..",import.meta.url));
const {outputFiles}=await build({
  stdin:{contents:`
    export * from "./frontend/src/core/worktreeComparison.ts";
    export * from "./frontend/src/core/worktrees.ts";
    export {post,PostNotSent} from "./client/src/api/client.transport.ts";
  `,resolveDir:root,sourcefile:"v59-committed-compare-test.ts",loader:"ts"},
  bundle:true,write:false,format:"esm",platform:"node",target:"es2022",
});
const {checkedComparison,comparisonCandidates,comparisonRepo,comparisonTickets,readCommittedComparison,
  hasConfirmedTreeDirty,isTreeStatusUnavailable,repoMemberStatusLabel,sameTarget,treeStatusTags,
  post,PostNotSent}
  =await import("data:text/javascript;base64,"+Buffer.from(outputFiles[0].contents).toString("base64"));
const scope={id:37,direction:"to_main",repo:".",path:"src/A.txt"};
const valid={ok:true,version:1,basis:"committed_heads",worktree_id:37,direction:"to_main",repo:".",
  path:"src/A.txt",binary:false,base:null,ours:"",theirs:"<b>不按 HTML 渲染</b>"};

test("工作树候选必须来自同一有效快照和唯一仓库路径",()=>{
  const a={path:"src/A.txt",status:"modified",binary:false,conflict:true};
  const b={path:"src/B.txt",status:"deleted",binary:false};
  const invalid=["../B","/abs/B","D:/B","folder\\B","a/.git/config","a/.env.local","",
    "segment/".repeat(12)+"B","a/"+"羊".repeat(342)]
    .map(path=>({...b,path}));
  const snapshot={ok:true,direction:"to_main",files:[a,b,...invalid]};
  const selected=comparisonCandidates(snapshot,"to_main");
  assert.equal(selected.size,2);
  assert.equal(selected.get(a.path),a);
  assert.equal(selected.get(b.path),b);
  assert.equal(comparisonCandidates(snapshot,"from_main").size,0);
  assert.equal(comparisonCandidates({...snapshot,files:[a,{...a,binary:true}]},"to_main").get(a.path),undefined);
  assert.equal(comparisonRepo([{rel:""}],""),".");
  assert.equal(comparisonRepo([{rel:""},{rel:"beta"}],""),undefined);
  assert.equal(comparisonRepo([{rel:""},{rel:"beta"}],"beta"),"beta");
  assert.equal(comparisonRepo([{rel:"beta"}],"beta/"),undefined);
  assert.equal(comparisonRepo([{rel:"羊".repeat(171)}],"羊".repeat(171)),undefined);
  assert.equal(comparisonRepo([{rel:"beta"},{rel:"beta"}],"beta"),undefined);
});

test("只接受 exact committed_heads 回执；空文本和缺失不同，错误和二进制不出内容",()=>{
  assert.deepEqual(checkedComparison(valid,scope),{kind:"text",base:null,source:valid.theirs,target:""});
  for(const wrong of [{ok:false},{version:"1"},{basis:"working_tree"},{worktree_id:38},{direction:"from_main"},
    {repo:"beta"},{path:"src/B.txt"},{ours:0},{ours:"x\0y"},{binary:undefined},
    {binary:true}]) {
    assert.deepEqual(checkedComparison({...valid,...wrong},scope),{kind:"invalid"});
  }
  assert.deepEqual(checkedComparison({...valid,binary:true,base:null,ours:null,theirs:null},scope),{kind:"binary"});
  assert.deepEqual(checkedComparison({...valid,theirs:"羊".repeat(200_000)},scope),{kind:"too-large"});
});

test("真正发前再次验点击票；A→B→A 不复活；404 无旧接口退路",async t=>{
  const originalFetch=globalThis.fetch;
  t.after(()=>{globalThis.fetch=originalFetch;});
  const sends=[];
  let mode="ok";
  globalThis.fetch=async(url,init)=>{
    sends.push([url,init.method,JSON.parse(init.body)]);
    return mode==="404" ? new Response("old server",{status:404}) : new Response(JSON.stringify(valid));
  };
  const lane=comparisonTickets();
  const a=lane.select(scope);
  const blocked=readCommittedComparison(scope,()=>lane.current(a),post);
  lane.select({...scope,path:"src/B.txt"});
  const latest=lane.select(scope);
  await assert.rejects(blocked,PostNotSent);
  assert.equal(sends.length,0);
  assert.ok(!lane.current(a) && lane.current(latest));
  assert.deepEqual(await readCommittedComparison(scope,()=>lane.current(latest),post),valid);
  mode="404";
  await assert.rejects(readCommittedComparison(scope,()=>lane.current(latest),post),error=>error.status===404);
  assert.deepEqual(sends,[1,2].map(()=>["/api/projects/worktrees/37/merge/file-readonly","POST",
    {path:"src/A.txt",direction:"to_main",repo:"."}]));
  lane.clear();
  assert.ok(!lane.current(latest));
});

test("V86 status_unavailable 成员与工作树聚合区分无法核对状态与已证实改动",async()=>{
  const {readFileSync}=await import("node:fs");
  const base={id:7,name:"wt",path:"D:/wt",branch:"feat/a",parent_project_id:1,parent_path:"D:/repo",dirty:false,ahead:0,behind:0};
  assert.deepEqual(treeStatusTags({...base,dirty:true,ahead:1,behind:2}),["有未提交变更","领先 1","落后 2"]);
  const degraded={...base,branch:null,dirty:true,status_unavailable:true,
    repos:[{rel:"",name:"repo",branch:null,dirty:true,status_unavailable:true,ahead:0,behind:0}]};
  assert.equal(isTreeStatusUnavailable(degraded),true);
  assert.equal(hasConfirmedTreeDirty(degraded),false);
  assert.deepEqual(treeStatusTags(degraded),["无法核对状态"]);
  assert.equal(repoMemberStatusLabel(degraded.repos[0]),"无法核对状态");
  const mixed={...base,dirty:true,ahead:2,behind:1,status_unavailable:true,repos:[
    {rel:"a",name:"app",branch:"feat/a",dirty:true,ahead:2,behind:0},
    {rel:"b",name:"sub",branch:null,dirty:true,status_unavailable:true,ahead:0,behind:1},
  ]};
  assert.equal(hasConfirmedTreeDirty(mixed),true);
  assert.deepEqual(treeStatusTags(mixed),["有未提交变更","无法核对状态","已查领先 2","已查落后 1"]);
  assert.equal(sameTarget(base,degraded),false);
  const view=readFileSync(new URL("../src/features/settings/WorktreesView.vue",import.meta.url),"utf8");
  const desk=readFileSync(new URL("../src/native-desk/worktrees.ts",import.meta.url),"utf8");
  const dialog=readFileSync(new URL("../../client/src/components/worktree/MergeDialog.tsx",import.meta.url),"utf8");
  assert.match(view,/data-status-unavailable/);
  assert.match(view,/hasConfirmedTreeDirty/);
  assert.match(desk,/无法核对状态/);
  assert.match(dialog,/无法核对状态/);
});
