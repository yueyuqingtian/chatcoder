<script setup lang="ts">
import {computed,nextTick,onBeforeUnmount,onMounted,ref,watch} from "vue";
import {NTooltip} from "naive-ui";
import type {Step} from "../../panels/Workflow";
import WorkflowStatusIcon from "./WorkflowStatusIcon.vue";
const p=defineProps<{items:Step[]}>(),box=ref<HTMLElement>(),list=ref<HTMLElement>(),geom=ref({width:0,centers:[] as number[]});
const rows=computed(()=>p.items.filter(r=>r.track)),pairs=computed(()=>{const ix=new Map(rows.value.map((r,i)=>[r.track!.key,i]));return rows.value.flatMap((r,i)=>{const j=r.track!.to?ix.get(r.track!.to):undefined;return j!=null&&j!==i?[[i,j]]:[];});});
// 测量轨道的实际中心，避免窄面板中折返关系的弧线指向错误的步骤。
function measure(){if(box.value&&list.value)geom.value={width:box.value.clientWidth,centers:[...list.value.children].map(n=>{const el=n as HTMLElement;return el.offsetLeft+el.offsetWidth/2;})};}
let observer:ResizeObserver|undefined;
onMounted(()=>{measure();if(box.value&&typeof ResizeObserver!=="undefined"){observer=new ResizeObserver(measure);observer.observe(box.value);}});
watch(()=>rows.value.map(x=>x.track?.key).join(":"),()=>nextTick(measure));onBeforeUnmount(()=>observer?.disconnect());
function arc(a:number,b:number){const x=geom.value.centers[a],y=geom.value.centers[b];return x==null||y==null?"":"M"+x+" 0 C"+x+" 24, "+y+" 24, "+y+" 0";}
</script>
<template><div v-if="rows.length" ref="box" class="wf-track-wrap"><ol ref="list" class="wf-track" aria-label="步骤"><li v-for="r in rows" :key="r.id" class="wf-step" :data-status="r.track!.tone">
  <NTooltip :delay="300" :style="{maxWidth:'min(360px,85vw)',overflowWrap:'anywhere'}"><template #trigger><component :is="r.open?'button':'span'" :type="r.open?'button':undefined" class="wf-step-btn" :class="{'is-static':!r.open}" :aria-label="[r.title,r.track!.kindFull,r.status,r.reason].filter(Boolean).join(' · ')" @click="r.open?.()">
    <span class="wf-step-ic"><WorkflowStatusIcon :tone="r.track!.tone" :label="r.status"/></span><span class="wf-step-name">{{r.track!.kind}}</span><span v-if="r.track!.rework>0" class="wf-step-rework" :aria-label="'返工 '+r.track!.rework+' 次'">↺ {{r.track!.rework}}{{r.track!.limit!=null?'/'+r.track!.limit:''}}</span>
  </component></template>{{[r.title,r.track!.kindFull,r.status,r.reason].filter(Boolean).join(' · ')}}</NTooltip></li></ol><svg v-if="pairs.length&&geom.width" class="wf-track-arcs" :width="geom.width" height="12" :viewBox="'0 0 '+geom.width+' 12'" aria-hidden="true"><path v-for="pair in pairs" :key="pair.join('-')" class="wf-track-arc" :d="arc(pair[1],pair[0])"/></svg></div></template>
