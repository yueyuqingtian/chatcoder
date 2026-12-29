<script setup lang="ts">
import {computed,ref,watch,nextTick} from "vue";
import {NInput,NButton,NPagination} from "naive-ui";
import type {DraftCatalog} from "../../core/workflowDrafts";import WorkflowNotice from "./WorkflowNotice.vue";
const p=defineProps<{view:DraftCatalog}>(),query=ref(""),page=ref(1),size=8,list=ref<HTMLElement>();
const matches=computed(()=>{const q=query.value.trim().toLocaleLowerCase();return q?p.view.items.filter(r=>(r.name+" "+r.description+" "+r.label).toLocaleLowerCase().includes(q)):p.view.items;}),pages=computed(()=>Math.max(1,Math.ceil(matches.value.length/size)));
watch(pages,n=>{if(page.value>n)page.value=n;});function turn(n:number){page.value=n;void nextTick(()=>{list.value?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({preventScroll:true});list.value?.scrollIntoView({block:"nearest"});});}
</script>
<template><section class="wf-catalog" data-workflow-presets="vue" aria-label="预设选择">
  <div v-if="view.items.length>size" class="wf-catalog-search"><NInput :value="query" clearable placeholder="查找预设" :input-props="{'aria-label':'查找预设'}" :disabled="!!view.busyKey" @update:value="v=>{query=v;page=1}"/><span role="status">{{matches.length}} 套</span></div>
  <div v-if="view.error" class="wf-catalog-error" role="alert"><span>{{view.error}}</span><NButton v-if="!view.items.length" size="small" @click="view.retry">重新加载</NButton></div>
  <WorkflowNotice v-if="view.loading" :v="{text:'正在加载预设…',tone:'loading'}"/><ul v-else ref="list" class="wf-preset-list" aria-label="预设骨架"><li v-for="r in matches.slice((page-1)*size,page*size)" :key="r.key" class="wf-preset">
    <div class="wf-preset-main"><span class="wf-preset-name">{{r.name}}</span><span v-if="r.description" class="wf-preset-desc">{{r.description}}</span><span class="wf-preset-chain">{{r.enabled?r.label:"此预设已停用"}}</span></div>
    <NButton v-bind="{size:'small','aria-description':r.name}" :disabled="!!view.busyKey||!r.enabled" :loading="view.busyKey===r.key" @click="view.choose(r.key)">{{view.busyKey===r.key?"生成中…":"用这套开始"}}</NButton></li>
    <li v-if="!matches.length&&!view.error" class="wf-preset-empty">{{query?"没有匹配的预设":"暂时没有可用的预设"}}</li></ul>
  <NPagination v-if="pages>1" :page="page" :page-count="pages" simple size="small" :disabled="!!view.busyKey" @update:page="turn"/>
</section></template>
