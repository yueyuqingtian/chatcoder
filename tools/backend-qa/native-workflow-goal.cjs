"use strict";
// Source-only smoke fixture. Use only in an externally isolated, loopback-only environment.
// No production profile, DB, browser, MCP, command execution, or real model/provider.
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {createHash}=require("node:crypto");
const {setTimeout:delay}=require("node:timers/promises");
const {events}=require("./native-text-paths.cjs");
const DRAFT="DEC22_WF_DRAFT", NODE="DEC22_WF_NODE", GOAL="DEC22_GOAL_TURN";
const SEED="dec22-synthetic-read-only\n", WRITTEN="dec22-synthetic-allowed\n";
const OUT="out/answer.txt", DENIED="out/denied.txt";
const hash=s=>createHash("sha256").update(s).digest("hex");
const finish=(res,text)=>reply(res,{content:text},"stop");
function reply(res,delta,reason){
  assert(!res.headersSent);
  res.writeHead(200,{"content-type":"text/event-stream"});
  const line=x=>"data: "+JSON.stringify(x)+"\n\n";
  res.end(line({choices:[{index:0,delta,finish_reason:null}]})+
    line({choices:[{index:0,delta:{},finish_reason:reason}]})+"data: [DONE]\n\n");
}
const call=(res,id,name,args)=>reply(res,{tool_calls:[{
  index:0,id,type:"function",function:{name,arguments:JSON.stringify(args)},
}]},"tool_calls");
const commands=[
  ["fs_list",{path:"fixture",recursive:false},"seed.txt",true],
  ["fs_read",{path:"fixture/seed.txt"},SEED.trim(),true],
  ["fs_write",{path:DENIED,content:"should-not-land"},null,false],
  ["fs_write",{path:OUT,content:WRITTEN},null,true],
];
const id=(prefix,n)=>"call_dec22_"+prefix+"_"+n;
async function wait(probe,label){
  for(let n=0;n<120;n++){const result=await probe();if(result)return result;await delay(100);}
  throw Error("deadline: "+label);
}
function create(){
  const calls={draft:0,node:0,goal:0}, unexpected=[];
  let executionGranted=false;
  function checkPayload(q,res){
    try{
      assert.equal(q.stream,true);
      const user=q.messages.findLast(x=>x.role==="user")?.content;
      const names=new Set(q.tools?.map(t=>t.function.name));
      const results=q.messages.filter(x=>x.role==="tool");
      let node;
      if(typeof user==="string"&&user.startsWith("{"))node=JSON.parse(user);
      if(user===DRAFT){
        assert(names.has("plan_workflow")&&!names.has("fs_write"));
        const n=calls.draft++;
        if(n===0)return call(res,id("draft",0),"plan_workflow",{
          title:DRAFT,goal:"Exercise real isolated workflow handlers",steps:[{
            kind:"execute",title:NODE,task:NODE,write_scope:[OUT],
          }],
        });
        assert.equal(n,1);assert.equal(results.at(-1)?.tool_call_id,id("draft",0));
        return finish(res,"draft tool answered");
      }
      if(node?.task===NODE){
        assert(executionGranted,"Workflow contacted model before explicit start");
        assert.deepEqual([...names].sort(),["editor_apply_diff","fs_list","fs_read","fs_write","glob_files","grep"]);
        const n=calls.node++;
        if(n>0){
          assert.equal(results.at(-1)?.tool_call_id,id("wf",n-1));
          const marker=commands[n-1][2];
          if(marker)assert(results.at(-1).content.includes(marker));
        }
        if(n===commands.length)return finish(res,"isolated node complete");
        const [name,args]=commands[n];
        return call(res,id("wf",n),name,args);
      }
      if(user===GOAL){
        assert(names.has("goal_complete"));
        const n=calls.goal++;
        if(n>0)assert.equal(results.at(-1)?.tool_call_id,id("goal",n-1));
        if(n<2)return call(res,id("goal",n),"goal_complete",{});
        assert.equal(n,2);return finish(res,"explicit Goal turn complete");
      }
      throw Error("unrecognized synthetic request");
    }catch(err){
      unexpected.push(err.message);
      if(!res.headersSent)res.writeHead(500);
      res.end();
    }
  }
  async function run({port,api,auth,request,project,model,folder,stats}){
    const read=(sid,aid)=>api("GET","turns/sessions/"+sid+"/messages/page?thread_id="+aid+"&limit=40");
    const source=path.join(folder,"fixture","seed.txt"), answer=path.join(folder,...OUT.split("/"));
    const denied=path.join(folder,...DENIED.split("/"));
    fs.mkdirSync(path.dirname(source));fs.mkdirSync(path.dirname(answer));
    fs.writeFileSync(source,SEED,{flag:"wx"});
    const session=async(kind,title)=>(await api("POST","sessions",{title,project_id:project,model_id:model,
      permission_mode:kind,approval_mode:"ask"})).id;
    const start=(sid,content,mode)=>api("POST","turns",{session_id:sid,content,mode});
    const completed=(sid,tid)=>wait(async()=>{
      const turn=(await api("GET","turns/sessions/"+sid)).find(t=>t.id===tid);
      if(turn&&turn.status!=="running"&&turn.status!=="pending"){
        assert.equal(turn.status,"completed");return turn;
      }
    },"turn completion");
    const workflow=await session("workflow",DRAFT);
    await api("PUT","settings/global",{workflow_isolation_default:"shared"});
    let proof;
    await events(port,workflow,auth,async({tape})=>{
      const turn=await start(workflow,DRAFT,"workflow");
      await completed(workflow,turn.id);
      const runs=await api("GET","sessions/"+workflow+"/workflows");
      const drafts=runs.filter(r=>r.title===DRAFT);assert.equal(drafts.length,1);
      const draft=drafts[0];assert.equal(draft.status,"draft");
      assert.equal(calls.node,0);
      assert(!fs.existsSync(answer)&&!fs.existsSync(denied));
      const route="workflows/"+draft.id;
      executionGranted=true;
      assert.equal((await api("POST",route+"/start",{})).run.status,"running");
      await request("POST","/api/"+route+"/start",{},409);
      const done=await wait(async()=>{
        const result=await api("GET",route);
        assert(!["failed","cancelled","blocked"].includes(result.run.status));
        return result.run.status==="done"&&result;
      },"real Workflow execute");
      const {run:flow,nodes}=done.flows[0];
      assert.equal(done.flows.length,1);assert.equal(nodes.length,1);
      const [node]=nodes;assert(node.agent_id>0);assert(node.output.summary.startsWith("isolated node complete"));
      const attempts=await api("GET",route+"/nodes/main/step1/attempts");
      assert.equal(attempts.length,1);assert.equal(attempts[0].status,"done");
      const messages=()=>tape.filter(x=>x.event==="message.created"&&x.payload.thread_id===node.agent_id
        &&["tool_call","tool_result"].includes(x.payload.msg?.msg_type));
      await wait(()=>messages().length>=commands.length*2,"Workflow WS tool traces");
      assert.equal(messages().length,commands.length*2);
      const keys=new Set();let attemptId;
      const evidence=commands.map(([tool,,,ok],i)=>{
        const [a,b]=messages().slice(2*i,2*i+2);
        assert(Number.isSafeInteger(a.seq)&&a.seq<b.seq);
        const c=a.payload.msg,r=b.payload.msg;
        assert(c.id<r.id);assert.equal(c.msg_type,"tool_call");assert.equal(r.msg_type,"tool_result");
        for(const [outer,row] of [[a.payload,c],[b.payload,r]]){
          assert.equal(outer.session_id,workflow);assert.equal(outer.agent_id,node.agent_id);
          assert.equal(outer.thread_id,node.agent_id);assert.equal(row.sender_id,node.agent_id);
          assert.equal(row.thread_id,node.agent_id);assert.equal(row.session_id,workflow);
          assert.equal(row.content.tool,tool);assert.equal(row.content.id_source,"provider");
          assert.equal(row.content.provider_call_id_digest,hash(id("wf",i)));
          assert.equal(row.content.workflow_run_id,draft.id);assert.equal(row.content.workflow_flow_id,flow.id);
          assert.equal(row.content.workflow_node_id,node.id);
          assert.equal(row.content.workflow_attempt_no,attempts[0].attempt_no);
          const current=row.content.workflow_attempt_id;
          assert(Number.isSafeInteger(current)&&current>0);
          attemptId??=current;assert.equal(current,attemptId);
        }
        assert.equal(c.content.call_key,r.content.call_key);
        assert(!keys.has(c.content.call_key));keys.add(c.content.call_key);
        assert.equal(r.content.ok,ok);
        return {tool,ok,call_key:c.content.call_key,call:c.id,result:r.id,seq:[a.seq,b.seq]};
      });
      proof={workflow,child:node.agent_id,run:draft.id,flow:flow.id,node:node.id,attempt:attemptId,evidence};
    });
    const verifyWorkflow=async()=>{
      const page=await read(proof.workflow,proof.child);
      const rows=page.items;
      assert(Array.isArray(rows));
      const traces=rows.filter(x=>["tool_call","tool_result"].includes(x.msg_type));
      assert.equal(traces.length,proof.evidence.length*2);
      assert(traces.every(x=>x.session_id===proof.workflow&&x.thread_id===proof.child&&x.sender_id===proof.child));
      for(const {call,result,call_key,ok} of proof.evidence){
        assert.equal(rows.find(x=>x.id===call)?.content.call_key,call_key);
        const receipt=rows.find(x=>x.id===result);
        assert.equal(receipt?.content.call_key,call_key);assert.equal(receipt?.content.ok,ok);
      }
      assert.equal(fs.readFileSync(answer,"utf8"),WRITTEN);
      assert(!fs.existsSync(denied));
      assert.equal(fs.readFileSync(source,"utf8"),SEED);
    };
    await verifyWorkflow();
    const goalSid=await session("agent",GOAL), neighbor=await session("agent","DEC22_NEIGHBOR");
    const goal="sessions/"+goalSid+"/goal", label="DEC22_SYNTHETIC_GOAL";
    const g=await api("POST",goal,{text:label});
    assert.equal(g.status,"active");assert.equal(calls.goal,0);
    assert.equal((await api("GET","turns/sessions/"+goalSid)).length,0);
    await delay(35);
    let goalProof;
    await events(port,goalSid,auth,async({tape,send})=>{
      const turn=await start(goalSid,GOAL,"agent");
      const approvals=new Set();
      for(let n=0;n<2;n++){
        const frame=await wait(()=>tape.find(e=>e.event==="approval.request"&&e.payload.detail?.tool==="goal_complete"
          &&!approvals.has(e.payload.approval_id)),"exact Goal approval");
        const aid=frame.payload.approval_id;assert.equal(typeof aid,"string");
        approvals.add(aid);send("approval.response",{approval_id:aid,approved:true,remember:false});
        await wait(()=>tape.find(e=>e.event==="ack"&&e.payload.ref===aid&&e.payload.resolved===true),"Goal approval ACK");
      }
      await completed(goalSid,turn.id);
      const changed=tape.filter(e=>e.event==="goal.updated"&&e.payload.status==="completed");
      assert.equal(changed.length,1);assert.equal(changed[0].payload.text,label);
      assert(Number.isSafeInteger(changed[0].seq));
      const results=tape.filter(e=>e.event==="tool.result"&&e.payload.tool==="goal_complete");
      assert.deepEqual(results.map(e=>e.payload.ok),[true,false]);
      assert(results.every(e=>e.payload.turn_id===turn.id&&e.payload.session_id===goalSid));
      assert(changed[0].seq<results[0].seq&&results[0].seq<results[1].seq);
      goalProof={session:goalSid,turn:turn.id,completeSeq:changed[0].seq,results:results.map(e=>e.seq)};
    });
    const verifyGoal=async()=>{
      const stored=await api("GET",goal);
      assert.equal(stored.text,label);assert.equal(stored.status,"completed");assert.equal(stored.turns_used,0);
      const unaffected=await api("GET","sessions/"+neighbor+"/goal");
      assert.equal(unaffected.status,"none");
      assert.equal((await api("GET","turns/sessions/"+goalSid)).length,1);
      assert.deepEqual(calls,{draft:2,node:commands.length+1,goal:3});
      assert.deepEqual(unexpected,[]);
    };
    await verifyGoal();
    stats.workflowGoal={workflow:proof,goal:goalProof,syntheticModelCalls:calls,
      physicalWrites:1,outsideScopeDenied:true,userUi:false,model:"scripted-loopback",data:"new-synthetic-db",osIsolationVerifiedByFixture:false};
    return async()=>{
      await verifyWorkflow();await verifyGoal();
      stats.workflowGoal.reopened=true;
    };
  }
  return {checkPayload,run};
}
module.exports=create;
