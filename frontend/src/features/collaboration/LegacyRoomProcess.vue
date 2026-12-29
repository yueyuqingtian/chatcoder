<script setup lang="ts">
import {computed,ref} from "vue";
import {NCollapseTransition} from "naive-ui";
import type {Job} from "../../../../client/src/components/collaboration/model";
import {operationTree} from "../../../../client/src/components/collaboration/operations";
import {ActionHeading} from "../../plugins/actionHeading";
import {actionLine} from "../../native-stream/processPresentation";
import RoomJobPlan from "./RoomJobPlan.vue";
import RoomWorkSummary from "./RoomWorkSummary.vue";
import {useRoomRead} from "./roomReadIntent";
import ThinkingDisclosure from "./ThinkingDisclosure.vue";
const p=defineProps<{job:Job;round:number;thinking:string;en:boolean}>();
const roomRead=useRoomRead();
const open=ref(false), expanded=ref(new Set<string>());
const canFold=computed(()=>Boolean(p.job.text.trim()));
function toggle(key:string){const v=new Set(expanded.value);v.has(key)?v.delete(key):v.add(key);expanded.value=v;}
// 旧格式只保证 tools 数组的顺序。不要伪造和正文交错的时间线，也不要执行工具。
const rows=computed(()=>p.job.tools.map(tool=>{
 const node=operationTree({...p.job,tools:[tool]},p.round).nodes[0],shown=expanded.value.has(tool.key);
 const head=node?.kind==="leaf"?actionLine(node.leaf,shown,()=>toggle(tool.key)):null;
 if(head)head.openFile=roomRead?.(p.round,p.job,tool,head.path)??undefined;
 return {tool,shown,head};
}));
</script>
<template>
  <section class="tc-node co-process co-legacy-process">
    <RoomWorkSummary v-if="canFold" :job="job" :open="open" :en="en" :tool-count="job.tools.length" :thinking-count="thinking?1:0" @toggle="open=!open"/>
    <NCollapseTransition :show="open||!canFold" :appear="false">
      <div class="tc-process-detail" :inert="canFold&&!open">
        <RoomJobPlan v-if="job.plan?.length" :plan="job.plan" :en="en"/>
        <ThinkingDisclosure v-if="thinking" :label="en?'Thinking':'思考过程'" :text="thinking"/>
        <div v-for="r in rows" :key="r.tool.key" class="tc-node">
          <ActionHeading v-if="r.head" :model="r.head"/>
          <button v-else type="button" :aria-expanded="r.shown" @click="toggle(r.tool.key)">{{r.tool.name}}</button>
          <NCollapseTransition :show="r.shown" :appear="false"><div class="tc-output" :inert="!r.shown">
            <pre v-for="(v,i) in [r.tool.args,r.tool.output,r.tool.diff].filter(Boolean)" :key="i">{{v}}</pre>
          </div></NCollapseTransition>
        </div>
      </div>
    </NCollapseTransition>
  </section>
</template>
<style scoped>
.tc-output pre{white-space:pre-wrap;overflow-wrap:anywhere;overflow:auto;max-height:36vh}
</style>
