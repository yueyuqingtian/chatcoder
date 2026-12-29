"use strict";
// A pure fixed script and evidence validator. The guarded runner owns all
// processes, private file creation, HTTP/WS, restart and network containment.
const assert=require("node:assert/strict");
const {createHash}=require("node:crypto");

const prompt="DEC22 SAFE READ CASE: fixed project search, outline and session context";
const title="DEC22 Read-only Owner";
const siblingTitle="DEC22 Neighbor Never Read";
const model="dec22-safe-tools";
const finish="DEC22 exact isolated read receipts verified.";
const folder="probe";
const source=folder+"/safe-a.rs";
const siblingFile=folder+"/unmatched.txt";
const tag="DEC22_LITERAL_SEARCH";
const absent="DEC22_TEXT_NOT_PRESENT";
const missing=folder+"/not-present";
const cases=[
  [
    {id:"dec22_safe_glob",tool:"glob_files",args:{path:folder,pattern:"*.rs",max_results:2},ok:true},
    {id:"dec22_safe_grep",tool:"grep",args:{pattern:tag,path:folder,include:"*.rs",case_sensitive:true,
      context_lines:0,max_matches:2,offset:0},ok:true},
  ],
  [
    {id:"dec22_safe_outline",tool:"outline",args:{path:source},ok:true},
    {id:"dec22_safe_context",tool:"read_session_context",args:{},ok:true},
  ],
  [
    {id:"dec22_safe_empty_grep",tool:"grep",args:{pattern:absent,path:folder,include:"*.rs",case_sensitive:true,
      context_lines:0,max_matches:2,offset:0},ok:true},
    {id:"dec22_safe_missing_glob",tool:"glob_files",args:{path:missing,pattern:"*.rs",max_results:2},ok:false},
  ],
];
const tools=cases.flat();
const positive=x=>Number.isSafeInteger(x)&&x>0;
const one=(items,message)=>{assert.equal(items.length,1,message);return items[0];};
const digest=x=>createHash("sha256").update(x).digest("hex");
const note=(delta,finish_reason)=>"data: "+JSON.stringify({choices:[{delta,finish_reason}]})+"\n\ndata: [DONE]\n\n";
const sameArgs=(a,b)=>assert.deepEqual(a,b);
const live=e=>e&&!e.replay&&!e.payload?.replay;

function contract(marker){
  assert(/^DEC22-SAFE-[A-F0-9]{24}$/.test(marker));
  let calls=0,runContext;
  const modelResults=new Map();
  const line="// "+tag+" "+marker;
  const docs=Object.freeze({[source]:line+"\npub fn fixture_alpha() {}\nstruct FixtureBeta;\n",
    [siblingFile]:"Not a Rust source file and no marker.\n"});
  function validateOutput(c,text){
    assert(typeof text==="string"&&text.length>0&&text.length<4000);
    switch(c.id){
      case "dec22_safe_glob":assert.equal(text,"匹配 1 个文件:\n"+source);break;
      case "dec22_safe_grep":assert.equal(text,"命中 1 条（共 1 条，扫描 1 个文件）:\n"+source+":1: "+line);break;
      case "dec22_safe_outline":
        assert.equal(text,"   2: pub fn fixture_alpha() {} (fixture_alpha)\n   3: struct FixtureBeta; (FixtureBeta)");break;
      case "dec22_safe_context":{
        const data=JSON.parse(text);
        assert(positive(data.session?.id));
        assert.equal(data.session.title,title);
        assert.equal(data.session.permission_mode,"readonly");
        assert.equal(data.session.status,"active");
        assert.equal(data.recent_turns?.length,1);
        assert(positive(data.recent_turns[0].id));
        assert.equal(data.recent_turns[0].status,"running");
        assert(!text.includes(siblingTitle)&&!text.includes(marker));
        return data;
      }
      case "dec22_safe_empty_grep":
        assert.equal(text,"未找到匹配「"+absent+"」（已扫描 1 个文件）");break;
      case "dec22_safe_missing_glob":assert.equal(text,"目录不存在: "+missing);break;
      default:assert.fail("unexpected tool receipt");
    }
  }
  function acceptSaved(row,c){
    const v=row.content;
    assert.equal(v.ok,c.ok);
    const text=c.ok?v.output:v.error;
    assert.equal(text,modelResults.get(c.id),"persisted outcome differs from exact model continuation");
    assert.equal(c.ok?v.error:v.output,"");
    assert(!Object.hasOwn(v,"change_stat")&&!Object.hasOwn(v,"change_recorded"),"read-only result reported a mutation");
    switch(c.id){
      case "dec22_safe_glob":assert.deepEqual(v.data,{count:1,files:[source]});break;
      case "dec22_safe_grep":assert.deepEqual(v.data,{matches:1,total:1,files_scanned:1,truncated:false});break;
      case "dec22_safe_outline":assert.deepEqual(v.data,{path:source,count:2});break;
      case "dec22_safe_context":assert.deepEqual(v.data,runContext);break;
      case "dec22_safe_empty_grep":assert.deepEqual(v.data,{matches:0,files_scanned:1});break;
      case "dec22_safe_missing_glob":assert.deepEqual(v.data,{});break;
      default:assert.fail("unexpected saved result");
    }
    return text;
  }
  function handle(q){
    assert.equal(q.model,model);
    assert.equal(q.stream,true);
    assert(Array.isArray(q.messages)&&Array.isArray(q.tools));
    const users=q.messages.filter(m=>m.role==="user");
    assert.equal(users.length,1);
    assert.equal(users[0].content,prompt);
    const names=q.tools.map(e=>e.function?.name);
    assert(tools.every(e=>names.includes(e.tool)),"candidate did not offer the real tool schema");
    assert(!names.some(n=>["terminal_exec","fs_write","editor_apply_diff","spawn_subagent","desktop_control","ci_run"].includes(n)),
      "unexpected high-impact schema on read-only fixture");
    const i=calls++;
    assert(i<=cases.length,"unexpected replay / extra model call");
    if(i===0){
      assert(!q.messages.some(m=>m.role==="tool"||typeof m.content==="string"&&m.content.includes(marker)));
    }else{
      assert.equal(q.messages.filter(m=>m.role==="tool").length,i*2);
      const batch=cases[i-1],tail=q.messages.slice(-batch.length);
      for(const [j,c] of batch.entries()){
        const r=tail[j];
        assert.equal(r.role,"tool");
        assert.equal(r.tool_call_id,c.id);
        assert.equal(r.name,c.tool);
        const context=validateOutput(c,r.content);
        if(context)runContext=context;
        assert(!modelResults.has(c.id));
        modelResults.set(c.id,r.content);
      }
    }
    return i===cases.length?note({content:finish},"stop"):note({tool_calls:cases[i].map((c,index)=>({
      index,id:c.id,type:"function",function:{name:c.tool,arguments:JSON.stringify(c.args)}
    }))},"tool_calls");
  }
  function prove({sid,tid,pid,sibling,tape,page,siblingPage}){
    assert([sid,tid,pid,sibling].every(positive)&&sid!==sibling);
    assert.equal(calls,4);
    assert.equal(modelResults.size,tools.length);
    assert.equal(runContext?.session.id,sid);
    assert.equal(runContext.recent_turns[0].id,tid);
    assert(Array.isArray(tape)&&tape.length<256);
    const observed=tape.filter(live);
    assert(!observed.some(e=>["approval.request","approval.response","file.change","subagent.pending"].includes(e.event)),
      "read-only case requested approval or changed product state");
    const own=observed.filter(e=>e.payload?.session_id===sid&&(e.payload.turn_id===tid||e.payload.msg?.turn_id===tid));
    const start=one(own.filter(e=>e.event==="turn.started"),"real owned start event");
    const terminal=one(own.filter(e=>e.event==="turn.completed"),"real owned finish event");
    const call=own.filter(e=>e.event==="tool.call"),res=own.filter(e=>e.event==="tool.result");
    assert.deepEqual(call.map(a=>a.payload.tool),tools.map(c=>c.tool));
    assert.deepEqual(res.map(a=>a.payload.tool),tools.map(c=>c.tool));
    assert.equal(new Set(call.map(e=>e.payload.call_key)).size,tools.length);
    assert.equal(page.has_before,false);
    assert(Array.isArray(page.items)&&page.items.every((m,i)=>positive(m.id)&&(!i||page.items[i-1].id<m.id)&&
      m.session_id===sid&&m.turn_id===tid&&m.thread_id==null),"history row scope mismatch");
    assert.deepEqual(siblingPage.items,[]);
    one(page.items.filter(m=>m.msg_type==="text"&&m.sender_type==="agent"&&m.content?.text===finish),"saved final answer");
    const history=page.items.filter(m=>m.msg_type==="tool_call"||m.msg_type==="tool_result");
    assert.equal(history.length,2*tools.length);
    const records=tools.map((c,i)=>{
      const a=call[i],b=res[i],k=a.payload.call_key;
      const aid=a.payload.agent_id;
      assert(positive(aid)&&b.payload.agent_id===aid&&b.payload.call_key===k&&b.payload.ok===c.ok);
      assert(typeof k==="string"&&k.startsWith("t"+tid+":"),"not a real owned call key");
      assert([start.seq,a.seq,b.seq,terminal.seq].every(positive)&&start.seq<a.seq&&a.seq<b.seq&&b.seq<terminal.seq);
      assert(!i||res[i-1].seq<a.seq,"tool ordering regressed");
      const [m,n]=["tool_call","tool_result"].map(kind=>
        one(history.filter(r=>r.msg_type===kind&&r.content?.call_key===k),"durable "+kind));
      assert(m.id<n.id&&(!i||history[2*i-1].id<m.id));
      sameArgs(m.content.args,c.args);
      const body=acceptSaved(n,c);
      assert.equal(b.payload.output_preview,body);
      const post=[m,n].map(r=>{
        assert(r.sender_type==="agent"&&r.sender_id===aid&&r.content.tool===c.tool);
        const e=one(own.filter(e=>e.event==="message.created"&&e.payload.msg?.id===r.id),"committed WS message");
        assert(positive(e.seq)&&b.seq<e.seq&&e.seq<terminal.seq);
        assert.deepEqual(e.payload.msg,r);
        return e.seq;
      });
      assert(post[0]<post[1]);
      return {tool:c.tool,providerCallId:c.id,callIdEvidence:"model-continuation",callKey:k,callSeq:a.seq,resultSeq:b.seq,
        callMsgId:m.id,resultMsgId:n.id,state:c.id==="dec22_safe_empty_grep"?"empty":c.ok?"ok":"missing_fixture_dir"};
    });
    return {lane:"ordinary-agent-readonly",session:sid,turn:tid,project:pid,modelCalls:calls,records,
      fixtureHashes:Object.fromEntries(Object.entries(docs).map(([file,content])=>[file,digest(content)])),
      uiVerified:false,externalAccount:false,policyDenyCount:0};
  }
  return {docs,handle,prove};
}
module.exports={contract,prompt,title,siblingTitle,model,folder};
