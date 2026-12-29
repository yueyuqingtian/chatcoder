<script setup lang="ts">
import {ref,computed,watch,onMounted,onBeforeUnmount,nextTick} from "vue";
import {NPagination} from "naive-ui";
import DadaEmpty from "../../design/DadaEmpty.vue";
import type {ListView,WorkflowLine} from "../../panels/Workflow";
const p=defineProps<{view:ListView}>(),page=ref(1),size=32,choices=["open","paused","all"] as const,labels=["进行中","已暂停","全部"];
watch(()=>p.view.filter,()=>page.value=1);watch(()=>p.view.length,total=>page.value=Math.min(page.value,Math.max(1,Math.ceil(total/size))));
const start=computed(()=>(page.value-1)*size),rows=computed(()=>Array.from({length:Math.max(0,Math.min(size,p.view.length-start.value))},(_,i)=>p.view.at(i+start.value)));
function key(e:KeyboardEvent){if(e.isComposing||e.keyCode===229)return;const at=choices.indexOf(p.view.filter),next=e.key==="Home"?0:e.key==="End"?2:e.key==="ArrowLeft"?(at+2)%3:e.key==="ArrowRight"?(at+1)%3:-1;
 if(next<0)return;e.preventDefault();e.stopPropagation();p.view.setFilter(choices[next]);(e.currentTarget as HTMLElement).querySelectorAll("button")[next]?.focus();}
const summary=(r:WorkflowLine)=>[r.flows>0?r.flows+" 个子工作流":"",r.duration?"耗时 "+r.duration:""].filter(Boolean).join(" · ");
const ratio=(r:WorkflowLine)=>r.total>0?Math.min(Math.max(r.done/r.total,0),1):0;
// 分段滑块按当前按钮实测，在计数、字体或面板改变时跟随；不为已选项重排整张列表。
const segment=ref<HTMLElement>(),thumb=ref({x:0,w:0});let ro:ResizeObserver|undefined;
function measure(){const b=segment.value?.querySelector<HTMLElement>('[aria-selected=true]');if(b&&(b.offsetLeft!==thumb.value.x||b.offsetWidth!==thumb.value.w))thumb.value={x:b.offsetLeft,w:b.offsetWidth};}
onMounted(()=>{measure();if(segment.value&&typeof ResizeObserver!=="undefined"){ro=new ResizeObserver(measure);ro.observe(segment.value);segment.value.querySelectorAll("button").forEach(el=>ro?.observe(el));}});
onBeforeUnmount(()=>ro?.disconnect());watch(()=>[p.view.filter,...choices.map(k=>p.view.counts[k])],()=>nextTick(measure));
const count=(v:number)=>v>=10000?(v/1000).toFixed(v>=100000?0:1).replace(/\.0$/,"")+"k":v.toLocaleString();
</script>
<template><div class="wf-list-wrap ni-run-list"><div class="wf-toolbar">
  <div ref="segment" role="tablist" class="ui-seg seg-sm" aria-label="筛选工作流" @keydown="key"><span v-if="thumb.w" class="ui-seg-thumb" aria-hidden="true" :style="{transform:'translateX('+thumb.x+'px)',width:thumb.w+'px'}"/>
    <button v-for="(v,i) in choices" :key="v" type="button" role="tab" :data-value="v" class="ui-seg-item" :class="{'is-active':view.filter===v}" :aria-label="labels[i]" :aria-selected="view.filter===v" :tabindex="view.filter===v?0:-1" @click="view.setFilter(v)"><span class="ui-seg-label">{{labels[i]}}</span><span class="ui-seg-count">{{count(view.counts[v])}}</span></button></div>
  </div><div v-if="view.length>size" class="wf-page-position"><span aria-live="polite">{{start+1}}–{{start+rows.length}} / {{view.length}}</span><NPagination v-model:page="page" size="small" :page-size="size" :item-count="view.length" :page-slot="5"/></div>
  <ul v-if="rows.length" :key="view.filter+':'+page" class="wf-list" aria-label="工作流列表"><li v-for="r in rows" :key="r.id">
    <button type="button" class="wf-run" :data-status="r.status" @click="r.open"><span class="wf-run-main"><span class="wf-run-title">{{r.title}}</span><span class="ui-badge bd-xs" :class="['bd-'+r.badge.tone,'bd-'+r.badge.variant]">{{r.badge.label}}</span></span>
      <span class="wf-run-foot"><span class="wf-run-progress"><svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true" stroke-width="2.5"><circle cx="10" cy="10" r="7" stroke="var(--border)"/><circle cx="10" cy="10" r="7" stroke="var(--info)" pathLength="1" stroke-linecap="round" :stroke-dasharray="ratio(r)+' 1'" transform="rotate(-90 10 10)" :opacity="ratio(r)?1:0"/></svg><span class="wf-run-count">{{r.done}}/{{r.total}} 步</span></span>
      <span class="wf-run-meta">{{summary(r)}}</span><span class="wf-run-time">{{r.time}}</span></span>
    </button></li></ul><DadaEmpty v-else size="sm" heading="这个分类下没有工作流"/>
</div></template>
<style scoped>.ni-run-list{padding:12px;box-sizing:border-box;line-height:1.6}.ni-run-list .wf-run-foot{gap:8px}</style>

<style>
/* 只校正右栏工作流在石墨暗色下的旧版层级，不向共享主题根或中栏注入变量。 */
:root[data-theme="dark"][data-world="graphite"] .ni-workflow .ni-run-list{
  --text-1:#f2f5f9;--text-3:#b2bdcb;
  --surface-inset:#262626;--surface-inset-border:rgba(249,249,249,.08);
}
</style>
