import type {TurnOut} from "@chatcoder/shared";
import {get} from "../../../client/src/api/client.transport";
import type {NativeScope} from "../native/scope";

export type SavedChanges={files:{path:string;action:"added"|"modified"|"deleted"|"unknown";additions:number|null;deletions:number|null}[];complete:boolean;records:number;unrecorded:boolean};
export const terminal=(turn:TurnOut)=>turn.inherited===false&&!!turn.completed_at&&
  ["completed","failed","cancelled","interrupted"].includes(turn.status);
const allowed=new Set(["added","modified","deleted","unknown"]);
// 增删行数由后端清单统计（老版 list_turn_changes 的净变更差分）；缺失或异常一律记 null，不臆造零行。
const stat=(v:unknown)=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0&&v<=1_000_000_000?v:null;
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);

export function turnChangesReader(scope:NativeScope,turns:()=>readonly TurnOut[],ready:()=>boolean,
  generation:()=>number,revision:()=>number){
  // Re-entering the same session/project after navigation must not resurrect an older request.
  const cache=new WeakMap<TurnOut,{token:string;value:SavedChanges}>();
  function lease(t:TurnOut){
    if(!ready()||scope.route!=="chat"||scope.full||!terminal(t)||t.session_id!==scope.sessionId)return;
    const s=scope.sessions.find(x=>x.id===scope.sessionId),p=scope.projects.find(x=>x.id===scope.projectId);
    if(!s||!p||p.archived!==false||!p.path?.trim()||s.project_id!==p.id||s.status!=="active"||
       s.side_parent_id!=null||s.side_kind!=null||!turns().includes(t))return;
    return {pid:p.id,sid:s.id,tid:t.id,token:[generation(),revision(),p.id,s.id,t.id].join(":")};
  }
  // plan-1223-changes-latency：所有卡片的读曾经共用一个串行 Promise 链，
  // 虚拟视口里先挂上的历史轮次会依次请求，最新一轮的卡片只能排在它们后面，
  // 表现就是「任务结束很久变更卡才出现」。改成并发 4 + 新轮优先（对齐老版
  // changeReads 通道的并发/优先级，仍限制在既有队列上限内，不放大并发压力）。
  type Job={key:string;rank:number;tid:number;signal:AbortSignal;
    run:()=>Promise<SavedChanges|null>;resolve:(v:SavedChanges|null)=>void};
  const pending=new Map<string,Job>();
  const inflight=new Set<string>();
  const MAX=4;
  let pumping=false;
  function pump(){
    if(pumping)return;
    pumping=true;
    queueMicrotask(()=>{
      pumping=false;
      while(inflight.size<MAX&&pending.size){
        let best:Job|undefined;
        for(const job of pending.values()){
          if(job.signal.aborted)continue;
          // rank 小的先出队；同 rank 时轮次编号大的（更新的一轮）先出队。
          if(!best||job.rank<best.rank||(job.rank===best.rank&&job.tid>best.tid))best=job;
        }
        if(!best){
          for(const job of [...pending.values()]){pending.delete(job.key);job.resolve(null);}
          break;
        }
        pending.delete(best.key);
        inflight.add(best.key);
        void best.run().then(v=>best!.resolve(v),()=>best!.resolve(null)).finally(()=>{
          inflight.delete(best!.key);pump();
        });
      }
    });
  }
  return {lease,read(t:TurnOut,signal:AbortSignal,rank=1):Promise<SavedChanges|null>{
    const owner=lease(t);if(!owner)return Promise.resolve(null);
    const fresh=()=>!signal.aborted&&lease(t)?.token===owner.token;
    const work=async():Promise<SavedChanges|null>=>{
      if(!fresh())return null;
      const old=cache.get(t);if(old?.token===owner.token)return old.value;
      try{
        const raw=await get<unknown>("/turns/"+owner.tid+"/changes/saved-call?scope=turn_manifest&session_id="+owner.sid+"&project_id="+owner.pid,signal,{verifyCurrent:fresh});
        if(!fresh()||!object(raw)||raw.kind!=="saved-turn-changes-v1"||raw.session_id!==owner.sid||
          raw.project_id!==owner.pid||raw.turn_id!==owner.tid||typeof raw.complete!=="boolean"||typeof raw.unrecorded!=="boolean"||typeof raw.record_count!=="number"||!Number.isSafeInteger(raw.record_count)||raw.record_count<0||raw.record_count>4000||!Array.isArray(raw.files)||raw.files.length>4000)return null;
        const files:SavedChanges["files"]=[],paths=new Set<string>();
        for(const v of raw.files){
          if(!object(v)||typeof v.path!=="string"||!v.path||v.path.length>1024||paths.has(v.path)||
            typeof v.action!=="string"||!allowed.has(v.action))return null;
          paths.add(v.path);files.push({path:v.path,action:v.action as SavedChanges["files"][number]["action"],
            additions:stat(v.additions),deletions:stat(v.deletions)});
        }
        const value={complete:raw.complete,unrecorded:raw.unrecorded,records:raw.record_count,files};cache.set(t,{token:owner.token,value});return value;
      }catch{return null;}
    };
    if(signal.aborted)return Promise.resolve(null);
    return new Promise<SavedChanges|null>(resolve=>{
      pending.set(owner.token,{key:owner.token,rank,tid:owner.tid,signal,run:work,resolve});
      pump();
    });
  }};
}
