/** Read-only projection of copied branch threads. Negative IDs have no live meaning. */
import type {ProjectOut,SessionOut} from "@chatcoder/shared";

type Wire=Record<string,unknown>;
type OwnerIds={projectId:number|null;sessionId:number|null};
export type InheritedOwner=Readonly<{session:number;project:number;stamp:string}>;
export type InheritedAgent=Readonly<{thread:number;label:string;status:"done"|"failed"|"terminated";stamp:string}>;
export type InheritedPage=Readonly<{
  before:number|null; revision:number; clipped:boolean;
  rows:readonly Readonly<{id:number;sender:"user"|"agent";text:string;clipped:boolean}>[];
}>;
const MAX_AGENTS=12000, PAGE_LIMIT=40, ROW_LIMIT=4000, TEXT_LIMIT=32000;
const object=(value:unknown):value is Wire=>!!value&&typeof value==="object"&&!Array.isArray(value);
const positive=(value:unknown):value is number=>typeof value==="number"&&Number.isSafeInteger(value)&&value>0;
const negative=(value:unknown):value is number=>typeof value==="number"&&Number.isSafeInteger(value)&&value<0;
const birthShape=/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):?(\d{2}))?$/;
function birth(value:unknown):value is string{
  if(typeof value!=="string"||value.length>128)return false;
  const parts=birthShape.exec(value);
  if(!parts)return false;
  const [year,month,day,hour,minute,second,zoneHour,zoneMinute]=parts.slice(1).map(v=>Number(v??0));
  const leap=year%4===0&&(year%100!==0||year%400===0);
  const days=[31,leap?29:28,31,30,31,30,31,31,30,31,30,31];
  return year>0&&month>=1&&month<=12&&day>=1&&day<=days[month-1]&&
    hour<24&&minute<60&&second<60&&zoneHour<24&&zoneMinute<60;
}
function unique<T extends {id:number}>(rows:readonly T[],id:number){
  let result:T|undefined;
  for(const row of rows)if(row?.id===id){
    if(result)return;
    result=row;
  }
  return result;
}
export function inheritedOwner(ids:OwnerIds,projects:readonly ProjectOut[],sessions:readonly SessionOut[]):InheritedOwner|undefined{
  if(!positive(ids.projectId)||!positive(ids.sessionId))return;
  const p=unique(projects,ids.projectId),s=unique(sessions,ids.sessionId),fork=s?.fork_info;
  if(!p||p.archived!==false||p.is_worktree===true||p.parent_project_id!=null||!birth(p.created_at)||
     typeof p.path!=="string"||!p.path.trim()||p.path.length>4096||/[\x00-\x1f\x7f]/.test(p.path)||
     !s||s.project_id!==p.id||s.status!=="active"||s.side_parent_id!==null||s.side_kind!==null||
     s.worktree_path!==null||!birth(s.created_at)||!positive(s.fork_parent_id)||s.fork_parent_id===s.id||
     fork?.version!==1||fork.source_session_id!==s.fork_parent_id||!birth(fork.created_at)||
     !birth(fork.source_created_at))return;
  return {project:p.id,session:s.id,stamp:JSON.stringify([p.id,p.path,p.created_at,s.id,s.created_at,
    s.fork_parent_id,fork.created_at,fork.source_created_at])};
}

/** A proven empty roster is distinct from a retired or not-yet-read roster. */
export function inheritedRosterReady(owner:InheritedOwner|undefined,proof:string|undefined){
  return !!owner&&owner.stamp===proof;
}

const label=(text:unknown)=>typeof text==="string"
  ? text.slice(0,120).replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g," ").trim() : "";

/** Trust only the raw roster returned from this child's already scoped GET. */
export function inheritedAgents(value:unknown):readonly InheritedAgent[]|null{
  if(!Array.isArray(value)||value.length>MAX_AGENTS)return null;
  const result:InheritedAgent[]=[], seen=new Set<number>();
  for(const row of value){
    if(!object(row))return null;
    const thread=row.agent_id;
    if(!negative(thread)){
      if(row.inherited===true)return null; // malformed historical identity, never alias a live row
      continue;
    }
    if(seen.has(thread)||row.inherited!==true||row.turn_status!=="completed"||
       !(row.status==="done"||row.status==="failed"||row.status==="terminated")||
       row.task_id!==null||row.task_title!==null||row.workflow!==null||
       !(row.turn_id===null||positive(row.turn_id))||
       !(row.created_at===null||row.created_at===undefined||birth(row.created_at))||
       typeof row.message_count!=="number"||!Number.isSafeInteger(row.message_count)||row.message_count<0)return null;
    seen.add(thread);
    if(!row.message_count)continue;
    const name=label(row.name);
    result.push({thread,label:name,status:row.status,
      stamp:JSON.stringify([thread,row.turn_id,row.status,row.created_at??null,row.message_count,name])});
  }
  return result;
}

const historyFlags=["private","is_private","model_only","hidden","is_hidden","internal","local_only","local_pending",
  "synthetic","optimistic","pending","deleted","is_deleted","subagent_wakeup","workflow_wakeup","goal_continuation",
  "scheduled_task_id","scheduled_task_name","wakeup_reason","mailbox","checkpoint"];
function hidden(value:Wire){
  return historyFlags.some(key=>value[key]!=null&&value[key]!==false&&value[key]!==0)||
    (value.visibility!=null&&value.visibility!=="public")||value.scope==="private"||value.source==="private";
}

export function inheritedPagePath(owner:InheritedOwner,agent:InheritedAgent,before:number|null){
  if(!positive(owner.session)||!negative(agent.thread)||(before!==null&&!positive(before)))return;
  const path="/turns/sessions/"+owner.session+"/messages/page?thread_id="+agent.thread+"&limit="+PAGE_LIMIT;
  return before===null?path:path+"&before_id="+before;
}

/** No context padding, HTML, attachments, raw tool output, or active model leaves this projection. */
export function inheritedPage(value:unknown,owner:InheritedOwner,agent:InheritedAgent,
  before:number|null,revision?:number):InheritedPage|null{
  if(!inheritedPagePath(owner,agent,before)||!object(value)||!Array.isArray(value.items)||
     !value.items.length||value.items.length>PAGE_LIMIT||typeof value.has_before!=="boolean"||
     value.has_after!==(before!==null)||typeof value.revision!=="number"||!Number.isSafeInteger(value.revision)||
     value.revision<0||(revision!==undefined&&value.revision!==revision))return null;
  let first=0,last=0,total=0,clipped=false;
  const rows:Array<InheritedPage["rows"][number]>=[];
  for(const raw of value.items){
    if(!object(raw)||!positive(raw.id)||raw.id<=last||(before!==null&&raw.id>=before)||
       raw.session_id!==owner.session||raw.thread_id!==agent.thread||!object(raw.content)||
       raw.content.fork_history!==true)return null;
    if(!first)first=raw.id;
    last=raw.id;
    const content=raw.content;
    if(raw.msg_type!=="text"||(raw.sender_type!=="user"&&raw.sender_type!=="agent")||
       content.thinking!==undefined&&content.thinking!==false&&content.thinking!==null||
       hidden(raw)||hidden(content)||typeof content.text!=="string"||!content.text.trim())continue;
    const cap=Math.min(ROW_LIMIT,TEXT_LIMIT-total);
    if(!cap){clipped=true;continue;}
    const cut=content.text.length>cap;
    const text=content.text.slice(0,cap).replace(/[\ud800-\udbff]$/,"")
      .replace(/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g," ");
    total+=text.length;
    clipped||=cut;
    if(text)rows.push({id:raw.id,sender:raw.sender_type,text,clipped:cut});
  }
  if(value.before_id!==first||value.after_id!==last)return null;
  return {rows,before:value.has_before?first:null,revision:value.revision,clipped};
}
