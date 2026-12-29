"use strict";
// Only the freshly created fixture's profile, generated project and database are used.
// Never open its SQLite file while the service is running.
const assert=require("node:assert/strict");
const fs=require("node:fs");
const {performance}=require("node:perf_hooks");

module.exports=async function persistence(ctx){
  const {out,db,cfg,project,local,withRust,checkpoint}=ctx;
  const saved=[];
  const global="settings/global",diag="diagnostics/performance",debug="debug/settings";
  const hidden={notInPublicConfig:true,order:[3,2,1]};
  let pid,settings,localCfg;
  const pending=[];
  const timings=[];
  await withRust("--init-empty",async api=>{
    pid=(await api("POST","projects",{name:"offline",path:project})).id;
    assert(Number.isSafeInteger(pid));
    await api("PUT",global,{terminal_font:"Init"});
    assert.equal((await api("GET",diag)).write_queue_pending,0);
  });
  const current=JSON.parse(fs.readFileSync(cfg,"utf8"));
  assert(fs.lstatSync(cfg).isFile() && fs.statSync(cfg).nlink===1);
  fs.writeFileSync(cfg,JSON.stringify({...current,unknown_fixture:hidden}),"utf8");

  async function check(api){
    const g=await api("GET",global);
    assert(!Object.hasOwn(g,"unknown_fixture"));
    assert.equal(g.terminal_font,settings.terminal_font);
    assert.equal(g.agent_text_temperature,settings.agent_text_temperature);
    const d=await api("GET",debug);
    assert.equal(d.web_port,localCfg.web_port);
    const pages=await api("GET","sessions?project_id="+pid);
    assert.equal(pages.length,saved.length);
    const lookup=new Map(pages.map(row=>[row.id,row]));
    for(const x of saved){
      const row=lookup.get(x.id);
      assert.equal(row.title,x.title);
      assert.equal(row.project_id,pid);
      assert.equal(row.status,"active");
    }
    assert.equal((await api("GET",diag)).write_queue_pending,0);
  }
  await withRust("--writable",async api=>{
    for(let batch=0;batch<5;batch++){
      const start=performance.now();
      settings={terminal_font:"Fixture"+batch,agent_text_temperature:(batch+1)/10};
      localCfg={web_port:9501+batch,jdwp_host:"127.0.0.1",jdwp_port:5511};
      const create=Array.from({length:8},async(_,i)=>{
        const title="并发 "+batch+":"+i;
        const result=await api("POST","sessions",{title,project_id:pid});
        assert(Number.isSafeInteger(result.id));
        assert.equal(result.title,title);
        return {title,id:result.id};
      });
      const edits=[
        api("PUT",global,{terminal_font:settings.terminal_font}),
        api("PUT",global,{agent_text_temperature:settings.agent_text_temperature}),
        api("PUT",global,{terminal_font:"bad",agent_text_temperature:"not-a-number"},422),
        api("PUT",debug,localCfg),
        api("PUT",debug,{web_port:"bad"},422)
      ];
      const read=Array.from({length:4},async()=>{
        const r=await api("GET",diag);
        assert(Number.isSafeInteger(r.write_queue_pending) && r.write_queue_pending>=0);
        pending.push(r.write_queue_pending);
      });
      const [rows]=await Promise.all([Promise.all(create),Promise.all(edits),Promise.all(read)]);
      timings.push(Math.round((performance.now()-start)*1000));
      saved.push(...rows);
      assert.equal(new Set(saved.map(r=>r.id)).size,saved.length);
      await check(api);
    }
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(cfg,"utf8")).unknown_fixture,hidden);
  await withRust("--writable",async api=>{
    await check(api);
    for(const row of saved){
      const session=await api("GET","sessions/"+row.id);
      assert.equal(session.id,row.id);
      assert.equal(session.title,row.title);
      const page=await api("GET","turns/sessions/"+row.id+"/messages/page");
      assert.deepEqual(page.items,[]);
      assert.deepEqual(page.context,[]);
      assert.equal(page.revision,0);
    }
  });
  local(db,c=>{
    checkpoint(c);
    assert.equal(c.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
    assert.equal(c.prepare("PRAGMA foreign_key_check").all().length,0);
    assert.equal(c.prepare("SELECT count(*) AS n FROM sessions WHERE project_id=?").get(pid).n,saved.length);
  });
  return {sessions:saved.length,waves:timings.length,wave_us:timings,pending,
     rejectedUpdates:10,unknownKeyPreserved:true,reopened:true,integrity:"ok",foreignKeyViolations:0};
};
