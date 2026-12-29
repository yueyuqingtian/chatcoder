"use strict";
// Only used by native-decisions' explicit stream mode. No existing DB, host or workspace input.
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {createHash}=require("node:crypto");
const {setTimeout:delay}=require("node:timers/promises");
const expectedHelper="ee04e955c3bd1341394d2db10e0e1d2bfecb6ebb58f4ae5607d892e40e26d551";
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
const fixtureFile=path.join(__dirname,"native-stream-fixture.cjs");
assert.equal(sha(fs.readFileSync(fixtureFile)),expectedHelper,"synthetic provider helper changed");
const spec=require(fixtureFile);
const positive=n=>Number.isSafeInteger(n)&&n>0;
const escaped=x=>JSON.stringify(x);
const fixtureNames=new Set(Object.keys(spec.files()));

function seed(workspace,home){
  assert(/^native-decisions-[a-zA-Z0-9]+$/.test(path.basename(home)));
  assert.equal(workspace,path.join(home,"stream-fixture"));
  assert.equal(fs.realpathSync.native(workspace).toLowerCase(),workspace.toLowerCase());
  assert.equal(fs.readdirSync(workspace).length,0);
  for(const [name,text] of Object.entries(spec.files())){
    assert(/^stream-read-\d\d\.md$/.test(name));
    fs.writeFileSync(path.join(workspace,name),text,{flag:"wx"});
  }
  function snapshot(){
    const out={};
    for(const name of fs.readdirSync(workspace).sort()){
      assert(fixtureNames.has(name)||name===spec.outputPath,"fixture root contains an unexpected entry");
      const f=path.join(workspace,name), st=fs.lstatSync(f);
      assert(st.isFile()&&!st.isSymbolicLink()&&st.nlink===1&&st.size<=40_000);
      assert.equal(fs.realpathSync.native(f).toLowerCase(),f.toLowerCase());
      out[name]=sha(fs.readFileSync(f));
    }
    return out;
  }
  const before=snapshot();
  assert.equal(Object.keys(before).length,25);
  return {before,snapshot};
}

function prepare(workspace,home){
  const disk=seed(workspace,home);
  let held,stopped=false;
  const tape={},ui={motion:{},change:{},cluster:{},output:{}};
  const provider=spec.persona({gate(label){
    assert(!stopped&&!held,"duplicate or closed stream phase");
    return new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>{
        held=undefined;
        reject(Error("synthetic stream phase expired: "+label));
      },15_000);
      held={label,resolve,reject,timeout};
    });
  }});
  async function wait(label){
    for(let n=0;n<220;n++){
      if(held?.label===label)return;
      if(stopped||held&&held.label!==label)break;
      await delay(35);
    }
    throw Error("stream phase not reached: "+label);
  }
  function release(label){
    assert.equal(held?.label,label);
    const h=held;held=undefined;clearTimeout(h.timeout);h.resolve();
  }
  function close(){
    stopped=true;
    if(held){const h=held;held=undefined;clearTimeout(h.timeout);h.reject(Error("fixture stream ended"));}
  }
  return {disk,tape,ui,provider,wait,release,close,prompt:spec.prompt};
}

function record(win,port,sid){
  const wc=win.webContents,cd=wc.debugger,opened=new Set(),ready=new Set(),responses=new Map();
  const frames=[],decisions=[],renderGet=[];
  let overflow=false;
  const wire={sameSocketTextIn:0,sameSocketTextOut:0,otherOpcodeIn:0,otherOpcodeOut:0,
    outTextParseError:0,outUnconfirmedSocket:0,inAck:0,inDecision:0,outDecisionShapeRejected:0,
    opened:0,accepted:0,closed:0,retiredOnNavigation:0};
  const eventKeys=new Set(["turn.started","turn.completed","turn.failed","token.delta","thinking.delta","tool.call","tool.result",
    "message.created","file.change","approval.request","approval.response","ack"]);
  function listener(_event,verb,d){
    if(verb==="Network.webSocketCreated"){
      if(d.url==="ws://127.0.0.1:"+port+"/ws/sessions/"+sid){opened.add(d.requestId);wire.opened++;}
      return;
    }
    if(verb==="Network.webSocketHandshakeResponseReceived"){
      if(opened.has(d.requestId)&&d.response?.status===101){ready.add(d.requestId);wire.accepted++;}
      return;
    }
    if(verb==="Network.webSocketClosed"){
      ready.delete(d.requestId);if(opened.delete(d.requestId))wire.closed++;return;
    }
    if(verb==="Network.webSocketFrameReceived"||verb==="Network.webSocketFrameSent"){
      const sent=verb==="Network.webSocketFrameSent";
      if(!ready.has(d.requestId)){
        if(sent&&opened.has(d.requestId))wire.outUnconfirmedSocket++;
        return;
      }
      const raw=d.response?.payloadData;
      if(d.response?.opcode!==1||typeof raw!=="string"){wire[sent?"otherOpcodeOut":"otherOpcodeIn"]++;return;}
      wire[sent?"sameSocketTextOut":"sameSocketTextIn"]++;
      if(raw.length>96_000){overflow=true;return;}
      let x;try{x=JSON.parse(raw);}catch{if(sent)wire.outTextParseError++;return;}
      if(!sent&&eventKeys.has(x?.event)){
        if(x.event==="ack")wire.inAck++;
        if(x.event==="approval.response")wire.inDecision++;
        if(frames.length>=512)overflow=true;else frames.push(x);
      }else if(sent&&x?.event==="approval.response"){
        const p=x.payload;
        if(decisions.length>=4)overflow=true;
        else if(/^ap_[a-f0-9]{32}$/.test(p?.approval_id))decisions.push({
          id:p.approval_id,approved:p.approved,remember:p.remember,scope:p.remember_scope,
        });
        else wire.outDecisionShapeRejected++;
      }
      return;
    }
    if(verb==="Network.requestWillBeSent"&&d.request?.method==="GET"){
      const u=new URL(d.request.url);
      if(u.origin==="http://127.0.0.1:"+port&&/^\/api\/turns\/\d+\/changes\/saved-call$/.test(u.pathname)&&
        u.searchParams.get("scope")==="turn_manifest"){
        if(responses.size>=8){overflow=true;return;}
        responses.set(d.requestId,{path:u.pathname+u.search,status:0,done:false});
      }
    }
    if(verb==="Network.responseReceived"&&responses.has(d.requestId))
      responses.get(d.requestId).status=d.response?.status;
    if(verb==="Network.loadingFinished"&&responses.has(d.requestId)){
      const item=responses.get(d.requestId);item.done=true;renderGet.push(item);
    }
  }
  return {
    frames,decisions,renderGet,wire:()=>({...wire}),failed:()=>overflow,ready:()=>ready.size===1,owns:that=>that===wc&&cd.isAttached(),
    async attach(){
      assert(!cd.isAttached()&&!win.isVisible()&&wc.getType()==="window"&&!wc.isOffscreen(),"only the native registered hidden stream window");
      cd.attach("1.3");
      cd.on("message",listener);
      await cd.sendCommand("Network.enable");
    },
    beginReload(){
      assert(!win.isVisible()&&wc.getType()==="window");
      wire.retiredOnNavigation+=opened.size;
      opened.clear();ready.clear();
    },
    async rearm(){
      assert(!win.isVisible()&&wc.getType()==="window"&&!wc.isOffscreen());
      if(!cd.isAttached())cd.attach("1.3");
      await cd.sendCommand("Network.enable");
    },
    done(){
      cd.removeListener("message",listener);
      if(cd.isAttached())cd.detach();
    },
  };
}

const live=".native-chat .ntr-tail[data-live-renderer=vue]";
async function startMotion(evalUi,axis,marker){
  await evalUi("("+((axis,marker)=>{
    const level=()=>document.documentElement.dataset.motion??null;
    const reduced=()=>matchMedia("(prefers-reduced-motion: reduce)").matches||["off","reduced"].includes(level());
    const samples={values:[],overflow:false,normal:!reduced(),motionSetting:level(),sampleLayoutFrozen:0,
      done:false,rafCalls:0,rafMarkerMatches:0,visible:document.visibilityState==="visible",focused:document.hasFocus()};
    const stop=performance.now()+1800;
    function measure(inFrame){
      const views=[...document.querySelectorAll(".native-chat .ntr-flow .thinking-ticker")].filter(x=>
        x.getClientRects().length&&!x.closest("[inert],[hidden]"));
      const hits=views.map(view=>({view,line:view.querySelector(".thinking-ticker-line:not(.is-prev)"),
        strip:view.querySelector(".thinking-ticker-strip")})).filter(x=>x.line?.textContent.includes(marker)&&x.strip);
      const probe={visibleTickers:views.length,exactMarkerTickers:hits.length,
        actualWidth:hits.length===1?hits[0].view.clientWidth:null,overflowWidth:hits.length===1?hits[0].line.scrollWidth:null};
      if(inFrame&&hits.length===1){
        samples.rafMarkerMatches++;
        samples.normal&&=!reduced();
        if(document.documentElement.dataset.interactionMotion==="true")samples.sampleLayoutFrozen++;
        const {view,line,strip}=hits[0];
        samples.overflow ||= line.scrollWidth>view.clientWidth+2;
        const style=getComputedStyle(axis==="x"?line:strip).transform;
        const transform=style==="none"?new DOMMatrixReadOnly():new DOMMatrixReadOnly(style);
        samples.values.push(axis==="x"?transform.m41:transform.m42);
      }
      return probe;
    }
    const take=()=>{
      if(samples.done||samples.values.length===64||samples.rafCalls>=120||performance.now()>=stop)return;
      samples.rafCalls++;
      measure(true);
      requestAnimationFrame(take);
    };
    globalThis.__dec22FixtureMotion={samples,probe:()=>measure(false)};
    requestAnimationFrame(take);
  }).toString()+")("+escaped(axis)+","+escaped(marker)+")");
}
async function endMotion(evalUi){
  return evalUi("(()=>{const h=globalThis.__dec22FixtureMotion;if(!h)return null;h.samples.done=true;"+
    "const out={...h.samples,postGate:h.probe()};delete globalThis.__dec22FixtureMotion;return out;})()");
}
async function observedOrder(evalUi,area){
  return evalUi("("+((selector,markers)=>{
    const root=document.querySelector(selector);if(!root)return [];
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT), found=[];
    for(let n=walker.nextNode();n;n=walker.nextNode()){
      const p=n.parentElement;
      if(!p?.getClientRects().length||p.closest("[inert],[hidden],.thinking-ticker-line.is-prev"))continue;
      const spans=markers.map(symbol=>[symbol,n.data.indexOf(symbol)]).filter(x=>x[1]>=0).sort((a,b)=>a[1]-b[1]);
      for(const [symbol] of spans)found.push(symbol);
    }
    return found;
  }).toString()+")("+escaped(area)+","+escaped([spec.PHASE.TEXT_A,spec.PHASE.THINK_B,spec.PHASE.TEXT_C])+")");
}
async function collectHistory(api,sid,tid){
  // Rust turn_id is a first-message around anchor, not a pager filter, and cannot coexist with before_id.
  const history=[];
  let before=null,revision;
  for(let i=0;i<12;i++){
    const response=await api("GET","turns/sessions/"+sid+"/messages/page?limit=16"+(before?"&before_id="+before:""),
      undefined,200,AbortSignal.timeout(2500));
    const rows=response.items;
    assert(Array.isArray(rows)&&rows.length>0&&rows.length<=16,"nonempty real archive page of at most 16");
    assert(Number.isSafeInteger(response.revision)&&response.revision>=0&&(!i||response.revision===revision),
      "stable revision over all real archive pages");
    assert.equal(response.has_after,i>0,"archive page must be latest or an older continuation");
    assert(rows.every((m,k)=>positive(m.id)&&(!k||rows[k-1].id<m.id)&&m.session_id===sid&&m.thread_id===null&&
      (m.turn_id===tid||m.turn_id===null)&&(before===null||m.id<before)),"all archive rows must belong to the sole fixture session");
    assert(response.before_id===rows[0].id&&response.after_id===rows.at(-1).id&&typeof response.has_before==="boolean",
      "archive response bounds must match exact physical page rows");
    revision=response.revision;
    history.push({before,response});
    if(!response.has_before)return history;
    before=response.before_id;
  }
  throw Error("stream archived paging exceeded bound");
}

const durablePair={source:"ec7ce399c1f9e586f56c4ea12ff7e183de5fdbc6f0e9a14e588773e5658b9afd",
  revision:"add55e2585ef991449a69884a792aeeae841eb7e9cab98797562f8a50148193e"};
const orderMarkers=[spec.PHASE.TEXT_A,spec.PHASE.THINK_B,spec.PHASE.TEXT_C];
function durableOrder(stored,owner){
  const rows=stored.slice().sort((a,b)=>a.id-b.id),last=rows.at(-1);
  const pairEnd=last?.msg_type==="summary"&&last.sender_type==="system"&&last.content?.checkpoint===true?rows.length-2:rows.length-1;
  const thought=rows[pairEnd-1],text=rows[pairEnd],mark=text?.content?.view_order;
  assert(rows[0]?.id===owner.user_message_id&&rows[0]?.sender_type==="user"&&owner.inherited===false&&owner.status==="completed",
    "cannot identify the same canonical ordinary user/turn owner");
  assert(thought?.msg_type==="thinking"&&text?.msg_type==="text"&&positive(thought.id)&&text.id===thought.id+1&&
    thought.sender_type==="agent"&&text.sender_type==="agent"&&positive(text.sender_id)&&thought.sender_id===text.sender_id,
    "canonical terminal thought/text pair is absent or differently owned");
  assert(mark&&Object.keys(mark).length===3&&mark.v===1&&mark.thinking_message_id===thought.id&&
    rows.filter(r=>r.content?.view_order?.thinking_message_id===thought.id).length===1,
    "no unique positive archived thinking_message_id v1 claim");
  const [a,b,c]=orderMarkers;
  const canonical={text:text.content.text,thinking:thought.content?.text};
  assert(canonical.text===a+c&&canonical.thinking===b,"raw canonical text or thought was replaced or duplicated");
  assert(Array.isArray(mark.runs)&&mark.runs.length===3,"expected exactly three archived runs");
  const read={text:0,thinking:0};
  const rebuilt=mark.runs.map((run,i)=>{
    assert(Array.isArray(run)&&run.length===2,"invalid run shape");
    const [channel,end]=run;
    assert(channel===(i===1?"thinking":"text")&&positive(end)&&end>read[channel]&&end<=canonical[channel].length&&
      !(canonical[channel].charCodeAt(end)>=0xdc00&&canonical[channel].charCodeAt(end)<=0xdfff),"invalid UTF-16 order boundary");
    const value=canonical[channel].slice(read[channel],end);read[channel]=end;return value;
  });
  assert(read.text===canonical.text.length&&read.thinking===canonical.thinking.length,"view does not cover complete raw bodies");
  assert.deepEqual(rebuilt,orderMarkers,"actual archived marker order");
  return {thinkingId:thought.id,textId:text.id,runs:mark.runs,canonicalRaw:true,markers:rebuilt};
}
async function until(fn,label,timeout=7_500){
  const expires=Date.now()+timeout;
  do{
    const v=await fn();
    if(v)return v;
    await delay(55);
  }while(Date.now()<expires);
  throw Error("stream observation not reached: "+label);
}

async function verify({fixture,trace,id,pid,api,check,evalUi,typeInto,click,archiveClick,result,reload,reloadNetwork}){
  const {wait,release,ui,disk,provider}=fixture;
  const toolPhase=fixture.tape;
  result.stream={checkpoints:toolPhase};
  const phase=(key,data)=>{toolPhase[key]=data;};
  const root=".desk-task[data-session-id='"+id+"']";
  await check("stream-fixture-listed","!!document.querySelector("+escaped(root+" .desk-open")+")");
  await click("document.querySelector("+escaped(root+" .desk-open")+")");
  await check("stream-fixture-selected","!!document.querySelector("+escaped(root+".is-current")+")&&!!document.querySelector('.native-chat .ntr-flow[aria-busy=false]')");
  await until(()=>trace.ready(),"target WS 101 before draft");
  phase("targetWs101",true);
  const composer=".native-chat .native-composer";
  await typeInto(composer+" textarea",spec.prompt);
  const send="document.querySelector("+escaped(composer+" .cc-send.is-send:not(:disabled)")+")";
  await check("stream-sole-draft","!!"+send+"&&document.querySelector("+escaped(composer+" textarea")+")?.value==="+escaped(spec.prompt));
  assert(trace.ready());
  await click(send);

  await wait("natural-short-line");
  const current=live+" .thinking-ticker-line:not(.is-prev)";
  await check("stream-collapsed-narrow-thought","Array.from(document.querySelectorAll("+escaped(current)+")).some(x=>x.getClientRects().length&&x.textContent.includes("+
    escaped(spec.PHASE.INITIAL)+")&&x.closest('.thinking-row[aria-expanded=false]'))");
  await startMotion(evalUi,"x",spec.PHASE.WIDE);
  release("natural-short-line");
  await wait("natural-horizontal");
  await delay(850);
  const horizontal=await endMotion(evalUi);
  phase("xSamples",horizontal);
  await startMotion(evalUi,"y",spec.PHASE.NEXT);
  release("natural-horizontal");
  await wait("natural-vertical");
  await delay(850);
  const vertical=await endMotion(evalUi);
  phase("ySamples",vertical);
  ui.motion={x:horizontal?.values??[],y:vertical?.values??[],normalMotion:horizontal?.normal&&vertical?.normal,overflow:horizontal?.overflow===true};
  const varied=(samples,threshold)=>samples.length>=2&&samples.every(Number.isFinite)&&
    samples.some(n=>n<threshold)&&Math.max(...samples)-Math.min(...samples)>1;
  phase("motionStatus",{host:"native-hidden-window",offscreenEligible:false,normalMotion:ui.motion.normalMotion===true,
    overflowObserved:ui.motion.overflow||horizontal?.postGate?.exactMarkerTickers===1&&horizontal.postGate.overflowWidth>horizontal.postGate.actualWidth+2,
    measuredHorizontal:ui.motion.normalMotion===true&&ui.motion.overflow&&varied(ui.motion.x,-2),
    measuredVertical:ui.motion.normalMotion===true&&varied(ui.motion.y,-1)});
  release("natural-vertical");
  await wait("live-thinking-joins-tools");
  ui.liveJoin=await until(async()=>{
    const v=await evalUi("("+((marker)=>{
      const candidates=[...document.querySelectorAll(".native-chat .ntr-flow .thinking-ticker-line:not(.is-prev)")].filter(x=>
        x.getClientRects().length&&x.textContent.includes(marker)&&!x.closest("[inert],[hidden]"));
      if(!candidates.length)return null;
      const owners=candidates.filter(x=>x.closest(".ntr-tools"));
      return {ownerCount:owners.length,detachedCount:candidates.length-owners.length,
        running:owners.length===1&&!!owners[0].closest(".ntr-tools")?.querySelector(".text-shine"),
        groupCollapsed:owners.length===1&&!!owners[0].closest(".ntr-tools")?.querySelector('[data-process-renderer=vue][aria-expanded=false]')};
    }).toString()+")("+escaped(spec.PHASE.JOIN)+")");
    return v;
  },"visible join, without injecting state");
  phase("liveJoin",ui.liveJoin);
  release("live-thinking-joins-tools");

  const pending=await until(async()=>{
    const p=await api("GET","approvals/pending");
    if(p.total===0)return null;
    assert.equal(p.total,1);
    const row=p.items[0];
    assert(row.session_id===id&&spec.expectWriteClaim(row.detail,id));
    return row;
  },"single fixture write approval");
  const turnsBefore=await api("GET","turns/sessions/"+id);
  assert(turnsBefore.length===1&&turnsBefore[0].session_id===id&&positive(turnsBefore[0].id));
  const tid=turnsBefore[0].id;
  const approval=pending.approval_id;
  assert(/^ap_[a-f0-9]{32}$/.test(approval));
  assert.deepEqual(disk.snapshot(),disk.before,"no physical change before approval");
  assert.equal(trace.decisions.length,0);
  const accept="(()=>{const a=[...document.querySelectorAll('.native-chat .writing-surface .ntr-decision:not([data-question-pending])')].filter(c=>"+
    "c.querySelector('.ntr-decision-tool-name')?.textContent.trim()==='fs_write');if(a.length!==1)return null;"+
    "const b=[...a[0].querySelectorAll('footer button:not(:disabled)')].filter(t=>t.textContent.trim()==='仅允许这一次'&&t.getClientRects().length);return b.length===1?b[0]:null;})()";
  await check("stream-read-scope-no-write-before-explicit-once","!!"+accept);
  assert(trace.ready());
  await click(accept);

  await wait("recorded-before-terminal-card-hidden");
  const currentAck=()=>trace.frames.filter(e=>e.event==="ack"&&e.payload?.ref===approval&&e.payload?.resolved===true).length;
  const currentResponses=()=>trace.frames.filter(e=>e.event==="approval.response"&&e.payload?.session_id===id&&
    e.payload.approval_id===approval&&e.payload.approved===true).length;
  try{
    // The backend's next model HTTP request can reach this process before
    // Chrome's asynchronous debugger events. Never infer approval from the tool result.
    await until(()=>trace.decisions.length>=1&&currentAck()>=1&&currentResponses()>=1,"CDP actual one-time approval, WS ACK and response",2800);
  }finally{
    phase("approvalTransport",{...trace.wire(),outbound:trace.decisions.length,
      matchingAck:currentAck(),matchingResponse:currentResponses(),
      exactlyOnceNoRemember:trace.decisions.length===1&&trace.decisions[0].id===approval&&
        trace.decisions[0].approved===true&&trace.decisions[0].remember===false&&trace.decisions[0].scope==="session"});
  }
  ui.approvals=trace.decisions.slice();
  assert.deepEqual(ui.approvals,[{id:approval,approved:true,remember:false,scope:"session"}]);
  assert.equal(currentAck(),1);assert.equal(currentResponses(),1);
  const wrote=await until(()=>trace.frames.find(e=>e.event==="file.change"&&e.payload?.session_id===id&&
    e.payload.turn_id===tid&&e.payload.path===spec.outputPath&&e.payload.change_recorded===true),"scoped real file-change event");
  const targetHash=sha(spec.outputContents);
  assert.deepEqual(disk.snapshot(),{...disk.before,[spec.outputPath]:targetHash});
  assert.equal((await api("GET","turns/sessions/"+id))[0]?.status,"running");
  const area=".native-chat .ntr-turn[data-turn-id='"+tid+"']";
  ui.change.hiddenWhileRecorded=await evalUi("!document.querySelector("+escaped(area+" .tcc-card")+")&&!!document.querySelector("+escaped(live)+")");
  assert.equal(ui.change.hiddenWhileRecorded,true);
  assert.deepEqual(await api("GET","exec-policy"),[],"allow-once must not create a standing rule");
  phase("physicalOnlyAdded",{path:spec.outputPath,sha256:targetHash,stillRunning:true,seq:wrote.seq,noStandingRule:true});
  release("recorded-before-terminal-card-hidden");

  for(const label of ["real-first-text","real-interleaved-thought","real-final-text-after-thought"]){
    await wait(label);
    const marker=orderMarkers[["real-first-text","real-interleaved-thought","real-final-text-after-thought"].indexOf(label)];
    const event=label==="real-interleaved-thought"?"thinking.delta":"token.delta";
    await until(()=>trace.frames.some(e=>e.event===event&&e.payload?.session_id===id&&e.payload.delta===marker),label+" raw");
    // Record actual DOM order without rewriting a candidate which has not completed #17.
    await delay(160);
    const before=await observedOrder(evalUi,live);
    if(label==="real-final-text-after-thought"){
      let rendered=before,expanded=false,between=false;
      if(before.length===2&&before[0]===orderMarkers[0]&&before[1]===orderMarkers[2]){
        const fold="("+((selector,a,c)=>{
          const tails=document.querySelectorAll(selector);
          if(tails.length!==1)return null;
          const root=tails[0],shown=e=>e.getClientRects().length&&!e.closest("[hidden],[inert]");
          const texts=[...root.querySelectorAll(".turn-agent-text")].filter(shown);
          const first=texts.filter(n=>n.textContent.trim()===a),last=texts.filter(n=>n.textContent.trim()===c);
          if(first.length!==1||last.length!==1)return null;
          const folds=[...root.querySelectorAll(".ntr-thought > button.thinking-row[aria-expanded=false]:not(:disabled)")].filter(b=>
            shown(b)&&Boolean(first[0].compareDocumentPosition(b)&Node.DOCUMENT_POSITION_FOLLOWING)&&
            Boolean(b.compareDocumentPosition(last[0])&Node.DOCUMENT_POSITION_FOLLOWING));
          return folds.length===1?folds[0]:null;
        }).toString()+")("+[live,orderMarkers[0],orderMarkers[2]].map(escaped).join(",")+")";
        try{
          between=!!await evalUi("!!"+fold);
          if(between){
            await click(fold);
            expanded=true;
            rendered=await until(async()=>{
              const o=await observedOrder(evalUi,live);
              return o.length===3&&o.every((v,i)=>v===orderMarkers[i])?o:null;
            },"same folded live marker between its two text boundaries",2100);
          }
        }catch{rendered=await observedOrder(evalUi,live);}
      }
      ui.interleavedOrder=rendered;
      phase(label,{before,between,expanded,rendered});
    }else phase(label,before);
    release(label);
  }
  await until(()=>trace.frames.some(e=>e.event==="turn.completed"&&e.payload?.session_id===id&&e.payload.turn_id===tid),"raw terminal frame");
  assert.equal(trace.failed(),false);
  assert.deepEqual(disk.snapshot(),{...disk.before,[spec.outputPath]:targetHash});
  const initialFrames=trace.frames.slice(),blockers=[];
  async function section(key,run){
    try{const value=await run();phase(key+"Status",{passed:true});return value;}
    catch(error){
      const message=String(error?.message??error).split(/\r?\n/,1)[0].slice(0,160);
      phase(key+"Status",{passed:false,reason:message});
      blockers.push(key);return null;
    }
  }
  const terminal=await api("GET","turns/sessions/"+id,undefined,200,AbortSignal.timeout(2500));
  assert(terminal.length===1&&terminal[0].id===tid&&terminal[0].session_id===id&&terminal[0].status==="completed",
    "the same sole turn must be durably completed");
  phase("terminalOwner",{session:id,project:pid,turn:tid,status:"completed"});

  const manifest=await section("terminalManifest",async()=>{
    const exact=spec.manifestPath({sid:id,pid,tid});
    const req=await until(()=>trace.renderGet.find(r=>r.path===exact&&r.status===200&&r.done),"same renderer manifest status");
    ui.change.rendererPath=req.path;ui.change.rendererStatus=req.status;
    phase("terminalManifest",{rendererPath:req.path,rendererStatus:req.status});
    const changeBtn="document.querySelector("+escaped(area+" .tcc-head")+")";
    await check("stream-terminal-change-collapsed","!!"+changeBtn+"&&"+changeBtn+".getAttribute('aria-expanded')==='false'");
    ui.change.defaultCollapsed=true;
    await click(changeBtn);
    const files=area+" .tcc-list .tcc-row";
    await check("stream-terminal-one-file","document.querySelectorAll("+escaped(files)+").length===1");
    ui.change.expandedFiles=await evalUi("Array.from(document.querySelectorAll("+escaped(files)+")).map(e=>({path:e.querySelector('.tcc-path').textContent,label:e.querySelector('.tcc-tag').textContent}))");
    assert.deepEqual(ui.change.expandedFiles,[{path:spec.outputPath,label:"新增"}],"exactly the real synthetic added file");
    const got=await api("GET",exact.slice(5),undefined,200,AbortSignal.timeout(2500));
    assert.deepEqual(got,{kind:"saved-turn-changes-v1",turn_id:tid,session_id:id,project_id:pid,complete:true,
      unrecorded:false,record_count:1,files:[{path:spec.outputPath,action:"added"}]},"complete known terminal manifest");
    phase("terminalManifest",{rendererPath:req.path,rendererStatus:req.status,collapsedInitially:true,files:ui.change.expandedFiles});
    return got;
  });
  const archive=await section("archivePages",async()=>{
    const pages=await collectHistory(api,id,tid);
    const rows=pages.flatMap(p=>p.response.items);
    assert.equal(new Set(rows.map(r=>r.id)).size,rows.length,"archive cannot duplicate IDs between exclusive pages");
    phase("archivePages",{pages:pages.map(p=>({before:p.before,items:p.response.items.length,hasBefore:p.response.has_before})),
      revision:pages[0].response.revision,scopedTurnRows:rows.filter(r=>r.turn_id===tid).length});
    return pages;
  });
  const stored=archive?.flatMap(p=>p.response.items).filter(m=>m.turn_id===tid);
  if(stored)await section("archivedToolPaging",async()=>{
    const targetFixture=spec.read.at(-1);
    const scoped=stored.filter(m=>m.sender_type==="agent"&&(m.msg_type==="tool_call"||m.msg_type==="tool_result"));
    const targetCall=scoped.filter(m=>m.msg_type==="tool_call"&&m.content?.tool===targetFixture.tool&&
      m.content?.args?.path===targetFixture.args.path&&typeof m.content?.call_key==="string"&&m.content.call_key.length>0);
    phase("archivedToolPagination",{scopedCalls:scoped.filter(m=>m.msg_type==="tool_call").length,
      scopedResults:scoped.filter(m=>m.msg_type==="tool_result").length,exact25thCalls:targetCall.length});
    assert.equal(targetCall.length,1,"unique exact 25th archived call");
    const target=scoped.filter(m=>m.msg_type==="tool_result"&&m.content?.call_key===targetCall[0].content.call_key&&
      m.sender_id===targetCall[0].sender_id&&m.id>targetCall[0].id&&m.content?.tool===targetFixture.tool&&m.content?.ok===true);
    assert.equal(target.length,1,"unique matching successful 25th archived result");
    const resultId=target[0].id;
    phase("archivedToolPagination",{...toolPhase.archivedToolPagination,exact25thResults:target.length,resultId});
    const work=area+" .turn-worktime[role=button][aria-expanded=false]";
    if(await evalUi("!!document.querySelector("+escaped(work)+")"))await archiveClick("document.querySelector("+escaped(work)+")",tid,"work-toggle");
    const cluster=area+" .tc-tool-cluster";
    async function revealCluster(){
      const available="Array.from(document.querySelectorAll("+escaped(cluster+" > [data-process-renderer=vue][aria-expanded=false]")+
        ")).find(b=>b.getClientRects().length&&!b.closest('[inert],[hidden]')&&b.textContent.includes('25 次'))";
      for(let n=0;n<4;n++){
        if(await evalUi("!!"+available)){await archiveClick(available,tid,"read-cluster-toggle");return;}
        const parent="Array.from(document.querySelectorAll("+escaped(area+" .ntr-tools > [data-process-renderer=vue][aria-expanded=false]")+
          ")).find(b=>b.getClientRects().length&&!b.closest('[inert],[hidden]')&&b.textContent.includes('25'))";
        if(await evalUi("!!"+parent))await archiveClick(parent,tid,"read-process-toggle");
        await delay(140);
      }
      throw Error("actual 25-read cluster was not found in this turn");
    }
    await revealCluster();
    const nav=cluster+" nav[aria-label='工具调用分页']";
    const btn="document.querySelector("+escaped(nav+" button:last-child:not(:disabled)")+")";
    await check("stream-tool-cluster-first-page","!!"+btn+"&&"+btn+".parentElement.innerText.includes('1 / 2')");
    const leaves=async()=>evalUi("Array.from(document.querySelectorAll("+escaped(cluster+" .tc-tool-cluster-detail:not([inert]) > .ntr-step")+")"+
      ").filter(e=>e.getClientRects().length).length");
    const first=await leaves();
    assert.equal(first,24);
    await archiveClick(btn,tid,"read-cluster-next");
    await check("stream-tool-cluster-second-page","document.querySelector("+escaped(nav)+")?.innerText.includes('2 / 2')");
    const second=await leaves();
    assert.equal(second,1);
    ui.cluster.pageLeafCounts=[first,second];
    const outputToggle="document.querySelector("+escaped(cluster+" .tc-tool-cluster-detail:not([inert]) > .ntr-step [data-renderer=vue-action][aria-expanded=false]")+")";
    await archiveClick(outputToggle,tid,"read-result-toggle");
    const out=cluster+" .tc-tool-cluster-detail:not([inert]) pre[data-message-id='"+resultId+"']";
    await check("stream-output-owned-result-page-one","!!document.querySelector("+escaped(out)+")");
    const info=await evalUi("(()=>{const e=document.querySelector("+escaped(out)+");return {length:e.textContent.length,id:Number(e.dataset.messageId)};})()");
    ui.cluster.lastRenderedResultId=info.id;
    ui.output.firstChars=info.length;
    const outputNav=cluster+" .tc-tool-cluster-detail:not([inert]) .ntr-step-body:not([inert]) nav[aria-label='原始输出分页']";
    const next="Array.from(document.querySelectorAll("+escaped(outputNav+" button:not(:disabled)")+
      ")).find(b=>b.textContent.trim()==='下一页')";
    await check("stream-raw-output-next","!!"+next+"&&"+next+".parentElement.innerText.includes('1 / ')");
    await archiveClick(next,tid,"read-result-next");
    await check("stream-raw-output-same-result-page-two","document.querySelector("+escaped(outputNav)+")?.innerText.includes('2 / ')&&!!document.querySelector("+escaped(out)+")");
    const secondInfo=await evalUi("(()=>{const e=document.querySelector("+escaped(out)+");return {length:e.textContent.length,id:Number(e.dataset.messageId)};})()");
    ui.output.messageId=secondInfo.id;ui.output.secondChars=secondInfo.length;
    phase("visibleToolPages",{counts:ui.cluster.pageLeafCounts,resultId,outputPages:[info.length,secondInfo.length]});
  });

  const isDurable=result.source===durablePair.source&&result.revision===durablePair.revision;
  if(isDurable){
    const raw=stored&&await section("durableCanonicalRC4",async()=>{
      const checked=durableOrder(stored,terminal[0]);
      phase("durableCanonicalRC4",checked);
      return checked;
    });
    let didReload=false,preReloadWs;
    if(raw)await section("durableRendererReloadRC4",async()=>{
      assert(typeof reload==="function","expected in-place hidden renderer reload");
      assert.equal(result.calls,4,"completed model tape before renderer reload");
      const turnsSent=()=>result.responses.filter(r=>r[0]==="POST"&&r[1]==="/api/turns"&&r[2]===200).length;
      assert.equal(turnsSent(),1,"exactly one successful turn POST before reload");
      preReloadWs=trace.wire().accepted;
      const document=await reload();
      assert(document?.renewedDocument===true);
      didReload=true;
      phase("reloadNewDocumentRC4",document);
      await check("stream-reload-home-or-exact-session","!!document.querySelector('[data-native-shell=vue][data-route=home] .native-composer textarea')||!!document.querySelector("+escaped(root+".is-current")+")");
      if(!await evalUi("!!document.querySelector("+escaped(root+".is-current")+")")){
        await check("stream-reload-owned-fixture-listed","!!document.querySelector("+escaped(root+" .desk-open")+")");
        await click("document.querySelector("+escaped(root+" .desk-open")+")");
      }
      await check("stream-reload-exact-turn","!!document.querySelector("+escaped(root+".is-current")+")&&!!document.querySelector("+escaped(area)+
        ")&&!!document.querySelector('.native-chat .ntr-flow[aria-busy=false]')&&!document.querySelector("+escaped(live)+")");
      const get=await until(()=>reloadNetwork().find(x=>x.kind==="history"&&x.status===200&&
        x.path==="/api/turns/sessions/"+id+"/messages/page"),"new native renderer history HTTP 200 for same fixture session");
      phase("durableRendererReloadRC4",{freshHistory:get});
      const work=area+" .turn-worktime[role=button][aria-expanded=false]";
      if(await evalUi("!!document.querySelector("+escaped(work)+")"))await archiveClick("document.querySelector("+escaped(work)+")",tid,"reload-work-toggle");
      const thought=area+" .ntr-thought[data-message-id='"+raw.thinkingId+"']";
      const toggle="document.querySelector("+escaped(thought+"> .thinking-row[aria-expanded=false]")+")";
      await check("stream-reload-same-archived-thought-control","!!"+toggle);
      await archiveClick(toggle,tid,"reload-thought-toggle");
      await check("stream-reload-same-thought-expanded","!!document.querySelector("+escaped(thought+" .thinking-row[aria-expanded=true]")+")&&"+
        "document.querySelector("+escaped(thought+" .thinking-pre")+")?.textContent==="+escaped(spec.PHASE.THINK_B));
      const rendered=await observedOrder(evalUi,area);
      const anchors=await evalUi("("+((area,thoughtId,textId,textA,thinkB)=>{
        const root=document.querySelector(area);
        if(!root)return null;
        const collect=id=>[...root.querySelectorAll("[data-message-id='"+id+"']")];
        const shown=e=>e.getClientRects().length>0&&!e.closest("[inert],[hidden]");
        const thought=collect(thoughtId),text=collect(textId);
        return {thought:thought.length,text:text.length,ownsThought:thought.length===1&&shown(thought[0])&&thought[0].querySelector(".thinking-pre")?.textContent===thinkB,
          ownsText:text.length===1&&shown(text[0])&&text[0].querySelector(".ntr-markup")?.textContent===textA};
      }).toString()+")("+[area,raw.thinkingId,raw.textId,spec.PHASE.TEXT_A,spec.PHASE.THINK_B].map(escaped).join(",")+")");
      phase("durableRendererReloadRC4",{freshHistory:get,rendered,anchors,providerCalls:result.calls,successfulTurnPosts:turnsSent()});
      assert.deepEqual(rendered,orderMarkers,"visible post-reload marker order");
      assert.deepEqual(anchors,{thought:1,text:1,ownsThought:true,ownsText:true},"one original visible anchor for each canonical record");
      const after=await api("GET","turns/sessions/"+id,undefined,200,AbortSignal.timeout(2500));
      assert(after.length===1&&after[0].id===tid&&after[0].status==="completed"&&result.calls===4&&turnsSent()===1,
        "renderer reload must not resend or create a new turn");
      assert.deepEqual(await api("GET","exec-policy"),[],"no stored approval after renderer reload");
      assert.deepEqual(disk.snapshot(),{...disk.before,[spec.outputPath]:targetHash});
    });
    if(didReload)await section("sessionWebSocketReconnectRC4",async()=>{
      try{
        await until(()=>trace.ready()&&trace.wire().accepted===preReloadWs+1&&reloadNetwork().some(x=>x.kind==="session-websocket"&&
          x.path==="/ws/sessions/"+id&&x.status===101),"same new native session socket and independent CDP 101",2600);
      }finally{
        phase("sessionWebSocketReconnectRC4",{cdpReady:trace.ready(),cdpNewHandshakes:trace.wire().accepted-preReloadWs,
          nativeHandshakes:reloadNetwork().filter(x=>x.kind==="session-websocket"&&x.path==="/ws/sessions/"+id&&x.status===101).length});
      }
    });
  }else phase("durableRC4",{eligible:false,reason:"exact RC4 Vue/Rust build pair not supplied"});
  if(blockers.length)throw Error("failed independent stream checks: "+blockers.join(", "));
  result.stream.evidence=spec.prove({sid:id,pid,tid,frames:initialFrames,history:archive,manifest,ui,provider});
}

module.exports={prepare,record,verify};
