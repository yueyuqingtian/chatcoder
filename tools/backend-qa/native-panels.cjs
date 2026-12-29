"use strict";
// A fresh Rust profile, no user data, no external service. Populate rows only while stopped.
const assert=require("node:assert/strict");
const {createHash}=require("node:crypto");
const {performance}=require("node:perf_hooks");

const panelSeed = String.raw`
PRAGMA trusted_schema=OFF;
PRAGMA foreign_keys=ON;
BEGIN IMMEDIATE;
INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree)
    VALUES(1,'Panel','unused-1',0,0,0,0),(2,'Other','unused-2',0,0,0,0);
INSERT INTO sessions(id,project_id,title,status,side_kind,side_parent_id,pinned,
    permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
    VALUES(1,1,'Principal','idle',NULL,NULL,1,'default',0,'none',0),
          (2,1,'Leaf','idle','sub',1,0,'default',0,'none',0),
          (3,1,'Archive','archived',NULL,NULL,0,'default',0,'none',0),
          (4,1,'Bot','idle','bot',1,0,'default',0,'none',0);
WITH RECURSIVE seq(n) AS(VALUES(10) UNION ALL SELECT n+1 FROM seq WHERE n<4105)
INSERT INTO sessions(id,project_id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
    SELECT n,CASE WHEN n%257=0 THEN 1 ELSE 2 END,'card-'||n,CASE WHEN n%11=0 THEN 'archived' ELSE 'idle' END,
            0,'default',0,'none',0 FROM seq;
UPDATE sessions SET created_at='2026-12-01 11:30:00',updated_at='2026-12-01 11:30:00';
INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted,created_at)
    SELECT id,'user','text',json_object('text','synthetic private body'),0,0,'2026-12-02 11:30:00' FROM sessions;
WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<8192)
INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted,created_at)
    SELECT 1,'user','text',json_object('i',n,'text',hex(zeroblob(256))),0,n%2,
        CASE WHEN n%2=0 THEN '2026-12-03 11:30:00' ELSE '2026-12-04 11:30:00' END FROM seq;
WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<8192)
INSERT INTO memory_entries(id,session_id,text,kind,usage_count,scope,project_id,candidate,generated_at)
    SELECT n,CASE WHEN n%127=0 THEN 1 ELSE 10 END,'record-'||n,'note',n%9,'project',
        CASE WHEN n%127=0 THEN 1 ELSE 2 END,0,'2026-12-02 11:30:00' FROM seq;
INSERT INTO workflow_runs(id,session_id,parent_run_id,kind,package_key,title,goal,rationale,status,
     resume_count,rework_total,token_used,token_budget,workspace,isolation,graph_json,plan_rev,last_seq)
    VALUES(1,1,NULL,'program',NULL,'root','','','paused',0,0,0,0,'','shared','{"flows":[{"key":"a"}]}',1,256),
          (2,1,1,'flow','a','first','','','done',0,0,0,0,'','shared',NULL,1,0);
WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<64)
INSERT INTO workflow_nodes(run_id,node_key,title,kind,task,status,attempt_no,rework_round,token_used,updated_seq)
    SELECT 2,'node-'||n,'task','explore',hex(zeroblob(512)),'done',1,0,0,1 FROM seq;
WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<256)
INSERT INTO workflow_events(run_id,seq,type,payload_json,created_at)
    SELECT 1,n,'fixture',json_object('seq',n),'2026-12-03 11:30:00' FROM seq;
INSERT INTO turns(id,session_id,status,token_usage) VALUES(1,1,'done',0),(2,1,'done',0);
INSERT INTO turn_snapshots(session_id,turn_id,rolled_back) VALUES(1,1,0),(1,2,0);
WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<48)
INSERT INTO rollback_writes(session_id,turn_id,tool,path,op,binary,old_content,new_content,call_key)
    SELECT 1,1,'fixture',CASE WHEN n=1 THEN 'a.rs' ELSE 'aux-'||n||'.rs' END,'modify',0,
        CASE WHEN n=1 THEN 'before' ELSE hex(zeroblob(32768)) END,
        CASE WHEN n=1 THEN 'after' ELSE hex(zeroblob(32768)) END,'c'||n FROM seq;
WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<48)
INSERT INTO rollback_writes(session_id,turn_id,tool,path,op,binary,old_content,new_content,call_key)
    SELECT 1,2,'fixture','a.rs','modify',0,
        CASE WHEN n=1 THEN 'before' ELSE hex(zeroblob(32768)) END,
        CASE WHEN n=48 THEN 'after' ELSE hex(zeroblob(32768)) END,'c'||n FROM seq;
COMMIT;
`;

const panelCases=[
  ["main","sessions?project_id=1",v=>v.length===15 && v[0].id===1 && v[0].workflow_state==="paused"],
  ["archived","sessions?project_id=1&archived_only=true&include_archived=true",v=>v.length===2 && v.every(x=>x.status==="archived")],
  ["sub","sessions/subsession-index?project_id=1",v=>v.length===1 && v[0].id===2],
  ["session","sessions/1",v=>v.id===1 && v.workflow_state===null && v.last_activity_at.startsWith("2026-12-03")],
  ["mention","sessions/mention-candidates?project_id=1&limit=50",v=>v.items.length===16 &&
    v.next_cursor===null && v.items[0].id===1 && v.items.every(x=>x.side_kind!=="bot")],
  ["empty","sessions/mention-candidates?project_id=9999",v=>v.items.length===0 && v.next_cursor===null],
  ["memory","memories?project_id=1",v=>v.length===64 && v.every(x=>x.project_id===1)],
  ["snapshot","workflows/1",v=>v.flows.length===1 && v.flows[0].nodes.length===64],
  ["events","workflows/1/events?after_seq=44",v=>v.length===200 && v[0].seq===45],
  ["caught","workflows/1/events?after_seq=256",v=>v.length===0],
  ["detail","turns/1/changes/diff?path=a.rs&full_file=true",v=>v.before==="before" && v.after==="after"],
  ["list","turns/2/changes",v=>v.length===1 && v[0].path==="a.rs" && v[0].action==="modified"],
];
const digest=raw=>createHash("sha256").update(raw).digest("hex");
function integrity(c){
  assert.equal(c.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
  assert.equal(c.prepare("PRAGMA foreign_key_check").all().length,0);
}
function summary(values) {
  const samples_us=values.slice().sort((a,b)=>a-b);
  const n=samples_us.length;
  return {n,samples_us,p50_us:(samples_us[(n>>1)-1]+samples_us[n>>1])/2,p95_us:samples_us[Math.ceil(n*.95)-1]};
}
module.exports=async function exercise({out,db,local,withRust,checkpoint,mode="--panels"}){
  const {seed,cases,mixedKeys}=mode==="--usage"?require("./native-usage.cjs"):
    mode==="--messages"?require("./native-messages.cjs") :
    {seed:panelSeed,cases:panelCases,mixedKeys:["main","mention","detail","memory"]};
  assert.equal(cases.length,12);
  await withRust("--init-empty",async api=>assert.equal((await api("GET","projects")).length,0));
  local(db,c=>{c.exec(seed);checkpoint(c);integrity(c)});
  const rows={}, hashes={};
  await withRust("--writable",async api=>{
    const once=async ([name,path])=>{
      const start=performance.now();
      const raw=await api("GET",path,null,200,true);
      const elapsed=Math.round((performance.now()-start)*1000);
      assert.equal(digest(raw),hashes[name],name);
      return elapsed;
    };
    for (const entry of cases){
      const [name,path,valid]=entry;
      const raw=await api("GET",path,null,200,true);
      assert(!raw.includes("synthetic private body"));
      assert(valid(JSON.parse(raw)),"fixture check failed "+name);
      hashes[name]=digest(raw);
      const times=[];
      for(let i=0;i<20;i++)times.push(await once(entry));
      rows[name]={...summary(times),sha256:hashes[name],bytes:Buffer.byteLength(raw)};
    }
    const mixed=cases.filter(([key])=>mixedKeys.includes(key));
    assert.equal(mixed.length,4);
    const samples=[];
    for(let i=0;i<20;i++){
      const start=performance.now();
      await Promise.all(mixed.map(once));
      samples.push(Math.round((performance.now()-start)*1000));
    }
    rows.mixed4=summary(samples);
  });
  local(db,c=>{checkpoint(c);integrity(c)});
  console.log(JSON.stringify({...out,fixture:digest(seed),rows,integrity:"ok",foreignKeyViolations:0}));
};
