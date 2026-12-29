import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { writeFileSync } from "node:fs";
import assert from "node:assert/strict";

const require = createRequire(new URL("../../client/package.json", import.meta.url));
const { transformSync } = require("esbuild");
async function load(name) {
  const raw = readFileSync(new URL("../src/core/" + name + ".ts", import.meta.url), "utf8");
  const js = transformSync(raw, { loader: "ts", format: "esm", target: "es2022" }).code;
  return import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
}

const {projectActivity}=await load("sessionIndex");
const samples=[160,240];
const results=[];
function before(projects,sessions) {
  const latest=new Map();
  for(const row of sessions){
    if(row.status==="archived"||row.project_id==null)continue;
    const t=row.busy&&row.start>0?row.start:row.stamp;
    if(t>(latest.get(row.project_id)??0))latest.set(row.project_id,t);
  }
  function busyOf(id){
    for(const row of sessions){
      if(row.project_id!==id||row.status==="archived")continue;
      if(row.busy)return true;
    }
    return false;
  }
  const rank=id=>busyOf(id)?0:(latest.get(id)??0)>0?1:2;
  return projects.slice().sort((a,b)=>{
    const ra=rank(a.id),rb=rank(b.id);
    if(ra!==rb)return ra-rb;
    if(ra===1)return latest.get(b.id)-latest.get(a.id);
    return 0;
  });
}
function after(projects,sessions) {
  return projects.slice().sort(projectActivity(sessions,row=>row.busy,row=>row.stamp).compare);
}
for(const count of samples){
  const projects=Array.from({length:count},(_,i)=>({id:i+1}));
  const sessions=Array.from({length:count*50},(_,i)=>({
    project_id:i%61===0?null:(i*53%(count-7))+1,
    status:i%23===0?"archived":"active",busy:i%317===0,stamp:(i*331)%9395,start:i%970,
  }));
  const runs={before:[],after:[]};
  const expected=before(projects,sessions);
  for(let i=0;i<24;i++){
    for(const run of i%2?[before,after]:[after,before]){
      const start=performance.now();
      const actual=run(projects,sessions);
      const elapsed=performance.now()-start;
      assert.deepEqual(actual,expected);
      if(i>=4)runs[run.name].push(elapsed);
    }
  }
  function summarize(arr){
    const sorted=arr.slice().sort((a,b)=>a-b);
    return {medianMs:(sorted[9]+sorted[10])/2,p95Ms:sorted[18],samplesMs:arr};
  }
  const row={projects:count,sessions:sessions.length,before:summarize(runs.before),after:summarize(runs.after)};
  console.log(row.projects,row.sessions,row.before.medianMs,row.after.medianMs);
  results.push(row);
}
if(process.argv[2])writeFileSync(process.argv[2],JSON.stringify({runtime:process.version,results},null,2));
