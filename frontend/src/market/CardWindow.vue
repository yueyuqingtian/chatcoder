<script setup lang="ts">
import {computed,onMounted,onBeforeUnmount,nextTick,ref,watch} from "vue";
import {cardSlice,initialGrid,observeCardGrid} from "./cardLayout";

const p=defineProps<{count:number;label:string;loading?:boolean;getKey:(index:number)=>string}>();
defineSlots<{default(props:{index:number}):unknown}>();
const grid=ref<HTMLElement>(),dims=ref(initialGrid);
const range=computed(()=>cardSlice(p.count,dims.value));
const indices=computed(()=>Array.from({length:range.value.end-range.value.start},(_,i)=>range.value.start+i));
let observer:ReturnType<typeof observeCardGrid>|undefined;
onMounted(()=>{
  if(!grid.value)return;
  // plan-20261217-kernel：按真实列宽恢复键盘目标，DOM 只挂载当前窗口及缓冲行。
  observer=observeCardGrid(grid.value,()=>p.count,size=>{dims.value=size;},
    index=>void nextTick(()=>grid.value?.querySelector<HTMLElement>('[data-at="'+index+'"]')?.focus()));
});
watch(()=>p.count,()=>observer?.changed(),{flush:"post"});
onBeforeUnmount(()=>observer?.dispose());
</script>

<template>
  <div ref="grid" class="mkt-grid wb-market-grid" :class="{'is-loading':p.loading}" role="list"
    :aria-label="p.label||'拓展列表'" :aria-busy="p.loading"
    :style="{paddingTop:range.before+'px',paddingBottom:range.after+'px'}">
    <template v-for="index in indices" :key="p.getKey(index)"><slot :index="index"/></template>
  </div>
</template>
