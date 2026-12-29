"use strict";
// Explicit fixed history interval, canonical and fallback model names, no customer credentials.
const seed=String.raw`
PRAGMA trusted_schema=OFF;
PRAGMA foreign_keys=ON;
BEGIN IMMEDIATE;
INSERT INTO providers(id,name,api_format,is_active,proxy_mode,credential_strategy)
    VALUES(1,'catalog','offline',1,'none','single');
INSERT INTO models(id,name,provider_id,intelligence_level,source_type,is_active,is_multimodal,api_format)
    VALUES(2,'stored-model',1,0,'offline',1,0,'offline');
INSERT INTO sessions(id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
    VALUES(1,'idle',0,'default',0,'none',0),(2,'idle',0,'default',0,'none',0),
          (3,'idle',0,'default',0,'none',0),(4,'idle',0,'default',0,'none',0),(5,'idle',0,'default',520,'none',0);
WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<256)
INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted)
    SELECT 1,'user','text',json_object('text',hex(zeroblob(512))),0,0 FROM seq;
INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted)
    SELECT 2,'agent','text',json_object('text','已处理 '||hex(zeroblob(256))||' 条 🙂。'),0,0 FROM messages WHERE session_id=1;
INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted)
    SELECT 3,'agent','tool_result',json_object('tool','offline','output',hex(zeroblob(512))),0,0 FROM messages WHERE session_id=1;
INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted)
    SELECT 4,'agent','text',json_object('text','abc','skill_load_snapshots',json_array(
         json_object('name','task','status','loaded','fingerprint',hex(zeroblob(32)),'content',hex(zeroblob(4096))))),0,0
    FROM messages WHERE session_id=1 LIMIT 32;
INSERT INTO messages(session_id,sender_type,msg_type,content,token_usage,deleted)
    SELECT 5,'user','text',content,0,0 FROM messages WHERE session_id=1;
INSERT INTO messages(session_id,thread_id,sender_type,msg_type,content,token_usage,deleted)
    VALUES(1,8,'agent','text','{"text":"synthetic private body"}',0,0),
          (1,NULL,'agent','text','{"text":"synthetic private body"}',0,1);
UPDATE messages SET created_at='2024-02-01 00:00:00.000001';
INSERT INTO usage_records(id,session_id,turn_id,model_id,prompt_tokens,completion_tokens,created_at)
    VALUES(1,1,1,2,12,200,'2024-02-29 00:00:00.000000');
WITH RECURSIVE seq(n) AS (VALUES(100) UNION ALL SELECT n+1 FROM seq WHERE n<8291)
INSERT INTO usage_records(id,session_id,turn_id,agent_id,model_id,model_name,provider_name,prompt_tokens,
     completion_tokens,reasoning_tokens,cached_tokens,first_token_ms,gen_ms,created_at)
  SELECT n,1,1+n/10,n%2,n%19,'model-'||n%19,CASE WHEN n%5=0 THEN 'five' ELSE 'other' END,
     n%1000,n%300,10,20,CASE WHEN n%9=0 THEN NULL ELSE 4 END,830,
     strftime('%Y-%m-%d %H:%M:%S','2024-02-01','+'||(n*330)||' seconds')||printf('.%06d',n) FROM seq;
COMMIT;
`;
const range="?start=2024-02-01&end=2024-03-05";
const stats="usage/stats"+range;
const rec="usage/records"+range;
const cost=id=>"turns/sessions/"+id+"/usage";
const est=(v,total,n=256)=>v.source==="est" && v.message_count===n && v.total===v.input && v.total===total;
const units=text=>Buffer.byteLength(text)+[...text].filter(v=>/[　-ヿ㐀-䶿一-鿿가-힯豈-﫿＀-￯]/u.test(v)).length;
const mixed=4+Math.ceil(units("已处理 "+"0".repeat(512)+" 条 🙂。")/4);
const cases=[
  ["month",stats,v=>v.total.calls===8193 && v.hourly.length===0 && v.by_model.length===19 && v.providers.includes("catalog")],
  ["day","usage/stats?start=2024-02-27&end=2024-02-27",v=>v.hourly.length===24 && v.daily.length===1 &&
     v.daily_all.length>30 && v.total.calls===v.hourly.reduce((a,b)=>a+b.calls,0)],
  ["activity",stats+"&view=activity",v=>v.daily_all.length>30 && !("total" in v)],
  ["page",rec+"&page=3&page_size=100",v=>v.total===8193 && v.page===3 && v.pages===82 && v.items.length===100 &&
     v.items.every((x,k)=>x.id===8091-k && !("agent_id" in x))],
  ["filtered",rec+"&provider=five&page_size=20",v=>v.total===1639 && v.items.length===20 && v.items.every(x=>x.id%5===0)],
  ["fallback",rec+"&provider=catalog",v=>v.total===1 && v.items[0].id===1 && v.items[0].model==="stored-model"],
  ["empty",rec+"&provider=absent",v=>v.total===0 && v.items.length===0 && v.pages===1],
  ["plain",cost(1),v=>est(v,256*(4+256))],
  ["mixed",cost(2),v=>est(v,256*mixed)],
  ["result",cost(3),v=>est(v,256*(12+258))],
  ["skills",cost(4),v=>v.source==="est" && v.message_count===32 && v.total>32*2048],
  ["known",cost(5),v=>v.source==="api_last" && v.message_count===256 && v.total===520]
];
module.exports={seed,cases,mixedKeys:["plain","day","page","activity"]};
