<script setup lang="ts">
import {computed} from "vue";
import {NButton,NSpin} from "naive-ui";
import type {NativeScope} from "../native/scope";
import {useWorkflowSession} from "../native-inspector/workflows";
import WorkflowProgram from "../features/inspector/WorkflowProgram.vue";
import WorkflowDialog from "../features/inspector/WorkflowDialog.vue";
const p=defineProps<{scope:NativeScope;session:number;project:number;run:number;current:()=>boolean;close:()=>void}>();
const target={sequence:1,kind:"workflow" as const,run:p.run};
const {s,view,refresh,program,dialog}=useWorkflowSession({
  get visible(){return p.current();},get scope(){return p.scope;},kind:"workflow",owner:{sessionId:p.session,projectId:p.project},
  request:target,launch:(kind,reason)=>{
    if(kind!=="subagent"||!p.current()||!Number.isSafeInteger(reason?.thread)||!reason?.thread)return;
    const snap=view.value;
    if(!snap||snap.run.session_id!==p.session||snap.run.id!==p.run)return;
    const node=snap.flows.flatMap(f=>f.nodes).find(n=>n.agent_id===reason.thread);
    if(!node)return;
    const sequence=(p.scope.panelRequest?.sequence??0)+1;
    p.scope.openPanel("subagent");
    p.scope.panelRequest={sequence,kind:"subagent",sessionId:p.session,projectId:p.project,thread:node.agent_id!,
      threadName:node.title};
  },
},p.session);
const current=computed(()=>{
  const snap=view.value;
  if(!p.current()||!snap||snap.run.session_id!==p.session||snap.run.id!==p.run)return null;
  const v=program(snap);
  return {...v,header:{...v.header,back:p.close}};
});
const modal=computed(()=>current.value?dialog():null);
</script>
<template>
 <section v-if="p.current()" class="ni-workflow is-inline wb-flow-workspace" aria-label="本轮工作流">
  <WorkflowProgram v-if="current" :v="current"/>
  <p v-else-if="s.error" role="alert">{{s.error}} <NButton size="small" quaternary @click="refresh">重新读取</NButton></p>
  <p v-else-if="s.bySession[p.session]&&!s.focusId" role="status">未能在当前会话中对照该工作流，未提供操作。</p>
  <NSpin v-else size="small"/>
  <WorkflowDialog v-if="modal" :v="modal"/>
 </section>
</template>
