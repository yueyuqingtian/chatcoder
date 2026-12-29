import {h,defineComponent,onBeforeUnmount,type Component} from "vue";
import type {NativeScope} from "../native/scope";
import {api,collaborationHttp as http} from "../../../client/src/api/client";
import {agents,names,type Source,type CollabRole} from "../../../client/src/components/collaboration/model";
import {collabSettingsWriter} from "../../../client/src/components/settings/collabSettingsWriter";
import {startTeam,takeTeamSettings,type Role} from "../features/collaboration/team";
import RolePreferences from "../features/collaboration/RolePreferences.vue";
import type {Catalog} from "../room-roles/Library";
import {setReducedMotion} from "../native-inspector/appearanceBoot";
import {getShellPort} from "../ports/hostPort";
import {pickConfig,type CollabCapabilities,type CollabConfig} from "../core/collaboration";
import {createDeferredClient} from "../core/deferredClient";
import type {CollabHost} from "../plugins/collaboration";
import {RoleSettings,type DirectoryPort} from "../room-roles/Settings";
import {base,roleSymbols,roleHost} from "./roleHost";
import {scanAgents} from "./rooms";
import "../../../client/src/styles/collab-settings.css";

let latest:Awaited<ReturnType<typeof api.getGlobalSettings>>|undefined;
const value=collabSettingsWriter<CollabConfig>(async patch=>{
  const seen=latest;
  const save=async()=>api.setGlobalSettings({...patch,collab_revision:latest?.collab_revision});
  let result;
  try{result=await save();}
  catch(error){
    const now=await api.getGlobalSettings();
    const keys=Object.keys(patch) as (keyof CollabConfig)[];
    if(!seen||now.collab_revision===seen.collab_revision||keys.some(k=>seen[k]!==now[k]&&now[k]!==patch[k]))throw error;
    latest=now;result=await save();
  }
  latest=result;
  for(const k of Object.keys(patch) as (keyof CollabConfig)[])if(result[k]!==patch[k])throw Error("回读的配置与提交值不一致");
});

function roleDirectory(notify:(text:string)=>void,host:CollabHost){
  return defineComponent({
    setup(){
      const listeners=new Set<()=>void>();
      const changed=()=>listeners.forEach(f=>f());
      let rows:Role[]=[],loading=false,warning="";
      async function refresh(){
        if(loading)return;
        warning="";loading=true;changed();
        try{rows=await http.get<CollabRole[]>(base);}
        catch{warning="角色读取失败，请重试。";}
        finally{loading=false;changed();}
      }
      const {writer,edit}=roleHost(()=>rows,next=>{rows=next;changed();},()=>void refresh());
      const port:DirectoryPort={
        symbol:(name,size)=>({name,size,stroke:1.75,d:roleSymbols[name]}),
        subscribe(cb){listeners.add(cb);const off=writer.subscribe(cb);return ()=>{listeners.delete(cb);off();};},
        read:()=>({busy:writer.busy(),loading,warning,items:rows.map(r=>({
          role:{key:r.key,name:r.name,color:r.color,tone:r.color,builtIn:r.is_builtin,canPlan:r.can_plan,
            description:r.description,responsibilities:r.responsibilities},
          edit:()=>edit(r),remove:r.is_builtin?undefined:()=>writer.remove(r),
        }))}),
        create:()=>edit(),refresh,success:notify,
      };
      return ()=>h(RoleSettings,{port},host.capabilities?.contract_version===2?{
        catalog:({view,create,busy}:{view:Catalog;create:()=>void;busy:boolean})=>
          h(RolePreferences,{view,create,busy,roles:rows,host,onRefresh:refresh}),
      }:undefined);
    },
  });
}
export function useCollabHost(s:NativeScope){
  const listeners=new Set<()=>void>(),changed=()=>listeners.forEach(cb=>cb());
  let sources:Source[]=[],scanning=false,scanId=0;
  const shell=getShellPort();
  const host:CollabHost={
    initialPanel:takeTeamSettings(s),theme:()=>s.theme,setTheme:mode=>s.setTheme(mode),
    setReducedMotion(reduce){
      try{setReducedMotion(reduce);}catch{s.notify("动效偏好仅在本次窗口生效");}
    },
    writer:value,load:async signal=>{
      const [settings,cap]=await Promise.all([api.getGlobalSettings(signal),http.get<CollabCapabilities>("/collaboration/capabilities").catch(()=>undefined)]);
      if(signal.aborted)throw Error("设置读取已取消");
      host.capabilities=cap;latest=settings;
      return pickConfig(settings);
    },
    chooseCli:shell.chooseCollaborationCli?async(tool,reset)=>{
      await value.settle();
      const reply=await (reset?shell.resetCollaborationCli:shell.chooseCollaborationCli)?.(tool);
      if(reply?.status==="selected"){
        latest=await api.getGlobalSettings();
        const key=tool==="codex"?"collab_codex_path":"collab_agy_path";
        if(latest[key]!==reply.path)throw Error("程序位置已更改");
        void host.scan(true);
      }
      return reply??{status:"unsupported"};
    }:undefined,
    failed:()=>s.notify("协作设置未能保存，请重新核对。"),
    subscribe(cb){listeners.add(cb);return ()=>{listeners.delete(cb);};},
    state:()=>({scanning,sources,items:agents.map(id=>{
      const src=sources.find(x=>x.agent===id);
      return {id,name:names[id],status:src?.models?.length??(src?0:-1),path:src?.path||"",error:src?.error||""};
    })}),
    async scan(force){
      if(scanning&&!force)return;
      const id=++scanId;
      scanning=true;changed();
      try{
        const rows=await scanAgents(force,!!s.profile?.isolated,s.profile?.codexAccounts);
        if(id===scanId)sources=rows;
      }finally{if(id===scanId){scanning=false;changed();}}
    },
    startTeam:id=>startTeam(s,id),
    models:()=>s.openSettings("models"),appearance:()=>s.openSettings("appearance"),
    rolePage:createDeferredClient<Component>(async()=>roleDirectory(msg=>s.notify(msg),host)),
  };
  onBeforeUnmount(()=>{scanId++;listeners.clear();});
  return host;
}
