/** Only scope-bound, already accepted transcript history can contribute to the workbench's read-only reference list. */
import type { MessageOut, ProjectOut, SessionOut, TurnOut } from "@chatcoder/shared";

export type LoadedReferenceKind="skill"|"plugin"|"connector";
type Name=Readonly<{name:string;kind:LoadedReferenceKind}>;
type Count=Readonly<Name&{count:number}>;
export type LoadedReferenceView=Readonly<{
  status:"unavailable"|"partial"|"loaded";
  entries:readonly Count[];
}>;
export const noLoadedReferenceView:LoadedReferenceView=Object.freeze({status:"unavailable",entries:Object.freeze([])});
const maxCohort=4096,maxRows=512,maxRefs=32,maxNames=96,maxPage=512;
const plainLabel=/^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} _·()（）\-]{0,95}$/u;
const ordinaryTurns=new Set(["running","awaiting_confirmation","completed","failed","cancelled","interrupted"]);

type Owner=Readonly<{
  project:number; session:number; path:string; projectCreated:string; sessionCreated:string;
}>;
type IDs=Readonly<{projectId:number|null;sessionId:number|null}>;
const object=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==="object"&&!Array.isArray(x);
const id=(x:unknown):x is number=>typeof x==="number"&&Number.isSafeInteger(x)&&x>0;
const birth=(x:unknown):x is string=>typeof x==="string"&&x.length<=128&&!!x.trim();
function one<T extends {id:number}>(rows:readonly T[],wanted:number):T|undefined {
  let result:T|undefined;
  for(const row of rows){
    if(row.id!==wanted)continue;
    if(result)return;
    result=row;
  }
  return result;
}
export function loadedReferenceOwner(scope:IDs,projects:readonly ProjectOut[],sessions:readonly SessionOut[]):Owner|undefined {
  const {projectId,sessionId}=scope;
  if(!id(projectId)||!id(sessionId))return;
  const project=one(projects,projectId), session=one(sessions,sessionId);
  if(!project||project.archived!==false||typeof project.path!=="string"||!project.path.trim()||
      !birth(project.created_at)||!session||session.project_id!==projectId||session.status!=="active"||
      session.side_parent_id!==null||session.side_kind!==null||!birth(session.created_at))return;
  return {project:projectId,session:sessionId,path:project.path,
    projectCreated:project.created_at,sessionCreated:session.created_at};
}
export function sameLoadedReferenceOwner(a:Owner|undefined,b:Owner|undefined){
  return a===b||!!a&&!!b&&a.project===b.project&&a.session===b.session&&a.path===b.path&&
    a.projectCreated===b.projectCreated&&a.sessionCreated===b.sessionCreated;
}

// A true (or unusual non-boolean) private/system flag is not an ordinary
// message. Explicit absent/null/false markers remain compatible with old rows.
const privateFlags=[
  "private","is_private","model_only","hidden","is_hidden","local_only","local_pending",
  "synthetic","optimistic","pending","deleted","is_deleted","fork_history",
  "subagent_wakeup","workflow_wakeup","goal_continuation","scheduled_task_id","scheduled_task_name","wakeup_reason",
];
function nonPublic(o:Record<string,unknown>){
  return privateFlags.some(k=>o[k]!=null&&o[k]!==false) ||
    (o.visibility!=null&&o.visibility!=="public") || o.scope==="private" || o.source==="private";
}
function ordinaryRow(v:unknown,session:number):v is MessageOut {
  return object(v)&&id(v.id)&&v.session_id===session&&v.thread_id===null&&id(v.turn_id)&&
    v.sender_type==="user"&&v.msg_type==="text"&&birth(v.created_at)&&!nonPublic(v)&&
    object(v.content)&&typeof v.content.text==="string"&&v.content.thinking!==true&&!nonPublic(v.content);
}
function innerName(ref:unknown):Name|undefined {
  if(!object(ref)||nonPublic(ref))return;
  const kind=ref.kind==="skill"||ref.kind==="plugin"?ref.kind:ref.kind==="mcp"?"connector":undefined;
  if(!kind||typeof ref.value!=="string"||!ref.value||typeof ref.label!=="string"||!plainLabel.test(ref.label))return;
  // An explicit human label is the only displayable string. No value
  // fallback, filesystem path, URI, handle or current installation lookup.
  const name=ref.label.trim();
  return name?{kind,name}:undefined;
}
function names(message:MessageOut){
  const refs=message.content.refs;
  const picked=new Map<string,Name>();
  let clipped=refs!=null&&(!Array.isArray(refs)||refs.length>maxRefs);
  if(Array.isArray(refs)){
    for(const value of refs.slice(0,maxRefs)){
      if(!object(value)){clipped=true;continue;}
      if(nonPublic(value)||!(value.kind==="skill"||value.kind==="plugin"||value.kind==="mcp"))continue;
      const name=innerName(value);
      if(name)picked.set(name.kind+"\0"+name.name,name);
      else clipped=true;
    }
  }
  const labels=[...picked.values()];
  return {labels,clipped,key:JSON.stringify([message.id,message.turn_id,message.created_at,clipped,labels])};
}

function turnMark(turn:TurnOut){
  return JSON.stringify([turn.id,turn.session_id,turn.user_message_id,turn.status,turn.inherited]);
}

export function loadedReferenceProof(){
  let owner:Owner|undefined, epoch=0;
  let saved=new WeakMap<MessageOut,string>(), verifiedTurns=new WeakMap<TurnOut,string>(), ambiguous=false;
  function reset(next?:Owner){
    owner=next;
    epoch++;
    saved=new WeakMap();
    verifiedTurns=new WeakMap();
    ambiguous=false;
  }
  function current(scope:Owner|undefined){
    return !!scope&&!!owner&&sameLoadedReferenceOwner(owner,scope);
  }
  function invalidateAmbiguous(){
    ambiguous=true;
    saved=new WeakMap();
    verifiedTurns=new WeakMap();
  }
  function note(scope:Owner,items:readonly MessageOut[]){
    if(!current(scope)||!Array.isArray(items)||ambiguous)return;
    // A later malformed page cannot leave proof behind on a previous
    // object with the same ID, even if the transcript reduces duplicates.
    const ids=new Set<number>();
    if(items.length>maxPage){invalidateAmbiguous();return;}
    for(const row of items)if(row?.session_id===scope.session&&id(row.id)){
      if(ids.has(row.id)){invalidateAmbiguous();return;}
      ids.add(row.id);
    }
    for(const row of items)if(ordinaryRow(row,scope.session))saved.set(row,names(row).key);
  }
  function noteTurns(scope:Owner,turns:readonly TurnOut[]){
    if(!current(scope)||!Array.isArray(turns)||ambiguous)return;
    const ids=new Set<number>();
    if(turns.length>maxPage){invalidateAmbiguous();return;}
    for(const turn of turns)if(turn?.session_id===scope.session&&id(turn.id)){
      if(ids.has(turn.id)){invalidateAmbiguous();return;}
      ids.add(turn.id);
    }
    for(const turn of turns)if(turn?.session_id===scope.session&&id(turn.id)&&id(turn.user_message_id)&&
        turn.inherited===false&&ordinaryTurns.has(turn.status))verifiedTurns.set(turn,turnMark(turn));
  }
  return {
    reset,
    // Bind when the existing REST request starts, not when its result arrives.
    begin(scope:Owner|undefined){
      if(!scope||!current(scope))return;
      const ticket=epoch;
      return (items?:readonly MessageOut[],turns?:readonly TurnOut[])=>{
        if(ticket!==epoch||!current(scope))return;
        if(items)note(scope,items);
        if(turns)noteTurns(scope,turns);
      };
    },
    read(scope:Owner|undefined, visible:readonly MessageOut[], turns:readonly TurnOut[], windowPartial:boolean):LoadedReferenceView {
      if(!scope||!current(scope))return noLoadedReferenceView;
      if(ambiguous||visible.length>maxCohort||turns.length>maxCohort)return {status:"partial",entries:[]};
      const turnById=new Map<number,TurnOut|null>(), ids=new Map<number,number>();
      for(const turn of turns)if(turn?.session_id===scope.session&&id(turn.id))
        turnById.set(turn.id,turnById.has(turn.id)?null:turn);
      for(const row of visible)if(row?.session_id===scope.session&&id(row.id))
        ids.set(row.id,(ids.get(row.id)??0)+1);
      let observed=false,partial=windowPartial||visible.length>maxRows;
      const totals=new Map<string,{kind:LoadedReferenceKind;name:string;count:number}>();
      for(const row of visible.slice(-maxRows)){
        if(!ordinaryRow(row,scope.session))continue;
        const turn=turnById.get(row.turn_id!);
        if (turn?.status==="rolled_back" || turn?.inherited===true)continue;
        if(!turn||turn.inherited!==false||turn.user_message_id!==row.id||!ordinaryTurns.has(turn.status)||
            ids.get(row.id)!==1||verifiedTurns.get(turn)!==turnMark(turn)){partial=true;continue;}
        const stamp=saved.get(row);
        if(!stamp){partial=true;continue;}
        const value=names(row);
        if(value.key!==stamp){partial=true;continue;}
        observed=true;partial||=value.clipped;
        for(const name of value.labels){
          const key=name.kind+"\0"+name.name, prior=totals.get(key);
          if(prior){prior.count++;continue;}
          if(totals.size<maxNames)totals.set(key,{...name,count:1});
          else partial=true;
        }
      }
      // An empty result without a verified ordinary row is not evidence of
      // no references (e.g. only live traffic or a historical padding row).
      if(!observed)return noLoadedReferenceView;
      return {status:partial?"partial":"loaded",entries:[...totals.values()]};
    },
  };
}

/** Private per-renderer port; it has no workspace API or transferable capability. */
type Reader=(owner:IDs)=>LoadedReferenceView;
const readers=new WeakMap<object,Reader>();
export function registerLoadedReferenceReader(scope:object, reader:Reader){
  readers.set(scope,reader);
  return ()=>{if(readers.get(scope)===reader)readers.delete(scope);};
}
export function readLoadedReferenceView(scope:object, owner:IDs){
  return readers.get(scope)?.(owner)??noLoadedReferenceView;
}
