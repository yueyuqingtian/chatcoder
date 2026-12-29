"use strict";
// The host stops only its own temporary Rust child while a synthetic loopback
// model holds a reply. Never open the service DB concurrently or access user data.
const assert=require("node:assert/strict");
const http=require("node:http");
const {once}=require("node:events");
const {setTimeout:delay}=require("node:timers/promises");

async function until(test) {
  for(let i=0;i<90;i++){
    const r=await test();
    if(r)return r;
    await delay(65);
  }
  throw Error("state transition timeout");
}
module.exports=async({db,env,project,local,withRust,checkpoint,old,rejectSecondOwner})=>{
  const ids={},calls=[];
  const refs=[{kind:"file",label:"目录.md",value:"资料/目录.md"}];
  const sent="已完成的正文🟢",partial="已提交的部分正文🟡";
  let finish=false,problem;
  const model=http.createServer(async(req,res)=>{
    try{
      assert.equal(req.method,"POST");
      assert.equal(req.url,"/v1/chat/completions");
      assert(!req.headers.authorization && !req.headers["x-chatcoder-desktop"]);
      const bytes=[];
      for await (const p of req)bytes.push(p);
      const q=JSON.parse(Buffer.concat(bytes));
      const text=q.messages.at(-1).content;
      assert.equal(q.model,"restart-fixture");
      assert.equal(q.stream,true);
      assert(["settled","cancel","wait","half","foreign","referenced","next"].includes(text));
      if(text==="referenced")assert.deepEqual(JSON.parse(q.messages[0].content).references,refs);
      calls.push(text);
      if(!finish && !["settled","cancel"].includes(text))return;
      res.writeHead(200,{"content-type":"text/event-stream"});
      const delta={content:text==="cancel"?partial:sent};
      res.write("data: "+JSON.stringify({choices:[{delta}]})+"\n\n");
      if(text!=="cancel")res.end('data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\ndata: [DONE]\n\n');
    }catch(e){problem=e;res.writeHead(500);res.end()}
  });
  model.listen(0,"127.0.0.1");
  await once(model,"listening");
  const base="http://127.0.0.1:"+model.address().port+"/v1";
  env.CHATCODER_LOCAL_CHAT_URL=base+"/chat/completions";
  const turns=key=>"turns/sessions/"+ids[key].sid;
  const state=async(api,key)=>(await api("GET",turns(key))).find(t=>t.id===ids[key].tid)?.status;
  const texts=async(api,key)=>(await api("GET",turns(key)+"/messages")).map(m=>m.content.text);
  const statuses=async api=>Object.fromEntries(await Promise.all(Object.keys(ids).map(async k=>[k,await state(api,k)])));
  const initial={settled:"completed",cancel:"cancelled",wait:"running",half:"running",foreign:"running",referenced:"running"};
  const expected={...initial,wait:"interrupted",half:"cancelled",referenced:"interrupted"};
  const summary={baselineOnly:old};
  let revision;
  try{
    let p,m;
    async function submit(api,keys){
      for(const key of keys){
        const s=await api("POST","sessions",{project_id:p.id,title:key,model_id:m.id});
        const t=await api("POST","turns",{session_id:s.id,content:key,...(key==="referenced"?{refs,mode:"chat"}:{})});
        ids[key]={sid:s.id,tid:t.id};
        await until(()=>{if(problem)throw problem;return calls.includes(key)});
        if(key==="settled")await until(async()=>await state(api,key)==="completed");
        if(key==="cancel"){
          await delay(180);
          assert.equal((await api("POST","turns/"+t.id+"/cancel",{})).ok,true);
          await until(async()=>await state(api,key)==="cancelled");
          // Cancellation may race the model stream; retain precisely what was committed.
          summary.cancelledBodyBefore=await texts(api,key);
        }
      }
    }
    await withRust("--init-empty",async api=>{
      m=await api("POST","models",{name:"restart-fixture",base_url:base,context_window:16000});
      p=await api("POST","projects",{name:"重启夹具",path:project});
      await submit(api,["settled","cancel"]);
    });
    await withRust("--writable",async api=>{
      assert.deepEqual(await statuses(api),{settled:"completed",cancel:"cancelled"});
      assert.deepEqual(await texts(api,"settled"),["settled",sent]);
      assert.deepEqual(await texts(api,"cancel"),summary.cancelledBodyBefore);
      assert.equal(calls.length,2);
      summary.cleanRestart=true;
      await submit(api,["wait","half","foreign","referenced"]);
      assert.deepEqual(await statuses(api),initial);
      rejectSecondOwner();
      assert.deepEqual(await statuses(api),initial);
      summary.leaseRejected=true;
      summary.before=initial;
      assert.equal(calls.length,6);
      // Returning here stops this exact service instance, with four streams still open.
    });
    local(db,c=>{
      checkpoint(c);
      c.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
      const {sid,tid}=ids.half;
      // A cancellation marker was durably acknowledged but final settlement was lost.
      c.prepare("INSERT INTO audit_logs(session_id,turn_id,action,detail) VALUES(?,?,'turn.cancel','{}')").run(sid,tid);
      c.prepare("INSERT INTO messages(session_id,turn_id,sender_type,sender_id,msg_type,content,token_usage,deleted) SELECT session_id,turn_id,'agent',id,'text',?,0,0 FROM agents WHERE session_id=? AND turn_id=?").run(JSON.stringify({text:partial}),sid,tid);
      // An unknown execution owner must be left alone.
      assert.equal(c.prepare("UPDATE agents SET name='unrecognised' WHERE session_id=? AND turn_id=?").run(ids.foreign.sid,ids.foreign.tid).changes,1);
      revision=c.prepare("SELECT id,message_revision FROM sessions ORDER BY id").all();
      c.exec("COMMIT");
    });
    function inspect(c){
      checkpoint(c);
      const r=c.prepare("SELECT id,message_revision FROM sessions ORDER BY id").all();
      for(const k of Object.keys(ids)){
        const {sid,tid}=ids[k];
        const delta=!old && ["wait","half","referenced"].includes(k)?1:0;
        assert.equal(r.find(v=>v.id===sid).message_revision,revision.find(v=>v.id===sid).message_revision+delta);
        const a=c.prepare("SELECT status FROM agents WHERE session_id=? AND turn_id=?").get(sid,tid);
        assert.equal(a.status,(old?initial:expected)[k]==="running"?"running":"idle");
      }
      return c.prepare("SELECT id,status,completed_at FROM turns ORDER BY id").all();
    }
    let first;
    for(let attempt=0;attempt<2;attempt++){
      await withRust("--writable",async api=>{
        assert.equal(calls.length,6);
        const post=await statuses(api);
        summary.after=post;
        assert.deepEqual(post,old?initial:expected);
        assert.deepEqual(await texts(api,"settled"),["settled",sent]);
        assert.deepEqual(await texts(api,"cancel"),summary.cancelledBodyBefore);
        assert.deepEqual(await texts(api,"wait"),["wait"]);
        assert.deepEqual(await texts(api,"half"),["half",partial]);
        const card=await api("GET","sessions/"+ids.wait.sid);
        assert.equal(card.has_running,old);
        assert.equal(card.has_interrupted_turn,!old);
        if(old && !attempt){
          await api("POST","turns",{session_id:ids.wait.sid,content:"next"},409);
          summary.observedBlocked409=true;
        }
        assert.equal(calls.length,6);
      });
      const now=local(db,inspect);
      if(attempt)assert.deepEqual(first,now);
      else first=now;
    }
    summary.idempotent=true;
    summary.unsolicited=0;
    if(!old){
      finish=true;
      await withRust("--writable",async api=>{
        assert.equal(calls.length,6);
        // Retain reference metadata, but never silently reuse it on resume.
        const q=await api("GET",turns("referenced")+"/messages");
        assert.deepEqual(q[0].content.refs,refs);
        await api("POST","turns/"+ids.referenced.tid+"/resume",{},409);
        assert.equal(await state(api,"referenced"),"interrupted");
        assert.equal(calls.length,6);
        summary.refsResumeRefused=true;
        const turn=await api("POST","turns/"+ids.wait.tid+"/resume",{});
        assert.equal(turn.id,ids.wait.tid);
        await until(async()=>await state(api,"wait")==="completed");
        assert.deepEqual(await texts(api,"wait"),["wait",sent]);
        const next=await api("POST","turns",{session_id:ids.half.sid,content:"next"});
        await until(async()=>(await api("GET",turns("half"))).some(t=>t.id===next.id && t.status==="completed"));
        assert.deepEqual(await texts(api,"half"),["half",partial,"next",sent]);
        assert.equal(calls.length,8);
      });
      summary.manualResume=true;
      summary.newTurn=true;
    }
    if(problem)throw problem;
    local(db,c=>{
      checkpoint(c);
      assert.equal(c.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
      assert.deepEqual(c.prepare("PRAGMA foreign_key_check").all(),[]);
    });
    return {...summary,modelRequests:calls,integrity:"ok",foreignKeyViolations:0};
  }finally{
    model.closeAllConnections();
    model.close();
    delete env.CHATCODER_LOCAL_CHAT_URL;
  }
};
