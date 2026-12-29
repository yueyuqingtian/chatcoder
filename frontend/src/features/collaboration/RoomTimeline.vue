<script setup lang="ts">
import {computed,ref,watch} from "vue";
import {NCollapseTransition} from "naive-ui";
import type {Job} from "../../../../client/src/components/collaboration/model";
import type {VerifiedTimelineStep} from "../../core/roomTimeline";
import VerifiedRoomSteps from "./VerifiedRoomSteps.vue";
import RoomJobPlan from "./RoomJobPlan.vue";
import RoomWorkSummary from "./RoomWorkSummary.vue";
const p=defineProps<{job:Job;round:number;steps:VerifiedTimelineStep[];en:boolean;autoTools?:boolean;autoThinking?:boolean}>();
const open=ref(false);
watch(()=>[p.round,p.job.agent,p.job.job_id],()=>{open.value=false;});
const split=computed(()=>{
  // 对齐旧 jobFlow.splitReply：最后一段正文与之后补到的工具留在汇报区，不能丢失或移到前面。
  if(p.job.state!=="done")return -1;
  for(let i=p.steps.length-1;i>=0;i--)if(p.steps[i].kind==="text")return i;
  return -1;
});
const before=computed(()=>p.steps.slice(0,split.value)),report=computed(()=>p.steps.slice(split.value));
</script>
<template>
  <template v-if="split>=0 && (split>0 || job.plan?.length)">
    <RoomWorkSummary :job="job" :open="open" :en="en" :tool-count="before.filter(x=>x.kind==='tool').length" :thinking-count="before.filter(x=>x.kind==='thinking').length" @toggle="open=!open"/>
    <NCollapseTransition :show="open" :appear="false"><div :inert="!open">
      <RoomJobPlan v-if="job.plan?.length" :plan="job.plan" :en="en"/>
      <VerifiedRoomSteps :job="job" :round="round" :steps="before" :en="en" :auto-tools="autoTools" :auto-thinking="autoThinking"/>
    </div></NCollapseTransition>
    <VerifiedRoomSteps :job="job" :round="round" :steps="report" :en="en" :auto-tools="autoTools" :auto-thinking="autoThinking"/>
  </template>
  <template v-else><RoomJobPlan v-if="job.plan?.length" :plan="job.plan" :en="en"/><VerifiedRoomSteps :job="job" :round="round" :steps="steps" :en="en" :auto-tools="autoTools" :auto-thinking="autoThinking"/></template>
</template>
