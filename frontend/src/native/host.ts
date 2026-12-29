/** 主工作区只有一个 Vue 状态所有者。网络连接、权限、取消、草稿不下放给外部插件。 */
import { shallowReactive,shallowRef,ref,watch,onMounted,onBeforeUnmount } from "vue";
import { api,type SessionOut } from "../../../client/src/api/client";
import { readBatch } from "./readBatch";
import { get } from "../../../client/src/api/client.transport";
import { translate } from "../../../client/src/store/locale";
import { getPetEventsPort,getProjectSourcePort,invalidateWorkflowView,suggestWorkbenchSession } from "../ports/hostPort";
import type { NativeModel,NativeRoute,NativeScope,ThemeChoice,NativeSessionReader } from "./scope";
import { useConversation } from "./conversation";
import { nativeProfileState } from "./profile";
import { useGlobalFeed } from "./global";

export type NavSnapshot={
  readonly epoch:number;
  readonly route:NativeRoute;
  readonly projectId:number|null;
  readonly sessionId:number|null;
  readonly modelId:number|null;
  readonly panel:string;
  readonly full:boolean;
};

function listNativeModels(s:NativeScope){
  return s.profile?.checkModels?get<NativeModel[]>("/models?desktop=1"):api.listModels();
}

export function stored(k:string,otherwise=""){
  try{return localStorage.getItem(k)??otherwise;}catch{return otherwise;}
}
export function persist(k:string,v:string){
  try{localStorage.setItem(k,v);}catch{/* 当前窗口内偏好仍有效 */}
}
function prefs(){
  try{const p=JSON.parse(stored("chatcoder.ui-prefs","{}"));return p&&typeof p==="object"?p:{};}catch{return {};}
}
function theme():ThemeChoice{
  const raw=stored("chatcoder.theme");
  return raw==="light"||raw==="dark"?raw:"system";
}
const routes:NativeRoute[]=["home","chat","settings","market","collaboration","scheduled","archive"];

export function useNativeHost(){
  const listeners=new Set<NativeSessionReader>();
  const drawer=ref(false);
  const sidebarHidden=ref(stored("chatcoder.native.left-hidden")==="true");
  const toast=ref("");
  const system=matchMedia("(prefers-color-scheme: dark)");
  let notice=0,generation=0;
  let history:number[]=[];
  // 只保留首次进入设置的来源；设置内换页不覆盖，主动新建/选中会话后绝不再跳回旧项目。
  let origin:{route:NativeRoute;session:number|null;project:number|null;panel:string;full:boolean}|undefined;
  let modelRevision=0,focusIntent=0,confirmedSessions=0,choosingInitial=false,navEpoch=0;
  const cursor=ref(-1);
  const navSnapshot=shallowRef<NavSnapshot>({epoch:0,route:"home",projectId:null,sessionId:null,modelId:null,panel:"",full:false});
  function publishNavSnapshot(){
    navSnapshot.value=Object.freeze({
      epoch:++navEpoch,route:scope.route,projectId:scope.projectId,
      sessionId:scope.sessionId,modelId:scope.modelId,panel:scope.panel,full:scope.full,
    });
  }
  const projectSource=getProjectSourcePort();
  const petEvents=getPetEventsPort();
  const isEn=prefs().language==="en";
  // 启动与“桌宠唤回 → 立即刷新”共用一次宿主握手。旧回执不能让桌面版退回无能力约束的模型接口。
  const capabilities=nativeProfileState();
  const scope:NativeScope=shallowReactive({
    projects:[],sessions:[],models:[],projectId:null,sessionId:null,modelId:null,loading:true,
    profile:undefined,profileState:"pending",
    route:"home",settingsTab:"general",panel:"",full:false,commands:false,
    language:isEn?"en":"zh",theme:theme(),
    t:(key:string,values?:Record<string,string|number>)=>translate(key,scope.language,values),
    setLanguage(language){
      scope.language=language;
      persist("chatcoder.ui-prefs",JSON.stringify({...prefs(),language}));
      updateDocument();
    },
    setTheme(value){
      scope.theme=value;
      persist("chatcoder.theme",value);
      updateDocument();
    },
    selectSession(id:number){select(id,true);},
    afterArchive(id:number){
      // 与归档前的历史保持同一相对次序。不可恢复到已经归档的记录，也不能跳离后来打开的页面。
      if(!Number.isSafeInteger(id)||id<=0)return;
      const owner=scope.sessionId===id;
      scope.sessions=scope.sessions.filter(row=>row.id!==id&&row.side_parent_id!==id);
      const alive=new Set(scope.sessions.map(x=>x.id));
      const kept:number[]=[];
      let pos=-1;
      for(let i=0;i<history.length;i++){
        const value=history[i];
        if(!alive.has(value))continue;
        if(kept.at(-1)!==value)kept.push(value);
        if(i<=cursor.value)pos=kept.length-1;
      }
      history=kept;
      cursor.value=pos;
      if(!owner)return;
      if(scope.route!=="chat"){scope.sessionId=null;publishNavSnapshot();return;}
      if(pos>=0)select(kept[pos],false);else scope.newChat();
    },
    selectProject(id:number){
      if(!scope.projects.some(p=>p.id===id))return;
      scope.projectId=id;
      persist("chatcoder.native.project",String(id));
      scope.newChat();
    },
    newChat(){
      ++focusIntent;
      origin=undefined;
      scope.sessionId=null;
      scope.route="home";
      scope.full=false;scope.panel="";
      publishNavSnapshot();
      dismiss();
      requestAnimationFrame(()=>window.dispatchEvent(new Event("chatcoder:focus-composer")));
    },
    leaveSettings(){
      if(scope.route!=="settings")return;
      const prev=origin;
      origin=undefined;
      const valid=prev&&prev.route!=="settings"&&scope.sessionId===prev.session&&scope.projectId===prev.project;
      if(!valid){scope.navigate("workspace");return;}
      scope.route=prev.route;
      scope.panel=prev.panel;
      scope.full=!!prev.panel&&prev.full;
      publishNavSnapshot();
      dismiss();
    },
    navigate(route:string){
      ++focusIntent;
      if(route==="workspace")route=scope.sessionId===null?"home":"chat";
      if(route==="home"){scope.newChat();return;}
      if(route==="chat"&&scope.sessionId===null)route="home";
      if(!routes.includes(route as NativeRoute))return;
      if(route==="settings"&&scope.route!=="settings"){
        origin={route:scope.route,session:scope.sessionId,project:scope.projectId,panel:scope.panel,full:scope.full};
      }else if(route!=="settings")origin=undefined;
      if(route!=="chat"){scope.full=false;scope.panel="";}
      scope.route=route as NativeRoute;
      publishNavSnapshot();
      dismiss();
    },
    openSettings(tab:string="general"){
      scope.settingsTab=tab;scope.navigate("settings");
    },
    openPanel(key:string="hub"){
      if(!key)scope.full=false;
      scope.panel=key;
      publishNavSnapshot();
      dismiss();
    },
    setFull(v:boolean){scope.full=!!scope.panel&&v;drawer.value=false;publishNavSnapshot();},
    openCommands(v:boolean){scope.commands=v;},
    notify(text:string){
      clearTimeout(notice);
      toast.value=text;
      if(text)notice=window.setTimeout(()=>{toast.value="";},4200);
    },
    onSession(fn){listeners.add(fn);return ()=>{listeners.delete(fn);};},
    async reload(){
      const ticket=++generation,modelsAt=++modelRevision;
      scope.loading=true;
      try{
        const resolved=await capabilities;
        scope.profileState=resolved.state;
        scope.profile=resolved.profile;
        if(ticket!==generation)return;
        const badgeVersion=feed.badgeVersion();
        let rosterRead=feed.beginRosterRead();
        const [projects,batchSessions,models]=await readBatch([
          {path:"/projects",single:()=>api.listProjects()},
          {path:"/sessions",single:()=>api.listSessions()},
          {path:"/models",query:scope.profile?.checkModels?{desktop:"1"}:undefined,single:()=>listNativeModels(scope)},
        ]);
        if(ticket!==generation)return;
        let sessions=batchSessions;
        if(sessions.status==="fulfilled"&&Array.isArray(sessions.value)&&feed.rosterReadState(rosterRead)==="stale"){
          // 整表可能包含同号码的新记录，拒绝旧快照，不能把旧徽标抄给新记录。只补一次全新只读请求。
          rosterRead=feed.beginRosterRead();
          const signal=AbortSignal.timeout(4500);
          try{
            sessions={status:"fulfilled",value:await get<SessionOut[]>("/sessions",signal,{
              verifyCurrent:()=>ticket===generation&&feed.rosterReadState(rosterRead)==="current",
            })};
          }catch(reason){sessions={status:"rejected",reason};}
          if(ticket!==generation)return;
        }
        let initialNavDirty=false;
        if(projects.status==="fulfilled"&&Array.isArray(projects.value)){
          scope.projects=projects.value.filter(x=>!x.archived);
          if(!scope.projects.some(p=>p.id===scope.projectId)){
            const preferred=Number(stored("chatcoder.native.project"));
            // 冷启动时填充默认项目并非用户导航。只在这次同步赋值中免除意图失效，主动切换仍有代次。
            choosingInitial=scope.projectId===null;
            try{
              const nextProject=scope.projects.find(p=>p.id===preferred)?.id??scope.projects[0]?.id??null;
              if(scope.projectId!==nextProject){scope.projectId=nextProject;initialNavDirty=true;}
            }
            finally{choosingInitial=false;}
          }
        }
        const rosterState=feed.rosterReadState(rosterRead);
        if(rosterState==="current"&&sessions.status==="fulfilled"&&Array.isArray(sessions.value)){
          confirmedSessions=ticket;
          scope.sessions=feed.reconcileBadges(sessions.value.filter(x=>x.status!=="archived"&&x.side_parent_id==null),badgeVersion);
          if(scope.sessionId!==null&&!scope.sessions.some(s=>s.id===scope.sessionId)){scope.newChat();initialNavDirty=false;}
        }
        if(modelsAt===modelRevision&&models.status==="fulfilled"&&Array.isArray(models.value)){
          scope.models=models.value;
          if(!scope.models.some(m=>m.id===scope.modelId)){
            const active=scope.models.filter(m=>m.is_active&&m.provider_active!==false);
            // 首次显式地址不匹配时可浏览旧配置，但不可静默向其发送。
            const first=scope.profile?.checkModels?active.find(m=>m.desktop_compatible):undefined;
            const nextModel=(first??active[0])?.id??null;
            if(scope.modelId!==nextModel){scope.modelId=nextModel;initialNavDirty=true;}
          }
        }
        if(initialNavDirty)publishNavSnapshot();
        if(projects.status==="rejected"||models.status==="rejected"||
           (rosterState!=="superseded"&&(sessions.status==="rejected"||rosterState==="stale")))
          scope.notify(isEn?"Some workspace data could not be loaded.":"部分工作区数据未能加载，请重试。");
      }finally{if(ticket===generation)scope.loading=false;}
    },
  } satisfies NativeScope);
  function dismiss(){drawer.value=false;scope.commands=false;}
  function select(id:number,remember:boolean){
    const row=scope.sessions.find(s=>s.id===id);
    if(!row)return;
    ++focusIntent;
    origin=undefined;
    if(remember&&history[cursor.value]!==id){
      history=[...history.slice(0,cursor.value+1),id].slice(-128);
      cursor.value=history.length-1;
    }
    if(row.project_id!=null)scope.projectId=row.project_id;
    if(row.model_id!=null)scope.modelId=row.model_id;
    scope.sessionId=id;
    scope.route="chat";
    scope.full=false;
    publishNavSnapshot();
    dismiss();
  }
  function move(d:number){
    const next=cursor.value+d;
    if(next<0||next>=history.length)return;
    cursor.value=next;select(history[next],false);
  }
  function accept(row:SessionOut){
    scope.sessions=[row,...scope.sessions.filter(v=>v.id!==row.id)];
    select(row.id,true);
  }
  function updateDocument(){
    const el=document.documentElement,lang=scope.language;
    el.lang=lang==="en"?"en":"zh-CN";
    el.dataset.lang=lang;
    el.dataset.theme=scope.theme==="system"?(system.matches?"dark":"light"):scope.theme;
    // 字号与世界令牌统一由偏好组件维护。
  }
  // A renderer scope change may revoke the host's advisory record, never create or read it.
  // Synchronous to not collapse A → B → A into the original project.
  const forgetProjectSource=()=>{
    projectSource.invalidate();
  };
  watch([()=>scope.projectId,()=>scope.projects.find(p=>p.id===scope.projectId)?.path],forgetProjectSource,{flush:"sync"});
  onBeforeUnmount(forgetProjectSource);
  // 只接受一次提交好的导航快照；同项目 A→B→A 不合并，也不为纯面板/模型调整撤销。
  watch([()=>navSnapshot.value.route,()=>navSnapshot.value.projectId,()=>navSnapshot.value.sessionId],
    ([route,project,session])=>{
      invalidateWorkflowView();
      // 候选不是已打开范围。只传 ID，Rust 回读并由原生菜单呈现与明确确认。
      if(route==="chat"&&typeof project==="number"&&typeof session==="number"&&project>0&&session>0)
        suggestWorkbenchSession(project,session);
    },{flush:"sync",immediate:true});
  onBeforeUnmount(invalidateWorkflowView);
  const feed=useGlobalFeed(scope);
  const conversation=useConversation(scope,accept,(event,payload)=>{
    for(const fn of listeners)try{fn(event,payload);}catch{console.error("工作区事件处理失败");}
  },navSnapshot,feed.keepRowVersion);
  async function refreshModels(notify:boolean){
    const ticket=++modelRevision;
    try{
      const rows=await listNativeModels(scope);
      if(ticket!==modelRevision||!Array.isArray(rows))return;
      scope.models=rows;
      if(scope.modelId!==null&&!rows.some(m=>m.id===scope.modelId)){scope.modelId=null;publishNavSnapshot();}
    }catch{if(notify&&ticket===modelRevision)scope.notify(isEn?"Could not refresh models.":"模型列表刷新失败，请重试。");}
  }
  // Leave-setting refreshes and first-launch catalogue readback are read-only.
  // The app's authorized backend may finish a migrated Ta+3 catalogue after
  // the first screen. Wait only while active Ta+3 entries lack a send contract.
  let catalogueTimer=0, unmounted=false;
  const catalogueDelays=[1500,4500,8000,15000,30000,40000];
  function followMigratedCatalogue(index=0){
    if(unmounted||index>=catalogueDelays.length||!scope.profile?.checkModels||
      !scope.models.some(m=>m.api_format==="ta3"&&m.is_active&&!m.desktop_send_contract))return;
    catalogueTimer=window.setTimeout(async()=>{
      if(!unmounted)await refreshModels(false);
      followMigratedCatalogue(index+1);
    },catalogueDelays[index]);
  }
  watch(()=>scope.route,(now,was)=>{
    if(now!=="settings"&&was==="settings")void refreshModels(true);
  },{flush:"sync"});
  watch(sidebarHidden,v=>persist("chatcoder.native.left-hidden",String(v)));
  updateDocument();
  let offPet:(()=>void)|undefined,offPetSettings:(()=>void)|undefined;
  // 比较终态无法识别 A→B→A。任何明确的新导航或上下文变化都撤销旧的桌宠唤回意图。
  watch([()=>scope.projectId,()=>scope.sessionId,()=>scope.route,()=>scope.settingsTab,()=>scope.commands],
    ()=>{if(!choosingInitial)++focusIntent;},{flush:"sync"});
  onMounted(()=>{
    offPet=petEvents.onFocusSession(id=>{
      const intent=++focusIntent;
      if(!Number.isSafeInteger(id)||id<1)return;
      if(scope.sessions.some(v=>v.id===id)){select(id,true);return;}
      const read=scope.reload(),ticket=generation;
      void read.then(()=>{
        if(intent===focusIntent&&generation===ticket&&confirmedSessions===ticket&&offPet)select(id,true);
      }).catch(()=>{if(intent===focusIntent&&offPet)scope.notify(isEn?"Could not open task.":"暂时无法打开此任务。");});
    });
    offPetSettings=petEvents.onOpenSettings(()=>scope.openSettings("pets"));
    system.addEventListener("change",updateDocument);
    void scope.reload().then(()=>followMigratedCatalogue());
  });
  onBeforeUnmount(()=>{
    unmounted=true;clearTimeout(catalogueTimer);
    generation++;modelRevision++;clearTimeout(notice);listeners.clear();
    offPet?.();offPet=undefined;offPetSettings?.();
    system.removeEventListener("change",updateDocument);
  });
  return {scope,navSnapshot,drawer,sidebarHidden,toast,move,cursor,canForward:()=>cursor.value+1<history.length,conversation};
}
export type NativeHost=ReturnType<typeof useNativeHost>;
