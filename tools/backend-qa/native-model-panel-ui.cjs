"use strict";
// Explicit models-only isolated driver. Uses the registered hidden Vue window and real Rust metadata.
// It never sends a test model prompt or injects a successful write/receipt.
const assert=require("node:assert/strict");
const {setTimeout:delay}=require("node:timers/promises");

const OWNER="合成停用目录", BASELINE="qa-native-model-baseline", NAME="qa-native-model-readback";
const CONTEXT=32000, efforts=["low","medium","high"], visibleDialog=".wb-model-dialog";
const bounded=()=>AbortSignal.timeout(2700);
const positive=n=>Number.isSafeInteger(n)&&n>0;
const q=JSON.stringify;
const expected={name:NAME,context_window:CONTEXT,is_active:false,is_multimodal:false,api_format:"openai"};
const expectedConsole=/^Failed to load resource: the server responded with a status of 503(?: \(Service Unavailable\))?$/;
function exactModel(row,owner){
  return positive(row?.id)&&row.provider_id===owner&&row.has_api_key===false&&Object.entries(expected).every(([k,v])=>row[k]===v)&&
    JSON.stringify(row.reasoning_efforts)===JSON.stringify(efforts);
}
async function eventually(fn,label,ms=4300){
  const end=Date.now()+ms;
  do{
    const value=await fn();if(value)return value;
    await delay(50);
  }while(Date.now()<end);
  throw Error("model fixture did not observe "+label);
}
async function seed(api,base){
  assert(/^http:\/\/127\.0\.0\.1:\d{1,5}\/v1$/.test(base));
  const owner=await api("POST","providers",{name:OWNER,base_url:base,api_format:"openai",is_active:false},undefined,bounded());
  assert(positive(owner.id)&&owner.name===OWNER&&owner.base_url===base&&owner.is_active===false&&
    owner.api_format==="openai"&&owner.has_api_key===false&&owner.auth_status==null&&owner.proxy_url==null,"only inactive uncredentialed local owner");
  const before=await api("POST","models",{name:BASELINE,provider_id:owner.id,provider:"openai",api_format:"openai",
    context_window:16000,is_active:false,is_multimodal:false},undefined,bounded());
  const path="providers/"+owner.id+"/models";
  const rows=await api("GET",path,undefined,200,bounded());
  assert(positive(before.id)&&rows.length===1&&rows[0].id===before.id&&rows[0].provider_id===owner.id&&
    rows[0].name===BASELINE&&rows[0].is_active===false,"exact isolated baseline model");
  return {id:owner.id,base,baseline:before.id,path};
}

function recorder({win,origin,port,owner,api,result}){
  const wc=win.webContents,cd=wc.debugger,base="http://127.0.0.1:"+port;
  const catalog=base+"/api/"+owner.path,model=base+"/api/models";
  let frame,stage="baseline",fetchActive=false,selectedFault,commit,problem=null,expectedErrors=0;
  const posts=[],reads=[],open=new Map(),pending=new Set(),unknownMutations=[];
  function own(){return !win.isDestroyed()&&!win.isVisible()&&win.webContents===wc&&wc.getType()==="window"&&
    !wc.isOffscreen()&&wc.getURL()===origin+"/index.html";}
  async function command(name,args){
    assert(own()&&cd.isAttached(),"wrong model fixture document");
    return Promise.race([cd.sendCommand(name,args),delay(3400).then(()=>{throw Error("model CDP timeout "+name);})]);
  }
  async function resume(id){
    try{await command("Fetch.continueResponse",{requestId:id});}
    catch{await command("Fetch.continueRequest",{requestId:id});}
  }
  function failed(message){problem??=message;}
  async function handlePause(d){
    const id=d.requestId;
    if(!id||pending.size>=3){failed("unexpected concurrent paused catalog response");if(id)await resume(id);return;}
    pending.add(id);
    try{
      if(d.request?.url!==catalog||d.request?.method!=="GET"||d.frameId!==frame||!["XHR","Fetch"].includes(d.resourceType)){
        failed("unexpected catalog pause owner");await resume(id);return;
      }
      if(stage!=="armed"||posts.length===0||selectedFault){
        await resume(id);return;
      }
      if(d.responseStatusCode!==200||d.responseErrorReason||posts.length!==1||!posts[0].valid){
        failed("invalid actual post/catalog response before fault");await resume(id);return;
      }
      selectedFault={networkId:d.networkId,actualStatus:200,injectedStatus:null,independentOwnedRead:false};
      const saved=await eventually(()=>commit,"completed real model POST receipt",1800);
      assert(exactModel(saved,owner.id)&&saved.id!==owner.baseline,"genuine completed POST identity");
      const rows=await api("GET",owner.path,undefined,200,bounded());
      const match=rows.filter(r=>r.name===NAME);
      assert(rows.length===2&&rows.some(r=>r.id===owner.baseline)&&match.length===1&&match[0].id===saved.id&&
        exactModel(match[0],owner.id),"independent Rust GET did not confirm exact committed row");
      selectedFault.independentOwnedRead=true;
      selectedFault.ownedId=saved.id;
      const cors=d.responseHeaders?.filter(h=>["access-control-allow-origin","access-control-allow-credentials",
        "access-control-expose-headers","vary"].includes(h.name.toLowerCase()))??[];
      assert(cors.some(h=>h.name.toLowerCase()==="access-control-allow-origin"&&h.value===origin),
        "actual catalog response origin did not match fixed native origin");
      const headers=[...cors,{name:"Content-Type",value:"application/json; charset=utf-8"},{name:"Cache-Control",value:"no-store"}];
      selectedFault.injectedStatus=503;
      try{await command("Fetch.fulfillRequest",{requestId:id,responseCode:503,responsePhrase:"Service Unavailable",
        responseHeaders:headers,body:Buffer.from(JSON.stringify({detail:"合成读回暂不可用"})).toString("base64")});}
      catch(e){selectedFault.injectedStatus=null;throw e;}
      stage="faulted";
    }catch{
      failed("one-shot catalog response proof failed");
      try{await resume(id);}catch{}
    }finally{pending.delete(id);}
  }
  function listener(_e,verb,d){
    if(verb==="Fetch.requestPaused"){
      void handlePause(d).catch(()=>failed("catalog pause handler failed"));
      return;
    }
    if(verb==="Network.requestWillBeSent"){
      const {request,url}= {request:d.request,url:d.request?.url};
      if(d.frameId!==frame||typeof url!=="string"||!url.startsWith(base+"/api/")||
        !request||!["XHR","Fetch"].includes(d.type))return;
      const id=d.requestId;
      if(["POST","PATCH","PUT","DELETE"].includes(request.method)&&url!==model){
        // UI can make a read-only /batch POST for independent catalog/bootstrap metadata; never bless other writes.
        if(url!==base+"/api/batch")unknownMutations.push({method:request.method});
        return;
      }
      if(url===model&&request.method==="POST"){
        let body;
        try{body=JSON.parse(request.postData);}catch{}
        const valid=!!body&&body.provider_id===owner.id&&body.provider==="openai"&&
          Object.entries(expected).every(([key,value])=>body[key]===value)&&
          JSON.stringify(body.reasoning_efforts)===JSON.stringify(efforts)&&Object.keys(body).sort().join(",")===
          "api_format,context_window,is_active,is_multimodal,name,provider,provider_id,reasoning_efforts";
        const row={kind:"submit",id,status:null,complete:false,valid};
        posts.push(row);open.set(id,row);
      }else if(url===catalog&&request.method==="GET"){
        const row={kind:"catalog",id,status:null,complete:false,at:stage};
        reads.push(row);open.set(id,row);
      }
      if(open.size>20||posts.length>1)failed("unexpected extra model POST or catalog tape");
    }
    if(verb==="Network.responseReceived"&&open.has(d.requestId)){
      const row=open.get(d.requestId);
      row.status=d.response?.status;
      return;
    }
    if(verb==="Network.loadingFinished"&&open.has(d.requestId)){
      const row=open.get(d.requestId);row.complete=true;open.delete(d.requestId);
      if(row.kind==="submit"&&row.valid&&[200,201].includes(row.status)){
        void command("Network.getResponseBody",{requestId:row.id}).then(loaded=>{
          assert(!loaded.base64Encoded&&typeof loaded.body==="string"&&loaded.body.length<=16_000);
          const m=JSON.parse(loaded.body);
          assert(exactModel(m,owner.id));
          commit=m;
        }).catch(()=>failed("POST receipt body unavailable"));
      }
    }
  }
  return {
    own,command,reads,posts,unknownMutations,problem:()=>problem,stage:()=>stage,commit:()=>commit,
    fault:()=>selectedFault&&{actualStatus:selectedFault.actualStatus,injectedStatus:selectedFault.injectedStatus,
      independentOwnedRead:selectedFault.independentOwnedRead,ownedId:selectedFault.ownedId},
    expectConsole(detail,message,url){
      if(selectedFault?.injectedStatus===503&&!expectedErrors&&(url||detail?.sourceId)===catalog&&expectedConsole.test(message)){
        expectedErrors++;return true;
      }
      return false;
    },
    report(){result.modelPanel.network={
      posts:posts.map(r=>({status:r.status,complete:r.complete,valid:r.valid})),
      catalog:reads.map(r=>({status:r.status,complete:r.complete,at:r.at})),expectedErrors,
      unexpectedRendererMutations:unknownMutations.length,fault:this.fault(),problem,
    };},
    async attach(){
      assert(own()&&!cd.isAttached());
      cd.attach("1.3");
      const tree=await command("Page.getFrameTree");
      assert(tree.frameTree.frame.url===origin+"/index.html");
      frame=tree.frameTree.frame.id;
      assert(typeof frame==="string"&&frame.length);
      cd.on("message",listener);
      await command("Network.enable");
    },
    async arm(){
      assert(stage==="baseline"&&posts.length===0&&!fetchActive);
      await command("Fetch.enable",{patterns:[{urlPattern:catalog,requestStage:"Response"}]});
      fetchActive=true;stage="armed";
    },
    async recovery(){
      assert(stage==="faulted"&&selectedFault?.injectedStatus===503&&selectedFault.independentOwnedRead);
      await command("Fetch.disable");fetchActive=false;stage="recovering";
    },
    done(){
      cd.removeListener("message",listener);
      if(cd.isAttached())cd.detach();
    },
  };
}

function find(selector,label){
  return "("+((selector,label)=>{
    const candidates=[...document.querySelectorAll(selector)].filter(e=>e instanceof HTMLElement&&e.getClientRects().length&&
      !e.closest("[inert],[hidden],[aria-hidden=true]")&&(label===undefined||e.textContent.trim()===label));
    return candidates.length===1?candidates[0]:null;
  }).toString()+")("+q(selector)+","+String(label===undefined?"undefined":q(label))+")";
}

async function verify({win,evalUi,check,api,owner,trace,result}){
  const report=result.modelPanel;
  const page=".wb-models",row=page+" .wb-supplier-row[data-provider='"+owner.id+"'][data-selected='true']";
  const initial=page+" .wb-model-item[data-model='"+owner.baseline+"']";
  const modal=visibleDialog,modalButton=(label)=>find(modal+" button",label);
  async function press(expression,tag){
    const usable="!!"+expression+"&&!"+expression+".disabled&&"+expression+".getAttribute('aria-disabled')!=='true'";
    await check("models-"+tag,usable);
    const pick=(button,scroll)=>{
      if(!(button instanceof HTMLElement)||button.disabled||button.getAttribute("aria-disabled")==="true"||
        button.closest("[hidden],[inert],[aria-hidden=true]"))return null;
      if(scroll){button.scrollIntoView({block:scroll,inline:"nearest",behavior:"instant"});return null;}
      const r=button.getBoundingClientRect(),x0=Math.max(1,r.left),x1=Math.min(innerWidth-1,r.right),
        y0=Math.max(1,r.top),y1=Math.min(innerHeight-1,r.bottom);
      if(x1-x0<2||y1-y0<2)return null;
      for(const fy of [0.5,0.25,0.75,0.1,0.9])for(const fx of [0.5,0.25,0.75,0.1,0.9]){
        const x=x0+(x1-x0)*fx,y=y0+(y1-y0)*fy;
        if(button.contains(document.elementFromPoint(x,y)))return {x,y};
      }
      return null;
    };
    const locate=scroll=>evalUi("("+pick.toString()+")(("+expression+"),"+q(scroll)+")");
    let point=await locate(null);
    for(const scroll of ["nearest","center"]){
      if(point)break;
      await locate(scroll);await delay(85);
      point=await locate(null);
    }
    (report.controls??=[]).push({tag,hit:!!point});
    assert(point,"fixture model control not visible at hit point: "+tag);
    assert(await evalUi("(()=>{const n=("+expression+");return !!n&&n.contains(document.elementFromPoint("+point.x+","+point.y+"));})()"),
      "fixture model control pointer target changed: "+tag);
    for(const [type,buttons] of [["mousePressed",1],["mouseReleased",0]])
      await trace.command("Input.dispatchMouseEvent",{type,x:point.x,y:point.y,button:"left",buttons,clickCount:1});
  }
  async function input(selector,value){
    const locator=find(modal+" input[aria-label='"+selector+"']");
    const empty=await evalUi("(()=>{const e="+locator+";if(!e)return false;e.focus();e.select();return document.activeElement===e;})()");
    assert(empty,"missing select on real model dialog input");
    await trace.command("Input.insertText",{text:value});
    assert(await evalUi("("+locator+")?.value==="+q(value)),"trusted field value did not commit");
  }

  await press(find(".sb-user-settings:not(.sb-archived-toggle)"),"settings");
  await check("models-entered-actual-settings-route","!!document.querySelector('[data-native-shell=vue][data-route=settings]')&&"+
    "!!document.querySelector('.wb-settings[data-plugin=settings-navigation] .sb-list')&&!!document.querySelector('.settings-tex-host[data-active-setting]')");
  await press(find(".wb-settings[data-plugin=settings-navigation] button[data-page='models']"),"catalog-navigation");
  await check("models-entered-actual-catalog-page","!!document.querySelector(\".wb-settings button[data-page='models'][aria-current='page']\")&&"+
    "!!document.querySelector(\".settings-tex-host[data-active-setting='models'] .wb-models\")");
  const supplier=find(page+" .wb-supplier-row[data-provider='"+owner.id+"'] .wb-supplier-btn");
  await check("models-real-fixture-supplier","!!"+supplier);
  if(!await evalUi("!!document.querySelector("+q(row)+")"))await press(supplier,"exact-supplier");
  await check("models-real-inactive-catalog","!!document.querySelector("+q(row)+")&&!!document.querySelector("+q(initial)+")&&"+
    "document.querySelector('.wb-model-tools [role=switch]')?.getAttribute('aria-checked')==='false'");
  report.stage="adding-one-inactive-model";
  await press(find(page+" .wb-model-list-tools button","添加模型"),"add");
  await input("模型名称 / ID",NAME);await input("上下文窗口",String(CONTEXT));
  const active=find(modal+" [role=switch][aria-label='启用状态']");
  assert(await evalUi("("+active+")?.getAttribute('aria-checked')==='true'"));
  await press(active,"disable-new-model");
  await check("models-new-model-remains-disabled","("+active+")?.getAttribute('aria-checked')==='false'");
  await trace.arm();
  await press(modalButton("创建"),"one-post");
  await check("models-unknown-keep-readback-only","!!document.querySelector("+q(modal+" [role=alert]")+")&&"+
    "document.querySelector("+q(modal+" .wb-model-form [role=status]")+")?.textContent.includes('不会再次提交')&&"+
    "!"+modalButton("创建")+"&&!!"+modalButton("核对结果"));
  assert.equal(trace.problem(),null);
  assert.equal(trace.posts.length,1);
  const actual=trace.commit();
  assert(exactModel(actual,owner.id)&&trace.fault()?.ownedId===actual.id&&trace.fault()?.injectedStatus===503);

  await press(modalButton("取消"),"close-unknown-dialog");
  await check("models-unknown-not-a-second-add","!!"+find(page+" .wb-model-list-tools button","核对新增结果")+"&&!"+
    find(page+" .wb-model-list-tools button","添加模型"));
  await press(find(page+" .wb-model-list-tools button","核对新增结果"),"reopen-readback-only");
  await check("models-reopened-no-create-fields","!!"+modalButton("核对结果")+"&&!"+modalButton("创建")+"&&"+
    "!document.querySelector("+q(modal+" input[aria-label='模型名称 / ID']")+")");
  await trace.recovery();
  await press(modalButton("核对结果"),"recover-via-read-only");
  const reloaded=await eventually(()=>trace.reads.find(r=>r.at==="recovering"&&r.status===200&&r.complete),"real catalog 200 after read-only action");
  const picked=page+" .wb-model-item[data-model='"+actual.id+"']";
  await check("models-exact-rust-row-visible","!"+find(modal)+"&&document.querySelector("+q(picked+" .wb-model-name strong")+")?.textContent==="+q(NAME));
  const confirmed=await api("GET",owner.path,undefined,200,bounded()),matched=confirmed.filter(m=>m.name===NAME);
  assert(confirmed.length===2&&matched.length===1&&matched[0].id===actual.id&&exactModel(matched[0],owner.id));
  assert.equal(trace.posts.length,1);
  assert.equal(trace.unknownMutations.length,0);
  const providerBeforeReport=(await api("GET","providers",undefined,200,bounded())).filter(p=>p.id===owner.id);
  assert(providerBeforeReport.length===1&&providerBeforeReport[0].is_active===false&&providerBeforeReport[0].has_api_key===false&&
    providerBeforeReport[0].auth_status==null&&providerBeforeReport[0].base_url===owner.base,"local owner still inactive and uncredentialed");
  report.receipt={ownerId:owner.id,modelId:actual.id,realPost:trace.posts[0].status,actualCatalogRead:reloaded.status,
    simulatedReadFailureOnly:true,disabled:true,uniqueCommittedRow:true,readbackNoDuplicate:true};

  function box(root,n,right=false){
    const script=(root,n,right)=>{
      const e=document.querySelector(root);if(!e)return null;
      const r=e.getBoundingClientRect(),style=getComputedStyle(e);
      const row=parseFloat(style.rowGap),col=parseFloat(style.columnGap);
      const boxes=[...e.children].map(n=>n.getBoundingClientRect()).filter(a=>a.width>0&&a.height>0);
      const inside=boxes.every(a=>a.left>=-1&&a.right<=innerWidth+1);
      const separated=boxes.every((a,i)=>boxes.slice(i+1).every(b=>
        Math.min(a.right,b.right)-Math.max(a.left,b.left)<=1-col||
        Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)<=1-row));
      const aligned=!right||style.justifyContent==="flex-end"&&Math.abs(r.right-Math.max(...boxes.map(b=>b.right)))<=2;
      return {pass:boxes.length===n&&inside&&separated&&aligned&&row>=3&&col>=3,row,col,count:boxes.length,
        viewport:innerWidth,theme:document.documentElement.dataset.theme??null,aligned};
    };
    return evalUi("("+script.toString()+")("+[root,n,right].map(q).join(",")+")");
  }
  report.stage="source-ui-geometry";
  report.geometry={};
  for(const [name,w] of [["wide",1360],["narrow",640]]){
    assert(trace.own(),"only resize exact hidden fixture window");
    win.setContentSize(w,822);
    await check("models-"+name+"-real-viewport",name==="wide"?"innerWidth>=1200":"innerWidth>=600&&innerWidth<=700");
    const supplier=await box(page+" .wb-model-tools",3),list=await box(page+" .wb-model-list-tools",3);
    await press(find(initial+" button[aria-label='编辑模型 "+BASELINE+"']"),name+"-edit");
    await check("models-"+name+"-real-editor","!!"+modalButton("保存")+"&&!!"+modalButton("取消"));
    const footer=await box(modal+" .wb-model-dialog-actions",2,true);
    report.geometry[name]={supplier,list,footer};
    await press(modalButton("取消"),name+"-close-edit-without-save");
    await check("models-"+name+"-editor-closed","!"+find(modal));
  }
  assert(Object.values(report.geometry).every(r=>r.supplier?.pass&&r.list?.pass&&r.footer?.pass),"observable toolbar or footer geometry not met");
  assert.equal(trace.posts.length,1);
  assert.equal(trace.unknownMutations.length,0);
  report.stage="verified";
}

module.exports={seed,recorder,verify};
