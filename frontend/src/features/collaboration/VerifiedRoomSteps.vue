<script setup lang="ts">
import { computed, ref } from "vue";
import { NCollapseTransition } from "naive-ui";
import { chunkProcessIndices, type ProcessItem } from "../../../../client/src/components/chat/timeline.shared";
import { processGroupState } from "../../../../client/src/components/chat/processGroupState";
import { operationTree } from "../../../../client/src/components/collaboration/operations";
import type { Job } from "../../../../client/src/components/collaboration/model";
import type { VerifiedTimelineStep } from "../../core/roomTimeline";
import { ProcessHeading } from "../../plugins/processHeading";
import { ActionHeading } from "../../plugins/actionHeading";
import { actionLine, actionIcon, chevron } from "../../native-stream/processPresentation";
import {useRoomRead} from "./roomReadIntent";
import ThinkingDisclosure from "./ThinkingDisclosure.vue";
import CollabMarkdown from "./CollabMarkdown.vue";

const p=defineProps<{job:Job;round:number;steps:VerifiedTimelineStep[];en:boolean;autoTools?:boolean;autoThinking?:boolean}>();
const roomRead=useRoomRead();
const manual=ref(new Map<string,boolean>());
const running=computed(()=>p.job.state==="running");
const isAuto=(index:number)=>{
  const step=p.steps[index];
  return running.value&&(step.kind==="thinking"?!!p.autoThinking:step.kind==="tool"&&!!p.autoTools&&p.job.tools[step.index]?.state==="running");
};
// plan-ui02-1 只接收房间与成员归属已校验的时间线，正文作为边界，不能吞进相邻工具组。
const items=computed(()=>p.steps.map((step,i):ProcessItem=>{
  if(step.kind==="text")return {kind:"boundary"};
  if(step.kind==="thinking")return {kind:"thinking",expandKey:String(i)};
  const {nodes}=operationTree({...p.job,tools:[p.job.tools[step.index]]},p.round);
  return {kind:"tools",nodes};
}));
const groups=computed(()=>chunkProcessIndices(items.value,items.value.map((_,i)=>i)).map(chunk=>{
  const indices=chunk.kind==="item"?[chunk.index]:chunk.indices;
  const key="process:"+indices[0];
  const open=manual.value.get(key)??indices.some(isAuto);
  const active=running.value&&indices.some(i=>{
    const step=p.steps[i];
    return step.kind==="tool"?p.job.tools[step.index]?.state==="running":i===p.steps.length-1;
  });
  const state=chunk.kind==="group"?processGroupState(items.value,indices,active,{},active):null;
  return {indices,key,heading:state?{icon:actionIcon(state.tool),chevron,verb:state.verb,summary:state.summary,
    open,toggle:()=>manual.value.set(key,!open),busy:()=>active}:null};
}));
const rows=computed(()=>p.steps.map((step,i)=>{
  if(step.kind!=="tool")return step;
  const item=items.value[i];
  const node=item.kind==="tools"?item.nodes[0]:null;
  const tool=p.job.tools[step.index];
  const key="tool:"+step.key;
  const open=manual.value.get(key)??isAuto(i);
  const heading=node?.kind==="leaf"?actionLine(node.leaf,open,()=>manual.value.set(key,!open)):null;
  if(heading)heading.openFile=roomRead?.(p.round,p.job,tool,heading.path)??undefined;
  return {kind:"tool" as const,open,tool,heading};
}));
</script>

<template>
  <div v-for="group in groups" :key="group.key" :class="group.heading?'tc-node tc-process-group co-process':''">
    <ProcessHeading v-if="group.heading" :view="group.heading"/>
    <NCollapseTransition :show="!group.heading||group.heading.open" :appear="false">
      <div :class="{'tc-process-detail':group.heading}" :inert="group.heading&&!group.heading.open||undefined">
        <template v-for="i in group.indices" :key="i">
          <template v-for="row in [rows[i]]" :key="row.kind">
            <div v-if="row.kind==='text'" class="desk-answer turn-agent-text"><CollabMarkdown :streaming="running&&i===steps.length-1" :source="row.text" :en="en"/></div>
            <ThinkingDisclosure :auto="autoThinking&&running" v-else-if="row.kind==='thinking'" :label="en?'Thinking':'思考过程'" :text="row.text"/>
            <div v-else class="tc-node">
              <ActionHeading v-if="row.heading" :model="row.heading"/>
              <NCollapseTransition :show="row.open||!row.heading">
                <div class="tc-output" :inert="!row.open&&!!row.heading">
                  <pre v-for="(text,k) in [row.tool.args,row.tool.output,row.tool.diff].filter(Boolean)" :key="k">{{ text }}</pre>
                </div>
              </NCollapseTransition>
            </div>
          </template>
        </template>
      </div>
    </NCollapseTransition>
  </div>
</template>

<style scoped>
.tc-output pre { white-space:pre-wrap; overflow-wrap:anywhere; max-height:36vh; overflow:auto; line-height:1.5; }
</style>
