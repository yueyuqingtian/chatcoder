import {computed,onBeforeUnmount,shallowRef,watch} from "vue";
import type {MessageOut,TurnOut} from "@chatcoder/shared";
import {get} from "../../../client/src/api/client.transport";
import {publicMessage} from "./records";

interface Scope {
  sessionId():number|null;
  rows():readonly MessageOut[];
  turns():readonly TurnOut[];
  bookmarkWindow?():boolean;
}
const finalStates=new Set(["completed","failed","cancelled","interrupted"]);
type Targets=Map<number,Set<number>>;

/** 不改变活跃轮状态。只有最新列表之外、会话内当前历史窗口中可见的确切提问允许补元数据。 */
export function useTurnContext(host:Scope){
  const archive=shallowRef<readonly TurnOut[]>([]);
  const rejected=new Set<number>();
  let request:AbortController|undefined,pending:number[]=[],timer=0,disposed=false;
  function cancel(){
    request?.abort();request=undefined;
    pending=[];
    window.clearTimeout(timer);
    timer=0;
  }
  function clear(){
    cancel();rejected.clear();
    if(archive.value.length)archive.value=[];
  }
  function valid(t:TurnOut,id:number,targets:Targets){
    return t?.session_id===id&&Number.isSafeInteger(t.id)&&t.inherited===false&&
      finalStates.has(t.status)&&typeof t.user_message_id==="number"&&
      !!targets.get(t.id)?.has(t.user_message_id);
  }
  function older(id:number):Targets{
    const targets:Targets=new Map(),recent=host.turns();
    // 正常同步只返回最后 50 个轮次。最新空缺（如 WS 已到、POST 未确认）不在此补查。
    if(recent.length<50)return targets;
    let earliest=Infinity;
    for(const turn of recent)if(turn.session_id===id&&turn.id>0)earliest=Math.min(earliest,turn.id);
    if(!Number.isFinite(earliest))return targets;
    for(const msg of host.rows()){
      const key=msg.turn_id;
      if(msg.session_id!==id||msg.thread_id!=null||msg.sender_type!=="user"||!publicMessage(msg)||
          msg.content?.fork_history||key==null||!Number.isSafeInteger(key)||key<1||key>=earliest||
          !Number.isSafeInteger(msg.id)||msg.id<1)continue;
      if(!targets.has(key))targets.set(key,new Set());
      targets.get(key)!.add(msg.id);
    }
    return targets;
  }
  function schedule(){
    if(disposed)return;
    if(host.bookmarkWindow?.()){cancel();return;}
    const id=host.sessionId();
    if(!id){clear();return;}
    const targets=older(id);
    for(const key of rejected)if(!targets.has(key))rejected.delete(key);
    const keep=archive.value.filter(t=>valid(t,id,targets));
    if(keep.length!==archive.value.length)archive.value=keep;
    if(pending.some(key=>!targets.has(key)))cancel();
    if(!targets.size||request||timer)return;
    for(const t of keep)targets.delete(t.id);
    const ids=Array.from(targets.keys()).filter(key=>!rejected.has(key)).slice(0,100);
    if(!ids.length)return;
    pending=ids;
    timer=window.setTimeout(()=>{
      timer=0;
      const token=request=new AbortController();
      void load(id,ids,token);
    },40);
  }
  async function load(id:number,ids:number[],token:AbortController){
    const same=()=>!disposed&&!host.bookmarkWindow?.()&&request===token&&!token.signal.aborted&&host.sessionId()===id;
    try{
      const path="/turns/sessions/"+id+"?with_change_hint=true&turn_ids="+ids.join(",");
      const turns=await get<TurnOut[]>(path,token.signal);
      if(!same()||!Array.isArray(turns))return;
      const ask=new Set(ids),targets=older(id),counts=new Map<number,number>();
      for(const t of turns)if(ask.has(t?.id))counts.set(t.id,(counts.get(t.id)??0)+1);
      const found=turns.filter(t=>counts.get(t?.id)===1&&valid(t,id,targets));
      if(found.length)archive.value=archive.value.concat(found);
    }catch{/* 旧后端或断网时保留已显示正文，不合成轮次，不进行写操作。 */}
    finally{
      if(same()){
        for(const key of ids)rejected.add(key);
        request=undefined;pending=[];
        schedule();
      }
    }
  }
  watch(host.sessionId,clear,{flush:"sync"});
  watch(()=>host.bookmarkWindow?.(),active=>{if(active)cancel();},{flush:"sync"});
  watch([host.sessionId,host.rows,host.turns,()=>host.bookmarkWindow?.()],schedule,{flush:"post",immediate:true});
  onBeforeUnmount(()=>{disposed=true;cancel();});
  const visible=computed<readonly TurnOut[]>(()=>{
    const list=host.turns();
    if(!archive.value.length)return list;
    const existing=new Set(list.map(t=>t.id));
    const extra=archive.value.filter(t=>t.session_id===host.sessionId()&&!existing.has(t.id));
    return extra.length?extra.concat(list).sort((a,b)=>a.id-b.id):list;
  });
  return {visible};
}
