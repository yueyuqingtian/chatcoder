"use strict";
// Query-only fixtures for /api/turns: sparse cursor gaps, a cancelled turn and a separate thread.
// Every row is local, synthetic, and independent of time, project paths and the host profile.
const seed = String.raw`
PRAGMA trusted_schema=OFF;
PRAGMA foreign_keys=ON;
BEGIN IMMEDIATE;
INSERT INTO sessions(id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used,message_revision)
    VALUES(1,'idle',0,'default',0,'none',0,19),(2,'idle',0,'default',0,'none',0,31);
INSERT INTO turns(id,session_id,status,user_message_id,token_usage,started_at,completed_at)
    VALUES(1,1,'cancelled',2,0,'2026-11-30 08:00:00','2026-11-30 08:10:00'),
          (2,1,'completed',10,0,'2026-11-30 08:20:00','2026-11-30 08:22:00');
INSERT INTO messages(id,session_id,thread_id,turn_id,sender_type,msg_type,content,token_usage,deleted)
    VALUES(1,1,NULL,1,'system','text','{"text":"marker"}',0,0),
          (2,1,NULL,1,'user','text','{"text":"引用文件：a\n保留此轮","refs":[{"kind":"file","value":"a","project_label":"demo"}]}',0,0),
          (3,1,NULL,1,'agent','tool_call','{"call_key":"t1","text":"tool"}',0,0),
          (4,2,NULL,NULL,'user','text','{"text":"synthetic private body"}',0,0),
          (5,1,88,1,'user','text','{"text":"thread"}',0,0),
          (6,1,NULL,1,'agent','text','{"text":"synthetic private body"}',0,1),
          (7,1,NULL,1,'agent','tool_result','{"call_key":"t1","output":"file %_ok"}',0,0),
          (10,1,NULL,2,'user','text','{"text":"引用文件：保留","attachments":[{"filename":"x","size":"12","abs_path":"synthetic/x","path":"x"}]}',0,0),
          (11,1,NULL,2,'user','text','{"text":"hidden","workflow_wakeup":true}',0,0),
          (12,1,NULL,2,'user','text','{"text":"hidden","subagent_wakeup":true}',0,0),
          (13,1,NULL,2,'user','text','{"text":"hidden","goal_continuation":true}',0,0),
          (14,1,NULL,2,'agent','text','{"text":"file XXok"}',0,0);
WITH RECURSIVE seq(n) AS (VALUES(20) UNION ALL SELECT n+1 FROM seq WHERE n<8211)
INSERT INTO messages(id,session_id,thread_id,turn_id,sender_type,msg_type,content,token_usage,deleted)
    SELECT n,1,CASE WHEN n%16=0 THEN 88 ELSE NULL END,2,CASE n%8 WHEN 0 THEN 'user' ELSE 'agent' END,
         'text',json_object('text','needle '||n||' 中文 '||hex(zeroblob(64))),0,n%17=0 FROM seq;
UPDATE messages SET created_at='2026-12-01 11:30:00';
COMMIT;
`;

const base="turns/sessions/1/";
const msg=base+"messages";
const page=msg+"/page";
const search=msg+"/search?q=";
const seq=Array.from({length:8192},(_,k)=>k+20).filter(id=>id%17!==0);
const main=seq.filter(id=>id%16!==0);
const side=seq.filter(id=>id%16===0);
const outline=main.filter(id=>id%8===0);
const deep=main.filter(id=>id<512).reverse();
const ids=(rows,list)=>rows.length===list.length && rows.every((row,k)=>row.id===list[k]);
const matches=(v,list)=>v.revision===19 && ids(v.items,list) &&
    v.before_id===list[0] && v.after_id===list.at(-1);
const cases=[
  ["history",msg+"?thread_id=88",v=>ids(v,[5,...side]) && v[0].content.text==="thread" && v.every(x=>x.thread_id===88)],
  ["latest",page,v=>matches(v,main.slice(-100)) && !v.has_after && v.has_before],
  ["around",page+"?around_id=4100&limit=200",v=>matches(v,[
    ...main.filter(id=>id<4100).slice(-100),...main.filter(id=>id>=4100).slice(0,100)]) && v.has_before && v.has_after],
  ["branch",page+"?thread_id=88&after_id=4000&limit=20",v=>matches(v,side.filter(id=>id>4000).slice(0,20))],
  ["cancelled",page+"?turn_id=1&limit=3",v=>matches(v,[1,2,3]) && v.items[1].turn_id===1 &&
    v.items[1].content.text.endsWith("保留此轮") && v.items[1].content.refs[0].project_label==="demo"],
  ["context",page+"?after_id=3&limit=2",v=>matches(v,[7,10]) && ids(v.context,[3,1]) &&
    v.boundary_turn_ids.join(",")==="1,2" && v.items[1].content.attachments[0].abs_path==="synthetic/x"],
  ["deep",search+"needle&before_id=512",v=>ids(v.items,deep.slice(0,100)) && v.has_more && v.before_id===deep[99]],
  ["literal",search+"%25_ok&before_id=20",v=>ids(v.items,[7]) && v.items[0].snippet==="file %_ok" && !v.has_more],
  ["outline",base+"outline",v=>v.revision===19 && v.items.length===outline.length+2 &&
    v.items[0].text==="保留此轮" && v.items[1].text==="引用文件：保留" && v.items[1].attachments[0].size===12 &&
    v.items.slice(2).every((x,k)=>x.message_id===outline[k])],
  ["empty",page+"?after_id=99999",v=>v.revision===19 && v.after_id===99999 && v.before_id===null && v.items.length===0],
  ["turns",base.slice(0,-1),v=>ids(v,[2,1]) && v[1].status==="cancelled" && v[1].user_message_id===2],
  ["first",page+"?before_id=8",v=>matches(v,[1,2,3,7]) && v.items[1].sender_type==="user" &&
    v.items[3].msg_type==="tool_result" && v.items[3].content.call_key==="t1"]
];
module.exports={seed,cases,mixedKeys:["history","latest","outline","deep"]};
