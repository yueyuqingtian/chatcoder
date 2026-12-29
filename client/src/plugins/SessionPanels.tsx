import { memo, useMemo } from "react";
import { h, type VNode } from "vue";
import { WorkbenchTheme } from "../../../frontend/src/theme";
import {
  BgTaskSection, GitRows, PlanSection, ProcessSection, SubagentSection, WorkflowSection,
  type ProgressState,
} from "../../../frontend/src/plugins/sessionPanels";
import {
  openGitPanel, openPlanDoc, revealPanelTab, type BgTaskSectionData, type GitSectionData,
  type PlanSectionData, type ProcessSectionData, type SubagentSectionData, type WorkflowSectionData,
} from "../components/chat/toolcard/useToolCardData";
import { subscribeTick } from "../components/chat/useRunningTicker";
import { GLYPHS } from "../components/icons";
import { NaiveHost } from "../components/ui/NaiveHost";
import { bgTaskElapsedSec, useBgTaskStore } from "../store/bgTasks";
import { useChatStore } from "../store/chat";
import { usePanelStore } from "../store/panel";
import { useWorkflowStore } from "../store/workflow";
import { bgCommandLine, formatBgElapsed } from "../utils/bgFormat";

// plan-20261216：沿用宿主会话数据。每栏有独立 Vue 生命周期，折起后不用保持悬浮体或订阅。
export const classicPanels = typeof window!=="undefined" && new URLSearchParams(window.location.search).get("legacy")==="1";
const icons=GLYPHS;
const mount = (name:string,body:()=>VNode) => <NaiveHost data-session-panel={name}
  style={{display:"contents"}} node={h(WorkbenchTheme,null,{default:body})}/>;
const showAgent=(id:number,name:string)=>usePanelStore.getState().openSubagent(id,name);

export const PlanPort=memo(function PlanPort({data}:{data:PlanSectionData}) {
  return mount("plan",()=>h(PlanSection,{state:{icons,title:data.title,awaiting:data.awaiting,
    open:()=>openPlanDoc(data.planDocPath)}}));
});

export const ProcessPort=memo(function ProcessPort({data}:{data:ProcessSectionData}) {
  const agents=useChatStore(s=>s.subagentMeta);
  const previous=useChatStore(s=>s.subsessionsByParent);
  // 只为升级前已落库的子会话建索引。同一个列表不再被每个步骤分别扫描两次。
  const titles=useMemo(()=>{
    const result=new Map<number,string>();
    for(const children of Object.values(previous)) {
      for(const child of children) result.set(child.id,child.title||"#"+child.id);
    }
    return result;
  },[previous]);
  const resolve:ProgressState["resolve"]=(id,kind)=>{
    const name=titles.get(id);
    if(kind==="subsession" && name) return {historical:true,name,status:"",
      open:()=>{void useChatStore.getState().switchSession(id);}};
    const agent=agents[id];
    return {historical:false,name:agent?.name ?? "",status:String(agent?.status ?? ""),
      open:agent?.name ? ()=>showAgent(id,agent.name) : undefined};
  };
  return mount("process",()=>h(ProcessSection,{state:{icons,entries:data.entries,resolve}}));
});

export const AgentPort=memo(function AgentPort({data}:{data:SubagentSectionData}) {
  return mount("subagent",()=>h(SubagentSection,{state:{...data,show:showAgent}}));
});

const showRun=(id:number)=>{
  useWorkflowStore.getState().focus(id);
  revealPanelTab("workflow");
};
export const WorkflowPort=memo(function WorkflowPort({data}:{data:WorkflowSectionData}) {
  return mount("workflow",()=>h(WorkflowSection,{state:{...data,show:showRun}}));
});

export const BackgroundPort=memo(function BackgroundPort({data}:{data:BgTaskSectionData}) {
  const tasks=data.tasks.map(task=>({
    id:task.shellId, title:bgCommandLine(task.command)||task.shellId,
    full:task.command.trim().slice(0,800),stopping:task.stopping,
    elapsed:(now:number,en:boolean)=>formatBgElapsed(bgTaskElapsedSec(task,now),en),
  }));
  const stop=(id:string)=>{void useBgTaskStore.getState().stop(data.sessionId,id);};
  return mount("bgtask",()=>h(BgTaskSection,{state:{icons,tasks,tick:subscribeTick,stop}}));
});

interface GitProps {
  data:GitSectionData;
  branchOpen:boolean;
  bind:(button:HTMLButtonElement|null)=>void;
  toggle:()=>void;
}
export const GitRowsPort=memo(function GitRowsPort({data,branchOpen,bind,toggle}:GitProps) {
  return mount("git",()=>h(GitRows,{state:{...data,icons,multiple:data.repos.length>1,
    branchOpen,bind,toggle,open:openGitPanel}}));
});
