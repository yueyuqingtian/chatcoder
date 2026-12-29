<script setup lang="ts">
import {watch,nextTick,ref} from "vue";
import {NTooltip,NSpin} from "naive-ui";
import type {TabView} from "../../panels/Browser";
import Glyph from "../../design/atoms/Glyph.vue";
import BrowserAtomButton from "./BrowserAtomButton.vue";
const p=defineProps<{tabs:TabView[];hasClosed:boolean;create:()=>void;restore:()=>void}>(),group=ref<HTMLElement>();
const world="M2 12h20M12 2a10 10 0 1 1-.01 0M12 2c-5 5-5 15 0 20 5-5 5-15 0-20",sparkle="M9 3c0 6-3 9-7 9 4 0 7 3 7 9 0-6 3-9 7-9-4 0-7-3-7-9ZM18 2v7M15 5h6";
watch(()=>p.tabs.find(t=>t.active)?.key,async()=>{await nextTick();const el=group.value?.querySelector<HTMLElement>('[aria-selected="true"]');if(el?.offsetWidth)el.scrollIntoView({block:"nearest",inline:"nearest"});},{immediate:true,flush:"post"});
function select(e:KeyboardEvent,t:TabView,i:number){if(e.target!==e.currentTarget||e.isComposing||e.keyCode===229)return;
  if(e.key==="Enter"||e.key===" "){e.preventDefault();t.focus();return;}
  if(e.key==="ContextMenu"||(e.key==="F10"&&e.shiftKey)){e.preventDefault();const b=(e.currentTarget as HTMLElement).getBoundingClientRect();t.menu(b.left,b.bottom);return;}
  const n=p.tabs.length,j=e.key==="ArrowLeft"?(i+n-1)%n:e.key==="ArrowRight"?(i+1)%n:e.key==="Home"?0:e.key==="End"?n-1:-1;
  if(j<0)return;e.preventDefault();e.stopPropagation();p.tabs[j].focus();void nextTick(()=>group.value?.querySelectorAll<HTMLElement>('[role="tab"]')[j]?.focus());}
</script>
<template><div class="bp-tabs wb-browse-tabs"><div ref="group" class="bp-tabs-list" role="tablist" aria-label="浏览器标签页">
  <div v-for="(t,i) in tabs" :key="t.key" class="bp-tab" :class="{'is-active':t.active,'is-ai':t.ai}" role="tab" :aria-selected="t.active" :aria-label="t.label" :tabindex="t.active?0:-1"
       @click="t.focus" @keydown="e=>select(e,t,i)" @auxclick="e=>{if(e.button===1&&!t.pinned){e.preventDefault();t.close()}}" @dblclick="t.togglePin" @contextmenu.prevent="e=>t.menu(e.clientX,e.clientY)">
    <span class="bp-tab-ic"><NSpin v-if="t.loading" :size="12"/><Glyph v-else-if="t.ai" :size="13" :path="sparkle"/><img v-else-if="t.favicon" :key="t.favicon" :src="t.favicon" alt="" width="14" height="14" referrerpolicy="no-referrer" @error="e=>(e.currentTarget as HTMLImageElement).style.visibility='hidden'"/><Glyph v-else :size="13" :path="world"/></span>
    <NTooltip :delay="420"><template #trigger><span class="bp-tab-title">{{t.label}}</span></template>{{t.label}}</NTooltip>
    <span v-if="t.working" class="bp-tab-dot" aria-label="AI 正在操作"/><span v-if="t.pinned" class="bp-tab-pin" aria-label="已固定"><Glyph :size="13" path="M7 3h10m-9 0v7l-4 4h16l-4-4V3m-4 11v8"/></span>
    <BrowserAtomButton v-else :label="'关闭标签：'+t.label" path="M6 6l12 12M6 18 18 6" @activate="t.close"/>
  </div></div><BrowserAtomButton label="恢复最近关闭的标签页" path="M3 4v6h6M3 10a9 9 0 1 1 0 5M12 6v6l4 2" :disabled="!hasClosed" @activate="restore"/>
  <BrowserAtomButton label="新建标签页" path="M12 4v16M4 12h16" @activate="create"/>
</div></template>
