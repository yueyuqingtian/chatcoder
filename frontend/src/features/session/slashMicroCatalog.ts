import {ref,shallowRef,watch,type ComputedRef} from "vue";
import {get} from "../../../../client/src/api/client.transport";
export type MicroChoice={kind:"microapp";id:string;version:string;label:string;zh:string;en:string};
const id=/^[a-zA-Z0-9_-][a-zA-Z0-9_.+-]{0,179}$/;
/** 微应用清单只认已安装目录的结构化回执，不启动宿主、不读项目内容，失败不能冒充空列表。 */
export function slashMicroCatalog(active:ComputedRef<boolean>){
  const items=shallowRef<MicroChoice[]>([]),state=ref<"idle"|"loading"|"ready"|"unavailable">("idle");
  watch(active,(on,_,cleanup)=>{
    items.value=[];state.value=on?"loading":"idle";if(!on)return;
    const controller=new AbortController();cleanup(()=>controller.abort());
    void get<unknown>("/microapps",controller.signal).then(raw=>{
      if(controller.signal.aborted)return;
      const v=raw as {apps?:unknown;count?:unknown};
      if(!Array.isArray(v?.apps)||typeof v.count!=="number"||v.count!==v.apps.length||v.apps.length>4000)throw Error();
      const ids=new Set<string>(),found:MicroChoice[]=[];
      for(const a of v.apps){
        if(!a||typeof a.appId!=="string"||!id.test(a.appId)||typeof a.version!=="string"||!id.test(a.version)||ids.has(a.appId))throw Error();
        ids.add(a.appId);const name=typeof a.name==="string"&&a.name.trim()?a.name.trim():a.appId;
        if(name.length>160||/[\u0000-\u001f\u007f]/.test(name))throw Error();
        found.push({kind:"microapp",id:a.appId,version:a.version,label:name,zh:a.appId+" · "+a.version,en:a.appId+" · "+a.version});
      }
      items.value=found;state.value="ready";
    }).catch(()=>{if(!controller.signal.aborted)state.value="unavailable";});
  },{flush:"sync"});
  return {items,state};
}
