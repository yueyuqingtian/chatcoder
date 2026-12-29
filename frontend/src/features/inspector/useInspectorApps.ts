import {ref,shallowRef,watch} from "vue";
import {api} from "../../../../client/src/api/client";
import {getMicroAppsExtPort} from "../../ports/hostPort";
import {microAppWindowAvailable,openMicroAppWindow} from "../../../../client/src/utils/microappWindowCore";
import {confirmDialog} from "../../design/confirmStore";
import type {NativeScope} from "../../native/scope";
import {activateRightApp,type RightApp} from "./rightAppPolicy";
import type {Launch} from "../../native-inspector/link";

// 两个入口共享短期清单；刷新只读名称/版本，绝不启动进程或打开页面。
const apps=shallowRef<RightApp[]>([]),loading=ref(false),failed=ref(false),partial=ref(false);
const active=new Set<string>();let last=0,pending:Promise<void>|undefined;
function load(force=false):Promise<void>{
  if(pending)return pending;if(!force&&last&&Date.now()-last<3000)return Promise.resolve();
  loading.value=true;failed.value=false;partial.value=false;const ext=getMicroAppsExtPort();
  pending=Promise.allSettled([api.listMicroApps(),ext.canList?ext.list():Promise.resolve({ok:true,apps:[]})] as const).then(([normal,extra])=>{
    const a=normal.status==="fulfilled"&&Array.isArray(normal.value.apps)?normal.value.apps:null;
    const e=extra.status==="fulfilled"&&extra.value.ok&&Array.isArray(extra.value.apps)?extra.value.apps:null;
    failed.value=!a&&!e||(!a&&!e?.length)||(!e&&!a?.length);partial.value=(!a||!e)&&!failed.value;
    const installed=(a??[]).map(x=>({appId:x.appId,name:x.name||x.appId,version:x.version,external:false,valid:true}));
    const external=(e??[]).filter(x=>x&&typeof x.id==="string"&&x.id.length>0&&typeof x.version==="string")
      .map(x=>({appId:x.id,name:x.name||x.id,version:x.version,external:true,valid:x.valid===true}));
    apps.value=[...external,...installed];last=failed.value||partial.value?0:Date.now();
  }).finally(()=>{loading.value=false;pending=undefined;});
  return pending;
}
function allowed(app:RightApp){return !app.external||app.valid&&microAppWindowAvailable()&&getMicroAppsExtPort().canStatus;}
async function pick(app:RightApp,scope:NativeScope,launch:Launch){
  if(!apps.value.includes(app)||!allowed(app))return;
  if(!app.external){launch("microapp",{appId:app.appId,appName:app.name});return;}
  if(active.has(app.appId))return;active.add(app.appId);
  const pid=scope.projectId,sid=scope.sessionId,route=scope.route,ext=getMicroAppsExtPort();let changed=false;
  // 返回原会话也不是旧授权对话的延续。异步确认一旦跨过导航边界，就永久失效。
  const stop=watch(()=>[scope.projectId,scope.sessionId,scope.route],()=>{changed=true;},{flush:"sync"});
  try{
    const result=await activateRightApp(app,{
      isListed:()=>apps.value.some(a=>a.external&&a.valid&&a.appId===app.appId&&a.version===app.version),
      allowed:()=>!changed&&allowed(app)&&scope.projectId===pid&&scope.sessionId===sid&&scope.route===route,
      status:async()=>{const r=await ext.status(app.appId);return r.ok?r.status??undefined:undefined;},
      confirm:name=>confirmDialog({message:"启动本机微应用「"+name+"」？这可能执行它的本地程序。"}),
      start:async()=>(await ext.start(app.appId)).ok===true,
      open:(url,name,version)=>openMicroAppWindow({appId:app.appId,name,version,externalUrl:url},scope.notify),
    });if(!changed&&result==="unavailable")scope.notify("无法核对本机微应用，请刷新后重试。");
  }catch{if(!changed)scope.notify("本机微应用未能打开，请检查宿主后重试。");}finally{stop();active.delete(app.appId);}
}
export function useInspectorApps(){return {apps,loading,failed,partial,load,pick,allowed};}
