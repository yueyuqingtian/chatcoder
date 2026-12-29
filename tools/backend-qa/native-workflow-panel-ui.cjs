"use strict";
// Real hidden Vue+Rust navigation. Only the explicit synthetic Workflow draft, never a node execution.
const assert=require("node:assert/strict");
const fs=require("node:fs");
const {setTimeout:delay}=require("node:timers/promises");
const prompt="合成验收：为青色与蓝色规划一项只读文字检查，不执行。";
const title="合成只读流程面板", nodeTitle="阅读固定文本";
const task="只审阅这两个词：青色与蓝色。", callId="qa_dec22_panel_plan";
const pos=n=>Number.isSafeInteger(n)&&n>0, q=JSON.stringify;
const timed=()=>AbortSignal.timeout(2500);
async function wait(read,label,ms=5500){
  const deadline=Date.now()+ms;
  do{const value=await read();if(value)return value;await delay(55);}while(Date.now()<deadline);
  throw Error("workflow fixture did not observe "+label);
}
function fixture(workspace){
  assert(fs.readdirSync(workspace).length===0,"fresh workflow fixture workspace must be empty");
  let calls=0,rejected=0;
  const emit=(res,delta,reason)=>{
    const line=x=>"data: "+q(x)+"\n\n";
    res.writeHead(200,{"content-type":"text/event-stream"});
    res.end(line({choices:[{index:0,delta,finish_reason:null}]})+
      line({choices:[{index:0,delta:{},finish_reason:reason}]})+"data: [DONE]\n\n");
  };
  function handle(req,res){
    try{
      assert(req?.stream===true&&req.model==="offline-mock"&&Array.isArray(req.messages)&&
        req.messages.findLast(row=>row.role==="user")?.content===prompt,"no workflow node or foreign model request permitted");
      const names=(req.tools??[]).map(row=>row.function?.name);
      assert(names.includes("plan_workflow")&&!names.some(n=>
        ["fs_write","editor_apply_diff","multi_edit","terminal_exec","web_fetch","desktop_control"].includes(n)),
      "only readonly plan capabilities");
      const toolResults=req.messages.filter(row=>row.role==="tool");
      if(calls===0){
        assert(toolResults.length===0);
        const plan={title,goal:"仅检验合成文本规划与显示",steps:[{title:nodeTitle,kind:"explore",task,write_scope:[]}]};
        calls++;
        emit(res,{tool_calls:[{index:0,id:callId,type:"function",function:{name:"plan_workflow",arguments:q(plan)}}]},"tool_calls");
      }else{
        assert(calls===1&&toolResults.length===1&&toolResults[0].tool_call_id===callId&&
          typeof toolResults[0].content==="string"&&toolResults[0].content.includes("已创建工作流草稿"));
        calls++;
        emit(res,{content:"合成只读流程已存为草稿，尚未执行。"},"stop");
      }
      return true;
    }catch{
      rejected++;
      if(!res.headersSent)res.writeHead(500);
      res.end();
      return false;
    }
  }
  return {workspace,handle,counters:()=>({calls,rejected})};
}
function recorder(win,origin,port,sid){
  const wc=win.webContents,cd=wc.debugger,root="http://127.0.0.1:"+port;
  const sock="ws://127.0.0.1:"+port+"/ws/sessions/"+sid;
  const seen=new Set(),ready=new Set(),frames=[],requests=[],pending=new Map();
  let frame,otherWrites=0,overflow=false;
  function listener(_event,verb,d){
    if(verb==="Network.webSocketCreated"&&d.url===sock)seen.add(d.requestId);
    if(verb==="Network.webSocketHandshakeResponseReceived"&&seen.has(d.requestId)&&d.response?.status===101)ready.add(d.requestId);
    if(verb==="Network.webSocketClosed")ready.delete(d.requestId);
    if(verb==="Network.webSocketFrameReceived"&&ready.has(d.requestId)&&d.response?.opcode===1){
      const raw=d.response.payloadData;if(typeof raw!=="string"||raw.length>80_000||frames.length>=70){overflow=true;return;}
      let msg;try{msg=JSON.parse(raw);}catch{}
      if(["workflow.run.updated","turn.started","turn.completed","turn.failed","approval.request","file.change"].includes(msg?.event))frames.push(msg);
    }
    if(verb==="Network.requestWillBeSent"&&d.frameId===frame&&d.request?.url.startsWith(root+"/api/")){
      const {pathname,search}=new URL(d.request.url),method=d.request.method;
      const tracked=(method==="GET"&&/^\/api\/workflows\/\d+$/.test(pathname))||(method==="POST"&&pathname==="/api/turns");
      if(!tracked){
        // /api/batch dispatches readonly GET/HEAD operations only in Rust.
        if(["POST","PATCH","PUT","DELETE"].includes(method)&&pathname!=="/api/batch")otherWrites++;
        return;
      }
      if(requests.length>=40){overflow=true;return;}
      let data;try{if(method==="POST")data=JSON.parse(d.request.postData);}catch{}
      const row={method,pathname,search,finished:false,status:null,data};
      requests.push(row);pending.set(d.requestId,row);
    }
    if(verb==="Network.responseReceived"&&pending.has(d.requestId))pending.get(d.requestId).status=d.response?.status;
    if(verb==="Network.loadingFinished"&&pending.has(d.requestId)){
      pending.get(d.requestId).finished=true;pending.delete(d.requestId);
    }
  }
  return {frames,requests,ready:()=>ready.size===1,clean:()=>!overflow&&otherWrites===0,
    owns:other=>other===wc&&!win.isDestroyed()&&!win.isVisible()&&wc.getType()==="window"&&
      !wc.isOffscreen()&&wc.getURL()===origin+"/index.html"&&cd.isAttached(),
    async pointer(point){
      assert(!win.isDestroyed()&&!win.isVisible()&&win.webContents===wc&&wc.getType()==="window"&&!wc.isOffscreen()&&
        cd.isAttached()&&wc.getURL()===origin+"/index.html"&&Number.isFinite(point.x)&&Number.isFinite(point.y));
      for(const [type,buttons] of [["mousePressed",1],["mouseReleased",0]])
        await Promise.race([cd.sendCommand("Input.dispatchMouseEvent",{type,x:point.x,y:point.y,button:"left",buttons,clickCount:1}),
          delay(2600).then(()=>{throw Error("workflow pointer timed out");})]);
    },
    async attach(){
      assert(!cd.isAttached()&&!win.isVisible()&&wc.getType()==="window"&&!wc.isOffscreen()&&wc.getURL()===origin+"/index.html");
      cd.attach("1.3");
      const {frameTree}=await cd.sendCommand("Page.getFrameTree");
      assert(frameTree.frame.url===origin+"/index.html");frame=frameTree.frame.id;
      cd.on("message",listener);
      await cd.sendCommand("Network.enable");
    },
    done(){cd.removeListener("message",listener);if(cd.isAttached())cd.detach();},
  };
}
function useButton(selector,label){
  return "("+((selector,label)=>{
    const nodes=[...document.querySelectorAll(selector)].filter(e=>e instanceof HTMLElement&&!e.disabled&&e.getClientRects().length&&
      !e.closest("[hidden],[inert]")&&(label===null||e.textContent.trim().replace(/[\s↗]+$/u,"")===label));
    return nodes.length===1?nodes[0]:null;
  }).toString()+")("+q(selector)+","+q(label??null)+")";
}
const panel="[data-region=right]:not(.collapsed):not([inert])";
async function verify({api,win,evalUi,check,click,typeInto,trace,proof,sid,pid,result}){
  assert(!win.isVisible()&&pos(sid)&&pos(pid));
  result.workflowPanel={stage:"select-private-workflow-session"};
  const r=result.workflowPanel;
  const control=async(sel,text,label)=>{
    const button=useButton(sel,text);
    await check("workflow-"+label,"!!"+button);
    if(!["explicit-inline","explicit-right"].includes(label)){await click(button);return;}
    const pick=(b,scroll)=>{
      if(!b||b.disabled||b.closest("[inert],[hidden]"))return null;
      if(scroll){b.scrollIntoView({block:scroll,inline:"nearest",behavior:"instant"});return null;}
      const rect=b.getBoundingClientRect();
      for(const fx of [.5,.25,.75])for(const fy of [.5,.25,.75]){
        const x=rect.left+rect.width*fx,y=rect.top+rect.height*fy;
        if(x>=1&&y>=1&&x<innerWidth-1&&y<innerHeight-1&&b.contains(document.elementFromPoint(x,y)))return {x,y};
      }
      return null;
    };
    const locate=scroll=>evalUi("("+pick.toString()+")(("+button+"),"+q(scroll)+")");
    let point=await locate(null);
    for(const placement of ["nearest","center"]){
      if(point)break;
      await locate(placement);await delay(85);point=await locate(null);
    }
    assert(point,"workflow disclosure control is not hit-visible");
    assert(await evalUi("("+((b,p)=>{
      if(!b||!b.contains(document.elementFromPoint(p.x,p.y)))return false;
      const events=[];
      const observe=e=>{if(events.length<4)events.push({type:e.type,trusted:e.isTrusted,
        expected:b.contains(e.target),actual:e.target?.closest?.("button,summary")?.tagName??null});};
      for(const type of ["pointerdown","pointerup","click"])document.addEventListener(type,observe,true);
      globalThis.__dec22DisclosurePointer=()=>{
        for(const type of ["pointerdown","pointerup","click"])document.removeEventListener(type,observe,true);
        return events;
      };
      return true;
    }).toString()+")(("+button+"),"+q(point)+")"),"workflow disclosure hit changed before dispatch");
    let observed;
    try{await trace.pointer(point);await delay(100);}
    finally{
      observed=await evalUi("(()=>{const take=globalThis.__dec22DisclosurePointer;delete globalThis.__dec22DisclosurePointer;return take?.();})()");
      (r.disclosureClicks??={})[label]=observed;
    }
    const clicks=observed?.filter(e=>e.type==="click")??[];
    assert(clicks.length===1&&clicks[0].trusted===true&&clicks[0].expected===true&&clicks[0].actual==="BUTTON",
      "did not observe a single trusted click on the exact workflow disclosure button");
  };
  const read=(path)=>api("GET",path,undefined,200,timed());
  const session=".desk-task[data-session-id='"+sid+"']";
  const runs="sessions/"+sid+"/workflows";
  assert.deepEqual(await read(runs),[]);
  await control(session+" .desk-open",null,"exact-session-listed");
  await check("workflow-session-selected","!!document.querySelector("+q(session+".is-current")+")&&"+
    "!!document.querySelector('.native-chat .ntr-flow[aria-busy=false]')");
  await wait(()=>trace.ready(),"same fixture session WS 101");
  await check("workflow-default-right-closed","!document.querySelector("+q(panel)+")");
  assert(await evalUi("(()=>{const right=document.querySelector('[data-region=right]');if(!right)return false;"+
    "const tape={opened:0};const read=()=>{if(!right.classList.contains('collapsed')&&!right.inert)tape.opened++;};"+
    "const seen=new MutationObserver(read);seen.observe(right,{attributes:true,attributeFilter:['inert','class']});"+
    "globalThis.__dec22WorkflowDisclosure={finish:()=>{seen.disconnect();read();return tape.opened;}};return true;})()"));
  r.stage="composer-to-persisted-draft";
  const composer=".native-chat .native-composer";
  await typeInto(composer+" textarea",prompt);
  await check("workflow-exact-draft-without-remote-model","document.querySelector("+q(composer+" textarea")+")?.value==="+q(prompt));
  await control(composer+" .cc-send.is-send",null,"composer-send");
  const turn=await wait(async()=>{
    const rows=await read("turns/sessions/"+sid);
    if(!rows.length)return null;
    assert(rows.length===1&&rows[0].session_id===sid&&!["failed","interrupted","cancelled"].includes(rows[0].status));
    return rows[0].status==="completed"?rows[0]:null;
  },"single real draft turn completed",9500);
  const drafts=await read(runs);
  assert(drafts.length===1&&drafts[0].session_id===sid&&drafts[0].title===title&&drafts[0].status==="draft"&&pos(drafts[0].id));
  const run=drafts[0].id,route="workflows/"+run;
  function ownSnapshot(snapshot){
    const f=snapshot?.flows?.[0],n=f?.nodes?.[0];
    assert(snapshot?.run?.id===run&&snapshot.run.session_id===sid&&snapshot.run.title===title&&snapshot.run.status==="draft"&&
      snapshot.run.isolation==="shared"&&snapshot.flows.length===1&&pos(f.run.id)&&f.run.session_id===sid&&f.run.parent_run_id===run&&
      f.run.package_key==="main"&&f.run.isolation==="shared"&&f.nodes.length===1&&pos(n.id)&&n.run_id===f.run.id&&n.key==="step1"&&
      n.kind==="explore"&&n.title===nodeTitle&&n.status==="pending"&&n.agent_id==null&&n.commands?.length===0&&n.write_scope?.length===0,
      "exact owned draft with one unstarted nonwriting/noncommand node");
    return {flow:f.run.id,node:n.id};
  }
  const owned=ownSnapshot(await read(route));
  const {items}=await read("turns/sessions/"+sid+"/messages/page?limit=48");
  const pair=items.filter(m=>m.session_id===sid&&m.turn_id===turn.id&&m.thread_id===null&&m.sender_type==="agent"&&
    m.content?.tool==="plan_workflow");
  assert(pair.length===2&&pair[0].msg_type==="tool_call"&&pair[1].msg_type==="tool_result"&&pair[0].id<pair[1].id&&
    typeof pair[0].content.call_key==="string"&&pair[0].content.call_key&&pair[1].content.call_key===pair[0].content.call_key&&
    pair[1].content.ok===true&&pair[1].content.data?.run_id===run,"same-turn saved workflow tool call/result");
  const draftEvent=await wait(()=>trace.frames.find(e=>e.event==="workflow.run.updated"&&e.payload?.session_id===sid&&
    e.payload.run_id===run&&e.payload.status==="draft"),"matched Rust workflow draft WebSocket");
  assert(pos(draftEvent.seq));
  r.draft={session:sid,project:pid,turn:turn.id,run,...owned,callMessage:pair[0].id,resultMessage:pair[1].id,wsSeq:draftEvent.seq};
  const area=".native-chat .ntr-turn[data-turn-id='"+turn.id+"']";
  const card=area+" [data-message-id='"+pair[0].id+"'] .decision-history[aria-label='"+title+"']";
  const outer=area+" .turn-worktime[role=button][aria-expanded=false]";
  if(!await evalUi("!!document.querySelector("+q(card)+")")&&await evalUi("!!document.querySelector("+q(outer)+")"))
    await control(outer,null,"open-owned-work-fold");
  await check("workflow-saved-inline-card-default-right-closed",
    "document.querySelector("+q(card+" summary")+")?.textContent.includes('已创建草稿')&&!document.querySelector("+q(panel)+")");
  const inline=card+" [aria-label='本轮工作流']",right=panel+" .ni-workflow";
  const shows=root=>"document.querySelector("+q(root+" .wf-detail-title")+")?.textContent==="+q(title)+"&&"+
    "document.querySelectorAll("+q(root+" .wf-node-row")+").length===1&&document.querySelector("+q(root+" .wf-node-title")+")?.textContent==="+q(nodeTitle);
  r.stage="open-inline-without-inspector";
  const used=(before)=>trace.requests.slice(before).find(x=>x.method==="GET"&&x.pathname==="/api/"+route&&
    x.search==="?include_terminal_gate_actions=1"&&x.status===200&&x.finished);
  const first=trace.requests.length;
  let inlineFailure=false;
  try{
    await check("workflow-inline-current-turn-ready","!!document.querySelector('.native-chat .ntr-flow[aria-busy=false]')&&"+
      "!!document.querySelector("+q(session+".is-current")+")");
    await control(card+" button","在对话内查看进展和操作","explicit-inline");
    await check("workflow-inline-shows-owned-node-without-right",shows(inline)+"&&!document.querySelector("+q(panel)+")");
    const canonicalInline=await wait(()=>used(first),"real inline owned Workflow GET HTTP 200");
    r.inline={sameNode:true,actualHttp:canonicalInline.status};
  }catch(err){
    inlineFailure=true;
    r.inline={sameNode:false,reason:String(err.message).slice(0,150),dom:await evalUi("("+((card,inline,panel)=>{
      const c=document.querySelector(card),n=document.querySelector(inline);
      return {cardPresent:!!c,expanded:c?.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")??null,
        inlinePresent:!!n,inlineNodeCount:n?.querySelectorAll(".wf-node-row").length??0,
        rightVisible:!!document.querySelector(panel),busy:document.querySelector(".native-chat .ntr-flow")?.getAttribute("aria-busy")??null};
    }).toString()+")("+[card,inline,panel].map(q).join(",")+")"),
    actualProgramReads:trace.requests.slice(first).filter(x=>x.method==="GET"&&x.pathname==="/api/"+route).map(x=>x.status)};
  }
  assert.equal(await evalUi("(()=>{const tape=globalThis.__dec22WorkflowDisclosure;delete globalThis.__dec22WorkflowDisclosure;return tape?.finish();})()"),0,
    "right panel showed before its explicit action");
  r.inline.autoOpenObserved=false;
  r.stage="open-right-inspector-explicitly";
  const second=trace.requests.length;
  await control(card+" button","在右侧查看详情","explicit-right");
  await check("workflow-right-shows-exact-node-without-duplicate-inline",shows(right)+"&&!document.querySelector("+q(inline)+")");
  const canonicalRight=await wait(()=>used(second),"real right-pane owned Workflow GET HTTP 200");
  assert.deepEqual(ownSnapshot(await read(route)),owned);
  const sent=trace.requests.filter(x=>x.method==="POST");
  assert(sent.length===1&&sent[0].status===200&&sent[0].finished&&sent[0].data?.session_id===sid&&sent[0].data?.content===prompt&&trace.clean());
  assert(!trace.frames.some(e=>["approval.request","file.change","turn.failed"].includes(e.event)));
  assert(!result.allowed.some(x=>x[0]==="POST"&&/^\/api\/workflows\/\d+\//.test(x[1])),
    "no workflow starting/approval/outbound route in the renderer");
  assert.deepEqual(proof.counters(),{calls:2,rejected:0});
  assert.equal(fs.readdirSync(proof.workspace).length,0);
  r.right={sameNode:true,actualHttp:canonicalRight.status,openedOnlyByClick:true};
  r.noExecution={modelPlanningRounds:2,workflowStartPosts:0,workspaceChanges:0};
  if(inlineFailure){r.stage="partial-right-verified-inline-not-verified";throw Error("workflow inline expansion remains unverified");}
  r.stage="verified";
}

module.exports={fixture,recorder,verify};
