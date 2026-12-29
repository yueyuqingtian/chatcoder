import {ref,shallowRef} from "vue";
import {readChildPage,type ChildLine} from "./childHistorySurface";
import type {NativeScope} from "../../native/scope";

type Mark={project:string;parent:string;child:string};
type Owner={marks:Mark;parent:number;child:number;project:number;originProject:number|null;originSession:number|null;route:string};
type Line=ChildLine;
const safe=(v:number)=>Number.isSafeInteger(v)&&v>0;
function build(s:NativeScope){
 const owner=shallowRef<Owner|null>(null),lines=shallowRef<Line[]>([]),title=ref(""),status=ref<"loading"|"ready"|"error">("loading");
 const cursor=ref<number|null>(null),paging=ref(false),failedPage=ref(false);
 let turn=0,abort:AbortController|undefined;let snapshot:Parameters<typeof readChildPage>[3];
 const details=ref(false),maximized=ref(false),tab=ref<"tasks"|"usage"|"changes"|"subagents">("tasks");
 function toggleDetails(){if(!owner.value||status.value!=="ready")return;details.value=!details.value;maximized.value=false;}
 function closeDetails(){details.value=false;maximized.value=false;}
 const bucketKey=(o:Owner)=>JSON.stringify([o.project,o.marks.project,o.parent,o.marks.parent,o.child,o.marks.child]);
 const buckets=new Map<string,{open:boolean;tab:typeof tab.value;full:boolean}>();
 function remember(){const o=owner.value;if(!o||!snapshot)return;
  const key=bucketKey(o);buckets.delete(key);buckets.set(key,{open:details.value,tab:tab.value,full:maximized.value});
  if(buckets.size>64){const oldest=buckets.keys().next().value;if(oldest!==undefined)buckets.delete(oldest);}
 }
 // 只记本窗实体的展示偏好；从不保存正文或授权。不同子实体与父栏的状态完全分开。
 function restore(o:Owner){const b=buckets.get(bucketKey(o));details.value=b?.open??false;tab.value=b?.tab??"tasks";maximized.value=!!b?.open&&!!b.full;}
 const trail=shallowRef<Owner[]>([]),position=ref(-1);
 function reset(){remember();snapshot=undefined;++turn;abort?.abort();abort=undefined;owner.value=null;lines.value=[];title.value="";cursor.value=null;paging.value=false;failedPage.value=false;}
 function live(o:Owner){
  return o===owner.value&&s.projectId===o.originProject&&s.sessionId===o.originSession&&s.route===o.route&&
   s.projects.some(p=>p.id===o.project&&!p.archived&&p.created_at===o.marks.project)&&s.sessions.some(p=>p.id===o.parent&&p.created_at===o.marks.parent&&p.project_id===o.project&&p.status==="active"&&!p.side_kind&&p.side_parent_id==null);
 }
 // 旧请求仅在同一被选实体仍活跃时才可撤销其只读快照，不能关闭别的子对象或影响父草稿。
 function invalidate(o:Owner){if(!live(o))return;abort?.abort();++turn;snapshot=undefined;
   lines.value=[];title.value="";cursor.value=null;paging.value=false;failedPage.value=false;
   closeDetails();status.value="error";}
 function clear(){reset();closeDetails();trail.value=[];position.value=-1;}
 const originIsLive=(o:Owner)=>s.route===o.route&&s.sessionId===o.originSession&&s.projectId===o.originProject;
 async function read(o:Owner,seq:number,before?:number){
  const result=await readChildPage(o,abort?.signal,before,snapshot);
  if(!live(o)||seq!==turn)return;
  if(o.marks.project!==result.scope.project_created_at||o.marks.parent!==result.scope.parent_created_at||o.marks.child!==result.scope.session_created_at)throw Error("replaced_entity");
  if(!snapshot)restore(o);
  snapshot={witness:result.scope,revision:result.revision};
  const seen=new Map<number,Line>();for(const line of [...result.lines,...lines.value])seen.set(line.id,line);
  lines.value=[...seen.values()].sort((x,y)=>x.id-y.id);cursor.value=result.cursor;
  title.value=result.title;status.value="ready";
 }
 // 历史地址使用工作台自己的前进/后退栈；不冒充可发送的 sessionId，也不改浏览器 URL。
 function show(o:Owner){
  reset();closeDetails();tab.value="tasks";owner.value=o;if(!live(o)){clear();return;}
  abort=new AbortController();const seq=turn;status.value="loading";
  void read(o,seq).catch(()=>{if(live(o)&&seq===turn){lines.value=[];title.value="";status.value="error";}});
 }
 function open(parent:number,child:number,project:number,childCreated?:string|null){
  if(!safe(parent)||!safe(child)||!safe(project)||parent===child||!["home","chat"].includes(s.route))return;
  const pr=s.projects.find(x=>x.id===project&&!x.archived);
  const ps=s.sessions.find(x=>x.id===parent&&x.project_id===project&&!x.side_kind&&x.side_parent_id==null);
  if(!pr||!ps||!pr.created_at||!ps.created_at||!childCreated)return;
  const o:Owner={parent,child,project,marks:{project:pr.created_at,parent:ps.created_at,child:childCreated},
   originProject:s.projectId,originSession:s.sessionId,route:s.route};
  if(owner.value&&bucketKey(owner.value)===bucketKey(o)&&status.value!=="error")return;
  const list=trail.value.length&&originIsLive(trail.value[0])?trail.value.slice(0,position.value+1):[];
  if(!owner.value){closeDetails();tab.value="tasks";}
  trail.value=[...list,o].slice(-64);position.value=trail.value.length-1;show(o);
 }
 function canMove(step:-1|1){const i=position.value+step;
  return !!trail.value.length&&originIsLive(trail.value[0])&&i>=-1&&i<trail.value.length;}
 function move(step:-1|1){if(!canMove(step))return;
  position.value+=step;const next=trail.value[position.value];if(next)show(next);else reset();
 }
 function more(){const o=owner.value,before=cursor.value;if(!o||!before||paging.value||!live(o))return;
  const seq=turn;paging.value=true;failedPage.value=false;void read(o,seq,before).catch(()=>{if(live(o)&&seq===turn){lines.value=[];title.value="";cursor.value=null;status.value="error";failedPage.value=true;}})
  .finally(()=>{if(live(o)&&seq===turn)paging.value=false;});
 }
 return {owner,title,lines,status,cursor,paging,failedPage,live,open,more,invalidate,clear,canMove,move,details,maximized,tab,toggleDetails,closeDetails};
}
const ports=new WeakMap<NativeScope,ReturnType<typeof build>>();
// 私有只读显示端口，与 scope.sessionId、主会话列表、可发送会话身份完全分离。
export function historyPort(s:NativeScope){let p=ports.get(s);if(!p){p=build(s);ports.set(s,p);}return p;}
