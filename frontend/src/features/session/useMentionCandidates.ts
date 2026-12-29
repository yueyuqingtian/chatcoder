import {computed, onBeforeUnmount, ref, shallowRef, watch} from "vue";
import type {NativeScope} from "../../native/scope";
import {mentionPort} from "../../ports/mentionPort";
import {referencePath} from "../../native/references";
import {sessionChoice, type SessionChoice} from "../../core/sessionReference";

type Category="all"|"session"|"file";
type SessionRow=SessionChoice & {raw:unknown; date:string; side:boolean};
type FileRow={kind:"file"|"dir";value:string;label:string};
export type MentionRow=SessionRow|FileRow;
export function useMentionCandidates(scope:NativeScope,priorityPaths:()=>string[]){
  const category=ref<Category>("all"),archived=ref(false),allProjects=ref(false);
  const query=ref<string|null>(null);
  const sessions=shallowRef<SessionRow[]>([]),files=shallowRef<FileRow[]>([]);
  const cursor=ref<string|null>(null),take=ref(20),moreFiles=ref(false);
  const sessionPending=ref(false),filePending=ref(false),sessionError=ref(false),fileError=ref(false);
  const visibleSessions=computed(()=>category.value==="file"?[]:sessions.value.slice(0,category.value==="all"?(files.value.length||filePending.value?2:6):undefined));
  const visibleFiles=computed(()=>category.value==="session"?[]:files.value.slice(0,category.value==="all"?(sessions.value.length||sessionPending.value?3:6):take.value));
  const items=computed<MentionRow[]>(()=>[...visibleSessions.value,...visibleFiles.value]);
  let sessionRequest:AbortController|undefined,fileRequest:AbortController|undefined;
  let timer:number|undefined;
  // plan-20261229-at-mentions：仅短暂复用本工作区空查询的路径，切换时立即丢弃，不缓存正文。
  let recent:{time:number;rows:FileRow[];more:boolean}|undefined;
  function cancel(){
    clearTimeout(timer);
    sessionRequest?.abort();fileRequest?.abort();
    sessionPending.value=filePending.value=false;
  }
  function reset(){
    cancel();cursor.value=null;take.value=20;moreFiles.value=false;
    sessions.value=[];files.value=[];sessionError.value=fileError.value=false;
  }
  function close(){
    query.value=null;reset();category.value="all";allProjects.value=archived.value=false;
  }
  watch([()=>scope.route,()=>scope.projectId,()=>scope.sessionId,()=>scope.sessions.find(s=>s.id===scope.sessionId)?.worktree_path,()=>scope.projects.find(x=>x.id===scope.projectId)?.path],()=>{
    recent=undefined;close();
  },{flush:"sync"});
  onBeforeUnmount(cancel);
  async function loadSessions(next=false){
    const project=scope.projectId,source=scope.sessionId,q=query.value;
    if(!project||q===null||category.value==="file")return;
    sessionRequest?.abort();
    const ac=sessionRequest=new AbortController(),previous=next?cursor.value:null;
    const filters={allProjects:allProjects.value,archived:archived.value};
    sessionPending.value=true;sessionError.value=false;
    try{
      const page=await mentionPort.sessions({project_id:project,current_session_id:source??undefined,query:q,
        all_projects:filters.allProjects,include_archived:filters.archived,cursor:previous??undefined,limit:20},ac.signal);
      if(ac.signal.aborted)return;
      const map=new Map((next?sessions.value:[]).map(r=>[r.value,r]));
      for(const raw of page.items){
        const choice=sessionChoice(raw,project,source,filters);
        if(choice)map.set(choice.value,{...choice,raw,date:raw.last_activity_at?.slice(0,10)??"",side:!!raw.side_parent_id});
      }
      sessions.value=[...map.values()];
      cursor.value=page.next_cursor!==previous?page.next_cursor:null;
    }catch{if(!ac.signal.aborted)sessionError.value=true;}
    finally{if(!ac.signal.aborted)sessionPending.value=false;}
  }
  async function loadFiles(){
    const project=scope.projectId,source=scope.sessionId,q=query.value;
    if(!project||q===null||category.value==="session")return;
    fileRequest?.abort();
    const ac=fileRequest=new AbortController();
    filePending.value=true;fileError.value=false;
    try{
      const paths=await mentionPort.paths(project,source,q,Math.min(500,take.value+1),ac.signal);
      if(ac.signal.aborted)return;
      const rows:FileRow[]=[];
      for(const raw of new Set(paths)){
        const dir=raw.endsWith("/"),value=referencePath(dir?raw.slice(0,-1):raw);
        if(value)rows.push({kind:dir?"dir":"file",value,label:value.split("/").at(-1)!});
      }
      // 仅在项目查询已核准的结果内提升当前预览和最近使用过的文件，不把过时路径加入候选。
      const preferred=priorityPaths();
      const rank=(r:FileRow)=>{
        const lower=r.label.toLowerCase();
        if(q)return lower===q.toLowerCase()?0:lower.startsWith(q.toLowerCase())?1:2;
        const at=preferred.indexOf(r.value);
        return at>=0?at:preferred.length+(r.value.includes("/")?2:r.label.startsWith(".")?1:0);
      };
      rows.sort((a,b)=>rank(a)-rank(b));
      files.value=rows;moreFiles.value=rows.length>take.value;
      if(!q&&take.value===20)recent={time:Date.now(),rows,more:moreFiles.value};
    }catch{if(!ac.signal.aborted)fileError.value=true;}
    finally{if(!ac.signal.aborted)filePending.value=false;}
  }
  function search(q:string){
    if(q===query.value)return;
    query.value=q;reset();
    sessionPending.value=category.value!=="file";filePending.value=category.value!=="session";
    if(!q&&recent&&Date.now()-recent.time<5000){
      files.value=recent.rows;moreFiles.value=recent.more;
    }
    timer=window.setTimeout(()=>{void loadSessions();void loadFiles();},q?180:0);
  }
  function select(v:Category){
    if(v===category.value)return;
    category.value=v;
    if(v==="file"){sessionRequest?.abort();sessionPending.value=false;}
    else if(!sessions.value.length&&!sessionPending.value)void loadSessions();
    if(v==="session"){fileRequest?.abort();filePending.value=false;}
    else if(!files.value.length&&!filePending.value)void loadFiles();
  }
  function filters(all:boolean,archive:boolean){
    allProjects.value=all;archived.value=archive;
    sessions.value=[];cursor.value=null;void loadSessions();
  }
  function nextFiles(){
    if(category.value==="all")return select("file");
    if(!filePending.value&&moreFiles.value){take.value=Math.min(take.value+20,500);void loadFiles();}
  }
  function nextSessions(){
    if(category.value==="all")return select("session");
    if(!sessionPending.value&&cursor.value)void loadSessions(true);
  }
  return {items,query,cursor,category,archived,allProjects,visibleSessions,visibleFiles,sessionPending,filePending,
    sessionError,fileError,select,filters,search,close,loadSessions,loadFiles,nextFiles,nextSessions,
    hasSessions:computed(()=>!!cursor.value||sessions.value.length>visibleSessions.value.length),
    hasFiles:computed(()=>moreFiles.value||files.value.length>visibleFiles.value.length),
    capped:computed(()=>take.value===500&&files.value.length>=500)};
}
