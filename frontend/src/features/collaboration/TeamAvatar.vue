<script setup lang="ts">
import {DADA_BODY,DADA_TUFT} from "../../design/DadaMascot.vue";
import {computed} from "vue";
const p=withDefaults(defineProps<{avatar?:string;size?:number}>(),{size:30});
const colors=["#7696e8","#42b6a0","#a88ae4","#eb9851","#df819f","#61aeda","#81b771","#8393b8"];
const index=computed(()=>Math.max(0,Number(p.avatar)||0)%colors.length);
</script>
<template>
  <svg :width="size" :height="size" viewBox="0 0 100 100" class="co2-avatar" aria-hidden="true">
    <circle cx="50" cy="50" r="49" :fill="colors[index]"/>
    <g transform="translate(50 73) scale(.78) translate(-60 -66)">
      <path :d="DADA_TUFT" fill="#f1f4ff"/><path :d="DADA_BODY" fill="#f8f9ff"/>
      <g fill="#ed98ae" opacity=".46"><ellipse v-for="x in [35,85]" :key="x" :cx="x" cy="78" rx="7" ry="4"/></g>
      <g fill="#171f31"><ellipse v-for="x in [47,73]" :key="x" :cx="x" cy="62" rx="6" ry="10"/></g>
      <path v-if="index===2||index===7" d="M35 59h23v17H35zm27 0h23v17H62zM58 64h4" fill="none" stroke="#414461" stroke-width="3"/>
    </g>
  </svg>
</template>
<style scoped>.co2-avatar{flex:none;border-radius:999px;overflow:hidden;vertical-align:middle}</style>
