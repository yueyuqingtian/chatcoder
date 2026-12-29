import { useId, useMemo } from "react";
import { h } from "vue";
import { useChatStore } from "../../store/chat";
import { useTsFoldStore } from "../../store/tsFold";
import { openExtensionsManager } from "../../store/navIntent";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { useSummaryData, fmtDuration } from "../../components/panel/TaskSummaryPanel";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { TaskSummary, type SummaryActions, type SummaryData } from "../../../../frontend/src/panels/TaskSummary";

function Current({visible}:{visible:boolean}){
  const viewId=useId();
  const state=useSummaryData(visible);
  const key=(state.sessionId??"new")+":";
  const progress=useTsFoldStore(s=>!!s.folded[key+"progress"]);
  const subagents=useTsFoldStore(s=>!!s.folded[key+"subagents"]);
  const extensions=useTsFoldStore(s=>!!s.folded[key+"extensions"]);
  const agents=useMemo(()=>state.subagents.map(row=>({
    id:row.id,name:row.meta.name,label:row.meta.workflow?"工作流 · "+row.meta.workflow.node_title:row.meta.name,
    tone:row.status,elapsed:fmtDuration(row.meta.startedAt,row.meta.endedAt),
  })),[state.subagents,state.progressRows]);
  const data:SummaryData={
    loading:state.sessionLoading,failed:!!state.sessionLoadError,title:state.session?.title||"当前会话",
    goal:state.goalActive?{text:state.session?.goal_text||"",turns:state.session?.goal_turns_used??0}:undefined,
    pristine:state.pristine,status:state.head,pending:state.hasPendingPlan,steps:state.progressRows,
    done:state.progressDone,agents,extensions:state.extUses,files:state.productFiles,folds:{progress,subagents,extensions},
  };
  const act:SummaryActions={
    fold:id=>useTsFoldStore.getState().toggle(key+id),
    confirm:value=>state.confirmPlanTurn(value),
    file:state.openFile,openAgent:state.openSubagent,
    locate:id=>useChatStore.getState().requestScrollTo({threadId:id}),
    manage:openExtensionsManager,
  };
  return <NaiveHost className="wb-panel-root" node={h(WorkbenchTheme,null,{default:()=>h(TaskSummary,{viewId,data,act})})}/>;
}
export function TaskSummaryPanel({visible=true}:{visible?:boolean}){
  const id=useChatStore(s=>s.currentSessionId);
  return <Current key={id??"new"} visible={visible}/>;
}
