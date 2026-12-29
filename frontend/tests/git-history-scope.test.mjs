import test from "node:test";
import assert from "node:assert/strict";
import {loadPureTS} from "./load-pure-ts.mjs";
const {chooseGitRepository,gitHistoryReads,gitReadLane,gitRepoLease}=await loadPureTS("core/gitHistoryRead.ts");
const root={rel:"",is_root:true};
const nested={rel:"subproject/one",is_root:false};
const other={rel:"subproject/two",is_root:false};
test("repo resolution only selects discovery members and carries the old preference precedence",()=>{
  const rows=[root,nested,other];
  assert.equal(chooseGitRepository(rows,undefined,nested.rel,other.rel),nested);
  assert.equal(chooseGitRepository(rows,undefined,"removed",other.rel),other);
  assert.equal(chooseGitRepository(rows,"",nested.rel,other.rel),root);
  assert.equal(chooseGitRepository(rows,undefined,"../foreign",null),root);
  assert.equal(chooseGitRepository([nested,other],undefined,null,null),nested);
  assert.equal(chooseGitRepository([],undefined,nested.rel,other.rel),undefined);
});
test("history paging, commit and patch keep the selected project, repo, session and signal",()=>{
  const calls=[];
  const fake=Object.fromEntries(["gitLog","gitCommitDetail","gitCommitDiff"].map(key=>[key,(...args)=>calls.push([key,...args])]));
  const history=gitHistoryReads(fake,11);
  const scope={sessionId:4,repo:nested.rel,signal:new AbortController().signal,freshness:"refresh"};
  history.page(40,scope);history.commit("abcde",scope);history.diff("abcde","folder/changes",scope);
  assert.deepEqual(calls,[
    ["gitLog",11,40,40,scope],
    ["gitCommitDetail",11,"abcde",scope],
    ["gitCommitDiff",11,"abcde","folder/changes",scope],
  ]);
});
test("commit/push and stash follow-ups keep the originally authorized target and reject ABA",()=>{
  let current={projectId:11,sessionId:4,repo:nested.rel,epoch:0};
  const target=gitRepoLease(()=>current);
  assert.deepEqual(target.scope,{sessionId:4,repo:nested.rel,freshness:"refresh"});
  assert.equal(target.valid(),true);
  current={...current,repo:other.rel,epoch:1};
  assert.equal(target.valid(),false);
  current={...current,repo:nested.rel,epoch:2};
  assert.equal(target.valid(),false);
  assert.equal(gitRepoLease(()=>null),undefined);
});
test("late success or failure cannot land after a session/repo/view switch or A→B→A",()=>{
  let owner={projectId:11,sessionId:4,repo:nested.rel};
  const lane=gitReadLane(()=>owner);
  const first=lane.begin("history");
  owner={...owner,repo:other.rel};assert.equal(first.valid(),false);
  lane.clear();assert.equal(first.scope.signal.aborted,true);
  owner={...owner,repo:nested.rel};assert.equal(first.valid(),false);
  const second=lane.begin("history"), third=lane.begin("history");
  assert.equal(second.valid(),false);assert.equal(second.finish(),false);
  assert.equal(third.valid(),true);assert.equal(third.finish(),true);
  const details=lane.begin("detail");owner=null;lane.clear();
  assert.equal(details.valid(),false);assert.equal(lane.begin("detail"),undefined);
});
