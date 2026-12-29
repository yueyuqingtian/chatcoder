<script setup lang="ts">
import {computed,ref,watch} from "vue";import {NButton,NInput,NCollapseTransition,NTooltip} from "naive-ui";
import type {WorkspaceCheck} from "../../core/workflowControls";import WorkflowReadPages from "./WorkflowReadPages.vue";
const p=defineProps<{view:WorkspaceCheck}>(),search=ref(""),page=ref(0),diffPage=ref(0),size=6,diffSize=120;
const matches=computed(()=>{const q=search.value.trim().toLowerCase();return q?p.view.files.filter(f=>f.toLowerCase().includes(q)):p.view.files;});
function turn(n:number){p.view.hide?.();page.value=n;}watch(()=>matches.value.length,total=>{if(page.value*size>=total)page.value=0;});
watch(()=>[p.view.active?.path,p.view.active?.data],()=>diffPage.value=0);
const lines=computed(()=>p.view.active?.data?.diff?.split("\n")??[]);
function select(path:string,event:MouseEvent){
  if(p.view.active?.path===path){p.view.hide?.();return;}
  const button=event.currentTarget as HTMLElement;
  p.view.toggle?.(path);
  button.scrollIntoView({block:"nearest",inline:"nearest",behavior:"smooth"});
}
const kind=(x:string)=>x.startsWith("+++")||x.startsWith("---")?"meta":x.startsWith("@@")?"hunk":x.startsWith("+")?"add":x.startsWith("-")?"del":"ctx";
</script>
<template><div :class="view.local?'wf-confirm':'wf-drift'" data-workspace-check="vue"><p :class="view.local?'wf-confirm-lead':'wf-drift-lead'">{{view.local?"主工作区有 "+view.files.length+" 个文件尚未提交。子工作流会以这些改动为起点执行。":"暂停期间工作区有 "+view.files.length+" 个文件发生改动。继续可能覆盖这些改动。"}}</p>
  <p v-if="!view.local&&view.head" class="wf-drift-head">仓库有新的提交（{{view.head.from??"?"}} → {{view.head.to??"?"}}），继续不会改动这些提交。</p>
  <NInput v-if="view.files.length>size" size="small" :value="search" clearable placeholder="按文件名或路径查找" :input-props="{'aria-label':'筛选变更文件'}" @update:value="v=>{turn(0);search=v}"/>
  <ul v-if="matches.length" :class="view.local?'wf-confirm-files':'wf-drift-files'" :aria-label="view.local?'未提交的文件':'暂停期间改动的文件'"><li v-for="path in matches.slice(page*size,(page+1)*size)" :key="path" class="wf-drift-file" :data-open="view.active?.path===path">
    <div class="wf-review-head">
      <NTooltip :delay="300" :style="{maxWidth:'min(410px,85vw)',overflowWrap:'anywhere'}"><template #trigger>
        <span class="wf-drift-path">{{path}}</span>
      </template>{{path}}</NTooltip>
      <NButton v-if="!view.local" size="tiny" quaternary :aria-expanded="view.active?.path===path" @click="select(path,$event)">{{view.active?.path===path?'收起差异':'查看差异'}}</NButton>
    </div>
    <NCollapseTransition :show="!view.local&&view.active?.path===path">
      <template v-if="view.active?.path===path"><div v-if="view.active.loading" class="wf-drift-state" role="status">正在读取差异…</div>
    <div v-else-if="!view.active.data?.diff" class="wf-drift-state" role="status">{{view.active.data?.reason??"无法展示差异"}}</div>
    <section v-else class="wf-workspace-diff" aria-label="差异内容"><pre :key="diffPage" class="wf-drift-diff" tabindex="0" :aria-label="view.active.path+' 的差异'"><span v-for="(line,i) in lines.slice(diffPage*diffSize,(diffPage+1)*diffSize)" :key="i" class="wf-diff-line" :data-kind="kind(line)">{{line||"\u200b"}}</span></pre>
      <WorkflowReadPages :length="lines.length" :size="diffSize" :page="diffPage" counts @move="n=>diffPage=n"/></section></template>
    </NCollapseTransition>
  </li></ul>
  <div v-else role="status" class="wf-drift-state">没有匹配的变更文件</div>
  <WorkflowReadPages :length="matches.length" :size="size" :page="page" counts @move="turn"/>
  <dl v-if="view.local" class="wf-confirm-options"><div><dt>改用共享工作区</dt><dd>子工作流直接在主工作区执行，不做并入。</dd></div>
    <div><dt>仍然开始</dt><dd>子工作流在独立工作树中执行，完成后把修改写入主工作区；不提交，你的改动保持原样。</dd></div></dl>
</div></template>

<style scoped>
.wf-control-host .wf-drift-file, .wf-drift-file { display:block; min-width:0; line-height:1.55; }
.wf-review-head { display:flex; align-items:center; gap:8px; min-width:0; }
.wf-review-head .wf-drift-path { flex:1 1 0; min-width:0; }
.wf-review-head .n-button { scroll-margin-block:12px 120px; }
.wf-drift-state,.wf-workspace-diff { margin-block:8px; line-height:1.55; }
</style>
