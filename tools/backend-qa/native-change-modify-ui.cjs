"use strict";
// Synthetic #9 modification only: one known pre-existing file, one real approval, no delete capability invoked.
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path");
const {createHash}=require("node:crypto");
const {setTimeout:delay}=require("node:timers/promises");
const runner=path.join(__dirname,"native-stream-ui.cjs");
const sha=data=>createHash("sha256").update(data).digest("hex");
assert.equal(sha(fs.readFileSync(runner)),"7cb0f57135a3113b65069830ed26017445e3ee659ab6a6726aab03f4f027adaa","reviewed stream recorder changed");
const {record}=require(runner);
const target="modify-fixture.txt",control="unchanged-control.txt";
const INITIAL="SYNTHETIC TEXT BEFORE\n",FINAL="SYNTHETIC TEXT AFTER\n",OTHER="SYNTHETIC CONTROL\n";
const prompt="合成一次编辑验收：只覆盖固定临时文本，不删除或新增其他文件。",callId="qa_modify_one_local_file";
const args=Object.freeze({path:target,mode:"overwrite",content:FINAL});
const q=JSON.stringify,pos=n=>Number.isSafeInteger(n)&&n>0;
function prepare(workspace,home){
  assert(/^native-decisions-[a-zA-Z0-9]+$/.test(path.basename(home)));
  assert.equal(workspace,path.join(home,"modify-fixture"));
  assert.equal(fs.realpathSync.native(workspace).toLowerCase(),workspace.toLowerCase());
  assert.equal(fs.readdirSync(workspace).length,0);
  fs.writeFileSync(path.join(workspace,target),INITIAL,{flag:"wx"});
  fs.writeFileSync(path.join(workspace,control),OTHER,{flag:"wx"});
  function disk(){
    const names=fs.readdirSync(workspace).sort();
    assert.deepEqual(names,[target,control].sort(),"no extra, deleted, or renamed fixture files");
    return Object.fromEntries(names.map(name=>{
      const p=path.join(workspace,name),st=fs.lstatSync(p);
      assert(st.isFile()&&!st.isSymbolicLink()&&st.nlink===1&&st.size<=256);
      assert.equal(fs.realpathSync.native(p).toLowerCase(),p.toLowerCase());
      return [name,sha(fs.readFileSync(p))];
    }));
  }
  assert.deepEqual(disk(),{[target]:sha(INITIAL),[control]:sha(OTHER)});
  let count=0,hold,closed=false;
  function emit(res,delta,reason){
    res.writeHead(200,{"content-type":"text/event-stream"});
    const line=x=>"data: "+q(x)+"\n\n";
    res.end(line({choices:[{index:0,delta,finish_reason:null}]})+
      line({choices:[{index:0,delta:{},finish_reason:reason}]})+"data: [DONE]\n\n");
  }
  async function handle(model,res){
    assert(!closed&&model.stream===true&&model.model==="offline-mock"&&Array.isArray(model.messages)&&
      model.messages.findLast(m=>m.role==="user")?.content===prompt&&model.tools.some(t=>t.function?.name==="fs_write"));
    const tooling=model.messages.filter(m=>m.role==="tool");
    if(count===0){
      assert.equal(tooling.length,0);count++;
      emit(res,{tool_calls:[{index:0,type:"function",id:callId,function:{name:"fs_write",arguments:q(args)}}]},"tool_calls");
      return;
    }
    assert(count===1&&tooling.length===1&&tooling[0].tool_call_id===callId&&tooling[0].content.startsWith("已写入 "+target+"（"));
    count++;
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{hold=undefined;reject(Error("modify completion gate timed out"));},11_000);
      hold={resolve,reject,timer};
    });
    emit(res,{content:"合成临时文本已修改。"},"stop");
  }
  function release(){
    assert(hold);
    const old=hold;hold=undefined;clearTimeout(old.timer);old.resolve();
  }
  function close(){
    closed=true;
    if(hold){const old=hold;hold=undefined;clearTimeout(old.timer);old.reject(Error("modify fixture closed"));}
  }
  return {disk,handle,release,close,held:()=>!!hold,count:()=>count};
}
async function wait(action,label,ms=6500){
  const end=Date.now()+ms;
  do{const got=await action();if(got)return got;await delay(55);}while(Date.now()<end);
  throw Error("modify fixture missing "+label);
}
async function verify({fixture,trace,sid,pid,api,check,evalUi,typeInto,click,result}){
  const note=result.modifiedChange={stage:"select-private-synthetic-session"};
  const read=route=>api("GET",route,undefined,200,AbortSignal.timeout(2300));
  const checkClick=async(tag,selector)=>{await check(tag,"!!"+selector);await click(selector);};
  const s=".desk-task[data-session-id='"+sid+"']";
  await checkClick("modify-exact-session","document.querySelector("+q(s+" .desk-open")+")");
  await check("modify-current-session-ready","!!document.querySelector("+q(s+".is-current")+")&&!!document.querySelector('.native-chat .ntr-flow[aria-busy=false]')");
  await wait(()=>trace.ready(),"owner WebSocket 101");
  const composer=".native-chat .native-composer";
  await typeInto(composer+" textarea",prompt);
  await check("modify-exact-synthetic-prompt","document.querySelector("+q(composer+" textarea")+")?.value==="+q(prompt));
  await checkClick("modify-real-send","document.querySelector("+q(composer+" .cc-send.is-send:not(:disabled)")+")");
  note.stage="only-exact-pending-approved-target";
  const pending=await wait(async()=>{
    const group=await read("approvals/pending");
    if(!group.total)return null;
    assert(group.total===1&&group.items.length===1);
    const row=group.items[0],a=row.detail;
    assert(row.session_id===sid&&/^ap_[a-f0-9]{32}$/.test(row.approval_id)&&a.kind==="tool_call"&&a.tool==="fs_write"&&
      a.session_id===sid&&a.is_subagent===false&&a.args.path===target&&a.args.mode==="overwrite"&&
      a.args.content===FINAL&&Object.keys(a.args).length===3);
    return row;
  },"one pending exact personal approval");
  const aid=pending.approval_id;
  const turns=await read("turns/sessions/"+sid);
  assert(turns.length===1&&turns[0].session_id===sid&&pos(turns[0].id)&&turns[0].status==="running");
  const tid=turns[0].id, area=".native-chat .ntr-turn[data-turn-id='"+tid+"']";
  const exactFrames=(event,match)=>trace.frames.filter(e=>e.event===event&&match(e.payload,e));
  const selected=e=>e?.session_id===sid;
  const request=await wait(()=>exactFrames("approval.request",p=>selected(p)&&p.approval_id===aid).at(0),
    "matching existing socket approval request");
  assert.deepEqual(fixture.disk(),{[target]:sha(INITIAL),[control]:sha(OTHER)});
  assert.equal(trace.decisions.length,0);
  const once="(()=>{const rows=[...document.querySelectorAll('.native-chat .writing-surface .ntr-decision:not([data-question-pending])')].filter(n=>n.querySelector('.ntr-decision-tool-name')?.textContent.trim()==='fs_write');"+
    "if(rows.length!==1)return null;const b=[...rows[0].querySelectorAll('footer button:not(:disabled)')].filter(n=>n.textContent.trim()==='仅允许这一次'&&n.getClientRects().length);return b.length===1?b[0]:null;})()";
  await checkClick("modify-real-allow-once",once);
  await wait(()=>fixture.held(),"exact real model received filesystem result");
  const ack=()=>exactFrames("ack",p=>p?.ref===aid&&p.resolved===true);
  const choice=()=>exactFrames("approval.response",p=>selected(p)&&p.approval_id===aid&&p.approved===true);
  await wait(()=>ack().length>=1&&choice().length>=1&&trace.decisions.length>=1,"actual one-time WS receipt",2800);
  assert.deepEqual(trace.decisions,[{id:aid,approved:true,remember:false,scope:"session"}]);
  assert(ack().length===1&&choice().length===1);
  const actual=await wait(()=>exactFrames("file.change",p=>selected(p)&&p.turn_id===tid&&p.path===target&&p.action==="modified"&&
    p.change_recorded===true).at(0),"exact actual file.change modified");
  assert(pos(request.seq)&&pos(choice()[0].seq)&&pos(actual.seq)&&request.seq<choice()[0].seq&&choice()[0].seq<actual.seq);
  assert.deepEqual(fixture.disk(),{[target]:sha(FINAL),[control]:sha(OTHER)});
  assert.equal((await read("turns/sessions/"+sid))[0]?.status,"running");
  assert(await evalUi("!document.querySelector("+q(area+" .tcc-card")+")"),"terminal card appeared while running");
  note.approval={before:sha(INITIAL),after:sha(FINAL),untouchedControl:sha(OTHER),matchingAck:1,onceNoRemember:true,physicalChangeSeq:actual.seq};
  fixture.release();
  note.stage="completed-one-file-modified";
  const completed=await wait(()=>exactFrames("turn.completed",p=>selected(p)&&p.turn_id===tid).at(0),"same exact terminal WS");
  assert(completed.seq>actual.seq);
  const terminal=await read("turns/sessions/"+sid);
  assert(terminal.length===1&&terminal[0].id===tid&&terminal[0].session_id===sid&&terminal[0].status==="completed");
  const manifest="/api/turns/"+tid+"/changes/saved-call?scope=turn_manifest&session_id="+sid+"&project_id="+pid;
  const req=await wait(()=>trace.renderGet.find(r=>r.path===manifest&&r.status===200&&r.done),"same renderer successful manifest");
  const diskReceipt=await read(manifest.slice(5));
  assert.deepEqual(diskReceipt,{kind:"saved-turn-changes-v1",turn_id:tid,session_id:sid,project_id:pid,complete:true,unrecorded:false,
    record_count:1,files:[{path:target,action:"modified"}]});
  const head="document.querySelector("+q(area+" .tcc-head[aria-expanded=false]")+")";
  await checkClick("modify-terminal-card-default-collapsed",head);
  const rows=area+" .tcc-list .tcc-row";
  await check("modify-one-scoped-ui-row","document.querySelectorAll("+q(rows)+").length===1&&document.querySelector("+q(rows+" .tcc-path")+")?.textContent==="+q(target)+
    "&&document.querySelector("+q(rows+" .tcc-tag")+")?.textContent==='修改'");
  assert.deepEqual(fixture.disk(),{[target]:sha(FINAL),[control]:sha(OTHER)});
  assert.deepEqual(await read("exec-policy"),[]);
  assert.equal(trace.failed(),false);
  const filed=exactFrames("file.change",p=>selected(p)&&p.turn_id===tid);
  assert(filed.length===1&&filed[0]===actual&&fixture.count()===2);
  note.terminal={session:sid,project:pid,turn:tid,rendererHTTP:req.status,onlyFile:target,action:"modified",
    initiallyCollapsed:true,alsoAdded:false,alsoDeleted:false,unrelatedFileUnchanged:true};
  note.stage="verified";
}
module.exports={prepare,record,verify};
