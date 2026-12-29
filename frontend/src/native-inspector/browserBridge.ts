/** 只有 guest 导航完成才更改前后历史；站点无主应用的 preload。 */
import {api} from "../../../client/src/api/client";
import {browserState,normalizeUrl,type BrowserTabState} from "../../../client/src/store/browser.vanilla";
import {browserLibraryState as library,browserSearchTarget,isBrowserHttpUrl} from "../../../client/src/components/panel/browserLibrary.vanilla";
import {registerFrame,unregisterFrame,markFrameReady,noteNavigationStart,noteLoadingStop,pushConsole} from "../../../client/src/browserAgent/frames";

/** plan-r0108-3：允许 http(s) 与本机盘符 file:///（禁止 UNC 网络共享路径），支持在内置浏览器预览本地 HTML。 */
export function isBrowserOpenableUrl(value:string){
  if(isBrowserHttpUrl(value))return true;
  if(!/^file:\/\//i.test(value))return false;
  try{
    const u=new URL(value);
    return u.protocol==="file:"&&!u.host&&u.pathname.length>1&&!/^\/\//.test(u.pathname);
  }catch{return false;}
}
export function address(text:string) {
  const raw=text.trim();
  if(!raw)return;
  if(/^[a-zA-Z]:[\\/]/.test(raw)){
    const normalized="file:///"+raw.replace(/\\/g,"/");
    return isBrowserOpenableUrl(normalized)?new URL(normalized).href:undefined;
  }
  if(/^file:\/\//i.test(raw)){
    return isBrowserOpenableUrl(raw)?new URL(raw).href:undefined;
  }
  if(/^[a-z][\w+.-]*:/i.test(raw)&&!/^https?:\/\//i.test(raw)&&!/^[\w.-]+:\d+(?:[/?#]|$)/.test(raw))return;
  const url=normalizeUrl(browserSearchTarget(raw));
  return isBrowserHttpUrl(url)?new URL(url).href:undefined;
}
export function safeVisit(url:string){
  if(!isBrowserHttpUrl(url))return false;
  const u=new URL(url),hash=new URLSearchParams(u.hash.slice(1));
  return ![...u.searchParams.keys(),...hash.keys()].some(k=>/password|token|secret|credential|authorization|^code$/i.test(k));
}
interface Guest extends HTMLElement {
  canGoBack?():boolean;
  canGoForward?():boolean;
  getTitle?():string;
}
interface GuestEvent extends Event {
  url?:string;isMainFrame?:boolean;isInPlace?:boolean;errorCode?:number;title?:string;message?:string;
  httpResponseCode?:number;level?:string|number;sourceId?:string;errorDescription?:string;
}
export function attach(sid:string,id:string,el:Guest){
  const state=browserState.getState();
  registerFrame(sid,id,el);
  const read=()=>state.getSessionState(sid).tabs.find(t=>t.id===id);
  let loadedUrl="",ended=false;
  function record(url:string,title?:string){
    const tab=read();
    if(!tab||tab.owner!=="user"||tab.loginProtected||!safeVisit(url))return;
    void api.recordBrowserHistory({url:url.slice(0,2000),title:(title||tab.title).slice(0,300)})
      .then(()=>library.getState().refreshHistory()).catch(()=>{});
  }
  function patch(delta:Partial<BrowserTabState>){
    if(!ended&&read())state.updateTab(sid,id,delta);
  }
  function direction(){
    try{return {canGoBack:!!el.canGoBack?.(),canGoForward:!!el.canGoForward?.()};}catch{return {};}
  }
  const ready=()=>markFrameReady(sid,id,el);
  const hooks:Record<string,(event:GuestEvent)=>void>=el.tagName==="IFRAME"?{
    load(){ready();patch({loading:false});record(el.getAttribute("src")||"");}
  }:{
    "dom-ready":ready,"did-finish-load":ready,
    "did-start-loading":()=>patch({loading:true}),
    "did-stop-loading":()=>{
      noteLoadingStop(sid,id);
      let title="";
      try{title=el.getTitle?.()||"";}catch{/* guest closed */}
      patch({loading:false,...direction(),...(title?{title}:{})});
      if(loadedUrl)record(loadedUrl,title);
      loadedUrl="";
    },
    "did-start-navigation":e=>{
      if(e.isMainFrame&&!e.isInPlace){noteNavigationStart(sid,id);loadedUrl="";}
    },
    "did-navigate":e=>{
      if(!e.url||!isBrowserOpenableUrl(e.url))return;
      loadedUrl=safeVisit(e.url)&&(e.httpResponseCode??0)<400?e.url:"";
      patch({url:e.url,error:undefined,...direction()});
    },
    "did-navigate-in-page":e=>{
      if(!e.isMainFrame||!e.url||!isBrowserOpenableUrl(e.url))return;
      patch({url:e.url,...direction()});
      if(safeVisit(e.url))record(e.url);
    },
    "did-fail-load":e=>{
      if(!e.isMainFrame||e.errorCode===-3)return;
      noteLoadingStop(sid,id);loadedUrl="";
      patch({loading:false,error:(e.errorDescription||"无法打开网页")+" ("+e.errorCode+")"});
    },
    "render-process-gone":()=>patch({loading:false,error:"页面渲染进程已退出"}),
    "page-title-updated":e=>patch({title:e.title||""}),
    "console-message":e=>pushConsole(sid,id,typeof e.level==="number"?
      ["verbose","info","warning","error"][e.level]||"info":e.level||"info",e.message||"",e.sourceId||""),
  };
  for(const [name,fn] of Object.entries(hooks))el.addEventListener(name,fn);
  return ()=>{
    ended=true;
    for(const [name,fn] of Object.entries(hooks))el.removeEventListener(name,fn);
    unregisterFrame(sid,id,el);
  };
}
