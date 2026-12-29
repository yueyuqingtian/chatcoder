import {useId} from "react";
import {h} from "vue";
import {roomNode,symbol} from "./RoomRolesBridge";
import type {AgentEnvelope,Subagent} from "../components/collaboration/model";
import {childStatus,messageSource} from "../components/collaboration/agentProgress";
import {operationSummary} from "../components/collaboration/operations";
import {Delegates,type Progress} from "../../../frontend/src/room-roles/Delegates";

export function AgentPort({children:agents,names,delegations,messages,session}:{
  children:Subagent[];names:Map<string,string>;delegations:number;
  messages?:AgentEnvelope[];session?:string;
}){
  const prefix=useId();
  const notes=(rows?:AgentEnvelope[],sid?:string)=>(rows??[]).filter(row=>row.text.trim())
    .map(row=>({id:row.id,source:messageSource(row,sid,names),text:row.text}));
  const view:Progress={
    prefix,symbol,delegations,count:messages?.length??0,messages:()=>notes(messages,session),
    children:agents.map(agent=>{
      const plan=agent.plan??[];
      const parent=agent.parent_id&&names.get(agent.parent_id);
      const failed=agent.stop_reason==="error",active=agent.state==="running";
      const step=plan.find(p=>p.status==="in_progress")?.step;
      const latest=agent.text||agent.messages?.at(-1)?.text;
      return {
        id:agent.id,name:names.get(agent.id)??agent.id,parent:!!parent,
        status:childStatus(agent),state:failed?"failed":agent.state,
        flag:failed?"fail":active?"running":undefined,
        summary:(agent.error||step||latest||agent.description||"").slice(0,200),
        details:()=>({
          parent:parent||undefined,description:agent.description,text:agent.text,error:agent.error,
          notes:notes(agent.messages,agent.id),
          plan:plan.map(p=>{
            const done=p.status==="completed",running=active&&p.status==="in_progress";
            return {status:p.status,step:p.step,state:done?"已完成":running?"执行中":"待办",
              icon:done?"checkCircle":running?"loading":"clockCircle"};
          }),
          calls:(agent.tools??[]).map(tool=>({key:tool.key,name:tool.name,summary:operationSummary(tool),
            label:tool.state==="done"?"已完成":tool.state==="failed"?"失败":
              tool.state==="stopped"?"已停止":active?"执行中":"未报告结果"})),
        }),
      };
    }),
  };
  return roomNode(()=>h(Delegates,{view}));
}
