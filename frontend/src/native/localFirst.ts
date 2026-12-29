import {onBeforeUnmount,onMounted,shallowRef,watch} from "vue";
import type {SessionOut} from "@chatcoder/shared";
import {getLocalModelFirstPort} from "../ports/hostPort";

export type Binding={state:"disabled"|"ready"|"revoking"|"unavailable";bindingGeneration?:string;modelId?:number;projectId?:number;sessionId?:number};
type Ready=Binding&{state:"ready";bindingGeneration:string;modelId:number;projectId:number;sessionId:number};
type Identity={requestId:string;bindingGeneration:string;projectId:number;sessionId:number;modelId:number};
type Stage="admitted"|"possibly_dispatched"|"completed"|"interrupted_before_dispatch"|"interrupted_after_dispatch";
type Receipt={stage:Stage;turnId?:number};
type Wire={
  getLocalModelStatus?():Promise<unknown>;
  onLocalModelStatus?(changed:()=>void):()=>void;
  sendLocalModelFirst?(body:Identity&{text:string}):Promise<unknown>;
  getLocalModelReceipt?(body:Identity):Promise<unknown>;
};
type Draft={text:string;attachments:unknown[];refs:unknown[]};
type Owner={key:string;epoch:string;projectId:number|null;sessionId:number|null;chat:boolean};
type Host={
  owner():Owner;draft():Draft;plain():boolean;en():boolean;
  session():SessionOut|undefined;emptyVerified():boolean;
  progress(sessionId:number):void;
  consume(owner:Owner,value:Draft):void;
};
type Attempt={identity:Identity;owner:Owner;value:Draft;receipt?:Receipt;calls:number};
const closed=():Binding=>({state:"unavailable"});
const phases=new Set(["admitted","possibly_dispatched","completed","interrupted_before_dispatch","interrupted_after_dispatch"]);
const denied=new Set(["disabled","stale","owner","malformed"]);
const terminal=(stage:Stage|undefined)=>stage==="completed"||stage==="interrupted_before_dispatch"||stage==="interrupted_after_dispatch";
const positive=(n:unknown):n is number=>typeof n==="number"&&Number.isSafeInteger(n)&&n>0;
const generation=(x:unknown):x is string=>typeof x==="string"&&/^(?:0|[1-9]\d{0,19})$/.test(x)&&BigInt(x)<=18446744073709551615n;
const rec=(x:unknown):Record<string,unknown>|null=>x!==null&&typeof x==="object"&&!Array.isArray(x)?x as Record<string,unknown>:null;
function ready(x:Binding):x is Ready{
  return x.state==="ready"&&generation(x.bindingGeneration)&&x.bindingGeneration!=="0"&&positive(x.modelId)&&positive(x.projectId)&&positive(x.sessionId);
}
function snapshot(raw:unknown):Binding{
  const b=rec(raw);
  if(!b||!["disabled","ungranted","ready","revoking","unavailable"].includes(String(b.state)))return closed();
  const value:Binding={state:b.state==="ungranted"?"disabled":b.state as Binding["state"],bindingGeneration:generation(b.bindingGeneration)?b.bindingGeneration:undefined,
    modelId:positive(b.modelId)?b.modelId:undefined,projectId:positive(b.projectId)?b.projectId:undefined,
    sessionId:positive(b.sessionId)?b.sessionId:undefined};
  return value.state==="ready"&&!ready(value)?closed():value;
}
function identity(value:Record<string,unknown>,id:Identity){
  return (Object.keys(id) as (keyof Identity)[]).every(k=>value[k]===id[k]);
}
function parse(raw:unknown,id:Identity):Receipt|undefined{
  const input=rec(raw),r=rec(input?.receipt)??input;
  if(!r||!identity(r,id)||!phases.has(String(r.stage)))return;
  const stage=r.stage as Stage;
  if(r.state==="accepted"&&stage==="completed"&&r.committed===true&&positive(r.turnId))return {stage,turnId:r.turnId};
  if(r.committed!=null||r.turnId!=null)return;
  if(r.state==="pending"&&(stage==="admitted"||stage==="possibly_dispatched")||
     r.state==="rejected"&&stage==="interrupted_before_dispatch"||
     r.state==="unknown"&&stage==="interrupted_after_dispatch")return {stage};
}
function preAdmissionDenied(raw:unknown){
  const r=rec(raw);
  if(!r)return false;
  const e=rec(r.error);
  return r.ok===false&&denied.has(String(r.code??e?.code));
}
function requestId(){
  return Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,"0")).join("");
}
function validSession(s:SessionOut,id:number,model:number){
  return positive(s?.id)&&s.project_id===id&&s.model_id===model&&s.status==="active"&&!s.has_running&&
    !s.workflow_running&&s.permission_mode==="agent"&&s.approval_mode==="ask"&&s.side_parent_id==null&&
    s.side_kind==null&&s.fork_parent_id==null&&!s.worktree_path;
}

export function useLocalFirst(host:Host){
  const bridge=getLocalModelFirstPort() as Wire|undefined;
  // Without an explicit, complete production bridge this module adds no send path.
  const managed=typeof bridge?.getLocalModelStatus==="function";
  const canSubmit=typeof bridge?.sendLocalModelFirst==="function"&&typeof bridge?.getLocalModelReceipt==="function";
  const bound=shallowRef<Binding>(closed()),pending=shallowRef<Attempt>(),creating=shallowRef(false),reading=shallowRef(false);
  const notice=shallowRef<{key:string;sessionId:number|null;text:string}>();
  let ticket=0,epoch=0,max:bigint|undefined,off:(()=>void)|undefined,retired=false,timer=0;
  const tr=(zh:string,en:string)=>host.en()?en:zh;
  const sameOwner=(o:Owner)=>!retired&&host.owner().epoch===o.epoch;
  function report(o:Owner,text:string,sessionId:number|null=null){notice.value={key:o.key,sessionId,text};}
  function currentNotice(){
    const n=notice.value,o=host.owner();
    return n&&(n.key===o.key||(n.sessionId!=null&&n.sessionId===o.sessionId))?n.text:"";
  }
  async function refresh():Promise<Binding>{
    const version=++ticket;
    let v:Binding;
    try{v=snapshot(await bridge?.getLocalModelStatus?.());}catch{v=closed();}
    if(retired||version!==ticket)return closed();
    const order=v.bindingGeneration!==undefined?BigInt(v.bindingGeneration):undefined;
    if(order!==undefined&&max!==undefined&&order<max)v=closed();
    else if(order!==undefined)max=order;
    bound.value=v;return v;
  }
  function maySend(){
    const b=bound.value,o=host.owner();
    return managed&&canSubmit&&ready(b)&&o.chat&&o.sessionId===b.sessionId&&o.projectId===b.projectId&&
      host.emptyVerified()&&!creating.value&&!pending.value;
  }
  function validFor(ref:Binding,planned:Ready){
    return ready(ref)&&ref.modelId===planned.modelId&&ref.bindingGeneration===planned.bindingGeneration&&
      ref.projectId===planned.projectId&&ref.sessionId===planned.sessionId;
  }
  function schedule(a:Attempt,soon=false){
    window.clearTimeout(timer);
    if(retired||pending.value!==a||terminal(a.receipt?.stage)||a.calls>=40)return;
    timer=window.setTimeout(()=>void reconcile(),soon?0:950);
  }
  function apply(a:Attempt,msg:Receipt){
    if(pending.value!==a||terminal(a.receipt?.stage))return;
    if(a.receipt?.stage==="possibly_dispatched"&&msg.stage==="admitted")return;
    if(a.receipt?.turnId!=null&&msg.turnId!=null&&a.receipt.turnId!==msg.turnId)return;
    const changed=a.receipt?.stage!==msg.stage;
    a.receipt=msg;

    if(msg.stage==="completed")host.consume(a.owner,a.value);
    if(changed)host.progress(a.identity.sessionId);
    if(terminal(msg.stage)){
      pending.value=undefined;
      window.clearTimeout(timer);
      if(msg.stage==="completed")report(a.owner,tr("本机模型已完成。","Local model finished."),a.identity.sessionId);
      else if(msg.stage==="interrupted_before_dispatch")
        report(a.owner,tr("发送在归档后、到达模型前中止。","Submission was recorded and stopped before reaching the model."),a.identity.sessionId);
      else report(a.owner,tr("处理已中断；模型可能已经收到了文本。","Interrupted; the model may already have received the text."),a.identity.sessionId);
    }else{
      report(a.owner,tr("已受理，正在核对执行状态。","Accepted. Checking for completion."),a.identity.sessionId);
      schedule(a);
    }
  }
  async function reconcile(manual=false){
    const a=pending.value;
    if(!a||reading.value||terminal(a.receipt?.stage)||typeof bridge?.getLocalModelReceipt!=="function")return;
    if(manual)a.calls=0;
    a.calls++;
    reading.value=true;
    try{
      const raw=await bridge.getLocalModelReceipt(a.identity);
      const r=parse(raw,a.identity);
      if(r&&!retired&&pending.value===a)apply(a,r);
    }catch{/* Unknown is not “not sent”. Retry reads only. */}
    finally{
      reading.value=false;
      if(!retired&&pending.value===a)schedule(a);
    }
  }
  async function send(){
    if(!maySend()||typeof bridge?.sendLocalModelFirst!=="function"||typeof bridge?.getLocalModelReceipt!=="function")return false;
    const o=host.owner(),value=host.draft(),text=value.text.trim(),b=bound.value;
    if(!ready(b)||!text||value.attachments.length||value.refs.length||!host.plain()){
      report(o,tr("本机授权仅支持新会话的首条纯文本；草稿保留。","Authorization covers only the first plain-text message in a new conversation."));return false;
    }
    if(new TextEncoder().encode(text).byteLength>16384){
      report(o,tr("首条文本超过本机发送上限，草稿保留。","This message exceeds the local limit. Your draft is kept."));return false;
    }
    const at=++epoch;
    const still=()=>sameOwner(o)&&at===epoch&&host.draft()===value;
    creating.value=true;
    try{
      const current=await refresh(),session=host.session();
      if(!still()||!host.emptyVerified()||!session||session.id!==b.sessionId||
         !validSession(session,b.projectId,b.modelId)||!validFor(current,b)){
        if(sameOwner(o))report(o,tr("任务或授权已变化，未发送，草稿保留。","Task or authorization changed. Nothing sent; draft kept."));
        return false;
      }
      const id={requestId:requestId(),bindingGeneration:b.bindingGeneration,projectId:b.projectId,
        sessionId:b.sessionId,modelId:b.modelId};
      const a:Attempt={identity:id,owner:o,value,calls:0};
      pending.value=a;
      let raw:unknown;
      try{raw=await bridge.sendLocalModelFirst({...id,text});}catch{/* Only a matching receipt can close an unknown submit. */}
      if(retired||pending.value!==a)return false;
      const r=parse(raw,id);
      if(r){apply(a,r);return true;}
      if(preAdmissionDenied(raw)){
        pending.value=undefined;
        report(o,tr("授权或任务未通过检查，未发送，草稿保留。","Authorization or task check failed. Nothing sent; draft kept."));
        void refresh();return false;
      }
      report(o,tr("发送结果未确认，保留草稿；仅核对状态，不再次发送。","Delivery is unconfirmed. Draft kept; only status will be checked."));
      schedule(a,true);
      return false;
    }catch{
      if(sameOwner(o))report(o,tr("无法核实新会话，未向模型发送，草稿保留。","Could not verify the new conversation. Nothing sent to the model; draft kept."));
      return false;
    }finally{creating.value=false;}
  }
  watch(()=>host.owner().epoch,()=>{if(!creating.value)epoch++;},{flush:"sync"});
  function changed(){
    // Invalidate synchronously; an earlier in-flight authorized snapshot is stale.
    bound.value=closed();
    void refresh();
    if(pending.value)void reconcile();
  }
  if(managed)onMounted(()=>{
    if(typeof bridge?.onLocalModelStatus==="function")off=bridge.onLocalModelStatus(changed);
    void refresh();
  });
  onBeforeUnmount(()=>{retired=true;ticket++;epoch++;off?.();window.clearTimeout(timer);});
  return {managed,bound,pending,creating,reading,refresh,reconcile,maySend,send,currentNotice};
}

