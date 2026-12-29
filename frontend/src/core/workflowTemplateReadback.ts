/** A desktop-only readback ledger. No automatic retry, persistence, or fabricated source metadata. */
export type HistoryTemplateScope={projectId:number;sessionId:number;runId:number};
export type HistoryTemplateProof=
  |{kind:"pending";name:string;canVerify:boolean;busy:boolean}
  |{kind:"verified";name:string}
  |{kind:"not-submitted";message:string};
type Row=Record<string,unknown>;
type Case={name:string;planDigest:string;bodyDigest:string;key?:string;canVerify:boolean;kind:"pending"|"verified";busy:boolean};
type ReadOps={source():Promise<unknown>;catalog():Promise<unknown>;current():boolean;ownsSource(run:Row):boolean};
type WriteResult={sent:false}|{sent:true;template:unknown};
type Prepared={snapshot:unknown;write():Promise<WriteResult>};
type Ops=ReadOps&{write?():Promise<WriteResult>;prepare?():Promise<Prepared|null>};
const record=(v:unknown):v is Row=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const validId=(n:number)=>Number.isSafeInteger(n)&&n>0;
const keyOf=(v:unknown):v is string=>typeof v==="string"&&v.length<=128&&v.length>0&&v===v.trim()&&!/[\x00-\x1f\x7f]/.test(v);
export function historyTemplateKey(scope:HistoryTemplateScope){
  return [scope.projectId,scope.sessionId,scope.runId].every(validId)?
    JSON.stringify([scope.projectId,scope.sessionId,scope.runId]):null;
}

export type HistoryTemplateMode="ordinary"|"guarded"|"unavailable";
export type HistoryTemplateSourceGuard=Readonly<{
  version:1;program_id:number;session_id:number;project_id:number;token:string;
}>;
export function historyTemplateMode(profile:unknown,nativeHost:boolean):HistoryTemplateMode{
  if(!nativeHost&&profile===undefined)return "ordinary";
  return nativeHost&&record(profile)&&profile.isolated===true&&profile.checkModels===true?"guarded":"unavailable";
}
function sourceGuardValue(value:unknown,scope:HistoryTemplateScope):HistoryTemplateSourceGuard|null{
  if(!historyTemplateKey(scope)||!record(value)||Object.keys(value).length!==5||value.version!==1||
    value.program_id!==scope.runId||value.session_id!==scope.sessionId||value.project_id!==scope.projectId||
    typeof value.token!=="string"||!(/^[0-9a-f]{64}$/.test(value.token))||value.token==="0".repeat(64))return null;
  return Object.freeze({version:1,program_id:scope.runId,session_id:scope.sessionId,project_id:scope.projectId,token:value.token});
}
export function guardedTemplateCandidate(value:unknown,scope:HistoryTemplateScope){
  if(!record(value)||!record(value.run)||value.run.kind!=="program"||
    value.run.id!==scope.runId||value.run.session_id!==scope.sessionId)return null;
  const {template_source_guard:raw,saved_source_guard:_ignored,...snapshot}=value;
  const guard=sourceGuardValue(raw,scope);
  return guard?{snapshot,guard}:null;
}
export function guardedTemplateReceipt(value:unknown,source:HistoryTemplateSourceGuard){
  if(!record(value))return null;
  const {saved_source_guard:raw,template_source_guard:_ignored,...template}=value;
  const echoed=sourceGuardValue(raw,{runId:source.program_id,sessionId:source.session_id,projectId:source.project_id});
  return echoed?.token===source.token?template:null;
}

function canonical(value:unknown){
  function ordered(v:unknown,depth:number):unknown{
    if(depth>48)throw Error("invalid plan depth");
    if(Array.isArray(v))return v.map(x=>ordered(x,depth+1));
    if(record(v))return Object.fromEntries(Object.keys(v).sort().map(k=>[k,ordered(v[k],depth+1)]));
    if(v===null||typeof v==="string"||typeof v==="boolean"||typeof v==="number"&&Number.isFinite(v))return v;
    throw Error("invalid plan value");
  }
  try{
    const valueString=JSON.stringify(ordered(value,0));
    return valueString.length<=1_048_576&&new TextEncoder().encode(valueString).byteLength<=1_048_576?valueString:null;
  }catch{return null;}
}
/** Full raw displayed graph, before template normalization. Never persisted in the ledger. */
export function displayedWorkflowGraph(value:unknown){return record(value)?canonical(value):null;}
function sourcePlan(v:unknown,scope:HistoryTemplateScope,owns:(r:Row)=>boolean){
  if(!record(v)||!record(v.run)||v.run.id!==scope.runId||v.run.session_id!==scope.sessionId||
      v.run.kind!=="program"||!owns(v.run)||!record(v.run.graph))return null;
  const graph=v.run.graph;
  if(!Array.isArray(graph.flows)||!graph.flows.length||graph.flows.some(flow=>!record(flow)))return null;
  const last=graph.flows.at(-1);
  const nodes=last.title==="集成验收"&&Array.isArray(last.nodes)?last.nodes:null;
  const rev=nodes?.length===1&&record(nodes[0])&&nodes[0].key==="verify"&&nodes[0].kind==="review"?nodes[0]:null;
  if(rev){
    if([rev.acceptance,rev.commands].some(v=>v!=null&&!Array.isArray(v)))return null;
    return canonical({...graph,flows:graph.flows.slice(0,-1),
      after:{acceptance:rev.acceptance??[],commands:rev.commands??[]}});
  }
  return canonical({...graph,after:graph.after??null});
}
function catalog(value:unknown):Row[]|null{
  return Array.isArray(value)&&value.every(row=>record(row)&&keyOf(row.key))?value:null;
}
async function digest(text:string){
  const crypto=globalThis.crypto;
  if(!crypto?.subtle)throw Error("无法摘要待核对数据");
  const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,"0")).join("");
}
const body=(name:string,note:string,plan:string)=>JSON.stringify([name,note,plan]);
async function agrees(value:unknown,r:Case){
  const row=record(value)?value:null;
  if(!row||row.source!=="user"||row.name!==r.name||row.enabled!==true||!record(row.plan))return false;
  const note=row.description??"",plan=canonical(row.plan);
  return typeof note==="string"&&plan!==null&&await digest(body(r.name,note,plan))===r.bodyDigest;
}
const unsubmitted=(message:string):HistoryTemplateProof=>({kind:"not-submitted",message});
const publicCase=(r:Case,settling=false):HistoryTemplateProof=>r.kind==="verified"?{kind:"verified",name:r.name}:
  {kind:"pending",name:r.name,canVerify:r.canVerify&&!!r.key&&(!r.busy||settling),busy:r.busy&&!settling};

export function historyTemplateWrites(limit=128){
  const cases=new Map<string,Case>(),readers=new Map<string,Set<()=>void>>();
  function changed(key:string){
    for(const read of [...(readers.get(key)??[])])try{read();}catch{/* one panel cannot block the receipt */}
  }
  function subscribe(scope:HistoryTemplateScope,read:()=>void){
    const key=historyTemplateKey(scope);
    if(!key)return ()=>{};
    const set=readers.get(key)??new Set<()=>void>();
    readers.set(key,set);set.add(read);
    return ()=>{set.delete(read);if(!set.size&&readers.get(key)===set)readers.delete(key);};
  }
  function status(scope:HistoryTemplateScope){
    const key=historyTemplateKey(scope),found=key?cases.get(key):undefined;
    return found?publicCase(found):null;
  }
  function room(){
    if(cases.size<limit)return true;
    // Verified receipts may be forgotten. Never silently discard uncertainty to make a
    // second POST possible. Scope is tied to this workbench, not stored across restarts.
    for(const [k,r] of cases)if(!r.busy&&r.kind==="verified"){cases.delete(k);changed(k);return true;}
    return false;
  }
  async function verify(key:string,scope:HistoryTemplateScope,r:Case,ops:ReadOps){
    if(!r.key||!r.canVerify||!ops.current()||cases.get(key)!==r)return;
    const [fresh,rows]=await Promise.all([ops.source(),ops.catalog()]);
    if(!ops.current()||cases.get(key)!==r)return;
    const plan=sourcePlan(fresh,scope,ops.ownsSource);
    const hits=catalog(rows)?.filter(item=>item.key===r.key);
    if(plan===null||hits?.length!==1||await digest(plan)!==r.planDigest||!await agrees(hits[0],r))return;
    if(ops.current()&&cases.get(key)===r)r.kind="verified";
  }
  async function save(scope:HistoryTemplateScope,name:string,note:string,ops:Ops):Promise<HistoryTemplateProof>{
    const key=historyTemplateKey(scope);
    if(!key||!ops.current())return unsubmitted("当前项目或源工作流尚未核实。未提交。");
    if(!name.trim()||Array.from(name).length>80||Array.from(note).length>300)return unsubmitted("模板名称或说明不符。未提交。");
    const prior=cases.get(key);
    if(prior&&(prior.busy||prior.kind==="pending"))return publicCase(prior);
    if(!prior&&!room())return unsubmitted("有过多待核对的模板。本次未提交，请先核对目录。");
    const r:Case={name,planDigest:"",bodyDigest:"",kind:"pending",busy:true,canVerify:false};
    cases.set(key,r);
    changed(key);
    let dispatched=false;
    try{
      let fresh:unknown,before:unknown,write=ops.write;
      // In an isolated profile, obtain the one-use source ticket only after
      // the pre-save catalog read. No unguarded fallback may be dispatched.
      if(ops.prepare){
        before=await ops.catalog();
        if(!ops.current()||cases.get(key)!==r||!catalog(before))return unsubmitted("无法核实现有模板。未提交。");
        const prepared=await ops.prepare();
        if(!prepared)return unsubmitted("当前隔离资料库没有提供有效的源核验票。未提交。");
        fresh=prepared.snapshot;write=prepared.write;
      }else [fresh,before]=await Promise.all([ops.source(),ops.catalog()]);
      const keys=catalog(before);
      if(!write||!ops.current()||cases.get(key)!==r||!keys)return unsubmitted("无法核实源工作流或现有模板。未提交。");
      const plan=sourcePlan(fresh,scope,ops.ownsSource);
      if(!plan)return unsubmitted("源工作流计划无法核实。未提交。");
      [r.planDigest,r.bodyDigest]=await Promise.all([digest(plan),digest(body(name,note,plan))]);
      if(!ops.current()||cases.get(key)!==r)return unsubmitted("源工作流已切换。未提交。");
      dispatched=true;
      const receipt=await write();
      write=undefined; // Drop the guarded closure before any independent catalog read.
      if(receipt.sent===false){
        dispatched=false;
        return unsubmitted("原工作流或页面已切换。未提交。");
      }
      const out=receipt.template;
      if(record(out)&&keyOf(out.key)&&!keys.some(old=>old.key===out.key)&&await agrees(out,r)){
        r.key=out.key;r.canVerify=true;
        await verify(key,scope,r,ops);
      }
      return publicCase(r,true);
    }catch{
      return dispatched?publicCase(r,true):unsubmitted("源工作流或模板目录暂时无法读取。未提交。");
    }finally{
      r.busy=false;
      if(!dispatched&&cases.get(key)===r){if(prior)cases.set(key,prior);else cases.delete(key);}
      changed(key);
    }
  }
  async function recheck(scope:HistoryTemplateScope,ops:ReadOps):Promise<HistoryTemplateProof|null>{
    const key=historyTemplateKey(scope),r=key?cases.get(key):undefined;
    if(!key||!r)return null;
    if(r.busy||r.kind==="verified"||!r.canVerify||!ops.current())return publicCase(r);
    r.busy=true;
    changed(key);
    try{await verify(key,scope,r,ops);}
    catch{/* Write outcome stays uncertain; only another explicit GET may recheck. */}
    finally{r.busy=false;changed(key);}
    return publicCase(r);
  }
  return {status,subscribe,save,recheck};
}

const perWorkbench=new WeakMap<object,ReturnType<typeof historyTemplateWrites>>();
export function workbookHistoryTemplateWrites(owner:object){
  const existing=perWorkbench.get(owner);
  if(existing)return existing;
  const created=historyTemplateWrites();
  perWorkbench.set(owner,created);
  return created;
}
