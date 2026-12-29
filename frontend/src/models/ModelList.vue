<script setup lang="ts">
import {computed,watch,onBeforeUnmount} from "vue";
import {NButton,NCheckbox,NCollapseTransition,NDropdown,NInput,NPagination,NSwitch} from "naive-ui";
import {useModelList} from "./ModelList";
import {pageSize,tags,type Actions,type Catalog} from "./contract";
import EditModel from "./EditModel.vue";
import BatchModels from "./BatchModels.vue";
import ScanModels from "./ScanModels.vue";

const props=defineProps<{view:Catalog;actions:Actions}>();
const {section,batch,query,page,picked,pending,editor,rows,enabled,filtered,selected,count,start,
  menu,menuOpen,more,flipBatch,all,pick,activate,go,close}=useModelList(props);
const visible=computed(()=>filtered.value.slice(start.value,start.value+pageSize).map(m=>({m,labels:tags(m)})));
let shift=false;
function bindSection(el:unknown){section.value=el instanceof HTMLElement?el:undefined;}
function modifiers(e:PointerEvent|KeyboardEvent){shift=e.shiftKey;}
function escape(e:KeyboardEvent){
  if(menuOpen.value&&e.key==="Escape"&&!e.isComposing){
    e.stopPropagation();e.preventDefault();menuOpen.value=false;
  }
}
watch(menuOpen,v=>v?window.addEventListener("keydown",escape,true):window.removeEventListener("keydown",escape,true));
onBeforeUnmount(()=>window.removeEventListener("keydown",escape,true));
function tick(index:number){pick(index,shift);shift=false;}
</script>

<template>
  <section :ref="bindSection" class="wb-model-list" aria-label="模型列表">
    <div class="wb-model-line">
      <h3>模型<small>{{query?filtered.length+" / "+rows.length:rows.length?"已启用 "+enabled+" / "+rows.length:"0"}}</small></h3>
      <div class="wb-setting-actions wb-model-list-tools">
        <NButton v-if="rows.length" size="small" @click="flipBatch">{{batch?"退出批量":"批量管理"}}</NButton>
        <NButton v-if="!view.selected?.oauth" size="small" @click="editor={type:'scan'}">扫描模型</NButton>
        <NButton size="small" type="primary" @click="editor={type:'model'}">{{actions.pendingCreation?'核对新增结果':'添加模型'}}</NButton>
      </div>
    </div>
    <div v-if="view.failed" role="alert">模型列表加载失败。<NButton size="small" @click="actions.refresh()">重试</NButton></div>
    <NInput v-if="rows.length>0||query" v-model:value="query" size="small" clearable :input-props="{'aria-label':'筛选模型'}" placeholder="按模型名或能力关键词筛选…"/>
    <NCollapseTransition :show="batch">
      <div class="wb-model-line wb-batch-tools">
        <NCheckbox :checked="filtered.length>0&&count===filtered.length" :disabled="!filtered.length" aria-label="全选当前显示模型"
          :indeterminate="count>0&&count<filtered.length" @update:checked="all">已选 {{selected.length}} / {{rows.length}}</NCheckbox>
        <div class="wb-setting-actions">
          <NButton size="small" type="primary" :disabled="!selected.length" @click="editor={type:'batch',items:selected}">
            批量配置{{selected.length?"（"+selected.length+"）":""}}
          </NButton>
          <NDropdown v-model:show="menuOpen" trigger="click" placement="bottom-end" :options="menu" keyboard @select="more">
            <NButton size="small" aria-label="更多批量操作" aria-haspopup="menu">更多</NButton>
          </NDropdown>
        </div>
        <small>{{query?"全选覆盖 "+filtered.length+" 个筛选结果（含其他页）":"按住 Shift 可连续选择，支持跨页"}}</small>
      </div>
    </NCollapseTransition>
    <p v-if="!rows.length&&!view.failed" class="wb-model-hint">
      {{view.selected?.oauth?"先登录账号，再同步模型。":"暂无模型。可扫描供应商提供的模型，或手动添加。"}}
    </p>
    <div v-if="rows.length&&!filtered.length" class="wb-model-line" role="status">
      没有匹配的模型<NButton size="small" @click="query=''">清空筛选</NButton>
    </div>
    <div class="wb-model-slice">
      <div v-for="({m,labels},idx) in visible" :key="m.id" class="wb-model-item" :data-model="m.id"
        :data-selected="batch&&picked.has(m.id)" @click="batch&&pick(start+idx,$event.shiftKey)">
        <span v-if="batch" class="wb-model-pick" @pointerdown="modifiers" @keydown="modifiers" @click.stop>
          <NCheckbox :checked="picked.has(m.id)" :aria-label="'选择 '+m.name" @update:checked="tick(start+idx)"/>
        </span>
        <div class="wb-model-name">
          <strong>{{m.name}}</strong>
          <div v-if="labels.length" class="wb-model-tags"><span v-for="label in labels" :key="label" class="wb-model-token">{{label}}</span></div>
        </div>
        <div class="wb-setting-actions" @click.stop>
          <NButton size="tiny" quaternary :aria-label="'编辑模型 '+m.name" @click="editor={type:'model',item:m}">编辑</NButton>
          <NButton size="tiny" quaternary type="error" :aria-label="'删除模型 '+m.name" @click="actions.remove([m.id],false)">删除</NButton>
          <NSwitch :value="pending.get(m.id)??m.active" :disabled="pending.has(m.id)" :aria-label="'启用模型 '+m.name"
            :aria-disabled="pending.has(m.id)||undefined" @update:value="v=>activate(m,v)"/>
        </div>
      </div>
    </div>
    <NPagination v-if="filtered.length>pageSize" :page="page" :item-count="filtered.length" :page-size="pageSize" :page-slot="5" size="small" @update:page="go"/>
    <template v-if="editor&&view.selected">
      <EditModel v-if="editor.type==='model'" :actions="actions" :supplier="view.selected" :close="close" :item="editor.item"/>
      <ScanModels v-else-if="editor.type==='scan'" :actions="actions" :supplier="view.selected" :close="close"/>
      <BatchModels v-else :actions="actions" :supplier="view.selected" :close="close" :items="editor.items"/>
    </template>
  </section>
</template>
