import type { SessionOut } from "@chatcoder/shared";

type WorkflowState = NonNullable<SessionOut["workflow_state"]> | null;
type Owner = { id:number; project:number; created:string };
type Hint = Owner & { roster:object; record:object };
type RosterRead = Readonly<{roster:object; confirmedAt:number}>;
type Options = {
  readRows:()=>SessionOut[];
  replaceRows:(rows:SessionOut[])=>void;
  list:(project:number, signal:AbortSignal)=>Promise<SessionOut[]>;
  rawRow:(row:SessionOut)=>SessionOut;
  parseId:(value:unknown)=>number|null;
  delayMs?:number;
};

// 旧 Python 使用 succeeded，当前 Rust 使用 done；两者都带 payload.run_id / run_seq。
const statuses = new Set(["draft","running","waiting_human","paused","done","succeeded","failed","cancelled"]);
function ownerOf(row:SessionOut|undefined):Owner|undefined{
  if(!row || row.status==="archived" || row.side_parent_id!=null || row.side_kind!=null) return;
  if(!Number.isSafeInteger(row.id) || row.id<=0 || typeof row.project_id!=="number" || !Number.isSafeInteger(row.project_id) || row.project_id<=0 ||
     typeof row.created_at!=="string" || !row.created_at.trim()) return;
  return {id:row.id,project:row.project_id,created:row.created_at};
}
function belongs(owner:Owner,row:SessionOut|undefined){
  const other=ownerOf(row);
  return !!other && other.id===owner.id && other.project===owner.project && other.created===owner.created;
}
function variant(row:SessionOut):row is SessionOut&{workflow_state:WorkflowState;workflow_running:boolean} {
  const s=row.workflow_state;
  return typeof row.workflow_running==="boolean" &&
    (s===null || s==="attention" || s==="paused" || s==="running" || s==="draft");
}

/** 工作流事件只作失效提示。项目列表的聚合状态由 Rust 决定，不从一个 run 猜整条会话的忙闲。 */
export function workflowSessionBadges(options:Options){
  const latest=new Map<number,Hint>();
  const projects=new Map<number,Map<number,Hint>>();
  const cursors=new Map<string,number>();
  const versions=new WeakMap<SessionOut,object>();
  const confirmations=new WeakMap<object,number>();
  let confirmedAt=0;
  let roster={}, timer:ReturnType<typeof setTimeout>|undefined, flight:AbortController|undefined;
  let retired=false;
  const debounce=options.delayMs??160, positiveWireId=options.parseId;
  function sameRecord(hint:Hint,row:SessionOut|undefined){
    return hint.roster===roster && !!row && belongs(hint,row) &&
      versions.get(options.rawRow(row))===hint.record;
  }
  // 只有已知的同一记录原地显示变更才沿用版本。任何外部替换、整表读取不跟随相同 ID 或创建时间。
  function keepRowVersion(previous:SessionOut,next:SessionOut){
    const version=versions.get(options.rawRow(previous));
    if(version) versions.set(options.rawRow(next),version);
    return next;
  }
  function beginRosterRead():RosterRead{return {roster,confirmedAt};}
  function rosterReadState(read:RosterRead):"current"|"stale"|"superseded"{
    if(retired||read.roster!==roster)return "superseded";
    if(read.confirmedAt===confirmedAt)return "current";
    // 不能拿相同 ID 和时间戳把旧状态拼到整表回执。只在现存行仍是同一对象代次时拒收旧整表。
    return options.readRows().some(row=>{
      const token=versions.get(options.rawRow(row));
      return !!token&&(confirmations.get(token)??0)>read.confirmedAt;
    })?"stale":"current";
  }
  function schedule(){
    if(retired||flight||timer!==undefined||!projects.size) return;
    timer=setTimeout(()=>{ timer=undefined; void fetchNext(); },debounce);
  }
  async function fetchNext(){
    if(retired||flight) return;
    const bucket=projects.entries().next().value;
    if(!bucket) return;
    const [project,staged]=bucket;
    projects.delete(project);
    const rows=new Map(options.readRows().map(row=>[row.id,row]));
    const active=new Map([...staged].filter(([id,hint])=>latest.get(id)===hint && sameRecord(hint,rows.get(id))));
    // 切走选择不重绑读取目标；仍可更新原列表代次内那一行。
    for(const [id,hint] of staged) if(!active.has(id)&&latest.get(id)===hint) latest.delete(id);
    if(!active.size){schedule();return;}
    const loaded=roster, controller=new AbortController();
    flight=controller;
    try{
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(4500)]);
      const fresh=await options.list(project,signal);
      if(retired||signal.aborted||loaded!==roster||!Array.isArray(fresh)) return;
      const candidates=new Map<number,SessionOut|null>();
      for(const row of fresh){
        if(!row||!active.has(row.id))continue;
        candidates.set(row.id,candidates.has(row.id)?null:row);
      }
      const previous=options.readRows();
      const next=previous.map(row=>{
        const hint=active.get(row.id), incoming=candidates.get(row.id);
        if(!hint||latest.get(row.id)!==hint||!sameRecord(hint,row)||!incoming||!belongs(hint,incoming)||!variant(incoming)) return row;
        // 即使可见值没变，这也是一次较旧整表之后、对已知当前行的成功确认。
        confirmations.set(hint.record,++confirmedAt);
        if(row.workflow_state===incoming.workflow_state && row.workflow_running===incoming.workflow_running) return row;
        return keepRowVersion(row,{...row,workflow_state:incoming.workflow_state,workflow_running:incoming.workflow_running});
      });
      if(next.some((row,index)=>row!==previous[index])) options.replaceRows(next);
    }catch{/* 界面保留现状，下一条有完整身份的真实事件才发起新的读取。 */}
    finally{
      if(flight===controller) flight=undefined;
      for(const [id,hint] of active) if(latest.get(id)===hint) latest.delete(id);
      schedule();
    }
  }
  function invalidate(sid:number,payload:Readonly<Record<string,unknown>>){
    if(retired||payload.thread_id!=null||payload.is_subagent===true||payload.node_key!==null||
       positiveWireId(payload.session_id)!==sid||typeof payload.status!=="string"||!statuses.has(payload.status)) return;
    // 两个服务端都在 payload 附上持久序号。全局外层 seq 可能缺失或归零，不能代替 run_seq。
    const run=positiveWireId(payload.run_id),seq=positiveWireId(payload.run_seq);
    if(run===null||seq===null)return;
    const row=options.readRows().find(x=>x.id===sid),owner=ownerOf(row);
    if(!row||!owner||payload.project_id!=null&&positiveWireId(payload.project_id)!==owner.project) return;
    // 跨只读重载保留本页的去重游标；创建时间只用于划分来源，不授权任何读结果合并。
    const key=JSON.stringify([owner.project,sid,owner.created,run]);
    if(seq<=(cursors.get(key)??0)) return;
    cursors.delete(key);cursors.set(key,seq);
    if(cursors.size>1024)cursors.delete(cursors.keys().next().value!);
    const raw=options.rawRow(row);
    let record=versions.get(raw);
    if(!record){record={};versions.set(raw,record);}
    const hint={...owner,roster,record};
    latest.set(sid,hint);
    let staged=projects.get(owner.project);
    if(!staged)projects.set(owner.project,staged=new Map());
    staged.set(sid,hint);
    schedule();
  }
  function resetRoster(){
    roster={};
    if(timer!==undefined)clearTimeout(timer);
    timer=undefined;
    flight?.abort();
    flight=undefined;
    projects.clear();latest.clear();
  }
  function dispose(){
    retired=true;
    resetRoster();
    cursors.clear();
  }
  return {invalidate,resetRoster,keepRowVersion,beginRosterRead,rosterReadState,dispose};
}
