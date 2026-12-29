import { useMemo } from "react";
import { h, type VNode } from "vue";
import { api } from "../../api/client";
import { useChatStore } from "../../store/chat";
import { useVisibleChat } from "../../store/visibleChat";
import { subagentState } from "../../components/chat/subagentStatus";
import { changedFilesOf } from "../../components/chat/timeline";
import { subscribeTick } from "../../components/chat/useRunningTicker";
import { ATTEMPT_MODE_LABEL, ATTEMPT_STATUS_LABEL, formatTime } from "../../components/workflow/workflowModel";
import { parseServerTime } from "../../utils/time";
import { PluginSlot } from "../registry";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { AgentHead, AgentNote, type AgentOps, type AgentSummary } from "../../../../frontend/src/panels/Subagent";

function stamp(date?:string|null){const n=parseServerTime(date);return Number.isFinite(n)?n:null;}
function themed(render:()=>VNode){return h(WorkbenchTheme,null,{default:render});}
export function SubagentPanel({threadId,agentName,visible=true}:{
  threadId?:number;agentName?:string;visible?:boolean;
}){
  const session=useChatStore(s=>s.currentSessionId);
  const meta=useVisibleChat(s=>threadId==null?undefined:s.subagentMeta[threadId],visible);
  const messages=useVisibleChat(s=>threadId==null?undefined:s.subagentMessages[threadId],visible);
  const tokens=useVisibleChat(s=>threadId==null?0:s.subagentTokens[threadId]??0,visible);
  const files=useMemo(()=>messages?changedFilesOf(messages).length:0,[messages]);
  const state=subagentState(meta?.status);
  const anchored=meta&&(meta.turnId!=null||meta.taskId!=null||meta.programId!=null||meta.spawnMessageId!=null);
  const empty=state!=="running"&&!messages?.length&&(meta?.messageCount===0||(!anchored&&meta?.messageCount==null));
  if(!meta||empty||threadId==null){
    return <NaiveHost className="subagent-panel wb-agent-empty" node={themed(()=>h("div",[
      h("strong",threadId==null?"未指定子代理":"这个子代理没有可查看的过程"),
      h("p","它可能已被清理，或不属于当前会话。可以关闭此标签，主会话的执行不受影响。"),
    ]))}/>;
  }
  const node=meta.workflow??null;
  const view:AgentSummary={
    title:agentName||meta.name||"子代理 #"+threadId,state,
    status:state==="running"?"执行中…":state==="done"?"已完成":
      state==="failed"||state==="stopped"?(state==="failed"?"失败":"已停止")+(meta.error?"："+meta.error:""):meta.status,
    started:stamp(meta.startedAt),ended:stamp(meta.endedAt),
    messages:messages?.length??0,files:Math.max(files,meta.filesCount??0),tokens:Math.max(tokens,meta.tokens??0),
    node,visible,
  };
  const ops:AgentOps={
    tick:subscribeTick,
    async stop(){
      const current=useChatStore.getState();
      if(session==null||session!==current.currentSessionId||subagentState(current.subagentMeta[threadId]?.status)!=="running")return;
      await api.cancelSessionSubagent(session,threadId);
      if(session===useChatStore.getState().currentSessionId)await useChatStore.getState().loadSessionSubagents();
    },
    async history(){
      if(node?.program_id==null||!node.flow_key)return [];
      const rows=await api.workflowNodeAttempts(node.program_id,node.flow_key,node.node_key);
      return rows.map(a=>({
        no:a.attempt_no,state:a.status,time:formatTime(a.started_at),reason:a.reason,
        heading:"第 "+a.attempt_no+" 次 · "+(ATTEMPT_MODE_LABEL[a.mode]??a.mode)+" · "+(ATTEMPT_STATUS_LABEL[a.status]??a.status),
      }));
    },
    async send(text){
      if(!node||node.program_id==null||!node.flow_key||session!==useChatStore.getState().currentSessionId)throw Error("节点已切换");
      await api.addWorkflowNodeNote(node.program_id,node.flow_key,node.node_key,text);
    },
  };
  const note=node&&node.program_id!=null&&node.flow_key&&(node.status==="running"||node.status==="recovering");
  // 继续使用共享 message-flow，保留主/子线程订阅、缓冲和可见性语义；Vue 不接收原始消息。
  return <div className="subagent-panel wb-agent" key={String(session)+":"+threadId}>
    <NaiveHost node={themed(()=>h(AgentHead,{view,ops}))}/>
    <div className="subagent-panel-body">
      <PluginSlot slot="message-flow" source="subagent" threadId={threadId} visible={visible} className="subagent-flow"/>
    </div>
    {note&&<NaiveHost key={node.node_id} node={themed(()=>h(AgentNote,{send:ops.send}))}/>}
  </div>;
}
