<script setup lang="ts">
import {computed,ref,watch,nextTick} from "vue";
import {NButton,NInput,NPagination,NTooltip} from "naive-ui";
import {tabs,type View,type SummaryData,type SummaryActions} from "../../panels/TaskSummary";
import DadaEmpty from "../../design/DadaEmpty.vue";
import SummaryIcon from "./SummaryIcon.vue";
import SummaryOverview from "./SummaryOverview.vue";
import SummaryPartners from "./SummaryPartners.vue";
import "../../panels/summary.css";
const props=defineProps<{viewId:string;data:SummaryData;act:SummaryActions}>();
const view=ref<View>("overview"),filter=ref(""),page=ref(1),size=32;
// plan-r0108-13：依 AGENTS.md §2.1 #6 会话切换时重置内部标签、筛选词与页码，避免串会话残留。
watch(()=>props.viewId,()=>{view.value="overview";filter.value="";page.value=1;});
const rows=computed(()=>{const q=filter.value.trim().toLocaleLowerCase();return q?props.data.files.filter(x=>x.toLocaleLowerCase().includes(q)):props.data.files;});
watch(filter,()=>page.value=1);watch(rows,v=>page.value=Math.min(page.value,Math.max(1,Math.ceil(v.length/size))));
const id=(v:View)=>props.viewId+"-tab-"+v,panel=computed(()=>props.viewId+"-content");
function go(v:View){view.value=v;void nextTick(()=>document.getElementById(id(v))?.focus());}
// 标签与宿主右栏快捷键都有方向键。已处理的事件不冒泡到外层。
function key(e:KeyboardEvent){const i=tabs.findIndex(([v])=>v===view.value),j=e.key==="ArrowRight"?(i+1)%3:e.key==="ArrowLeft"?(i+2)%3:e.key==="Home"?0:e.key==="End"?2:-1;if(j<0)return;e.preventDefault();e.stopPropagation();go(tabs[j][0]);}
const collabCount=computed(()=>props.data.agents.length+(props.data.loadedReferences?.entries.length??props.data.extensions.length));
const showCollabCount=computed(()=>{const d=props.data;return !d.loadedReferences||d.loadedReferences.status==="loaded"||d.loadedReferences.entries.length>0||d.agents.length>0});
const directory=(f:string)=>f.includes("/")?f.slice(0,f.lastIndexOf("/"))||"/":"项目根目录";
</script>
<template>
  <div class="ts-panel wb-summary">
    <div class="ts-index" role="tablist" aria-label="摘要分类" @keydown="key"><button v-for="[v,label] in tabs" :id="id(v)" :key="v" type="button" role="tab" class="btn btn-ghost btn-sm btn-summary-tab"
      :aria-selected="view===v" :aria-controls="panel" :tabindex="view===v?0:-1" @click="go(v)"><span>{{label}}</span><span v-if="v==='products'||(v==='collaboration'&&showCollabCount)" class="ts-index-count">{{v==='products'?data.files.length:collabCount}}</span></button></div>
    <div :id="panel" :key="view" class="ts-scroll" role="tabpanel" :aria-labelledby="id(view)" tabindex="0"><div class="ts-page">
      <DadaEmpty v-if="data.loading" heading="正在整理会话摘要" body="加载完成后，进度与产物会显示在这里。"/>
      <DadaEmpty v-else-if="data.failed" heading="暂时无法读取会话" body="请在主对话中重新加载，嗒嗒会同步整理摘要。"/>
      <SummaryOverview v-else-if="view==='overview'" :d="data" :act="act" @go="go"/>
      <template v-else-if="view==='products'">
        <div class="ts-page-heading"><span>本会话产物 · {{data.files.length}}</span><h3>文件都在这里</h3><p>选择文件查看内容与完整路径。</p></div>
        <DadaEmpty v-if="!data.files.length" heading="还没有产出文件" body="嗒嗒生成的文件会集中放在这里，方便随时回看。"/>
        <NInput v-if="data.files.length>size||filter" v-model:value="filter" size="small" clearable placeholder="筛选文件名或路径" :input-props="{'aria-label':'筛选产物'}"/>
        <NPagination v-if="rows.length>size" v-model:page="page" size="small" :page-size="size" :page-slot="5" :item-count="rows.length"/>
        <p v-if="data.files.length&&!rows.length" role="status">没有匹配的文件</p>
        <div class="ts-rows"><NTooltip v-for="path in rows.slice((page-1)*size,page*size)" :key="path" :delay="400" :style="{maxWidth:'min(360px,80vw)',overflowWrap:'anywhere'}">
          <template #trigger><NButton quaternary block class="btn-summary-row" @click="act.file(path)"><span class="ts-row-lead"><SummaryIcon name="rules" :size="18"/></span><span class="ts-row-text"><span class="ts-row-title">{{path.slice(path.lastIndexOf('/')+1)}}</span><span class="ts-row-note">{{directory(path)}}</span></span><SummaryIcon name="arrow" :size="14"/></NButton></template>{{path}}
        </NTooltip></div><p v-if="data.files.length" class="ts-footnote">仅展示本会话产出且仍存在的文件。</p>
      </template>
      <SummaryPartners v-else :d="data" :act="act"/>
    </div></div>
  </div>
</template>
