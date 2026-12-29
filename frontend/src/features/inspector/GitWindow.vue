<script setup lang="ts" generic="T">
import { computed,ref } from "vue";
import GitAction from "./GitAction.vue";
const props=withDefaults(defineProps<{rows:T[]; active?:number; rowKey:(row:T)=>string|number}>(), {active:-1});
const take=ref(64);
const end=computed(()=>Math.min(props.rows.length,take.value));
const pin=computed(()=>props.active>=end.value && props.active<props.rows.length);
const left=computed(()=>props.rows.length-end.value-Number(pin.value));
// 展开分批创建节点；正在看差异的那一行即使在窗口外也不卸载。
</script>
<template>
  <template v-for="item in rows.slice(0,end)" :key="rowKey(item)"><slot :row="item" /></template>
  <div v-if="left>0" class="wb-git-more">
    <GitAction :label="'再显示 '+Math.min(left,64)+' 项 · 剩余 '+left" @activate="take=end+64" />
  </div>
  <slot v-if="pin" :row="rows[active]" />
</template>
