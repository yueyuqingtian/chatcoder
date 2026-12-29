import {get} from "../../../../client/src/api/client.transport";
export type FacetRow={id:number;label:string;status:string|null};
export type Rows={items:FacetRow[];has_more:boolean;next_cursor?:string|null};
export type Facet="tasks"|"changes"|"subagents";
type Addr={project:number;parent:number;child:number;marks:{project:string;parent:string;child:string}};
export type ChildDetails={session_id:number;tasks:Rows;changes:Rows;subagents:Rows;
 usage:{total:number;source:string;message_count:number;context_window:number}};
const record=(v:unknown):v is Record<string,unknown>=>typeof v==="object"&&v!==null;
const n=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0;
function batch(v:unknown):v is Rows{
 if(!record(v)||!Array.isArray(v.items)||v.items.length>50||typeof v.has_more!=="boolean")return false;
 if(v.has_more?(typeof v.next_cursor!=="string"||!v.next_cursor||v.next_cursor.length>2048||v.items.length!==50):(v.next_cursor!=null))return false;
 let last=Infinity;const seen=new Set<number>();
 return v.items.every((x:unknown)=>{
  if(!record(x)||!n(x.id)||x.id===0||seen.has(x.id)||typeof x.label!=="string"||x.label.length>500||
    (x.status!==null&&typeof x.status!=="string"))return false;
  if(x.id>=last)return false;last=x.id;seen.add(x.id);return true;
 });
}
// 独立快照必须再次核对首次点选的三项创建戳。若取不到数据，不回退到父工作台。
export class ChildScopeLost extends Error {}
export function terminalScopeError(err:unknown):boolean{
 if(err instanceof ChildScopeLost)return true;
 return record(err)&&(err.status===403||err.status===404||(err.status===409&&err.code==="child_scope_changed"));
}
function sameScope(w:Record<string,unknown>,o:Addr){return w.project_id===o.project&&w.parent_session_id===o.parent&&w.session_id===o.child&&
 w.project_created_at===o.marks.project&&w.parent_created_at===o.marks.parent&&w.session_created_at===o.marks.child;}
export async function readInspector(o:Addr,signal:AbortSignal):Promise<ChildDetails>{
 const q=new URLSearchParams({project_id:String(o.project),parent_session_id:String(o.parent),view:"inspector"});
 const j=await get<unknown>("/turns/sessions/"+o.child+"/subsession-history?"+q,signal,"refresh");
 if(!record(j)||j.read_only!==true||!record(j.scope)||!record(j.inspector))throw Error("scope");
 const w=j.scope,i=j.inspector;
 if(!sameScope(w,o)||i.session_id!==o.child)throw new ChildScopeLost();
 if(!batch(i.tasks)||!batch(i.changes)||!batch(i.subagents)||!record(i.usage)||
  !n(i.usage.total)||!n(i.usage.message_count)||!n(i.usage.context_window)||!["est","api_last"].includes(String(i.usage.source)))throw Error("invalid_inspector");
 return i as unknown as ChildDetails;
}

// 分页回执既要与同一实体一致，也要回显发起时的栏目和游标。只读一栏，不重算用量。
export async function readFacet(o:Addr,facet:Facet,cursor:string,signal:AbortSignal):Promise<Rows>{
 const q=new URLSearchParams({project_id:String(o.project),parent_session_id:String(o.parent),view:"inspector-page",facet,cursor});
 const j=await get<unknown>("/turns/sessions/"+o.child+"/subsession-history?"+q,signal,"refresh");
 if(!record(j)||j.read_only!==true||!record(j.scope))throw Error("invalid_page");
 if(!sameScope(j.scope,o))throw new ChildScopeLost();
 if(j.facet!==facet||j.previous_cursor!==cursor||!batch(j.rows))throw Error("invalid_page");
 return j.rows;
}
