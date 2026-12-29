/** 不记录会话正文。页面只接收归档列表、关联项目/主会话和必要的更新动作。 */
type Project = {
  id:number; name:string; path:string; archived:boolean;
  parent_project_id?:number|null; updated_at?:string|null; created_at?:string|null;
};
type Session = {
  id:number; project_id:number|null; title:string|null; status:string;
  last_activity_at?:string|null; has_running?:boolean; workflow_running?:boolean; created_at?:string|null; side_parent_id?:number|null;
};
export type Snapshot = { projects:Project[]; sessions:Session[] };
export type Batch = { project_ids:number[]; session_ids:number[] };
export type Entry = { id:number; project:boolean; key:string; title:string; info:string; search:string };
export type ArchiveScope = {
  scope:string; projects:number; linked_projects:number; main_sessions:number;
  active_main_sessions:number; related_sessions:number;
};
export function checkedArchiveScope(value:ArchiveScope) {
  const counts=value&&[value.projects,value.linked_projects,value.main_sessions,
    value.active_main_sessions,value.related_sessions];
  if(!value||typeof value.scope!=="string"||!(/^[a-f0-9]{64}$/).test(value.scope)
    ||!counts||!counts.every(n=>Number.isSafeInteger(n)&&n>=0)
    ||value.linked_projects>value.projects||value.active_main_sessions>value.main_sessions) {
    throw Error("服务未返回可确认的归档范围。");
  }
  return value;
}
export interface ArchiveHost {
  read():Promise<Snapshot>;
  refresh():Promise<void>;
  restore(row:RestoreItem, access:RestoreAccess):Promise<unknown>;
  readRestore(access:RestoreAccess):Promise<RestoreReadback>;
  watchRestoreScope(invalidate:()=>void):()=>void;
  preview(ids:Batch):Promise<ArchiveScope>;
  purge(ids:Batch, scope:string):Promise<{
    ok:boolean; deleted_projects:number; deleted_sessions:number; compacted:boolean; freed_bytes:number;
  }>;
  open(item:RestoreSession, current:()=>boolean):void;
  relative(time:string):string;
}

export function archiveRows(snapshot: Snapshot, time: ArchiveHost["relative"]) {
  const rows:Entry[] = [];
  const names = new Map<number,string>();
  for (const project of snapshot.projects) {
    const {id,name,path}=project;
    const title=name||path.split(/[\\/]/).filter(Boolean).at(-1)||"项目 "+id;
    names.set(id,title);
    if (project.archived) rows.push({
      id,project:true,key:"p"+id,title,info:path,search:(title+" "+path+" "+id).toLowerCase(),
    });
  }
  for (const session of snapshot.sessions) {
    if (session.status!=="archived") continue;
    const id=session.id;
    const title=session.title||"会话 "+id;
    const project=session.project_id==null?"":names.get(session.project_id);
    const info=[project,session.last_activity_at?"最近活跃 "+time(session.last_activity_at):"会话 "+id].filter(Boolean).join(" · ");
    rows.push({id,project:false,key:"s"+id,title,info,search:(title+" "+id+" "+(project||"")).toLowerCase()});
  }
  return rows;
}

export function archivePlan(snapshot:Snapshot, picked:Entry[]) {
  const ps=new Set<number>(), ss=new Set<number>();
  for (const row of picked) (row.project?ps:ss).add(row.id);
  if (!picked.length) throw Error("所选内容已变化，请重新核对。");
  if (ps.size>2000 || ss.size>5000) throw Error("每次选择最多 2000 个项目和 5000 个会话。");
  const projects=snapshot.projects.filter(p=>ps.has(p.id)||p.parent_project_id!=null&&ps.has(p.parent_project_id));
  const all=new Set(projects.map(p=>p.id));
  const sessions=snapshot.sessions.filter(s=>ss.has(s.id)||s.project_id!=null&&all.has(s.project_id));
  if (projects.filter(p=>ps.has(p.id)&&p.archived).length!==ps.size ||
      sessions.filter(s=>ss.has(s.id)&&s.status==="archived").length!==ss.size) {
    throw Error("选择中有项目或会话已被恢复或移除，请重新核对。");
  }
  if (sessions.some(s=>s.has_running||s.workflow_running)) throw Error("请先停止相关会话中正在运行的任务或工作流。");
  // 标题、归属、状态、可见关联以及活动时间发生变化，都必须重新确认。
  const signature=JSON.stringify([
    projects.sort((a,b)=>a.id-b.id).map(p=>[p.id,p.parent_project_id,p.name,p.path,p.updated_at,p.archived]),
    sessions.sort((a,b)=>a.id-b.id).map(s=>[s.id,s.title,s.project_id,s.status,s.last_activity_at]),
  ]);
  return {
    signature,ids:{project_ids:[...ps].sort((a,b)=>a-b),session_ids:[...ss].sort((a,b)=>a-b)},
    projects:projects.length,linked:projects.length-ps.size,
    sessions:sessions.length,active:sessions.filter(s=>s.status!=="archived").length,
    names:picked.slice(0,3).map(row=>row.title).join("、")+(picked.length>3?"等 "+picked.length+" 项":""),
  };
}

/** 最多三个在途调用。一个失败不打断其他项，之后只刷新一次。 */
export async function restoreRows<T extends {key:string}>(rows:T[], run:(row:T)=>Promise<unknown>, current=()=>true) {
  const failed = new Set<string>();
  let next = 0;
  await Promise.all(Array.from({length:Math.min(3,rows.length)},async()=>{
    while (current() && next<rows.length) {
      const row=rows[next++];
      try { await run(row); } catch { failed.add(row.key); }
    }
  }));
  return failed;
}


export type RestoreProject = {
  project:true; id:number; key:string; created:string; name:string; path:string; parentId:number|null;
};
type ProjectWitness = {path:string; created:string; parentId:number|null};
export type RestoreSession = {
  project:false; id:number; key:string; created:string; title:string|null; projectId:number|null;
  projectOwner?:ProjectWitness;
};
export type RestoreItem = RestoreProject | RestoreSession;
export type RestoreAccess = { current():boolean; signal:AbortSignal };
export type RestoreReadback = { projects?:unknown; sessions?:unknown };

const object = (v:unknown):v is Record<string,unknown> => !!v && typeof v==="object" && !Array.isArray(v);
const positive = (v:unknown):v is number => typeof v==="number" && Number.isSafeInteger(v) && v>0;
const nullableId = (v:unknown):v is number|null => v===null || positive(v);

function restoreIdentity(value:unknown, project:boolean, archived:boolean):RestoreItem|undefined {
  if (!object(value) || !positive(value.id) || typeof value.created_at!=="string" ||
      !value.created_at.trim() || value.created_at.length>128) return;
  const id=value.id, created=value.created_at;
  if (project) {
    if (value.archived!==archived || typeof value.name!=="string" ||
        typeof value.path!=="string" || !value.path.trim() || !nullableId(value.parent_project_id)) return;
    return {project:true,id,key:"p"+id,created,name:value.name,path:value.path,parentId:value.parent_project_id};
  }
  if (value.status!==(archived?"archived":"active") || !nullableId(value.project_id) ||
      value.side_parent_id!==null || (value.title!==null && typeof value.title!=="string")) return;
  return {project:false,id,key:"s"+id,created,title:value.title,projectId:value.project_id};
}

export function sameRestoredItem(expected:RestoreItem,value:unknown) {
  const actual=restoreIdentity(value,expected.project,false);
  if (!actual || actual.id!==expected.id || actual.created!==expected.created) return false;
  if (expected.project && actual.project) return actual.path===expected.path &&
    actual.parentId===expected.parentId && actual.name===expected.name;
  return !expected.project && !actual.project && actual.projectId===expected.projectId && actual.title===expected.title;
}

function indexRows(values:unknown):Map<number,unknown> {
  const index=new Map<number,unknown>();
  if (Array.isArray(values)) for(const value of values) {
    if (object(value) && positive(value.id)) index.set(value.id,index.has(value.id)?null:value);
  }
  return index;
}

function projectMatches(original:ProjectWitness|undefined, projected:unknown) {
  const active=restoreIdentity(projected,true,false);
  return !!original && active?.project===true && active.path===original.path &&
    active.created===original.created && active.parentId===original.parentId;
}
export function canOpenRestoredSession(item:RestoreSession, projects:unknown, sessions:unknown) {
  if (!sameRestoredItem(item,indexRows(sessions).get(item.id))) return false;
  return item.projectId===null || projectMatches(item.projectOwner,indexRows(projects).get(item.projectId));
}

/** Readback visibility and proof are distinct: missing/duplicate rows do not verify a restore. */
export function restoreDisplay(readback:RestoreReadback):Snapshot|undefined {
  const {projects,sessions}=readback;
  const textOrMissing=(v:unknown)=>v==null || typeof v==="string";
  const flagOrMissing=(v:unknown)=>v===undefined || typeof v==="boolean";
  if (!Array.isArray(projects) || !Array.isArray(sessions) ||
      !projects.every(p=>object(p)&&positive(p.id)&&typeof p.name==="string"&&typeof p.path==="string"&&typeof p.archived==="boolean"&&
        (p.parent_project_id===undefined||nullableId(p.parent_project_id))&&textOrMissing(p.updated_at)) ||
      !sessions.every(s=>object(s)&&positive(s.id)&&(s.title===null||typeof s.title==="string")&&
        nullableId(s.project_id)&&typeof s.status==="string"&&textOrMissing(s.last_activity_at)&&
        flagOrMissing(s.has_running)&&flagOrMissing(s.workflow_running)) ||
      new Set(projects.map(p=>p.id)).size!==projects.length || new Set(sessions.map(s=>s.id)).size!==sessions.length) return;
  return {projects,sessions} as Snapshot;
}

type RestoreOps=Pick<ArchiveHost,"restore"|"readRestore">;
let restoreLane:Promise<unknown>|undefined;
export function verifyArchiveRestores(snapshot:Snapshot,picked:Entry[],host:RestoreOps,access:RestoreAccess) {
  const begin=()=>verifyRestoreBatch(snapshot,picked,host,access);
  // Closing and reopening the page does not release old on-wire PATCHes.
  // A new lease waits instead of adding another three in the same renderer.
  const batch=restoreLane?restoreLane.then(begin,begin):begin();
  restoreLane=batch;
  const release=()=>{if(restoreLane===batch)restoreLane=undefined;};
  void batch.then(release,release);
  return batch;
}

async function verifyRestoreBatch(snapshot:Snapshot,picked:Entry[],host:RestoreOps,access:RestoreAccess) {
  if (!access.current()) return;
  const byKind={project:indexRows(snapshot.projects),session:indexRows(snapshot.sessions)};
  const plan=new Map<string,RestoreItem>(), unknown=new Set<string>(), repeated=new Set<string>();
  for (const row of picked) {
    if (unknown.has(row.key)) { repeated.add(row.key); continue; }
    unknown.add(row.key);
    if (!positive(row.id) || row.key!==(row.project?"p":"s")+row.id) continue;
    const item=restoreIdentity(byKind[row.project?"project":"session"].get(row.id),row.project,true);
    if (!item) continue;
    if (!item.project && item.projectId!==null) {
      const parent=byKind.project.get(item.projectId);
      const original=object(parent)&&typeof parent.archived==="boolean"
        ? restoreIdentity(parent,true,parent.archived) : undefined;
      if (original?.project) item.projectOwner={path:original.path,created:original.created,parentId:original.parentId};
    }
    plan.set(row.key,item);
  }
  for (const key of repeated) plan.delete(key);
  const receipts=new Map<string,RestoreItem>();
  await restoreRows([...plan.values()],async item=>{
    const receipt=await host.restore(item,access);
    if (access.current() && sameRestoredItem(item,receipt)) receipts.set(item.key,item);
  },access.current);
  if (!access.current()) return;
  let readback:RestoreReadback={};
  try { readback=await host.readRestore(access); } catch { /* no mutation retry */ }
  if (!access.current()) return;
  const confirmed=new Map<string,RestoreItem>(), openable=new Set<string>();
  const freshProjects=indexRows(readback.projects),freshSessions=indexRows(readback.sessions);
  for (const [key,item] of receipts) {
    const actual=(item.project?freshProjects:freshSessions).get(item.id);
    if (sameRestoredItem(item,actual)) {
      confirmed.set(key,item);
      unknown.delete(key);
      if (!item.project && (item.projectId===null || projectMatches(item.projectOwner,freshProjects.get(item.projectId)))) {
        openable.add(key);
      }
    }
  }
  return {confirmed,unknown,openable,display:restoreDisplay(readback)};
}

export function released(bytes:number) {
  if (!(bytes>0)) return "";
  const unit = bytes>=1024**3?"GB":bytes>=1024**2?"MB":"KB";
  const size = unit==="GB"?1024**3:unit==="MB"?1024**2:1024;
  return " · 释放 "+Math.max(0.1,Number((bytes/size).toFixed(1)))+" "+unit;
}
