<script setup lang="ts">
import {computed,ref,watch} from "vue";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import {workDuration} from "../../core/workDuration";
import {TimeHandle} from "../../plugins/messageActions";
import NativeToolGroup from "../../native-stream/NativeToolGroup.vue";
import ThinkingRow from "../../native-stream/ThinkingRow.vue";
import WorkSection from "../../native-stream/WorkSection.vue";
import {memberProcess} from "./collabProcessAdapter";
import type {TeamProcess} from "./team";

const p=defineProps<{source:TeamProcess;room:number;round:number;active?:boolean;autoTools?:boolean;autoThink?:boolean}>();
const view=computed(()=>memberProcess(p.source,p.room,p.round,!!p.active));
const open=ref(false);
watch(()=>p.active,()=>{open.value=false;});
const timer=computed(()=>{
  const start=p.source.started_at??p.source.started,end=p.source.ended_at??p.source.ended;
  const span=start&&end?Math.max(0,end-start):0;
  return {duration:span>=1000?workDuration(span,false,true):start&&end?"不到 1 秒":"",
    canCollapse:true,enabled:true,collapsed:!open.value,change(){open.value=!open.value;}};
});
</script>

<template>
  <div v-if="view.blocks.length" class="co2-process">
    <TimeHandle v-if="!active" :view="timer" :clock="{d:GLYPHS.clockCircle,size:14,stroke:1.8,name:'clock'}"/>
    <WorkSection :process="true" :open="!!active||open">
      <template v-for="(block,index) in view.blocks" :key="block.key">
        <NativeToolGroup v-if="block.kind!=='item'" :model="view.model" :pending="view.pending"
          :groups="block.kind==='tools'?block.groups:undefined" :flat="block.kind==='tools'&&block.flat"
          :parts="block.kind==='mixed'?block.parts:undefined" :resume-open="!!active&&autoTools"
          :live-tail="!!active&&index===view.blocks.length-1" :live-thinking="active&&block.kind==='mixed'&&view.tail?.msg_type==='thinking'?String(view.tail.content.text??''):undefined">
          <template #reasoning="{item}">
            <ThinkingRow :text="String(item.content.text??'')" :expanded="autoThink" :live="active&&item===view.tail"/>
          </template>
        </NativeToolGroup>
        <ThinkingRow v-else-if="block.item.msg_type==='thinking'" :text="String(block.item.content.text??'')"
          :live="active&&block.item===view.tail" :expanded="autoThink"/>
      </template>
      <small v-if="source.truncated">交流共使用 {{source.tool_count}} 次工具，当前仅显示已归档的预览。</small>
    </WorkSection>
  </div>
</template>
