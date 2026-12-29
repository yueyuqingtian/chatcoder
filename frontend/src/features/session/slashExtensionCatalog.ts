import { ref, shallowRef, watch, type ComputedRef } from "vue";
import { getSettings } from "../../../../client/src/api/client.transport";

export type ExtChoice={kind:"mcp"|"plugin";id:string;label:string;zh:string;en:string};
type Group=ExtChoice["kind"];
const stable=/^[A-Za-z0-9_./:+@-]{1,240}$/;
const retired=new Set(["debugger","debug:builtin"]);
const display=(raw:unknown,cap:number)=>typeof raw==="string"&&!/[\u0000-\u001f\u007f]/.test(raw)?raw.trim().slice(0,cap):"";
/** 只从当前已安装清单的展示接口取被明确启用的条目；菜单不能启动、安装、扫描或读取工具内容。 */
function project(group:Group,raw:unknown){
  if(!Array.isArray(raw)||raw.length>4000)throw Error();
  const out:ExtChoice[]=[];let disabled=0;const seen=new Set<string>();
  for(const r of raw){
    if(!r || typeof r!=="object" || typeof r.name!=="string" || !stable.test(r.name))continue;
    if(retired.has(r.name.toLowerCase()))continue;
    if(seen.has(r.name))throw Error(); seen.add(r.name);
    if(group==="plugin" && r.installed!==true)continue;
    const on=group==="mcp"?r.is_active:r.enabled;
    if(on!==true){if(group==="mcp"&&on===false)disabled++;continue;}
    const label=display(group==="mcp"?r.display_name:r.displayName,160)||r.name;
    const zh=display(group==="mcp"?r.description:r.descriptionZh,200)||display(r.description,200)||r.name;
    out.push({kind:group,id:r.name,label,zh,en:display(r.description,200)||r.name});
  }
  return {out,disabled};
}
export function slashExtensionCatalog(active:ComputedRef<boolean>){
  const mcp=shallowRef<ExtChoice[]>([]),plugin=shallowRef<ExtChoice[]>([]);
  const disabled=ref(0),failed=shallowRef<Group[]>([]);
  watch(active,(show,_old,cleanup)=>{
    mcp.value=[];plugin.value=[];disabled.value=0;failed.value=[];
    if(!show)return;
    const ctrl=new AbortController();cleanup(()=>ctrl.abort());
    function load(group:Group,url:string){
      void getSettings<unknown>(url,ctrl.signal).then(body=>{
        if(ctrl.signal.aborted)return;
        const result=project(group,body);
        if(group==="mcp"){mcp.value=result.out;disabled.value=result.disabled;}else plugin.value=result.out;
      }).catch(()=>{if(!ctrl.signal.aborted)failed.value=[...failed.value,group];});
    }
    load("mcp","/mcp-servers?summary=true");load("plugin","/plugins/installed");
  },{flush:"sync"});
  return {mcp,plugin,failed,disabled};
}
