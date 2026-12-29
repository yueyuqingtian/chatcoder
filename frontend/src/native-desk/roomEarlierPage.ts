import { computed, ref, shallowRef } from "vue";
import { collaborationHttp as http } from "../../../client/src/api/client";
import type { Page, Round } from "../../../client/src/components/collaboration/model";
import { roomExportOwnerMatches, roomExportRoundKind } from "../features/collaboration/roomExport";

type Scope = {key:symbol;room:number;project:number;current:()=>boolean};
type Proof = {generation:string;epoch:string;before:number|null;next:number|null};
type Mode = {kind:"legacy";scope:Scope;more:boolean}|{kind:"strict";scope:Scope;proof:Proof};
type Plan = {mode:Mode;before:number;path:string};
type Result = {page:Page;rows:Round[];proof?:Proof};
type Initial = {data:Page;mode:"plain"|"legacy"|"strict"|"blocked";proof?:Proof};
type Bound = {scope:Scope;generation:string;epoch:string};
const HEAD=20;
const LIMIT=50;
const detail=(room:number)=>"/collaboration/rooms/"+room;
const strict=(scope:Scope)=>detail(scope.room)+"?history_page_v=1&history_project_id="+scope.project;
const object=(v:unknown):Record<string,unknown>|undefined=>
  v!==null&&typeof v==="object"&&!Array.isArray(v)?v as Record<string,unknown>:undefined;
const id=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>0;
const epoch=(v:unknown):v is string=>typeof v==="string"&&/^(0|[1-9][0-9]{0,19})$/.test(v)&&
  (v.length<20||v<="18446744073709551615");

function verified(value:unknown, scope:Scope, limit:number, prior?:{before:number;proof:Proof}):Result|undefined {
  const page=object(value), receipt=object(page?.room_history_page), bound=prior?.before??null;
  if(!page||!receipt||!roomExportOwnerMatches(page,scope)||Object.keys(receipt).length!==7||
    receipt.v!==1||receipt.room_id!==scope.room||receipt.project_id!==scope.project||
    typeof receipt.generation!=="string"||!/^[0-9a-f]{32}$/.test(receipt.generation)||
    !epoch(receipt.epoch)||receipt.before!==bound||
    (prior&&(prior.proof.generation!==receipt.generation||prior.proof.epoch!==receipt.epoch))||
    typeof page.more!=="boolean"||!Array.isArray(page.rounds)||page.rounds.length>limit||
    (page.more&&page.rounds.length!==limit))return;
  let last=0;
  const rows:Round[]=[];
  for(const raw of page.rounds){
    const row=object(raw);
    if(!row||!id(row.id)||typeof row.prompt!=="string"||!Number.isSafeInteger(row.started)||typeof row.running!=="boolean"||
      !roomExportOwnerMatches(row,scope)||row.id<=last||
      (bound!==null&&(row.id>=bound||roomExportRoundKind(row)!=="history"))||
      !Array.isArray(row.jobs)||row.jobs.some(job=>!roomExportOwnerMatches(job,scope)))return;
    last=row.id;rows.push(row as unknown as Round);
  }
  const next=page.more?rows[0]?.id:null;
  if(next===undefined||receipt.next_before!==next)return;
  return {page:page as unknown as Page,rows,proof:{generation:receipt.generation,epoch:receipt.epoch,before:bound,next}};
}

/** 能力只来自当页普通详情的真实回执；缺失的新页不能晋升或把曾经 strict 的页降级。 */
export function createEarlierPage(firstId:()=>number|undefined){
  const state=shallowRef<Mode>();
  const failure=ref("");
  let headRead:AbortController|undefined,bound:Bound|undefined,retiredRoom=false;
  const boundPage=()=>bound?.scope.current()?bound:undefined;
  const current=()=>{const m=state.value;return m?.scope.current()?m:undefined;};
  const readyStrict=computed(()=>{const m=current();return m?.kind==="strict"&&
    m.proof.next!==null&&m.proof.next===firstId();});
  const ready=computed(()=>{const m=current();return m?.kind==="legacy"?m.more:readyStrict.value;});
  function reset(){
    const prior=headRead;headRead=undefined;bound=undefined;retiredRoom=false;state.value=undefined;failure.value="";prior?.abort();
  }
  const plain=(value:unknown):value is Page=>{
    const x=object(value);
    return !!x&&Object.keys(x).length===3&&typeof x.more==="boolean"&&Array.isArray(x.rounds)&&Array.isArray(x.queue);
  };
  function failBound(){state.value=undefined;failure.value="更早记录未能核对，请重新选择当前协作。";}
  // 首次明确进入：一个响应同时提供首屏和证明；无旧可见页的再绑定。
  async function newest(scope:Scope,first:boolean,explicit:boolean,viewCurrent:()=>boolean):Promise<Initial|undefined>{
    const remembered=boundPage();if(remembered&&retiredRoom)return;
    const latest=()=>http.get<Page>(detail(scope.room));
    if(!(first&&explicit)&&!remembered)return {data:await latest(),mode:"plain"};
    const ctl=headRead=new AbortController();
    const owns=()=>headRead===ctl&&!ctl.signal.aborted&&scope.current()&&viewCurrent();
    const guarded=(path:string)=>http.get<unknown>(path,ctl.signal,{verifyCurrent:owns});
    try{
      // 保留普通运行队列的旧来源；核过代次才采用独立的普通响应里的队列。
      // V1 的任何响应（包括最初头页）均不向队列安装数据。
      const ordinary=remembered?await guarded(detail(scope.room)):undefined;
      let wire:unknown;
      try{wire=await guarded(strict(scope)+"&limit="+HEAD);}
      catch(e){if(remembered||!owns())throw e;}
      if(!owns())return;
      const result=verified(wire,scope,HEAD);
      if(remembered){
        if(!result?.proof||result.proof.generation!==remembered.generation){
          if(result?.proof)retiredRoom=true;
          failBound();return;
        }
        if(result.proof.epoch!==remembered.epoch)state.value=undefined; // 刷新不能给当前分页续权
        return {data:{more:result.page.more,rounds:result.rows,queue:plain(ordinary)?ordinary.queue:undefined},mode:"strict"};
      }
      if(result?.proof)return {data:{more:result.page.more,rounds:result.rows},mode:"strict",proof:result.proof};
      if(plain(wire))return {data:wire,mode:"legacy"}; // 已授权旧实现忽略 v1 参数；不亮右栏
      const fallback=await guarded(detail(scope.room)); // 只能保原普通最新页，绝不用裸 before
      if(owns()&&plain(fallback))return {data:fallback,mode:"blocked"};
    }catch(e){if(owns()&&remembered){failBound();return;}if(owns())throw e;}
    finally{if(headRead===ctl)headRead=undefined;}
  }
  // 与本地 page 同步安装。调用者先复核网络请求代次；这里只绑定刚安装的页。
  function install(scope:Scope,result:Initial){
    if(!scope.current())return;
    if(result.mode==="strict"&&result.proof){
      bound={scope,generation:result.proof.generation,epoch:result.proof.epoch};
      state.value={kind:"strict",scope,proof:result.proof};
    }else if(result.mode==="plain"||result.mode==="legacy"){
      state.value={kind:"legacy",scope,more:!!result.data.more};
    }
  }
  function plan(key:symbol,before:number,right:boolean):Plan|undefined{
    const mode=current();
    if(!mode||mode.scope.key!==key||!id(before)||firstId()!==before)return;
    if(mode.kind==="legacy"){
      if(right||!mode.more)return;
      return {mode,before,path:detail(mode.scope.room)+"?limit="+LIMIT+"&before="+before};
    }
    const x=mode.proof;
    if(x.next!==before)return;
    return {mode,before,path:strict(mode.scope)+"&limit="+LIMIT+"&before="+before+
      "&history_generation="+x.generation+"&history_epoch="+x.epoch};
  }
  function accept(request:Plan,value:unknown):Result|undefined{
    if(current()!==request.mode)return;
    if(request.mode.kind==="strict")return verified(value,request.mode.scope,LIMIT,
      {before:request.before,proof:request.mode.proof});
    const page=value as Page;
    return Array.isArray(page?.rounds)?{page,rows:page.rounds.filter(row=>row.id<request.before)}:undefined;
  }
  function complete(request:Plan,result:Result){
    if(current()!==request.mode)return;
    state.value=result.proof?{kind:"strict",scope:request.mode.scope,proof:result.proof}:
      {kind:"legacy",scope:request.mode.scope,more:result.page.more&&result.rows.length>0};
  }
  function refuse(request:Plan){
    if(current()!==request.mode||request.mode.kind!=="strict")return;
    failBound();
  }
  return {ready,readyStrict,failure,reset,newest,install,plan,accept,complete,refuse,boundPage,readQueueAllowed:()=>!retiredRoom,readingHead:()=>!!headRead};
}
