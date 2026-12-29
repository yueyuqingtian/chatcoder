<script setup lang="ts">
import {NButton} from "naive-ui";
import FoldSection from "./FoldSection.vue";
import SummaryIcon from "./SummaryIcon.vue";
defineProps<{title:string;icon:string;count:number|string;closed:boolean}>();
defineEmits<{toggle:[]}>();
</script>
<template>
  <section class="ts-card" :data-fold="closed?'1':'0'">
    <NButton block quaternary class="btn-summary-heading" :aria-expanded="!closed" @click="$emit('toggle')">
      <span class="ts-card-ic"><SummaryIcon :name="icon"/></span><span class="ts-card-title">{{title}}</span>
      <span class="ts-card-end"><span class="ts-card-count">{{count}}</span><span class="ts-chev"><SummaryIcon :size="14" fallback="m5 9 7 7 7-7"/></span></span>
    </NButton>
    <FoldSection :show="!closed"><div class="ts-card-body"><slot/></div></FoldSection>
  </section>
</template>
