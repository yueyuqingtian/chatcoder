// 此设置插件独立按需加载；宿主适配器只转接能力，界面由对应的 Vue 单文件组件负责。
import { defineComponent, h, onBeforeUnmount, watch } from "vue";
import { api } from "../../../client/src/api/client";
import { parseServerTime } from "../../../client/src/utils/time";
import type { MemoryHost } from "../core/memory";
import { createManualMemoryScope } from "../core/memoryManual";
import { memoryManualHost, memoryManualLedger } from "../features/settings/memoryManualHost";
import { memoryPreferenceHost } from "../features/settings/memoryPreference";
import { MemoryView } from "../plugins/memory";
import { scopeProp as props } from "../native-desk/contract";

async function ensure(request:Promise<{ok:boolean}>){
  if(!(await request).ok)throw Error("记忆操作未确认");
}
export const memory=defineComponent({
  name:"NativeMemory",props,
  setup({scope}){
    const lease=createManualMemoryScope(()=>scope.route==="settings"&&scope.settingsTab==="memory"&&!scope.commands);
    watch([()=>scope.route,()=>scope.settingsTab,()=>scope.panel,()=>scope.full,()=>scope.commands,
      ()=>scope.projectId,()=>scope.sessionId,()=>scope.profile,
      ()=>scope.projects.find(p=>p.id===scope.projectId)?.path,
      ()=>scope.projects.find(p=>p.id===scope.projectId)?.created_at,
      ()=>scope.projects.find(p=>p.id===scope.projectId)?.archived,
      ()=>scope.sessions.find(s=>s.id===scope.sessionId)?.created_at,
      ()=>scope.sessions.find(s=>s.id===scope.sessionId)?.project_id,
    ],lease.invalidate,{flush:"sync"});
    onBeforeUnmount(lease.invalidate);
    const host:MemoryHost={
      ...memoryPreferenceHost,
      list:api.listMemories,totals:api.countMemories,
      manual:memoryManualHost,manualLedger:memoryManualLedger,manualScope:lease.capture,
      edit:(id,text)=>ensure(api.updateMemory(id,{text})),
      promote:(id,level)=>ensure(api.promoteMemory(id,level)),
      remove:id=>ensure(api.deleteMemory(id)),
      time(s){
        if(!s)return "";
        const n=parseServerTime(s);
        return Number.isFinite(n)?new Date(n).toLocaleString(undefined,{
          year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",
        }):"";
      },
      notify:()=>scope.notify("记忆操作未能全部确认，请刷新核对。")
    };
    return ()=>h("div",{class:"wb-memory-host"},[h(MemoryView,{host})]);
  }
});
