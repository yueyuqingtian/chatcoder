<script setup lang="ts">
import {computed} from "vue";
import type {Choice,Filters,Sort} from "./contract";
import MarketChoice from "./MarketChoice.vue";

const {v}=defineProps<{v:Filters}>();
const sorts:Choice<Sort>[]=[{key:"hot",label:"热门"},{key:"new",label:"最新"}];
const labels=computed<Choice<string>[]>(()=>[{key:"",label:"全部"},{key:"__featured__",label:"精选"},...v.labels]);
function move(e:KeyboardEvent){
  if(e.isComposing||e.keyCode===229||e.altKey||e.metaKey||e.ctrlKey||e.shiftKey||
    !["ArrowLeft","ArrowRight","Home","End"].includes(e.key))return;
  const all=Array.from((e.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>("button.mkt-cat"));
  const index=all.indexOf(e.target as HTMLButtonElement);
  if(index<0)return;
  e.preventDefault();
  const i=e.key==="Home"?0:e.key==="End"?all.length-1:Math.max(0,Math.min(all.length-1,index+(e.key==="ArrowLeft"?-1:1)));
  all[i].focus();all[i].scrollIntoView({block:"nearest",inline:"nearest"});
}
</script>

<template>
  <div class="mkt-filters wb-market-filters">
    <div :ref="v.mount" role="group" aria-label="分类" class="mkt-cats"
      :class="{'has-before':v.left,'is-overflow':v.right}" @keydown="move">
      <button v-for="l in labels" :key="l.key" type="button" :aria-label="l.label" :aria-pressed="v.category===l.key"
        class="mkt-cat" :class="{'is-on':v.category===l.key}" @click="v.select(l.key)">
        {{ l.label }}<span v-if="l.count" class="mkt-cat-count">{{ l.count>999?Math.round(l.count/1000)+"k":l.count }}</span>
      </button>
    </div>
    <MarketChoice label="排序" :items="sorts" :value="v.sort" @select="v.setSort"/>
  </div>
</template>
