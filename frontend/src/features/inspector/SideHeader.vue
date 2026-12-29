<script setup lang="ts">
import {computed,ref,nextTick,watch} from "vue";
import {NButton,NDropdown,type DropdownOption} from "naive-ui";
import type {SideData,SideOps} from "../../panels/Side";
import Glyph from "../../design/atoms/Glyph.vue";
import SideAction from "./SideAction.vue";
const p=defineProps<{data:SideData;ops:SideOps}>(),tabs=ref<HTMLElement>();
// plan-r0108-13：依 AGENTS.md §2.1 #5 将不可逆危险操作「删除侧边会话」收进同级「更多」菜单，避免与常规高频按钮并列误点。
const moreOptions=computed<DropdownOption[]>(()=>[
  {label:"删除当前侧边会话",key:"remove",disabled:p.data.removing||p.data.creating||p.data.error,props:{style:{color:"var(--error)"}}},
]);
function onMore(key:string){if(key==="remove")p.ops.remove();}
function select(e:KeyboardEvent){const el=e.target as HTMLElement,index=Number(el.closest('[role=tab]')?.getAttribute('data-i')??-1);if(index<0)return;
 const list=p.data.children,n=list.length,t=e.key==="ArrowRight"?(index+1)%n:e.key==="ArrowLeft"?(index+n-1)%n:e.key==="Home"?0:e.key==="End"?n-1:-1;
 if(t<0||e.isComposing)return;e.preventDefault();e.stopPropagation();p.ops.select(list[t].id);void nextTick(()=>tabs.value?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[t]?.focus());}
function trigger(el:unknown){p.ops.trigger(el instanceof HTMLSpanElement?el:null);}
watch(()=>p.data.active,()=>{void nextTick(()=>tabs.value?.querySelector('[aria-selected="true"]')?.scrollIntoView({block:"nearest",inline:"nearest"}));});
</script>
<template><div class="wb-side-head">
  <div class="sd-head"><div ref="tabs" class="sd-tabs" role="tablist" aria-label="侧边会话" @keydown="select">
    <span v-if="!data.children.length" class="sd-head-title"><Glyph name="chat" :size="15"/>侧边对话</span>
    <NButton v-for="(c,i) in data.children" :key="c.id" role="tab" size="small" quaternary class="sd-tab" :class="{'is-active':data.active===c.id}" :aria-selected="c.id===data.active" :data-i="i" :tabindex="data.active===c.id||(data.active==null&&!i)?0:-1" @click="ops.select(c.id)">
      <span v-if="c.running" class="sd-tab-dot is-live" aria-hidden="true"/><span>侧边 {{i+1}}</span></NButton>
  </div><div class="sd-head-ops">
    <template v-if="data.active!=null"><SideAction v-if="ops.search" label="查找" hint="查找侧边会话" path="M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0Zm-2 6 6 6" @activate="ops.search"/>
      <span :ref="trigger" class="sd-quote-wrap"><SideAction label="引用主对话上下文" :hint="data.references?'已引用主对话 '+data.references+' 轮，点击调整':'引用主对话上下文'" :expanded="data.open" path="M17 16a5 5 0 1 1 0-8m0-1v7a2.5 2.5 0 0 0 5 0v-2a10 10 0 1 0-4 8" @activate="ops.toggle"/>
        <span v-if="data.references&&!data.open" class="sd-quote-badge" aria-hidden="true">{{data.references}}</span></span>
      <SideAction label="发回到主对话" hint="把最后一条回答预填到主输入框" path="M5 19 19 5M6 5h13v13" :disabled="!data.hasReply" @activate="ops.back"/>
      <NDropdown trigger="click" placement="bottom-end" :options="moreOptions" @select="onMore">
        <NButton size="tiny" quaternary aria-label="更多侧边会话操作">···</NButton>
      </NDropdown></template>
    <SideAction label="新建侧边会话" hint="新建侧边会话" path="M12 4v16m-8-8h16" :disabled="data.creating||data.loading||data.removing||data.error" @activate="ops.create"/>
  </div></div><div v-if="data.error" class="sd-notice" role="alert">侧边会话状态未确认，请先核对列表。<NButton size="small" :disabled="data.loading" @click="ops.reload">重新读取列表</NButton></div>
</div></template>
