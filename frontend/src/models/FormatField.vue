<script setup lang="ts">
import {ref,onBeforeUnmount} from "vue";
import {NSelect} from "naive-ui";
defineProps<{value:string;options:{value:string;label:string;disabled?:boolean}[];change:(value:string)=>void}>();
// plan-20261217-kernel：旧版外层弹窗也监听 Esc，选项展开时只让最内层处理。
const open=ref(false);
function escape(e:KeyboardEvent){
  if(e.key!=="Escape"||!open.value||e.isComposing)return;
  e.preventDefault();
  e.stopPropagation();
  show(false);
}
function show(value:boolean){
  open.value=value;
  if(value)window.addEventListener("keydown",escape,true);
  else window.removeEventListener("keydown",escape,true);
}
onBeforeUnmount(()=>window.removeEventListener("keydown",escape,true));
</script>
<template>
  <NSelect :value="value" :options="options" aria-label="API 格式" :to="false" :show="open" @update:show="show" @update:value="change"/>
</template>
