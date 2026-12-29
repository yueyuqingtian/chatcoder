import { h } from "vue";
import {useContext,useLayoutEffect,useMemo,useState} from "react";
import {MemorySettingsScopeContext} from "../../components/settings/memorySettingsScope";
import { api } from "../../api/client";
import { useChatStore } from "../../store/chat";
import { usePanelStore } from "../../store/panel";
import { parseServerTime } from "../../utils/time";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import type { MemoryHost } from "../../../../frontend/src/core/memory";
import { memoryPreferenceHost } from "../../../../frontend/src/features/settings/memoryPreference";
import { createManualMemoryScope } from "../../../../frontend/src/core/memoryManual";
import { memoryManualHost,memoryManualLedger } from "../../../../frontend/src/features/settings/memoryManualHost";
import { MemoryView } from "../../../../frontend/src/plugins/memory";

async function ensure(done:Promise<{ok:boolean}>){
  const result=await done;
  if(!result.ok)throw Error("记忆操作未确认");
}
const baseHost:MemoryHost={
  ...memoryPreferenceHost,
  list:api.listMemories,totals:api.countMemories,
  manual:memoryManualHost,manualLedger:memoryManualLedger,
  edit:(id,text)=>ensure(api.updateMemory(id,{text})),
  promote:(id,scope)=>ensure(api.promoteMemory(id,scope)),
  remove:id=>ensure(api.deleteMemory(id)),
  time(s) {
    if(!s)return "";
    const n=parseServerTime(s);
    return Number.isFinite(n)?new Date(n).toLocaleString(undefined,{
      year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",
    }):"";
  },
  notify:()=>useChatStore.setState({error:"记忆操作未能全部确认，请刷新核对。"}),
};

export default function Memory(){
  const route=useContext(MemorySettingsScopeContext);
  const [selection]=useState(()=>createManualMemoryScope(()=>true));
  useLayoutEffect(()=>{
    const chat=useChatStore.subscribe((next,old)=>{
      if(next.currentProjectId!==old.currentProjectId||next.currentSessionId!==old.currentSessionId){
        selection.invalidate();return;
      }
      const p=next.projects.find(row=>row.id===next.currentProjectId),prevP=old.projects.find(row=>row.id===old.currentProjectId);
      const s=next.sessions.find(row=>row.id===next.currentSessionId),prevS=old.sessions.find(row=>row.id===old.currentSessionId);
      if(p?.path!==prevP?.path||p?.created_at!==prevP?.created_at||p?.archived!==prevP?.archived||
        s?.created_at!==prevS?.created_at||s?.project_id!==prevS?.project_id)selection.invalidate();
    });
    const panel=usePanelStore.subscribe((next,old)=>{
      if(next.activeBucket!==old.activeBucket||next.activeKey!==old.activeKey||next.expanded!==old.expanded||
        next.fullscreen!==old.fullscreen||next.parkedForInput!==old.parkedForInput)selection.invalidate();
    });
    return ()=>{selection.invalidate();chat();panel();};
  },[selection]);
  const host=useMemo<MemoryHost>(()=>({...baseHost,manualScope(){
    const shell=route?.capture(),workspace=selection.capture();
    return shell&&workspace?()=>shell()&&workspace():undefined;
  }}),[route,selection]);
  return <NaiveHost className="wb-memory-host" node={h(WorkbenchTheme,null,{default:()=>h(MemoryView,{host})})}/>;
}
