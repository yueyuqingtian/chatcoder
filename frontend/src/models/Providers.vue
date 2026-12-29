<script setup lang="ts">
import {ref} from "vue";
import {NTooltip} from "naive-ui";
import type {Actions,Catalog,Supplier} from "./contract";
import {useSupplierOrder} from "./Providers";
import SupplierAvatar from "./SupplierAvatar.vue";

const props=defineProps<{view:Catalog;actions:Actions}>();
const {box,drag,target,offset,notice,start,track,drop,stop,key,blur}=useSupplierOrder(props);
const focusName=ref<number>(),hoverName=ref<number>();
function bindBox(el:unknown){box.value=el instanceof HTMLElement?el:undefined;}
function label(p:Supplier){return p.status==="off"?"停用":p.status==="warn"?"等待登录":"启用";}
function focus(e:FocusEvent,id:number){
  if((e.currentTarget as HTMLElement).matches(":focus-visible"))focusName.value=id;
}
function hide(e:KeyboardEvent,p:Supplier){
  if(e.key==="Escape"&&focusName.value===p.id&&p.name.length>14){
    e.preventDefault();e.stopPropagation();focusName.value=undefined;hoverName.value=undefined;
  }
}
function hover(id:number,next:boolean){
  if(next)hoverName.value=id;
  else if(hoverName.value===id)hoverName.value=undefined;
}
</script>

<template>
  <aside :ref="bindBox" class="wb-suppliers" aria-label="模型供应商">
    <div v-for="(p,index) in view.suppliers" :key="p.id" class="wb-supplier-row" :data-provider="p.id" :data-selected="view.selected?.id===p.id"
      :data-drop="target===index&&drag&&drag.id!==p.id?(target<drag.from?'before':'after'):undefined"
      :data-dragging="drag?.id===p.id" :style="drag?.id===p.id?{transform:'translateY('+offset+'px)'}:undefined">
      <button type="button" class="wb-supplier-btn" :aria-current="view.selected?.id===p.id?'true':undefined"
        :aria-label="p.name+'，'+label(p)+(p.badge?'，'+p.badge:'')" @focus="focus($event,p.id)"
        @blur="focusName=undefined" @keydown="hide($event,p)" @click="actions.choose(p.id)">
        <SupplierAvatar :supplier="p" :size="26"/>
        <span class="wb-supplier-label">
          <NTooltip v-if="p.name.length>14" :delay="350" :show="focusName===p.id||hoverName===p.id"
            style="max-width:min(330px,75vw);overflow-wrap:anywhere" @update:show="v=>hover(p.id,v)">
            <template #trigger><span class="wb-supplier-caption">{{p.name}}</span></template>
            {{p.name}}
          </NTooltip>
          <span v-else class="wb-supplier-caption">{{p.name}}</span>
          <small v-if="p.badge" class="wb-source-note">{{p.badge}}</small>
        </span>
      </button>
      <span class="wb-supplier-tail">
        <span class="models-dot" :class="p.status" aria-hidden="true"/>
        <NTooltip v-if="view.suppliers.length>1" :disabled="!!drag" :delay="450">
          <template #trigger>
            <button type="button" data-handle :aria-label="'拖动调整「'+p.name+'」的顺序'" aria-keyshortcuts="ArrowUp ArrowDown Escape Enter"
              @pointerdown="start($event,p,index)" @pointermove="track" @pointerup="drop" @pointercancel="stop"
              @lostpointercapture="stop" @keydown="key($event,p,index)" @blur="blur">
              <svg viewBox="0 0 12 16" width="12" height="16" fill="currentColor" aria-hidden="true">
                <g v-for="cy in [3,8,13]" :key="cy"><circle v-for="cx in [4,9]" :key="cx" :cx="cx" :cy="cy" r="1.15"/></g>
              </svg>
            </button>
          </template>
          拖动或按 ↑ ↓ 排序，Esc 撤销
        </NTooltip>
      </span>
    </div>
    <template v-if="view.independent.length">
      <div class="wb-supplier-group">独立模型<span>{{view.independent.length}}</span></div>
      <div v-for="p in view.independent" :key="'m'+p.id" class="wb-independent">
        <span class="models-dot" :class="p.active?'on':'off'" :aria-label="p.active?'启用':'停用'"/>{{p.name}}
      </div>
    </template>
    <span class="wb-model-announcement" role="status">{{notice}}</span>
  </aside>
</template>
