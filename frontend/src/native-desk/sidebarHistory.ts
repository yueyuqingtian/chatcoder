import {computed,onBeforeUnmount,onMounted,ref,shallowRef,watch} from "vue";
import {api,type SessionOut} from "../../../client/src/api/client";
import {waitingOf} from "../../../client/src/utils/sessionWaiting";
import {subsessionRunningOf} from "../native-stream/sessionActivity";
import type {NativeScope} from "../native/scope";

const KEY="chatcoder:sidebar-subs-collapsed";
function loadFolds():Set<number>{
  try{const v:unknown=JSON.parse(localStorage.getItem(KEY)||"[]");return new Set(Array.isArray(v)?v.filter(Number.isSafeInteger):[]);}catch{return new Set();}
}
export function useSidebarHistory(s:NativeScope){
  const rows=shallowRef<SessionOut[]>([]),folded=ref(loadFolds()),pending=shallowRef(new Map<string,number>());
  let rev=0,ticket=0,removed=false;
  let edits=new Map<string,{rev:number,sid:number|null}>();
  const liveParents=computed(()=>new Map(s.sessions.filter(r=>r.status==="active"&&r.side_parent_id==null&&!r.side_kind).map(r=>[r.id,r])));
  // 仅投影旧版执行子会话。侧对话是另一类记录，项目归属不一致、孤儿或重复项一律不展示。
  const approved=computed(()=>{
    const seen=new Set<number>();return rows.value.filter(r=>{
      const parent=liveParents.value.get(r.side_parent_id??-1);
      if(!parent||!Number.isSafeInteger(r.id)||r.id<=0||liveParents.value.has(r.id)||seen.has(r.id)||r.status!=="active"||
          r.side_kind!=="sub"||r.project_id==null||r.project_id!==parent.project_id)return false;
      seen.add(r.id);return true;
    });
  });
  const byParent=computed(()=>{
    const bins=new Map<number,SessionOut[]>();
    for(const r of approved.value){if(r.pinned)continue;const parent=r.side_parent_id!;let bin=bins.get(parent);
      if(!bin)bins.set(parent,bin=[]);bin.push(r);}
    for(const v of bins.values())v.sort((a,b)=>a.id-b.id);return bins;
  });
  const hasPending=computed(()=>new Set(pending.value.values()));
  const waits=(r:SessionOut)=>waitingOf(r,id=>hasPending.value.has(id));
  function toggle(id:number){const f=new Set(folded.value);if(!f.delete(id))f.add(id);folded.value=f;
    try{localStorage.setItem(KEY,JSON.stringify([...f]));}catch{/* 存储不可用，仅保留本窗偏好。 */}}
  async function refresh(){
    const current=++ticket,started=rev;
    // 仅两条批量只读请求，绝不按父会话逐个请求；分开落地，审批读取慢不阻塞历史目录。
    void api.listSubsessionIndex().then(result=>{
      if(!removed&&current===ticket&&Array.isArray(result))rows.value=result;
    }).catch(()=>{/* 离线保留最近一次有效目录。 */});
    void api.getPendingApprovals().then(result=>{
      if(removed||current!==ticket||!Array.isArray(result?.items))return;
      const map=new Map<string,number>();
      for(const it of result.items)if(typeof it.approval_id==="string"&&it.approval_id&&Number.isSafeInteger(it.session_id)&&it.session_id!>0)map.set(it.approval_id,it.session_id!);
      for(const [id,e] of edits)if(e.rev>started){if(e.sid==null)map.delete(id);else map.set(id,e.sid);}
      pending.value=map;
      for(const [id,e] of edits)if(e.rev<=started)edits.delete(id);
    }).catch(()=>{/* 不把读取失败当作已处理。 */});
  }
  let off:(()=>void)|undefined;
  // 子会话只存在于目录快照里，主会话列表的重启/事件都不会更新它；不按事件修补，
  // 任务结束后左栏子会话行会一直转圈（对齐旧版 patchSubsessionRow）。
  function patchRow(sid:number,patch:(row:SessionOut)=>SessionOut){
    const list=rows.value,ix=list.findIndex(r=>r.id===sid);
    if(ix<0)return;
    const row=patch(list[ix]);
    if(row===list[ix])return;
    const next=list.slice();next[ix]=row;rows.value=next;
  }
  function patchRunning(sid:number,running:boolean|null,title:string){
    if(running==null&&!title)return;
    patchRow(sid,row=>{
      const sameRunning=running==null||(running===!!row.has_running&&(!running||!!row.running_started_at));
      if(sameRunning&&(!title||row.title===title))return row;
      const next=running==null?row:running
        ?{...row,has_running:true,running_started_at:row.running_started_at||new Date().toISOString()}
        :{...row,has_running:false,running_started_at:null};
      return title&&next.title!==title?{...next,title}:next;
    });
  }
  onMounted(()=>{
    off=s.onGlobal?.((event,payload)=>{
      const wire=payload.session_id;
      if(typeof wire==="number"&&Number.isSafeInteger(wire)&&wire>0){
        const title=event==="session.updated"&&typeof payload.title==="string"?payload.title.trim():"";
        patchRunning(wire,subsessionRunningOf(event,payload),title);
      }
      const id=payload.approval_id,sid=payload.session_id;
      if((event!=="approval.request"&&event!=="approval.response")||typeof id!=="string"||!id||typeof sid!=="number"||!Number.isSafeInteger(sid)||sid<=0)return;
      const map=new Map(pending.value);if(event==="approval.request")map.set(id,sid);else if(map.get(id)===sid||!map.has(id))map.delete(id);else return;
      edits.set(id,{rev:++rev,sid:event==="approval.request"?sid:null});pending.value=map;
    });
    if(!s.loading)void refresh();
  });
  watch(()=>s.loading,(now,was)=>{if(was&&!now)void refresh();});
  onBeforeUnmount(()=>{removed=true;off?.();edits.clear();});
  return {approved,byParent,folded,toggle,waits};
}
