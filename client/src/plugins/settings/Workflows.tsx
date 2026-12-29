import { useLayoutEffect,useMemo } from "react";
import { h } from "vue";
import { api } from "../../api/client";
import { useChatStore } from "../../store/chat";
import { useWorkflowStore } from "../../store/workflow";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { FlowSettings } from "../../../../frontend/src/plugins/flowSettings";
import { serialWrites } from "../../../../frontend/src/core/general";
import { flowSettings,type FlowHost,type FlowPatch } from "../../../../frontend/src/core/flowSettings";
import { flowDraftHost } from "../../../../frontend/src/core/flowDraftHost";

const writer=serialWrites<FlowPatch>(async patch=>{await api.setGlobalSettings(patch);});
let leaving:Promise<unknown>=Promise.resolve();

function createHost(draft:FlowHost["draft"]):FlowHost{
  return {
    async get(signal){
      await leaving;
      await writer.after();
      return flowSettings(await api.getGlobalSettings(signal));
    },
    save:writer.save,
    finish(done){leaving=Promise.all([leaving,done]).then(()=>undefined);},
    fail:()=>useChatStore.setState({error:"工作流设置未能保存，请重新打开设置检查。"}),
    async pool(signal){
      const pool=await api.workflowPool(signal);
      if(!signal.aborted)useWorkflowStore.setState({pool});
      return pool;
    },
    async templates(signal){
      const templates=await api.listWorkflowTemplates(signal);
      if(!Array.isArray(templates))throw Error("模板列表不是数组");
      if(!signal.aborted)useWorkflowStore.setState({templates});
      return templates;
    },
    create:name=>api.createWorkflowTemplate(name),
    copy:key=>api.copyWorkflowPreset(key),
    enable:(key,enabled)=>api.patchWorkflowTemplate(key,{enabled}),
    remove:key=>api.deleteWorkflowTemplate(key),
    subagents:()=>window.dispatchEvent(new CustomEvent("chatcoder:open-settings-tab",{detail:{tab:"subagents"}})),
    draft,
  };
}

export default function Workflows(){
  const {owner,node}=useMemo(()=>{
    const owner={active:false,epoch:0};
    const host=createHost(flowDraftHost(()=>{
      const epoch=owner.epoch;
      return ()=>owner.active&&owner.epoch===epoch;
    }));
    return {owner,node:h(WorkbenchTheme,null,{default:()=>h(FlowSettings,{host})})};
  },[]);
  // Settings PageTransition rekeys on tab change. Its React lifetime is independent from
  // Vue's render batching; a late PATCH must not use an editor from an earlier mount.
  useLayoutEffect(()=>{
    owner.active=true;
    return ()=>{owner.active=false;owner.epoch++;};
  },[owner]);
  return <NaiveHost node={node}/>;
}
