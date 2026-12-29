// 此设置插件独立按需加载；宿主适配器只转接能力，界面由对应的 Vue 单文件组件负责。
import { h, onBeforeUnmount, ref, watch } from "vue";
import { api } from "../../../client/src/api/client";
import { FlowSettings } from "../plugins/flowSettings";
import { serialWrites } from "../core/general";
import { flowSettings, type FlowHost, type FlowPatch } from "../core/flowSettings";
import { flowDraftHost } from "../core/flowDraftHost";
import { deskPage } from "./contract";

const writer=serialWrites<FlowPatch>(async patch=>{await api.setGlobalSettings(patch);});
let leaving:Promise<unknown>=Promise.resolve();
export const NativeWorkflows=deskPage("NativeWorkflows",s=>{
  const ownerEpoch=ref(0);
  let alive=true;
  watch([()=>s.route,()=>s.settingsTab],()=>{ownerEpoch.value++;},{flush:"sync"});
  onBeforeUnmount(()=>{alive=false;ownerEpoch.value++;});
  const host:FlowHost={
    async get(signal){
      await leaving;
      await writer.after();
      return flowSettings(await api.getGlobalSettings(signal));
    },
    save:writer.save,
    finish(done){leaving=Promise.all([leaving,done]).then(()=>undefined);},
    fail:()=>s.notify("工作流设置未能保存，请重新打开设置检查。"),
    pool:signal=>api.workflowPool(signal),
    async templates(signal){
      const templates=await api.listWorkflowTemplates(signal);
      if(!Array.isArray(templates))throw Error("模板列表不是数组");
      return templates;
    },
    create:name=>api.createWorkflowTemplate(name),copy:key=>api.copyWorkflowPreset(key),
    enable:(key,enabled)=>api.patchWorkflowTemplate(key,{enabled}),remove:key=>api.deleteWorkflowTemplate(key),
    subagents:()=>s.openSettings("subagents"),
    draft:flowDraftHost(()=>{
      const epoch=ownerEpoch.value;
      return ()=>alive&&ownerEpoch.value===epoch&&s.route==="settings"&&s.settingsTab==="workflows";
    }),
  };
  return ()=>h(FlowSettings,{host,isolated:!!s.profile?.isolated});
});
