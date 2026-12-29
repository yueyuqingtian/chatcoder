import {computed,type ExtractPropTypes,ref,shallowRef,nextTick,watch,onBeforeUnmount,type VNode} from "vue";
import {type InputInst} from "naive-ui";
import {api} from "../../../client/src/api/client";
import {browserState as store,sessionKey,type BrowserTabState} from "../../../client/src/store/browser.vanilla";
import {browserLibraryState as library} from "../../../client/src/components/panel/browserLibrary.vanilla";
import {browserActions} from "./browserActions";
import {getFrame} from "../../../client/src/browserAgent/frames";
import {healParkedWrapper,releaseParkHeal} from "../../../client/src/browserAgent/parkGuard";
import type {navigation,tools,TabView} from "../panels/Browser";
export type NavigationProps=Parameters<typeof navigation>[0];
export type ToolProps=Parameters<typeof tools>[0];
import {getBrowserHostPort} from "../ports/hostPort";
import {address,attach,isBrowserOpenableUrl,safeVisit} from "./browserBridge";
import {toolProps} from "./link";
import "./browser.css";

type Mode="books"|"history"|"vault";

function host(url:string){
  try{
    const u=new URL(url);
    if(u.protocol==="file:")return decodeURIComponent(u.pathname.split("/").filter(Boolean).pop()||"本地文件");
    return u.host;
  }catch{return "";}
}
function estimateViewport(){
  const w=typeof window!=="undefined"?Math.max(480,Math.round(window.innerWidth*0.42)):960;
  const h=typeof window!=="undefined"?Math.max(420,Math.round(window.innerHeight-120)):700;
  return {width:w,height:h};
}
export {default as WebBrowser} from "../features/inspector/BrowserWorkspace.vue";
export function useBrowserPanel(p:Readonly<ExtractPropTypes<typeof toolProps>>){
    const sid=p.owner.sessionId??("project-"+(p.owner.projectId??"local"));
    const key=sessionKey(sid),actions=store.getState();
    const state=shallowRef(actions.ensureSession(sid));
    const shelf=shallowRef(library.getState());
    const off=store.subscribe(v=>{if(v.sessions[key]&&state.value!==v.sessions[key])state.value=v.sessions[key];});
    const unbind=library.subscribe(v=>{shelf.value=v;});
    const refs=new Map<string,()=>void>();
    const frameEls=new Map<string,HTMLElement>();
    const mountSrcMap=new Map<string,{src:string;seen:string}>();
    const viewportRef=ref<HTMLElement>();
    let viewportSize:{width:number;height:number}|null=null;
    let ro:ResizeObserver|null=null;
    const field=ref<InputInst>(),input=ref(""),warning=ref("");
    const editing=ref(false),manager=ref<Mode>(),busy=ref(false),zoom=ref(100);
    const startQuery=ref("");
    const findOpen=ref(false),downloads=ref(false);
    const active=computed(()=>state.value.tabs.find(t=>t.id===state.value.activeTabId)??state.value.tabs[0]);
    const agent=computed(()=>state.value.agent);
    const agentTab=computed(()=>agent.value.tabId?state.value.tabs.find(t=>t.id===agent.value.tabId):undefined);
    const elsewhereTab=computed(()=>state.value.agentElsewhere?state.value.tabs.find(t=>t.id===state.value.agentElsewhere):undefined);
    const dialog=computed(()=>state.value.dialog);
    const dialogInput=ref("");
    watch(dialog,d=>{dialogInput.value=d?.defaultPrompt??"";});
    const bookmarked=computed(()=>shelf.value.bookmarks.find(b=>b.url===active.value.url));
    const desk=getBrowserHostPort().hasAgentPrepare;
    const context=shallowRef<{x:number;y:number;id:string}>();
    let closed=false,refreshId=0;
    function failure(){if(!closed)warning.value="操作未完成，请稍后重试。";}
    function syncFrameSize(){
      const vp=viewportRef.value;
      let w=0,h=0;
      if(vp&&p.visible){w=vp.clientWidth;h=vp.clientHeight;}
      const measured=w>0&&h>0;
      if(measured)viewportSize={width:w,height:h};
      const size=measured?{width:w,height:h}:(viewportSize??estimateViewport());
      for(const el of frameEls.values()){
        if(!el?.style)continue;
        if(!measured&&el.style.width)continue;
        el.style.width=`${size.width}px`;
        el.style.height=`${size.height}px`;
      }
    }
    function healParked(){
      requestAnimationFrame(()=>{
        syncFrameSize();
        const root=viewportRef.value;
        root?.querySelectorAll<HTMLElement>(".browser-tab-frame-wrapper.is-parked").forEach(w=>{healParkedWrapper(w);});
        releaseParkHeal();
      });
    }
    watch(viewportRef,vp=>{
      ro?.disconnect();ro=null;
      if(vp&&typeof ResizeObserver!=="undefined"){
        ro=new ResizeObserver(()=>{if(p.visible)syncFrameSize();});
        ro.observe(vp);
      }
      healParked();
    });
    onBeforeUnmount(()=>{
      closed=true;off();unbind();ro?.disconnect();
      for(const release of refs.values())release();
      refs.clear();frameEls.clear();mountSrcMap.clear();
      releaseParkHeal();
    });
    function mountSrcOf(tab:BrowserTabState):string{
      const raw=tab.src||tab.url||"";
      const cur=mountSrcMap.get(tab.id);
      if(!cur){
        if(raw)mountSrcMap.set(tab.id,{src:raw,seen:raw});
        return raw;
      }
      // 当 store.navigate 显式切换 tab.src 且尚未通过 loadURL 跳转时同步更新，否则保持初值避免二次加载
      if(tab.src&&tab.src!==cur.seen){
        cur.src=tab.src;cur.seen=tab.src;
      }
      return cur.src;
    }
    function bind(id:string,node:VNode){
      unmount(id);
      if(node.el instanceof HTMLElement){
        frameEls.set(id,node.el);
        refs.set(id,attach(key,id,node.el));
        syncFrameSize();
        healParked();
      }
    }
    function unmount(id:string){
      refs.get(id)?.();refs.delete(id);
      frameEls.delete(id);
    }
    async function refresh(mode:Mode){
      const v=++refreshId;warning.value="";
      try{
        if(mode==="books")await shelf.value.refreshBookmarks();
        else if(mode==="history")await shelf.value.refreshHistory();
      }catch{if(v===refreshId)failure();}
    }
    watch(()=>p.visible,v=>{
      if(v){void refresh("books");void shelf.value.refreshHistory().catch(failure);}
      else{context.value=undefined;editing.value=false;manager.value=undefined;}
      healParked();
    },{immediate:true});
    function reset(){
      editing.value=false;input.value=active.value?.url||"";warning.value="";
    }
    watch(()=>active.value?.id,()=>{manager.value=undefined;reset();healParked();},{immediate:true});
    watch(()=>active.value?.url,v=>{if(!editing.value)input.value=v??"";});
    const owns=()=>p.visible&&p.scope.sessionId===p.owner.sessionId&&p.scope.projectId===p.owner.projectId;
    const capture=browserActions(key,p.scope,()=>active.value,()=>owns()&&!manager.value);
    const searchable=()=>desk&&!!(active.value?.url||active.value?.src)&&!manager.value;
    function changeZoom(value:number){
      if(!searchable())return;
      const el=getFrame(key,active.value.id)?.el;
      if(!el?.setZoomFactor)return;
      try{el.setZoomFactor(value/100);zoom.value=value;}
      catch{warning.value="请等待页面加载后再缩放。";}
    }
    watch([()=>active.value?.id,()=>active.value?.url,manager,owns],()=>{
      findOpen.value=false;
      if(!owns())downloads.value=false;
      try{zoom.value=Math.round((getFrame(key,active.value.id)?.el?.getZoomFactor?.()||1)*100);}
      catch{zoom.value=100;}
    });

    function focus(){void nextTick(()=>{field.value?.focus();field.value?.select();});}
    function open(url:string){
      const target=address(url);
      if(!target){warning.value="请输入网页地址或搜索词。";focus();return;}
      manager.value=undefined;warning.value="";
      field.value?.blur();editing.value=false;
      actions.navigate(sid,target,active.value.id);
      input.value=target;
    }
    function newTab(url=""){
      manager.value=undefined;
      actions.newTab(sid,isBrowserOpenableUrl(url)?url:"");
      if(!url)focus();
    }
    function closeTab(tab:BrowserTabState){
      if(tab.pinned)return;
      mountSrcMap.delete(tab.id);
      actions.closeTab(sid,tab.id);
    }
    function restore(){
      if(!state.value.closedTabs.length)return;
      actions.restoreClosedTab(sid);
    }
    function homeTab(id:string){
      manager.value=undefined;
      mountSrcMap.delete(id);
      actions.goHome(sid,id);
    }
    const editId=ref<number>();
    function mode(m:Mode,id?:number){editId.value=id;manager.value=m;reset();}
    async function save(){
      const {url,title,loginProtected}=active.value;
      if(busy.value||loginProtected||!safeVisit(url))return;
      busy.value=true;
      try{await api.saveBrowserBookmark({url,title:title||host(url)});await refresh("books");}
      catch{failure();}finally{busy.value=false;}
    }
    function keys(e:KeyboardEvent){
      if(!p.visible||e.defaultPrevented||e.isComposing||e.keyCode===229)return;
      const v=e.key.toLowerCase();
      const handle=(fn:()=>void)=>{e.preventDefault();e.stopPropagation();fn();};
      if(v==="escape"&&capture.selecting.value)handle(capture.reset);
      else if(v==="escape"&&findOpen.value)handle(()=>{findOpen.value=false;});
      else if(v==="escape"&&editing.value)handle(()=>{editing.value=false;field.value?.blur();});
      else if(v==="escape"&&manager.value)handle(()=>{manager.value=undefined;focus();});
      else if(e.altKey&&v==="arrowleft")handle(()=>actions.goBack(sid));
      else if(e.altKey&&v==="arrowright")handle(()=>actions.goForward(sid));
      else if((e.ctrlKey||e.metaKey)&&!e.altKey){
        if(v==="l")handle(focus);
        if(v==="f"&&searchable())handle(()=>{findOpen.value=true;});
        if(v==="="||v==="+")handle(()=>{changeZoom(Math.min(300,zoom.value+10));});
        if(v==="-")handle(()=>{changeZoom(Math.max(25,zoom.value-10));});
        if(v==="0")handle(()=>changeZoom(100));
        if(v==="r")handle(()=>actions.reload(sid));
        if(v==="t")handle(()=>e.shiftKey?restore():newTab());
        if(v==="w")handle(()=>closeTab(active.value));
        if(v==="h")handle(()=>mode("history"));
        if(v==="d")handle(()=>{if(bookmarked.value)mode("books",bookmarked.value.id);else void save();});
      }
    }
    function tab(t:BrowserTabState):TabView{
      const ag=state.value.agent;
      return {key:t.id,label:t.title||host(t.url)||"新标签页",active:t.id===active.value.id,
        pinned:t.pinned,ai:t.owner==="ai",working:ag.phase==="working"&&ag.tabId===t.id,loading:t.loading,
        focus:()=>{manager.value=undefined;actions.setActiveTab(sid,t.id);},
        close:()=>closeTab(t),togglePin:()=>actions.updateTab(sid,t.id,{pinned:!t.pinned}),
        menu:(x,y)=>{context.value={x,y,id:t.id};}};
    }
    const ctxTab=computed(()=>state.value.tabs.find(t=>t.id===context.value?.id));
    const ctxChoices=computed(()=>{const t=ctxTab.value;return !t?[]:[{key:"pin",label:t.pinned?"取消固定":"固定标签"},
      {key:"copy",label:"复制标签",disabled:!!t.loginProtected},{key:"refresh",label:"刷新",disabled:!t.url},
      {key:"close",label:"关闭标签",disabled:!!t.pinned}];});
    function ctxSelect(action:string){const t=ctxTab.value;context.value=undefined;if(!t)return;
      if(action==="pin")tab(t).togglePin();if(action==="copy"&&!t.loginProtected)newTab(t.url);
      if(action==="refresh")actions.reload(sid,t.id);if(action==="close")closeTab(t);}
    watch(()=>active.value?.id,()=>{startQuery.value="";});
    const frequent=computed(()=>{
      const seen=new Set<string>();
      return [...shelf.value.history].sort((a,b)=>b.visit_count-a.visit_count)
        .filter(item=>{if(seen.has(item.url))return false;seen.add(item.url);return true;}).slice(0,6);
    });
    // 所有已有有效 http(s) 或本地 file:/// 地址的标签直接挂载并保活（无需“继续浏览”拦截页），非前台或面板折叠时走停泊保活。
    const frames=computed(()=>state.value.tabs.filter(t=>{
      const target=t.src||t.url;
      return !!target&&isBrowserOpenableUrl(target);
    }));
    watch(()=>frames.value.length,()=>{healParked();});
    function isParked(t:BrowserTabState){
      const isFront=t.id===active.value.id&&!manager.value;
      return !(isFront&&p.visible);
    }
    function frameAttrs(t:BrowserTabState){return {key:t.id,src:mountSrcOf(t),class:"ni-web-page browser-frame-element",
      onVnodeMounted:(node:VNode)=>bind(t.id,node),onVnodeBeforeUnmount:()=>unmount(t.id),
      ...(desk?{partition:"persist:native-browser",allowpopups:"true"}:{sandbox:"allow-scripts allow-same-origin allow-forms allow-popups",referrerpolicy:"no-referrer",title:t.title||host(t.url)})};}
    function revealAgentTab(){
      if(agentTab.value&&agentTab.value.id!==active.value.id){
        manager.value=undefined;
        actions.setActiveTab(sid,agentTab.value.id);
      }
    }
    function viewElsewhere(){
      if(!elsewhereTab.value)return;
      manager.value=undefined;
      actions.setActiveTab(sid,elsewhereTab.value.id);
      actions.updateSessionState(sid,{agentElsewhere:null});
    }
    function dismissElsewhere(){actions.updateSessionState(sid,{agentElsewhere:null});}
    async function stopAgent(){
      if(p.owner.sessionId!=null){
        await api.stopSession(p.owner.sessionId).catch(()=>{});
      }
      actions.patchAgent(sid,{phase:"idle",label:"",steps:0,highlight:null,ripple:null,updatedAt:Date.now()});
    }
    function replyDialog(accept:boolean){
      const d=dialog.value;if(!d)return;
      actions.setDialog(sid,null);
      void getBrowserHostPort().exec?.(d.wcId,"dialogReply",{accept,prompt_text:dialogInput.value});
    }
    const visited=computed(()=>true);
    const tabStrip=computed(()=>state.value.tabs.map(tab));
    const navigationStrip=computed<NavigationProps>(()=>{const a=active.value;return {back:a.canGoBack,forward:a.canGoForward,loading:a.loading,addressed:!!(a.url||a.src),
      home:!a.url&&!a.src&&!manager.value,previous:()=>actions.goBack(sid),next:()=>actions.goForward(sid),reload:()=>actions.reload(sid),stop:()=>actions.stop(sid),start:()=>homeTab(a.id)};});
    const actionStrip=computed<ToolProps>(()=>{const a=active.value,addressed=searchable()&&!a.loading&&!a.error&&!a.loginProtected&&isBrowserOpenableUrl(a.url||a.src)&&!!getBrowserHostPort().exec;
      return {selecting:!!capture.selecting.value,imageAttachment:(p.scope.profile?!!p.scope.profile.imageUploads:true)&&(!!p.scope.addBrowserRef||!!p.scope.stageScreenshot),attach:addressed&&!!p.owner.sessionId&&(!!p.scope.addBrowserRef||!!p.scope.addQuote)&&owns(),
        capture:capture.busy.value,desktop:desk,addressed,fresh:false,toggle:()=>capture.toggle("element"),multi:()=>capture.toggle("multi"),
        viewport:()=>void capture.run("viewport"),all:()=>void capture.run("full"),region:()=>void capture.run("region"),composer:()=>{if(owns())void capture.run("composer");},
        analyse:()=>void capture.run("analyse"),diagnose:()=>void capture.run("diagnose"),downloads:()=>downloads.value=true};});
    return {sid,key,actions,state,shelf,field,input,warning,editing,manager,busy,zoom,startQuery,findOpen,downloads,active,bookmarked,desk,viewportRef,
      capture,searchable,keys,changeZoom,open,homeTab,mode,save,reset,editId,frequent,frames,frameAttrs,isParked,
      agent,agentTab,elsewhereTab,dialog,dialogInput,revealAgentTab,viewElsewhere,dismissElsewhere,stopAgent,replyDialog,
      newTab,restore,tabStrip,navigationStrip,actionStrip,visited,ctxTab,context,ctxChoices,ctxSelect,host};
}
