import { h,type VNodeChild } from "vue";
import { api } from "../../api/client";
import { usePanelStore } from "../../store/panel";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { WorkflowPanel as Host,type WorkflowViews } from "../../components/workflow/WorkflowPanel";
import {
  ATTEMPT_MODE_LABEL, ATTEMPT_STATUS_LABEL, KIND_LABEL, ROUND_OUTCOME_LABEL, currentNote, durationText,
  formatTime, nodeStatusView, reviewRoundsOf, reworkCount, runStatusView, subflowCount,
} from "../../components/workflow/workflowModel";
import { fields, notice, PresetPicker } from "../../../../frontend/src/panels/WorkflowDrafts";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { RunList,starters,detail,steps,type Step,type WorkflowLine } from "../../../../frontend/src/panels/Workflow";

function region(create:()=>VNodeChild){
  return <NaiveHost className="wb-workflow-region" node={h(WorkbenchTheme,null,{default:create})}/>;
}

/** 使用现有工作流快照和受控入口，不让插件直接执行流转命令或操作底层会话。 */
const views:WorkflowViews={
  notice:view=>region(()=>notice(view)),
  presets:view=>region(()=>h(PresetPicker,{view})),
  fields:view=>region(()=>fields(view)),
  list(sessionId,shown,counts,filter,setFilter,open){
    const at=(i:number):WorkflowLine=>{
      const r=shown[i];
      return {id:r.id,title:r.title||"未命名工作流",status:r.status,badge:runStatusView(r.status,r.closed_reason),
        done:r.progress?.done??0,total:r.progress?.total??0,flows:subflowCount(r),
        duration:durationText(r.started_at,r.finished_at,Date.now()),time:formatTime(r.updated_at??r.started_at),
        open:()=>open(r.id)};
    };
    return region(()=>h(RunList,{key:sessionId,view:{filter,counts,setFilter,length:shown.length,at}}));
  },
  starters:(ask,preset)=>region(()=>starters(ask,preset)),
  detail(snap,stats,saved,back,save){
    const r=snap.run;
    return region(()=>detail({title:r.title||"未命名工作流",badge:runStatusView(r.status,r.closed_reason),stats,
      saved,back,save,goal:r.goal,rationale:r.rationale,note:currentNote(snap),used:r.token_used,budget:r.token_budget,enabled:!!r.graph}));
  },
  steps(programId,flow){
    const key=flow.run.package_key??"";
    const items:Step[]=flow.nodes.map(n=>{
      const status=nodeStatusView(n.status),reworks=reworkCount(n),id=n.agent_id;
      const subtitle=[KIND_LABEL[n.kind]??n.kind,n.role,reworks>0?"返工 "+reworks+" 轮":""].filter(Boolean).join(" · ");
      return {id:n.id,title:n.title,state:status.icon,status:status.label,subtitle,tries:n.attempt_no,
        reason:n.status==="waiting_human"?null:n.reason,
        open:id==null?undefined:()=>usePanelStore.getState().openSubagent(id,n.title),
        rounds:n.kind==="review"?reviewRoundsOf(n).map(r=>({no:r.round,issues:r.issues.length,failed:r.checks_ok===false,
          outcome:r.outcome,label:ROUND_OUTCOME_LABEL[r.outcome]??r.reason,summary:r.summary,note:r.user_note})):[],
        async load(){
          const rows=await api.workflowNodeAttempts(programId,key,n.key);
          return rows.map(a=>({no:a.attempt_no,status:a.status,reason:a.reason,date:formatTime(a.started_at),
            heading:"第 "+a.attempt_no+" 次 · "+(ATTEMPT_MODE_LABEL[a.mode]??a.mode)+" · "+(ATTEMPT_STATUS_LABEL[a.status]??a.status)}));
        },
      };
    });
    return region(()=>steps(items));
  },
};
export function WorkflowPanel(props:{visible:boolean;sessionId:number|null}){
  return <Host {...props} views={views}/>;
}
