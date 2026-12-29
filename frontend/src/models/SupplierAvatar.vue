<script setup lang="ts">
import {computed} from "vue";
import type {Supplier} from "./contract";
const p=defineProps<{supplier:Supplier;size:number}>();
const name=computed(()=>p.supplier.name.trim()||"?");
const hue=computed(()=>{
  const lower=name.value.toLowerCase();
  let hash=0;
  for(let i=0;i<lower.length;i++)hash=(hash*31+lower.charCodeAt(i))>>>0;
  return [250,200,160,120,60,30,350,300][hash%8];
});
</script>
<template>
  <span class="prov-avatar" :class="{'is-muted':!supplier.active}" aria-hidden="true"
    :style="{width:size+'px',height:size+'px',fontSize:Math.round(size*.46)+'px','--pa-h':String(hue)}">
    {{Array.from(name)[0].toUpperCase()}}
  </span>
</template>
