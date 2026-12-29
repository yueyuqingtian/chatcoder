<script setup lang="ts">
import {computed} from "vue";
import type {Listing} from "./contract";
const p=defineProps<{v:Listing;size:number}>();
const bounds=computed(()=>({width:p.size+"px",height:p.size+"px"}));
const first=computed(()=>Array.from(p.v.title.trim())[0]?.toLocaleUpperCase()||"·");
</script>

<template>
  <img v-if="p.v.icon" class="market-icon-img" :style="bounds" alt="" loading="lazy" decoding="async"
    :src="p.v.icon" referrerpolicy="no-referrer" @error="p.v.failed"/>
  <span v-else class="market-icon-letter" :style="bounds" :data-tone="p.v.tone" aria-hidden="true">{{ first }}</span>
</template>
