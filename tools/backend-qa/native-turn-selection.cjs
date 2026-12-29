"use strict";
// 补读旧轮次：仅在驱动创建的专属空档案中写固定合成记录，不发送模型请求。
const assert = require("node:assert/strict");

module.exports = async ({db,local,withRust,checkpoint}) => {
  const count=12000;
  const path="turns/sessions/";
  const seed=[
    "PRAGMA foreign_keys=ON; BEGIN IMMEDIATE;",
    "INSERT INTO sessions(id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used,message_revision)",
    "VALUES(1,'active',0,'default',0,'none',0,19),(2,'active',0,'default',0,'none',0,31);",
    "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<"+count+")",
    "INSERT INTO turns(id,session_id,status,inherited,user_message_id,token_usage,summary,started_at)",
    "SELECT n,CASE WHEN n=2 THEN 2 ELSE 1 END,",
    "CASE n WHEN 3 THEN 'failed' WHEN 4 THEN 'running' ELSE 'completed' END,",
    "(n=5),100000+n,12,'轮次-'||n,'2026-12-01 11:21:00' FROM seq;",
    "INSERT INTO rollback_writes(session_id,turn_id,tool,path,binary)",
    "VALUES(1,1,'fixture','a',0),(2,3,'other','b',0);",
    "COMMIT;"
  ].join("\n");
  await withRust("--init-empty",async api=>{
    assert.deepEqual(await api("GET",path+"1"),[]);
  });
  local(db,c=>{
    checkpoint(c);
    assert.equal(c.prepare("SELECT count(*) AS n FROM turns").get().n,0);
    c.exec(seed);
  });
  const timing={};
  await withRust("--writable",async api=>{
    const get=(query,status=200)=>api("GET",path+query,null,status);
    const original=await get("1");
    assert.equal(original.length,50);
    assert.equal(original.at(-1).id,count-49);
    assert(!Object.hasOwn(original[0],"has_write_records"));
    const top=await get("1?turn_ids="+count);
    assert.deepEqual(top,[original[0]]);
    const picked=await get("1?with_change_hint=true&turn_ids=1%2C3%2C2%2C1%2C4%2C5%2C25000");
    assert.deepEqual(picked.map(r=>r.id),[5,4,3,1]);
    assert.deepEqual(picked.map(r=>r.has_write_records),[null,null,false,true]);
    assert.equal(picked[3].user_message_id,100001);
    assert.equal(picked[3].summary,"轮次-1");
    assert.deepEqual(await get("1?turn_ids=2,9223372036854775807"),[]);
    assert.deepEqual(await get("3?turn_ids=1,2"),[]);
    const max=Array.from({length:100},(_,n)=>n+1000);
    const all=await get("1?turn_ids="+max);
    assert.deepEqual(all.map(r=>r.id),max.slice().reverse());
    for(const value of ["",",1","1,","1,,5","+1","-1","0","01","9223372036854775808","1e2","二",max+",999"]){
      await get("1?turn_ids="+encodeURIComponent(value),422);
    }
    const list=(n)=>Array.from({length:n},(_,i)=>i+1000).join(",");
    const jobs=[
      ["default","1?with_change_hint=true",50],
      ["plain","1",50],
      ["foreign","2",1],
      ["single","1?turn_ids=1&with_change_hint=true",1],
      ["full","1?turn_ids="+list(100)+"&with_change_hint=true",100]
    ];
    for(const [name,q,n] of jobs){
      const raw=await api("GET",path+q,null,200,true);
      assert.equal(JSON.parse(raw).length,n);
      const samples=[];
      for(let index=0;index<24;index++){
        const start=performance.now();
        const body=await api("GET",path+q,null,200,true);
        samples.push(Math.round((performance.now()-start)*1000));
        assert.equal(raw,body);
      }
      samples.sort((a,b)=>a-b);
      timing[name]={samples,sha256:require("node:crypto").createHash("sha256").update(raw).digest("hex"),bytes:Buffer.byteLength(raw),p50us:(samples[11]+samples[12])/2,p95us:samples[22]};
    }
    await Promise.all(Array.from({length:32},async(_,x)=>{
      const side=x%2?1:2;
      const data=await get(side+"?turn_ids=1,2,3&with_change_hint="+(x%3===0));
      assert.deepEqual(data.map(m=>m.id),side===1?[3,1]:[2]);
      assert(data.every(m=>m.session_id===side));
    }));
  });
  local(db,c=>{
    checkpoint(c);
    assert.equal(c.prepare("SELECT count(*) AS n FROM turns").get().n,count);
    assert.equal(c.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
    assert.deepEqual(c.prepare("PRAGMA foreign_key_check").all(),[]);
  });
  return {turnSelection:{count,defaultCount:50,cap:100,concurrent:32,invalid:12,timing}};
};
