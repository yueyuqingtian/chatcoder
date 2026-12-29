/** Global status projection: keep independently owned background events out of the chat lifecycle. */
type Wire=Readonly<Record<string,unknown>>;
type Phase="running"|"waiting"|"ended";
export type SessionActivity={turnId:number;phase:Phase;seq:number;status:string};
export type ActivitySignal={activity?:SessionActivity;running?:boolean;verify?:boolean};
const running=new Set(["pending","queued","running","in_progress","waiting_approval","paused"]);
const ended=new Set(["completed","failed","cancelled","interrupted","blocked","rolled_back"]);
export function positiveWireId(value:unknown):number|null{
  if(typeof value!=="number"&&(typeof value!=="string"||! /^[1-9]\d{0,15}$/.test(value)))return null;
  const n=Number(value);
  return Number.isSafeInteger(n)&&n>0?n:null;
}
/** 子会话行的轮次终态：与旧版一致，含待确认（子代理可能仍在跑，至少要摘掉转圈）。 */
const subsessionEnded=new Set(["completed","failed","interrupted","cancelled","awaiting_confirmation"]);
/** 全局通道事件 → 子会话行运行态（置位 / 摘除）；null 表示事件与运行态无关。
 *  子会话不在主会话清单里，必须单独按事件修补，否则任务结束后左栏子会话行一直转圈。 */
export function subsessionRunningOf(event:string,p:Wire):boolean|null{
  if(event==="turn.started"||event==="subagent.wakeup"||event==="session.wakeup")return true;
  if(event==="turn.updated"){
    const status=String(p.status??"");
    if(status==="running")return true;
    return subsessionEnded.has(status)?false:null;
  }
  // 子代理仍在后台跑时保持运行态；服务端给出 0 才算真的结束。
  if(event==="session.completed"){
    const n=p.subagent_pending;
    return typeof n==="number"&&Number.isSafeInteger(n)&&n>=0?n>0:null;
  }
  if(event==="turn.completed"||event==="turn.failed")return false;
  return null;
}
export function projectSessionActivity(
  current:SessionActivity|undefined,event:string,p:Wire,wireSeq?:number,baselineRunning=false,
):ActivitySignal|undefined{
  if(p.thread_id!=null||p.is_subagent===true)return;
  const nested=p.turn&&typeof p.turn==="object"&&!Array.isArray(p.turn)?p.turn as Wire:null;
  if(nested&&(nested.thread_id!=null||nested.is_subagent===true||
    nested.session_id!=null&&positiveWireId(nested.session_id)!==positiveWireId(p.session_id)))return;
  const turnId=positiveWireId(p.turn_id??nested?.id??(event==="turn.updated"?p.id:null));
  const seq=positiveWireId(wireSeq)??0;
  if(turnId!=null&&current&&(turnId<current.turnId||(turnId===current.turnId&&seq>0&&seq<=current.seq)))return;

  // Session terminal notifications also refer to plans, so they are only hints, never a change to a turn.
  if(event==="session.completed"||event==="session.failed"){
    if((!current&&baselineRunning)||(current?.phase==="running"&&turnId===current.turnId))return {verify:true};
    return;
  }
  if(turnId==null)return;
  const status=event==="turn.updated"?String(nested?.status??p.status):
    event==="turn.started"||event==="session.started"?"running":event.startsWith("turn.")?event.slice(5):"";
  const phase:Phase|undefined=running.has(status)?"running":status==="awaiting_confirmation"?"waiting":ended.has(status)?"ended":undefined;
  if(!phase)return;
  if(!current&&phase!=="running"&&baselineRunning)return {activity:{turnId,phase,seq,status},running:false,verify:true};
  if(current?.turnId===turnId&&current.phase==="ended"){
    // The server can deliberately resume the same interrupted turn. A compatibility alias for a
    // cancelled/failed turn must not turn that terminal state into a resumable interruption.
    if(current.status!=="interrupted"||event!=="turn.started"||seq<=current.seq)return;
  }
  return {activity:{turnId,phase,seq,status},running:phase==="running"};
}

