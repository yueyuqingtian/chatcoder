<script setup lang="ts">
import { NButton } from "naive-ui";
import type { TabBar } from "./Hub";
import PanelIcon from "./PanelIcon.vue";
import PanelHint from "./PanelHint.vue";
import Glyph from "../design/atoms/Glyph.vue";
const p=defineProps<{model:TabBar}>();

function remove(e:MouseEvent|KeyboardEvent,key:string){
  e.stopPropagation();
  const panel=(e.currentTarget as HTMLElement).closest(".rp-head");
  p.model.close(key);
  if(e.detail===0)requestAnimationFrame(()=>{
    if(!panel?.isConnected||document.activeElement!==document.body)return;
    const next=panel.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')??
      panel.querySelector<HTMLElement>(".rp-head-actions .rp-anchor button");
    next?.focus({preventScroll:true});
  });
}
function move(e:KeyboardEvent,i:number){
  if(e.target!==e.currentTarget||e.isComposing||e.keyCode===229||e.defaultPrevented||e.ctrlKey||e.metaKey||e.altKey)return;
  const list=p.model.tabs;
  if(e.key==="Delete"){
    e.preventDefault();
    if(!e.repeat)remove(e,list[i].key);
    return;
  }
  const n=list.length;
  const next=e.key==="Home"?0:e.key==="End"?n-1:e.key==="ArrowLeft"?(i+n-1)%n:e.key==="ArrowRight"?(i+1)%n:
    e.key==="Enter"||e.key===" "?i:-1;
  if(next<0)return;
  e.preventDefault();p.model.activate(list[next].key);
  const group=(e.currentTarget as HTMLElement).closest('[role="tablist"]');
  group?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus({preventScroll:true});
}
</script>

<template>
  <div v-if="!model.tabs.length" class="rp-tabs-empty">{{ model.empty }}</div>
  <div v-for="(tab,i) in model.tabs" :key="tab.key" class="rp-tab" :class="{'is-active':tab.key===model.active}"
    role="tab" :data-panel-key="tab.id" :aria-selected="tab.key===model.active" :aria-label="tab.title"
    :tabindex="tab.key===model.active||(!model.active&&i===0)?0:-1" @click="model.activate(tab.key)" @keydown="move($event,i)">
    <span class="rp-tab-ic"><PanelIcon :id="tab.id" :size="15"/></span>
    <PanelHint :label="tab.title"><span class="rp-tab-label">{{ tab.label }}</span></PanelHint>
    <span v-if="tab.id==='browser'&&model.browserBusy" class="rp-tab-ai-dot" aria-label="AI 正在操作浏览器"/>
    <PanelHint :label="model.closeLabel">
      <NButton size="tiny" circle quaternary :tabindex="tab.key===model.active?0:-1" class="rp-tab-close"
        :aria-label="model.closeLabel+'：'+tab.title" @click="remove($event,tab.key)">
        <Glyph :size="12" path="M6 6l12 12M18 6 6 18"/>
      </NButton>
    </PanelHint>
  </div>
</template>
