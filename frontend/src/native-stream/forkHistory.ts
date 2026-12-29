import type {SessionOut} from "@chatcoder/shared";

export type ForkOwner={id:number;projectId:number;parentId:number};
export type ForkKind="tasks"|"workflows"|"nodes";
export type ForkItem={id:number;title:string;status:string|null;workflowTitle?:string};
export type ForkCatalog=Readonly<Record<ForkKind,readonly ForkItem[]>>;
type Wire=Record<string,unknown>;
const bound=12000;
const statusCodes=new Set(["pending","queued","ready","running","in_progress","awaiting_confirmation",
  "needs_review","waiting","waiting_approval","paused","blocked","skipped","done","completed",
  "failed","cancelled","interrupted","terminated","draft","archived","superseded","succeeded"]);
const positive=(x:unknown):x is number=>typeof x==="number"&&Number.isSafeInteger(x)&&x>0;
const historical=(x:unknown):x is number=>typeof x==="number"&&Number.isSafeInteger(x)&&x<0;
const object=(x:unknown):x is Wire=>!!x&&typeof x==="object"&&!Array.isArray(x);
function text(x:unknown){
  return typeof x==="string"?x.slice(0,240).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g," ").trim():"";
}

/** A lazy history read can only be attached to the currently selected, known branch. */
export function forkHistoryOwner(row:SessionOut|undefined,projectId:number|null):ForkOwner|undefined{
  if(!row||!positive(projectId)||!positive(row.id)||row.project_id!==projectId||row.status!=="active"||
     row.side_parent_id!=null||row.side_kind!=null||!positive(row.fork_parent_id)||row.fork_parent_id===row.id||
     row.fork_info?.version!==1||row.fork_info.source_session_id!==row.fork_parent_id)return;
  return {id:row.id,projectId,parentId:row.fork_parent_id};
}
export function sameForkOwner(lhs:ForkOwner|undefined,rhs:ForkOwner|undefined){
  return !!lhs&&!!rhs&&lhs.id===rhs.id&&lhs.projectId===rhs.projectId&&lhs.parentId===rhs.parentId;
}
function list(raw:Wire,name:ForkKind):readonly unknown[]{
  const value=raw[name];
  // {} is returned for a missing snapshot. It is not an empty, verified historical catalog.
  if(!Array.isArray(value))throw Error("unverified-snapshot");
  if(value.length>bound)throw Error("oversize-snapshot");
  return value;
}

/** Keep a compact text projection only; file snapshots, notes, tools, args and outputs are not rendered or retained. */
export function projectForkHistory(value:unknown,sessionId:number):ForkCatalog{
  if(!positive(sessionId)||!object(value))throw Error("unverified-snapshot");
  function clean(kind:ForkKind,accept:(row:Wire)=>boolean,toExtras?:(row:Wire)=>Partial<ForkItem>){
    const seen=new Set<number>();
    const rows:ForkItem[]=[];
    for(const row of list(value as Wire,kind)){
      if(!object(row)||!historical(row.id)||seen.has(row.id)||!accept(row))throw Error("unverified-snapshot");
      seen.add(row.id);
      if(kind==="tasks"&&(row.is_hidden===true||row.is_hidden===1))continue;
      rows.push({id:row.id,title:text(row.title),status:typeof row.status==="string"&&statusCodes.has(row.status)?row.status:null,
        ...toExtras?.(row)});
    }
    return rows;
  }
  const tasks=clean("tasks",r=>r.session_id===sessionId&&positive(r.turn_id));
  const workflows=clean("workflows",r=>r.session_id===sessionId&&positive(r.origin_turn_id));
  const parents=new Map(workflows.map(r=>[r.id,r.title]));
  const nodes=clean("nodes",r=>historical(r.run_id)&&parents.has(r.run_id)&&
    (r.session_id==null||r.session_id===sessionId),r=>({workflowTitle:parents.get(r.run_id as number)}));
  return {tasks,workflows,nodes};
}

