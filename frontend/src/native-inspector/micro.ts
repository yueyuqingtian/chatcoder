export {default as MicroApps} from "../features/inspector/MicroAppCatalog.vue";
/** 独立的可信目录，点击才装载 app:// 页面。每个视图的 uid 和创建时会话固定。 */
import {type ExtractPropTypes,ref,shallowRef,computed,onBeforeUnmount,watch} from "vue";
import {api} from "../../../client/src/api/client";
import type {MicroAppOut} from "../../../client/src/api/client.workspaceTypes";
import {microappHost} from "../../../client/src/browserAgent/microappHost";
import {getMicroAppsExtPort} from "../ports/hostPort";
import {microAppWindowAvailable,openMicroAppWindow} from "../../../client/src/utils/microappWindowCore";
import {toolProps} from "./link";

let serial=0;
function source(app:MicroAppOut,uid:string){
  const {appId,version}=app;
  if([appId,version].some(v=>!v||v==="."||v===".."||/[\\/?#%:\s]/.test(v)))return;
  const base="app://microapp/"+encodeURIComponent(appId)+"/"+encodeURIComponent(version)+"/";
  try{
    const entry=app.entry||"app/index.html";
    if(entry.startsWith("/")||entry.includes("\\")||/^[a-z]+:/i.test(entry))return;
    const url=new URL(entry,base);
    if(!url.href.startsWith(base)||/%2f|%5c/i.test(url.pathname))return;
    url.searchParams.set("uid",uid);
    return url.href;
  }catch{return;}
}
const MAX=36;
export function useMicroAppCatalog(p:Readonly<ExtractPropTypes<typeof toolProps>>){
    const sessionId=p.owner.sessionId;
    const list=shallowRef<MicroAppOut[]>([]),query=ref(""),page=ref(1);
    const selected=shallowRef<{app:MicroAppOut;uid:string;src:string}>(),failed=ref(false),failureNote=ref("");
    const loading=ref(false),error=ref(false),opening=ref(false);
    const desktop=getMicroAppsExtPort().canHostReply;
    const canSeparate=microAppWindowAvailable();
    const canOpenView=desktop||canSeparate;
    let release:(()=>void)|undefined,closed=false;
    const visible=computed(()=>{
      const term=query.value.trim().toLocaleLowerCase();
      return !term?list.value:list.value.filter(a=>[a.name,a.appId,a.description].join(" ").toLocaleLowerCase().includes(term));
    });
    watch(query,()=>page.value=1);
    async function load(){
      if(loading.value)return;
      loading.value=true;error.value=false;
      try{
        const value=await api.listMicroApps();
        if(closed)return;
        if(!Array.isArray(value.apps))throw Error();
        loaded=true;list.value=value.apps;
        page.value=Math.max(1,Math.min(page.value,Math.ceil(visible.value.length/MAX)));
      }catch{if(!closed)error.value=true;}
      finally{loading.value=false;}
    }
    async function separate(app:MicroAppOut){
      if(opening.value)return;
      opening.value=true;
      try{
        if(!source(app,"check"))throw Error();
        await openMicroAppWindow({appId:app.appId,name:app.name,entry:app.entry??undefined,
          version:app.version,sessionId},p.scope.notify);
      }catch{if(!closed)p.scope.notify("微应用未能打开，请检查安装目录。");}
      finally{opening.value=false;}
    }
    function remove(){
      release?.();release=undefined;
      selected.value=undefined;failed.value=false;failureNote.value="";
    }
    function pick(app:MicroAppOut){
      if(!desktop){
        if(canSeparate)void separate(app);
        else p.scope.notify("当前环境未提供桌面微应用桥接，请在桌面端打开。");
        return;
      }
      const uid="microapp#"+(++serial);
      const src=source(app,uid);
      if(!src)return p.scope.notify("无效的微应用入口。");
      remove();
      const stop=microappHost.start();
      try{
        const unbind=microappHost.bind({uid,sessionId,appId:app.appId,version:app.version});
        release=()=>{unbind();stop();};
        selected.value={app,uid,src};
      }catch{stop();p.scope.notify("挂载失败，请重新打开。");}
    }
    // plan-ui02-1 只在本次重新核对的安装清单中打开用户选中的应用。
    let intent=0,loaded=false;
    watch([()=>p.visible,()=>p.request?.sequence,loading],()=>{
      if(!p.visible||loading.value)return;
      const request=p.request;
      if(request?.appId&&request.sequence!==intent){
        if(!loaded&&!error.value){void load();return;}
        intent=request.sequence;
        const app=list.value.find(a=>a.appId===request.appId);
        if(app){remove();pick(app);}
        else p.scope.notify("未找到该微应用，请刷新清单。");
      }
    },{immediate:true});
    watch(()=>p.visible,v=>{if(v&&!selected.value&&!list.value.length)void load();},{immediate:true});
    onBeforeUnmount(()=>{closed=true;remove();});
    function reference(a:MicroAppOut){
      if(!p.visible||p.scope.sessionId!==sessionId||p.scope.projectId!==p.owner.projectId||!source(a,"reference"))return;
      p.scope.addReference?.({kind:"microapp",value:a.appId,label:a.name,version:a.version});
    }
    // 已卸载实例迟到的宿主事件不能覆盖后来打开的应用。
    function current(event:Event){return selected.value?.uid===(event.currentTarget as HTMLElement|null)?.dataset.uid;}
    function fail(event:Event&{isMainFrame?:boolean;errorCode?:number}){
      if(!current(event)||event.isMainFrame===false||event.errorCode===-3)return;
      failureNote.value="微应用加载失败，请重试。";failed.value=true;
    }
    function gone(event:Event){
      if(!current(event))return;
      failureNote.value="微应用内嵌页已退出（未接入宿主自动恢复），请重新打开或返回列表。";failed.value=true;
    }
    return {list,query,page,selected,failed,failureNote,loading,error,opening,canSeparate,canOpenView,visible,load,separate,remove,pick,reference,source,MAX,fail,gone};
}
