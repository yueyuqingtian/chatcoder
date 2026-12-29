import { useMemo,lazy,Suspense } from "react";
import { createRoot } from "react-dom/client";
import { h, type Component } from "vue";
import { createDeferredClient } from "../../../../frontend/src/core/deferredClient";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { api } from "../../api/client";
import { notify } from "../../store/toast";
import { collabSettingsWriter } from "../../components/settings/collabSettingsWriter";
import { agents,names } from "../../components/collaboration/model";
import { useBot } from "../../components/collaboration/store";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { pickConfig,type CollabConfig } from "../../../../frontend/src/core/collaboration";
import { Collaboration,type CollabHost } from "../../../../frontend/src/plugins/collaboration";
import "../../styles/collab-settings.css";
const Quota=lazy(()=>import("./QuotaSettings"));
function apply(cfg:CollabConfig){
  useBot.getState().applyPrefs({
    defaultMode:cfg.collab_default_mode,
    autoExpandTools:cfg.collab_auto_expand_tools,
    autoExpandThinking:cfg.collab_auto_expand_thinking,
    showContextBar:cfg.collab_show_context_bar,
  });
  return cfg;
}
const writer=collabSettingsWriter<CollabConfig>(async patch=>{apply(pickConfig(await api.setGlobalSettings(patch)));});
const host:CollabHost={
  writer,load:async signal=>apply(pickConfig(await api.getGlobalSettings(signal))),
  failed:()=>notify.error("协作设置未能保存，请重新核对。"),
  subscribe(cb){return useBot.subscribe((next,old)=>{
    if(next.scanning!==old.scanning||next.sources!==old.sources)cb();
  });},
  state(){
    const {sources,scanning}=useBot.getState();
    return {scanning,items:agents.map(id=>{
      const src=sources[id];
      return {id,name:names[id],status:src?.models?.length??(src?0:-1),path:src?.path||"",error:src?.error||""};
    })};
  },
  scan:force=>useBot.getState().scan(force),
  models:()=>window.dispatchEvent(new CustomEvent("chatcoder:open-settings-tab",{detail:{tab:"models"}})),
  rolePage:createDeferredClient<Component>(async ()=>(await import("./RoleDirectory")).default),
  mountAccounts(el){
    const root=createRoot(el);
    root.render(<Suspense fallback={<span role="status">读取中…</span>}>
      <Quota/>
    </Suspense>);
    return ()=>queueMicrotask(()=>root.unmount());
  },
};

export default function CollaborationSettings(){
  const node=useMemo(()=>h(WorkbenchTheme,null,{default:()=>h(Collaboration,{host})}),[]);
  return <NaiveHost node={node}/>;
}
