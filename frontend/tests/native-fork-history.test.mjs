import {loadPureTS} from "./load-pure-ts.mjs";
import assert from "node:assert/strict";
import {test} from "node:test";
const {forkHistoryOwner,projectForkHistory,sameForkOwner}=await loadPureTS("native-stream/forkHistory.ts");

const owner={id:40,project_id:9,status:"active",fork_parent_id:16,fork_info:{version:1,source_session_id:16}};
const tasks=[{id:-1,session_id:40,turn_id:802,title:"Inherited task",status:"completed",description:"not a preview field"},
  {id:-2,session_id:40,turn_id:802,title:"private hidden entry",status:"done",is_hidden:true}];
const workflows=[{id:-1,session_id:40,origin_turn_id:802,title:"Historical workflow",status:"running",
  graph_json:{instructions:"may contain raw content"}}];
const nodes=[{id:-1,run_id:-1,title:"\u202aOld step\u202c",status:"superseded",output_json:{full:"private raw content"}}];
const payload={tasks,workflows,nodes,writes:[{old_content:"never rendered"}],agents:[{name:"not projected"}]};
test("opening requires a known current branch and a matched project and immediate source",()=>{
  const branch=forkHistoryOwner(owner,9);
  assert.deepEqual(branch,{id:40,projectId:9,parentId:16});
  assert(sameForkOwner(branch,forkHistoryOwner({...owner},9)));
  for(const [row,project] of [[undefined,9],[owner,8],[{...owner,fork_parent_id:40},9],
    [{...owner,fork_info:{version:1,source_session_id:99}},9],[{...owner,side_kind:"side"},9],
    [{...owner,status:"archived"},9],[{...owner,fork_info:null},9]]){
    assert.equal(forkHistoryOwner(row,project),undefined);
  }
  assert(!sameForkOwner(branch,{id:40,projectId:9,parentId:99}));
  assert(!sameForkOwner(branch,{id:41,projectId:9,parentId:16}));
});
test("read-only snapshot strips hidden tasks and keeps only the minimal display projection",()=>{
  const result=projectForkHistory(payload,40);
  assert.deepEqual(result,{tasks:[{id:-1,title:"Inherited task",status:"completed"}],
    workflows:[{id:-1,title:"Historical workflow",status:"running"}],
    nodes:[{id:-1,title:"Old step",status:"superseded",workflowTitle:"Historical workflow"}]});
  const wire=JSON.stringify(result);
  for(const value of ["description","graph_json","output_json","old_content","not projected","hidden entry"])assert(!wire.includes(value));
});
test("unknown content is distinct from the legitimate empty snapshot",()=>{
  assert.deepEqual(projectForkHistory({tasks:[],workflows:[],nodes:[]},40),{tasks:[],workflows:[],nodes:[]});
  for(const invalid of [null,{},[],{...payload,nodes:null},{...payload,tasks:[] ,workflows:"ready"}])
    assert.throws(()=>projectForkHistory(invalid,40),/unverified/);
  assert.throws(()=>projectForkHistory({...payload,tasks:Array(12001).fill(tasks[0])},40),/oversize/);
});
test("wrong owner, wrong graph edges, positive or duplicate inherited IDs fail closed",()=>{
  for(const bad of [
    {...payload,tasks:[{...tasks[0],session_id:39}]},
    {...payload,workflows:[{...workflows[0],session_id:39}]},
    {...payload,nodes:[{...nodes[0],session_id:39}]},
    {...payload,nodes:[{...nodes[0],run_id:-2}]},
    {...payload,nodes:[{...nodes[0],id:3}]},
    {...payload,tasks:[tasks[0],tasks[0]]},
    {...payload,tasks:[{...tasks[0],turn_id:null}]},
  ])assert.throws(()=>projectForkHistory(bad,40),/unverified/);
  assert.throws(()=>projectForkHistory(payload,41),/unverified/);
});
test("unknown states cannot become executable labels and oversized titles are capped",()=>{
  const snapshot={...payload,nodes:[{...nodes[0],status:"<a href='outside'>danger</a>",title:"a".repeat(900)}]};
  const result=projectForkHistory(snapshot,40);
  assert.equal(result.nodes[0].status,null);
  assert.equal(result.nodes[0].title.length,240);
});

