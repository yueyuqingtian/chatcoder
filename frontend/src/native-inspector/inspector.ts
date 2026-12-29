import {menuVisible} from "../panels/menuState";
import {provide,watch,ref,computed,nextTick,useTemplateRef,onBeforeUnmount} from "vue";
import {icon,type TabKey,type PanelTabView,type Entry} from "../panels/Hub";
import type {NativeScope} from "../native/scope";
import {space,type Destination,type Intent,type Launch} from "./link";
import {panelLoaders} from "./registry";
import {useRuntime} from "../app/runtime";
import {getPtyPort} from "../ports/hostPort";
import {aiBrowserLast,aiBrowserPending,aiBrowserSessions,aiBrowserSignal} from "../native/browserHost";
import {sessionKey} from "../../../client/src/store/browser.vanilla";
import {perfAllocator} from "../core-plugins/perfAllocator";
import {disposeHighlights} from "../native-stream/highlight";
import {disposeMarkdownWorkers} from "../native-stream/markdownWorker";
import "./inspector.css";

const keys=Object.keys(panelLoaders) as TabKey[];
/** 旧版已保存的右栏布局/默认标签可能仍含已下线调试页签；仅跳过该项，其它顺序与偏好不变。 */
const retired=new Set<string>(["debug"]);
export function useInspector(s:NativeScope){
    type Tab={key:string;id:TabKey;owner:string;scopeId:{sessionId:number|null;projectId:number|null};cwd?:string;number:number;request?:Destination};
    const opened=ref<Tab[]>([]);
    const selected=ref("");
    // 兼容已保存的旧右栏：遇到下线页签 ID 直接跳过，不渲染空白标签，也不动其它页签顺序。
    const clean=(list:Tab[])=>list.filter(row=>!retired.has(row.id));
    const context=computed(()=>space(s));
    const menu=ref<"add"|"list"|null>(null);
    provide(menuVisible,computed(()=>menu.value!==null));
    function toggleMenu(id:"add"|"list",active:boolean){
      if(active)menu.value=id;
      else if(menu.value===id)menu.value=null;
    }
    const local=computed(()=>opened.value.filter(row=>row.owner===context.value));
    const serial=ref(0);
    const {render}=useRuntime();
    const panel=(id:TabKey)=>render.view("panel."+id);
    // 各会话只投影自己的活动页签和关闭栈；切换会话不丢掉终端或浏览器实例。
    const lastActive=new Map<string,string>();
    const history=ref<Record<string,Tab[]>>({});
    const recent=computed(()=>history.value[context.value]??[]);
    function updateRecent(rows:Tab[]){history.value[context.value]=rows;}
    function select(row:Tab){selected.value=row.key;lastActive.set(row.owner,row.key);}
    const instanceMatch=(row:Tab,id:TabKey,intent?:Intent)=>row.id===id&&
      (id!=="microapp"||!intent?.appId||row.request?.appId===intent.appId)&&
      (id!=="subagent"||!intent?.thread||row.request?.thread===intent.thread);
    const root=useTemplateRef<HTMLDivElement>("root");
    const entries=computed<Entry[]>(()=>{
      const t=s.t,en=s.language==="en";
      const labels:Partial<Record<TabKey,[string,string]>>={
        files:en?["File manager","Browse project files"]:["文件管理","浏览并预览项目文件"],
        side:en?["Side chat","Parallel conversations"]:["侧边对话","单独提问，可按需挑选主对话的上下文"],
        git:["Git",s.profile?.isolated&&!s.profile.git?
          (en?"Not enabled · browse project files":"未启用 · 可查看项目文件"):
          (en?"Changes, staging, commits, sync and branches":"查看变更、暂存、提交、同步与切换分支")],
        subagent:[t("rp.tab_subagent"),en?"Delegated tasks":"委派任务与当前进度"],
        terminal:[t("rp.tab_terminal"),!getPtyPort().available
          ?(en?"Desktop environment required":"需要桌面版环境")
          :t("rp.desc_terminal")],
        microapp:en?["Apps","Installed apps"]:["微应用","已安装的微应用"],
      };
      return keys.filter(panel).map(id=>{
        const [title,desc]=labels[id]??[t("rp.tab_"+id.replace("-","_")),t("rp.desc_"+(id==="task-summary"?"task":id))];
        return {id,title,desc,onPick:()=>create(id)};
      });
    });
    const name=(id:TabKey)=>id==="files"?s.t("rp.tab_files"):entries.value.find(row=>row.id===id)?.title??id;
    // 标签名称仅来自本会话摘要或已核对的微应用清单，不拿其它会话的同名实例猜测。
    const caption=(id:TabKey,r:Intent|undefined)=>id==="subagent"&&r?.thread?r.threadName?.trim().slice(0,10):id==="microapp"&&r?.appId?r.appId.slice(0,12):undefined;
    let ticket=0;
    const show=(id:TabKey,forceNew=false,intent?:Intent)=>{
      let row=local.value.find(tab=>tab.key===selected.value&&instanceMatch(tab,id,intent))??local.value.find(tab=>instanceMatch(tab,id,intent));
      if(!row||(forceNew&&id==="terminal")){
        const number=1+local.value.reduce((n,t)=>t.id===id?Math.max(t.number,n):n,0);
        opened.value.push({id,key:id+"-"+(++serial.value),owner:context.value,scopeId:{sessionId:s.sessionId,projectId:s.projectId},number,
          cwd:s.projects.find(p=>p.id===s.projectId)?.path});
        row=opened.value[opened.value.length-1];
      }
      select(row);
      return row;
    };
    function focus(){
      void nextTick(()=>root.value?.querySelector<HTMLElement>('[role=tab][aria-selected=true]')?.focus());
    }
    const launch:Launch=(id,reason)=>{
      const row=show(id,false,reason);
      row.request=reason?{...reason,sequence:++ticket,kind:id}:undefined;
      s.openPanel(id);
      focus();
    };
    function create(id:TabKey){
      const row=show(id,true);
      row.request=undefined;
      s.openPanel(id);
      focus();
    }
    function open(key:string){
      const row=local.value.find(tab=>tab.key===key);
      if(row){
        select(row);s.openPanel(row.id);focus();
      }else if(key.startsWith("closed:")){
        const target=recent.value.find(tab=>tab.key===key.slice(7));
        if(!target||!panel(target.id)||target.owner!==context.value)return;
        updateRecent(recent.value.filter(tab=>tab.key!==target.key));
        const existing=local.value.find(t=>t.key===target.key);
        const restored=existing??{...target,key:target.id+"-"+(++serial.value),number:local.value.reduce((m,t)=>t.id===target.id?Math.max(m,t.number):m,0)+1,request:target.request?{...target.request,sequence:++ticket}:undefined};
        if(!existing)opened.value.push(restored);select(restored);s.openPanel(restored.id);focus();
      }else if(key==="hub"){
        selected.value="";lastActive.delete(context.value);s.openPanel("hub");
      }else if(keys.includes(key as TabKey))create(key as TabKey);
    }
    watch(context,()=>{
      menu.value=null;
      opened.value=clean(opened.value);
      const previous=local.value.find(tab=>tab.key===lastActive.get(context.value));
      selected.value=previous?.key??"";
      // 已收起的工具栏不主动展开；切换后的显式打开意图由下面的监听独自处理。
      if(s.panel && !s.freshTerminal && s.panelRequest?.sessionId!==s.sessionId){
        const key=previous?.id??"hub";
        if(s.panel!==key)s.openPanel(key);
      }
    });
    watch([()=>s.projects,()=>s.sessions],([projects,sessions])=>{
      // 维持旧安全边界：列表刷新后无法再核实归属的实例与撤销栈一并失效，不让后台 PTY/浏览器越过归档继续运行。
      const liveProjects=new Set(projects.filter(p=>!p.archived).map(p=>p.id));
      const liveSessions=new Set(sessions.filter(row=>row.status!=="archived").map(row=>row.id));
      const live=(tab:Tab)=>(tab.scopeId.projectId==null||liveProjects.has(tab.scopeId.projectId))&&
        (tab.scopeId.sessionId==null||liveSessions.has(tab.scopeId.sessionId));
      opened.value=opened.value.filter(live);
      for(const key of Object.keys(history.value)){
        const rows=history.value[key].filter(live);
        if(rows.length)history.value[key]=rows;else delete history.value[key];
      }
      const keys=new Set(opened.value.map(tab=>tab.key));
      for(const [owner,key] of lastActive)if(!keys.has(key))lastActive.delete(owner);
    });
    watch([()=>s.panel,()=>s.freshTerminal],([key,request])=>{
      menu.value=null;
      // 面板已展开：之前为展开准备的浏览器目标不再有效。
      if(key)aiBrowserPending.value="";
      if(request){
        // “添加”与“切换”不能共用复用逻辑；第一次懒加载也只消费一次，切换上下文不能补开旧终端。
        s.freshTerminal=undefined;
        if(key==="terminal"&&s.route==="chat"&&request.sessionId===s.sessionId&&request.projectId===s.projectId){
          create("terminal");return;
        }
      }
      if(keys.includes(key as TabKey))show(key as TabKey);
    },{immediate:true});
    // Sequence restarts when a session or project clears its pending intent.
    const consumed=new WeakSet<NonNullable<NativeScope["panelRequest"]>>();
    watch(()=>s.panelRequest,r=>{
      if(!r||consumed.has(r))return;
      consumed.add(r);
      if(s.sessionId!==r.sessionId||s.projectId!==r.projectId||r.kind!==s.panel)return;
      if(r.kind==="files"&&r.path)launch("files",{path:r.path,attachment:r.attachment});
      if(r.kind==="workflow"&&r.run)launch("workflow",{run:r.run});
      if(r.kind==="subagent"&&r.thread)launch("subagent",{thread:r.thread,threadName:r.threadName});
    },{immediate:true});
    function close(key:string){
      const idx=local.value.findIndex(t=>t.key===key);
      if(idx<0)return;
      const closed=local.value[idx];
      opened.value=opened.value.filter(t=>t.key!==key);
      // 关闭栈保留10次，菜单只露前5次；恢复后，下一条应重新露出。
      updateRecent([closed,...recent.value.filter(other=>other.key!==closed.key)].slice(0,10));
      if(selected.value===key)open(local.value[Math.min(idx,local.value.length-1)]?.key??"hub");
    }
    const list=computed<PanelTabView[]>(()=>{
      const ordinals=new Map<TabKey,number>();
      return local.value.map(({id,key,cwd,request})=>{
      const number=(ordinals.get(id)??0)+1;ordinals.set(id,number);
      const label=caption(id,request)||(number===1?name(id):name(id)+" "+number);
      return {key,id,label,title:cwd&&id==="terminal"?label+" · "+cwd:label};
    });});
    watch(()=>list.value.length,n=>{if(n===0&&menu.value==="list")menu.value=null;});
    /** 对齐老版 ensureTabIn：用户没在看这个会话的面板时，把 AI 的 browser 页签设为当前页签，
     *  一展开就停在 AI 打开的网页上；正在看别的页签则只补页签不抢焦点（也不替用户展开面板）。 */
    function surfaceBrowser(row:Tab){
      if(row.owner!==context.value){lastActive.set(row.owner,row.key);return;}
      if(!s.panel){aiBrowserPending.value=row.owner;return;}
      const shownTab=local.value.find(tab=>tab.key===selected.value);
      if(shownTab&&shownTab.id!=="browser")return;
      select(row);
    }
    // AI 操作浏览器时静默挂载对应会话的 browser 页签（不强行展开右面板，与老版 ensurePanelTab 对齐）。
    watch(aiBrowserSignal,()=>{
      if(!panel("browser"))return;
      const target=aiBrowserLast.value;
      for(const sid of aiBrowserSessions){
        const num=/^\d+$/.test(sid)?Number(sid):null;
        const existing=opened.value.find(t=>t.id==="browser"&&sessionKey(t.scopeId.sessionId??("project-"+(t.scopeId.projectId??"local")))===sid);
        if(existing)continue;
        const ownerSession=num!=null?s.sessions.find(x=>x.id===num):undefined;
        const projId=ownerSession?.project_id??s.projectId;
        // 页签归属必须与 space(scope) 一致，否则它进不了本会话标签条，用户展开面板也看不到该页签。
        const owner=(projId??"_")+":"+(num??"_");
        const number=1+opened.value.filter(t=>t.owner===owner&&t.id==="browser").reduce((n,t)=>Math.max(t.number,n),0);
        opened.value.push({id:"browser",key:"browser-"+(++serial.value),owner,scopeId:{sessionId:num,projectId:projId},number,
          cwd:s.projects.find(p=>p.id===projId)?.path});
      }
      // 只让本次真正请求浏览器的会话被选中，不反复动其它会话已经选好的页签。
      const row=opened.value.find(t=>t.id==="browser"&&
        sessionKey(t.scopeId.sessionId??("project-"+(t.scopeId.projectId??"local")))===target);
      if(row)surfaceBrowser(row);
    },{immediate:true});
    const panelOnScreen=computed(()=>!!s.panel&&(s.route==="chat"||s.route==="home"));
    const active=computed(()=>!!s.panel&&s.panel!=="hub"&&list.value.some(x=>x.key===selected.value));
    const launcher=computed(()=>({
      title:s.t("rp.launch_title"),subtitle:s.t("rp.launch_sub"),entries:entries.value.filter(e=>e.id!=="microapp"&&e.id!=="subagent"),
      count:0,open:false,target:"native-apps",toggle:()=>open("microapp"),
    }));
    const choices=computed(()=>[{label:s.t("rp.launch_title"),key:"hub"},
      ...entries.value.filter(e=>e.id!=="subagent").map(e=>({key:e.id,label:e.title,icon:()=>icon(e.id,16)})),
      ...recent.value.slice(0,5).map(tab=>({key:"closed:"+tab.key,label:caption(tab.id,tab.request)??(tab.number>1?name(tab.id)+" "+tab.number:name(tab.id))}))]);
    // plan-r0108-15：进一步收紧后台保活上限（最多 1 个后台 browser 与 2 个后台 terminal，AI 活跃操作豁免），
    // 并监听全局内存自动回收事件（deep 档立即卸载所有非 AI 后台 webview 与闲置解析线程，切换回时按需懒重建）。
    const BG_BROWSER_LIMIT = 1;
    const BG_TERMINAL_LIMIT = 2;
    const reclaimEpoch = ref(0);
    let deepEvicted = false;
    const lastUsed = new Map<string, number>();
    let touchSeq = 0;
    const unsubReclaim = window.chatcoderAPI?.onMemoryReclaim?.((payload) => {
      const deep = payload?.level === "deep";
      perfAllocator.trimCaches(deep ? 0 : 0.25);
      disposeHighlights();
      disposeMarkdownWorkers();
      if (deep) {
        deepEvicted = true;
        reclaimEpoch.value++;
      }
    });
    const onVisibilityTrim = () => {
      if (document.hidden) {
        perfAllocator.trimCaches(0.25);
        disposeHighlights();
        disposeMarkdownWorkers();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityTrim);
    onBeforeUnmount(() => {
      unsubReclaim?.();
      document.removeEventListener("visibilitychange", onVisibilityTrim);
    });
    watch([selected, context, panelOnScreen], () => {
      deepEvicted = false;
      if (selected.value) lastUsed.set(selected.value, ++touchSeq);
      for (const tab of opened.value) {
        if (tab.owner === context.value) lastUsed.set(tab.key, ++touchSeq);
      }
      const alive = new Set(opened.value.map(t => t.key));
      for (const k of [...lastUsed.keys()]) { if (!alive.has(k)) lastUsed.delete(k); }
    }, { immediate: true });
    const mounted=computed(()=>{
      void aiBrowserSignal.value;
      void reclaimEpoch.value;
      const bgBrowsers: typeof opened.value = [];
      const bgTerms: typeof opened.value = [];
      for (const tab of opened.value) {
        if (tab.owner === context.value) continue;
        if (tab.id === "browser") bgBrowsers.push(tab);
        else if (tab.id === "terminal") bgTerms.push(tab);
      }
      const byRecent = (a: (typeof opened.value)[number], b: (typeof opened.value)[number]) =>
        (lastUsed.get(b.key) ?? 0) - (lastUsed.get(a.key) ?? 0);
      const keptBg = new Set<string>();
      const browserCap = deepEvicted ? 0 : BG_BROWSER_LIMIT;
      let browserCount = 0;
      for (const t of bgBrowsers.sort(byRecent)) {
        const sid = sessionKey(t.scopeId.sessionId ?? ("project-" + (t.scopeId.projectId ?? "local")));
        if (aiBrowserSessions.has(sid)) keptBg.add(t.key);
        else if (browserCount < browserCap) { keptBg.add(t.key); browserCount++; }
      }
      const termCap = deepEvicted ? 1 : BG_TERMINAL_LIMIT;
      let termCount = 0;
      for (const t of bgTerms.sort(byRecent)) {
        if (termCount < termCap) { keptBg.add(t.key); termCount++; }
      }
      return opened.value.filter(tab=>tab.owner===context.value||keptBg.has(tab.key))
        .map(tab=>({tab,view:panel(tab.id),visible:panelOnScreen.value&&tab.owner===context.value&&active.value&&tab.key===selected.value}));
    });
    return {open,close,name,list,active,selected,launcher,choices,mounted,launch,menu,toggleMenu};
}
export {default as NativeInspector} from "../features/inspector/Inspector.vue";
